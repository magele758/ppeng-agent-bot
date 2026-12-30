#!/usr/bin/env node
/**
 * Supervisor for raw-agent daemon.
 *
 * Starts the daemon as a child process, polls its /api/daemon/restart-request
 * endpoint, and replaces/restarts the child when:
 *   1. The daemon writes a restart_request (e.g. after a self-heal merge)
 *   2. The supervisor receives SIGUSR2 (blue-green cutover)
 *   3. The daemon crashes unexpectedly (non-zero exit / signal)
 *
 * Default mode is blue-green (`SUPERVISOR_BLUE_GREEN` unset or truthy):
 * the supervisor owns the public daemon port via a loopback TCP proxy, boots
 * each daemon slot on a private loopback port, waits for readiness, atomically
 * switches traffic, drains the old slot, and activates background tasks on the
 * new slot only after the old slot has exited. Set `SUPERVISOR_BLUE_GREEN=0`
 * for legacy direct-spawn mode.
 *
 * A restart_request is acknowledged only after the replacement daemon is
 * healthy/ready: the ACK marks the self-heal run completed.
 *
 * Usage:
 *   node scripts/supervisor.mjs
 *   # or: pnpm run start:supervised
 *
 * Environment vars forwarded to daemon (sanitized). Loads `<repo>/.env` (or
 * `SUPERVISOR_ENV_FILE` / `DOTENV_CONFIG_PATH`) first without overriding
 * variables already set. PM2 only signals this process; on SIGINT/SIGTERM all
 * managed child processes are signaled and this process waits for them to exit.
 *
 * Set SUPERVISOR_POLL_MS           to control restart-request poll interval (default 3000).
 * Set SUPERVISOR_MAX_RESTARTS      to cap crash-loop restarts (default 20, 0 = unlimited).
 * Set SUPERVISOR_CRASH_RESET_MS    to reset crash counter after stable run (default 300000 = 5 min).
 * Set SUPERVISOR_SHUTDOWN_GRACE_MS to how long to wait before SIGKILL (default derived from daemon shutdown budget).
 * Set SUPERVISOR_READY_TIMEOUT_MS  to cap readiness wait before timeout/rollback (default 20000).
 * Set SUPERVISOR_BLUE_GREEN=0      to disable blue-green proxy mode and use legacy direct-spawn.
 * Set SUPERVISOR_SLOT_PORTS=p1,p2  to pin the two loopback slot ports (optional).
 * Set SUPERVISOR_ENV_FILE / SUPERVISOR_DAEMON_ENTRY to override the env file and
 * the child entry (tests only; not a product switch).
 */

import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { basename, dirname, join, resolve } from 'node:path';
import dotenv from 'dotenv';
import { daemonAuthHeaders, sanitizeScriptEnv } from './spawn-utils.mjs';
import {
  allocateLoopbackPort,
  createBlueGreenProxy,
  isBlueGreenEnabled,
  parseSlotPorts,
  resolveStopChildGraceMs
} from './lib/supervisor-proxy.mjs';

export { isBlueGreenEnabled, resolveStopChildGraceMs };

const selfPath = fileURLToPath(import.meta.url);
const repoRoot = join(dirname(selfPath), '..');
const BACKGROUND_ACTIVATION_TIMEOUT_MS = 6_000;

function parseEnvNumber(raw, fallback, { min = 0, max = Infinity, integer = false } = {}) {
  if (raw === undefined || raw === null) return fallback;
  const trimmed = String(raw).trim();
  if (!trimmed) return fallback;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < min || num > max) return fallback;
  if (integer && !Number.isInteger(num)) return fallback;
  return num;
}

function resolveEnvFilePath() {
  if (process.env.SUPERVISOR_ENV_FILE) return resolve(process.env.SUPERVISOR_ENV_FILE);
  if (process.env.DOTENV_CONFIG_PATH) return resolve(process.env.DOTENV_CONFIG_PATH);
  return join(repoRoot, '.env');
}

/** Loads the env file, then reads settings: the order matters. */
function loadConfig() {
  dotenv.config({ path: resolveEnvFilePath(), quiet: true });

  const host = process.env.RAW_AGENT_DAEMON_HOST?.trim() || '127.0.0.1';
  const port = parseEnvNumber(process.env.RAW_AGENT_DAEMON_PORT, 37070, { min: 0, max: 65535, integer: true });
  const daemonEntry = process.env.SUPERVISOR_DAEMON_ENTRY
    ? resolve(process.env.SUPERVISOR_DAEMON_ENTRY)
    : join(repoRoot, 'apps', 'daemon', 'dist', 'server.js');

  return {
    host,
    port,
    daemonEntry,
    baseUrl: `http://${host}:${port}`,
    pollMs: parseEnvNumber(process.env.SUPERVISOR_POLL_MS, 3000, { min: 1 }),
    maxRestarts: parseEnvNumber(process.env.SUPERVISOR_MAX_RESTARTS, 20, { min: 0, integer: true }),
    crashResetMs: parseEnvNumber(process.env.SUPERVISOR_CRASH_RESET_MS, 300_000, { min: 1 }),
    shutdownGraceMs: resolveStopChildGraceMs(process.env),
    readyTimeoutMs: parseEnvNumber(process.env.SUPERVISOR_READY_TIMEOUT_MS, 20_000, { min: 1 }),
    blueGreen: isBlueGreenEnabled(process.env),
    slotPorts: parseSlotPorts(process.env)
  };
}

