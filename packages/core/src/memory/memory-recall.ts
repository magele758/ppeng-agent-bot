/**
 * Progressive four-slot recall — Memory is a *source*, not the compiler.
 * Slots: userProfile → core → working → workingFile.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  filterSuppressedJournalText,
  isJournalLineSuppressed,
  suppressedFactKeysForScope,
  suppressionFactKey
} from './deletion-suppression.js';
import { DREAM_SCOPE_MARKER_RE, dreamRunKey, memoryJournalDirectory } from './memory-dreamer.js';
import { fetchMemoryQueryEmbedding, memoryEmbeddingRequested } from './memory-embedding.js';
import { hybridRankIds, rankByCosine } from './memory-hybrid.js';
import { formatCoreRecallSection } from './memory-gate.js';
import { defaultMemorySettings, type MemorySettings } from './memory-settings.js';
import { lexicalOverlapScore } from './memory-semantic-merge.js';
import type { AgentMemoryStore } from './store.js';
import type { AgentMemory, MemoryFilter, UserProfile } from './types.js';
import { decodePtcStoredValue, isPtcAppendixEligible } from './ptc-meta.js';
import { readWorkingLogTail } from '../session/working-log.js';

export const CORE_RECALL_MAX = 1500;
export const WORKING_RECALL_MAX = 2000;
export const WORKING_FILE_RECALL_MAX = 2600;
export const USER_PROFILE_RECALL_MAX = 800;
const SEMANTIC_CATEGORIES = new Set(['fact', 'preference', 'entity', 'concept']);

export interface RecallSources {
  userProfile: string;
  core: string;
  working: string;
  workingFile: string;
}

export interface RecallDiagnostic {
  code: 'embedding_unavailable' | 'stored_embeddings_unavailable' | 'recall_unavailable';
  mode: 'lexical' | 'empty';
  reason: string;
}

export interface RecallContext {
  store: AgentMemoryStore;
  query: string;
  userId?: string;
  tenantId?: string;
  sessionId?: string;
  /**
   * Set when the current session is a bot. Recall then uses only this agent's
   * user.memory plus the current session's scratch/long. Omit for ordinary chats
   * (shared user.memory, agent_id IS NULL).
   */
  agentId?: string;
  /**
   * Replaces the agent_memory scratch/long lookup for this session. Set when session
   * memory lives in the legacy session_memory table (RAW_AGENT_MEMORY_BACKEND=session).
   */
  sessionRows?: AgentMemory[];
  /** Parent session scratch/long a bot sub-agent may reuse alongside its own. */
  alsoSessionIds?: string[];
  workingLogPath?: string;
  stateDir?: string;
  /** Query vector; omit → lexical / FTS only. */
  queryEmbedding?: number[] | null;
  /** Stored item vectors (SQLite JSON). Function or map. */
  embeddings?: Map<string, number[]> | ((id: string) => number[] | null);
}

function recencyScore(updatedAt: string, now = Date.now()): number {
  const t = Date.parse(updatedAt);
  if (!Number.isFinite(t)) return 0.3;
  const hours = Math.max(0, (now - t) / 3_600_000);
  return Math.exp(-hours / 72);
}

function scoreItem(item: AgentMemory, query: string): number {
  const rel = query.trim() ? lexicalRecallScore(item, query) : 0.2;
  const rec = recencyScore(item.updatedAt);
  return 0.45 * rel + 0.25 * rec + 0.3 * (item.importance ?? 0.5);
}

function lexicalRecallScore(row: AgentMemory, query: string): number {
  return lexicalOverlapScore(`${row.key} ${row.value}`, query);
}

function embeddingOf(ctx: Pick<RecallContext, 'embeddings'>, id: string): number[] | null {
  if (!ctx.embeddings) return null;
  if (typeof ctx.embeddings === 'function') return ctx.embeddings(id);
  return ctx.embeddings.get(id) ?? null;
}

