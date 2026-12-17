/**
 * Drop a deleted fact out of compact summaries, working logs, and dream journals,
 * and bust the prefix cache so the next turn cannot keep serving the old text.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { nowIso } from '../id.js';
import { workingLogPath } from '../session/working-log.js';
import { isJournalLineSuppressed } from './deletion-suppression.js';
import { memoryJournalDirectory } from './memory-dreamer.js';
import type { MemorySourceRef } from './types.js';

export const COMPACT_SUMMARY_STALE_MARK = '[compact-summary:stale]';
export const DELETED_FACT_KEYS_META = 'deletedFactKeys';
export const COMPACT_SUMMARY_STALE_META = 'compactSummaryStale';
export const PROJECTION_INJECT_REFUSED_META = 'projectionInjectRefused';

export interface MemoryProjectionNode {
  id: string;
  key?: string;
  surfaceOp?: string;
  seq: number;
  parts: Array<{ type: string; text?: string }>;
}

export interface MemoryProjectionSession {
  id: string;
  summary?: string;
  metadata?: Record<string, unknown>;
}

export interface MemoryProjectionStore {
  db: DatabaseSync;
  dbPath?: string;
  getSession(id: string): MemoryProjectionSession | undefined;
  listSurfaceNodes(sessionId: string): MemoryProjectionNode[];
}

export interface InvalidateMemoryProjectionOptions {
  stateDir?: string;
  sourceRefs?: MemorySourceRef[];
  /** Used only to locate and strip residual text. Never written into a recompact prompt. */
  deletedText?: string;
}

export interface MemoryProjectionInvalidation {
  sessions: string[];
  staleSessionIds: string[];
  refusedSessionIds: string[];
}

export function deletedFactKeysFrom(metadata: Record<string, unknown> | undefined): string[] {
  const raw = metadata?.[DELETED_FACT_KEYS_META];
  if (!Array.isArray(raw)) return [];
  const keys = raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  return [...new Set(keys.map((item) => item.trim()))];
}

/** Keys-only note for the next compaction prompt. The deleted sentence is not included. */
export function compactDeletionPrompt(metadata: Record<string, unknown> | undefined): { force: boolean; note: string } {
  const keys = deletedFactKeysFrom(metadata);
  const force = metadata?.[COMPACT_SUMMARY_STALE_META] === true && keys.length > 0;
  if (keys.length === 0) return { force: false, note: '' };
  return {
    force,
    note: `Deleted fact keys (include only these keys; do not restate or reconstruct deleted fact text): ${keys.join(', ')}`
  };
}

export function scrubProjectionText(text: string, factKeys: readonly string[], rawBodies: readonly string[] = []): string {
  const keys = new Set(factKeys.map((key) => key.trim()).filter((key) => key.length >= 4));
  const bodies = rawBodies.map((body) => body.trim()).filter((body) => body.length >= 4);
  if (keys.size === 0 && bodies.length === 0) return text;
  return text
    .split('\n')
    .filter((line) => !lineCarriesDeletedFact(line, keys, bodies))
    .join('\n');
}

export function projectionSlotsRefused(metadata: Record<string, unknown> | undefined): {
  workingLog: boolean;
  workingFile: boolean;
} {
  const raw = metadata?.[PROJECTION_INJECT_REFUSED_META];
  const slots = new Set(Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : []);
  return { workingLog: slots.has('workingLog'), workingFile: slots.has('workingFile') };
}

export function redactPartsForDeletedFacts<P extends { type: string; text?: string; content?: string }>(
  parts: readonly P[],
  metadata: Record<string, unknown> | undefined
): P[] {
  const keys = deletedFactKeysFrom(metadata);
  if (keys.length === 0) return [...parts];
  return parts.map((part) => redactDeletedPart(part, keys));
}

export function projectionStateDir(store: { dbPath?: string }, explicit?: string): string | undefined {
  if (explicit && explicit.trim()) return explicit;
  if (!store.dbPath || store.dbPath === ':memory:') return undefined;
  return dirname(store.dbPath);
}

export function sessionIdsForDeletedMemory(memory: {
  sessionId?: string;
  sourceRefs?: MemorySourceRef[];
}): string[] {
  const ids = new Set<string>();
  if (memory.sessionId) ids.add(memory.sessionId);
  for (const ref of memory.sourceRefs ?? []) {
    if (ref?.sessionId) ids.add(ref.sessionId);
  }
  return [...ids];
}

export function clearCompactSummaryStale(
  store: { getSession(id: string): MemoryProjectionSession | undefined; db: DatabaseSync },
  sessionId: string
): void {
  const session = store.getSession(sessionId);
  if (session?.metadata?.[COMPACT_SUMMARY_STALE_META] !== true) return;
  writeSessionProjection(store.db, sessionId, session.metadata ?? {}, { [COMPACT_SUMMARY_STALE_META]: false });
}

