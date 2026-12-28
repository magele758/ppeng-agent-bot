// Repeat changed fast unit tests before merge. One green run hides order and cleanup flakes.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { sanitizeScriptEnv } from '../spawn-utils.mjs';
import { baseRevision, git } from './base-revision.mjs';
import { KNOWN_SLOW_MS } from './lpt-shard.mjs';
import { attachIsolatedTmp } from './test-tmpdir.mjs';

const MAX_FAST_UNIT_WEIGHT_MS = 8_000;
const UNIT_TEST_RE = /^(?:(?:packages\/[^/]+\/test|apps\/daemon\/test|apps\/web-console\/(?:lib|components|styles)|scripts\/test)\/.+\.test\.(?:js|ts|mjs)|packages\/agent-loop\/(?:src|test)\/.+\.test\.ts|scripts\/prd\/[^/]+\.test\.mjs)$/;
const EXCLUDE_MARKERS = [
  'verification.test.',
  'e2e',
  'playwright',
  'soak',
  'live-',
  'benchmark',
  'real-process',
  'multiprocess',
  'scripts/test/helpers/',
  'formal',
  'integration',
  'mutation-schemata',
  'pnpm-dev-start',
];

function normalizeRel(relPath) {
  return String(relPath ?? '').replaceAll('\\', '/').replace(/^\.\//, '');
}

/** Fast unit-test path check. Existence is applied by discovery so deleted files are skipped. */
export function isEligibleUnitTestFile(relPath) {
  const rel = normalizeRel(relPath);
  if (EXCLUDE_MARKERS.some((marker) => rel.includes(marker))) return false;
  if ((KNOWN_SLOW_MS[rel] ?? 0) >= MAX_FAST_UNIT_WEIGHT_MS) return false;
  return UNIT_TEST_RE.test(rel);
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function guardLimits(opts) {
  // Explicit --files is the local deflake engine: a multi-minute budget is allowed.
  // Discovery mode (quick-gate / pre-push) keeps the 60s cap.
  const explicit = opts.files != null;
  return {
    repeats: clampInt(opts.repeats ?? 3, 3, 1, 20),
    maxFiles: clampInt(opts.maxFiles ?? 8, 8, 1, 20),
    budgetMs: clampInt(opts.budgetMs ?? 20_000, 20_000, 1000, explicit ? 3_600_000 : 60_000),
  };
}

function splitLines(text) {
  return String(text ?? '').replace(/\r/g, '').split('\n').map((line) => line.trimEnd()).filter(Boolean);
}

function unquoteGitPath(name) {
  if (name.startsWith('"') && name.endsWith('"')) {
    try { return JSON.parse(name); } catch { return name.slice(1, -1); }
  }
  return name;
}

function porcelainPaths(text) {
  const paths = [];
  for (const raw of String(text ?? '').replace(/\r/g, '').split('\n')) {
    if (raw.length < 4) continue;
    const xy = raw.slice(0, 2);
    if (xy[0] === 'D' || xy[1] === 'D') continue;
    if (xy !== '??' && !/[MARCU]/.test(xy)) continue;
    let name = raw.slice(3);
    if (/[RC]/.test(xy)) {
      const cut = name.lastIndexOf(' -> ');
      if (cut !== -1) name = name.slice(cut + 4);
    }
    name = normalizeRel(unquoteGitPath(name));
    if (name) paths.push(name);
  }
  return paths;
}

function existingRel(root, relPath) {
  const rel = normalizeRel(relPath);
  if (!rel || path.isAbsolute(relPath)) return null;
  const abs = path.join(root, ...rel.split('/'));
  return existsSync(abs) ? rel : null;
}

/**
 * Committed ACMR names since base, plus untracked and modified working-tree files.
 * Deleted paths are omitted. Result is eligible, on disk, and sorted.
 */
export function discoverChangedUnitTests(root, opts = {}) {
  const env = opts.env ?? process.env;
  let base = Object.hasOwn(opts, 'base') ? opts.base : undefined;
  if (base === undefined) {
    try { base = baseRevision(root, env); } catch { base = null; }
  }
  const names = new Set();
  if (base) {
    try {
      for (const line of splitLines(git(root, ['diff', '--name-only', '--diff-filter=ACMR', '--end-of-options', String(base)]))) {
        names.add(normalizeRel(unquoteGitPath(line)));
      }
    } catch { /* Missing base or not a repository: working tree still counts. */ }
  }
  try {
    for (const line of porcelainPaths(git(root, ['status', '--porcelain', '--untracked-files=all']))) names.add(line);
  } catch { /* Fixture roots without Git have no changed files. */ }
  const found = [];
  for (const rel of names) {
    if (!isEligibleUnitTestFile(rel)) continue;
    const existing = existingRel(root, rel);
    if (existing) found.push(existing);
  }
  found.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return found;
}

function resolveToRun(root, file) {
  if (path.isAbsolute(file)) return existsSync(file) ? file : null;
  const rel = existingRel(root, file);
  return rel ? path.join(root, ...rel.split('/')) : null;
}

function tail(text, lines = 40) {
  const body = String(text ?? '').trimEnd();
  if (!body) return '';
  return body.split('\n').slice(-lines).join('\n');
}

function agentLoopVitestRel(rel) {
  if (!rel.endsWith('.test.ts')) return false;
  if (rel.startsWith('../') || rel.includes('/../')) return false;
  return rel.startsWith('src/') || rel.startsWith('test/');
}

/** Matches packages/agent-loop/vitest.config.ts include: src and test *.test.ts. */
export function agentLoopVitestTarget(root, file) {
  const pkgRoot = path.join(root, 'packages', 'agent-loop');
  const rel = normalizeRel(path.relative(pkgRoot, file));
  if (!agentLoopVitestRel(rel)) return null;
  const pkgJson = path.join(pkgRoot, 'package.json');
  if (!existsSync(pkgJson)) return null;
  const require = createRequire(pkgJson);
  const cli = path.join(path.dirname(require.resolve('vitest/package.json')), 'vitest.mjs');
  return { cwd: pkgRoot, args: [cli, 'run', rel] };
}

function defaultSpawnTest(root, file, timeoutMs) {
  // Nest under a fresh directory. attachIsolatedTmp removes ppeng-t-<pid> on entry;
  // reusing this process's own tmp would delete the caller's fixtures.
  const nest = mkdtempSync(path.join(os.tmpdir(), 'ppeng-flake-'));
  const { env, cleanup } = attachIsolatedTmp(sanitizeScriptEnv(), { registerSignals: false, baseDir: nest });
  // A parent `node --test` sets NODE_TEST_CONTEXT. Leaving it set makes the
  // child report to that runner and exit 0 even when the repeated test fails.
  for (const key of Object.keys(env)) {
    if (key.startsWith('NODE_TEST_') || key === 'NODE_CHANNEL_FD') delete env[key];
  }
  const vitest = agentLoopVitestTarget(root, file);
  const spawnCwd = vitest ? vitest.cwd : root;
  const spawnArgs = vitest ? vitest.args : ['--experimental-strip-types', '--test', file];
  try {
    return spawnSync(process.execPath, spawnArgs, {
      cwd: spawnCwd,
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
    });
  } finally {
    cleanup();
    rmSync(nest, { recursive: true, force: true });
  }
}

function runFailed(result) {
  if (!result || result.error) return true;
  return result.status !== 0;
}

function reportFailure(file, run, repeats, result) {
  const status = result?.error?.code === 'ETIMEDOUT' ? 'timeout' : String(result?.status ?? result?.error?.message ?? 'error');
  console.error(`[flake-guard] FAIL ${file} run ${run}/${repeats} (${status})`);
  const out = tail(result?.stdout);
  const err = tail(result?.stderr);
  if (out) console.error(out);
  if (err) console.error(err);
}

function missingExplicitFiles(root, files) {
  const missing = [];
  const listed = Array.isArray(files) ? files : [files];
  for (const file of listed) {
    if (typeof file !== 'string' || !file || !resolveToRun(root, file)) missing.push(file);
  }
  return missing;
}

function explicitFileFailure(root, opts, limits) {
  if (opts.files == null) return null;
  const listed = Array.isArray(opts.files) ? opts.files : [opts.files];
  if (opts.emptyFilesArg || listed.length === 0) {
    console.error('[flake-guard] --files requires at least one existing test path');
    return {
      ok: false,
      skipped: false,
      missingFiles: ['<empty --files>'],
      files: [],
      runs: 0,
      ...limits,
      budgetExceeded: false,
      stats: [],
    };
  }
  const missingFiles = missingExplicitFiles(root, listed);
  if (missingFiles.length === 0) return null;
  console.error(`[flake-guard] missing explicit file(s): ${missingFiles.join(', ')}`);
  return {
    ok: false,
    skipped: false,
    missingFiles,
    files: [],
    runs: 0,
    ...limits,
    budgetExceeded: false,
    stats: [],
  };
}

function selectEntries(root, opts, maxFiles) {
  const explicit = opts.files != null;
  const listed = explicit ? [...opts.files] : discoverChangedUnitTests(root, { base: opts.base, env: opts.env });
  const entries = [];
  for (const file of listed) {
    if (typeof file !== 'string' || !file) continue;
    if (!explicit && !isEligibleUnitTestFile(file)) continue;
    const abs = resolveToRun(root, file);
    if (!abs) continue;
    entries.push({ file: explicit ? file : normalizeRel(file), abs });
  }
  if (entries.length > maxFiles) {
    console.warn(`[flake-guard] capping to first ${maxFiles} of ${entries.length} changed unit test files`);
  }
  return entries.slice(0, maxFiles);
}

function unfinished(stats, repeats) {
  return stats.some((stat) => stat.passed + stat.failed < repeats);
}

function useBudgetFit(opts, explicit) {
  if (opts.fitToBudget === true) return true;
  if (opts.fitToBudget === false) return false;
  return !explicit;
}

function dropUnstarted(entries, stats, files, keep) {
  if (keep >= entries.length) return false;
  const dropped = entries.length - keep;
  entries.length = keep;
  stats.length = keep;
  files.length = keep;
  console.warn(`[flake-guard] budget fit: kept ${keep} fully repeated file(s); dropped ${dropped} that could not finish every repeat`);
  return true;
}

function repeatSeriesFits(stat, run, limits, elapsed) {
  const done = stat.passed + stat.failed;
  if (done <= 0 || stat.wallMs <= 0) return true;
  const perRun = stat.wallMs / done;
  return elapsed + perRun * (limits.repeats - run) <= limits.budgetMs;
}

/**
 * Re-run changed unit tests. A non-zero exit or a per-run timeout fails closed.
 * An exhausted budget that leaves any selected file short of its repeats fails
 * closed too, unless the caller passes allowPartialBudget (CLI: --allow-partial-budget).
 * Explicit files keep going after the first failure and record per-file stats.
 */
export function runFlakeGuard(opts = {}) {
  const root = opts.root ?? process.cwd();
  const explicit = opts.files != null;
  const limits = guardLimits(opts);
  const now = opts.now ?? Date.now;
  const spawnTest = opts.spawnTest ?? defaultSpawnTest;
  const blocked = explicitFileFailure(root, opts, limits);
  if (blocked) return blocked;
  const entries = selectEntries(root, opts, limits.maxFiles);
  const files = entries.map((entry) => entry.file);
  if (!entries.length) {
    console.log('[flake-guard] no changed unit test files; skipping');
    return { ok: true, skipped: true, files: [], runs: 0, ...limits, budgetExceeded: false, stats: [] };
  }
  const startedAt = now();
  let runs = 0;
  let completedFiles = 0;
  let failedFile;
  let failedRun;
  const stats = entries.map((entry) => ({ file: entry.file, passed: 0, failed: 0, firstFailRate: 0, wallMs: 0 }));
  const continueAll = explicit && opts.failFast !== true;
  const fitToBudget = useBudgetFit(opts, explicit);
  const finish = (budgetExceeded) => {
    const incomplete = unfinished(stats, limits.repeats);
    const ok = failedFile == null && (!incomplete || opts.allowPartialBudget === true);
    if (explicit) {
      for (const stat of stats) {
        console.log(`[flake-guard] stat ${stat.file} passed=${stat.passed} failed=${stat.failed} firstFailRate=${stat.firstFailRate} wallMs=${stat.wallMs}`);
      }
    }
    if (budgetExceeded && incomplete && !opts.allowPartialBudget) {
      console.error('[flake-guard] FAIL budget exhausted before every selected file finished all repeats');
    } else if (ok && !incomplete) {
      console.log(`[flake-guard] ok files=${files.length} runs=${runs}`);
    }
    return {
      ok,
      skipped: false,
      files,
      runs,
      ...limits,
      budgetExceeded,
      failedFile,
      failedRun,
      stats,
      incomplete,
    };
  };
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const stat = stats[index];
    for (let run = 1; run <= limits.repeats; run += 1) {
      const elapsed = now() - startedAt;
      if (elapsed >= limits.budgetMs && completedFiles >= 1) {
        if (fitToBudget && run === 1) {
          dropUnstarted(entries, stats, files, index);
          return finish(false);
        }
        console.warn(`[flake-guard] budget ${limits.budgetMs}ms exhausted after ${completedFiles} full pass(es); stopping`);
        return finish(true);
      }
      const wallStart = now();
      const result = spawnTest(root, entry.abs, limits.budgetMs);
      stat.wallMs += Math.max(0, now() - wallStart);
      runs += 1;
      if (runFailed(result)) {
        stat.failed += 1;
        if (run === 1) stat.firstFailRate = 1;
        if (failedFile == null) {
          failedFile = entry.file;
          failedRun = run;
        }
        reportFailure(entry.file, run, limits.repeats, result);
        if (!continueAll) return finish(false);
      } else {
        stat.passed += 1;
        console.log(`[flake-guard] pass ${entry.file} ${run}/${limits.repeats}`);
        if (fitToBudget && run < limits.repeats && !repeatSeriesFits(stat, run, limits, now() - startedAt)) {
          dropUnstarted(entries, stats, files, index);
          return finish(false);
        }
      }
    }
    completedFiles += 1;
  }
  return finish(false);
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--allow-partial-budget') {
      opts.allowPartialBudget = true;
      continue;
    }
    const value = argv[i + 1];
    const missing = value == null || value.startsWith('--');
    if (arg === '--repeats' && !missing) { opts.repeats = Number(value); i += 1; }
    else if (arg === '--max-files' && !missing) { opts.maxFiles = Number(value); i += 1; }
    else if (arg === '--budget-ms' && !missing) { opts.budgetMs = Number(value); i += 1; }
    else if (arg === '--base' && !missing) { opts.base = value; i += 1; }
    else if (arg === '--files') {
      if (missing) {
        opts.files = opts.files ?? [];
        opts.emptyFilesArg = true;
      } else {
        const items = value.split(',').map((item) => item.trim()).filter(Boolean);
        opts.files = [...(opts.files ?? []), ...items];
        if (items.length === 0) opts.emptyFilesArg = true;
        i += 1;
      }
    }
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = runFlakeGuard({ root: process.cwd(), ...parseArgs(process.argv.slice(2)) });
  if (!result.ok) process.exit(1);
}
