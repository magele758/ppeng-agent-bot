import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { INTERVIEW_BOT_CONTROL_KEY } from '../dist/bots/bot-facade.js';
import { resolveEffectiveConfig } from '../dist/config/effective-config.js';
import { FactoryService } from '../dist/factory/service.js';
import { createModelAdapterFromEnvOrHeuristic } from '../dist/model/provider-catalog.js';
import { OrchestrationEngine } from '../dist/orchestrator/engine.js';
import { DaydreamHost } from '../dist/runtime/daydream-host.js';
import { RawAgentRuntime } from '../dist/runtime.js';
import { SelfHealScheduler } from '../dist/self-heal/self-heal-scheduler.js';
import { SwarmExecutor } from '../dist/swarm/executor.js';
import { TeamDagExecutor } from '../dist/teams/executor.js';

const noModules = { profile: 'standard', source: 'default', enabledModules: [], activeModules: [] };
const labModules = ['multi-agent', 'factory', 'eval-and-extend', 'domains', 'device', 'self-heal'];

function setEnv(t, key, value) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

function runtimeOptions(t) {
  setEnv(t, 'RAW_AGENT_PROFILE', undefined);
  setEnv(t, 'RAW_AGENT_SELF_HEAL_AUTO_START', undefined);
  const repoRoot = createTempDir(t, 'edition-profile');
  return { repoRoot, stateDir: join(repoRoot, 'state'), modelAdapter: createModelAdapterFromEnvOrHeuristic({}) };
}

function tables(store, pattern) {
  return store.db.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table' AND name GLOB ? ORDER BY name`)
    .all(pattern).map(({ name }) => name);
}

function monitorExperimentalTicks(t) {
  return {
    factory: t.mock.method(FactoryService.prototype, 'tick', async () => {}).mock,
    swarm: t.mock.method(SwarmExecutor.prototype, 'tick', async () => {}).mock,
    team: t.mock.method(TeamDagExecutor.prototype, 'tick', async () => {}).mock,
    orchestration: t.mock.method(OrchestrationEngine.prototype, 'tick', async () => {}).mock,
    selfHeal: t.mock.method(SelfHealScheduler.prototype, 'processRuns', async () => {}).mock
  };
}

function assertTicks(ticks, expected) {
  assert.deepEqual(Object.fromEntries(Object.entries(ticks).map(([name, mock]) => [name, mock.callCount()])), expected);
}

test('standard skips idle experimental schedulers and keeps Daydream cold at bootstrap [AC:edition-profile-standard-lab#AC-1]', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-01T04:00:00Z') });
  const ticks = monitorExperimentalTicks(t);
  const daydream = t.mock.method(DaydreamHost.prototype, 'tick', async () => {}).mock;
  const runtime = new RawAgentRuntime(runtimeOptions(t));
  try {
    assert.deepEqual(tables(runtime.store, 'factory_*'), []);
    assert.deepEqual(tables(runtime.store, '*daydream*'), []);
    assert.deepEqual(runtime.getEditionProfile(), noModules);
    const interviewId = runtime.store.getDaemonControl(INTERVIEW_BOT_CONTROL_KEY);
    assert.ok(interviewId);
    assert.deepEqual(runtime.store.listBots({ includeHidden: true }).map(({ id }) => id), [interviewId]);

    await runtime.runScheduler();
    assert.equal(daydream.callCount(), 0);
    assert.deepEqual(tables(runtime.store, '*daydream*'), []);

    // Runtime bootstrap seeds the built-in interview Bot. Exercise the zero-Bot case explicitly.
    runtime.store.db.exec('DELETE FROM bots');
    assert.deepEqual(runtime.store.listBots({ includeHidden: true }), []);
    await runtime.runScheduler();
    assertTicks(ticks, { factory: 0, swarm: 0, team: 0, orchestration: 0, selfHeal: 0 });
    assert.equal(daydream.callCount(), 0);
    assert.deepEqual(tables(runtime.store, 'factory_*'), []);
    assert.deepEqual(tables(runtime.store, '*daydream*'), []);

    runtime.createBot({ name: 'Daily review' });
    await runtime.runScheduler();
    assert.equal(daydream.callCount(), 1);
    assert.ok(tables(runtime.store, '*daydream*').includes('bot_daydream_runs'));
    assert.deepEqual(tables(runtime.store, 'factory_*'), []);
  } finally {
    await runtime.destroy();
  }
});