export function invalidateMemoryProjection(
  store: MemoryProjectionStore,
  sessionIds: readonly string[],
  factKey: string,
  options: InvalidateMemoryProjectionOptions = {}
): MemoryProjectionInvalidation {
  const key = factKey.trim();
  const bodies = options.deletedText?.trim() ? [options.deletedText.trim()] : [];
  const refs = options.sourceRefs ?? [];
  if (!key && bodies.length === 0 && refs.length === 0) {
    return { sessions: [], staleSessionIds: [], refusedSessionIds: [] };
  }
  const ids = collectSessionIds(store, sessionIds, refs, bodies);
  const staleSessionIds: string[] = [];
  const refusedSessionIds: string[] = [];
  const stateDir = projectionStateDir(store, options.stateDir);
  for (const sessionId of ids) {
    const outcome = invalidateSession(store, sessionId, key, bodies, refs, stateDir);
    if (outcome.stale) staleSessionIds.push(sessionId);
    if (outcome.refused) refusedSessionIds.push(sessionId);
  }
  scrubDreamRows(store.db, key, bodies);
  return { sessions: [...ids], staleSessionIds, refusedSessionIds };
}

function lineCarriesDeletedFact(line: string, keys: ReadonlySet<string>, bodies: readonly string[]): boolean {
  if (keys.size > 0 && isJournalLineSuppressed(line, keys)) return true;
  if (bodies.some((body) => line.includes(body))) return true;
  for (const key of keys) {
    if (line.includes(key)) return true;
  }
  return false;
}

function redactDeletedPart<P extends { type: string; text?: string; content?: string }>(part: P, keys: string[]): P {
  if (part.type === 'text' && typeof part.text === 'string') {
    const text = scrubProjectionText(part.text, keys);
    return text === part.text ? part : { ...part, text };
  }
  if (typeof part.content !== 'string') return part;
  if (part.type !== 'tool_result' && part.type !== 'tool_output') return part;
  const content = scrubProjectionText(part.content, keys);
  return content === part.content ? part : { ...part, content };
}

function collectSessionIds(
  store: MemoryProjectionStore,
  sessionIds: readonly string[],
  refs: readonly MemorySourceRef[],
  bodies: readonly string[]
): string[] {
  const ids = new Set<string>();
  for (const id of sessionIds) if (id) ids.add(id);
  for (const ref of refs) if (ref?.sessionId) ids.add(ref.sessionId);
  for (const body of bodies) addSessionsQuoting(store, ids, body);
  return [...ids];
}

function addSessionsQuoting(store: MemoryProjectionStore, ids: Set<string>, body: string): void {
  if (body.length < 4) return;
  const like = `%${body.replace(/[%_\\]/g, '')}%`;
  try {
    const rows = store.db.prepare(`SELECT id FROM sessions WHERE IFNULL(summary, '') LIKE ?`).all(like) as Array<{ id: string }>;
    for (const row of rows) ids.add(String(row.id));
  } catch {
    /* summary scan is best-effort */
  }
}

function invalidateSession(
  store: MemoryProjectionStore,
  sessionId: string,
  factKey: string,
  bodies: string[],
  refs: readonly MemorySourceRef[],
  stateDir: string | undefined
): { stale: boolean; refused: boolean } {
  const session = store.getSession(sessionId);
  if (!session) return { stale: false, refused: false };
  const metadata = { ...(session.metadata ?? {}) };
  const nodeStale = markLatestCompactSummary(store, sessionId, factKey, bodies, refs);
  const previousSummary = session.summary ?? '';
  const nextSummary = scrubProjectionText(previousSummary, factKey ? [factKey] : [], bodies);
  const summaryStale = nextSummary !== previousSummary;
  const refused = stateDir ? scrubSessionFiles(stateDir, session, factKey, bodies) : false;
  const keys = [...new Set([...deletedFactKeysFrom(metadata), factKey].filter((item) => item.length > 0))];
  const patch: Record<string, unknown> = {
    promptCacheBustedAt: nowIso(),
    [DELETED_FACT_KEYS_META]: keys,
    [COMPACT_SUMMARY_STALE_META]: nodeStale || summaryStale || metadata[COMPACT_SUMMARY_STALE_META] === true
  };
  if (refused) patch[PROJECTION_INJECT_REFUSED_META] = ['workingLog', 'workingFile'];
  writeSessionProjection(store.db, sessionId, metadata, patch, summaryStale ? nextSummary : undefined);
  return { stale: patch[COMPACT_SUMMARY_STALE_META] === true, refused };
}

function markLatestCompactSummary(
  store: MemoryProjectionStore,
  sessionId: string,
  factKey: string,
  bodies: readonly string[],
  refs: readonly MemorySourceRef[]
): boolean {
  const latest = latestCompactSummary(store, sessionId);
  if (!latest) return false;
  const text = latest.parts.filter((part) => part.type === 'text').map((part) => part.text ?? '').join('\n');
  if (!summaryCarriesDeletedFact(text, factKey, bodies, refs)) return false;
  const kept = safeKeptSummary(text, factKey, bodies);
  const marker = factKey ? `${COMPACT_SUMMARY_STALE_MARK}\nDeleted fact keys: ${factKey}` : COMPACT_SUMMARY_STALE_MARK;
  const next = kept.trim() ? `${marker}\n${kept}` : marker;
  const parts = [{ type: 'text', text: next }, ...latest.parts.filter((part) => part.type !== 'text')];
  store.db
    .prepare(`UPDATE session_messages SET parts_json = ?, search_text = ? WHERE id = ? AND session_id = ?`)
    .run(JSON.stringify(parts), next, latest.id, sessionId);
  return true;
}

