import type { ModelAdapter } from '../../types.js';
import { botCompactTokenThresholds } from '../bot-compact-policy.js';
import { resolveMaxContextTokens } from '../session-budget.js';

export const BOT_CONTEXT_SETTINGS_KEY = 'bot.contextSettings';

export interface BotContextSettings {
  fallbackContextTokens: number;
}

export interface ContextSettingsStore {
  getDaemonControl<T>(key: string): T | undefined;
  setDaemonControl?(key: string, value: unknown): void;
}

export interface BotWindowShape {
  systemPromptChars?: number;
  toolCount?: number;
  toolSchemaTokens?: number;
}

function savedFallback(store: ContextSettingsStore): number | undefined {
  const raw = store.getDaemonControl<BotContextSettings>(BOT_CONTEXT_SETTINGS_KEY);
  const tokens = raw?.fallbackContextTokens;
  if (typeof tokens !== 'number' || !Number.isSafeInteger(tokens) || tokens < 1024 || tokens > 10_000_000) {
    return undefined;
  }
  return tokens;
}

/** Operator-saved window, including 32768. Unset stays the model default (131072). */
export function readBotContextSettings(store: ContextSettingsStore): BotContextSettings {
  return { fallbackContextTokens: savedFallback(store) ?? resolveMaxContextTokens() };
}

export function writeBotContextSettings(store: ContextSettingsStore, value: unknown): BotContextSettings {
  const tokens = (value as BotContextSettings)?.fallbackContextTokens;
  if (!Number.isSafeInteger(tokens) || tokens < 1024 || tokens > 10_000_000) {
    throw new Error('fallbackContextTokens must be an integer between 1024 and 10000000');
  }
  const settings = { fallbackContextTokens: tokens };
  store.setDaemonControl?.(BOT_CONTEXT_SETTINGS_KEY, settings);
  return readBotContextSettings(store);
}

function declaredContextTokens(adapter: Partial<ModelAdapter> & { contextWindow?: number }): number | undefined {
  const declared = adapter.contextWindow;
  if (typeof declared === 'number' && Number.isSafeInteger(declared) && declared > 0) return declared;
  return undefined;
}

/**
 * Real model window. A declared adapter window wins. When the adapter omits
 * one, use an explicit saved size, else {@link resolveMaxContextTokens}.
 * Compact tiers are fractions of this window, not of the history remainder.
 */
export function resolveBotContextTokens(
  store: ContextSettingsStore,
  adapter: Partial<ModelAdapter> & { contextWindow?: number },
  env: NodeJS.ProcessEnv = process.env
): number {
  return declaredContextTokens(adapter) ?? savedFallback(store) ?? resolveMaxContextTokens(env);
}

export function resolveBotWindowBudget(
  store: ContextSettingsStore,
  adapter: Partial<ModelAdapter> & { contextWindow?: number },
  shape: BotWindowShape = {},
  env: NodeJS.ProcessEnv = process.env
) {
  const contextTokens = resolveBotContextTokens(store, adapter, env);
  const { structuredTokens, hygieneTokens } = botCompactTokenThresholds(contextTokens);
  const overhead =
    Math.ceil((shape.systemPromptChars ?? 0) / 4) +
    (shape.toolSchemaTokens ?? (shape.toolCount ?? 0) * 120);
  const reserve =
    Math.min(16_000, Math.floor(contextTokens * 0.2)) + Math.min(2_000, Math.floor(contextTokens * 0.05));
  const historyTokens = Math.max(1, contextTokens - overhead - reserve);
  return { contextTokens, historyTokens, structuredTokens, hygieneTokens };
}

const observedUpstreamLimits = new WeakMap<object, Map<string, number>>();

function observedLimitKey(
  sessionId: string,
  adapter: Partial<ModelAdapter> & { modelName?: string }
): string {
  return `${sessionId}::${adapter.name ?? ''}::${adapter.modelName ?? ''}`;
}

