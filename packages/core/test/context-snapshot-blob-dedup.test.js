import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { SqliteStateStore } from '../dist/storage.js';
import { LATEST_SCHEMA_VERSION } from '../dist/stores/migrations/index.js';

const TOOLS_CHARS = 118_000;
const BLOB_MIN_CHARS = 2048;
const RETENTION = 50;

function closeQuiet(store) {
  try {
    store?.db?.close();
  } catch {
    /* second close throws once the handle is already shut */
  }
}

function openStore(t, prefix) {
  const open = [];
  t.after(() => {
    for (const store of open) closeQuiet(store);
  });
  const dir = createTempDir(t, prefix);
  const dbPath = join(dir, 'state.sqlite');
  const store = new SqliteStateStore(dbPath);
  open.push(store);
  return {
    dbPath,
    get store() {
      return open.at(-1);
    },
    reopen() {
      closeQuiet(open.at(-1));
      const next = new SqliteStateStore(dbPath);
      open.push(next);
      return next;
    }
  };
}

function block(id, kind, text) {
  return {
    id,
    kind,
    label: kind,
    tokens: text.length,
    text,
    chars: text.length,
    pinned: false,
    disposition: 'keep'
  };
}

function scalar(db, sql, ...params) {
  const row = db.prepare(sql).get(...params);
  return Number(Object.values(row ?? {})[0] ?? 0);
}

function session(store, title) {
  return store.createSession({ title, mode: 'chat', agentId: 'general', summary: '' });
}

function assertHydrated(actual, expected) {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < expected.length; i += 1) {
    assert.equal(actual[i].id, expected[i].id);
    assert.equal(actual[i].kind, expected[i].kind);
    assert.equal(actual[i].text, expected[i].text);
    assert.equal(actual[i].chars, expected[i].text.length);
  }
}

test('dedupes one 118KB tools block across 31 turns', (t) => {
  const { store } = openStore(t, 'ctx-blob-dedup-');
  const row = session(store, 'dedup-31');
  const toolsText = 'T'.repeat(TOOLS_CHARS);
  assert.ok(toolsText.length >= BLOB_MIN_CHARS);

  const expected = [];
  for (let turn = 1; turn <= 31; turn += 1) {
    const blocks = [
      block('tools', 'tools', toolsText),
      block(`user-${turn}`, 'user', `user-${turn}`),
      block(`assistant-${turn}`, 'assistant', `assistant-${turn}`)
    ];
    expected.push(blocks);
    store.appendContextSnapshot(row.id, blocks);
  }

  assert.equal(scalar(store.db, 'SELECT MAX(version) AS n FROM schema_version'), LATEST_SCHEMA_VERSION);
  assert.equal(scalar(store.db, 'SELECT COUNT(*) AS n FROM context_snapshot_blobs'), 1);
  assert.equal(scalar(store.db, 'SELECT COUNT(*) AS n FROM context_snapshot_blob_refs'), 31);
  assert.equal(
    scalar(store.db, 'SELECT COUNT(DISTINCT digest) AS n FROM context_snapshot_blob_refs'),
    1
  );
  const trigger = store.db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'context_stack_snapshots_ad'`)
    .get();
  assert.match(String(trigger?.sql ?? ''), /context_snapshot_blobs/);

  const storedChars = scalar(
    store.db,
    `SELECT COALESCE(SUM(length(blocks_json)), 0) AS n
     FROM context_stack_snapshots WHERE session_id = ?`,
    row.id
  );
  const inlineBudget = 31 * TOOLS_CHARS * 0.15;
  assert.ok(
    storedChars < inlineBudget,
    `blocks_json totals ${storedChars} chars, budget ${inlineBudget}`
  );

  const listed = store.listContextSnapshots(row.id);
  assert.equal(listed.length, 31);
  for (let i = 0; i < listed.length; i += 1) {
    assertHydrated(listed[i].blocks, expected[i]);
  }
});

test('reopening the store dedupes the latest snapshot and hydrates textRef blocks', (t) => {
  const handle = openStore(t, 'ctx-blob-reopen-');
  const row = session(handle.store, 'reopen');
  const toolsText = 'R'.repeat(TOOLS_CHARS);
  const first = [
    block('tools', 'tools', toolsText),
    block('user-first', 'user', 'first-turn')
  ];
  const latest = [
    block('tools', 'tools', toolsText),
    block('user-latest', 'user', 'latest-turn')
  ];
  handle.store.appendContextSnapshot(row.id, first);
  const saved = handle.store.appendContextSnapshot(row.id, latest);
  assert.equal(scalar(handle.store.db, 'SELECT COUNT(*) AS n FROM context_snapshot_blobs'), 1);
  assert.equal(
    scalar(handle.store.db, 'SELECT COUNT(*) AS n FROM context_stack_snapshots WHERE session_id = ?', row.id),
    2
  );

  const reopened = handle.reopen();
  const again = reopened.appendContextSnapshot(row.id, latest);
  assert.equal(again.id, saved.id);
  assert.equal(
    scalar(reopened.db, 'SELECT COUNT(*) AS n FROM context_stack_snapshots WHERE session_id = ?', row.id),
    2
  );
  assert.equal(scalar(reopened.db, 'SELECT COUNT(*) AS n FROM context_snapshot_blobs'), 1);

  const listed = reopened.listContextSnapshots(row.id);
  assert.equal(listed.length, 2);
  assert.equal(listed[1].id, saved.id);
  assertHydrated(listed[0].blocks, first);
  assertHydrated(listed[1].blocks, latest);
  assertHydrated(again.blocks, latest);
});

test('legacy inline blocks coexist with v43 textRef rows', (t) => {
  const { store } = openStore(t, 'ctx-blob-legacy-');
  const row = session(store, 'legacy');
  const legacyText = `legacy-${'L'.repeat(3000)}`;
  assert.ok(legacyText.length > BLOB_MIN_CHARS);
  const legacyBlocks = [block('legacy', 'user', legacyText)];
  store.db
    .prepare(
      `INSERT INTO context_stack_snapshots (id, session_id, turn_index, created_at, blocks_json)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run('legacy-snap', row.id, 1, '2020-01-01T00:00:00.000Z', JSON.stringify(legacyBlocks));

  const largeText = `v43-${'V'.repeat(3000)}`;
  const modern = [block('modern', 'tools', largeText)];
  const saved = store.appendContextSnapshot(row.id, modern);

  const legacyRaw = store.db
    .prepare('SELECT blocks_json FROM context_stack_snapshots WHERE id = ?')
    .get('legacy-snap');
  const modernRaw = store.db
    .prepare('SELECT blocks_json FROM context_stack_snapshots WHERE id = ?')
    .get(saved.id);
  assert.equal(String(legacyRaw.blocks_json).includes(legacyText), true);
  assert.equal(String(modernRaw.blocks_json).includes(largeText), false);
  assert.equal(String(modernRaw.blocks_json).includes('textRef'), true);
  assert.equal(
    scalar(store.db, 'SELECT COUNT(*) AS n FROM context_snapshot_blobs WHERE content = ?', legacyText),
    0
  );
  assert.equal(
    scalar(store.db, 'SELECT COUNT(*) AS n FROM context_snapshot_blobs WHERE content = ?', largeText),
    1
  );

  const listed = store.listContextSnapshots(row.id);
  assert.equal(listed.length, 2);
  const legacy = listed.find((snap) => snap.id === 'legacy-snap');
  const current = listed.find((snap) => snap.id === saved.id);
  assert.ok(legacy);
  assert.ok(current);
  assertHydrated(legacy.blocks, legacyBlocks);
  assertHydrated(current.blocks, modern);
});

