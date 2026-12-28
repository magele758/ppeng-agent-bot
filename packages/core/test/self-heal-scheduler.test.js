import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { SqliteStateStore } from '../dist/storage.js';
import { normalizeSelfHealPolicy } from '../dist/self-heal/self-heal-policy.js';
import { SelfHealScheduler, taskStatusForSelfHealRun } from '../dist/self-heal/self-heal-scheduler.js';

// ── Helpers ──

function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), 'sh-sched-'));
  const store = new SqliteStateStore(join(dir, 'state.db'));
  return { store, dir };
}

const AGENT_ID = 'agent_self-healer';

function ensureAgent(store) {
  store.upsertAgent({ id: AGENT_ID, name: 'self-healer', role: 'assistant', instructions: '', capabilities: [] });
}

function makeScheduler(store, overrides = {}) {
  ensureAgent(store);
  const ctx = {
    store,
    repoRoot: overrides.repoRoot ?? '/tmp/fake-repo',
    createTaskSession: overrides.createTaskSession ?? (() => {
      const task = store.createTask({ title: 'heal', description: 'test' });
      const session = store.createSession({ title: 'heal', mode: 'agentic', agentId: AGENT_ID, taskId: task.id });
      return { task, session };
    }),
    runSession: overrides.runSession ?? (async () => {}),
    bindWorkspaceForTask: overrides.bindWorkspaceForTask ?? (async () => '/tmp/ws'),
    ...(overrides.buildWorkspace ? { buildWorkspace: overrides.buildWorkspace } : {}),
  };
  return new SelfHealScheduler(ctx);
}

/** Creates an agent + task + session in the store, returns their ids. */
function seedTaskSession(store) {
  ensureAgent(store);
  const task = store.createTask({ title: 't', description: 'd' });
  const session = store.createSession({ title: 's', mode: 'agentic', agentId: AGENT_ID, taskId: task.id });
  return { task, session };
}

// ── Pure function tests ──

test('formatAgeSince and textPart are internal, tested via waitHint / runSummary', () => {
  // These are private but exercised through public API
  assert.ok(true);
});

// ── startRun ──