test('Daydream wakes once the built-in interview Bot has due work [AC:edition-profile-standard-lab#AC-1]', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-01T04:00:00Z') });
  const daydream = t.mock.method(DaydreamHost.prototype, 'tick', async () => {}).mock;
  const runtime = new RawAgentRuntime(runtimeOptions(t));
  try {
    await runtime.runScheduler();
    assert.equal(daydream.callCount(), 0);

    t.mock.timers.tick(86_400_000);
    await runtime.runScheduler();
    assert.equal(daydream.callCount(), 1);
    assert.ok(tables(runtime.store, '*daydream*').includes('bot_daydream_runs'));
  } finally {
    await runtime.destroy();
  }
});

test('standard still dispatches experiments with persisted work or explicit self-heal auto-start [AC:edition-profile-standard-lab#AC-1]', async (t) => {
  const ticks = monitorExperimentalTicks(t);
  const runtime = new RawAgentRuntime(runtimeOptions(t));
  try {
    const { store } = runtime;
    const timestamp = new Date().toISOString();
    store.swarm().createRun({
      id: 'existing-swarm', goal: 'Finish work', status: 'running', strategy: 'pipeline',
      budget: { maxTeammates: 1, maxTurnsPerAgent: 1, maxDurationMs: 60_000 }, qualityGate: [],
      createdAt: timestamp, updatedAt: timestamp
    });
    await runtime.runScheduler();
    assertTicks(ticks, { factory: 0, swarm: 1, team: 0, orchestration: 0, selfHeal: 0 });

    store.swarm().updateRunStatus('existing-swarm', 'completed');
    store.teams().upsert({
      id: 'existing-plan', objective: 'Finish team work', status: 'running', tasks: [], edges: [], gates: [],
      workspaceSyncMode: 'directory-copy', createdAt: timestamp, updatedAt: timestamp
    });
    const orchestration = store.orchestrator().createRun({ title: 'Finish orchestration' });
    store.orchestrator().updateRunStatus(orchestration.id, 'running');
    const selfHeal = runtime.startSelfHealRun();

    await runtime.runScheduler();
    assertTicks(ticks, { factory: 0, swarm: 1, team: 1, orchestration: 1, selfHeal: 1 });

    store.teams().updateStatus('existing-plan', 'completed');
    store.orchestrator().updateRunStatus(orchestration.id, 'completed');
    runtime.stopSelfHealRun(selfHeal.id);
    await runtime.runScheduler();
    assertTicks(ticks, { factory: 0, swarm: 1, team: 1, orchestration: 1, selfHeal: 1 });

    process.env.RAW_AGENT_SELF_HEAL_AUTO_START = '1';
    await runtime.runScheduler();
    assertTicks(ticks, { factory: 0, swarm: 1, team: 1, orchestration: 1, selfHeal: 2 });
  } finally {
    await runtime.destroy();
  }
});

test('standard skips idle orchestration, starts pending work, and advances running work [AC:edition-profile-standard-lab#AC-1]', async (t) => {
  const tick = t.mock.method(OrchestrationEngine.prototype, 'tick').mock;
  const runtime = new RawAgentRuntime(runtimeOptions(t));
  try {
    assert.deepEqual(runtime.getEditionProfile(), noModules);
    const orchestrator = runtime.store.orchestrator();
    await runtime.runScheduler();
    assert.equal(tick.callCount(), 0);

    const run = orchestrator.createRun({ title: 'Finish orchestration' });
    assert.equal(run.status, 'pending');

    await runtime.runScheduler();
    assert.equal(orchestrator.getRun(run.id)?.status, 'running');
    assert.equal(orchestrator.listSteps(run.id).find(({ stage }) => stage === 'classify')?.status, 'completed');

    await runtime.runScheduler();
    assert.equal(orchestrator.listSteps(run.id).find(({ stage }) => stage === 'research')?.status, 'completed');
  } finally {
    await runtime.destroy();
  }
});

