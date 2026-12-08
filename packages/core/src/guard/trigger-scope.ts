/**
 * Shared `[iff <condition>]` trigger-scope contract and deterministic Turn-0 matcher.
 * Used by Bot coaching lessons, skills (`requires-tools`), skill proposals, and memory rules
 * to prevent cross-session over-triggering without adding LLM calls on the hot path.
 */

import { createHash } from 'node:crypto';

export interface TriggerScope {
  /** Optional human-readable `[iff <condition>]` summary accompanying a structured constraint. */
  condition?: string;
  /** Optional tool names that MUST all be visible in the current turn (Turn-0 signature). */
  requiresTools?: string[];
  /** Optional host/environment identifiers (case-insensitive delimiter match against ctx.host). */
  hosts?: string[];
  /** Optional positive keywords (at least one must match ctx.userText when keywords is non-empty). */
  keywords?: string[];
  /** Optional negative keywords (if any matches ctx.userText, the rule is excluded). */
  excludeKeywords?: string[];
}

export interface TriggerMatchContext {
  userText?: string;
  visibleTools?: Iterable<string>;
  host?: string;
}

const IFF_LINE_RE = /\[iff\s+([^\]\r\n]{3,300})\]/i;
const TOOL_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;

function normalizeStringList(raw: unknown, field: string, maxItems = 16, maxLen = 120): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  const arr = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,\n]/) : null;
  if (!arr) throw new Error(`Invalid triggerScope.${field}`);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of arr) {
    if (typeof item !== 'string') throw new Error(`Invalid triggerScope.${field}`);
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (trimmed.length > maxLen) throw new Error(`triggerScope.${field} entry too long`);
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length > maxItems) throw new Error(`Too many triggerScope.${field} entries`);
  }
  return out.length > 0 ? out : undefined;
}

function keywordTooShort(keyword: string): boolean {
  if (/[\u4e00-\u9fff]/u.test(keyword)) return Array.from(keyword).length < 2;
  return keyword.replace(/[^A-Za-z0-9]/g, '').length < 3;
}

function normalizeKeywords(raw: unknown, field: 'keywords' | 'excludeKeywords'): string[] | undefined {
  const keywords = normalizeStringList(raw, field, 20);
  for (const keyword of keywords ?? []) {
    if (keywordTooShort(keyword)) throw new Error(`triggerScope.${field} entry too short`);
  }
  return keywords;
}

export function normalizeTriggerScope(raw: unknown): TriggerScope | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid triggerScope');
  }
  const obj = raw as Record<string, unknown>;
  const out: TriggerScope = {};
  if (obj.condition !== undefined && obj.condition !== null && obj.condition !== '') {
    if (typeof obj.condition !== 'string') throw new Error('Invalid triggerScope.condition');
    const c = obj.condition.trim();
    if (c.length > 300) throw new Error('triggerScope.condition too long');
    if (c) out.condition = c;
  }
  const requiresTools = normalizeStringList(obj.requiresTools, 'requiresTools', 16, 120);
  if (requiresTools) out.requiresTools = requiresTools;
  const hosts = normalizeStringList(obj.hosts, 'hosts', 12, 120);
  if (hosts) out.hosts = hosts;
  const keywords = normalizeKeywords(obj.keywords, 'keywords');
  if (keywords) out.keywords = keywords;
  const excludeKeywords = normalizeKeywords(obj.excludeKeywords, 'excludeKeywords');
  if (excludeKeywords) out.excludeKeywords = excludeKeywords;
  if (out.condition && !hasActiveTriggerConstraints(out)) {
    throw new Error('triggerScope.condition requires at least one structured constraint');
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function hasActiveTriggerConstraints(scope?: TriggerScope): boolean {
  if (!scope) return false;
  return Boolean(
    (scope.requiresTools && scope.requiresTools.length > 0) ||
    (scope.hosts && scope.hosts.length > 0) ||
    (scope.keywords && scope.keywords.length > 0) ||
    (scope.excludeKeywords && scope.excludeKeywords.length > 0),
  );
}

function matchesHost(host: string, expected: string): boolean {
  const escaped = expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9-])${escaped}(?:[^a-z0-9-]|$)`, 'i').test(host);
}

/**
 * Deterministic match check for Turn-0 trigger scoping.
 * Missing context fails a structured constraint. A legacy condition-only scope also fails.
 */
export function matchesTriggerScope(scope: TriggerScope | undefined, ctx: TriggerMatchContext = {}): boolean {
  if (!scope) return true;
  if (scope.condition && !hasActiveTriggerConstraints(scope)) return false;
  const userLower = (ctx.userText ?? '').trim().toLowerCase();

  if (scope.excludeKeywords && scope.excludeKeywords.length > 0) {
    if (!userLower) return false;
    for (const kw of scope.excludeKeywords) {
      if (userLower.includes(kw.toLowerCase())) return false;
    }
  }

  if (scope.requiresTools && scope.requiresTools.length > 0) {
    if (!ctx.visibleTools) return false;
    const visible = new Set<string>();
    for (const t of ctx.visibleTools) {
      const s = String(t).trim().toLowerCase();
      if (s) visible.add(s);
    }
    for (const req of scope.requiresTools) {
      if (!visible.has(req.toLowerCase())) return false;
    }
  }

  if (scope.hosts && scope.hosts.length > 0) {
    const host = ctx.host ?? '';
    if (!host) return false;
    const matched = scope.hosts.some((h) => matchesHost(host, h));
    if (!matched) return false;
  }

  if (scope.keywords && scope.keywords.length > 0) {
    if (!userLower) return false;
    const matched = scope.keywords.some((kw) => userLower.includes(kw.toLowerCase()));
    if (!matched) return false;
  }

  return true;
}

/** Comparison form of a validated iff condition, preserving the full condition. */
export function canonicalizeIffCondition(iff: string | undefined): string | undefined {
  return iff?.replace(/\s+/g, ' ').trim().toLowerCase() || undefined;
}

export function extractIffCondition(text: string): string | undefined {
  if (typeof text !== 'string' || !text) return undefined;
  return text.match(IFF_LINE_RE)?.[1]?.trim() || undefined;
}

export function parseRequiresTools(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((x) => String(x).trim()).filter(Boolean))];
  }
  if (typeof raw === 'string') {
    const cleaned = raw.trim().replace(/^\[(.*)\]$/s, '$1');
    if (/[\[\]]/.test(cleaned)) return [];
    const names = cleaned.split(/[\s,]+/).map((token) => token.replace(/^(['"])(.*)\1$/, '$2'));
    return [...new Set(names.filter((name) => TOOL_NAME_RE.test(name)))];
  }
  return [];
}

/** Deterministic Turn-0 observable tool signature (SHA-256 hex prefix) for scoping/logging. */
export function computeToolSignature(visibleTools: Iterable<string>): string {
  const names = [...new Set([...visibleTools].map((t) => String(t).trim().toLowerCase()).filter(Boolean))].sort();
  return createHash('sha256').update(names.join(',')).digest('hex').slice(0, 16);
}
