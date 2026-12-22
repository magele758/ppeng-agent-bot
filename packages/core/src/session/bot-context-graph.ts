/**
 * Bot-mode Context Graph orchestration facade (Wave 0 frozen contract).
 * All entry points are strictly fail-open, respect persisted `context_graph_settings`,
 * and incur zero HTTP overhead when Context Graph is unconfigured, disabled, or cold.
 */

import { nowIso } from '../id.js';
import type { SessionMessage, SessionRecord, ToolResultPart } from '../types.js';
import {
  CONTEXT_GRAPH_ARTIFACT_HEADING,
  addContextGraphNode,
  attachContextGraphArtifactBlock,
  compileGraphContext,
  exportContextGraphKnowledgeBundle,
  forkContextGraph,
  ingestRoomSummaryTurn,
  ingestSessionArtifactsOnly,
  mergeContextGraph,
  queryContextGraphTimeline,
  resolveContextGraphConfig,
  resolveContextGraphConflict,
  roomContextGraphId,
  sessionContextGraphId,
  type ContextGraphAddNodeOutcome,
  type ContextGraphCasConflictPolicy,
  type ContextGraphEvidenceRef,
  type ContextGraphForkOutcome,
  type ContextGraphIngestOnlyOutcome,
  type ContextGraphKnowledgeBundleOutcome,
  type ContextGraphMergeOutcome,
  type ContextGraphNodeAuthority,
  type ContextGraphNodeKind,
  type ContextGraphResolveConflictOutcome,
  type ContextGraphTier,
  type ContextGraphTimelineOutcome
} from './context-graph-client.js';
import { readContextGraphSettings, type ContextGraphSettingsStore } from './context-graph-settings.js';

export const CONTEXT_GRAPH_SYNCED_AT_KEY = 'contextGraphSyncedAt';
export const CONTEXT_GRAPH_GRAPH_ID_KEY = 'contextGraphGraphId';
export const PARENT_CONTEXT_GRAPH_ID_KEY = 'parentContextGraphId';
export const CONTEXT_GRAPH_FORK_GRAPH_ID_KEY = 'contextGraphForkGraphId';
export const CONTEXT_GRAPH_VIEWER_SCOPES_KEY = 'contextGraphViewerScopes';
export const CONTEXT_GRAPH_AUTHOR_ID_KEY = 'contextGraphAuthorId';
export const ROOM_CONTEXT_GRAPH_SYNC_PREFIX = 'room.context-graph:';
export const CLIENT_FORBIDDEN_CONTEXT_GRAPH_METADATA_KEYS = [
  CONTEXT_GRAPH_SYNCED_AT_KEY,
  CONTEXT_GRAPH_GRAPH_ID_KEY,
  PARENT_CONTEXT_GRAPH_ID_KEY,
  CONTEXT_GRAPH_FORK_GRAPH_ID_KEY,
  CONTEXT_GRAPH_VIEWER_SCOPES_KEY,
  CONTEXT_GRAPH_AUTHOR_ID_KEY
] as const;

/** Drop caller-controlled Context Graph ownership and scope keys from HTTP metadata. */
export function stripClientContextGraphMetadata(metadata: Record<string, unknown>): void {
  for (const key of CLIENT_FORBIDDEN_CONTEXT_GRAPH_METADATA_KEYS) delete metadata[key];
}

export interface BotContextGraphStore extends ContextGraphSettingsStore {
  getSession(id: string): SessionRecord | undefined;
  updateSession(id: string, patch: { metadata?: Record<string, unknown> }): SessionRecord | undefined;
  foldMessages(sessionId: string): SessionMessage[];
}

export type BotContextGraphTraceEmitter = (
  sessionId: string,
  event: { kind: 'cg_compaction'; payload: Record<string, unknown> }
) => void | Promise<void>;

export interface ContextGraphRoomSyncRecord {
  graphId: string;
  throughSeq: number;
  syncedAt: string;
}

export interface ContextGraphRoomSyncOutcome {
  applied: boolean;
  graphId?: string;
  durationMs: number;
  fallbackReason?: string;
}

export interface IngestBotPrunedToolResultsInput {
  store: BotContextGraphStore;
  sessionId: string;
  /** Full or window messages containing paired assistant tool_call messages. */
  contextMessages: readonly SessionMessage[];
  /** Pruned tool result message(s) whose original content is being shortened. */
  prunedMessages: readonly SessionMessage[];
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  emitTrace?: BotContextGraphTraceEmitter;
}

export interface CompileBotTurnContextGraphInput {
  store: Pick<ContextGraphSettingsStore, 'getDaemonControl'>;
  session: Pick<SessionRecord, 'id' | 'mode' | 'metadata' | 'summary'>;
  query: string;
  viewerScopes?: readonly string[];
  asOfValidTime?: string;
  asOfRecordedTime?: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
}

export interface SyncForkArtifactsToParentInput {
  store: BotContextGraphStore;
  parentSessionId: string;
  childSessionId: string;
  viewerScopes?: readonly string[];
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  emitTrace?: BotContextGraphTraceEmitter;
}

export interface SyncRoomSummaryToContextGraphInput {
  store: ContextGraphSettingsStore;
  roomId: string;
  throughSeq: number;
  messages: ReadonlyArray<{ seq: number; senderName: string; senderType: 'user' | 'bot'; text: string }>;
  keyDecisions: readonly string[];
  summaryMd: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
}

