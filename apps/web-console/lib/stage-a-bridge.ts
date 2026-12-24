/** Same-origin daemon client and view models for the Stage A workbench. */
import { loginFailureLocksLab } from './api.ts';
import type { ContextGraphHealthStatus } from './context-graph.ts';
import { DEFAULT_EAKB_SETTINGS, isEakbWritableTier } from './eakb.ts';
import type {
  ContextGraphAddNodeInput,
  ContextGraphAddNodeResult,
  ContextGraphConflictEdge,
  ContextGraphForkResult,
  ContextGraphKnowledgeBundle,
  ContextGraphMergeResult,
  ContextGraphNode,
  ContextGraphNodesResult,
  ContextGraphResolveConflictResult,
  ContextGraphTimelineQueryInput,
  ContextGraphTimelineResult,
  EakbDistillResult,
  EakbHealthStatus,
  EakbKnowledgeProposal,
  EakbReviewDecision,
  EakbReviewResult,
  EakbSearchResponse,
  EakbSettings,
  EakbWritableAuthorityTier,
  ImBotOption,
  ImChannelKind,
  ImChannelRecord,
  ImCreateChannelInput,
  ImEventPage,
  ImEventRecord,
  ImPostEventInput,
  ImSharedMemoryRecord,
  ImTopicStatus,
  ImTriageItem,
  SystemBadgeLevel,
  ThreeSystemHealthSummary,
} from './stage-a-bridge-types.ts';

type IntegrationHealth = ContextGraphHealthStatus | EakbHealthStatus;

function isIntegrationDisabled(health: IntegrationHealth | null): boolean {
  if (!health) return false;
  return 'enabled' in health && health.enabled === false;
}

function isIntegrationUnavailableForConfig(health: IntegrationHealth | null): boolean {
  if (!health || !health.configured) return true;
  return isIntegrationDisabled(health);
}

function integrationHealthLevel(health: IntegrationHealth | null, loading?: boolean): SystemBadgeLevel {
  if (loading) return 'loading';
  if (isIntegrationUnavailableForConfig(health)) return 'warn';
  return health!.reachable ? 'ok' : 'err';
}

function disabledHealthField(health: IntegrationHealth | null): { disabled?: true } {
  return isIntegrationDisabled(health) ? { disabled: true } : {};
}

function errorHealthField(health: IntegrationHealth | null): { error?: string } {
  return health?.error === undefined ? {} : { error: health.error };
}

function integrationHealthSummary(health: IntegrationHealth | null, loading?: boolean) {
  return {
    level: integrationHealthLevel(health, loading),
    host: health?.endpointHost ?? null,
    latencyMs: health?.latencyMs ?? null,
    ...disabledHealthField(health),
    ...errorHealthField(health),
  };
}

export function buildThreeSystemHealthSummary(input: {
  channels: readonly ImChannelRecord[];
  triage: readonly ImTriageItem[];
  cgHealth: ContextGraphHealthStatus | null;
  eakbHealth: EakbHealthStatus | null;
  loading?: boolean;
}): ThreeSystemHealthSummary {
  const { channels, triage, cgHealth, eakbHealth, loading } = input;
  return {
    im: {
      level: loading ? 'loading' : triage.length > 0 ? 'warn' : 'ok',
      channelCount: channels.length,
      triageCount: triage.length,
    },
    contextGraph: integrationHealthSummary(cgHealth, loading),
    eakb: integrationHealthSummary(eakbHealth, loading),
  };
}

export function filterChannelsByKind(
  channels: readonly ImChannelRecord[],
  kind: ImChannelKind | 'all',
): ImChannelRecord[] {
  return kind === 'all' ? [...channels] : channels.filter((channel) => channel.kind === kind);
}

export function filterProposalsByStatus(
  proposals: readonly EakbKnowledgeProposal[],
  status: string,
): EakbKnowledgeProposal[] {
  return !status || status === 'all' ? [...proposals] : proposals.filter((proposal) => proposal.status === status);
}