function latestCompactSummary(store: MemoryProjectionStore, sessionId: string): MemoryProjectionNode | undefined {
  try {
    return [...store.listSurfaceNodes(sessionId)]
      .reverse()
      .find((node) => node.key === 'compact-summary' && node.surfaceOp === 'replace');
  } catch {
    return undefined;
  }
}

function summaryCarriesDeletedFact(
  text: string,
  factKey: string,
  bodies: readonly string[],
  refs: readonly MemorySourceRef[]
): boolean {
  if (!text) return false;
  if (factKey && (text.includes(factKey) || isJournalLineSuppressed(text, new Set([factKey])))) return true;
  if (bodies.some((body) => text.includes(body))) return true;
  return refs.some((ref) => Boolean(ref.messageId) && text.includes(ref.messageId));
}

function safeKeptSummary(text: string, factKey: string, bodies: readonly string[]): string {
  const kept = scrubProjectionText(text, factKey ? [factKey] : [], bodies);
  if (bodies.some((body) => kept.includes(body))) return '';
  if (factKey && kept.includes(factKey)) return '';
  return kept;
}

function scrubSessionFiles(
  stateDir: string,
  session: MemoryProjectionSession,
  factKey: string,
  bodies: string[]
): boolean {
  const keys = factKey ? [factKey] : [];
  const logFailed = rewriteProjectionFile(workingLogPath(stateDir, session.id), keys, bodies) === 'failed';
  const dreamFailed = scrubDreamFiles(stateDir, session.metadata, keys, bodies);
  return logFailed || dreamFailed;
}

function scrubDreamFiles(
  stateDir: string,
  metadata: Record<string, unknown> | undefined,
  keys: string[],
  bodies: string[]
): boolean {
  const userId = stringMeta(metadata, 'userId');
  if (!userId) return false;
  const tenantId = stringMeta(metadata, 'tenantId');
  const agentId = stringMeta(metadata, 'agentId') ?? stringMeta(metadata, 'botId');
  const date = new Date().toISOString().slice(0, 10);
  const paths = dreamJournalPaths(stateDir, userId, date, tenantId, agentId);
  return paths.some((path) => rewriteProjectionFile(path, keys, bodies) === 'failed');
}

function dreamJournalPaths(
  stateDir: string,
  userId: string,
  date: string,
  tenantId: string | undefined,
  agentId: string | undefined
): string[] {
  const dirs = [
    memoryJournalDirectory(stateDir, userId, {}),
    memoryJournalDirectory(stateDir, userId, { tenantId, agentId }),
    memoryJournalDirectory(stateDir, userId, { tenantId }),
    memoryJournalDirectory(stateDir, userId, { agentId })
  ];
  return [...new Set(dirs.map((dir) => join(dir, `${date}.md`)))];
}

function rewriteProjectionFile(path: string, factKeys: string[], bodies: string[]): 'absent' | 'updated' | 'failed' {
  try {
    if (!existsSync(path)) return 'absent';
    const original = readFileSync(path, 'utf8');
    const next = scrubProjectionText(original, factKeys, bodies);
    if (next !== original) writeFileSync(path, next, 'utf8');
    return 'updated';
  } catch {
    return 'failed';
  }
}

function scrubDreamRows(db: DatabaseSync, factKey: string, bodies: string[]): void {
  const date = new Date().toISOString().slice(0, 10);
  try {
    const rows = db.prepare(`SELECT id, journal FROM memory_dream_runs WHERE dream_date = ?`).all(date) as Array<{
      id: string;
      journal?: string | null;
    }>;
    const update = db.prepare(`UPDATE memory_dream_runs SET journal = ? WHERE id = ?`);
    for (const row of rows) {
      if (typeof row.journal !== 'string' || !row.journal) continue;
      const next = scrubProjectionText(row.journal, factKey ? [factKey] : [], bodies);
      if (next !== row.journal) update.run(next, row.id);
    }
  } catch {
    /* dream table is optional for projection invalidation */
  }
}

function writeSessionProjection(
  db: DatabaseSync,
  sessionId: string,
  metadata: Record<string, unknown>,
  patch: Record<string, unknown>,
  summary?: string
): void {
  const next = { ...metadata, ...patch };
  const now = nowIso();
  if (summary === undefined) {
    db.prepare(`UPDATE sessions SET metadata_json = ?, updated_at = ? WHERE id = ?`).run(JSON.stringify(next), now, sessionId);
    return;
  }
  db.prepare(`UPDATE sessions SET metadata_json = ?, summary = ?, updated_at = ? WHERE id = ?`).run(
    JSON.stringify(next),
    summary,
    now,
    sessionId
  );
}

function stringMeta(metadata: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
