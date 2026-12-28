import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTempDir } from './helpers/create-temp-dir.mjs';
import {
  discoverChangedUnitTests,
  isEligibleUnitTestFile,
  runFlakeGuard,
} from '../ci/changed-tests-flake-guard.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../..');

const accepted = [
  'packages/core/test/foo.test.js',
  'packages/core/test/nested/foo.test.ts',
  'apps/daemon/test/bar.test.mjs',
  'apps/daemon/test/nested/bot.test.ts',
  'apps/web-console/lib/baz.test.ts',
  'apps/web-console/lib/nested/view.test.mjs',
  'apps/web-console/components/foo.test.ts',
  'apps/web-console/styles/glass.test.ts',
  'packages/agent-loop/src/runtime/agent-loop.test.ts',
  'scripts/prd/prd-catalog.test.mjs',
  'scripts/test/qux.test.mjs',
  'packages\\core\\test\\foo.test.js',
];

const rejected = [
  'packages/core/test/verification.test.js',
  'packages/core/test/Foo.verification.test.js',
  'packages/core/test/e2e/foo.test.js',
  'scripts/test/e2e-suite.test.mjs',
  'packages/core/test/playwright-ui.test.js',
  'packages/core/test/soak-loop.test.js',
  'apps/daemon/test/live-daemon.test.js',
  'packages/core/test/benchmark-loop.test.js',
  'packages/core/test/real-process-daemon.test.js',
  'packages/core/test/multiprocess-room.test.js',
  'scripts/test/helpers/create-temp-dir.test.mjs',
  'scripts/test/helpers/util.mjs',
  'packages/core/src/foo.test.js',
  'apps/daemon/src/foo.test.js',
  'packages/core/test/foo.test.tsx',
  'packages/core/test/formal/foo.test.js',
  'scripts/test/integration-foo.test.mjs',
  'scripts/test/mutation-schemata.test.mjs',
  'scripts/test/pnpm-dev-start.test.mjs',
  'scripts/test/bot-migration-rollback.test.mjs',
  'scripts/test/sse-disconnect.test.mjs',
  'README.md',
];

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function writeRel(root, rel, text) {
  const abs = join(root, ...rel.split('/'));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}

function capture(fn) {
  const logs = [];
  const warns = [];
  const errors = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  console.log = (...args) => { logs.push(args.map(String).join(' ')); };
  console.warn = (...args) => { warns.push(args.map(String).join(' ')); };
  console.error = (...args) => { errors.push(args.map(String).join(' ')); };
  try {
    return { result: fn(), logs, warns, errors };
  } finally {
    console.log = orig.log;
    console.warn = orig.warn;
    console.error = orig.error;
  }
}

function initRepo(root) {
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 'ci@example.com']);
  git(root, ['config', 'user.name', 'ci']);
}

