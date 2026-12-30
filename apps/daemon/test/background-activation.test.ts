import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { envForEphemeralDaemon } from '../../../scripts/spawn-utils.mjs';
import { createTempDir, startLoopbackServer, waitUntil } from '../../../scripts/test/support/index.mjs';
import { acquireRuntimeProcessOwnership } from '../../../packages/core/dist/runtime/restart-recovery.js';
import { SqliteStateStore } from '../../../packages/core/dist/storage.js';
import {
  BackgroundTaskCoordinator,
  parseDeferBackgroundTasks,
  resolveBackgroundActivationFallbackMs
} from '../dist/background-activation.js';

test('the standby flag and fallback time use bounded environment overrides', () => {
  for (const value of ['1', 'TRUE', 'YeS']) {
    assert.equal(parseDeferBackgroundTasks({ RAW_AGENT_DEFER_BACKGROUND_TASKS: value }), true);
  }
  for (const value of [undefined, '', '0', 'false', 'enabled']) {
    assert.equal(parseDeferBackgroundTasks({ RAW_AGENT_DEFER_BACKGROUND_TASKS: value }), false);
  }
  for (const value of ['0', '125', '300000']) {
    assert.equal(resolveBackgroundActivationFallbackMs({ RAW_AGENT_DEFER_BACKGROUND_FALLBACK_MS: value }, 5000), Number(value));
  }
  for (const value of [undefined, '', ' ', '-1', '0.5', '300001', 'Infinity', 'invalid']) {
    assert.equal(resolveBackgroundActivationFallbackMs({ RAW_AGENT_DEFER_BACKGROUND_FALLBACK_MS: value }, 25000), 35000);
  }
  assert.equal(resolveBackgroundActivationFallbackMs({}, 5000), 30000);
});

test('immediate startup activates once without polling the standby lock', async t => {
  const activate = t.mock.fn();
  const coordinator = new BackgroundTaskCoordinator({
    defer: false,
    fallbackMs: 100,
    tryAcquireOwnership: () => assert.fail('immediate startup must not poll ownership'),
    onActivate: activate
  });
  t.after(() => coordinator.stop());
  assert.equal(coordinator.isDeferred(), false);
  await Promise.all([coordinator.startImmediate(), coordinator.startImmediate()]);
  assert.equal(coordinator.isActive(), true);
  assert.equal(await coordinator.requestActivation('ipc'), true);
  assert.equal(activate.mock.callCount(), 1);
});

test('concurrent activation requests share ownership retries and wait for activation [AC:daemon-blue-green-phase2a#AC-4]', {
  timeout: 5000
}, async t => {
  let attempts = 0;
  const startedActivation = Promise.withResolvers<void>();
  const finishActivation = Promise.withResolvers<void>();
  const activate = t.mock.fn(() => {
    startedActivation.resolve();
    return finishActivation.promise;
  });
  const coordinator = new BackgroundTaskCoordinator({
    defer: true,
    fallbackMs: 30_000,
    retryIntervalMs: 10,
    tryAcquireOwnership: () => ++attempts >= 3,
    onActivate: activate
  });
  t.after(() => {
    coordinator.stop();
    finishActivation.resolve();
  });
  coordinator.armStandby();
  assert.equal(coordinator.isDeferred(), true);
  assert.equal(coordinator.isActive(), false);
  assert.equal(attempts, 0);

  const ipc = coordinator.requestActivation('ipc');
  assert.strictEqual(coordinator.requestActivation('SIGUSR2'), ipc);
  await startedActivation.promise;
  assert.equal(attempts, 3);
  assert.equal(coordinator.isActive(), false);
  finishActivation.resolve();
  assert.equal(await ipc, true);
  assert.equal(coordinator.isActive(), true);
  assert.equal(await coordinator.requestActivation('ipc'), true);
  assert.equal(attempts, 3);
  assert.equal(activate.mock.callCount(), 1);
});

