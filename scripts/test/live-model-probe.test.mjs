import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTempDir } from './helpers/create-temp-dir.mjs';
import {
  classifyLiveModelError,
  emitLiveModelSkip,
  isSkippableLiveModelFailure,
  modelsProbeUrl,
  probeLiveModel,
  runLiveModelProbeCli,
  shouldSoftSkipLiveModel
} from '../ci/live-model-probe.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const PROBE_SCRIPT = join(ROOT, 'scripts/ci/live-model-probe.mjs');

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

function isolatedEnv(dir, extra = {}) {
  return {
    PATH: process.env.PATH,
    GITHUB_ACTIONS: 'true',
    GITHUB_STEP_SUMMARY: join(dir, 'summary.md'),
    GITHUB_OUTPUT: join(dir, 'output.txt'),
    RAW_AGENT_MODEL_PROVIDER: 'openai-compatible',
    RAW_AGENT_API_KEY: '',
    RAW_AGENT_BASE_URL: '',
    RAW_AGENT_ANTHROPIC_URL: '',
    ...extra
  };
}

test('classifyLiveModelError maps auth quota upstream and unknown', () => {
  assert.equal(classifyLiveModelError(401), 'auth');
  assert.equal(classifyLiveModelError(403), 'auth');
  assert.equal(classifyLiveModelError({ status: 401 }), 'auth');
  assert.equal(classifyLiveModelError({ statusCode: 403 }), 'auth');
  assert.equal(classifyLiveModelError({ response: { status: 401 } }), 'auth');
  assert.equal(classifyLiveModelError({ error: { status: 403 } }), 'auth');
  assert.equal(classifyLiveModelError(402), 'quota');
  assert.equal(classifyLiveModelError(429), 'quota');
  assert.equal(classifyLiveModelError(500), 'upstream');
  assert.equal(classifyLiveModelError({ status: 503 }), 'upstream');
  const timeout = new Error('The operation was aborted');
  timeout.name = 'AbortError';
  assert.equal(classifyLiveModelError(timeout), 'upstream');
  const timed = new Error('connect ETIMEDOUT');
  timed.code = 'ETIMEDOUT';
  assert.equal(classifyLiveModelError(timed), 'upstream');
  assert.equal(classifyLiveModelError(new Error('insufficient balance')), 'quota');
  assert.equal(classifyLiveModelError(new Error('quota exceeded')), 'quota');
  assert.equal(classifyLiveModelError(new Error('rate limit')), 'quota');
  assert.equal(classifyLiveModelError(new Error('invalid key')), 'auth');
  assert.equal(classifyLiveModelError(new Error('Unauthorized')), 'auth');
  assert.equal(classifyLiveModelError(new Error('HTTP 401 from upstream')), 'auth');
  assert.equal(classifyLiveModelError(new Error('model exploded')), 'unknown');
  assert.equal(classifyLiveModelError(new Error('fetch failed')), 'upstream');
  assert.equal(isSkippableLiveModelFailure('auth'), true);
  assert.equal(isSkippableLiveModelFailure('quota'), true);
  assert.equal(isSkippableLiveModelFailure('upstream'), true);
  assert.equal(isSkippableLiveModelFailure('unknown'), false);
});

