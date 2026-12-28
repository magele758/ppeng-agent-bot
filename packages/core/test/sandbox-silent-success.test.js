import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSshRegisteredMachineBackend } from '../dist/registered-machines/ssh-backend.js';
import { CloudflareComputerClient } from '../dist/sandbox/cloudflare-computer-client.js';
import { MicroserviceAgentSandbox } from '../dist/sandbox/microservice-agent-sandbox.js';
import { SandboxManager } from '../dist/sandbox/os-sandbox.js';
import { bindSandboxSettingsStore } from '../dist/sandbox/sandbox-settings.js';
import { createBuiltinTools } from '../dist/tools/builtin-tools.js';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';

function jsonResponse(raw) {
  return new Response(raw, { status: 200, headers: { 'content-type': 'application/json' } });
}

function toolContext(t) {
  const root = createTempDir(t, 'sandbox-silent-success');
  return {
    repoRoot: root,
    workspaceRoot: root,
    stateDir: root,
    agent: { id: 'test' },
    session: { id: 'test' }
  };
}

test('microservice HTTP 200 requires a finite numeric exit code [AC:rsibench-sandbox-silent-success#AC-1]', async (t) => {
  let body;
  t.mock.method(globalThis, 'fetch', async () => jsonResponse(body));
  const sandbox = new MicroserviceAgentSandbox({ RAW_AGENT_SANDBOX_RUNNER_URL: 'https://runner.example' });
  const request = { command: 'true', cwd: '/workspace', workspace: '/workspace' };

  for (const raw of [
    '{"stdout":"partial output","stderr":"runner warning"}',
    '{"stdout":"partial output","stderr":"runner warning","code":"0"}',
    '{"stdout":"partial output","stderr":"runner warning","code":1e400}'
  ]) {
    body = raw;
    const result = await sandbox.execute(request);
    assert.equal(result.code, 1, raw);
    assert.equal(result.stdout, 'partial output');
    assert.equal(result.stderr, 'runner warning\n[sandbox:microservice] missing numeric exit code in runner response');
  }

  body = '{"stdout":"done","stderr":"","code":0}';
  const success = await sandbox.execute(request);
  assert.equal(success.code, 0);
  assert.equal(success.stderr, '');
});

test('microservice sandbox covers unconfigured, HTTP error, abort, and invalid-JSON paths', async (t) => {
  const request = { command: 'true', cwd: '/workspace', workspace: '/workspace' };

  const unset = new MicroserviceAgentSandbox({});
  const missing = await unset.execute(request);
  assert.equal(missing.code, 127);
  assert.equal(missing.backend, 'microservice-unconfigured');

  const sandbox = new MicroserviceAgentSandbox({ RAW_AGENT_SANDBOX_RUNNER_URL: 'https://runner.example/' });
  let handler;
  t.mock.method(globalThis, 'fetch', async (_url, init) => handler(init));

  handler = async () => new Response('boom', { status: 502 });
  const httpErr = await sandbox.execute({ ...request, timeoutMs: 5000 });
  assert.equal(httpErr.code, 1);
  assert.equal(httpErr.stderr, 'boom');

  handler = async () => new Response('', { status: 503 });
  const emptyErr = await sandbox.execute(request);
  assert.equal(emptyErr.code, 1);
  assert.equal(emptyErr.stderr, 'HTTP 503');

  handler = async () => new Response('not-json', { status: 200 });
  const badJson = await sandbox.execute(request);
  assert.equal(badJson.code, 1);
  assert.match(badJson.stderr, /missing numeric exit code/);

  handler = async () => new Response('null', { status: 200 });
  const nullJson = await sandbox.execute(request);
  assert.equal(nullJson.code, 1);
  assert.match(nullJson.stderr, /missing numeric exit code/);

  const preAborted = new AbortController();
  preAborted.abort();
  handler = async (init) => {
    assert.equal(init.signal.aborted, true);
    throw new Error('aborted');
  };
  const aborted = await sandbox.execute({ ...request, signal: preAborted.signal });
  assert.equal(aborted.code, 1);
  assert.equal(aborted.stderr, '[sandbox:microservice] aborted');

  const liveAbort = new AbortController();
  handler = async (init) => {
    liveAbort.abort();
    assert.equal(init.signal.aborted, true);
    throw 'string failure';
  };
  const liveRes = await sandbox.execute({ ...request, signal: liveAbort.signal });
  assert.equal(liveRes.code, 1);
  assert.equal(liveRes.stderr, '[sandbox:microservice] string failure');
});

