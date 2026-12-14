import { hasRevokedSharedContext, sharedMemoryVisible } from '../bots/shared-context-isolation.js';
import { sourcePage } from '../session/history-retrieval.js';
import { readWorkingLogTail, workingLogPath } from '../session/working-log.js';
import type { ToolContract } from '../types.js';
import {
  resolveBotMemoryAgentId,
  resolveSubagentMemoryAccess,
  subagentMemorySessionIds,
  type BotMemoryLookup,
  type BotMemorySession,
  type SubagentMemoryAccess
} from '../memory/bot-memory-scope.js';
import { evaluateMemoryWrite } from '../memory/memory-gate.js';
import { isTemporaryMemoryInstruction } from '../memory/memory-dialogue-extract.js';
import {
  hybridOrderMemories,
  isJournalLineSuppressed,
  suppressedFactKeysForScope
} from '../memory/memory-recall.js';
import { resolveMemorySettings } from '../memory/memory-settings.js';
import { readWikiPage, resolveWikiRoot, searchWikiPages } from '../memory/memory-wiki.js';
import type { AgentMemoryStore } from '../memory/store.js';
import { lexicalOverlapScore } from '../memory/memory-semantic-merge.js';
import {
  MemoryConcurrencyConflictError,
  type AgentMemory,
  type MemoryFilter,
  type MemoryScope,
  type MemoryVerificationState
} from '../memory/types.js';
import type {
  DeleteAgentMemoryInput,
  MemoryToolServices,
  UpsertAgentMemoryInput,
  UpsertAgentMemoryReceipt
} from './runtime-tool-services.js';
import { scrubRejectionText } from '../guard/rejection-ledger.js';
import { extractIffCondition } from '../guard/trigger-scope.js';
import { guardMemoryRead, sourceUnavailableResult } from './memory-read-turn.js';

const SESSION_SCOPES = new Set(['scratch', 'long']);

const AGENT_SCOPE_MAP: Record<string, MemoryScope> = {
  scratch: 'session.scratch',
  long: 'session.long',
  user: 'user.memory',
  team: 'team.memory',
  project: 'project.memory'
};

export type MemoryToolScope = 'scratch' | 'long' | 'user' | 'team' | 'project' | 'library' | 'wiki';

export interface ExtendedMemoryToolServices extends MemoryToolServices {
  /** Optional multi-layer AgentMemoryStore path (user/team/project). */
  upsertAgentMemory?: (input: UpsertAgentMemoryInput) => Promise<void | UpsertAgentMemoryReceipt>;
  deleteAgentMemory?: (input: DeleteAgentMemoryInput) => Promise<boolean>;
  listAgentMemory?: (input: {
    scope: MemoryScope;
    sessionId?: string;
    userId?: string | null;
    tenantId?: string;
    tenantOrGlobal?: boolean;
    agentId?: string;
    agentUnscoped?: boolean;
    query?: string;
    limit?: number;
  }) => Promise<unknown[]>;
  prefetchAgentMemory?: (input: {
    sessionId: string;
    userId?: string;
    tenantId?: string;
    query?: string;
    limit?: number;
    agentId?: string;
  }) => Promise<unknown[]>;
  getAgentMemoryById?: (id: string) => Promise<AgentMemory | null>;
  settingsStore?: { getDaemonControl?(key: string): unknown };
  botLookup?: BotMemoryLookup;
}

const EMPTY_NOTICE = '没有找到';
const FENCE_OPEN = '«external ';
const FENCE_CLOSE = '«end external»';
const SEARCH_EXCERPT_CHARS = 180;
const DEFAULT_SEARCH_LIMIT = 5;
const MAX_SEARCH_LIMIT = 20;

interface MemorySearchItem {
  id: string;
  scope: MemoryToolScope;
  key: string;
  value: string;
  updatedAt: string;
  importance: number;
}

interface FenceSpan {
  start: number;
  end: number;
}

type MemoryContext = { session: BotMemorySession & { id: string } };
type AgentMemoryFilter = Pick<MemoryFilter, 'sessionId' | 'userId' | 'tenantId' | 'tenantOrGlobal' | 'agentId' | 'agentUnscoped'>;

interface MemoryIds {
  userId?: string;
  tenantId?: string;
}

function resolveIds(context: MemoryContext): MemoryIds {
  const metadata = context.session.metadata;
  const userId = typeof metadata?.userId === 'string' ? metadata.userId : process.env.RAW_AGENT_DEFAULT_USER_ID;
  const tenantId = typeof metadata?.tenantId === 'string' ? metadata.tenantId : process.env.RAW_AGENT_DEFAULT_TENANT_ID;
  return { userId: userId?.trim() || undefined, tenantId: tenantId?.trim() || undefined };
}

function isSubagentSession(session: BotMemorySession): boolean {
  return session.mode === 'subagent';
}

function retrievalIds(context: MemoryContext): MemoryIds {
  const text = (value: unknown) => typeof value === 'string' ? value.trim() || undefined : undefined;
  const userId = text(context.session.metadata?.userId);
  const tenantId = text(context.session.metadata?.tenantId);
  return { userId, tenantId };
}

function resolveMemoryReadIds(
  context: MemoryContext,
  access: SubagentMemoryAccess | undefined,
  botAgentId: string | undefined
): MemoryIds {
  if (isSubagentSession(context.session) && !access) return { userId: undefined, tenantId: undefined };
  if (botAgentId) {
    const meta = retrievalIds(context);
    return {
      userId: meta.userId,
      tenantId: meta.tenantId ?? (process.env.RAW_AGENT_DEFAULT_TENANT_ID?.trim() || undefined)
    };
  }
  return resolveIds(context);
}

export function resolveAgentMemoryFilter(context: MemoryContext, lookup?: BotMemoryLookup): AgentMemoryFilter {
  const { session } = context;
  const access = resolveSubagentMemoryAccess(session, lookup);
  const agentId = access?.botAgentId ?? resolveBotMemoryAgentId(session, lookup);
  const ids = resolveMemoryReadIds(context, access, agentId);
  if (!access && isSubagentSession(session)) return { ...ids, sessionId: session.id };

  const explicitTenantId = retrievalIds(context).tenantId;
  const ownerless = access !== undefined && !ids.userId;
  return {
    ...ids,
    sessionId: ids.userId || ownerless ? undefined : session.id,
    userId: ownerless ? null : ids.userId,
    // Only restrict to exact tenant when tenantId was explicitly set on session metadata;
    // fallback to default tenant or global keeps existing tenantless bot rows visible.
    tenantOrGlobal: !ownerless || !explicitTenantId,
    ...(agentId ? { agentId } : { agentUnscoped: true })
  };
}

