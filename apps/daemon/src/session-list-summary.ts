import { createHash } from 'node:crypto';
import type { RouteContext } from './routing.js';
import { etagFromState, json, sendIfNotModified } from './http-utils.js';

const META_KEYS = ['botId', 'canonicalBotChat', 'roomId', 'parentSessionId', 'spawnSource', 'botGoalWorker', 'sourceMessageId', 'subagentRole', 'userId', 'tenantId', 'favorited'];
type ListSession = { id: string; title?: string; mode?: string; status?: string; agentId?: string; background?: boolean; createdAt?: string; updatedAt?: string; metadata?: Record<string, unknown> };
function boundedString(raw: unknown): string {
 return typeof raw === 'string' ? raw.trim().slice(0, 256) : '';
}
function boundedModelRef(raw: unknown): { providerId: string; modelId: string } | undefined {
 if (!grantRecord(raw)) return undefined;
 const rec = raw as { providerId?: unknown; modelId?: unknown };
 const providerId = boundedString(rec.providerId);
 const modelId = boundedString(rec.modelId);
 return providerId && modelId ? { providerId, modelId } : undefined;
}
function modelMetaSummary(raw: Record<string, unknown> | undefined): Record<string, { providerId: string; modelId: string }> {
 const out: Record<string, { providerId: string; modelId: string }> = {};
 const ref = boundedModelRef(raw?.modelRef);
 if (ref) out.modelRef = ref;
 const override = boundedModelRef(raw?.modelOverride);
 if (override) out.modelOverride = override;
 return out;
}
export function sessionListSummary(session: ListSession) {
 const metadata = {
  ...Object.fromEntries(META_KEYS.flatMap<[string, string | boolean]>(key => {
   const value = session.metadata?.[key];
   if (typeof value === 'string') return [[key, value.slice(0, 512)]];
   return typeof value === 'boolean' ? [[key, value]] : [];
  })),
  ...modelMetaSummary(session.metadata),
  ...grantSummary(session.metadata?.sessionToolGrants)
 };
 return { id: session.id, title: String(session.title ?? '').slice(0, 512), mode: session.mode,
  status: session.status, agentId: session.agentId, background: session.background,
  createdAt: session.createdAt, updatedAt: session.updatedAt, metadata };
}
export function sessionSummaryEtag(sessions: unknown[]): string {
 return 'W/"summary-' + createHash('sha256').update(JSON.stringify(sessions)).digest('hex') + '"';
}
type SqliteStatement = { get(): unknown };
type SqliteLike = { prepare(sql: string): SqliteStatement };
export type SessionListRuntime = {
  getStateVersion(): number;
  store?: { db?: unknown };
};
type SummaryEntry = { summary: ReturnType<typeof sessionListSummary>[]; etag: string };
type SessionsStamp = { cnt: number; maxAt: string | null; bytes: number };
type SessionListCache = { revKey: string; stamp: SessionsStamp | null; entries: Map<string, SummaryEntry> };

const SUMMARY_CACHE_MAX_ENTRIES = 32;
const SESSIONS_STAMP_WINDOW_MS = 50;
const SESSIONS_STAMP_SQL =
  'SELECT COUNT(*) AS cnt, MAX(updated_at) AS maxAt, COALESCE(SUM(length(title) + length(status) + length(metadata_json)), 0) AS bytes FROM sessions';
const runtimeListCache = new WeakMap<object, SessionListCache>();

export function sendSessionList(ctx: RouteContext, sessions: ListSession[], version: number): void {
  if (ctx.url.searchParams.get('view') !== 'summary') {
    sendFullList(ctx, sessions, version);
    return;
  }
  const summary = sessions.map(sessionListSummary);
  sendSummaryEntry(ctx, { summary, etag: sessionSummaryEtag(summary) });
}

export function sendCachedSessionList(
  ctx: RouteContext,
  runtime: SessionListRuntime,
  loadSessions: () => ListSession[]
): void {
  if (ctx.url.searchParams.get('view') !== 'summary') {
    sendCachedFullList(ctx, runtime, loadSessions);
    return;
  }
  sendCachedSummary(ctx, runtime, loadSessions);
}

function sqliteDbOf(runtime: SessionListRuntime): SqliteLike | null {
  const db = runtime.store?.db as { prepare?: unknown } | undefined;
  return typeof db?.prepare === 'function' ? (db as SqliteLike) : null;
}

function readSqliteRev(db: SqliteLike): { tc: number; dv: number } | null {
  try {
    const tcRow = db.prepare('SELECT total_changes() AS tc').get() as { tc?: number } | undefined;
    const dvRow = db.prepare('PRAGMA data_version').get() as { data_version?: number } | undefined;
    return { tc: Number(tcRow?.tc ?? 0), dv: Number(dvRow?.data_version ?? 0) };
  } catch {
    return null;
  }
}

function dbRevisionKey(runtime: SessionListRuntime): string | null {
  const db = sqliteDbOf(runtime);
  if (!db) return null;
  const rev = readSqliteRev(db);
  if (!rev) return null;
  return `${runtime.getStateVersion()}:${rev.tc}:${rev.dv}`;
}

function authRoleTag(auth: RouteContext['auth']): string {
  const role = (auth as { role?: unknown }).role;
  if (typeof role === 'string') return role;
  return auth.admin ? 'admin' : '';
}

function authScopeKey(auth: RouteContext['auth'] | undefined): string {
  if (!auth?.isolate) return 'all';
  const tenant = auth.user?.tenantId ?? '';
  const userId = auth.user?.id ?? '';
  return `iso:${tenant}:${userId}:${authRoleTag(auth)}`;
}