async function assertHotActivation(t, patch, expected) {
  const ticks = monitorExperimentalTicks(t);
  const options = runtimeOptions(t);
  let runtime = new RawAgentRuntime(options);
  try {
    await runtime.runScheduler();
    assert.deepEqual(tables(runtime.store, 'factory_*'), []);
    assert.deepEqual(runtime.setEditionProfile(patch), expected);
    assert.deepEqual(resolveEffectiveConfig({ env: {}, store: runtime.store }).edition, expected);

    await runtime.runScheduler();
    assert.ok(tables(runtime.store, 'factory_*').includes('factory_tasks'));
    const otherTicks = Number(expected.profile === 'lab');
    assertTicks(ticks, { factory: 1, swarm: otherTicks, team: otherTicks, orchestration: otherTicks, selfHeal: otherTicks });
    assert.ok(runtime.factory instanceof FactoryService);
    assert.equal(runtime.factory, runtime.factory);
    assert.deepEqual(runtime.store.getDaemonControl('edition_profile'), {
      profile: expected.profile, enabledModules: expected.enabledModules
    });

    await runtime.destroy();
    runtime = new RawAgentRuntime(options);
    assert.deepEqual(runtime.getEditionProfile(), expected);
    assert.deepEqual(resolveEffectiveConfig({ env: {}, store: runtime.store }).edition, expected);
    await runtime.runScheduler();
    assert.equal(ticks.factory.callCount(), 2);

    runtime.setEditionProfile({ profile: 'standard', enabledModules: [] });
    await runtime.runScheduler();
    assert.equal(ticks.factory.callCount(), 3, 'keep ticking an initialized Factory to finish existing work');
  } finally {
    if (runtime.store.db.isOpen) await runtime.destroy();
  }
}

test('switching to Lab enables experimental schedulers immediately and survives restart [AC:edition-profile-standard-lab#AC-4]', (t) => {
  return assertHotActivation(t, { profile: 'lab' }, {
    profile: 'lab', source: 'kv', enabledModules: [], activeModules: labModules
  });
});

test('enabling only Factory takes effect immediately and survives restart [AC:edition-profile-standard-lab#AC-4]', (t) => {
  const enabledModules = ['factory'];
  return assertHotActivation(t, { enabledModules }, {
    profile: 'standard', source: 'kv', enabledModules, activeModules: enabledModules
  });
});

test('patching modules preserves the bootstrapped edition [AC:edition-profile-standard-lab#AC-4]', async (t) => {
  const options = runtimeOptions(t);
  process.env.RAW_AGENT_PROFILE = 'lab';
  const runtime = new RawAgentRuntime(options);
  try {
    assert.deepEqual(runtime.getEditionProfile(), {
      profile: 'lab', source: 'env', enabledModules: [], activeModules: labModules
    });
    assert.deepEqual(runtime.setEditionProfile({ enabledModules: ['factory'] }), {
      profile: 'lab', source: 'kv', enabledModules: ['factory'], activeModules: labModules
    });
    assert.deepEqual(runtime.store.getDaemonControl('edition_profile'), {
      profile: 'lab', enabledModules: ['factory']
    });
  } finally {
    await runtime.destroy();
  }
});

test('the runtime Factory status tool can initialize Factory before a scheduler tick [AC:edition-profile-standard-lab#AC-4]', async (t) => {
  const runtime = new RawAgentRuntime(runtimeOptions(t));
  try {
    runtime.setEditionProfile({ enabledModules: ['factory'] });
    const session = runtime.createChatSession({ title: 'Factory status' });
    const tool = runtime.tools.find(({ name }) => name === 'factory_status');
    assert.ok(tool);
    assert.deepEqual(tables(runtime.store, 'factory_*'), []);

    const result = await tool.execute({ session }, {});

    assert.equal(result.ok, true, result.content);
    assert.deepEqual(JSON.parse(result.content), { machines: [], tasks: [] });
    assert.ok(tables(runtime.store, 'factory_*').includes('factory_tasks'));
  } finally {
    await runtime.destroy();
  }
});

test('Factory initialization can retry after its first transaction rolls back', async (t) => {
  const runtime = new RawAgentRuntime(runtimeOptions(t));
  try {
    const { store } = runtime;
    assert.deepEqual(tables(store, 'factory_*'), []);
    const rollback = new Error('Abort first Factory operation');
    assert.throws(() => store.transaction(() => {
      assert.ok(runtime.factory instanceof FactoryService);
      assert.ok(tables(store, 'factory_*').includes('factory_tasks'));
      throw rollback;
    }), (error) => error === rollback);
    assert.deepEqual(tables(store, 'factory_*'), []);

    const session = runtime.createChatSession({ title: 'Retry Factory status' });
    const tool = runtime.tools.find(({ name }) => name === 'factory_status');
    assert.ok(tool);
    const result = await tool.execute({ session }, {});
    assert.equal(result.ok, true, result.content);
    assert.deepEqual(JSON.parse(result.content), { machines: [], tasks: [] });
    assert.ok(tables(store, 'factory_*').includes('factory_tasks'));
  } finally {
    await runtime.destroy();
  }
});
