import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { existsSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { waitFor } from './helpers/settle.js';
import {
  ackRestartRequest,
  checkRestartRequest,
  createRestartState,
  isSupervisorEntry,
  restartRequestKey,
  watchChild
} from '../../../scripts/supervisor.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const supervisorPath = join(root, 'scripts', 'supervisor.mjs');
const TOKEN = 'supervisor-test-token';
const RESTART_PATH = '/api/daemon/restart-request';
const ACK_PATH = `${RESTART_PATH}/ack`;
const REQUEST = { requestedAt: '2026-12-28T00:00:00.000Z', reason: 'self-heal merge', runId: 'sheal_1' };

// All state lives in files next to the fixture, so it survives a restart like
// the real daemon's SQLite does. `<name>-<generation>` files switch behaviour.
const FIXTURE = `
import http from 'node:http';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const file = (name) => join(dir, name);
const read = (name) => (existsSync(file(name)) ? readFileSync(file(name), 'utf8').trim() : '');
const gen = Number(read('generation') || 0) + 1;
writeFileSync(file('generation'), String(gen));

process.on('SIGTERM', () => { if (!existsSync(file('stubborn-' + gen))) process.exit(0); });

http.createServer((req, res) => {
  const auth = req.headers.authorization ?? null;
  const reply = (status, body) => {
    appendFileSync(file('events.jsonl'), JSON.stringify({ gen, method: req.method, url: req.url, auth, status }) + '\\n');
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (req.url === '/api/health') {
    const ok = !existsSync(file('unhealthy-' + gen));
    return reply(ok ? 200 : 503, { ok });
  }
  const token = read('token');
  if (token && auth !== 'Bearer ' + token) return reply(401, { error: 'Unauthorized' });
  if (req.method === 'GET' && req.url === '${RESTART_PATH}') {
    if (existsSync(file('crash-' + gen))) process.exit(1);
    if (existsSync(file('killed-' + gen))) process.kill(process.pid, 'SIGKILL');
    const pending = read('request.json');
    return reply(200, { restartRequest: pending ? JSON.parse(pending) : null });
  }
  if (req.method === 'POST' && req.url === '${ACK_PATH}') {
    const status = Number(read('ack-status') || 200);
    if (status === 200) rmSync(file('request.json'), { force: true });
    return reply(status, { ok: status === 200 });
  }
  return reply(404, {});
}).listen(Number(process.env.RAW_AGENT_DAEMON_PORT), '127.0.0.1');
`;

async function freePort() {
  const server = http.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  await once(server, 'close');
  return port;
}

function cleanEnv(extra) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('SUPERVISOR_')) delete env[key];
  }
  delete env.RAW_AGENT_AUTH_TOKEN;
  delete env.RAW_AGENT_DAEMON_HOST;
  delete env.RAW_AGENT_DAEMON_PORT;
  delete env.pm_exec_path;
  return { ...env, ...extra };
}

function killGroup(child) {
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    /* already gone */
  }
}

