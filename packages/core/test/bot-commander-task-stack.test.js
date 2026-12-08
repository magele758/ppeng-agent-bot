import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { BotGoalService } from '../dist/bots/goals/service.js';
import { bindGoalExecution, prepareGoalIntake, reviewDirectGoalBeforeEnd, settleGoalExecution } from '../dist/bots/goals/runtime-host.js';
import { createRuntimeGoalDispatchTool } from '../dist/bots/goals/runtime-dispatch.js';
import { classifyCommanderGoalIntents } from '../dist/bots/goals/intake.js';
import { applyConcurrentBotForks, parseConcurrentForks } from '../dist/bots/concurrent-fork.js';
import { tickBotGoals } from '../dist/bots/goals/scheduler.js';
import { buildBotGoalStackAppendix, createGoalStackTool } from '../dist/bots/goals/stack-tool.js';
import { requestHumanRun } from '../dist/session/human-continuation.js';
import { SqliteStateStore } from '../dist/storage.js';
import { DurableWaitStore } from '../dist/waits/store.js';

function fixture(t) {
  let store;
  t.after(() => { store?.db.close(); });
  const dir = createTempDir(t, 'bot-commander-');
  store = new SqliteStateStore(join(dir, 'state.db'));
  const parent = store.createSession({
    mode: 'chat', agentId: 'general', title: 'Coordinator',
    metadata: { botId: 'bot', userId: 'owner', canonicalBotChat: true },
  });
  const service = new BotGoalService(store, Date.now, parent.id);
  const cancelled = [];
  const running = new Set();
  const started = [];
  const host = {
    store, isRunning: id => running.has(id), cancel: id => cancelled.push(id),
    async run(id) { started.push(id); },
    capabilities: () => ({ registeredTools: [], enabledStrategies: ['direct'] }),
  };
  const tool = createGoalStackTool({ store, cancelSession: host.cancel });
  return {
    store, parent, service, host, running, started, cancelled,
    create: objective => service.create({ botId: 'bot', sessionId: parent.id, title: objective, objective }),
    list: () => service.list('bot'),
    read: id => service.get('bot', id),
    call: (args, session = parent) => tool.execute({ session }, args),
    worker(goal) {
      return store.createSession({
        mode: 'subagent', agentId: 'general', title: 'Worker', parentSessionId: parent.id,
        metadata: { botId: 'bot', userId: 'owner', botGoalId: goal.id, botGoalScopeSessionId: parent.id },
      });
    },
    bind(goal, session) {
      const execution = service.claim('bot', goal.id, { strategy: 'direct' });
      service.updateExecution('bot', execution.id, { sessionId: session.id });
      store.updateSession(session.id, {
        metadata: { ...session.metadata, botGoalId: goal.id, botGoalExecutionId: execution.id,
          botGoalOriginalProfile: { taskRunMode: 'chat', orchestrationEngine: 'native' } },
      });
      running.add(session.id);
      return execution;
    },
    async intake(text) {
      store.appendMessage(parent.id, 'user', [{ type: 'text', text }]);
      requestHumanRun(store, parent.id);
      await prepareGoalIntake(host, store.getSession(parent.id));
    },
  };
}

test('legacy goals acquire stable aliases across reorder and restart [AC:bot-commander-task-stack#AC-1]', async t => {
  const f = fixture(t);
  const first = f.create('First objective');
  const second = f.create('Second objective');
  const snapshot = f.store.getDaemonControl('bot_goals:bot');
  for (const goal of snapshot.goals) delete goal.seq;
  f.store.setDaemonControl('bot_goals:bot', snapshot);
  assert.deepEqual(f.list().map(goal => goal.seq), [1, 2]);
  f.service.reorder('bot', ['g2']);
  f.service.control('bot', first.id, 'cancel');
  const third = f.create('Third objective');
  const reopened = new SqliteStateStore(f.store.dbPath);
  t.after(() => reopened.db.close());
  const list = new BotGoalService(reopened, Date.now, f.parent.id).list('bot');
  assert.equal(list.find(goal => goal.id === second.id).seq, 2);
  assert.equal(list.find(goal => goal.id === third.id).seq, 3);
  assert.match(buildBotGoalStackAppendix(reopened, f.parent), /g2.*Second objective/);
  await f.intake('g2 进度怎么样了？');
  assert.match(JSON.stringify(f.store.listUnclaimedInbox(f.parent.id)), /g2.*Second objective/);
});

