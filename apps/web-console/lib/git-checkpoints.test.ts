import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_GIT_CHECKPOINT_SETTINGS,
  GIT_CHECKPOINT_RETENTION_CHOICES,
  gitCheckpointRetentionOptions,
} from './git-checkpoints.ts';
import { zh } from './i18n/messages/zh/index.ts';
import { en } from './i18n/messages/en/index.ts';

function collectKeys(obj: unknown, prefix = ''): string[] {
  if (!obj || typeof obj !== 'object') return [];
  return Object.entries(obj as Record<string, unknown>)
    .flatMap(([key, value]) => nestedKeys(prefix, key, value))
    .sort();
}

function nestedKeys(prefix: string, key: string, value: unknown): string[] {
  const path = prefix ? `${prefix}.${key}` : key;
  if (typeof value === 'string') return [path];
  return collectKeys(value, path);
}

test('Git checkpoint defaults are off and retention options keep a custom saved value [AC:tool-step-git-checkpoints#AC-4]', () => {
  assert.equal(DEFAULT_GIT_CHECKPOINT_SETTINGS.enabled, false);
  assert.equal(DEFAULT_GIT_CHECKPOINT_SETTINGS.capturePreRewindSnapshot, true);
  assert.equal(DEFAULT_GIT_CHECKPOINT_SETTINGS.maxCheckpointsPerSession, 30);

  const preset = gitCheckpointRetentionOptions(30).map((option) => option.value);
  assert.deepEqual(preset, GIT_CHECKPOINT_RETENTION_CHOICES.map(String));

  const custom = gitCheckpointRetentionOptions(75);
  assert.deepEqual(
    custom.map((option) => option.value),
    ['10', '30', '50', '75', '100', '200']
  );
  assert.deepEqual(
    custom.map((option) => Number(option.value)),
    [...custom.map((option) => Number(option.value))].sort((a, b) => a - b)
  );

  const duplicated = gitCheckpointRetentionOptions(50).map((option) => option.value);
  assert.equal(duplicated.filter((value) => value === '50').length, 1);
  assert.equal(new Set(duplicated).size, duplicated.length);
});

test('settingsEntries.gitCheckpoints keys stay symmetric in zh and en [AC:tool-step-git-checkpoints#AC-4]', () => {
  const zhKeys = collectKeys(zh.settingsEntries.gitCheckpoints);
  const enKeys = collectKeys(en.settingsEntries.gitCheckpoints);
  assert.deepEqual(enKeys, zhKeys);
  assert.deepEqual(zhKeys, [
    'desc',
    'fields.capturePreRewindSnapshot.hint',
    'fields.capturePreRewindSnapshot.label',
    'fields.enabled.hint',
    'fields.enabled.label',
    'fields.maxCheckpointsPerSession.hint',
    'fields.maxCheckpointsPerSession.label',
    'keywords',
    'title',
  ]);
});