/** Lexical order + optional cosine list, fused with RRF. No semantic → lexical. */
export function hybridOrderMemories(
  items: AgentMemory[],
  query: string,
  ctx: Pick<RecallContext, 'queryEmbedding' | 'embeddings'>
): AgentMemory[] {
  if (items.length === 0) return [];
  const byId = new Map(items.map((item) => [item.id, item]));
  const lexicalIds = [...items]
    .sort((a, b) => scoreItem(b, query) - scoreItem(a, query) || a.id.localeCompare(b.id))
    .map((item) => item.id);

  const queryEmb = ctx.queryEmbedding;
  const semanticIds =
    queryEmb && queryEmb.length > 0
      ? rankByCosine(
          queryEmb,
          items
            .map((item) => ({ id: item.id, embedding: embeddingOf(ctx, item.id) }))
            .filter((row): row is { id: string; embedding: number[] } => row.embedding != null)
        )
      : [];

  return hybridRankIds({ lexicalIds, semanticIds })
    .map((id) => byId.get(id))
    .filter((item): item is AgentMemory => item != null);
}

export function renderUserProfile(profile: UserProfile | null | undefined): string {
  if (!profile) return '';
  const lines: string[] = [];
  if (profile.displayName?.trim()) lines.push(`- 称呼：${profile.displayName.trim()}`);
  if (profile.bio?.trim()) lines.push(`- 简介：${profile.bio.trim()}`);
  for (const f of profile.facts) {
    if (f.trim()) lines.push(`- ${f.trim()}`);
  }
  for (const p of profile.preferences) {
    if (p.trim()) lines.push(`- 偏好：${p.trim()}`);
  }
  if (lines.length === 0) return '';
  const body = ['## 用户画像', '', ...lines].join('\n');
  return body.length > USER_PROFILE_RECALL_MAX ? `${body.slice(0, USER_PROFILE_RECALL_MAX)}\n...[画像已截断]` : body;
}

function categoryOf(item: AgentMemory): string {
  const head = item.key.split(':')[0];
  if (head && SEMANTIC_CATEGORIES.has(head)) return head;
  if (SEMANTIC_CATEGORIES.has(item.namespace)) return item.namespace;
  return 'fact';
}

function userRecallRows(ctx: RecallContext, query: string, botAgentId?: string): AgentMemory[] {
  if (!ctx.userId) return [];
  const userMemoryAgent = botAgentId ? { agentId: botAgentId } : { agentUnscoped: true };
  const filter: MemoryFilter = {
    scope: 'user.memory',
    userId: ctx.userId,
    tenantId: ctx.tenantId,
    tenantOrGlobal: true,
    limit: 24,
    ...userMemoryAgent
  };
  const matches = query ? ctx.store.search({ ...filter, query }) : [];
  const important = ctx.store.search({ ...filter, orderBy: 'importance' });
  // Keep durable facts and recent episodes in the candidate pool even when a
  // single kind of user memory fills the general importance ranking.
  const semantic = ctx.store.search({ ...filter, namespace: 'semantic', orderBy: 'importance' });
  const episodic = ctx.store.search({ ...filter, namespace: 'episodic', limit: 20 });
  // Legacy user-wide memories have no tenant. A concrete foreign tenant never
  // participates, including when the current session has no tenant metadata.
  const allowedTenant = (memory: AgentMemory) => !memory.tenantId || memory.tenantId === ctx.tenantId;
  const allowedOwner = (memory: AgentMemory) => memory.userId === ctx.userId && (memory.agentId || undefined) === botAgentId;
  return [...new Map([...matches, ...important, ...semantic, ...episodic]
    .filter(allowedTenant)
    .filter(allowedOwner)
    .map((row) => [row.id, row])).values()];
}

function isSemanticRecallRow(row: AgentMemory): boolean {
  return row.namespace === 'semantic' || SEMANTIC_CATEGORIES.has(row.namespace);
}

