import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { BotGoalService, RawAgentRuntime, type ModelAdapter, type RunContext, type ToolContract } from '@ppeng/agent-core';
import { settleRuns, waitFor } from '../../../packages/core/test/helpers/settle.js';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { createVoiceDualBrainTools, VOICE_GATEWAY_TOOL_NAMES } from '../dist/realtime-voice-gateway.js';

type GatewayDeps = Parameters<typeof createVoiceDualBrainTools>[0];
type Change = Parameters<NonNullable<GatewayDeps['onGoalChanged']>>[0];

function makeRuntime(dir: string, runTurn: ModelAdapter['runTurn'] = async () => {
  throw new Error('Voice gateway fixtures should never start a model turn');
}) {
  return new RawAgentRuntime({
    repoRoot: dir,
    stateDir: join(dir, 'state'),
    modelAdapter: {
      name: 'realtime-voice-gateway-test',
      runTurn,
      async summarizeMessages() { return ''; },
    },
  });
}

function toolRunner(runtime: RawAgentRuntime, sessionId: string, tools: ToolContract[]) {
  return async (name: string, args: Record<string, unknown>, contextSessionId = sessionId) => {
    const tool = tools.find(item => item.name === name);
    const session = runtime.getSession(contextSessionId);
    assert.ok(tool, name);
    assert.ok(session, contextSessionId);
    const agent = runtime.store.getAgent(session.agentId);
    assert.ok(agent, session.agentId);
    const context: RunContext = { repoRoot: runtime.repoRoot, stateDir: runtime.stateDir, session, agent };
    const result = await tool.execute(context, args);
    const data: Record<string, unknown> = JSON.parse(result.content);
    return { ok: result.ok, data };
  };
}

function fixture(t: TestContext, runTurn?: ModelAdapter['runTurn']) {
  const dir = createTempDir(t, 'realtime-voice-gateway');
  const runtime = makeRuntime(dir, runTurn);
  t.after(async () => { if (runtime.store.db.isOpen) await runtime.destroy(); });
  const bot = runtime.createBot({ name: 'Voice goal fixture' });
  const sessionId = bot.canonicalSessionId;
  const service = new BotGoalService(runtime.store, Date.now, sessionId);
  const changes: Change[] = [];
  const wakeSnapshots: string[][] = [];
  const gateway = (callId = 'call-1', scope = sessionId, host = runtime) => createVoiceDualBrainTools({
    runtime: host,
    sessionId: scope,
    callId,
    onGoalChanged: event => changes.push(event),
    wakeGoalScheduler: () => wakeSnapshots.push(new BotGoalService(host.store, Date.now, scope).list(bot.id).map(goal => goal.status)),
  });
  const tools = gateway();
  const run = toolRunner(runtime, sessionId, tools);
  const createGoal = (objective: string, priority = 0) => service.create({
    botId: bot.id, sessionId, title: objective, objective, priority,
  });
  const otherSession = () => runtime.store.createSession({ mode: 'chat', agentId: 'general', title: 'Other chat' });
  const runningChild = (goalId: string) => {
    const parent = runtime.getSession(sessionId);
    assert.ok(parent);
    const child = runtime.store.createSession({
      mode: 'subagent', agentId: 'general', title: 'Goal worker', parentSessionId: sessionId,
      metadata: {
        botId: bot.id, botGoalId: goalId, botGoalScopeSessionId: sessionId,
        userId: parent.metadata.userId, tenantId: parent.metadata.tenantId,
      },
    });
    const execution = service.claim(bot.id, goalId, { strategy: 'subagent' });
    assert.ok(execution);
    service.updateExecution(bot.id, execution.id, { sessionId, runRef: `session:${child.id}` });
    runtime.store.updateSession(child.id, { status: 'running' });
    return child;
  };
  const approval = (scope: string, args: Record<string, unknown> = { path: 'notes.md' }) => runtime.store.createApproval({
    sessionId: scope, toolName: 'read_file', reason: 'Explicit read confirmation', args,
  });
  return { dir, runtime, bot, sessionId, service, tools, run, gateway, changes, wakeSnapshots, createGoal, otherSession, runningChild, approval };
}