const L0_OVERRIDE_CODE_RE = /^l0_override_required$/i;
const L0_OVERRIDE_TEXT_RE = /\b(?:l0_override_required|allow_override_l0)\b/i;

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isConflictEdgeKind(kind: unknown): boolean {
  return kind === undefined || kind === 'conflicts_with';
}

function conflictEdgeEndpoints(item: Record<string, unknown>): [string, string] | null {
  const sourceId = nonEmptyString(item.sourceId);
  const targetId = nonEmptyString(item.targetId);
  if (!sourceId || !targetId) return null;
  return [sourceId, targetId];
}

function setOptionalString(
  target: ContextGraphConflictEdge,
  key: 'id' | 'graphId' | 'createdAt',
  value: unknown,
): void {
  const text = nonEmptyString(value);
  if (text) target[key] = text;
}

function setOptionalEdgeExtras(edge: ContextGraphConflictEdge, item: Record<string, unknown>): void {
  if (typeof item.kind === 'string') edge.kind = item.kind;
  if (isFiniteNumber(item.weight)) edge.weight = item.weight;
  if (isJsonObject(item.metadata)) edge.metadata = item.metadata;
}

function buildConflictEdge(
  item: Record<string, unknown>,
  sourceId: string,
  targetId: string,
): ContextGraphConflictEdge {
  const edge: ContextGraphConflictEdge = { sourceId, targetId };
  setOptionalString(edge, 'id', item.id);
  setOptionalString(edge, 'graphId', item.graphId);
  setOptionalEdgeExtras(edge, item);
  setOptionalString(edge, 'createdAt', item.createdAt);
  return edge;
}

function parseConflictEdge(item: unknown): ContextGraphConflictEdge | null {
  if (!isJsonObject(item) || !isConflictEdgeKind(item.kind)) return null;
  const endpoints = conflictEdgeEndpoints(item);
  if (!endpoints) return null;
  return buildConflictEdge(item, endpoints[0], endpoints[1]);
}

function conflictPairKey(edge: ContextGraphConflictEdge): string {
  return [edge.sourceId, edge.targetId].sort().join('::');
}

function isDuplicateConflict(
  edge: ContextGraphConflictEdge,
  seenPairs: Set<string>,
  seenIds: Set<string>,
): boolean {
  if (seenPairs.has(conflictPairKey(edge))) return true;
  return Boolean(edge.id && seenIds.has(edge.id));
}

function recordConflictEdge(
  edge: ContextGraphConflictEdge,
  seenPairs: Set<string>,
  seenIds: Set<string>,
): void {
  seenPairs.add(conflictPairKey(edge));
  if (edge.id) seenIds.add(edge.id);
}

function appendUniqueConflict(
  out: ContextGraphConflictEdge[],
  item: unknown,
  seenPairs: Set<string>,
  seenIds: Set<string>,
): void {
  const edge = parseConflictEdge(item);
  if (!edge || isDuplicateConflict(edge, seenPairs, seenIds)) return;
  recordConflictEdge(edge, seenPairs, seenIds);
  out.push(edge);
}

export function normalizeConflictEdges(raw: unknown): ContextGraphConflictEdge[] {
  if (!Array.isArray(raw)) return [];
  const out: ContextGraphConflictEdge[] = [];
  const seenPairs = new Set<string>();
  const seenIds = new Set<string>();
  for (const item of raw) appendUniqueConflict(out, item, seenPairs, seenIds);
  return out;
}

function isActiveOrUnknownNode(statusById: ReadonlyMap<string, string>, id: string): boolean {
  return !statusById.has(id) || statusById.get(id) === 'active';
}

export function filterActiveConflictEdges(
  edges: readonly ContextGraphConflictEdge[],
  nodes: readonly ContextGraphNode[],
): ContextGraphConflictEdge[] {
  const statusById = new Map(nodes.map((node) => [node.id, node.status]));
  return edges.filter(
    (edge) => isActiveOrUnknownNode(statusById, edge.sourceId) && isActiveOrUnknownNode(statusById, edge.targetId),
  );
}

