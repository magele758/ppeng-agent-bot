import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { globSync } from 'node:fs';
import { discoverTests } from '../ci/test-partition.mjs';
import { resolveCommand } from '../ci/retry-failed-tests.mjs';
import { envForEphemeralDaemon, sanitizeScriptEnv } from '../spawn-utils.mjs';
import { withVerificationEvidence } from '../ci/verification-evidence.mjs';
import { createTempDir } from './helpers/create-temp-dir.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => readFileSync(join(repoRoot, rel), 'utf8');
const pkg = () => JSON.parse(read('package.json'));

test('SDK discovery follows the vitest double glob and keeps the skill appendix test [AC:ci-partition-and-env-sealing#AC-1]', () => {
  const config = read('packages/agent-loop/vitest.config.ts');
  const include = config.match(/include:\s*\[([^\]]+)\]/);
  assert.ok(include, 'vitest include list missing');
  const literals = [...include[1].matchAll(/'([^']+)'/g)].map((match) => match[1]);
  assert.deepEqual(literals, ['src/**/*.test.ts', 'test/**/*.test.ts']);
  const expected = [...new Set(literals.flatMap((pattern) => globSync(`packages/agent-loop/${pattern}`, { cwd: repoRoot })))].sort();
  const sdk = discoverTests().sdk;
  assert.deepEqual(sdk, expected);
  assert.ok(sdk.includes('packages/agent-loop/test/turn-kernel-skill-appendix.test.ts'));
  const srcOnly = globSync('packages/agent-loop/src/**/*.test.ts', { cwd: repoRoot });
  assert.ok(sdk.length > srcOnly.length);
  assert.ok(sdk.length >= 81);
});

test('unit entry has a timeout and the full test entry runs SDK tests [AC:ci-partition-and-env-sealing#AC-2]', () => {
  const scripts = pkg().scripts;
  assert.match(scripts['test:unit'], /--test-timeout=/);
  assert.match(scripts['test:unit'], /--test-concurrency=1(?:\s|$)/);
  assert.match(scripts.test, /pnpm run test:unit && pnpm run test:unit:sdk/);
  assert.match(scripts['test:unit:sdk'], /pnpm --dir packages\/agent-loop run test/);
  assert.match(scripts['test:unit:all'], /pnpm run test:unit && pnpm run test:unit:sdk/);
  assert.match(scripts['test:deflake'], /changed-tests-flake-guard\.mjs/);
  assert.match(scripts['test:soak:leak'], /--expose-gc scripts\/bot-release\/session-leak-soak\.mjs/);
  assert.match(scripts['test:fuzz'], /run-parser-fuzz\.mjs/);
  assert.match(scripts['check:raw-spawn'], /check-raw-spawn\.mjs/);
  const unit = resolveCommand({ script: 'test:unit', lane: 'unit' }, repoRoot);
  const formal = resolveCommand({ script: 'test:unit', lane: 'formal' }, repoRoot);
  assert.equal(unit.match(/--test-timeout=\d+/g).length, 1);
  assert.match(unit, /--test-timeout=120000/);
  assert.equal(formal.match(/--test-timeout=\d+/g).length, 1);
  assert.match(formal, /--test-timeout=600000/);
  assert.match(formal, /--test-concurrency=1(?:\s|$)/);
});

test('ephemeral daemons isolate HOME and drop telemetry env [AC:ci-partition-and-env-sealing#AC-3]', (t) => {
  const stateDir = createTempDir(t, 'seal-state-');
  const endpoint = 'http://otel.example/v1/traces';
  const env = envForEphemeralDaemon({
    PATH: '/bin',
    USERPROFILE: '/Users/host',
    RAW_AGENT_STATE_DIR: stateDir,
    RAW_AGENT_OTEL_HTTP_ENDPOINT: endpoint,
    RAW_AGENT_OTEL_SERVICE_NAME: 'host-daemon',
  });
  const isolated = join(stateDir, '.ephemeral-home');
  assert.equal(env.HOME, isolated);
  assert.equal(env.USERPROFILE, isolated);
  assert.equal(existsSync(isolated), true);
  assert.equal(env.RAW_AGENT_OTEL_HTTP_ENDPOINT, undefined);
  assert.equal(env.RAW_AGENT_OTEL_SERVICE_NAME, undefined);
  assert.equal(env.RAW_AGENT_STATE_DIR, stateDir);

  const kept = envForEphemeralDaemon({
    PATH: '/bin',
    HOME: '/keep',
    RAW_AGENT_STATE_DIR: stateDir,
    RAW_AGENT_OTEL_HTTP_ENDPOINT: endpoint,
  });
  assert.equal(kept.HOME, '/keep');
  assert.equal(kept.RAW_AGENT_OTEL_HTTP_ENDPOINT, undefined);

  const parent = createTempDir(t, 'seal-home-parent-');
  const homeDir = join(parent, 'isolated-home');
  assert.equal(existsSync(homeDir), false);
  const viaOption = envForEphemeralDaemon({ PATH: '/bin', RAW_AGENT_OTEL_SESSION_SCOPED_TRACE: '1' }, { homeDir });
  assert.equal(viaOption.HOME, homeDir);
  assert.equal(viaOption.USERPROFILE, homeDir);
  assert.equal(existsSync(homeDir), true);
  assert.equal(viaOption.RAW_AGENT_OTEL_SESSION_SCOPED_TRACE, undefined);
});