let config = null;
let crashCount = 0;
let lastCrashAt = 0;
let supervisorRunning = true;
let activeChild = null;
let shutdownRequested = false;

// Blue-green runtime state
let proxy = null;
let activeSlot = null;
let candidateSlot = null;
let nextSlotIndex = 0;
const drainingSlots = new Set();
let drainingPromise = null;
let cutoverInFlight = null;
let pendingSigusr2 = false;
let blueGreenState = null;
let wakePollLoop = null;
const shutdownChildren = new Set();
const alreadySignaledChildren = new WeakSet();

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isAlive(child) {
  return Boolean(child) && child.exitCode === null && child.signalCode === null;
}

function sleepOrChildExit(ms, child, onRegisterWake = null) {
  if (ms <= 0 || (child && !isAlive(child))) return Promise.resolve();
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child && typeof child.removeListener === 'function') {
        child.removeListener('exit', finish);
      }
      if (onRegisterWake) onRegisterWake(null);
      resolvePromise();
    };
    const timer = setTimeout(finish, ms);
    if (onRegisterWake) onRegisterWake(finish);
    if (child && typeof child.once === 'function') {
      child.once('exit', finish);
      if (!isAlive(child)) finish();
    }
  });
}

async function drainResponseBody(res) {
  try {
    await res?.body?.cancel?.();
  } catch {
    /* ignore */
  }
}

/** What the supervisor remembers about restart-requests across daemon generations. */
export function createRestartState() {
  return {
    restartedFor: null,
    ackPending: false,
    ackWarned: false,
    authWarned: false,
    failedFor: null
  };
}

export function restartRequestKey(request) {
  return JSON.stringify([request.requestedAt ?? null, request.runId ?? null]);
}

/** The pending request, `null` when there is none, `undefined` when the daemon could not tell. */
export async function checkRestartRequest(baseUrl, state = createRestartState()) {
  try {
    const res = await fetch(`${baseUrl}/api/daemon/restart-request`, {
      headers: daemonAuthHeaders(),
      signal: AbortSignal.timeout(2000)
    });
    if ((res.status === 401 || res.status === 403) && !state.authWarned) {
      state.authWarned = true;
      console.warn(
        `[supervisor] restart-request check rejected (HTTP ${res.status}) — restart-requests are ignored until RAW_AGENT_AUTH_TOKEN matches the daemon's`
      );
    }
    if (!res.ok) {
      await drainResponseBody(res);
      return undefined;
    }
    state.authWarned = false;
    const data = await res.json();
    return data?.restartRequest ?? null;
  } catch {
    return undefined;
  }
}

export async function ackRestartRequest(baseUrl) {
  try {
    const res = await fetch(`${baseUrl}/api/daemon/restart-request/ack`, {
      method: 'POST',
      headers: daemonAuthHeaders(),
      signal: AbortSignal.timeout(2000)
    });
    await drainResponseBody(res);
    return res.ok;
  } catch {
    return false;
  }
}

export async function waitForHealth(baseUrl, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const remaining = deadline - Date.now();
      const res = await fetch(`${baseUrl}/api/health`, {
        signal: AbortSignal.timeout(Math.max(100, Math.min(2000, remaining)))
      });
      if (res.ok) {
        const d = await res.json();
        if (d?.ok) return true;
      } else {
        await drainResponseBody(res);
      }
    } catch {
      /* not ready yet */
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(300, remaining));
  }
  return false;
}

function parseReadinessOptions(options) {
  const opts = typeof options === 'number' ? { timeoutMs: options } : (options ?? {});
  return {
    timeoutMs: parseEnvNumber(opts.timeoutMs, 20_000, { min: 0 }),
    child: opts.child ?? null,
    pollIntervalMs: parseEnvNumber(opts.pollIntervalMs, 150, { min: 1 }),
    shouldAbort: typeof opts.shouldAbort === 'function' ? opts.shouldAbort : null
  };
}

function attachChildExitAbort(child) {
  if (!child || typeof child.once !== 'function') {
    return { controller: null, cleanup: () => {} };
  }
  const controller = new AbortController();
  const onChildExit = () => controller.abort();
  child.once('exit', onChildExit);
  if (!isAlive(child)) controller.abort();
  return {
    controller,
    cleanup: () => {
      child.removeListener?.('exit', onChildExit);
    }
  };
}

function buildProbeSignal(remaining, exitController) {
  const timeoutSig = AbortSignal.timeout(Math.max(100, Math.min(2000, remaining)));
  return exitController ? AbortSignal.any([exitController.signal, timeoutSig]) : timeoutSig;
}

async function probeHealthEndpoint(baseUrl, signal) {
  const res = await fetch(`${baseUrl}/api/health`, { signal });
  if (res.status === 200) {
    const body = await res.json().catch(() => null);
    return body?.ok === true;
  }
  await drainResponseBody(res);
  return false;
}

