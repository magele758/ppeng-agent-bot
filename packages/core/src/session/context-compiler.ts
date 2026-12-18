import { sharedMemoryVisible, hasRevokedSharedContext } from '../bots/shared-context-isolation.js';
import { principalFromSession } from '../bots/bot-identity.js';
import type { SqliteStateStore } from '../storage.js';
/**
 * Product recall / SQLite memory I/O around A's compile + format.
 */

import {
  compileContextPack,
  formatCompiledContextPack,
  isToolMediaObservationMessage
} from '@ppeng/agent-loop';
import type { CompiledContextPack, RecallSources } from '@ppeng/agent-loop';
import {
  MEMORY_CONTEXT_APPENDIX_PREFIX,
  isMemoryContextAppendixText
} from '../memory/memory-gate.js';
import { resolveBotMemoryAgentId, resolveSubagentMemoryAccess } from '../memory/bot-memory-scope.js';
import {
  formatTouchedForPrivateChat,
  privateFactsVisibleInRoomTurn,
  queryTouchedForPrivateChat
} from '../rooms/touched-memory.js';
import { memoryBackendFromEnv, sessionScopeToAgent } from '../memory/memory-backend.js';
import {
  isJournalLineSuppressed,
  recallProgressive,
  recallProgressiveAsync,
  suppressedFactKeysForScope,
  type RecallContext,
  type RecallDiagnostic
} from '../memory/memory-recall.js';
import { resolveMemorySettings } from '../memory/memory-settings.js';
import { projectionSlotsRefused } from '../memory/memory-projection.js';
import { renderWikiIndex, resolveWikiRoot } from '../memory/memory-wiki.js';
import { decodePtcStoredValue, encodePersistedPtcValue, isPtcAppendixEligible } from '../memory/ptc-meta.js';
import type { AgentMemoryStore } from '../memory/store.js';
import type { AgentMemory } from '../memory/types.js';
import type { SessionMessage, SessionRecord } from '../types.js';
import { applyJevMemorySelect } from '../jev/apply.js';
import { workingLogPath } from './working-log.js';
import { runProfileFromSession } from '../runtime/run-profile.js';

export {
  compileContextPack,
  formatCompiledContextPack,
  MEMORY_CONTEXT_APPENDIX_PREFIX
};
export type { CompiledContextPack, RecallSources };

export const STRICT_MEMORY_STEERING_NUDGE =
  'Strict memory check: before answering, query `memory_search` / `history_search` for relevant prior context and verify any unconfirmed hypotheses against tool or transcript evidence.';

export function lastUserQueryFromMessages(messages: SessionMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== 'user' || isToolMediaObservationMessage(m)) continue;
    const texts = m.parts
      .filter((p): p is Extract<(typeof m.parts)[number], { type: 'text' }> => p.type === 'text')
      .map((p) => p.text.trim())
      .filter(Boolean)
      .filter((t) => !isMemoryContextAppendixText(t));
    if (texts.length > 0) return texts[texts.length - 1]!;
  }
  return '';
}

export interface CompileTurnAppendixInput {
  session: SessionRecord;
  query: string;
  store?: {
    agentMemory?(): AgentMemoryStore;
    setDaemonControl?(key: string, value: unknown): void;
    getDaemonControl?(key: string): unknown;
    listSessionMemory?(sessionId: string): Array<{
      id?: string;
      scope: string;
      key: string;
      value: string;
      metadata?: Record<string, unknown>;
      importance?: number;
      source?: string;
      updatedAt?: string;
    }>;
    getBot?(id: string): { id?: string; agentId: string } | undefined;
    listBots?(opts?: { includeHidden?: boolean }): Array<{ id: string; agentId: string }>;
    getSession?(id: string): SessionRecord | undefined;
    updateSession?(id: string, patch: Partial<SessionRecord>): SessionRecord;
  };
  stateDir?: string;
  sources?: RecallSources;
  /** Optional pre-rendered compact Wiki index forwarded when compilerMode === 'index'. */
  wikiIndex?: string;
  embedQuery?: (text: string) => Promise<number[] | null>;
  onDiagnostic?: (diagnostic: RecallDiagnostic) => void;
}

function packFromSources(sources: RecallSources, query: string): CompiledContextPack {
  return compileContextPack(sources, query);
}

async function maybeFilterPackByJev(
  store: CompileTurnAppendixInput['store'],
  query: string,
  pack: CompiledContextPack
): Promise<CompiledContextPack> {
  if (!store || pack.sections.length < 2) return pack;
  const kept = await applyJevMemorySelect(
    store,
    query,
    pack.sections.map((s) => ({ id: s.id, text: s.text }))
  );
  if (!kept) return pack;
  const keep = new Set(kept);
  const sections = pack.sections.filter((s) => keep.has(s.id));
  if (sections.length === 0) return pack;
  const combined = sections.map((s) => s.text).filter(Boolean).join('\n\n');
  return {
    ...pack,
    sections,
    combined,
    combinedChars: combined.length
  };
}

