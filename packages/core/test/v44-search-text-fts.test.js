import test from 'node:test';
import assert from 'node:assert/strict';
import { SqliteStateStore } from '../dist/storage.js';
import { extractSearchableText } from '../dist/storage/searchable-text.js';
import { HISTORY_FTS_ROW_DELETE_SQL, SessionStore } from '../dist/stores/session-store.js';

function open() {
  const store = new SqliteStateStore(':memory:');
  return {
    store,
    close() {
      if (store.db.isOpen) store.db.close();
    }
  };
}

function ftsText(db, messageId) {
  return db.prepare(`SELECT text FROM session_history_fts WHERE message_id = ?`).get(messageId)?.text;
}

function ftsBytes(db) {
  return Number(db.prepare(`SELECT COALESCE(SUM(length(text)), 0) AS n FROM session_history_fts`).get().n);
}

function searchText(db, messageId) {
  return db.prepare(`SELECT search_text FROM session_messages WHERE id = ?`).get(messageId)?.search_text;
}

function authoritativeIds(store, sessionId, query) {
  const pattern = `%${query.trim().replace(/[\\%_]/g, '\\$&')}%`;
  return store.db.prepare(
    `SELECT id FROM session_messages
     WHERE session_id = ? AND (surface_op IS NULL OR surface_op = 'append')
       AND EXISTS (
         SELECT 1 FROM json_each(parts_json) AS part
         WHERE json_extract(part.value, '$.text') LIKE ? ESCAPE '\\'
            OR json_extract(part.value, '$.content') LIKE ? ESCAPE '\\'
       )
     ORDER BY seq ASC`
  ).all(sessionId, pattern, pattern).map((row) => row.id);
}

function rawAppend(store, sessionId, seq, parts, surfaceOp = 'append') {
  const id = `msg_raw_${sessionId}_${seq}`;
  store.db.prepare(
    `INSERT INTO session_messages (id, session_id, role, parts_json, created_at, seq, surface_op, search_text)
     VALUES (?, ?, 'user', ?, ?, ?, ?, NULL)`
  ).run(id, sessionId, JSON.stringify(parts), new Date().toISOString(), seq, surfaceOp);
  return id;
}

const fatArg = 'Z'.repeat(4000);
const imagePayload = 'A'.repeat(4000);

function heavyParts(marker) {
  return [
    { type: 'text', text: `ascii-needle-${marker}` },
    { type: 'text', text: `中文检索${marker}` },
    { type: 'text', text: 'say "quoted" and C:\\path\\file' },
    { type: 'tool_call', toolCallId: 'call_1', name: 'bash', arguments: { command: fatArg }, input: { command: fatArg } },
    { type: 'tool_result', toolCallId: 'call_1', name: 'bash', ok: true, content: `tool-result-${marker}` },
    { type: 'tool_result', toolCallId: 'call_2', name: 'count', ok: true, content: 42 },
    { type: 'tool_result', toolCallId: 'call_3', name: 'meta', ok: true, content: { note: `对象${marker}` } },
    { type: 'image', assetId: 'img', mimeType: 'image/png', source: { type: 'base64', data: imagePayload } }
  ];
}

test('extractSearchableText keeps verbatim text and drops tool arguments and image payloads', () => {
  const parts = heavyParts('甲');
  const text = extractSearchableText(parts);
  assert.equal(
    text,
    [
      'ascii-needle-甲',
      '中文检索甲',
      'say "quoted" and C:\\path\\file',
      'tool-result-甲',
      '42',
      JSON.stringify({ note: '对象甲' })
    ].join('\n')
  );
  assert.equal(text.includes(fatArg), false);
  assert.equal(text.includes(imagePayload), false);
  assert.equal(text.includes('"toolCallId"'), false);
  assert.equal(text.includes('call_1'), false);
  assert.equal(extractSearchableText('not json { "x": 1'), 'not json { "x": 1');
  assert.equal(extractSearchableText('"just a string"'), '"just a string"');
  assert.equal(extractSearchableText(''), '');
  assert.equal(extractSearchableText(null), '');
  assert.equal(extractSearchableText(undefined), '');
  assert.equal(extractSearchableText([{ type: 'tool_result', content: false }]), 'false');
  assert.equal(extractSearchableText([{ type: 'text', text: 'line\nkeep\\slash "quote" 中文' }]), 'line\nkeep\\slash "quote" 中文');
  assert.equal(extractSearchableText('[{"type":"text","text":"from-json"}]'), 'from-json');
});

