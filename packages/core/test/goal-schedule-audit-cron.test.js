import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ensureBotWorkSchema, resumeApprovedBotSession } from '../dist/bots/bot-work.js';
import { BotGoalService } from '../dist/bots/goals/service.js';
import { createBot } from '../dist/bots/index.js';
import { createCronJob, updateCronJob } from '../dist/cron/cron-facade.js';
import { acceptEventRoutine } from '../dist/cron/event-routine.js';
import {
  cancelRoutineRun,
  drainRoutineRuns,
  ensureRoutineSchema,
  materializeRoutineOccurrences,
  retryRoutineRun,
  RoutineRunStore
} from '../dist/cron/routine-runtime.js';
import { AutonomousScheduler } from '../dist/services/autonomous-scheduler.js';
import { WriterClaimError } from '../dist/session/writer-claim.js';
import { SqliteStateStore } from '../dist/storage.js';

function fixture(t) {
  const stateDir = mkdtempSync(join(tmpdir(), 'goal-schedule-audit-'));
  const store = new SqliteStateStore(join(stateDir, 'state.db'));
  t.after(() => {
    store.db.close();
    rmSync(stateDir, { recursive: true, force: true });
  });
  const calls = [];
  const host = {
    store,
    stateDir,
    log: { warn() {}, info() {} },
    setCronStore(cronStore) { this.cronStore = cronStore; },
    async runSession(id) { calls.push(id); }
  };
  const main = createChat(store);
  return { store, host, main, calls };
}

function createChat(store) {
  return store.createSession({ title: 'Chat', mode: 'chat', agentId: 'general', background: false });
}

function createRoutine(host, sessionId, patch = {}) {
  return createCronJob(host, {
    sessionId,
    name: 'Audit routine',
    prompt: 'Check for updates',
    ...patch
  });
}

function enqueueRoutine(host, sessionId, patch = {}) {
  const job = createRoutine(host, sessionId, { intervalMs: 60_000, ...patch });
  const runs = new RoutineRunStore(host.store);
  const run = runs.enqueue(job, new Date().toISOString());
  return { job, runs, run };
}

function eventInput(claimDelivery) {
  const nowMs = Date.now();
  const timestamp = String(Math.floor(nowMs / 1000));
  const rawBody = '{"ref":"refs/heads/main"}';
  const deliveryId = 'audit-delivery';
  const secret = 'test-event-secret';
  const signature = createHmac('sha256', secret).update(`${timestamp}.${deliveryId}.${rawBody}`).digest('hex');
  return {
    provider: 'github',
    rawBody,
    nowMs,
    env: { PPENG_AUDIT_EVENT_SECRET: secret },
    headers: {
      'x-github-event': 'push',
      'x-github-delivery': deliveryId,
      'x-github-timestamp': timestamp,
      'x-hub-signature-256': `sha256=${signature}`
    },
    claimDelivery
  };
}

function createEventRoutine(host, sessionId) {
  return createRoutine(host, sessionId, { event: 'github/push', secretEnv: 'PPENG_AUDIT_EVENT_SECRET' });
}

test('durable routines await an asynchronous duplicate receipt [AC:goal-schedule-concurrency-hardening#AC-1]', async (t) => {
  const { host, main, store, calls } = fixture(t);
  const job = createEventRoutine(host, main.id);
  const result = await acceptEventRoutine(host, eventInput(async () => false));
  await setImmediate();
  assert.deepEqual(result.outcomes, [{ jobId: job.id, status: 'duplicate' }]);
  assert.deepEqual(calls, []);
  assert.equal(host.cronStore.get(job.id).lastRunAt, undefined);
  const [run] = new RoutineRunStore(store).list(job.id);
  assert.equal(run.status, 'unknown');
  assert.equal(run.sessionId, undefined);
});

test('legacy routines await an asynchronous duplicate receipt [AC:goal-schedule-concurrency-hardening#AC-1]', async (t) => {
  const { host, main, store, calls } = fixture(t);
  const job = createEventRoutine(host, main.id);
  const legacyHost = {
    ...host,
    store: {
      getSession: store.getSession.bind(store),
      appendMessage: store.appendMessage.bind(store),
      updateSession: store.updateSession.bind(store),
      enqueueSchedulerWake: store.enqueueSchedulerWake.bind(store)
    }
  };
  const result = await acceptEventRoutine(legacyHost, eventInput(async () => false));
  await setImmediate();
  assert.deepEqual(result.outcomes, [{ jobId: job.id, status: 'duplicate' }]);
  assert.deepEqual(store.listMessages(main.id), []);
  assert.deepEqual(calls, []);
});

