/**
 * Bot-mode Context Graph orchestration facade (Wave 0 frozen contract).
 * All entry points are strictly fail-open, respect persisted `context_graph_settings`,
 * and incur zero HTTP overhead when Context Graph is unconfigured, disabled, or cold.
 */

import type { SessionMessage, SessionRecord } from '../types.js';
import type { ContextGraphIngestOnlyOutcome } from './context-graph-client.js';
import type { ContextGraphSettingsStore } from './context-graph-settings.js';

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

export function isBotContextGraphSession(_session: Pick<SessionRecord, 'mode' | 'metadata'> | undefined): boolean {
  return false;
}

export function isSessionContextGraphSynced(_session: Pick<SessionRecord, 'metadata'> | undefined): boolean {
  return false;
}

export function markSessionContextGraphSynced(
  _store: Pick<BotContextGraphStore, 'getSession' | 'updateSession'>,
  _sessionId: string,
  _graphId?: string
): void {
  // Implemented by Shard 1
}

export function resolveSessionTargetGraphId(
  _session: Pick<SessionRecord, 'id' | 'metadata'> | undefined,
  _store?: Pick<ContextGraphSettingsStore, 'getDaemonControl'>
): string | null {
  return null;
}

export function readRoomContextGraphSync(
  _store: Pick<ContextGraphSettingsStore, 'getDaemonControl'> | undefined,
  _roomId: string
): ContextGraphRoomSyncRecord | null {
  return null;
}

export async function ingestBotPrunedToolResults(
  _input: IngestBotPrunedToolResultsInput
): Promise<ContextGraphIngestOnlyOutcome | null> {
  return null;
}

export async function compileBotTurnContextGraphBlock(
  _input: CompileBotTurnContextGraphInput
): Promise<string> {
  return '';
}

export function inheritForkContextGraphMetadata(
  _store: Pick<ContextGraphSettingsStore, 'getDaemonControl'> | undefined,
  _parent: Pick<SessionRecord, 'id' | 'metadata'>,
  _env?: NodeJS.ProcessEnv | Record<string, string | undefined>
): Record<string, unknown> {
  return {};
}

export async function syncForkArtifactsToParentGraph(
  _input: SyncForkArtifactsToParentInput
): Promise<ContextGraphIngestOnlyOutcome | null> {
  return null;
}

export async function syncRoomSummaryToContextGraph(
  _input: SyncRoomSummaryToContextGraphInput
): Promise<ContextGraphRoomSyncOutcome | null> {
  return null;
}

export async function compileRoomWakeContextGraphBlock(
  _input: CompileRoomWakeContextGraphInput
): Promise<string> {
  return '';
}