test('advertises only five bounded function schemas [AC:realtime-agent-v2#AC-4]', t => {
  const f = fixture(t);
  const names = ['inspect_goals', 'dispatch_agent_task', 'steer_or_cancel_goal', 'get_task_result', 'respond_approval'];
  assert.deepEqual([...VOICE_GATEWAY_TOOL_NAMES].sort(), [...names].sort());
  assert.deepEqual(f.tools.map(tool => tool.name).sort(), [...names].sort());
  const tools = f.tools.map(({ name, description, inputSchema: parameters }) => {
    assert.ok(description.length, name);
    assert.equal(parameters.type, 'object', name);
    assert.equal(parameters.additionalProperties, false, name);
    assert.ok(parameters.properties, name);
    return { type: 'function', name, description, parameters };
  });
  assert.ok(Buffer.byteLength(JSON.stringify({ type: 'session.update', session: { tools } })) <= 4.5 * 1024);
});

test('admission persists one goal per request, wakes on creation and finds the current receipt on replay [AC:realtime-agent-v2#AC-4]', async t => {
  const f = fixture(t);
  const request = { objective: 'Audit release notes', criteria: ['List changes', 'Link evidence'], requestId: 'approval-audit-1', priority: 4 };
  const [first, duplicate] = await Promise.all([
    f.run('dispatch_agent_task', request),
    f.run('dispatch_agent_task', { ...request, objective: 'Conflicting replacement from a retry' }),
  ]);
  assert.equal(first.ok, true);
  assert.equal(first.data.ok, true);
  assert.equal(first.data.alias, 'g1');
  assert.equal(first.data.revision, 1);
  assert.equal(first.data.status, 'queued');
  assert.ok(typeof first.data.spokenHint === 'string' && first.data.spokenHint.length);
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.data.goalId, first.data.goalId);
  assert.equal(duplicate.data.deduplicated, true);

  const [goal] = f.service.list(f.bot.id);
  assert.equal(f.service.list(f.bot.id).length, 1);
  assert.equal(goal.id, first.data.goalId);
  assert.ok(goal.sourceMessageId);
  assert.equal(goal.resumeRequested, true);
  assert.equal(goal.objective, request.objective);
  assert.equal(goal.priority, request.priority);
  assert.deepEqual(goal.completionCriteria, request.criteria);
  assert.deepEqual(f.wakeSnapshots, [['queued']]);
  assert.deepEqual(f.changes.map(({ botId, goalId, alias, revision, status }) => ({ botId, goalId, alias, revision, status })), [
    { botId: f.bot.id, goalId: goal.id, alias: 'g1', revision: 1, status: 'queued' },
  ]);

  f.service.control(f.bot.id, goal.id, 'pause');
  const replay = await toolRunner(f.runtime, f.sessionId, f.gateway('call-2'))('dispatch_agent_task', request);
  assert.equal(replay.data.deduplicated, true);
  assert.equal(replay.data.status, 'paused');
  assert.equal(replay.data.revision, 2);
  assert.equal(f.service.list(f.bot.id).length, 1);
  assert.equal(f.wakeSnapshots.length, 1);
  assert.equal(f.changes.length, 1);

  const otherSessionId = f.runtime.openBot(f.bot.id, { userId: 'another-requester' }).sessionId;
  const otherRun = toolRunner(f.runtime, otherSessionId, f.gateway('other-call', otherSessionId));
  const otherReceipt = await otherRun('dispatch_agent_task', request);
  assert.equal(otherReceipt.ok, true);
  assert.notEqual(otherReceipt.data.goalId, first.data.goalId);
  assert.equal((await otherRun('get_task_result', { ref: goal.id })).ok, false);
});