test('replacement stops only the target worker and rejects obsolete evidence [AC:bot-commander-task-stack#AC-2]', async t => {
  const f = fixture(t);
  const first = f.create('First objective');
  const second = f.create('Original objective');
  f.service.updateSettings({ maxConcurrent: 2 });
  const firstWorker = f.worker(first);
  const secondWorker = f.worker(second);
  f.bind(first, firstWorker);
  const old = f.bind(second, secondWorker);
  assert.equal(f.service.executions('bot', 'g2')[0].id, old.id);
  await f.intake('取消 g2 重做新的交付物');
  const replaced = f.read(second.id);
  assert.equal(replaced.seq, 2);
  assert.equal(replaced.revision, 2);
  assert.equal(replaced.objective, '新的交付物');
  assert.deepEqual(replaced.completionCriteria, ['新的交付物']);
  assert.equal(replaced.status, 'queued');
  assert.deepEqual(f.cancelled, [secondWorker.id]);
  assert.equal(f.read(first.id).status, 'running');
  f.service.report('bot', old.id, {
    kind: 'candidate_completed', verified: true, evidence: ['obsolete result'], summary: 'Obsolete output',
  });
  assert.deepEqual(f.read(second.id).evidence, []);
  assert.ok(f.service.claim('bot', second.id, { strategy: 'direct' }));
});

test('foreground controls acknowledge without cancelling the canonical turn [AC:bot-commander-task-stack#AC-3]', async t => {
  for (const command of ['给 g1 补充约束：保留输出格式', '把 g1 改成新的交付物', '暂停 g1', '取消 g1']) {
    await t.test(command, async t => {
      const f = fixture(t);
      const goal = f.create('Original objective');
      f.bind(goal, f.parent);
      await f.intake(command);
      await tickBotGoals(f.host);
      assert.deepEqual(f.cancelled, []);
      assert.equal(f.read(goal.id).revision, 2);
      assert.match(JSON.stringify(f.store.listUnclaimedInbox(f.parent.id)), /Acknowledge.*g1|g1.*Acknowledge/);
      f.store.appendMessage(f.parent.id, 'assistant', [{ type: 'text', text: 'Updated the task stack.' }]);
      let judged = false;
      f.host.judge = async () => { judged = true; return { met: false }; };
      assert.equal(await reviewDirectGoalBeforeEnd(f.host, f.parent.id), undefined);
      assert.equal(judged, false);
      await settleGoalExecution(f.host, f.parent.id);
      assert.equal(f.store.getSession(f.parent.id).metadata.taskRunMode, 'chat');
    });
  }
});

test('scheduler holds a detached live writer and recovers a lone cancelled goal after writer exit [AC:bot-commander-task-stack#AC-3] [AC:bot-commander-task-stack#AC-5]', async t => {
  const f = fixture(t);
  const goal = f.create('Original objective');
  const execution = f.bind(goal, f.parent);
  await f.intake('取消 g1');
  const snapshot = f.store.getDaemonControl('bot_goals:bot');
  snapshot.executions.find(item => item.id === execution.id).leaseUntil = Date.now() - 1000;
  f.store.setDaemonControl('bot_goals:bot', snapshot);

  await tickBotGoals(f.host);
  assert.equal(f.read(goal.id).activeExecutionId, execution.id);
  assert.equal(f.read(goal.id).draining, true);
  f.running.delete(f.parent.id);

  const writer = 'test-canonical-writer';
  f.store.claimWriter(f.parent.id, writer);
  try {
    await tickBotGoals(f.host);
    assert.equal(f.read(goal.id).activeExecutionId, execution.id);
  } finally {
    f.store.releaseWriter(f.parent.id, writer);
  }

  await tickBotGoals(f.host);
  assert.equal(f.read(goal.id).status, 'cancelled');
  assert.equal(f.read(goal.id).activeExecutionId, undefined);
  assert.equal(f.read(goal.id).draining, false);
});

