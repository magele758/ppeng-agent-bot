/**
 * HTTP API for Context Graph settings, health probing, and read-only session graph preview.
 * Persisted toggles live in `daemon_control` KV (`context_graph_settings`); upstream URL
 * and token stay in process env / SecretVault and tokens are never returned in responses.
 */

import {
  DEFAULT_CONTEXT_GRAPH_SETTINGS,
  addContextGraphNode,
  exportContextGraphKnowledgeBundle,
  expandContextGraphNode,
  forkContextGraph,
  listContextGraphNodes,
  mergeContextGraph,
  NotFoundError,
  queryContextGraphTimeline,
  resolveContextGraphConflict,
  ValidationError,
  updateContextGraphNode,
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

function graphBody(value: unknown): Record<string, unknown> {
  if (value == null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new ValidationError('Context graph request body must be an object');
  return value as Record<string, unknown>;
}

function scopes(ctx: RouteContext, body?: Record<string, unknown>): string[] | undefined {
  const raw = body?.viewerScopes ?? ctx.url.searchParams.get('viewerScopes')?.split(',');
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new ValidationError('viewerScopes must be an array');
  return raw.filter((value): value is string => typeof value === 'string' && value.trim().length > 0).map(value => value.trim());
}

function graphId(ctx: RouteContext): string {
  return ctx.requireParam('graphId');
}

async function body(ctx: RouteContext): Promise<Record<string, unknown>> {
  return graphBody(await ctx.readBody());
}

function requireNodeBody(input: Record<string, unknown>): void {
  if (typeof input.kind !== 'string' || !input.kind.trim()) throw new ValidationError('kind is required');
  if (typeof input.content !== 'string' || !input.content.trim()) throw new ValidationError('content is required');
}

function conflictNodeIds(input: Record<string, unknown>): { winnerNodeId: string; loserNodeId: string } {
  const winnerNodeId = typeof input.winnerNodeId === 'string' ? input.winnerNodeId.trim() : '';
  const loserNodeId = typeof input.loserNodeId === 'string' ? input.loserNodeId.trim() : '';
  if (!winnerNodeId || !loserNodeId) throw new ValidationError('winnerNodeId and loserNodeId are required');
  return { winnerNodeId, loserNodeId };
}

function outcome(ctx: RouteContext, value: unknown): void {
  json(ctx.response, 200, value);
}

function graphTimeout(settings: ReturnType<typeof readContextGraphSettings>): number {
  return settings.timeoutMs;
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
    { method: 'GET', pattern: '/api/sessions/:id/context-graph', handler: (ctx) => readSessionContextGraph(runtime, env, ctx) },
    {
      method: 'GET',
      pattern: '/api/context-graph/graphs/:graphId/nodes',
      handler: async (ctx) => {
        const settings = readContextGraphSettings(runtime.store);
        const result = await listContextGraphNodes({ graphId: graphId(ctx), viewerScopes: scopes(ctx), env, timeoutMs: graphTimeout(settings) });
        outcome(ctx, result ?? { applied: false, fallbackReason: 'unconfigured' });
      }
    },
    {
      method: 'POST',
      pattern: '/api/context-graph/graphs/:graphId/nodes',
      handler: async (ctx) => {
        const input = await body(ctx);
        requireNodeBody(input);
        const settings = readContextGraphSettings(runtime.store);
        const result = await addContextGraphNode({
          ...input,
          graphId: graphId(ctx),
          env,
          timeoutMs: graphTimeout(settings)
        } as never);
        outcome(ctx, result ?? { applied: false, fallbackReason: 'unconfigured' });
      }
    },
    {
      method: 'GET',
      pattern: '/api/context-graph/graphs/:graphId/nodes/:nodeId',
      handler: async (ctx) => {
        const settings = readContextGraphSettings(runtime.store);
        const result = await expandContextGraphNode({ graphId: graphId(ctx), nodeId: ctx.requireParam('nodeId'), viewerScopes: scopes(ctx), env, timeoutMs: graphTimeout(settings) });
        outcome(ctx, result ?? { applied: false, fallbackReason: 'unconfigured' });
      }
    },
    {
      method: 'PATCH',
      pattern: '/api/context-graph/graphs/:graphId/nodes/:nodeId',
      handler: async (ctx) => {
        const input = await body(ctx);
        const settings = readContextGraphSettings(runtime.store);
        const result = await updateContextGraphNode({ ...input, graphId: graphId(ctx), nodeId: ctx.requireParam('nodeId'), env, timeoutMs: graphTimeout(settings) } as never);
        outcome(ctx, result ?? { applied: false, fallbackReason: 'unconfigured' });
      }
    },
    {
      method: 'POST',
      pattern: '/api/context-graph/graphs/:graphId/conflicts/resolve',
      handler: async (ctx) => {
        const input = await body(ctx);
        const { winnerNodeId, loserNodeId } = conflictNodeIds(input);
        const settings = readContextGraphSettings(runtime.store);
        const result = await resolveContextGraphConflict({ graphId: graphId(ctx), winnerNodeId, loserNodeId, env, timeoutMs: graphTimeout(settings) });
        outcome(ctx, result ?? { applied: false, fallbackReason: 'unconfigured' });
      }
    },
    {
      method: 'POST',
      pattern: '/api/context-graph/graphs/:graphId/timeline',
      handler: async (ctx) => {
        const input = await body(ctx);
        const settings = readContextGraphSettings(runtime.store);
        const result = await queryContextGraphTimeline({ ...input, graphId: graphId(ctx), viewerScopes: scopes(ctx, input), env, timeoutMs: graphTimeout(settings) } as never);
        outcome(ctx, result ?? { applied: false, fallbackReason: 'unconfigured' });
      }
    },
    {
      method: 'POST',
      pattern: '/api/context-graph/graphs/:graphId/fork',
      handler: async (ctx) => {
        const input = await body(ctx);
        const settings = readContextGraphSettings(runtime.store);
        const result = await forkContextGraph({ ...input, parentGraphId: graphId(ctx), viewerScopes: scopes(ctx, input), env, timeoutMs: graphTimeout(settings) } as never);
        outcome(ctx, result ?? { applied: false, fallbackReason: 'unconfigured' });
      }
    },
    {
      method: 'POST',
      pattern: '/api/context-graph/graphs/:graphId/merge',
      handler: async (ctx) => {
        const input = await body(ctx);
        const sourceGraphId = typeof input.sourceGraphId === 'string' ? input.sourceGraphId.trim() : '';
        if (!sourceGraphId) throw new ValidationError('sourceGraphId is required');
        const settings = readContextGraphSettings(runtime.store);
        const result = await mergeContextGraph({ ...input, targetGraphId: graphId(ctx), sourceGraphId, viewerScopes: scopes(ctx, input), env, timeoutMs: graphTimeout(settings) } as never);
        outcome(ctx, result ?? { applied: false, fallbackReason: 'unconfigured' });
      }
    },
    {
      method: 'POST',
      pattern: '/api/context-graph/graphs/:graphId/knowledge-bundle',
      handler: async (ctx) => {
        const input = await body(ctx);
        const settings = readContextGraphSettings(runtime.store);
        const result = await exportContextGraphKnowledgeBundle({ ...input, graphId: graphId(ctx), viewerScopes: scopes(ctx, input), env, timeoutMs: graphTimeout(settings) } as never);
        outcome(ctx, result ?? { applied: false, fallbackReason: 'unconfigured' });
      }
    }
  ];
}
