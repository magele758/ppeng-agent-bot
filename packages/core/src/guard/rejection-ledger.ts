/**
 * Bounded, scrubbed, deduplicated Rejection Ledger (GUARD L_g primitive).
 * Stores refused skill/coaching edits with read-back cap (default 12) so proposers
 * do not repeat previously rejected edits verbatim while allowing refined `[iff]` scopes.
 */

import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const DEFAULT_REJECTION_LEDGER_CAP = 12;
export const MAX_REJECTION_EXCERPT_CHARS = 400;
export const MAX_REJECTION_DETAIL_CHARS = 240;

export interface RejectionLedgerEntry {
  at: string;
  scope: string;
  ruleHash: string;
  excerpt: string;
  reason: string;
  details?: string;
  signature?: string;
}

export interface RecordRejectionInput {
  scope: string;
  text: string;
  reason: string;
  details?: string;
  signature?: string;
  at?: string;
}

const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z0-9 ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]+PRIVATE KEY-----/gi,
  /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|xoxb|xoxp|xoxa|AKIA|ASIA)[A-Za-z0-9_\-]{12,}\b/g,
  /\bBearer\s+[A-Za-z0-9._\-+/=]{16,}\b/gi,
  /(?:api[_-]?key|token|secret|password|passwd|webhook)\s*[:=]\s*['"]?[A-Za-z0-9._\-+/=:@]{8,}['"]?/gi,
];

export function scrubRejectionText(raw: string, maxChars = MAX_REJECTION_EXCERPT_CHARS): string {
  let text = String(raw ?? '').replace(/\s+/g, ' ').trim();
  for (const re of SECRET_PATTERNS) {
    text = text.replace(re, '[REDACTED]');
  }
  if (text.length > maxChars) {
    text = `${text.slice(0, Math.max(0, maxChars - 1))}…`;
  }
  return text;
}

export function computeRuleHash(scope: string, text: string): string {
  const normalized = scrubRejectionText(text, 4000).toLowerCase();
  return createHash('sha256').update(`${scope.trim().toLowerCase()}\0${normalized}`).digest('hex');
}

export function buildRejectionEntry(input: RecordRejectionInput): RejectionLedgerEntry {
  const scope = String(input.scope || 'global').trim();
  const excerpt = scrubRejectionText(input.text, MAX_REJECTION_EXCERPT_CHARS);
  const reason = scrubRejectionText(input.reason || 'rejected', 80);
  const details = input.details ? scrubRejectionText(input.details, MAX_REJECTION_DETAIL_CHARS) : undefined;
  const signature = input.signature ? scrubRejectionText(input.signature, 120) : undefined;
  return {
    at: input.at || new Date().toISOString(),
    scope,
    ruleHash: computeRuleHash(scope, input.text),
    excerpt,
    reason,
    ...(details ? { details } : {}),
    ...(signature ? { signature } : {}),
  };
}

export function dedupeAndCapEntries(
  entries: RejectionLedgerEntry[],
  cap = DEFAULT_REJECTION_LEDGER_CAP,
): RejectionLedgerEntry[] {
  const byHash = new Map<string, RejectionLedgerEntry>();
  for (const entry of entries) {
    if (!entry || !entry.ruleHash) continue;
    // Re-insert so the most recent timestamp/order stays at the end.
    byHash.delete(entry.ruleHash);
    byHash.set(entry.ruleHash, entry);
  }
  const ordered = [...byHash.values()];
  return cap > 0 && ordered.length > cap ? ordered.slice(ordered.length - cap) : ordered;
}

export function formatRejectionLedgerForPrompt(
  entries: RejectionLedgerEntry[],
  maxEntries = DEFAULT_REJECTION_LEDGER_CAP,
): string {
  const active = dedupeAndCapEntries(entries, maxEntries);
  if (active.length === 0) return '';
  const lines = [
    'Previously rejected edits (do NOT repeat verbatim; refine with narrower [iff <condition>] scope if retrying):',
  ];
  for (const e of active) {
    const detail = e.details ? ` (${e.details})` : '';
    lines.push(`- [${e.reason}] ${e.excerpt}${detail}`);
  }
  return lines.join('\n');
}

export interface DaemonControlKV {
  getDaemonControl?<T>(key: string): T | undefined;
  setDaemonControl(key: string, value: unknown): void;
}

export class DaemonControlRejectionLedger {
  private readonly store: DaemonControlKV;
  private readonly cap: number;

  constructor(store: DaemonControlKV, cap = DEFAULT_REJECTION_LEDGER_CAP) {
    this.store = store;
    this.cap = cap;
  }

  private storageKey(namespace: string): string {
    return `guard_rejection_ledger:${namespace}`;
  }

  list(namespace: string, limit = this.cap): RejectionLedgerEntry[] {
    const raw = this.store.getDaemonControl?.<RejectionLedgerEntry[]>(this.storageKey(namespace));
    if (!Array.isArray(raw)) return [];
    return dedupeAndCapEntries(raw, limit);
  }

  record(namespace: string, input: RecordRejectionInput): RejectionLedgerEntry {
    const entry = buildRejectionEntry(input);
    const next = dedupeAndCapEntries([...this.list(namespace, this.cap * 2), entry], this.cap);
    this.store.setDaemonControl(this.storageKey(namespace), next);
    return entry;
  }

  hasMatch(namespace: string, scope: string, text: string): RejectionLedgerEntry | undefined {
    const hash = computeRuleHash(scope, text);
    return this.list(namespace, this.cap).find((e) => e.ruleHash === hash);
  }
}

export class FileRejectionLedger {
  private readonly filePath: string;
  private readonly cap: number;

  constructor(filePath: string, cap = DEFAULT_REJECTION_LEDGER_CAP) {
    this.filePath = filePath;
    this.cap = cap;
  }

  list(scopeFilter?: string, limit = this.cap): RejectionLedgerEntry[] {
    if (!existsSync(this.filePath)) return [];
    let raw = '';
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch {
      return [];
    }
    const parsed: RejectionLedgerEntry[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed) as RejectionLedgerEntry;
        if (obj && typeof obj.ruleHash === 'string' && typeof obj.scope === 'string') {
          if (!scopeFilter || obj.scope === scopeFilter || obj.scope.startsWith(`${scopeFilter}:`)) {
            parsed.push(obj);
          }
        }
      } catch {
        // Ignore corrupted trailing lines so ledger never breaks runtime.
      }
    }
    return dedupeAndCapEntries(parsed, limit);
  }

  record(input: RecordRejectionInput): RejectionLedgerEntry {
    const entry = buildRejectionEntry(input);
    mkdirSync(dirname(this.filePath), { recursive: true });
    // Compact when file grows beyond 4x cap while keeping append-only semantics on small files.
    const existing = this.list(undefined, this.cap * 4);
    const merged = dedupeAndCapEntries([...existing, entry], this.cap * 3);
    if (existing.length >= this.cap * 3) {
      const tmp = `${this.filePath}.tmp.${process.pid}`;
      writeFileSync(tmp, `${merged.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
      renameSync(tmp, this.filePath);
    } else {
      appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, 'utf8');
    }
    return entry;
  }

  hasMatch(scope: string, text: string): RejectionLedgerEntry | undefined {
    const hash = computeRuleHash(scope, text);
    return this.list(scope, this.cap).find((e) => e.ruleHash === hash);
  }
}