/** Runs `node <entry>` in its own process group; the group is killed when the test ends. */
function spawnNode(t, entry, env) {
  let output = '';
  const child = spawn(process.execPath, [entry], { cwd: root, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  // 'close' also waits for the daemon fixture, which shares the output pipes.
  const closed = once(child, 'close');
  t.after(async () => {
    killGroup(child);
    await closed;
  });
  return { child, closed, output: () => output };
}

/** A temp dir with the daemon fixture, its env file and the state it starts from. */
async function prepareDaemon(t, { supervisorToken = '', daemonToken = supervisorToken, files = {} } = {}) {
  const dir = createTempDir(t, 'supervisor-restart');
  const port = await freePort();
  const put = (name, content = '') => {
    writeFileSync(join(dir, `${name}.tmp`), content);
    renameSync(join(dir, `${name}.tmp`), join(dir, name));
  };
  put('daemon-fixture.mjs', FIXTURE);
  // Quoted padding: the supervisor has to trim the token like the daemon does.
  const tokenLine = supervisorToken ? `RAW_AGENT_AUTH_TOKEN="  ${supervisorToken}  "\n` : '';
  put('test.env', `RAW_AGENT_DAEMON_HOST=127.0.0.1\nRAW_AGENT_DAEMON_PORT=${port}\n${tokenLine}`);
  if (daemonToken) put('token', daemonToken);
  for (const [name, content] of Object.entries(files)) put(name, content);

  const events = () => {
    if (!existsSync(join(dir, 'events.jsonl'))) return [];
    return readFileSync(join(dir, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  };
  return {
    dir,
    port,
    put,
    remove: (name) => rmSync(join(dir, name)),
    has: (name) => existsSync(join(dir, name)),
    generation: () => Number(readFileSync(join(dir, 'generation'), 'utf8')),
    events,
    checks: (gen) => events().filter((e) => e.url === RESTART_PATH && (gen === undefined || e.gen === gen)),
    acks: () => events().filter((e) => e.url === ACK_PATH),
    env: (extra) => cleanEnv({
      SUPERVISOR_ENV_FILE: join(dir, 'test.env'),
      SUPERVISOR_DAEMON_ENTRY: join(dir, 'daemon-fixture.mjs'),
      SUPERVISOR_POLL_MS: '50',
      ...extra
    })
  };
}

async function startSupervisor(t, options) {
  const daemon = await prepareDaemon(t, options);
  const run = spawnNode(t, supervisorPath, daemon.env());
  return { ...daemon, output: run.output };
}

async function until(read, what, output = () => '') {
  const value = await waitFor(read);
  assert.ok(value, `timed out waiting for ${what}\n${output()}`);
  return value;
}

/** Proves "nothing more happens" by letting the supervisor poll again instead of sleeping. */
async function untilMoreChecks(s, gen, count = 4) {
  const target = s.checks(gen).length + count;
  await until(() => s.checks(gen).length >= target, `${count} more polls`, s.output);
}

const countMatches = (text, pattern) => [...text.matchAll(pattern)].length;

// These mostly wait on child processes, so they run side by side; each has its own dir and port.
describe('监督进程端到端', { concurrency: true }, () => {
  test('配置令牌后，重启请求带 Bearer 送达，新进程健康后才确认 [AC:rsibench-self-heal-inheritance#AC-4]', async (t) => {
    const s = await startSupervisor(t, {
      supervisorToken: TOKEN,
      files: { 'request.json': JSON.stringify(REQUEST) }
    });
    await until(() => s.acks().length > 0, 'ACK', s.output);
    await untilMoreChecks(s, 2);

    const events = s.events();
    const guarded = events.filter((e) => e.url.startsWith(RESTART_PATH));
    assert.deepEqual([...new Set(guarded.map((e) => e.auth))], [`Bearer ${TOKEN}`]);
    assert.deepEqual(s.acks().map((e) => [e.gen, e.status]), [[2, 200]]);

    const ackAt = events.findIndex((e) => e.url === ACK_PATH);
    const healthyAt = events.findIndex((e) => e.gen === 2 && e.url === '/api/health' && e.status === 200);
    assert.ok(healthyAt >= 0 && healthyAt < ackAt, 'generation 2 must be healthy before the ACK');

    assert.equal(s.generation(), 2, 'exactly one restart');
    assert.equal(s.has('request.json'), false);
    assert.equal(s.output().includes(TOKEN), false, 'the token must not be logged');
  });

  test('新进程还没健康时不确认，健康后再确认 [AC:rsibench-self-heal-inheritance#AC-4]', async (t) => {
    const s = await startSupervisor(t, {
      supervisorToken: TOKEN,
      files: { 'request.json': JSON.stringify(REQUEST), 'unhealthy-2': '' }
    });
    const failedProbes = () => s.events().filter((e) => e.gen === 2 && e.status === 503).length;
    await until(() => failedProbes() >= 3, 'failed health probes', s.output);
    assert.equal(s.acks().length, 0);
    assert.equal(s.has('request.json'), true);

    s.remove('unhealthy-2');
    await until(() => s.acks().length > 0, 'ACK', s.output);
    await untilMoreChecks(s, 2);
    assert.deepEqual(s.acks().map((e) => e.gen), [2]);
    assert.equal(s.generation(), 2);
  });

  test('确认被拒绝时只重试确认，不会反复重启；新请求仍会重启 [AC:rsibench-self-heal-inheritance#AC-4]', async (t) => {
    const s = await startSupervisor(t, {
      supervisorToken: TOKEN,
      files: { 'request.json': JSON.stringify(REQUEST), 'ack-status': '500' }
    });
    await until(() => s.acks().length >= 4, 'repeated ACK attempts', s.output);
    assert.equal(s.generation(), 2, 'a rejected ACK must not restart again');
    assert.equal(countMatches(s.output(), /restart-request ACK failed/g), 1);

    s.remove('ack-status');
    await until(() => !s.has('request.json'), 'accepted ACK', s.output);
    assert.equal(s.generation(), 2);

    s.put('request.json', JSON.stringify({ ...REQUEST, requestedAt: '2026-12-28T01:00:00.000Z', runId: 'sheal_2' }));
    await until(() => s.acks().some((e) => e.gen === 3), 'ACK of the second request', s.output);
    await untilMoreChecks(s, 3);
    assert.equal(s.generation(), 3);
  });

  test('新进程确认前崩溃，由下一个健康的进程补上确认 [AC:rsibench-self-heal-inheritance#AC-4]', async (t) => {
    const s = await startSupervisor(t, {
      supervisorToken: TOKEN,
      files: { 'request.json': JSON.stringify(REQUEST), 'crash-2': '' }
    });
    await until(() => s.acks().length > 0, 'ACK', s.output);
    await untilMoreChecks(s, 3);
    assert.deepEqual(s.acks().map((e) => e.gen), [3]);
    assert.equal(s.generation(), 3);
  });

  test('进程被信号杀死后照常重启，并由新进程补上确认 [AC:rsibench-self-heal-inheritance#AC-4]', async (t) => {
    const s = await startSupervisor(t, {
      supervisorToken: TOKEN,
      files: { 'request.json': JSON.stringify(REQUEST), 'killed-2': '' }
    });
    await until(() => s.acks().length > 0, 'ACK', s.output);
    assert.deepEqual(s.acks().map((e) => e.gen), [3]);
    assert.match(s.output(), /daemon crashed \(code=SIGKILL\), restart #1/);
  });

  test('旧进程不理会 SIGTERM 时强制结束，再重启并确认', async (t) => {
    const s = await startSupervisor(t, {
      files: { 'request.json': JSON.stringify(REQUEST), 'stubborn-1': '' }
    });
    await until(() => s.acks().length > 0, 'ACK', s.output);
    assert.deepEqual(s.acks().map((e) => e.gen), [2]);
  });

  test('没有令牌时不发送 Authorization', async (t) => {
    const s = await startSupervisor(t, { files: { 'request.json': JSON.stringify(REQUEST) } });
    await until(() => s.acks().length > 0, 'ACK', s.output);
    assert.deepEqual([...new Set(s.events().map((e) => e.auth))], [null]);
    assert.equal(s.generation(), 2);
  });

  test('令牌对不上时只提醒一次，不重启 [AC:rsibench-self-heal-inheritance#AC-4]', async (t) => {
    const s = await startSupervisor(t, {
      daemonToken: TOKEN,
      files: { 'request.json': JSON.stringify(REQUEST) }
    });
    await until(() => s.checks().length >= 4, 'rejected polls', s.output);
    assert.deepEqual([...new Set(s.checks().map((e) => e.status))], [401]);
    assert.equal(countMatches(s.output(), /HTTP 401.*RAW_AGENT_AUTH_TOKEN/g), 1);
    assert.equal(s.generation(), 1);
  });

  test('仅导入模块没有副作用，继承到 pm_exec_path 也一样', async (t) => {
    const daemon = await prepareDaemon(t);
    daemon.put('test.env', `RAW_AGENT_DAEMON_PORT=${daemon.port}\nSUPERVISOR_IMPORT_MARKER=loaded\n`);
    daemon.put('importer.mjs', `
      await import(${JSON.stringify(pathToFileURL(supervisorPath).href)});
      console.log(JSON.stringify({
        marker: process.env.SUPERVISOR_IMPORT_MARKER ?? null,
        sigint: process.listenerCount('SIGINT'),
        sigterm: process.listenerCount('SIGTERM')
      }));
    `);
    for (const extra of [{}, { pm_exec_path: supervisorPath }]) {
      const run = spawnNode(t, join(daemon.dir, 'importer.mjs'), daemon.env(extra));
      const exit = await until(() => run.child.exitCode !== null && { code: run.child.exitCode }, 'importer exit', run.output);
      await run.closed;
      assert.equal(exit.code, 0, run.output());
      assert.deepEqual(JSON.parse(run.output()), { marker: null, sigint: 0, sigterm: 0 });
      assert.equal(daemon.has('generation'), false, 'no daemon may be spawned');
    }
  });

  test('经 PM2 容器导入时正常启动监督进程', async (t) => {
    const daemon = await prepareDaemon(t);
    // Same call as PM2's lib/ProcessContainerFork.js.
    daemon.put('ProcessContainerFork.js', "import(require('url').pathToFileURL(process.env.pm_exec_path));\n");
    const run = spawnNode(t, join(daemon.dir, 'ProcessContainerFork.js'), daemon.env({ pm_exec_path: supervisorPath }));
    await until(() => daemon.checks(1).length > 0, 'supervised daemon polled', run.output);
    assert.match(run.output(), new RegExp(`starting \\(poll=50ms.*daemon=http://127\\.0\\.0\\.1:${daemon.port}\\)`));
  });
});

class FakeChild extends EventEmitter {
  exitCode = null;
  signalCode = null;
  kill(signal) {
    this.signalCode = signal;
    this.emit('exit', null, signal);
    return true;
  }
}

/** In-process daemon stub for cases that need an injected timeout or a fake child. */
async function startStub(t, { onCheck = () => {} } = {}) {
  const stub = { healthy: true, checks: 0, acks: 0 };
  const server = http.createServer((req, res) => {
    let body = { ok: stub.healthy };
    if (req.url === RESTART_PATH) {
      stub.checks += 1;
      onCheck(stub);
      body = { restartRequest: REQUEST };
    } else if (req.url === ACK_PATH) {
      stub.acks += 1;
    }
    res.writeHead(req.url === '/api/health' && !stub.healthy ? 503 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  stub.baseUrl = `http://127.0.0.1:${server.address().port}`;
  return stub;
}

function captureWarnings(t) {
  const warnings = [];
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', (message) => { warnings.push(message); });
  return warnings;
}

test('新进程超时仍不健康时不确认，并说明请求留待人工处理 [AC:rsibench-self-heal-inheritance#AC-4]', async (t) => {
  const warnings = captureWarnings(t);
  const stub = await startStub(t);
  const options = { baseUrl: stub.baseUrl, pollMs: 10, state: createRestartState(), healthTimeoutMs: 200 };

  assert.equal(await watchChild(new FakeChild(), options), true, 'the request stops the old child');
  assert.equal(stub.acks, 0);
  assert.deepEqual(warnings, []);

  stub.healthy = false;
  assert.equal(await watchChild(new FakeChild(), options), false);
  assert.equal(stub.acks, 0);
  assert.equal(warnings.filter((w) => /NOT acknowledged.*left pending/.test(w)).length, 1);
});

test('端口有应答但新进程已退出时不确认 [AC:rsibench-self-heal-inheritance#AC-4]', async (t) => {
  captureWarnings(t);
  const exited = Object.assign(new FakeChild(), { exitCode: 1 });
  const killed = Object.assign(new FakeChild(), { signalCode: 'SIGKILL' });
  const dying = new FakeChild();
  const stub = await startStub(t, { onCheck: () => { dying.exitCode = 1; } }); // dies between the check and the ACK
  const state = { ...createRestartState(), restartedFor: restartRequestKey(REQUEST), ackPending: true };

  assert.equal(await watchChild(exited, { baseUrl: stub.baseUrl, pollMs: 10, state }), false);
  assert.equal(await watchChild(killed, { baseUrl: stub.baseUrl, pollMs: 10, state }), false);
  assert.equal(stub.checks, 0);
  assert.equal(await watchChild(dying, { baseUrl: stub.baseUrl, pollMs: 10, state }), false);
  assert.equal(stub.checks, 1);
  assert.equal(stub.acks, 0);
  assert.equal(state.ackPending, true);
});

test('检查和确认区分「没有请求」与「连不上」', async () => {
  const closed = `http://127.0.0.1:${await freePort()}`;
  assert.equal(await checkRestartRequest(closed), undefined);
  assert.equal(await ackRestartRequest(closed), false);
});

test('入口判断：直接运行、软链接和 PM2 容器成立，其余不成立', (t) => {
  const dir = createTempDir(t, 'supervisor-entry');
  const link = join(dir, 'linked.mjs');
  symlinkSync(supervisorPath, link);
  const container = join(dir, 'ProcessContainerFork.js');

  assert.equal(isSupervisorEntry(supervisorPath, ''), true);
  assert.equal(isSupervisorEntry(link, ''), true);
  assert.equal(isSupervisorEntry(container, supervisorPath), true);

  assert.equal(isSupervisorEntry(container, ''), false);
  assert.equal(isSupervisorEntry(container, join(dir, 'missing.mjs')), false);
  assert.equal(isSupervisorEntry(join(dir, 'missing.mjs'), supervisorPath), false);
  assert.equal(isSupervisorEntry(fileURLToPath(import.meta.url), supervisorPath), false);
  assert.equal(isSupervisorEntry('', supervisorPath), false);
});