const READINESS_FALLBACK_STATUSES = new Set([401, 403, 404]);

async function probeReadinessEndpoint(baseUrl, signal) {
  const res = await fetch(`${baseUrl}/api/readiness`, { signal });
  if (res.status === 200) {
    const body = await res.json().catch(() => null);
    return body?.ready === true ? 'ready' : 'pending';
  }
  await drainResponseBody(res);
  return READINESS_FALLBACK_STATUSES.has(res.status) ? 'fallback' : 'pending';
}

async function runReadinessProbeStep(baseUrl, state, deadline, exitController, isAborted) {
  const remaining = deadline - Date.now();
  if (remaining <= 0 || isAborted()) return false;
  if (state.useHealthFallback) {
    return probeHealthEndpoint(baseUrl, buildProbeSignal(remaining, exitController));
  }
  const outcome = await probeReadinessEndpoint(baseUrl, buildProbeSignal(remaining, exitController));
  if (outcome === 'ready') return true;
  if (outcome !== 'fallback') return false;
  state.useHealthFallback = true;
  const fallbackRemaining = deadline - Date.now();
  if (fallbackRemaining <= 0 || isAborted()) return false;
  return probeHealthEndpoint(baseUrl, buildProbeSignal(fallbackRemaining, exitController));
}

/**
 * Polls GET /api/readiness (falling back to /api/health on 404/401/403 for
 * legacy fixtures without a public readiness endpoint) until ready, aborted,
 * child exit, or timeout.
 */
export async function waitForReadiness(baseUrl, options = {}) {
  const { timeoutMs, child, pollIntervalMs, shouldAbort } = parseReadinessOptions(options);
  const isAborted = () => (child && !isAlive(child)) || Boolean(shouldAbort?.());
  if (isAborted()) return false;

  const { controller: exitController, cleanup } = attachChildExitAbort(child);
  const deadline = Date.now() + timeoutMs;
  const probeState = { useHealthFallback: false };

  try {
    while (Date.now() < deadline && !isAborted()) {
      try {
        if (await runReadinessProbeStep(baseUrl, probeState, deadline, exitController, isAborted)) {
          return true;
        }
      } catch {
        /* not ready yet */
      }
      if (isAborted()) return false;
      const sleepRemaining = deadline - Date.now();
      if (sleepRemaining <= 0) return false;
      await sleepOrChildExit(Math.min(pollIntervalMs, sleepRemaining), child);
    }
    return false;
  } finally {
    cleanup();
  }
}

function signalChild(child, signal) {
  if (!child || !isAlive(child)) return;
  try {
    child.kill(signal);
  } catch (err) {
    console.error('[supervisor] failed to signal daemon:', err.message);
  }
}

/**
 * Sends `signal` (default SIGTERM) and escalates to SIGKILL after `graceMs`
 * (resolved via resolveStopChildGraceMs unless explicitly supplied).
 */
export async function stopChild(child, options = {}) {
  if (!child || !isAlive(child)) {
    return {
      exited: true,
      forced: false,
      code: child?.exitCode ?? null,
      signal: child?.signalCode ?? null
    };
  }

  const signal = options.signal ?? 'SIGTERM';
  const graceMs =
    typeof options.graceMs === 'number' && Number.isFinite(options.graceMs) && options.graceMs >= 0
      ? Math.trunc(options.graceMs)
      : resolveStopChildGraceMs(options.env ?? process.env, config?.shutdownGraceMs);

  let forced = false;
  let exitInfo = null;
  let resolveExit;
  const exited = new Promise((r) => {
    resolveExit = r;
  });

  const onExit = (code, exitSignal) => {
    exitInfo = { code: code ?? null, signal: exitSignal ?? null };
    resolveExit(exitInfo);
  };
  // Register BEFORE signaling so synchronous FakeChild emitters are never missed.
  child.once('exit', onExit);

  alreadySignaledChildren.add(child);
  signalChild(child, signal);

  if (!isAlive(child)) {
    child.removeListener?.('exit', onExit);
    const info = exitInfo ?? { code: child.exitCode ?? null, signal: child.signalCode ?? null };
    return { exited: true, forced: false, code: info.code, signal: info.signal };
  }

  const timer = setTimeout(() => {
    if (!isAlive(child)) return;
    forced = true;
    console.warn(`[supervisor] daemon still running after grace period (${graceMs}ms), sending SIGKILL`);
    signalChild(child, 'SIGKILL');
  }, graceMs);
  timer.unref?.();

  try {
    const info = await exited;
    return { exited: true, forced, code: info.code, signal: info.signal };
  } finally {
    clearTimeout(timer);
  }
}

async function acknowledgeRestart(child, baseUrl, state) {
  // Another process may be the one answering on the port.
  if (!isAlive(child)) return;
  if (await ackRestartRequest(baseUrl)) {
    state.ackPending = false;
    console.log('[supervisor] restarted daemon is healthy — restart-request acknowledged');
  } else if (!state.ackWarned) {
    state.ackWarned = true;
    console.warn('[supervisor] restart-request ACK failed — retrying the ACK on later polls, not restarting again');
  }
}

