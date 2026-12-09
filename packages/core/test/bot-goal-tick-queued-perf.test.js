import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStateStore } from '../dist/storage.js';
import { BotGoalService } from '../dist/bots/goals/service.js';
import { tickBotGoals } from '../dist/bots/goals/scheduler.js';

function world(t) {
  const dir = mkdtempSync(join(tmpdir(), 'goal-tick-queued-'));
  const store = new SqliteStateStore(join(dir, 'db'));
  t.after(() => { store.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const parent = store.createSession({
    title: 'Bot', mode: 'chat', agentId: 'general',
    metadata: { canonicalBotChat: true, botId: 'b', permissionMode: 'ask', allowedTools: ['read_file'], userId: 'owner' },
  });
  const service = new BotGoalService(store, Date.now, parent.id);
  const runs = [];
  const running = new Set();
  const host = {
    store,
    isRunning: (id) => running.has(id),
    cancel() {},
    run(id) { runs.push(id); running.add(id); return new Promise(() => {}); },
    capabilities: () => ({ registeredTools: ['read_file', 'spawn_subagent'], enabledStrategies: ['direct', 'subagent'] }),
  };
  for (let i = 0; i < 24; i++) store.appendMessage(parent.id, 'user', [{ type: 'text', text: `背景 ${i}` }]);
  const fold = store.foldMessages.bind(store);
  const prepare = store.db.prepare.bind(store.db);
  const counts = { folds: 0, jsonValid: 0, childLoads: 0 };
  store.foldMessages = (id) => { if (id === parent.id) counts.folds += 1; return fold(id); };
  store.db.prepare = (sql) => {
    const text = String(sql);
    if (text.includes('json_valid(metadata_json)')) counts.jsonValid += 1;
    if (text.includes('created_at, metadata_json FROM sessions WHERE parent_session_id = ?')) counts.childLoads += 1;
    return prepare(sql);
  };
  const createSkipped = (n) => {
    const goals = [];
    for (let i = 0; i < n; i++) {
      const message = store.appendMessage(parent.id, 'user', [{ type: 'text', text: `解释一下第${i}次排队` }]);
      goals.push(service.create({
        botId: 'b', sessionId: parent.id, title: `解释 ${i}`, objective: `解释一下第${i}次排队`, sourceMessageId: message.id,
      }));
    }
    return goals;
  };
  return { store, parent, service, host, runs, counts, createSkipped };
}

test('ten skipped queued goals fold the parent once, then idle ticks fold nothing', async (t) => {
  const { host, counts, createSkipped, runs, service } = world(t);
  createSkipped(10);
  await tickBotGoals(host);
  assert.equal(counts.folds, 1);
  assert.equal(counts.jsonValid, 0);
  assert.equal(counts.childLoads, 1);
  assert.equal(runs.length, 0);
  assert.equal(service.list('b').filter((goal) => goal.status === 'queued').length, 10);
  await tickBotGoals(host);
  await tickBotGoals(host);
  assert.equal(counts.folds, 1);
  assert.equal(counts.childLoads, 1);
  assert.equal(counts.jsonValid, 0);
  assert.equal(runs.length, 0);
});

test('appending a parent message invalidates the queued idle skip', async (t) => {
  const { host, store, parent, counts, createSkipped, runs, service } = world(t);
  createSkipped(1);
  await tickBotGoals(host);
  await tickBotGoals(host);
  assert.equal(counts.folds, 1);
  assert.equal(runs.length, 0);
  store.appendMessage(parent.id, 'user', [{ type: 'text', text: '再补充一句背景' }]);
  await tickBotGoals(host);
  assert.equal(counts.folds, 2);
  assert.equal(runs.length, 0);
  assert.equal(service.list('b')[0].status, 'queued');
});

test('a new deferred child invalidates the skip and dispatches once', async (t) => {
  const { host, store, parent, counts, createSkipped, runs, service } = world(t);
  createSkipped(1);
  const goal = service.list('b')[0];
  await tickBotGoals(host);
  await tickBotGoals(host);
  assert.equal(counts.folds, 1);
  assert.equal(runs.length, 0);
  store.createSession({
    title: 'deferred', mode: 'subagent', agentId: 'general', parentSessionId: parent.id,
    metadata: { botId: 'b', botGoalId: goal.id, botGoalScopeSessionId: parent.id },
  });
  await tickBotGoals(host);
  assert.equal(runs.length, 1);
  assert.equal(service.get('b', goal.id).status, 'running');
  assert.equal(counts.folds, 2);
});

test('resumeRequested invalidates the skip and starts the queued goal', async (t) => {
  const { host, store, counts, createSkipped, runs, service } = world(t);
  createSkipped(1);
  const goal = service.list('b')[0];
  await tickBotGoals(host);
  await tickBotGoals(host);
  assert.equal(counts.folds, 1);
  assert.equal(runs.length, 0);
  const snap = store.getDaemonControl('bot_goals:b');
  snap.goals.find((item) => item.id === goal.id).resumeRequested = true;
  store.setDaemonControl('bot_goals:b', snap);
  await tickBotGoals(host);
  assert.equal(runs.length, 1);
  assert.equal(service.get('b', goal.id).status, 'running');
  assert.equal(service.get('b', goal.id).resumeRequested, false);
});
