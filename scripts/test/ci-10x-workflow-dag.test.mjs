import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import { paintV8Functions } from '../crap/crap-lib.mjs';
import { pruneV8CoverageDir } from '../ci/prune-v8-coverage.mjs';
import { git, baseRevision } from '../ci/base-revision.mjs';
import { sanitizeScriptEnv } from '../spawn-utils.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const workflow = (name) => parse(readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
const crapSource = readFileSync(new URL('../crap/crap-gate.mjs', import.meta.url), 'utf8');

function loadReadBlobs() {
  const start = crapSource.indexOf('function readBlobs');
  const end = crapSource.indexOf('\nfunction fmtPct');
  assert.ok(start >= 0 && end > start);
  return new Function('spawnSync', 'ROOT', 'sanitizeScriptEnv', `${crapSource.slice(start, end)}\nreturn readBlobs;`)(
    spawnSync, ROOT, sanitizeScriptEnv,
  );
}

function script(url, count) {
  return {
    url,
    functions: [{
      functionName: 'kept',
      ranges: [
        { startOffset: 0, endOffset: 24, count },
        { startOffset: 4, endOffset: 9, count: 0 },
      ],
    }],
  };
}

function paintHex(entry) {
  return Buffer.from(paintV8Functions(entry.functions, 24)).toString('hex');
}

test('pruneV8CoverageDir drops source-map-cache and non-repo scripts without changing coverage [AC:ci-gate-10x-speedup#AC-2]', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'v8-prune-'));
  const cov = path.join(root, 'node');
  mkdirSync(cov);
  const keptPaths = [
    path.join(root, 'packages/core/dist/index.js'),
    path.join(root, 'packages/core/src/kept.ts'),
    path.join(root, 'apps/daemon/src/main.ts'),
    path.join(root, 'apps/cli/src/main.ts'),
    path.join(root, 'apps/web-console/lib/nav.tsx'),
  ];
  const droppedPaths = [
    path.join(root, 'node_modules/leftpad/index.js'),
    path.join(root, 'node_modules/pkg/dist/index.js'),
    path.join(root, 'packages/core/src/kept.test.ts'),
    path.join(root, 'packages/core/src/kept.spec.tsx'),
    path.join(root, 'packages/core/src/kept.d.ts'),
    path.join(root, 'apps/web-console/kept.test.tsx'),
    path.join(root, 'packages/core/test/outside.ts'),
  ];
  const kept = keptPaths.map((file, index) => script(pathToFileURL(file).href, index + 1));
  const dropped = [
    ...droppedPaths.map((file) => script(pathToFileURL(file).href, 9)),
    script('node:internal/bootstrap/realm', 3),
    { url: 12, functions: [{ ranges: [{ startOffset: 0, endOffset: 1, count: 1 }] }] },
  ];
  const cache = { blob: 'x'.repeat(80_000) };
  writeFileSync(path.join(cov, 'coverage-a.json'), JSON.stringify({ result: [...kept, ...dropped], 'source-map-cache': cache }));
  writeFileSync(path.join(cov, 'coverage-b.json'), JSON.stringify({
    result: [script('node:internal/per_context/primordials', 1), script(pathToFileURL(droppedPaths[0]).href, 1)],
    'source-map-cache': cache,
  }));
  const before = new Map(kept.map((entry) => [entry.url, paintHex(entry)]));
  const stats = pruneV8CoverageDir(cov, root);
  assert.equal(stats.filesProcessed, 2);
  assert.equal(stats.filesRemoved, 1);
  assert.ok(stats.bytesAfter < stats.bytesBefore);
  assert.equal(readdirSync(cov).sort().join(','), 'coverage-a.json');
  const data = JSON.parse(readFileSync(path.join(cov, 'coverage-a.json'), 'utf8'));
  assert.deepEqual(Object.keys(data), ['result']);
  assert.equal(data.result.length, kept.length);
  assert.deepEqual(data.result.map((entry) => entry.url), kept.map((entry) => entry.url));
  for (const entry of data.result) assert.equal(paintHex(entry), before.get(entry.url));
  assert.doesNotMatch(readFileSync(path.join(cov, 'coverage-a.json'), 'utf8'), /source-map-cache|node_modules|node:internal/);

  const empty = path.join(root, 'empty');
  mkdirSync(empty);
  writeFileSync(path.join(empty, 'only.json'), JSON.stringify({ result: [script('node:internal/bootstrap/realm', 1)], 'source-map-cache': cache }));
  const keptEmpty = pruneV8CoverageDir(empty, root);
  assert.equal(keptEmpty.filesRemoved, 0);
  assert.equal(keptEmpty.filesProcessed, 1);
  assert.ok(keptEmpty.bytesAfter < keptEmpty.bytesBefore);
  assert.deepEqual(JSON.parse(readFileSync(path.join(empty, 'only.json'), 'utf8')), { result: [] });
  rmSync(root, { recursive: true, force: true });
});