test('the fallback re-arms when ownership remains busy past its deadline [AC:daemon-blue-green-phase2a#AC-4]', {
  timeout: 5000
}, async t => {
  let ownershipAvailable = false;
  let timedOut = false;
  const activate = t.mock.fn();
  const coordinator = new BackgroundTaskCoordinator({
    defer: true,
    fallbackMs: 10,
    retryIntervalMs: 5,
    acquireTimeoutMs: 20,
    tryAcquireOwnership: () => ownershipAvailable,
    onActivate: activate,
    log: {
      info() {},
      warn() { timedOut = true; },
      error() {}
    }
  });
  t.after(() => coordinator.stop());
  coordinator.armStandby();
  // Keep the test alive while the coordinator's unref'd fallback timers run.
  await waitUntil(() => timedOut);
  assert.equal(coordinator.isActive(), false);
  assert.equal(activate.mock.callCount(), 0);

  ownershipAvailable = true;
  await waitUntil(() => coordinator.isActive());
  assert.equal(activate.mock.callCount(), 1);
});

test('explicit activation timeout schedules prompt fallback retry even when initial fallbackMs is long [AC:daemon-blue-green-phase2a#AC-4]', {
  timeout: 5000
}, async t => {
  let ownershipAvailable = false;
  const activate = t.mock.fn();
  const coordinator = new BackgroundTaskCoordinator({
    defer: true,
    fallbackMs: 60_000,
    retryIntervalMs: 10,
    acquireTimeoutMs: 25,
    tryAcquireOwnership: () => ownershipAvailable,
    onActivate: activate,
    log: { info() {}, warn() {}, error() {} }
  });
  t.after(() => coordinator.stop());
  coordinator.armStandby();
  assert.equal(await coordinator.requestActivation('ipc'), false);
  assert.equal(coordinator.isActive(), false);

  ownershipAvailable = true;
  await waitUntil(() => coordinator.isActive(), 2000);
  assert.equal(activate.mock.callCount(), 1);
});

test('stop cancels lock retries and fallback activation [AC:daemon-blue-green-phase2a#AC-4]', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let ownershipAvailable = false;
  const acquire = t.mock.fn(() => ownershipAvailable);
  const activate = t.mock.fn();
  const stop = t.mock.fn();
  const coordinator = new BackgroundTaskCoordinator({
    defer: true,
    fallbackMs: 100,
    retryIntervalMs: 10,
    acquireTimeoutMs: 50,
    tryAcquireOwnership: acquire,
    onActivate: activate,
    onStop: stop
  });
  t.after(() => coordinator.stop());
  coordinator.armStandby();
  const pending = coordinator.requestActivation('ipc');
  await setImmediate();
  const attempts = acquire.mock.callCount();
  assert.ok(attempts > 0);
  coordinator.stop();
  coordinator.stop();
  assert.equal(coordinator.isStopped(), true);
  assert.equal(await pending, false);
  assert.equal(stop.mock.callCount(), 1);

  ownershipAvailable = true;
  coordinator.armStandby();
  t.mock.timers.tick(1000);
  assert.equal(await coordinator.requestActivation('SIGUSR2'), false);
  assert.equal(coordinator.isActive(), false);
  assert.equal(acquire.mock.callCount(), attempts);
  assert.equal(activate.mock.callCount(), 0);
});

test('an in-flight startup cannot publish active status after stop', async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const coordinator = new BackgroundTaskCoordinator({
    defer: true,
    fallbackMs: 100,
    tryAcquireOwnership: () => true,
    onActivate: () => {
      started.resolve();
      return finish.promise;
    }
  });
  const activation = coordinator.requestActivation('ipc');
  await started.promise;
  coordinator.stop();
  finish.resolve();
  assert.equal(await activation, false);
  assert.equal(coordinator.isActive(), false);
});

