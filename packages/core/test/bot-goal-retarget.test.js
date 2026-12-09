import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { SqliteStateStore } from '../dist/storage.js';
import { BotGoalService } from '../dist/bots/goals/service.js';
import { classifyRunningHumanMessage } from '../dist/bots/goals/running-control.js';
import { createGoalStackTool } from '../dist/bots/goals/stack-tool.js';
import { RawAgentRuntime } from '../dist/runtime.js';

function fixture(t) {
  const dir = createTempDir(t, 'bot-goal-retarget-');
  const store = new SqliteStateStore(join(dir, 'state.db'));
  t.after(() => { if (store.db.isOpen) store.db.close(); });
  let now = 1_000_000;
  const service = new BotGoalService(store, () => now);
  const create = (title = 'Fix login', extra = {}) => service.create({ botId: 'b', sessionId: 's', title, objective: title, ...extra });
  return { store, service, create, advance: ms => { now += ms; } };
}

function snapshot(store) {
  return JSON.stringify(store.getDaemonControl('bot_goals:b'));
}

test('queued structural retarget keeps evidence, cost, and attempts', t => {
  const { service, create } = fixture(t);
  const goal = create();
  const execution = service.claim('b', goal.id, { strategy: 'subagent' });
  service.report('b', execution.id, { kind: 'progress', summary: 'half done', evidence: ['log'], costUsd: 1.25 });
  const before = service.get('b', goal.id);
  assert.equal(before.status, 'queued');
  assert.equal(before.attempts, 1);
  const result = service.retarget('b', 'g1', {
    objective: 'New objective', completionCriteria: ['tests pass'], constraintsAppend: ['no prod'],
    strategy: 'swarm', desiredTaskMode: 'deep_research',
  });
  const after = service.get('b', goal.id);
  assert.equal(result.applied, 'queued');
  assert.deepEqual(result.cancelSessionIds, []);
  assert.equal(after.status, 'queued');
  assert.equal(after.resumeRequested, true);
  assert.equal(after.objective, 'New objective');
  assert.equal(after.title, 'New objective');
  assert.deepEqual(after.completionCriteria, ['tests pass']);
  assert.deepEqual(after.constraints, ['no prod']);
  assert.equal(after.strategy, 'swarm');
  assert.equal(after.desiredTaskMode, 'deep_research');
  assert.deepEqual(after.evidence, ['log']);
  assert.equal(after.costUsd, 1.25);
  assert.equal(after.attempts, 1);
  assert.equal(after.revision, before.revision + 1);
});

test('running structural retarget cancels the child and stale-fences the old execution', t => {
  const { store, service, create } = fixture(t);
  const goal = create();
  const execution = service.claim('b', goal.id, { strategy: 'subagent' });
  service.updateExecution('b', execution.id, { sessionId: 'child-1', runRef: 'session:child-1' });
  const saved = store.getDaemonControl('bot_goals:b');
  saved.goals[0].evidence = ['kept'];
  saved.goals[0].costUsd = 3;
  saved.goals[0].attempts = 2;
  store.setDaemonControl('bot_goals:b', saved);
  const result = service.retarget('b', goal.id, { desiredTaskMode: 'planner', objective: 'Retargeted objective' });
  assert.equal(result.applied, 'running-fence');
  assert.deepEqual(result.cancelSessionIds, ['child-1']);
  assert.equal(result.cancelSessionIds.includes('s'), false);
  assert.equal(result.revision, 2);
  const moved = service.get('b', goal.id);
  assert.deepEqual(moved.evidence, ['kept']);
  assert.equal(moved.costUsd, 3);
  assert.equal(moved.attempts, 2);
  assert.equal(moved.desiredTaskMode, 'planner');
  assert.equal(moved.draining, true);
  const queuedSteer = service.retarget('b', goal.id, { steer: '新版优先看超时日志' });
  assert.equal(queuedSteer.applied, 'queued');
  assert.equal(queuedSteer.revision, 2);
  assert.equal(service.get('b', goal.id).pendingSteer.text, '新版优先看超时日志');
  service.report('b', execution.id, { kind: 'progress', summary: 'obsolete', evidence: ['late'] });
  const events = store.getDaemonControl('bot_goals:b').events;
  assert.ok(events.some(event => event.type === 'stale_result'));
  assert.ok(service.get('b', goal.id).evidence.includes('kept'));
});

