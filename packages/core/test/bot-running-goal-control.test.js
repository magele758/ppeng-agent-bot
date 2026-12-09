import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { checkBotWorkCapacity } from '../dist/bots/bot-work.js';
import { principalFromSession } from '../dist/bots/bot-identity.js';
import { buildCompletionEvidence } from '../dist/bots/goals/completion-evidence.js';
import { classifyRunningHumanMessage, GOAL_CONTROL_KEY_PREFIX } from '../dist/bots/goals/running-control.js';
import { BotGoalService } from '../dist/bots/goals/service.js';
import { SourceLedger } from '../dist/learning/sources.js';
import { listPendingHumanWork } from '../dist/session/human-continuation.js';
import { RawAgentRuntime } from '../dist/runtime.js';

function runtimeWith(t, adapter, extraTools = [], stateDir) {
  let runtime;
  t.after(() => runtime?.store.db.isOpen ? runtime.destroy() : undefined);
  const dir = createTempDir(t, 'bot-running-ctrl-');
  runtime = new RawAgentRuntime({ repoRoot: dir, stateDir: stateDir ?? dir, modelAdapter: adapter, extraTools });
  runtime.store.setDaemonControl('tool_exposure_settings', { mode: 'full', pinnedGroups: {} });
  t.mock.method(runtime, 'emitTrace', () => {});
  return runtime;
}

const finished = { stopReason: 'end', assistantParts: [{ type: 'text', text: 'Acknowledged.' }] };

function fixture(t, { probe, completeText } = {}) {
  const shots = [];
  const tool = {
    name: 'running_control_probe', description: 'probe',
    inputSchema: { type: 'object', properties: {} }, approvalMode: 'never', sideEffectLevel: 'none',
    async execute(context) {
      try { await probe(f, context); }
      catch (error) { f.probeError = error; }
      return { ok: true, content: 'probed' };
    }
  };
  const adapter = {
    name: 'running-control-test',
    async summarizeMessages() { return ''; },
    completeText,
    async runTurn(input) {
      if (input.sessionId !== f.sid) return finished;
      shots.push(input);
      return probe && shots.length === 1
        ? { stopReason: 'tool_use', assistantParts: [{ type: 'tool_call', toolCallId: 'probe', name: tool.name, input: {} }] }
        : finished;
    }
  };
  const rt = runtimeWith(t, adapter, probe ? [tool] : []);
  const { store } = rt;
  const bot = rt.createBot({ name: 'Coordinator' });
  const sid = bot.canonicalSessionId;
  const service = new BotGoalService(store, Date.now, sid);
  const create = (objective) => service.create({ botId: bot.id, sessionId: sid, title: objective, objective, sourceMessageId: `fixture:${objective}` });
  const f = {
    rt, store, sid, bot, service, create, shots,
    read: id => service.get(bot.id, id),
    inbox: () => store.listUnclaimedInbox(sid),
    transcript: () => store.foldMessages(sid),
    admit: (text, opts) => rt.admitHumanSteer(sid, text, opts),
    async run() {
      await rt.runSession(sid);
      if (f.probeError) throw f.probeError;
      assert.ok(shots.length >= 2, 'The running tool probe reached the next model shot');
    },
    bind(goal, sessionId = sid) {
      const session = store.getSession(sessionId);
      const execution = service.claim(bot.id, goal.id, { strategy: 'direct' });
      assert.ok(execution);
      service.updateExecution(bot.id, execution.id, { sessionId });
      store.updateSession(sessionId, { metadata: { ...session.metadata, botGoalId: goal.id,
        botGoalExecutionId: execution.id, botGoalOriginalProfile: { taskRunMode: 'chat', orchestrationEngine: 'native' } } });
      if (sessionId === sid) store.appendMessage(sid, 'system', [{ type: 'text', text: `Foreground objective ${goal.objective}` }], { key: `goal-execution:${execution.id}` });
      return execution;
    }
  };
  store.appendMessage(sid, 'user', [{ type: 'text', text: 'Begin the foreground work.' }]);
  return f;
}

function textOf(messages) {
  return messages.flatMap(message => message.parts.filter(part => part.type === 'text').map(part => part.text)).join('\n');
}