test('probeLiveModel uses fake fetchImpl for ok 401 and timeout', async () => {
  assert.equal(modelsProbeUrl('https://example.test/v1/'), 'https://example.test/v1/models');
  assert.equal(modelsProbeUrl('https://example.test/v1/models'), 'https://example.test/v1/models');

  const env = {
    RAW_AGENT_MODEL_PROVIDER: 'openai-compatible',
    RAW_AGENT_API_KEY: 'sk-test-secret-key',
    RAW_AGENT_BASE_URL: 'https://example.test/v1/'
  };
  const ok = await probeLiveModel({
    env,
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://example.test/v1/models');
      assert.equal(init.method, 'GET');
      assert.equal(init.headers.authorization, 'Bearer sk-test-secret-key');
      assert.ok(init.signal);
      return { ok: true, status: 200, text: async () => '{"data":[]}' };
    }
  });
  assert.equal(ok.usable, true);

  const denied = await probeLiveModel({
    env,
    fetchImpl: async () => ({ ok: false, status: 401, text: async () => 'invalid key' })
  });
  assert.equal(denied.usable, false);
  assert.equal(denied.kind, 'auth');
  assert.equal(String(denied.detail).includes('sk-test-secret-key'), false);

  const timeout = await probeLiveModel({
    env,
    timeoutMs: 20,
    fetchImpl: (_url, init) =>
      new Promise((_, reject) => {
        // Node 22 AbortSignal.timeout() is unref'd; keep the loop alive until it fires.
        const keepAlive = setTimeout(() => {}, 500);
        init.signal.addEventListener('abort', () => {
          clearTimeout(keepAlive);
          const err = new Error('The operation was aborted due to timeout');
          err.name = 'AbortError';
          reject(err);
        }, { once: true });
      })
  });
  assert.equal(timeout.usable, false);
  assert.equal(timeout.kind, 'upstream');
});

test('anthropic probe uses RAW_AGENT_ANTHROPIC_URL', async () => {
  const seen = [];
  const result = await probeLiveModel({
    env: {
      RAW_AGENT_MODEL_PROVIDER: 'anthropic-compatible',
      RAW_AGENT_API_KEY: 'anth-secret-key',
      RAW_AGENT_ANTHROPIC_URL: 'https://anthropic.example/v1',
      RAW_AGENT_BASE_URL: 'https://openai.example/v1'
    },
    fetchImpl: async (url, init) => {
      seen.push({ url, headers: init.headers });
      return { ok: true, status: 200, text: async () => '{}' };
    }
  });
  assert.equal(result.usable, true);
  assert.equal(seen[0]?.url, 'https://anthropic.example/v1/models');
  assert.equal(seen[0]?.headers['x-api-key'], 'anth-secret-key');
});

test('soft-skip helpers write warning and summary without leaking keys', (t) => {
  const dir = createTempDir(t, 'live-model-skip-');
  const summary = join(dir, 'summary.md');
  writeFileSync(summary, '');
  const env = isolatedEnv(dir, { RAW_AGENT_API_KEY: 'sk-live-secret-value' });
  assert.equal(shouldSoftSkipLiveModel(env, []), true);
  assert.equal(shouldSoftSkipLiveModel({}, ['node', 'probe.mjs', '--soft-skip-auth']), true);
  assert.equal(shouldSoftSkipLiveModel({}, ['node', 'probe.mjs']), false);

  const logs = [];
  const original = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  try {
    emitLiveModelSkip({
      kind: 'auth',
      detail: 'invalid key sk-live-secret-value',
      env
    });
  } finally {
    console.log = original;
  }
  assert.match(logs.join('\n'), /::warning title=Live model credential unusable::/);
  assert.equal(logs.join('\n').includes('sk-live-secret-value'), false);
  const written = readFileSync(summary, 'utf8');
  assert.match(written, /Live model credential unusable/);
  assert.equal(written.includes('sk-live-secret-value'), false);
});

test('CLI soft-skip exits 0 on missing CI credentials and writes GITHUB_OUTPUT', async (t) => {
  const dir = createTempDir(t, 'live-model-cli-');
  const env = isolatedEnv(dir);
  writeFileSync(env.GITHUB_STEP_SUMMARY, '');
  writeFileSync(env.GITHUB_OUTPUT, '');
  const spawned = spawnSync(process.execPath, [PROBE_SCRIPT, '--soft-skip-auth'], {
    encoding: 'utf8',
    env,
    timeout: 15000
  });
  assert.equal(spawned.status, 0, spawned.stderr);
  assert.match(`${spawned.stdout}\n${spawned.stderr}`, /::warning title=Live model credential unusable::/);
  assert.match(readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), /Live model credential unusable/);
  assert.match(readFileSync(env.GITHUB_OUTPUT, 'utf8'), /usable=false/);

  const code = await runLiveModelProbeCli({
    env: isolatedEnv(dir, { GITHUB_ACTIONS: 'true' }),
    argv: ['node', PROBE_SCRIPT],
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' })
  });
  assert.equal(code, 0);
});