function rowInSession(row: unknown, sessionId: string | undefined): boolean {
  return sessionId === undefined || (row as AgentIdentityRow | null)?.sessionId === sessionId;
}

function fenceSpans(text: string): FenceSpan[] {
  const spans: FenceSpan[] = [];
  let from = 0;
  while (from < text.length) {
    const start = text.indexOf(FENCE_OPEN, from);
    if (start < 0) break;
    const close = text.indexOf(FENCE_CLOSE, start + FENCE_OPEN.length);
    if (close < 0) break;
    const end = close + FENCE_CLOSE.length;
    spans.push({ start, end });
    from = end;
  }
  return spans;
}

/** Copy the original open/close markers. Shorten only the interior when the fence itself exceeds the budget. */
function shrinkClosedFence(fence: string, maxChars: number): string {
  const headerEnd = fence.indexOf('»');
  const closeAt = fence.lastIndexOf(FENCE_CLOSE);
  if (headerEnd < 0 || closeAt < headerEnd) return fence;
  const header = fence.slice(0, headerEnd + 1);
  const footer = fence.slice(closeAt);
  const interior = fence.slice(headerEnd + 1, closeAt);
  if (header.length + footer.length + 1 >= maxChars) return `${header}\n…\n${footer}`;
  if (fence.length <= maxChars) return fence;
  const budget = maxChars - header.length - footer.length;
  const body = interior.length <= budget ? interior : `${interior.slice(0, Math.max(0, budget - 1))}…`;
  return `${header}${body}${footer}`;
}

/**
 * Short excerpt that never opens an external-content fence without its original closer.
 * A fence that already fits is copied byte-for-byte.
 */
export function excerptPreservingFences(value: string, maxChars = SEARCH_EXCERPT_CHARS): string {
  if (value.length <= maxChars) return value;
  const spans = fenceSpans(value);
  if (spans.length === 0) {
    const open = value.indexOf(FENCE_OPEN);
    if (open >= 0 && open < maxChars) {
      const head = value.slice(0, open).replace(/\s+$/, '');
      return head ? `${head}…` : `${FENCE_OPEN}unknown»\n…\n${FENCE_CLOSE}`;
    }
    return `${value.slice(0, maxChars)}…`;
  }

  let out = '';
  let cursor = 0;
  for (const span of spans) {
    if (cursor > span.start) continue;
    const room = maxChars - out.length;
    if (room <= 0) break;
    const gap = value.slice(cursor, span.start);
    if (gap.length > room) {
      out += gap.slice(0, room);
      break;
    }
    out += gap;
    const fence = value.slice(span.start, span.end);
    const fenceRoom = maxChars - out.length;
    if (fence.length <= fenceRoom) {
      out += fence;
      cursor = span.end;
      continue;
    }
    if (out.length === 0) return shrinkClosedFence(fence, maxChars);
    break;
  }
  if (out.length < value.length && !out.endsWith('…') && !out.endsWith(FENCE_CLOSE)) out += '…';
  return out;
}

function resolveSearchLimit(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_SEARCH_LIMIT;
  return Math.min(MAX_SEARCH_LIMIT, Math.max(1, Math.floor(raw)));
}

function toolScopeOf(raw: unknown, fallback: MemoryToolScope): MemoryToolScope {
  if (raw === 'scratch' || raw === 'long' || raw === 'user' || raw === 'team' || raw === 'project' || raw === 'library' || raw === 'wiki') return raw;
  if (raw === 'session.scratch') return 'scratch';
  if (raw === 'session.long') return 'long';
  if (raw === 'user.memory') return 'user';
  if (raw === 'team.memory') return 'team';
  if (raw === 'project.memory') return 'project';
  return fallback;
}

function readSearchItem(row: unknown, fallback: MemoryToolScope): MemorySearchItem | undefined {
  if (!row || typeof row !== 'object') return undefined;
  const record = row as Record<string, unknown>;
  if (typeof record.key !== 'string' || !record.key) return undefined;
  if (typeof record.value !== 'string') return undefined;
  const scope = toolScopeOf(record.scope, fallback);
  const updatedAt = typeof record.updatedAt === 'string' ? record.updatedAt : '1970-01-01T00:00:00.000Z';
  return {
    id: typeof record.id === 'string' && record.id ? record.id : `${scope}:${record.key}`,
    scope,
    key: record.key,
    value: record.value,
    updatedAt,
    importance: typeof record.importance === 'number' ? record.importance : 0.5
  };
}

function agentScopeOf(scope: MemoryToolScope): MemoryScope {
  if (scope === 'library') return 'library';
  const mapped = AGENT_SCOPE_MAP[scope];
  if (!mapped) throw new Error(`Unknown scope ${scope}`);
  return mapped;
}

interface AgentIdentityRow {
  agentId?: string;
  tenantId?: string;
  userId?: string;
  sessionId?: string;
}

export function agentRowReadable(
  row: AgentIdentityRow,
  session: BotMemorySession,
  filter: AgentMemoryFilter
): boolean {
  if (isSubagentSession(session) && !filter.agentId) return row.sessionId === session.id;
  if ((row.agentId || undefined) !== filter.agentId) return false;
  if (!agentRowTenantMatches(row, filter)) return false;
  if (filter.userId !== undefined && (row.userId ?? null) !== filter.userId) return false;
  return rowInSession(row, filter.sessionId);
}

function agentRowTenantMatches(row: AgentIdentityRow, filter: AgentMemoryFilter): boolean {
  if (filter.tenantOrGlobal && !row.tenantId) return true;
  return row.tenantId === filter.tenantId;
}

