import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { SqliteStateStore } from '../dist/storage.js';
import { BotGoalService } from '../dist/bots/goals/service.js';
import { tickBotGoals } from '../dist/bots/goals/scheduler.js';
import { classifyGoalIntents, releaseOpenInquiry, releaseSelfContainedBotWork } from '../dist/bots/goals/intake.js';

const TAG = '[AC:bot-goal-review-continuation-guard#AC-3]';

function open(t) {
  const dir = createTempDir(t, 'goal-intake-guard-');
  const store = new SqliteStateStore(join(dir, 'state.db'));
  t.after(() => { store.db.close(); });
  const parent = store.createSession({
    title: 'Bot',
    mode: 'chat',
    agentId: 'general',
    metadata: { canonicalBotChat: true, botId: 'b', userId: 'owner' }
  });
  const service = new BotGoalService(store, Date.now, parent.id);
  const runs = [];
  const host = {
    store,
    isRunning: () => false,
    cancel() {},
    run(id) { runs.push(id); return Promise.resolve(); },
    capabilities: () => ({ registeredTools: ['read_file', 'spawn_subagent'], enabledStrategies: ['direct', 'subagent'] })
  };
  return { store, parent, service, host, runs };
}

function continuations(store) {
  return store.listSessions().filter(session => session.metadata.spawnSource === 'bot-goal-continuation');
}

function markResume(store, goalId) {
  const snap = store.getDaemonControl('bot_goals:b');
  snap.goals.find(item => item.id === goalId).resumeRequested = true;
  store.setDaemonControl('bot_goals:b', snap);
}

async function answeredDirect(t, options = {}) {
  const advanced = options.advanced === true;
  const reply = options.reply === undefined ? '这里是 10 个出海品牌：A、B、C。' : options.reply;
  const strategy = options.strategy ?? 'direct';
  const onParent = options.session !== 'child';
  const world = open(t);
  const text = '帮我搜索 10 个出海品牌并列出来';
  const user = options.source === false
    ? undefined
    : world.store.appendMessage(world.parent.id, 'user', [{ type: 'text', text }]);
  const goal = world.service.create({
    botId: 'b',
    sessionId: world.parent.id,
    title: '搜索品牌',
    objective: text,
    ...(user ? { sourceMessageId: user.id } : {})
  });
  const execution = world.service.claim('b', goal.id, { strategy });
  const target = onParent
    ? world.parent
    : world.store.createSession({
      title: 'worker',
      mode: 'subagent',
      agentId: 'general',
      parentSessionId: world.parent.id,
      metadata: { userId: 'owner' }
    });
  world.service.updateExecution('b', execution.id, { sessionId: target.id });
  if (options.source === false) await delay(20);
  if (reply != null) world.store.appendMessage(world.parent.id, 'assistant', [{ type: 'text', text: reply }]);
  world.service.report('b', execution.id, { kind: 'progress', summary: 'checked the list', advanced });
  const saved = world.service.get('b', goal.id);
  if (options.turnLimit) {
    world.store.appendMessage(world.parent.id, 'system', [{ type: 'text', text: '[goal-continuing] step limit' }], {
      key: `goal-turn-limit:${saved.id}:${saved.attempts}`
    });
  }
  if (options.resume) markResume(world.store, saved.id);
  return { ...world, goalId: saved.id };
}

