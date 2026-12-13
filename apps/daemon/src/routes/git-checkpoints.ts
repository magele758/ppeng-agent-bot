/**
 * HTTP API for external tool-step Git checkpoints.
 * Settings live in daemon_control. Session routes list, diff, rewind, and clear
 * shadow refs under the session workspace (or the daemon repo root).
 */

import {
  DEFAULT_GIT_CHECKPOINT_SETTINGS,
  NotFoundError,
  ValidationError,
  clearGitCheckpoints,
  diffGitCheckpoint,
  listGitCheckpoints,
  readGitCheckpointSettings,
  rewindGitCheckpoint,
  writeGitCheckpointSettings,
  type GitCheckpointSettings,
  type RawAgentRuntime
} from '@ppeng/agent-core';
import { json } from '../http-utils.js';
import type { RouteContext, RouteSpec } from '../routing.js';

const DIFF_BYTE_MIN = 1024;
const DIFF_BYTE_MAX = 262144;

type WorkspaceLookup = { get?: (id: string) => { rootPath?: string } | undefined };

function settingsView(runtime: RawAgentRuntime) {
  return { settings: readGitCheckpointSettings(runtime.store), defaults: DEFAULT_GIT_CHECKPOINT_SETTINGS };
}

function workspaceRoot(runtime: RawAgentRuntime, workspaceId: string): string | undefined {
  const manager = runtime.workspaceManager as WorkspaceLookup;
  return manager.get?.(workspaceId)?.rootPath ?? runtime.store.getWorkspace(workspaceId)?.rootPath;
}

function resolveSessionWorkDir(runtime: RawAgentRuntime, sessionId: string): string {
  const session = runtime.store.getSession(sessionId);
  if (!session) throw new NotFoundError('session', sessionId);
  if (!session.workspaceId) return runtime.repoRoot;
  return workspaceRoot(runtime, session.workspaceId) ?? runtime.repoRoot;
}

function parseSeq(raw: string): number {
  if (!/^[1-9]\d*$/.test(raw)) throw new ValidationError('seq must be a positive integer');
  const seq = Number(raw);
  if (!Number.isSafeInteger(seq)) throw new ValidationError('seq must be a positive integer');
  return seq;
}

function parseDiffVs(raw: string | null): 'parent' | 'working' {
  if (raw == null || raw === '' || raw === 'parent') return 'parent';
  if (raw === 'working') return 'working';
  throw new ValidationError('vs must be parent or working');
}

function clampDiffBytes(raw: string | null): number | undefined {
  if (raw == null || raw === '') return undefined;
  if (!/^-?\d+$/.test(raw)) throw new ValidationError('maxBytes must be an integer');
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) throw new ValidationError('maxBytes must be an integer');
  return Math.min(DIFF_BYTE_MAX, Math.max(DIFF_BYTE_MIN, value));
}

function settingsPatch(body: unknown): Partial<GitCheckpointSettings> {
  if (body == null) return {};
  if (typeof body !== 'object' || Array.isArray(body)) throw new ValidationError('Invalid git checkpoint settings');
  return body as Partial<GitCheckpointSettings>;
}

function saveSettings(runtime: RawAgentRuntime, body: unknown): void {
  const patch = settingsPatch(body);
  try {
    writeGitCheckpointSettings(runtime.store, patch);
  } catch (error) {
    throw new ValidationError(error instanceof Error ? error.message : String(error));
  }
}

function missingCheckpoint(error: unknown, seq: number): Error {
  if (error instanceof Error && /not found/i.test(error.message)) {
    return new NotFoundError('Git checkpoint', String(seq));
  }
  return error instanceof Error ? error : new Error(String(error));
}

async function patchSettings(runtime: RawAgentRuntime, ctx: RouteContext): Promise<void> {
  saveSettings(runtime, await ctx.readBody());
  json(ctx.response, 200, settingsView(runtime));
}

async function listSessionCheckpoints(runtime: RawAgentRuntime, ctx: RouteContext): Promise<void> {
  const sessionId = ctx.requireParam('id');
  const workDir = resolveSessionWorkDir(runtime, sessionId);
  const checkpoints = await listGitCheckpoints(workDir, sessionId);
  json(ctx.response, 200, { sessionId, workDir, checkpoints });
}

async function readCheckpointDiff(runtime: RawAgentRuntime, ctx: RouteContext): Promise<void> {
  const sessionId = ctx.requireParam('id');
  const seq = parseSeq(ctx.requireParam('seq'));
  const diff = await loadCheckpointDiff(runtime, sessionId, seq, ctx.url);
  json(ctx.response, 200, { sessionId, diff });
}

async function loadCheckpointDiff(runtime: RawAgentRuntime, sessionId: string, seq: number, url: URL) {
  const vs = parseDiffVs(url.searchParams.get('vs'));
  const maxBytes = clampDiffBytes(url.searchParams.get('maxBytes'));
  try {
    return await diffGitCheckpoint(resolveSessionWorkDir(runtime, sessionId), sessionId, seq, diffOptions(vs, maxBytes));
  } catch (error) {
    throw missingCheckpoint(error, seq);
  }
}

function diffOptions(vs: 'parent' | 'working', maxBytes: number | undefined) {
  if (maxBytes === undefined) return { vs };
  return { vs, maxBytes };
}

async function rewindSessionCheckpoint(runtime: RawAgentRuntime, ctx: RouteContext): Promise<void> {
  const sessionId = ctx.requireParam('id');
  const seq = parseSeq(ctx.requireParam('seq'));
  const result = await runRewind(runtime, sessionId, seq);
  json(ctx.response, 200, { sessionId, result });
}

async function runRewind(runtime: RawAgentRuntime, sessionId: string, seq: number) {
  const settings = readGitCheckpointSettings(runtime.store);
  try {
    return await rewindGitCheckpoint(resolveSessionWorkDir(runtime, sessionId), sessionId, seq, {
      capturePreRewindSnapshot: settings.capturePreRewindSnapshot,
      maxCheckpointsPerSession: settings.maxCheckpointsPerSession
    });
  } catch (error) {
    throw missingCheckpoint(error, seq);
  }
}

async function deleteSessionCheckpoints(runtime: RawAgentRuntime, ctx: RouteContext): Promise<void> {
  const sessionId = ctx.requireParam('id');
  const cleared = await clearGitCheckpoints(resolveSessionWorkDir(runtime, sessionId), sessionId);
  json(ctx.response, 200, { sessionId, ...cleared });
}

function readSettings(runtime: RawAgentRuntime, ctx: RouteContext): void {
  json(ctx.response, 200, settingsView(runtime));
}

export function gitCheckpointRoutes(runtime: RawAgentRuntime): RouteSpec[] {
  return [
    { method: 'GET', pattern: '/api/git-checkpoints/settings', handler: (ctx) => readSettings(runtime, ctx) },
    { method: 'PATCH', pattern: '/api/git-checkpoints/settings', handler: (ctx) => patchSettings(runtime, ctx) },
    { method: 'GET', pattern: '/api/sessions/:id/git-checkpoints', handler: (ctx) => listSessionCheckpoints(runtime, ctx) },
    { method: 'GET', pattern: '/api/sessions/:id/git-checkpoints/:seq/diff', handler: (ctx) => readCheckpointDiff(runtime, ctx) },
    { method: 'POST', pattern: '/api/sessions/:id/git-checkpoints/:seq/rewind', handler: (ctx) => rewindSessionCheckpoint(runtime, ctx) },
    { method: 'DELETE', pattern: '/api/sessions/:id/git-checkpoints', handler: (ctx) => deleteSessionCheckpoints(runtime, ctx) }
  ];
}
