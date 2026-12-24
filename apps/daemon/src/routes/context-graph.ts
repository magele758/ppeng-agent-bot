/**
 * HTTP API for Context Graph settings, health probing, and read-only session graph preview.
 * Persisted toggles live in `daemon_control` KV (`context_graph_settings`); upstream URL
 * and token stay in process env / SecretVault and tokens are never returned in responses.
 */

import {
  DEFAULT_CONTEXT_GRAPH_SETTINGS,
  addContextGraphNode,
  canAccessSession,
  channelContextGraphId,
  createImChannelService,
  deriveRoomContextGraphViewerScopes,
  deriveSessionContextGraphViewerScopes,
  exportContextGraphKnowledgeBundle,
  expandContextGraphNode,
  fetchContextGraphConflictEdges,
  forkContextGraph,
  listContextGraphNodes,
  mergeContextGraph,
  normalizeContextGraphScopes,
  NotFoundError,
  queryContextGraphTimeline,
  resolveContextGraphConfig,
  resolveContextGraphConflict,
  roomContextGraphId,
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
  CONTEXT_GRAPH_GRAPH_ID_KEY,
  CONTEXT_GRAPH_VIEWER_SCOPES_KEY,
  type ContextGraphEdge,
  type ContextGraphListNodesOutcome,
  type ContextGraphNode,
  type ContextGraphSettings,
  type RawAgentRuntime,
  type RequestAuth
} from '@ppeng/agent-core';
import { json } from '../http-utils.js';
import type { RouteContext, RouteSpec } from '../routing.js';

const PREVIEW_MAX_OUTPUT_CHARS_MIN = 200;
const PREVIEW_MAX_OUTPUT_CHARS_MAX = 2000;
const GRAPH_ACL_KEY = 'context_graph_http_acl';

type GraphAclRecord = { userId: string; tenantId?: string; scopes: string[] };
type BoundGraph = { graphId: string; scopes: string[] };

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

