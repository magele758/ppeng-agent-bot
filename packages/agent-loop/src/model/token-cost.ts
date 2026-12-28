/**
 * Token → USD cost estimate (observability). Pricing table is a coarse default;
 * override via RAW_AGENT_TOKEN_PRICE_JSON or per-model entries below.
 */

import type { TokenUsage } from '../types.js';

export interface TokenPricePerMillion {
  /** USD per 1M input tokens */
  input: number;
  /** USD per 1M output tokens */
  output: number;
  /** Optional: USD per 1M cached input tokens (defaults to input * 0.5) */
  cachedInput?: number;
}

/**
 * Coarse public-list price estimates (USD per 1M tokens) — not a billing authority.
 * Override via RAW_AGENT_TOKEN_PRICE_JSON for authoritative rates.
 */
export const DEFAULT_MODEL_PRICES: Record<string, TokenPricePerMillion> = {
  default: { input: 3, output: 15 },
  'gpt-4o': { input: 2.5, output: 10, cachedInput: 1.25 },
  'gpt-4o-mini': { input: 0.15, output: 0.6, cachedInput: 0.075 },
  'gpt-4.1': { input: 2, output: 8, cachedInput: 0.5 },
  'claude-sonnet-4': { input: 3, output: 15, cachedInput: 0.3 },
  'claude-3-5-sonnet': { input: 3, output: 15, cachedInput: 0.3 },
  'claude-haiku': { input: 0.8, output: 4, cachedInput: 0.08 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6, cachedInput: 0.1 },
  'gpt-4.1-nano': { input: 0.1, output: 0.4, cachedInput: 0.025 },
  'gpt-5': { input: 1.25, output: 10, cachedInput: 0.125 },
  'gpt-5-mini': { input: 0.25, output: 2, cachedInput: 0.025 },
  'gpt-5-nano': { input: 0.05, output: 0.4, cachedInput: 0.005 },
  'gpt-5.5': { input: 5, output: 30, cachedInput: 0.5 },
  'gpt-5.6': { input: 4, output: 20, cachedInput: 0.4 },
  'gpt-6.1': { input: 2, output: 10, cachedInput: 0.1 },
  'gpt-6.2': { input: 2, output: 10, cachedInput: 0.1 },
  'o3': { input: 2, output: 8, cachedInput: 0.5 },
  'o3-mini': { input: 1.1, output: 4.4, cachedInput: 0.55 },
  'o4-mini': { input: 1.1, output: 4.4, cachedInput: 0.275 },
  'claude-opus-4': { input: 15, output: 75, cachedInput: 1.5 },
  'claude-opus-5': { input: 4, output: 20, cachedInput: 0.4 },
  'claude-sonnet-5': { input: 2, output: 10, cachedInput: 0.1 },
  'claude-3-5-haiku': { input: 0.8, output: 4, cachedInput: 0.08 },
  'gemini-2.5-pro': { input: 1.25, output: 10, cachedInput: 0.125 },
  'gemini-2.5-flash': { input: 0.3, output: 2.5, cachedInput: 0.03 },
  'gemini-3': { input: 2, output: 10, cachedInput: 0.2 },
  'gemini-4': { input: 3, output: 15, cachedInput: 0.3 },
  'deepseek-v3': { input: 0.27, output: 1.1, cachedInput: 0.07 },
  'deepseek-v4': { input: 0.6, output: 2.4, cachedInput: 0.15 },
  'deepseek-v4-flash': { input: 0.15, output: 0.6, cachedInput: 0.04 },
  'deepseek-r1': { input: 0.55, output: 2.19, cachedInput: 0.14 },
  'deepseek-chat': { input: 0.27, output: 1.1, cachedInput: 0.07 },
  'deepseek-reasoner': { input: 0.55, output: 2.19, cachedInput: 0.14 },
  'kimi-k2': { input: 0.55, output: 2.2, cachedInput: 0.14 },
  'kimi-k3': { input: 0.3, output: 14, cachedInput: 0.075 },
  'glm-4': { input: 0.6, output: 2.2, cachedInput: 0.11 },
  'glm-5': { input: 1, output: 3.2, cachedInput: 0.2 },
  'grok-3': { input: 3, output: 15, cachedInput: 0.75 },
  'grok-4': { input: 2, output: 6, cachedInput: 0.5 },
  'qwen3': { input: 0.4, output: 1.6, cachedInput: 0.1 },
  'qwen4': { input: 1.5, output: 4.5, cachedInput: 0.25 }
};

export interface CostEstimate {
  /** Estimated USD for this usage blob */
  usd: number;
  model: string;
  price: TokenPricePerMillion;
}

function normalizeModelKey(model: string): string {
  return model.trim().toLowerCase();
}