test('normalized objectives deduplicate across calls and across runtime restarts [AC:realtime-agent-v2#AC-4]', async t => {
  const f = fixture(t);
  const first = await f.run('dispatch_agent_task', { objective: 'Audit  release notes' });
  const replay = await toolRunner(f.runtime, f.sessionId, f.gateway('call-2'))('dispatch_agent_task', { objective: '  audit release   notes ' });
  assert.equal(first.ok, true);
  assert.equal(replay.data.goalId, first.data.goalId);
  assert.equal(replay.data.deduplicated, true);
  await f.runtime.destroy();

  const reopened = makeRuntime(f.dir);
  t.after(() => reopened.destroy());
  const afterRestart = await toolRunner(reopened, f.sessionId, f.gateway('call-3', f.sessionId, reopened))(
    'dispatch_agent_task', { objective: 'AUDIT Release notes' },
  );
  assert.equal(afterRestart.ok, true);
  assert.equal(afterRestart.data.goalId, first.data.goalId);
  assert.equal(afterRestart.data.deduplicated, true);
  assert.equal(new BotGoalService(reopened.store, Date.now, f.sessionId).list(f.bot.id).length, 1);
  assert.deepEqual(f.wakeSnapshots, [['queued']]);
});

test('default scheduler wake sends queued voice work to a real background child [AC:realtime-agent-v2#AC-4]', async t => {
  const modelSessions: string[] = [];
  const f = fixture(t, async input => {
    assert.ok(input.sessionId, 'The scheduler model turn should carry its session');
    modelSessions.push(input.sessionId);
    return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'Reviewed the release notes.' }] };
  });
  const tools = createVoiceDualBrainTools({ runtime: f.runtime, sessionId: f.sessionId, callId: 'scheduler-fallback' });
  const run = toolRunner(f.runtime, f.sessionId, tools);
  const queued = await run('dispatch_agent_task', { objective: 'Review the release notes' });
  assert.equal(queued.ok, true);
  assert.equal(queued.data.status, 'queued');
  assert.deepEqual(modelSessions, []);
  const goal = f.service.list(f.bot.id)[0];
  assert.equal(goal.id, queued.data.goalId);
  assert.equal(goal.resumeRequested, true);

  try {
    const child = await waitFor(() => modelSessions.map(id => f.runtime.getSession(id))
      .find(session => session?.metadata.botGoalId === goal.id));
    assert.ok(child, 'The scheduler should start a model turn in the goal child');
    assert.equal(child.parentSessionId, f.sessionId);
    assert.equal(child.metadata.botGoalScopeSessionId, f.sessionId);
    assert.equal(child.mode, 'subagent');
    assert.match(JSON.stringify(f.runtime.store.foldMessages(child.id)), /Review the release notes/);
    assert.equal(f.service.executions(f.bot.id, goal.id).length, 1);
    assert.ok(!modelSessions.includes(f.sessionId));
  } finally {
    await settleRuns(f.runtime);
  }
});

test('inspection and result reads respect goal scope and leave pending review untouched [AC:realtime-agent-v2#AC-4]', async t => {
  const f = fixture(t);
  const goal = f.createGoal('Verify release', 5);
  f.createGoal('Other visit');
  const otherSessionId = f.runtime.openBot(f.bot.id, { userId: 'other-user', tenantId: 'other-tenant' }).sessionId;
  const otherService = new BotGoalService(f.runtime.store, Date.now, otherSessionId);
  const external = otherService.create({
    botId: f.bot.id, sessionId: otherSessionId, title: 'External title', objective: 'External objective', priority: 10,
  });
  const execution = f.service.claim(f.bot.id, goal.id, { strategy: 'subagent' });
  assert.ok(execution);
  const observation = f.runtime.store.appendMessage(f.sessionId, 'tool', [{
    type: 'tool_result', toolCallId: 'result-evidence', name: 'read_file', ok: true,
    content: 'raw observation must stay out of speech',
  }]);
  const ref = `${f.sessionId}:${observation.seq}:0`;
  f.service.report(f.bot.id, execution.id, {
    kind: 'candidate_completed', summary: 'Release notes checked', verified: false,
    evidence: ['artifact:release-receipt', `${ref} read_file ok=true: raw observation must stay out of speech`, 'unstructured evidence excerpt'],
  });
  const before = f.service.get(f.bot.id, goal.id);
  const messages = f.runtime.store.foldMessages(f.sessionId);

  const listing = await f.run('inspect_goals', { limit: 1 });
  assert.equal(listing.ok, true);
  assert.deepEqual(listing.data.goals, [{
    alias: 'g1', goalId: goal.id, revision: goal.revision, status: 'pending_review', title: 'Verify release',
    progress: 'Release notes checked', pendingApprovals: [],
  }]);
  const filtered = await f.run('inspect_goals', { ref: 'g1' });
  assert.deepEqual(filtered.data.goals, listing.data.goals);
  const result = await f.run('get_task_result', { ref: 'g1' });
  assert.equal(result.ok, true);
  assert.equal(result.data.goalId, goal.id);
  assert.equal(result.data.status, 'pending_review');
  assert.equal(result.data.summary, 'Release notes checked');
  assert.deepEqual(result.data.evidence, ['artifact:release-receipt', ref]);
  assert.doesNotMatch(JSON.stringify(result.data), /raw observation|unstructured evidence/);
  assert.equal(result.data.needsVerification, true);
  assert.equal((await f.run('get_task_result', { ref: external.id })).ok, false);
  assert.equal((await f.run('steer_or_cancel_goal', { ref: external.id, action: 'cancel' })).ok, false);
  assert.equal(otherService.get(f.bot.id, external.id)?.status, 'queued');
  const alternateRun = toolRunner(f.runtime, otherSessionId, f.gateway('alternate-call', otherSessionId));
  const alternateView = await alternateRun('inspect_goals', {});
  assert.equal(alternateView.ok, true);
  assert.deepEqual((alternateView.data.goals as { goalId: string }[]).map(item => item.goalId), [external.id]);
  assert.equal((await alternateRun('get_task_result', { ref: goal.id })).ok, false);
  assert.deepEqual(f.service.get(f.bot.id, goal.id), before);
  assert.deepEqual(f.runtime.store.foldMessages(f.sessionId), messages);
  assert.equal(f.wakeSnapshots.length, 0);
  assert.equal(f.changes.length, 0);
});