/**
 * Waits for the child to be healthy, then polls restart-requests until it exits.
 * Resolves true when the child was stopped to serve a new restart-request.
 */
export async function watchChild(child, { baseUrl, pollMs, state, healthTimeoutMs }) {
  if (!(await waitForHealth(baseUrl, healthTimeoutMs))) {
    console.warn('[supervisor] daemon did not become healthy within timeout');
    if (state.ackPending) {
      console.warn(
        '[supervisor] restart-request is NOT acknowledged: the restarted daemon is not healthy. It is left pending for manual follow-up'
      );
    }
    return false;
  }
  console.log('[supervisor] daemon healthy, polling for restart-requests');

  while (supervisorRunning) {
    await sleep(pollMs);
    // A signal death (OOM, SIGKILL) sets signalCode and leaves exitCode null.
    if (!isAlive(child)) break;

    const request = await checkRestartRequest(baseUrl, state);
    if (request === null) state.ackPending = false;
    if (!request) continue;

    const key = restartRequestKey(request);
    if (key === state.restartedFor) {
      // Already restarted for this one: only the ACK is missing.
      await acknowledgeRestart(child, baseUrl, state);
      continue;
    }

    console.log('[supervisor] restart-request detected — restarting daemon, ACK follows once it is healthy');
    state.restartedFor = key;
    state.ackPending = true;
    state.ackWarned = false;
    await stopChild(child);
    return true;
  }
  return false;
}

function nextSlotLabel() {
  const label = nextSlotIndex % 2 === 0 ? 'A' : 'B';
  nextSlotIndex += 1;
  return label;
}

async function allocateSlotPort() {
  const excluded = new Set();
  if (Number.isInteger(config.port) && config.port > 0) excluded.add(config.port);
  const proxyAddr = proxy?.address?.();
  if (proxyAddr && typeof proxyAddr === 'object' && Number.isInteger(proxyAddr.port)) {
    excluded.add(proxyAddr.port);
  }
  if (activeSlot?.port) excluded.add(activeSlot.port);
  if (candidateSlot?.port) excluded.add(candidateSlot.port);
  for (const slot of drainingSlots) {
    if (slot.port) excluded.add(slot.port);
  }

  if (Array.isArray(config.slotPorts)) {
    for (const port of config.slotPorts) {
      if (!excluded.has(port)) return port;
    }
  }
  return allocateLoopbackPort(excluded);
}

function spawnSlot({ port, deferBackgroundTasks }) {
  const label = nextSlotLabel();
  const { daemonEntry } = config;
  console.log(
    `[supervisor] starting daemon: ${daemonEntry} (slot=${label}, port=${port}, deferBackground=${deferBackgroundTasks ? 1 : 0})`
  );
  const child = spawn(process.execPath, [daemonEntry], {
    cwd: repoRoot,
    // Strip injection vectors before forwarding env to the daemon (Tier 0
    // sandbox parity — see scripts/spawn-utils.mjs and AGENTS.md).
    env: sanitizeScriptEnv({
      ...process.env,
      RAW_AGENT_DAEMON_HOST: '127.0.0.1',
      RAW_AGENT_DAEMON_PORT: String(port),
      RAW_AGENT_DEFER_BACKGROUND_TASKS: deferBackgroundTasks ? '1' : '0'
    }),
    stdio: ['inherit', 'inherit', 'inherit', 'ipc']
  });

  const slot = {
    label,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    child,
    stopping: false,
    exited: false,
    backgroundActivated: !deferBackgroundTasks,
    backgroundActivationPromise: null,
    exitPromise: null
  };

  slot.exitPromise = new Promise((resolvePromise) => {
    let resolved = false;
    const done = (code, signal) => {
      if (resolved) return;
      resolved = true;
      slot.exited = true;
      resolvePromise({ code: code ?? null, signal: signal ?? null });
    };
    child.once('exit', done);
    child.once('error', (err) => {
      console.error(`[supervisor] daemon spawn error (slot=${label}):`, err.message);
      done(1, null);
    });
  });

  return slot;
}

function isSlotAlive(slot) {
  return Boolean(slot) && !slot.exited && isAlive(slot.child);
}