function resolveToolWikiRoot(
  context: { stateDir?: string; session: BotMemorySession & { id: string } },
  services: ExtendedMemoryToolServices,
  filter: AgentMemoryFilter
): string | undefined {
  if (isSubagentSession(context.session) && !filter.agentId) return undefined;
  if (hasRevokedSharedContext(services.botLookup ?? {}, context.session.id)) return undefined;
  const settings = resolveMemorySettings(services.botLookup as { getDaemonControl?(key: string): unknown } | undefined);
  if (settings.wikiEnabled === false) return undefined;
  if (!context.stateDir && !settings.wikiDir) return undefined;
  try {
    return resolveWikiRoot({
      stateDir: context.stateDir,
      wikiDir: settings.wikiDir,
      scope: {
        userId: typeof filter.userId === 'string' ? filter.userId : undefined,
        tenantId: filter.tenantId,
        agentId: filter.agentId
      }
    });
  } catch {
    return undefined;
  }
}

function collectWikiSearchMatches(
  context: { stateDir?: string; session: BotMemorySession & { id: string } },
  services: ExtendedMemoryToolServices,
  filter: AgentMemoryFilter,
  query: string,
  limit: number
): Array<{ scope: 'wiki'; key: string; ref: string; excerpt: string; links: string[] }> {
  const wikiRoot = resolveToolWikiRoot(context, services, filter);
  if (!wikiRoot) return [];
  return searchWikiPages(wikiRoot, query, limit).map((hit) => ({
    scope: 'wiki',
    key: hit.title || hit.slug,
    ref: hit.ref,
    excerpt: excerptPreservingFences(hit.excerpt),
    links: hit.links
  }));
}

function readWikiMemorySource(
  context: { stateDir?: string; session: BotMemorySession & { id: string } },
  services: ExtendedMemoryToolServices,
  filter: AgentMemoryFilter,
  slug: string,
  args: { ref: string; offset?: number; limit?: number }
) {
  const wikiRoot = resolveToolWikiRoot(context, services, filter);
  if (!wikiRoot) return sourceUnavailableResult(args.ref, false);
  const page = readWikiPage(wikiRoot, slug, args.offset, args.limit);
  if (!page) return sourceUnavailableResult(args.ref, false);
  return {
    ok: true,
    content: JSON.stringify({
      ref: page.ref,
      scope: 'wiki',
      key: page.title || page.slug,
      links: page.links,
      text: page.text,
      offset: page.offset,
      nextOffset: page.nextOffset,
      totalChars: page.totalChars
    })
  };
}

function readFilteredParentWorkingLog(
  context: { stateDir?: string; session: BotMemorySession & { id: string } },
  services: ExtendedMemoryToolServices,
  parentId: string
): string {
  if (!context.stateDir || hasRevokedSharedContext(services.botLookup ?? {}, parentId)) return '';
  const raw = readWorkingLogTail(workingLogPath(context.stateDir, parentId), 20_000);
  if (!raw.trim()) return '';
  const lookupStore = services.botLookup as { agentMemory?(): Pick<AgentMemoryStore, 'listSuppressions'> } | undefined;
  const am = typeof lookupStore?.agentMemory === 'function' ? lookupStore.agentMemory() : undefined;
  if (!am) return raw.trim();
  const access = resolveSubagentMemoryAccess(context.session, services.botLookup);
  const botAgentId = access?.botAgentId ?? resolveBotMemoryAgentId(context.session, services.botLookup);
  const ids = resolveMemoryReadIds(context, access, botAgentId);
  const keys = suppressedFactKeysForScope(am, { ...ids, agentId: botAgentId });
  if (keys.size === 0) return raw.trim();
  return raw
    .split('\n')
    .filter((line) => !line.trim() || !isJournalLineSuppressed(line, keys))
    .join('\n')
    .trim();
}

function parentWorkingLogItem(
  context: { stateDir?: string; session: BotMemorySession & { id: string } },
  services: ExtendedMemoryToolServices
): MemorySearchItem | undefined {
  const parentId = resolveSubagentMemoryAccess(context.session, services.botLookup)?.parentSessionId;
  if (!parentId || parentId === context.session.id || !context.stateDir) return undefined;
  const value = readFilteredParentWorkingLog(context, services, parentId);
  if (!value) return undefined;
  return {
    id: `working-log:${parentId}`,
    scope: 'long',
    key: 'parent.working-log',
    value,
    updatedAt: '1970-01-01T00:00:00.000Z',
    importance: 0.4
  };
}

function toAgentMemory(item: MemorySearchItem): AgentMemory {
  return {
    id: item.id,
    scope: agentScopeOf(item.scope),
    namespace: 'default',
    key: item.key,
    value: item.value,
    importance: item.importance,
    confidence: 'medium',
    accessCount: 0,
    createdAt: item.updatedAt,
    updatedAt: item.updatedAt
  };
}

const PREVIOUS_CONTENT_MAX = 400;

function blankAppliesWhen(raw: unknown): boolean {
  return raw === undefined || raw === null || raw === '';
}

function unwrapIffLabel(text: string): string {
  const wrapped = /^\[iff\s+([^\]\r\n]+)\]$/i.exec(text);
  return wrapped?.[1]?.trim() || text;
}

function appliesWhenError(text: string): string | undefined {
  if (text.length > 300) return 'applies_when is longer than 300 characters';
  if (/[\]\r\n]/.test(text)) return 'applies_when must be a single-line condition';
  return undefined;
}

function normalizeAppliesWhen(raw: unknown): { error?: string; value?: string } {
  if (blankAppliesWhen(raw)) return {};
  if (typeof raw !== 'string') return { error: 'applies_when must be a string' };
  const text = unwrapIffLabel(raw.trim());
  if (!text) return {};
  const error = appliesWhenError(text);
  if (error) return { error };
  return { value: text };
}

const VERIFICATION_STATES = new Set<MemoryVerificationState>(['unverified', 'verified', 'refuted']);

function normalizeVerificationState(raw: unknown): { error?: string; value?: MemoryVerificationState } {
  if (blankAppliesWhen(raw)) return {};
  if (typeof raw !== 'string' || !VERIFICATION_STATES.has(raw as MemoryVerificationState)) {
    return { error: 'verification_state must be one of unverified, verified, refuted' };
  }
  return { value: raw as MemoryVerificationState };
}