function seedChangedTests(t) {
  const root = createTempDir(t, 'flake-repo-');
  initRepo(root);
  writeRel(root, 'README', 'base\n');
  writeRel(root, 'packages/core/test/committed.test.js', 'export {}\n');
  writeRel(root, 'apps/daemon/test/gone.test.js', 'export {}\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'base']);
  const base = git(root, ['rev-parse', 'HEAD']);
  writeRel(root, 'packages/core/test/committed.test.js', 'export const changed = 1;\n');
  writeRel(root, 'packages/core/test/fresh.test.js', 'export {}\n');
  writeRel(root, 'packages/core/test/e2e/flow.test.js', 'export {}\n');
  writeRel(root, 'packages/core/test/Foo.verification.test.js', 'export {}\n');
  writeRel(root, 'apps/daemon/test/soak-run.test.js', 'export {}\n');
  writeRel(root, 'scripts/test/helpers/helper.test.mjs', 'export {}\n');
  writeRel(root, 'apps/web-console/lib/view.test.ts', 'export {}\n');
  unlinkSync(join(root, 'apps/daemon/test/gone.test.js'));
  return { root, base };
}

function writeFlaky(dir) {
  const counter = join(dir, 'counter.txt');
  const file = join(dir, 'flaky.test.mjs');
  writeFileSync(file, `import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
const counter = ${JSON.stringify(counter)};
test('passes only on the first process', () => {
  let n = 0;
  try { n = Number(readFileSync(counter, 'utf8')); } catch { n = 0; }
  writeFileSync(counter, String(n + 1));
  assert.equal(n, 0);
});
`);
  return file;
}

function writeStable(dir, name = 'stable.test.mjs') {
  const file = join(dir, name);
  writeFileSync(file, `import test from 'node:test';
import assert from 'node:assert/strict';
test('stable under isolated tmp', () => {
  assert.match(process.env.TMPDIR ?? '', /ppeng-t-/);
});
`);
  return file;
}

test('[AC:ci-changed-tests-flake-guard#AC-1] path filter accepts core/daemon/web-console/scripts unit tests, excludes verification/e2e/soak/helpers, and skips an empty change set with 0 runs', (t) => {
  for (const rel of accepted) assert.equal(isEligibleUnitTestFile(rel), true, rel);
  for (const rel of rejected) assert.equal(isEligibleUnitTestFile(rel), false, rel);

  const { root, base } = seedChangedTests(t);
  const expected = [
    'apps/web-console/lib/view.test.ts',
    'packages/core/test/committed.test.js',
    'packages/core/test/fresh.test.js',
  ];
  assert.deepEqual(discoverChangedUnitTests(root, { base, env: {} }), expected);
  assert.deepEqual(discoverChangedUnitTests(root, { env: {} }), expected);

  const slowOnly = createTempDir(t, 'flake-slow-');
  initRepo(slowOnly);
  writeRel(slowOnly, 'README', 'note\n');
  writeRel(slowOnly, 'packages/core/test/e2e/only.test.js', 'export {}\n');
  writeRel(slowOnly, 'scripts/test/helpers/skip.test.mjs', 'export {}\n');
  git(slowOnly, ['add', '.']);
  git(slowOnly, ['commit', '-m', 'slow']);
  writeRel(slowOnly, 'packages/core/test/soak-extra.test.js', 'export {}\n');
  assert.deepEqual(discoverChangedUnitTests(slowOnly, { env: {} }), []);

  const empty = createTempDir(t, 'flake-empty-');
  let spawned = 0;
  const skipped = capture(() => runFlakeGuard({
    root: empty,
    env: {},
    spawnTest: () => { spawned += 1; return { status: 0 }; },
  }));
  assert.equal(spawned, 0);
  assert.equal(skipped.result.ok, true);
  assert.equal(skipped.result.skipped, true);
  assert.deepEqual(skipped.result.files, []);
  assert.equal(skipped.result.runs, 0);
  assert.ok(skipped.logs.some((line) => line.includes('[flake-guard] no changed unit test files; skipping')));

  const slowRun = capture(() => runFlakeGuard({
    root: slowOnly,
    env: {},
    spawnTest: () => { spawned += 1; return { status: 0 }; },
  }));
  assert.equal(spawned, 0);
  assert.equal(slowRun.result.ok, true);
  assert.equal(slowRun.result.skipped, true);
  assert.equal(slowRun.result.runs, 0);
});

test('[AC:ci-changed-tests-flake-guard#AC-2] synthetic flake passes on run 1 and fails on run 2; stable file passes 3/3', (t) => {
  const flakyDir = createTempDir(t, 'flake-bad-');
  const stableDir = createTempDir(t, 'flake-ok-');
  const flaky = writeFlaky(flakyDir);
  const stable = writeStable(stableDir);
  const failed = capture(() => runFlakeGuard({ root: flakyDir, files: [flaky], repeats: 3 }));
  assert.equal(failed.result.ok, false);
  assert.equal(failed.result.failedFile, flaky);
  assert.equal(failed.result.failedRun, 2);
  assert.ok(failed.errors.some((line) => line.includes(`FAIL ${flaky} run 2/3`)));
  const errorText = failed.errors.join('\n');
  assert.ok(errorText.includes('passes only on the first process') || errorText.includes('AssertionError'));

  const passed = runFlakeGuard({ root: stableDir, files: [stable], repeats: 3 });
  assert.equal(passed.ok, true);
  assert.equal(passed.runs, 3);
  assert.equal(passed.skipped, false);
  assert.equal(passed.failedRun, undefined);

  const cliDir = createTempDir(t, 'flake-cli-');
  const cliFlaky = writeFlaky(cliDir);
  const cli = spawnSync(process.execPath, [
    'scripts/ci/changed-tests-flake-guard.mjs',
    '--repeats', '3',
    '--budget-ms', '20000',
    '--files', cliFlaky,
  ], { cwd: repoRoot, encoding: 'utf8' });
  const cliText = `${cli.stdout}\n${cli.stderr}`;
  assert.equal(cli.status, 1, cliText);
  assert.ok(cliText.includes(`FAIL ${cliFlaky} run 2/3`), cliText);

  const cliOk = spawnSync(process.execPath, [
    'scripts/ci/changed-tests-flake-guard.mjs',
    '--repeats', '1',
    '--files', stable,
  ], { cwd: repoRoot, encoding: 'utf8' });
  assert.equal(cliOk.status, 0, `${cliOk.stdout}\n${cliOk.stderr}`);
});

test('[AC:ci-changed-tests-flake-guard#AC-3] quick-gate invokes changed-tests-flake-guard after build-workspace', () => {
  const src = readFileSync(join(repoRoot, 'scripts/ci/quick-gate.mjs'), 'utf8');
  const build = "run(['scripts/build-workspace.mjs']);";
  const guard = "run(['scripts/ci/changed-tests-flake-guard.mjs'";
  const buildAt = src.indexOf(build);
  const guardAt = src.indexOf(guard);
  assert.ok(buildAt !== -1 && guardAt > buildAt);
  assert.equal(src.slice(buildAt + build.length, guardAt).includes('run('), false);
  assert.match(src, /--budget-ms/);
  assert.ok(src.includes("'scripts/test/changed-tests-flake-guard.test.mjs'"));
});

test('flake guard clamps limits, caps the file list, and fails when the budget leaves a selected file unfinished', (t) => {
  const dir = createTempDir(t, 'flake-limit-');
  const first = writeStable(dir, 'first.test.mjs');
  const second = writeStable(dir, 'second.test.mjs');
  const third = writeStable(dir, 'third.test.mjs');
  let calls = 0;
  const clamped = runFlakeGuard({
    root: dir,
    files: [first],
    repeats: 100,
    maxFiles: 50,
    budgetMs: 10,
    spawnTest: () => { calls += 1; return { status: 0, stdout: '', stderr: '' }; },
  });
  assert.equal(clamped.repeats, 20);
  assert.equal(clamped.maxFiles, 20);
  assert.equal(clamped.budgetMs, 1000);
  assert.equal(calls, 20);
  assert.equal(clamped.ok, true);

  const seen = [];
  const capped = capture(() => runFlakeGuard({
    root: dir,
    files: [first, second, third],
    maxFiles: 1,
    repeats: 2,
    spawnTest: (_root, file) => { seen.push(file); return { status: 0, stdout: '', stderr: '' }; },
  }));
  assert.equal(capped.result.runs, 2);
  assert.deepEqual(capped.result.files, [first]);
  assert.equal(seen.length, 2);
  assert.ok(capped.warns.some((line) => line.includes('capping to first 1 of 3')));

  let reads = 0;
  const budget = runFlakeGuard({
    root: dir,
    files: [first, second],
    repeats: 1,
    budgetMs: 5000,
    now: () => { reads += 1; return reads < 5 ? 0 : 20_000; },
    spawnTest: () => ({ status: 0, stdout: '', stderr: '' }),
  });
  assert.equal(budget.ok, false);
  assert.equal(budget.budgetExceeded, true);
  assert.equal(budget.incomplete, true);
  assert.equal(budget.runs, 1);
  assert.equal(budget.failedFile, undefined);

  let readsAgain = 0;
  const allowed = runFlakeGuard({
    root: dir,
    files: [first, second],
    repeats: 1,
    budgetMs: 5000,
    allowPartialBudget: true,
    now: () => { readsAgain += 1; return readsAgain < 5 ? 0 : 20_000; },
    spawnTest: () => ({ status: 0, stdout: '', stderr: '' }),
  });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.budgetExceeded, true);
  assert.equal(allowed.runs, 1);
  assert.equal(allowed.failedFile, undefined);

  const timedOut = capture(() => runFlakeGuard({
    root: dir,
    files: [first],
    repeats: 3,
    spawnTest: () => ({ status: null, error: { code: 'ETIMEDOUT' }, stdout: 'partial', stderr: 'hung-marker' }),
  }));
  assert.equal(timedOut.result.ok, false);
  assert.equal(timedOut.result.failedRun, 1);
  assert.ok(timedOut.errors.join('\n').includes('hung-marker'));
  assert.ok(timedOut.errors.join('\n').includes('timeout'));
});