function requestedScopes(ctx: RouteContext, body?: Record<string, unknown>): string[] | undefined {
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

function principal(ctx: RouteContext): string {
  return ctx.auth.user?.id ?? 'local';
}

function identityScopes(auth: RequestAuth): string[] {
  const scopes: string[] = [];
  if (auth.user?.id) scopes.push(`user:${auth.user.id}`);
  else scopes.push('user:local');
  if (auth.user?.tenantId) scopes.push(`tenant:${auth.user.tenantId}`);
  return scopes;
}

function addGraphId(ids: Set<string>, value: unknown): void {
  if (typeof value !== 'string') return;
  const trimmed = value.trim();
  if (trimmed) ids.add(trimmed);
}

function metadataGraphIds(session: { id: string; metadata?: Record<string, unknown> }): string[] {
  const ids = new Set<string>([sessionContextGraphId(session.id)]);
  if (isSessionContextGraphSynced({ metadata: session.metadata ?? {} })) {
    const syncedId = session.metadata?.[CONTEXT_GRAPH_GRAPH_ID_KEY];
    if (syncedId === sessionContextGraphId(session.id)) addGraphId(ids, syncedId);
  }
  return [...ids];
}

function sessionViewerScopes(session: { id: string; agentId?: string; metadata?: Record<string, unknown> }): string[] {
  const metadata = { ...(session.metadata ?? {}) };
  delete metadata[CONTEXT_GRAPH_VIEWER_SCOPES_KEY];
  return deriveSessionContextGraphViewerScopes({ id: session.id, agentId: session.agentId, metadata });
}

function readAclMap(runtime: RawAgentRuntime): Record<string, GraphAclRecord> {
  const raw = runtime.store.getDaemonControl<Record<string, GraphAclRecord>>(GRAPH_ACL_KEY);
  return raw && typeof raw === 'object' ? raw : {};
}

function writeAclRecord(runtime: RawAgentRuntime, graphIdValue: string, record: GraphAclRecord): void {
  const next = { ...readAclMap(runtime), [graphIdValue]: record };
  runtime.store.setDaemonControl(GRAPH_ACL_KEY, next);
}

function forkChildId(result: { applied?: boolean; childGraphId?: string } | null): string | undefined {
  if (result?.applied !== true) return undefined;
  if (typeof result.childGraphId !== 'string') return undefined;
  const child = result.childGraphId.trim();
  return child ? child : undefined;
}

function recordForkChild(
  runtime: RawAgentRuntime,
  ctx: RouteContext,
  result: { applied?: boolean; childGraphId?: string } | null,
  scopes: string[]
): void {
  const child = forkChildId(result);
  if (!child) return;
  writeAclRecord(runtime, child, {
    userId: principal(ctx),
    ...(ctx.auth.user?.tenantId ? { tenantId: ctx.auth.user.tenantId } : {}),
    scopes
  });
}

function callerOwns(userId: string | undefined, tenantId: string | undefined, ctx: RouteContext): boolean {
  if (userId !== principal(ctx)) return false;
  const tenant = ctx.auth.user?.tenantId;
  if (tenant && tenantId !== tenant) return false;
  return true;
}

function aclVisible(record: GraphAclRecord, ctx: RouteContext): boolean {
  if (typeof record?.userId !== 'string' || !Array.isArray(record.scopes)) return false;
  return callerOwns(record.userId, record.tenantId, ctx);
}

function parseRoomRecord(data: string): { principalId?: unknown; principal?: { userId?: unknown; tenantId?: unknown } } | undefined {
  try {
    return JSON.parse(data) as { principalId?: unknown; principal?: { userId?: unknown; tenantId?: unknown } };
  } catch {
    return undefined;
  }
}

function roomPrincipalOwner(principalValue: { userId?: unknown; tenantId?: unknown }, ctx: RouteContext): boolean {
  const userId = typeof principalValue.userId === 'string' ? principalValue.userId : undefined;
  const tenantId = typeof principalValue.tenantId === 'string' ? principalValue.tenantId : undefined;
  return callerOwns(userId, tenantId, ctx);
}

function tenantFromRoomKey(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  return value;
}

function roomKeyPairOwner(pair: unknown, ctx: RouteContext): boolean {
  if (!Array.isArray(pair) || typeof pair[1] !== 'string') return false;
  return callerOwns(pair[1], tenantFromRoomKey(pair[0]), ctx);
}

function roomKeyOwner(principalId: string, ctx: RouteContext): boolean {
  try {
    return roomKeyPairOwner(JSON.parse(principalId), ctx);
  } catch {
    return principalId === principal(ctx);
  }
}

function roomOwnedBy(data: string, ctx: RouteContext): boolean {
  const parsed = parseRoomRecord(data);
  if (!parsed) return false;
  if (parsed.principal && typeof parsed.principal === 'object') return roomPrincipalOwner(parsed.principal, ctx);
  if (typeof parsed.principalId !== 'string') return false;
  return roomKeyOwner(parsed.principalId, ctx);
}

function addScopes(target: Set<string>, scopes: readonly unknown[]): void {
  for (const scope of scopes) addGraphId(target, scope);
}

function sessionOwnsGraph(runtime: RawAgentRuntime, ctx: RouteContext, graphIdValue: string, allowed: Set<string>): boolean {
  let found = false;
  for (const session of runtime.store.listSessions()) {
    if (!canAccessSession(session, ctx.auth)) continue;
    if (!metadataGraphIds(session).includes(graphIdValue)) continue;
    found = true;
    addScopes(allowed, sessionViewerScopes(session));
  }
  return found;
}

function channelOwnsGraph(runtime: RawAgentRuntime, ctx: RouteContext, graphIdValue: string, allowed: Set<string>): boolean {
  const self = principal(ctx);
  const im = createImChannelService(runtime.store);
  let found = false;
  for (const channel of im.listChannels(self)) {
    if (channelContextGraphId(channel.id) !== graphIdValue) continue;
    found = true;
    allowed.add(`channel:${channel.id}`);
    const participant = im.listParticipants(self, channel.id).find((row) => row.participantId === self);
    addScopes(allowed, participant?.aclScopes ?? []);
  }
  return found;
}

function roomOwnsGraph(runtime: RawAgentRuntime, ctx: RouteContext, graphIdValue: string, allowed: Set<string>): boolean {
  let found = false;
  for (const room of runtime.store.listBotRoomsRaw()) {
    if (roomContextGraphId(room.id) !== graphIdValue) continue;
    if (!roomOwnedBy(room.data, ctx)) continue;
    found = true;
    addScopes(allowed, deriveRoomContextGraphViewerScopes(room.id, { userId: principal(ctx), tenantId: ctx.auth.user?.tenantId }));
  }
  return found;
}

function recordedOwnsGraph(runtime: RawAgentRuntime, ctx: RouteContext, graphIdValue: string, allowed: Set<string>): boolean {
  const recorded = readAclMap(runtime)[graphIdValue];
  if (!recorded || !aclVisible(recorded, ctx)) return false;
  addScopes(allowed, recorded.scopes);
  return true;
}

function bindGraph(runtime: RawAgentRuntime, ctx: RouteContext, graphIdValue: string): BoundGraph {
  const allowed = new Set(identityScopes(ctx.auth));
  const found = [
    sessionOwnsGraph(runtime, ctx, graphIdValue, allowed),
    channelOwnsGraph(runtime, ctx, graphIdValue, allowed),
    roomOwnsGraph(runtime, ctx, graphIdValue, allowed),
    recordedOwnsGraph(runtime, ctx, graphIdValue, allowed)
  ].some(Boolean);
  if (!found) throw new NotFoundError('context graph', graphIdValue);
  return { graphId: graphIdValue, scopes: normalizeContextGraphScopes([...allowed]) };
}

function intersectScopes(allowedScopes: string[], requested: string[] | undefined): string[] {
  if (requested === undefined) return allowedScopes;
  const allowed = new Set(allowedScopes);
  return normalizeContextGraphScopes(requested.filter((scope) => allowed.has(scope)));
}

function boundViewerScopes(runtime: RawAgentRuntime, ctx: RouteContext, graphIdValue: string, body?: Record<string, unknown>): string[] {
  return intersectScopes(bindGraph(runtime, ctx, graphIdValue).scopes, requestedScopes(ctx, body));
}

function boundMergeScopes(
  runtime: RawAgentRuntime,
  ctx: RouteContext,
  targetGraphId: string,
  sourceGraphId: string,
  body?: Record<string, unknown>
): string[] {
  const allowed = normalizeContextGraphScopes([
    ...bindGraph(runtime, ctx, targetGraphId).scopes,
    ...bindGraph(runtime, ctx, sourceGraphId).scopes
  ]);
  return intersectScopes(allowed, requestedScopes(ctx, body));
}

const GRAPH_FAILURE_STATUS: Record<string, number> = {
  '': 503,
  unconfigured: 503,
  disabled: 503,
  graph_not_found: 404,
  node_not_found: 404,
  not_found: 404,
  cas_conflict: 409,
  already_exists: 409,
  timeout: 504,
  http_404: 404,
  http_409: 409,
  http_503: 503
};

function graphStatus(result: { applied?: boolean; fallbackReason?: string } | null): number {
  if (result == null) return 503;
  if (result.applied === true) return 200;
  return GRAPH_FAILURE_STATUS[result.fallbackReason ?? ''] ?? 502;
}

function outcome<T extends { applied?: boolean; fallbackReason?: string }>(ctx: RouteContext, value: T | null): void {
  const payload = value ?? { applied: false, fallbackReason: 'unconfigured' };
  json(ctx.response, graphStatus(payload), payload);
}

function graphTimeout(settings: ReturnType<typeof readContextGraphSettings>): number {
  return settings.timeoutMs;
}

function activeNodeIdSet(nodes: readonly ContextGraphNode[]): Set<string> {
  const ids = new Set<string>();
  for (const node of nodes) {
    if (node.status === 'active') ids.add(node.id);
  }
  return ids;
}

function activeConflictEdges(
  edges: readonly ContextGraphEdge[],
  nodes: readonly ContextGraphNode[]
): ContextGraphEdge[] {
  const activeIds = activeNodeIdSet(nodes);
  return edges.filter(
    (edge) =>
      edge.kind === 'conflicts_with' &&
      activeIds.has(edge.sourceId) &&
      activeIds.has(edge.targetId)
  );
}

async function resolveNodeConflicts(
  result: Extract<ContextGraphListNodesOutcome, { applied: true }>,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  viewerScopes: readonly string[]
): Promise<ContextGraphEdge[]> {
  if (Array.isArray(result.conflicts)) {
    return activeConflictEdges(result.conflicts, result.nodes);
  }
  const config = resolveContextGraphConfig(env, timeoutMs);
  const fetched = await fetchContextGraphConflictEdges(config, result.graphId, { viewerScopes });
  return activeConflictEdges(fetched?.conflicts ?? [], result.nodes);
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
  const viewerScopes = boundViewerScopes(runtime, ctx, graphId);

  const preview = await fetchGraphPreview({
    graphId,
    includeMermaid,
    includeCompiled,
    viewerScopes,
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
        const id = graphId(ctx);
        const timeoutMs = graphTimeout(settings);
        const scopes = boundViewerScopes(runtime, ctx, id);
        const result = await listContextGraphNodes({ graphId: id, viewerScopes: scopes, env, timeoutMs });
        if (result?.applied === true) {
          const conflicts = await resolveNodeConflicts(result, env, timeoutMs, scopes);
          outcome(ctx, { ...result, conflicts });
          return;
        }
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
        const id = graphId(ctx);
        const result = await addContextGraphNode({
          ...input,
          graphId: id,
          viewerScopes: boundViewerScopes(runtime, ctx, id, input),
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
        const id = graphId(ctx);
        const result = await expandContextGraphNode({ graphId: id, nodeId: ctx.requireParam('nodeId'), viewerScopes: boundViewerScopes(runtime, ctx, id), env, timeoutMs: graphTimeout(settings) });
        outcome(ctx, result ?? { applied: false, fallbackReason: 'unconfigured' });
      }
    },
    {
      method: 'PATCH',
      pattern: '/api/context-graph/graphs/:graphId/nodes/:nodeId',
      handler: async (ctx) => {
        const input = await body(ctx);
        const settings = readContextGraphSettings(runtime.store);
        const id = graphId(ctx);
        const result = await updateContextGraphNode({ ...input, graphId: id, nodeId: ctx.requireParam('nodeId'), viewerScopes: boundViewerScopes(runtime, ctx, id, input), env, timeoutMs: graphTimeout(settings) } as never);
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
        const id = graphId(ctx);
        const result = await resolveContextGraphConflict({ graphId: id, winnerNodeId, loserNodeId, viewerScopes: boundViewerScopes(runtime, ctx, id, input), env, timeoutMs: graphTimeout(settings) } as never);
        outcome(ctx, result ?? { applied: false, fallbackReason: 'unconfigured' });
      }
    },
    {
      method: 'POST',
      pattern: '/api/context-graph/graphs/:graphId/timeline',
      handler: async (ctx) => {
        const input = await body(ctx);
        const settings = readContextGraphSettings(runtime.store);
        const id = graphId(ctx);
        const result = await queryContextGraphTimeline({ ...input, graphId: id, viewerScopes: boundViewerScopes(runtime, ctx, id, input), env, timeoutMs: graphTimeout(settings) } as never);
        outcome(ctx, result ?? { applied: false, fallbackReason: 'unconfigured' });
      }
    },
    {
      method: 'POST',
      pattern: '/api/context-graph/graphs/:graphId/fork',
      handler: async (ctx) => {
        const input = await body(ctx);
        const settings = readContextGraphSettings(runtime.store);
        const id = graphId(ctx);
        const scopes = boundViewerScopes(runtime, ctx, id, input);
        const result = await forkContextGraph({ ...input, parentGraphId: id, viewerScopes: scopes, env, timeoutMs: graphTimeout(settings) } as never);
        recordForkChild(runtime, ctx, result, scopes);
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
        const id = graphId(ctx);
        const result = await mergeContextGraph({ ...input, targetGraphId: id, sourceGraphId, viewerScopes: boundMergeScopes(runtime, ctx, id, sourceGraphId, input), env, timeoutMs: graphTimeout(settings) } as never);
        outcome(ctx, result ?? { applied: false, fallbackReason: 'unconfigured' });
      }
    },
    {
      method: 'POST',
      pattern: '/api/context-graph/graphs/:graphId/knowledge-bundle',
      handler: async (ctx) => {
        const input = await body(ctx);
        const settings = readContextGraphSettings(runtime.store);
        const id = graphId(ctx);
        const result = await exportContextGraphKnowledgeBundle({ ...input, graphId: id, viewerScopes: boundViewerScopes(runtime, ctx, id, input), env, timeoutMs: graphTimeout(settings) } as never);
        outcome(ctx, result ?? { applied: false, fallbackReason: 'unconfigured' });
      }
    }
  ];
}
