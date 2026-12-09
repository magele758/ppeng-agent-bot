import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { SqliteStateStore } from '../../../packages/core/dist/storage.js';
import { json } from '../dist/http-utils.js';
import { sessionsRoutes } from '../dist/routes/sessions.js';

function responseCapture() {
  const headers: Record<string, string> = {};
  let body = '';
  const response = {
    statusCode: 200,
    setHeader(key: string, value: string) {
      headers[key.toLowerCase()] = value;
    },
    end(value = '') {
      body = value;
    }
  };
  return { response, read: () => ({ status: response.statusCode, headers, body }) };
}

function makeSqliteRuntime(store: SqliteStateStore) {
  let listCalls = 0;
  const runtime = {
    store,
    getStateVersion: () => store.stateVersion,
    listSessions: () => {
      listCalls += 1;
      return store.listSessions();
    }
  };
  const route = sessionsRoutes(runtime as never).find(
    (r) => r.method === 'GET' && r.pattern === '/api/sessions'
  );
  assert.ok(route);
  const call = async (
    query: string,
    opts?: { etag?: string; auth?: Record<string, unknown> }
  ) => {
    const cap = responseCapture();
    const headers: Record<string, string> = {};
    if (opts?.etag) headers['if-none-match'] = opts.etag;
    await route.handler({
      request: { headers },
      response: cap.response,
      url: new URL('http://local/api/sessions' + query),
      auth: opts?.auth ?? { isolate: false, labProxy: false, user: null }
    } as never);
    return cap.read();
  };
  return { runtime, call, getListCalls: () => listCalls };
}

test('json() emits compact single-line JSON without pretty-print whitespace', () => {
  const cap = responseCapture();
  const payload = { sessions: [{ id: 's1', metadata: { botId: 'b1', favorited: true } }] };
  json(cap.response as never, 200, payload);
  const res = cap.read();
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(res.body, JSON.stringify(payload));
  assert.ok(!res.body.includes('\n'));
});

test('GET /api/sessions?view=summary caches by SQLite revision, isolates per user, and invalidates on updates', async () => {
  const store = new SqliteStateStore(':memory:');
  try {
    const sA = store.createSession({
      title: 'Alpha chat',
      mode: 'chat',
      agentId: 'general',
      metadata: { userId: 'alice', tenantId: 't1', eventLog: 'x'.repeat(20_000) }
    });
    store.createSession({
      title: 'Beta chat',
      mode: 'chat',
      agentId: 'general',
      metadata: { userId: 'bob', tenantId: 't1' }
    });

    const { call, getListCalls } = makeSqliteRuntime(store);
    const aliceAuth = { isolate: true, labProxy: true, user: { id: 'alice', tenantId: 't1' } };
    const bobAuth = { isolate: true, labProxy: true, user: { id: 'bob', tenantId: 't1' } };

    // 1st GET ?view=summary -> calls listSessions once, returns 200 + summary ETag + compact JSON
    const first = await call('?view=summary', { auth: aliceAuth });
    assert.equal(first.status, 200);
    assert.equal(getListCalls(), 1);
    assert.match(first.headers.etag ?? '', /^W\/"summary-[0-9a-f]+"$/);
    assert.ok(!first.body.includes('\n'));
    assert.ok(!first.body.includes('eventLog'));
    const firstData = JSON.parse(first.body) as { sessions: Array<{ id: string; title: string; status: string }> };
    assert.deepEqual(firstData.sessions.map((s) => s.id), [sA.id]);

    // 2nd GET ?view=summary with matching If-None-Match -> 304 with 0 additional listSessions calls
    const second = await call('?view=summary', { etag: first.headers.etag, auth: aliceAuth });
    assert.equal(second.status, 304);
    assert.equal(second.body, '');
    assert.equal(second.headers.etag, first.headers.etag);
    assert.equal(getListCalls(), 1);

    // Another tab for same user without If-None-Match -> 200 served from cache (0 additional listSessions calls)
    const secondTab = await call('?view=summary', { auth: aliceAuth });
    assert.equal(secondTab.status, 200);
    assert.equal(secondTab.headers.etag, first.headers.etag);
    assert.equal(getListCalls(), 1);

    // 3rd request from a different isolated user with Alice's ETag -> 200 (no cross-user leakage)
    const bobFirst = await call('?view=summary', { etag: first.headers.etag, auth: bobAuth });
    assert.equal(bobFirst.status, 200);
    assert.notEqual(bobFirst.headers.etag, first.headers.etag);
    assert.equal(getListCalls(), 2);
    const bobData = JSON.parse(bobFirst.body) as { sessions: Array<{ title: string }> };
    assert.deepEqual(bobData.sessions.map((s) => s.title), ['Beta chat']);

    // Bob's repeated poll with Bob's own ETag -> 304 with 0 additional listSessions calls
    const bobSecond = await call('?view=summary', { etag: bobFirst.headers.etag, auth: bobAuth });
    assert.equal(bobSecond.status, 304);
    assert.equal(getListCalls(), 2);

    // Updating via store.updateSession immediately invalidates cache -> 200 + new ETag
    store.updateSession(sA.id, { status: 'running' });
    const afterUpdate = await call('?view=summary', { etag: first.headers.etag, auth: aliceAuth });
    assert.equal(afterUpdate.status, 200);
    assert.notEqual(afterUpdate.headers.etag, first.headers.etag);
    assert.equal(getListCalls(), 3);
    const updatedData = JSON.parse(afterUpdate.body) as { sessions: Array<{ status: string }> };
    assert.equal(updatedData.sessions[0]?.status, 'running');

    // Updating via direct SQL immediately invalidates cache (total_changes) -> 200 + new ETag
    store.db.prepare('UPDATE sessions SET title = ? WHERE id = ?').run('Alpha SQL updated', sA.id);
    const afterSql = await call('?view=summary', { etag: afterUpdate.headers.etag, auth: aliceAuth });
    assert.equal(afterSql.status, 200);
    assert.notEqual(afterSql.headers.etag, afterUpdate.headers.etag);
    assert.equal(getListCalls(), 4);
    const sqlData = JSON.parse(afterSql.body) as { sessions: Array<{ title: string }> };
    assert.equal(sqlData.sessions[0]?.title, 'Alpha SQL updated');

    // Updating non-summary metadata_json (eventLog) without changing visible summary fields
    // invalidates the SQLite revision cache once, preserves ETag -> 304, then re-caches
    store.db
      .prepare('UPDATE sessions SET metadata_json = ? WHERE id = ?')
      .run(JSON.stringify({ userId: 'alice', tenantId: 't1', eventLog: 'y'.repeat(100) }), sA.id);
    const afterHidden = await call('?view=summary', { etag: afterSql.headers.etag, auth: aliceAuth });
    assert.equal(afterHidden.status, 304);
    assert.equal(afterHidden.headers.etag, afterSql.headers.etag);
    assert.equal(getListCalls(), 5);
    const afterHiddenCached = await call('?view=summary', { etag: afterSql.headers.etag, auth: aliceAuth });
    assert.equal(afterHiddenCached.status, 304);
    assert.equal(getListCalls(), 5);
  } finally {
    store.db.close();
  }
});

