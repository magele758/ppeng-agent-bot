import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { collectFunctions, scoreFunctions } from '../crap/crap-lib.mjs';
import { listSourceFiles, nodeCoveredLines } from '../crap/crap-gate.mjs';
import { pruneV8CoverageDir } from '../ci/prune-v8-coverage.mjs';
import { prepareCoverage, writeBundle } from '../ci/validation-artifacts.mjs';
import { createTempDir } from './helpers/create-temp-dir.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const hostSource = path.join(root, 'apps/web-console/components/ChatMarkdownHost.tsx');
const hostTest = path.join(root, 'apps/web-console/components/ChatMarkdownHost.test.ts');

function coveredLinesFor(covered, abs) {
  if (covered.has(abs)) return covered.get(abs);
  const real = realpathSync(abs);
  if (covered.has(real)) return covered.get(real);
  return undefined;
}

function runNode(args, env) {
  return spawnSync(process.execPath, args, { cwd: root, env, encoding: 'utf8' });
}

function childEnv(extra) {
  const env = { ...process.env, ...extra };
  for (const key of Object.keys(env)) {
    if (key.startsWith('NODE_TEST')) delete env[key];
  }
  delete env.NODE_CHANNEL_FD;
  // Node.js automatically forwards parent NODE_V8_COVERAGE to child processes when absent;
  // setting it to '' explicitly disables V8 coverage in the child.
  if (!extra.NODE_V8_COVERAGE) env.NODE_V8_COVERAGE = '';
  return env;
}

test('V8 coverage maps the markdown host back to its source [AC:web-console-component-coverage#AC-1]', (t) => {
  const covDir = createTempDir(t, 'web-tsx-cov-');
  const result = runNode(
    ['--experimental-strip-types', '--test', hostTest],
    childEnv({ NODE_V8_COVERAGE: covDir }),
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const sourceSet = new Set(listSourceFiles());
  const covered = nodeCoveredLines(covDir, sourceSet);
  const lines = coveredLinesFor(covered, hostSource);
  assert.ok(lines && lines.size > 0, `no covered lines for ${hostSource}`);
  const rel = path.relative(root, hostSource).split(path.sep).join('/');
  const scored = scoreFunctions(rel, collectFunctions(hostSource, readFileSync(hostSource, 'utf8')), lines);
  assert.ok(scored.some((fn) => fn.coverage > 0));
  const bundles = readdirSync(path.join(covDir, 'tsx-modules')).filter((name) => name.endsWith('.cjs'));
  assert.ok(bundles.length > 0);
  const text = readFileSync(path.join(covDir, 'tsx-modules', bundles[0]), 'utf8');
  assert.match(text, /sourceMappingURL=data:application\/json;base64,/);
});

test('compiled bundles are removed when coverage collection is off [AC:web-console-component-coverage#AC-4]', () => {
  const loaderUrl = pathToFileURL(path.join(root, 'apps/web-console/test-utils/tsx-module-loader.ts')).href;
  const source = [
    `import { existsSync } from 'node:fs';`,
    `import { createTsxModuleLoader } from ${JSON.stringify(loaderUrl)};`,
    `const loader = createTsxModuleLoader({ webRoot: ${JSON.stringify(path.join(root, 'apps/web-console'))} });`,
    `loader.load(${JSON.stringify(hostSource)});`,
    `const dir = loader.directory();`,
    `if (!existsSync(dir)) process.exit(2);`,
    `console.log('TSX_COMPILE_DIR=' + dir);`,
  ].join('\n');
  const result = runNode(['--experimental-strip-types', '--input-type=module', '--eval', source], childEnv({}));
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const match = /TSX_COMPILE_DIR=(.*)/.exec(result.stdout);
  assert.ok(match);
  assert.equal(existsSync(match[1]), false);
});

function runNodeAsync(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: root, env });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

function assertBundleIntact(file) {
  const text = readFileSync(file, 'utf8');
  const marker = 'sourceMappingURL=data:application/json;base64,';
  const at = text.lastIndexOf(marker);
  assert.ok(at >= 0, file);
  const payload = text.slice(at + marker.length).trim().split(/\s/)[0];
  JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
}

function coverageScript(url, count) {
  return {
    url,
    functions: [{
      functionName: 'kept',
      ranges: [{ startOffset: 0, endOffset: 8, count }],
    }],
  };
}

