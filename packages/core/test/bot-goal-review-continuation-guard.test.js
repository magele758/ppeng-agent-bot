import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStateStore } from '../dist/storage.js';
import { BotGoalService } from '../dist/bots/goals/service.js';
import { prepareGoalIntake, readGoalAttachments, reviewDirectGoalBeforeEnd } from '../dist/bots/goals/runtime-host.js';
import { requestHumanRun } from '../dist/session/human-continuation.js';
import { writeBotFinishSettings } from '../dist/bots/goals/finish-settings.js';

const BOT = 'b';
const ANTI_REPEAT = 'Do not repeat lists, tables, or sections already delivered in earlier replies unless correcting an error in them; output only the newly completed missing work, missing evidence, or a concise blocker statement.';

function openChat(t, judge) {
  const dir = mkdtempSync(join(tmpdir(), 'goal-guard-'));
  const store = new SqliteStateStore(join(dir, 'state.db'));
  t.after(() => { store.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const session = store.createSession({ title: 'Bot', mode: 'chat', agentId: 'general', metadata: { botId: BOT, canonicalBotChat: true } });
  const service = new BotGoalService(store, Date.now, session.id);
  const traces = [];
  const judgeCalls = [];
  const host = {
    store,
    isRunning: () => false,
    cancel() {},
    async run() {},
    capabilities: () => ({ registeredTools: ['web_search'], enabledStrategies: ['direct'] }),
    emitTrace: (sessionId, event) => traces.push({ sessionId, ...event }),
    ...(judge ? { judge: async (input) => { judgeCalls.push(input); return judge(input, judgeCalls); } } : {}),
  };
  async function say(text) {
    const message = store.appendMessage(session.id, 'user', [{ type: 'text', text }]);
    requestHumanRun(store, session.id);
    await prepareGoalIntake(host, store.getSession(session.id));
    return message;
  }
  const steers = () => store.listUnclaimedInbox(session.id).map((item) => item.text);
  return { store, session, service, host, traces, judgeCalls, say, steers };
}

function goalIn(chat, status, objective) {
  const goal = chat.service.create({ botId: BOT, sessionId: chat.session.id, title: objective, objective, completionCriteria: [objective] });
  if (status === 'blocked') chat.service.block(BOT, goal.id, 'Execution interrupted');
  return chat.service.get(BOT, goal.id);
}

function bindDirect(chat, goal) {
  const execution = chat.service.claim(BOT, goal.id, { strategy: 'direct' });
  chat.service.updateExecution(BOT, execution.id, { sessionId: chat.session.id });
  const live = chat.store.getSession(chat.session.id);
  chat.store.updateSession(chat.session.id, {
    status: 'running',
    metadata: { ...live.metadata, botGoalId: goal.id, botGoalExecutionId: execution.id },
  });
  return execution;
}

function observe(store, sessionId, id, name, content, input = { q: id }) {
  store.appendMessage(sessionId, 'assistant', [{ type: 'tool_call', toolCallId: id, name, input }]);
  store.appendMessage(sessionId, 'tool', [{ type: 'tool_result', toolCallId: id, name, ok: name !== 'web_search' ? true : false, content }]);
}

function progressJudge(input) {
  const packet = JSON.parse(input.user);
  return JSON.stringify({
    met: false,
    advanced: false,
    correctionNeeded: true,
    reason: 'The cited source list is still missing',
    missing: ['Add the missing source list'],
    evidenceRefs: [],
    instructionResults: (packet.userInstructions ?? []).map((item) => ({ id: item.id, status: 'pending', reason: 'Still missing' })),
  });
}

function beforeEndDecisions(chat) {
  return chat.traces.filter((trace) => trace.kind === 'goal_eval' && trace.payload.source === 'bot_goal_before_end').map((trace) => trace.payload);
}

test('a steered direct goal stops rewriting when a continuation adds no tool evidence [AC:bot-goal-review-continuation-guard#AC-1]', async (t) => {
  const chat = openChat(t, progressJudge);
  const goal = goalIn(chat, 'queued', '列出候选供应商并给出依据');
  bindDirect(chat, goal);
  chat.store.appendMessage(chat.session.id, 'user', [{ type: 'text', text: '如果目录不可用，就交付已有短名单' }], { key: 'human-steer:steer-1' });
  observe(chat.store, chat.session.id, 'search-1', 'web_search', 'permission denied: channel unavailable');
  chat.store.appendMessage(chat.session.id, 'assistant', [{ type: 'text', text: '目录渠道没有权限。已有短名单如下：甲、乙、丙。' }]);

  const first = await reviewDirectGoalBeforeEnd(chat.host, chat.session.id);
  assert.equal(first.met, false);
  assert.equal(first.action, 'continue');
  assert.match(first.systemMessage, /^\[completion review\]/);
  assert.match(first.systemMessage, /Add the missing source list/);
  assert.ok(first.systemMessage.endsWith(ANTI_REPEAT));

  observe(chat.store, chat.session.id, 'todo-1', 'TodoWrite', 'saved');
  observe(chat.store, chat.session.id, 'stack-1', 'goal_stack', 'g1 is running', { action: 'list' });
  // Repeating the exact same failed lookup with a new call ID must also not count as new evidence
  observe(chat.store, chat.session.id, 'search-1-dup', 'web_search', 'permission denied: channel unavailable', { q: 'search-1' });
  chat.store.appendMessage(chat.session.id, 'assistant', [{ type: 'text', text: '目录渠道没有权限。已有短名单再写一遍：甲、乙、丙。' }]);
  const second = await reviewDirectGoalBeforeEnd(chat.host, chat.session.id);
  assert.deepEqual(second, { met: true });
  const third = await reviewDirectGoalBeforeEnd(chat.host, chat.session.id);
  assert.deepEqual(third, { met: true });
  const decisions = beforeEndDecisions(chat);
  assert.deepEqual(decisions.map((item) => item.decision), ['continue', 'no_progress']);
  assert.equal(decisions[0].continuations, 1);
  assert.equal(decisions[1].continuations, 1);
  assert.equal(chat.judgeCalls.length, 2);
});

test('stack controls cannot turn a companion lookup or unbound continue into goal work [AC:bot-goal-review-continuation-guard#AC-2] [AC:bot-goal-review-continuation-guard#AC-3]', async (t) => {
  const chat = openChat(t);
  const target = goalIn(chat, 'queued', '实现第一个新功能');
  const old = goalIn(chat, 'blocked', '修复旧同步任务');
  await chat.say('为什么天空是蓝色的？');
  await chat.say('取消 g1，顺便帮我找一下 10 个印尼美妆品牌，另外继续');

  assert.equal(chat.service.get(BOT, target.id).status, 'cancelled');
  assert.equal(chat.service.get(BOT, old.id).status, 'blocked');
  assert.equal(chat.service.list(BOT).length, 2);
});

test('new tool evidence still stops once continuations reach the saved cap [AC:bot-goal-review-continuation-guard#AC-1]', async (t) => {
  const chat = openChat(t, progressJudge);
  writeBotFinishSettings(chat.store, { maxContinuations: 1 });
  const goal = goalIn(chat, 'queued', '核对每个候选的公开来源');
  bindDirect(chat, goal);
  chat.store.appendMessage(chat.session.id, 'user', [{ type: 'text', text: '补上每个候选的来源' }], { key: 'human-steer:steer-1' });
  observe(chat.store, chat.session.id, 'search-1', 'web_search', 'first source missing');
  chat.store.appendMessage(chat.session.id, 'assistant', [{ type: 'text', text: '还差来源。' }]);
  const first = await reviewDirectGoalBeforeEnd(chat.host, chat.session.id);
  assert.equal(first.action, 'continue');

  observe(chat.store, chat.session.id, 'search-2', 'web_search', 'second source still missing');
  chat.store.appendMessage(chat.session.id, 'assistant', [{ type: 'text', text: '又查了一次，来源仍不可用。' }]);
  const second = await reviewDirectGoalBeforeEnd(chat.host, chat.session.id);
  assert.deepEqual(second, { met: true });
  const decisions = beforeEndDecisions(chat);
  assert.deepEqual(decisions.map((item) => item.decision), ['continue', 'continuation_cap']);
  assert.equal(decisions[1].continuations, 1);

  // Even a new owner instruction cannot exceed the saved per-execution maxContinuations cap
  chat.store.appendMessage(chat.session.id, 'user', [{ type: 'text', text: '请改查官网目录' }], { key: 'human-steer:steer-2' });
  observe(chat.store, chat.session.id, 'search-3', 'web_search', 'official dir missing');
  chat.store.appendMessage(chat.session.id, 'assistant', [{ type: 'text', text: '官网目录仍不可用。' }]);
  const third = await reviewDirectGoalBeforeEnd(chat.host, chat.session.id);
  assert.deepEqual(third, { met: true });
  assert.deepEqual(beforeEndDecisions(chat).map((item) => item.decision), ['continue', 'continuation_cap', 'continuation_cap']);

  // Higher saved maxContinuations (2) allows up to 2 continuations with new evidence or new steer, then caps on the 3rd
  const capped = openChat(t, progressJudge);
  writeBotFinishSettings(capped.store, { maxContinuations: 2 });
  const cappedGoal = goalIn(capped, 'queued', '逐条核对公开目录');
  bindDirect(capped, cappedGoal);
  capped.store.appendMessage(capped.session.id, 'user', [{ type: 'text', text: '补来源 1' }], { key: 'human-steer:s1' });
  observe(capped.store, capped.session.id, 'c-1', 'web_search', 'miss 1');
  capped.store.appendMessage(capped.session.id, 'assistant', [{ type: 'text', text: '缺 1' }]);
  assert.equal((await reviewDirectGoalBeforeEnd(capped.host, capped.session.id)).action, 'continue');
  capped.store.appendMessage(capped.session.id, 'user', [{ type: 'text', text: '补来源 2' }], { key: 'human-steer:s2' });
  capped.store.appendMessage(capped.session.id, 'assistant', [{ type: 'text', text: '缺 2' }]);
  assert.equal((await reviewDirectGoalBeforeEnd(capped.host, capped.session.id)).action, 'continue');
  observe(capped.store, capped.session.id, 'c-3', 'web_search', 'miss 3');
  capped.store.appendMessage(capped.session.id, 'assistant', [{ type: 'text', text: '缺 3' }]);
  assert.deepEqual(await reviewDirectGoalBeforeEnd(capped.host, capped.session.id), { met: true });
  assert.equal(beforeEndDecisions(capped).at(-1).decision, 'continuation_cap');

  // New executionId or revision isolates prior review counters
  const exec2 = chat.service.claim(BOT, chat.service.create({ botId: BOT, sessionId: chat.session.id, title: '新目标', objective: '新目标' }).id, { strategy: 'direct' });
  chat.service.updateExecution(BOT, exec2.id, { sessionId: chat.session.id });
  const live = chat.store.getSession(chat.session.id);
  chat.store.updateSession(chat.session.id, { metadata: { ...live.metadata, botGoalId: exec2.goalId, botGoalExecutionId: exec2.id } });
  chat.store.appendMessage(chat.session.id, 'assistant', [{ type: 'text', text: '新执行首轮结果。' }]);
  const freshExec = await reviewDirectGoalBeforeEnd(chat.host, chat.session.id);
  assert.equal(freshExec.action, 'continue', 'new executionId must isolate prior review counters');
});

test('packet truncation beyond 23.5k still detects new non-bookkeeping tool calls and zero-steer stale review stops after one pushback [AC:bot-goal-review-continuation-guard#AC-1]', async (t) => {
  const { buildCompletionEvidence } = await import('../dist/bots/goals/completion-evidence.js');
  const { goalExecutionEvidence } = await import('../dist/bots/goals/execution-evidence.js');
  const chat = openChat(t, progressJudge);
  writeBotFinishSettings(chat.store, { maxContinuations: 3 });
  const goal = goalIn(chat, 'queued', '核对 30 条外部记录并汇总');
  bindDirect(chat, goal);
  chat.store.appendMessage(chat.session.id, 'user', [{ type: 'text', text: '继续查完剩余记录' }], { key: 'human-steer:steer-1' });
  for (let i = 0; i < 25; i++) {
    observe(chat.store, chat.session.id, `bulk-${i}`, 'web_search', `entry-${i}-` + 'x'.repeat(1100));
  }
  chat.store.appendMessage(chat.session.id, 'assistant', [{ type: 'text', text: '先整理前 25 条。' }]);
  const pktBefore = buildCompletionEvidence(goal, goalExecutionEvidence(chat.store, goal), '先整理前 25 条。');
  assert.ok(pktBefore.omittedObservations > 0, 'packet must be saturated past 23.5k');
  const first = await reviewDirectGoalBeforeEnd(chat.host, chat.session.id);
  assert.equal(first.action, 'continue');

  observe(chat.store, chat.session.id, 'bulk-26', 'web_search', 'entry-26-' + 'y'.repeat(1100));
  chat.store.appendMessage(chat.session.id, 'assistant', [{ type: 'text', text: '又补充了第 26 条。' }]);
  const second = await reviewDirectGoalBeforeEnd(chat.host, chat.session.id);
  assert.equal(second.action, 'continue', 'new non-bookkeeping tool call after packet saturation must not false-trigger no_progress');

  // Zero-userInstructions goal stops after one pushback without reusing stale report
  const unsteered = openChat(t, progressJudge);
  const g0 = goalIn(unsteered, 'queued', '核对接口返回');
  bindDirect(unsteered, g0);
  observe(unsteered.store, unsteered.session.id, 'u-1', 'web_search', 'partial');
  unsteered.store.appendMessage(unsteered.session.id, 'assistant', [{ type: 'text', text: '初版结果。' }]);
  assert.equal((await reviewDirectGoalBeforeEnd(unsteered.host, unsteered.session.id)).action, 'continue');
  observe(unsteered.store, unsteered.session.id, 'u-2', 'web_search', 'more');
  unsteered.store.appendMessage(unsteered.session.id, 'assistant', [{ type: 'text', text: '更新结果。' }]);
  assert.deepEqual(await reviewDirectGoalBeforeEnd(unsteered.host, unsteered.session.id), { met: true });
  assert.equal(unsteered.judgeCalls.length, 1);
});

test('a converged blocker with owner instructions settles as blocked instead of staying queued [AC:bot-goal-review-continuation-guard#AC-1]', async () => {
  const { COMPLETION_JUDGE_PROMPT } = await import('../dist/bots/goals/completion-evidence.js');
  const { reviewDelivery } = await import('../dist/bots/goals/delivery-review.js');
  assert.match(COMPLETION_JUDGE_PROMPT, /substitute deliverable/);
  assert.match(COMPLETION_JUDGE_PROMPT, /set correctionNeeded:false/);
  const packet = {
    goal: 'List suppliers from the directory',
    conditions: ['List suppliers', 'Cite the live directory'],
    constraints: [],
    userInstructions: [{ id: 'alt', text: 'If the directory is blocked, deliver the shortlist already collected' }],
    observations: [{ ref: 'r1', name: 'web_search', ok: false, input: '{}', content: 'permission denied: channel unavailable', truncated: false }],
    finalResponse: 'The supplier directory is blocked by a missing channel permission. The shortlist already collected is ready.',
    previousEvidence: [],
    previousGaps: '',
    omittedObservations: 0,
  };
  const goal = { objective: packet.goal, completionCriteria: packet.conditions, resources: [], revision: 1 };
  const verdict = {
    met: false,
    advanced: false,
    correctionNeeded: false,
    reason: 'The directory channel is unavailable and the accepted shortlist is delivered',
    missing: ['Live directory lookup'],
    evidenceRefs: ['r1'],
    instructionResults: [{ id: 'alt', status: 'superseded', reason: 'Owner accepted the collected shortlist' }],
    criteria: [{ index: 0, status: 'blocked', refs: ['r1'] }, { index: 1, status: 'blocked', refs: ['r1'] }],
    recovery: 'Grant directory access to resume the live lookup',
  };
  const blocked = reviewDelivery(verdict, packet, goal);
  assert.equal(blocked.kind, 'blocked');
  assert.equal(blocked.nextStep, verdict.recovery);
  assert.equal(blocked.correctionNeeded, false);
  const stillOpen = reviewDelivery({ ...verdict, correctionNeeded: true }, packet, goal);
  assert.equal(stillOpen.kind, 'progress');
  const pendingInstruction = reviewDelivery({
    ...verdict,
    instructionResults: [{ id: 'alt', status: 'pending', reason: 'Still needs owner action' }],
  }, packet, goal);
  assert.equal(pendingInstruction.kind, 'progress');
});

test('a later topic keeps an old open goal from being resumed or replaced by a bare continue [AC:bot-goal-review-continuation-guard#AC-2]', async (t) => {
  const chat = openChat(t, async () => JSON.stringify({ related: true, reason: 'judge falsely relates it' }));
  const goal = goalIn(chat, 'blocked', '把登录失败提示改成中文');
  await new Promise((resolve) => setTimeout(resolve, 5));
  await chat.say('什么是闭包？');
  chat.store.setDaemonControl(`session.humanContinuation:${chat.session.id}`, { pending: [] });
  await chat.say('刚才那个做完了吗？');
  assert.deepEqual(readGoalAttachments(chat.store, chat.session.id), {}, 'about_goal judge must not re-attach after a later topic');
  assert.equal(chat.judgeCalls.length, 0);
  assert.equal(chat.service.list(BOT).length, 1);
  assert.equal(chat.service.get(BOT, goal.id).status, 'blocked');
  chat.store.setDaemonControl(`session.humanContinuation:${chat.session.id}`, { pending: [] });
  await chat.say('继续');
  assert.deepEqual(readGoalAttachments(chat.store, chat.session.id), {});
  assert.equal(chat.service.list(BOT).length, 1, 'bare continue must not create a goal titled 继续');
  assert.equal(chat.service.get(BOT, goal.id).status, 'blocked');
  assert.equal(chat.service.list(BOT).some((item) => item.title === '继续' || item.objective === '继续'), false);
  assert.ok(chat.steers().some((steer) => steer.startsWith('[follow-up]')));

  // Same pending batch with zero delay (exact same millisecond as goal.updatedAt): new topic before bare "继续" must not re-attach
  const batched = openChat(t, async () => JSON.stringify({ related: true, reason: 'should not be called' }));
  const oldGoal = goalIn(batched, 'blocked', '修复支付超时');
  const topicMsg = batched.store.appendMessage(batched.session.id, 'user', [{ type: 'text', text: '什么是事件循环？' }]);
  requestHumanRun(batched.store, batched.session.id);
  // Force exact timestamp equality between goal.createdAt/updatedAt and topicMsg.createdAt to cover same-millisecond deterministically
  const snap = batched.store.getDaemonControl(`bot_goals:${BOT}`);
  const row = snap.goals.find((g) => g.id === oldGoal.id);
  row.createdAt = topicMsg.createdAt;
  row.updatedAt = topicMsg.createdAt;
  batched.store.setDaemonControl(`bot_goals:${BOT}`, snap);
  batched.store.appendMessage(batched.session.id, 'user', [{ type: 'text', text: '继续' }]);
  requestHumanRun(batched.store, batched.session.id);
  await prepareGoalIntake(batched.host, batched.store.getSession(batched.session.id));
  assert.deepEqual(readGoalAttachments(batched.store, batched.session.id), {}, 'same-batch new topic at goal.updatedAt must block old goal attach');
  assert.equal(batched.service.list(BOT).length, 1);
  assert.equal(batched.service.get(BOT, oldGoal.id).status, 'blocked');

  // An older worker later reporting a blocker (advancing goal.updatedAt past the topic switch) must not erase the topic switch
  const lateWorker = openChat(t, async () => JSON.stringify({ related: true, reason: 'should not be called' }));
  await lateWorker.say('修复订单支付超时并保存报告');
  const [workerGoal] = lateWorker.service.list(BOT);
  assert.ok(workerGoal);
  const workerExec = lateWorker.service.claim(BOT, workerGoal.id, { strategy: 'subagent' });
  lateWorker.store.setDaemonControl(`session.humanContinuation:${lateWorker.session.id}`, { pending: [] });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await lateWorker.say('什么是闭包？');
  lateWorker.store.appendMessage(lateWorker.session.id, 'assistant', [{ type: 'text', text: '闭包是函数与其词法环境的组合。' }]);
  lateWorker.store.setDaemonControl(`session.humanContinuation:${lateWorker.session.id}`, { pending: [] });
  await new Promise((resolve) => setTimeout(resolve, 5));
  lateWorker.service.report(BOT, workerExec.id, { kind: 'blocked', summary: '上游凭证过期', evidence: ['401'], nextStep: '重新授权' });
  assert.equal(lateWorker.service.get(BOT, workerGoal.id).status, 'blocked');
  await lateWorker.say('继续');
  assert.deepEqual(readGoalAttachments(lateWorker.store, lateWorker.session.id), {}, 'late worker report advancing updatedAt must not bypass topic switch');
  assert.equal(lateWorker.service.get(BOT, workerGoal.id).status, 'blocked');
  assert.equal(lateWorker.service.list(BOT).length, 1);
});