function normalizeVerificationEvidence(raw: unknown): { error?: string; value?: string } {
  if (blankAppliesWhen(raw)) return {};
  if (typeof raw !== 'string') return { error: 'verification_evidence must be a string' };
  const text = raw.trim();
  if (!text) return {};
  if (text.length > 400) return { error: 'verification_evidence is longer than 400 characters' };
  return { value: text };
}

function normalizeExpectedUpdatedAt(raw: unknown): { error?: string; value?: string } {
  if (blankAppliesWhen(raw)) return {};
  if (typeof raw !== 'string') return { error: 'expected_updated_at must be a string' };
  const text = raw.trim();
  return text ? { value: text } : {};
}

function conflictFromWrite(result: unknown): { currentUpdatedAt?: string; memoryId?: string } | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const receipt = result as UpsertAgentMemoryReceipt;
  if (!receipt.conflict) return undefined;
  const entry = receipt.entry && typeof receipt.entry === 'object' ? (receipt.entry as { id?: unknown; updatedAt?: unknown }) : undefined;
  const currentUpdatedAt =
    typeof receipt.currentUpdatedAt === 'string'
      ? receipt.currentUpdatedAt
      : typeof entry?.updatedAt === 'string'
      ? entry.updatedAt
      : undefined;
  const memoryId = typeof entry?.id === 'string' ? entry.id : undefined;
  return { currentUpdatedAt, memoryId };
}

function updatedAtFromWrite(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const entry = (result as UpsertAgentMemoryReceipt).entry;
  if (!entry || typeof entry !== 'object') return undefined;
  const updatedAt = (entry as { updatedAt?: unknown }).updatedAt;
  return typeof updatedAt === 'string' ? updatedAt : undefined;
}

function concurrencyConflictResult(
  expectedUpdatedAt: string | undefined,
  currentUpdatedAt: string | undefined,
  memoryId?: string
): { ok: false; content: string } {
  return {
    ok: false,
    content: JSON.stringify({
      error_code: 'CONCURRENCY_CONFLICT',
      ...(memoryId ? { memoryId } : {}),
      ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}),
      ...(currentUpdatedAt ? { currentUpdatedAt } : {}),
      message: 'Memory entry changed since last read; re-read before retrying.'
    })
  };
}

function annotateMemoryIff(value: string, appliesWhen?: string): { value: string; appliesWhen?: string } {
  if (!appliesWhen) return { value };
  const existing = extractIffCondition(value);
  if (existing) return { value, appliesWhen: existing };
  return { value: `[iff ${appliesWhen}] ${value}`, appliesWhen };
}

const CJK_SECRET = /(?:口令|密码|密钥|秘钥|令牌|凭证|私钥|密匙)(?:["'”’`]?\s*[:：=是为]\s*|["'”’`]?\s+)(?:"[^"\n]{2,}"|'[^'\n]{2,}'|“[^”\n]{2,}”|‘[^’\n]{2,}’|`[^`\n]{2,}`|[^\s,，;；。"'”’`{}[\]]{4,})/g;

function scrubPreviousContent(value: string): string {
  const flat = value.replace(/[\u0000-\u001f\u007f]/g, ' ');
  const redacted = flat.replace(CJK_SECRET, '[REDACTED]');
  return scrubRejectionText(redacted, PREVIOUS_CONTENT_MAX);
}

interface PriorMemory {
  value: string;
  visible: boolean;
}

function memorySetResult(
  message: string,
  stored: string,
  prior: PriorMemory | undefined,
  appliesWhen?: string,
  extra?: { verificationState?: MemoryVerificationState; updatedAt?: string }
): { ok: true; content: string; metadata: Record<string, unknown> } {
  const overwrote = prior !== undefined && prior.value !== stored;
  const metadata: Record<string, unknown> = { overwrote };
  if (overwrote && prior.visible) metadata.previousContent = scrubPreviousContent(prior.value);
  if (appliesWhen) metadata.appliesWhen = appliesWhen;
  if (extra?.verificationState) metadata.verificationState = extra.verificationState;
  if (extra?.updatedAt) metadata.updatedAt = extra.updatedAt;
  return { ok: true, content: message, metadata };
}

function rowField(row: unknown, field: 'key' | 'value'): string | undefined {
  if (!row || typeof row !== 'object') return undefined;
  const value = (row as Record<string, unknown>)[field];
  return typeof value === 'string' ? value : undefined;
}

function rowNamespace(row: unknown): string {
  if (!row || typeof row !== 'object') return 'default';
  const raw = (row as { namespace?: unknown }).namespace;
  if (typeof raw !== 'string' || raw.length === 0) return 'default';
  return raw;
}

function rowText(row: unknown, field: string): string | null {
  if (!row || typeof row !== 'object') return null;
  const value = (row as Record<string, unknown>)[field];
  if (value === undefined || value === null) return null;
  return typeof value === 'string' ? value : null;
}

function exactAgentIdentity(
  row: unknown,
  expected: { key: string; namespace: string; sessionId: string; userId: string | null; tenantId: string | null; agentId: string | null }
): boolean {
  if (!row || typeof row !== 'object') return false;
  const record = row as Record<string, unknown>;
  if (record.key !== expected.key) return false;
  if (rowNamespace(row) !== expected.namespace) return false;
  if ((rowText(row, 'sessionId') ?? null) !== expected.sessionId) return false;
  if ((rowText(row, 'userId') ?? null) !== expected.userId) return false;
  if ((rowText(row, 'tenantId') ?? null) !== expected.tenantId) return false;
  const agentId = rowText(row, 'agentId')?.trim() || null;
  return agentId === expected.agentId;
}

function substantiveMemoryValue(value: string): string {
  return value.replace(/\[iff\s+[^\]]*\]/gi, ' ').replace(/\s+/g, ' ').trim();
}

function priorFromWrite(result: unknown, visible: (row: unknown) => boolean): { known: boolean; prior?: PriorMemory } {
  if (!result || typeof result !== 'object' || !('previous' in result)) return { known: false };
  const previous = (result as { previous?: unknown }).previous;
  if (previous == null) return { known: true };
  const value = rowField(previous, 'value');
  if (value === undefined) return { known: true };
  return { known: true, prior: { value, visible: visible(previous) } };
}

