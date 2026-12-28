import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import {
  coreUnitFiles,
  coreUnitIncludesVitest,
  main,
  parseCoreUnitArgs,
  selectCoreUnitFiles,
  splitCoreUnitExecution
} from '../ci/core-unit.mjs';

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

test('core-unit --shard k/N is a closed split and vitest runs once [AC:ci-gate-tier2-10x#AC-6]', async () => {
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
  const shardOpts = { concurrency: 1, exec: '/usr/bin/false', cli: 'vitest.mjs' };
  await assert.rejects(() => main({ files: sample, shard: { index: 2, count: 2 }, ...shardOpts }), /node tests: exit 1$/);
  await assert.rejects(
    () => main({ files: sample, shard: { index: 1, count: 2 }, ...shardOpts }),
    /node tests: exit 1; agent-loop vitest: exit 1$/
  );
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