async function startStandby(t: TestContext, repoRoot: string, stateDir: string) {
  const reservation = await startLoopbackServer(t, (_request, response) => response.end());
  await reservation.close();
  const daemon = fork(fileURLToPath(new URL('../dist/server.js', import.meta.url)), [], {
    cwd: repoRoot,
    execArgv: [],
    silent: true,
    env: envForEphemeralDaemon({
      PATH: process.env.PATH,
      RAW_AGENT_STATE_DIR: stateDir,
      RAW_AGENT_DAEMON_HOST: '127.0.0.1',
      RAW_AGENT_DAEMON_PORT: String(reservation.port),
      RAW_AGENT_MODEL_PROVIDER: 'heuristic',
      RAW_AGENT_E2E_ISOLATE: '1',
      RAW_AGENT_AGENTS_SKILLS: '0',
      RAW_AGENT_DEFER_BACKGROUND_TASKS: '1',
      RAW_AGENT_DEFER_BACKGROUND_FALLBACK_MS: '300000'
    })
  });
  let output = '';
  for (const stream of [daemon.stdout, daemon.stderr]) {
    stream?.on('data', data => { output = (output + data).slice(-8000); });
  }
  const closed = once(daemon, 'close');
  void closed.catch(() => {});
  t.after(async () => {
    if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill('SIGKILL');
    await closed;
  });

  async function readiness() {
    const response = await fetch(`${reservation.baseUrl}/api/readiness`, { signal: AbortSignal.timeout(1000) });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ready, true);
    return body;
  }
  async function waitForActivation(active: boolean) {
    try {
      await waitUntil(async () => (await readiness()).backgroundTasksActive === active, { timeoutMs: 7000 });
    } catch (error) {
      throw new Error(`Daemon did not report backgroundTasksActive=${active}\n${output}`, { cause: error });
    }
  }
  async function stop() {
    if (process.platform === 'win32') return;
    assert.equal(daemon.kill('SIGTERM'), true);
    assert.deepEqual(await closed, [0, null], output);
  }
  await waitForActivation(false);
  return { daemon, readiness, waitForActivation, stop };
}

test('IPC handover activates readiness and recovers sidechat only after acquiring ownership [AC:daemon-blue-green-phase2a#AC-4]', {
  timeout: 15000
}, async t => {
  const repoRoot = createTempDir(t, 'standby-daemon-ipc');
  const stateDir = join(repoRoot, 'state');
  const store = new SqliteStateStore(join(stateDir, 'runtime.sqlite'));
  t.after(() => store.db.close());
  const owner = acquireRuntimeProcessOwnership(store);
  assert.ok(owner);
  t.after(() => owner.release());
  const session = store.createSession({ mode: 'chat', agentId: 'general', title: 'Sidechat handover source' });
  const { thread } = store.sidechats.start('reader', {
    sessionId: session.id,
    agentId: session.agentId,
    messageId: 'source-message',
    question: 'What survives a handover?',
    requestId: 'sidechat-handover',
    anchor: { kind: 'message', quote: 'Sidechat source' }
  });
  store.sidechats.releaseWorker();
  const sidechat = () => store.sidechats.get('reader', [session.id], thread.id);

  const { daemon, readiness, stop } = await startStandby(t, repoRoot, stateDir);
  assert.equal(sidechat()?.status, 'generating');
  const acknowledgement = once(daemon, 'message', { signal: t.signal });
  void acknowledgement.catch(() => {});
  daemon.send({ type: 'supervisor:activate-background' });
  assert.equal((await readiness()).backgroundTasksActive, false);
  assert.equal(sidechat()?.status, 'generating');
  owner.release();

  const [message] = await acknowledgement;
  assert.deepEqual(message, { type: 'supervisor:background-activated', ok: true });
  assert.equal((await readiness()).backgroundTasksActive, true);
  assert.equal(sidechat()?.status, 'failed');
  assert.equal(sidechat()?.messages.at(-1)?.error, 'interrupted');
  await stop();
});

test('SIGUSR2 activates a standby daemon without an IPC request [AC:daemon-blue-green-phase2a#AC-4]', {
  timeout: 15000,
  skip: process.platform === 'win32'
}, async t => {
  const repoRoot = createTempDir(t, 'standby-daemon-signal');
  const { daemon, waitForActivation, stop } = await startStandby(t, repoRoot, join(repoRoot, 'state'));
  assert.equal(daemon.kill('SIGUSR2'), true);
  await waitForActivation(true);
  await stop();
});