test('a failed receipt rolls back admission and the same delivery can retry [AC:goal-schedule-concurrency-hardening#AC-1]', async (t) => {
  const { host, main, store, calls } = fixture(t);
  const job = createEventRoutine(host, main.id);
  const failure = new Error('receipt service temporarily unavailable');
  const receipt = Promise.reject(failure);
  void receipt.catch(() => {});
  const input = eventInput(() => receipt);
  await assert.rejects(acceptEventRoutine(host, input), (error) => error === failure);
  const runs = new RoutineRunStore(store);
  assert.deepEqual(runs.list(job.id), []);
  assert.equal(host.cronStore.get(job.id).lastRunAt, undefined);
  assert.deepEqual(calls, []);

  const result = await acceptEventRoutine(host, { ...input, claimDelivery: async () => true });
  await setImmediate();
  assert.equal(result.outcomes[0].status, 'woke');
  assert.deepEqual(calls, [result.outcomes[0].sessionId]);
  assert.equal(runs.list(job.id).length, 1);
});

test('a concurrent drain cannot launch a webhook while its receipt is pending [AC:goal-schedule-concurrency-hardening#AC-1]', async (t) => {
  const { host, main, store, calls } = fixture(t);
  const job = createEventRoutine(host, main.id);
  const receipt = Promise.withResolvers();
  const accepting = acceptEventRoutine(host, eventInput(() => receipt.promise));
  let pending;
  try {
    await drainRoutineRuns(host);
    pending = new RoutineRunStore(store).list(job.id);
  } finally {
    receipt.resolve(false);
    await accepting;
    await setImmediate();
  }
  assert.equal(pending.length, 1);
  assert.equal(pending[0].status, 'queued');
  assert.deepEqual(calls, []);
});

test('dedicated chat recovery settles an idle session with a completed outcome [AC:goal-schedule-concurrency-hardening#AC-2]', async (t) => {
  const { host, main, store, calls } = fixture(t);
  const { runs, run } = enqueueRoutine(host, main.id);
  const work = createChat(store);
  assert.ok(runs.claim(run.id, work.id));
  store.appendMessage(work.id, 'assistant', [{ type: 'text', text: 'Recovered report' }]);
  store.updateSession(work.id, { status: 'idle', metadata: { outcome: { kind: 'completed', reason: 'end' } } });

  await drainRoutineRuns(host);
  assert.equal(runs.get(run.id).status, 'completed');
  assert.equal(runs.get(run.id).result, 'Recovered report');
  assert.deepEqual(calls, []);
});

test('canonical chat recovery needs the answer from this routine [AC:goal-schedule-concurrency-hardening#AC-2]', async (t) => {
  const { host, store, calls } = fixture(t);
  const bot = createBot(host, { name: 'Audit bot' });
  const id = bot.canonicalSessionId;
  const { runs, run } = enqueueRoutine(host, id);
  const { run: unanswered } = enqueueRoutine(host, id, { name: 'Unanswered routine' });
  const completedTurn = { kind: 'idle', reason: 'max_turns', answered: true };
  store.appendMessage(id, 'user', [{ type: 'text', text: 'Other request' }]);
  assert.ok(runs.claim(run.id, id));
  assert.ok(runs.claim(unanswered.id, id));
  const source = `${run.id}:1`;
  runs.update(run.id, { messageSourceId: source });
  runs.update(unanswered.id, { messageSourceId: `${unanswered.id}:1` });
  await store.runWithMessageSource(id, source, async () => {
    store.appendMessage(id, 'assistant', [{ type: 'text', text: '[NO_UPDATE]' }]);
  });
  store.updateSession(id, { status: 'idle', metadata: { ...store.getSession(id).metadata, outcome: completedTurn } });

  await drainRoutineRuns(host);
  assert.equal(runs.get(run.id).status, 'silent');
  assert.equal(runs.get(unanswered.id).status, 'unknown');
  assert.deepEqual(calls, []);
});

