#!/usr/bin/env node
// Point core.hooksPath at the versioned .githooks directory.
// Never treats .git as a directory and never writes a hooks directory.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HOOKS = ['.githooks/pre-commit', '.githooks/pre-push'];
const GIT_ENV_KEYS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY'];

function scrubGitEnv(env) {
  const next = { ...env };
  for (const key of GIT_ENV_KEYS) delete next[key];
  return next;
}

function gitText(cwd, args, env) {
  const result = spawnSync('git', args, { cwd, env: scrubGitEnv(env), encoding: 'utf8' });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function isCi(env) {
  return env.CI === 'true' || env.CI === '1' || env.GITHUB_ACTIONS === 'true';
}

function insideWorkTree(cwd, env) {
  const result = gitText(cwd, ['rev-parse', '--is-inside-work-tree'], env);
  return result.status === 0 && result.stdout.trim() === 'true';
}

function currentHooksPath(cwd, env) {
  const result = gitText(cwd, ['config', '--get', 'core.hooksPath'], env);
  if (result.status !== 0) return '';
  return result.stdout.trim();
}

function firstMissingHook(cwd) {
  for (const rel of HOOKS) {
    if (!existsSync(join(cwd, rel))) return rel;
  }
  return '';
}

function foreignHooksNote(current) {
  return [
    `[hooks] core.hooksPath is "${current}", leaving it unchanged.`,
    '[hooks] To switch to the versioned hooks, run: git config core.hooksPath .githooks',
  ].join('\n');
}

function chmodHookScripts(cwd) {
  for (const rel of HOOKS) chmodSync(join(cwd, rel), 0o755);
}

function isForeignHooksPath(current) {
  return Boolean(current) && current !== '.githooks';
}

/**
 * Idempotent, worktree-safe installer.
 * Exit 1 only when a versioned hook script is missing. Every other skip is 0.
 */
export function installHooks(options = {}) {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const log = options.log ?? console.log;
  const error = options.error ?? console.error;
  if (isCi(env)) {
    log('[hooks] skip install in CI');
    return 0;
  }
  if (!insideWorkTree(cwd, env)) return 0;
  const missing = firstMissingHook(cwd);
  if (missing) {
    error(`[hooks] missing ${missing}`);
    return 1;
  }
  const current = currentHooksPath(cwd, env);
  if (isForeignHooksPath(current)) {
    log(foreignHooksNote(current));
    return 0;
  }
  const set = gitText(cwd, ['config', '--local', 'core.hooksPath', '.githooks'], env);
  if (set.status !== 0) {
    error(`[hooks] git config failed: ${set.stderr.trim()}`);
    return 0;
  }
  chmodHookScripts(cwd);
  log('[hooks] core.hooksPath=.githooks');
  return 0;
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return pathToFileURL(entry).href === import.meta.url;
  }
}

if (isDirectRun()) process.exit(installHooks());