/** session_memory rows shaped as recall rows, for the legacy `session` backend. */
function legacySessionRows(
  store: CompileTurnAppendixInput['store'],
  sessionId: string
): AgentMemory[] | undefined {
  if (memoryBackendFromEnv() !== 'session' || !store?.listSessionMemory) return undefined;
  const now = new Date().toISOString();
  const rows: AgentMemory[] = [];
  for (const entry of store.listSessionMemory(sessionId)) {
    if (!sharedMemoryVisible(store, entry, sessionId)) continue;
    if (entry.scope !== 'scratch' && entry.scope !== 'long') continue;
    const meta = entry.metadata ?? {};
    rows.push({
      id: entry.id ?? `legacy:${entry.scope}:${entry.key}`,
      scope: sessionScopeToAgent(entry.scope),
      namespace: typeof meta.namespace === 'string' ? meta.namespace : 'default',
      key: entry.key,
      value: encodePersistedPtcValue(entry.value, meta),
      sessionId,
      importance: entry.importance ?? 0.5,
      source: typeof meta.source === 'string' ? meta.source : entry.source,
      confidence: 'medium',
      accessCount: 0,
      createdAt: entry.updatedAt ?? now,
      updatedAt: entry.updatedAt ?? now
    });
  }
  return rows;
}

function legacyRowsForSession(
  store: CompileTurnAppendixInput['store'],
  sessionIds: string[]
): AgentMemory[] | undefined {
  const rows: AgentMemory[] = [];
  let found = false;
  for (const sessionId of sessionIds) {
    const part = legacySessionRows(store, sessionId);
    if (!part) continue;
    found = true;
    rows.push(...part);
  }
  return found ? rows : undefined;
}

