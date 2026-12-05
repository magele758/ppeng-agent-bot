import type { DatabaseSync } from 'node:sqlite';
import type { AgentMemory } from './types.js';

export type MemorySuppressionReason = 'user_deleted' | 'evicted' | 'expired';

/** Capacity eviction stays blocked briefly so the same fact is not written back immediately. */
export const EVICTED_SUPPRESSION_TTL_MS = 6 * 60 * 60 * 1000;
/** Time-based expiry stays blocked for a day. User deletion never expires. */
export const EXPIRED_SUPPRESSION_TTL_MS = 24 * 60 * 60 * 1000;

export interface MemorySuppression {
  id: string;
  memory: AgentMemory;
  reason: MemorySuppressionReason;
  blockedCount: number;
  lastBlockedAt?: string;
  createdAt: string;
  /** Absent for user_deleted. Past values are ignored and deleted on lookup. */
  expiresAt?: string;
}

export class MemorySuppressedError extends Error {
  readonly reason: MemorySuppressionReason;
  constructor(reason: MemorySuppressionReason = 'user_deleted') {
    super('memory_suppressed');
    this.name = 'MemorySuppressedError';
    this.reason = reason;
  }
}

function suppressionReason(raw: unknown): MemorySuppressionReason {
  const reason = String(raw);
  if (reason === 'evicted' || reason === 'expired' || reason === 'user_deleted') return reason;
  return 'user_deleted';
}

export function ensureMemorySuppressionSchema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS memory_suppressions (
    id TEXT PRIMARY KEY, memory_json TEXT NOT NULL, reason TEXT NOT NULL,
    blocked_count INTEGER NOT NULL DEFAULT 0, last_blocked_at TEXT, created_at TEXT NOT NULL
  )`);
  const cols = db.prepare('PRAGMA table_info(memory_suppressions)').all() as Array<{ name: string }>;
  if (!cols.some((col) => col.name === 'expires_at')) {
    db.exec('ALTER TABLE memory_suppressions ADD COLUMN expires_at TEXT');
  }
}

// Deliberately conservative: equivalent preference phrasing, not broad fuzzy identity matches.
export function suppressionFactKey(value: string): string {
  return value.normalize('NFKC').trim()
    .replace(/^(?:用户决定|长期约定|用户偏好|用户职业\/身份)[:：]\s*/, '')
    .toLowerCase()
    .replace(/偏好|喜爱|喜欢/g, '喜欢')
    .replace(/简短|简明|简洁/g, '简洁')
    .replace(/答复|回复|回答/g, '回答')
    .replace(/使用中文|用中文/g, '中文')
    .replace(/[\s\p{P}]/gu, '')
    .replace(/回答(?:要|应当|应该)?简洁/g, '简洁回答');
}

export function sameSuppressionScope(
  suppressed: Pick<AgentMemory, 'scope'|'userId'|'tenantId'|'sessionId'|'agentId'>,
  candidate: Pick<AgentMemory, 'scope'|'userId'|'tenantId'|'sessionId'|'agentId'>
): boolean {
  // A legacy tenantless suppression (`!suppressed.tenantId`) also blocks migration writes into a default tenant,
  // while tenant-scoped suppressions remain strictly isolated per tenant.
  const tenantMatches = (suppressed.tenantId ?? '') === (candidate.tenantId ?? '') || !suppressed.tenantId;
  // Ownerless non-session rows (e.g. plain named subagents whose user/tenant/agent identity is cleared on write)
  // are isolated per sessionId just like session.* scopes.
  const sessionIsolated =
    suppressed.scope.startsWith('session.') ||
    (!suppressed.userId && !suppressed.tenantId && !suppressed.agentId && Boolean(suppressed.sessionId || candidate.sessionId));
  return suppressed.scope === candidate.scope && (suppressed.userId ?? '') === (candidate.userId ?? '') &&
    tenantMatches && (suppressed.agentId ?? '') === (candidate.agentId ?? '') &&
    (!sessionIsolated || (suppressed.sessionId ?? '') === (candidate.sessionId ?? ''));
}

export function readSuppressions(db: DatabaseSync): MemorySuppression[] {
  return db.prepare('SELECT * FROM memory_suppressions ORDER BY created_at DESC, id').all().map(row => ({
    id: String(row.id), memory: JSON.parse(String(row.memory_json)) as AgentMemory,
    reason: suppressionReason(row.reason), blockedCount: Number(row.blocked_count),
    lastBlockedAt: row.last_blocked_at ? String(row.last_blocked_at) : undefined, createdAt: String(row.created_at),
    expiresAt: row.expires_at ? String(row.expires_at) : undefined
  }));
}

export function suppressedFactKeysForScope(
  store: { listSuppressions?(): MemorySuppression[] } | undefined,
  scope: { userId?: string; tenantId?: string; agentId?: string }
): Set<string> {
  const keys = new Set<string>();
  if (!store || typeof store.listSuppressions !== 'function') return keys;
  const userId = scope.userId?.trim() || undefined;
  const tenantId = scope.tenantId?.trim() || undefined;
  const agentId = scope.agentId?.trim() || undefined;
  try {
    for (const row of store.listSuppressions()) {
      const m = row.memory;
      if (!m?.value) continue;
      if (!m.userId && !m.tenantId && !m.agentId && m.sessionId) continue;
      if ((m.userId ?? '') !== (userId ?? '')) continue;
      if ((m.agentId ?? '') !== (agentId ?? '')) continue;
      if (m.tenantId && m.tenantId !== tenantId) continue;
      const key = suppressionFactKey(m.value);
      if (key) keys.add(key);
    }
  } catch {
    /* fail-soft */
  }
  return keys;
}

export function isJournalLineSuppressed(line: string, suppressedKeys: ReadonlySet<string>): boolean {
  if (suppressedKeys.size === 0) return false;
  const trimmed = line.trim();
  if (!trimmed || /^#\s*梦境日记(?:\s|$)/.test(trimmed)) return false;
  const stripped = trimmed
    .replace(/^#+\s*/, '')
    .replace(/^-\s*(?:\([^)]+\)\s*)?/, '')
    .trim();
  if (!stripped) return false;
  const lineKey = suppressionFactKey(stripped);
  if (!lineKey) return false;
  if (suppressedKeys.has(lineKey)) return true;
  for (const key of suppressedKeys) {
    if (key.length >= 4 && lineKey.includes(key)) return true;
    if (lineKey.length >= 6 && key.includes(lineKey)) return true;
  }
  return false;
}

export function filterSuppressedJournalText(journal: string, suppressedKeys: ReadonlySet<string>): string {
  if (suppressedKeys.size === 0) return journal;
  return journal
    .split('\n')
    .filter((line) => !isJournalLineSuppressed(line, suppressedKeys))
    .join('\n');
}