test('read-only search stays in chat while write, send, research, or acceptance stays a goal [AC:bot-goal-review-continuation-guard#AC-3]', async () => {
  const canonicalKind = async (text) => {
    const intents = (await classifyGoalIntents(text, [])).map(releaseOpenInquiry).map(releaseSelfContainedBotWork);
    assert.equal(intents.length, 1, text);
    return intents[0].kind;
  };
  const chats = [
    '帮我搜索 10 个出海品牌并列出来',
    '帮我找一下 10 个印尼美妆品牌',
    '查询一下最近的 GTM 线索并列出来',
    '推荐几个适合入门的美妆品牌',
    'search 10 beauty brands and list them',
    'Filter supplier records by country',
    'Search for customer research reports and list them.',
    'Search for browser extensions and list them.',
    'Search for budgeting and saving tips.',
    'Search for R&D teams and list them.',
    'Search for email templates',
    'Search for invoice and email templates',
    'Search for incident playbooks and alert templates for outages',
    'List open incidents and alert history',
    'Search for release notes and weekly update history',
    'Recommend a book on distributed systems',
    'Recommend a guide and book on distributed systems',
    'Recommend an article and post on distributed systems to read this weekend',
    'Search how to delete a branch',
    'Find cost saving tips',
    'Search for email sending limits',
    '帮我搜索配置文件里的常用参数'
  ];
  for (const text of chats) {
    assert.equal(releaseSelfContainedBotWork({ kind: 'new_goal', text }).kind, 'chat', text);
    assert.equal(await canonicalKind(text), 'chat', `canonical: ${text}`);
  }
  const goals = [
    '帮我搜索 10 个出海品牌并保存到文件',
    '查询线索后发送到飞书',
    '把检索结果导出',
    '调研印尼美妆市场',
    '搜索品牌，验收标准是列出 10 个可核验品牌',
    'Search for beauty brands; acceptance criteria: list 10 verified brands',
    'Search supplier records. Acceptance criteria: include shipment status for every supplier.',
    'Search supplier records; acceptance criteria: include shipment status for every supplier.',
    'Find suppliers with deliverable: a verified vendor shortlist',
    '帮我搜索并修复登录超时',
    '查找部署脚本然后部署到生产',
    'find the brands and save them',
    '帮我调研并列出竞品',
    'Research Indonesian beauty brands and list the top 10',
    'Deep research Indonesian beauty brands and summarize them',
    'Deep research rollouts and summarize the release status.',
    'deep research these brands and list them',
    '搜索并发邮件给我结果',
    '查一下然后发给张三',
    '列出所有文件并上传到网盘',
    '搜索后通知我',
    '推荐几家餐厅并预订',
    '查一下股价并下单买入',
    '搜索 pull request 并合并',
    '搜索并把结果贴到群里',
    '搜索并分享给同事',
    '搜索并提醒我明天',
    'search recent papers and email me',
    'Search supplier records & send the results to Alice.',
    'Search supplier records, sending the results to Alice.',
    'Look up shipment status and send the result to Alice.',
    'List open incidents and post notes on Slack.',
    'From the existing check output, return the deployed version and post notes on Slack.',
    'Find the latest invoices and could you email them to Alice',
    'Search for recent outages to email to Alice',
    'Search the logs before emailing Alice',
    'Find the report and email',
    'From the existing check output, return the deployed version and email Alice.',
    'Search and summarize the latest incidents, then email me the summary',
    'Search and summarize the latest incidents, then finally email me the summary',
    'Search and summarize the latest incidents, finally email me the summary',
    'Search and summarize the latest incidents, then very carefully email me the summary',
    'Find the latest invoices and email Alice the summary',
    'List open incidents and post incident summaries to Slack',
    'List findings and post reports to Slack',
    'List findings and post on Slack to notify the team',
    'List findings and post on Slack',
    'List findings and share in Slack',
    'List open incidents and update status',
    'List open incidents and alert the team',
    'List open incidents and alert clients about the outage',
    'Recommend restaurants and book a table',
    'List findings and post to Slack',
    'find the latest build and download it',
    'list all open incidents and notify the team'
  ];
  for (const text of goals) {
    assert.equal(releaseSelfContainedBotWork({ kind: 'new_goal', text }).kind, 'new_goal', text);
    assert.equal(await canonicalKind(text), 'new_goal', `canonical: ${text}`);
  }
});

test('read-only status inventory, capability checks, and how-to questions stay in chat without creating goals [AC:bot-goal-live-strip-cleanup#AC-3]', async () => {
  const canonicalKind = async (text) => {
    const intents = (await classifyGoalIntents(text, [])).map(releaseOpenInquiry).map(releaseSelfContainedBotWork);
    assert.equal(intents.length, 1, text);
    return intents[0].kind;
  };
  const chats = [
    '哪些正在干活，哪些需要我指示，如果我想要herdr里完成或者等待指令的时候，给你发消息，怎么搞',
    '请列出需要我协助或决定的 Herdr 会话，逐个说明卡点和需要我给出的指令，再核对 hc 能否在任务完成或等待指令时给我发消息。',
    '列出正在运行的 Herdr 会话并说明卡点',
    '查看已发送的通知记录',
    '盘点待审批的外部请求',
    '能从网络上搜下吗',
    '帮我看这周六上午11点，以及下周一晚上19:30哪个时间适合面试',
    '看看 hc 是否支持在任务完成时发通知',
    '如果我想让构建失败时自动发邮件，怎么配置'
  ];
  for (const text of chats) {
    assert.equal(releaseSelfContainedBotWork({ kind: 'new_goal', text }).kind, 'chat', text);
    assert.equal(await canonicalKind(text), 'chat', `canonical: ${text}`);
  }
  const goals = [
    '能不能帮我把结果发送到飞书',
    '帮我配置好在任务完成时自动给我发消息',
    '请列出需要我协助的 Herdr 会话并把报告保存到 docs/herdr.md',
    '查一下然后发消息给张三',
    '请修复发消息失败的 bug'
  ];
  for (const text of goals) {
    assert.equal(releaseSelfContainedBotWork({ kind: 'new_goal', text }).kind, 'new_goal', text);
    assert.equal(await canonicalKind(text), 'new_goal', `canonical: ${text}`);
  }
});

