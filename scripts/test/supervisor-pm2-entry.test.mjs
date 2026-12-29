import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createTempDir } from './helpers/create-temp-dir.mjs';
import { isSupervisorEntry } from '../supervisor.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const supervisorPath = join(root, 'scripts', 'supervisor.mjs');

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

test('PM2 集群模式与 fork 模式容器入口识别 [AC:supervisor-pm2-cluster#AC-1]', (t) => {
  const dir = createTempDir(t, 'supervisor-pm2-containers');
  for (const name of [
    'ProcessContainer.js',
    'ProcessContainerBun.js',
    'ProcessContainerFork.js',
    'ProcessContainerForkBun.js'
  ]) {
    assert.equal(
      isSupervisorEntry(join(dir, name), supervisorPath),
      true,
      `expected ${name} with matching pm_exec_path to be recognized as supervisor entry`
    );
    assert.equal(
      isSupervisorEntry(join(dir, name), ''),
      false,
      `expected ${name} without matching pm_exec_path to be rejected`
    );
  }
});

test('经 PM2 cluster 模式 ProcessContainer.js 加载时正常拉起守护进程 [AC:supervisor-pm2-cluster#AC-1]', async (t) => {
  const dir = createTempDir(t, 'supervisor-pm2-cluster-e2e');
  const port = await freePort();
  const markerFile = join(dir, 'started.txt');
  const fixturePath = join(dir, 'daemon-fixture.mjs');
  const envFile = join(dir, 'test.env');
  const containerPath = join(dir, 'ProcessContainer.js');

  writeFileSync(
    fixturePath,
    `
import http from 'node:http';
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(markerFile)}, 'up');
process.on('SIGTERM', () => process.exit(0));
http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(req.url === '/api/health' ? { ok: true } : { restartRequest: null }));
}).listen(Number(process.env.RAW_AGENT_DAEMON_PORT), '127.0.0.1');
`
  );
  writeFileSync(envFile, `RAW_AGENT_DAEMON_HOST=127.0.0.1\nRAW_AGENT_DAEMON_PORT=${port}\n`);
  writeFileSync(containerPath, "import(require('url').pathToFileURL(process.env.pm_exec_path));\n");

  let output = '';
  const child = spawn(process.execPath, [containerPath], {
    cwd: root,
    env: cleanEnv({
      pm_exec_path: supervisorPath,
      SUPERVISOR_ENV_FILE: envFile,
      SUPERVISOR_DAEMON_ENTRY: fixturePath,
      SUPERVISOR_POLL_MS: '50'
    }),
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const closed = once(child, 'close');
  t.after(async () => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* exited */ }
    await closed;
  });

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !existsSync(markerFile)) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(existsSync(markerFile), true, `daemon was not started under ProcessContainer.js\n${output}`);
  assert.equal(readFileSync(markerFile, 'utf8'), 'up');
  assert.match(output, new RegExp(`daemon=http://127\\.0\\.0\\.1:${port}`));
});

test('普通脚本继承 pm_exec_path 导入时不产生副作用 [AC:supervisor-pm2-cluster#AC-2]', async (t) => {
  const dir = createTempDir(t, 'supervisor-pm2-no-side-effects');
  const importerPath = join(dir, 'importer.mjs');
  writeFileSync(
    importerPath,
    `
await import(${JSON.stringify(pathToFileURL(supervisorPath).href)});
console.log(JSON.stringify({
  sigint: process.listenerCount('SIGINT'),
  sigterm: process.listenerCount('SIGTERM')
}));
`
  );

  let output = '';
  const child = spawn(process.execPath, [importerPath], {
    cwd: root,
    env: cleanEnv({ pm_exec_path: supervisorPath }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const [code] = await once(child, 'close');
  assert.equal(code, 0, output);
  assert.deepEqual(JSON.parse(output), { sigint: 0, sigterm: 0 });
  assert.equal(isSupervisorEntry(importerPath, supervisorPath), false);
});