function isEpisodicRecallRow(row: AgentMemory): boolean {
  return row.namespace === 'episodic' || row.source === 'curator' || row.source === 'dream';
}

function sessionRecallRows(ctx: RecallContext): AgentMemory[] {
  if (ctx.sessionRows) return ctx.sessionRows;
  if (!ctx.sessionId) return [];
  const sessionIds = new Set([ctx.sessionId, ...(ctx.alsoSessionIds ?? [])]);
  return [...sessionIds].flatMap((sessionId) => [
    ...ctx.store.search({ sessionId, scope: 'session.scratch', limit: 40 }),
    ...ctx.store.search({ sessionId, scope: 'session.long', limit: 40 })
  ]);
}

function isWorkingRecallEligible(row: AgentMemory): boolean {
  if (row.namespace !== 'dyn-tools' && row.source !== 'dyn-tool') return isPtcAppendixEligible(row);
  try {
    const parsed = JSON.parse(row.value) as { pin?: boolean };
    return parsed.pin === true;
  } catch {
    return false;
  }
}

function isSessionContinuityRow(row: AgentMemory): boolean {
  return row.scope === 'session.long' && (row.source === 'compact' || row.key.startsWith('compact:') || row.importance >= 0.7);
}

function isContinuityRow(row: AgentMemory): boolean {
  return row.scope === 'user.memory' || isSessionContinuityRow(row);
}

function orderContinuityRows(rows: AgentMemory[], query: string, limit = 8): AgentMemory[] {
  const conclusion = rows.find(isSessionContinuityRow);
  const episode = rows.find((row) => row.scope === 'user.memory');
  const preferred = [conclusion, episode].filter((row): row is AgentMemory => row !== undefined);
  if (!query || !rows.some((row) => lexicalRecallScore(row, query) > 0)) {
    // On a generic continuation, lead with a session conclusion and an episode
    // before recent scratch notes can occupy the entire working slot.
    return [...new Set([...preferred, ...rows])].slice(0, limit);
  }
  const top = rows.slice(0, limit);
  const missing = preferred.filter((row) => !top.some((item) => item.id === row.id));
  if (missing.length === 0) return top;
  // Even when scratch notes hit a common word, reserve slots for missing continuity
  // rows without evicting any conclusion or episode that already made the top slice.
  const kept = [...top];
  for (const item of missing) {
    if (kept.length >= limit) {
      const dropIdx = kept.findLastIndex((row) => !isContinuityRow(row));
      if (dropIdx >= 0) kept.splice(dropIdx, 1);
      else kept.pop();
    }
    kept.push(item);
  }
  return kept;
}

function renderWorkingRecall(rows: AgentMemory[], query: string, ctx: RecallContext): string {
  const unique = [...new Map(rows.map((row) => [row.id, row])).values()];
  const ranked = hybridOrderMemories(unique.filter(isWorkingRecallEligible), query, ctx);
  // Follow-ups can carry no searchable terms, particularly after compaction.
  const eligible = !query || ctx.queryEmbedding?.length ? ranked
    : ranked.filter((row) => isContinuityRow(row) || scoreItem(row, query) >= 0.18);
  const selected = orderContinuityRows(eligible, query, 8);
  if (selected.length === 0) return '';

  const lines = selected.map((row) => `- ${row.key}: ${decodePtcStoredValue(row.value).value.slice(0, 160)}`);
  const raw = ['## 相关工作记忆', '', '以下是与当前任务相关的近期笔记：', '', ...lines].join('\n');
  return raw.length > WORKING_RECALL_MAX ? `${raw.slice(0, WORKING_RECALL_MAX)}\n...[工作记忆已截断]` : raw;
}

export { filterSuppressedJournalText, isJournalLineSuppressed, suppressedFactKeysForScope };