function trimmedId(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

function recallIdentity(
  session: SessionRecord,
  store: CompileTurnAppendixInput['store'],
  botAgentId?: string
): Pick<RecallContext, 'userId' | 'tenantId'> {
  if (session.mode === 'subagent' && !botAgentId) return {};

  const metaUserId = trimmedId(session.metadata?.userId);
  const metaTenantId = trimmedId(session.metadata?.tenantId);
  const defaultTenantId = process.env.RAW_AGENT_DEFAULT_TENANT_ID?.trim() || undefined;
  const principal = botAgentId && store?.getDaemonControl && store.setDaemonControl
    ? principalFromSession(store as SqliteStateStore, session)
    : undefined;
  if (botAgentId) return { userId: principal?.userId ?? metaUserId, tenantId: metaTenantId ?? defaultTenantId };

  return {
    userId: metaUserId ?? (process.env.RAW_AGENT_DEFAULT_USER_ID?.trim() || undefined),
    tenantId: metaTenantId ?? defaultTenantId
  };
}

export function workingLogAppendixOptions(
  store: CompileTurnAppendixInput['store'],
  session: SessionRecord
): { exclude?: boolean; filterLine?: (line: string) => boolean } {
  if (hasRevokedSharedContext(store ?? {}, session.id)) return { exclude: true };
  if (projectionSlotsRefused(session.metadata).workingLog) return { exclude: true };
  const am = store && typeof store.agentMemory === 'function' ? store.agentMemory() : undefined;
  if (!am) return {};
  const botAgentId = resolveBotMemoryAgentId(session, store);
  const id = recallIdentity(session, store, botAgentId);
  const keys = suppressedFactKeysForScope(am, { ...id, agentId: botAgentId });
  if (keys.size === 0) return {};
  return { filterLine: (line) => !isJournalLineSuppressed(line, keys) };
}

function resolveAutoWikiIndex(
  input: CompileTurnAppendixInput,
  settings: ReturnType<typeof resolveMemorySettings>,
  identity: Pick<RecallContext, 'userId' | 'tenantId'>,
  botAgentId?: string
): string | undefined {
  if (input.wikiIndex !== undefined) return input.wikiIndex;
  if (settings.compilerMode !== 'index' || settings.wikiEnabled === false) return undefined;
  if (hasRevokedSharedContext(input.store ?? {}, input.session.id)) return undefined;
  if (!input.stateDir && !settings.wikiDir) return undefined;
  try {
    const wikiRoot = resolveWikiRoot({
      stateDir: input.stateDir,
      wikiDir: settings.wikiDir,
      scope: { userId: identity.userId, tenantId: identity.tenantId, agentId: botAgentId }
    });
    return renderWikiIndex(wikiRoot, 900) || undefined;
  } catch {
    return undefined;
  }
}

function recallInput(input: CompileTurnAppendixInput): RecallContext | RecallSources | null {
  if (runProfileFromSession(input.session).persistentMemory === 'off') return null;
  const settings = resolveMemorySettings(input.store);
  if (!settings.compilerEnabled) return null;

  if (input.sources) return input.sources;

  const am = input.store && typeof input.store.agentMemory === 'function' ? input.store.agentMemory() : undefined;
  if (!am) {
    const listed = (input.store?.listSessionMemory?.(input.session.id) ?? []).filter((m) => {
      if (!sharedMemoryVisible(input.store ?? {}, m, input.session.id)) return false;
      if (m.metadata?.source === 'dyn-tool' || m.metadata?.namespace === 'dyn-tools') {
        return m.metadata?.pin === true;
      }
      return isPtcAppendixEligible(m);
    });
    const working =
      listed.length === 0
        ? ''
        : [
            '## 相关工作记忆',
            '',
            ...listed
              .slice(0, 20)
              .map((m) => `- ${m.key}: ${decodePtcStoredValue(String(m.value ?? '')).value}`)
          ].join('\n');
    return { userProfile: '', core: '', working, workingFile: '' };
  }

  const botAgentId = resolveBotMemoryAgentId(input.session, input.store);
  const parentSessionId = resolveSubagentMemoryAccess(input.session, input.store)?.parentSessionId;
  const sessionIds = parentSessionId ? [input.session.id, parentSessionId] : [input.session.id];
  const identity = recallIdentity(input.session, input.store, botAgentId);
  const refused = projectionSlotsRefused(input.session.metadata);
  const shareRevoked = hasRevokedSharedContext(input.store ?? {}, input.session.id);
  return {
    // Filter the raw persisted rows before recall ranking, excerpts or embeddings
    // can reuse facts derived from a group whose access has since been revoked.
    store: new Proxy(am, {
      get(target, property) {
        if (property === 'search') return (filter: Parameters<AgentMemoryStore['search']>[0]) =>
          target.search(filter).filter(row => sharedMemoryVisible(input.store ?? {}, row,
            filter.scope?.startsWith('session.') ? filter.sessionId : undefined));
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    }),
    query: input.query,
    ...identity,
    sessionId: input.session.id,
    sessionRows: legacyRowsForSession(input.store, sessionIds),
    alsoSessionIds: parentSessionId ? [parentSessionId] : undefined,
    agentId: botAgentId,
    workingLogPath: input.stateDir && !shareRevoked && !refused.workingLog
      ? workingLogPath(input.stateDir, input.session.id) : undefined,
    stateDir: input.stateDir && !shareRevoked && !refused.workingFile
      ? input.stateDir : undefined,
    embeddings: (id) => am.getEmbedding(id),
    compilerMode: settings.compilerMode,
    wikiIndex: resolveAutoWikiIndex(input, settings, identity, botAgentId)
  };
}

function buildSources(input: CompileTurnAppendixInput): RecallSources | null {
  const source = recallInput(input);
  return source && 'store' in source ? recallProgressive(source) : source;
}

function roomIdOf(session: CompileTurnAppendixInput['session']): string {
  const roomId = session.metadata?.roomId;
  return typeof roomId === 'string' ? roomId.trim() : '';
}

function botIdOf(session: CompileTurnAppendixInput['session']): string {
  const botId = session.metadata?.botId;
  return typeof botId === 'string' ? botId.trim() : '';
}

function touchDatabase(store: CompileTurnAppendixInput['store']): Parameters<typeof queryTouchedForPrivateChat>[0] | undefined {
  const db = (store as { db?: { exec?: unknown; prepare?: unknown } } | undefined)?.db;
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') return undefined;
  return db as Parameters<typeof queryTouchedForPrivateChat>[0];
}

function isRoomMemoryTurn(input: CompileTurnAppendixInput): boolean {
  if (roomIdOf(input.session)) return true;
  const namespaced = resolveBotMemoryAgentId(input.session, input.store);
  return typeof namespaced === 'string' && namespaced.startsWith('room:');
}

/** Fact text only. The private transcript stays out of the room turn. */
function roomPrivateFactAppendix(input: CompileTurnAppendixInput): string {
  const memory = input.store?.agentMemory?.();
  if (!memory || !isRoomMemoryTurn(input)) return '';
  const facts = privateFactsVisibleInRoomTurn(memory, input.session, input.store);
  if (!facts.length) return '';
  return ['Private facts this bot remembers. Not a copy of the private transcript.', ...facts.map(fact => `- ${fact}`)].join('\n');
}

/** Private chats only. A room turn already received its own push. */
function touchedPrivateChatAppendix(input: CompileTurnAppendixInput): string {
  if (roomIdOf(input.session) || isRoomMemoryTurn(input)) return '';
  const botId = botIdOf(input.session);
  const db = touchDatabase(input.store);
  if (!botId || !db) return '';
  return formatTouchedForPrivateChat(queryTouchedForPrivateChat(db, { botId }), input.query);
}

function turnMemoryExtras(input: CompileTurnAppendixInput): string {
  try {
    if (input.session.mode === 'subagent' && !resolveSubagentMemoryAccess(input.session, input.store)) return '';
    return [roomPrivateFactAppendix(input), touchedPrivateChatAppendix(input)].filter(Boolean).join('\n\n');
  } catch {
    return '';
  }
}

function shouldAppendStrictSteeringNudge(input: CompileTurnAppendixInput): boolean {
  try {
    if (runProfileFromSession(input.session).persistentMemory === 'off') return false;
    if (input.session.mode === 'subagent' && !resolveSubagentMemoryAccess(input.session, input.store)) return false;
    const settings = resolveMemorySettings(input.store);
    return settings.compilerEnabled && settings.steeringMode === 'strict';
  } catch {
    return false;
  }
}

function appendStrictSteeringNudge(appendix: string, input: CompileTurnAppendixInput): string {
  if (!shouldAppendStrictSteeringNudge(input)) return appendix;
  if (!appendix) return `${MEMORY_CONTEXT_APPENDIX_PREFIX}\n${STRICT_MEMORY_STEERING_NUDGE}`;
  return `${appendix}\n\n${STRICT_MEMORY_STEERING_NUDGE}`;
}

function joinAppendix(base: string, extra: string): string {
  if (!extra) return base;
  if (!base) return extra;
  return `${base}\n\n${extra}`;
}

export function compileTurnAppendix(input: CompileTurnAppendixInput): string {
  let base = '';
  try {
    const sources = buildSources(input);
    base = !sources ? '' : formatCompiledContextPack(packFromSources(sources, input.query));
  } catch {
    base = '';
  }
  const steered = appendStrictSteeringNudge(base, input);
  return joinAppendix(steered, turnMemoryExtras(input));
}

/** Shared real-turn and preview pipeline: identity, settings, embeddings, logs and Jev. */
export async function previewContextPackAsync(input: CompileTurnAppendixInput): Promise<CompiledContextPack & { diagnostics: RecallDiagnostic[] }> {
  const diagnostics: RecallDiagnostic[] = [];
  const onDiagnostic = (diagnostic: RecallDiagnostic) => {
    diagnostics.push(diagnostic);
    try { input.onDiagnostic?.(diagnostic); } catch { /* observers cannot interrupt recall */ }
  };
  let pack = compileContextPack({ userProfile: '', core: '', working: '', workingFile: '' }, input.query);
  try {
    const source = recallInput(input);
    if (source) {
      const sources = 'store' in source
        ? await recallProgressiveAsync({ ...source, settings: resolveMemorySettings(input.store), embedQuery: input.embedQuery, onDiagnostic })
        : source;
      pack = await maybeFilterPackByJev(input.store, input.query, packFromSources(sources, input.query));
    }
  } catch {
    onDiagnostic({ code: 'recall_unavailable', mode: 'empty', reason: 'Memory recall unavailable; continuing without a memory appendix.' });
  }
  return { ...pack, diagnostics };
}

export async function compileTurnAppendixAsync(input: CompileTurnAppendixInput): Promise<string> {
  const pack = await previewContextPackAsync(input);
  // Store only bounded, sanitized diagnostics; never persist upstream errors or credentials.
  const current = input.store?.getSession?.(input.session.id)?.metadata ?? input.session.metadata;
  if (pack.diagnostics.length || current.memoryRecallDiagnostics) {
    const metadata = { ...current, memoryRecallDiagnostics: pack.diagnostics };
    input.session.metadata = metadata;
    if (JSON.stringify(current.memoryRecallDiagnostics) !== JSON.stringify(pack.diagnostics)) {
      try { input.store?.updateSession?.(input.session.id, { metadata }); } catch { /* best-effort observation */ }
    }
  }
  const steered = appendStrictSteeringNudge(formatCompiledContextPack(pack), input);
  return joinAppendix(steered, turnMemoryExtras(input));
}

/** Legacy synchronous API uses the same identity/settings inputs, without network retrieval. */
export function previewContextPack(input: CompileTurnAppendixInput): CompiledContextPack {
  return compileContextPack(buildSources(input) ?? { userProfile: '', core: '', working: '', workingFile: '' }, input.query);
}
