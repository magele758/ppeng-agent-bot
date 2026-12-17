import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { collectFunctions, scoreFunctions } from '../crap/crap-lib.mjs';
import { listSourceFiles, nodeCoveredLines } from '../crap/crap-gate.mjs';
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
  if (!extra.NODE_V8_COVERAGE) delete env.NODE_V8_COVERAGE;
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