test('the replacement drains a checkpoint from the previous foreground revision [AC:bot-commander-task-stack#AC-2]', async t => {
  const f = fixture(t);
  const goal = f.create('Original objective');
  const worker = f.worker(goal);
  const execution = f.bind(goal, f.parent);
  const live = f.store.getSession(f.parent.id);
  f.store.updateSession(live.id, {
    metadata: {
      ...live.metadata,
      botGoalCheckpoint: {
        kind: 'waiting', summary: 'Prior output', wait: { source: 'session', correlationId: worker.id },
      },
    },
  });
  await f.intake('把 g1 改成另一个交付物');
  assert.equal(f.service.claim('bot', goal.id, { strategy: 'direct' }), undefined);
  await settleGoalExecution(f.host, f.parent.id);
  const draining = f.read(goal.id);
  assert.equal(draining.draining, true);
  const wait = new DurableWaitStore(f.store).get(draining.wait.correlationId);
  assert.equal(wait.owner.executionId, execution.id);
  assert.equal(wait.owner.revision, 1);
  f.service.finishAmendDrain('bot', goal.id, { summary: 'Prior output', evidence: ['obsolete'], costUsd: 0.25 });
  const ready = f.read(goal.id);
  assert.equal(ready.draining, false);
  assert.equal(ready.progress, '');
  assert.deepEqual(ready.evidence, []);
  assert.equal(ready.costUsd, 0.25);
});

test('a pure reorder changes the next scheduler claim [AC:bot-commander-task-stack#AC-4]', async t => {
  const f = fixture(t);
  f.service.updateSettings({ maxConcurrent: 1, preferredStrategy: 'direct' });
  const first = f.create('First objective');
  const second = f.create('Second objective');
  await f.intake('先做 g2 再做 g1');
  assert.deepEqual(f.list().map(goal => goal.id), [second.id, first.id]);
  assert.throws(() => f.service.reorder('bot', ['g1', 'g99']), /Goal not found/);
  assert.throws(() => f.service.reorder('bot', ['g1', first.id]), /distinct active goals/);
  assert.deepEqual(f.list().map(goal => goal.id), [second.id, first.id]);
  await tickBotGoals(f.host);
  assert.equal(f.read(second.id).status, 'running');
  assert.equal(f.read(first.id).status, 'queued');
});

test('short controls clarify unknown and ambiguous targets [AC:bot-commander-task-stack#AC-5]', async t => {
  const f = fixture(t);
  const first = f.create('First objective');
  const second = f.create('Second objective');
  await f.intake('取消 g99');
  await f.intake('暂停 g1 和 g2');
  assert.deepEqual(f.list().map(goal => goal.status), ['queued', 'queued']);
  assert.match(JSON.stringify(f.store.listUnclaimedInbox(f.parent.id)), /ambiguous goal reference/);
  await f.intake('暂停 g2');
  assert.equal(f.read(second.id).status, 'paused');
  assert.equal(f.read(first.id).status, 'queued');
  await f.intake('取消 g2');
  assert.equal(f.read(second.id).status, 'cancelled');
});

test('an over-limit combined command leaves the task stack untouched [AC:bot-commander-task-stack#AC-5]', async t => {
  const f = fixture(t);
  const original = f.create('Original objective');
  const extra = Array.from({ length: 32 }, (_, index) => `另外修复第 ${index + 1} 个独立问题`);
  await f.intake(['取消 g1', ...extra].join('，'));

  assert.deepEqual(f.list().map(goal => [goal.id, goal.status]), [[original.id, 'queued']]);
  assert.match(JSON.stringify(f.store.listUnclaimedInbox(f.parent.id)), /Ask which goal/);
});

test('goal_stack mutations and listing require the current canonical Bot session [AC:bot-commander-task-stack#AC-6]', async t => {
  const f = fixture(t);
  const first = f.create('First objective');
  const worker = f.worker(first);
  assert.equal((await f.call({ action: 'list' }, worker)).ok, false);
  assert.equal((await f.call({ action: 'cancel', target: 'g1' }, worker)).ok, false);
  assert.equal((await f.call({ action: 'list' }, { ...worker, metadata: f.parent.metadata })).ok, false);
  assert.equal(buildBotGoalStackAppendix(f.store, worker), '');
  for (const args of [
    { action: 'list' }, { action: 'create', text: 'Second objective' },
    { action: 'amend', target: first.id, text: 'Preserve the output format' },
    { action: 'replace', target: 'g2', text: 'Updated objective' },
    { action: 'reorder', ordered: ['g2', 'g1'] },
    { action: 'priority', target: 'g1', priority: 5 },
    { action: 'pause', target: 'g2' }, { action: 'resume', target: 'g2' },
    { action: 'cancel', target: 'g2' },
  ]) assert.equal((await f.call(args)).ok, true, JSON.stringify(args));
  assert.equal(f.read(first.id).status, 'queued');
  assert.equal(f.read(first.id).constraints.at(-1), 'Preserve the output format');
});