test('pure steer keeps revision and is idempotent for the same source message', t => {
  const { service, create } = fixture(t);
  const goal = create();
  const execution = service.claim('b', goal.id, { strategy: 'subagent' });
  service.updateExecution('b', execution.id, { sessionId: 'child-1', runRef: 'session:child-1' });
  const first = service.retarget('b', goal.id, { steer: ' 先跑单测再改代码 ' }, { sourceMessageId: 'm1' });
  assert.equal(first.applied, 'running-fence');
  assert.equal(first.revision, 1);
  assert.equal(first.fence, execution.fence);
  assert.equal(first.childSessionId, 'child-1');
  assert.deepEqual(first.cancelSessionIds, []);
  assert.equal(first.goal.pendingSteer.text, '先跑单测再改代码');
  assert.equal(first.goal.pendingSteer.fence, execution.fence);
  const second = service.retarget('b', goal.id, { steer: 'ignore' }, { sourceMessageId: 'm1' });
  assert.equal(second.applied, 'duplicate');
  assert.equal(second.revision, 1);
  assert.equal(service.get('b', goal.id).pendingSteer.nonce, first.goal.pendingSteer.nonce);
  assert.equal(service.get('b', goal.id).revision, 1);
});

test('expectedRevision conflict leaves the snapshot unchanged', t => {
  const { store, service, create } = fixture(t);
  const goal = create();
  const before = snapshot(store);
  const result = service.retarget('b', goal.id, { objective: 'Changed' }, { expectedRevision: 9 });
  assert.equal(result.applied, 'rejected');
  assert.equal(result.reason, 'revision_conflict');
  assert.equal(result.revision, 1);
  assert.deepEqual(result.cancelSessionIds, []);
  assert.equal(snapshot(store), before);
  assert.equal(service.get('b', goal.id).objective, 'Fix login');
});

test('terminal, pending review, and canonical direct strategy are rejected', t => {
  const { service, create, advance } = fixture(t);
  const done = create('Ship');
  service.control('b', done.id, 'cancel');
  assert.throws(() => service.retarget('b', done.id, { objective: 'nope' }), /Cannot retarget terminal goal/);
  const review = create('Review');
  const execution = service.claim('b', review.id, { strategy: 'direct' });
  service.report('b', execution.id, { kind: 'candidate_completed', summary: 'done', evidence: ['receipt'] });
  assert.equal(service.get('b', review.id).status, 'pending_review');
  assert.throws(() => service.retarget('b', review.id, { desiredTaskMode: 'planner' }), /pending verification/);
  assert.throws(() => service.retarget('b', review.id, { strategy: 'direct' }), /Invalid strategy/);
  assert.throws(() => create('Heavy', { strategy: 'direct' }), /Invalid strategy/);
  assert.throws(() => create('Mode', { desiredTaskMode: 'sideways' }), /Invalid desiredTaskMode/);
  const queued = create('Later');
  const live = service.claim('b', queued.id, { strategy: 'subagent', leaseMs: 1000 });
  advance(5000);
  const stale = service.retarget('b', queued.id, { steer: 'too late' });
  assert.equal(stale.applied, 'rejected');
  assert.equal(stale.reason, 'stale_execution');
  assert.equal(service.get('b', queued.id).revision, live.goalRevision ?? 1);
  assert.equal(service.get('b', queued.id).pendingSteer, undefined);
});

test('goal_stack inspect, retarget, and create carry desiredTaskMode', async t => {
  const dir = createTempDir(t, 'bot-goal-retarget-stack-');
  const store = new SqliteStateStore(join(dir, 'state.db'));
  t.after(() => { if (store.db.isOpen) store.db.close(); });
  const parent = store.createSession({
    mode: 'chat', agentId: 'general', title: 'Coordinator',
    metadata: { botId: 'bot', userId: 'owner', canonicalBotChat: true },
  });
  const service = new BotGoalService(store, Date.now, parent.id);
  const cancelled = [];
  const tool = createGoalStackTool({ store, cancelSession: id => cancelled.push(id) });
  const created = await tool.execute({ session: parent }, {
    action: 'create', text: 'Research the outage', desiredTaskMode: 'deep_research', strategy: 'swarm', completionCriteria: ['timeline', 'cause'],
  });
  assert.equal(created.ok, true, created.content);
  const goal = service.list('bot').find(item => item.objective === 'Research the outage');
  assert.equal(goal.desiredTaskMode, 'deep_research');
  assert.equal(goal.strategy, 'swarm');
  assert.deepEqual(goal.completionCriteria, ['timeline', 'cause']);
  const child = store.createSession({
    mode: 'subagent', agentId: 'general', title: 'Worker', parentSessionId: parent.id,
    metadata: { botId: 'bot', userId: 'owner', taskRunMode: 'planner', skillScope: 'requested', orchestrationEngine: 'ptc', botGoalId: goal.id, botGoalScopeSessionId: parent.id },
  });
  const execution = service.claim('bot', goal.id, { strategy: 'swarm' });
  service.updateExecution('bot', execution.id, { sessionId: child.id, runRef: `session:${child.id}` });
  const inspected = JSON.parse((await tool.execute({ session: parent }, { action: 'inspect', target: 'g1' })).content);
  assert.equal(inspected.alias, 'g1');
  assert.equal(inspected.goal.id, goal.id);
  assert.equal(inspected.activeExecution.id, execution.id);
  assert.equal(inspected.activeExecution.sessionId, child.id);
  assert.equal(inspected.childRunProfile.mode, 'planner');
  assert.equal(inspected.childRunProfile.skillScope, 'requested');
  assert.equal(inspected.childRunProfile.orchestrationEngine, 'ptc');
  const steered = JSON.parse((await tool.execute({ session: parent }, { action: 'retarget', target: 'g1', steer: '先跑单测' })).content);
  assert.equal(steered.applied, 'running-fence');
  assert.equal(steered.revision, 1);
  assert.match(JSON.stringify(store.listUnclaimedInbox(child.id)), /先跑单测/);
  const retargeted = JSON.parse((await tool.execute({ session: parent }, { action: 'retarget', target: 'g1', desiredTaskMode: 'fast' })).content);
  assert.equal(retargeted.applied, 'running-fence');
  assert.equal(retargeted.revision, 2);
  assert.ok(retargeted.cancelSessionIds.includes(child.id));
  assert.equal(retargeted.cancelSessionIds.includes(parent.id), false);
  assert.ok(cancelled.includes(child.id));
  assert.equal(service.get('bot', goal.id).desiredTaskMode, 'fast');
  assert.deepEqual(service.get('bot', goal.id).completionCriteria, ['timeline', 'cause']);
  const listed = JSON.parse((await tool.execute({ session: parent }, { action: 'list' })).content);
  assert.equal(listed.goals[0].alias, 'g1');
  assert.equal(listed.goals[0].id, goal.id);
  assert.equal(listed.goals[0].revision, 2);
  assert.equal('desiredTaskMode' in listed.goals[0], false);
  assert.equal('objective' in listed.goals[0], false);
});

