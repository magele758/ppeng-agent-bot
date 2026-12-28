import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTempDir } from './helpers/create-temp-dir.mjs';
import {
  KNOWN_SLOW_MS,
  defaultTestConcurrency,
  orderLongestFirst,
  parseShardSpec,
  shardFilesLpt,
  shardLaneFiles
} from '../ci/lpt-shard.mjs';
import { runNode, coreUnitFiles, selectCoreUnitFiles } from '../ci/core-unit.mjs';
import {
  FORMAL_REGRESSION_TESTS,
  MUTATION_LANE_TESTS,
  SMOKE_LANE_TESTS,
  discoverTests,
  partitionTests
} from '../ci/test-partition.mjs';

const library = () => import('../ci/validation-artifacts.mjs');
const range = (n) => Array.from({ length: n }, (_, i) => `t/file-${String(i).padStart(3, '0')}.test.js`);

test('orderLongestFirst sorts by weight descending with deterministic alphabetical ties [AC:ci-gate-10x-speedup#AC-1]', () => {
  const weights = { 'b.js': 700, 'a.js': 700, 'c.js': 999 };
  assert.deepEqual(orderLongestFirst(['x.js', 'b.js', 'a.js', 'c.js', 'w.js'], weights), ['c.js', 'a.js', 'b.js', 'w.js', 'x.js']);
  const input = ['b', 'a'];
  assert.notEqual(orderLongestFirst(input, {}), input);
  assert.deepEqual(input, ['b', 'a']);
  const slowest = Object.entries(KNOWN_SLOW_MS).sort((a, b) => b[1] - a[1])[0][0];
  assert.equal(orderLongestFirst(['z.test.js', slowest])[0], slowest);
});

test('parseShardSpec accepts k/N and rejects everything else [AC:ci-gate-10x-speedup#AC-1]', () => {
  assert.deepEqual(parseShardSpec('2/4'), { index: 2, count: 4 });
  assert.deepEqual(parseShardSpec('1/1'), { index: 1, count: 1 });
  for (const bad of ['0/4', '5/4', '1/0', '-1/4', '1.5/4', 'a/b', '1', '', undefined, '1/4/4']) {
    assert.throws(() => parseShardSpec(bad), /Invalid shard/, String(bad));
  }
});

test('LPT shards are an exact disjoint union, deterministic and balanced [AC:ci-gate-10x-speedup#AC-1]', () => {
  const files = [...range(60), ...Object.keys(KNOWN_SLOW_MS)];
  for (const count of [1, 2, 4, 7]) {
    const parts = Array.from({ length: count }, (_, i) => shardFilesLpt(files, { index: i + 1, count }));
    const union = parts.flat();
    assert.equal(new Set(union).size, union.length, 'no overlap');
    assert.deepEqual([...union].sort(), [...files].sort(), 'no omission');
    assert.deepEqual(parts, Array.from({ length: count }, (_, i) => shardFilesLpt([...files].reverse(), { index: i + 1, count })));
    for (const part of parts) assert.deepEqual(part, orderLongestFirst(part));
  }
  const weight = (list) => list.reduce((sum, f) => sum + (KNOWN_SLOW_MS[f] ?? 500), 0);
  const totals = [1, 2, 3, 4].map((index) => weight(shardFilesLpt(files, { index, count: 4 })));
  const heaviest = Math.max(...Object.values(KNOWN_SLOW_MS));
  assert.ok(Math.max(...totals) - Math.min(...totals) <= heaviest, `unbalanced: ${totals}`);
  assert.throws(() => shardFilesLpt(['a', 'a'], { index: 1, count: 2 }), /Duplicate/);
  assert.throws(() => shardFilesLpt(['a'], { index: 3, count: 2 }), /Invalid shard/);
});

test('real unit plan shards cover every unit test exactly once [AC:ci-gate-10x-speedup#AC-1]', () => {
  const { unit } = discoverTests();
  const parts = [1, 2, 3, 4].map((index) => shardFilesLpt(unit, { index, count: 4 }));
  assert.deepEqual(parts.flat().sort(), [...unit].sort());
  assert.ok(parts.every((part) => part.length > 0));
});