function activeConflictEndpointIds(
  nodes: readonly ContextGraphNode[],
  conflicts: readonly ContextGraphConflictEdge[],
): Set<string> {
  const ids = new Set<string>();
  for (const edge of filterActiveConflictEdges(normalizeConflictEdges(conflicts), nodes)) {
    ids.add(edge.sourceId);
    ids.add(edge.targetId);
  }
  return ids;
}

export function listConflictedNodes(
  nodes: readonly ContextGraphNode[],
  conflicts: readonly ContextGraphConflictEdge[] = [],
): ContextGraphNode[] {
  const ids = activeConflictEndpointIds(nodes, conflicts);
  return nodes.filter((node) => node.status === 'active' && ids.has(node.id));
}

function hasL0Code(value: unknown): boolean {
  return typeof value === 'string' && L0_OVERRIDE_CODE_RE.test(value);
}

function hasL0Text(value: unknown): boolean {
  return typeof value === 'string' && L0_OVERRIDE_TEXT_RE.test(value);
}

function bodyIndicatesL0Conflict(body: Record<string, unknown>): boolean {
  if (hasL0Code(body.code)) return true;
  if (hasL0Text(body.error)) return true;
  return hasL0Text(body.message);
}

export function isL0ConflictResponse(status: number, body: Record<string, unknown> | null): boolean {
  return status === 409 && body !== null && bodyIndicatesL0Conflict(body);
}

interface StageAResponse {
  ok: boolean;
  status: number;
  body: Record<string, unknown>;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function notifyLoginRequired(status: number, body: Record<string, unknown>): void {
  if (typeof window !== 'undefined' && loginFailureLocksLab(status, body)) {
    window.dispatchEvent(new CustomEvent('ppeng-login-required', { detail: { loginRequired: true } }));
  }
}

async function rawRequestJson(path: string, init?: RequestInit): Promise<StageAResponse> {
  const response = await fetch(path, init);
  const data: unknown = await response.json().catch(() => null);
  const body = isJsonObject(data) ? data : null;
  if (response.ok && !body) throw new Error('Invalid JSON response');
  const result = { ok: response.ok, status: response.status, body: body ?? {} };
  notifyLoginRequired(result.status, result.body);
  return result;
}

function httpErrorMessage({ status, body }: StageAResponse): string {
  return String(body.error ?? `HTTP ${status}`);
}

function requireSuccess<T>(response: StageAResponse): T {
  if (!response.ok) throw new Error(String(response.body.fallbackReason ?? httpErrorMessage(response)));
  return response.body as T;
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  return requireSuccess<T>(await rawRequestJson(path, init));
}

function requireResource<T>(value: unknown, name: string, idField = 'id'): T {
  if (!isJsonObject(value) || typeof value[idField] !== 'string' || !value[idField]) {
    throw new Error(`Invalid JSON response: expected ${name}`);
  }
  return value as T;
}

function requireDeduped(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new Error('Invalid JSON response: expected deduped');
  return value;
}

function jsonBody(method: 'POST' | 'PATCH' | 'PUT', input: object): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) };
}

function withQueryParam(path: string, key: string, value?: string | number): string {
  if (value === undefined || value === '') return path;
  return `${path}?${new URLSearchParams({ [key]: String(value) })}`;
}

function pathSegment(id: string): string {
  if (id === '' || id === '.' || id === '..') throw new Error('Invalid resource ID');
  return encodeURIComponent(id);
}

const IM_CHANNELS_PATH = '/api/im/channels';
const EAKB_PROPOSALS_PATH = '/api/eakb/proposals';

function imChannelPath(channelId: string): string {
  return `${IM_CHANNELS_PATH}/${pathSegment(channelId)}`;
}

function contextGraphPath(graphId: string): string {
  return `/api/context-graph/graphs/${pathSegment(graphId)}`;
}