function keepIdle(t, f) {
  t.mock.method(f.rt, 'scheduleHumanContinuations', () => {});
  t.mock.method(f.rt, 'scheduleRunningGoalTick', () => {});
}

async function until(check) {
  for (let tries = 0; tries < 250; tries++) {
    const value = check();
    if (value) return value;
    await delay(10);
  }
  assert.fail('Expected background state was not reached');
}

test('T1 amends only the explicitly selected sibling [AC:bot-running-goal-control#AC-1]', async t => {
  const f = fixture(t, { probe(f) {
    const result = f.admit(`[goal:${b.id}] 追加要求：不要改测试`);
    assert.equal(result.route, 'goal_control');
    assert.equal(result.receipt.usedExplicitTarget, true);
    assert.deepEqual(result.receipt.intents, [{ kind: 'amend_goal', goalId: b.id, alias: 'g2', outcome: 'applied' }]);
    assert.equal(f.read(b.id).revision, 2);
    assert.match(f.read(b.id).constraints.join(), /不要改测试/);
    assert.equal(f.read(a.id).revision, 1);
    assert.deepEqual(f.read(a.id).constraints, []);
    assert.equal(f.inbox().some(item => item.key?.startsWith('human-steer:')), false);
    const message = f.transcript().find(row => row.id === result.receipt.receiptId);
    assert.equal(message.key, GOAL_CONTROL_KEY_PREFIX + message.id);
    assert.equal(message.role, 'user');
    assert.match(textOf([message]), /不要改测试/);
    assert.ok(new SourceLedger(f.store).entries(f.sid).some(entry => entry.kind === 'user' && entry.messageId === message.id));
    assert.deepEqual(listPendingHumanWork(f.store, f.sid), []);
    assert.equal(f.store.getDaemonControl(`bot.goal-intake:${f.sid}`), undefined);
  } });
  const a = f.create('Foreground');
  const b = f.create('Sibling');
  f.bind(a);
  await f.run();
});

test('T2 the next foreground model shot sees coordination and preserves task facts [AC:bot-running-goal-control#AC-1]', async t => {
  const f = fixture(t, { probe(f) {
    const previous = f.store.getSession(f.sid).metadata.taskContext;
    f.admit(`[goal:${b.id}] 追加要求：不要改测试；约束：仅 B 可见`, { replyTo: { messageId: quoted.id, excerpt: 'An earlier answer.' } });
    assert.deepEqual(f.store.getSession(f.sid).metadata.taskContext, previous);
    assert.equal(f.transcript().find(row => row.key?.startsWith(GOAL_CONTROL_KEY_PREFIX)).replyTo.messageId, quoted.id);
  } });
  const a = f.create('Foreground');
  const b = f.create('Sibling');
  const quoted = f.store.appendMessage(f.sid, 'assistant', [{ type: 'text', text: 'An earlier answer.' }]);
  f.bind(a);
  await f.run();
  const next = f.shots[1];
  assert.doesNotMatch(next.systemPrompt + textOf(next.messages), /不要改测试|仅 B 可见|\[reply-quote\]/);
  assert.match(textOf(next.messages.filter(message => message.role === 'user')), /【协调】用户发来一条任务栈指令/);
  assert.match(textOf(next.messages), /\[goal coordination\][\s\S]*Your current goal g1 is unchanged/);
  assert.match(textOf(f.transcript()), /不要改测试；约束：仅 B 可见/);
});