test('GET /api/sessions?view=summary invalidates when another SQLite connection writes (PRAGMA data_version)', async (t) => {
  const dir = createTempDir(t, 'session-list-perf-');
  const dbPath = join(dir, 'state.sqlite');
  const store = new SqliteStateStore(dbPath);
  const externalDb = new DatabaseSync(dbPath);
  try {
    const s1 = store.createSession({ title: 'Before external write', mode: 'chat', agentId: 'general' });
    const { call, getListCalls } = makeSqliteRuntime(store);

    const first = await call('?view=summary');
    assert.equal(first.status, 200);
    assert.equal(getListCalls(), 1);
    assert.equal((await call('?view=summary', { etag: first.headers.etag })).status, 304);
    assert.equal(getListCalls(), 1);

    externalDb.prepare('UPDATE sessions SET title = ? WHERE id = ?').run('After external write', s1.id);

    const afterExternal = await call('?view=summary', { etag: first.headers.etag });
    assert.equal(afterExternal.status, 200);
    assert.notEqual(afterExternal.headers.etag, first.headers.etag);
    assert.equal(getListCalls(), 2);
    const data = JSON.parse(afterExternal.body) as { sessions: Array<{ title: string }> };
    assert.equal(data.sessions[0]?.title, 'After external write');
  } finally {
    externalDb.close();
    store.db.close();
  }
});

test('GET /api/sessions full list short-circuits 304 before querying when unisolated, and skips unscoped ETag when isolated', async () => {
  const store = new SqliteStateStore(':memory:');
  try {
    store.createSession({
      title: 'Alice full',
      mode: 'chat',
      agentId: 'general',
      metadata: { userId: 'alice', tenantId: 't1' }
    });
    const { call, getListCalls } = makeSqliteRuntime(store);

    const first = await call('');
    assert.equal(first.status, 200);
    assert.equal(getListCalls(), 1);
    assert.equal(first.headers.etag, `W/"${store.stateVersion}"`);

    // Pre-query 304 avoids calling listSessions altogether
    const second = await call('', { etag: first.headers.etag });
    assert.equal(second.status, 304);
    assert.equal(getListCalls(), 1);

    // Isolated full list does not match unscoped state-version ETag
    const bobAuth = { isolate: true, labProxy: true, user: { id: 'bob', tenantId: 't1' } };
    const bobFull = await call('', { etag: first.headers.etag, auth: bobAuth });
    assert.equal(bobFull.status, 200);
    assert.equal(getListCalls(), 2);
    assert.deepEqual((JSON.parse(bobFull.body) as { sessions: unknown[] }).sessions, []);
  } finally {
    store.db.close();
  }
});