test('recovery keeps pending approvals from the session status or its outcome [AC:goal-schedule-concurrency-hardening#AC-2]', async (t) => {
  for (const status of ['waiting_approval', 'idle']) {
    await t.test(status, async (t) => {
      const { host, main, store, calls } = fixture(t);
      const { runs, run } = enqueueRoutine(host, main.id);
      const work = createChat(store);
      assert.ok(runs.claim(run.id, work.id));
      const approval = store.createApproval({ sessionId: work.id, toolName: 'test', reason: 'Review' });
      const outcome = status === 'idle' ? { kind: 'waiting_approval', reason: 'waiting_approval' } : undefined;
      store.updateSession(work.id, { status, metadata: { outcome } });

      await drainRoutineRuns(host);
      assert.equal(runs.get(run.id).status, 'waiting_approval');
      assert.deepEqual(runs.get(run.id).approvalIds, [approval.id]);
      assert.deepEqual(calls, []);
    });
  }
});

test('an idle canonical chat with a live peer writer parks the routine [AC:goal-schedule-concurrency-hardening#AC-3]', async (t) => {
  const { host, store, calls } = fixture(t);
  const bot = createBot(host, { name: 'Audit bot' });
  const id = bot.canonicalSessionId;
  const { runs, run } = enqueueRoutine(host, id);
  const peer = new SqliteStateStore(store.dbPath);
  try {
    peer.claimWriter(id, 'peer-writer');
    assert.equal(store.getSession(id).status, 'idle');
    assert.equal(store.isSessionWriterLive(id), true);
    await drainRoutineRuns(host);
    await setImmediate();

    assert.deepEqual(calls, []);
    assertParkedSteer(store, runs, run, id);
  } finally {
    peer.db.close();
  }
});

function linkedRoutine(host) {
  const bot = createBot(host, { name: 'Linked bot' });
  const id = bot.canonicalSessionId;
  const goal = new BotGoalService(host.store, Date.now, id).create({
    botId: bot.id, sessionId: id, title: 'Monitor progress', objective: 'Check current status'
  });
  return { id, ...enqueueRoutine(host, id, { workLink: { goalId: goal.id, sopSkill: 'audit-sop' } }) };
}

test('canonical dispatch sees approval status changed during linked preparation [AC:goal-schedule-concurrency-hardening#AC-3]', async (t) => {
  const { host, store, calls } = fixture(t);
  const { id, run, runs } = linkedRoutine(host);
  host.loadRoutineSkill = async () => {
    store.updateSession(id, { status: 'waiting_approval' });
    return { content: 'Monitor the current goal' };
  };

  await drainRoutineRuns(host);
  await setImmediate();
  assert.equal(runs.get(run.id).status, 'queued');
  assert.deepEqual(calls, []);
  assert.deepEqual(store.listUnclaimedInbox(id), []);
});

test('dedicated dispatch uses the parent permissions saved during precheck [AC:goal-schedule-concurrency-hardening#AC-3]', async (t) => {
  const { host, main, store } = fixture(t);
  const { runs, run } = enqueueRoutine(host, main.id);
  const draining = drainRoutineRuns(host);
  await Promise.resolve();
  store.updateSession(main.id, { metadata: { permissionMode: 'bypass' } });
  await draining;
  await setImmediate();

  const sessionId = runs.get(run.id).sessionId;
  assert.ok(sessionId);
  assert.notEqual(sessionId, main.id);
  assert.equal(store.getSession(sessionId).metadata.permissionMode, 'bypass');
});

test('late linked preparation cannot mutate a cancelled run [AC:goal-schedule-concurrency-hardening#AC-3]', async (t) => {
  for (const preparation of [{ content: 'Fresh SOP' }, { error: 'SOP load failed' }]) {
    await t.test(Object.keys(preparation)[0], async (t) => {
      const { host, calls } = fixture(t);
      const { run, runs } = linkedRoutine(host);
      const loading = Promise.withResolvers();
      host.loadRoutineSkill = () => loading.promise;
      const draining = drainRoutineRuns(host);
      let cancelled;
      try {
        await cancelRoutineRun(host, run.id);
        cancelled = runs.get(run.id);
      } finally {
        loading.resolve(preparation);
        await draining;
        await setImmediate();
      }

      assert.equal(cancelled.status, 'cancelled');
      assert.deepEqual(runs.get(run.id), cancelled);
      assert.deepEqual(calls, []);
    });
  }
});