test('explicit unknown alias overrides composer [goal:id] prefix and natural Chinese reorder creates no extra goal [AC:bot-commander-task-stack#AC-4] [AC:bot-commander-task-stack#AC-5]', async t => {
  const f = fixture(t);
  const first = f.create('First objective');
  const second = f.create('Second objective');
  await f.intake(`[goal:${first.id}] 取消 g99`);
  await f.intake('[goal:g1] 我想取消 g99');
  await f.intake('[goal:g1] I want to cancel g99');
  assert.equal(f.read(first.id).status, 'queued');
  assert.equal(f.read(second.id).status, 'queued');
  assert.match(JSON.stringify(f.store.listUnclaimedInbox(f.parent.id)), /ambiguous goal reference/);

  // Prefix-only commander commands still target the composer-selected goal for replace and reorder,
  // even when the replacement payload itself mentions another goal alias (e.g. `g3`).
  await f.intake('[goal:g2] 改成整理 g3 的报告');
  assert.equal(f.read(second.id).objective, '整理 g3 的报告');
  assert.equal(f.read(second.id).constraints.length, 0);
  await f.intake('[goal:g2] 改成整理新报告');
  assert.equal(f.read(second.id).objective, '整理新报告');
  assert.equal(f.read(second.id).constraints.length, 0);
  await f.intake('[goal:g2] 排到最前面');
  assert.deepEqual(f.list().map(goal => goal.id), [second.id, first.id]);
  assert.equal(f.read(second.id).constraints.length, 0);
  await f.intake('[goal:g1] 排到 g2 前面');
  assert.deepEqual(f.list().map(goal => goal.id), [first.id, second.id]);

  await f.intake('先把 g2 做完，再做 g1');
  assert.equal(f.list().length, 2);
  assert.deepEqual(f.list().map(goal => goal.id), [second.id, first.id]);
});

test('detached commander execution lease expiry releases replacement goal as queued, preserves late wait/cost receipt, and blocks unsafe amendments [AC:bot-commander-task-stack#AC-2] [AC:bot-commander-task-stack#AC-3]', async t => {
  const f = fixture(t);
  const first = f.create('Original canonical task');
  const execution = f.bind(first, f.parent);
  await f.intake('把 g1 改成 Replacement canonical task');
  assert.equal(f.cancelled.length, 0);
  const afterReplace = f.read(first.id);
  assert.equal(afterReplace.status, 'queued');
  assert.equal(afterReplace.draining, true);
  // Simulate detached execution lease expiring via scheduler recover() before canonical turn finishes.
  const expiredService = new BotGoalService(f.store, () => execution.leaseUntil + 1000, f.parent.id);
  expiredService.recover('bot');
  const recovered = f.read(first.id);
  assert.equal(recovered.status, 'queued');
  assert.equal(recovered.draining, false);
  assert.equal(recovered.blockedReason, undefined);

  // If the detached execution later reports an external wait & cost before a successor starts,
  // both are still recorded and block claiming the replacement until that child work drains.
  const lateWorker = f.worker(first);
  f.service.report('bot', execution.id, {
    kind: 'waiting',
    summary: 'Late child work receipt',
    costUsd: 0.25,
    wait: { source: 'session', correlationId: lateWorker.id }
  });
  const afterLateReport = f.read(first.id);
  assert.equal(afterLateReport.costUsd, 0.25);
  assert.equal(afterLateReport.draining, true);
  assert.equal(afterLateReport.wait?.correlationId, lateWorker.id);
  assert.equal(f.service.claim('bot', first.id, { strategy: 'direct' }), undefined);
  f.service.finishAmendDrain('bot', first.id, { summary: 'Drained', evidence: ['old'], costUsd: 0.125 });
  const claimed = f.service.claim('bot', first.id, { strategy: 'direct' });
  assert.ok(claimed);
  assert.equal(claimed.goalRevision, recovered.revision);
  assert.equal(f.read(first.id).costUsd, 0.375);

  // Detached amendment with safeToRetry === false must still block on lease expiry for external-effect reconciliation.
  const f2 = fixture(t);
  const amended = f2.create('Stateful canonical task');
  const amendExec = f2.bind(amended, f2.parent);
  assert.equal(amendExec.safeToRetry, false);
  await f2.intake('给 g1 补充约束：保留原有文件');
  assert.equal(f2.cancelled.length, 0);
  const expiredAmendService = new BotGoalService(f2.store, () => amendExec.leaseUntil + 1000, f2.parent.id);
  expiredAmendService.recover('bot');
  const recoveredAmend = f2.read(amended.id);
  assert.equal(recoveredAmend.status, 'blocked');
  assert.match(recoveredAmend.blockedReason ?? '', /verify external effects/i);
  assert.equal(f2.service.claim('bot', amended.id, { strategy: 'direct' }), undefined);
});