test('fake Map-backed runtime without store.db bypasses summary cache and observes live mutations', async () => {
  const rows = new Map<string, { id: string; title: string; status: string; metadata: Record<string, unknown> }>([
    ['s1', { id: 's1', title: 'Initial', status: 'idle', metadata: {} }]
  ]);
  const runtime = {
    getStateVersion: () => 1,
    listSessions: () => [...rows.values()]
  };
  const route = sessionsRoutes(runtime as never).find(
    (r) => r.method === 'GET' && r.pattern === '/api/sessions'
  );
  assert.ok(route);

  const fetchSummary = async (etag?: string) => {
    const cap = responseCapture();
    await route.handler({
      request: { headers: etag ? { 'if-none-match': etag } : {} },
      response: cap.response,
      url: new URL('http://local/api/sessions?view=summary'),
      auth: { isolate: false, labProxy: false, user: null }
    } as never);
    return cap.read();
  };

  const first = await fetchSummary();
  assert.equal(first.status, 200);
  assert.equal((JSON.parse(first.body) as { sessions: Array<{ title: string }> }).sessions[0]?.title, 'Initial');

  rows.set('s1', { id: 's1', title: 'Mutated in place', status: 'running', metadata: {} });
  const second = await fetchSummary(first.headers.etag);
  assert.equal(second.status, 200);
  assert.notEqual(second.headers.etag, first.headers.etag);
  assert.equal((JSON.parse(second.body) as { sessions: Array<{ title: string }> }).sessions[0]?.title, 'Mutated in place');
});

test('summary cache caps query variants at 32 entries while keeping active unfiltered polling hot', async () => {
  const store = new SqliteStateStore(':memory:');
  try {
    store.createSession({ title: 'Needle item', mode: 'chat', agentId: 'general' });
    const { call, getListCalls } = makeSqliteRuntime(store);

    const base = await call('?view=summary');
    assert.equal(base.status, 200);
    assert.equal(getListCalls(), 1);

    for (let i = 0; i < 40; i += 1) {
      await call(`?view=summary&q=query-${i}`);
      // Periodic poll keeps the unfiltered key hot in the LRU map
      if (i % 10 === 0) {
        const hit = await call('?view=summary', { etag: base.headers.etag });
        assert.equal(hit.status, 304);
      }
    }
    const callsAfterStorm = getListCalls();
    assert.equal(callsAfterStorm, 41);

    // Hot unfiltered entry is still cached
    const stillHot = await call('?view=summary', { etag: base.headers.etag });
    assert.equal(stillHot.status, 304);
    assert.equal(getListCalls(), callsAfterStorm);

    // The oldest evicted search query misses the 32-entry cap and recomputes
    const evicted = await call('?view=summary&q=query-0');
    assert.equal(evicted.status, 200);
    assert.equal(getListCalls(), callsAfterStorm + 1);
  } finally {
    store.db.close();
  }
});

test('unrelated table writes (daemon_control) preserve summary cache hit after 50ms stamp window', async () => {
  const store = new SqliteStateStore(':memory:');
  try {
    const s = store.createSession({ title: 'Stable chat', mode: 'chat', agentId: 'general' });
    // Backdate updated_at past the 50ms same-millisecond safety guard.
    store.db.prepare("UPDATE sessions SET updated_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(s.id);
    const { call, getListCalls } = makeSqliteRuntime(store);

    const first = await call('?view=summary');
    assert.equal(first.status, 200);
    assert.equal(getListCalls(), 1);

    // Mutate unrelated daemon_control table (bumps total_changes without touching sessions).
    store.setDaemonControl('unrelated:heartbeat', { tick: 1 });
    const afterUnrelated = await call('?view=summary', { etag: first.headers.etag });
    assert.equal(afterUnrelated.status, 304);
    assert.equal(getListCalls(), 1);

    // Mutating sessions itself invalidates immediately.
    store.updateSession(s.id, { title: 'Renamed chat' });
    const afterRename = await call('?view=summary', { etag: first.headers.etag });
    assert.equal(afterRename.status, 200);
    assert.equal(getListCalls(), 2);
  } finally {
    store.db.close();
  }
});
