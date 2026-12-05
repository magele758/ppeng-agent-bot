import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { applyConcurrentBotForks } from '../dist/bots/concurrent-fork.js';
import { botPrincipalKey, principalFromSession } from '../dist/bots/bot-identity.js';
import { ensureBotWorkSchema, getBotTask } from '../dist/bots/bot-work.js';
import { announceGoalState, bindGoalExecution, settleGoalExecution } from '../dist/bots/goals/runtime-host.js';
import { tickBotGoals } from '../dist/bots/goals/scheduler.js';
import { BotGoalService } from '../dist/bots/goals/service.js';
import { TURN_LIMIT_REASON } from '../dist/session/run-outcome.js';
import { SqliteStateStore } from '../dist/storage.js';
import { parkGoalDurableWait, terminalObservableCondition } from '../dist/waits/default-park.js';
import { DurableWaitStore } from '../dist/waits/store.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'goal-schedule-audit-'));
  const dbPath = join(dir, 'db.sqlite');
  const store = new SqliteStateStore(dbPath);
  t.after(() => {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const parent = store.createSession({
    title: 'Coordinator', mode: 'chat', agentId: 'general',
    metadata: { canonicalBotChat: true, botId: 'b', userId: 'owner' },
  });
  const service = new BotGoalService(store, Date.now, parent.id);
  const running = new Set();
  const runs = [];
  const cancelled = [];
  const host = {
    store,
    isRunning: id => running.has(id),
    cancel: id => cancelled.push(id),
    run: id => {
      running.add(id);
      runs.push(id);
      return new Promise(() => {});
    },
    capabilities: () => ({ registeredTools: ['spawn_subagent'], enabledStrategies: ['direct', 'subagent'] }),
  };
  const create = options => service.create({
    botId: 'b', sessionId: parent.id, title: 'Deliver verified output', objective: 'Deliver verified output', ...options,
  });
  const worker = (goal, { parentSessionId = parent.id, ...metadata } = {}) => store.createSession({
    title: 'Worker', mode: 'subagent', agentId: 'general', parentSessionId,
    metadata: { botId: 'b', userId: 'owner', botGoalId: goal.id, botGoalScopeSessionId: parent.id, ...metadata },
  });
  const read = goal => service.get('b', goal.id);
  return { store, dbPath, parent, service, host, running, runs, cancelled, create, worker, read };
}

function editSnapshot({ store }, edit) {
  const key = 'bot_goals:b';
  const state = store.getDaemonControl(key);
  edit(state);
  store.setDaemonControl(key, state);
}

function executionOf({ service }, goal, execution) {
  return service.executions('b', goal.id).find(item => item.id === execution.id);
}

function updateMetadata(store, sessionId, patch) {
  const session = store.getSession(sessionId);
  return store.updateSession(sessionId, { metadata: { ...session.metadata, ...patch } });
}

function registerWait({ store, parent }, goal, execution, source, ref) {
  return new DurableWaitStore(store).register({
    kind: 'goal', id: goal.id, botId: 'b', revision: execution.goalRevision,
    executionId: execution.id, sessionId: parent.id, scopeSessionId: parent.id,
  }, { source, ref, condition: terminalObservableCondition(source) });
}

function waitOn(f, goal, source, ref) {
  const execution = f.service.claim('b', goal.id, { strategy: 'direct' });
  f.service.updateExecution('b', execution.id, { sessionId: f.parent.id });
  const record = registerWait(f, goal, execution, source, ref);
  f.service.report('b', execution.id, {
    kind: 'waiting', summary: 'External work started', wait: { source: 'durable_wait', correlationId: record.id },
  });
  return { execution, record };
}

function delegatedTask(f, values = {}) {
  const { store, parent } = f;
  ensureBotWorkSchema(store);
  const principal = principalFromSession(store, parent);
  const id = 'task_peer';
  const now = new Date().toISOString();
  store.db.prepare(`INSERT INTO bot_work_tasks
    (id, principal, requester_bot, target_bot, input, status, attempt, result, failure_reason, created_at, updated_at)
    VALUES (?, ?, 'b', 'peer', 'work', ?, 1, ?, ?, ?, ?)`
  ).run(id, botPrincipalKey(principal), values.status ?? 'running', values.result ?? null, values.failureReason ?? null, now, now);
  return { id, read: () => getBotTask(store, principal, id) };
}

function assistant(store, sessionId, output) {
  store.appendMessage(sessionId, 'assistant', [{ type: 'text', text: output }]);
}

test('cancel, pause, and amend drain workers behind durable waits [AC:goal-schedule-concurrency-hardening#AC-4]', async t => {
  for (const source of ['session', 'bot_task']) {
    for (const action of ['cancel', 'pause', 'amend']) {
      await t.test(`${action} ${source}`, async t => {
        const f = fixture(t);
        const { store, service, host, running, runs, cancelled, create, worker, read } = f;
        const goal = create();
        const task = source === 'bot_task' ? delegatedTask(f) : undefined;
        const metadata = task
          ? { botWorkTaskId: task.id }
          : { botGoalId: undefined, botGoalScopeSessionId: undefined };
        const child = worker(goal, { usageCostUsd: 0.25, ...metadata });
        const approvalWorker = task && worker(goal, { botWorkTaskId: task.id });
        if (approvalWorker) store.updateSession(approvalWorker.id, { status: 'waiting_approval' });
        running.add(child.id);
        const { record } = waitOn(f, goal, source, task?.id ?? child.id);

        if (action === 'amend') service.amend('b', goal.id, 'Use the new delivery constraint');
        else service.control('b', goal.id, action);
        assert.equal(read(goal).draining, true);
        await tickBotGoals(host);

        assert.equal(new DurableWaitStore(store).get(record.id).status, 'cancelled');
        assert.ok(cancelled.includes(child.id));
        if (task) {
          assert.equal(task.read().status, 'cancelled');
          assert.ok(cancelled.includes(approvalWorker.id));
          assert.equal(store.getSession(approvalWorker.id).metadata.outcome.kind, 'aborted');
        }
        assert.equal(read(goal).draining, true);
        assert.equal(runs.length, 0);

        running.delete(child.id);
        assistant(store, child.id, 'Partial result before cancellation');
        await tickBotGoals(host);
        const settled = read(goal);
        assert.equal(settled.draining, false);
        assert.equal(settled.wait, undefined);
        if (action === 'amend') {
          assert.equal(settled.revision, 2);
          assert.deepEqual(settled.constraints, ['Use the new delivery constraint']);
          assert.ok(settled.evidence.some(item => item.includes('Partial result before cancellation')));
          assert.equal(settled.costUsd, 0.25);
          assert.equal(runs.length, 1);
        } else {
          assert.equal(settled.status, action === 'cancel' ? 'cancelled' : 'paused');
          assert.equal(runs.length, 0);
        }
      });
    }
  }
});

test('last-attempt durable completions preserve execution identity, evidence, and costs once [AC:goal-schedule-concurrency-hardening#AC-4]', async t => {
  for (const source of ['session', 'bot_task']) {
    await t.test(source, async t => {
      const f = fixture(t);
      const { store, service, host, parent, create, worker, read, runs } = f;
      service.updateSettings({ maxAttempts: 1 });
      const goal = create();
      const task = source === 'bot_task' ? delegatedTask(f, {
        status: 'completed', result: 'Delegation receipt', failureReason: 'Prior retry reason',
      }) : undefined;
      const workerMetadata = task ? { botWorkTaskId: task.id } : {};
      const child = worker(goal, { ...workerMetadata, usageCostUsd: 0.75 });
      store.updateSession(child.id, { status: 'completed' });
      assistant(store, child.id, 'Observed verification output');
      if (task) {
        const billed = worker(goal, { ...workerMetadata, usageCostUsd: 0.5 });
        const billedExecution = service.claim('b', goal.id, { strategy: 'direct' });
        service.updateExecution('b', billedExecution.id, { sessionId: billed.id });
        service.report('b', billedExecution.id, { kind: 'progress', summary: 'Preparation billed', costUsd: 0.5 });
        service.extendLimits('b', goal.id, { additionalAttempts: 1 });
        service.control('b', goal.id, 'resume');
        assistant(store, billed.id, 'Preparation evidence');
        const coordinator = worker(goal, { ...workerMetadata, canonicalBotChat: true, usageCostUsd: 50 });
        assistant(store, coordinator.id, 'Unrelated coordinator history');
      }
      const { execution, record } = waitOn(f, goal, source, task?.id ?? child.id);
      await tickBotGoals(host);
      await tickBotGoals(host);
      const saved = read(goal);
      assert.equal(saved.status, 'pending_review');
      assert.equal(saved.wait, undefined);
      assert.equal(saved.costUsd, task ? 1.25 : 0.75);
      assert.ok(saved.evidence.some(item => item.includes('Observed verification output')));
      if (task) {
        for (const evidence of ['Delegation receipt', 'Prior retry reason', 'Preparation evidence']) {
          assert.ok(saved.evidence.some(item => item.includes(evidence)), evidence);
        }
        assert.ok(saved.evidence.every(item => !item.includes('Unrelated coordinator history')));
      }
      assert.equal(new DurableWaitStore(store).get(record.id).status, 'consumed');
      const wake = store.getDaemonControl('bot_goals:b').wakeEvents.find(event => event.eventId === record.id);
      assert.equal(wake.executionId, execution.id);
      assert.equal(wake.revision, execution.goalRevision);
      assert.equal(wake.fence, execution.fence);
      assert.equal(wake.sessionId, parent.id);
      assert.deepEqual(runs, []);
    });
  }
});

test('a nested approval in a durable session wait holds recovery after lease expiry [AC:goal-schedule-concurrency-hardening#AC-4]', async t => {
  const f = fixture(t);
  const { store, service, host, parent, create, worker, read, runs } = f;
  const goal = create();
  const child = worker(goal);
  store.updateSession(child.id, { status: 'running' });
  const nested = worker(goal, { parentSessionId: child.id });
  store.updateSession(nested.id, { status: 'waiting_approval' });
  store.createApproval({ sessionId: nested.id, toolName: 'write_file', reason: 'Confirm the change', args: {} });
  const execution = service.claim('b', goal.id, { strategy: 'subagent', safeToRetry: true });
  const record = registerWait(f, goal, execution, 'session', child.id);
  editSnapshot(f, state => {
    const item = state.goals.find(item => item.id === goal.id);
    item.status = 'waiting';
    item.wait = { source: 'durable_wait', correlationId: record.id };
    const attempt = state.executions.find(item => item.id === execution.id);
    attempt.sessionId = child.id;
    attempt.runRef = `session:${child.id}`;
    attempt.leaseUntil = Date.now() - 1;
  });
  host.executionInterrupted = id => id === child.id;

  await tickBotGoals(host);
  assert.equal(read(goal).status, 'waiting');
  assert.match(read(goal).nextStep, /approval of write_file/i);
  assert.equal(executionOf(f, goal, execution).status, 'running');
  assert.equal(new DurableWaitStore(store).get(record.id).owner.scopeSessionId, parent.id);
  assert.deepEqual(runs, []);
});

function bindSettlementSession(f, goal, session, metadata = {}) {
  const execution = f.service.claim('b', goal.id, { strategy: 'direct' });
  f.service.updateExecution('b', execution.id, { sessionId: session.id });
  updateMetadata(f.store, session.id, {
    botGoalId: goal.id, botGoalExecutionId: execution.id, botGoalScopeSessionId: f.parent.id, ...metadata,
  });
  return execution;
}

test('dispatch waits keep the originating execution revision across amendment [AC:goal-schedule-concurrency-hardening#AC-4]', async t => {
  const f = fixture(t);
  const { store, service, host, parent, create, worker, read } = f;
  const goal = create();
  const child = worker(goal);
  const execution = bindSettlementSession(f, goal, parent, {
    botGoalCheckpoint: {
      kind: 'waiting', summary: 'Dispatch launched', wait: { source: 'session', correlationId: child.id },
    },
  });
  service.amend('b', goal.id, 'Updated constraint while dispatch was running');

  await settleGoalExecution(host, parent.id);
  const saved = read(goal);
  assert.equal(saved.revision, 2);
  assert.equal(saved.draining, true);
  assert.equal(saved.wait.source, 'durable_wait');
  const record = new DurableWaitStore(store).get(saved.wait.correlationId);
  assert.equal(record.owner.executionId, execution.id);
  assert.equal(record.owner.revision, execution.goalRevision);
  assert.equal(record.spec.ref, child.id);
});

test('a replaced execution keeps its session checkpoint and cancels stale park registrations [AC:goal-schedule-concurrency-hardening#AC-5]', async t => {
  for (const replaced of ['execution', 'writer']) {
    await t.test(replaced, async t => {
      const f = fixture(t);
      const { store, parent, create, worker } = f;
      const goal = create();
      const child = worker(goal);
      const execution = bindSettlementSession(f, goal, parent);
      const stale = store.getSession(parent.id);
      const savedCheckpoint = { kind: 'progress', summary: 'New execution progress' };
      updateWithReplacement(store, parent.id, replaced, savedCheckpoint);
      const park = () => parkGoalDurableWait(
        store, stale, goal, execution.id, { source: 'session', correlationId: child.id }, 'Old execution wait',
      );
      const result = replaced === 'writer'
        ? await store.runWithWriter(parent.id, 'stale-writer', async () => park())
        : park();

      assert.equal(result, undefined);
      const live = store.getSession(parent.id);
      assert.equal(live.metadata.agentWaitId, 'existing-wait');
      assert.deepEqual(live.metadata.botGoalCheckpoint, savedCheckpoint);
      const waits = store.db.prepare('SELECT status, payload FROM agent_waits').all();
      assert.deepEqual(waits.map(row => row.status), ['cancelled']);
      assert.equal(JSON.parse(waits[0].payload).reason, 'Execution superseded');
      if (replaced === 'writer') store.releaseWriter(parent.id, 'current-writer');
    });
  }
});

function updateWithReplacement(store, sessionId, replaced, checkpoint) {
  updateMetadata(store, sessionId, {
    agentWaitId: 'existing-wait', botGoalCheckpoint: checkpoint,
    ...(replaced === 'execution' && { botGoalExecutionId: 'successor-execution' }),
  });
  if (replaced === 'writer') store.claimWriter(sessionId, 'current-writer');
}

test('settlement preserves a successor execution profile and tolerates losing the session writer [AC:goal-schedule-concurrency-hardening#AC-5]', async t => {
  for (const replaced of ['execution', 'writer']) {
    await t.test(replaced, async t => {
      const f = fixture(t);
      const { store, host, parent, worker, create, read } = f;
      const goal = create();
      const session = worker(goal);
      const execution = bindSettlementSession(f, goal, session, {
        taskRunMode: 'auto', orchestrationEngine: 'legacy',
        botGoalOriginalProfile: { taskRunMode: 'chat', orchestrationEngine: 'native' },
      });
      assistant(store, session.id, 'Old execution observed output');
      if (replaced === 'writer') store.claimWriter(session.id, 'stale-writer');
      const newProfile = { taskRunMode: 'plan', orchestrationEngine: 'native' };
      const settle = () => settleGoalExecution(host, session.id);
      host.judge = async () => {
        if (replaced === 'execution') {
          updateMetadata(store, session.id, {
            taskRunMode: 'deep', orchestrationEngine: 'swarm',
            botGoalExecutionId: 'successor-execution', botGoalOriginalProfile: newProfile,
          });
        } else {
          store.releaseWriter(session.id, 'stale-writer');
          store.claimWriter(session.id, 'current-writer');
        }
        throw new Error('Preserve output for review');
      };

      if (replaced === 'writer') await store.runWithWriter(session.id, 'stale-writer', settle);
      else await settle();
      assert.equal(executionOf(f, goal, execution).status, 'finished');
      assert.equal(read(goal).status, 'pending_review');
      const live = store.getSession(session.id);
      assert.equal(live.metadata.taskRunMode, replaced === 'execution' ? 'deep' : 'auto');
      assert.equal(live.metadata.orchestrationEngine, replaced === 'execution' ? 'swarm' : 'legacy');
      assert.deepEqual(live.metadata.botGoalOriginalProfile,
        replaced === 'execution' ? newProfile : { taskRunMode: 'chat', orchestrationEngine: 'native' });
      if (replaced === 'writer') store.releaseWriter(session.id, 'current-writer');
      assert.equal(store.getSession(parent.id).metadata.botGoalExecutionId, undefined);
    });
  }
});

function supersededExecutions(f) {
  const { service, create } = f;
  const goal = create();
  const old = service.claim('b', goal.id, { strategy: 'direct' });
  service.amend('b', goal.id, 'Successor constraint');
  editSnapshot(f, state => {
    const item = state.goals.find(item => item.id === goal.id);
    item.status = 'queued';
    item.activeExecutionId = undefined;
    item.draining = false;
  });
  const current = service.claim('b', goal.id, { strategy: 'direct' });
  service.amend('b', goal.id, 'An additional constraint, pending reconciliation');
  return { goal, old, current };
}

test('settling and recovering old execution rows preserves the successor goal state [AC:goal-schedule-concurrency-hardening#AC-5]', async t => {
  for (const operation of ['report', 'recover', 'recoverInterruptedExecution', 'resumeInterruptedCheckpoint']) {
    await t.test(operation, t => {
      const f = fixture(t);
      const { service, read } = f;
      const { goal, old, current } = supersededExecutions(f);
      const before = read(goal);
      if (operation === 'report') {
        service.report('b', old.id, {
          kind: 'candidate_completed', summary: 'Old output', owner: old.owner, fence: old.fence,
          evidence: ['old execution evidence'], costUsd: 0.25,
        });
      } else if (operation === 'recover') {
        editSnapshot(f, state => {
          state.executions.find(item => item.id === old.id).leaseUntil = Date.now() - 1;
        });
        service.recover('b');
      } else {
        service[operation]('b', old.id, 'Old checkpoint resume');
      }
      const after = read(goal);
      assert.equal(after.activeExecutionId, current.id);
      assert.equal(after.draining, true);
      assert.equal(after.status, before.status);
      assert.equal(after.blockedReason, before.blockedReason);
      assert.equal(after.nextStep, before.nextStep);
      assert.equal(executionOf(f, goal, current).status, 'running');
      assert.equal(executionOf(f, goal, old).status, operation === 'report' ? 'finished' : 'interrupted');
      if (operation === 'report') {
        assert.equal(after.costUsd, 0.25);
        assert.ok(after.evidence.includes('old execution evidence'));
      }
    });
  }
});

function startWaiting(f, goal) {
  const execution = f.service.claim('b', goal.id, { strategy: 'direct' });
  f.service.report('b', execution.id, {
    kind: 'waiting', summary: 'Waiting on external progress', wait: { source: 'session', correlationId: goal.id },
  });
  return execution;
}

test('child reports and wakes charge waiting ancestors only against their budgets [AC:goal-schedule-concurrency-hardening#AC-5]', t => {
  const f = fixture(t);
  const { service, create, read } = f;
  service.updateSettings({ maxAttempts: 1, maxNoProgress: 1, defaultBudgetUsd: 2 });
  const grandparent = create();
  startWaiting(f, grandparent);
  const parent = create({ parentGoalId: grandparent.id });
  startWaiting(f, parent);
  editSnapshot(f, state => {
    for (const goal of state.goals) goal.noProgress = 1;
    state.goals.find(goal => goal.id === grandparent.id).parentGoalId = parent.id;
  });

  for (const costUsd of [0, 0.5]) {
    const child = create({ parentGoalId: parent.id });
    const run = service.claim('b', child.id, { strategy: 'direct' });
    service.report('b', run.id, { kind: 'candidate_completed', summary: 'Child returned', costUsd });
    for (const ancestor of [parent, grandparent]) {
      assert.equal(read(ancestor).status, 'waiting');
      assert.equal(read(ancestor).costUsd, costUsd);
    }
  }

  const child = create({ parentGoalId: parent.id });
  const waiting = startWaiting(f, child);
  service.wake('b', {
    source: 'session', correlationId: child.id, eventId: 'worker-charge', goalId: child.id,
    executionId: waiting.id, revision: waiting.goalRevision, fence: waiting.fence, costUsd: 1.5,
  });
  for (const ancestor of [parent, grandparent]) {
    const billed = read(ancestor);
    assert.equal(billed.costUsd, 2);
    assert.equal(billed.status, 'blocked');
    assert.match(billed.blockedReason, /budget exhausted/i);
    assert.equal(billed.draining, true);
  }
});

test('amendment invalidates unverified completion and queues the new revision [AC:goal-schedule-concurrency-hardening#AC-5]', async t => {
  for (const leftOverWait of [false, true]) {
    await t.test(leftOverWait ? 'with external wait' : 'without external wait', t => {
      const f = fixture(t);
      const { service, create, read } = f;
      const goal = create();
      const execution = service.claim('b', goal.id, { strategy: 'direct' });
      service.report('b', execution.id, { kind: 'candidate_completed', summary: 'Original output', evidence: ['old output'] });
      assert.equal(read(goal).status, 'pending_review');
      if (leftOverWait) editSnapshot(f, state => {
        state.goals[0].wait = { source: 'session', correlationId: 'old-external-work' };
      });

      const amended = service.amend('b', goal.id, 'Verify the output against the revised requirements');
      assert.equal(amended.status, 'queued');
      assert.equal(amended.revision, 2);
      assert.equal(amended.blockedReason, undefined);
      assert.equal(Boolean(amended.draining), leftOverWait);
      assert.throws(() => service.control('b', goal.id, 'verify', { accepted: true }), /not pending verification/i);
    });
  }
});

test('goal intent selects candidates under the mutation lock and ambiguity leaves no write [AC:goal-schedule-concurrency-hardening#AC-5]', t => {
  const { store, service, create, read } = fixture(t);
  const target = create();
  const originalGet = store.getDaemonControl.bind(store);
  const candidateReads = [];
  t.mock.method(store, 'getDaemonControl', key => {
    if (key === 'bot_goals:b') candidateReads.push(store.db.isTransaction);
    return originalGet(key);
  });
  service.applyIntent('b', { kind: 'pause', sourceMessageId: 'pause' });
  assert.deepEqual(candidateReads, [true]);
  assert.equal(read(target).status, 'paused');
  create();
  candidateReads.length = 0;
  const changes = store.db.prepare('SELECT total_changes() AS count');
  const initial = changes.get().count;
  assert.deepEqual(service.applyIntent('b', { kind: 'cancel', sourceMessageId: 'which-goal' }), { clarification: true });
  assert.deepEqual(candidateReads, [true]);
  assert.equal(changes.get().count, initial);
});

test('goal notices roll back under a foreign writer and deliver once when it releases [AC:goal-schedule-concurrency-hardening#AC-5]', async t => {
  const { store, dbPath, service, host, parent, create, read } = fixture(t);
  const goal = create();
  const blocked = service.block('b', goal.id, 'Needs verification');
  const receipt = `bot.goal-notice:${goal.id}`;
  const other = new SqliteStateStore(dbPath);
  try {
    other.claimWriter(parent.id, 'foreign-turn');
    await assert.doesNotReject(tickBotGoals(host));
    assert.doesNotThrow(() => announceGoalState(host, blocked));
    assert.equal(store.getDaemonControl(receipt), undefined);
    assert.deepEqual(store.foldMessages(parent.id), []);
    assert.equal(read(goal).status, 'blocked');
  } finally {
    other.releaseWriter(parent.id, 'foreign-turn');
    other.db.close();
  }
  await tickBotGoals(host);
  await tickBotGoals(host);
  const messages = store.foldMessages(parent.id);
  assert.equal(messages.length, 1);
  assert.match(messages[0].parts[0].text, /goal update.*Needs verification/i);
  assert.ok(store.getDaemonControl(receipt));
});

test('turn-limit settlement preserves the report and restores its profile while the parent has a writer [AC:goal-schedule-concurrency-hardening#AC-5]', async t => {
  const f = fixture(t);
  const { store, dbPath, host, parent, create, worker, read } = f;
  const goal = create();
  const session = worker(goal);
  const execution = bindSettlementSession(f, goal, session, {
    taskRunMode: 'auto', orchestrationEngine: 'legacy', outcome: { kind: 'completed', reason: TURN_LIMIT_REASON },
    botGoalOriginalProfile: { taskRunMode: 'chat', orchestrationEngine: 'native' },
  });
  assistant(store, session.id, 'In-progress output at the step limit');
  const other = new SqliteStateStore(dbPath);
  try {
    other.claimWriter(parent.id, 'foreign-turn');
    await settleGoalExecution(host, session.id);
  } finally {
    other.releaseWriter(parent.id, 'foreign-turn');
    other.db.close();
  }
  assert.equal(executionOf(f, goal, execution).status, 'finished');
  assert.equal(read(goal).status, 'queued');
  assert.match(read(goal).nextStep, /turn limit/i);
  assert.equal(store.getSession(session.id).metadata.taskRunMode, 'chat');
  assert.equal(store.getSession(session.id).metadata.botGoalOriginalProfile, undefined);
});

function queueFork({ store, parent }, goal) {
  const first = store.appendMessage(parent.id, 'user', [{ type: 'text', text: 'Keep working on the coordinator' }]);
  const next = store.appendMessage(parent.id, 'user', [{ type: 'text', text: 'Run the separate forked goal' }]);
  store.setDaemonControl(`session.humanContinuation:${parent.id}`, {
    pending: [first, next].map(message => ({ id: message.id, seq: message.seq })),
  });
  store.setDaemonControl(`bot.goal-intake:${parent.id}`, { [next.id]: goal.id });
}

test('a concurrency-capped fork never emits a fictitious completion note [AC:goal-schedule-concurrency-hardening#AC-5]', async t => {
  const f = fixture(t);
  const { store, service, host, parent, create, read } = f;
  service.updateSettings({ maxConcurrent: 1, preferredStrategy: 'direct' });
  const busy = create();
  service.claim('b', busy.id, { strategy: 'direct' });
  const queued = create();
  queueFork(f, queued);
  const [child] = applyConcurrentBotForks({
    store,
    async runSession(id) {
      assert.equal(bindGoalExecution(host, store.getSession(id)), false);
    },
    log: { warn(message) { assert.fail(message); } },
  }, parent.id, true);
  await setImmediate();
  assert.ok(child);
  assert.equal(read(queued).status, 'queued');
  assert.match(read(queued).blockedReason, /concurrency capacity/);
  assert.equal(store.getSession(child).metadata.botGoalExecutionId, undefined);
  assert.ok(store.foldMessages(parent.id).every(message => message.parts.every(part => !part.text?.includes('【子代理完成】'))));
});

test('fork settlement continues after the coordinator writer changes [AC:goal-schedule-concurrency-hardening#AC-5]', async t => {
  const f = fixture(t);
  const { store, service, parent, create, read } = f;
  const goal = create();
  const execution = service.claim('b', goal.id, { strategy: 'subagent' });
  queueFork(f, goal);
  const { promise, resolve } = Promise.withResolvers();
  store.claimWriter(parent.id, 'old-coordinator');
  await store.runWithWriter(parent.id, 'old-coordinator', async () => {
    const [child] = applyConcurrentBotForks({
      store,
      async runSession(id) {
        await promise;
        service.updateExecution('b', execution.id, { sessionId: id });
        updateMetadata(store, id, { botGoalExecutionId: execution.id });
        assistant(store, id, 'The fork result was recorded');
      },
      log: { warn(message) { assert.fail(message); } },
    }, parent.id, true);
    assert.ok(child);
    store.releaseWriter(parent.id, 'old-coordinator');
    store.claimWriter(parent.id, 'new-coordinator');
    assert.equal(store.isSessionWriterLive(parent.id), true);
    resolve();
    await setImmediate();
  });
  store.releaseWriter(parent.id, 'new-coordinator');
  assert.equal(executionOf(f, goal, execution).status, 'finished');
  assert.equal(read(goal).status, 'pending_review');
  assert.ok(read(goal).evidence.some(item => item.includes('fork result was recorded')));
});

function expireExecution(f, execution) {
  editSnapshot(f, state => {
    state.executions.find(item => item.id === execution.id).leaseUntil = Date.now() - 1;
  });
}

test('dispatch approval renews an expired lease and defers resumption while a writer is live [AC:goal-schedule-concurrency-hardening#AC-5]', async t => {
  const f = fixture(t);
  const { store, dbPath, host, create, worker, read, runs } = f;
  const goal = create();
  const session = worker(goal);
  const execution = bindSettlementSession(f, goal, session);
  const request = { preferredStrategy: 'subagent' };
  const launch = { scope: goal.id };
  store.updateSession(session.id, {
    status: 'waiting_approval',
    metadata: {
      ...store.getSession(session.id).metadata,
      botGoalDispatch: { executionId: execution.id, request, result: { waitingApproval: true } },
    },
  });
  store.setDaemonControl(`bot.goal-tool-ledger:${session.id}:${execution.id}`, [
    { parts: [{ type: 'tool_call', toolCallId: 'launch', name: 'spawn_subagent', input: launch }] },
    { parts: [{ type: 'tool_result', toolCallId: 'launch', content: JSON.stringify({ status: 'goal_dispatch_waiting_approval' }) }] },
  ]);
  const approval = store.createApproval({
    sessionId: session.id, toolName: 'spawn_subagent', reason: 'Approve the worker', args: launch,
  });
  expireExecution(f, execution);

  await tickBotGoals(host);

  assert.equal(read(goal).activeExecutionId, execution.id);
  assert.equal(executionOf(f, goal, execution).status, 'running');
  assert.ok(executionOf(f, goal, execution).leaseUntil > Date.now());
  assert.deepEqual(runs, []);

  const other = new SqliteStateStore(dbPath);
  try {
    other.claimWriter(session.id, 'foreign-approval-writer');
    store.updateApproval(approval.id, 'approved');
    expireExecution(f, execution);
    await tickBotGoals(host);
    assert.equal(read(goal).activeExecutionId, execution.id);
    assert.ok(executionOf(f, goal, execution).leaseUntil > Date.now());
    assert.equal(store.getSession(session.id).status, 'waiting_approval');
    assert.equal(store.getSession(session.id).metadata.botGoalApprovalResume, undefined);
    assert.deepEqual(runs, []);
  } finally {
    other.releaseWriter(session.id, 'foreign-approval-writer');
    other.db.close();
  }
  await tickBotGoals(host);
  await tickBotGoals(host);
  assert.deepEqual(runs, [session.id]);
  assert.equal(read(goal).activeExecutionId, execution.id);
  assert.equal(read(goal).attempts, 1);
  assert.ok(store.getSession(session.id).metadata.botGoalApprovalResume);
});

test('finished child with a live writer holds settlement and recovery until it releases the session [AC:goal-schedule-concurrency-hardening#AC-5]', async t => {
  const f = fixture(t);
  const { store, dbPath, parent, service, host, create, worker, read, runs } = f;
  const goal = create();
  const child = worker(goal);
  store.updateSession(child.id, { status: 'completed' });
  assistant(store, child.id, 'Child evidence is being finalized');
  const execution = bindSettlementSession(f, goal, parent);
  service.updateExecution('b', execution.id, { runRef: `session:${child.id}` });
  expireExecution(f, execution);
  let calls = 0;
  host.judge = async () => {
    calls++;
    throw new Error('No verified verdict');
  };

  const other = new SqliteStateStore(dbPath);
  try {
    other.claimWriter(child.id, 'foreign-child-writer');
    await tickBotGoals(host);
    assert.equal(calls, 0);
    assert.equal(read(goal).activeExecutionId, execution.id);
    assert.equal(executionOf(f, goal, execution).status, 'running');
    assert.deepEqual(runs, []);
  } finally {
    other.releaseWriter(child.id, 'foreign-child-writer');
    other.db.close();
  }
  await tickBotGoals(host);
  assert.equal(calls, 1);
  assert.equal(executionOf(f, goal, execution).status, 'finished');
  assert.equal(read(goal).status, 'pending_review');
  assert.match(read(goal).evidence.join(' '), /Child evidence is being finalized/);
});

test('the child judge receives a renewed lease and a turn-limit result starts the next attempt [AC:goal-schedule-concurrency-hardening#AC-5]', async t => {
  const f = fixture(t);
  const { store, parent, service, host, create, worker, read, runs } = f;
  const goal = create();
  const child = worker(goal, { outcome: { kind: 'completed', reason: TURN_LIMIT_REASON } });
  assistant(store, child.id, 'Partial result produced before the step limit');
  const execution = bindSettlementSession(f, goal, parent);
  service.updateExecution('b', execution.id, { runRef: `session:${child.id}` });
  expireExecution(f, execution);
  let leaseAtJudge = 0;
  host.judge = async () => {
    leaseAtJudge = executionOf(f, goal, execution).leaseUntil;
    await setImmediate();
    expireExecution(f, execution);
    throw new Error('Judge did not verify completion');
  };

  await tickBotGoals(host);

  assert.ok(leaseAtJudge > Date.now());
  const original = executionOf(f, goal, execution);
  assert.ok(original.leaseUntil > Date.now());
  assert.equal(original.status, 'finished');
  assert.equal(read(goal).attempts, 2);
  assert.equal(read(goal).status, 'running');
  assert.match(read(goal).nextStep, /turn limit/i);
  assert.match(read(goal).evidence.join(' '), /Partial result produced/);
  assert.equal(runs.length, 1);
});