test('[AC:ci-changed-tests-flake-guard#AC-4] discovery drops files that cannot finish every repeat inside the budget', (t) => {
  const dir = createTempDir(t, 'flake-fit-');
  const fast = writeStable(dir, 'fast.test.mjs');
  const slow = writeStable(dir, 'slow.test.mjs');
  const later = writeStable(dir, 'later.test.mjs');
  let tClock = 0;
  const fitted = capture(() => runFlakeGuard({
    root: dir,
    files: [fast, slow, later],
    repeats: 3,
    budgetMs: 20_000,
    fitToBudget: true,
    now: () => tClock,
    spawnTest: (_root, file) => {
      tClock += file.endsWith('slow.test.mjs') ? 6_000 : 1_000;
      return { status: 0, stdout: '', stderr: '' };
    },
  }));
  assert.equal(fitted.result.ok, true);
  assert.equal(fitted.result.incomplete, false);
  assert.equal(fitted.result.budgetExceeded, false);
  assert.deepEqual(fitted.result.files, [fast]);
  assert.equal(fitted.result.stats.length, 1);
  assert.equal(fitted.result.stats[0].passed, 3);
  assert.ok(fitted.warns.some((line) => line.includes('budget fit')));

  let n = 0;
  let flakeClock = 0;
  const flaky = runFlakeGuard({
    root: dir,
    files: [fast],
    repeats: 3,
    budgetMs: 60_000,
    fitToBudget: true,
    now: () => flakeClock,
    spawnTest: () => {
      n += 1;
      flakeClock += 10;
      return { status: n === 2 ? 1 : 0, stdout: '', stderr: 'later-flake' };
    },
  });
  assert.equal(flaky.ok, false);
  assert.equal(flaky.failedRun, 2);
});

test('[AC:ci-changed-tests-flake-guard#AC-2] agent-loop src Vitest file runs via Vitest instead of node --test', () => {
  const passed = runFlakeGuard({
    root: repoRoot,
    files: ['packages/agent-loop/src/turn/prepare-input-cache.test.ts'],
    repeats: 1,
  });
  assert.equal(passed.ok, true);
  assert.equal(passed.runs, 1);
  assert.equal(passed.failedFile, undefined);
});