test('a whole-message read-only boundary is not split into a goal by commander intake [AC:bot-commander-task-stack#AC-5]', async t => {
  const f = fixture(t);
  const text = '只读查一下候选供应商，顺便查看当前任务栈，另外不要创建任何文件';
  const intents = classifyCommanderGoalIntents(text, []) ?? [];
  assert.deepEqual(intents.filter(intent => intent.kind !== 'query' && intent.kind !== 'chat'), []);
  await f.intake(text);
  assert.deepEqual(f.list(), []);
  // Negated actions with arbitrary prepositional phrases stay constraints, never goals.
  await f.intake('只读查一下候选供应商，顺便查看当前任务栈，另外不要发送任何消息');
  await f.intake('只读查一下候选供应商，顺便查看当前任务栈，另外不要给任何人发送消息');
  await f.intake('只读查一下候选供应商，顺便查看当前任务栈，另外不要以公司的任何官方账号向本次调查涉及的候选供应商发送消息');
  assert.deepEqual(f.list(), []);
  // A positive stack mutation alongside a read-only clause (comma-marker OR semicolon) executes cleanly without creating goals,
  // and semicolon-separated continuation clauses inside a replace payload stay attached to the replacement objective.
  const first = f.create('First vendor task');
  const second = f.create('Second vendor task');
  await f.intake('只读查一下候选供应商，顺便查看当前任务栈，另外把 g2 置顶');
  assert.deepEqual(f.list().map(goal => goal.id), [second.id, first.id]);
  await f.intake('只读查一下候选供应商；把 g1 置顶');
  assert.deepEqual(f.list().map(goal => goal.id), [first.id, second.id]);
  await f.intake('只读查一下候选供应商；把 g2 改成核对报价；保留原始附件');
  assert.equal(f.list().length, 2);
  assert.equal(f.read(second.id).objective, '核对报价；保留原始附件');
  // Quoted replace payloads (even containing `; 另外取消 g1`) stay intact without cancelling siblings,
  // while an explicit stack control AFTER a closing quote/semicolon still executes separately.
  const third = f.create('Third vendor task');
  await f.intake('把 g2 改成「核对报价；取消 g1；保留原始附件」');
  assert.equal(f.list().length, 3);
  assert.equal(f.read(first.id).status, 'queued');
  assert.equal(f.read(second.id).objective, '「核对报价；取消 g1；保留原始附件」');
  await f.intake('把 g2 改成「核对报价；另外取消 g1；保留原始附件」');
  assert.equal(f.list().length, 3);
  assert.equal(f.read(first.id).status, 'queued');
  assert.equal(f.read(second.id).objective, '「核对报价；另外取消 g1；保留原始附件」');
  await f.intake('只读查一下候选供应商；把 g2 改成核对报价；保留 g3 的暂停记录');
  assert.equal(f.list().length, 3);
  assert.equal(f.read(second.id).objective, '核对报价；保留 g3 的暂停记录');
  assert.equal(f.read(third.id).status, 'queued');
  await f.intake('给 g2 追加要求：核对原稿；暂停 g3');
  assert.equal(f.read(second.id).constraints.at(-1), '核对原稿');
  assert.equal(f.read(third.id).status, 'paused');
  f.service.control('bot', third.id, 'resume');
  await f.intake('把 g2 改成「最终报价」；取消 g1');
  assert.equal(f.read(second.id).objective, '「最终报价」');
  assert.equal(f.read(first.id).status, 'cancelled');
  // Escaped quotes inside a quoted replace stay intact, unclosed measurement quotes (12") do not swallow commands,
  // ordinary semicolon-linked work stays one goal, and doubled semicolons still trigger explicit `另外` splits.
  const fQuote = fixture(t);
  const q1 = fQuote.create('First quoted task');
  const q2 = fQuote.create('Second quoted task');
  await fQuote.intake('replace g2 with "Check \\"quote; cancel g1; preserve attachments\\""');
  assert.equal(fQuote.list().length, 2);
  assert.equal(fQuote.read(q1.id).status, 'queued');
  assert.equal(fQuote.read(q2.id).objective, '"Check \\"quote; cancel g1; preserve attachments\\""');
  await fQuote.intake('把 g2 改成核对 12" 显示器报价；另外取消 g1');
  assert.equal(fQuote.read(q2.id).objective, '核对 12" 显示器报价');
  assert.equal(fQuote.read(q1.id).status, 'cancelled');
  await fQuote.intake('把 g2 改成核对报价；另外修复登录页；验证回归');
  assert.equal(fQuote.list().length, 3);
  assert.match(fQuote.list().at(-1).objective, /修复登录页；验证回归/);
  await fQuote.intake('把 g2 改成核对新报价；；另外实现导出报表功能');
  assert.equal(fQuote.list().length, 4);
  assert.equal(fQuote.read(q2.id).objective, '核对新报价');
  assert.match(fQuote.list().at(-1).objective, /实现导出报表功能/);
  // Semicolon-separated stack controls execute each concrete command instead of short-circuiting to clarify.
  await f.intake('暂停 g3；把 g2 置顶');
  assert.equal(f.read(third.id).status, 'paused');
  assert.deepEqual(f.list().filter(goal => goal.status !== 'cancelled').map(goal => goal.id), [second.id, third.id]);
  // Bare `不` inside an adjective (不合格) and `别` inside `分别` must NOT swallow positive actions (`发送`).
  await f.intake('只读查一下不合格的候选供应商并发送结果');
  assert.equal(f.list().some(goal => /不合格的候选供应商并发送结果/.test(goal.objective)), true);
  await f.intake('只读查一下候选供应商，分别向本次调查涉及的所有候选供应商的官方账号发送消息');
  assert.equal(f.list().some(goal => /分别向本次调查涉及的所有候选供应商/.test(goal.objective)), true);
  // A positive work clause beside a negated one still splits normally.
  const mixed = classifyCommanderGoalIntents('修复登录页的崩溃问题，另外不要创建任何文件', []);
  assert.ok(mixed === undefined || mixed.every(intent => intent.kind !== 'new_goal' || !/^不要创建/.test(intent.text)));
});