test('host process.env HOME is sealed unless the caller opts out [AC:ci-partition-and-env-sealing#AC-3]', (t) => {
  const prevHome = process.env.HOME;
  if (!prevHome || prevHome === '/keep') {
    process.env.HOME = '/Users/ephemeral-test-host';
    t.after(() => {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    });
  }

  const parent = createTempDir(t, 'seal-host-home-');
  const homeDir = join(parent, 'from-process-env');
  const fromProcess = envForEphemeralDaemon(process.env, { homeDir });
  assert.equal(fromProcess.HOME, homeDir);
  assert.equal(fromProcess.USERPROFILE, homeDir);
  assert.equal(existsSync(homeDir), true);

  const homeFromDefault = join(parent, 'from-default-base');
  const fromUndefined = envForEphemeralDaemon(undefined, { homeDir: homeFromDefault });
  assert.equal(fromUndefined.HOME, homeFromDefault);
  assert.equal(fromUndefined.USERPROFILE, homeFromDefault);
  assert.equal(existsSync(homeFromDefault), true);

  const stateDir = createTempDir(t, 'seal-host-state-');
  const spread = envForEphemeralDaemon({ ...process.env, RAW_AGENT_STATE_DIR: stateDir });
  const isolated = join(stateDir, '.ephemeral-home');
  assert.equal(spread.HOME, isolated);
  assert.equal(spread.USERPROFILE, isolated);
  assert.equal(existsSync(isolated), true);
  assert.notEqual(spread.HOME, process.env.HOME);

  const custom = envForEphemeralDaemon({
    ...process.env,
    HOME: '/keep',
    RAW_AGENT_STATE_DIR: stateDir
  });
  assert.equal(custom.HOME, '/keep');

  const preserved = envForEphemeralDaemon(
    { ...process.env, RAW_AGENT_STATE_DIR: stateDir },
    { preserveHome: true }
  );
  assert.equal(preserved.HOME, process.env.HOME);

  const optState = createTempDir(t, 'seal-opt-state-');
  const withoutState = { ...process.env };
  delete withoutState.RAW_AGENT_STATE_DIR;
  const viaStateOption = envForEphemeralDaemon(withoutState, { stateDir: optState });
  assert.equal(viaStateOption.HOME, join(optState, '.ephemeral-home'));
  assert.equal(viaStateOption.USERPROFILE, join(optState, '.ephemeral-home'));
  assert.equal(existsSync(join(optState, '.ephemeral-home')), true);

  const inheritedState = createTempDir(t, 'seal-inherited-state-');
  const overrideState = createTempDir(t, 'seal-override-state-');
  const overrideWins = envForEphemeralDaemon(
    { ...process.env, RAW_AGENT_STATE_DIR: inheritedState },
    { stateDir: overrideState }
  );
  assert.equal(overrideWins.HOME, join(overrideState, '.ephemeral-home'));
  assert.equal(overrideWins.USERPROFILE, join(overrideState, '.ephemeral-home'));
  assert.notEqual(overrideWins.HOME, join(inheritedState, '.ephemeral-home'));

  for (const runner of [
    'scripts/agent-eval/runner.mjs',
    'scripts/regression-test.mjs',
    'scripts/integration-test.mjs',
    'scripts/e2e-run.mjs',
  ]) {
    assert.match(read(runner), /envForEphemeralDaemon\([^)]*\{\s*stateDir\s*\}/, runner);
  }
});

