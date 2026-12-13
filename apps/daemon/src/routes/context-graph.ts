/**
 * HTTP API for Context Graph settings, health probing, and read-only session graph preview.
 * Persisted toggles live in `daemon_control` KV (`context_graph_settings`); upstream URL
 * and token stay in process env / SecretVault and tokens are never returned in responses.
 */

import {
  DEFAULT_CONTEXT_GRAPH_SETTINGS,
  NotFoundError,
  ValidationError,
  describeContextGraphConnection,
  fetchGraphPreview,
  isSessionContextGraphSynced,
  probeContextGraphHealth,
  readContextGraphSettings,
  resolveSessionTargetGraphId,
  sessionContextGraphId,
  writeContextGraphSettings,
  type ContextGraphSettings,
  type RawAgentRuntime
} from '@ppeng/agent-core';
import { json } from '../http-utils.js';
import type { RouteContext, RouteSpec } from '../routing.js';

const PREVIEW_MAX_OUTPUT_CHARS_MIN = 200;
const PREVIEW_MAX_OUTPUT_CHARS_MAX = 2000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function settingsView(runtime: RawAgentRuntime, env: NodeJS.ProcessEnv) {
  const settings = readContextGraphSettings(runtime.store);
  const connection = describeContextGraphConnection(env);
  return {
    settings,
    defaults: DEFAULT_CONTEXT_GRAPH_SETTINGS,
    connection,
    effective: { connection }
  };
}

function settingsPatch(body: unknown): Partial<ContextGraphSettings> {
  if (body == null) return {};
  if (!isPlainObject(body)) throw new ValidationError('Invalid context graph settings');
  return body as Partial<ContextGraphSettings>;
}

function parseBoolParam(raw: string | null): boolean {
  const normalized = raw?.trim().toLowerCase();
  return normalized !== '0' && normalized !== 'false';
}

function parseMaxOutputChars(raw: string | null): number | undefined {
  if (raw == null || raw === '') return undefined;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new ValidationError('maxOutputChars must be a positive integer');
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new ValidationError('maxOutputChars must be a positive integer');
  }
  return Math.min(PREVIEW_MAX_OUTPUT_CHARS_MAX, Math.max(PREVIEW_MAX_OUTPUT_CHARS_MIN, value));
}

function readSettings(runtime: RawAgentRuntime, env: NodeJS.ProcessEnv, ctx: RouteContext): void {
  json(ctx.response, 200, settingsView(runtime, env));
}

async function patchSettings(runtime: RawAgentRuntime, env: NodeJS.ProcessEnv, ctx: RouteContext): Promise<void> {
  const patch = settingsPatch(await ctx.readBody());
  try {
    writeContextGraphSettings(runtime.store, patch);
  } catch (error) {
    throw new ValidationError(error instanceof Error ? error.message : String(error));
  }
  json(ctx.response, 200, settingsView(runtime, env));
}

async function readHealth(runtime: RawAgentRuntime, env: NodeJS.ProcessEnv, ctx: RouteContext): Promise<void> {
  const settings = readContextGraphSettings(runtime.store);
  const health = await probeContextGraphHealth(env, settings.timeoutMs);
  json(ctx.response, 200, health);
}

async function readSessionContextGraph(
  runtime: RawAgentRuntime,
  env: NodeJS.ProcessEnv,
  ctx: RouteContext
): Promise<void> {
  const sessionId = ctx.requireParam('id');
  const session = runtime.store.getSession(sessionId);
  if (!session) throw new NotFoundError('session', sessionId);

  const graphId = resolveSessionTargetGraphId(session, runtime.store) ?? sessionContextGraphId(session.id);
  const includeMermaid = parseBoolParam(ctx.url.searchParams.get('includeMermaid'));
  const includeCompiled = parseBoolParam(ctx.url.searchParams.get('includeCompiled'));
  const maxOutputChars = parseMaxOutputChars(ctx.url.searchParams.get('maxOutputChars'));
  const settings = readContextGraphSettings(runtime.store);

  const preview = await fetchGraphPreview({
    graphId,
    includeMermaid,
    includeCompiled,
    ...(maxOutputChars !== undefined ? { maxOutputChars } : {}),
    env,
    timeoutMs: settings.timeoutMs
  });
  json(ctx.response, 200, {
    sessionId,
    synced: isSessionContextGraphSynced(session),
    ...preview
  });
}

export function contextGraphRoutes(
  runtime: RawAgentRuntime,
  env: NodeJS.ProcessEnv = process.env
): RouteSpec[] {
  return [
    { method: 'GET', pattern: '/api/context-graph/settings', handler: (ctx) => readSettings(runtime, env, ctx) },
    { method: 'PATCH', pattern: '/api/context-graph/settings', handler: (ctx) => patchSettings(runtime, env, ctx) },
    { method: 'GET', pattern: '/api/context-graph/health', handler: (ctx) => readHealth(runtime, env, ctx) },
    { method: 'GET', pattern: '/api/sessions/:id/context-graph', handler: (ctx) => readSessionContextGraph(runtime, env, ctx) }
  ];
}