test('retarget and control reject stale revisions and cancel only the selected running child [AC:realtime-agent-v2#AC-4]', async t => {
  const f = fixture(t);
  const selected = f.createGoal('First task');
  const sibling = f.createGoal('Second task');
  const changed = await f.run('steer_or_cancel_goal', { ref: 'g1', action: 'retarget', expectedRevision: 1, instruction: 'Check the new target' });
  assert.equal(changed.ok, true);
  assert.equal(f.service.get(f.bot.id, selected.id)?.objective, 'Check the new target');
  const revision = f.service.get(f.bot.id, selected.id)?.revision;
  assert.equal(revision, 2);
  const child = f.runningChild(selected.id);
  const otherChild = f.runningChild(sibling.id);
  f.runtime.store.updateSession(f.sessionId, { status: 'running' });

  for (const action of ['retarget', 'cancel']) {
    const conflict = await f.run('steer_or_cancel_goal', { ref: 'g1', action, expectedRevision: 1, instruction: 'Stale directive' });
    assert.equal(conflict.ok, false, action);
    assert.equal(conflict.data.code, 'revision_conflict', action);
    assert.equal(conflict.data.httpStatus, 409, action);
    assert.equal(conflict.data.revision, revision, action);
  }
  assert.equal(f.service.get(f.bot.id, selected.id)?.objective, 'Check the new target');
  assert.equal(f.runtime.getSession(child.id)?.status, 'running');
  const steered = await f.run('steer_or_cancel_goal', { ref: 'g1', action: 'steer', expectedRevision: revision, instruction: 'Keep logs as evidence' });
  assert.equal(steered.ok, true);
  assert.match(JSON.stringify(f.runtime.store.listUnclaimedInbox(child.id)), /Keep logs as evidence/);
  assert.deepEqual(f.runtime.store.listUnclaimedInbox(otherChild.id), []);
  assert.deepEqual(f.runtime.store.listUnclaimedInbox(f.sessionId), []);

  const latest = f.service.get(f.bot.id, selected.id);
  assert.ok(latest);
  const stopped = await f.run('steer_or_cancel_goal', { ref: 'g1', action: 'cancel', expectedRevision: latest.revision });
  assert.equal(stopped.ok, true);
  assert.equal(f.service.get(f.bot.id, selected.id)?.status, 'cancelled');
  assert.equal(f.service.get(f.bot.id, sibling.id)?.status, 'running');
  assert.equal(f.runtime.getSession(child.id)?.status, 'failed');
  assert.equal(f.runtime.getSession(f.sessionId)?.status, 'running');
  assert.equal(f.runtime.getSession(otherChild.id)?.status, 'running');
});

