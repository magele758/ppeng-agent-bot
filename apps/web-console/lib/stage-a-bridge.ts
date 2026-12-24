/** Same-origin daemon client and view models for the Stage A workbench. */
import { loginFailureLocksLab } from './api.ts';
import type { ContextGraphHealthStatus } from './context-graph.ts';
import type {
  ContextGraphAddNodeInput,
  ContextGraphAddNodeResult,
  ContextGraphForkResult,
  ContextGraphKnowledgeBundle,
  ContextGraphMergeResult,
  ContextGraphNode,
  ContextGraphNodesResult,
  ContextGraphResolveConflictResult,
  ContextGraphTimelineResult,
  EakbDistillResult,
  EakbHealthStatus,
  EakbKnowledgeProposal,
  EakbReviewDecision,
  EakbReviewResult,
  EakbSearchResponse,
  EakbWritableAuthorityTier,
  ImChannelKind,
  ImChannelRecord,
  ImCreateChannelInput,
  ImEventRecord,
  ImPostEventInput,
  ImSharedMemoryRecord,
  ImTopicStatus,
  ImTriageItem,
  SystemBadgeLevel,
  ThreeSystemHealthSummary,
} from './stage-a-bridge-types.ts';

type IntegrationHealth = ContextGraphHealthStatus | EakbHealthStatus;

function integrationHealthLevel(health: IntegrationHealth | null, loading?: boolean): SystemBadgeLevel {
  if (loading) return 'loading';
  if (!health?.configured) return 'warn';
  return health.reachable ? 'ok' : 'err';
}

function integrationHealthSummary(health: IntegrationHealth | null, loading?: boolean) {
  return {
    level: integrationHealthLevel(health, loading),
    host: health?.endpointHost ?? null,
    latencyMs: health?.latencyMs ?? null,
    ...(health?.error === undefined ? {} : { error: health.error }),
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

export function listConflictedNodes(nodes: readonly ContextGraphNode[]): ContextGraphNode[] {
  return nodes.filter((node) => node.status === 'conflicted');
}

export function isL0ConflictResponse(status: number, body: Record<string, unknown> | null): boolean {
  // EAKB may use the same generic response body for all review conflicts.
  void body;
  return status === 409;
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

export async function fetchImEvents(channelId: string, afterSeq?: number): Promise<ImEventRecord[]> {
  const path = withQueryParam(`${imChannelPath(channelId)}/events`, 'afterSeq', afterSeq);
  const body = await requestJson<{ events?: ImEventRecord[] }>(path);
  return body.events ?? [];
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

export async function fetchContextGraphNodes(graphId: string): Promise<ContextGraphNodesResult> {
  const response = await rawRequestJson(`${contextGraphPath(graphId)}/nodes`);
  if (response.status === 404 || response.status === 503) {
    const fallback = response.status === 404 ? 'graph_not_found' : 'unavailable';
    return { applied: false, graphId, nodes: [], fallbackReason: String(response.body.fallbackReason ?? fallback) };
  }
  return requireSuccess<ContextGraphNodesResult>(response);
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
  input: { asOfValidTime?: string; resourceKey?: string },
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

export async function mergeContextGraphApi(targetGraphId: string, sourceGraphId: string): Promise<ContextGraphMergeResult> {
  return requestJson<ContextGraphMergeResult>(`${contextGraphPath(targetGraphId)}/merge`, jsonBody('POST', { sourceGraphId }));
}

export async function exportContextGraphBundleApi(graphId: string): Promise<ContextGraphKnowledgeBundle> {
  return requestJson<ContextGraphKnowledgeBundle>(`${contextGraphPath(graphId)}/knowledge-bundle`, jsonBody('POST', {}));
}

export async function fetchEakbHealth(): Promise<EakbHealthStatus> {
  return requestJson<EakbHealthStatus>('/api/eakb/health');
}

export async function fetchEakbProposals(status?: string): Promise<EakbKnowledgeProposal[]> {
  const path = withQueryParam(EAKB_PROPOSALS_PATH, 'status', status === 'all' ? undefined : status);
  const body = await requestJson<{ proposals?: EakbKnowledgeProposal[] }>(path);
  return body.proposals ?? [];
}

export async function createEakbProposalApi(input: {
  corpus_id: string;
  title: string;
  content: string;
  target_doc_id?: string;
  authority_tier: EakbWritableAuthorityTier;
}): Promise<{ proposal: EakbKnowledgeProposal; deduped: boolean }> {
  const { proposal, deduped } = await requestJson<{ proposal: unknown; deduped: unknown }>(
    EAKB_PROPOSALS_PATH,
    jsonBody('POST', input),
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
