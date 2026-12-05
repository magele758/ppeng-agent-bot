/**
 * Typed upstream failures thrown by the model adapters.
 *
 * Messages keep the historical text ("OpenAI stream failed 429: …") because
 * `classifyModelError` and existing logs parse it; the typed fields let retry
 * logic honor `Retry-After` without re-parsing strings.
 */

/** Non-2xx response before the first body byte. */
export class UpstreamHttpError extends Error {
  readonly status: number;
  /** Server-requested wait before retrying (`retry-after-ms` / `retry-after`), when present. */
  readonly retryAfterMs?: number;
  readonly requestId?: string;

  constructor(message: string, init: { status: number; retryAfterMs?: number; requestId?: string }) {
    super(message);
    this.name = 'UpstreamHttpError';
    this.status = init.status;
    if (init.retryAfterMs !== undefined) this.retryAfterMs = init.retryAfterMs;
    if (init.requestId) this.requestId = init.requestId;
  }
}

/**
 * The stream started (HTTP 200) but did not finish: an error event arrived
 * mid-stream, or the body ended before the provider's completion marker.
 */
export class UpstreamStreamError extends Error {
  readonly code?: string;

  constructor(message: string, code?: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'UpstreamStreamError';
    if (code) this.code = code;
  }
}

function nonNegative(n: number): number | undefined {
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : undefined;
}

/** `retry-after-ms` (OpenAI) wins; `retry-after` is delta-seconds or an HTTP date. */
export function parseRetryAfterMs(headers: Headers, now: number = Date.now()): number | undefined {
  const ms = headers.get('retry-after-ms');
  if (ms && ms.trim() !== '') return nonNegative(Number(ms));
  const raw = headers.get('retry-after')?.trim();
  if (!raw) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(raw)) return nonNegative(Number(raw) * 1000);
  const at = Date.parse(raw);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

export function upstreamHttpError(
  prefix: string,
  response: Response,
  bodyText: string,
  requestId: string | undefined
): UpstreamHttpError {
  const suffix = requestId ? ` (request_id=${requestId})` : '';
  return new UpstreamHttpError(`${prefix} ${response.status}: ${bodyText.slice(0, 300)}${suffix}`, {
    status: response.status,
    retryAfterMs: parseRetryAfterMs(response.headers),
    requestId
  });
}

/** Retry delay the error asks for, if it carries one. */
export function retryAfterMsOf(error: unknown): number | undefined {
  const value = (error as { retryAfterMs?: unknown } | null)?.retryAfterMs;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function describeStreamError(raw: unknown): { message: string; code?: string } {
  if (typeof raw === 'string') return { message: raw };
  const rec = (raw ?? {}) as Record<string, unknown>;
  const message = typeof rec.message === 'string' && rec.message ? rec.message : JSON.stringify(raw).slice(0, 300);
  const code = [rec.code, rec.type].find((v): v is string => typeof v === 'string' && v !== '');
  return code ? { message, code } : { message };
}

/** Error object a provider put in a 200 stream (`{"error": {...}}` / `response.error`). */
export function midStreamError(provider: string, raw: unknown): UpstreamStreamError {
  const { message, code } = describeStreamError(raw);
  const options = raw && typeof raw === 'object' ? { cause: raw } : undefined;
  return new UpstreamStreamError(`${provider} stream error${code ? ` (${code})` : ''}: ${message}`, code, options);
}

/** Body ended without the provider's completion marker: treat as a dropped connection. */
export function prematureStreamEnd(provider: string, marker: string): UpstreamStreamError {
  return new UpstreamStreamError(
    `${provider} stream ended before completion (connection closed without ${marker})`,
    'stream_incomplete'
  );
}

const MAX_ERROR_CHAIN_DEPTH = 12;

function errorHttpStatus(err: unknown, depth = 0, seen = new Set<object>()): number | undefined {
  if (!err || typeof err !== 'object' || depth > MAX_ERROR_CHAIN_DEPTH || seen.has(err)) return undefined;
  seen.add(err);
  const rec = err as Record<string, unknown>;
  for (const key of ['status', 'statusCode']) {
    const val = rec[key];
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (typeof val === 'string' && /^\d{3}$/.test(val.trim())) return Number(val.trim());
  }
  if (rec.response && typeof rec.response === 'object') {
    const nested = errorHttpStatus(rec.response, depth + 1, seen);
    if (nested !== undefined) return nested;
  }
  if (rec.error && typeof rec.error === 'object') {
    const nested = errorHttpStatus(rec.error, depth + 1, seen);
    if (nested !== undefined) return nested;
  }
  if ('cause' in rec) return errorHttpStatus(rec.cause, depth + 1, seen);
  return undefined;
}

function collectErrorTexts(
  err: unknown,
  depth = 0,
  seen = new Set<object>(),
  out: string[] = []
): string[] {
  if (err === null || err === undefined || depth > MAX_ERROR_CHAIN_DEPTH) return out;
  if (typeof err === 'string') {
    if (err.trim()) out.push(err);
    return out;
  }
  if (typeof err !== 'object' || seen.has(err)) return out;
  seen.add(err);
  if (err instanceof Error && err.message.trim()) {
    out.push(err.message);
  }
  const rec = err as Record<string, unknown>;
  for (const key of ['code', 'type', 'message']) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim() && !(err instanceof Error && key === 'message')) {
      out.push(val);
    }
  }
  if (typeof rec.error === 'string' && rec.error.trim()) {
    out.push(rec.error);
  } else if (rec.error && typeof rec.error === 'object') {
    collectErrorTexts(rec.error, depth + 1, seen, out);
  }
  if ('cause' in rec && rec.cause !== err) {
    collectErrorTexts(rec.cause, depth + 1, seen, out);
  }
  return out;
}