test('an answered direct goal with no progress does not spawn a background continuation [AC:bot-goal-review-continuation-guard#AC-3]', async (t) => {
  for (const source of [true, false]) {
    const world = await answeredDirect(t, { source });
    const before = world.service.get('b', world.goalId);
    assert.equal(before.status, 'queued', String(source));
    assert.ok(before.noProgress > 0, String(source));
    assert.equal(before.resumeRequested, false, String(source));
    await tickBotGoals(world.host);
    assert.deepEqual(world.runs, [], String(source));
    assert.equal(continuations(world.store).length, 0, String(source));
    const after = world.service.get('b', world.goalId);
    assert.equal(after.status, 'blocked', String(source));
    assert.equal(after.revision, before.revision, `parking must preserve revision (${source})`);
    assert.match(after.blockedReason ?? '', /waiting for user continuation/i, String(source));
    assert.equal(after.attempts, 1, String(source));
    // Explicit resume later cleanly restarts it
    world.service.control('b', world.goalId, 'resume');
    await tickBotGoals(world.host);
    assert.equal(world.runs.length, 1, `resume after park (${source})`);
    assert.equal(world.service.get('b', world.goalId).attempts, 2, `resume attempts (${source})`);
  }
});

test('progress, turn limit, explicit resume, and non-direct work still continue [AC:bot-goal-review-continuation-guard#AC-3]', async (t) => {
  const cases = [
    { advanced: true },
    { turnLimit: true },
    { resume: true },
    { reply: '…' },
    { strategy: 'subagent' },
    { session: 'child' }
  ];
  for (const options of cases) {
    const world = await answeredDirect(t, options);
    await tickBotGoals(world.host);
    const label = JSON.stringify(options);
    assert.equal(world.runs.length, 1, label);
    assert.equal(continuations(world.store).length, 1, label);
    assert.equal(world.store.getSession(world.runs[0]).metadata.spawnSource, 'bot-goal-continuation', label);
    assert.equal(world.service.get('b', world.goalId).attempts, 2, label);
    assert.notEqual(world.runs[0], world.parent.id, label);
  }

  // A second direct attempt that produced no reply of its own must not inherit an earlier attempt's answer
  const secondNoReply = await answeredDirect(t, { source: true, reply: '第一轮答复。' });
  await delay(15);
  const exec2 = secondNoReply.service.claim('b', secondNoReply.goalId, { strategy: 'direct' });
  secondNoReply.service.updateExecution('b', exec2.id, { sessionId: secondNoReply.parent.id });
  secondNoReply.service.report('b', exec2.id, { kind: 'progress', summary: 'second attempt interrupted before reply', advanced: false });
  await tickBotGoals(secondNoReply.host);
  assert.equal(secondNoReply.runs.length, 1, 'second unanswered attempt must still continue');

  // An unrelated assistant reply written AFTER execution endedAt/messageEndSeq must not suppress continuation
  const lateReply = await answeredDirect(t, { source: true, reply: null });
  await delay(15);
  lateReply.store.appendMessage(lateReply.parent.id, 'assistant', [{ type: 'text', text: '这是另一轮无关话题的回复。' }]);
  await tickBotGoals(lateReply.host);
  assert.equal(lateReply.runs.length, 1, 'assistant reply after execution endedAt must not count as this attempt answer');

  // A goal with a newly created unrun deferred child session must still be dispatched
  const deferred = await answeredDirect(t, { source: true });
  deferred.store.createSession({
    title: 'deferred child',
    mode: 'subagent',
    agentId: 'general',
    parentSessionId: deferred.parent.id,
    metadata: { userId: 'owner', botId: 'b', botGoalId: deferred.goalId, botGoalScopeSessionId: deferred.parent.id }
  });
  await tickBotGoals(deferred.host);
  assert.equal(deferred.runs.length, 1, 'deferred stopped child must not be skipped');

  // A completed child from an earlier attempt must NOT bypass parking a later answered direct turn with no progress
  const priorChildWorld = open(t);
  const triggerMsg = priorChildWorld.store.appendMessage(priorChildWorld.parent.id, 'user', [{ type: 'text', text: '处理任务' }]);
  const priorGoal = priorChildWorld.service.create({ botId: 'b', sessionId: priorChildWorld.parent.id, title: '旧子会话', objective: '处理任务', sourceMessageId: triggerMsg.id });
  const priorExec = priorChildWorld.service.claim('b', priorGoal.id, { strategy: 'subagent' });
  const doneChild = priorChildWorld.store.createSession({
    title: 'completed earlier child',
    mode: 'subagent',
    agentId: 'general',
    parentSessionId: priorChildWorld.parent.id,
    metadata: { userId: 'owner', botId: 'b', botGoalId: priorGoal.id, botGoalScopeSessionId: priorChildWorld.parent.id, outcome: { kind: 'completed' } }
  });
  priorChildWorld.service.updateExecution('b', priorExec.id, { sessionId: doneChild.id });
  priorChildWorld.service.report('b', priorExec.id, { kind: 'progress', summary: 'earlier child finished', advanced: true });
  await delay(15);
  const directExec = priorChildWorld.service.claim('b', priorGoal.id, { strategy: 'direct' });
  priorChildWorld.service.updateExecution('b', directExec.id, { sessionId: priorChildWorld.parent.id });
  priorChildWorld.store.appendMessage(priorChildWorld.parent.id, 'assistant', [{ type: 'text', text: '已在主对话直接给出完整回答。' }]);
  priorChildWorld.service.report('b', directExec.id, { kind: 'progress', summary: 'answered directly without new progress', advanced: false });
  await tickBotGoals(priorChildWorld.host);
  assert.deepEqual(priorChildWorld.runs, [], 'completed child from an earlier attempt must not spawn a background continuation');
  assert.equal(priorChildWorld.service.get('b', priorGoal.id).status, 'blocked');

  // Explicit messageStartSeq / messageEndSeq boundaries: seq === messageStartSeq and seq > messageEndSeq do not count,
  // while messageStartSeq < seq <= messageEndSeq does park the goal without bumping revision.
  for (const mode of ['at_start', 'after_end', 'inside']) {
    const seqWorld = open(t);
    const trigger = seqWorld.store.appendMessage(seqWorld.parent.id, 'user', [{ type: 'text', text: '处理任务' }]);
    const preReply = seqWorld.store.appendMessage(seqWorld.parent.id, 'assistant', [{ type: 'text', text: '旧消息' }]);
    const goal = seqWorld.service.create({ botId: 'b', sessionId: seqWorld.parent.id, title: '边界测试', objective: '处理任务', sourceMessageId: trigger.id });
    const exec = seqWorld.service.claim('b', goal.id, { strategy: 'direct' });
    const startSeq = preReply.seq;
    let endSeq = startSeq;
    if (mode === 'inside') {
      const inReply = seqWorld.store.appendMessage(seqWorld.parent.id, 'assistant', [{ type: 'text', text: '本轮实质回复' }]);
      endSeq = inReply.seq;
    }
    seqWorld.service.updateExecution('b', exec.id, { sessionId: seqWorld.parent.id, messageStartSeq: startSeq, messageEndSeq: endSeq });
    seqWorld.service.report('b', exec.id, { kind: 'progress', summary: 'no new progress', advanced: false });
    if (mode === 'after_end') {
      seqWorld.store.appendMessage(seqWorld.parent.id, 'assistant', [{ type: 'text', text: '执行结束后的无关回复' }]);
    }
    const revBefore = seqWorld.service.get('b', goal.id).revision;
    await tickBotGoals(seqWorld.host);
    if (mode === 'inside') {
      assert.equal(seqWorld.runs.length, 0, mode);
      assert.equal(seqWorld.service.get('b', goal.id).status, 'blocked', mode);
      assert.equal(seqWorld.service.get('b', goal.id).revision, revBefore, mode);
    } else {
      assert.equal(seqWorld.runs.length, 1, `${mode} must not count outside-window reply`);
    }
  }
});