test('pause and resume use the scoped goal lifecycle [AC:realtime-agent-v2#AC-4]', async t => {
  const f = fixture(t);
  const goal = f.createGoal('Pausable task');
  const paused = await f.run('steer_or_cancel_goal', { ref: goal.id, action: 'pause', expectedRevision: goal.revision });
  assert.equal(paused.ok, true);
  assert.equal(f.service.get(f.bot.id, goal.id)?.status, 'paused');
  const resumed = await f.run('steer_or_cancel_goal', { ref: goal.id, action: 'resume', expectedRevision: goal.revision + 1 });
  assert.equal(resumed.ok, true);
  assert.equal(f.service.get(f.bot.id, goal.id)?.status, 'queued');
  assert.deepEqual(f.changes.map(event => event.status), ['paused', 'queued']);
  assert.ok(f.wakeSnapshots.some(statuses => statuses.includes('queued')));
});

test('retarget cannot cancel a running child bound to another goal [AC:realtime-agent-v2#AC-4]', async t => {
  const f = fixture(t);
  const selected = f.createGoal('First task');
  const sibling = f.createGoal('Second task');
  const child = f.runningChild(sibling.id);
  const execution = f.service.claim(f.bot.id, selected.id, { strategy: 'subagent' });
  assert.ok(execution);
  // An old or invalid receipt still must not select another goal's child.
  f.service.updateExecution(f.bot.id, execution.id, { sessionId: f.sessionId, runRef: `session:${child.id}` });
  const retargeted = await f.run('steer_or_cancel_goal', {
    ref: selected.id, action: 'retarget', expectedRevision: selected.revision, instruction: 'Correct first task',
  });
  assert.equal(retargeted.ok, true);
  assert.equal(f.service.get(f.bot.id, selected.id)?.objective, 'Correct first task');
  assert.equal(f.runtime.getSession(child.id)?.status, 'running');
  assert.equal(f.service.get(f.bot.id, sibling.id)?.status, 'running');
});

test('approvals require a precise pending ID, a scoped session and a safe tool [AC:realtime-agent-v2#AC-4]', async t => {
  const f = fixture(t);
  const goal = f.createGoal('Gather evidence');
  const child = f.runningChild(goal.id);
  const parentSession = f.runtime.getSession(f.sessionId);
  assert.ok(parentSession);
  const unboundChild = f.runtime.store.createSession({
    mode: 'subagent', agentId: 'general', title: 'Unbound worker', parentSessionId: f.sessionId,
    metadata: { userId: parentSession.metadata.userId, tenantId: parentSession.metadata.tenantId },
  });
  const parent = f.approval(f.sessionId);
  const linked = f.approval(child.id);
  const unbound = f.approval(unboundChild.id);
  const foreign = f.approval(f.otherSession().id);
  const highRisk = f.runtime.store.createApproval({
    sessionId: f.sessionId, toolName: 'bash', reason: 'Auto-review (shell) blocked high-risk bash: high risk', args: { command: 'echo high-risk fixture' },
  });
  const riskyRead = f.approval(f.sessionId, { path: 'notes.md', machineId: 'remote-machine' });
  const sourceScoped = f.runtime.store.createApproval({
    sessionId: f.sessionId, toolName: 'read_file', reason: 'Source needs user authorization', args: { path: 'notes.md' },
    idempotencyKey: 'source-scope:read:fixture',
  });
  const expired = f.runtime.store.createApproval({
    sessionId: f.sessionId, toolName: 'read_file', reason: 'Expired read confirmation', args: { path: 'notes.md' },
    expiresAt: '2020-01-01T00:00:00.000Z',
  });
  const inspection = await f.run('inspect_goals', { ref: goal.id });
  assert.equal(inspection.ok, true);
  assert.deepEqual((inspection.data.goals as { pendingApprovals: unknown[] }[])[0].pendingApprovals, [
    { approvalId: linked.id, toolName: 'read_file', status: 'pending' },
  ]);
  assert.doesNotMatch(JSON.stringify(inspection.data), new RegExp(`${foreign.id}|${unbound.id}|notes\\.md`));
  const args = { decision: 'approve' };
  const cardRequired = [highRisk.id, riskyRead.id, sourceScoped.id];
  for (const approvalId of [undefined, '', parent.id.slice(0, -1), unbound.id, foreign.id, expired.id, ...cardRequired]) {
    const response = await f.run('respond_approval', { ...args, approvalId });
    assert.equal(response.ok, false, String(approvalId));
  }
  for (const approval of [parent, linked, unbound, foreign, highRisk, riskyRead, sourceScoped, expired]) {
    assert.equal(f.runtime.store.getApproval(approval.id)?.status, 'pending', approval.id);
  }

  const status = await f.run('respond_approval', { approvalId: linked.id, decision: 'status' });
  assert.equal(status.ok, true);
  assert.equal(status.data.status, 'pending');
  assert.equal(f.runtime.store.getApproval(linked.id)?.status, 'pending');
  assert.equal((await f.run('respond_approval', { approvalId: foreign.id, decision: 'status' })).ok, false);
  const parentDecision = await f.run('respond_approval', { approvalId: parent.id, decision: 'approve' });
  assert.equal(parentDecision.ok, true);
  assert.equal(f.runtime.store.getApproval(parent.id)?.status, 'approved');
  assert.equal((await f.run('respond_approval', { approvalId: parent.id, decision: 'reject' })).ok, false);
  assert.equal(f.runtime.store.getApproval(parent.id)?.status, 'approved');
  const childDecision = await f.run('respond_approval', { approvalId: linked.id, decision: 'reject' });
  assert.equal(childDecision.ok, true);
  assert.equal(f.runtime.store.getApproval(linked.id)?.status, 'rejected');
  assert.equal(f.runtime.store.getApproval(foreign.id)?.status, 'pending');
});