test('cancelling a parked routine removes its steer and preserves other inbox items [AC:goal-schedule-concurrency-hardening#AC-3]', async (t) => {
  for (const rememberedKey of [true, false]) {
    await t.test(rememberedKey ? 'saved key' : 'default key', async (t) => {
      const { host, store, calls } = fixture(t);
      const id = createBot(host, { name: 'Audit bot' }).canonicalSessionId;
      const { runs, run } = enqueueRoutine(host, id);
      store.updateSession(id, { status: 'running' });
      await drainRoutineRuns(host);
      const key = assertParkedSteer(store, runs, run, id);
      if (!rememberedKey) runs.update(run.id, { steerKey: undefined });
      store.enqueueSteer(id, 'Keep this', { key: 'unrelated' });

      const cancelled = await cancelRoutineRun(host, run.id);
      assert.equal(cancelled.status, 'cancelled');
      assert.equal((await cancelRoutineRun(host, run.id)).finishedAt, cancelled.finishedAt);
      assert.equal(store.listUnclaimedInbox(id).some((item) => item.key === key), false);
      assert.deepEqual(store.listUnclaimedInbox(id).map((item) => item.key), ['unrelated']);
      assert.deepEqual(calls, []);
    });
  }
});

function assertParkedSteer(store, runs, run, sessionId) {
  const queued = runs.get(run.id);
  assert.equal(queued.status, 'queued');
  assert.match(queued.steerKey, new RegExp(`${run.id}$`));
  assert.equal(store.listUnclaimedInbox(sessionId)[0]?.key, queued.steerKey);
  return queued.steerKey;
}

test('cancellation preserves a completion committed before the transaction starts [AC:goal-schedule-concurrency-hardening#AC-3]', async (t) => {
  const { host, main, store } = fixture(t);
  const { runs, run } = enqueueRoutine(host, main.id);
  const transaction = store.transaction.bind(store);
  const enter = t.mock.method(store, 'transaction', (action) => {
    enter.mock.restore();
    runs.update(run.id, { status: 'completed', result: 'Concurrent report' });
    return transaction(action);
  });

  const result = await cancelRoutineRun(host, run.id);
  assert.equal(result.status, 'completed');
  assert.equal(runs.get(run.id).result, 'Concurrent report');
});

test('retry clears all per-attempt fields and keeps attempt history [AC:goal-schedule-concurrency-hardening#AC-3]', (t) => {
  const { host, main, store } = fixture(t);
  const { job, runs, run } = enqueueRoutine(host, main.id);
  const work = createChat(store);
  assert.ok(runs.claim(run.id, work.id));
  const timestamp = new Date().toISOString();
  const stale = {
    steerKey: 'old-steer',
    workSnapshot: { goalId: 'goal', goalRevision: 1, goalSessionId: main.id },
    startSeq: 11,
    messageSourceId: 'old-source',
    ownerPid: 123,
    startedAt: timestamp,
    resumeStartedAt: timestamp,
    approvalIds: ['old-approval'],
    recovery: { resume: false, reason: 'old recovery', at: timestamp },
    digestRunIds: ['old-digest'],
    notificationFingerprint: 'old-fingerprint',
    notificationPublishedAt: timestamp,
    roomDelivery: { status: 'delivered', roomId: 'old-room' }
  };
  const failed = runs.update(run.id, { ...stale, status: 'failed', error: 'Old failure', finishedAt: timestamp });

  const queued = retryRoutineRun(host, run.id);
  assert.equal(queued.status, 'queued');
  assert.equal(queued.attempt, 2);
  assert.deepEqual(queued.attempts, failed.attempts);
  assert.equal(queued.routineId, job.id);
  for (const field of [...Object.keys(stale), 'sessionId', 'error', 'finishedAt']) {
    assert.equal(queued[field], undefined, field);
    assert.equal(Object.hasOwn(runs.get(run.id), field), false, field);
  }
});

test('re-enabling every_ms recalculates stale or invalid deadlines and preserves a future one [AC:goal-schedule-concurrency-hardening#AC-3]', (t) => {
  const { host, main } = fixture(t);
  const intervalMs = 60_000;
  const job = createRoutine(host, main.id, { intervalMs, enabled: false, missedPolicy: 'catch_up' });
  const future = new Date(Date.now() + 120_000).toISOString();
  for (const nextRunAt of [undefined, 'invalid', new Date(0).toISOString(), future]) {
    host.cronStore.update(job.id, { enabled: false, nextRunAt });
    const before = Date.now();
    const updated = updateCronJob(host, job.id, { enabled: true });
    assert.equal(updated.enabled, true);
    assert.equal(updated.ruleVersion, job.ruleVersion);
    if (nextRunAt === future) {
      assert.equal(updated.nextRunAt, future);
    } else {
      assert.ok(Date.parse(updated.nextRunAt) >= before + intervalMs, String(nextRunAt));
      assert.ok(Date.parse(updated.nextRunAt) <= Date.now() + intervalMs, String(nextRunAt));
    }
  }
});