export function recallProgressive(ctx: RecallContext): RecallSources {
  const query = (ctx.query || '').trim();
  const botAgentId = ctx.agentId?.trim() || undefined;
  const userProfile = ctx.userId && !botAgentId?.startsWith('room:')
    ? renderUserProfile(ctx.store.getUserProfile(ctx.userId)) : '';
  const userRows = userRecallRows(ctx, query, botAgentId);
  const semantic = hybridOrderMemories(userRows.filter(isSemanticRecallRow), query, ctx);
  const core = formatCoreRecallSection(semantic.map((row) => ({
    category: categoryOf(row),
    content: row.value,
    importance: row.importance
  })), CORE_RECALL_MAX);
  const workingRows = [...sessionRecallRows(ctx), ...userRows.filter(isEpisodicRecallRow)];
  const working = renderWorkingRecall(workingRows, query, ctx);

  const workingFile = grepWorkingFile({
    query,
    workingLogPath: ctx.workingLogPath,
    stateDir: ctx.stateDir,
    userId: ctx.userId,
    tenantId: ctx.tenantId,
    agentId: botAgentId,
    store: ctx.store
  });

  return { userProfile, core, working, workingFile };
}

/**
 * Four-slot recall with optional query embedding. Missing embedder / key → FTS.
 */
export async function recallProgressiveAsync(
  ctx: RecallContext & {
    settings?: MemorySettings;
    embedQuery?: (text: string) => Promise<number[] | null>;
    onDiagnostic?: (diagnostic: RecallDiagnostic) => void;
  }
): Promise<RecallSources> {
  let queryEmbedding = ctx.queryEmbedding ?? null;
  const settings = ctx.settings ?? defaultMemorySettings();
  if (!queryEmbedding && memoryEmbeddingRequested(process.env, settings) && ctx.query.trim()) {
    try {
      queryEmbedding = ctx.embedQuery
        ? await ctx.embedQuery(ctx.query)
        : await fetchMemoryQueryEmbedding(process.env, ctx.query, settings);
    } catch {
      queryEmbedding = null;
    }
    if (!queryEmbedding?.length) {
      ctx.onDiagnostic?.({ code: 'embedding_unavailable', mode: 'lexical', reason: 'Query embedding service unavailable; using lexical recall.' });
    }
  }
  let embeddings = ctx.embeddings;
  if (!embeddings && queryEmbedding && typeof ctx.store.listEmbeddings === 'function') {
    try {
      embeddings = ctx.store.listEmbeddings();
    } catch {
      embeddings = undefined;
      ctx.onDiagnostic?.({ code: 'stored_embeddings_unavailable', mode: 'lexical', reason: 'Stored embeddings unavailable; using lexical recall.' });
    }
  }
  try {
    return recallProgressive({ ...ctx, queryEmbedding, embeddings });
  } catch (error) {
    if (!queryEmbedding?.length) throw error;
    ctx.onDiagnostic?.({ code: 'stored_embeddings_unavailable', mode: 'lexical', reason: 'Hybrid retrieval unavailable; using lexical recall.' });
    return recallProgressive({ ...ctx, queryEmbedding: null, embeddings: undefined });
  }
}

export type LegacyJournalStore = Pick<AgentMemoryStore, 'listSuppressions'> &
  Partial<Pick<AgentMemoryStore, 'listDreamRunsForKeys' | 'inspectLegacyJournalProvenance'>>;

function legacyRunKeysFor(userId: string, agentId?: string): string[] {
  return [
    agentId ? `${userId}::bot:${agentId}` : userId,
    dreamRunKey(userId, { agentId })
  ];
}

function buildFactOwnerMap(facts: ReadonlyArray<{ tenantId: string | null; value: string }>): {
  exact: Map<string, Set<string | null>>;
  normalized: Map<string, Set<string | null>>;
} {
  const exact = new Map<string, Set<string | null>>();
  const normalized = new Map<string, Set<string | null>>();
  for (const row of facts) {
    const exactSet = exact.get(row.value) ?? new Set<string | null>();
    exactSet.add(row.tenantId);
    exact.set(row.value, exactSet);
    const key = suppressionFactKey(row.value);
    if (key) {
      const normSet = normalized.get(key) ?? new Set<string | null>();
      normSet.add(row.tenantId);
      normalized.set(key, normSet);
    }
  }
  return { exact, normalized };
}