test('defaultTestConcurrency honours a valid override and clamps otherwise [AC:ci-gate-10x-speedup#AC-6]', () => {
  assert.equal(defaultTestConcurrency(3), 3);
  assert.equal(defaultTestConcurrency('9'), 9);
  for (const bad of [undefined, 0, -1, 1.5, 'x', NaN]) {
    const value = defaultTestConcurrency(bad);
    assert.ok(Number.isInteger(value) && value >= 2 && value <= 6, `${bad} -> ${value}`);
  }
});

const identity = { candidate: 'abc', tree: 'tree', runId: 'run-1', attempt: '1', inputs: 'hash', root: '/repo', node: '22', platform: 'linux', arch: 'x64' };
const lanes = ['unit', 'formal', 'sdk'];

function writeLaneDir(dir, lane, { suffix = lane, coverage = 'coverage.json' } = {}) {
  mkdirSync(join(dir, 'results'), { recursive: true });
  writeFileSync(join(dir, 'results', `${suffix}.xml`), '<testsuites><testsuite tests="1" failures="0"><testcase name="ok"/></testsuite></testsuites>');
  mkdirSync(join(dir, lane === 'sdk' ? 'vitest' : 'node'), { recursive: true });
  if (lane !== 'sdk') {
    mkdirSync(join(dir, 'flaky'));
    writeFileSync(join(dir, 'flaky', `${suffix}.json`), JSON.stringify({ pass: true, firstExitCode: 0, flaky: [], failed: [] }));
  }
  writeFileSync(
    join(dir, lane === 'sdk' ? 'vitest/coverage-final.json' : `node/${coverage}`),
    JSON.stringify(lane === 'sdk' ? { '/repo/src/a.ts': { s: { 0: 1 } } } : { result: [{ url: 'file:///repo/dist/a.js', functions: [] }] })
  );
}

/** unit is a closed 2-shard set; formal and sdk stay single bundles. */
async function shardedFixtures(t, fn) {
  const lib = await library();
  const root = createTempDir(t, 'sharded-bundles-');
  const expected = { unit: ['a.test.js', 'b.test.js', 'c.test.js'], formal: ['formal.test.js'], sdk: ['sdk.test.ts'] };
  const split = [shardFilesLpt(expected.unit, { index: 1, count: 2 }), shardFilesLpt(expected.unit, { index: 2, count: 2 })];
  for (const lane of lanes) {
    if (lane === 'unit') {
      for (const [i, inventory] of split.entries()) {
        const shard = { index: i + 1, count: 2 };
        const dir = join(root, 'unit', `shard-${shard.index}`);
        writeLaneDir(dir, 'unit', { suffix: `unit-shard-${shard.index}-of-2`, coverage: `cov-${shard.index}.json` });
        lib.writeBundle({ directory: dir, lane, identity, inventory, elapsedSeconds: 1 + i, shard });
      }
    } else {
      const dir = join(root, lane);
      writeLaneDir(dir, lane);
      lib.writeBundle({ directory: dir, lane, identity, inventory: expected[lane], elapsedSeconds: 1 });
    }
  }
  await fn({ lib, root, identity, expected, split });
}