test('fresh schema v44 stores lean search_text in session_history_fts', () => {
  const fx = open();
  try {
    assert.equal(fx.store.getSchemaVersion(), 44);
    const version = fx.store.db.prepare(`SELECT description FROM schema_version WHERE version = 44`).get();
    assert.equal(version.description, 'session_messages.search_text plain-text column and lean session_history_fts trigger');
    const trigger = fx.store.db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'session_history_insert'`).get();
    assert.match(String(trigger.sql), /COALESCE\(new\.search_text,new\.parts_json\)/);

    const session = fx.store.createSession({ title: 'lean', mode: 'chat', agentId: 'bot' });
    const parts = heavyParts('fresh');
    const message = fx.store.appendMessage(session.id, 'user', parts);
    const expected = extractSearchableText(parts);
    assert.equal(searchText(fx.store.db, message.id), expected);
    const indexed = ftsText(fx.store.db, message.id);
    assert.equal(indexed, expected);
    assert.equal(indexed.includes(fatArg), false);
    assert.equal(indexed.includes(imagePayload), false);
    assert.equal(indexed.includes('"type"'), false);
    assert.equal(indexed.includes('"toolCallId"'), false);

    const child = fx.store.createSession({ title: 'copy', mode: 'chat', agentId: 'bot' });
    assert.equal(fx.store.copyWalPrefix(session.id, child.id, message.seq), 1);
    const copied = fx.store.db.prepare(`SELECT id, search_text FROM session_messages WHERE session_id = ?`).get(child.id);
    assert.equal(copied.search_text, expected);
    assert.equal(ftsText(fx.store.db, copied.id), expected);
  } finally {
    fx.close();
  }
});

test('legacy raw inserts with NULL search_text still index parts_json through COALESCE', () => {
  const fx = open();
  try {
    const session = fx.store.createSession({ title: 'legacy', mode: 'chat', agentId: 'bot' });
    const parts = [{ type: 'text', text: 'legacy-coalesce-needle' }];
    const json = JSON.stringify(parts);
    const id = rawAppend(fx.store, session.id, 1, parts);
    assert.equal(searchText(fx.store.db, id), null);
    assert.equal(ftsText(fx.store.db, id), json);
    assert.equal(fx.store.listHistory(session.id, { query: 'legacy-coalesce-needle' }).messages[0].id, id);
  } finally {
    fx.close();
  }
});

test('rewriteMessageParts updates search_text and session_history_fts', () => {
  const fx = open();
  try {
    const session = fx.store.createSession({ title: 'rewrite', mode: 'chat', agentId: 'bot' });
    const message = fx.store.appendMessage(session.id, 'user', heavyParts('before'));
    const next = [{ type: 'text', text: 'rewritten "quote" 中文' }, { type: 'tool_result', content: 'rewritten-result' }];
    assert.equal(fx.store.rewriteMessageParts(session.id, message.id, next), true);
    const expected = extractSearchableText(next);
    assert.equal(searchText(fx.store.db, message.id), expected);
    assert.equal(ftsText(fx.store.db, message.id), expected);
    assert.equal(expected.includes(fatArg), false);
    assert.deepEqual(fx.store.listHistory(session.id, { query: 'rewritten-result' }).messages.map((row) => row.id), [message.id]);
    assert.equal(fx.store.rewriteMessageParts(session.id, 'missing', next), false);
  } finally {
    fx.close();
  }
});

test('backfillSearchText drains batches, shrinks FTS, and keeps listHistory recall', () => {
  const fx = open();
  try {
    const session = fx.store.createSession({ title: 'backfill', mode: 'chat', agentId: 'bot' });
    const ids = [];
    for (let seq = 1; seq <= 5; seq += 1) ids.push(rawAppend(fx.store, session.id, seq, heavyParts(`row${seq}`)));
    rawAppend(fx.store, session.id, 6, [{ type: 'text', text: 'hidden-not-indexed' }], 'hide');
    const before = ftsBytes(fx.store.db);
    const first = fx.store.backfillSearchText({ batchSize: 2 });
    assert.deepEqual(first, { scanned: 2, updated: 2, remaining: 4 });
    const second = fx.store.backfillSearchText({ batchSize: 2 });
    assert.equal(second.scanned, 2);
    assert.equal(second.updated, 2);
    const third = fx.store.backfillSearchText({ batchSize: 0 });
    assert.equal(third.scanned, 1);
    assert.equal(third.updated, 1);
    const fourth = fx.store.backfillSearchText({ batchSize: 9000 });
    assert.equal(fourth.remaining, 0);
    const done = fx.store.backfillSearchText({ batchSize: Number.NaN });
    assert.deepEqual(done, { scanned: 0, updated: 0, remaining: 0 });
    const again = fx.store.backfillSearchText();
    assert.deepEqual(again, { scanned: 0, updated: 0, remaining: 0 });

    const after = ftsBytes(fx.store.db);
    assert.ok(after < before * 0.3, `FTS bytes ${before} -> ${after}`);
    for (const id of ids) {
      const lean = searchText(fx.store.db, id);
      assert.equal(ftsText(fx.store.db, id), lean);
      assert.equal(String(lean).includes(fatArg), false);
      assert.equal(String(lean).includes(imagePayload), false);
    }
    const hidden = fx.store.db.prepare(`SELECT search_text FROM session_messages WHERE seq = 6`).get();
    assert.equal(hidden.search_text.includes('hidden-not-indexed'), true);
    assert.equal(fx.store.db.prepare(`SELECT COUNT(*) AS n FROM session_history_fts WHERE text LIKE '%hidden-not-indexed%'`).get().n, 0);

    assert.equal(second.remaining, 2);
    for (const query of ['ascii-needle-row3', '中文检索row4', 'say "quoted"', 'C:\\path\\file', 'tool-result-row5', '对象row1']) {
      const wanted = authoritativeIds(fx.store, session.id, query);
      assert.ok(wanted.length >= 1, query);
      assert.deepEqual(fx.store.listHistory(session.id, { query }).messages.map((row) => row.id), wanted, query);
    }
    assert.equal(fx.store.listHistory(session.id, { query: fatArg.slice(0, 24) }).messages.length, 0);
    assert.equal(fx.store.listHistory(session.id, { query: imagePayload.slice(0, 24) }).messages.length, 0);
  } finally {
    fx.close();
  }
});

test('backfill reads pending rows inside the write transaction and indexes the fresher body [AC:pg18-v44-bootstrap#AC-3]', () => {
  const fx = open();
  const original = SessionStore.prototype.transaction;
  let sawSelectInTransaction = false;
  try {
    const session = fx.store.createSession({ title: 'race', mode: 'chat', agentId: 'bot' });
    const id = rawAppend(fx.store, session.id, 1, [{ type: 'text', text: 'stale-body-marker' }]);
    const originalPrepare = fx.store.db.prepare.bind(fx.store.db);
    fx.store.db.prepare = (sql, ...rest) => {
      const stmt = originalPrepare(sql, ...rest);
      if (typeof sql === 'string' && sql.includes('WHERE search_text IS NULL ORDER BY rowid')) {
        const originalAll = stmt.all.bind(stmt);
        stmt.all = (...args) => {
          if (fx.store.db.isTransaction) sawSelectInTransaction = true;
          return originalAll(...args);
        };
      }
      return stmt;
    };
    SessionStore.prototype.transaction = function (fn) {
      return original.call(this, () => {
        const parts = [{ type: 'text', text: 'fresh-body-marker' }];
        this.db.prepare(`UPDATE session_messages SET parts_json = ? WHERE id = ?`).run(JSON.stringify(parts), id);
        this.db.prepare(`DELETE FROM session_history_fts WHERE message_id = ?`).run(id);
        this.db.prepare(`INSERT INTO session_history_fts(message_id, session_id, text) VALUES(?, ?, ?)`)
          .run(id, session.id, extractSearchableText(parts));
        return fn();
      });
    };
    const result = fx.store.backfillSearchText({ batchSize: 10 });
    assert.equal(sawSelectInTransaction, true);
    assert.equal(result.updated, 1);
    assert.equal(result.remaining, 0);
    assert.equal(searchText(fx.store.db, id), 'fresh-body-marker');
    assert.equal(ftsText(fx.store.db, id), 'fresh-body-marker');
    const payload = fx.store.db.prepare(`SELECT parts_json FROM session_messages WHERE id = ?`).get(id).parts_json;
    assert.equal(String(payload).includes('fresh-body-marker'), true);
    assert.equal(fx.store.listHistory(session.id, { query: 'fresh-body-marker' }).messages[0].id, id);
    assert.equal(fx.store.listHistory(session.id, { query: 'stale-body-marker' }).messages.length, 0);
    assert.equal(fx.store.backfillSearchText().remaining, 0);
  } finally {
    SessionStore.prototype.transaction = original;
    fx.close();
  }
});

test('indexed message delete uses a rowid equality plan [AC:pg18-v44-bootstrap#AC-4]', () => {
  const fx = open();
  try {
    const detail = fx.store.db.prepare(`EXPLAIN QUERY PLAN ${HISTORY_FTS_ROW_DELETE_SQL}`).all()
      .map((row) => row.detail)
      .join('\n');
    const scan = fx.store.db.prepare(`EXPLAIN QUERY PLAN DELETE FROM session_history_fts WHERE message_id = ?`).all()
      .map((row) => row.detail)
      .join('\n');
    assert.equal(detail, 'SCAN session_history_fts VIRTUAL TABLE INDEX 0:=');
    assert.equal(scan, 'SCAN session_history_fts VIRTUAL TABLE INDEX 0:');
  } finally {
    fx.close();
  }
});
