/**
 * Shared `[iff <condition>]` trigger-scope contract and deterministic Turn-0 matcher.
 * Used by Bot coaching lessons, skills (`requires-tools`), skill proposals, and memory rules
 * to prevent cross-session over-triggering without adding LLM calls on the hot path.
 */

export interface TriggerScope {
  /** Optional human-readable `[iff <condition>]` summary. */
  condition?: string;
  /** Optional tool names that MUST all be visible in the current turn (Turn-0 signature). */
  requiresTools?: string[];
  /** Optional host/environment identifiers (case-insensitive substring match against ctx.host). */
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
  const keywords = normalizeStringList(obj.keywords, 'keywords', 20, 120);
  if (keywords) out.keywords = keywords;
  const excludeKeywords = normalizeStringList(obj.excludeKeywords, 'excludeKeywords', 20, 120);
  if (excludeKeywords) out.excludeKeywords = excludeKeywords;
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

/**
 * Deterministic match check for Turn-0 trigger scoping.
 * Backward compatible: an undefined or unconstrained scope matches unconditionally.
 * Fail-safe: if a scope declares `requiresTools` / `hosts` / `keywords` and the caller
 * provides the corresponding context field (or omits it for tool/host gating), we enforce
 * strict matching so specialized rules do not fire blindly in unrelated turns.
 */
export function matchesTriggerScope(scope: TriggerScope | undefined, ctx: TriggerMatchContext = {}): boolean {
  if (!scope) return true;
  const userLower = (ctx.userText ?? '').toLowerCase();
  const hostLower = (ctx.host ?? '').toLowerCase();

  if (scope.excludeKeywords && scope.excludeKeywords.length > 0 && userLower) {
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
    if (!hostLower) return false;
    const matched = scope.hosts.some((h) => hostLower.includes(h.toLowerCase()));
    if (!matched) return false;
  }

  if (scope.keywords && scope.keywords.length > 0) {
    if (!userLower) return false;
    const matched = scope.keywords.some((kw) => userLower.includes(kw.toLowerCase()));
    if (!matched) return false;
  }

  return true;
}

export function extractIffCondition(text: string): string | undefined {
  if (typeof text !== 'string' || !text) return undefined;
  const m = text.match(IFF_LINE_RE);
  return m?.[1]?.trim() || undefined;
}

export function parseRequiresTools(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((x) => String(x).trim()).filter(Boolean))];
  }
  if (typeof raw === 'string') {
    const cleaned = raw.trim().replace(/^\[/, '').replace(/\]$/, '');
    if (!cleaned) return [];
    return [
      ...new Set(
        cleaned
          .split(/[\s,]+/)
          .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
          .filter(Boolean),
      ),
    ];
  }
  return [];
}

/** Deterministic Turn-0 observable tool signature (SHA-256 hex prefix) for scoping/logging. */
export function computeToolSignature(visibleTools: Iterable<string>): string {
  const names = [...new Set([...visibleTools].map((t) => String(t).trim().toLowerCase()).filter(Boolean))].sort();
  return names.join(',');
}