function parseJournalScopeMarker(body: string): { present: boolean; tenantId: string | null } {
  const m = DREAM_SCOPE_MARKER_RE.exec(body);
  if (!m) return { present: false, tenantId: null };
  try {
    const decoded = decodeURIComponent(m[1] ?? '').trim();
    return { present: true, tenantId: decoded || null };
  } catch {
    return { present: true, tenantId: (m[1] ?? '').trim() || null };
  }
}

/**
 * Filters a Dreamer journal (disk or SQLite `memory_dream_runs.journal`) for a specific
 * `(userId, tenantId, agentId)` scope:
 * - Post-upgrade journals carrying `<!-- dream-scope: tenant=... -->` enforce exact tenant match.
 * - Pre-upgrade legacy journals without a scope marker FAIL CLOSED whenever a legacy dream run row
 *   exists or any foreign tenant has been observed for `(userId, agentId)`: every bullet line MUST
 *   be positively attested in `targetTenant`'s own `agent_memory`.
 * - Always strips deleted/suppressed lines.
 */
export function filterJournalForScope(
  journal: string,
  input: {
    store?: LegacyJournalStore;
    userId: string;
    tenantId?: string;
    agentId?: string;
    suppressedKeys?: ReadonlySet<string>;
    requireAttestation?: boolean;
    /** True only when reading from a tenant-isolated directory (`tenant-<encoded>`). */
    isTenantScopedDir?: boolean;
  }
): string {
  const trimmedUserId = input.userId.trim();
  const targetTenant = input.tenantId?.trim() || null;
  const trimmedAgentId = input.agentId?.trim() || undefined;
  const suppressedKeys =
    input.suppressedKeys ?? suppressedFactKeysForScope(input.store, { userId: trimmedUserId, tenantId: targetTenant ?? undefined, agentId: trimmedAgentId });

  const marker = parseJournalScopeMarker(journal);
  if (marker.present) {
    if (marker.tenantId !== targetTenant) return '';
    return suppressedKeys.size > 0 ? filterSuppressedJournalText(journal, suppressedKeys) : journal;
  }

  if (input.isTenantScopedDir && !input.requireAttestation) {
    return suppressedKeys.size > 0 ? filterSuppressedJournalText(journal, suppressedKeys) : journal;
  }

  const legacyKeys = legacyRunKeysFor(trimmedUserId, trimmedAgentId);
  const provenance = input.store?.inspectLegacyJournalProvenance?.({
    userId: trimmedUserId,
    agentId: trimmedAgentId,
    legacyRunKeys: legacyKeys
  });
  const observedTenants = provenance?.observedTenants ?? new Set<string | null>();
  const hasForeignTenant = [...observedTenants].some((t) => t !== targetTenant);
  const legacyRuns = input.store?.listDreamRunsForKeys?.(legacyKeys) ?? [];
  const mustAttest = Boolean(input.requireAttestation) || hasForeignTenant || legacyRuns.length > 0;
  const ownersMap = buildFactOwnerMap(provenance?.facts ?? []);

  const kept: string[] = [];
  let keptBullets = 0;
  for (const line of journal.split('\n')) {
    const t = line.trim();
    if (DREAM_SCOPE_MARKER_RE.test(t)) continue;
    if (isJournalLineSuppressed(t, suppressedKeys)) continue;
    // Match across embedded non-LF line breaks (`\r`, `\u2028`, `\u2029`) so they can never skip attestation.
    const bulletMatch = t.match(/^[-*]\s*(?:\([^)]+\)\s*)?([\s\S]+)$/);
    if (bulletMatch) {
      if (mustAttest) {
        const factBody = bulletMatch[1]!.trim();
        const exactOwners = ownersMap.exact.get(factBody);
        const normKey = suppressionFactKey(factBody);
        const normOwners = normKey ? ownersMap.normalized.get(normKey) : undefined;
        const attested = Boolean(exactOwners?.has(targetTenant) || normOwners?.has(targetTenant));
        if (!attested) continue;
      }
      keptBullets += 1;
      kept.push(line);
      continue;
    }
    if (mustAttest) {
      // Fail closed on unmarked legacy journals: never pass through unattested non-bullet prose or continuation lines.
      if (!t || /^#\s*梦境日记(?:\s|$)/.test(t) || t === '（无可蒸馏事实）') {
        kept.push(line);
      }
      continue;
    }
    kept.push(line);
  }
  if (mustAttest && keptBullets === 0) {
    const header = kept.find((l) => /^#\s*梦境日记(?:\s|$)/.test(l.trim()));
    return header ? `${header}\n\n（无可蒸馏事实）\n` : '';
  }
  return kept.join('\n');
}