test('T3 a selected foreground goal receives plain chat with its prefix removed [AC:bot-running-goal-control#AC-1]', async t => {
  const f = fixture(t, { probe(f) {
    const result = f.admit(`[goal:${a.id}] 回复简短点`);
    assert.equal(result.route, 'steer');
    assert.equal(result.ack.item.text, '回复简短点');
    assert.ok(f.inbox().some(item => item.key?.startsWith('human-steer:') && item.text === '回复简短点'));
    assert.equal(f.read(a.id).revision, 1);
  } });
  const a = f.create('Foreground');
  f.bind(a);
  await f.run();
  assert.match(textOf(f.shots[1].messages), /回复简短点/);
  assert.doesNotMatch(textOf(f.shots[1].messages), /\[goal:/);
});

test('T4 task stack commands target the correct goals and clarify ambiguous references [AC:bot-running-goal-control#AC-2]', async t => {
  const f = fixture(t, { probe(f) {
    const commands = [
      ['暂停 g2', 'applied', () => assert.equal(f.read(b.id).status, 'paused')],
      ['恢复 g2', 'applied', () => assert.equal(f.read(b.id).resumeRequested, true)],
      ['把 g2 改成整理报告', 'applied', () => assert.equal(f.read(b.id).objective, '整理报告')],
      ['给 g2 追加要求：保留格式', 'applied', () => assert.deepEqual(f.read(b.id).constraints, ['保留格式'])],
      ['先做 g2 再做 g1', 'applied', () => assert.equal(f.service.list(f.bot.id)[0].id, b.id)],
      ['提高 g2 优先级', 'applied', () => assert.equal(f.read(b.id).priority, 4)],
      ['看看任务栈', 'status', () => assert.ok(f.inbox().some(item => item.text.includes('[goal status]')))],
      ['取消 g99', 'clarify', () => assert.equal(f.read(c.id).status, 'queued')],
      ['先停一下', 'clarify', () => assert.equal(f.read(a.id).status, 'running')],
      ['取消 g2', 'applied', () => assert.equal(f.read(b.id).status, 'cancelled')],
      ['取消 g2', 'refused', () => assert.equal(f.read(b.id).status, 'cancelled')]
    ];
    for (const [command, outcome, check] of commands) {
      const result = f.admit(command);
      assert.equal(result.route, 'goal_control', command);
      assert.equal(result.receipt.intents[0].outcome, outcome, command);
      check();
    }
    assert.equal(f.read(a.id).status, 'running');
    assert.equal(f.read(a.id).revision, 1);
    assert.equal(f.inbox().some(item => item.key?.startsWith('human-steer:')), false);
  } });
  keepIdle(t, f);
  const a = f.create('Foreground');
  const b = f.create('Sibling');
  const c = f.create('Third');
  f.bind(a);
  await f.run();
});

test('T5 compound controls have separate identities and only chat becomes steer [AC:bot-running-goal-control#AC-2] [AC:bot-running-goal-control#AC-4]', async t => {
  const f = fixture(t, { probe(f) {
    const first = f.admit('取消 g2，另外新建独立任务：整理记录', { clientRequestId: 'compound' });
    assert.deepEqual(first.receipt.intents.map(item => [item.kind, item.outcome]), [['cancel', 'applied'], ['new_goal', 'queued']]);
    assert.equal(f.read(b.id).status, 'cancelled');
    assert.equal(f.service.findBySource(f.bot.id, 'ctl:compound:1').id, first.receipt.intents[1].goalId);
    const second = f.admit('取消 g3，回复简短点', { clientRequestId: 'mixed' });
    assert.equal(f.read(c.id).status, 'cancelled');
    assert.equal(second.receipt.residualSteer, true);
    assert.equal(second.residualAck.item.text, '回复简短点');
    assert.equal(f.inbox().filter(item => item.key?.startsWith('human-steer:')).length, 1);
    const retry = f.admit('取消 g3，回复简短点', { clientRequestId: 'mixed' });
    assert.equal(retry.receipt.duplicate, true);
    assert.equal(retry.residualAck, undefined);
    assert.equal(f.inbox().filter(item => item.key?.startsWith('human-steer:')).length, 1);

    const processed = f.store.getDaemonControl(`bot_goals:${f.bot.id}`).processed;
    assert.ok(processed.includes(`intent:${f.sid}:${b.id}:cancel:ctl:compound`));
    const mutation = f.admit('暂停 g99；暂停 g4', { clientRequestId: 'second-mutation' });
    assert.equal(mutation.receipt.intents[1].outcome, 'applied');
    assert.ok(f.store.getDaemonControl(`bot_goals:${f.bot.id}`).processed.includes(`intent:${f.sid}:${first.receipt.intents[1].goalId}:pause:ctl:second-mutation:1`));
  } });
  keepIdle(t, f);
  const a = f.create('Foreground');
  const b = f.create('Sibling');
  const c = f.create('Third');
  f.bind(a);
  await f.run();
});

test('T6 an independent request starts a scheduler-owned worker while the foreground remains live [AC:bot-running-goal-control#AC-3]', async t => {
  const f = fixture(t, { async probe(f, context) {
    const queued = f.admit('另外新建独立任务：整理周报');
    assert.equal(queued.receipt.intents[0].outcome, 'queued');
    const created = f.read(queued.receipt.intents[0].goalId);
    assert.equal(created.resumeRequested, true);
    assert.match(created.objective, /整理周报/);
    const worker = await until(() => f.store.listSessions().find(session => session.metadata.spawnSource === 'bot-goal-continuation' && session.metadata.botGoalId === created.id));
    assert.equal(worker.parentSessionId, f.sid);
    assert.equal(f.rt.goalRuntimeHost().isRunning(f.sid), true);
    assert.equal(context.abortSignal.aborted, false);
    assert.equal(f.admit('帮我写个脚本').route, 'steer');
    assert.equal(f.service.list(f.bot.id).length, 2);
    await until(() => !f.rt.goalRuntimeHost().isRunning(worker.id));
  } });
  f.bind(f.create('Foreground'));
  await f.run();
});

test('T7 foreground controls soft-detach the goal, preserve pending input and settle safely [AC:bot-running-goal-control#AC-4]', async t => {
  for (const [command, status, notice] of [
    ['取消', 'cancelled', /current goal\) was cancelled.*Do not start new tool calls/],
    ['暂停', 'paused', /current goal\) was paused.*Do not start new tool calls/],
    ['[goal:g1] 追加要求：保留格式', 'queued', /amended to revision 2.*Do not continue it in this turn/],
    ['把 g1 改成整理报告', 'queued', /amended to revision 2.*Do not continue it in this turn/]
  ]) {
    await t.test(command, async t => {
      const f = fixture(t, { probe(f, context) {
        f.store.enqueueSteer(f.sid, 'Keep this queued coordination note.', { role: 'system', key: 'other-coordination' });
        const result = f.admit(command);
        assert.equal(result.receipt.intents[0].outcome, 'applied');
        assert.equal(f.read(a.id).status, status);
        assert.equal(f.read(a.id).draining, true);
        assert.equal(f.service.executions(f.bot.id, a.id)[0].commanderDetached, true);
        assert.equal(context.abortSignal.aborted, false);
        assert.equal(f.store.getDaemonControl(`session.humanContinuation:${f.sid}`)?.blockedReason, undefined);
        assert.ok(f.inbox().some(item => item.key === 'other-coordination'));
      } });
      keepIdle(t, f);
      const cancel = t.mock.method(f.rt, 'cancelSession');
      const a = f.create('Foreground');
      f.bind(a);
      await f.run();
      assert.match(textOf(f.shots[1].messages), notice);
      assert.equal(cancel.mock.callCount(), 0);
      assert.equal(f.read(a.id).status, status);
      assert.equal(Boolean(f.read(a.id).draining), false);
      assert.equal(f.read(a.id).activeExecutionId, undefined);
    });
  }
});

