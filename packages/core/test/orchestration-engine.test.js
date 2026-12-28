import test from 'node:test';
import assert from 'node:assert/strict';

import { join } from 'node:path';
import { OrchestrationEngine } from '../dist/orchestrator/engine.js';
import { OrchestratorStore } from '../dist/orchestrator/store.js';
import { SwarmStore, createSwarmId, nowIso } from '../dist/swarm/store.js';
import { SqliteStateStore } from '../dist/storage.js';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';

const BOUND_EVIDENCE = {
  planVersion: 1,
  taskScope: 'implement',
  verifiedPlanVersion: 1,
  verifiedTaskScope: 'implement',
  available: true
};
const GOOD_IMPLEMENT_REPORT = {
  passed: true,
  summary: 'verified',
  checks: [{ criterion: 'correct output', passed: true, evidence: ['read-1'] }],
  handoffEvidence: BOUND_EVIDENCE
};

test('OrchestrationEngine: implement step stays running until swarm is terminal', async (t) => {
  let sqlite;
  t.after(() => { try { sqlite?.db.close(); } catch { /* already closed */ } });
  const stateDir = createTempDir(t, 'orch-engine-');
  sqlite = new SqliteStateStore(join(stateDir, 'state.db'));
  const orchStore = new OrchestratorStore(sqlite.db);
  const swarmStore = new SwarmStore(sqlite.db);

  const run = orchStore.createRun({
    title: 'Orchestrated feature',
    sourceType: 'test',
    sourceRef: 'item-1',
    flywheels: ['D'],
    capabilityTags: ['runtime'],
    riskLevel: 'low'
  });

  let linkedSwarmId;

  const engine = new OrchestrationEngine({
    store: orchStore,
    startSwarmForRun: async (orchRun) => {
      linkedSwarmId = createSwarmId('srun');
      swarmStore.createRun({
        id: linkedSwarmId,
        goal: orchRun.title,
        orchestrationRunId: orchRun.id,
        status: 'running',
        strategy: 'pipeline',
        budget: { maxTeammates: 1, maxTurnsPerAgent: 5, maxDurationMs: 60_000 },
        qualityGate: [],
        createdAt: nowIso(),
        updatedAt: nowIso()
      });
    },
    getSwarmForOrchestrationRun: (orchId) =>
      swarmStore.listRuns({ limit: 50 }).find((r) => r.orchestrationRunId === orchId)
  });

  for (let i = 0; i < 8; i += 1) {
    await engine.tick();
    const implement = orchStore.listSteps(run.id).find((s) => s.stage === 'implement');
    if (implement?.status === 'running') break;
  }

  const implementRunning = orchStore.listSteps(run.id).find((s) => s.stage === 'implement');
  assert.equal(implementRunning?.status, 'running');
  assert.ok(linkedSwarmId);

  await engine.tick();
  assert.equal(
    orchStore.listSteps(run.id).find((s) => s.stage === 'implement')?.status,
    'running',
    'implement should not complete while swarm is still running'
  );

  swarmStore.updateRunStatus(linkedSwarmId, 'completed');
  await engine.tick();

  const implementBlocked = orchStore.listSteps(run.id).find((s) => s.stage === 'implement');
  assert.equal(implementBlocked?.status, 'failed', 'implement must not complete without the evidence gate');
  assert.equal(orchStore.getRun(run.id).status, 'failed');
  assert.match(implementBlocked?.outputArtifact ?? '', /gate_not_invoked|swarm:/);

  sqlite.db.close();
});