test('CRAP baseline blobs come from one cat-file batch and match git show [AC:ci-gate-10x-speedup#AC-2]', () => {
  assert.match(crapSource, /const SOURCE_ROOTS = \['packages\/\*\/src', 'apps\/daemon\/src', 'apps\/cli\/src', 'apps\/web-console'\]/);
  assert.match(crapSource, /compareBaselines/);
  assert.match(crapSource, /DEFAULT_THRESHOLD/);
  assert.match(crapSource, /file\.includes\(`\$\{path\.sep\}node_modules\$\{path\.sep\}`\)\) continue;/);
  assert.equal(crapSource.split("['cat-file', '--batch']").length - 1, 1);
  assert.match(crapSource, /const baseSources = readBlobs\(base, baseWeb\)/);
  assert.doesNotMatch(crapSource, /git\(ROOT, \['show', base \+ ':' \+ file\]\)/);
  const base = baseRevision(ROOT);
  assert.ok(base);
  const baseWeb = git(ROOT, ['ls-tree', '-r', '--name-only', base, '--', 'apps/web-console']).split('\n')
    .filter((file) => /\.tsx?$/.test(file) && !/\.(test|spec)\.tsx?$/.test(file) && !file.endsWith('.d.ts'));
  assert.ok(baseWeb.length > 100);
  const blobs = loadReadBlobs()(base, baseWeb);
  assert.equal(blobs.length, baseWeb.length);
  for (let i = 0; i < baseWeb.length; i++) {
    assert.equal(blobs[i], git(ROOT, ['show', `${base}:${baseWeb[i]}`]), baseWeb[i]);
  }
});

function cacheBeforeBuild(steps, buildName) {
  const cache = steps.findIndex((step) => String(step.uses ?? '').startsWith('actions/cache@v4'));
  const build = steps.findIndex((step) => step.name === buildName && step.run === 'pnpm run build');
  assert.ok(cache >= 0 && build >= 0 && cache < build, buildName);
  const step = steps[cache];
  assert.equal(step.with.path, 'apps/web-console/.next/cache');
  assert.equal(step.with.key, "nextjs-${{ runner.os }}-${{ hashFiles('pnpm-lock.yaml') }}-${{ hashFiles('apps/web-console/**') }}");
  assert.match(String(step.with['restore-keys']), /nextjs-\$\{\{ runner\.os \}\}-\$\{\{ hashFiles\('pnpm-lock\.yaml'\) \}\}-/);
  return step;
}

