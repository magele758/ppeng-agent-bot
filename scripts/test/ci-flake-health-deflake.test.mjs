import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import { createTempDir } from './helpers/create-temp-dir.mjs';
import {
  coreUnitNodeArgs,
  parseCoreUnitArgs,
  parseCoreUnitOptions,
} from '../ci/core-unit.mjs';
import { ensureTestTimeout, resolveCommand } from '../ci/retry-failed-tests.mjs';
import { agentLoopVitestTarget, isEligibleUnitTestFile, runFlakeGuard } from '../ci/changed-tests-flake-guard.mjs';
import {
  aggregateRuns,
  aggregateTriggerChecks,
  classifyFlakyRuns,
  evaluateProtection,
  isFlakyArtifactName,
  isFlakyReportFile,
  listFlakyReportFiles,
  renderText,
  summarizeFlaky,
} from '../ci/gate-health-lib.mjs';

const repoRoot = join(import.meta.dirname, '../..');

function writeStable(dir, name) {
  const file = join(dir, name);
  writeFileSync(file, `import test from 'node:test';
import assert from 'node:assert/strict';
test('stable', () => { assert.equal(1, 1); });
`);
  return file;
}

test('core unit node tests default to 120s and still accept shard plus an override [AC:ci-flake-timeout-deflake#AC-1]', async (t) => {
  assert.deepEqual(coreUnitNodeArgs(4, ['a.test.js']).slice(0, 4), [
    '--experimental-strip-types', 'scripts/ci/run-ordered-tests.mjs', '--test-timeout=120000', '--test-concurrency=4',
  ]);
  assert.equal(parseCoreUnitOptions([]).testTimeoutMs, 120_000);
  assert.equal(parseCoreUnitOptions(['--test-timeout=45000']).testTimeoutMs, 45_000);
  assert.equal(parseCoreUnitOptions(['--test-timeout', '9000', '--shard', '2/2']).testTimeoutMs, 9_000);
  assert.deepEqual(parseCoreUnitArgs(['--test-timeout=45000', '--shard', '2/2']), { shard: { index: 2, count: 2 } });
  assert.deepEqual(parseCoreUnitArgs(['--shard', '1/2']), { shard: { index: 1, count: 2 } });
  assert.throws(() => parseCoreUnitOptions(['--coverage']), /Unknown argument/);
  assert.throws(() => parseCoreUnitOptions(['--test-timeout=0']), /Invalid --test-timeout/);

  const dir = createTempDir(t, 'core-timeout-');
  const capture = join(dir, 'argv.txt');
  const exec = join(dir, 'capture.mjs');
  writeFileSync(exec, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(process.env.CAPTURE_ARGV, JSON.stringify(process.argv.slice(2)) + '\\n');
`);
  chmodSync(exec, 0o755);
  const driver = join(dir, 'drive.mjs');
  writeFileSync(driver, `import { main } from ${JSON.stringify(pathToFileURL(join(repoRoot, 'scripts/ci/core-unit.mjs')).href)};
process.env.CAPTURE_ARGV = ${JSON.stringify(capture)};
await main({
  files: ['packages/core/test/a.test.js', 'packages/core/test/b.test.js'],
  shard: { index: 2, count: 2 },
  concurrency: 2,
  testTimeoutMs: 7777,
  exec: ${JSON.stringify(exec)},
});
`);
  const child = spawnSync(process.execPath, [driver], { cwd: repoRoot, encoding: 'utf8' });
  assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`);
  const recorded = readFileSync(capture, 'utf8');
  assert.match(recorded, /--test-timeout=7777/);
  assert.match(recorded, /--test-concurrency=2/);
  assert.match(recorded, /packages\/core\/test\/b\.test\.js/);
});

test('unit and formal lanes gain a timeout only when the command does not already have one [AC:ci-flake-timeout-deflake#AC-2]', () => {
  const kept = ['--experimental-strip-types', '--test', '--test-timeout=5000', '--test-concurrency=1'];
  assert.deepEqual(ensureTestTimeout(kept, 120_000), kept);
  assert.deepEqual(ensureTestTimeout(['--test', '--test-concurrency=1'], 120_000), [
    '--test', '--test-timeout=120000', '--test-concurrency=1',
  ]);
  const unit = resolveCommand({ script: 'test:unit', lane: 'unit' }, repoRoot);
  const formal = resolveCommand({ script: 'test:unit', lane: 'formal' }, repoRoot);
  assert.equal(unit.match(/--test-timeout=\d+/g).length, 1);
  assert.match(unit, /--test-timeout=120000/);
  assert.equal(formal.match(/--test-timeout=\d+/g).length, 1);
  assert.match(formal, /--test-timeout=600000/);
  assert.match(formal, /--test-concurrency=1(?:\s|$)/);
});

