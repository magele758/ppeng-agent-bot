import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { SwarmExecutor } from '../dist/swarm/executor.js';
import { SwarmStore } from '../dist/swarm/store.js';
import { SqliteStateStore } from '../dist/storage.js';
import { createSwarmId, nowIso } from '../dist/swarm/store.js';

test('SwarmExecutor: startRun seeds tasks and tick claims pipeline task', async (t) => {
  const stateDir = createTempDir(t, 'swarm-exec-');
  const sqlite = new SqliteStateStore(join(stateDir, 'state.db'));
  t.after(() => { if (sqlite.db.isOpen) sqlite.db.close(); });
  const store = new SwarmStore(sqlite.db);
  const sessions = [];
  const messages = new Map();

  const executor = new SwarmExecutor({
    store,
    listSessions: () => sessions,
    getSession: (id) => sessions.find((s) => s.id === id),
    createTeammateSession: ({ name, role, prompt, metadata }) => {
      const rec = {
        id: `sess_${sessions.length + 1}`,
        agentId: role,
        status: 'idle',
        mode: 'task',
        metadata: metadata ?? {}
      };
      sessions.push(rec);
      messages.set(rec.id, []);
      return rec;
    },
    runSession: async () => {},
    enqueueSchedulerWake: () => {},
    sessionTeammateFinished: (sid) => {
      const s = sessions.find((x) => x.id === sid);
      if (!s) return false;
      if (s.status === 'completed') return true;
      if (s.status !== 'idle') return false;
      return (messages.get(sid) ?? []).some((m) => m.role === 'assistant' || m.role === 'tool');
    }
  });

  const runId = createSwarmId('srun');
  store.createRun({
    id: runId,
    goal: 'test goal',
    status: 'pending',
    strategy: 'pipeline',
    budget: { maxTeammates: 2, maxTurnsPerAgent: 5, maxDurationMs: 60_000 },
    qualityGate: [],
    createdAt: nowIso(),
    updatedAt: nowIso()
  });

  const started = executor.startRun(runId, [{ title: 'Do work', requiredRole: 'implementer' }]);
  assert.ok(started);
  assert.equal(started.status, 'running');

  await executor.tick();
  const tasks = store.listTasks(runId);
  assert.equal(tasks.length, 1);
  assert.ok(['in_progress', 'done', 'review'].includes(tasks[0].status));
  sqlite.db.close();
});

test('SwarmExecutor: idle teammate without output does not mark task done', async (t) => {
  const stateDir = createTempDir(t, 'swarm-idle-');
  const sqlite = new SqliteStateStore(join(stateDir, 'state.db'));
  t.after(() => { if (sqlite.db.isOpen) sqlite.db.close(); });
  const store = new SwarmStore(sqlite.db);
  const sessions = [];

  const executor = new SwarmExecutor({
    store,
    listSessions: () => sessions,
    getSession: (id) => sessions.find((s) => s.id === id),
    createTeammateSession: () => {
      const rec = { id: 'sess_idle', agentId: 'general', status: 'idle', mode: 'teammate', metadata: {} };
      sessions.push(rec);
      return rec;
    },
    runSession: async () => {},
    enqueueSchedulerWake: () => {},
    sessionTeammateFinished: () => false
  });

  const runId = createSwarmId('srun');
  store.createRun({
    id: runId,
    goal: 'idle race',
    status: 'running',
    strategy: 'pipeline',
    budget: { maxTeammates: 2, maxTurnsPerAgent: 5, maxDurationMs: 60_000 },
    qualityGate: [],
    createdAt: nowIso(),
    updatedAt: nowIso()
  });
  const taskId = createSwarmId('stask');
  store.createTask({
    id: taskId,
    swarmRunId: runId,
    title: 'Wait for run',
    status: 'in_progress',
    requiredRole: 'implementer',
    capabilityTags: [],
    acceptanceCriteria: [],
    artifacts: ['session:sess_idle'],
    blockedBy: [],
    createdAt: nowIso(),
    updatedAt: nowIso()
  });

  await executor.tick();
  assert.equal(store.listTasks(runId)[0].status, 'in_progress');

  sqlite.db.close();
});

