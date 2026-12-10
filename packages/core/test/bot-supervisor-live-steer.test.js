import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { SqliteStateStore } from '../dist/storage.js';
import { BotGoalService } from '../dist/bots/goals/service.js';
import { tickBotGoals } from '../dist/bots/goals/scheduler.js';
import { createGoalExecutionAdapters } from '../dist/bots/goals/adapters.js';
import { createSteeredGoalAdapters, sessionGoalSteerExecution } from '../dist/bots/goals/runtime-dispatch.js';
import { createGoalStackTool } from '../dist/bots/goals/stack-tool.js';

function openStore(t, prefix) {
  const dir = createTempDir(t, prefix);
  const store = new SqliteStateStore(join(dir, 'db'));
  t.after(() => { store.db.close(); });
  return store;
}

function hostFor(store, parent) {
  const runs = [];
  const cancelled = [];
  const running = new Set();
  const service = new BotGoalService(store, Date.now, parent.id);
  const host = {
    store,
    isRunning: id => running.has(id),
    cancel(id) { cancelled.push(id); running.delete(id); },
    run(id) { runs.push(id); running.add(id); return new Promise(() => {}); },
    capabilities: () => ({ registeredTools: ['read_file', 'spawn_subagent'], enabledStrategies: ['direct', 'subagent', 'orchestrator'] }),
  };
  return { host, service, runs, cancelled, running };
}

function canonicalParent(store) {
  return store.createSession({
    title: 'Bot', mode: 'chat', agentId: 'general',
    metadata: { canonicalBotChat: true, botId: 'b', permissionMode: 'ask', allowedTools: ['read_file', 'spawn_subagent'], userId: 'owner' },
  });
}

function patchGoal(store, goalId, patch) {
  const snap = store.getDaemonControl('bot_goals:b');
  const goal = snap.goals.find(item => item.id === goalId);
  Object.assign(goal, patch);
  store.setDaemonControl('bot_goals:b', snap);
  return goal;
}

test('queued goal spawns a background child in the requested task mode', async (t) => {
  const store = openStore(t, 'goal-live-mode-');
  const parent = canonicalParent(store);
  const { host, service, runs } = hostFor(store, parent);
  const created = service.create({ botId: 'b', sessionId: parent.id, title: 'Research', objective: 'Map the failure', resumeRequested: true });
  patchGoal(store, created.id, { desiredTaskMode: 'deep_research', strategy: 'subagent' });
  await tickBotGoals(host);
  assert.equal(runs.length, 1);
  const child = store.getSession(runs[0]);
  assert.equal(child.mode, 'subagent');
  assert.equal(child.background, true);
  assert.equal(child.parentSessionId, parent.id);
  assert.equal(child.metadata.taskRunMode, 'deep_research');
  assert.equal(child.metadata.taskRunModeBound, undefined);
  assert.equal(service.get('b', created.id).status, 'running');
});

function runningChild(store, parent, service, goal, running) {
  const child = store.createSession({
    title: 'worker', mode: 'subagent', agentId: 'general', parentSessionId: parent.id, background: true,
    metadata: { userId: parent.metadata.userId, botId: 'b', botGoalId: goal.id, botGoalScopeSessionId: parent.id },
  });
  const execution = service.claim('b', goal.id, { strategy: 'subagent' });
  service.updateExecution('b', execution.id, { sessionId: child.id, runRef: `session:${child.id}` });
  running.add(child.id);
  return { child, execution };
}

test('matching pending steer is delivered once and cleared without restarting the child', async (t) => {
  const store = openStore(t, 'goal-live-steer-');
  const parent = canonicalParent(store);
  const { host, service, runs, cancelled, running } = hostFor(store, parent);
  const created = service.create({ botId: 'b', sessionId: parent.id, title: 'Fix', objective: 'Fix the check' });
  const { child, execution } = runningChild(store, parent, service, created, running);
  const before = service.get('b', created.id);
  patchGoal(store, created.id, { pendingSteer: { text: 'narrow the search', fence: execution.fence, nonce: 'n-live' } });
  await tickBotGoals(host);
  await tickBotGoals(host);
  const inbox = store.listUnclaimedInbox(child.id).filter(item => item.text.startsWith('[supervisor directive]'));
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].text, '[supervisor directive] narrow the search');
  assert.equal(inbox[0].role, 'system');
  assert.equal(inbox[0].key, `goal-steer:${created.id}:${before.revision}:${'n-live'}`);
  const saved = service.get('b', created.id);
  assert.equal(saved.pendingSteer, undefined);
  assert.equal(saved.revision, before.revision);
  assert.equal(saved.status, 'running');
  assert.deepEqual(cancelled, []);
  assert.deepEqual(runs, []);
  assert.equal(store.getSession(child.id).status !== 'cancelled', true);
});