test('Cloudflare HTTP 200 requires exit evidence [AC:rsibench-sandbox-silent-success#AC-1]', async () => {
  let body;
  const client = new CloudflareComputerClient({
    endpoint: 'https://computer.example',
    fetchImpl: async () => jsonResponse(body)
  });

  for (const raw of [
    '{"stdout":"partial output","stderr":"worker warning"}',
    '{"stdout":"partial output","stderr":"worker warning","status":"failed","code":"0"}',
    '{"stdout":"partial output","stderr":"worker warning","exitCode":1e400}',
    '{"stdout":"partial output","stderr":"worker warning","exitCode":0.5}'
  ]) {
    body = raw;
    const result = await client.exec({ command: 'true' });
    assert.equal(result.code, 1, raw);
    assert.equal(result.stdout, 'partial output');
    assert.equal(result.stderr, 'worker warning\n[sandbox:cloudflare-computer] missing exit code in response');
  }

  for (const raw of ['{"exitCode":0}', '{"code":0}', '{"status":"success"}']) {
    body = raw;
    const success = await client.exec({ command: 'true' });
    assert.deepEqual(success, { code: 0, stdout: '', stderr: '' }, raw);
  }
});

test('bg_check reports an errored job as failed and returns its full JSON [AC:rsibench-sandbox-silent-success#AC-3]', async (t) => {
  const job = {
    id: 'job-1', sessionId: 'test', command: 'exit 7', status: 'error', result: 'build failed',
    createdAt: '2026-12-28T00:00:00.000Z', updatedAt: '2026-12-28T00:00:01.000Z'
  };
  const tool = createBuiltinTools({
    getBackgroundJob: async () => job,
    listBackgroundJobs: async () => [job]
  }).find(({ name }) => name === 'bg_check');
  const context = toolContext(t);

  const result = await tool.execute(context, { jobId: job.id });
  assert.equal(result.ok, false);
  const payload = JSON.parse(result.content);
  assert.deepEqual(payload, {
    ...job,
    result: '«external source=shell label=exit 7»\nbuild failed\n«end external»'
  });

  const list = await tool.execute(context, {});
  assert.equal(list.ok, true);
  assert.deepEqual(JSON.parse(list.content), [payload]);
});

function mockEvidenceRunner(t, responseForCommand) {
  const oldKind = process.env.RAW_AGENT_AGENT_SANDBOX_KIND;
  process.env.RAW_AGENT_AGENT_SANDBOX_KIND = 'native';
  bindSandboxSettingsStore({ getDaemonControl: () => ({ mode: 'direct' }), setDaemonControl() {} });
  t.after(() => {
    if (oldKind === undefined) delete process.env.RAW_AGENT_AGENT_SANDBOX_KIND;
    else process.env.RAW_AGENT_AGENT_SANDBOX_KIND = oldKind;
    bindSandboxSettingsStore(undefined);
  });
  t.mock.method(SandboxManager.prototype, 'execute', async (command) => ({
    stdout: '', stderr: '', code: 0, signal: null, tier: 0, backend: 'direct',
    ...responseForCommand(command)
  }));
  return createBuiltinTools({}).find(({ name }) => name === 'work_evidence');
}