async function activateSlotBackground(slot) {
  if (!slot || slot.backgroundActivated || !isAlive(slot.child)) return false;
  if (slot.backgroundActivationPromise) return slot.backgroundActivationPromise;

  const run = async () => {
    const child = slot.child;
    if (!isAlive(child) || slot.backgroundActivated) return false;

    const sendSigusr2Fallback = (reason) => {
      if (!isAlive(child) || slot.backgroundActivated) return false;
      console.warn(
        `[supervisor] ${reason}; sending SIGUSR2 fallback to activate background tasks on slot ${slot.label} (pid=${child.pid})`
      );
      signalChild(child, 'SIGUSR2');
      slot.backgroundActivated = true;
      return true;
    };

    if (!child.connected || typeof child.send !== 'function') {
      return sendSigusr2Fallback('IPC channel unavailable');
    }

    return new Promise((resolvePromise) => {
      let settled = false;
      let sendSucceeded = false;

      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.removeListener('message', onMessage);
        child.removeListener('exit', onExit);
        child.removeListener('disconnect', onDisconnect);
        resolvePromise(result);
      };

      const onMessage = (msg) => {
        if (!msg || typeof msg !== 'object' || msg.type !== 'supervisor:background-activated') return;
        if (msg.ok === true) {
          slot.backgroundActivated = true;
          console.log(`[supervisor] activated background tasks on slot ${slot.label} (pid=${child.pid})`);
          finish(true);
          return;
        }
        console.warn(
          `[supervisor] slot ${slot.label} (pid=${child.pid}) deferred IPC background activation (ok=false); keeping standby fallback armed`
        );
        finish(false);
      };

      const onExit = () => {
        finish(false);
      };

      const onDisconnect = () => {
        if (!sendSucceeded) {
          finish(sendSigusr2Fallback('IPC disconnected before activation message was sent'));
        } else {
          finish(false);
        }
      };

      const timer = setTimeout(() => {
        // IPC send succeeded and timed out without a reply (e.g. legacy fixture
        // without IPC/SIGUSR2 handler): do NOT send SIGUSR2, as its default
        // POSIX action kills processes without a handler.
        finish(false);
      }, BACKGROUND_ACTIVATION_TIMEOUT_MS);
      timer.unref?.();

      child.on('message', onMessage);
      child.once('exit', onExit);
      child.once('disconnect', onDisconnect);

      try {
        child.send({ type: 'supervisor:activate-background' }, (err) => {
          if (err) {
            if (!settled) {
              finish(sendSigusr2Fallback(`IPC send failed (${err.message})`));
            }
            return;
          }
          sendSucceeded = true;
        });
      } catch (err) {
        finish(sendSigusr2Fallback(`IPC send threw (${err?.message ?? String(err)})`));
      }
    });
  };

  slot.backgroundActivationPromise = run().finally(() => {
    slot.backgroundActivationPromise = null;
  });
  return slot.backgroundActivationPromise;
}

function startDrainingSlot(oldSlot) {
  if (!oldSlot || !isAlive(oldSlot.child)) {
    if (supervisorRunning && drainingSlots.size === 0 && activeSlot && isAlive(activeSlot.child)) {
      void activateSlotBackground(activeSlot);
    }
    return;
  }

  oldSlot.stopping = true;
  drainingSlots.add(oldSlot);

  const p = (async () => {
    try {
      // Allow any loopback TCP SYN dispatched to oldSlot right before the
      // atomic target swap to finish connect/accept before SIGTERM closes its
      // listening socket. oldSlot is already tracked in drainingSlots so a
      // supervisor shutdown during this settle window still stops it cleanly.
      await sleep(30);
      if (!supervisorRunning) return;
      const res = await stopChild(oldSlot.child, { graceMs: config.shutdownGraceMs });
      console.log(
        `[supervisor] old slot ${oldSlot.label} (pid=${oldSlot.child.pid}) exited (code=${res.code ?? res.signal}, forced=${res.forced})`
      );
    } finally {
      drainingSlots.delete(oldSlot);
      if (drainingPromise === p) drainingPromise = null;
      if (supervisorRunning && drainingSlots.size === 0 && activeSlot && isAlive(activeSlot.child)) {
        void activateSlotBackground(activeSlot);
      }
    }
  })();

  drainingPromise = p;
}

function triggerCutover({ trigger, requestKey = null }) {
  if (!supervisorRunning) return Promise.resolve(false);
  if (cutoverInFlight) {
    if (trigger === 'SIGUSR2') {
      pendingSigusr2 = true;
    }
    return cutoverInFlight;
  }

  const run = (async () => {
    // Guarantee <= 2 instances ever coexist on SQLite.
    while (drainingPromise) {
      await drainingPromise;
      if (!supervisorRunning) return false;
    }

    if (!supervisorRunning) return false;
    if (!activeSlot || !isAlive(activeSlot.child)) {
      if (trigger === 'SIGUSR2') {
        console.warn('[supervisor] SIGUSR2 ignored — no active slot ready for cutover');
      }
      return false;
    }

    const port = await allocateSlotPort();
    if (!supervisorRunning) return false;

    const candidate = spawnSlot({ port, deferBackgroundTasks: true });
    candidateSlot = candidate;

    const ready = await waitForReadiness(candidate.baseUrl, {
      timeoutMs: config.readyTimeoutMs,
      child: candidate.child,
      shouldAbort: () => !supervisorRunning || candidate.exited
    });

    if (!supervisorRunning) {
      // Shutdown owns all live children (including candidateSlot).
      return false;
    }

    if (!ready || !isSlotAlive(candidate)) {
      console.warn(
        `[supervisor] candidate slot ${candidate.label} (port=${candidate.port}) failed readiness — rolling back, keeping slot ${activeSlot?.label ?? 'none'} active`
      );
      if (isSlotAlive(candidate)) {
        candidate.stopping = true;
        try {
          await stopChild(candidate.child, { graceMs: Math.min(config.shutdownGraceMs, 3000) });
        } finally {
          if (candidateSlot === candidate) candidateSlot = null;
        }
      } else if (candidateSlot === candidate) {
        candidateSlot = null;
      }
      if (trigger === 'restart-request' && requestKey && blueGreenState) {
        blueGreenState.failedFor = requestKey;
      }
      return false;
    }

    // Atomic cutover: switch proxy target to the ready candidate.
    const oldSlot = activeSlot;
    activeSlot = candidate;
    if (candidateSlot === candidate) candidateSlot = null;
    wakePollLoop?.();

    console.log(
      `[supervisor] switched traffic to slot ${candidate.label} (127.0.0.1:${candidate.port}, pid=${candidate.child.pid})`
    );

    if (trigger === 'restart-request' && requestKey && blueGreenState) {
      blueGreenState.restartedFor = requestKey;
      blueGreenState.ackPending = true;
      blueGreenState.ackWarned = false;
      blueGreenState.failedFor = null;
    }

    crashCount = 0;

    startDrainingSlot(oldSlot);
    return true;
  })();

  let tracked = null;
  tracked = run.finally(() => {
    if (cutoverInFlight === tracked) cutoverInFlight = null;
    if (pendingSigusr2 && supervisorRunning) {
      pendingSigusr2 = false;
      void triggerCutover({ trigger: 'SIGUSR2' }).catch((err) => {
        console.error('[supervisor] follow-up SIGUSR2 cutover failed:', err?.message ?? String(err));
      });
    }
  });
  cutoverInFlight = tracked;
  return tracked;
}