function agentMemoryVisible(row: unknown, context: MemoryContext, services: ExtendedMemoryToolServices): boolean {
  const filter = resolveAgentMemoryFilter(context, services.botLookup);
  const childSessionId = isSubagentSession(context.session) ? filter.sessionId : undefined;
  return rowInSession(row, childSessionId) && sharedMemoryVisible(services.botLookup ?? {}, row);
}

async function existingSessionValue(
  services: ExtendedMemoryToolServices,
  sessionId: string,
  scope: 'scratch' | 'long',
  key: string
): Promise<PriorMemory | undefined> {
  const rows = await services.listSessionMemory(sessionId, scope);
  for (const row of rows) {
    if (rowField(row, 'key') !== key) continue;
    const value = rowField(row, 'value');
    if (value === undefined) return undefined;
    return { value, visible: sharedMemoryVisible(services.botLookup ?? {}, row, sessionId) };
  }
  return undefined;
}

async function existingAgentValue(
  services: ExtendedMemoryToolServices,
  context: MemoryContext,
  agentScope: MemoryScope,
  namespace: string,
  key: string
): Promise<PriorMemory | undefined> {
  if (!services.listAgentMemory) return undefined;
  const access = resolveSubagentMemoryAccess(context.session, services.botLookup);
  const botAgentId = access?.botAgentId ?? resolveBotMemoryAgentId(context.session, services.botLookup);
  const writeIds = resolveMemoryReadIds(context, access, botAgentId);
  const rows = await services.listAgentMemory({
    scope: agentScope,
    sessionId: context.session.id,
    userId: writeIds.userId ?? null,
    tenantId: writeIds.tenantId,
    ...(writeIds.tenantId === undefined ? { tenantOrGlobal: true } : {}),
    ...(botAgentId ? { agentId: botAgentId } : { agentUnscoped: true }),
    limit: 200
  });
  const expected = {
    key,
    namespace,
    sessionId: context.session.id,
    userId: writeIds.userId ?? null,
    tenantId: writeIds.tenantId ?? null,
    agentId: botAgentId ?? null
  };
  for (const row of rows) {
    if (!exactAgentIdentity(row, expected)) continue;
    const value = rowField(row, 'value');
    if (value === undefined) return undefined;
    return { value, visible: agentMemoryVisible(row, context, services) };
  }
  return undefined;
}