export interface CompileRoomWakeContextGraphInput {
  store: Pick<ContextGraphSettingsStore, 'getDaemonControl'>;
  roomId: string;
  recentMessages: ReadonlyArray<{ seq: number; senderName: string; text: string }>;
  viewerScopes?: readonly string[];
  asOfValidTime?: string;
  asOfRecordedTime?: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
}

export interface WriteBotContextGraphNodeInput {
  store: Pick<ContextGraphSettingsStore, 'getDaemonControl'> & Partial<Pick<BotContextGraphStore, 'getSession' | 'updateSession'>>;
  graphId?: string;
  sessionId?: string;
  roomId?: string;
  id?: string;
  kind: ContextGraphNodeKind;
  content: string;
  summary?: string;
  scope?: string;
  tier?: ContextGraphTier;
  salience?: number;
  resourceKey?: string | null;
  metadata?: Record<string, unknown>;
  dependsOn?: readonly string[];
  conflictsWith?: readonly string[];
  authorId?: string | null;
  authority?: ContextGraphNodeAuthority;
  aclScopes?: readonly string[];
  expectedParentNodeId?: string;
  expectedVersion?: number;
  onConflict?: ContextGraphCasConflictPolicy;
  validFrom?: string;
  validTo?: string | null;
  evidenceRefs?: readonly ContextGraphEvidenceRef[];
  autoCreate?: boolean;
  viewerScopes?: readonly string[];
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  emitTrace?: BotContextGraphTraceEmitter;
}

export interface ResolveBotContextGraphConflictInput {
  store: Pick<ContextGraphSettingsStore, 'getDaemonControl'> & Partial<Pick<BotContextGraphStore, 'getSession'>>;
  graphId?: string;
  sessionId?: string;
  roomId?: string;
  winnerNodeId: string;
  loserNodeId: string;
  viewerScopes?: readonly string[];
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
}

export interface QueryBotContextGraphTimelineInput {
  store: Pick<ContextGraphSettingsStore, 'getDaemonControl'> & Partial<Pick<BotContextGraphStore, 'getSession'>>;
  graphId?: string;
  sessionId?: string;
  roomId?: string;
  resourceKey?: string;
  viewerScopes?: readonly string[];
  asOfValidTime?: string;
  asOfRecordedTime?: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
}

export interface ForkBotContextGraphInput {
  store: Pick<ContextGraphSettingsStore, 'getDaemonControl'> & Partial<Pick<BotContextGraphStore, 'getSession' | 'updateSession'>>;
  parentSession?: Pick<SessionRecord, 'id' | 'metadata'>;
  parentSessionId?: string;
  parentGraphId?: string;
  childSessionId?: string;
  childGraphId?: string;
  name?: string;
  description?: string;
  scope?: string;
  viewerScopes?: readonly string[];
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  emitTrace?: BotContextGraphTraceEmitter;
}

export interface MergeBotForkContextGraphInput {
  store: Pick<ContextGraphSettingsStore, 'getDaemonControl'> & Partial<Pick<BotContextGraphStore, 'getSession' | 'updateSession'>>;
  parentSessionId?: string;
  childSessionId?: string;
  targetGraphId?: string;
  sourceGraphId?: string;
  viewerScopes?: readonly string[];
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  emitTrace?: BotContextGraphTraceEmitter;
}