test('goal_stack resume is refused after an unbound continue until the turn answers or an explicit stack intent arrives [AC:bot-commander-task-stack#AC-5] [AC:bot-commander-task-stack#AC-6]', async t => {
  const f = fixture(t);
  const first = f.create('Quarterly vendor analysis');
  f.service.block('bot', first.id, 'Waiting on the user');
  await f.intake('谢谢');
  await f.intake('继续');
  assert.equal(f.store.getSession(f.parent.id).metadata.botContinueUnboundReceipt !== undefined, true);
  const refused = await f.call({ action: 'resume', target: 'g1' });
  assert.equal(refused.ok, false);
  assert.match(refused.content, /Ask the user which goal/);
  assert.equal(f.read(first.id).status, 'blocked');
  // Non-resume stack actions stay available.
  assert.equal((await f.call({ action: 'list' })).ok, true);

  // A casual greeting or tool-call preamble before the assistant answers must NOT clear the guard.
  await f.intake('你好');
  assert.equal(f.store.getSession(f.parent.id).metadata.botContinueUnboundReceipt !== undefined, true);
  assert.equal((await f.call({ action: 'resume', target: 'g1' })).ok, false);
  f.store.appendMessage(f.parent.id, 'assistant', [
    { type: 'text', text: '我先查看任务栈' },
    { type: 'tool_call', toolCallId: 'tc-1', name: 'goal_stack', input: { action: 'list' } },
  ]);
  await f.intake('收到');
  assert.equal(f.store.getSession(f.parent.id).metadata.botContinueUnboundReceipt !== undefined, true);
  assert.equal((await f.call({ action: 'resume', target: 'g1' })).ok, false);

  // An unvalidated/unknown stack control (`恢复 g99`) clarifies without mutating and must NOT clear the guard.
  await f.intake('恢复 g99');
  assert.equal(f.store.getSession(f.parent.id).metadata.botContinueUnboundReceipt !== undefined, true);
  assert.equal((await f.call({ action: 'resume', target: 'g1' })).ok, false);

  // Once the turn actually answers, resume works immediately even before another human message arrives,
  // and the next human message also clears the persisted metadata guard.
  f.store.appendMessage(f.parent.id, 'assistant', [{ type: 'text', text: '请问您想继续哪个目标？' }]);
  const resumedAfterAnswer = await f.call({ action: 'resume', target: 'g1' });
  assert.equal(resumedAfterAnswer.ok, true, resumedAfterAnswer.content);
  f.service.block('bot', first.id, 'Waiting again');
  await f.intake('好的');
  assert.equal(f.store.getSession(f.parent.id).metadata.botContinueUnboundReceipt, undefined);
  const resumed = await f.call({ action: 'resume', target: 'g1' });
  assert.equal(resumed.ok, true, resumed.content);

  // Even if `继续` and `你好` arrive in the same intake batch, the guard holds until an explicit stack intent clears it.
  const f2 = fixture(t);
  const blocked = f2.create('Another blocked task');
  f2.service.block('bot', blocked.id, 'Waiting on input');
  await f2.intake('谢谢');
  f2.store.appendMessage(f2.parent.id, 'user', [{ type: 'text', text: '继续' }]);
  requestHumanRun(f2.store, f2.parent.id);
  f2.store.appendMessage(f2.parent.id, 'user', [{ type: 'text', text: '你好' }]);
  requestHumanRun(f2.store, f2.parent.id);
  await prepareGoalIntake(f2.host, f2.store.getSession(f2.parent.id));
  assert.equal(f2.store.getSession(f2.parent.id).metadata.botContinueUnboundReceipt !== undefined, true);
  assert.equal((await f2.call({ action: 'resume', target: 'g1' })).ok, false);
  await f2.intake('恢复 g1');
  assert.equal(f2.store.getSession(f2.parent.id).metadata.botContinueUnboundReceipt, undefined);
  assert.equal(f2.read(blocked.id).status, 'queued');
});

