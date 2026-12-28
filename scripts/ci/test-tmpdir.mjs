// Short /tmp/ppeng-t-<pid> isolator. POSIX root is /tmp (realpath ~26 bytes) so
// macOS unix-socket sun_path stays under 104. Also a --import child hook.
import { mkdirSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const TEST_TMP_PREFIX = 'ppeng-t-';
export const TEST_TMP_ENV_KEY = 'PPENG_TEST_TMP';

const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 20 };

const ENTRY_RE = /^ppeng-t-(\d+)$/;

function baseDirOf(opts) {
  if (opts.baseDir) return opts.baseDir;
  return process.platform === 'win32' ? os.tmpdir() : '/tmp';
}

function pidIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

export function sweepStaleTestTmpDirs(opts = {}) {
  const baseDir = baseDirOf(opts);
  const selfPid = opts.selfPid ?? process.pid;
  const isPidAlive = opts.isPidAlive ?? pidIsAlive;
  const removed = [];
  let names;
  try {
    names = readdirSync(baseDir);
  } catch {
    return removed;
  }
  for (const name of names) {
    const match = ENTRY_RE.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid === selfPid) continue;
    let alive = true;
    try {
      alive = isPidAlive(pid);
    } catch {
      alive = true;
    }
    if (alive) continue;
    const full = path.join(baseDir, name);
    try {
      rmSync(full, RM_OPTS);
      removed.push(full);
    } catch {
      /* best-effort: skip entries we cannot remove */
    }
  }
  return removed;
}

function bindCleanup(dir, registerSignals) {
  let done = false;
  let onSigint;
  let onSigterm;
  let onSighup;
  const cleanup = () => {
    if (done) return;
    done = true;
    process.off('exit', cleanup);
    if (onSigint) process.off('SIGINT', onSigint);
    if (onSigterm) process.off('SIGTERM', onSigterm);
    if (onSighup) process.off('SIGHUP', onSighup);
    try {
      rmSync(dir, RM_OPTS);
    } catch {
      /* exit handlers must not throw; force removal is already idempotent */
    }
  };
  process.once('exit', cleanup);
  if (registerSignals !== false) {
    const stop = (code) => {
      cleanup();
      process.exit(code);
    };
    onSigint = () => stop(130);
    onSigterm = () => stop(143);
    onSighup = () => stop(129);
    process.once('SIGINT', onSigint);
    process.once('SIGTERM', onSigterm);
    process.once('SIGHUP', onSighup);
  }
  return cleanup;
}

export function attachIsolatedTmp(env = { ...process.env }, opts = {}) {
  const baseDir = baseDirOf(opts);
  const pid = opts.pid ?? process.pid;
  try {
    sweepStaleTestTmpDirs({ baseDir, selfPid: pid, isPidAlive: opts.isPidAlive });
  } catch {
    /* stale sweep must not block the current run */
  }
  const raw = path.join(baseDir, `${TEST_TMP_PREFIX}${pid}`);
  rmSync(raw, RM_OPTS);
  mkdirSync(raw, { recursive: true });
  const dir = realpathSync(raw);
  env.TMPDIR = dir;
  env.TMP = dir;
  env.TEMP = dir;
  env[TEST_TMP_ENV_KEY] = dir;
  // Avoid walking host ~/.agents trees (thousands of entries) during automated tests.
  // Tests covering ~/.agents scanning override RAW_AGENT_AGENTS_SKILLS_DIR and unset this key.
  if (env.RAW_AGENT_AGENTS_SKILLS === undefined) env.RAW_AGENT_AGENTS_SKILLS = '0';
  return { dir, env, cleanup: bindCleanup(dir, opts.registerSignals) };
}

// Child test processes only. A parent that already set PPENG_TEST_TMP owns the
// directory; never delete it, and do not install SIGINT (Ctrl-C must stay default).
if (process.env.NODE_TEST_CONTEXT === 'child-v8' && !process.env[TEST_TMP_ENV_KEY]) {
  attachIsolatedTmp(process.env, { registerSignals: false });
}
