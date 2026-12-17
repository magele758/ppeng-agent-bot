import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTempDir } from './helpers/create-temp-dir.mjs';
import { startProcessGroup as startIntegrationGroup } from '../integration-test.mjs';
import { startProcessGroup as startRegressionGroup } from '../regression-test.mjs';

const POSIX = process.platform !== 'win32';
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const LOG_TAIL_BUDGET = 64 * 1024 + 512;

const CWD_TESTS = [
  'packages/core/test/a2ui-tool.test.js',
  'packages/core/test/dyn-tools-save.test.js',
  'packages/core/test/dyn-tools-propose.test.js',
  'packages/core/test/dyn-tools-materialize.test.js',
  'packages/core/test/dyn-tools-settings.test.js',
  'packages/core/test/tool-result-retrieve.test.js',
  'packages/core/test/compact-ab-harness.test.js'
];

const RUNNERS = [
  ['integration', 'scripts/integration-test.mjs', 'INTEGRATION_DAEMON_URL', startIntegrationGroup],
  ['regression', 'scripts/regression-test.mjs', 'REGRESSION_DAEMON_URL', startRegressionGroup]
];

function isAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z';
    } catch {
      return false;
    }
  }
  return true;
}

async function waitUntil(pred, ms = 5_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (pred()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return pred();
}

async function readPid(file) {
  assert.ok(await waitUntil(() => {
    try {
      return readFileSync(file, 'utf8').trim() !== '';
    } catch {
      return false;
    }
  }), `${file} written`);
  return Number(readFileSync(file, 'utf8').trim());
}

function externalBranch(source) {
  const start = source.indexOf('if (external) {');
  assert.ok(start >= 0, 'external daemon branch missing');
  const elseAt = source.indexOf('} else {', start);
  assert.ok(elseAt > start, 'spawn branch missing');
  return source.slice(start, elseAt);
}

test('core state dirs stay out of the repo working directory [AC:test-isolation-process-groups#AC-1]', (t) => {
  const dir = createTempDir(t, 'cwd-iso-');
  assert.equal(dir.startsWith(repoRoot), false);
  for (const rel of CWD_TESTS) {
    const source = readFileSync(join(repoRoot, rel), 'utf8');
    assert.doesNotMatch(source, /stateDir:\s*process\.cwd\(\)/, rel);
    assert.doesNotMatch(source, /repoRoot:\s*process\.cwd\(\)/, rel);
    assert.match(source, /createTempDir\(t,/, rel);
  }
});

test('daemon teardown uses the process group, not the leader alone [AC:test-isolation-process-groups#AC-2]', () => {
  for (const [label, rel, externalKey] of RUNNERS) {
    const source = readFileSync(join(repoRoot, rel), 'utf8');
    assert.match(source, /from '\.\/e2e-lifecycle\.mjs'/, label);
    assert.match(source, /createProcessRegistry/, label);
    assert.match(source, /spawnService\(/, label);
    assert.match(source, /registry\.cleanup\(\)/, label);
    assert.match(source, /process\.kill\(-child\.pid, signal\)/, label);
    assert.match(source, /function spawnDaemon[\s\S]*?startProcessGroup\(/, label);
    assert.match(source, /daemonGroup\.stop\(\)/, label);
    assert.match(source, /daemonGroup\?\.signalGroup\('SIGKILL'\)/, label);
    assert.match(source, /envForEphemeralDaemon\(\)/, label);
    assert.match(source, /RAW_AGENT_SELF_HEAL_AUTO_START: '0'/, label);
    assert.match(source, new RegExp(externalKey), label);
    const external = externalBranch(source);
    assert.doesNotMatch(external, /spawnDaemon|startProcessGroup/, `${label} must not signal an external daemon`);
  }
});

async function assertTreeGone(t, start, label) {
  const dir = createTempDir(t, `pg-${label}-`);
  const pidFile = join(dir, 'grandchild.pid');
  const group = start('/bin/sh', [
    '-c',
    `trap '' TERM; sleep 300 & echo $! > '${pidFile}'; wait`
  ], { graceMs: 400 });
  t.after(() => group.stop());
  const grandchild = await readPid(pidFile);
  const leader = group.child.pid;
  await group.stop();
  assert.ok(await waitUntil(() => !isAlive(leader)), `${label} leader ${leader} still alive`);
  assert.ok(await waitUntil(() => !isAlive(grandchild)), `${label} grandchild ${grandchild} still alive`);
}

test('integration stop kills the daemon and its grandchild [AC:test-isolation-process-groups#AC-2]', { skip: !POSIX, timeout: 15_000 }, async (t) => {
  await assertTreeGone(t, startIntegrationGroup, 'integration');
});

test('regression stop kills the daemon and its grandchild [AC:test-isolation-process-groups#AC-2]', { skip: !POSIX, timeout: 15_000 }, async (t) => {
  await assertTreeGone(t, startRegressionGroup, 'regression');
});

test('a direct group kill leaves no orphan grandchild [AC:test-isolation-process-groups#AC-2]', { skip: !POSIX, timeout: 15_000 }, async (t) => {
  for (const [label, , , start] of RUNNERS) {
    const dir = createTempDir(t, `pg-kill-${label}-`);
    const pidFile = join(dir, 'grandchild.pid');
    const group = start('/bin/sh', ['-c', `sleep 300 & echo $! > '${pidFile}'; wait`]);
    t.after(() => group.stop());
    const grandchild = await readPid(pidFile);
    const leader = group.child.pid;
    group.signalGroup('SIGKILL');
    await new Promise((resolve) => {
      if (group.child.exitCode !== null || group.child.signalCode !== null) resolve();
      else group.child.once('exit', () => resolve());
    });
    assert.ok(await waitUntil(() => !isAlive(leader) && !isAlive(grandchild)), `${label} group kill left a process`);
    await group.stop();
  }
});

test('chatty daemon output keeps only a bounded tail [AC:test-isolation-process-groups#AC-3]', { timeout: 15_000 }, async (t) => {
  const script = 'process.stdout.write("HEADMARK"); process.stdout.write("x".repeat(1<<20)); process.stdout.write("TAILMARK");';
  for (const [label, , , start] of RUNNERS) {
    const group = start(process.execPath, ['-e', script], { graceMs: 500 });
    t.after(() => group.stop());
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${label} log pipe blocked`)), 10_000);
      group.child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    const tail = group.getLogTail();
    assert.equal(tail.includes('TAILMARK'), true, `${label} dropped the log tail`);
    assert.equal(tail.includes('HEADMARK'), false, `${label} kept more than the bounded tail`);
    assert.ok(tail.length < LOG_TAIL_BUDGET, `${label} log tail is ${tail.length} bytes`);
    await group.stop();
  }
});