test('stale pending steer is dropped and never reaches the newer child', async (t) => {
  const store = openStore(t, 'goal-stale-steer-');
  const parent = canonicalParent(store);
  const { host, service, cancelled, running } = hostFor(store, parent);
  const created = service.create({ botId: 'b', sessionId: parent.id, title: 'Fix', objective: 'Fix the check' });
  const { child, execution } = runningChild(store, parent, service, created, running);
  const before = service.get('b', created.id).revision;
  patchGoal(store, created.id, { pendingSteer: { text: 'use the old plan', fence: execution.fence + 1, nonce: 'n-stale' } });
  await tickBotGoals(host);
  assert.deepEqual(store.listUnclaimedInbox(child.id), []);
  const snap = store.getDaemonControl('bot_goals:b');
  assert.equal(snap.goals.find(item => item.id === created.id).pendingSteer, undefined);
  assert.ok(snap.events.some(event => event.type === 'steer_dropped' && event.goalId === created.id));
  assert.equal(service.get('b', created.id).revision, before);
  assert.deepEqual(cancelled, []);
});

test('session-backed adapters deliver steer through the runtime dispatch wiring', async (t) => {
  const store = openStore(t, 'goal-adapter-steer-');
  const child = store.createSession({ title: 'worker', mode: 'subagent', agentId: 'general', metadata: { botId: 'b' } });
  const capabilities = { registeredTools: ['spawn_subagent'], enabledStrategies: ['direct', 'subagent', 'orchestrator', 'swarm'] };
  const adapters = createGoalExecutionAdapters({
    getCapabilities: async () => capabilities,
    runSessionExecution: async () => ({ status: 'waiting', content: 'started' }),
    invokeAuthorizedTool: async () => ({ ok: true, content: '{}' }),
    steerExecution: sessionGoalSteerExecution(store),
  });
  assert.equal(await adapters.steer(`session:${child.id}`, 'subagent', 'look at the logs'), true);
  assert.equal(await adapters.steer(child.id, 'direct', 'stay on the parent'), true);
  assert.equal(await adapters.steer('swarm-1', 'swarm', 'do not deliver'), false);
  const wired = createSteeredGoalAdapters({
    store,
    getCapabilities: async () => capabilities,
    runSessionExecution: async () => ({ status: 'waiting', content: 'started' }),
    invokeAuthorizedTool: async () => ({ ok: true, content: '{}' }),
  });
  assert.equal(await wired.steer(`session:${child.id}`, 'orchestrator', 'keep the plan'), true);
  const texts = store.listUnclaimedInbox(child.id).map(item => item.text);
  assert.deepEqual(texts, ['look at the logs', 'stay on the parent', 'keep the plan']);
});

test('queued idle skip notices desiredTaskMode and pendingSteer immediately', async (t) => {
  const store = openStore(t, 'goal-idle-steer-');
  const parent = canonicalParent(store);
  const { host, service, runs } = hostFor(store, parent);
  const message = store.appendMessage(parent.id, 'user', [{ type: 'text', text: '解释一下排队目标' }]);
  const created = service.create({
    botId: 'b', sessionId: parent.id, title: '解释', objective: '解释一下排队目标', sourceMessageId: message.id,
  });
  const fold = store.foldMessages.bind(store);
  let folds = 0;
  store.foldMessages = (id) => { if (id === parent.id) folds += 1; return fold(id); };
  await tickBotGoals(host);
  await tickBotGoals(host);
  assert.equal(folds, 1);
  assert.equal(runs.length, 0);
  patchGoal(store, created.id, { desiredTaskMode: 'deep_research' });
  await tickBotGoals(host);
  assert.equal(folds, 2);
  assert.equal(service.get('b', created.id).status, 'queued');
  patchGoal(store, created.id, { pendingSteer: { text: 'add a source', nonce: 'n-queue' } });
  await tickBotGoals(host);
  assert.equal(folds, 3);
  assert.equal(runs.length, 0);
  assert.equal(service.get('b', created.id).status, 'queued');
});

test('goal_stack live steer followed by scheduler tick delivers once without duplicates', async (t) => {
  const store = openStore(t, 'goal-stack-dedup-steer-');
  const parent = canonicalParent(store);
  const { host, service, running } = hostFor(store, parent);
  const created = service.create({ botId: 'b', sessionId: parent.id, title: 'Audit', objective: 'Audit logs' });
  const { child } = runningChild(store, parent, service, created, running);
  const tool = createGoalStackTool({ store, cancelSession: () => {} });
  const res = await tool.execute({ session: parent }, { action: 'retarget', target: 'g1', steer: '先查最近一小时' });
  assert.equal(res.ok, true, res.content);
  assert.equal(service.get('b', created.id).pendingSteer, undefined);
  await tickBotGoals(host);
  await tickBotGoals(host);
  const items = store.listUnclaimedInbox(child.id).filter(item => item.text.includes('先查最近一小时'));
  assert.equal(items.length, 1);
  assert.equal(items[0].text, '[supervisor directive] 先查最近一小时');
});
