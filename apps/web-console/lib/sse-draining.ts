/**
 * Shared SSE draining reconnect helpers for blue-green handover.
 * Daemon drain frames use `event: draining` with `{ reason, graceMs }`.
 * Voice WebSocket drain frames use `{ type: 'draining', reason, graceMs }`.
 * Every function keeps cyclomatic complexity ≤ 5 (console 0% coverage ratchet).
 */

export const SSE_DRAINING_EVENT = 'draining';
export const DEFAULT_SSE_DRAIN_REASON = 'server_shutdown';
export const DEFAULT_SSE_DRAIN_JITTER_RATIO = 0.25;

export interface SseDrainNotice {
  reason: string;
  graceMs: number;
}

export interface SseDrainReconnectDelayOptions {
  attempt: number;
  baseMs: number;
  maxMs: number;
  jitterRatio?: number;
  random?: () => number;
}

export function isSseDrainingEventName(event: string): boolean {
  return event === SSE_DRAINING_EVENT;
}

export function parseSseDrainNotice(event: string, data: unknown): SseDrainNotice | undefined {
  const payload = coerceDrainPayload(data);
  if (isSseDrainingEventName(event)) return noticeFromUnknown(payload);
  if (isTypedDrainPayload(payload)) return noticeFromRecord(payload);
  return undefined;
}

export function computeSseDrainReconnectDelayMs(options: SseDrainReconnectDelayOptions): number {
  const baseMs = nonNegativeMs(options.baseMs);
  if (baseMs === 0) return 0;
  const maxMs = Math.max(baseMs, nonNegativeMs(options.maxMs));
  const exponential = drainExponentialDelayMs(options.attempt, baseMs, maxMs);
  return Math.min(maxMs, Math.round(exponential + drainJitterMs(exponential, options)));
}

export function nextSseDrainAttempt(attempt: number): number {
  return Math.max(0, Math.floor(finiteOrZero(attempt))) + 1;
}

function coerceDrainPayload(data: unknown): unknown {
  if (typeof data !== 'string') return data;
  return parseJsonUnknown(data);
}

function parseJsonUnknown(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isTypedDrainPayload(payload: unknown): payload is Record<string, unknown> {
  return isRecord(payload) && payload.type === SSE_DRAINING_EVENT;
}

function noticeFromUnknown(payload: unknown): SseDrainNotice {
  if (isRecord(payload)) return noticeFromRecord(payload);
  return { reason: DEFAULT_SSE_DRAIN_REASON, graceMs: 0 };
}

function noticeFromRecord(record: Record<string, unknown>): SseDrainNotice {
  return { reason: drainReason(record.reason), graceMs: finiteGraceMs(record.graceMs) };
}

function drainReason(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return DEFAULT_SSE_DRAIN_REASON;
  return value;
}

function finiteGraceMs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return value;
}

function finiteOrZero(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

function nonNegativeMs(value: number): number {
  return Math.max(0, finiteOrZero(value));
}

function drainExponentialDelayMs(attempt: number, baseMs: number, maxMs: number): number {
  const safeAttempt = Math.max(0, Math.floor(finiteOrZero(attempt)));
  return Math.min(maxMs, baseMs * (2 ** safeAttempt));
}

function drainJitterMs(exponential: number, options: SseDrainReconnectDelayOptions): number {
  return exponential * clampJitterRatio(options.jitterRatio) * unitRandom(options.random);
}

function clampJitterRatio(value: number | undefined): number {
  if (value === undefined) return DEFAULT_SSE_DRAIN_JITTER_RATIO;
  if (!Number.isFinite(value) || value < 0) return DEFAULT_SSE_DRAIN_JITTER_RATIO;
  return Math.min(1, value);
}

function unitRandom(random: (() => number) | undefined): number {
  const sample = (random ?? Math.random)();
  if (!Number.isFinite(sample)) return 0;
  return Math.min(1, Math.max(0, sample));
}