const rewriteManifest = (dir, edit) => {
  const file = join(dir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  edit(manifest);
  writeFileSync(file, JSON.stringify(manifest, null, 2));
};

test('closed multi-shard bundles are accepted and coverage is copied without collisions [AC:ci-gate-10x-speedup#AC-1]', (t) =>
  shardedFixtures(t, ({ lib, root, identity, expected }) => {
    const bundles = lib.readBundles({ directory: root, identity, expected });
    assert.deepEqual(bundles.unit.inventory, [...expected.unit].sort());
    assert.equal(bundles.unit.elapsedSeconds, 2);
    assert.deepEqual(bundles.unit.shards.map((s) => [s.shard.index, s.subdir]), [[1, 'shard-1'], [2, 'shard-2']]);
    assert.ok(Object.keys(bundles.unit.shards[0].files).includes('results/unit-shard-1-of-2.xml'));
    const out = join(root, '..', `prepared-${process.pid}-${Date.now()}`);
    try {
      lib.prepareCoverage({ directory: root, output: out, identity, expected });
      assert.deepEqual(readdirSync(join(out, 'node')).sort(), ['formal-coverage.json', 'unit-s1-cov-1.json', 'unit-s2-cov-2.json']);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }));

test('a single shard 1/1 bundle is a closed set of one [AC:ci-gate-10x-speedup#AC-1]', async (t) => {
  const lib = await library();
  const root = createTempDir(t, 'one-shard-');
  const dir = join(root, 'unit', 'only');
  writeLaneDir(dir, 'unit', { suffix: 'unit-shard-1-of-1' });
  lib.writeBundle({ directory: dir, lane: 'unit', identity, inventory: ['a.test.js'], elapsedSeconds: 1, shard: { index: 1, count: 1 } });
  for (const lane of ['formal', 'sdk']) {
    writeLaneDir(join(root, lane), lane);
    lib.writeBundle({ directory: join(root, lane), lane, identity, inventory: [`${lane}.test`], elapsedSeconds: 1 });
  }
  const bundles = lib.readBundles({ directory: root, identity, expected: { unit: ['a.test.js'], formal: ['formal.test'], sdk: ['sdk.test'] } });
  assert.equal(bundles.unit.shards.length, 1);
});

test('writeBundle validates shard identity and shard-named evidence [AC:ci-gate-10x-speedup#AC-1]', async (t) => {
  const lib = await library();
  const root = createTempDir(t, 'bad-shard-');
  writeLaneDir(root, 'unit', { suffix: 'unit-shard-1-of-2' });
  const base = { directory: root, lane: 'unit', identity, inventory: ['a.test.js'], elapsedSeconds: 1 };
  for (const shard of [{ index: 0, count: 2 }, { index: 3, count: 2 }, { index: 1 }, 'x', null]) {
    assert.throws(() => lib.writeBundle({ ...base, shard }), /shard/i);
  }
  // Evidence is named for shard 1/2, so claiming 2/2 or no shard must fail closed.
  assert.throws(() => lib.writeBundle({ ...base, shard: { index: 2, count: 2 } }), /Missing unit JUnit/);
  assert.throws(() => lib.writeBundle(base), /Missing unit JUnit/);
  assert.equal(lib.writeBundle({ ...base, shard: { index: 1, count: 2 } }).shard.count, 2);
});

test('missing, duplicate, tampered, overlapping, extra or wrong-identity shards are rejected [AC:ci-gate-10x-speedup#AC-1]', async (t) => {
  const cases = {
    'missing shard': async ({ root }) => rmSync(join(root, 'unit', 'shard-2'), { recursive: true }),
    'duplicate shard index': async ({ root }) => rewriteManifest(join(root, 'unit', 'shard-2'), (m) => { m.shard.index = 1; }),
    'tampered digest': async ({ root }) => writeFileSync(join(root, 'unit', 'shard-1', 'node', 'cov-1.json'), '{"result":[{"url":"x"}]}'),
    'tampered file set': async ({ root }) => writeFileSync(join(root, 'unit', 'shard-1', 'node', 'extra.json'), '{}'),
    'overlapping inventory': async ({ root, split }) =>
      rewriteManifest(join(root, 'unit', 'shard-2'), (m) => { m.inventory = [...new Set([...m.inventory, split[0][0]])].sort(); }),
    'dropped inventory': async ({ root }) => rewriteManifest(join(root, 'unit', 'shard-2'), (m) => { m.inventory = []; }),
    'extra non-shard file': async ({ root }) => writeFileSync(join(root, 'unit', 'stray.txt'), 'x'),
    'wrong identity': async ({ root }) => rewriteManifest(join(root, 'unit', 'shard-1'), (m) => { m.identity = { ...m.identity, candidate: 'other' }; }),
    'shard count drift': async ({ root }) => rewriteManifest(join(root, 'unit', 'shard-1'), (m) => { m.shard.count = 3; }),
    'wrong lane': async ({ root }) => rewriteManifest(join(root, 'unit', 'shard-1'), (m) => { m.lane = 'formal'; })
  };
  for (const [name, mutate] of Object.entries(cases)) {
    await shardedFixtures(t, async (ctx) => {
      await mutate(ctx);
      assert.throws(() => ctx.lib.readBundles({ directory: ctx.root, identity: ctx.identity, expected: ctx.expected }), Error, name);
    });
  }
  await shardedFixtures(t, ({ lib, root, identity, expected }) => {
    assert.throws(() => lib.readBundles({ directory: root, identity: { ...identity, tree: 'wrong' }, expected }), /identity/i);
    assert.throws(() => lib.readBundles({ directory: root, identity, expected: { ...expected, unit: [...expected.unit, 'd.test.js'] } }), /inventory/i);
  });
});

test('shard failures carry clear messages [AC:ci-gate-10x-speedup#AC-1]', async (t) => {
  await shardedFixtures(t, ({ lib, root, identity, expected }) => {
    rmSync(join(root, 'unit', 'shard-2'), { recursive: true });
    assert.throws(() => lib.readBundles({ directory: root, identity, expected }), /shard count mismatch|Missing unit shard/);
  });
  await shardedFixtures(t, ({ lib, root, identity, expected }) => {
    rewriteManifest(join(root, 'unit', 'shard-2'), (m) => { m.shard.index = 1; });
    assert.throws(() => lib.readBundles({ directory: root, identity, expected }), /Duplicate unit shard index 1/);
  });
  await shardedFixtures(t, ({ lib, root, identity, expected, split }) => {
    rewriteManifest(join(root, 'unit', 'shard-2'), (m) => { m.inventory = [...new Set([...m.inventory, split[0][0]])].sort(); });
    assert.throws(() => lib.readBundles({ directory: root, identity, expected }), /Overlapping unit shard inventory/);
  });
  await shardedFixtures(t, ({ lib, root, identity, expected }) => {
    writeFileSync(join(root, 'unit', 'stray.txt'), 'x');
    assert.throws(() => lib.readBundles({ directory: root, identity, expected }), /non-shard entry/);
  });
});

test('core-unit scope is longest-first and still excludes formal tests [AC:ci-gate-10x-speedup#AC-6]', () => {
  const files = coreUnitFiles();
  assert.deepEqual(files, orderLongestFirst(files));
  assert.ok(files.includes('packages/core/test/model-fallback.test.js'));
  assert.ok(files.includes('apps/daemon/test/composer-hint.test.ts'));
  assert.ok(files.includes('packages/capability-gateway/test/gateway-security.test.js'));
  assert.ok(files.includes('apps/desktop/src/launch-utils.test.ts'));
  assert.ok(files.includes('packages/agent-erp/test/tools.test.js'));
  assert.equal(files.some((file) => file.startsWith('scripts/')), false);
  assert.equal(files[0], 'packages/core/test/routine-strict-precheck.test.js');
  const parts = [1, 2].map((index) => selectCoreUnitFiles(files, { index, count: 2 }));
  assert.deepEqual(parts.flat().sort(), files.slice().sort());
  assert.ok(parts.every((part) => part.some((file) => file.startsWith('packages/core/test/'))));
  const plan = {
    unit: [
      'packages/core/test/a.test.js',
      'scripts/test/x.test.mjs',
      'packages/core/test/model-fallback.test.js',
      'apps/daemon/test/a.test.ts',
      'packages/capability-gateway/test/a.test.js',
      'apps/desktop/src/a.test.ts',
      'packages/agent-sre/test/tools.test.js',
      'packages/agent-loop/src/kernel.test.ts'
    ],
    formal: []
  };
  assert.deepEqual(coreUnitFiles(plan), [
    'packages/core/test/model-fallback.test.js',
    'apps/daemon/test/a.test.ts',
    'apps/desktop/src/a.test.ts',
    'packages/agent-sre/test/tools.test.js',
    'packages/capability-gateway/test/a.test.js',
    'packages/core/test/a.test.js'
  ]);
});

test('core-unit runner executes both suites in parallel and reports any failure [AC:ci-gate-10x-speedup#AC-6]', async () => {
  const sleep = ['-e', 'setTimeout(()=>{},600)'];
  const started = Date.now();
  const results = await Promise.all([runNode('node tests', sleep), runNode('agent-loop vitest', sleep)]);
  const elapsed = Date.now() - started;
  assert.ok(results.every((r) => r.ok));
  assert.ok(elapsed < 1150, `suites ran serially (${elapsed}ms)`);
  const failed = await runNode('vitest', ['-e', 'process.exit(3)']);
  assert.deepEqual(failed, { label: 'vitest', ok: false, detail: 'exit 3' });
  const missing = await runNode('x', [], process.cwd(), process.env, '/nonexistent/node-bin');
  assert.equal(missing.ok, false);
});

test('core-unit main fails when either parallel suite fails [AC:ci-gate-10x-speedup#AC-6]', async () => {
  const { main } = await import('../ci/core-unit.mjs');
  await assert.rejects(() => main({ files: [] }), /scope is empty/);
  // A runner that always exits non-zero must surface as a combined failure, not a hang or a pass.
  await assert.rejects(() => main({ files: ['x.test.js'], concurrency: 2, exec: '/usr/bin/false', cli: 'vitest.mjs' }), /node tests: exit 1; agent-loop vitest: exit 1/);
});

test('discoverTests routes mutation and smoke tests out of unit and formal deterministically and disjointly', () => {
  const first = discoverTests();
  const second = discoverTests();
  assert.deepEqual(first.mutation, [...MUTATION_LANE_TESTS].sort());
  assert.deepEqual(first.smoke, [...SMOKE_LANE_TESTS].sort());
  assert.deepEqual(first.mutation, ['scripts/test/mutation-schemata.test.mjs']);
  assert.deepEqual(first.smoke, ['scripts/test/pnpm-dev-start.test.mjs']);
  for (const moved of [...MUTATION_LANE_TESTS, ...SMOKE_LANE_TESTS]) {
    assert.equal(first.unit.includes(moved), false, `${moved} must not stay in unit`);
    assert.equal(first.formal.includes(moved), false, `${moved} must not stay in formal`);
  }
  const all = [...first.unit, ...first.formal, ...first.mutation, ...first.smoke];
  assert.equal(new Set(all).size, all.length, 'unit, formal, mutation, smoke must be disjoint');
  assert.deepEqual(
    { unit: first.unit, formal: first.formal, mutation: first.mutation, smoke: first.smoke },
    { unit: second.unit, formal: second.formal, mutation: second.mutation, smoke: second.smoke }
  );

  const synthetic = [
    'scripts/test/pnpm-dev-start.test.mjs',
    'scripts/test/unit-sample.test.mjs',
    'scripts/test/mutation-schemata.test.mjs',
    'scripts/test/formal-sample.test.mjs'
  ];
  const sources = {
    'scripts/test/unit-sample.test.mjs': 'export const ok = true;',
    'scripts/test/formal-sample.test.mjs': 'import x from "../formal/verifier.mjs";'
  };
  const forward = partitionTests(synthetic, (file) => sources[file] ?? '');
  const reversed = partitionTests([...synthetic].reverse(), (file) => sources[file] ?? '');
  assert.deepEqual(forward, reversed);
  assert.deepEqual(forward, {
    unit: ['scripts/test/unit-sample.test.mjs'],
    formal: ['scripts/test/formal-sample.test.mjs'],
    mutation: ['scripts/test/mutation-schemata.test.mjs'],
    smoke: ['scripts/test/pnpm-dev-start.test.mjs']
  });

  const formalOnly = `node --test ${FORMAL_REGRESSION_TESTS.join(' ')}`;
  assert.throws(() => discoverTests({ command: formalOnly }), /Missing mutation scope: scripts\/test\/mutation-schemata\.test\.mjs/);
  assert.throws(
    () => discoverTests({ command: `${formalOnly} ${MUTATION_LANE_TESTS.join(' ')}` }),
    /Missing smoke scope: scripts\/test\/pnpm-dev-start\.test\.mjs/
  );
});

const FORMAL_CONCURRENCY = 'scripts/test/session-multiprocess-concurrency-verification.test.mjs';
const FORMAL_MUTATIONS = 'scripts/test/session-multiprocess-concurrency-mutations-verification.test.mjs';
const FORMAL_RESTART = 'scripts/test/session-restart-recovery-verification.test.mjs';
const MERGED_FORMAL_SUBSETS = new Set([
  'scripts/test/session-multiprocess-state-consistency.test.mjs',
  'scripts/test/session-restart-recovery-fix.test.mjs'
]);

function formalTestVariants(formal) {
  const postMerge = formal.filter((file) => !MERGED_FORMAL_SUBSETS.has(file));
  return postMerge.length === formal.length ? [formal] : [formal, postMerge];
}

function shardWeight(list) {
  return list.reduce((sum, file) => sum + (KNOWN_SLOW_MS[file] ?? 500), 0);
}

function assertClosedShards(parts, files) {
  const union = parts.flat();
  assert.equal(new Set(union).size, union.length, 'no overlap');
  assert.deepEqual([...union].sort(), [...files].sort(), 'no omission');
  for (const part of parts) assert.ok(part.length > 0, 'empty shard');
}

function concurrencyCriteria(file) {
  const pattern = /\[AC:session-multiprocess-concurrency-verification#(AC-\d+)\]/g;
  return [...readFileSync(file, 'utf8').matchAll(pattern)].map((match) => match[1]);
}

function assertFormalTwoWay(formal) {
  const parts = [1, 2].map((index) => shardLaneFiles('formal', formal, { index, count: 2 }));
  assertClosedShards(parts, formal);
  const totals = parts.map(shardWeight);
  assert.ok(Math.min(...totals) > 0 && Math.max(...totals) / Math.min(...totals) <= 1.25, `unbalanced ${totals}`);
  const concurrencyShard = parts.findIndex((part) => part.includes(FORMAL_CONCURRENCY));
  const restartShard = parts.findIndex((part) => part.includes(FORMAL_RESTART));
  assert.ok(concurrencyShard >= 0 && restartShard >= 0);
  assert.notEqual(concurrencyShard, restartShard);
  assert.ok(parts.every((part) => part.some((file) => file.startsWith('packages/core/test/'))), 'each formal shard needs in-process package coverage');
}

function assertFormalFourWay(formal) {
  const parts = [1, 2, 3, 4].map((index) => shardLaneFiles('formal', formal, { index, count: 4 }));
  assertClosedShards(parts, formal);
  const homes = new Set([FORMAL_CONCURRENCY, FORMAL_RESTART, FORMAL_MUTATIONS].map((file) => parts.findIndex((part) => part.includes(file))));
  assert.equal(homes.size, 3);
  assert.equal(homes.has(-1), false);
  // With calibrated CI weights, concurrency-verification alone exceeds 105s and must sit isolated on its shard.
  const concurrencyHome = parts.findIndex((part) => part.includes(FORMAL_CONCURRENCY));
  assert.deepEqual(parts[concurrencyHome].filter((file) => !file.startsWith('packages/core/test/')), [FORMAL_CONCURRENCY]);
  assert.ok(Math.max(...parts.filter((_, index) => index !== concurrencyHome).map(shardWeight)) <= 150000);
  // Every formal shard executes at least one in-process core test so pruned V8 coverage is non-empty.
  assert.ok(parts.every((part) => part.some((file) => file.startsWith('packages/core/test/'))), `missing core coverage test: ${JSON.stringify(parts)}`);
  // Order invariance: reversing input yields identical shard assignments.
  assert.deepEqual(
    parts,
    [1, 2, 3, 4].map((index) => shardLaneFiles('formal', [...formal].reverse(), { index, count: 4 }))
  );
}

test('formal 2-way LPT covers every formal file once and separates concurrency from restart [AC:ci-gate-formal-sharding#AC-1]', () => {
  const { formal } = discoverTests();
  for (const variant of formalTestVariants(formal)) assertFormalTwoWay(variant);
});

test('formal 4-way LPT keeps every concurrency criterion and splits the heavy files [AC:ci-gate-tier2-10x#AC-1]', () => {
  const { formal } = discoverTests();
  assert.ok(formal.includes(FORMAL_CONCURRENCY));
  assert.ok(formal.includes(FORMAL_MUTATIONS));
  const ids = [...concurrencyCriteria(FORMAL_CONCURRENCY), ...concurrencyCriteria(FORMAL_MUTATIONS)];
  const expected = Array.from({ length: 15 }, (_, index) => `AC-${index + 1}`);
  assert.deepEqual([...ids].sort((left, right) => Number(left.slice(3)) - Number(right.slice(3))), expected);
  assert.equal(new Set(ids).size, ids.length, 'duplicate concurrency criteria');
  for (const variant of formalTestVariants(formal)) assertFormalFourWay(variant);
});

test('unit 5-way LPT covers every unit file once and stays balanced [AC:ci-gate-tier2-10x#AC-3]', () => {
  const { unit } = discoverTests();
  for (const moved of [...MUTATION_LANE_TESTS, ...SMOKE_LANE_TESTS]) {
    assert.equal(unit.includes(moved), false, `${moved} must be excluded from deskewed unit lane`);
  }
  const parts = [1, 2, 3, 4, 5].map((index) => shardFilesLpt(unit, { index, count: 5 }));
  assertClosedShards(parts, unit);
  const totals = parts.map(shardWeight);
  const heaviest = Math.max(...unit.map((file) => KNOWN_SLOW_MS[file] ?? 500));
  assert.ok(Math.max(...totals) - Math.min(...totals) <= heaviest, `unbalanced ${totals}`);
});

test('formal shard keeps file concurrency at 1 and validation-lane accepts shard 1/2 [AC:ci-gate-formal-sharding#AC-1]', async () => {
  const { resolveCommand } = await import('../ci/retry-failed-tests.mjs');
  const { parseValidationLaneArgs, formalVerificationArgs } = await import('../ci/validation-lane.mjs');
  const command = resolveCommand({ script: 'test:unit', lane: 'formal', shard: parseShardSpec('1/2') }, process.cwd());
  assert.match(command, /--test-concurrency=1(?:\s|$)/);
  assert.doesNotMatch(command, /--test-concurrency=(?:[2-9]|[1-9]\d+)/);
  assert.equal(command.includes(FORMAL_CONCURRENCY), !command.includes(FORMAL_RESTART));
  const sharded = parseValidationLaneArgs(['formal', '--out', 'fresh-out', '--shard', '1/2']);
  assert.deepEqual(sharded.shard, { index: 1, count: 2 });
  assert.equal(formalVerificationArgs(sharded.lane, sharded.shard), null);
  const whole = parseValidationLaneArgs(['formal', '--out', 'fresh-out']);
  assert.deepEqual(formalVerificationArgs(whole.lane, whole.shard), ['scripts/formal/run-formal-regression.mjs', '--verification-only']);
  assert.throws(() => parseValidationLaneArgs(['sdk', '--out', 'fresh-out', '--shard', '1/2']), /unit or formal/);
  assert.throws(() => parseValidationLaneArgs(['unit', '--out', 'fresh-out', '--shard', '0/2']), /Invalid shard/);
  assert.throws(() => resolveCommand({ script: 'test:unit', shard: parseShardSpec('1/2') }, process.cwd()), /unit or formal/);
  assert.throws(() => resolveCommand({ script: 'test:unit', lane: 'other', shard: parseShardSpec('1/2') }, process.cwd()), /unit or formal/);
});

function tempDir(t, prefix) {
  // core-unit's isolated tmp cleanup removes this process's ppeng-t-<pid> base.
  mkdirSync(tmpdir(), { recursive: true });
  return createTempDir(t, prefix);
}

async function formalShardFixtures(t, fn) {
  const lib = await library();
  const root = tempDir(t, 'formal-shards-');
  const formalFiles = ['formal/a.test.mjs', 'formal/b.test.mjs', 'formal/c.test.mjs'];
  const split = [1, 2].map((index) => shardFilesLpt(formalFiles, { index, count: 2 }));
  const expected = { unit: ['unit.test.js'], formal: formalFiles, sdk: ['sdk.test.ts'] };
  for (const lane of ['unit', 'sdk']) {
    const dir = join(root, lane);
    writeLaneDir(dir, lane);
    lib.writeBundle({ directory: dir, lane, identity, inventory: expected[lane], elapsedSeconds: 1 });
  }
  for (const [i, inventory] of split.entries()) {
    const shard = { index: i + 1, count: 2 };
    const dir = join(root, 'formal', `shard-${shard.index}`);
    writeLaneDir(dir, 'formal', { suffix: `formal-shard-${shard.index}-of-2`, coverage: 'coverage.json' });
    writeFileSync(join(dir, 'node', 'coverage.json'), JSON.stringify({ result: [{ url: `file:///repo/dist/formal-${shard.index}.js`, functions: [{ name: `f${shard.index}` }] }] }));
    lib.writeBundle({ directory: dir, lane: 'formal', identity, inventory, elapsedSeconds: i + 1, shard });
  }
  await fn({ lib, root, identity, expected, split });
}

test('closed formal shard bundles merge without coverage collisions and keep a single formal bundle valid [AC:ci-gate-formal-sharding#AC-2]', async (t) => {
  await formalShardFixtures(t, ({ lib, root, identity, expected }) => {
    const bundles = lib.readBundles({ directory: root, identity, expected });
    assert.deepEqual(bundles.formal.inventory, [...expected.formal].sort());
    assert.equal(bundles.formal.shards.length, 2);
    assert.equal(bundles.formal.shard, undefined);
    const out = join(root, 'prepared');
    lib.prepareCoverage({ directory: root, output: out, identity, expected });
    const names = readdirSync(join(out, 'node')).sort();
    assert.deepEqual(names, ['formal-s1-coverage.json', 'formal-s2-coverage.json', 'unit-coverage.json']);
    assert.notEqual(readFileSync(join(out, 'node', 'formal-s1-coverage.json'), 'utf8'), readFileSync(join(out, 'node', 'formal-s2-coverage.json'), 'utf8'));
    assert.match(readFileSync(join(out, 'node', 'formal-s1-coverage.json'), 'utf8'), /formal-1/);
    assert.match(readFileSync(join(out, 'node', 'formal-s2-coverage.json'), 'utf8'), /formal-2/);
  });
  const lib = await library();
  const root = tempDir(t, 'formal-single-');
  const single = { unit: ['unit.test.js'], formal: ['formal.test.js'], sdk: ['sdk.test.ts'] };
  for (const lane of lanes) {
    writeLaneDir(join(root, lane), lane);
    lib.writeBundle({ directory: join(root, lane), lane, identity, inventory: single[lane], elapsedSeconds: 3 });
  }
  const bundles = lib.readBundles({ directory: root, identity, expected: single });
  assert.equal(bundles.formal.shards, undefined);
  assert.deepEqual(bundles.formal.inventory, single.formal);
});

test('formal shard gaps, overlap, identity drift, digest tamper and sdk shards fail closed [AC:ci-gate-formal-sharding#AC-2]', async (t) => {
  const cases = {
    'missing shard': async ({ root }) => rmSync(join(root, 'formal', 'shard-2'), { recursive: true }),
    'duplicate shard index': async ({ root }) => rewriteManifest(join(root, 'formal', 'shard-2'), (m) => { m.shard.index = 1; }),
    'shard count drift': async ({ root }) => rewriteManifest(join(root, 'formal', 'shard-1'), (m) => { m.shard.count = 4; }),
    'overlapping inventory': async ({ root, split }) =>
      rewriteManifest(join(root, 'formal', 'shard-2'), (m) => { m.inventory = [...new Set([...m.inventory, split[0][0]])].sort(); }),
    'omitted formal file': async ({ root }) => rewriteManifest(join(root, 'formal', 'shard-2'), (m) => { m.inventory = []; }),
    'tampered digest': async ({ root }) => writeFileSync(join(root, 'formal', 'shard-1', 'node', 'coverage.json'), '{"result":[{"url":"tampered"}]}'),
    'candidate drift': async ({ root }) => rewriteManifest(join(root, 'formal', 'shard-1'), (m) => { m.identity = { ...m.identity, candidate: 'other' }; }),
    'attempt drift': async ({ root }) => rewriteManifest(join(root, 'formal', 'shard-1'), (m) => { m.identity = { ...m.identity, attempt: '9' }; }),
    'inputs drift': async ({ root }) => rewriteManifest(join(root, 'formal', 'shard-1'), (m) => { m.identity = { ...m.identity, inputs: 'other-hash' }; })
  };
  for (const [name, mutate] of Object.entries(cases)) {
    await formalShardFixtures(t, async (ctx) => {
      await mutate(ctx);
      assert.throws(() => ctx.lib.readBundles({ directory: ctx.root, identity: ctx.identity, expected: ctx.expected }), Error, name);
    });
  }
  const lib = await library();
  const sdkDir = tempDir(t, 'sdk-shard-');
  writeLaneDir(sdkDir, 'sdk', { suffix: 'sdk-shard-1-of-2' });
  assert.throws(() => lib.writeBundle({ directory: sdkDir, lane: 'sdk', identity, inventory: ['sdk.test.ts'], elapsedSeconds: 1, shard: { index: 1, count: 2 } }), /shard/i);
  const nested = tempDir(t, 'sdk-nested-shard-');
  for (const lane of ['unit', 'formal']) {
    writeLaneDir(join(nested, lane), lane);
    lib.writeBundle({ directory: join(nested, lane), lane, identity, inventory: [`${lane}.test`], elapsedSeconds: 1 });
  }
  const sdkShard = join(nested, 'sdk', 'shard-1');
  writeLaneDir(sdkShard, 'sdk', { suffix: 'sdk-shard-1-of-1' });
  writeFileSync(join(sdkShard, 'manifest.json'), JSON.stringify({ schema: 1, lane: 'sdk', identity, inventory: ['sdk.test.ts'], elapsedSeconds: 1, shard: { index: 1, count: 1 }, files: {} }));
  assert.throws(() => lib.readBundles({ directory: nested, identity, expected: { unit: ['unit.test'], formal: ['formal.test'], sdk: ['sdk.test.ts'] } }), /sdk/);
});