test('a detached commander turn holds its dispatched child across recovery, pause/resume, and drains the rev-1 wait cleanly [AC:bot-commander-task-stack#AC-3]', async t => {
  const f = fixture(t);
  const first = f.create('Original canonical task');
  const execution = f.bind(first, f.parent);
  const child = f.worker(first);
  f.store.updateSession(child.id, {
    metadata: {
      ...child.metadata,
      botGoalWorker: true,
      botGoalWorkerRevision: execution.goalRevision,
      botGoalWorkerExecutionId: execution.id,
      botGoalWorkerFence: execution.fence,
    },
  });
  const live = f.store.getSession(f.parent.id);
  f.store.updateSession(live.id, {
    metadata: {
      ...live.metadata,
      botGoalDispatch: { executionId: execution.id, request: {}, result: { status: 'waiting' } },
      botGoalAuthorizedWaits: [{
        goalId: first.id,
        executionId: execution.id,
        source: 'session',
        correlationId: child.id,
        revision: execution.goalRevision,
        fence: execution.fence,
      }],
      botGoalCheckpoint: { kind: 'waiting', summary: 'Child launched', wait: { source: 'session', correlationId: child.id } },
    },
  });
  await f.intake('把 g1 改成 Replacement canonical task');
  assert.equal(f.read(first.id).draining, true);
  const snapshot = f.store.getDaemonControl('bot_goals:bot');
  snapshot.executions.find(item => item.id === execution.id).leaseUntil = Date.now() - 1000;
  f.store.setDaemonControl('bot_goals:bot', snapshot);

  // The canonical writer is gone, but the rev 1 child still holds its writer.
  f.running.delete(f.parent.id);
  f.store.claimWriter(child.id, 'child-writer');
  try {
    await tickBotGoals(f.host);
    const held = f.read(first.id);
    assert.equal(held.activeExecutionId, execution.id);
    assert.equal(held.draining, true);
    assert.deepEqual(f.started, []);
  } finally {
    f.store.releaseWriter(child.id, 'child-writer');
  }

  // Once the child writer is gone, lease-expired detached recovery attaches the rev 1 child wait.
  await tickBotGoals(f.host);
  const recovered = f.read(first.id);
  assert.equal(recovered.activeExecutionId, undefined);
  assert.equal(recovered.draining, true);
  assert.equal(recovered.wait?.correlationId, child.id);
  assert.equal(f.service.claim('bot', first.id, { strategy: 'direct' }), undefined);
  assert.deepEqual(f.started, []);

  // Once the rev 1 child ends, the next tick drains the rev 1 authorized wait and starts rev 2 instead of blocking.
  f.store.updateSession(child.id, {
    status: 'idle',
    metadata: { ...f.store.getSession(child.id).metadata, outcome: { kind: 'completed' } },
  });
  await tickBotGoals(f.host);
  const drained = f.read(first.id);
  assert.equal(drained.status, 'running');
  assert.equal(drained.draining, false);
  assert.equal(drained.wait, undefined);
  assert.equal(drained.blockedReason, undefined);
  assert.equal(f.started.length, 1);

  // Pausing a detached commander turn mid-dispatch via real goal_dispatch must record runRef/safeToRetry=false
  // without throwing "Execution lease expired", and must hold the live child writer across pause + lease expiry.
  const f2 = fixture(t);
  const pausedGoal = f2.create('Paused canonical task');
  const pausedExec = f2.bind(pausedGoal, f2.parent);
  f2.service.updateExecution('bot', pausedExec.id, { safeToRetry: true });
  const pausedChild = f2.worker(pausedGoal);
  const dispatchTool = createRuntimeGoalDispatchTool({
    store: f2.store,
    goalHost: {
      ...f2.host,
      capabilities: () => ({ registeredTools: ['ptc_exec'], enabledStrategies: ['direct', 'ptc'] }),
    },
    deps: () => ({ store: f2.store, tools: [] }),
    filePolicy: async () => undefined,
    authorizedTools: () => [{ name: 'ptc_exec', description: 'ptc', inputSchema: { type: 'object' }, execute: async () => ({ ok: true, content: 'ok' }) }],
    runWorker: async () => {
      // Simulate user pausing the goal while the child dispatch is in flight.
      f2.service.control('bot', pausedGoal.id, 'pause');
      return { status: 'waiting', reference: `session:${pausedChild.id}`, content: 'Child launched' };
    },
  });
  const dispatchResult = await dispatchTool.execute(
    { session: f2.store.getSession(f2.parent.id) },
    { preferredStrategy: 'ptc' },
  );
  assert.equal(dispatchResult.ok, true, dispatchResult.content);
  const updatedExec = f2.service.executions('bot', pausedGoal.id).find(item => item.id === pausedExec.id);
  assert.equal(updatedExec?.runRef, `session:${pausedChild.id}`);
  assert.equal(updatedExec?.safeToRetry, false);
  f2.running.delete(f2.parent.id);
  const expiredResumeService = new BotGoalService(f2.store, () => pausedExec.leaseUntil + 1000, f2.parent.id);
  f2.store.claimWriter(pausedChild.id, 'paused-child-writer');
  try {
    assert.throws(() => expiredResumeService.control('bot', pausedGoal.id, 'resume'), /Execution still draining/);
    assert.equal(f2.read(pausedGoal.id).status, 'paused');
    assert.equal(f2.read(pausedGoal.id).activeExecutionId, pausedExec.id);
  } finally {
    f2.store.releaseWriter(pausedChild.id, 'paused-child-writer');
  }
  // Even after the child writer releases, resuming before the carried wait drains still refuses to launch rev 2.
  assert.throws(() => expiredResumeService.control('bot', pausedGoal.id, 'resume'), /Execution still draining/);
});

test('a reordered pending goal stays in the canonical turn and only the other receipt is forked [AC:bot-commander-task-stack#AC-4]', async t => {
  const f = fixture(t);
  await f.intake('修复登录页的崩溃问题');
  await f.intake('实现导出报表功能');
  const [g1, g2] = f.list();
  assert.ok(g1 && g2);
  f.service.reorder('bot', ['g2']);
  assert.equal(bindGoalExecution(f.host, f.store.getSession(f.parent.id)), true);
  assert.equal(f.store.getSession(f.parent.id).metadata.botGoalId, g2.id);

  const forked = [];
  const created = applyConcurrentBotForks({
    store: f.store, log: { warn() {} },
    runSession: async id => { forked.push(id); },
  }, f.parent.id, false);
  assert.equal(created.length, 1);
  const refs = parseConcurrentForks(f.store.getSession(f.parent.id).metadata);
  assert.deepEqual(refs.map(ref => ref.sourceMessageId), [g1.sourceMessageId]);
  assert.notEqual(refs[0].sourceMessageId, g2.sourceMessageId);
  assert.equal(f.store.getSession(created[0]).metadata.botGoalId, g1.id);
});