export async function fetchImChannels(kind?: ImChannelKind | 'all'): Promise<ImChannelRecord[]> {
  const path = withQueryParam(IM_CHANNELS_PATH, 'kind', kind === 'all' ? undefined : kind);
  const body = await requestJson<{ channels?: ImChannelRecord[] }>(path);
  return body.channels ?? [];
}

export async function fetchImBots(): Promise<ImBotOption[]> {
  const body = await requestJson<{ bots?: ImBotOption[] }>('/api/bots');
  return body.bots ?? [];
}

export async function createImChannel(input: ImCreateChannelInput): Promise<ImChannelRecord> {
  const body = await requestJson<{ channel: unknown }>(IM_CHANNELS_PATH, jsonBody('POST', input));
  return requireResource<ImChannelRecord>(body.channel, 'channel');
}

export async function updateImChannelStatus(
  channelId: string,
  topicStatus: ImTopicStatus,
  acceptedEventId?: string,
): Promise<ImChannelRecord> {
  const body = await requestJson<{ channel: unknown }>(
    imChannelPath(channelId),
    jsonBody('PATCH', { topicStatus, acceptedEventId }),
  );
  return requireResource<ImChannelRecord>(body.channel, 'channel');
}

interface ImEventsEnvelope {
  events?: unknown;
  nextSeq?: unknown;
  nextCursor?: unknown;
  hasMore?: unknown;
}

function nonNegativeSeq(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return value > 0 ? Math.floor(value) : 0;
}

function maxEventSeq(events: readonly ImEventRecord[]): number {
  let max = 0;
  for (const event of events) {
    const seq = nonNegativeSeq(event?.seq);
    if (seq > max) max = seq;
  }
  return max;
}

export async function fetchImEventsPage(channelId: string, afterSeq?: number): Promise<ImEventPage> {
  const path = withQueryParam(`${imChannelPath(channelId)}/events`, 'afterSeq', afterSeq);
  const body = await requestJson<ImEventsEnvelope>(path);
  const events = Array.isArray(body.events) ? (body.events as ImEventRecord[]) : [];
  const nextSeq = Math.max(
    nonNegativeSeq(afterSeq),
    nonNegativeSeq(body.nextSeq),
    nonNegativeSeq(body.nextCursor),
    maxEventSeq(events),
  );
  return { events, nextSeq, hasMore: body.hasMore === true };
}

export async function fetchImEvents(channelId: string, afterSeq?: number): Promise<ImEventRecord[]> {
  return (await fetchImEventsPage(channelId, afterSeq)).events;
}

export async function postImEvent(channelId: string, input: ImPostEventInput): Promise<{ event: ImEventRecord; deduped: boolean }> {
  const { event, deduped } = await requestJson<{ event: unknown; deduped: unknown }>(
    `${imChannelPath(channelId)}/events`,
    jsonBody('POST', input),
  );
  return { event: requireResource<ImEventRecord>(event, 'event'), deduped: requireDeduped(deduped) };
}

export async function fetchImMemories(channelId: string): Promise<ImSharedMemoryRecord[]> {
  const body = await requestJson<{ memories?: ImSharedMemoryRecord[] }>(`${imChannelPath(channelId)}/memories`);
  return body.memories ?? [];
}

export async function upsertImMemory(
  channelId: string,
  input: { scopeKind: ImSharedMemoryRecord['scopeKind']; key: string; value: string },
): Promise<ImSharedMemoryRecord> {
  const body = await requestJson<{ memory: unknown }>(
    `${imChannelPath(channelId)}/memories`,
    jsonBody('PUT', input),
  );
  return requireResource<ImSharedMemoryRecord>(body.memory, 'memory');
}

export async function fetchImTriage(): Promise<ImTriageItem[]> {
  const body = await requestJson<{ items?: ImTriageItem[] }>('/api/im/triage');
  return body.items ?? [];
}

export async function fetchContextGraphHealth(): Promise<ContextGraphHealthStatus> {
  return requestJson<ContextGraphHealthStatus>('/api/context-graph/health');
}