test('ordinary chats expose only their own session state and reject mismatched tool contexts [AC:realtime-agent-v2#AC-4]', async t => {
  const f = fixture(t);
  const ordinary = f.otherSession();
  f.runtime.store.updateSession(ordinary.id, { status: 'running' });
  f.createGoal('Private Bot goal');
  const ownApproval = f.approval(ordinary.id);
  f.approval(f.sessionId);
  const ordinaryRun = toolRunner(f.runtime, ordinary.id, f.gateway('ordinary-call', ordinary.id));
  const listing = await ordinaryRun('inspect_goals', {});
  assert.equal(listing.ok, true);
  assert.equal(listing.data.sessionStatus, 'running');
  assert.deepEqual(listing.data.goals, []);
  assert.deepEqual(listing.data.pendingApprovals, [{ approvalId: ownApproval.id, toolName: 'read_file', status: 'pending' }]);
  assert.equal((await ordinaryRun('dispatch_agent_task', { objective: 'Work without Bot target' })).ok, false);
  assert.equal((await f.run('inspect_goals', {}, ordinary.id)).ok, false);
  assert.equal((await f.run('dispatch_agent_task', { objective: 'Cross-context mutation' }, ordinary.id)).ok, false);
  const parent = f.runtime.getSession(f.sessionId);
  assert.ok(parent);
  f.runtime.store.updateSession(f.sessionId, { metadata: { ...parent.metadata, userId: 'new-session-owner' } });
  assert.equal((await f.run('inspect_goals', {})).ok, false);
  assert.equal((await f.run('dispatch_agent_task', { objective: 'Mutate after ownership change' })).ok, false);
  assert.equal(f.service.list(f.bot.id).length, 1);
  assert.equal(f.wakeSnapshots.length, 0);
});

