import { resolveBotMemoryAgentId, type BotMemoryLookup, type BotMemorySession } from '../memory/bot-memory-scope.js';
import type { SessionRecord, SessionMessage } from '../types.js';
import { sharedMessageVisible } from '../bots/shared-context-isolation.js';

export type HistorySearchNode = Pick<SessionMessage, 'id' | 'parts' | 'role' | 'createdAt'> & {
  seq: number;
  surfaceOp: string;
};

export interface HistorySearchCandidate {
  sessionId: string;
  message: HistorySearchNode;
}

export interface HistoryStore extends BotMemoryLookup {
  getDaemonControl?(key: string): unknown;
  listSessions(): SessionRecord[];
  getSession(id: string): SessionRecord | undefined;
  listSurfaceNodes(id: string): HistorySearchNode[];
  searchHistoryMessages?(opts: {
    sessionIds: string[];
    query: string;
    limit: number;
  }): HistorySearchCandidate[];
}

const HISTORY_QUERY_SPLIT_RE = /[\s,.;:!?()[\]{}<>"'`~@#$%^&*+=|/\\，。、；：！？（）【】《》“”‘’]+/u;
const HAS_WORD_CHAR_RE = /[\p{L}\p{N}]/u;
const NON_ASCII_RE = /[^\x00-\x7f]/;

function codePointCount(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

/** Split a transcript search query into deduplicated terms across ASCII and CJK punctuation. */
export function tokenizeHistoryQuery(query: string): string[] {
  const seen = new Set<string>();
  const rawTokens: string[] = [];
  for (const piece of query.trim().split(HISTORY_QUERY_SPLIT_RE)) {
    if (!piece || !HAS_WORD_CHAR_RE.test(piece)) continue;
    const lower = piece.toLocaleLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    rawTokens.push(piece);
    if (rawTokens.length >= 8) break;
  }
  const substantive = rawTokens.filter((token) => codePointCount(token) >= 2 || NON_ASCII_RE.test(token));
  return substantive.length > 0 ? substantive : rawTokens;
}

const identity = (value: unknown): string => typeof value === 'string' ? value.trim() : '';
/** Unknown ownership never grants access to another session, even in anonymous hosts. */
export function canReadHistory(source: BotMemorySession, target: BotMemorySession, store: BotMemoryLookup): boolean {
  if (source.id && source.id === target.id) return true;
  const owner = identity(source.metadata?.userId);
  return Boolean(owner && owner === identity(target.metadata?.userId)
    && identity(source.metadata?.tenantId) === identity(target.metadata?.tenantId)
    && resolveBotMemoryAgentId(source, store) === resolveBotMemoryAgentId(target, store));
}

export function sourcePage(text: string, offset?: number, limit?: number) {
  const start = typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 ? Math.min(offset, text.length) : 0;
  const count = typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 12000) : 4000;
  const end = Math.min(start + count, text.length);
  return { text: text.slice(start, end), offset: start, nextOffset: end < text.length ? end : null, totalChars: text.length };
}

export function historyReference(sessionId: string, messageId: string, part: number): string {
  return `history:${encodeURIComponent(sessionId)}:${encodeURIComponent(messageId)}:${part}`;
}
function partText(part: SessionMessage['parts'][number]): string | undefined {
  if (part.type === 'text') return part.text;
  if (part.type === 'tool_result') return part.content;
  return undefined;
}
interface RankedHistoryHit {
  exact: boolean;
  matchedTokens: number;
  createdAt: string;
  seq: number;
  part: number;
  match: Record<string, unknown>;
}

function resolveAuthorizedSessions(
  store: HistoryStore,
  source: SessionRecord,
  requestedSessionId?: string
): SessionRecord[] {
  if (requestedSessionId) {
    const target = store.getSession(requestedSessionId);
    return target && canReadHistory(source, target, store) ? [target] : [];
  }
  return store.listSessions().filter((session) => canReadHistory(source, session, store));
}

function countMatchedTokens(lower: string, tokensLower: readonly string[]): { matched: number; firstAt: number } {
  let matched = 0;
  let firstAt = -1;
  for (const token of tokensLower) {
    const at = lower.indexOf(token);
    if (at < 0) continue;
    matched += 1;
    if (firstAt < 0 || at < firstAt) firstAt = at;
  }
  return { matched, firstAt };
}

function buildRankedHit(
  session: SessionRecord,
  message: HistorySearchNode,
  part: number,
  text: string,
  at: number,
  exact: boolean,
  matchedTokens: number
): RankedHistoryHit {
  const start = Math.max(0, at - 80);
  return {
    exact,
    matchedTokens,
    createdAt: message.createdAt ?? '',
    seq: message.seq,
    part,
    match: {
      ref: historyReference(session.id, message.id, part),
      sessionId: session.id,
      title: session.title,
      messageId: message.id,
      seq: message.seq,
      part,
      role: message.role,
      createdAt: message.createdAt,
      excerpt: text.slice(start, start + 320)
    }
  };
}

function matchHistoryPart(
  session: SessionRecord,
  message: HistorySearchNode,
  part: number,
  queryLower: string,
  tokensLower: readonly string[]
): RankedHistoryHit | undefined {
  const text = partText(message.parts[part]!);
  if (!text) return undefined;
  const lower = text.toLocaleLowerCase();
  const exactAt = lower.indexOf(queryLower);
  if (exactAt >= 0) {
    return buildRankedHit(session, message, part, text, exactAt, true, Math.max(tokensLower.length, 1));
  }
  if (tokensLower.length <= 1) return undefined;
  const multi = countMatchedTokens(lower, tokensLower);
  if (multi.matched === 0) return undefined;
  return buildRankedHit(session, message, part, text, multi.firstAt, false, multi.matched);
}

function collectMessagePartHits(
  store: HistoryStore,
  session: SessionRecord,
  message: HistorySearchNode,
  queryLower: string,
  tokensLower: readonly string[],
  out: RankedHistoryHit[]
): void {
  if (message.surfaceOp !== 'append' || !sharedMessageVisible(store, session.id, message)) return;
  for (let part = 0; part < message.parts.length; part++) {
    const hit = matchHistoryPart(session, message, part, queryLower, tokensLower);
    if (hit) out.push(hit);
  }
}

function compareHistoryHits(a: RankedHistoryHit, b: RankedHistoryHit): number {
  if (a.exact !== b.exact) return a.exact ? -1 : 1;
  if (a.matchedTokens !== b.matchedTokens) return b.matchedTokens - a.matchedTokens;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
  if (a.seq !== b.seq) return b.seq - a.seq;
  return a.part - b.part;
}

function searchIndexedHistory(
  store: HistoryStore,
  authorized: readonly SessionRecord[],
  rawQuery: string,
  queryLower: string,
  tokensLower: readonly string[],
  limit: number
): Array<Record<string, unknown>> {
  const byId = new Map(authorized.map((session) => [session.id, session]));
  const candidateLimit = Math.min(200, Math.max(limit * 6, 40));
  const candidates = store.searchHistoryMessages!({
    sessionIds: [...byId.keys()],
    query: rawQuery,
    limit: candidateLimit
  });
  const hits: RankedHistoryHit[] = [];
  for (const candidate of candidates) {
    const session = byId.get(candidate.sessionId);
    if (!session) continue;
    collectMessagePartHits(store, session, candidate.message, queryLower, tokensLower, hits);
  }
  hits.sort(compareHistoryHits);
  return hits.slice(0, limit).map((hit) => hit.match);
}

function searchScannedHistory(
  store: HistoryStore,
  authorized: readonly SessionRecord[],
  queryLower: string,
  tokensLower: readonly string[],
  limit: number
): Array<Record<string, unknown>> {
  const exactHits: RankedHistoryHit[] = [];
  const multiHits: RankedHistoryHit[] = [];
  for (const session of authorized) {
    for (const message of store.listSurfaceNodes(session.id)) {
      const bucket: RankedHistoryHit[] = [];
      collectMessagePartHits(store, session, message, queryLower, tokensLower, bucket);
      for (const hit of bucket) {
        if (hit.exact) {
          exactHits.push(hit);
          if (exactHits.length === limit) return exactHits.map((item) => item.match);
        } else {
          multiHits.push(hit);
        }
      }
    }
  }
  multiHits.sort(compareHistoryHits);
  return [...exactHits, ...multiHits].slice(0, limit).map((item) => item.match);
}

export function searchHistory(store: HistoryStore, sourceId: string, args: { query: string; limit?: number; session_id?: string }) {
  const source = store.getSession(sourceId);
  const rawQuery = typeof args.query === 'string' ? args.query.trim() : '';
  const queryLower = rawQuery.toLocaleLowerCase();
  if (!source || !queryLower) return { matches: [] as Array<Record<string, unknown>> };
  const limit = Number.isSafeInteger(args.limit) && args.limit! > 0 ? Math.min(args.limit!, 20) : 5;
  const authorized = resolveAuthorizedSessions(store, source, args.session_id);
  if (authorized.length === 0) return { matches: [] as Array<Record<string, unknown>> };
  const tokensLower = tokenizeHistoryQuery(rawQuery).map((token) => token.toLocaleLowerCase());
  if (store.searchHistoryMessages) {
    return { matches: searchIndexedHistory(store, authorized, rawQuery, queryLower, tokensLower, limit) };
  }
  return { matches: searchScannedHistory(store, authorized, queryLower, tokensLower, limit) };
}

export function readHistory(store: HistoryStore, sourceId: string, args: {
  ref?: string; session_id?: string; seq?: number; part?: number; offset?: number; limit?: number;
}) {
  let sessionId = args.session_id ?? sourceId;
  let messageId: string | undefined;
  let part = args.part ?? 0;
  if (args.ref) {
    const match = /^history:([^:]+):([^:]+):(\d+)$/.exec(args.ref);
    if (!match) return null;
    try { sessionId = decodeURIComponent(match[1]!); messageId = decodeURIComponent(match[2]!); part = Number(match[3]); }
    catch { return null; }
  } else if (!Number.isSafeInteger(args.seq) || args.seq! < 1) return null;
  if (!Number.isSafeInteger(part) || part < 0) return null;
  const source = store.getSession(sourceId), target = store.getSession(sessionId);
  if (!source || !target || !canReadHistory(source, target, store)) return null;
  const message = store.listSurfaceNodes(sessionId).find(m => m.surfaceOp === 'append' && (messageId ? m.id === messageId : m.seq === args.seq));
  if (!message || !sharedMessageVisible(store, sessionId, message) || !message.parts[part]) return null;
  const text = partText(message.parts[part]!);
  if (text === undefined) return null;
  return { ref: historyReference(sessionId, message.id, part), sessionId, messageId: message.id,
    seq: message.seq, part, ...sourcePage(text, args.offset, args.limit) };
}
