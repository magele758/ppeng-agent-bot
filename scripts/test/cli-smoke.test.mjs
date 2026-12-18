import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function runCli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', 'apps/cli/src/index.ts', ...args], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, RAW_AGENT_AUTH_TOKEN: '' }
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`cli timed out\n${stderr}\n${stdout}`));
    }, 20000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

function assertUsage(result) {
  assert.equal(result.status, 0);
  assert.match(result.stdout, /raw-agent CLI/);
  assert.match(result.stdout, /Commands:/);
  assert.match(result.stdout, /chat <message>/);
  assert.doesNotMatch(`${result.stderr}\n${result.stdout}`, /ECONNREFUSED|daemon not listening/);
}

test('无参数时打印用法并退出 [AC:cross-end-wire-golden#AC-4]', async () => {
  assertUsage(await runCli([]));
});

test('请求帮助时打印用法并退出 [AC:cross-end-wire-golden#AC-4]', async () => {
  const help = await runCli(['--help']);
  const bare = await runCli([]);
  assertUsage(help);
  assert.equal(help.status, bare.status);
  assert.equal(help.stdout, bare.stdout);
});

test('未知命令打印用法并退出 [AC:cross-end-wire-golden#AC-4]', async () => {
  const unknown = await runCli(['not-a-real-command']);
  const bare = await runCli([]);
  assertUsage(unknown);
  assert.equal(unknown.status, 0);
  assert.equal(unknown.stdout, bare.stdout);
});