const UPSTREAM_LIMIT_PATTERNS: readonly RegExp[] = [
  /maximum\s+context\s+(?:length|window|size)\s*(?:is|of|:|=)?\s*(\d[\d,]*)/i,
  /context[_\s-]*(?:length|window|limit)\s*(?:is|of|:|=|exceeded\s*\(?\s*(?:limit|max(?:imum)?)?\s*[:=]?)?\s*(\d[\d,]*)/i,
  />\s*(\d[\d,]*)\s*(?:tokens?\s*)?(?:maximum|max|limit)/i,
  /(?:configured|max(?:imum)?|token)\s+limit\s*(?:of|is|:)?\s*(\d[\d,]*)/i
];

const NON_CONTEXT_LIMIT_RE =
  /\b(?:429|rate[\s_-]*limit(?:ed)?|too\s+many\s+requests|requests?\s+per\s+(?:sec(?:ond)?|min(?:ute)?|hour|day)|tokens?\s+per\s+(?:sec(?:ond)?|min(?:ute)?|hour|day)|tpm|rpm|tpd|rpd|quota\s+exceeded)\b/i;

const RATE_UNIT_AFTER_NUMBER_RE =
  /^\s*(?:tokens?\s+)?(?:per\s+(?:sec(?:ond)?|min(?:ute)?|hour|day)|\/\s*(?:s|sec|m|min|h|hr|d|day)|tpm|rpm|tpd|rpd)\b/i;

const CONTEXT_OVERFLOW_SIGNAL_RE =
  /context[\s_-]*(?:length|window|limit)|maximum\s+context|prompt\s+(?:is\s+)?too\s+long|input\s+is\s+too\s+long|exceeds?\s+(?:the\s+)?(?:model'?s?\s+)?(?:maximum\s+)?(?:context|token)\s+limit|too\s+many\s+tokens|payload\s+too\s+large|request\s+too\s+large|\b413\b/i;

/** Extracts an explicit context token ceiling reported by an upstream overflow error, if any. */
export function extractUpstreamContextLimit(error: unknown): number | undefined {
  const seen = new Set<object>();
  const texts: string[] = [];
  let sawNonOverflowStatus = false;
  const walk = (node: unknown, depth: number) => {
    if (node == null || depth > 12) return;
    if (typeof node === 'string') {
      texts.push(node);
      return;
    }
    if (typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    const rec = node as Record<string, unknown>;
    const status = typeof rec.status === 'number' ? rec.status : typeof rec.statusCode === 'number' ? rec.statusCode : undefined;
    if (status === 429 || status === 401 || status === 403 || (status !== undefined && status >= 500)) {
      sawNonOverflowStatus = true;
    }
    if (typeof rec.code === 'string' && /rate_limit|insufficient_quota/i.test(rec.code)) {
      sawNonOverflowStatus = true;
    }
    if (typeof rec.message === 'string') texts.push(rec.message);
    if (typeof rec.error === 'string') texts.push(rec.error);
    if (rec.error && typeof rec.error === 'object') walk(rec.error, depth + 1);
    if (rec.cause !== undefined) walk(rec.cause, depth + 1);
  };
  walk(error, 0);
  if (sawNonOverflowStatus) return undefined;
  const combined = texts.join('\n');
  if (NON_CONTEXT_LIMIT_RE.test(combined) || !CONTEXT_OVERFLOW_SIGNAL_RE.test(combined)) {
    return undefined;
  }
  let best: number | undefined;
  for (const text of texts) {
    for (const pattern of UPSTREAM_LIMIT_PATTERNS) {
      const match = pattern.exec(text);
      if (!match?.[1]) continue;
      const after = text.slice((match.index ?? 0) + match[0].length);
      if (RATE_UNIT_AFTER_NUMBER_RE.test(after)) continue;
      const parsed = Number.parseInt(match[1].replace(/,/g, ''), 10);
      if (Number.isSafeInteger(parsed) && parsed >= 1024 && parsed <= 10_000_000) {
        best = best === undefined ? parsed : Math.min(best, parsed);
      }
    }
  }
  return best;
}

/** Remember a smaller upstream-reported context ceiling for this session + adapter in memory. */
export function recordObservedUpstreamContextLimit(
  store: object,
  sessionId: string,
  adapter: Partial<ModelAdapter> & { modelName?: string },
  limit: number
): void {
  if (!Number.isSafeInteger(limit) || limit < 1024 || limit > 10_000_000) return;
  let perStore = observedUpstreamLimits.get(store);
  if (!perStore) {
    perStore = new Map();
    observedUpstreamLimits.set(store, perStore);
  }
  const key = observedLimitKey(sessionId, adapter);
  const existing = perStore.get(key);
  perStore.set(key, existing === undefined ? limit : Math.min(existing, limit));
}

export function getObservedUpstreamContextLimit(
  store: object,
  sessionId: string,
  adapter: Partial<ModelAdapter> & { modelName?: string }
): number | undefined {
  return observedUpstreamLimits.get(store)?.get(observedLimitKey(sessionId, adapter));
}

const pendingUndocumentedOverflows = new WeakMap<object, Set<string>>();

/** Record that upstream rejected this session with a context overflow without reporting a numeric ceiling. */
export function noteUndocumentedUpstreamOverflow(store: object, sessionId: string): void {
  let sessions = pendingUndocumentedOverflows.get(store);
  if (!sessions) {
    sessions = new Set();
    pendingUndocumentedOverflows.set(store, sessions);
  }
  sessions.add(sessionId);
}

/** One-shot read for the forced overflow recovery compaction immediately following an undocumented rejection. */
export function consumeUndocumentedUpstreamOverflow(store: object, sessionId: string): boolean {
  const sessions = pendingUndocumentedOverflows.get(store);
  if (!sessions || !sessions.has(sessionId)) return false;
  sessions.delete(sessionId);
  return true;
}

export function clearUndocumentedUpstreamOverflow(store: object, sessionId: string): void {
  pendingUndocumentedOverflows.get(store)?.delete(sessionId);
}

/** Adapter window projection narrowed by any upstream-reported context limit for this session. */
export function adapterForWindowBudget(
  store: object,
  sessionId: string,
  adapter: Partial<ModelAdapter> & { contextWindow?: number; modelName?: string }
): Partial<ModelAdapter> & { contextWindow?: number } {
  const observed = getObservedUpstreamContextLimit(store, sessionId, adapter);
  if (observed === undefined) return adapter;
  const declared = declaredContextTokens(adapter);
  const effective = declared !== undefined ? Math.min(declared, observed) : observed;
  return { contextWindow: effective };
}