test('parallel TSX suites share one coverage directory without truncated bundles [AC:web-console-component-coverage#AC-1]', async (t) => {
  const covDir = createTempDir(t, 'web-tsx-race-');
  const env = childEnv({ NODE_V8_COVERAGE: covDir });
  const surface = path.join(root, 'apps/web-console/components/a2ui/A2uiSurface.test.ts');
  const [left, right] = await Promise.all([
    runNodeAsync(['--experimental-strip-types', '--test', surface], env),
    runNodeAsync(['--experimental-strip-types', '--test', surface], env),
  ]);
  assert.equal(left.status, 0, `${left.stdout}\n${left.stderr}`);
  assert.equal(right.status, 0, `${right.stdout}\n${right.stderr}`);
  const combined = `${left.stderr}\n${right.stderr}`;
  assert.doesNotMatch(combined, /SyntaxError|Unexpected end of input/);
  const bundles = readdirSync(path.join(covDir, 'tsx-modules')).filter((name) => name.endsWith('.cjs'));
  assert.ok(bundles.length > 0);
  for (const name of bundles) assertBundleIntact(path.join(covDir, 'tsx-modules', name));
  for (const name of readdirSync(covDir)) {
    if (!name.endsWith('.json')) continue;
    JSON.parse(readFileSync(path.join(covDir, name), 'utf8'));
  }
});

test('pruneV8CoverageDir keeps tsx-modules bundles across realpath aliases [AC:web-console-component-coverage#AC-1]', (t) => {
  const parent = createTempDir(t, 'web-tsx-prune-');
  const repo = path.join(parent, 'repo');
  const target = path.join(parent, 'target');
  const cov = path.join(parent, 'alias');
  mkdirSync(repo);
  mkdirSync(path.join(target, 'tsx-modules'), { recursive: true });
  symlinkSync(target, cov);
  const bundle = 'Host-abc.cjs';
  writeFileSync(path.join(target, 'tsx-modules', bundle), 'module.exports={};');
  const logical = path.resolve(cov, 'tsx-modules', bundle);
  const real = path.join(realpathSync(cov), 'tsx-modules', bundle);
  assert.notEqual(logical, real);
  const dropped = path.join(repo, 'node_modules/pkg/index.js');
  const testTsx = path.join(repo, 'apps/web-console/kept.test.tsx');
  writeFileSync(path.join(cov, 'coverage.json'), JSON.stringify({
    result: [
      coverageScript(pathToFileURL(logical).href, 1),
      coverageScript(pathToFileURL(real).href, 2),
      coverageScript(pathToFileURL(dropped).href, 3),
      coverageScript(pathToFileURL(testTsx).href, 4),
      coverageScript('node:internal/bootstrap/realm', 5),
    ],
    'source-map-cache': { blob: 'x'.repeat(1000) },
  }));
  const stats = pruneV8CoverageDir(cov, repo);
  assert.equal(stats.filesRemoved, 0);
  const data = JSON.parse(readFileSync(path.join(cov, 'coverage.json'), 'utf8'));
  assert.deepEqual(Object.keys(data), ['result']);
  assert.deepEqual(data.result.map((entry) => entry.url).sort(), [pathToFileURL(logical).href, pathToFileURL(real).href].sort());
});

function writeJUnit(dir, lane) {
  mkdirSync(path.join(dir, 'results'), { recursive: true });
  writeFileSync(
    path.join(dir, 'results', `${lane}.xml`),
    '<testsuites><testsuite tests="1" failures="0"><testcase name="ok"/></testsuite></testsuites>',
  );
}

function hostCoverage(covered) {
  const lines = coveredLinesFor(covered, hostSource);
  assert.ok(lines && lines.size > 0, `no covered lines for ${hostSource}`);
  const rel = path.relative(root, hostSource).split(path.sep).join('/');
  const scored = scoreFunctions(rel, collectFunctions(hostSource, readFileSync(hostSource, 'utf8')), lines);
  assert.ok(scored.some((fn) => fn.coverage > 0));
}

function retargetHostMap(file) {
  const marker = 'sourceMappingURL=data:application/json;base64,';
  const text = readFileSync(file, 'utf8');
  const at = text.lastIndexOf(marker);
  assert.ok(at >= 0, file);
  const payload = text.slice(at + marker.length).trim().split(/\s/)[0];
  const json = Buffer.from(payload, 'base64').toString('utf8');
  const suffix = '/apps/web-console/components/ChatMarkdownHost.tsx';
  const map = JSON.parse(json);
  const old = map.sources?.[0];
  assert.equal(typeof old, 'string');
  assert.ok(old.endsWith(suffix), old);
  const foreign = `/${'x'.repeat(old.length - suffix.length - 1)}${suffix}`;
  assert.equal(foreign.length, old.length);
  const token = JSON.stringify(old);
  assert.equal(json.split(token).length, 2, file);
  const nextJson = json.replace(token, JSON.stringify(foreign));
  const encoded = Buffer.from(nextJson).toString('base64');
  assert.equal(encoded.length, payload.length);
  writeFileSync(file, `${text.slice(0, at)}${marker}${encoded}${text.slice(at + marker.length + payload.length)}`);
}