test('formal shard events do not share one file and a miss records field names [AC:ci-partition-and-env-sealing#AC-4]', async (t) => {
  const workflow = read('.github/workflows/formal-only.yml');
  assert.match(workflow, /CI_VERIFICATION_EVENTS_FILE:\s*events-shard-\$\{\{\s*matrix\.shard\s*\}\}\.jsonl/);
  const lane = workflow.slice(workflow.indexOf('name: Run formal coverage lane'), workflow.indexOf('name: Preserve validation-formal'));
  assert.equal(lane.match(/events-shard-\$\{\{\s*matrix\.shard\s*\}\}\.jsonl/g)?.length, 1);
  assert.doesNotMatch(lane, /CI_VERIFICATION_EVENTS_FILE:\s*events\.jsonl/);

  const saved = process.env.CI_VERIFICATION_EVENTS_FILE;
  t.after(() => {
    if (saved === undefined) delete process.env.CI_VERIFICATION_EVENTS_FILE;
    else process.env.CI_VERIFICATION_EVENTS_FILE = saved;
  });
  const root = createTempDir(t, 'ci-partition-evidence-');
  writeFileSync(join(root, 'input.txt'), 'approved input');
  for (const args of [['init', '-q'], ['add', 'input.txt']]) {
    const result = spawnSync('git', args, { cwd: root, env: sanitizeScriptEnv(), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  const directory = join(root, '.git', 'evidence');
  const context = { root, directory, kind: 'runtime', runId: 'candidate-attempt', environment: { PATH: '/controlled/tools' } };
  const pass = () => ({ status: 'pass', completed: true, scenarios: [{ name: 'real-probe', status: 'pass' }] });
  let calls = 0;
  const execute = async () => { calls += 1; return pass(); };
  process.env.CI_VERIFICATION_EVENTS_FILE = 'events-shard-1.jsonl';
  await withVerificationEvidence(context, execute);
  process.env.CI_VERIFICATION_EVENTS_FILE = 'events-shard-2.jsonl';
  await withVerificationEvidence(context, execute);
  assert.equal(calls, 1, 'same inputs must still reuse');
  assert.equal(existsSync(join(directory, 'events.jsonl')), false);
  assert.equal(existsSync(join(directory, 'events-shard-1.jsonl')), true);
  assert.equal(existsSync(join(directory, 'events-shard-2.jsonl')), true);

  const changed = { ...context, environment: { PATH: '/other/tools' } };
  await withVerificationEvidence(changed, execute);
  assert.equal(calls, 2, 'a different PATH must not reuse');
  await withVerificationEvidence(changed, execute);
  assert.equal(calls, 2, 'the new identity stays reusable');
  const events = readFileSync(join(directory, 'events-shard-2.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const miss = events.find((event) => event.type === 'execute' && Array.isArray(event.mismatchedFields));
  assert.ok(miss, 'cache miss should record mismatchedFields');
  assert.ok(miss.mismatchedFields.includes('environment.PATH'));
  const serialized = JSON.stringify(events);
  assert.equal(serialized.includes('/other/tools'), false);
  assert.equal(serialized.includes('/controlled/tools'), false);
  const stored = readdirSync(directory).filter((name) => name.endsWith('.json') && !name.includes('.tmp'));
  assert.ok(stored.length >= 1);
  for (const name of stored) {
    const record = JSON.parse(readFileSync(join(directory, name), 'utf8'));
    assert.equal(JSON.stringify(record.inputs ?? {}).includes('/other/tools'), false);
    assert.equal(JSON.stringify(record.inputs ?? {}).includes('/controlled/tools'), false);
  }
});

test('frozen benchmark summary ignores production lanes this topology does not run [AC:ci-partition-and-env-sealing#AC-5]', () => {
  const src = read('.github/workflows/benchmark-gate-baseline.yml');
  const step = src.slice(src.indexOf('name: Require blocking checks'));
  assert.doesNotMatch(step, /releaseFailures/);
  for (const name of ['tests', 'crap', 'acceptance', 'mutation', 'secrets-gate']) {
    assert.match(step, new RegExp(`"${name}"`));
  }
  for (const absent of ['unit', 'formal', 'formal-verify', 'sdk', 'soak-performance']) {
    assert.doesNotMatch(step, new RegExp(`"${absent}"`));
  }
});