test('work_evidence rejects a signaled verification even with exit code zero [AC:rsibench-sandbox-silent-success#AC-3]', async (t) => {
  const verify = 'printf verified';
  const responses = {
    'LC_ALL=C git rev-parse --is-inside-work-tree': { stdout: 'true' },
    'git rev-parse --abbrev-ref HEAD': { stdout: 'main' },
    'git rev-parse --short HEAD': { stdout: 'abc1234' },
    'git status --porcelain=v1': {},
    [verify]: { signal: 'SIGTERM' }
  };
  const tool = mockEvidenceRunner(t, (command) => {
    assert.ok(Object.hasOwn(responses, command), `unexpected command: ${command}`);
    return responses[command];
  });

  const result = await tool.execute(toolContext(t), { verify_command: verify, include_diff_stat: false });
  assert.equal(result.ok, false, result.content);
  const payload = JSON.parse(result.content);
  assert.equal(payload.git_is_repo, true);
  assert.equal(payload.verify.exit_code, 0);
  assert.equal(payload.verify.signal, 'SIGTERM');

  responses[verify] = { timedOut: true };
  const timeout = await tool.execute(toolContext(t), { verify_command: verify, include_diff_stat: false });
  assert.equal(timeout.ok, false, timeout.content);
  const timeoutVerify = JSON.parse(timeout.content).verify;
  assert.equal(timeoutVerify.exit_code, 0);
  assert.equal(timeoutVerify.timed_out, true);
});

test('work_evidence rejects an operational git probe failure without verification [AC:rsibench-sandbox-silent-success#AC-3]', async (t) => {
  let gitResult = { code: 127, stderr: 'git: runner unavailable' };
  const tool = mockEvidenceRunner(t, (command) => {
    assert.equal(command, 'LC_ALL=C git rev-parse --is-inside-work-tree');
    return gitResult;
  });
  const context = toolContext(t);

  const result = await tool.execute(context, {});
  assert.equal(result.ok, false, result.content);
  const payload = JSON.parse(result.content);
  assert.equal(payload.git_is_repo, false);
  assert.equal(payload.git_error, 'git: runner unavailable');

  gitResult = { code: 1 };
  const silentFailure = await tool.execute(context, {});
  assert.equal(silentFailure.ok, false, silentFailure.content);
  assert.ok(JSON.parse(silentFailure.content).git_error);
});

test('work_evidence rejects a failed git status probe after finding the worktree [AC:rsibench-sandbox-silent-success#AC-3]', async (t) => {
  const responses = {
    'LC_ALL=C git rev-parse --is-inside-work-tree': { stdout: 'true' },
    'git rev-parse --abbrev-ref HEAD': { stdout: 'main' },
    'git rev-parse --short HEAD': { stdout: 'abc1234' },
    'git status --porcelain=v1': { code: 128, stderr: 'git status unavailable' }
  };
  const tool = mockEvidenceRunner(t, (command) => {
    assert.ok(Object.hasOwn(responses, command), `unexpected command: ${command}`);
    return responses[command];
  });

  const result = await tool.execute(toolContext(t), { include_diff_stat: false });
  assert.equal(result.ok, false, result.content);
  const payload = JSON.parse(result.content);
  assert.equal(payload.git_is_repo, true);
  assert.equal(payload.git_status_porcelain_lines, null);
  assert.equal(payload.git_error, 'git status unavailable');
});

const machine = { machineId: 'test', label: 'Test', kind: 'desktop', connected: true, sshAlias: 'test' };

function sshFixture(t, script) {
  const sshBin = join(createTempDir(t, 'sandbox-ssh'), 'ssh');
  writeFileSync(sshBin, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return createSshRegisteredMachineBackend({ sshBin });
}

test('SSH shell reports the signal that terminated the client [AC:rsibench-sandbox-silent-success#AC-3]', { skip: process.platform === 'win32' }, async (t) => {
  const backend = sshFixture(t, 'kill -TERM "$$"');
  const result = await backend.shell(machine, { command: 'true' });
  assert.equal(result.ok, false, result.content);
  assert.match(result.content, /\[signal: SIGTERM\]/);
  assert.equal(result.exitCode, undefined);
});

test('SSH shell reports a timeout even when the client exits zero on SIGTERM [AC:rsibench-sandbox-silent-success#AC-3]', { skip: process.platform === 'win32' }, async (t) => {
  const backend = sshFixture(t, "trap 'exit 0' TERM\nsleep 10\nexit 19");
  const result = await backend.shell(machine, { command: 'true', timeoutMs: 1000 });
  assert.equal(result.ok, false, result.content);
  assert.match(result.content, /\[timed out\]/);
  assert.equal(result.exitCode, 0);
});
