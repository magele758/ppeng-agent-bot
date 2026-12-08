import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  TEST_TMP_ENV_KEY,
  TEST_TMP_PREFIX,
  attachIsolatedTmp,
  sweepStaleTestTmpDirs,
} from '../ci/test-tmpdir.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const modulePath = join(repoRoot, 'scripts', 'ci', 'test-tmpdir.mjs');
const moduleHref = pathToFileURL(modulePath).href;

function scratch(name) {
  return mkdtempSync(`/tmp/${name}-`);
}

function killCode(pid) {
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (err) {
    return err.code;
  }
}

function childEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

test('sweep removes only dead ppeng-t-<pid> entries', (t) => {
  const base = scratch('ppeng-sweep');
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const selfDead = 2147483646;
  const otherDead = 2147483645;
  const deadFile = 2147483644;
  assert.equal(killCode(selfDead), 'ESRCH');
  assert.equal(killCode(otherDead), 'ESRCH');
  assert.equal(killCode(deadFile), 'ESRCH');
  assert.equal(killCode(1), 'EPERM');

  const live = spawn('sleep', ['30'], { stdio: 'ignore' });
  t.after(() => live.kill('SIGKILL'));
  assert.ok(live.pid > 1);

  const keep = [
    `${TEST_TMP_PREFIX}${selfDead}`,
    `${TEST_TMP_PREFIX}1`,
    `${TEST_TMP_PREFIX}${live.pid}`,
    'ppeng-factory-123',
    'ppeng-eval-9',
    'hflow-abc',
    'ppeng-t-abc',
    'ppeng-t-12x',
  ];
  for (const name of keep) mkdirSync(join(base, name));
  writeFileSync(join(base, `${TEST_TMP_PREFIX}${selfDead}`, 'keep.txt'), 'self');
  mkdirSync(join(base, `${TEST_TMP_PREFIX}${otherDead}`));
  writeFileSync(join(base, `${TEST_TMP_PREFIX}${otherDead}`, 'gone.txt'), 'x');
  writeFileSync(join(base, `${TEST_TMP_PREFIX}${deadFile}`), 'file');

  const removed = sweepStaleTestTmpDirs({ baseDir: base, selfPid: selfDead });
  assert.deepEqual(removed.sort(), [
    join(base, `${TEST_TMP_PREFIX}${deadFile}`),
    join(base, `${TEST_TMP_PREFIX}${otherDead}`),
  ].sort());
  for (const name of keep) assert.equal(existsSync(join(base, name)), true, name);
  assert.equal(existsSync(join(base, `${TEST_TMP_PREFIX}${otherDead}`)), false);
  assert.equal(existsSync(join(base, `${TEST_TMP_PREFIX}${deadFile}`)), false);
  assert.equal(existsSync(join(base, `${TEST_TMP_PREFIX}${selfDead}`, 'keep.txt')), true);
});

test('sweep isPidAlive injection keeps EPERM-like pids and skips self', (t) => {
  const base = scratch('ppeng-sweep-inject');
  t.after(() => rmSync(base, { recursive: true, force: true }));
  mkdirSync(join(base, `${TEST_TMP_PREFIX}10`));
  mkdirSync(join(base, `${TEST_TMP_PREFIX}11`));
  mkdirSync(join(base, `${TEST_TMP_PREFIX}12`));
  mkdirSync(join(base, 'ppeng-factory-12'));
  const alive = new Set([11]);
  const removed = sweepStaleTestTmpDirs({
    baseDir: base,
    selfPid: 10,
    isPidAlive: (pid) => alive.has(pid),
  });
  assert.deepEqual(removed, [join(base, `${TEST_TMP_PREFIX}12`)]);
  assert.equal(existsSync(join(base, `${TEST_TMP_PREFIX}10`)), true);
  assert.equal(existsSync(join(base, `${TEST_TMP_PREFIX}11`)), true);
  assert.equal(existsSync(join(base, 'ppeng-factory-12')), true);
});

test('sweep of a missing base directory returns nothing', () => {
  assert.deepEqual(sweepStaleTestTmpDirs({ baseDir: '/tmp/ppeng-sweep-missing-base' }), []);
});

test('attachIsolatedTmp isolates under /tmp and cleanup is idempotent', (t) => {
  const env = {};
  const before = process.env.TMPDIR;
  const { dir, env: returned, cleanup } = attachIsolatedTmp(env, { registerSignals: false });
  t.after(cleanup);
  assert.equal(returned, env);
  assert.equal(process.env.TMPDIR, before);
  assert.equal(env.TMPDIR, dir);
  assert.equal(env.TMP, dir);
  assert.equal(env.TEMP, dir);
  assert.equal(env[TEST_TMP_ENV_KEY], dir);
  assert.equal(dir, join(dir.startsWith('/private/tmp/') ? '/private/tmp' : '/tmp', `${TEST_TMP_PREFIX}${process.pid}`));
  assert.ok(dir.startsWith('/tmp/') || dir.startsWith('/private/tmp/'), dir);
  assert.ok(dir.length < 40, dir);
  assert.equal(dir.includes('var/folders'), false);
  assert.equal(existsSync(dir), true);
  cleanup();
  assert.equal(existsSync(dir), false);
  cleanup();
  assert.equal(existsSync(dir), false);
});