test('pruned TSX coverage still attributes the markdown host after the source directory is removed [AC:web-console-component-coverage#AC-1]', (t) => {
  const work = createTempDir(t, 'web-tsx-pipeline-');
  const covDir = path.join(work, 'raw-cov');
  mkdirSync(covDir);
  const result = runNode(
    ['--experimental-strip-types', '--test', hostTest],
    childEnv({ NODE_V8_COVERAGE: covDir }),
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  pruneV8CoverageDir(covDir, root);
  const keptUrls = readdirSync(covDir)
    .filter((name) => name.endsWith('.json'))
    .flatMap((name) => JSON.parse(readFileSync(path.join(covDir, name), 'utf8')).result.map((entry) => entry.url));
  assert.ok(keptUrls.some((url) => url.includes('/tsx-modules/') && url.endsWith('.cjs')));

  const bundles = path.join(work, 'bundles');
  const unit = path.join(bundles, 'unit');
  mkdirSync(path.join(unit, 'node', 'tsx-modules'), { recursive: true });
  writeJUnit(unit, 'unit');
  mkdirSync(path.join(unit, 'flaky'), { recursive: true });
  writeFileSync(path.join(unit, 'flaky', 'unit.json'), JSON.stringify({ pass: true, firstExitCode: 0, flaky: [], failed: [] }));
  for (const name of readdirSync(covDir)) {
    if (!name.endsWith('.json')) continue;
    copyFileSync(path.join(covDir, name), path.join(unit, 'node', name));
  }
  for (const name of readdirSync(path.join(covDir, 'tsx-modules'))) {
    if (!name.endsWith('.cjs')) continue;
    copyFileSync(path.join(covDir, 'tsx-modules', name), path.join(unit, 'node', 'tsx-modules', name));
  }
  const formal = path.join(bundles, 'formal');
  mkdirSync(path.join(formal, 'node'), { recursive: true });
  writeJUnit(formal, 'formal');
  mkdirSync(path.join(formal, 'flaky'), { recursive: true });
  writeFileSync(path.join(formal, 'flaky', 'formal.json'), JSON.stringify({ pass: true, firstExitCode: 0, flaky: [], failed: [] }));
  writeFileSync(path.join(formal, 'node', 'coverage.json'), JSON.stringify({ result: [{ url: 'file:///repo/dist/a.js', functions: [{ functionName: 'a', ranges: [{ startOffset: 0, endOffset: 1, count: 1 }] }] }] }));
  const sdk = path.join(bundles, 'sdk');
  mkdirSync(path.join(sdk, 'vitest'), { recursive: true });
  writeJUnit(sdk, 'sdk');
  writeFileSync(path.join(sdk, 'vitest', 'coverage-final.json'), JSON.stringify({ '/repo/src/a.ts': { s: { 0: 1 } } }));

  const identity = { candidate: 'abc', tree: 'tree', runId: 'run-1', attempt: '1', inputs: 'hash', root: '/repo', node: '22', platform: 'linux', arch: 'x64' };
  const expected = { unit: ['unit.test.js'], formal: ['formal.test.js'], sdk: ['sdk.test.ts'] };
  writeBundle({ directory: unit, lane: 'unit', identity, inventory: expected.unit, elapsedSeconds: 1 });
  writeBundle({ directory: formal, lane: 'formal', identity, inventory: expected.formal, elapsedSeconds: 1 });
  writeBundle({ directory: sdk, lane: 'sdk', identity, inventory: expected.sdk, elapsedSeconds: 1 });
  const output = path.join(work, 'merged');
  prepareCoverage({ directory: bundles, output, identity, expected });
  const migratedDir = path.join(output, 'node', 'tsx-modules');
  const migrated = readdirSync(migratedDir).filter((name) => name.startsWith('ChatMarkdownHost-') && name.endsWith('.cjs'));
  assert.equal(migrated.length, 1);
  rmSync(covDir, { recursive: true, force: true });
  assert.equal(existsSync(covDir), false);

  const sourceSet = new Set(listSourceFiles());
  hostCoverage(nodeCoveredLines(path.join(output, 'node'), sourceSet));
  retargetHostMap(path.join(migratedDir, migrated[0]));
  hostCoverage(nodeCoveredLines(path.join(output, 'node'), sourceSet));
});
