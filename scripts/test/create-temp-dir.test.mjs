import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createTempDir, createTempDirs } from './helpers/create-temp-dir.mjs';

async function runHook(hook) {
  const result = hook();
  if (result && typeof result.then === 'function') await result;
  return result;
}

function waitForPath(path) {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      if (existsSync(path) || Date.now() - started > 1000) resolve();
      else setTimeout(tick, 1);
    };
    tick();
  });
}

test('createTempDir registers cleanup before return and removes nested files', () => {
  let hook;
  const t = { after(fn) { hook = fn; } };
  const dir = createTempDir(t, 'ppeng-reg');
  assert.equal(typeof hook, 'function');
  assert.match(basename(dir), /^ppeng-reg-/);
  writeFileSync(join(dir, 'a.txt'), 'x');
  mkdirSync(join(dir, 'sub'));
  writeFileSync(join(dir, 'sub', 'b.txt'), 'y');
  const result = hook();
  assert.equal(result, undefined);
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

test('later sync after hooks run before deletion and stay synchronous', () => {
  let hook;
  const t = { after(fn) { hook = fn; } };
  const dir = createTempDir(t, 'ppeng-sync-');
  let ran = false;
  t.after(() => {
    ran = true;
    writeFileSync(join(dir, 'late.txt'), 'ok');
    assert.equal(existsSync(dir), true);
  });
  const result = hook();
  assert.equal(result, undefined);
  assert.equal(ran, true);
  assert.equal(existsSync(dir), false);
});

test('later async after hooks run before the directory is removed', async () => {
  let hook;
  const t = { after(fn) { hook = fn; } };
  const dir = createTempDir(t, 'ppeng-order-');
  const seen = [];
  t.after(async () => {
    seen.push('async');
    writeFileSync(join(dir, 'late.txt'), 'ok');
    assert.equal(existsSync(dir), true);
    await Promise.resolve();
    assert.equal(readFileSync(join(dir, 'late.txt'), 'utf8'), 'ok');
  });
  t.after(() => {
    seen.push('sync');
    assert.equal(existsSync(join(dir, 'late.txt')), true);
  });
  const result = hook();
  assert.equal(typeof result.then, 'function');
  await result;
  assert.deepEqual(seen, ['async', 'sync']);
  assert.equal(existsSync(dir), false);
});

test('a real test context runs a later async after hook before deletion', async (t) => {
  let dir;
  let saw = false;
  await t.test('inner', async (st) => {
    dir = createTempDir(st, 'ppeng-real-order-');
    st.after(async () => {
      const file = join(dir, 'late.txt');
      writeFileSync(file, 'ok');
      assert.equal(existsSync(dir), true);
      await Promise.resolve();
      saw = readFileSync(file, 'utf8') === 'ok';
    });
  });
  assert.equal(saw, true);
  assert.equal(existsSync(dir), false);
});

test('a thrown after hook still removes the directory and runs the rest', async () => {
  let hook;
  const t = { after(fn) { hook = fn; } };
  const dir = createTempDir(t, 'ppeng-hook-err-');
  let ranNext = false;
  t.after(() => {
    throw new Error('hook-boom');
  });
  t.after(() => {
    ranNext = true;
    assert.equal(existsSync(dir), true);
  });
  await assert.rejects(async () => hook(), (err) => err.message === 'hook-boom');
  assert.equal(ranNext, true);
  assert.equal(existsSync(dir), false);
});

test('a rejected after hook still removes the directory', async () => {
  let hook;
  const t = { after(fn) { hook = fn; } };
  const dir = createTempDir(t, 'ppeng-hook-rej-');
  t.after(async () => {
    await Promise.resolve();
    throw new Error('hook-reject');
  });
  await assert.rejects(hook, (err) => err.message === 'hook-reject');
  assert.equal(existsSync(dir), false);
});

test('multiple after hook failures surface as AggregateError after deletion', async () => {
  let hook;
  const t = { after(fn) { hook = fn; } };
  const dir = createTempDir(t, 'ppeng-hook-agg-');
  t.after(() => {
    throw new Error('one');
  });
  t.after(async () => {
    throw new Error('two');
  });
  await assert.rejects(hook, (err) => {
    assert.equal(err.name, 'AggregateError');
    assert.deepEqual(err.errors.map((item) => item.message), ['one', 'two']);
    return true;
  });
  assert.equal(existsSync(dir), false);
});

test('a hook can register another hook and directory before deletion', () => {
  let hook;
  const t = { after(fn) { hook = fn; } };
  const dir = createTempDir(t, 'ppeng-nest-');
  let extra;
  t.after(() => {
    extra = createTempDir(t, 'ppeng-nest-b-');
    writeFileSync(join(extra, 'b.txt'), 'b');
    t.after(() => {
      assert.equal(existsSync(extra), true);
      assert.equal(existsSync(dir), true);
    });
  });
  const result = hook();
  assert.equal(result, undefined);
  assert.equal(existsSync(dir), false);
  assert.equal(existsSync(extra), false);
});

test('concurrent trace writes during cleanup do not raise ENOTEMPTY', async () => {
  let hook;
  const t = { after(fn) { hook = fn; } };
  const dir = createTempDir(t, 'ppeng-race-');
  const traces = join(dir, 'traces');
  mkdirSync(traces);
  writeFileSync(join(traces, 'seed.txt'), 'seed');
  let tail = Promise.resolve();
  t.after(async () => {
    const jobs = [];
    for (let i = 0; i < 32; i += 1) {
      const session = join(traces, `session_${i}`);
      jobs.push(mkdir(session).then(() => writeFile(join(session, 'e.json'), 'x')).catch(() => {}));
    }
    tail = Promise.all(jobs);
    await waitForPath(join(traces, 'session_0', 'e.json'));
  });
  await runHook(hook);
  await tail;
  assert.equal(existsSync(dir), false);
});

test('later after hooks receive the test context and post-cleanup hooks delegate to original after', () => {
  const registered = [];
  const t = { after(fn) { registered.push(fn); } };
  const dir = createTempDir(t, 'ppeng-ctx-');
  let received;
  t.after((ctx) => {
    received = ctx;
  });
  assert.equal(registered.length, 1);
  registered[0]();
  assert.equal(received, t);
  assert.equal(existsSync(dir), false);
  const late = () => {};
  t.after(late);
  assert.equal(registered.length, 2);
  assert.equal(registered[1], late);
});