test('SwarmExecutor: an unfinished idle teammate keeps its maxTeammates slot', async (t) => {
  const stateDir = createTempDir(t, 'swarm-quota-');
  const sqlite = new SqliteStateStore(join(stateDir, 'state.db'));
  t.after(() => { if (sqlite.db.isOpen) sqlite.db.close(); });
  const store = new SwarmStore(sqlite.db);
  const sessions = [];
  const runId = createSwarmId('srun');
  const executor = new SwarmExecutor({
    store,
    listSessions: () => sessions,
    getSession: (id) => sessions.find((s) => s.id === id),
    createTeammateSession: () => {
      const rec = { id: `sess_${sessions.length + 1}`, agentId: 'general', status: 'idle', mode: 'teammate', metadata: { swarmRunId: runId } };
      sessions.push(rec);
      return rec;
    },
    runSession: async () => {},
    enqueueSchedulerWake: () => {},
    sessionTeammateFinished: () => false
  });
  store.createRun({
    id: runId, goal: 'quota', status: 'running', strategy: 'pipeline',
    budget: { maxTeammates: 1, maxTurnsPerAgent: 5, maxDurationMs: 60_000 },
    qualityGate: [], createdAt: nowIso(), updatedAt: nowIso()
  });
  for (const title of ['First', 'Second']) {
    store.createTask({
      id: createSwarmId('stask'), swarmRunId: runId, title, status: 'pending', requiredRole: 'implementer',
      capabilityTags: [], acceptanceCriteria: [], artifacts: [], blockedBy: [], createdAt: nowIso(), updatedAt: nowIso()
    });
  }
  await executor.tick();
  await executor.tick();
  const tasks = store.listTasks(runId);
  assert.equal(tasks.filter((task) => task.status === 'in_progress').length, 1);
  assert.equal(tasks.filter((task) => task.status === 'pending').length, 1);
  assert.equal(sessions.length, 1);
  sqlite.db.close();
});

test('SwarmExecutor: fails run with budget reason and blocks dispatch when bound sessions exceed maxCostUsd [AC:rsibench-budget-enforcement#AC-3]', async (t) => {
  const stateDir = createTempDir(t, 'swarm-budget-exceeded-');
  const sqlite = new SqliteStateStore(join(stateDir, 'state.db'));
  t.after(() => { if (sqlite.db.isOpen) sqlite.db.close(); });
  const store = new SwarmStore(sqlite.db);

  const runId = createSwarmId('srun');
  const sessions = [
    { id: 'sess_cost_1', agentId: 'implementer', status: 'completed', mode: 'teammate', metadata: { swarmRunId: runId, usageCostUsd: 0.6 } }
  ];
  const extraSessions = new Map([
    ['sess_cost_2', { id: 'sess_cost_2', agentId: 'implementer', status: 'completed', mode: 'teammate', metadata: { usageCostUsd: 0.45 } }]
  ]);
  let createdCount = 0;
  let ranCount = 0;

  const executor = new SwarmExecutor({
    store,
    listSessions: () => sessions,
    getSession: (id) => extraSessions.get(id) ?? sessions.find((s) => s.id === id),
    createTeammateSession: () => {
      createdCount += 1;
      throw new Error('should not dispatch once USD budget is exceeded');
    },
    runSession: async () => { ranCount += 1; },
    enqueueSchedulerWake: () => {},
    sessionTeammateFinished: () => false
  });

  store.createRun({
    id: runId,
    goal: 'respect swarm USD cap',
    status: 'running',
    strategy: 'pipeline',
    budget: { maxTeammates: 2, maxTurnsPerAgent: 5, maxDurationMs: 60_000, maxCostUsd: 1.0 },
    qualityGate: [],
    createdAt: nowIso(),
    updatedAt: nowIso()
  });

  store.createTask({
    id: createSwarmId('stask'),
    swarmRunId: runId,
    title: 'Done task 1',
    status: 'done',
    requiredRole: 'implementer',
    capabilityTags: [],
    acceptanceCriteria: [],
    artifacts: ['session:sess_cost_1'],
    blockedBy: [],
    createdAt: nowIso(),
    updatedAt: nowIso()
  });
  store.createTask({
    id: createSwarmId('stask'),
    swarmRunId: runId,
    title: 'Done task 2',
    status: 'done',
    requiredRole: 'implementer',
    capabilityTags: [],
    acceptanceCriteria: [],
    artifacts: ['session:sess_cost_2'],
    blockedBy: [],
    createdAt: nowIso(),
    updatedAt: nowIso()
  });
  const pendingTaskId = createSwarmId('stask');
  store.createTask({
    id: pendingTaskId,
    swarmRunId: runId,
    title: 'Pending task blocked by budget',
    status: 'pending',
    requiredRole: 'implementer',
    capabilityTags: [],
    acceptanceCriteria: [],
    artifacts: [],
    blockedBy: [],
    createdAt: nowIso(),
    updatedAt: nowIso()
  });

  await executor.tick();
  await executor.tick();

  assert.equal(store.getRun(runId)?.status, 'failed');
  assert.equal(createdCount, 0);
  assert.equal(ranCount, 0);
  assert.equal(store.getTask(pendingTaskId)?.status, 'pending');
  const reviews = store.listReviews(runId);
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].passed, false);
  assert.equal(reviews[0].reviewerAgentId, 'system');
  assert.equal(reviews[0].feedback, 'swarm budget exceeded: $1.0500 >= $1.0000');
  sqlite.db.close();
});