test('deleting a session and pruning past 50 snapshots drops only orphan blobs', (t) => {
  const { store } = openStore(t, 'ctx-blob-gc-');
  const sessionA = session(store, 'unique-owner');
  const sessionB = session(store, 'shared-owner');
  const uniqueA = `A-unique-${'a'.repeat(2200)}`;
  const common = `shared-${'c'.repeat(2200)}`;
  assert.ok(uniqueA.length > BLOB_MIN_CHARS);
  assert.ok(common.length > BLOB_MIN_CHARS);
  store.appendContextSnapshot(sessionA.id, [
    block('unique-a', 'user', uniqueA),
    block('common', 'tools', common)
  ]);
  store.appendContextSnapshot(sessionB.id, [
    block('common', 'tools', common),
    block('note', 'assistant', 'kept-inline')
  ]);
  assert.equal(store.deleteSession(sessionA.id), true);

  assert.equal(
    scalar(store.db, 'SELECT COUNT(*) AS n FROM context_snapshot_blobs WHERE content = ?', uniqueA),
    0
  );
  assert.equal(
    scalar(store.db, 'SELECT COUNT(*) AS n FROM context_snapshot_blobs WHERE content = ?', common),
    1
  );
  const shared = store.db
    .prepare('SELECT content FROM context_snapshot_blobs WHERE content = ?')
    .get(common);
  assert.equal(shared.content, common);
  const kept = store.listContextSnapshots(sessionB.id);
  assert.equal(kept.length, 1);
  assertHydrated(kept[0].blocks, [
    block('common', 'tools', common),
    block('note', 'assistant', 'kept-inline')
  ]);

  const sessionC = session(store, 'retention');
  const uniqueText = (index) => `turn-${String(index).padStart(2, '0')}-${'x'.repeat(2100)}`;
  for (let i = 0; i < RETENTION + 1; i += 1) {
    store.appendContextSnapshot(sessionC.id, [block(`u${i}`, 'user', uniqueText(i))]);
  }
  const retained = store.listContextSnapshots(sessionC.id);
  assert.equal(retained.length, RETENTION);
  assert.equal(retained[0].blocks[0].text, uniqueText(1));
  assert.equal(
    scalar(store.db, 'SELECT COUNT(*) AS n FROM context_snapshot_blobs WHERE content = ?', uniqueText(0)),
    0
  );
  assert.equal(
    scalar(store.db, 'SELECT COUNT(*) AS n FROM context_snapshot_blobs WHERE content = ?', uniqueText(1)),
    1
  );
  assert.equal(
    scalar(store.db, 'SELECT COUNT(*) AS n FROM context_snapshot_blobs WHERE content = ?', common),
    1
  );
});
