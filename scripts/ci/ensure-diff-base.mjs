// Ensure Quick gate has its comparison base commit available after a shallow checkout.
// Single-commit pushes and merge-commit PRs already carry the base locally (zero network).
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { sanitizeScriptEnv } from '../spawn-utils.mjs';

const ZERO_SHA_RE = /^0+$/;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  if (ms > 0) Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function defaultRunGit(cwd, args) {
  return spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: sanitizeScriptEnv(),
  });
}

export function resolveRequestedBase(env = process.env) {
  const event = env.GITHUB_EVENT_NAME;
  const candidate = event === 'push'
    ? env.CI_PUSH_BEFORE
    : event === 'pull_request'
      ? env.CI_PR_BASE_SHA
      : env.CI_PR_BASE_SHA || env.CI_PUSH_BEFORE;
  const trimmed = String(candidate ?? '').trim();
  if (!trimmed || ZERO_SHA_RE.test(trimmed)) return null;
  return trimmed;
}

function hasLocalCommit(cwd, ref, runGit) {
  const res = runGit(cwd, ['cat-file', '-e', `${ref}^{commit}`]);
  return res.status === 0;
}

function fetchShallowBase(cwd, base, runGit, maxAttempts, retryDelayMs) {
  let lastError = 'git fetch failed';
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const res = runGit(cwd, ['fetch', '--no-tags', '--depth=1', 'origin', base]);
    if (res.status === 0 && hasLocalCommit(cwd, base, runGit)) {
      return { status: 'fetched', base, attempts: attempt };
    }
    lastError = String(res.stderr || res.error?.message || `exit ${res.status}`).trim();
    if (attempt < maxAttempts) sleepSync(retryDelayMs * attempt);
  }
  throw new Error(`Failed to fetch comparison base ${base} after ${maxAttempts} attempts: ${lastError}`);
}

export function ensureDiffBase({
  cwd = process.cwd(),
  env = process.env,
  runGit = defaultRunGit,
  maxAttempts = 3,
  retryDelayMs = 2000,
} = {}) {
  const base = resolveRequestedBase(env);
  if (!base) return { status: 'skipped', base: null, attempts: 0 };
  if (hasLocalCommit(cwd, base, runGit)) {
    return { status: 'present', base, attempts: 0 };
  }
  return fetchShallowBase(cwd, base, runGit, maxAttempts, retryDelayMs);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const outcome = ensureDiffBase();
  console.log(`[ensure-diff-base] ${outcome.status}${outcome.base ? ` ${outcome.base}` : ''} (attempts=${outcome.attempts})`);
}
