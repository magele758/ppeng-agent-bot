#!/usr/bin/env node
/**
 * Supervisor for raw-agent daemon.
 *
 * Starts the daemon as a child process, polls its /api/daemon/restart-request
 * endpoint, and restarts the child when:
 *   1. The daemon writes a restart_request (e.g. after a self-heal merge)
 *   2. The daemon crashes unexpectedly (non-zero exit / signal)
 *
 * A restart_request is acknowledged only after the restarted daemon is healthy:
 * the ACK marks the self-heal run completed.
 *
 * Usage:
 *   node scripts/supervisor.mjs
 *   # or: pnpm run start:supervised
 *
 * Environment vars forwarded to daemon unchanged. Loads `<repo>/.env` first
 * (does not override variables already set) so the health probe uses the same
 * port the daemon will bind. PM2 only signals this process; on SIGINT/SIGTERM
 * the child is signaled and this process waits for it to exit.
 *
 * Set SUPERVISOR_POLL_MS   to control restart-request poll interval (default 3000).
 * Set SUPERVISOR_MAX_RESTARTS to cap crash-loop restarts (default 20, 0 = unlimited).
 * Set SUPERVISOR_CRASH_RESET_MS to reset crash counter after stable run (default 300000 = 5 min).
 * Set SUPERVISOR_SHUTDOWN_GRACE_MS to how long to wait before SIGKILL (default 8000).
 * Set SUPERVISOR_ENV_FILE / SUPERVISOR_DAEMON_ENTRY to override the env file and
 * the child entry (tests only; not a product switch).
 */

import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { basename, dirname, join, resolve } from 'node:path';
import dotenv from 'dotenv';
import { daemonAuthHeaders, sanitizeScriptEnv } from './spawn-utils.mjs';

const selfPath = fileURLToPath(import.meta.url);
const repoRoot = join(dirname(selfPath), '..');

/** Loads the env file, then reads settings: the order matters. */
function loadConfig() {
  const envFile = process.env.SUPERVISOR_ENV_FILE
    ? resolve(process.env.SUPERVISOR_ENV_FILE)
    : join(repoRoot, '.env');
  dotenv.config({ path: envFile, quiet: true });

  const host = process.env.RAW_AGENT_DAEMON_HOST ?? '127.0.0.1';
  const port = Number(process.env.RAW_AGENT_DAEMON_PORT ?? 37070);
  return {
    daemonEntry: process.env.SUPERVISOR_DAEMON_ENTRY
      ? resolve(process.env.SUPERVISOR_DAEMON_ENTRY)
      : join(repoRoot, 'apps', 'daemon', 'dist', 'server.js'),
    baseUrl: `http://${host}:${port}`,
    pollMs: Number(process.env.SUPERVISOR_POLL_MS ?? 3000),
    maxRestarts: Number(process.env.SUPERVISOR_MAX_RESTARTS ?? 20),
    crashResetMs: Number(process.env.SUPERVISOR_CRASH_RESET_MS ?? 300_000),
    shutdownGraceMs: Number(process.env.SUPERVISOR_SHUTDOWN_GRACE_MS ?? 8_000)
  };
}

let config = null;
let crashCount = 0;
let lastCrashAt = 0;
let supervisorRunning = true;
let activeChild = null;
let shutdownRequested = false;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isAlive(child) {
  return child.exitCode === null && child.signalCode === null;
}

/** What the supervisor remembers about restart-requests across daemon generations. */
export function createRestartState() {
  return { restartedFor: null, ackPending: false, ackWarned: false, authWarned: false };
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
    if (!res.ok) return undefined;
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
    return res.ok;
  } catch {
    return false;
  }
}

export async function waitForHealth(baseUrl, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) {
        const d = await res.json();
        if (d?.ok) return true;
      }
    } catch {
      /* not ready yet */
    }
    await sleep(300);
  }
  return false;
}

function signalChild(child, signal) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill(signal);
  } catch (err) {
    console.error('[supervisor] failed to signal daemon:', err.message);
  }
}

/** SIGTERM, then SIGKILL after 2s; resolves once the child has exited. */
async function stopChild(child) {
  if (!isAlive(child)) return;
  const exited = new Promise((r) => child.once('exit', r));
  signalChild(child, 'SIGTERM');
  const timer = setTimeout(() => signalChild(child, 'SIGKILL'), 2000);
  await exited;
  clearTimeout(timer);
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

function shutdownSupervisor(signal) {
  if (shutdownRequested) {
    console.warn(`[supervisor] ${signal} during shutdown — forcing daemon exit`);
    signalChild(activeChild, 'SIGKILL');
    process.exit(1);
    return;
  }
  shutdownRequested = true;
  supervisorRunning = false;
  console.log(`[supervisor] ${signal} received, shutting down`);
  const child = activeChild;
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    process.exit(0);
    return;
  }
  const forwarded = signal === 'SIGINT' || signal === 'SIGTERM' ? signal : 'SIGTERM';
  signalChild(child, forwarded);
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    process.exit(0);
  };
  const timer = setTimeout(() => {
    console.warn('[supervisor] daemon still running after grace period, sending SIGKILL');
    signalChild(child, 'SIGKILL');
  }, config.shutdownGraceMs);
  child.once('exit', finish);
  if (child.exitCode !== null || child.signalCode !== null) finish();
}

async function runLoop() {
  const { baseUrl, pollMs, maxRestarts, crashResetMs } = config;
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

    const exitPromise = new Promise((resolve) => {
      child.once('exit', (code, signal) => {
        resolve({ code, signal });
      });
    });

    // Poll for restart_request while daemon is alive
    const pollLoop = watchChild(child, { baseUrl, pollMs, state }).catch(() => false);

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

  const { baseUrl, pollMs, maxRestarts } = config;
  console.log(`[supervisor] starting (poll=${pollMs}ms, maxRestarts=${maxRestarts || '∞'}, daemon=${baseUrl})`);
  runLoop().catch((err) => {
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