test('respond_approval blocks voice-initiated and policy-mandated approvals on approve while allowing status and reject [AC:realtime-agent-v2#AC-4] [AC:realtime-agent-v2#AC-6]', async t => {
  const f = fixture(t);
  const voiceKeyApproval = f.runtime.store.createApproval({
    sessionId: f.sessionId, toolName: 'read_file', reason: 'Voice tool approval',
    args: { path: 'notes.md' }, idempotencyKey: 'voice_approval:call:tc1',
  });
  const policyReasonApproval = f.runtime.store.createApproval({
    sessionId: f.sessionId, toolName: 'read_file', reason: 'Voice tool requires policy-mandated user approval (path_policy)',
    args: { path: 'notes.md' },
  });
  const blockedApprovals = [
    voiceKeyApproval,
    f.runtime.store.createApproval({
      sessionId: f.sessionId, toolName: 'read_file', reason: 'Realtime voice approval',
      args: { path: 'notes.md' }, idempotencyKey: 'realtime-voice:call-1:tc2',
    }),
    f.runtime.store.createApproval({
      sessionId: f.sessionId, toolName: 'read_file', reason: 'voiceInitiated read request',
      args: { path: 'notes.md' },
    }),
    policyReasonApproval,
    f.runtime.store.createApproval({
      sessionId: f.sessionId, toolName: 'read_file', reason: 'policyMandated read confirmation',
      args: { path: 'notes.md' },
    }),
    f.runtime.store.createApproval({
      sessionId: f.sessionId, toolName: 'read_file', reason: 'Explicit read confirmation',
      args: { path: 'notes.md' }, idempotencyKey: 'ar:call:1',
    }),
  ];

  for (const item of blockedApprovals) {
    const approved = await f.run('respond_approval', { approvalId: item.id, decision: 'approve' });
    assert.equal(approved.ok, false, item.id);
    assert.equal(approved.data.code, 'approval_card_required', item.id);
    assert.match(String(approved.data.spokenHint), /ApprovalBanner/, item.id);
    assert.equal(f.runtime.store.getApproval(item.id)?.status, 'pending', item.id);

    const checked = await f.run('respond_approval', { approvalId: item.id, decision: 'status' });
    assert.equal(checked.ok, true, item.id);
    assert.equal(checked.data.status, 'pending', item.id);
    assert.equal(f.runtime.store.getApproval(item.id)?.status, 'pending', item.id);
  }

  for (const item of [voiceKeyApproval, policyReasonApproval]) {
    const rejected = await f.run('respond_approval', { approvalId: item.id, decision: 'reject' });
    assert.equal(rejected.ok, true, item.id);
    assert.equal(rejected.data.status, 'rejected', item.id);
    assert.equal(f.runtime.store.getApproval(item.id)?.status, 'rejected', item.id);
  }

  // Runtime-extended toolCallId and details flags are also rejected for voice approve.
  const base = f.approval(f.sessionId, { path: 'notes.md' });
  const originalGetApproval = f.runtime.store.getApproval.bind(f.runtime.store);
  try {
    for (const extra of [
      { toolCallId: 'voice_approval:tc3' },
      { details: { voiceInitiated: true } },
      { details: { policyMandated: true } },
    ]) {
      f.runtime.store.getApproval = (id: string) => {
        const record = originalGetApproval(id);
        return record && id === base.id ? Object.assign({}, record, extra) : record;
      };
      const approved = await f.run('respond_approval', { approvalId: base.id, decision: 'approve' });
      assert.equal(approved.ok, false);
      assert.equal(approved.data.code, 'approval_card_required');
      assert.match(String(approved.data.spokenHint), /ApprovalBanner/);
      assert.equal(originalGetApproval(base.id)?.status, 'pending');
    }
  } finally {
    f.runtime.store.getApproval = originalGetApproval;
  }
});