test('T8 a control receipt leaves the foreground execution notice in the next shot [AC:bot-running-goal-control#AC-4]', async t => {
  const f = fixture(t, { probe(f) { f.admit('取消 g2'); } });
  const a = f.create('Foreground');
  f.create('Sibling');
  const execution = f.bind(a);
  await f.run();
  assert.ok(f.shots[1].messages.some(message => message.key === `goal-execution:${execution.id}`));
  assert.match(textOf(f.shots[1].messages), /Foreground objective Foreground/);
});

test('T9 completion evidence includes a real steer and excludes control receipts [AC:bot-running-goal-control#AC-4]', async t => {
  const f = fixture(t, { probe(f) {
    f.admit('取消 g2，回复简短点');
    const packet = buildCompletionEvidence(f.read(a.id), f.transcript(), 'Acknowledged.');
    assert.deepEqual(packet.userInstructions.map(item => item.text), ['回复简短点']);
    assert.doesNotMatch(JSON.stringify(packet), /取消 g2/);
  } });
  const a = f.create('Foreground');
  f.create('Sibling');
  f.bind(a);
  await f.run();
});

test('T10 repeated requests and restart reuse the exact durable receipt [AC:bot-running-goal-control#AC-6]', async t => {
  const f = fixture(t);
  keepIdle(t, f);
  const opts = { clientRequestId: 'request-a' };
  const first = f.admit('另外新建独立任务：整理记录', opts);
  const counters = () => [f.transcript().length, f.service.list(f.bot.id).length, f.inbox().length, f.rt.emitTrace.mock.callCount()];
  const before = counters();
  const duplicate = f.admit('另外新建独立任务：整理记录', opts);
  assert.deepEqual(duplicate.receipt, { ...first.receipt, duplicate: true });
  assert.deepEqual(counters(), before);

  // Bare resume classifies differently after it changes the only paused goal.
  f.service.control(f.bot.id, first.receipt.intents[0].goalId, 'pause');
  const resume = f.admit('继续', { clientRequestId: 'resume' });
  assert.equal(resume.receipt.intents[0].outcome, 'applied');
  assert.deepEqual(f.admit('继续', { clientRequestId: 'resume' }).receipt, { ...resume.receipt, duplicate: true });

  await f.rt.destroy();
  const reopened = runtimeWith(t, { name: 'reopened', async summarizeMessages() { return ''; }, async runTurn() { return finished; } }, [], f.rt.stateDir);
  try {
    const replay = reopened.admitHumanSteer(f.sid, '另外新建独立任务：整理记录', opts);
    assert.deepEqual(replay.receipt, { ...first.receipt, duplicate: true });
    assert.equal(reopened.store.foldMessages(f.sid).filter(msg => msg.key === 'goal-control:request-a').length, 1);
  } finally { await reopened.destroy(); }
});