function summaryCacheKey(ctx: RouteContext): string {
  const scope = authScopeKey(ctx.auth);
  const q = ctx.url.searchParams.get('q') ?? '';
  return `${scope.length}:${scope}:${q}`;
}

function readSessionsStamp(db: SqliteLike): SessionsStamp | null {
  try {
    const row = db.prepare(SESSIONS_STAMP_SQL).get() as { cnt?: number; maxAt?: string | null; bytes?: number } | undefined;
    if (!row) return null;
    return { cnt: Number(row.cnt ?? 0), maxAt: row.maxAt ?? null, bytes: Number(row.bytes ?? 0) };
  } catch {
    return null;
  }
}

function isRecentStamp(maxAt: string | null, now: number): boolean {
  if (maxAt == null) return false;
  const at = Date.parse(maxAt);
  if (!Number.isFinite(at)) return true;
  return now - at <= SESSIONS_STAMP_WINDOW_MS;
}

function sameSessionsStamp(a: SessionsStamp | null, b: SessionsStamp | null): boolean {
  if (!a || !b) return false;
  return a.cnt === b.cnt && a.maxAt === b.maxAt && a.bytes === b.bytes;
}

function getCacheForRevision(runtime: object, db: SqliteLike, revKey: string): Map<string, SummaryEntry> {
  const existing = runtimeListCache.get(runtime);
  if (existing && existing.revKey === revKey) return existing.entries;
  const stamp = readSessionsStamp(db);
  if (existing && sameSessionsStamp(existing.stamp, stamp) && !isRecentStamp(stamp?.maxAt ?? null, Date.now())) {
    existing.revKey = revKey;
    return existing.entries;
  }
  const entries = new Map<string, SummaryEntry>();
  runtimeListCache.set(runtime, { revKey, stamp, entries });
  return entries;
}

function storeCacheEntry(entries: Map<string, SummaryEntry>, key: string, entry: SummaryEntry): void {
  if (entries.size >= SUMMARY_CACHE_MAX_ENTRIES && !entries.has(key)) {
    const oldest = entries.keys().next().value;
    if (oldest !== undefined) entries.delete(oldest);
  }
  entries.set(key, entry);
}

function sendSummaryEntry(ctx: RouteContext, entry: SummaryEntry): void {
  if (sendIfNotModified(ctx.request, ctx.response, entry.etag)) return;
  json(ctx.response, 200, { sessions: entry.summary });
}

function sendCachedSummary(
  ctx: RouteContext,
  runtime: SessionListRuntime,
  loadSessions: () => ListSession[]
): void {
  const db = sqliteDbOf(runtime);
  const revKey = db ? dbRevisionKey(runtime) : null;
  if (!db || revKey === null) {
    const summary = loadSessions().map(sessionListSummary);
    sendSummaryEntry(ctx, { summary, etag: sessionSummaryEtag(summary) });
    return;
  }
  const entries = getCacheForRevision(runtime, db, revKey);
  const cacheKey = summaryCacheKey(ctx);
  const cached = entries.get(cacheKey);
  if (cached) {
    entries.delete(cacheKey);
    entries.set(cacheKey, cached);
    sendSummaryEntry(ctx, cached);
    return;
  }
  const summary = loadSessions().map(sessionListSummary);
  const entry: SummaryEntry = { summary, etag: sessionSummaryEtag(summary) };
  storeCacheEntry(entries, cacheKey, entry);
  sendSummaryEntry(ctx, entry);
}

function canPrecheckFullEtag(ctx: RouteContext): boolean {
  return !ctx.url.searchParams.get('q')?.trim() && !ctx.auth?.isolate;
}

function sendCachedFullList(
  ctx: RouteContext,
  runtime: SessionListRuntime,
  loadSessions: () => ListSession[]
): void {
  const version = runtime.getStateVersion();
  if (canPrecheckFullEtag(ctx) && sendIfNotModified(ctx.request, ctx.response, etagFromState(version))) {
    return;
  }
  json(ctx.response, 200, { sessions: loadSessions() });
}

function sendFullList(ctx: RouteContext, sessions: ListSession[], version: number): void {
  if (canPrecheckFullEtag(ctx) && sendIfNotModified(ctx.request, ctx.response, etagFromState(version))) return;
  json(ctx.response, 200, { sessions });
}

function grantSummary(raw: unknown): { sessionToolGrants?: { toolName: string; isolation: string }[] } {
  if (!Array.isArray(raw)) return {};
  const sessionToolGrants = raw.flatMap(grantItem).slice(0, 32);
  if (!sessionToolGrants.length) return {};
  return { sessionToolGrants };
}

function grantItem(item: unknown): { toolName: string; isolation: string }[] {
  const fields = grantFields(item);
  if (!fields) return [];
  if (!grantTextOk(fields.toolName, fields.isolation)) return [];
  return [{ toolName: fields.toolName, isolation: fields.isolation }];
}

function grantFields(item: unknown): { toolName: string; isolation: string } | null {
  if (!grantRecord(item)) return null;
  const rec = item as { toolName?: unknown; isolation?: unknown };
  if (typeof rec.toolName !== 'string') return null;
  if (typeof rec.isolation !== 'string') return null;
  return { toolName: rec.toolName.trim().slice(0, 128), isolation: rec.isolation.trim().slice(0, 32) };
}

function grantRecord(item: unknown): boolean {
  return Boolean(item) && typeof item === 'object' && !Array.isArray(item);
}

function grantTextOk(toolName: string, isolation: string): boolean {
  return toolName.length > 0 && isolation.length > 0 && !toolName.includes('*') && isolation !== '*';
}