function normalizeNodesResult(result: ContextGraphNodesResult): ContextGraphNodesResult {
  if (result.conflicts === undefined) return result;
  return { ...result, conflicts: normalizeConflictEdges(result.conflicts) };
}

export async function fetchContextGraphNodes(graphId: string): Promise<ContextGraphNodesResult> {
  const response = await rawRequestJson(`${contextGraphPath(graphId)}/nodes`);
  if (response.status === 404 || response.status === 503) {
    const fallback = response.status === 404 ? 'graph_not_found' : 'unavailable';
    return { applied: false, graphId, nodes: [], fallbackReason: String(response.body.fallbackReason ?? fallback) };
  }
  return normalizeNodesResult(requireSuccess<ContextGraphNodesResult>(response));
}

function graphNotYetCreated({ status, body }: StageAResponse): boolean {
  return status === 404 && body.applied === false && body.fallbackReason === 'graph_not_found';
}

export async function addContextGraphNodeApi(
  graphId: string,
  input: ContextGraphAddNodeInput,
): Promise<ContextGraphAddNodeResult> {
  const path = `${contextGraphPath(graphId)}/nodes`;
  let response = await rawRequestJson(path, jsonBody('POST', input));
  // An IM channel has an assigned graph ID before its upstream graph exists.
  if (graphNotYetCreated(response)) {
    response = await rawRequestJson(path, jsonBody('POST', { ...input, autoCreate: true }));
  }
  if (response.status === 409) return { applied: false, graphId, conflict: true, fallbackReason: 'cas_conflict' };
  return requireSuccess<ContextGraphAddNodeResult>(response);
}

export async function queryContextGraphTimelineApi(
  graphId: string,
  input: ContextGraphTimelineQueryInput,
): Promise<ContextGraphTimelineResult> {
  return requestJson<ContextGraphTimelineResult>(`${contextGraphPath(graphId)}/timeline`, jsonBody('POST', input));
}

export async function resolveContextGraphConflictApi(
  graphId: string,
  winnerNodeId: string,
  loserNodeId: string,
): Promise<ContextGraphResolveConflictResult> {
  return requestJson<ContextGraphResolveConflictResult>(
    `${contextGraphPath(graphId)}/conflicts/resolve`,
    jsonBody('POST', { winnerNodeId, loserNodeId }),
  );
}

export async function forkContextGraphApi(graphId: string, name?: string): Promise<ContextGraphForkResult> {
  return requestJson<ContextGraphForkResult>(`${contextGraphPath(graphId)}/fork`, jsonBody('POST', { name }));
}

function normalizeMergeResult(result: ContextGraphMergeResult): ContextGraphMergeResult {
  if (result.conflicts === undefined) return result;
  return { ...result, conflicts: normalizeConflictEdges(result.conflicts) };
}

export async function mergeContextGraphApi(targetGraphId: string, sourceGraphId: string): Promise<ContextGraphMergeResult> {
  const result = await requestJson<ContextGraphMergeResult>(
    `${contextGraphPath(targetGraphId)}/merge`,
    jsonBody('POST', { sourceGraphId }),
  );
  return normalizeMergeResult(result);
}

export async function exportContextGraphBundleApi(graphId: string): Promise<ContextGraphKnowledgeBundle> {
  return requestJson<ContextGraphKnowledgeBundle>(`${contextGraphPath(graphId)}/knowledge-bundle`, jsonBody('POST', {}));
}

export async function fetchEakbHealth(): Promise<EakbHealthStatus> {
  return requestJson<EakbHealthStatus>('/api/eakb/health');
}