test('T11 a transaction failure rolls back the transcript, goal, source and inbox [AC:bot-running-goal-control#AC-6]', t => {
  const f = fixture(t);
  keepIdle(t, f);
  const b = f.create('Sibling');
  const worker = f.store.createSession({
    mode: 'subagent', agentId: 'general', parentSessionId: f.sid, title: 'Sibling worker',
    metadata: { ...f.store.getSession(f.sid).metadata, canonicalBotChat: false, botGoalScopeSessionId: f.sid }
  });
  f.bind(b, worker.id);
  const stopped = [];
  t.mock.method(f.rt, 'cancelSession', id => stopped.push({ id, inTransaction: f.store.db.isTransaction }));
  const count = f.transcript().length;
  const put = f.store.setDaemonControl.bind(f.store);
  const fault = t.mock.method(f.store, 'setDaemonControl', (key, value) => {
    if (key === `bot.goal-control:${f.sid}`) throw new Error('simulated commit failure');
    return put(key, value);
  });
  const opts = { clientRequestId: 'rollback' };
  assert.throws(() => f.admit('取消 g1，另外新建独立任务：整理记录', opts), /simulated commit failure/);
  assert.equal(f.read(b.id).status, 'running');
  assert.equal(f.service.list(f.bot.id).length, 1);
  assert.equal(f.transcript().length, count);
  assert.equal(f.inbox().length, 0);
  assert.equal(new SourceLedger(f.store).entries(f.sid).length, 0);
  assert.deepEqual(stopped, []);
  fault.mock.restore();
  const result = f.admit('取消 g1，另外新建独立任务：整理记录', opts);
  assert.equal(result.receipt.duplicate, false);
  assert.equal(f.read(b.id).status, 'cancelled');
  assert.equal(f.service.list(f.bot.id).length, 2);
  assert.deepEqual(stopped, [{ id: worker.id, inTransaction: false }]);
  assert.throws(() => f.admit('取消 g1', { replyTo: { messageId: 'missing', excerpt: 'Missing message' } }), /replyTo message not found/);
  assert.equal(f.transcript().length, count + 1);
});

test('T12 full Bot work and goal capacity still admit controls and queue independent work [AC:bot-running-goal-control#AC-6]', async t => {
  const f = fixture(t, { async probe(f) {
    const session = f.store.getSession(f.sid);
    assert.throws(() => checkBotWorkCapacity(f.store, principalFromSession(f.store, session), f.bot.id), /QUEUE_FULL/);
    assert.equal(f.admit('取消 g2').receipt.intents[0].outcome, 'applied');
    const created = f.admit('另外新建独立任务：整理记录').receipt.intents[0];
    assert.equal(created.outcome, 'queued');
    await delay(30);
    assert.equal(f.read(created.goalId).status, 'queued');
    assert.equal(f.read(created.goalId).resumeRequested, true);
    assert.equal(f.store.listSessions().some(row => row.metadata.botGoalId === created.goalId), false);
  } });
  f.service.updateSettings({ maxConcurrent: 1 });
  f.store.setDaemonControl('bot.workSettings', { perBot: 0 });
  f.bind(f.create('Foreground'));
  f.create('Sibling');
  await f.run();
});

