import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { DEFAULT_WEIGHT_MS, KNOWN_SLOW_MS } from '../ci/lpt-shard.mjs';
import {
  coreUnitFiles,
  coreUnitIncludesVitest,
  parseCoreUnitArgs,
  selectCoreUnitFiles,
  splitCoreUnitExecution
} from '../ci/core-unit.mjs';
import { parseOrderedTestArgs } from '../ci/run-ordered-tests.mjs';
import { buildOrderedLaneArgs } from '../ci/retry-failed-tests.mjs';
import * as testPartition from '../ci/test-partition.mjs';
import { parseFailureLines } from '../ci/flaky-retry-lib.mjs';
import { parseJUnit } from '../acceptance/acceptance-lib.mjs';
import { createTempDir } from './helpers/create-temp-dir.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ORDERED_RUNNER = join(REPO_ROOT, 'scripts', 'ci', 'run-ordered-tests.mjs');
const RETRY_CLI = join(REPO_ROOT, 'scripts', 'ci', 'retry-failed-tests.mjs');

test('core unit tests run beside the two-minute gate without coverage or browser [AC:ci-fast-and-bihourly-gates#AC-10]', () => {
  const files = coreUnitFiles();
  assert.ok(files.some((file) => file.startsWith('packages/core/test/')));
  assert.ok(files.some((file) => file.startsWith('apps/web-console/')));
  assert.ok(files.some((file) => file.startsWith('apps/daemon/test/')));
  assert.ok(files.some((file) => file.startsWith('packages/capability-gateway/test/')));
  assert.ok(files.some((file) => file.startsWith('apps/desktop/src/')));
  assert.ok(files.some((file) => file.startsWith('packages/agent-sre/test/')));
  assert.ok(files.some((file) => file.startsWith('packages/agent-stock/test/')));
  assert.ok(files.some((file) => file.startsWith('packages/agent-homeiot/test/')));
  assert.ok(files.some((file) => file.startsWith('packages/agent-erp/test/')));
  assert.equal(files.some((file) => file.startsWith('scripts/')), false);
  assert.equal(files.some((file) => file.startsWith('packages/agent-loop/')), false);
  assert.equal(files.some((file) => file.includes('/formal/') || file.endsWith('formal-invariants.test.js')), false);
  const lanes = splitCoreUnitExecution(files);
  assert.ok(lanes.parallel.every((file) => file.startsWith('packages/core/test/') || file.startsWith('apps/web-console/')));
  assert.ok(lanes.serial.some((file) => file.startsWith('apps/daemon/test/')));
  assert.ok(lanes.serial.some((file) => file.startsWith('packages/capability-gateway/test/')));
  assert.equal(lanes.parallel.length + lanes.serial.length, files.length);
  const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
  const quick = ci.jobs.quick;
  const shard = ci.jobs['core-shard'];
  const core = ci.jobs.core;
  assert.equal(quick.name, 'Quick gate');
  assert.equal(quick['timeout-minutes'], 2);
  assert.equal(quick.needs, undefined);
  assert.equal(shard.needs, undefined);
  assert.equal(shard.if, quick.if);
  assert.equal(core.name, 'Core unit tests');
  assert.ok(shard['timeout-minutes'] >= 8 && shard['timeout-minutes'] <= 60);
  const steps = [...shard.steps, ...core.steps].map((step) => `${step.name ?? ''}\n${step.run ?? ''}`).join('\n');
  assert.match(steps, /core-unit\.mjs/);
  assert.doesNotMatch(steps, /playwright|NODE_V8_COVERAGE|test:e2e|soak|mutation/i);
});