test('CLI probe against local 401 server soft-skips and unknown stays red', async (t) => {
  const dir = createTempDir(t, 'live-model-http-');
  const server = createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(401, { 'content-type': 'text/plain' });
      res.end('unauthorized');
      return;
    }
    if (req.url === '/missing/models') {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('no models');
      return;
    }
    res.writeHead(418);
    res.end('teapot');
  });
  t.after(() => closeServer(server));
  const port = await listen(server);
  const env = isolatedEnv(dir, {
    RAW_AGENT_API_KEY: 'sk-local-secret-key',
    RAW_AGENT_BASE_URL: `http://127.0.0.1:${port}/v1`
  });
  writeFileSync(env.GITHUB_STEP_SUMMARY, '');
  writeFileSync(env.GITHUB_OUTPUT, '');

  const logs = [];
  const original = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  let deniedCode;
  try {
    deniedCode = await runLiveModelProbeCli({
      env,
      argv: ['node', PROBE_SCRIPT, '--soft-skip-auth'],
      timeoutMs: 2000
    });
  } finally {
    console.log = original;
  }
  assert.equal(deniedCode, 0);
  assert.match(logs.join('\n'), /::warning title=Live model credential unusable::auth:/);
  assert.equal(logs.join('\n').includes('sk-local-secret-key'), false);
  assert.match(readFileSync(env.GITHUB_OUTPUT, 'utf8'), /usable=false/);

  const teapot = await probeLiveModel({
    env: isolatedEnv(dir, {
      RAW_AGENT_API_KEY: 'sk-local-secret-key',
      RAW_AGENT_BASE_URL: `http://127.0.0.1:${port}/other`
    }),
    timeoutMs: 2000
  });
  assert.equal(teapot.usable, false);
  assert.equal(teapot.kind, 'unknown');

  const unknownEnv = isolatedEnv(dir, {
    GITHUB_ACTIONS: 'false',
    RAW_AGENT_API_KEY: 'sk-local-secret-key',
    RAW_AGENT_BASE_URL: `http://127.0.0.1:${port}/other`
  });
  const unknownCode = await runLiveModelProbeCli({
    env: unknownEnv,
    argv: ['node', PROBE_SCRIPT],
    timeoutMs: 2000
  });
  assert.equal(unknownCode, 1);

  const missingModels = await probeLiveModel({
    env: isolatedEnv(dir, {
      RAW_AGENT_API_KEY: 'sk-local-secret-key',
      RAW_AGENT_BASE_URL: `http://127.0.0.1:${port}/missing`
    }),
    timeoutMs: 2000
  });
  assert.equal(missingModels.usable, true);

  const key = 'sk-boundary-secret-0123456789abcdef';
  const straddlingBody = `${'x'.repeat(230)}${key}-tail`;
  const boundary = await probeLiveModel({
    env: isolatedEnv(dir, {
      RAW_AGENT_API_KEY: key,
      RAW_AGENT_BASE_URL: 'https://example.test/v1'
    }),
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      text: async () => straddlingBody
    }),
    timeoutMs: 2000
  });
  assert.equal(boundary.usable, false);
  assert.equal(boundary.kind, 'auth');
  assert.equal(boundary.detail.includes('sk-boundary'), false, `partial key leaked: ${boundary.detail}`);
  assert.equal(boundary.detail.includes(key.slice(0, 12)), false, `key prefix leaked: ${boundary.detail}`);

  let sawRedirectMode = '';
  const redirected = await probeLiveModel({
    env: isolatedEnv(dir, {
      RAW_AGENT_MODEL_PROVIDER: 'anthropic-compatible',
      RAW_AGENT_API_KEY: 'k123',
      RAW_AGENT_ANTHROPIC_URL: 'https://secret-host.internal/token-path'
    }),
    fetchImpl: async (_url, init) => {
      sawRedirectMode = init.redirect;
      return { ok: false, status: 302, text: async () => '' };
    },
    timeoutMs: 2000
  });
  assert.equal(sawRedirectMode, 'manual');
  assert.equal(redirected.usable, false);
  assert.equal(redirected.kind, 'upstream');

  const shortAndUrl = await probeLiveModel({
    env: isolatedEnv(dir, {
      RAW_AGENT_API_KEY: 'k123',
      RAW_AGENT_BASE_URL: 'https://user:pass@secret.example/v1'
    }),
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      text: async () => 'auth failed for k123 at https://user:pass@secret.example/v1'
    }),
    timeoutMs: 2000
  });
  assert.equal(shortAndUrl.detail.includes('k123'), false, shortAndUrl.detail);
  assert.equal(shortAndUrl.detail.includes('secret.example'), false, shortAndUrl.detail);

  const origLog = console.log;
  const captured = [];
  console.log = (...args) => captured.push(args.join(' '));
  try {
    emitLiveModelSkip({
      kind: 'auth',
      detail: 'bad key\n::error::injected-command\r\nline3',
      env: isolatedEnv(dir)
    });
  } finally {
    console.log = origLog;
  }
  assert.equal(captured.length, 1);
  assert.equal(captured[0].includes('\n'), false, 'annotation must stay single-line');
  assert.equal(captured[0].includes('\r'), false, 'annotation must strip carriage returns');
});

