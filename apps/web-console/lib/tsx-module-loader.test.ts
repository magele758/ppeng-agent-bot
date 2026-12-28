import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { createTsxModuleLoader } from '../test-utils/tsx-module-loader.ts';

const fixtureSource = 'export const value: string = "first";\nexport const view = <p>{value}</p>;\n';
const mapMarker = '//# sourceMappingURL=data:application/json;base64,';

function cacheFixture(t: TestContext) {
  const root = createTempDir(t, 'web-tsx-cache-test-');
  const cacheDir = path.join(root, 'cache');
  const source = path.join(root, 'sample.tsx');
  writeFileSync(source, fixtureSource);
  const previous = process.env.PPENG_TSX_CACHE_DIR;
  process.env.PPENG_TSX_CACHE_DIR = cacheDir;
  t.after(() => {
    if (previous === undefined) delete process.env.PPENG_TSX_CACHE_DIR;
    else process.env.PPENG_TSX_CACHE_DIR = previous;
  });
  return { root, cacheDir, source, loader: () => createTsxModuleLoader({ webRoot: root }) };
}

function onlyCacheEntry(directory: string): string {
  const files = readdirSync(directory);
  assert.equal(files.length, 1);
  return path.join(directory, files[0]);
}

function mappedSources(entry: string): string[] {
  const at = entry.lastIndexOf(mapMarker);
  assert.ok(at >= 0);
  const payload = entry.slice(at + mapMarker.length);
  return JSON.parse(Buffer.from(payload, 'base64').toString('utf8')).sources;
}

test('reuses a disk entry across loaders and a new process', (t) => {
  const { root, cacheDir, source, loader } = cacheFixture(t);
  const first = loader();
  assert.equal(first.load(source).value, 'first');
  assert.notEqual(first.directory(), cacheDir);

  const entry = onlyCacheEntry(cacheDir);
  const stamp = new Date('2020-01-01T00:00:00Z');
  utimesSync(entry, stamp, stamp);
  const mtime = statSync(entry).mtimeMs;
  assert.equal(loader().load(source).value, 'first');
  assert.equal(statSync(entry).mtimeMs, mtime);

  const loaderUrl = new URL('../test-utils/tsx-module-loader.ts', import.meta.url).href;
  const script = `
    import { createTsxModuleLoader } from ${JSON.stringify(loaderUrl)};
    const loader = createTsxModuleLoader({ webRoot: ${JSON.stringify(root)} });
    console.log(loader.load(${JSON.stringify(source)}).value);
  `;
  const child = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '--eval', script], {
    encoding: 'utf8',
    env: { ...process.env, NODE_V8_COVERAGE: '' },
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), 'first');
  assert.equal(onlyCacheEntry(cacheDir), entry);
  assert.equal(statSync(entry).mtimeMs, mtime);
});

test('invalidates the disk entry when the source changes at the same path', (t) => {
  const { cacheDir, source, loader } = cacheFixture(t);
  assert.equal(loader().load(source).value, 'first');
  writeFileSync(source, fixtureSource.replace('"first"', '"second"'));

  assert.equal(loader().load(source).value, 'second');
  assert.equal(readdirSync(cacheDir).length, 2);
});

test('keeps absolute inline maps distinct for identical source at different paths', (t) => {
  const { cacheDir, source, loader } = cacheFixture(t);
  const other = path.join(createTempDir(t, 'web-tsx-cache-source-'), path.basename(source));
  writeFileSync(other, fixtureSource);

  assert.equal(loader().load(source).value, 'first');
  assert.equal(loader().load(other).value, 'first');
  const paths = readdirSync(cacheDir).map((file) => mappedSources(readFileSync(path.join(cacheDir, file), 'utf8')));
  assert.deepEqual(paths.flat().sort(), [source, other].sort());
});

test('rebuilds corrupt cache entries and entries missing an inline map', (t) => {
  const { cacheDir, source, loader } = cacheFixture(t);
  assert.equal(loader().load(source).value, 'first');
  const entry = onlyCacheEntry(cacheDir);
  const valid = readFileSync(entry, 'utf8');

  writeFileSync(entry, valid.replace('exports.value = "first"', 'exports.value = "corrupt"'));
  assert.notEqual(readFileSync(entry, 'utf8'), valid);
  assert.equal(loader().load(source).value, 'first');
  assert.equal(readFileSync(entry, 'utf8'), valid);

  const noMap = `exports.value = "${mapMarker}e30=";\n`;
  const checksum = createHash('sha256').update(noMap).digest('hex');
  writeFileSync(entry, `${checksum}\n${noMap}`);
  assert.equal(loader().load(source).value, 'first');
  assert.equal(readFileSync(entry, 'utf8'), valid);
});

test('loads the module when the configured cache directory is unavailable', (t) => {
  const { cacheDir, source, loader } = cacheFixture(t);
  writeFileSync(cacheDir, 'not a directory');

  assert.equal(loader().load(source).value, 'first');
  assert.equal(readFileSync(cacheDir, 'utf8'), 'not a directory');
});

test('skips a configured cache directory with shared permissions', { skip: !process.getuid }, (t) => {
  const { cacheDir, source, loader } = cacheFixture(t);
  mkdirSync(cacheDir);
  chmodSync(cacheDir, 0o755);

  assert.equal(loader().load(source).value, 'first');
  assert.deepEqual(readdirSync(cacheDir), []);
});
