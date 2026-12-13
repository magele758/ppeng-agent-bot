/**
 * Persisted settings for external tool-step Git checkpoints.
 * Controlled via Lab UI / daemon_control KV; no RAW_AGENT_* env vars.
 */

import {
  DEFAULT_GIT_CHECKPOINT_SETTINGS,
  GIT_CHECKPOINT_SETTINGS_KEY,
  type GitCheckpointSettings,
  type GitCheckpointStore,
} from './types.js';

export function readGitCheckpointSettings(
  store: Pick<GitCheckpointStore, 'getDaemonControl'>
): GitCheckpointSettings {
  return {
    ...DEFAULT_GIT_CHECKPOINT_SETTINGS,
    ...store.getDaemonControl<Partial<GitCheckpointSettings>>(GIT_CHECKPOINT_SETTINGS_KEY),
  };
}

function assertSettings(settings: GitCheckpointSettings): void {
  if (typeof settings.enabled !== 'boolean') throw new Error('Invalid enabled');
  if (typeof settings.capturePreRewindSnapshot !== 'boolean') throw new Error('Invalid capturePreRewindSnapshot');

  const limit = settings.maxCheckpointsPerSession;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new Error('Invalid maxCheckpointsPerSession: expected 1-200');
  }
}

export function writeGitCheckpointSettings(
  store: GitCheckpointStore,
  patch: Partial<GitCheckpointSettings>
): GitCheckpointSettings {
  for (const key of Object.keys(patch)) {
    if (!Object.hasOwn(DEFAULT_GIT_CHECKPOINT_SETTINGS, key)) throw new Error(`Unknown setting ${key}`);
  }
  const next = { ...readGitCheckpointSettings(store), ...patch };
  assertSettings(next);
  store.setDaemonControl(GIT_CHECKPOINT_SETTINGS_KEY, next);
  return next;
}