test('cleanup restores exit and signal listener counts', (t) => {
  const base = scratch('ppeng-listeners-restore');
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const events = ['exit', 'SIGINT', 'SIGTERM', 'SIGHUP'];
  const before = Object.fromEntries(events.map((event) => [event, process.listenerCount(event)]));
  const { dir, cleanup } = attachIsolatedTmp({}, { baseDir: base, registerSignals: true });
  try {
    for (const event of events) {
      assert.equal(process.listenerCount(event), before[event] + 1, event);
    }
    assert.equal(existsSync(dir), true);
    cleanup();
    for (const event of events) {
      assert.equal(process.listenerCount(event), before[event], event);
    }
    assert.equal(existsSync(dir), false);
    cleanup();
    for (const event of events) {
      assert.equal(process.listenerCount(event), before[event], `${event} after second cleanup`);
    }
  } finally {
    cleanup();
  }
});

test('attachIsolatedTmp sweeps dead siblings and replaces a reused pid directory', (t) => {
  const base = scratch('ppeng-attach');
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dead = 2147483646;
  assert.equal(killCode(dead), 'ESRCH');
  mkdirSync(join(base, `${TEST_TMP_PREFIX}${dead}`));
  writeFileSync(join(base, `${TEST_TMP_PREFIX}${dead}`, 'stale.txt'), 'x');
  const own = join(base, `${TEST_TMP_PREFIX}${process.pid}`);
  mkdirSync(own);
  writeFileSync(join(own, 'old.txt'), 'old');
  mkdirSync(join(base, 'hflow-abc'));

  const env = {};
  const { dir, cleanup } = attachIsolatedTmp(env, { baseDir: base, registerSignals: false });
  t.after(cleanup);
  assert.equal(existsSync(join(base, `${TEST_TMP_PREFIX}${dead}`)), false);
  assert.equal(existsSync(join(base, 'hflow-abc')), true);
  assert.equal(existsSync(join(dir, 'old.txt')), false);
  assert.equal(existsSync(dir), true);
  assert.equal(env[TEST_TMP_ENV_KEY], dir);
});