test('core-unit --shard k/N is a closed split and vitest runs once [AC:ci-gate-tier2-10x#AC-6]', (t) => {
  const files = coreUnitFiles();
  const parts = [1, 2].map((index) => selectCoreUnitFiles(files, { index, count: 2 }));
  const union = parts.flat();
  assert.equal(new Set(union).size, union.length);
  assert.deepEqual(union.slice().sort(), files.slice().sort());
  assert.ok(parts.every((part) => part.length > 0));
  assert.equal(coreUnitIncludesVitest(undefined), true);
  assert.equal(coreUnitIncludesVitest({ index: 1, count: 2 }), true);
  assert.equal(coreUnitIncludesVitest({ index: 2, count: 2 }), false);
  assert.deepEqual(selectCoreUnitFiles(files, undefined), files);
  assert.deepEqual(parseCoreUnitArgs([]), { shard: undefined });
  assert.deepEqual(parseCoreUnitArgs(['--shard', '2/2']), { shard: { index: 2, count: 2 } });
  for (const bad of [['--shard'], ['--shard', '0/2'], ['--shard', '3/2'], ['--shard', '1/2', '--shard', '2/2'], ['--coverage']]) {
    assert.throws(() => parseCoreUnitArgs(bad), /Invalid shard|Duplicate --shard|Unknown argument/);
  }
  const sample = ['packages/core/test/a.test.js', 'packages/core/test/b.test.js'];
  assert.deepEqual(selectCoreUnitFiles(sample, { index: 1, count: 2 }), ['packages/core/test/a.test.js']);
  assert.deepEqual(selectCoreUnitFiles(sample, { index: 2, count: 2 }), ['packages/core/test/b.test.js']);
  const shardOpts = { files: sample, exitCodes: { parallel: 1, vitest: 1 } };
  const shardTwo = runCoreUnitFixture(t, { ...shardOpts, shard: { index: 2, count: 2 } });
  assert.equal(shardTwo.status, 1);
  assert.equal(shardTwo.stderr.trim(), 'node tests: exit 1');
  const shardOne = runCoreUnitFixture(t, { ...shardOpts, shard: { index: 1, count: 2 } });
  assert.equal(shardOne.status, 1);
  assert.equal(shardOne.stderr.trim(), 'node tests: exit 1; agent-loop vitest: exit 1');
});

const parallelFile = 'packages/core/test/example.test.js';
const serialFile = 'apps/daemon/test/example.test.ts';

test('core-unit sharding balances the serial phase independently [AC:ci-gate-tier2-10x#AC-6]', () => {
  const files = coreUnitFiles();
  const weight = (file) => KNOWN_SLOW_MS[file] ?? DEFAULT_WEIGHT_MS;
  const heaviestSerial = Math.max(...splitCoreUnitExecution(files).serial.map(weight));
  for (const count of [2, 3]) {
    const shards = Array.from({ length: count }, (_, i) => ({ index: i + 1, count }));
    const serialLoads = shards.map((shard) => {
      const { serial } = splitCoreUnitExecution(selectCoreUnitFiles(files, shard));
      return serial.reduce((sum, file) => sum + weight(file), 0);
    });
    assert.ok(Math.max(...serialLoads) - Math.min(...serialLoads) <= heaviestSerial, `unbalanced serial loads: ${serialLoads}`);
  }
  const small = [parallelFile, serialFile];
  assert.deepEqual(
    [1, 2].map((index) => selectCoreUnitFiles(small, { index, count: 2 })),
    [[serialFile], [parallelFile]]
  );
});

function runCoreUnitFixture(t, { files, shard, exitCodes = {}, expectOverlap = false }) {
  const dir = createTempDir(t, 'core-unit-phases');
  const exec = join(dir, 'test-runner.cjs');
  const cli = 'vitest.mjs';
  writeFileSync(exec, `#!${process.execPath}
const { existsSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { setTimeout } = require('node:timers/promises');
const args = process.argv.slice(2);
const lane = args[0] === ${JSON.stringify(cli)} ? 'vitest' : args.includes(${JSON.stringify(serialFile)}) ? 'serial' : 'parallel';
async function run() {
  console.log(JSON.stringify({ lane, event: 'start', args }));
  if (${expectOverlap} && lane !== 'serial') {
    writeFileSync(join(__dirname, lane), '');
    const peer = join(__dirname, lane === 'parallel' ? 'vitest' : 'parallel');
    const deadline = Date.now() + 2000;
    while (!existsSync(peer)) {
      if (Date.now() > deadline) throw new Error('parallel phase did not overlap Vitest');
      await setTimeout(10);
    }
  }
  console.log(JSON.stringify({ lane, event: 'finish' }));
  process.exitCode = ${JSON.stringify(exitCodes)}[lane] ?? 0;
}
run();
`, { mode: 0o755 });

  const script = `
import { main } from ${JSON.stringify(new URL('../ci/core-unit.mjs', import.meta.url).href)};
try {
  await main(${JSON.stringify({ files, shard, exec, cli, concurrency: 3, testTimeoutMs: 4321 })});
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
`;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { encoding: 'utf8', timeout: 6000 });
  assert.ifError(result.error);
  const lines = result.stdout.trim().split('\n');
  return {
    status: result.status,
    stderr: result.stderr,
    plan: lines[0],
    events: lines.slice(1).map((line) => JSON.parse(line))
  };
}