test('OrchestrationEngine: research step runs pipeline and records artifact', async (t) => {
  let sqlite;
  t.after(() => { try { sqlite?.db.close(); } catch { /* already closed */ } });
  const stateDir = createTempDir(t, 'orch-research-');
  sqlite = new SqliteStateStore(join(stateDir, 'state.db'));
  const orchStore = new OrchestratorStore(sqlite.db);

  const run = orchStore.createRun({
    title: 'Research topic',
    sourceType: 'test',
    sourceRef: 'ref-1',
    flywheels: ['A'],
    capabilityTags: ['deepresearch'],
    riskLevel: 'low'
  });

  const engine = new OrchestrationEngine({
    store: orchStore,
    runResearch: async (r) => `research:mock:${r.id}`
  });

  for (let i = 0; i < 6; i += 1) {
    await engine.tick();
    const research = orchStore.listSteps(run.id).find((s) => s.stage === 'research');
    if (research?.status === 'completed') break;
  }

  const research = orchStore.listSteps(run.id).find((s) => s.stage === 'research');
  assert.equal(research?.status, 'completed');
  assert.match(research?.outputArtifact ?? '', /^research:mock:/);

  sqlite.db.close();
});

test('OrchestrationEngine: implement succeeds only after the evidence gate passes', async (t) => {
  let sqlite;
  t.after(() => { try { sqlite?.db.close(); } catch { /* already closed */ } });
  const stateDir = createTempDir(t, 'orch-engine-gate-');
  sqlite = new SqliteStateStore(join(stateDir, 'state.db'));
  const orchStore = new OrchestratorStore(sqlite.db);
  const swarmStore = new SwarmStore(sqlite.db);

  const run = orchStore.createRun({
    title: 'Orchestrated feature with evidence',
    sourceType: 'test',
    sourceRef: 'item-gate',
    flywheels: ['D'],
    capabilityTags: ['runtime'],
    riskLevel: 'low'
  });

  let linkedSwarmId;
  const engine = new OrchestrationEngine({
    store: orchStore,
    startSwarmForRun: async (orchRun) => {
      linkedSwarmId = createSwarmId('srun');
      swarmStore.createRun({
        id: linkedSwarmId,
        goal: orchRun.title,
        orchestrationRunId: orchRun.id,
        status: 'running',
        strategy: 'pipeline',
        budget: { maxTeammates: 1, maxTurnsPerAgent: 5, maxDurationMs: 60_000 },
        qualityGate: [],
        createdAt: nowIso(),
        updatedAt: nowIso()
      });
    },
    getSwarmForOrchestrationRun: (orchId) =>
      swarmStore.listRuns({ limit: 50 }).find((r) => r.orchestrationRunId === orchId),
    getImplementQualityReport: () => GOOD_IMPLEMENT_REPORT
  });

  for (let i = 0; i < 8; i += 1) {
    await engine.tick();
    const implement = orchStore.listSteps(run.id).find((s) => s.stage === 'implement');
    if (implement?.status === 'running') break;
  }

  swarmStore.updateRunStatus(linkedSwarmId, 'completed');
  await engine.tick();
  const implementDone = orchStore.listSteps(run.id).find((s) => s.stage === 'implement');
  assert.equal(implementDone?.status, 'completed');
  assert.match(implementDone?.outputArtifact ?? '', /^swarm:/);
  assert.equal(orchStore.getRun(run.id).status, 'running');
  sqlite.db.close();
});