export interface ExportBotKnowledgeBundleInput {
  store: Pick<ContextGraphSettingsStore, 'getDaemonControl'> & Partial<Pick<BotContextGraphStore, 'getSession'>>;
  graphId?: string;
  sessionId?: string;
  roomId?: string;
  viewerScopes?: readonly string[];
  kinds?: readonly ContextGraphNodeKind[];
  minAuthority?: ContextGraphNodeAuthority;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function isBotContextGraphSession(session: Pick<SessionRecord, 'mode' | 'metadata'> | undefined): boolean {
  const metadata = session?.metadata;
  return metadata?.canonicalBotChat === true
    || isNonEmptyString(metadata?.roomId)
    || metadata?.spawnSource === 'concurrent-bot-work'
    || isNonEmptyString(metadata?.[PARENT_CONTEXT_GRAPH_ID_KEY]);
}

export function isSessionContextGraphSynced(session: Pick<SessionRecord, 'metadata'> | undefined): boolean {
  return isNonEmptyString(session?.metadata?.[CONTEXT_GRAPH_SYNCED_AT_KEY]);
}

export function markSessionContextGraphSynced(
  store: Pick<BotContextGraphStore, 'getSession' | 'updateSession'>,
  sessionId: string,
  graphId?: string
): void {
  try {
    const session = store.getSession(sessionId);
    if (!session) return;
    store.updateSession(sessionId, {
      metadata: {
        ...session.metadata,
        [CONTEXT_GRAPH_SYNCED_AT_KEY]: nowIso(),
        [CONTEXT_GRAPH_GRAPH_ID_KEY]: graphId ?? sessionContextGraphId(sessionId)
      }
    });
  } catch {
    // Graph sync metadata is best-effort and must tolerate a missing session or writer lease.
  }
}

export function normalizeContextGraphScopes(scopes: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of scopes) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function readExplicitSessionViewerScopes(
  session: { metadata?: Record<string, unknown> } | undefined
): string[] | undefined {
  const raw = session?.metadata?.[CONTEXT_GRAPH_VIEWER_SCOPES_KEY];
  if (!Array.isArray(raw)) return undefined;
  return normalizeContextGraphScopes(raw);
}

function appendTaggedScope(target: string[], prefix: string, value: unknown): void {
  if (isNonEmptyString(value)) target.push(`${prefix}:${value.trim()}`);
}

export function deriveSessionContextGraphViewerScopes(
  session: { id?: string; agentId?: string; metadata?: Record<string, unknown> } | undefined,
  options?: { includeAgentScope?: boolean; extraScopes?: readonly string[] }
): string[] {
  const explicit = readExplicitSessionViewerScopes(session);
  if (explicit !== undefined) {
    return normalizeContextGraphScopes([...explicit, ...(options?.extraScopes ?? [])]);
  }
  const metadata = session?.metadata;
  const derived: string[] = [];
  appendTaggedScope(derived, 'tenant', metadata?.tenantId);
  appendTaggedScope(derived, 'user', metadata?.userId);
  appendTaggedScope(derived, 'bot', metadata?.botId);
  appendTaggedScope(derived, 'room', metadata?.roomId);
  appendTaggedScope(derived, 'channel', metadata?.imChannelId ?? metadata?.channelId);
  appendTaggedScope(derived, 'thread', metadata?.imThreadId ?? metadata?.threadId);
  appendTaggedScope(derived, 'team', metadata?.teamId);
  appendTaggedScope(derived, 'group', metadata?.groupId);
  if (options?.includeAgentScope) appendTaggedScope(derived, 'agent', session?.agentId);
  if (options?.extraScopes) derived.push(...options.extraScopes);
  return normalizeContextGraphScopes(derived);
}

export function deriveRoomContextGraphViewerScopes(
  roomId: string,
  options?: { botId?: string; userId?: string; tenantId?: string; extraScopes?: readonly string[] }
): string[] {
  const derived: string[] = [];
  appendTaggedScope(derived, 'room', roomId);
  appendTaggedScope(derived, 'tenant', options?.tenantId);
  appendTaggedScope(derived, 'user', options?.userId);
  appendTaggedScope(derived, 'bot', options?.botId);
  if (options?.extraScopes) derived.push(...options.extraScopes);
  return normalizeContextGraphScopes(derived);
}

export function deriveSessionContextGraphAuthorId(
  session: { id?: string; agentId?: string; metadata?: Record<string, unknown> } | undefined
): string | null {
  const metadata = session?.metadata;
  if (isNonEmptyString(metadata?.[CONTEXT_GRAPH_AUTHOR_ID_KEY])) return metadata[CONTEXT_GRAPH_AUTHOR_ID_KEY].trim();
  if (isNonEmptyString(metadata?.botId)) return `bot:${metadata.botId.trim()}`;
  if (isNonEmptyString(metadata?.userId)) return `user:${metadata.userId.trim()}`;
  if (isNonEmptyString(session?.agentId)) return `agent:${session.agentId.trim()}`;
  if (isNonEmptyString(session?.id)) return `session:${session.id.trim()}`;
  return null;
}

export function resolveSessionTargetGraphId(
  session: Pick<SessionRecord, 'id' | 'metadata'> | undefined,
  store?: Pick<ContextGraphSettingsStore, 'getDaemonControl'>
): string | null {
  if (!session) return null;
  const metadata = session.metadata;
  if (isSessionContextGraphSynced(session)) {
    const graphId = metadata[CONTEXT_GRAPH_GRAPH_ID_KEY];
    return typeof graphId === 'string' ? graphId : sessionContextGraphId(session.id);
  }
  const forkGraphId = metadata?.[CONTEXT_GRAPH_FORK_GRAPH_ID_KEY];
  if (isNonEmptyString(forkGraphId)) return forkGraphId.trim();
  const roomId = metadata?.roomId;
  if (isNonEmptyString(roomId) && readRoomContextGraphSync(store, roomId)) return roomContextGraphId(roomId);
  const parentGraphId = metadata?.[PARENT_CONTEXT_GRAPH_ID_KEY];
  return isNonEmptyString(parentGraphId) ? parentGraphId : null;
}

export function readRoomContextGraphSync(
  store: Pick<ContextGraphSettingsStore, 'getDaemonControl'> | undefined,
  roomId: string
): ContextGraphRoomSyncRecord | null {
  try {
    const record = store?.getDaemonControl<ContextGraphRoomSyncRecord>(ROOM_CONTEXT_GRAPH_SYNC_PREFIX + roomId);
    if (!record || !isNonEmptyString(record.graphId)) return null;
    if (!Number.isInteger(record.throughSeq) || !isNonEmptyString(record.syncedAt)) return null;
    return record;
  } catch {
    return null;
  }
}

function pairPrunedToolMessages(
  contextMessages: readonly SessionMessage[],
  prunedMessages: readonly SessionMessage[]
): SessionMessage[] {
  const callIds = new Set<string>();
  const results = prunedMessages.flatMap((message) => {
    const parts = message.parts.filter((part): part is ToolResultPart =>
      part.type === 'tool_result' && Boolean(part.toolCallId)
    );
    for (const part of parts) callIds.add(part.toolCallId);
    return parts.length ? [{ ...message, parts }] : [];
  });
  if (!callIds.size) return [];

  const calls = contextMessages.flatMap((message) => {
    if (message.role !== 'assistant') return [];
    const parts = message.parts.filter((part) => part.type === 'tool_call' && callIds.has(part.toolCallId));
    return parts.length ? [{ ...message, parts }] : [];
  });
  return [...calls, ...results];
}

function emitIngestTrace(
  emitTrace: BotContextGraphTraceEmitter | undefined,
  sessionId: string,
  outcome: ContextGraphIngestOnlyOutcome,
  details: { phase: 'prune_ingest' } | { phase: 'fork_join'; childSessionId: string }
): void {
  if (!emitTrace) return;
  try {
    void Promise.resolve(emitTrace(sessionId, {
      kind: 'cg_compaction',
      payload: {
        ...details,
        applied: outcome.applied,
        durationMs: outcome.durationMs,
        ingestedCount: outcome.ingestedCount,
        skippedCount: outcome.skippedCount,
        fallbackReason: outcome.fallbackReason
      }
    })).catch(() => { /* Trace delivery is best-effort. */ });
  } catch {
    // The emitter can also throw before returning a promise.
  }
}

export async function ingestBotPrunedToolResults(
  input: IngestBotPrunedToolResultsInput
): Promise<ContextGraphIngestOnlyOutcome | null> {
  const settings = readContextGraphSettings(input.store);
  if (!settings.enabled || !settings.botPruneIngest || !resolveContextGraphConfig(input.env)) return null;

  const outcome = await ingestSessionArtifactsOnly({
    sessionId: input.sessionId,
    messages: pairPrunedToolMessages(input.contextMessages, input.prunedMessages),
    env: input.env,
    signal: input.signal,
    timeoutMs: settings.timeoutMs
  });
  if (outcome?.applied) markSessionContextGraphSynced(input.store, input.sessionId, outcome.graphId);
  if (outcome) emitIngestTrace(input.emitTrace, input.sessionId, outcome, { phase: 'prune_ingest' });
  return outcome;
}

function isBlockAlreadyInSummary(summary: string | undefined, promptText: string, block: string): boolean {
  if (!summary?.includes(CONTEXT_GRAPH_ARTIFACT_HEADING)) return false;
  const formattedContent = block.slice(CONTEXT_GRAPH_ARTIFACT_HEADING.length).trim();
  return summary.includes(promptText) || summary.includes(formattedContent);
}

export async function compileBotTurnContextGraphBlock(
  input: CompileBotTurnContextGraphInput
): Promise<string> {
  const settings = readContextGraphSettings(input.store);
  if (!settings.enabled || !settings.botTurnRecall || !isBotContextGraphSession(input.session)) return '';
  const graphId = resolveSessionTargetGraphId(input.session, input.store);
  if (!graphId) return '';

  const viewerScopes = input.viewerScopes ?? readExplicitSessionViewerScopes(input.session);
  const outcome = await compileGraphContext({
    graphId,
    focusQuery: input.query,
    maxOutputChars: settings.turnRecallMaxChars,
    timeoutMs: settings.timeoutMs,
    ...(viewerScopes !== undefined ? { viewerScopes } : {}),
    ...(input.asOfValidTime !== undefined ? { asOfValidTime: input.asOfValidTime } : {}),
    ...(input.asOfRecordedTime !== undefined ? { asOfRecordedTime: input.asOfRecordedTime } : {}),
    env: input.env,
    signal: input.signal
  });
  const promptText = outcome?.applied ? outcome.promptText.trim() : '';
  if (!promptText) return '';
  const block = attachContextGraphArtifactBlock('', promptText);
  if (!block || isBlockAlreadyInSummary(input.session.summary, promptText, block)) return '';
  return block;
}

export function inheritForkContextGraphMetadata(
  store: Pick<ContextGraphSettingsStore, 'getDaemonControl'> | undefined,
  parent: Pick<SessionRecord, 'id' | 'metadata'>,
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>
): Record<string, unknown> {
  const settings = readContextGraphSettings(store);
  if (!settings.enabled || !settings.botForkSync || !resolveContextGraphConfig(env)) return {};
  const graphId = resolveSessionTargetGraphId(parent, store);
  if (!graphId) return {};
  const explicitScopes = readExplicitSessionViewerScopes(parent);
  return {
    [PARENT_CONTEXT_GRAPH_ID_KEY]: graphId,
    ...(explicitScopes !== undefined ? { [CONTEXT_GRAPH_VIEWER_SCOPES_KEY]: explicitScopes } : {})
  };
}

function emitCgPhaseTrace(
  emitTrace: BotContextGraphTraceEmitter | undefined,
  sessionId: string | undefined,
  payload: Record<string, unknown>
): void {
  if (!emitTrace || !sessionId) return;
  try {
    void Promise.resolve(emitTrace(sessionId, { kind: 'cg_compaction', payload })).catch(() => {
      /* Trace delivery is best-effort. */
    });
  } catch {
    // The emitter can also throw synchronously.
  }
}

function resolveSyncParentGraphId(
  store: BotContextGraphStore,
  parentSessionId: string,
  parentSession: SessionRecord | undefined,
  childSession: SessionRecord | undefined
): string {
  const inherited = childSession?.metadata?.[PARENT_CONTEXT_GRAPH_ID_KEY];
  if (isNonEmptyString(inherited)) return inherited.trim();
  return resolveSessionTargetGraphId(parentSession, store) ?? sessionContextGraphId(parentSessionId);
}

function remainingBudgetMs(deadlineMs: number): number {
  return Math.max(0, deadlineMs - Date.now());
}

async function tryMergeForkedChildGraph(
  input: SyncForkArtifactsToParentInput,
  parentGraphId: string,
  childForkGraphId: string,
  childMessages: readonly SessionMessage[],
  viewerScopes: readonly string[] | undefined,
  startedAt: number,
  timeoutMs: number
): Promise<ContextGraphIngestOnlyOutcome | null> {
  const deadlineMs = startedAt + timeoutMs;
  const elapsed = (): number => Math.max(0, Date.now() - startedAt);
  if (childMessages.length > 0) {
    const ingested = await ingestSessionArtifactsOnly({
      sessionId: input.childSessionId,
      graphId: childForkGraphId,
      messages: childMessages,
      env: input.env,
      signal: input.signal,
      timeoutMs: remainingBudgetMs(deadlineMs)
    });
    if (ingested && !ingested.applied) {
      if (ingested.fallbackReason === 'graph_not_found' || ingested.fallbackReason === 'http_404') return null;
      emitCgPhaseTrace(input.emitTrace, input.parentSessionId, {
        phase: 'fork_join',
        mode: 'v03_merge',
        childSessionId: input.childSessionId,
        childGraphId: childForkGraphId,
        applied: false,
        durationMs: elapsed(),
        fallbackReason: ingested.fallbackReason
      });
      return { applied: false, fallbackReason: ingested.fallbackReason, durationMs: elapsed() };
    }
  }
  const mergeBudget = remainingBudgetMs(deadlineMs);
  if (mergeBudget <= 0) {
    return { applied: false, fallbackReason: 'timeout', durationMs: elapsed() };
  }
  const merged = await mergeContextGraph({
    targetGraphId: parentGraphId,
    sourceGraphId: childForkGraphId,
    ...(viewerScopes !== undefined ? { viewerScopes } : {}),
    env: input.env,
    signal: input.signal,
    timeoutMs: mergeBudget
  });
  if (!merged) return null;
  if (!merged.applied) {
    if (merged.fallbackReason === 'graph_not_found' || merged.fallbackReason === 'http_404') return null;
    emitCgPhaseTrace(input.emitTrace, input.parentSessionId, {
      phase: 'fork_join',
      mode: 'v03_merge',
      childSessionId: input.childSessionId,
      childGraphId: childForkGraphId,
      applied: false,
      durationMs: elapsed(),
      fallbackReason: merged.fallbackReason
    });
    return { applied: false, fallbackReason: merged.fallbackReason, durationMs: elapsed() };
  }
  markSessionContextGraphSynced(input.store, input.parentSessionId, parentGraphId);
  emitCgPhaseTrace(input.emitTrace, input.parentSessionId, {
    phase: 'fork_join',
    mode: 'v03_merge',
    childSessionId: input.childSessionId,
    childGraphId: childForkGraphId,
    applied: true,
    durationMs: elapsed(),
    ingestedCount: merged.mergedNodeIds.length,
    skippedCount: merged.skippedNodeIds.length,
    conflictCount: merged.conflicts.length
  });
  return {
    applied: true,
    graphId: parentGraphId,
    ingestedCount: merged.mergedNodeIds.length,
    skippedCount: merged.skippedNodeIds.length,
    durationMs: elapsed()
  };
}

export async function syncForkArtifactsToParentGraph(
  input: SyncForkArtifactsToParentInput
): Promise<ContextGraphIngestOnlyOutcome | null> {
  const settings = readContextGraphSettings(input.store);
  if (!settings.enabled || !settings.botForkSync || !resolveContextGraphConfig(input.env)) return null;

  let childMessages: SessionMessage[];
  const started = Date.now();
  try {
    childMessages = input.store.foldMessages(input.childSessionId);
  } catch {
    return { applied: false, fallbackReason: 'store_error', durationMs: Date.now() - started };
  }

  const parentSession = safeGetSession(input.store, input.parentSessionId);
  const childSession = safeGetSession(input.store, input.childSessionId);
  const parentGraphId = resolveSyncParentGraphId(input.store, input.parentSessionId, parentSession, childSession);
  const rawForkGraphId = childSession?.metadata?.[CONTEXT_GRAPH_FORK_GRAPH_ID_KEY];
  const viewerScopes = input.viewerScopes
    ?? readExplicitSessionViewerScopes(parentSession)
    ?? readExplicitSessionViewerScopes(childSession);
  if (isNonEmptyString(rawForkGraphId) && rawForkGraphId.trim() !== parentGraphId) {
    const mergedOutcome = await tryMergeForkedChildGraph(
      input, parentGraphId, rawForkGraphId.trim(), childMessages, viewerScopes, started, settings.timeoutMs
    );
    if (mergedOutcome) return mergedOutcome;
  }

  const outcome = await ingestSessionArtifactsOnly({
    sessionId: input.childSessionId,
    graphId: parentGraphId,
    messages: childMessages,
    env: input.env,
    signal: input.signal,
    timeoutMs: settings.timeoutMs
  });
  if (outcome?.applied) {
    markSessionContextGraphSynced(input.store, input.parentSessionId, outcome.graphId);
    emitIngestTrace(input.emitTrace, input.parentSessionId, outcome, {
      phase: 'fork_join',
      childSessionId: input.childSessionId
    });
  }
  return outcome;
}

export async function syncRoomSummaryToContextGraph(
  input: SyncRoomSummaryToContextGraphInput
): Promise<ContextGraphRoomSyncOutcome | null> {
  const settings = readContextGraphSettings(input.store);
  if (!settings.enabled || !settings.botRoomSync || !resolveContextGraphConfig(input.env)) return null;

  const outcome = await ingestRoomSummaryTurn({
    roomId: input.roomId,
    turn: Math.max(1, input.throughSeq),
    summaryMd: input.summaryMd,
    keyDecisions: input.keyDecisions,
    recentExcerpts: input.messages.slice(-8).map((message) => roomMessageExcerpt(message, 240)),
    env: input.env,
    signal: input.signal,
    timeoutMs: settings.timeoutMs
  });
  if (!outcome?.applied || !outcome.graphId) return outcome;

  try {
    const previous = readRoomContextGraphSync(input.store, input.roomId);
    if (previous && previous.throughSeq > input.throughSeq) return outcome;
    input.store.setDaemonControl(ROOM_CONTEXT_GRAPH_SYNC_PREFIX + input.roomId, {
      graphId: outcome.graphId,
      throughSeq: input.throughSeq,
      syncedAt: nowIso()
    });
  } catch {
    // Preserve the upstream ingest outcome if the local sync marker cannot be written.
  }
  return outcome;
}

export async function compileRoomWakeContextGraphBlock(
  input: CompileRoomWakeContextGraphInput
): Promise<string> {
  const settings = readContextGraphSettings(input.store);
  if (!settings.enabled || !settings.botRoomSync) return '';
  const sync = readRoomContextGraphSync(input.store, input.roomId);
  if (!sync) return '';

  const outcome = await compileGraphContext({
    graphId: sync.graphId,
    focusQuery: input.recentMessages.slice(-3).map((message) => roomMessageExcerpt(message, 160)).join('\n'),
    activeScope: 'room',
    maxOutputChars: settings.turnRecallMaxChars,
    timeoutMs: settings.timeoutMs,
    ...(input.viewerScopes !== undefined ? { viewerScopes: input.viewerScopes } : {}),
    ...(input.asOfValidTime !== undefined ? { asOfValidTime: input.asOfValidTime } : {}),
    ...(input.asOfRecordedTime !== undefined ? { asOfRecordedTime: input.asOfRecordedTime } : {}),
    env: input.env,
    signal: input.signal
  });
  return outcome?.applied ? outcome.promptText.trim() : '';
}

function safeGetSession(
  store: Partial<Pick<BotContextGraphStore, 'getSession'>> | undefined,
  sessionId: string | undefined
): SessionRecord | undefined {
  if (!store?.getSession || !isNonEmptyString(sessionId)) return undefined;
  try {
    return store.getSession(sessionId);
  } catch {
    return undefined;
  }
}

function resolveOrchestrationGraphId(
  store: Pick<ContextGraphSettingsStore, 'getDaemonControl'> & Partial<Pick<BotContextGraphStore, 'getSession'>>,
  target: { graphId?: string; roomId?: string; sessionId?: string },
  allowUnsyncedSessionFallback: boolean
): { graphId: string | null; session?: SessionRecord } {
  const session = safeGetSession(store, target.sessionId);
  if (isNonEmptyString(target.graphId)) return { graphId: target.graphId.trim(), session };
  if (isNonEmptyString(target.roomId)) {
    const sync = readRoomContextGraphSync(store, target.roomId);
    if (sync) return { graphId: sync.graphId, session };
    return { graphId: allowUnsyncedSessionFallback ? roomContextGraphId(target.roomId) : null, session };
  }
  if (session) {
    const resolved = resolveSessionTargetGraphId(session, store);
    if (resolved) return { graphId: resolved, session };
    return { graphId: allowUnsyncedSessionFallback ? sessionContextGraphId(session.id) : null, session };
  }
  if (allowUnsyncedSessionFallback && isNonEmptyString(target.sessionId)) {
    return { graphId: sessionContextGraphId(target.sessionId.trim()) };
  }
  return { graphId: null };
}

export async function writeBotContextGraphNode(
  input: WriteBotContextGraphNodeInput
): Promise<ContextGraphAddNodeOutcome | null> {
  const settings = readContextGraphSettings(input.store);
  if (!settings.enabled || !resolveContextGraphConfig(input.env)) return null;

  const { graphId, session } = resolveOrchestrationGraphId(input.store, input, true);
  if (!graphId) return null;

  const authorId = input.authorId !== undefined ? input.authorId : deriveSessionContextGraphAuthorId(session);
  const viewerScopes = input.viewerScopes ?? readExplicitSessionViewerScopes(session);
  const outcome = await addContextGraphNode({
    graphId,
    autoCreate: input.autoCreate ?? true,
    graphName: isNonEmptyString(input.roomId) ? 'ppeng-room' : 'ppeng-session',
    id: input.id,
    kind: input.kind,
    content: input.content,
    summary: input.summary,
    scope: input.scope,
    tier: input.tier,
    salience: input.salience,
    resourceKey: input.resourceKey,
    metadata: input.metadata,
    dependsOn: input.dependsOn,
    conflictsWith: input.conflictsWith,
    authorId,
    authority: input.authority,
    aclScopes: input.aclScopes,
    ...(viewerScopes !== undefined ? { viewerScopes } : {}),
    expectedParentNodeId: input.expectedParentNodeId,
    expectedVersion: input.expectedVersion,
    onConflict: input.onConflict,
    validFrom: input.validFrom,
    validTo: input.validTo,
    evidenceRefs: input.evidenceRefs,
    env: input.env,
    signal: input.signal,
    timeoutMs: settings.timeoutMs
  });
  const ownsSessionGraph = isNonEmptyString(input.sessionId)
    && !isNonEmptyString(input.roomId)
    && !isNonEmptyString(input.graphId);
  if (outcome?.applied && ownsSessionGraph) {
    maybeMarkSynced(input.store, input.sessionId, outcome.graphId);
  }
  if (outcome) {
    emitCgPhaseTrace(input.emitTrace, input.sessionId, {
      phase: 'node_write',
      applied: outcome.applied,
      graphId: outcome.graphId ?? graphId,
      casConflict: outcome.fallbackReason === 'cas_conflict',
      fallbackReason: outcome.fallbackReason,
      durationMs: outcome.durationMs
    });
  }
  return outcome;
}

export async function resolveBotContextGraphConflict(
  input: ResolveBotContextGraphConflictInput
): Promise<ContextGraphResolveConflictOutcome | null> {
  const settings = readContextGraphSettings(input.store);
  if (!settings.enabled || !resolveContextGraphConfig(input.env)) return null;

  const { graphId, session } = resolveOrchestrationGraphId(input.store, input, false);
  if (!graphId) return null;

  const viewerScopes = input.viewerScopes ?? readExplicitSessionViewerScopes(session);
  return resolveContextGraphConflict({
    graphId,
    winnerNodeId: input.winnerNodeId,
    loserNodeId: input.loserNodeId,
    ...(viewerScopes !== undefined ? { viewerScopes } : {}),
    env: input.env,
    signal: input.signal,
    timeoutMs: settings.timeoutMs
  });
}

export async function queryBotContextGraphTimeline(
  input: QueryBotContextGraphTimelineInput
): Promise<ContextGraphTimelineOutcome | null> {
  const settings = readContextGraphSettings(input.store);
  if (!settings.enabled || !resolveContextGraphConfig(input.env)) return null;

  const { graphId, session } = resolveOrchestrationGraphId(input.store, input, false);
  if (!graphId) return null;

  const viewerScopes = input.viewerScopes ?? readExplicitSessionViewerScopes(session);
  return queryContextGraphTimeline({
    graphId,
    resourceKey: input.resourceKey,
    ...(viewerScopes !== undefined ? { viewerScopes } : {}),
    asOfValidTime: input.asOfValidTime,
    asOfRecordedTime: input.asOfRecordedTime,
    env: input.env,
    signal: input.signal,
    timeoutMs: settings.timeoutMs
  });
}

function recordForkedChildMetadata(
  store: Partial<Pick<BotContextGraphStore, 'getSession' | 'updateSession'>>,
  childSessionId: string | undefined,
  parentGraphId: string,
  childGraphId: string,
  viewerScopes: readonly string[] | undefined
): void {
  if (!isNonEmptyString(childSessionId) || !store.getSession || !store.updateSession) return;
  try {
    const child = store.getSession(childSessionId);
    if (!child) return;
    store.updateSession(childSessionId, {
      metadata: {
        ...child.metadata,
        [PARENT_CONTEXT_GRAPH_ID_KEY]: parentGraphId,
        [CONTEXT_GRAPH_FORK_GRAPH_ID_KEY]: childGraphId,
        [CONTEXT_GRAPH_GRAPH_ID_KEY]: childGraphId,
        [CONTEXT_GRAPH_SYNCED_AT_KEY]: nowIso(),
        ...(viewerScopes !== undefined ? { [CONTEXT_GRAPH_VIEWER_SCOPES_KEY]: normalizeContextGraphScopes(viewerScopes) } : {})
      }
    });
  } catch {
    // Best-effort metadata update on forked child session.
  }
}

function maybeMarkSynced(
  store: Partial<Pick<BotContextGraphStore, 'getSession' | 'updateSession'>>,
  sessionId: string | undefined,
  graphId: string
): void {
  if (!isNonEmptyString(sessionId) || !store.getSession || !store.updateSession) return;
  markSessionContextGraphSynced(
    { getSession: store.getSession.bind(store), updateSession: store.updateSession.bind(store) },
    sessionId,
    graphId
  );
}

function resolveForkSourceGraphId(
  explicit: string | undefined,
  child: SessionRecord | undefined
): string | null {
  if (isNonEmptyString(explicit)) return explicit.trim();
  const forkId = child?.metadata?.[CONTEXT_GRAPH_FORK_GRAPH_ID_KEY];
  if (isNonEmptyString(forkId)) return forkId.trim();
  const graphId = child?.metadata?.[CONTEXT_GRAPH_GRAPH_ID_KEY];
  return isNonEmptyString(graphId) ? graphId.trim() : null;
}

function resolveMergeTargetGraphId(
  input: MergeBotForkContextGraphInput,
  parent: SessionRecord | undefined
): string | null {
  if (isNonEmptyString(input.targetGraphId)) return input.targetGraphId.trim();
  const resolved = resolveSessionTargetGraphId(parent, input.store);
  if (resolved) return resolved;
  return isNonEmptyString(input.parentSessionId) ? sessionContextGraphId(input.parentSessionId.trim()) : null;
}

export async function forkBotContextGraph(
  input: ForkBotContextGraphInput
): Promise<ContextGraphForkOutcome | null> {
  const settings = readContextGraphSettings(input.store);
  if (!settings.enabled || !settings.botForkSync || !resolveContextGraphConfig(input.env)) return null;

  const parent = input.parentSession ?? safeGetSession(input.store, input.parentSessionId);
  const parentGraphId = isNonEmptyString(input.parentGraphId)
    ? input.parentGraphId.trim()
    : resolveSessionTargetGraphId(parent, input.store);
  if (!parentGraphId) return null;

  const viewerScopes = input.viewerScopes ?? readExplicitSessionViewerScopes(parent);
  const childGraphId = isNonEmptyString(input.childGraphId)
    ? input.childGraphId.trim()
    : isNonEmptyString(input.childSessionId)
      ? sessionContextGraphId(input.childSessionId.trim())
      : undefined;

  const outcome = await forkContextGraph({
    parentGraphId,
    childGraphId,
    name: input.name,
    description: input.description,
    scope: input.scope,
    ...(viewerScopes !== undefined ? { viewerScopes } : {}),
    env: input.env,
    signal: input.signal,
    timeoutMs: settings.timeoutMs
  });
  if (outcome?.applied) {
    recordForkedChildMetadata(input.store, input.childSessionId, parentGraphId, outcome.childGraphId, viewerScopes);
  }
  if (outcome) {
    emitCgPhaseTrace(input.emitTrace, parent?.id ?? input.parentSessionId, {
      phase: 'fork_create',
      applied: outcome.applied,
      parentGraphId,
      childSessionId: input.childSessionId,
      childGraphId: outcome.childGraphId,
      copiedCount: outcome.copiedNodeIds?.length,
      fallbackReason: outcome.fallbackReason,
      durationMs: outcome.durationMs
    });
  }
  return outcome;
}

export async function mergeBotForkContextGraph(
  input: MergeBotForkContextGraphInput
): Promise<ContextGraphMergeOutcome | null> {
  const settings = readContextGraphSettings(input.store);
  if (!settings.enabled || !settings.botForkSync || !resolveContextGraphConfig(input.env)) return null;

  const parent = safeGetSession(input.store, input.parentSessionId);
  const child = safeGetSession(input.store, input.childSessionId);
  const targetGraphId = resolveMergeTargetGraphId(input, parent);
  const sourceGraphId = resolveForkSourceGraphId(input.sourceGraphId, child);
  if (!targetGraphId || !sourceGraphId || targetGraphId === sourceGraphId) return null;

  const viewerScopes = input.viewerScopes
    ?? readExplicitSessionViewerScopes(parent)
    ?? readExplicitSessionViewerScopes(child);
  const outcome = await mergeContextGraph({
    targetGraphId,
    sourceGraphId,
    ...(viewerScopes !== undefined ? { viewerScopes } : {}),
    env: input.env,
    signal: input.signal,
    timeoutMs: settings.timeoutMs
  });
  if (outcome?.applied) maybeMarkSynced(input.store, input.parentSessionId, targetGraphId);
  if (outcome) {
    emitCgPhaseTrace(input.emitTrace, input.parentSessionId, {
      phase: 'fork_merge',
      applied: outcome.applied,
      targetGraphId,
      sourceGraphId,
      childSessionId: input.childSessionId,
      mergedCount: outcome.mergedNodeIds?.length,
      skippedCount: outcome.skippedNodeIds?.length,
      conflictCount: outcome.conflicts?.length,
      fallbackReason: outcome.fallbackReason,
      durationMs: outcome.durationMs
    });
  }
  return outcome;
}

export async function exportBotKnowledgeBundle(
  input: ExportBotKnowledgeBundleInput
): Promise<ContextGraphKnowledgeBundleOutcome | null> {
  const settings = readContextGraphSettings(input.store);
  if (!settings.enabled || !resolveContextGraphConfig(input.env)) return null;

  const { graphId, session } = resolveOrchestrationGraphId(input.store, input, false);
  if (!graphId) return null;

  const viewerScopes = input.viewerScopes ?? readExplicitSessionViewerScopes(session);
  return exportContextGraphKnowledgeBundle({
    graphId,
    ...(viewerScopes !== undefined ? { viewerScopes } : {}),
    kinds: input.kinds,
    minAuthority: input.minAuthority,
    env: input.env,
    signal: input.signal,
    timeoutMs: settings.timeoutMs
  });
}

function roomMessageExcerpt(message: { seq: number; senderName: string; text: string }, maxChars: number): string {
  return `[#${message.seq} ${message.senderName}]: ${message.text.slice(0, maxChars)}`;
}
