import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { DEFAULT_WEIGHT_MS, KNOWN_SLOW_MS } from '../ci/lpt-shard.mjs';
import {
  coreUnitFiles,
  coreUnitIncludesVitest,
  parseCoreUnitArgs,
  selectCoreUnitFiles,
  splitCoreUnitExecution
} from '../ci/core-unit.mjs';
import { createTempDir } from './helpers/create-temp-dir.mjs';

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
  const nodeArgs = ['--experimental-strip-types', '--test', '--test-timeout=4321'];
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