test('remote-smoke and compact-ab-eval share probe skip contract', () => {
  const smoke = readFileSync(join(ROOT, 'scripts/remote-smoke.mjs'), 'utf8');
  const compact = readFileSync(join(ROOT, 'scripts/compact-ab-eval.mjs'), 'utf8');
  const probe = readFileSync(join(ROOT, 'scripts/ci/live-model-probe.mjs'), 'utf8');
  for (const source of [smoke, compact]) {
    assert.match(source, /live-model-probe|classifyLiveModelError/);
    assert.match(source, /::warning title=Live model credential unusable/);
    assert.match(source, /--soft-skip-auth|shouldSoftSkipLiveModel/);
  }
  assert.match(probe, /::warning title=Live model credential unusable/);
  assert.match(compact, /short-circuit|Short-circuit/);
  assert.match(compact, /compactRecallPassed/);
  assert.match(compact, /process\.exitCode = 2/);
  assert.match(smoke, /text\.includes\('OK'\)/);
  assert.match(smoke, /process\.exit\(1\)/);
});

test('compact-ab.yml keeps continue-on-error and workspace build', () => {
  const yml = readFileSync(join(ROOT, '.github/workflows/compact-ab.yml'), 'utf8');
  assert.match(yml, /continue-on-error:\s*true/);
  assert.match(yml, /node scripts\/build-workspace\.mjs/);
  assert.doesNotMatch(yml, /pnpm run build/);
  assert.match(yml, /node scripts\/ci\/live-model-probe\.mjs --soft-skip-auth/);
  assert.match(yml, /actions\/checkout@v4/);
  const checkoutAt = yml.indexOf('actions/checkout@v4');
  const probeAt = yml.indexOf('live-model-probe.mjs');
  assert.ok(checkoutAt >= 0 && probeAt > checkoutAt);
  assert.doesNotMatch(yml, /Require RAW_AGENT_API_KEY/);
  assert.doesNotMatch(yml, /continue-on-error:\s*true[\s\S]*steps:[\s\S]*continue-on-error:\s*true/);
});