test('parent runner signal handlers remove the directory', async (t) => {
  const base = scratch('ppeng-signal');
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const cases = [
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ];
  for (const [signal, code] of cases) {
    const script = join(base, `on-${signal}.mjs`);
    writeFileSync(script, `
      import { attachIsolatedTmp } from ${JSON.stringify(moduleHref)};
      const { dir } = attachIsolatedTmp({ ...process.env }, { registerSignals: true });
      process.stdout.write(dir + '\\n');
      setInterval(() => {}, 1000);
    `);
    const child = spawn(process.execPath, [script], {
      env: childEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    const dir = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no dir for ${signal}: ${err}`)), 5000);
      child.stdout.on('data', () => {
        const line = out.split('\n')[0];
        if (!line) return;
        clearTimeout(timer);
        resolve(line);
      });
      child.once('exit', (status) => {
        clearTimeout(timer);
        reject(new Error(`${signal} exited early ${status}: ${err}`));
      });
    });
    assert.equal(existsSync(dir), true, dir);
    child.kill(signal);
    const [status] = await once(child, 'exit');
    assert.equal(status, code, `${signal} stderr=${err}`);
    assert.equal(existsSync(dir), false, dir);
  }
});

test('exit handler removes the directory when signals are off', (t) => {
  const base = scratch('ppeng-exit');
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const script = join(base, 'exit-only.mjs');
  writeFileSync(script, `
    import { attachIsolatedTmp } from ${JSON.stringify(moduleHref)};
    const { dir } = attachIsolatedTmp({ ...process.env }, { registerSignals: false });
    process.stdout.write(dir + '\\n');
  `);
  const result = spawnSync(process.execPath, [script], { env: childEnv(), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const dir = result.stdout.trim();
  assert.equal(existsSync(dir), false, dir);
});

function writeReporter(file) {
  writeFileSync(file, `
    import test from 'node:test';
    import fs from 'node:fs';
    import os from 'node:os';
    import path from 'node:path';
    test('report tmpdir', () => {
      const tmp = os.tmpdir();
      fs.mkdirSync(tmp, { recursive: true });
      fs.writeFileSync(path.join(tmp, 'owned.txt'), 'x');
      fs.writeFileSync(process.env.REPORT_PATH, JSON.stringify({
        tmp,
        pid: process.pid,
        ppeng: process.env.PPENG_TEST_TMP,
        tmpEnv: process.env.TMP,
        temp: process.env.TEMP,
      }));
    });
  `);
}

test('node --import hook redirects os.tmpdir and removes it on exit', (t) => {
  const work = scratch('ppeng-hook');
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const testFile = join(work, 'child.test.mjs');
  const report = join(work, 'report.json');
  writeReporter(testFile);
  const env = childEnv({ REPORT_PATH: report });
  delete env[TEST_TMP_ENV_KEY];
  const result = spawnSync(process.execPath, [
    '--import=./scripts/ci/test-tmpdir.mjs',
    '--test',
    testFile,
  ], { cwd: repoRoot, env, encoding: 'utf8' });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const body = JSON.parse(readFileSync(report, 'utf8'));
  assert.equal(body.ppeng, body.tmp);
  assert.equal(body.tmpEnv, body.tmp);
  assert.equal(body.temp, body.tmp);
  assert.equal(body.tmp, join(body.tmp.startsWith('/private/tmp/') ? '/private/tmp' : '/tmp', `${TEST_TMP_PREFIX}${body.pid}`));
  assert.ok(body.tmp.length < 40, body.tmp);
  assert.equal(existsSync(body.tmp), false);
  assert.equal(existsSync(join(body.tmp, 'owned.txt')), false);
});

test('node --import=./scripts/ci/test-tmpdir.mjs redirects os.tmpdir and removes it on exit', (t) => {
  const work = scratch('ppeng-rel-import');
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const ciDir = join(work, 'scripts', 'ci');
  mkdirSync(ciDir, { recursive: true });
  symlinkSync(modulePath, join(ciDir, 'test-tmpdir.mjs'));
  const testFile = join(work, 'child.test.mjs');
  const report = join(work, 'report.json');
  writeReporter(testFile);
  const env = childEnv({ REPORT_PATH: report });
  delete env[TEST_TMP_ENV_KEY];
  const result = spawnSync(process.execPath, [
    '--import=./scripts/ci/test-tmpdir.mjs',
    '--test',
    testFile,
  ], { cwd: work, env, encoding: 'utf8' });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const body = JSON.parse(readFileSync(report, 'utf8'));
  assert.equal(body.ppeng, body.tmp);
  assert.equal(body.tmpEnv, body.tmp);
  assert.equal(body.temp, body.tmp);
  assert.ok(body.tmp.startsWith('/tmp/') || body.tmp.startsWith('/private/tmp/'), body.tmp);
  assert.equal(body.tmp.endsWith(`${TEST_TMP_PREFIX}${body.pid}`), true);
  assert.ok(body.tmp.length < 40, body.tmp);
  assert.equal(existsSync(body.tmp), false);
});

test('child --import keeps a parent PPENG_TEST_TMP directory', (t) => {
  const work = scratch('ppeng-parent');
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const parent = join(work, 'owned');
  mkdirSync(parent);
  const testFile = join(work, 'child.test.mjs');
  const report = join(work, 'report.json');
  writeReporter(testFile);
  const env = childEnv({
    REPORT_PATH: report,
    TMPDIR: parent,
    TMP: parent,
    TEMP: parent,
    [TEST_TMP_ENV_KEY]: parent,
  });
  const result = spawnSync(process.execPath, [
    '--import=./scripts/ci/test-tmpdir.mjs',
    '--test',
    testFile,
  ], { cwd: repoRoot, env, encoding: 'utf8' });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const body = JSON.parse(readFileSync(report, 'utf8'));
  assert.equal(body.tmp, parent);
  assert.equal(body.ppeng, parent);
  assert.equal(existsSync(join(parent, 'owned.txt')), true);
  assert.equal(existsSync(parent), true);
  assert.equal(existsSync(`/tmp/${TEST_TMP_PREFIX}${body.pid}`), false);
  assert.equal(existsSync(`/private/tmp/${TEST_TMP_PREFIX}${body.pid}`), false);
});

test('child-v8 import hook registers exit only', (t) => {
  const work = scratch('ppeng-listeners');
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const script = join(work, 'listeners.mjs');
  writeFileSync(script, `
    delete process.env[${JSON.stringify(TEST_TMP_ENV_KEY)}];
    process.env.NODE_TEST_CONTEXT = 'child-v8';
    const before = {
      SIGINT: process.listenerCount('SIGINT'),
      SIGTERM: process.listenerCount('SIGTERM'),
      SIGHUP: process.listenerCount('SIGHUP'),
      exit: process.listenerCount('exit'),
    };
    await import(${JSON.stringify(moduleHref)});
    process.stdout.write(JSON.stringify({
      sigint: process.listenerCount('SIGINT') - before.SIGINT,
      sigterm: process.listenerCount('SIGTERM') - before.SIGTERM,
      sighup: process.listenerCount('SIGHUP') - before.SIGHUP,
      exit: process.listenerCount('exit') - before.exit,
      tmp: process.env.TMPDIR,
      pid: process.pid,
    }) + '\\n');
  `);
  const result = spawnSync(process.execPath, [script], {
    env: childEnv(),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const body = JSON.parse(result.stdout.trim());
  assert.equal(body.sigint, 0);
  assert.equal(body.sigterm, 0);
  assert.equal(body.sighup, 0);
  assert.equal(body.exit, 1);
  assert.ok(body.tmp.startsWith('/tmp/') || body.tmp.startsWith('/private/tmp/'), body.tmp);
  assert.ok(body.tmp.endsWith(`${TEST_TMP_PREFIX}${body.pid}`), body.tmp);
  assert.ok(body.tmp.length < 40, body.tmp);
  assert.equal(existsSync(body.tmp), false);
});
