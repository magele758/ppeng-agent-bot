/**
 * Bot-mode Context Graph orchestration facade (Wave 0 frozen contract).
 * All entry points are strictly fail-open, respect persisted `context_graph_settings`,
 * and incur zero HTTP overhead when Context Graph is unconfigured, disabled, or cold.
 */

import { nowIso } from '../id.js';
import type { SessionMessage, SessionRecord, ToolResultPart } from '../types.js';
import {
  CONTEXT_GRAPH_ARTIFACT_HEADING,
  attachContextGraphArtifactBlock,
  compileGraphContext,
  ingestRoomSummaryTurn,
  ingestSessionArtifactsOnly,
  resolveContextGraphConfig,
  roomContextGraphId,
  sessionContextGraphId,
  type ContextGraphIngestOnlyOutcome
} from './context-graph-client.js';
import { readContextGraphSettings, type ContextGraphSettingsStore } from './context-graph-settings.js';

export const CONTEXT_GRAPH_SYNCED_AT_KEY = 'contextGraphSyncedAt';
export const CONTEXT_GRAPH_GRAPH_ID_KEY = 'contextGraphGraphId';
export const PARENT_CONTEXT_GRAPH_ID_KEY = 'parentContextGraphId';
export const ROOM_CONTEXT_GRAPH_SYNC_PREFIX = 'room.context-graph:';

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
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
}

export interface SyncForkArtifactsToParentInput {
  store: BotContextGraphStore;
  parentSessionId: string;
  childSessionId: string;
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

export async function compileBotTurnContextGraphBlock(
  input: CompileBotTurnContextGraphInput
): Promise<string> {
  const settings = readContextGraphSettings(input.store);
  if (!settings.enabled || !settings.botTurnRecall || !isBotContextGraphSession(input.session)) return '';
  const graphId = resolveSessionTargetGraphId(input.session, input.store);
  if (!graphId) return '';

  const outcome = await compileGraphContext({
    graphId,
    focusQuery: input.query,
    maxOutputChars: settings.turnRecallMaxChars,
    timeoutMs: settings.timeoutMs,
    env: input.env,
    signal: input.signal
  });
  const promptText = outcome?.applied ? outcome.promptText.trim() : '';
  if (!promptText) return '';
  const block = attachContextGraphArtifactBlock('', promptText);
  if (!block) return '';

  const summary = input.session.summary;
  if (summary?.includes(CONTEXT_GRAPH_ARTIFACT_HEADING)) {
    const formattedContent = block.slice(CONTEXT_GRAPH_ARTIFACT_HEADING.length).trim();
    if (summary.includes(promptText) || summary.includes(formattedContent)) return '';
  }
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
  return graphId ? { [PARENT_CONTEXT_GRAPH_ID_KEY]: graphId } : {};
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
  const outcome = await ingestSessionArtifactsOnly({
    sessionId: input.childSessionId,
    graphId: sessionContextGraphId(input.parentSessionId),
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
    env: input.env,
    signal: input.signal
  });
  return outcome?.applied ? outcome.promptText.trim() : '';
}

function roomMessageExcerpt(message: { seq: number; senderName: string; text: string }, maxChars: number): string {
  return `[#${message.seq} ${message.senderName}]: ${message.text.slice(0, maxChars)}`;
}