export function grepWorkingFile(input: {
  query: string;
  workingLogPath?: string;
  stateDir?: string;
  userId?: string;
  tenantId?: string;
  agentId?: string;
  store?: LegacyJournalStore;
}): string {
  const query = (input.query || '').trim();
  if (!query) return '';
  const tokens = query
    .split(/[\s,，。；;]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2)
    .slice(0, 8);
  if (tokens.length === 0) return '';

  const suppressedKeys = suppressedFactKeysForScope(input.store, input);
  const haystacks: Array<{ date: string; line: string }> = [];
  const pushBody = (body: string, dateHint?: string) => {
    for (const line of body.split(/\r\n|\n|\r|\u2028|\u2029/)) {
      const t = line.trim();
      if (!t || DREAM_SCOPE_MARKER_RE.test(t)) continue;
      if (isJournalLineSuppressed(t, suppressedKeys)) continue;
      if (tokens.some((tok) => t.toLowerCase().includes(tok.toLowerCase()))) {
        haystacks.push({ date: dateHint || '', line: t.slice(0, 240) });
      }
    }
  };
  const pushFile = (
    path: string,
    dateHint?: string,
    scopeFilter?: { requireAttestation?: boolean; isTenantScopedDir?: boolean }
  ): boolean => {
    try {
      if (!path || !existsSync(path)) return false;
      const raw = path === input.workingLogPath ? readWorkingLogTail(path, 20_000) : readFileSync(path, 'utf8');
      const body =
        scopeFilter && input.userId?.trim()
          ? filterJournalForScope(raw, {
              store: input.store,
              userId: input.userId.trim(),
              tenantId: input.tenantId,
              agentId: input.agentId,
              suppressedKeys,
              requireAttestation: scopeFilter.requireAttestation,
              isTenantScopedDir: scopeFilter.isTenantScopedDir
            })
          : raw;
      if (!body) return false;
      pushBody(body, dateHint);
      return true;
    } catch {
      /* fail-soft */
      return false;
    }
  };

  if (input.workingLogPath) pushFile(input.workingLogPath);
  const trimmedUserId = input.userId?.trim();
  const trimmedTenantId = input.tenantId?.trim() || undefined;
  const trimmedAgentId = input.agentId?.trim() || undefined;
  if (input.stateDir && trimmedUserId) {
    try {
      const legacyKeys = legacyRunKeysFor(trimmedUserId, trimmedAgentId);
      const legacyRuns = input.store?.listDreamRunsForKeys?.(legacyKeys) ?? [];
      const legacyByDate = new Map<string, { tenantId: string | null; status: string; journal?: string }>();
      for (const run of legacyRuns) {
        if (!legacyByDate.has(run.dreamDate)) {
          legacyByDate.set(run.dreamDate, {
            tenantId: run.tenantId?.trim() || null,
            status: run.status,
            journal: run.journal
          });
        }
      }

      const seenDates = new Set<string>();
      const dir = memoryJournalDirectory(input.stateDir, trimmedUserId, input);
      if (existsSync(dir)) {
        for (const name of readdirSync(dir).filter((n) => n.endsWith('.md')).sort().slice(-14).reverse()) {
          const date = name.replace(/\.md$/, '');
          if (!trimmedTenantId) {
            const legacy = legacyByDate.get(date);
            // Block ANY pre-upgrade file whose legacy run row belongs to a non-null tenant (even if crashed while running).
            if (legacy && legacy.tenantId !== null) continue;
            if (pushFile(join(dir, name), date, { requireAttestation: Boolean(legacy) })) seenDates.add(date);
          } else {
            // New tenant-scoped directory still validates any embedded dream-scope marker via filterJournalForScope.
            if (pushFile(join(dir, name), date, { isTenantScopedDir: true })) seenDates.add(date);
          }
        }
      }

      if (trimmedTenantId) {
        const legacyEncodedDir = memoryJournalDirectory(input.stateDir, trimmedUserId, { agentId: trimmedAgentId });
        const legacyRawDir = trimmedAgentId
          ? join(input.stateDir, 'memory-journals', trimmedUserId, 'bots', encodeURIComponent(trimmedAgentId))
          : join(input.stateDir, 'memory-journals', trimmedUserId);
        const provenance = input.store?.inspectLegacyJournalProvenance?.({
          userId: trimmedUserId,
          agentId: trimmedAgentId,
          legacyRunKeys: legacyKeys
        });
        const tenantHasFacts = (provenance?.facts ?? []).some((row) => row.tenantId === trimmedTenantId);
        const candidateDates = new Set<string>();
        if (tenantHasFacts) {
          for (const [date, legacy] of legacyByDate.entries()) {
            if (legacy.status === 'completed' && legacy.tenantId === trimmedTenantId) candidateDates.add(date);
          }
          for (const legacyDir of [legacyEncodedDir, legacyRawDir]) {
            if (!existsSync(legacyDir)) continue;
            for (const name of readdirSync(legacyDir).filter((n) => n.endsWith('.md')).sort().slice(-14).reverse()) {
              candidateDates.add(name.replace(/\.md$/, ''));
            }
          }
        }
        let addedLegacy = 0;
        for (const date of [...candidateDates].sort().reverse()) {
          if (addedLegacy >= 14) break;
          if (seenDates.has(date)) continue;
          const legacy = legacyByDate.get(date);
          const loaded =
            pushFile(join(legacyEncodedDir, `${date}.md`), date, { requireAttestation: true }) ||
            (legacyRawDir !== legacyEncodedDir &&
              pushFile(join(legacyRawDir, `${date}.md`), date, { requireAttestation: true }));
          if (!loaded && legacy?.status === 'completed' && legacy.journal) {
            const filtered = filterJournalForScope(legacy.journal, {
              store: input.store,
              userId: trimmedUserId,
              tenantId: trimmedTenantId,
              agentId: trimmedAgentId,
              suppressedKeys,
              requireAttestation: true
            });
            if (filtered) pushBody(filtered, date);
          }
          seenDates.add(date);
          addedLegacy += 1;
        }
      }
    } catch {
      /* fail-soft */
    }
  }

  if (haystacks.length === 0) return '';
  const lines = ['## Agent 日文件记忆', '', '以下为工作日志 / 日文件 grep 命中：', ''];
  let used = lines.join('\n').length;
  for (const hit of haystacks.slice(0, 12)) {
    const head = hit.date ? `- [${hit.date}] ` : '- ';
    const row = `${head}${hit.line}`;
    if (used + row.length + 1 > WORKING_FILE_RECALL_MAX) break;
    lines.push(row);
    used += row.length + 1;
  }
  return lines.length > 4 ? lines.join('\n') : '';
}
