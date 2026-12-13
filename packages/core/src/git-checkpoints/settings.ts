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

export function writeGitCheckpointSettings(
  store: GitCheckpointStore,
  patch: Partial<GitCheckpointSettings>
): GitCheckpointSettings {
  const next = { ...readGitCheckpointSettings(store), ...patch };
  store.setDaemonControl(GIT_CHECKPOINT_SETTINGS_KEY, next);
  return next;
}