test('an exhausted budget fails while selected files are unfinished unless partial budget is allowed [AC:ci-flake-timeout-deflake#AC-3]', (t) => {
  const dir = createTempDir(t, 'flake-budget-');
  const first = writeStable(dir, 'first.test.mjs');
  const second = writeStable(dir, 'second.test.mjs');
  let reads = 0;
  const clock = () => { reads += 1; return reads < 5 ? 0 : 20_000; };
  const strict = runFlakeGuard({
    root: dir,
    files: [first, second],
    repeats: 1,
    budgetMs: 5000,
    now: clock,
    spawnTest: () => ({ status: 0, stdout: '', stderr: '' }),
  });
  assert.equal(strict.ok, false);
  assert.equal(strict.budgetExceeded, true);
  assert.equal(strict.incomplete, true);
  assert.equal(strict.runs, 1);
  assert.equal(strict.failedFile, undefined);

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
});

test('explicit files run every repeat and report per-file stats under a large budget [AC:ci-flake-timeout-deflake#AC-4]', (t) => {
  const dir = createTempDir(t, 'flake-files-');
  const file = writeStable(dir, 'target.test.mjs');
  let attempt = 0;
  let tick = 0;
  const flaky = runFlakeGuard({
    root: dir,
    files: [file],
    repeats: 4,
    budgetMs: 180_000,
    now: () => { tick += 1; return tick; },
    spawnTest: () => {
      attempt += 1;
      return { status: attempt === 1 ? 0 : 1, stdout: '', stderr: 'later-fail' };
    },
  });
  assert.equal(flaky.ok, false);
  assert.equal(flaky.runs, 4);
  assert.equal(flaky.budgetMs, 180_000);
  assert.equal(flaky.failedRun, 2);
  assert.deepEqual(flaky.stats[0], {
    file,
    passed: 1,
    failed: 3,
    firstFailRate: 0,
    wallMs: flaky.stats[0].wallMs,
  });
  assert.equal(typeof flaky.stats[0].wallMs, 'number');

  let firstAttempts = 0;
  const immediate = runFlakeGuard({
    root: dir,
    files: [file],
    repeats: 3,
    now: () => 0,
    spawnTest: () => {
      firstAttempts += 1;
      return { status: 1, stdout: '', stderr: 'first' };
    },
  });
  assert.equal(firstAttempts, 3);
  assert.equal(immediate.stats[0].passed, 0);
  assert.equal(immediate.stats[0].failed, 3);

  const emptyList = runFlakeGuard({ root: dir, files: [], repeats: 1 });
  assert.equal(emptyList.ok, false);
  assert.equal(emptyList.skipped, false);
  const emptyCli = spawnSync(process.execPath, [join(repoRoot, 'scripts/ci/changed-tests-flake-guard.mjs'), '--files', ''], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(emptyCli.status, 1);
  const missingValCli = spawnSync(process.execPath, [join(repoRoot, 'scripts/ci/changed-tests-flake-guard.mjs'), '--files'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(missingValCli.status, 1);
  assert.equal(immediate.stats[0].firstFailRate, 1);

  const empty = createTempDir(t, 'flake-discover-cap-');
  const capped = runFlakeGuard({ root: empty, env: {}, budgetMs: 180_000, spawnTest: () => ({ status: 0 }) });
  assert.equal(capped.budgetMs, 60_000);

  const repo = createTempDir(t, 'flake-discover-stop-');
  const git = (args) => {
    const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  git(['init', '-b', 'main']);
  mkdirSync(join(repo, 'packages/core/test'), { recursive: true });
  writeFileSync(join(repo, 'packages/core/test/a.test.js'), 'export {}\n');
  let discovered = 0;
  const stopped = runFlakeGuard({
    root: repo,
    env: {},
    repeats: 3,
    spawnTest: () => { discovered += 1; return { status: 1, stdout: '', stderr: 'boom' }; },
  });
  assert.equal(discovered, 1);
  assert.equal(stopped.runs, 1);
  assert.equal(stopped.ok, false);

  const other = writeStable(dir, 'other.test.mjs');
  const cli = spawnSync(process.execPath, [
    'scripts/ci/changed-tests-flake-guard.mjs',
    '--repeats', '1',
    '--budget-ms', '120000',
    '--files', file,
    '--files', other,
    '--allow-partial-budget',
  ], { cwd: repoRoot, encoding: 'utf8' });
  const text = `${cli.stdout}\n${cli.stderr}`;
  assert.equal(cli.status, 0, text);
  assert.ok(text.includes(`[flake-guard] stat ${file} passed=1 failed=0 firstFailRate=0 wallMs=`), text);
  assert.ok(text.includes(`[flake-guard] stat ${other} passed=1 failed=0 firstFailRate=0 wallMs=`), text);
});

test('agent-loop test files route to vitest and missing explicit files fail closed', () => {
  const rel = 'packages/agent-loop/test/turn-kernel-skill-appendix.test.ts';
  assert.equal(isEligibleUnitTestFile(rel), true);
  assert.equal(isEligibleUnitTestFile('packages/agent-loop/src/turn/prepare-input-cache.test.ts'), true);
  const plan = agentLoopVitestTarget(repoRoot, join(repoRoot, rel));
  assert.ok(plan);
  assert.equal(plan.cwd, join(repoRoot, 'packages', 'agent-loop'));
  assert.equal(plan.args.at(-1), 'test/turn-kernel-skill-appendix.test.ts');
  assert.match(plan.args[0], /vitest/);
  assert.equal(plan.args.includes('--test'), false);
  const srcPlan = agentLoopVitestTarget(repoRoot, join(repoRoot, 'packages/agent-loop/src/turn/prepare-input-cache.test.ts'));
  assert.equal(srcPlan.args.at(-1), 'src/turn/prepare-input-cache.test.ts');
  assert.equal(agentLoopVitestTarget(repoRoot, join(repoRoot, 'scripts/test/ci-flake-health-deflake.test.mjs')), null);

  const missingName = 'scripts/test/does-not-exist-flake-guard.test.mjs';
  const missing = runFlakeGuard({
    root: repoRoot,
    files: [missingName],
    spawnTest: () => { throw new Error('spawned'); },
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.skipped, false);
  assert.deepEqual(missing.missingFiles, [missingName]);
  const mixed = runFlakeGuard({
    root: repoRoot,
    files: [join(repoRoot, rel), missingName],
    spawnTest: () => { throw new Error('spawned'); },
  });
  assert.equal(mixed.ok, false);
  assert.equal(mixed.skipped, false);
  assert.deepEqual(mixed.missingFiles, [missingName]);
});

test('gate health reads legacy and shard flaky reports and separates missing from real zero [AC:ci-flake-timeout-deflake#AC-5]', (t) => {
  assert.equal(isFlakyArtifactName('flaky-tests-unit'), true);
  assert.equal(isFlakyArtifactName('flaky-tests-unit-coverage'), true);
  assert.equal(isFlakyArtifactName('validation-unit-shard-1-of-5'), true);
  assert.equal(isFlakyArtifactName('validation-formal-shard-3-of-4'), true);
  assert.equal(isFlakyArtifactName('validation-unit'), false);
  assert.equal(isFlakyReportFile('flaky-tests-unit', 'unit.json'), true);
  assert.equal(isFlakyReportFile('flaky-tests-unit', 'flaky/unit.json'), false);
  assert.equal(isFlakyReportFile('validation-unit-shard-1-of-5', 'flaky/unit-shard-1-of-5.json'), true);
  assert.equal(isFlakyReportFile('validation-unit-shard-1-of-5', 'timing.json'), false);

  const shard = createTempDir(t, 'flaky-shard-');
  mkdirSync(join(shard, 'flaky'));
  writeFileSync(join(shard, 'timing.json'), '{}\n');
  writeFileSync(join(shard, 'flaky', 'unit-shard-1-of-5.json'), JSON.stringify({ flaky: [], failed: [] }));
  assert.deepEqual(listFlakyReportFiles(shard, 'validation-unit-shard-1-of-5'), ['flaky/unit-shard-1-of-5.json']);
  const legacy = createTempDir(t, 'flaky-legacy-');
  writeFileSync(join(legacy, 'unit.json'), JSON.stringify({ flaky: [{ file: 'a.test.js', tests: [] }] }));
  writeFileSync(join(legacy, 'notes.txt'), 'x');
  assert.deepEqual(listFlakyReportFiles(legacy, 'flaky-tests-unit'), ['unit.json']);

  const zeroRuns = classifyFlakyRuns([{ event: 'schedule', reports: [{ flaky: [] }] }]);
  assert.equal(zeroRuns.evidence, 'zero');
  assert.equal(zeroRuns.byEvent.schedule.zero, 1);
  const missingRuns = classifyFlakyRuns([{ event: 'push', reports: [] }]);
  assert.equal(missingRuns.evidence, 'missing');
  const mixed = classifyFlakyRuns([
    { event: 'push', reports: [] },
    { event: 'pull_request', reports: [{ flaky: [] }] },
  ]);
  assert.equal(mixed.evidence, 'mixed');

  const checks = aggregateTriggerChecks([
    { event: 'push', jobs: [{ name: 'Quick gate', conclusion: 'success' }, { name: 'Core unit tests', conclusion: 'success' }, { name: 'Main full health', conclusion: 'success' }] },
    { event: 'pull_request', jobs: [{ name: 'Quick gate', conclusion: 'failure' }] },
    { event: 'schedule', jobs: [] },
    { event: 'workflow_dispatch', jobs: [{ name: 'Core unit tests', conclusion: 'failure' }] },
    { event: 'pull_request_target', jobs: [{ name: 'Main full health', conclusion: 'success' }] },
  ]);
  assert.equal(checks.push.checks['Quick gate'].pass, 1);
  assert.equal(checks.pull_request.runs, 2);
  assert.equal(checks.pull_request.checks['Main full health'].pass, 1);
  assert.equal(checks.pull_request.checks['Quick gate'].fail, 1);
  assert.equal(checks.schedule.checks['Quick gate'].missing, 1);
  assert.equal(checks.workflow_dispatch.checks['Core unit tests'].fail, 1);

  const protection = evaluateProtection({ protection: { status: 403 }, branch: { protected: false, protection: {} }, rules: [] });
  const base = {
    meta: { repo: 'o/r', workflow: 'ci.yml', branch: 'main', runs: 1, from: 'a', to: 'b', check: 'Quick gate' },
    aggregate: aggregateRuns([]),
    protection,
    checksByEvent: checks,
  };
  const missingText = renderText({
    ...base,
    flaky: { ...summarizeFlaky([]), evidence: 'missing', coverage: missingRuns },
  });
  assert.match(missingText, /无制品\/缺失/);
  assert.doesNotMatch(missingText, /真实 0 flaky/);
  assert.match(missingText, /push: 1 run\(s\)/);
  assert.match(missingText, /schedule: 1 run\(s\)/);
  assert.match(missingText, /workflow_dispatch: 1 run\(s\)/);
  assert.match(missingText, /Quick gate: pass 1, fail 0/);
  assert.match(missingText, /Core unit tests: pass 0, fail 1/);
  assert.match(missingText, /Main full health: pass 1/);

  const zeroText = renderText({
    ...base,
    flaky: {
      ...summarizeFlaky([{ runId: 9, report: { retried: false, flaky: [], failed: [] } }]),
      coverage: zeroRuns,
    },
  });
  assert.match(zeroText, /真实 0 flaky/);
  assert.doesNotMatch(zeroText, /无制品\/缺失/);

  const gate = readFileSync(join(repoRoot, 'scripts/ci/gate-health.mjs'), 'utf8');
  assert.match(gate, /isFlakyArtifactName/);
  assert.match(gate, /listFlakyReportFiles/);
  assert.match(gate, /classifyFlakyRuns/);
  assert.match(gate, /aggregateTriggerChecks/);
  assert.doesNotMatch(gate, /startsWith\('flaky-tests-'\)/);
});

test('deflake workflow is manual, retry-free, isolated per round, and uploads the report [AC:ci-flake-timeout-deflake#AC-6]', () => {
  const raw = readFileSync(join(repoRoot, '.github/workflows/deflake.yml'), 'utf8');
  const doc = parse(raw);
  assert.deepEqual(Object.keys(doc.on), ['workflow_dispatch']);
  const inputs = doc.on.workflow_dispatch.inputs;
  assert.deepEqual(inputs.runner_kind.options, ['node', 'vitest', 'playwright']);
  assert.equal(inputs.runner_kind.default, 'node');
  assert.equal(inputs.test_target.required, true);
  assert.equal(String(inputs.repeats.default), '10');
  assert.equal(doc.jobs.deflake['runs-on'], 'ubuntu-latest');
  assert.match(raw, /pnpm\/action-setup@/);
  assert.ok(raw.indexOf('pnpm/action-setup@') < raw.indexOf('cache: pnpm'));
  assert.match(raw, /pnpm install --frozen-lockfile/);
  assert.doesNotMatch(raw, /retry-failed-tests/);
  assert.match(raw, /--test-timeout=120000/);
  assert.match(raw, /--retry=0/);
  assert.match(raw, /--retries=0/);
  assert.match(raw, /TMPDIR: dir/);
  assert.match(raw, /retriesDisabled: true/);
  assert.match(raw, /stopAtFirstFailure: false/);
  assert.match(raw, /passRate/);
  assert.match(raw, /firstFailRate/);
  const steps = doc.jobs.deflake.steps;
  const run = steps.map((step) => step.run ?? '').join('\n');
  assert.match(run, /for \(let round = 1; round <= repeats; round \+= 1\)/);
  assert.match(run, /Keep going after a failed round/);
  assert.doesNotMatch(run, /if \(!ok\) break/);
  assert.match(run, /^EOF$/m);
  const upload = steps.find((step) => step.uses === 'actions/upload-artifact@v4');
  assert.equal(upload.if, 'always()');
  assert.equal(upload.with.name, 'deflake-report');
  assert.equal(upload.with.path, 'deflake-report.json');
  const writtenAt = run.indexOf("writeFileSync('deflake-report.json'");
  const exitAt = run.lastIndexOf('process.exit');
  assert.ok(writtenAt !== -1 && writtenAt < exitAt);
});