function collectErrorMessages(
  err: unknown,
  depth = 0,
  seen = new Set<object>(),
  out: string[] = []
): string[] {
  if (err === null || err === undefined || depth > MAX_ERROR_CHAIN_DEPTH) return out;
  if (typeof err === 'string') {
    if (err.trim()) out.push(err);
    return out;
  }
  if (typeof err !== 'object' || seen.has(err)) return out;
  seen.add(err);
  if (err instanceof Error && err.message.trim()) {
    out.push(err.message);
  }
  const rec = err as Record<string, unknown>;
  if (!(err instanceof Error) && typeof rec.message === 'string' && rec.message.trim()) {
    out.push(rec.message);
  }
  if (typeof rec.error === 'string' && rec.error.trim()) {
    out.push(rec.error);
  } else if (rec.error && typeof rec.error === 'object') {
    collectErrorMessages(rec.error, depth + 1, seen, out);
  }
  if ('cause' in rec && rec.cause !== err) {
    collectErrorMessages(rec.cause, depth + 1, seen, out);
  }
  return out;
}

const EXPLICIT_HTTP_STATUS_RE =
  /(?:^|[\s(])(?:http(?:\/[\d.]+)?(?:\s+(?:status|error))?|status(?:\s+code)?|failed\s+with)\s*[:=]?\s*([1-5]\d{2})\b|^([1-5]\d{2})(?:\s|$|[:,-])/i;

/**
 * Recognizes context/payload overflow errors across structured HTTP 413 statuses,
 * explicit HTTP 413 status prefixes/fields (e.g. `HTTP 413`, `HTTP error 413`),
 * SSE error codes/types across nested `error`/`cause` chains, plain-object messages,
 * and provider overflow phrases, without misclassifying stray "413" substrings in
 * non-413 HTTP errors, URL query params, or request IDs.
 */
export function isContextOverflowError(err: unknown): boolean {
  const status = errorHttpStatus(err);
  if (status === 413) return true;
  const texts = collectErrorTexts(err);
  const combined = texts.join(' ').toLowerCase();
  if (
    combined.includes('context_length') ||
    combined.includes('context length exceeded') ||
    combined.includes('prompt is too long') ||
    combined.includes('maximum context') ||
    combined.includes('payload too large') ||
    combined.includes('context window') ||
    combined.includes('exceeds token limit')
  ) {
    return true;
  }
  if (status !== undefined && status !== 413) return false;
  for (const msg of collectErrorMessages(err)) {
    const match = EXPLICIT_HTTP_STATUS_RE.exec(msg);
    if (match) return (match[1] ?? match[2]) === '413';
  }
  return false;
}
