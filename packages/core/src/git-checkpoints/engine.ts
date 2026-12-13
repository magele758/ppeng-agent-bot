/**
 * Shadow Git checkpoint engine and external KernelHookRegistry adapter.
 * Wave 0 contract stub — implemented in Wave 1 shard-1.
 */

import type { KernelHookRegistry } from '@ppeng/agent-loop';
import type {
  GitCheckpointCaptureInput,
  GitCheckpointCaptureResult,
  GitCheckpointDiff,
  GitCheckpointHookHost,
  GitCheckpointRecord,
  GitCheckpointRewindResult,
} from './types.js';

export function safeCheckpointSessionSegment(sessionId: string): string {
  const cleaned = sessionId.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[-._]+|[-._]+$/g, '');
  return cleaned.slice(0, 64) || 'session';
}

export async function captureGitCheckpoint(
  _input: GitCheckpointCaptureInput
): Promise<GitCheckpointCaptureResult> {
  return { captured: false, skippedReason: 'unchanged' };
}

export async function listGitCheckpoints(
  _workDir: string,
  _sessionId: string
): Promise<GitCheckpointRecord[]> {
  return [];
}

export async function diffGitCheckpoint(
  _workDir: string,
  _sessionId: string,
  _seq: number,
  _options?: { vs?: 'parent' | 'working'; maxBytes?: number }
): Promise<GitCheckpointDiff> {
  throw new Error('Not implemented in Wave 0 stub');
}

export async function rewindGitCheckpoint(
  _workDir: string,
  _sessionId: string,
  _seq: number,
  _options?: { capturePreRewindSnapshot?: boolean; maxCheckpointsPerSession?: number }
): Promise<GitCheckpointRewindResult> {
  throw new Error('Not implemented in Wave 0 stub');
}

export async function clearGitCheckpoints(
  _workDir: string,
  _sessionId: string
): Promise<{ deletedCount: number; deletedRefs: string[] }> {
  return { deletedCount: 0, deletedRefs: [] };
}

export function createSessionGitCheckpointHooks(
  _host: GitCheckpointHookHost
): KernelHookRegistry | undefined {
  return undefined;
}
