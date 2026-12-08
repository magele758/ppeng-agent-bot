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

function observe(store, sessionId, id, name, content) {
  store.appendMessage(sessionId, 'assistant', [{ type: 'tool_call', toolCallId: id, name, input: { q: id } }]);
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

  // A brand-new owner steer resets the per-steer counter and gets one fresh continuation
  chat.store.appendMessage(chat.session.id, 'user', [{ type: 'text', text: '请改查官网目录' }], { key: 'human-steer:steer-2' });
  const third = await reviewDirectGoalBeforeEnd(chat.host, chat.session.id);
  assert.equal(third.action, 'continue');
  observe(chat.store, chat.session.id, 'search-3', 'web_search', 'official dir missing');
  chat.store.appendMessage(chat.session.id, 'assistant', [{ type: 'text', text: '官网目录仍不可用。' }]);
  const fourth = await reviewDirectGoalBeforeEnd(chat.host, chat.session.id);
  assert.deepEqual(fourth, { met: true });
  assert.deepEqual(beforeEndDecisions(chat).map((item) => item.decision), ['continue', 'continuation_cap', 'continue', 'continuation_cap']);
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
});