test('OrchestrationEngine: maxCostUsd budget stops step dispatch when exceeded and advances when under cap [AC:rsibench-budget-enforcement#AC-3]', async (t) => {
  let sqlite;
  t.after(() => { try { sqlite?.db.close(); } catch { /* already closed */ } });
  const stateDir = createTempDir(t, 'orch-engine-budget-');
  sqlite = new SqliteStateStore(join(stateDir, 'state.db'));
  const orchStore = new OrchestratorStore(sqlite.db);
  const swarmStore = new SwarmStore(sqlite.db);

  // Case 1: Run advances under budget, then fails before dispatching implement once cap is reached.
  const cappedRun = orchStore.createRun({
    title: 'Budget capped orchestration',
    sourceType: 'test',
    sourceRef: 'budget-1',
    flywheels: ['D'],
    capabilityTags: ['runtime'],
    riskLevel: 'low',
    budget: { maxCostUsd: 1.0 }
  });

  let spentCostUsd = 0.4;
  let researchCalls = 0;
  let swarmStartCalls = 0;
  let reviewCalls = 0;
  let testCalls = 0;

  const cappedEngine = new OrchestrationEngine({
    store: orchStore,
    getSpentCostUsd: () => spentCostUsd,
    runResearch: async (r) => {
      researchCalls += 1;
      return `research:${r.id}`;
    },
    startSwarmForRun: async () => {
      swarmStartCalls += 1;
    },
    runReview: async () => {
      reviewCalls += 1;
      return GOOD_IMPLEMENT_REPORT;
    },
    runTest: async () => {
      testCalls += 1;
      return GOOD_IMPLEMENT_REPORT;
    }
  });

  // Tick 1 (classify) & Tick 2 (research) succeed while under budget.
  await cappedEngine.tick();
  assert.equal(orchStore.getRun(cappedRun.id)?.status, 'running');
  assert.equal(orchStore.listSteps(cappedRun.id).find((s) => s.stage === 'classify')?.status, 'completed');

  await cappedEngine.tick();
  assert.equal(researchCalls, 1);
  assert.equal(orchStore.getRun(cappedRun.id)?.status, 'running');
  assert.equal(orchStore.listSteps(cappedRun.id).find((s) => s.stage === 'research')?.status, 'completed');

  // Crossing (reaching) the cap prevents implement dispatch and fails the run with the budget reason.
  spentCostUsd = 1.0;
  await cappedEngine.tick();

  assert.equal(orchStore.getRun(cappedRun.id)?.status, 'failed');
  assert.equal(swarmStartCalls, 0);
  assert.equal(reviewCalls, 0);
  assert.equal(testCalls, 0);
  assert.equal(orchStore.listSteps(cappedRun.id).find((s) => s.stage === 'implement')?.status, 'pending');
  assert.equal(orchStore.listSteps(cappedRun.id).find((s) => s.stage === 'review')?.status, 'pending');
  assert.equal(orchStore.listSteps(cappedRun.id).find((s) => s.stage === 'test')?.status, 'pending');

  const failedEvent = orchStore.listEvents(cappedRun.id).find((e) => e.kind === 'run_failed');
  assert.ok(failedEvent, 'expected a run_failed event');
  assert.deepEqual(JSON.parse(failedEvent.payloadJson ?? '{}'), {
    reason: 'orchestration budget exceeded: $1.0000 >= $1.0000'
  });

  // Subsequent ticks do not dispatch anything further.
  await cappedEngine.tick();
  assert.equal(swarmStartCalls, 0);
  assert.equal(orchStore.getRun(cappedRun.id)?.status, 'failed');

  // Case 2: Exceeding budget while implement is active fails the active step and run instead of completing implement.
  const activeRun = orchStore.createRun({
    title: 'Budget exceeded mid-implement',
    sourceType: 'test',
    sourceRef: 'budget-2',
    flywheels: ['D'],
    capabilityTags: ['runtime'],
    riskLevel: 'low',
    budget: { maxCostUsd: 2.0 }
  });

  let activeSpentUsd = 0.5;
  let activeSwarmId;
  let activeReviewCalls = 0;

  const activeEngine = new OrchestrationEngine({
    store: orchStore,
    getSpentCostUsd: (r) => (r.id === activeRun.id ? activeSpentUsd : 0),
    startSwarmForRun: async (orchRun) => {
      activeSwarmId = createSwarmId('srun');
      swarmStore.createRun({
        id: activeSwarmId,
        goal: orchRun.title,
        orchestrationRunId: orchRun.id,
        status: 'running',
        strategy: 'pipeline',
        budget: { maxTeammates: 1, maxTurnsPerAgent: 5, maxDurationMs: 60_000 },
        qualityGate: [],
        createdAt: nowIso(),
        updatedAt: nowIso()
      });
    },
    getSwarmForOrchestrationRun: (orchId) =>
      swarmStore.listRuns({ limit: 50 }).find((r) => r.orchestrationRunId === orchId),
    getImplementQualityReport: () => GOOD_IMPLEMENT_REPORT,
    runReview: async () => {
      activeReviewCalls += 1;
      return GOOD_IMPLEMENT_REPORT;
    }
  });

  for (let i = 0; i < 8; i += 1) {
    await activeEngine.tick();
    const implement = orchStore.listSteps(activeRun.id).find((s) => s.stage === 'implement');
    if (implement?.status === 'running') break;
  }
  assert.equal(orchStore.listSteps(activeRun.id).find((s) => s.stage === 'implement')?.status, 'running');
  assert.ok(activeSwarmId);

  swarmStore.updateRunStatus(activeSwarmId, 'completed');
  activeSpentUsd = 2.5;
  await activeEngine.tick();

  assert.equal(orchStore.getRun(activeRun.id)?.status, 'failed');
  const failedImplement = orchStore.listSteps(activeRun.id).find((s) => s.stage === 'implement');
  assert.equal(failedImplement?.status, 'failed');
  assert.equal(failedImplement?.outputArtifact, 'orchestration budget exceeded: $2.5000 >= $2.0000');
  assert.equal(activeReviewCalls, 0);
  const activeFailedEvent = orchStore.listEvents(activeRun.id).find((e) => e.kind === 'run_failed');
  assert.deepEqual(JSON.parse(activeFailedEvent?.payloadJson ?? '{}'), {
    reason: 'orchestration budget exceeded: $2.5000 >= $2.0000'
  });

  // Case 3: Staying strictly under maxCostUsd advances all stages through completion.
  const underCapRun = orchStore.createRun({
    title: 'Budget under cap orchestration',
    sourceType: 'test',
    sourceRef: 'budget-3',
    flywheels: ['D'],
    capabilityTags: ['runtime'],
    riskLevel: 'low',
    budget: { maxCostUsd: 2.0 }
  });

  let underCapSwarmId;
  const underCapEngine = new OrchestrationEngine({
    store: orchStore,
    getSpentCostUsd: () => 1.99,
    runResearch: async (r) => `research:${r.id}`,
    startSwarmForRun: async (orchRun) => {
      underCapSwarmId = createSwarmId('srun');
      swarmStore.createRun({
        id: underCapSwarmId,
        goal: orchRun.title,
        orchestrationRunId: orchRun.id,
        status: 'running',
        strategy: 'pipeline',
        budget: { maxTeammates: 1, maxTurnsPerAgent: 5, maxDurationMs: 60_000 },
        qualityGate: [],
        createdAt: nowIso(),
        updatedAt: nowIso()
      });
    },
    getSwarmForOrchestrationRun: (orchId) =>
      swarmStore.listRuns({ limit: 50 }).find((r) => r.orchestrationRunId === orchId),
    getImplementQualityReport: () => GOOD_IMPLEMENT_REPORT,
    runReview: async () => GOOD_IMPLEMENT_REPORT,
    runTest: async () => GOOD_IMPLEMENT_REPORT
  });

  for (let i = 0; i < 8; i += 1) {
    await underCapEngine.tick();
    const implement = orchStore.listSteps(underCapRun.id).find((s) => s.stage === 'implement');
    if (implement?.status === 'running') break;
  }
  assert.ok(underCapSwarmId);
  swarmStore.updateRunStatus(underCapSwarmId, 'completed');

  for (let i = 0; i < 8; i += 1) {
    await underCapEngine.tick();
    if (orchStore.getRun(underCapRun.id)?.status === 'completed') break;
  }
  assert.equal(orchStore.getRun(underCapRun.id)?.status, 'completed');
  assert.ok(
    orchStore.listSteps(underCapRun.id).every((s) => s.status === 'completed'),
    'expected all orchestration steps to complete under budget'
  );

  sqlite.db.close();
});
