import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createTempDir } from './helpers/create-temp-dir.mjs';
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

test('pruneV8CoverageDir drops source-map-cache and non-repo scripts without changing coverage [AC:ci-gate-10x-speedup#AC-2]', (t) => {
  const root = createTempDir(t, 'v8-prune-');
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
});

test('pruneV8CoverageDir removes truncated V8 files when valid repo coverage exists and fails closed otherwise [AC:ci-gate-10x-speedup#AC-2]', (t) => {
  const root = createTempDir(t, 'v8-prune-truncated-');
  const mixed = path.join(root, 'mixed');
  mkdirSync(mixed);
  const keptUrl = pathToFileURL(path.join(root, 'packages/core/dist/index.js')).href;
  writeFileSync(path.join(mixed, 'valid.json'), JSON.stringify({ result: [script(keptUrl, 2)] }));
  writeFileSync(path.join(mixed, 'killed-empty.json'), '');
  writeFileSync(path.join(mixed, 'killed-partial.json'), '{"result":[{"url":"file:///broken');

  const stats = pruneV8CoverageDir(mixed, root);
  assert.equal(stats.filesProcessed, 3);
  assert.equal(stats.filesRemoved, 2);
  assert.equal(stats.truncatedRemoved, 2);
  assert.equal(readdirSync(mixed).sort().join(','), 'valid.json');
  const remaining = JSON.parse(readFileSync(path.join(mixed, 'valid.json'), 'utf8'));
  assert.deepEqual(remaining.result.map((entry) => entry.url), [keptUrl]);

  const onlyTruncated = path.join(root, 'only-truncated');
  mkdirSync(onlyTruncated);
  writeFileSync(path.join(onlyTruncated, 'killed-empty.json'), '');
  assert.throws(() => pruneV8CoverageDir(onlyTruncated, root), SyntaxError);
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

test('unit shards run beside CRAP and diagnostics reuse the workspace build cache [AC:ci-gate-10x-speedup#AC-5] [AC:ci-gate-10x-speedup#AC-7] [AC:ci-gate-tier2-10x#AC-2] [AC:ci-gate-tier2-10x#AC-4]', () => {
  const jobs = workflow('release-gate').jobs;
  for (const lane of ['unit', 'formal', 'sdk']) assert.equal(jobs[lane].needs, undefined, lane);
  assert.equal(jobs.formal.uses, './.github/workflows/formal-only.yml');
  assert.equal(jobs.formal.with.run_verify, false);
  assert.equal(jobs.unit.strategy['fail-fast'], false);
  assert.deepEqual(jobs.unit.strategy.matrix.shard, [1, 2, 3, 4, 5]);
  assert.equal(jobs.unit.name, 'Functional unit tests + coverage (${{ matrix.shard }}/5)');
  const steps = jobs.unit.steps;
  const preflight = steps.findIndex((step) => (step.run ?? '').includes('reviewed-verification-inputs.mjs'));
  const lane = steps.findIndex((step) => step.name === 'Run unit coverage lane');
  assert.ok(preflight >= 0 && preflight < lane);
  assert.match(steps[lane].run, /mkdir -p "\$RUNNER_TEMP\/validation"/);
  assert.match(steps[lane].run, /validation-lane\.mjs unit --out "\$RUNNER_TEMP\/validation\/unit-shard-\$\{\{ matrix\.shard \}\}" --shard "\$\{\{ matrix\.shard \}\}\/5"/);
  const runs = Object.values(jobs).flatMap((job) => job.steps ?? []).map((step) => step.run ?? '');
  assert.equal(runs.filter((run) => run.includes('validation-lane.mjs unit --out')).length, 1);
  const uploads = steps.filter((step) => String(step.uses ?? '').startsWith('actions/upload-artifact@'));
  assert.equal(uploads[0].with.name, 'validation-unit-shard-${{ matrix.shard }}-of-5');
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

  assert.deepEqual(jobs.acceptance.needs, ['tests', 'unit', 'formal', 'sdk', 'browser', 'e2e-mocked', 'e2e-real', 'mutation']);
  assert.equal(jobs.acceptance.needs.includes('crap'), false);
  assert.deepEqual(jobs['remote-model-smoke'].needs, ['tests', 'browser', 'secrets-gate', 'sdk'], 'remote-model-smoke');
  for (const name of ['harness', 'compact-ab']) {
    assert.deepEqual(jobs[name].needs, ['tests', 'browser', 'secrets-gate'], name);
  }
  assert.deepEqual([...jobs.gate.needs].sort(), ['acceptance', 'browser', 'compact-ab', 'crap', 'e2e-mocked', 'e2e-real', 'formal', 'formal-verify', 'harness', 'mutation', 'remote-model-smoke', 'sdk', 'secrets-gate', 'soak-performance', 'tests', 'unit']);
  assert.deepEqual(jobs['formal-verify'].needs, ['formal', 'sdk']);
  assert.equal(jobs['formal-verify'].uses, './.github/workflows/formal-verify.yml');
  assert.equal(jobs['formal-verify'].with.use_workspace_dist, true);
  assert.equal(jobs['formal-verify'].needs.includes('crap'), false);
  assert.equal(jobs.crap.needs.includes('formal-verify'), false);
  assert.equal(jobs.acceptance.needs.includes('formal-verify'), false);
  const sdkSteps = jobs.sdk.steps;
  const sdkBuildAt = sdkSteps.findIndex((step) => step.name === 'TypeScript build (workspace packages)');
  const distUploadAt = sdkSteps.findIndex((step) => step.name === 'Upload workspace-dist');
  const sdkLaneAt = sdkSteps.findIndex((step) => step.name === 'Run sdk coverage lane');
  assert.ok(sdkBuildAt >= 0 && distUploadAt > sdkBuildAt && sdkLaneAt > distUploadAt);
  assert.equal(String(sdkSteps[distUploadAt].uses), 'actions/upload-artifact@v4');
  assert.equal(sdkSteps[distUploadAt].with.name, 'workspace-dist');
  assert.equal(sdkSteps[distUploadAt].with['if-no-files-found'], 'error');
  assert.match(sdkSteps[distUploadAt].with.path, /packages\/\*\/dist\//);
  assert.match(sdkSteps[distUploadAt].with.path, /apps\/\*\/dist\//);
  const crapDist = jobs.crap.steps.find((step) => step.name === 'Download pre-built workspace dist');
  assert.equal(crapDist.uses, 'actions/download-artifact@v4');
  assert.equal(crapDist.with.name, 'workspace-dist');
  assert.equal(crapDist.with.path, '.');
  assert.equal(crapDist['continue-on-error'], undefined);
  assert.equal(jobs.crap.steps.some((step) => String(step.run ?? '').includes('build-workspace.mjs')), false);
  const reusable = workflow('formal-verify');
  assert.equal(reusable.on.workflow_call.inputs.use_workspace_dist.type, 'boolean');
  assert.equal(reusable.on.workflow_call.inputs.use_workspace_dist.default, false);
  const reusableSteps = reusable.jobs.verify.steps;
  const reusableDist = reusableSteps.find((step) => step.name === 'Download pre-built workspace dist');
  const reusableBuild = reusableSteps.find((step) => step.name === 'TypeScript build (workspace packages)');
  assert.equal(reusableDist.if, '${{ inputs.use_workspace_dist }}');
  assert.equal(reusableDist.with.name, 'workspace-dist');
  assert.equal(reusableDist.with.path, '.');
  assert.equal(reusableDist['continue-on-error'], undefined);
  assert.equal(reusableBuild.if, '${{ !inputs.use_workspace_dist }}');
  assert.equal(reusableBuild.run, 'node scripts/build-workspace.mjs');
  assert.equal(jobs.gate.if, '${{ !cancelled() }}');
  const smokeDist = jobs['remote-model-smoke'].steps.find((step) => step.name === 'Download pre-built workspace dist');
  assert.equal(smokeDist.uses, 'actions/download-artifact@v4');
  assert.equal(smokeDist.with.name, 'workspace-dist');
  const smoke = jobs['remote-model-smoke'].steps.map((step) => step.run ?? '').join('\n');
  assert.doesNotMatch(smoke, /pnpm run build/);
  assert.doesNotMatch(smoke, /build-workspace\.mjs/);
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
  assert.equal(formal.strategy['fail-fast'], false);
  assert.deepEqual(formal.strategy.matrix.shard, [1, 2, 3, 4]);
  assert.match(formal.steps.map((step) => step.run ?? '').join('\n'), /validation-lane\.mjs formal --out/);
  assert.equal(workflow('formal-only').on.workflow_call.inputs.run_verify.default, true);
});

test('formal shards merge in verify and hardline stays a 4-way single-module matrix [AC:ci-gate-formal-sharding#AC-3] [AC:ci-gate-formal-sharding#AC-5] [AC:ci-gate-tier2-10x#AC-3]', () => {
  const formalJobs = workflow('formal-only').jobs;
  const formal = formalJobs.formal;
  assert.equal(formal.name, 'Formal + real process verification (${{ matrix.shard }}/4)');
  assert.equal(formal.strategy['fail-fast'], false);
  assert.deepEqual(formal.strategy.matrix.shard, [1, 2, 3, 4]);
  assert.doesNotMatch(JSON.stringify(formal.env ?? {}), /runner\./);
  const lane = formal.steps.find((step) => step.name === 'Run formal coverage lane');
  assert.match(lane.run, /mkdir -p "\$RUNNER_TEMP\/validation"/);
  assert.match(lane.run, /validation-lane\.mjs formal --out "\$RUNNER_TEMP\/validation\/formal-shard-\$\{\{ matrix\.shard \}\}" --shard "\$\{\{ matrix\.shard \}\}\/4"/);
  assert.match(String(lane.env?.CI_VERIFICATION_EVIDENCE_DIR ?? ''), /runner\.temp/);
  const uploads = formal.steps.filter((step) => String(step.uses ?? '').startsWith('actions/upload-artifact@'));
  assert.equal(uploads[0].with.name, 'validation-formal-shard-${{ matrix.shard }}-of-4');
  assert.equal(uploads[0].with.path, '${{ runner.temp }}/validation/formal-shard-${{ matrix.shard }}');
  assert.equal(uploads[1].with.name, 'acceptance-results-formal-${{ matrix.shard }}');
  assert.equal(uploads[1].with.path, '${{ runner.temp }}/validation/formal-shard-${{ matrix.shard }}/results');
  assert.equal(uploads[2].with.name, 'verification-reuse-evidence-${{ matrix.shard }}');
  assert.equal(uploads[2].with.path, '${{ runner.temp }}/verification-evidence/');
  const requireLane = formal.steps.find((step) => String(step.run ?? '').includes('require-nonempty-artifacts.mjs'));
  assert.match(requireLane.run, /"\$RUNNER_TEMP\/validation\/formal-shard-\$\{\{ matrix\.shard \}\}"/);
  assert.match(requireLane.run, /"\$RUNNER_TEMP\/validation\/formal-shard-\$\{\{ matrix\.shard \}\}\/results"/);
  assert.doesNotMatch(requireLane.run, /coverage\/formal/);

  const caller = formalJobs.verify;
  assert.equal(caller.needs, 'formal');
  assert.equal(caller.uses, './.github/workflows/formal-verify.yml');
  assert.match(String(caller.if), /inputs\.run_verify/);
  assert.equal(caller.with, undefined);
  const verify = workflow('formal-verify').jobs.verify;
  assert.equal(verify.name, 'Formal verification reports (merged evidence)');
  assert.equal(verify.steps.some((step) => String(step.run ?? '').includes('reviewed-verification-inputs.mjs')), false);
  const download = verify.steps.find((step) => step.name === 'Download shard verification evidence');
  assert.equal(download.uses, 'actions/download-artifact@v4');
  assert.equal(download.with.pattern, 'verification-reuse-evidence-*');
  assert.equal(download.with['merge-multiple'], true);
  assert.equal(download.with.path, '${{ runner.temp }}/verification-evidence');
  const verifyRuns = verify.steps.map((step) => step.run ?? '').join('\n');
  assert.match(verifyRuns, /node scripts\/formal\/run-formal-regression\.mjs --verification-only/);
  const verifyUploads = verify.steps.filter((step) => String(step.uses ?? '').startsWith('actions/upload-artifact@'));
  assert.deepEqual(verifyUploads.map((step) => step.with.name), [
    'tool-call-pairing-verification',
    'session-lifecycle-verification',
    'session-restart-recovery-verification',
    'session-multiprocess-concurrency-verification',
    'verification-reuse-evidence',
  ]);
  assert.deepEqual(verifyUploads.map((step) => step.with.path), [
    'coverage/formal/pairing/',
    'coverage/formal/lifecycle/',
    'coverage/formal/restart/',
    'coverage/formal/concurrency/',
    '${{ runner.temp }}/verification-evidence/',
  ]);

  const formalDownload = workflow('release-gate').jobs.crap.steps.find((step) => step.name === 'Download formal coverage');
  assert.equal(formalDownload.with.pattern, 'validation-formal-shard-*');
  assert.equal(formalDownload.with.path, '${{ runner.temp }}/validation/formal');
  assert.equal(formalDownload.with['merge-multiple'], undefined);
  assert.equal(formalDownload.with.name, undefined);

  const mutate = workflow('mutation').jobs.mutate;
  assert.equal(mutate.strategy['fail-fast'], false);
  assert.equal(mutate.strategy['max-parallel'], 6);
  assert.deepEqual(mutate.strategy.matrix.include.map((entry) => entry.name), [
    'hardline-1',
    'hardline-2',
    'hardline-3',
    'hardline-4',
    'model-fallback-chain',
    'bot-permission',
    'message-agent',
    'memory-namespace',
    'model-error-class',
    'bot-policy',
    'skill-proposal-validate',
  ]);
  const hardline = mutate.strategy.matrix.include.filter((entry) => String(entry.name).startsWith('hardline-'));
  assert.deepEqual(hardline.map((entry) => [entry.name, entry.args]), [
    ['hardline-1', '--module command-hardline --shard 1/4'],
    ['hardline-2', '--module command-hardline --shard 2/4'],
    ['hardline-3', '--module command-hardline --shard 3/4'],
    ['hardline-4', '--module command-hardline --shard 4/4'],
  ]);
  assert.equal(mutate.strategy.matrix.include.length, 11);
  const release = workflow('release-gate').jobs;
  const rootFanout = ['unit', 'sdk', 'tests', 'browser', 'soak-performance', 'secrets-gate']
    .reduce((total, name) => total + (Array.isArray(release[name].strategy?.matrix?.shard) ? release[name].strategy.matrix.shard.length : 1), 0);
  const peak = rootFanout + formal.strategy.matrix.shard.length + mutate.strategy['max-parallel'];
  assert.equal(peak, 20);
  assert.ok(peak <= 20);
});