export function resolveModelPrice(
  model: string | undefined,
  env: Record<string, string | undefined> = {}
): { model: string; price: TokenPricePerMillion } {
  const key = normalizeModelKey(model?.trim() || env.RAW_AGENT_MODEL_NAME || 'default') || 'default';
  const candidates = buildModelCandidates(key);
  const envTable = parseEnvPriceTable(env.RAW_AGENT_TOKEN_PRICE_JSON?.trim());
  if (envTable) {
    const matched = matchPriceTable(candidates, envTable) ?? envTable.default;
    if (matched) return { model: key, price: matched };
  }
  const resolved = matchPriceTable(candidates, DEFAULT_MODEL_PRICES) ?? DEFAULT_MODEL_PRICES.default!;
  return { model: key, price: resolved };
}

/** Pure: estimate USD from normalized TokenUsage. */
export function estimateUsageCostUsd(
  usage: TokenUsage,
  model?: string,
  env: Record<string, string | undefined> = {}
): CostEstimate {
  const { model: m, price } = resolveModelPrice(model, env);
  const cached = usage.cachedInputTokens ?? 0;
  const uncachedInput = Math.max(0, usage.inputTokens - cached);
  const cachedRate = price.cachedInput ?? price.input * 0.5;
  const usd =
    (uncachedInput / 1_000_000) * price.input +
    (cached / 1_000_000) * cachedRate +
    (usage.outputTokens / 1_000_000) * price.output;
  return { usd: Number(usd.toFixed(8)), model: m, price };
}

export function mergeCostUsd(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined && b === undefined) return undefined;
  return Number(((a ?? 0) + (b ?? 0)).toFixed(8));
}

const MODEL_BOUNDARY_CHARS = new Set(['-', '/', ':', '@', '.']);

function hasOwnKey(table: Record<string, TokenPricePerMillion>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(table, key);
}

function stripContextSuffix(key: string): string {
  const lastSlash = key.lastIndexOf('/');
  const lastAt = key.lastIndexOf('@');
  if (lastAt > 0 && lastAt > lastSlash) {
    return key.slice(0, lastAt);
  }
  return key;
}

function lastPathSegment(key: string): string {
  const lastSlash = key.lastIndexOf('/');
  if (lastSlash >= 0 && lastSlash < key.length - 1) {
    return key.slice(lastSlash + 1);
  }
  return key;
}

function buildModelCandidates(key: string): string[] {
  const lastSegment = lastPathSegment(key);
  const raw = [
    key,
    stripContextSuffix(key),
    lastSegment,
    stripContextSuffix(lastSegment)
  ];
  const seen = new Set<string>();
  for (const item of raw) {
    if (item) seen.add(item);
  }
  return [...seen];
}

function isSegmentedPrefixMatch(candidate: string, entryKey: string): boolean {
  if (candidate === entryKey) return true;
  if (!candidate.startsWith(entryKey)) return false;
  const nextChar = candidate[entryKey.length];
  return nextChar !== undefined && MODEL_BOUNDARY_CHARS.has(nextChar);
}

function findExactPrice(
  candidates: string[],
  table: Record<string, TokenPricePerMillion>
): TokenPricePerMillion | undefined {
  for (const candidate of candidates) {
    if (hasOwnKey(table, candidate)) return table[candidate];
  }
  return undefined;
}

function findPrefixPrice(
  candidates: string[],
  table: Record<string, TokenPricePerMillion>
): TokenPricePerMillion | undefined {
  const sortedKeys = Object.keys(table)
    .filter((n) => n !== 'default')
    .sort((a, b) => b.length - a.length);
  for (const candidate of candidates) {
    for (const entryKey of sortedKeys) {
      if (isSegmentedPrefixMatch(candidate, entryKey)) return table[entryKey];
    }
  }
  return undefined;
}

function matchPriceTable(
  candidates: string[],
  table: Record<string, TokenPricePerMillion>
): TokenPricePerMillion | undefined {
  return findExactPrice(candidates, table) ?? findPrefixPrice(candidates, table);
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isOptionalNonNegativeFiniteNumber(value: unknown): boolean {
  return value === undefined || isNonNegativeFiniteNumber(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidPriceEntry(value: unknown): value is TokenPricePerMillion {
  if (!isPlainRecord(value)) return false;
  return (
    isNonNegativeFiniteNumber(value.input) &&
    isNonNegativeFiniteNumber(value.output) &&
    isOptionalNonNegativeFiniteNumber(value.cachedInput)
  );
}

function parseJsonUnknown(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function collectValidPrices(parsed: Record<string, unknown>): Record<string, TokenPricePerMillion> {
  const table = Object.create(null) as Record<string, TokenPricePerMillion>;
  for (const [rawKey, value] of Object.entries(parsed)) {
    const norm = normalizeModelKey(rawKey);
    if (norm && isValidPriceEntry(value)) {
      table[norm] = value;
    }
  }
  return table;
}

function parseEnvPriceTable(raw: string | undefined): Record<string, TokenPricePerMillion> | undefined {
  if (!raw) return undefined;
  const parsed = parseJsonUnknown(raw);
  if (!isPlainRecord(parsed)) return undefined;
  return collectValidPrices(parsed);
}