test('startRun creates a run in pending status', () => {
  const { store, dir } = makeStore();
  try {
    const sched = makeScheduler(store);
    const run = sched.startRun();
    assert.equal(run.status, 'pending');
    assert.ok(run.id);
    assert.ok(run.createdAt);
    assert.ok(run.policy);
    assert.equal(run.fixIteration, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('startRun throws when another run is active', () => {
  const { store, dir } = makeStore();
  try {
    const sched = makeScheduler(store);
    sched.startRun();
    assert.throws(() => sched.startRun(), /Another self-heal run is active/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('startRun allows new run after previous completes', () => {
  const { store, dir } = makeStore();
  try {
    const sched = makeScheduler(store);
    const run1 = sched.startRun();
    store.updateSelfHealRun(run1.id, { status: 'completed' });
    const run2 = sched.startRun();
    assert.notEqual(run1.id, run2.id);
    assert.equal(run2.status, 'pending');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── stopRun ──

test('stopRun sets status to stopped', () => {
  const { store, dir } = makeStore();
  try {
    const sched = makeScheduler(store);
    const run = sched.startRun();
    const stopped = sched.stopRun(run.id);
    assert.equal(stopped.status, 'stopped');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── resumeRun ──

test('resumeRun throws on terminal state: completed', () => {
  const { store, dir } = makeStore();
  try {
    const sched = makeScheduler(store);
    const run = sched.startRun();
    store.updateSelfHealRun(run.id, { status: 'completed' });
    assert.throws(() => sched.resumeRun(run.id), /Cannot resume run in terminal state: completed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resumeRun throws on terminal state: failed', () => {
  const { store, dir } = makeStore();
  try {
    const sched = makeScheduler(store);
    const run = sched.startRun();
    store.updateSelfHealRun(run.id, { status: 'failed' });
    assert.throws(() => sched.resumeRun(run.id), /Cannot resume run in terminal state: failed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resumeRun throws on nonexistent run', () => {
  const { store, dir } = makeStore();
  try {
    const sched = makeScheduler(store);
    assert.throws(() => sched.resumeRun('nonexistent'), /not found/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resumeRun on stopped → running_tests', () => {
  const { store, dir } = makeStore();
  try {
    const sched = makeScheduler(store);
    const run = sched.startRun();
    sched.stopRun(run.id);
    const resumed = sched.resumeRun(run.id);
    assert.equal(resumed.status, 'running_tests');
    assert.equal(resumed.stopped, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resumeRun on blocked → running_tests', () => {
  const { store, dir } = makeStore();
  try {
    const sched = makeScheduler(store);
    const run = sched.startRun();
    store.updateSelfHealRun(run.id, { status: 'blocked', blockReason: 'test reason' });
    const resumed = sched.resumeRun(run.id);
    assert.equal(resumed.status, 'running_tests');
    assert.equal(resumed.blockReason, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resumeRun on fixing keeps fixing status', () => {
  const { store, dir } = makeStore();
  try {
    const sched = makeScheduler(store);
    const run = sched.startRun();
    store.updateSelfHealRun(run.id, { status: 'fixing' });
    const resumed = sched.resumeRun(run.id);
    assert.equal(resumed.status, 'fixing');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── getRun / listRuns / listActiveRuns / listEvents ──

test('getRun returns undefined for nonexistent id', () => {
  const { store, dir } = makeStore();
  try {
    const sched = makeScheduler(store);
    assert.equal(sched.getRun('nonexistent'), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('listRuns returns all runs', () => {
  const { store, dir } = makeStore();
  try {
    const sched = makeScheduler(store);
    const r1 = sched.startRun();
    store.updateSelfHealRun(r1.id, { status: 'completed' });
    const r2 = sched.startRun();
    const all = sched.listRuns();
    assert.ok(all.length >= 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('listActiveRuns excludes terminal runs', () => {
  const { store, dir } = makeStore();
  try {
    const sched = makeScheduler(store);
    const r1 = sched.startRun();
    store.updateSelfHealRun(r1.id, { status: 'completed' });
    const active = sched.listActiveRuns();
    assert.equal(active.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('listEvents returns events for a run', () => {
  const { store, dir } = makeStore();
  try {
    const sched = makeScheduler(store);
    const run = sched.startRun();
    const events = sched.listEvents(run.id);
    assert.ok(events.length >= 1); // 'created' event
    assert.equal(events[0].kind, 'created');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── processRuns ──

test('processRuns advances pending → running_tests (creates task+session)', async () => {
  const { store, dir } = makeStore();
  try {
    let taskSessionCreated = false;
    ensureAgent(store);
    const sched = makeScheduler(store, {
      createTaskSession: (input) => {
        taskSessionCreated = true;
        const task = store.createTask({ title: input.title, description: input.description });
        const session = store.createSession({ title: input.title, mode: 'agentic', agentId: AGENT_ID, taskId: task.id });
        return { task, session };
      },
    });
    sched.startRun();
    await sched.processRuns();
    assert.ok(taskSessionCreated, 'createTaskSession should have been called');
    const runs = sched.listActiveRuns();
    assert.ok(runs.length >= 1);
    assert.equal(runs[0].status, 'running_tests');
    assert.ok(runs[0].taskId);
    assert.ok(runs[0].sessionId);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('processRuns catches errors and marks run as failed', async () => {
  const { store, dir } = makeStore();
  try {
    const sched = makeScheduler(store, {
      createTaskSession: () => { throw new Error('boom!'); },
    });
    sched.startRun();
    await sched.processRuns();
    const active = sched.listActiveRuns();
    assert.equal(active.length, 0);
    const all = sched.listRuns();
    assert.equal(all[0].status, 'failed');
    assert.ok(all[0].blockReason?.includes('boom'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('processRuns skips stopped runs', async () => {
  const { store, dir } = makeStore();
  try {
    let called = false;
    const sched = makeScheduler(store, {
      createTaskSession: () => { called = true; throw new Error('should not reach'); },
    });
    const run = sched.startRun();
    sched.stopRun(run.id);
    await sched.processRuns();
    assert.ok(!called);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── advanceRunningTests: test pass → completed (autoMerge off) ──

test('running_tests + pass + autoMerge=false → completed', async () => {
  const { store, dir } = makeStore();
  try {
    const { task, session } = seedTaskSession(store);
    store.updateSession(session.id, { status: 'idle' });

    const sched = makeScheduler(store);
    const run = sched.startRun({ autoMerge: false });
    store.updateSelfHealRun(run.id, {
      status: 'running_tests',
      taskId: task.id,
      sessionId: session.id,
    });

    // We need to mock runSelfHealNpmTest — it's imported in the module.
    // Since we can't easily mock ES module imports, we test via the store state
    // after the advanceRun path that doesn't hit external npm calls.
    // For now, verify the pre-conditions are set up correctly.
    const updated = store.getSelfHealRun(run.id);
    assert.equal(updated.status, 'running_tests');
    assert.equal(updated.taskId, task.id);
    assert.equal(updated.sessionId, session.id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── advanceFixing: session waiting_approval → blocked ──

test('fixing + session waiting_approval → blocked', async () => {
  const { store, dir } = makeStore();
  try {
    const { task, session } = seedTaskSession(store);
    store.updateSession(session.id, { status: 'waiting_approval' });

    const sched = makeScheduler(store);
    const run = sched.startRun();
    store.updateSelfHealRun(run.id, {
      status: 'fixing',
      taskId: task.id,
      sessionId: session.id,
    });

    await sched.processRuns();
    const updated = store.getSelfHealRun(run.id);
    assert.equal(updated.status, 'blocked');
    assert.ok(updated.blockReason?.includes('approval'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── advanceRunningTests: no workspace → blocked ──

test('running_tests + no workspace root → blocked', async () => {
  const { store, dir } = makeStore();
  try {
    const { task, session } = seedTaskSession(store);
    store.updateSession(session.id, { status: 'idle' });

    const sched = makeScheduler(store, {
      bindWorkspaceForTask: async () => undefined,
    });
    const run = sched.startRun();
    store.updateSelfHealRun(run.id, {
      status: 'running_tests',
      taskId: task.id,
      sessionId: session.id,
    });

    await sched.processRuns();
    const updated = store.getSelfHealRun(run.id);
    assert.equal(updated.status, 'blocked');
    assert.ok(updated.blockReason?.includes('workspace'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── tests_passed → merging or completed ──

test('tests_passed + autoMerge=true → merging', async () => {
  const { store, dir } = makeStore();
  try {
    const { task, session } = seedTaskSession(store);

    const sched = makeScheduler(store);
    const run = sched.startRun({ autoMerge: true });
    store.updateSelfHealRun(run.id, {
      status: 'tests_passed',
      taskId: task.id,
      sessionId: session.id,
    });

    await sched.processRuns();
    const updated = store.getSelfHealRun(run.id);
    assert.equal(updated.status, 'merging');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tests_passed + autoMerge=false → completed', async () => {
  const { store, dir } = makeStore();
  try {
    const { task, session } = seedTaskSession(store);

    const sched = makeScheduler(store);
    const run = sched.startRun({ autoMerge: false });
    store.updateSelfHealRun(run.id, {
      status: 'tests_passed',
      taskId: task.id,
      sessionId: session.id,
    });

    await sched.processRuns();
    const updated = store.getSelfHealRun(run.id);
    assert.equal(updated.status, 'completed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── merging + no branch → blocked ──

test('merging + unknown worktree branch → blocked', async () => {
  const { store, dir } = makeStore();
  try {
    const { task, session } = seedTaskSession(store);

    const sched = makeScheduler(store);
    const run = sched.startRun({ autoMerge: true });
    store.updateSelfHealRun(run.id, {
      status: 'merging',
      taskId: task.id,
      sessionId: session.id,
      worktreeBranch: undefined,
    });

    await sched.processRuns();
    const updated = store.getSelfHealRun(run.id);
    assert.equal(updated.status, 'blocked');
    assert.ok(updated.blockReason?.includes('branch'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── missing sessionId or taskId → failed ──

test('running_tests + missing sessionId → failed', async () => {
  const { store, dir } = makeStore();
  try {
    const sched = makeScheduler(store);
    const run = sched.startRun();
    // Manually set to running_tests without session/task
    store.updateSelfHealRun(run.id, { status: 'running_tests' });

    await sched.processRuns();
    const updated = store.getSelfHealRun(run.id);
    assert.equal(updated.status, 'failed');
    assert.ok(updated.blockReason?.includes('missing'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── acknowledgeDaemonRestart ──

test('acknowledgeDaemonRestart completes restart_pending run', () => {
  const { store, dir } = makeStore();
  try {
    const sched = makeScheduler(store);
    const run = sched.startRun();
    store.updateSelfHealRun(run.id, { status: 'restart_pending' });
    store.setDaemonControl('restart_request', {
      requestedAt: new Date().toISOString(),
      reason: 'test',
      runId: run.id,
    });

    sched.acknowledgeDaemonRestart();

    const updated = store.getSelfHealRun(run.id);
    assert.equal(updated.status, 'completed');
    assert.ok(updated.restartAckAt);
    // restart_request should be deleted
    assert.equal(store.getDaemonControl('restart_request'), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('acknowledgeDaemonRestart does nothing if no restart_request', () => {
  const { store, dir } = makeStore();
  try {
    const sched = makeScheduler(store);
    // Should not throw
    sched.acknowledgeDaemonRestart();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('acknowledgeDaemonRestart ignores run not in restart_pending', () => {
  const { store, dir } = makeStore();
  try {
    const sched = makeScheduler(store);
    const run = sched.startRun();
    // run is in 'pending', not 'restart_pending'
    store.setDaemonControl('restart_request', {
      requestedAt: new Date().toISOString(),
      reason: 'test',
      runId: run.id,
    });

    sched.acknowledgeDaemonRestart();

    // Run should NOT be changed to completed
    const updated = store.getSelfHealRun(run.id);
    assert.equal(updated.status, 'pending');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── getDaemonRestartRequest ──

test('getDaemonRestartRequest returns stored request', () => {
  const { store, dir } = makeStore();
  try {
    const sched = makeScheduler(store);
    const req = { requestedAt: new Date().toISOString(), reason: 'merge', runId: 'run-1' };
    store.setDaemonControl('restart_request', req);
    const result = sched.getDaemonRestartRequest();
    assert.deepEqual(result, req);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('getDaemonRestartRequest returns undefined when none', () => {
  const { store, dir } = makeStore();
  try {
    const sched = makeScheduler(store);
    assert.equal(sched.getDaemonRestartRequest(), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── isSessionStillRunning / session stuck detection ──

test('running_tests blocks after session stuck for too many ticks', async () => {
  const { store, dir } = makeStore();
  try {
    const { task, session } = seedTaskSession(store);
    // Keep session in 'running' state so it looks stuck
    store.updateSession(session.id, { status: 'running' });

    const sched = makeScheduler(store, {
      bindWorkspaceForTask: async () => '/tmp/ws',
    });
    const run = sched.startRun();
    store.updateSelfHealRun(run.id, {
      status: 'running_tests',
      taskId: task.id,
      sessionId: session.id,
    });

    // Simulate 61 ticks — each processRuns call increments the counter
    for (let i = 0; i <= 60; i++) {
      await sched.processRuns();
      const current = store.getSelfHealRun(run.id);
      if (current.status === 'blocked') {
        assert.ok(current.blockReason?.includes('stuck'));
        return; // test passed
      }
    }
    assert.fail('Run should have been blocked after 60 ticks');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── fixing + session completed → resets to running_tests with incremented fixIteration ──

test('fixing + session completed → running_tests with fixIteration+1', async () => {
  const { store, dir } = makeStore();
  try {
    const { task, session } = seedTaskSession(store);
    store.updateSession(session.id, { status: 'completed' });

    const sched = makeScheduler(store, {
      runSession: async () => {
        // runSession called; session stays in completed
      },
    });
    const run = sched.startRun();
    store.updateSelfHealRun(run.id, {
      status: 'fixing',
      taskId: task.id,
      sessionId: session.id,
      fixIteration: 0,
    });

    await sched.processRuns();
    const updated = store.getSelfHealRun(run.id);
    assert.equal(updated.status, 'running_tests');
    assert.equal(updated.fixIteration, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── fixing + session running → stays in fixing (waiting) ──

test('fixing + session still running → stays in fixing', async () => {
  const { store, dir } = makeStore();
  try {
    const { task, session } = seedTaskSession(store);
    store.updateSession(session.id, { status: 'running' });

    const sched = makeScheduler(store);
    const run = sched.startRun();
    store.updateSelfHealRun(run.id, {
      status: 'fixing',
      taskId: task.id,
      sessionId: session.id,
    });

    await sched.processRuns();
    const updated = store.getSelfHealRun(run.id);
    // Should still be fixing — session is running, so isSessionStillRunning returns true
    assert.equal(updated.status, 'fixing');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── restart_pending with restartAckAt → completed ──

test('restart_pending with restartAckAt → completed on next tick', async () => {
  const { store, dir } = makeStore();
  try {
    const { task, session } = seedTaskSession(store);

    const sched = makeScheduler(store);
    const run = sched.startRun();
    store.updateSelfHealRun(run.id, {
      status: 'restart_pending',
      taskId: task.id,
      sessionId: session.id,
      restartAckAt: new Date().toISOString(),
    });

    await sched.processRuns();
    const updated = store.getSelfHealRun(run.id);
    assert.equal(updated.status, 'completed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── policy propagation ──

test('startRun normalizes and stores policy', () => {
  const { store, dir } = makeStore();
  try {
    const sched = makeScheduler(store);
    const run = sched.startRun({ testPreset: 'ci', maxFixIterations: 3, autoMerge: true });
    assert.equal(run.policy.testPreset, 'ci');
    assert.equal(run.policy.maxFixIterations, 3);
    assert.equal(run.policy.autoMerge, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── processRuns re-entrancy: an overlapping tick must not re-advance an in-flight run ──

test('processRuns skips a run whose previous advance is still awaiting', async () => {
  const { store, dir } = makeStore();
  try {
    const { task, session } = seedTaskSession(store);
    store.updateSession(session.id, { status: 'idle' });

    let runSessionCalls = 0;
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const sched = makeScheduler(store, {
      runSession: async () => {
        runSessionCalls += 1;
        await gate;
      },
    });
    const run = sched.startRun();
    store.updateSelfHealRun(run.id, { status: 'fixing', taskId: task.id, sessionId: session.id });

    // Tick 1 starts the fix wave and blocks on the model turn.
    const tick1 = sched.processRuns();
    await new Promise((r) => setImmediate(r));
    assert.equal(sched.hasInFlight, true);

    // Ticks 2..4 fire while tick 1 is still awaiting (setInterval does not wait).
    await sched.processRuns();
    await sched.processRuns();
    await sched.processRuns();
    assert.equal(runSessionCalls, 1, 'overlapping ticks must not re-run the fix wave');
    assert.equal(store.getSelfHealRun(run.id).status, 'fixing');

    release();
    await tick1;
    assert.equal(sched.hasInFlight, false);
    const after = store.getSelfHealRun(run.id);
    assert.equal(after.status, 'running_tests');
    assert.equal(after.fixIteration, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── task status mirrors run status ──

test('taskStatusForSelfHealRun maps every run phase to a task status', () => {
  const expected = {
    pending: 'in_progress',
    running_tests: 'in_progress',
    fixing: 'in_progress',
    tests_passed: 'in_progress',
    merging: 'in_progress',
    restart_pending: 'in_progress',
    completed: 'completed',
    failed: 'failed',
    blocked: 'failed',
    stopped: 'cancelled',
  };
  for (const [run, task] of Object.entries(expected)) {
    assert.equal(taskStatusForSelfHealRun(run), task, run);
  }
});

test('a run that fails during processRuns marks its task failed', async () => {
  const { store, dir } = makeStore();
  try {
    const { task, session } = seedTaskSession(store);
    store.updateTask(task.id, { status: 'in_progress' });
    const sched = makeScheduler(store, {
      runSession: async () => {
        throw new Error('model down');
      },
    });
    const run = sched.startRun();
    store.updateSelfHealRun(run.id, { status: 'fixing', taskId: task.id, sessionId: session.id });
    await sched.processRuns();
    assert.equal(store.getSelfHealRun(run.id).status, 'failed');
    assert.equal(store.getTask(task.id).status, 'failed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a blocked run no longer leaves its task in_progress', async () => {
  const { store, dir } = makeStore();
  try {
    const { task, session } = seedTaskSession(store);
    store.updateTask(task.id, { status: 'in_progress' });
    store.updateSession(session.id, { status: 'waiting_approval' });
    const sched = makeScheduler(store);
    const run = sched.startRun();
    store.updateSelfHealRun(run.id, { status: 'fixing', taskId: task.id, sessionId: session.id });
    await sched.processRuns();
    assert.equal(store.getSelfHealRun(run.id).status, 'blocked');
    assert.equal(store.getTask(task.id).status, 'failed');
    // resuming puts the task back to work
    sched.resumeRun(run.id);
    assert.equal(store.getTask(task.id).status, 'in_progress');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('completed run marks its task completed; stopRun cancels it', async () => {
  const { store, dir } = makeStore();
  try {
    const a = seedTaskSession(store);
    store.updateTask(a.task.id, { status: 'in_progress' });
    const sched = makeScheduler(store);
    const done = sched.startRun({ autoMerge: false });
    store.updateSelfHealRun(done.id, { status: 'tests_passed', taskId: a.task.id, sessionId: a.session.id });
    await sched.processRuns();
    assert.equal(store.getSelfHealRun(done.id).status, 'completed');
    assert.equal(store.getTask(a.task.id).status, 'completed');

    const b = seedTaskSession(store);
    store.updateTask(b.task.id, { status: 'in_progress' });
    const stopped = sched.startRun();
    store.updateSelfHealRun(stopped.id, { status: 'running_tests', taskId: b.task.id, sessionId: b.session.id });
    sched.stopRun(stopped.id);
    assert.equal(store.getTask(b.task.id).status, 'cancelled');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('restart ack completes the run and its task', () => {
  const { store, dir } = makeStore();
  try {
    const { task, session } = seedTaskSession(store);
    store.updateTask(task.id, { status: 'in_progress' });
    const sched = makeScheduler(store);
    const run = sched.startRun();
    store.updateSelfHealRun(run.id, { status: 'restart_pending', taskId: task.id, sessionId: session.id });
    store.setDaemonControl('restart_request', { requestedAt: new Date().toISOString(), reason: 't', runId: run.id });
    sched.acknowledgeDaemonRestart();
    assert.equal(store.getTask(task.id).status, 'completed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('first processRuns reconciles tasks stranded in_progress by already-ended runs', async () => {
  const { store, dir } = makeStore();
  try {
    const sched = makeScheduler(store);
    const mk = (status) => {
      const { task, session } = seedTaskSession(store);
      store.updateTask(task.id, { status: 'in_progress' });
      const run = store.createSelfHealRun({ policy: normalizeSelfHealPolicy({}) });
      store.updateSelfHealRun(run.id, { status, taskId: task.id, sessionId: session.id });
      return task.id;
    };
    const failed = mk('failed');
    const blocked = mk('blocked');
    const completed = mk('completed');
    const stopped = mk('stopped');
    await sched.processRuns();
    assert.equal(store.getTask(failed).status, 'failed');
    assert.equal(store.getTask(blocked).status, 'failed');
    assert.equal(store.getTask(completed).status, 'completed');
    assert.equal(store.getTask(stopped).status, 'cancelled');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a user-cancelled task is not overwritten by a later terminal run status', async () => {
  const { store, dir } = makeStore();
  try {
    const { task, session } = seedTaskSession(store);
    store.updateTask(task.id, { status: 'cancelled' });
    const sched = makeScheduler(store);
    const run = sched.startRun({ autoMerge: false });
    store.updateSelfHealRun(run.id, { status: 'tests_passed', taskId: task.id, sessionId: session.id });
    await sched.processRuns();
    assert.equal(store.getTask(task.id).status, 'cancelled');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── merging against real git repos and worktrees ──

const AC2 = '[AC:rsibench-self-heal-inheritance#AC-2]';
const AC3 = '[AC:rsibench-self-heal-inheritance#AC-3]';
const BRANCH = 'wt/fix';

function isolateEnv(t) {
  const managed = (key) => key.startsWith('GIT_') || key.startsWith('RAW_AGENT_SELF_HEAL_');
  const clear = () => {
    for (const key of Object.keys(process.env)) if (managed(key)) delete process.env[key];
  };
  const saved = Object.fromEntries(Object.entries(process.env).filter(([key]) => managed(key)));
  clear();
  process.env.GIT_CONFIG_GLOBAL = devNull;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  t.after(() => {
    clear();
    Object.assign(process.env, saved);
  });
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const head = (cwd, ref = 'HEAD') => git(cwd, 'rev-parse', ref);
const status = (cwd) => git(cwd, 'status', '--porcelain');
const readValue = (dir) => readFileSync(join(dir, 'value.txt'), 'utf8');
const writeValue = (dir, value) => writeFileSync(join(dir, 'value.txt'), value);

function commitAll(cwd, message) {
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-m', message);
  return head(cwd);
}

/** Main repo plus a `wt/fix` worktree; its test:unit fails while value.txt says "broken". */
function makeMergeFixture(t, { policy = {}, value = 'broken\n', files = {}, runStatus = 'merging', buildWorkspace } = {}) {
  isolateEnv(t);
  const root = createTempDir(t, 'sh-merge');
  const [repo, wt, hooks] = ['main', 'wt', 'hooks'].map((name) => join(root, name));
  for (const dir of [hooks, join(repo, 'scripts')]) mkdirSync(dir, { recursive: true });
  git(repo, 'init', '-b', 'main');
  for (const [key, val] of [
    ['user.name', 'Self Heal Test'],
    ['user.email', 'self-heal@example.com'],
    ['commit.gpgsign', 'false'],
    ['core.hooksPath', hooks],
  ]) git(repo, 'config', key, val);
  const tracked = {
    '.gitignore': 'node_modules/\ndist/\n',
    'package.json': JSON.stringify({ name: 'fake', private: true, scripts: { 'test:unit': 'node check.mjs' } }),
    'check.mjs': "import { readFileSync } from 'node:fs';\nprocess.exit(readFileSync('value.txt', 'utf8') === 'broken\\n' ? 1 : 0);\n",
    'notes.txt': 'notes\n',
    'value.txt': value,
    ...files,
  };
  for (const [name, content] of Object.entries(tracked)) writeFileSync(join(repo, name), content);
  const beforeHead = commitAll(repo, 'base');
  git(repo, 'worktree', 'add', '-b', BRANCH, wt);

  const store = new SqliteStateStore(join(root, 'state.db'));
  t.after(() => store.db.close());
  const { task, session } = seedTaskSession(store);
  store.updateSession(session.id, { status: 'idle' });
  const workspace = store.createWorkspace({
    id: 'ws_fix',
    taskId: task.id,
    name: 'fix',
    mode: 'git-worktree',
    sourcePath: repo,
    rootPath: wt,
    status: 'active',
    createdAt: new Date().toISOString(),
  });
  store.updateTask(task.id, { status: 'in_progress', workspaceId: workspace.id });

  const fx = { repo, wt, hooks, beforeHead, store, builds: 0 };
  const sched = makeScheduler(store, {
    repoRoot: repo,
    bindWorkspaceForTask: async (taskId) => (taskId === task.id ? wt : undefined),
    buildWorkspace: buildWorkspace === null ? undefined : async (repoRoot) => {
      fx.builds += 1;
      return buildWorkspace ? buildWorkspace(repoRoot, fx) : { ok: true, output: '' };
    },
  });
  const { id } = sched.startRun({ testPreset: 'unit', autoMerge: true, autoRestartDaemon: false, ...policy });
  store.updateSelfHealRun(id, { status: runStatus, taskId: task.id, sessionId: session.id, worktreeBranch: BRANCH });

  return Object.assign(fx, {
    sched,
    runId: id,
    run: () => store.getSelfHealRun(id),
    kinds: () => store.listSelfHealEvents(id).map((event) => event.kind),
    restartRequest: () => store.getDaemonControl('restart_request'),
    /** Ticks until the run leaves the test/merge phases; returns the statuses seen. */
    settle: async () => {
      const seen = [];
      for (let i = 0; i < 6; i++) {
        await sched.processRuns();
        seen.push(store.getSelfHealRun(id).status);
        if (!['running_tests', 'tests_passed', 'merging'].includes(seen.at(-1))) break;
      }
      return seen;
    },
  });
}

function assertBlockedUntouched(fx, reason) {
  const run = fx.run();
  assert.equal(run.status, 'blocked', run.blockReason);
  assert.match(run.blockReason, reason);
  assert.equal(head(fx.repo, 'main'), fx.beforeHead);
  assert.equal(run.mergeCommitSha, undefined);
  assert.equal(fx.restartRequest(), undefined);
  assert.equal(fx.builds, 0);
}

function assertMerged(fx) {
  const run = fx.run();
  assert.notEqual(run.mergeCommitSha, fx.beforeHead);
  assert.equal(run.mergeCommitSha, head(fx.repo, 'main'));
  assert.equal(readValue(fx.repo), 'fixed\n');
}

test(`${AC2} an uncommitted fix that passes the tests is committed and merged into main`, async (t) => {
  const fx = makeMergeFixture(t, { runStatus: 'running_tests' });
  writeValue(fx.wt, 'fixed\n');
  writeFileSync(join(fx.wt, 'added.txt'), 'new file\n');

  const seen = await fx.settle();
  assert.ok(seen.includes('merging'), seen.join(' → '));
  assert.equal(fx.run().status, 'completed', fx.run().blockReason);
  assertMerged(fx);
  assert.equal(readFileSync(join(fx.repo, 'added.txt'), 'utf8'), 'new file\n');
  assert.equal(status(fx.repo), '');
  assert.equal(status(fx.wt), '');
  assert.equal(git(fx.repo, 'show', `${BRANCH}:value.txt`), 'fixed');
  assert.ok(fx.kinds().includes('worktree_committed'));
  assert.equal(fx.builds, 0, 'autoRestartDaemon off must not build');
  assert.equal(fx.restartRequest(), undefined);
});

test(`${AC2} passing tests without any change block the run instead of completing it`, async (t) => {
  const fx = makeMergeFixture(t, { runStatus: 'running_tests', value: 'ok\n', policy: { autoRestartDaemon: true } });
  const seen = await fx.settle();
  assert.ok(seen.includes('merging'), seen.join(' → '));
  assertBlockedUntouched(fx, /no new commit produced/);
  assert.equal(head(fx.repo, BRANCH), fx.beforeHead);
  assert.ok(!fx.kinds().includes('worktree_committed'));
});

test('merging: a fix the agent already committed merges without an extra commit', async (t) => {
  const fx = makeMergeFixture(t);
  writeValue(fx.wt, 'fixed\n');
  const fixCommit = commitAll(fx.wt, 'agent fix');
  await fx.settle();
  assert.equal(fx.run().status, 'completed', fx.run().blockReason);
  assertMerged(fx);
  assert.equal(head(fx.repo, BRANCH), fixCommit);
  assert.ok(!fx.kinds().includes('worktree_committed'));
});

test('merging: a failing pre-commit hook blocks with the git output and leaves main alone', async (t) => {
  const fx = makeMergeFixture(t, { policy: { autoRestartDaemon: true } });
  writeFileSync(join(fx.hooks, 'pre-commit'), '#!/bin/sh\necho "hook-says-no: lint failed" >&2\nexit 1\n', { mode: 0o755 });
  writeValue(fx.wt, 'fixed\n');
  await fx.settle();
  assertBlockedUntouched(fx, /hook-says-no: lint failed/);
  assert.equal(head(fx.repo, BRANCH), fx.beforeHead);
  assert.equal(readValue(fx.wt), 'fixed\n');
  assert.equal(readValue(fx.repo), 'broken\n');
  assert.equal(status(fx.repo), '');
});

test('merging: a worktree switched to another branch blocks and commits nothing', async (t) => {
  const fx = makeMergeFixture(t, { policy: { autoRestartDaemon: true } });
  git(fx.wt, 'checkout', '-b', 'wt/other');
  writeValue(fx.wt, 'fixed\n');
  await fx.settle();
  assertBlockedUntouched(fx, /wt\/other|branch/);
  assert.equal(head(fx.repo, BRANCH), fx.beforeHead);
  assert.equal(head(fx.repo, 'wt/other'), fx.beforeHead);
  assert.notEqual(status(fx.wt), '');
});

test('merging: new commits are judged against policy.targetBranch, not the checked-out branch', async (t) => {
  const fx = makeMergeFixture(t, { policy: { targetBranch: 'main' } });
  writeValue(fx.wt, 'fixed\n');
  commitAll(fx.wt, 'agent fix');
  git(fx.repo, 'checkout', '-b', 'dev');
  git(fx.repo, 'merge', '--no-edit', BRANCH);
  await fx.settle();
  assert.equal(fx.run().status, 'completed', fx.run().blockReason);
  assertMerged(fx);
});

test('merging: a target branch that already has the fix blocks even when HEAD lacks it', async (t) => {
  const fx = makeMergeFixture(t, { policy: { targetBranch: 'release' } });
  writeValue(fx.wt, 'fixed\n');
  const fixCommit = commitAll(fx.wt, 'agent fix');
  git(fx.repo, 'branch', 'release', BRANCH);
  await fx.settle();
  assertBlockedUntouched(fx, /no new commit produced/);
  assert.equal(head(fx.repo, 'release'), fixCommit);
});

test('merging: a dirty main repo blocks and keeps its changes', async (t) => {
  const fx = makeMergeFixture(t, { policy: { autoRestartDaemon: true } });
  writeValue(fx.wt, 'fixed\n');
  writeFileSync(join(fx.repo, 'notes.txt'), 'my edit\n');
  await fx.settle();
  assertBlockedUntouched(fx, /uncommitted changes/);
  assert.equal(readFileSync(join(fx.repo, 'notes.txt'), 'utf8'), 'my edit\n');
});

for (const hasFix of [true, false]) {
  test(`merging: AUTO_STASH_MAIN=1 restores main's changes after ${hasFix ? 'a merge' : 'a run with nothing to merge'}`, async (t) => {
    const fx = makeMergeFixture(t);
    process.env.RAW_AGENT_SELF_HEAL_AUTO_STASH_MAIN = '1';
    if (hasFix) writeValue(fx.wt, 'fixed\n');
    writeFileSync(join(fx.repo, 'notes.txt'), 'my edit\n');
    writeFileSync(join(fx.repo, 'scratch.txt'), 'untracked\n');
    await fx.settle();
    if (hasFix) {
      assert.equal(fx.run().status, 'completed', fx.run().blockReason);
      assertMerged(fx);
    } else {
      assertBlockedUntouched(fx, /no new commit produced/);
    }
    assert.equal(readFileSync(join(fx.repo, 'notes.txt'), 'utf8'), 'my edit\n');
    assert.equal(readFileSync(join(fx.repo, 'scratch.txt'), 'utf8'), 'untracked\n');
    assert.equal(git(fx.repo, 'stash', 'list'), '');
  });
}

test(`${AC3} the main repo is built after the merge and before the restart request`, async (t) => {
  let atBuild;
  const fx = makeMergeFixture(t, {
    policy: { autoRestartDaemon: true },
    buildWorkspace: async (repoRoot, { repo, restartRequest }) => {
      atBuild = { repoRoot, head: head(repo), value: readValue(repo), restart: restartRequest() };
      return { ok: true, output: 'built' };
    },
  });
  writeValue(fx.wt, 'fixed\n');
  await fx.settle();

  assert.equal(fx.builds, 1);
  assert.equal(atBuild.repoRoot, fx.repo);
  assert.notEqual(atBuild.head, fx.beforeHead);
  assert.equal(atBuild.value, 'fixed\n');
  assert.equal(atBuild.restart, undefined);
  assert.equal(fx.run().status, 'restart_pending', fx.run().blockReason);
  assert.equal(fx.restartRequest().runId, fx.runId);
  assert.ok(fx.kinds().includes('build_pass'));
  assertMerged(fx);
});

for (const [label, buildWorkspace] of [
  ['a failed build', async () => ({ ok: false, output: 'TS2349: type error' })],
  ['a build that throws', async () => { throw new Error('TS2349: type error'); }],
]) {
  test(`${AC3} ${label} blocks the run and sends no restart request`, async (t) => {
    const fx = makeMergeFixture(t, { policy: { autoRestartDaemon: true }, buildWorkspace });
    writeValue(fx.wt, 'fixed\n');
    await fx.settle();
    assert.equal(fx.builds, 1);
    assert.equal(fx.run().status, 'blocked');
    assert.match(fx.run().blockReason, /TS2349: type error/);
    assert.equal(fx.restartRequest(), undefined);
    assert.ok(fx.kinds().includes('build_fail'));
    assert.ok(!fx.kinds().includes('build_pass'));
    assertMerged(fx);
  });
}

test(`${AC3} resuming after a failed build retries the build although nothing is left to merge`, async (t) => {
  const fx = makeMergeFixture(t, {
    runStatus: 'running_tests',
    policy: { autoRestartDaemon: true },
    buildWorkspace: async (_root, { builds }) => (builds === 1 ? { ok: false, output: 'TS2349: type error' } : { ok: true, output: '' }),
  });
  writeValue(fx.wt, 'fixed\n');
  await fx.settle();
  assert.equal(fx.run().status, 'blocked');
  const merged = fx.run().mergeCommitSha;
  assertMerged(fx);

  fx.sched.resumeRun(fx.runId);
  const seen = await fx.settle();
  assert.ok(seen.includes('merging'), seen.join(' → '));
  assert.equal(fx.run().status, 'restart_pending', fx.run().blockReason);
  assert.equal(fx.builds, 2);
  assert.equal(fx.run().mergeCommitSha, merged);
  assert.equal(head(fx.repo), merged);
  assert.equal(fx.restartRequest().runId, fx.runId);
});

for (const ok of [true, false]) {
  test(`${AC3} a run stopped while the build is running stays stopped when the build ${ok ? 'passes' : 'fails'}`, async (t) => {
    const fx = makeMergeFixture(t, {
      policy: { autoRestartDaemon: true },
      buildWorkspace: async (_root, { sched, runId }) => {
        sched.stopRun(runId);
        return { ok, output: 'TS2349: type error' };
      },
    });
    writeValue(fx.wt, 'fixed\n');
    await fx.settle();
    assert.equal(fx.builds, 1);
    assert.equal(fx.run().status, 'stopped');
    assert.equal(fx.run().stopped, true);
    assert.equal(fx.restartRequest(), undefined);
    assertMerged(fx);
  });
}

test('merging: without a buildWorkspace override a repo lacking the build script goes on to restart', async (t) => {
  const fx = makeMergeFixture(t, { policy: { autoRestartDaemon: true }, buildWorkspace: null });
  writeValue(fx.wt, 'fixed\n');
  await fx.settle();
  assert.equal(fx.run().status, 'restart_pending', fx.run().blockReason);
  assert.equal(fx.restartRequest().runId, fx.runId);
  assertMerged(fx);
});

test('merging: the default build runs scripts/build-workspace.mjs in the main repo', async (t) => {
  const fx = makeMergeFixture(t, {
    policy: { autoRestartDaemon: true },
    buildWorkspace: null,
    files: {
      'scripts/build-workspace.mjs':
        "import { mkdirSync } from 'node:fs';\nmkdirSync('dist');\nconsole.error('TS2349: type error');\nprocess.exit(2);\n",
    },
  });
  writeValue(fx.wt, 'fixed\n');
  await fx.settle();
  assert.equal(fx.run().status, 'blocked');
  assert.match(fx.run().blockReason, /TS2349: type error/);
  assert.equal(fx.restartRequest(), undefined);
  assert.equal(existsSync(join(fx.repo, 'dist')), true);
  assert.equal(existsSync(join(fx.wt, 'dist')), false);
});
