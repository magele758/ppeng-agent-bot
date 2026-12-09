import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStateStore } from '../dist/storage.js';
import { createBot } from '../dist/bots/bot-facade.js';
import { resolveBotPrincipal, dispatchBotTask, tickBotWork } from '../dist/bots/bot-work.js';
import { resumeParkedBotWork } from '../dist/bots/bot-work-waits.js';
import { createToolServices } from '../dist/runtime/tool-services.js';
import { ensureDurableWaitSchema } from '../dist/waits/store.js';

const log = { warn() {}, info() {}, debug() {}, error() {} };
const ACTIVE_WAIT_SQL = "SELECT payload FROM agent_waits WHERE status IN ('waiting', 'ready', 'blocked')";

function openStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bot-work-wait-perf-'));
  const store = new SqliteStateStore(join(dir, 'state.db'));
  t.after(() => {
    try { store.db.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store };
}

function hostFor(store, runSession) {
  return {
    store,
    log,
    runImageRetention: async () => {},
    wakeAllAutonomousSessions() {},
    wakeAgentSessions() {},
    runSession,
  };
}

function servicesFor(store, dir) {
  return createToolServices({
    store,
    stateDir: dir,
    resolveSkillLoad: async () => ({}),
    resolveSkillSearch: async () => ({ content: '' }),
    unblockDependentTasks: async () => {},
    spawnSubagent: async () => '',
    spawnTeammate: async () => '',
    startBackgroundJob: async (sessionId, command) => store.createBackgroundJob({ sessionId, command, status: 'running' }),
  });
}

function settle() {
  return new Promise((resolve) => setImmediate(resolve));
}

function endTurnOnBackground(store, id) {
  const session = store.getSession(id);
  store.updateSession(id, {
    status: 'idle',
    metadata: { ...session.metadata, outcome: { kind: 'idle', reason: 'stop_at:bg_run' } },
  });
  store.appendMessage(id, 'assistant', [{ type: 'text', text: 'background command started' }]);
  return store.getSession(id);
}

async function dispatch(host, principal, input) {
  const boss = createBot(host, { name: 'Boss ' + input });
  const worker = createBot(host, { name: 'Worker ' + input });
  return dispatchBotTask(host, { principal, requesterBotId: boss.id, targetBotId: worker.id, input });
}

async function parkOwnedJob(t, input) {
  const fx = openStore(t);
  const services = servicesFor(fx.store, fx.dir);
  let sessionId;
  let parked;
  const host = hostFor(fx.store, async (id) => {
    sessionId = id;
    parked = await services.startBackgroundJob(id, 'sleep 30');
    return endTurnOnBackground(fx.store, id);
  });
  await dispatch(host, resolveBotPrincipal(fx.store), input);
  await tickBotWork(host);
  await settle();
  return { fx, sessionId, parked };
}

function planText(store, sql) {
  return store.db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map((row) => String(row.detail)).join('\n');
}

function watchSql(store) {
  const sqls = [];
  const prepare = store.db.prepare.bind(store.db);
  store.db.prepare = (sql) => {
    sqls.push(String(sql));
    return prepare(sql);
  };
  return sqls;
}

function watchGets(store) {
  const seen = [];
  const orig = store.getSession.bind(store);
  store.getSession = (id) => {
    seen.push(id);
    return orig(id);
  };
  return seen;
}

function insertWait(store, id, status, owner, payloadText) {
  const payload = payloadText ?? JSON.stringify({
    id,
    owner,
    status,
    principal: 'p',
    spec: { source: 'example', ref: 'r', condition: { op: 'eq', field: 'status', value: 'completed' } },
    checks: 0,
    createdAt: 1,
    updatedAt: 1,
  });
  store.db.prepare('INSERT INTO agent_waits(id,owner_key,status,payload) VALUES(?,?,?,?)').run(id, 'owner-' + id, status, payload);
}

function setWaitStatus(store, waitId, status) {
  const row = store.db.prepare('SELECT payload FROM agent_waits WHERE id=?').get(waitId);
  const payload = JSON.parse(String(row.payload));
  payload.status = status;
  store.db.prepare('UPDATE agent_waits SET status=?, payload=? WHERE id=?').run(status, JSON.stringify(payload), waitId);
}

function messagesText(store, sessionId) {
  return store.listMessages(sessionId).flatMap((message) => message.parts.map((part) => part.type === 'text' ? part.text : '')).join('\n');
}

test('active wait lookup uses idx_agent_wait_status and never scans sessions', (t) => {
  const { store } = openStore(t);
  ensureDurableWaitSchema(store.db);
  const detail = planText(store, ACTIVE_WAIT_SQL);
  assert.match(detail, /idx_agent_wait_status/);
  assert.doesNotMatch(detail, /SCAN/);
  assert.doesNotMatch(detail, /sessions/);
});

test('resume with 100 bulky sessions and no active waits does not scan sessions', async (t) => {
  const { store } = openStore(t);
  const blob = 'x'.repeat(4096);
  for (let i = 0; i < 100; i += 1) {
    store.createSession({
      title: 'bulk-' + i,
      mode: 'chat',
      agentId: 'general',
      metadata: { botWorkDurableWait: 'wait-missing-' + i, blob },
    });
  }
  ensureDurableWaitSchema(store.db);
  const sqls = watchSql(store);
  const seen = watchGets(store);
  let calls = 0;
  await resumeParkedBotWork({ store, runSession: async () => { calls += 1; } });
  assert.equal(calls, 0);
  assert.deepEqual(seen, []);
  assert.equal(sqls.some((sql) => /sessions/i.test(sql)), false);
  assert.equal(sqls.includes(ACTIVE_WAIT_SQL), true);
});

test('only deduped non-terminal bot_work session ids are loaded', async (t) => {
  const { store } = openStore(t);
  ensureDurableWaitSchema(store.db);
  const active = store.createSession({ title: 'active', mode: 'chat', agentId: 'general', metadata: {} });
  const other = store.createSession({ title: 'goal', mode: 'chat', agentId: 'general', metadata: {} });
  const done = store.createSession({ title: 'done', mode: 'chat', agentId: 'general', metadata: { botWorkDurableWait: 'wait-done' } });
  const owner = (sessionId) => ({ kind: 'bot_work', id: 'task', revision: 1, sessionId, scopeSessionId: sessionId });
  insertWait(store, 'wait-a', 'waiting', owner(active.id));
  insertWait(store, 'wait-b', 'ready', owner(active.id));
  insertWait(store, 'wait-goal', 'waiting', { kind: 'goal', id: 'g', revision: 1, sessionId: other.id, scopeSessionId: other.id });
  insertWait(store, 'wait-done', 'consumed', owner(done.id));
  insertWait(store, 'wait-bad', 'blocked', owner(active.id), '{');
  const seen = watchGets(store);
  let calls = 0;
  await resumeParkedBotWork({ store, runSession: async () => { calls += 1; } });
  assert.equal(calls, 0);
  assert.deepEqual(seen, [active.id]);
});

test('a waiting bot_work command resumes once it finishes', async (t) => {
  const { fx, sessionId, parked } = await parkOwnedJob(t, 'Resume a waiting command');
  fx.store.updateBackgroundJob(parked.id, 'completed', 'command finished');
  let calls = 0;
  await resumeParkedBotWork({
    store: fx.store,
    runSession: async (id) => { calls += 1; assert.equal(id, sessionId); },
  });
  assert.equal(calls, 1);
  assert.match(messagesText(fx.store, sessionId), /\[wait resumed\]/);
  assert.equal(fx.store.getSession(sessionId).metadata.botWorkDurableWait, undefined);
});

test('a ready bot_work wait resumes without another sessions scan', async (t) => {
  const { fx, sessionId, parked } = await parkOwnedJob(t, 'Resume a ready command');
  fx.store.updateBackgroundJob(parked.id, 'completed', 'command finished');
  setWaitStatus(fx.store, parked.waitId, 'ready');
  const sqls = watchSql(fx.store);
  let calls = 0;
  await resumeParkedBotWork({
    store: fx.store,
    runSession: async (id) => { calls += 1; assert.equal(id, sessionId); },
  });
  assert.equal(calls, 1);
  assert.equal(sqls.some((sql) => /json_type\(metadata_json/.test(sql)), false);
  assert.match(messagesText(fx.store, sessionId), /\[wait resumed\]/);
});

test('consumed, expired, and cancelled bot_work waits are skipped', async (t) => {
  const { fx, sessionId, parked } = await parkOwnedJob(t, 'Skip terminal waits');
  fx.store.updateBackgroundJob(parked.id, 'completed', 'command finished');
  for (const status of ['consumed', 'expired', 'cancelled']) {
    setWaitStatus(fx.store, parked.waitId, status);
    const seen = watchGets(fx.store);
    let calls = 0;
    await resumeParkedBotWork({ store: fx.store, runSession: async () => { calls += 1; } });
    assert.equal(calls, 0, status);
    assert.equal(seen.includes(sessionId), false, status);
  }
});