test('SwarmExecutor: dispatches normally when bound session spend is under maxCostUsd and deduplicates run sessions [AC:rsibench-budget-enforcement#AC-3]', async (t) => {
  const stateDir = createTempDir(t, 'swarm-budget-under-');
  const sqlite = new SqliteStateStore(join(stateDir, 'state.db'));
  t.after(() => { if (sqlite.db.isOpen) sqlite.db.close(); });
  const store = new SwarmStore(sqlite.db);

  const runId = createSwarmId('srun');
  // sess_under appears in both listSessions (swarmRunId) and task.artifacts (getSession);
  // double-counting would yield $1.20 >= $1.00. sess_other_run must be ignored.
  const sessions = [
    { id: 'sess_under', agentId: 'implementer', status: 'completed', mode: 'teammate', metadata: { swarmRunId: runId, usageCostUsd: 0.6 } },
    { id: 'sess_other_run', agentId: 'implementer', status: 'completed', mode: 'teammate', metadata: { swarmRunId: 'srun_other', usageCostUsd: 50 } }
  ];
  let dispatched = 0;

  const executor = new SwarmExecutor({
    store,
    listSessions: () => sessions,
    getSession: (id) => sessions.find((s) => s.id === id),
    createTeammateSession: ({ role, metadata }) => {
      dispatched += 1;
      const rec = { id: `sess_new_${dispatched}`, agentId: role, status: 'idle', mode: 'teammate', metadata: metadata ?? {} };
      sessions.push(rec);
      return rec;
    },
    runSession: async () => {},
    enqueueSchedulerWake: () => {},
    sessionTeammateFinished: () => false
  });

  store.createRun({
    id: runId,
    goal: 'dispatch while under cap',
    status: 'running',
    strategy: 'pipeline',
    budget: { maxTeammates: 2, maxTurnsPerAgent: 5, maxDurationMs: 60_000, maxCostUsd: 1.0 },
    qualityGate: [],
    createdAt: nowIso(),
    updatedAt: nowIso()
  });
  store.createTask({
    id: createSwarmId('stask'),
    swarmRunId: runId,
    title: 'Prior done task',
    status: 'done',
    requiredRole: 'implementer',
    capabilityTags: [],
    acceptanceCriteria: [],
    artifacts: ['session:sess_under'],
    blockedBy: [],
    createdAt: nowIso(),
    updatedAt: nowIso()
  });
  const nextTaskId = createSwarmId('stask');
  store.createTask({
    id: nextTaskId,
    swarmRunId: runId,
    title: 'Next pending task',
    status: 'pending',
    requiredRole: 'implementer',
    capabilityTags: [],
    acceptanceCriteria: [],
    artifacts: [],
    blockedBy: [],
    createdAt: nowIso(),
    updatedAt: nowIso()
  });

  await executor.tick();

  assert.equal(store.getRun(runId)?.status, 'running');
  assert.equal(dispatched, 1);
  assert.equal(store.getTask(nextTaskId)?.status, 'in_progress');
  assert.equal(store.listReviews(runId).length, 0);
  sqlite.db.close();
});

test('SwarmExecutor: halts at exact maxCostUsd cap before review and before dispatching pending tasks [AC:rsibench-budget-enforcement#AC-3]', async (t) => {
  const stateDir = createTempDir(t, 'swarm-budget-exact-');
  const sqlite = new SqliteStateStore(join(stateDir, 'state.db'));
  t.after(() => { if (sqlite.db.isOpen) sqlite.db.close(); });
  const store = new SwarmStore(sqlite.db);

  const runId = createSwarmId('srun');
  const sessions = [
    { id: 'sess_exact', agentId: 'implementer', status: 'completed', mode: 'teammate', metadata: { swarmRunId: runId, usageCostUsd: 0.5 } }
  ];
  let dispatched = 0;
  let reviewCalls = 0;

  const executor = new SwarmExecutor({
    store,
    reviewTask: async () => {
      reviewCalls += 1;
      return { passed: true, summary: 'ok', checks: [{ criterion: 'done', passed: true, evidence: ['fixture'] }] };
    },
    listSessions: () => sessions,
    getSession: (id) => sessions.find((s) => s.id === id),
    createTeammateSession: () => {
      dispatched += 1;
      throw new Error('should not dispatch at exact cap');
    },
    runSession: async () => {},
    enqueueSchedulerWake: () => {},
    sessionTeammateFinished: () => true
  });

  store.createRun({
    id: runId,
    goal: 'stop at exact cap',
    status: 'running',
    strategy: 'pipeline',
    budget: { maxTeammates: 2, maxTurnsPerAgent: 5, maxDurationMs: 60_000, maxCostUsd: 0.5 },
    qualityGate: [],
    createdAt: nowIso(),
    updatedAt: nowIso()
  });
  store.createTask({
    id: createSwarmId('stask'),
    swarmRunId: runId,
    title: 'In-progress completed at exact cap',
    status: 'in_progress',
    requiredRole: 'implementer',
    capabilityTags: [],
    acceptanceCriteria: [],
    artifacts: ['session:sess_exact'],
    blockedBy: [],
    createdAt: nowIso(),
    updatedAt: nowIso()
  });
  const blockedPendingId = createSwarmId('stask');
  store.createTask({
    id: blockedPendingId,
    swarmRunId: runId,
    title: 'Should not dispatch at cap',
    status: 'pending',
    requiredRole: 'implementer',
    capabilityTags: [],
    acceptanceCriteria: [],
    artifacts: [],
    blockedBy: [],
    createdAt: nowIso(),
    updatedAt: nowIso()
  });

  await executor.tick();

  assert.equal(store.getRun(runId)?.status, 'failed');
  assert.equal(reviewCalls, 0);
  assert.equal(dispatched, 0);
  assert.equal(store.getTask(blockedPendingId)?.status, 'pending');
  const reviews = store.listReviews(runId);
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].passed, false);
  assert.equal(reviews[0].feedback, 'swarm budget exceeded: $0.5000 >= $0.5000');
  sqlite.db.close();
});