test('T13 ordinary chat goes through the active tool steer judge [AC:bot-running-goal-control#AC-5]', async t => {
  const phrases = ['回复再简短点', '重点写成本', '继续', '为什么要取消 g2？', '不要取消 g2', '进度怎么样'];
  const judged = [];
  const f = fixture(t, {
    async completeText(input) {
      if (!input.system.includes('NEW USER INTERJECTION')) return '{}';
      judged.push(JSON.parse(input.user).newInterjection);
      return '{"cancelToolCallIds":[],"reason":"ordinary chat"}';
    },
    async probe(f) {
      for (const text of phrases) {
        const admission = f.admit(text);
        assert.equal(admission.route, 'steer');
        assert.equal(admission.ack.item.text, text);
        await until(() => judged.includes(text));
      }
      assert.equal(f.read(a.id).revision, 1);
      assert.equal(f.service.list(f.bot.id).length, 2);
    }
  });
  const a = f.create('Foreground');
  f.create('Sibling');
  f.bind(a);
  await f.run();
  assert.deepEqual(judged, phrases);
  for (const phrase of phrases) assert.ok(textOf(f.shots[1].messages).includes(phrase));
});

test('T14 noncanonical, worker and internal steer keep the existing admission port [AC:bot-running-goal-control#AC-6]', t => {
  const f = fixture(t);
  const ordinary = f.rt.createChatSession({ title: 'Ordinary' });
  const canonical = f.store.getSession(f.sid);
  const worker = f.store.createSession({ mode: 'chat', agentId: 'general', title: 'Worker',
    metadata: { ...canonical.metadata, botGoalWorker: true } });
  const delegated = f.store.createSession({ mode: 'chat', agentId: 'general', title: 'Delegated',
    metadata: { ...canonical.metadata, botWorkTaskId: 'task' } });
  const enqueue = t.mock.method(f.rt, 'enqueueSteer', () => ({ status: 'not_submitted', reason: 'steer_disabled' }));
  const cases = [[ordinary.id, undefined], [worker.id, undefined], [delegated.id, undefined],
    [f.sid, { steerMode: 'subagent' }], [f.sid, { role: 'system' }]];
  const goal = f.create('Foreground');
  for (const [sid, opts] of cases) assert.equal(f.rt.admitHumanSteer(sid, '取消 g1', opts).route, 'steer');
  assert.deepEqual(enqueue.mock.calls.map(call => call.arguments), cases.map(([sid, opts]) => [sid, '取消 g1', opts]));
  assert.equal(f.read(goal.id).status, 'queued');
  assert.equal(f.transcript().some(row => row.key?.startsWith(GOAL_CONTROL_KEY_PREFIX)), false);
});

test('T15 control still applies after a turn ends and its durable ack wakes the idle chat [AC:bot-running-goal-control#AC-1]', async t => {
  const f = fixture(t);
  f.create('Foreground');
  const b = f.create('Sibling');
  assert.equal(f.store.getSession(f.sid).status, 'idle');
  const result = f.admit('取消 g2');
  assert.equal(result.route, 'goal_control');
  assert.equal(f.read(b.id).status, 'cancelled');
  assert.ok(f.inbox().some(item => item.key?.startsWith('goal-control-applied:')));
  await until(() => f.shots.length > 0 && f.store.getSession(f.sid).status === 'idle');
  assert.match(textOf(f.shots[0].messages), /\[goal coordination\] Applied cancel/);
  assert.equal(f.inbox().length, 0);
  assert.match(textOf(f.transcript()), /Acknowledged/);
});

