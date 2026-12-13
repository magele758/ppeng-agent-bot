/**
 * External host-level per-tool-step shadow Git checkpoints.
 *
 * Intentionally lives outside `@ppeng/agent-loop` and attaches through its
 * public `KernelHookRegistry` so downstream consumers of `@ppeng/agent-loop`
 * remain completely unaffected.
 */

import type { TraceEvent } from '../stores/trace.js';

export const GIT_CHECKPOINT_SETTINGS_KEY = 'git_checkpoint_settings';
export const GIT_CHECKPOINT_REF_PREFIX = 'refs/agent-checkpoints';

export interface GitCheckpointSettings {
  /** Off by default so experimental snapshotting never runs unless opted in. */
  enabled: boolean;
  /** Maximum shadow checkpoints retained per session (oldest pruned first). */
  maxCheckpointsPerSession: number;
  /** Automatically capture a pre-rewind safety snapshot before restoring files. */
  capturePreRewindSnapshot: boolean;
}

export const DEFAULT_GIT_CHECKPOINT_SETTINGS: GitCheckpointSettings = {
  enabled: false,
  maxCheckpointsPerSession: 30,
  capturePreRewindSnapshot: true,
};

export interface GitCheckpointStore {
  getDaemonControl<T>(key: string): T | undefined;
  setDaemonControl(key: string, value: unknown): void;
}

export interface GitCheckpointRecord {
  seq: number;
  ref: string;
  commitSha: string;
  treeSha: string;
  parentSha: string | null;
  createdAt: string;
  reason: 'tools_done' | 'pre_rewind' | 'manual';
  toolNames: string[];
  changedFilesCount: number;
  summary: string;
}

export interface GitCheckpointDiff {
  seq: number;
  ref: string;
  vs: 'parent' | 'working';
  stat: string;
  patch: string;
  truncated: boolean;
}

export interface GitCheckpointRewindResult {
  rewoundToSeq: number;
  rewoundToRef: string;
  rewoundToCommitSha: string;
  safetyCheckpoint: GitCheckpointRecord | null;
  restoredFilesCount: number;
  removedFilesCount: number;
}

export interface GitCheckpointCaptureInput {
  sessionId: string;
  workDir: string;
  reason?: 'tools_done' | 'pre_rewind' | 'manual';
  toolNames?: readonly string[];
  summary?: string;
  maxCheckpointsPerSession?: number;
  /** Force creating a snapshot even if tree matches parent (used for pre_rewind). */
  force?: boolean;
}

export interface GitCheckpointCaptureResult {
  captured: boolean;
  skippedReason?: 'not_git_repo' | 'no_head' | 'unchanged' | 'error';
  checkpoint?: GitCheckpointRecord;
  prunedRefs?: string[];
  error?: string;
}

export interface GitCheckpointHookHost {
  sessionId: string;
  store: Pick<GitCheckpointStore, 'getDaemonControl'>;
  resolveWorkDir: () => string | undefined;
  emitTrace?: (sessionId: string, event: Omit<TraceEvent, 'ts' | 'sessionId'>) => void;
}