test('SwarmExecutor: halts after review subagent spend pushes run over maxCostUsd [AC:rsibench-budget-enforcement#AC-3]', async (t) => {
  const stateDir = createTempDir(t, 'swarm-budget-post-review-');
  const sqlite = new SqliteStateStore(join(stateDir, 'state.db'));
  t.after(() => { if (sqlite.db.isOpen) sqlite.db.close(); });
  const store = new SwarmStore(sqlite.db);

  const runId = createSwarmId('srun');
  const sessions = [
    { id: 'sess_review_parent', agentId: 'implementer', status: 'completed', mode: 'teammate', metadata: { swarmRunId: runId, usageCostUsd: 0.4 } }
  ];
  let dispatched = 0;

  const executor = new SwarmExecutor({
    store,
    reviewTask: async (_run, _task, session) => {
      sessions.push({
        id: 'sess_review_child',
        agentId: 'reviewer',
        parentSessionId: session.id,
        status: 'completed',
        mode: 'subagent',
        metadata: { usageCostUsd: 0.65 }
      });
      return {
        passed: true,
        summary: 'reviewed',
        checks: [{ criterion: 'Reviewed task', passed: true, evidence: ['fixture'] }]
      };
    },
    listSessions: () => sessions,
    getSession: (id) => sessions.find((s) => s.id === id),
    createTeammateSession: () => {
      dispatched += 1;
      throw new Error('should not dispatch after review pushed spend over budget');
    },
    runSession: async () => {},
    enqueueSchedulerWake: () => {},
    sessionTeammateFinished: () => true
  });

  store.createRun({
    id: runId,
    goal: 'stop when review pushes spend over cap',
    status: 'running',
    strategy: 'pipeline',
    budget: { maxTeammates: 2, maxTurnsPerAgent: 5, maxDurationMs: 60_000, maxCostUsd: 1.0 },
    qualityGate: [],
    createdAt: nowIso(),
    updatedAt: nowIso()
  });
  const reviewedTaskId = createSwarmId('stask');
  store.createTask({
    id: reviewedTaskId,
    swarmRunId: runId,
    title: 'Reviewed task',
    status: 'in_progress',
    requiredRole: 'implementer',
    capabilityTags: [],
    acceptanceCriteria: [],
    artifacts: ['session:sess_review_parent'],
    blockedBy: [],
    createdAt: nowIso(),
    updatedAt: nowIso()
  });
  const pendingTaskId = createSwarmId('stask');
  store.createTask({
    id: pendingTaskId,
    swarmRunId: runId,
    title: 'Next task after review',
    status: 'pending',
    requiredRole: 'implementer',
    capabilityTags: [],
    acceptanceCriteria: [],
    artifacts: [],
    blockedBy: [],
    createdAt: nowIso(),
    updatedAt: nowIso()
  });

  await executor.tick();

  assert.equal(store.getTask(reviewedTaskId)?.status, 'done');
  assert.equal(store.getRun(runId)?.status, 'failed');
  assert.equal(dispatched, 0);
  assert.equal(store.getTask(pendingTaskId)?.status, 'pending');
  const reviews = store.listReviews(runId);
  assert.equal(
    reviews.some((r) => r.reviewerAgentId === 'system' && r.passed === false && r.feedback === 'swarm budget exceeded: $1.0500 >= $1.0000'),
    true
  );
  sqlite.db.close();
});