async function bootSlot({ deferBackgroundTasks, state }) {
  const port = await allocateSlotPort();
  if (!supervisorRunning) return null;

  const slot = spawnSlot({ port, deferBackgroundTasks });
  candidateSlot = slot;
  let warnedTimeout = false;

  while (supervisorRunning && isSlotAlive(slot)) {
    const ready = await waitForReadiness(slot.baseUrl, {
      timeoutMs: config.readyTimeoutMs,
      child: slot.child,
      shouldAbort: () => !supervisorRunning || slot.exited
    });
    if (!supervisorRunning) return null;
    if (ready && isSlotAlive(slot)) {
      activeSlot = slot;
      if (candidateSlot === slot) candidateSlot = null;
      if (!deferBackgroundTasks) {
        slot.backgroundActivated = true;
      } else if (drainingSlots.size === 0) {
        void activateSlotBackground(slot);
      }
      console.log('[supervisor] daemon healthy, polling for restart-requests');
      return { slot, crashed: false };
    }
    if (!isSlotAlive(slot)) break;
    if (!warnedTimeout) {
      warnedTimeout = true;
      console.warn('[supervisor] daemon did not become healthy within timeout');
      if (state.ackPending) {
        console.warn(
          '[supervisor] restart-request is NOT acknowledged: the restarted daemon is not healthy. It is left pending for manual follow-up'
        );
      }
    }
  }

  if (!supervisorRunning) return null;

  if (candidateSlot === slot) candidateSlot = null;
  const { code, signal } = await slot.exitPromise;
  return { slot: null, crashed: true, code, signal };
}

async function recordCrashAndBackoff(code, signal) {
  const { maxRestarts, crashResetMs } = config;
  const now = Date.now();
  if (maxRestarts > 0 && lastCrashAt > 0 && now - lastCrashAt > crashResetMs) {
    crashCount = 0;
  }
  lastCrashAt = now;
  crashCount += 1;
  console.warn(
    `[supervisor] daemon crashed (code=${code ?? signal}), restart #${crashCount}/${maxRestarts || '∞'}`
  );
  if (maxRestarts > 0 && crashCount >= maxRestarts) return;
  await sleep(Math.min(1000 * crashCount, 10_000));
}

function isCrashBudgetExhausted() {
  const { maxRestarts, crashResetMs } = config;
  if (maxRestarts <= 0) return false;
  if (lastCrashAt > 0 && Date.now() - lastCrashAt > crashResetMs) {
    crashCount = 0;
  }
  if (crashCount < maxRestarts) return false;
  console.error(
    `[supervisor] crash-loop protection: reached ${crashCount} restarts within ${crashResetMs}ms. Giving up.`
  );
  process.exitCode = 1;
  return true;
}

async function handleUnexpectedSlotExit(slot) {
  if (cutoverInFlight) {
    await cutoverInFlight;
    return;
  }
  if (activeSlot !== slot || slot.stopping) return;
  const { code, signal } = await slot.exitPromise;
  if (!supervisorRunning) return;
  if (activeSlot === slot) activeSlot = null;
  await recordCrashAndBackoff(code, signal);
}

async function pollActiveSlotForRestart(slot, state) {
  const request = await checkRestartRequest(slot.baseUrl, state);
  if (!supervisorRunning || cutoverInFlight || activeSlot !== slot || !isSlotAlive(slot)) return;

  if (request === null) {
    state.ackPending = false;
    state.failedFor = null;
    return;
  }
  if (!request) return;

  const key = restartRequestKey(request);
  if (state.failedFor && key !== state.failedFor) state.failedFor = null;
  if (key === state.restartedFor) {
    // Already switched for this request: only the ACK is missing.
    await acknowledgeRestart(slot.child, slot.baseUrl, state);
    return;
  }
  if (key === state.failedFor) return;

  console.log(
    '[supervisor] restart-request detected — starting blue-green cutover, ACK follows once candidate is healthy'
  );
  await triggerCutover({ trigger: 'restart-request', requestKey: key });
}