test('respond_approval enforces live repo approval policy pathRules and rules on voice approve [AC:realtime-agent-v2#AC-4] [AC:realtime-agent-v2#AC-6]', async t => {
  const f = fixture(t);
  writeFileSync(
    join(f.dir, '.raw-agent-policy.yaml'),
    [
      'pathRules:',
      '  - toolPattern: read_file',
      '    match: exact',
      '    pathPrefix: restricted',
      '    when: always',
    ].join('\n'),
    'utf8',
  );
  const protectedRead = f.approval(f.sessionId, { path: 'restricted/secrets.txt' });
  const normalRead = f.approval(f.sessionId, { path: 'notes.md' });

  const blocked = await f.run('respond_approval', { approvalId: protectedRead.id, decision: 'approve' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.data.code, 'approval_card_required');
  assert.match(String(blocked.data.spokenHint), /ApprovalBanner/);
  assert.equal(f.runtime.store.getApproval(protectedRead.id)?.status, 'pending');

  const status = await f.run('respond_approval', { approvalId: protectedRead.id, decision: 'status' });
  assert.equal(status.ok, true);
  assert.equal(status.data.status, 'pending');

  const rejected = await f.run('respond_approval', { approvalId: protectedRead.id, decision: 'reject' });
  assert.equal(rejected.ok, true);
  assert.equal(f.runtime.store.getApproval(protectedRead.id)?.status, 'rejected');

  const allowed = await f.run('respond_approval', { approvalId: normalRead.id, decision: 'approve' });
  assert.equal(allowed.ok, true);
  assert.equal(f.runtime.store.getApproval(normalRead.id)?.status, 'approved');

  writeFileSync(
    join(f.dir, '.raw-agent-policy.yaml'),
    [
      'rules:',
      '  - toolPattern: read_*',
      '    match: glob',
      '    when: always',
    ].join('\n'),
    'utf8',
  );
  const toolRuleRead = f.approval(f.sessionId, { path: 'notes.md' });
  const ruleBlocked = await f.run('respond_approval', { approvalId: toolRuleRead.id, decision: 'approve' });
  assert.equal(ruleBlocked.ok, false);
  assert.equal(ruleBlocked.data.code, 'approval_card_required');
  assert.equal(f.runtime.store.getApproval(toolRuleRead.id)?.status, 'pending');

  // Normalized paths (././restricted/..., sub/../restricted/...) still match pathRules.
  writeFileSync(
    join(f.dir, '.raw-agent-policy.yaml'),
    [
      'pathRules:',
      '  - toolPattern: read_file',
      '    match: exact',
      '    pathPrefix: restricted',
      '    when: always',
    ].join('\n'),
    'utf8',
  );
  for (const sneakyPath of ['././restricted/secrets.txt', 'sub/../restricted/secrets.txt', join(f.dir, 'restricted/secrets.txt')]) {
    const sneaky = f.approval(f.sessionId, { path: sneakyPath });
    const res = await f.run('respond_approval', { approvalId: sneaky.id, decision: 'approve' });
    assert.equal(res.ok, false, sneakyPath);
    assert.equal(res.data.code, 'approval_card_required', sneakyPath);
    assert.equal(f.runtime.store.getApproval(sneaky.id)?.status, 'pending', sneakyPath);
  }

  // defaultRisky: true blocks voice approval for auto-mode read_file.
  writeFileSync(join(f.dir, '.raw-agent-policy.yaml'), 'defaultRisky: true\n', 'utf8');
  const riskyDefault = f.approval(f.sessionId, { path: 'notes.md' });
  const riskyBlocked = await f.run('respond_approval', { approvalId: riskyDefault.id, decision: 'approve' });
  assert.equal(riskyBlocked.ok, false);
  assert.equal(riskyBlocked.data.code, 'approval_card_required');
  assert.equal(f.runtime.store.getApproval(riskyDefault.id)?.status, 'pending');

  // Session metadata.approvalPolicy and PreToolUse hook reasons also block voice approval.
  writeFileSync(join(f.dir, '.raw-agent-policy.yaml'), 'rules: []\n', 'utf8');
  const hookApproval = f.runtime.store.createApproval({
    sessionId: f.sessionId,
    toolName: 'read_file',
    reason: 'Hook asked for approval on read_file',
    args: { path: 'notes.md' },
  });
  const hookBlocked = await f.run('respond_approval', { approvalId: hookApproval.id, decision: 'approve' });
  assert.equal(hookBlocked.ok, false);
  assert.equal(hookBlocked.data.code, 'approval_card_required');
  assert.equal(f.runtime.store.getApproval(hookApproval.id)?.status, 'pending');

  const sess = f.runtime.getSession(f.sessionId)!;
  f.runtime.store.updateSession(f.sessionId, {
    metadata: { ...sess.metadata, approvalPolicy: { defaultRisky: true } },
  });
  const sessionPolicyRead = f.approval(f.sessionId, { path: 'notes.md' });
  const sessionBlocked = await f.run('respond_approval', { approvalId: sessionPolicyRead.id, decision: 'approve' });
  assert.equal(sessionBlocked.ok, false);
  assert.equal(sessionBlocked.data.code, 'approval_card_required');
  assert.equal(f.runtime.store.getApproval(sessionPolicyRead.id)?.status, 'pending');
});