test('T16 classifier covers explicit targets, natural controls, compound clauses and ordinary chat [AC:bot-running-goal-control#AC-6]', () => {
  const a = { id: 'goal_a', title: 'Foreground', seq: 1, status: 'running' };
  const b = { id: 'goal_b', title: '整理报告', seq: 2, status: 'running', priority: 3 };
  const goals = [a, b];
  const cases = [
    ['[goal:goal_b] 多测一下', ['amend_goal']], ['[goal:g2] 追加要求：保留格式', ['amend_goal']],
    ['[goal:g1] 追加要求：别改测试', ['amend_goal']], ['[goal:g1] 回复简短点', [], '回复简短点'],
    ['[goal:goal_a] 谢谢', [], '谢谢'], ['[goal:g99] 多测一下', ['amend_goal']],
    ['取消 g2', ['cancel']], ['cancel g2', ['cancel']], ['暂停 g2', ['pause']],
    ['pause goal_b', ['pause']], ['恢复 g2', ['resume']], ['resume g2', ['resume']],
    ['先停一下', ['pause']], ['取消', ['cancel']], ['继续', []], ['resume', []],
    ['把 g2 改成整理材料', ['replace_goal']], ['replace g2 with a report', ['replace_goal']],
    ['给 g2 追加要求：保留格式', ['amend_goal']], ['amend g2 with keep format', ['amend_goal']],
    ['先做 g2 再做 g1', ['reorder']], ['把 g2 置顶', ['reorder']], ['move g2 to the front', ['reorder']],
    ['提高 g2 优先级', ['reprioritize']], ['raise goal_b priority', ['reprioritize']],
    ['提高整理报告优先级', ['reprioritize']], ['提高优先级', []], ['刚才那个别改', []],
    ['另外新建独立任务：整理周报', ['new_goal']], ['另外整理周报', ['new_goal']],
    ['also summarize this report', ['new_goal']], ['new independent task: summarize the report', ['new_goal']],
    ['另起一个任务整理周报', ['new_goal']], ['并行新任务整理周报', ['new_goal']],
    ['不要新建独立任务', []], ['另外别新建独立任务', []],
    ['取消 g2，另外新建独立任务：整理记录', ['cancel', 'new_goal']],
    ['取消 g2，回复简短点', ['cancel'], '回复简短点'], ['cancel g2, please reply briefly', ['cancel'], 'please reply briefly'],
    ['取消 g2，进度怎么样', ['cancel'], '进度怎么样'],
    ['取消 g2，继续', ['cancel'], '继续'], ['取消 g2，暂停 g1', ['cancel', 'pause']],
    ['把 g2 改成「暂停 g1，回复简短点」', ['replace_goal']],
    ['看看任务栈', ['query']], ['g2 进度', ['query']], ['g2 status', ['query']],
    ['取消 g99', ['cancel']], ['回复再简短点', []], ['重点写成本', []], ['帮我写个脚本', []],
    ['为什么要取消 g2？', []], ['不要取消 g2', []], ['why cancel g2?', []], ["don't cancel g2", []],
    ['进度怎么样', []], ['  ', [], '  ']
  ];
  for (const [text, kinds, steerText] of cases) {
    const result = classifyRunningHumanMessage(text, goals, a.id);
    if (!kinds.length) {
      assert.equal(result.route, 'steer', text);
      assert.equal(result.text, steerText ?? text, text);
    } else {
      assert.equal(result.route, 'goal_control', text);
      assert.deepEqual(result.intents.map(intent => intent.kind), kinds, text);
      assert.equal(result.residualSteerText || undefined, steerText, text);
    }
  }
  const paused = { ...b, status: 'paused' };
  assert.deepEqual(classifyRunningHumanMessage('继续', [a, paused], a.id).intents.map(intent => intent.goalId), [b.id]);
  assert.equal(classifyRunningHumanMessage('继续', [a, paused, { id: 'goal_c', seq: 3, title: 'other', status: 'blocked' }], a.id).route, 'steer');
  assert.equal(classifyRunningHumanMessage('提高 g2 优先级', goals, a.id).intents[0].priority, 4);
  assert.equal(classifyRunningHumanMessage('[goal:g2] 降低优先级', goals, a.id).intents[0].priority, 2);
  assert.equal(classifyRunningHumanMessage('[goal:g2] 不要重做 goal_a', goals, a.id).intents[0].goalId, 'g2');
});