async function startBlueGreenProxy() {
  const { host, port, pollMs, maxRestarts } = config;
  proxy = createBlueGreenProxy({
    host,
    port,
    getTarget: () =>
      isSlotAlive(activeSlot) ? { host: '127.0.0.1', port: activeSlot.port } : null,
    onProxyError: (err, ctx) => {
      console.warn(
        `[supervisor] proxy error (${ctx?.phase ?? ctx?.method ?? '?'} ${ctx?.url ?? '?'}):`,
        err?.message ?? String(err)
      );
    }
  });
  await proxy.listen();
  const boundAddr = proxy.address();
  if (boundAddr && typeof boundAddr === 'object' && boundAddr.port && config.port === 0) {
    config.port = boundAddr.port;
    config.baseUrl = `http://${host}:${boundAddr.port}`;
  }
  console.log(
    `[supervisor] starting (poll=${pollMs}ms, maxRestarts=${maxRestarts || '∞'}, mode=blue-green, daemon=${config.baseUrl})`
  );
}

async function stepBlueGreenCycle(state) {
  if (cutoverInFlight) {
    await cutoverInFlight;
    return true;
  }
  if (!activeSlot) {
    if (isCrashBudgetExhausted()) return false;
    const booted = await bootSlot({ deferBackgroundTasks: drainingSlots.size > 0, state });
    if (supervisorRunning && booted?.crashed) {
      await recordCrashAndBackoff(booted.code, booted.signal);
    }
    return true;
  }

  const slot = activeSlot;
  if (!isSlotAlive(slot)) {
    await handleUnexpectedSlotExit(slot);
    return true;
  }

  await sleepOrChildExit(config.pollMs, slot.child, (fn) => {
    wakePollLoop = fn;
  });
  if (!supervisorRunning) return false;
  if (cutoverInFlight) {
    await cutoverInFlight;
    return true;
  }
  if (activeSlot !== slot) return true;
  if (!isSlotAlive(slot)) {
    await handleUnexpectedSlotExit(slot);
    return true;
  }
  await pollActiveSlotForRestart(slot, state);
  return true;
}

async function runBlueGreenLoop() {
  const state = createRestartState();
  blueGreenState = state;
  await startBlueGreenProxy();

  try {
    while (supervisorRunning) {
      const keepRunning = await stepBlueGreenCycle(state);
      if (!keepRunning) return;
    }
  } finally {
    if (!shutdownRequested && proxy) {
      await Promise.resolve(proxy.close(0)).catch(() => {});
    }
  }
}

function spawnDaemon() {
  const { daemonEntry } = config;
  console.log(`[supervisor] starting daemon: ${daemonEntry}`);
  const child = spawn(process.execPath, [daemonEntry], {
    cwd: repoRoot,
    // Strip injection vectors before forwarding env to the daemon (Tier 0
    // sandbox parity — see scripts/spawn-utils.mjs and AGENTS.md).
    env: sanitizeScriptEnv(),
    stdio: 'inherit'
  });
  activeChild = child;
  child.on('error', (err) => {
    console.error('[supervisor] daemon spawn error:', err.message);
  });
  child.on('exit', () => {
    if (activeChild === child) activeChild = null;
  });
  return child;
}

function collectLiveChildren() {
  const children = new Set();
  const addChild = (child) => {
    if (child && isAlive(child)) children.add(child);
  };
  const addSlot = (slot) => {
    if (isSlotAlive(slot)) children.add(slot.child);
  };
  addChild(activeChild);
  addSlot(activeSlot);
  addSlot(candidateSlot);
  for (const slot of drainingSlots) {
    addSlot(slot);
  }
  for (const child of shutdownChildren) {
    addChild(child);
  }
  return [...children];
}

function exitAfterClosingProxy() {
  if (!proxy) {
    process.exit(0);
    return;
  }
  let exited = false;
  const done = () => {
    if (exited) return;
    exited = true;
    clearTimeout(safetyTimer);
    process.exit(0);
  };
  const safetyTimer = setTimeout(done, 500);
  safetyTimer.unref?.();
  Promise.resolve(proxy.close(0)).catch(() => {}).finally(done);
}