test('natural-language retarget directives name the goal and ambiguous ones clarify', async t => {
  const goals = [
    { id: 'goal_a', seq: 1, title: 'Foreground', status: 'queued' },
    { id: 'goal_b', seq: 2, title: 'Sibling', status: 'queued' },
  ];
  const mode = classifyRunningHumanMessage('把 g2 改成 deep_research 模式', goals);
  assert.equal(mode.route, 'goal_control');
  assert.equal(mode.intents[0].kind, 'retarget_goal');
  assert.equal(mode.intents[0].goalId, 'g2');
  assert.equal(mode.intents[0].retarget.desiredTaskMode, 'deep_research');
  const steer = classifyRunningHumanMessage('告诉 g1 先跑单测', goals);
  assert.equal(steer.intents[0].kind, 'retarget_goal');
  assert.equal(steer.intents[0].retarget.steer, '先跑单测');
  assert.equal(classifyRunningHumanMessage('把 g1 策略改成 swarm', goals).intents[0].retarget.strategy, 'swarm');
  assert.equal(classifyRunningHumanMessage('switch g1 to planner mode', goals).intents[0].retarget.desiredTaskMode, 'planner');
  assert.equal(classifyRunningHumanMessage('tell g2 to check tests first', goals).intents[0].retarget.steer, 'check tests first');
  assert.equal(classifyRunningHumanMessage('把 g2 改成整理报告', goals).intents[0].kind, 'replace_goal');
  const ambiguous = classifyRunningHumanMessage('把任务改成 deep_research 模式', goals);
  assert.equal(ambiguous.route, 'goal_control');
  assert.equal(ambiguous.intents[0].kind, 'clarify');

  const dir = createTempDir(t, 'bot-goal-retarget-nl-');
  const runtime = new RawAgentRuntime({
    repoRoot: dir, stateDir: dir,
    modelAdapter: { name: 'retarget-test', async runTurn() { return { stopReason: 'end', assistantParts: [] }; }, async summarizeMessages() { return ''; } },
  });
  t.after(() => runtime.store.db.isOpen ? runtime.destroy() : undefined);
  t.mock.method(runtime, 'scheduleHumanContinuations', () => {});
  t.mock.method(runtime, 'scheduleRunningGoalTick', () => {});
  t.mock.method(runtime, 'emitTrace', () => {});
  const bot = runtime.createBot({ name: 'Coordinator' });
  const sid = bot.canonicalSessionId;
  const service = new BotGoalService(runtime.store, Date.now, sid);
  const first = service.create({ botId: bot.id, sessionId: sid, title: 'Foreground', objective: 'Foreground' });
  const second = service.create({ botId: bot.id, sessionId: sid, title: 'Sibling', objective: 'Sibling' });
  const admitted = runtime.admitHumanSteer(sid, '把 g2 改成 deep_research 模式');
  assert.equal(admitted.route, 'goal_control');
  assert.equal(admitted.receipt.intents[0].kind, 'retarget_goal');
  assert.equal(admitted.receipt.intents[0].outcome, 'queued');
  assert.equal(service.get(bot.id, second.id).desiredTaskMode, 'deep_research');
  assert.equal(service.get(bot.id, first.id).desiredTaskMode, undefined);
  assert.match(JSON.stringify(runtime.store.listUnclaimedInbox(sid)), /Retargeted g2[\s\S]*deep_research/);
});