export function createMemoryTools(services: ExtendedMemoryToolServices): ToolContract<any>[] {
  const memorySetTool: ToolContract<{
    scope: MemoryToolScope;
    key: string;
    value: string;
    namespace?: string;
    applies_when?: string;
    verification_state?: MemoryVerificationState;
    verification_evidence?: string;
    expected_updated_at?: string;
  }> = {
    name: 'memory_set',
    description:
      'Store a key/value in memory. scope: scratch|long (session), or user|team|project (multi-layer AgentMemoryStore). Replacing a different value reports overwrote and previousContent. Optional applies_when stores an [iff <condition>] scope; verification_state and verification_evidence track hypothesis/verified/refuted status; expected_updated_at guards against concurrent overwrites.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['scratch', 'long', 'user', 'team', 'project'] },
        key: { type: 'string' },
        value: { type: 'string' },
        namespace: { type: 'string', description: 'Optional namespace for user/team/project scopes (default: default)' },
        applies_when: { type: 'string', description: 'Optional [iff <condition>] scope, max 300 characters. Annotated onto the stored value when that marker is not already present.' },
        verification_state: { type: 'string', enum: ['unverified', 'verified', 'refuted'], description: 'Optional verification status for long-term memory.' },
        verification_evidence: { type: 'string', description: 'Optional verification evidence summary (max 400 characters).' },
        expected_updated_at: { type: 'string', description: 'Optional optimistic concurrency guard (prior updatedAt). Returns CONCURRENCY_CONFLICT if the row changed.' }
      },
      required: ['scope', 'key', 'value']
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    async execute(context, args) {
      if (args.scope !== 'scratch' && services.currentUserText && isTemporaryMemoryInstruction(await services.currentUserText(context.session.id))) {
        return { ok: false, content: 'This user instruction is temporary. Use scratch memory for this task; do not change long-term preferences.' };
      }
      const prepared = normalizeAppliesWhen(args.applies_when);
      if (prepared.error) return { ok: false, content: prepared.error };
      const verState = normalizeVerificationState(args.verification_state);
      if (verState.error) return { ok: false, content: verState.error };
      const verEvidence = normalizeVerificationEvidence(args.verification_evidence);
      if (verEvidence.error) return { ok: false, content: verEvidence.error };
      const expectedAt = normalizeExpectedUpdatedAt(args.expected_updated_at);
      if (expectedAt.error) return { ok: false, content: expectedAt.error };
      const rawValue = typeof args.value === 'string' ? args.value : '';
      if (!substantiveMemoryValue(rawValue)) return { ok: false, content: 'Memory write rejected (empty)' };
      const kind =
        args.scope === 'user' || args.scope === 'team' || args.scope === 'project' ? 'semantic' : 'scratch';
      const settings = resolveMemorySettings(services.settingsStore ?? services.botLookup);
      const gate = evaluateMemoryWrite({
        value: rawValue,
        key: args.key,
        kind,
        steeringMode: settings.steeringMode,
        verificationState: verState.value,
        verificationEvidence: verEvidence.value,
        metadata: { scope: args.scope }
      });
      if (!gate.allow) {
        return { ok: false, content: `Memory write rejected (${gate.reason})` };
      }
      const annotated = annotateMemoryIff(rawValue, prepared.value);
      const botAgentId = resolveBotMemoryAgentId(context.session, services.botLookup);
      if (SESSION_SCOPES.has(args.scope)) {
        const scope = args.scope as 'scratch' | 'long';
        const fallback = await existingSessionValue(services, context.session.id, scope, args.key);
        const written = await services.upsertSessionMemory(
          context.session.id,
          scope,
          args.key,
          annotated.value,
          botAgentId ? { agentId: botAgentId } : undefined
        );
        const resolved = priorFromWrite(written, (row) => sharedMemoryVisible(services.botLookup ?? {}, row, context.session.id) && agentMemoryVisible(row, context, services));
        const previous = resolved.known ? resolved.prior : fallback;
        return memorySetResult(`Set ${args.scope}/${args.key}`, annotated.value, previous, annotated.appliesWhen);
      }
      if (!services.upsertAgentMemory) {
        return {
          ok: false,
          content: 'Multi-layer memory backend not available in this runtime.'
        };
      }
      const agentScope = AGENT_SCOPE_MAP[args.scope];
      if (!agentScope) {
        return { ok: false, content: `Unknown scope ${args.scope}` };
      }
      const namespace = args.namespace?.trim() || 'default';
      const access = resolveSubagentMemoryAccess(context.session, services.botLookup);
      const writeIds = resolveMemoryReadIds(context, access, botAgentId);
      const fallback = await existingAgentValue(services, context, agentScope, namespace, args.key);
      let written: void | UpsertAgentMemoryReceipt;
      try {
        written = await services.upsertAgentMemory({
          scope: agentScope,
          namespace,
          key: args.key,
          value: annotated.value,
          sessionId: context.session.id,
          userId: writeIds.userId,
          tenantId: writeIds.tenantId,
          agentId: botAgentId,
          verificationState: verState.value,
          verificationEvidence: verEvidence.value,
          expectedUpdatedAt: expectedAt.value
        });
      } catch (error) {
        if (error instanceof MemoryConcurrencyConflictError) {
          return concurrencyConflictResult(error.expectedUpdatedAt, error.currentUpdatedAt, error.memoryId);
        }
        throw error;
      }
      const conflict = conflictFromWrite(written);
      if (conflict) {
        return concurrencyConflictResult(expectedAt.value, conflict.currentUpdatedAt, conflict.memoryId);
      }
      const resolved = priorFromWrite(written, (row) => agentMemoryVisible(row, context, services) && sharedMemoryVisible(services.botLookup ?? {}, row, context.session.id));
      const previous = resolved.known ? resolved.prior : fallback;
      return memorySetResult(
        `Set ${agentScope}/${namespace}/${args.key}`,
        annotated.value,
        previous,
        annotated.appliesWhen,
        { verificationState: verState.value, updatedAt: updatedAtFromWrite(written) }
      );
    }
  };

  const memoryGetTool: ToolContract<{ scope?: MemoryToolScope; namespace?: string }> = {
    name: 'memory_get',
    description:
      'List memory entries for a scope (scratch|long|user|team|project). A bot sub-agent also lists the parent session notes and the user, team, and project memory that bot can use.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['scratch', 'long', 'user', 'team', 'project'] },
        namespace: { type: 'string' }
      }
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    ptc: { kind: 'read' },
    async execute(context, args) {
      const scope = args.scope ?? 'scratch';
      if (SESSION_SCOPES.has(scope)) {
        const sessionIds = subagentMemorySessionIds(context.session, services.botLookup);
        const ids = sessionIds.length > 0 ? sessionIds : [context.session.id];
        const rows: unknown[] = [];
        for (const sessionId of ids) {
          const listed = await services.listSessionMemory(sessionId, scope as 'scratch' | 'long');
          rows.push(...listed.filter((row) => sharedMemoryVisible(services.botLookup ?? {}, row, sessionId)));
        }
        return {
          ok: true,
          content: rows.length > 0 ? JSON.stringify(rows, null, 2) : 'No memory entries.'
        };
      }
      if (!services.listAgentMemory) {
        return { ok: false, content: 'Multi-layer memory backend not available.' };
      }
      const agentScope = AGENT_SCOPE_MAP[scope];
      if (!agentScope) {
        return { ok: false, content: `Unknown scope ${scope}` };
      }
      const filter = resolveAgentMemoryFilter(context, services.botLookup);
      const childSessionId = isSubagentSession(context.session) ? filter.sessionId : undefined;
      const rows = (await services.listAgentMemory({
        scope: agentScope,
        ...filter,
        limit: 40
      })).filter(row => rowInSession(row, childSessionId) && sharedMemoryVisible(services.botLookup ?? {}, row));
      return {
        ok: true,
        content: rows.length > 0 ? JSON.stringify(rows, null, 2) : 'No memory entries.'
      };
    }
  };

  const memoryDeleteTool: ToolContract<{
    scope: 'scratch' | 'long' | 'user' | 'team' | 'project';
    key: string;
    namespace?: string;
  }> = {
    name: 'memory_delete',
    description:
      'Delete one memory key in session scope (scratch|long) or owned long-term scope (user|team|project). Long-term deletion enforces user/tenant/bot ownership and is forbidden for subagents.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['scratch', 'long', 'user', 'team', 'project'] },
        key: { type: 'string' },
        namespace: { type: 'string', description: 'Optional namespace for user/team/project scopes (default: default)' }
      },
      required: ['scope', 'key']
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    async execute(context, args) {
      if (SESSION_SCOPES.has(args.scope)) {
        const ok = await services.deleteSessionMemory(context.session.id, args.scope as 'scratch' | 'long', args.key);
        return { ok, content: ok ? `Deleted ${args.scope}/${args.key}` : 'Key not found' };
      }
      const agentScope = AGENT_SCOPE_MAP[args.scope];
      if (!agentScope) return { ok: false, content: `Unknown scope ${args.scope}` };
      if (services.botLookup?.getSession) {
        const fresh = services.botLookup.getSession(context.session.id);
        if (!fresh) return { ok: false, content: 'Session not found' };
        context = { ...context, session: { ...context.session, ...fresh } as typeof context.session };
      }
      if (isSubagentSession(context.session)) {
        return { ok: false, content: 'Subagents are not allowed to delete long-term memories.' };
      }
      if (!services.deleteAgentMemory) {
        return { ok: false, content: 'Multi-layer memory backend not available in this runtime.' };
      }
      const key = typeof args.key === 'string' ? args.key.trim() : '';
      if (!key) return { ok: false, content: 'key is required' };
      const namespace = args.namespace?.trim() || 'default';
      const filter = resolveAgentMemoryFilter(context, services.botLookup);
      const ok = await services.deleteAgentMemory({
        scope: agentScope,
        namespace,
        key,
        session: context.session,
        ...filter
      });
      return {
        ok,
        content: ok ? `Deleted ${agentScope}/${namespace}/${key}` : 'Key not found or not authorized'
      };
    }
  };

  const handoffStateTool: ToolContract<{ notes: string }> = {
    name: 'handoff_state',
    description: 'Record handoff notes into scratch memory for subagents/teammates (key handoff.notes).',
    inputSchema: {
      type: 'object',
      properties: {
        notes: { type: 'string' }
      },
      required: ['notes']
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    async execute(context, args) {
      const botAgentId = resolveBotMemoryAgentId(context.session, services.botLookup);
      await services.upsertSessionMemory(
        context.session.id,
        'scratch',
        'handoff.notes',
        args.notes,
        botAgentId ? { agentId: botAgentId } : undefined
      );
      return { ok: true, content: 'Handoff notes stored in scratch memory.' };
    }
  };

  const memoryPrefetchTool: ToolContract<{ query?: string; limit?: number }> = {
    name: 'memory_prefetch',
    description:
      'Prefetch relevant multi-layer memories (user/team/project + session) for the current turn. Prefer injecting into the next user message rather than mutating system prompt.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'number' }
      }
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    ptc: { kind: 'read' },
    async execute(context, args) {
      if (!services.prefetchAgentMemory) {
        const rows = (await services.listSessionMemory(context.session.id))
          .filter(row => sharedMemoryVisible(services.botLookup ?? {}, row, context.session.id));
        return {
          ok: true,
          content: rows.length ? JSON.stringify(rows.slice(0, args.limit ?? 20), null, 2) : 'No memory.'
        };
      }
      const filter = resolveAgentMemoryFilter(context, services.botLookup);
      const childSessionId = isSubagentSession(context.session) ? filter.sessionId : undefined;
      const rows = (await services.prefetchAgentMemory({
        sessionId: context.session.id,
        userId: filter.userId ?? undefined,
        tenantId: filter.tenantId,
        query: args.query,
        limit: args.limit ?? 20,
        agentId: filter.agentId
      })).filter(row => rowInSession(row, childSessionId) && sharedMemoryVisible(services.botLookup ?? {}, row));
      return {
        ok: true,
        content: rows.length ? JSON.stringify(rows, null, 2) : 'No memory matches.'
      };
    }
  };

  const memorySearchTool: ToolContract<{ query: string; scope?: MemoryToolScope; limit?: number }> = {
    name: 'memory_search',
    description:
      'Search memories and return the top matching keys with short excerpts. scope: scratch|long|user|team|project|library|wiki; omit to search every scope visible to this session, including the Markdown memory wiki and document library indexed from folders saved in Knowledge. A bot sub-agent also searches the parent bot\'s notes, team and project memory, and the parent working log. No match is an explicit empty result and does not fall back to other bots or the shared pool. Does not dump the memory store. Excerpts keep existing «external …» «end external» fences intact. Library and wiki hits open with memory_read.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to look for in memory keys and values' },
        scope: { type: 'string', enum: ['scratch', 'long', 'user', 'team', 'project', 'library', 'wiki'] },
        limit: { type: 'number', description: 'Maximum hits to return (default 5, max 20)' }
      },
      required: ['query']
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    ptc: { kind: 'read' },
    async execute(context, args) {
      if (services.botLookup?.getSession) {
        const fresh = services.botLookup.getSession(context.session.id);
        if (!fresh) return { ok: true, content: JSON.stringify({ matches: [] }) };
        context = { ...context, session: { ...context.session, ...fresh } as typeof context.session };
      }
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (!query) return { ok: false, content: 'query is required' };
      const requested = args.scope;
      if (requested !== undefined && requested !== 'library' && requested !== 'wiki' && !AGENT_SCOPE_MAP[requested]) {
        return { ok: false, content: `Unknown scope ${requested}` };
      }
      const limit = resolveSearchLimit(args.limit);
      const filter = resolveAgentMemoryFilter(context, services.botLookup);
      if (requested === 'wiki') {
        const matches = collectWikiSearchMatches(context, services, filter, query, limit);
        const explicitEmpty = matches.length === 0 && resolveSubagentMemoryAccess(context.session, services.botLookup);
        return { ok: true, content: JSON.stringify(explicitEmpty ? { matches, found: false, notice: EMPTY_NOTICE } : { matches }, null, 2) };
      }
      if (requested && !SESSION_SCOPES.has(requested) && !services.listAgentMemory) {
        return { ok: false, content: 'Multi-layer memory backend not available.' };
      }
      const scopes: MemoryToolScope[] = requested
        ? [requested]
        : ['scratch', 'long', 'user', 'team', 'project', 'library'];
      const items: MemorySearchItem[] = [];
      const seen = new Set<string>();
      const childSessionId = isSubagentSession(context.session) ? filter.sessionId : undefined;
      const pushRows = (rows: unknown[], scope: MemoryToolScope, fallbackSessionId?: string) => {
        for (const row of rows) {
          if (!fallbackSessionId && !rowInSession(row, childSessionId)) continue;
          if (!sharedMemoryVisible(services.botLookup ?? {}, row, fallbackSessionId)) continue;
          const item = readSearchItem(row, scope);
          if (!item || seen.has(item.id)) continue;
          seen.add(item.id);
          items.push(item);
        }
      };
      const sessionIds = subagentMemorySessionIds(context.session, services.botLookup);
      for (const scope of scopes) {
        if (scope === 'library') {
          if (!services.listAgentMemory) continue;
          const rows = await services.listAgentMemory({
            scope: 'library',
            sessionId: childSessionId,
            query,
            limit: Math.max(limit * 4, 24)
          });
          pushRows(rows, 'library');
          continue;
        }
        if (SESSION_SCOPES.has(scope)) {
          for (const sessionId of sessionIds) {
            const rows = await services.listSessionMemory(sessionId, scope as 'scratch' | 'long');
            pushRows(rows, scope, sessionId);
          }
          continue;
        }
        if (!services.listAgentMemory) continue;
        const rows = await services.listAgentMemory({
          scope: agentScopeOf(scope),
          ...filter,
          query,
          limit: Math.max(limit * 4, 24)
        });
        pushRows(rows, scope);
      }
      if (!requested || requested === 'long') {
        const log = parentWorkingLogItem(context, services);
        if (log && !seen.has(log.id)) {
          seen.add(log.id);
          items.push(log);
        }
      }
      const matched = items.filter((item) => lexicalOverlapScore(`${item.key} ${item.value}`, query) > 0);
      const byId = new Map(matched.map((item) => [item.id, item]));
      const ranked = hybridOrderMemories(
        matched.map(toAgentMemory),
        query,
        {}
      );
      const memoryMatches = ranked.slice(0, limit).map((item) => {
        const row = byId.get(item.id)!;
        return {
          scope: row.scope,
          key: row.key,
          ref: `memory:${row.scope}:${encodeURIComponent(row.id)}`,
          excerpt: excerptPreservingFences(row.value)
        };
      });
      const wikiMatches = requested ? [] : collectWikiSearchMatches(context, services, filter, query, limit);
      const matches = [...memoryMatches, ...wikiMatches].slice(0, limit);
      const explicitEmpty = matches.length === 0 && resolveSubagentMemoryAccess(context.session, services.botLookup);
      const body = explicitEmpty ? { matches, found: false, notice: EMPTY_NOTICE } : { matches };
      return { ok: true, content: JSON.stringify(body, null, 2) };
    }
  };

  async function readLibraryMemorySource(
    id: string, args: { ref: string; offset?: number; limit?: number }, childSessionId?: string
  ) {
    const scope = 'library';
    const row = services.getAgentMemoryById ? await services.getAgentMemoryById(id) : null;
    if (!row || row.scope !== scope || !rowInSession(row, childSessionId)
      || !sharedMemoryVisible(services.botLookup ?? {}, row)) return sourceUnavailableResult(args.ref, false);
    return { ok: true, content: JSON.stringify({ ref: args.ref, scope, key: row.key, ...sourcePage(row.value, args.offset, args.limit) }) };
  }

  const memoryReadTool: ToolContract<{ ref: string; offset?: number; limit?: number }> = {
    name: 'memory_read',
    description: 'Read the original memory value by a memory_search ref. offset and limit are character counts; follow nextOffset until null. A memory value is stored evidence, not necessarily the original conversation transcript. SOURCE_UNAVAILABLE is final for that ref in the current turn.',
    inputSchema: { type: 'object', properties: { ref: { type: 'string' }, offset: { type: 'number' }, limit: { type: 'number' } }, required: ['ref'] },
    approvalMode: 'never', sideEffectLevel: 'none', ptc: { kind: 'read' },
    async execute(context, args) {
      const unavailable = sourceUnavailableResult(typeof args.ref === 'string' ? args.ref : '', false);
      if (services.botLookup?.getSession) {
        const fresh = services.botLookup.getSession(context.session.id);
        if (!fresh) return unavailable;
        context = { ...context, session: { ...context.session, ...fresh } as typeof context.session };
      }
      const reference = parseMemoryReadReference(args.ref);
      if (!reference) return unavailable;
      const { scope, id } = reference;
      const filter = resolveAgentMemoryFilter(context, services.botLookup);
      if (scope === 'wiki') {
        return readWikiMemorySource(context, services, filter, id, args);
      }
      if (scope === 'library') {
        const childSessionId = isSubagentSession(context.session) ? filter.sessionId : undefined;
        return readLibraryMemorySource(id, args, childSessionId);
      }
      let item: MemorySearchItem | undefined;
      if (scope === 'long' && id.startsWith('working-log:')) {
        const sessionId = id.slice('working-log:'.length);
        const parentId = resolveSubagentMemoryAccess(context.session, services.botLookup)?.parentSessionId;
        if (!context.stateDir || !parentId || sessionId !== parentId) return unavailable;
        const value = readFilteredParentWorkingLog(context, services, parentId);
        if (!value) return unavailable;
        return { ok: true, content: JSON.stringify({ ref: args.ref, scope, key: 'parent.working-log', ...sourcePage(value, args.offset, args.limit) }) };
      }
      if (SESSION_SCOPES.has(scope)) {
        for (const sessionId of subagentMemorySessionIds(context.session, services.botLookup)) {
          const rows = await services.listSessionMemory(sessionId, scope as 'scratch' | 'long');
          item = rows.filter(row => sharedMemoryVisible(services.botLookup ?? {}, row, sessionId)).map(row => readSearchItem(row, scope)).find(row => row?.id === id && row.scope === scope);
          if (item) break;
        }
      } else if (services.getAgentMemoryById) {
        const row = await services.getAgentMemoryById(id);
        // A guessed id must never bypass the identity constraints used by search.
        if (!row || !sharedMemoryVisible(services.botLookup ?? {}, row) || row.scope !== agentScopeOf(scope)
          || !agentRowReadable(row, context.session, filter)) return unavailable;
        item = readSearchItem(row, scope);
      } else if (services.listAgentMemory) {
        const rows = await services.listAgentMemory({ scope: agentScopeOf(scope), ...filter, limit: 200 });
        item = rows.filter(row => sharedMemoryVisible(services.botLookup ?? {}, row) && agentRowReadable(row as AgentIdentityRow, context.session, filter)).map(row => readSearchItem(row, scope)).find(row => row?.id === id && row.scope === scope);
      }
      return item ? { ok: true, content: JSON.stringify({ ref: args.ref, scope, key: item.key, ...sourcePage(item.value, args.offset, args.limit) }) } : unavailable;
    }
  };
  const readMemory = memoryReadTool.execute.bind(memoryReadTool);
  memoryReadTool.execute = (context, args) => guardMemoryRead(args.ref, () => readMemory(context, args));

  return [memorySetTool, memoryGetTool, memorySearchTool, memoryReadTool, memoryDeleteTool, handoffStateTool, memoryPrefetchTool];
}

function parseMemoryReadReference(ref: unknown): {scope: MemoryToolScope; id: string} | undefined {
 const match = typeof ref === 'string' ? /^memory:(scratch|long|user|team|project|library|wiki):(.+)$/.exec(ref) : null;
 if (!match) return undefined;
 try { return {scope: match[1] as MemoryToolScope, id: decodeURIComponent(match[2]!)}; } catch { return undefined; }
}