function shutdownSupervisor(signal) {
  if (shutdownRequested) {
    console.warn(`[supervisor] ${signal} during shutdown — forcing daemon exit`);
    for (const child of collectLiveChildren()) {
      signalChild(child, 'SIGKILL');
    }
    process.exit(1);
    return;
  }
  shutdownRequested = true;
  supervisorRunning = false;
  console.log(`[supervisor] ${signal} received, shutting down`);

  if (proxy) {
    void Promise.resolve(proxy.close(config.shutdownGraceMs)).catch(() => {});
  }

  const liveChildren = collectLiveChildren();
  for (const child of liveChildren) {
    shutdownChildren.add(child);
  }
  if (liveChildren.length === 0) {
    exitAfterClosingProxy();
    return;
  }

  const forwarded = signal === 'SIGINT' || signal === 'SIGTERM' ? signal : 'SIGTERM';
  const remaining = new Set(liveChildren);
  let finished = false;
  let timer = null;

  const finish = () => {
    if (finished) return;
    finished = true;
    if (timer) clearTimeout(timer);
    exitAfterClosingProxy();
  };

  for (const child of liveChildren) {
    child.once('exit', () => {
      remaining.delete(child);
      if (remaining.size === 0) finish();
    });
  }

  for (const child of liveChildren) {
    // Avoid sending a second SIGTERM to a slot already gracefully draining,
    // because the daemon treats a second SIGTERM during shutdown as a forced exit(1).
    if (alreadySignaledChildren.has(child)) continue;
    alreadySignaledChildren.add(child);
    signalChild(child, forwarded);
  }

  for (const child of liveChildren) {
    if (!isAlive(child)) remaining.delete(child);
  }
  if (remaining.size === 0) {
    finish();
    return;
  }

  timer = setTimeout(() => {
    const survivors = [...remaining].filter((c) => isAlive(c));
    if (survivors.length === 0) {
      finish();
      return;
    }
    console.warn('[supervisor] daemon still running after grace period, sending SIGKILL');
    for (const child of survivors) {
      signalChild(child, 'SIGKILL');
    }
  }, config.shutdownGraceMs);
}

async function runLegacyLoop() {
  const { baseUrl, pollMs, maxRestarts, crashResetMs, readyTimeoutMs } = config;
  console.log(
    `[supervisor] starting (poll=${pollMs}ms, maxRestarts=${maxRestarts || '∞'}, mode=legacy, daemon=${baseUrl})`
  );
  const state = createRestartState();
  while (supervisorRunning) {
    const now = Date.now();
    if (maxRestarts > 0 && now - lastCrashAt > crashResetMs) {
      crashCount = 0;
    }
    if (maxRestarts > 0 && crashCount >= maxRestarts) {
      console.error(
        `[supervisor] crash-loop protection: reached ${crashCount} restarts within ${crashResetMs}ms. Giving up.`
      );
      process.exitCode = 1;
      return;
    }

    const child = spawnDaemon();

    const exitPromise = new Promise((resolvePromise) => {
      child.once('exit', (code, signal) => {
        resolvePromise({ code, signal });
      });
    });

    // Poll for restart_request while daemon is alive
    const pollLoop = watchChild(child, {
      baseUrl,
      pollMs,
      state,
      healthTimeoutMs: readyTimeoutMs
    }).catch(() => false);

    const { code, signal } = await exitPromise;
    const stoppedForRequest = await pollLoop;
    const exitedByRequest = stoppedForRequest || child.exitCode !== null;

    if (!supervisorRunning) break;

    if (exitedByRequest) {
      console.log(`[supervisor] daemon exited cleanly (code=${code ?? signal}), restarting for new cycle`);
    } else {
      lastCrashAt = Date.now();
      crashCount += 1;
      console.warn(
        `[supervisor] daemon crashed (code=${code ?? signal}), restart #${crashCount}/${maxRestarts || '∞'}`
      );
      await sleep(Math.min(1000 * crashCount, 10_000));
    }
  }
}

function main() {
  config = loadConfig();
  process.on('SIGINT', () => { shutdownSupervisor('SIGINT'); });
  process.on('SIGTERM', () => { shutdownSupervisor('SIGTERM'); });
  process.on('SIGUSR2', () => {
    if (!supervisorRunning) return;
    if (!config.blueGreen) {
      console.log('[supervisor] SIGUSR2 ignored in legacy mode');
      return;
    }
    console.log('[supervisor] SIGUSR2 received — triggering blue-green cutover');
    void triggerCutover({ trigger: 'SIGUSR2' }).catch((err) => {
      console.error('[supervisor] SIGUSR2 cutover failed:', err?.message ?? String(err));
    });
  });

  const runner = config.blueGreen ? runBlueGreenLoop() : runLegacyLoop();
  runner.catch((err) => {
    console.error('[supervisor] fatal:', err);
    process.exit(1);
  });
}

function isThisFile(path) {
  try {
    return realpathSync(path) === realpathSync(selfPath);
  } catch {
    return false;
  }
}

const PM2_CONTAINER_BASENAMES = new Set([
  'ProcessContainer.js',
  'ProcessContainerBun.js',
  'ProcessContainerFork.js',
  'ProcessContainerForkBun.js'
]);

/**
 * PM2 fork and cluster modes import this file from ProcessContainer*.js and
 * leave argv[1] pointing there. pm_exec_path alone is not enough: every
 * descendant of the PM2 service inherits it, including test runs that import
 * this module.
 */
export function isSupervisorEntry(argv1 = process.argv[1], pmExecPath = process.env.pm_exec_path) {
  if (!argv1) return false;
  if (isThisFile(argv1)) return true;
  return PM2_CONTAINER_BASENAMES.has(basename(argv1)) && isThisFile(pmExecPath);
}

if (isSupervisorEntry()) main();