function booleanOrDefault(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function stringOrDefault(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

function numberOrDefault(value: unknown, fallback: number): number {
  return isFiniteNumber(value) ? value : fallback;
}

function writableTierOrDefault(value: unknown): EakbWritableAuthorityTier {
  return isEakbWritableTier(value) ? value : DEFAULT_EAKB_SETTINGS.defaultAuthorityTier;
}

function optionalBaseUrlField(value: unknown): { baseUrl?: string } {
  return typeof value === 'string' ? { baseUrl: value } : {};
}

function optionalAutoDistillField(value: unknown): { autoDistillOnResolve?: boolean } {
  return typeof value === 'boolean' ? { autoDistillOnResolve: value } : {};
}

function normalizeEakbSettings(raw: unknown): EakbSettings {
  if (!isJsonObject(raw)) return { ...DEFAULT_EAKB_SETTINGS };
  return {
    enabled: booleanOrDefault(raw.enabled, DEFAULT_EAKB_SETTINGS.enabled),
    defaultCorpusId: stringOrDefault(raw.defaultCorpusId, DEFAULT_EAKB_SETTINGS.defaultCorpusId),
    timeoutMs: numberOrDefault(raw.timeoutMs, DEFAULT_EAKB_SETTINGS.timeoutMs),
    defaultAuthorityTier: writableTierOrDefault(raw.defaultAuthorityTier),
    ...optionalAutoDistillField(raw.autoDistillOnResolve),
    ...optionalBaseUrlField(raw.baseUrl),
  };
}

export async function fetchEakbSettings(): Promise<EakbSettings> {
  const body = await requestJson<{ settings?: unknown }>('/api/eakb/settings');
  return normalizeEakbSettings(body.settings);
}

export async function fetchEakbProposals(status?: string): Promise<EakbKnowledgeProposal[]> {
  const path = withQueryParam(EAKB_PROPOSALS_PATH, 'status', status === 'all' ? undefined : status);
  const body = await requestJson<{ proposals?: EakbKnowledgeProposal[] }>(path);
  return body.proposals ?? [];
}

function createEakbProposalPayload(input: {
  corpus_id: string;
  title: string;
  content: string;
  target_doc_id?: string;
  authority_tier?: EakbWritableAuthorityTier;
}): Record<string, unknown> {
  const { authority_tier, ...rest } = input;
  return authority_tier === undefined ? rest : { ...rest, authority_tier };
}

export async function createEakbProposalApi(input: {
  corpus_id: string;
  title: string;
  content: string;
  target_doc_id?: string;
  authority_tier?: EakbWritableAuthorityTier;
}): Promise<{ proposal: EakbKnowledgeProposal; deduped: boolean }> {
  const { proposal, deduped } = await requestJson<{ proposal: unknown; deduped: unknown }>(
    EAKB_PROPOSALS_PATH,
    jsonBody('POST', createEakbProposalPayload(input)),
  );
  return {
    proposal: requireResource<EakbKnowledgeProposal>(proposal, 'proposal', 'proposal_id'),
    deduped: requireDeduped(deduped),
  };
}

export async function reviewEakbProposalApi(
  proposalId: string,
  input: { decision: EakbReviewDecision; review_note?: string; allow_override_l0?: boolean },
): Promise<EakbReviewResult> {
  const path = `${EAKB_PROPOSALS_PATH}/${pathSegment(proposalId)}/review`;
  const response = await rawRequestJson(path, jsonBody('POST', input));
  if (response.ok) {
    const proposal = requireResource<EakbKnowledgeProposal>(response.body.proposal, 'proposal', 'proposal_id');
    return { ok: true, proposal };
  }
  return {
    ok: false,
    conflict409: isL0ConflictResponse(response.status, response.body),
    error: httpErrorMessage(response),
  };
}

export async function distillBundleToEakbApi(input: {
  bundle: ContextGraphKnowledgeBundle;
  corpusId?: string;
  title?: string;
  targetDocId?: string;
  channelId?: string;
}): Promise<EakbDistillResult> {
  return requestJson<EakbDistillResult>('/api/eakb/distill', jsonBody('POST', input));
}

export async function searchEakbApi(query: string, limit?: number): Promise<EakbSearchResponse> {
  const body = await requestJson<EakbSearchResponse>('/api/eakb/search', jsonBody('POST', { query, limit }));
  return { status: body.status, hits: Array.isArray(body.hits) ? body.hits : [] };
}
