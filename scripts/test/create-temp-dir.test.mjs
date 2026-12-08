import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createTempDir, createTempDirs } from './helpers/create-temp-dir.mjs';

test('createTempDir registers cleanup before return and removes nested files', () => {
  let hook;
  const t = { after(fn) { hook = fn; } };
  const dir = createTempDir(t, 'ppeng-reg');
  assert.equal(typeof hook, 'function');
  assert.match(basename(dir), /^ppeng-reg-/);
  writeFileSync(join(dir, 'a.txt'), 'x');
  mkdirSync(join(dir, 'sub'));
  writeFileSync(join(dir, 'sub', 'b.txt'), 'y');
  hook();
  assert.equal(existsSync(dir), false);
});

test('createTempDir defaults the prefix and removes the directory after the test', async (t) => {
  let dir;
  await t.test('allocates', (st) => {
    dir = createTempDir(st);
    assert.equal(existsSync(dir), true);
    assert.match(basename(dir), /^ppeng-test-/);
  });
  assert.equal(existsSync(dir), false);
});

test('createTempDir removes the directory even when a subtest throws', (t) => {
  const scratch = createTempDir(t, 'ppeng-throw-meta-');
  const dirFile = join(scratch, 'dir.txt');
  const script = join(scratch, 'throwing.test.mjs');
  const helper = new URL('./helpers/create-temp-dir.mjs', import.meta.url);
  writeFileSync(script, `import test from 'node:test';
import { writeFileSync } from 'node:fs';
import { createTempDir } from ${JSON.stringify(helper.href)};
test('outer', async (t) => {
  await t.test('inner', (st) => {
    const dir = createTempDir(st, 'ppeng-throw-');
    writeFileSync(${JSON.stringify(dirFile)}, dir);
    throw new Error('boom');
  });
});
`);
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('NODE_TEST') || key.startsWith('NODE_CHANNEL')) delete env[key];
  }
  const result = spawnSync(process.execPath, ['--test', script], { encoding: 'utf8', env });
  assert.notEqual(result.status, 0, result.stderr);
  assert.match(`${result.stdout}\n${result.stderr}`, /boom/);
  const dir = readFileSync(dirFile, 'utf8');
  assert.equal(existsSync(dir), false);
});

test('createTempDir rejects a context without t.after', () => {
  for (const context of [undefined, null, {}, { after: 'nope' }]) {
    assert.throws(() => createTempDir(context, 'ppeng-missing-'), { name: 'TypeError', message: /t\.after/ });
  }
});

test('createTempDirs returns each tracked directory and removes them all', async (t) => {
  let dirs;
  await t.test('allocates', (st) => {
    dirs = createTempDirs(st, 'ppeng-multi-a', 'ppeng-multi-b-');
    assert.equal(dirs.length, 2);
    assert.notEqual(dirs[0], dirs[1]);
    assert.match(basename(dirs[0]), /^ppeng-multi-a-/);
    assert.match(basename(dirs[1]), /^ppeng-multi-b-/);
    for (const dir of dirs) assert.equal(existsSync(dir), true);
  });
  for (const dir of dirs) assert.equal(existsSync(dir), false);
});

test('createTempDirs rejects a context without t.after before creating directories', () => {
  assert.throws(() => createTempDirs(null, 'ppeng-missing-dirs'), { name: 'TypeError', message: /t\.after/ });
});

test('exit sweep removes directories a later t.after recreates', (t) => {
  const scratch = createTempDir(t, 'ppeng-net-meta-');
  const reportFile = join(scratch, 'report.json');
  const script = join(scratch, 'recreate.test.mjs');
  const helper = new URL('./helpers/create-temp-dir.mjs', import.meta.url);
  writeFileSync(script, `import test from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDir } from ${JSON.stringify(helper.href)};
test('recreate', (t) => {
  const exitBefore = process.listenerCount('exit');
  const dir = createTempDir(t, 'ppeng-net-');
  const afterFirst = process.listenerCount('exit');
  const other = createTempDir(t, 'ppeng-net-b-');
  const afterSecond = process.listenerCount('exit');
  writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify({
    dir,
    other,
    exitDeltaFirst: afterFirst - exitBefore,
    exitDeltaSecond: afterSecond - afterFirst,
  }));
  t.after(() => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'recreated.txt'), 'x');
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, 'recreated.txt'), 'y');
  });
});
`);
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('NODE_TEST') || key.startsWith('NODE_CHANNEL')) delete env[key];
  }
  const result = spawnSync(process.execPath, ['--test', script], { encoding: 'utf8', env });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const body = JSON.parse(readFileSync(reportFile, 'utf8'));
  try {
    assert.equal(body.exitDeltaFirst, 1);
    assert.equal(body.exitDeltaSecond, 0);
    assert.equal(existsSync(body.dir), false);
    assert.equal(existsSync(body.other), false);
  } finally {
    rmSync(body.dir, { recursive: true, force: true });
    rmSync(body.other, { recursive: true, force: true });
  }
});
