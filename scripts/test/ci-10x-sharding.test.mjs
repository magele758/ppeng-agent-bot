import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  KNOWN_SLOW_MS,
  defaultTestConcurrency,
  orderLongestFirst,
  parseShardSpec,
  shardFilesLpt
} from '../ci/lpt-shard.mjs';
import { runNode, coreUnitFiles } from '../ci/core-unit.mjs';
import { discoverTests } from '../ci/test-partition.mjs';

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
async function shardedFixtures(fn) {
  const lib = await library();
  const root = mkdtempSync(join(tmpdir(), 'sharded-bundles-'));
  const expected = { unit: ['a.test.js', 'b.test.js', 'c.test.js'], formal: ['formal.test.js'], sdk: ['sdk.test.ts'] };
  const split = [shardFilesLpt(expected.unit, { index: 1, count: 2 }), shardFilesLpt(expected.unit, { index: 2, count: 2 })];
  try {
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
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const rewriteManifest = (dir, edit) => {
  const file = join(dir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  edit(manifest);
  writeFileSync(file, JSON.stringify(manifest, null, 2));
};

test('closed multi-shard bundles are accepted and coverage is copied without collisions [AC:ci-gate-10x-speedup#AC-1]', () =>
  shardedFixtures(({ lib, root, identity, expected }) => {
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

test('a single shard 1/1 bundle is a closed set of one [AC:ci-gate-10x-speedup#AC-1]', async () => {
  const lib = await library();
  const root = mkdtempSync(join(tmpdir(), 'one-shard-'));
  try {
    const dir = join(root, 'unit', 'only');
    writeLaneDir(dir, 'unit', { suffix: 'unit-shard-1-of-1' });
    lib.writeBundle({ directory: dir, lane: 'unit', identity, inventory: ['a.test.js'], elapsedSeconds: 1, shard: { index: 1, count: 1 } });
    for (const lane of ['formal', 'sdk']) {
      writeLaneDir(join(root, lane), lane);
      lib.writeBundle({ directory: join(root, lane), lane, identity, inventory: [`${lane}.test`], elapsedSeconds: 1 });
    }
    const bundles = lib.readBundles({ directory: root, identity, expected: { unit: ['a.test.js'], formal: ['formal.test'], sdk: ['sdk.test'] } });
    assert.equal(bundles.unit.shards.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('writeBundle validates shard identity and shard-named evidence [AC:ci-gate-10x-speedup#AC-1]', async () => {
  const lib = await library();
  const root = mkdtempSync(join(tmpdir(), 'bad-shard-'));
  try {
    writeLaneDir(root, 'unit', { suffix: 'unit-shard-1-of-2' });
    const base = { directory: root, lane: 'unit', identity, inventory: ['a.test.js'], elapsedSeconds: 1 };
    for (const shard of [{ index: 0, count: 2 }, { index: 3, count: 2 }, { index: 1 }, 'x', null]) {
      assert.throws(() => lib.writeBundle({ ...base, shard }), /shard/i);
    }
    // Evidence is named for shard 1/2, so claiming 2/2 or no shard must fail closed.
    assert.throws(() => lib.writeBundle({ ...base, shard: { index: 2, count: 2 } }), /Missing unit JUnit/);
    assert.throws(() => lib.writeBundle(base), /Missing unit JUnit/);
    assert.equal(lib.writeBundle({ ...base, shard: { index: 1, count: 2 } }).shard.count, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('missing, duplicate, tampered, overlapping, extra or wrong-identity shards are rejected [AC:ci-gate-10x-speedup#AC-1]', async () => {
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
    await shardedFixtures(async (ctx) => {
      await mutate(ctx);
      assert.throws(() => ctx.lib.readBundles({ directory: ctx.root, identity: ctx.identity, expected: ctx.expected }), Error, name);
    });
  }
  await shardedFixtures(({ lib, root, identity, expected }) => {
    assert.throws(() => lib.readBundles({ directory: root, identity: { ...identity, tree: 'wrong' }, expected }), /identity/i);
    assert.throws(() => lib.readBundles({ directory: root, identity, expected: { ...expected, unit: [...expected.unit, 'd.test.js'] } }), /inventory/i);
  });
});

test('shard failures carry clear messages [AC:ci-gate-10x-speedup#AC-1]', async () => {
  await shardedFixtures(({ lib, root, identity, expected }) => {
    rmSync(join(root, 'unit', 'shard-2'), { recursive: true });
    assert.throws(() => lib.readBundles({ directory: root, identity, expected }), /shard count mismatch|Missing unit shard/);
  });
  await shardedFixtures(({ lib, root, identity, expected }) => {
    rewriteManifest(join(root, 'unit', 'shard-2'), (m) => { m.shard.index = 1; });
    assert.throws(() => lib.readBundles({ directory: root, identity, expected }), /Duplicate unit shard index 1/);
  });
  await shardedFixtures(({ lib, root, identity, expected, split }) => {
    rewriteManifest(join(root, 'unit', 'shard-2'), (m) => { m.inventory = [...new Set([...m.inventory, split[0][0]])].sort(); });
    assert.throws(() => lib.readBundles({ directory: root, identity, expected }), /Overlapping unit shard inventory/);
  });
  await shardedFixtures(({ lib, root, identity, expected }) => {
    writeFileSync(join(root, 'unit', 'stray.txt'), 'x');
    assert.throws(() => lib.readBundles({ directory: root, identity, expected }), /non-shard entry/);
  });
});

test('core-unit scope is longest-first and still excludes formal tests [AC:ci-gate-10x-speedup#AC-6]', () => {
  const files = coreUnitFiles();
  assert.deepEqual(files, orderLongestFirst(files));
  assert.ok(files.includes('packages/core/test/model-fallback.test.js'));
  assert.equal(files[0], 'packages/core/test/model-fallback.test.js');
  const plan = { unit: ['packages/core/test/a.test.js', 'scripts/test/x.test.mjs', 'packages/core/test/model-fallback.test.js'], formal: [] };
  assert.deepEqual(coreUnitFiles(plan), ['packages/core/test/model-fallback.test.js', 'packages/core/test/a.test.js']);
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
