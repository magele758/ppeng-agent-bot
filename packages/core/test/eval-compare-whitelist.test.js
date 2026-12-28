import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_DAEMON_CONTROL_KEYS,
  assertAllowedDaemonControlKeys,
} from '../../../scripts/agent-eval/compare.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

const ORIGINAL_DAEMON_CONTROL_KEYS = [
  'loop_settings',
  'compact_settings',
  'memory_settings',
  'skill_settings',
  'dyn_tool_settings',
  'discovery_settings',
  'jev_settings',
  'tool_exposure_settings',
];

const NEW_DAEMON_CONTROL_KEYS = [
  'prompt_variant_settings',
  'bot_finish_settings',
  'runtime_capabilities',
];

const ALL_DAEMON_CONTROL_KEYS = [
  ...ORIGINAL_DAEMON_CONTROL_KEYS,
  ...NEW_DAEMON_CONTROL_KEYS,
];

function allowedKeySet(keys) {
  if (keys instanceof Set) return keys;
  return new Set(keys);
}

test('[AC:rsibench-eval-config-surface#AC-1] importing compare.mjs succeeds without running the CLI', () => {
  assert.equal(typeof assertAllowedDaemonControlKeys, 'function');
  assert.ok(ALLOWED_DAEMON_CONTROL_KEYS);
});

test('[AC:rsibench-eval-config-surface#AC-1] ALLOWED_DAEMON_CONTROL_KEYS includes the original and new persisted keys', () => {
  const allowed = allowedKeySet(ALLOWED_DAEMON_CONTROL_KEYS);
  for (const key of ALL_DAEMON_CONTROL_KEYS) {
    assert.equal(allowed.has(key), true, `missing allowed daemonControl key: ${key}`);
  }
  assert.equal(allowed.size >= ALL_DAEMON_CONTROL_KEYS.length, true);
});

test('[AC:rsibench-eval-config-surface#AC-1] assertAllowedDaemonControlKeys accepts original and new keys', () => {
  for (const key of ALL_DAEMON_CONTROL_KEYS) {
    assert.doesNotThrow(() => assertAllowedDaemonControlKeys({ [key]: {} }));
  }
  assert.doesNotThrow(() =>
    assertAllowedDaemonControlKeys(
      Object.fromEntries(ALL_DAEMON_CONTROL_KEYS.map((key) => [key, {}])),
    ),
  );
});

test('[AC:rsibench-eval-config-surface#AC-1] assertAllowedDaemonControlKeys rejects unregistered keys', () => {
  for (const key of ['secret_settings', 'unknown_settings']) {
    assert.throws(
      () => assertAllowedDaemonControlKeys({ [key]: {} }),
      (err) => {
        assert.match(
          String(err?.message ?? err),
          new RegExp(`unsupported persisted experiment setting: ${key}`),
        );
        return true;
      },
    );
  }
});

test('[AC:rsibench-eval-config-surface#AC-1] assertAllowedDaemonControlKeys accepts null or undefined daemonControl', () => {
  assert.doesNotThrow(() => assertAllowedDaemonControlKeys(null));
  assert.doesNotThrow(() => assertAllowedDaemonControlKeys(undefined));
});

test('[AC:rsibench-eval-config-surface#AC-2] eval-pr.yml covers self-heal, turn, and agent-loop paths', () => {
  const yaml = readFileSync(join(ROOT, '.github/workflows/eval-pr.yml'), 'utf8');
  for (const fragment of [
    'packages/core/src/self-heal/**',
    'packages/core/src/turn/**',
    'packages/agent-loop/src/**',
    'packages/core/src/tools/**',
    'packages/core/src/bots/**',
    'scripts/agent-eval/**',
  ]) {
    assert.equal(yaml.includes(fragment), true, `eval-pr.yml missing path: ${fragment}`);
  }
});