test('core-unit main runs Vitest and parallel Node before the serial phase with accurate counts [AC:ci-gate-tier2-10x#AC-6]', (t) => {
  const result = runCoreUnitFixture(t, {
    files: [parallelFile, serialFile],
    shard: { index: 1, count: 1 },
    expectOverlap: true
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.plan, '[core-unit] shard 1/1: 2 node test files (1 parallel at concurrency 3, 1 serial at concurrency 1) + agent-loop vitest');
  const starts = result.events.filter(({ event }) => event === 'start');
  const nodeArgs = ['--experimental-strip-types', 'scripts/ci/run-ordered-tests.mjs', '--test-timeout=4321'];
  assert.deepEqual(starts.find(({ lane }) => lane === 'parallel')?.args, [...nodeArgs, '--test-concurrency=3', parallelFile]);
  assert.deepEqual(starts.find(({ lane }) => lane === 'vitest')?.args, ['vitest.mjs', 'run']);
  assert.deepEqual(result.events.slice(-2), [
    { lane: 'serial', event: 'start', args: [...nodeArgs, '--test-concurrency=1', serialFile] },
    { lane: 'serial', event: 'finish' }
  ]);
});

test('core-unit main reports a serial failure with or without parallel failures [AC:ci-gate-tier2-10x#AC-6]', (t) => {
  const serialOnly = runCoreUnitFixture(t, {
    files: ['apps/daemon/test/a.test.ts', serialFile],
    shard: { index: 2, count: 2 },
    exitCodes: { serial: 3 }
  });
  assert.equal(serialOnly.status, 1);
  assert.equal(serialOnly.stderr.trim(), 'node tests: exit 3');
  assert.equal(serialOnly.plan, '[core-unit] shard 2/2: 1 node test file (1 serial at concurrency 1)');
  assert.deepEqual(serialOnly.events.filter(({ event }) => event === 'start').map(({ lane }) => lane), ['serial']);

  const serialFailure = runCoreUnitFixture(t, { files: [parallelFile, serialFile], exitCodes: { serial: 3 } });
  assert.equal(serialFailure.status, 1);
  assert.equal(serialFailure.stderr.trim(), 'node tests: exit 3');

  const combined = runCoreUnitFixture(t, {
    files: [parallelFile, serialFile],
    exitCodes: { parallel: 2, serial: 3, vitest: 4 }
  });
  assert.equal(combined.status, 1);
  assert.equal(combined.stderr.trim(), 'node tests: exit 2, exit 3; agent-loop vitest: exit 4');
});

test('ci.yml keeps two unblocked core shards behind the exact Core unit tests gate [AC:ci-gate-tier2-10x#AC-6]', () => {
  const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
  const shard = ci.jobs['core-shard'];
  const core = ci.jobs.core;
  assert.equal(shard.needs, undefined);
  assert.equal(shard.strategy['fail-fast'], false);
  assert.deepEqual(shard.strategy.matrix.shard, [1, 2]);
  assert.notEqual(shard.name, 'Core unit tests');
  const run = shard.steps.map((step) => step.run ?? '').join('\n');
  assert.equal([...run.matchAll(/core-unit\.mjs/g)].length, 1);
  assert.match(run, /node scripts\/ci\/core-unit\.mjs --shard \$\{\{ matrix\.shard \}\}\/2/);
  assert.deepEqual(core.needs, ['core-shard']);
  assert.equal(core.name, 'Core unit tests');
  assert.match(String(core.if), /always\(\)/);
  assert.match(String(core.if), /!cancelled\(\)/);
  assert.match(String(core.if), /workflow_dispatch/);
  const gate = core.steps.map((step) => `${step.name ?? ''}\n${step.run ?? ''}`).join('\n');
  assert.match(gate, /needs\.core-shard\.result/);
  assert.match(gate, /success/);
  assert.doesNotMatch(gate, /core-unit\.mjs|pnpm install|build-workspace/);
});

test('run-ordered-tests preserves exact longest-first execution order, reports JUnit/failures, and fails on error or timeout', (t) => {
  assert.deepEqual(
    parseOrderedTestArgs(['--concurrency', '3', '--timeout=900', '--junit', 'a/b.xml', '--failures=c/d.jsonl', '--', 'z.mjs', 'a.ts']),
    { concurrency: 3, timeout: 900, junit: 'a/b.xml', failures: 'c/d.jsonl', files: ['z.mjs', 'a.ts'] }
  );
  for (const bad of [[], ['--'], ['--test-concurrency=0', 'a.mjs'], ['--test-timeout', 'abc', 'a.mjs'], ['--junit', '', 'a.mjs'], ['--bogus', 'a.mjs']]) {
    assert.throws(() => parseOrderedTestArgs(bad));
  }

  const dir = createTempDir(t, 'ordered-runner-');
  const orderLog = join(dir, 'order.log');
  const zSlow = join(dir, 'z-slow.test.mjs');
  const aFast = join(dir, 'a-fast.test.ts');
  writeFileSync(
    zSlow,
    `import test from 'node:test';
import { appendFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
test('z-slow runs first', async () => {
  appendFileSync(${JSON.stringify(orderLog)}, 'z:start\\n');
  await setTimeout(60);
  appendFileSync(${JSON.stringify(orderLog)}, 'z:end\\n');
});
`
  );
  writeFileSync(
    aFast,
    `import test from 'node:test';
import { appendFileSync } from 'node:fs';
test('a-fast runs second', () => {
  const tag: string = 'a';
  appendFileSync(${JSON.stringify(orderLog)}, tag + ':start\\n');
  appendFileSync(${JSON.stringify(orderLog)}, tag + ':end\\n');
});
`
  );

  // a) Exact longest-first order + JUnit XML + spec stdout (even when parent sets NODE_TEST_CONTEXT).
  const passJunit = join(dir, 'reports', 'pass.xml');
  const ordered = spawnSync(
    process.execPath,
    ['--experimental-strip-types', ORDERED_RUNNER, '--test-concurrency=1', `--junit=${passJunit}`, '--', zSlow, aFast],
    { encoding: 'utf8', timeout: 15_000 }
  );
  assert.ifError(ordered.error);
  assert.equal(ordered.status, 0, `${ordered.stdout}\n${ordered.stderr}`);
  assert.deepEqual(readFileSync(orderLog, 'utf8').trim().split('\n'), ['z:start', 'z:end', 'a:start', 'a:end']);
  assert.match(ordered.stdout, /z-slow runs first/);
  assert.match(ordered.stdout, /a-fast runs second/);
  const passXml = readFileSync(passJunit, 'utf8');
  assert.match(passXml, /<\/testsuites>\s*$/);
  const passCases = parseJUnit(passXml);
  assert.deepEqual(
    passCases.map((c) => [c.name, c.outcome]),
    [['z-slow runs first', 'passed'], ['a-fast runs second', 'passed']]
  );

  // b) & d) Failing test exits 1, writes spec stdout, valid JUnit XML, and JSONL failures file.
  const failFile = join(dir, 'fail.test.mjs');
  writeFileSync(
    failFile,
    `import test from 'node:test';
test('passing sibling', () => {});
test('failing leaf', () => { throw new Error('ordered-boom'); });
`
  );
  const failJunit = join(dir, 'reports', 'fail.xml');
  const failJsonl = join(dir, 'reports', 'failures.jsonl');
  const failed = spawnSync(
    process.execPath,
    ['--experimental-strip-types', ORDERED_RUNNER, '--test-concurrency=1', '--junit', failJunit, '--failures', failJsonl, '--', failFile],
    { encoding: 'utf8', timeout: 15_000 }
  );
  assert.ifError(failed.error);
  assert.equal(failed.status, 1, `${failed.stdout}\n${failed.stderr}`);
  assert.match(failed.stdout, /failing leaf/);
  assert.match(failed.stdout, /ordered-boom/);
  const failCases = parseJUnit(readFileSync(failJunit, 'utf8'));
  assert.deepEqual(
    failCases.map((c) => [c.name, c.outcome]),
    [['passing sibling', 'passed'], ['failing leaf', 'failed']]
  );
  const failureEvents = parseFailureLines(readFileSync(failJsonl, 'utf8'));
  assert.equal(failureEvents.length, 1);
  assert.equal(failureEvents[0].name, 'failing leaf');
  assert.match(failureEvents[0].message, /ordered-boom/);
  assert.ok(String(failureEvents[0].file).endsWith('fail.test.mjs'));

  // c) Timed-out test (--test-timeout=250) exits 1 and records timeout failure.
  const timeoutFile = join(dir, 'timeout.test.mjs');
  writeFileSync(
    timeoutFile,
    `import test from 'node:test';
test('exceeds timeout', (t) => new Promise((resolve) => {
  const timer = setTimeout(resolve, 5000);
  t.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
}));
`
  );
  const timeoutJsonl = join(dir, 'reports', 'timeout-failures.jsonl');
  const timedOut = spawnSync(
    process.execPath,
    ['--experimental-strip-types', ORDERED_RUNNER, '--test-concurrency=1', '--test-timeout=250', `--failures=${timeoutJsonl}`, '--', timeoutFile],
    { encoding: 'utf8', timeout: 15_000 }
  );
  assert.ifError(timedOut.error);
  assert.equal(timedOut.status, 1, `${timedOut.stdout}\n${timedOut.stderr}`);
  const timeoutEvents = parseFailureLines(readFileSync(timeoutJsonl, 'utf8'));
  assert.equal(timeoutEvents.length, 1);
  assert.equal(timeoutEvents[0].failureType, 'testTimeoutFailure');
});

test('retry-failed-tests --lane executes ordered files via run-ordered-tests preserving LPT order', (t) => {
  assert.deepEqual(
    buildOrderedLaneArgs(
      ['--experimental-strip-types', '--import=./scripts/ci/test-tmpdir.mjs', '--test', '--test-timeout=120000', '--test-concurrency=4'],
      ['z.test.mjs', 'a.test.mjs'],
      { failuresFile: '/tmp/f.jsonl', junit: '/tmp/u.xml' }
    ),
    [
      '--experimental-strip-types',
      '--import=./scripts/ci/test-tmpdir.mjs',
      ORDERED_RUNNER,
      '--test-concurrency=4',
      '--test-timeout=120000',
      '--failures=/tmp/f.jsonl',
      '--junit=/tmp/u.xml',
      '--',
      'z.test.mjs',
      'a.test.mjs',
    ]
  );

  // End-to-end --lane unit fixture: a KNOWN_SLOW_MS file alphabetically after `a-fast.test.js`
  // must execute before `a-fast.test.js` (and flaky failures must still be attributed & retried).
  const slowEntry = Object.entries(KNOWN_SLOW_MS).find(
    ([file, ms]) => file.startsWith('packages/core/test/') && file.endsWith('.test.js') && ms > DEFAULT_WEIGHT_MS && file > 'packages/core/test/a-fast.test.js'
  );
  assert.ok(slowEntry, 'expected a known slow packages/core/test/*.test.js file');
  const slowFile = slowEntry[0];
  const fastFile = 'packages/core/test/a-fast.test.js';

  const repo = createTempDir(t, 'retry-lane-order-');
  const orderLog = join(repo, 'lane-order.log');
  const requiredLaneFiles = Object.entries(testPartition)
    .filter(([key, val]) => key.endsWith('_TESTS') && Array.isArray(val))
    .flatMap(([, val]) => val);
  for (const rel of requiredLaneFiles) {
    const dest = join(repo, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, `import test from 'node:test';\ntest(${JSON.stringify(rel)}, () => {});\n`);
  }
  mkdirSync(join(repo, 'packages/core/test'), { recursive: true });
  writeFileSync(
    join(repo, slowFile),
    `import test from 'node:test';
import { appendFileSync } from 'node:fs';
test('known slow runs first', () => { appendFileSync(${JSON.stringify(orderLog)}, 'slow\\n'); });
`
  );
  writeFileSync(
    join(repo, fastFile),
    `import test from 'node:test';
import { appendFileSync } from 'node:fs';
test('default weight runs second', () => { appendFileSync(${JSON.stringify(orderLog)}, 'fast\\n'); });
`
  );
  const patterns = ['"packages/core/test/**/*.test.js"'];
  if (requiredLaneFiles.some((f) => f.startsWith('scripts/'))) patterns.push('"scripts/**/*.test.mjs"');
  writeFileSync(
    join(repo, 'package.json'),
    JSON.stringify({
      type: 'module',
      scripts: {
        'test:unit': `node --experimental-strip-types --test --test-concurrency=1 ${patterns.join(' ')}`,
      },
    })
  );
  const junitOut = join(repo, 'results', 'unit.xml');
  const reportOut = join(repo, 'flaky', 'unit.json');
  const res = spawnSync(
    process.execPath,
    [RETRY_CLI, '--cwd', repo, '--lane', 'unit', '--concurrency', '1', '--junit', junitOut, '--report', reportOut],
    { encoding: 'utf8', timeout: 20_000 }
  );
  assert.ifError(res.error);
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.deepEqual(readFileSync(orderLog, 'utf8').trim().split('\n'), ['slow', 'fast']);
  const cases = parseJUnit(readFileSync(junitOut, 'utf8'));
  assert.deepEqual(
    cases.map((c) => [c.name, c.outcome]),
    [['known slow runs first', 'passed'], ['default weight runs second', 'passed']]
  );
  const report = JSON.parse(readFileSync(reportOut, 'utf8'));
  assert.equal(report.pass, true);
  assert.equal(report.retried, false);

  // Verify a flaky failure in --lane mode is captured via --failures and retried in isolation.
  writeFileSync(
    join(repo, fastFile),
    `import test from 'node:test';
import { existsSync, writeFileSync } from 'node:fs';
test('flaky leaf', () => {
  const marker = new URL('./flaked-once', import.meta.url);
  if (!existsSync(marker)) { writeFileSync(marker, ''); throw new Error('first-pass-flake'); }
});
`
  );
  const flakyJunit = join(repo, 'results', 'flaky.xml');
  const flakyReport = join(repo, 'flaky', 'flaky.json');
  // Strip parent NODE_TEST_CONTEXT so the isolated `node --test` retry pass runs normally.
  const { NODE_TEST_CONTEXT: _ctx, ...retryEnv } = process.env;
  const flakyRes = spawnSync(
    process.execPath,
    [RETRY_CLI, '--cwd', repo, '--lane', 'unit', '--concurrency', '1', '--junit', flakyJunit, '--report', flakyReport],
    { env: retryEnv, encoding: 'utf8', timeout: 20_000 }
  );
  assert.ifError(flakyRes.error);
  assert.equal(flakyRes.status, 1, `${flakyRes.stdout}\n${flakyRes.stderr}`);
  const parsedFlaky = JSON.parse(readFileSync(flakyReport, 'utf8'));
  assert.equal(parsedFlaky.retried, true);
  assert.equal(parsedFlaky.pass, false);
  assert.deepEqual(parsedFlaky.flaky.map((g) => g.file), [fastFile]);
  assert.deepEqual(parsedFlaky.failed, []);
  const retryCases = parseJUnit(readFileSync(join(repo, 'results', 'flaky.retry-1.xml'), 'utf8'));
  assert.deepEqual(retryCases.map((c) => [c.name, c.outcome]), [['flaky leaf', 'passed']]);
});