test('resuming a paused interval discards its saved catch-up backlog [AC:goal-schedule-concurrency-hardening#AC-3]', (t) => {
  const { host, main } = fixture(t);
  const intervalMs = 60_000;
  const job = createRoutine(host, main.id, { intervalMs, enabled: false, missedPolicy: 'catch_up' });
  const stale = new Date(Date.now() - 4 * intervalMs).toISOString();
  host.cronStore.update(job.id, {
    nextRunAt: stale,
    metadata: {
      ...job.metadata,
      catchUpPlan: { version: job.ruleVersion, scheduledAts: [stale], resumeAt: stale, droppedCount: 0 }
    }
  });

  const updated = updateCronJob(host, job.id, { enabled: true });
  const due = Date.parse(updated.nextRunAt);
  assert.deepEqual(materializeRoutineOccurrences(host, host.cronStore, updated, due - 1), []);
  const [run] = materializeRoutineOccurrences(host, host.cronStore, updated, due);
  assert.equal(run.scheduledAt, updated.nextRunAt);
});

function losingRun(t, store, sessionId, variant) {
  const claimError = new WriterClaimError(sessionId, 'losing-run', 'winning-run');
  const runError = variant === 'claim error' ? claimError : new Error('Transient failure');
  return {
    runError,
    async runSession() {
      store.updateSession(sessionId, { status: 'running' });
      if (variant === 'live writer') store.claimWriter(sessionId, 'winning-run');
      if (variant === 'claim at update') {
        const update = store.updateSession.bind(store);
        t.mock.method(store, 'updateSession', (id, patch) => {
          if (id === sessionId && patch.status === 'failed') throw claimError;
          return update(id, patch);
        });
      }
      throw runError;
    }
  };
}

test('AutonomousScheduler preserves a running session on writer conflicts [AC:goal-schedule-concurrency-hardening#AC-3]', async (t) => {
  for (const variant of ['claim error', 'live writer', 'claim at update']) {
    await t.test(variant, async (t) => {
      const { store } = fixture(t);
      const session = store.createSession({ title: 'Task', mode: 'task', agentId: 'general', background: true });
      store.enqueueSchedulerWake(session.id, 'run');
      const { runSession } = losingRun(t, store, session.id, variant);
      const scheduler = new AutonomousScheduler({ store, runSession });
      await scheduler.tick();
      await scheduler.whenIdle();

      assert.equal(store.getSession(session.id).status, 'running');
    });
  }
});

test('approved Bot resumption preserves a running session and calls its settlement callback [AC:goal-schedule-concurrency-hardening#AC-3]', async (t) => {
  for (const variant of ['claim error', 'live writer', 'claim at update']) {
    await t.test(variant, async (t) => {
      const { host, store } = fixture(t);
      const id = createBot(host, { name: 'Approval bot' }).canonicalSessionId;
      const approval = store.createApproval({ sessionId: id, toolName: 'test', reason: 'Review' });
      store.updateApproval(approval.id, 'approved');
      const outcome = { kind: 'waiting_approval', reason: 'waiting_approval' };
      store.updateSession(id, { metadata: { ...store.getSession(id).metadata, outcome } });
      const { runError, runSession } = losingRun(t, store, id, variant);
      const settled = t.mock.fn();
      assert.equal(resumeApprovedBotSession({ ...host, runSession }, id, approval.createdAt, settled), true);
      await setImmediate();

      assert.equal(store.getSession(id).status, 'running');
      assert.deepEqual(store.getSession(id).metadata.outcome, outcome);
      assert.deepEqual(settled.mock.calls.map((call) => call.arguments), [[runError]]);
    });
  }
});

test('routine and Bot work schemas issue no DDL or PRAGMA on repeated use of one database [AC:goal-schedule-concurrency-hardening#AC-3]', (t) => {
  for (const ensureSchema of [ensureRoutineSchema, ensureBotWorkSchema]) {
    const db = new DatabaseSync(':memory:');
    try {
      const exec = t.mock.method(db, 'exec');
      const prepare = t.mock.method(db, 'prepare');
      const store = { db };
      ensureSchema(store);
      assert.ok(exec.mock.callCount() > 0);
      assert.ok(prepare.mock.callCount() > 0);
      exec.mock.resetCalls();
      prepare.mock.resetCalls();

      ensureSchema(store);
      ensureSchema({ db });

      assert.equal(exec.mock.callCount(), 0, ensureSchema.name);
      assert.equal(prepare.mock.callCount(), 0, ensureSchema.name);
    } finally {
      db.close();
    }
  }
});