test('unit shards run beside CRAP and diagnostics reuse the workspace build cache [AC:ci-gate-10x-speedup#AC-5] [AC:ci-gate-10x-speedup#AC-7]', () => {
  const jobs = workflow('release-gate').jobs;
  for (const lane of ['unit', 'formal', 'sdk']) assert.equal(jobs[lane].needs, undefined, lane);
  assert.equal(jobs.formal.uses, './.github/workflows/formal-only.yml');
  assert.equal(jobs.unit.strategy['fail-fast'], false);
  assert.deepEqual(jobs.unit.strategy.matrix.shard, [1, 2, 3, 4]);
  assert.equal(jobs.unit.name, 'Functional unit tests + coverage (${{ matrix.shard }}/4)');
  const steps = jobs.unit.steps;
  const preflight = steps.findIndex((step) => (step.run ?? '').includes('reviewed-verification-inputs.mjs'));
  const lane = steps.findIndex((step) => step.name === 'Run unit coverage lane');
  assert.ok(preflight >= 0 && preflight < lane);
  assert.match(steps[lane].run, /mkdir -p "\$RUNNER_TEMP\/validation"/);
  assert.match(steps[lane].run, /validation-lane\.mjs unit --out "\$RUNNER_TEMP\/validation\/unit-shard-\$\{\{ matrix\.shard \}\}" --shard "\$\{\{ matrix\.shard \}\}\/4"/);
  const runs = Object.values(jobs).flatMap((job) => job.steps ?? []).map((step) => step.run ?? '');
  assert.equal(runs.filter((run) => run.includes('validation-lane.mjs unit --out')).length, 1);
  const uploads = steps.filter((step) => String(step.uses ?? '').startsWith('actions/upload-artifact@'));
  assert.equal(uploads[0].with.name, 'validation-unit-shard-${{ matrix.shard }}-of-4');
  assert.equal(uploads[0].with.path, '${{ runner.temp }}/validation/unit-shard-${{ matrix.shard }}');
  assert.equal(uploads[1].with.name, 'acceptance-results-unit-${{ matrix.shard }}');
  assert.equal(uploads[1].with.path, '${{ runner.temp }}/validation/unit-shard-${{ matrix.shard }}/results');
  const requireLane = steps.find((step) => (step.run ?? '').includes('require-nonempty-artifacts.mjs'));
  assert.match(requireLane.run, /"\$RUNNER_TEMP\/validation\/unit-shard-\$\{\{ matrix\.shard \}\}"/);
  assert.match(requireLane.run, /"\$RUNNER_TEMP\/validation\/unit-shard-\$\{\{ matrix\.shard \}\}\/results"/);

  assert.deepEqual(jobs.crap.needs, ['unit', 'formal', 'sdk']);
  const download = jobs.crap.steps.find((step) => step.name === 'Download unit coverage');
  assert.equal(download.with.pattern, 'validation-unit-shard-*');
  assert.equal(download.with.path, '${{ runner.temp }}/validation/unit');
  assert.equal(download.with['merge-multiple'], undefined);
  assert.equal(download.with.name, undefined);

  assert.deepEqual(jobs.acceptance.needs, ['tests', 'unit', 'formal', 'sdk', 'browser']);
  assert.equal(jobs.acceptance.needs.includes('crap'), false);
  for (const name of ['remote-model-smoke', 'harness', 'compact-ab']) {
    assert.deepEqual(jobs[name].needs, ['tests', 'browser', 'secrets-gate'], name);
  }
  assert.deepEqual([...jobs.gate.needs].sort(), ['acceptance', 'browser', 'compact-ab', 'crap', 'formal', 'harness', 'mutation', 'remote-model-smoke', 'sdk', 'secrets-gate', 'soak-performance', 'tests', 'unit']);
  assert.equal(jobs.gate.if, '${{ !cancelled() }}');
  const smoke = jobs['remote-model-smoke'].steps.map((step) => step.run ?? '').join('\n');
  assert.match(smoke, /node scripts\/build-workspace\.mjs/);
  assert.doesNotMatch(smoke, /pnpm run build/);
  assert.match(jobs.tests.steps.map((step) => step.run ?? '').join('\n'), /pnpm run build/);
  assert.match(jobs.browser.steps.map((step) => step.run ?? '').join('\n'), /pnpm run build/);
  cacheBeforeBuild(jobs.tests.steps, 'TypeScript build');
  cacheBeforeBuild(jobs.browser.steps, 'TypeScript build');

  const compact = workflow('compact-ab').jobs['compact-ab-eval'];
  assert.equal(compact['continue-on-error'], true);
  const compactRuns = compact.steps.map((step) => step.run ?? '').join('\n');
  assert.match(compactRuns, /node scripts\/build-workspace\.mjs/);
  assert.doesNotMatch(compactRuns, /pnpm run build/);

  const health = workflow('ci').jobs['main-health'];
  assert.equal(health.name, 'Main full health');
  cacheBeforeBuild(health.steps, 'Build Lab candidate');

  const formal = workflow('formal-only').jobs.formal;
  assert.equal(formal.name, 'Formal + real process verification');
  assert.match(formal.steps.map((step) => step.run ?? '').join('\n'), /validation-lane\.mjs formal --out/);
  assert.equal(formal.strategy, undefined);
});
