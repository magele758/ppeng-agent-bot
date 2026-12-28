/**
 * Small helpers shared across SRE tools.
 *
 * - `httpJsonGet` / `httpJsonPost`: thin fetch wrappers with a timeout, JSON
 *   parsing, and uniform error reporting. Tools call these instead of raw
 *   `fetch` so error shape is consistent in the result content.
 * - `notConfigured`: returns the standard "env not set" payload shape so an
 *   agent immediately learns which variable to set rather than seeing a
 *   network error.
 * - `bearerQuery`: GET against a configured or caller-supplied base URL,
 *   keeping the configured token away from any other server.
 */

import type { ToolExecutionResult } from '@ppeng/agent-core';

const DEFAULT_TIMEOUT_MS = 15_000;

export function notConfigured(envVar: string, hint?: string): ToolExecutionResult {
  return {
    ok: false,
    content: `${envVar} is not configured.${hint ? ` ${hint}` : ''}`,
  };
}

/** Truncate stringified JSON so a noisy result page doesn't flood the model context. */
export function truncate(text: string, maxChars = 16_000): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... (truncated, original ${text.length} chars)`;
}

export interface JsonRequestOptions {
  url: string;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
  /** Authorization header value (e.g. "Token foo"); convenience over headers. */
  auth?: string;
}

export async function httpJson(opts: JsonRequestOptions): Promise<ToolExecutionResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const headers = new Headers(opts.headers ?? {});
  if (!headers.has('accept')) headers.set('accept', 'application/json');
  if (opts.auth && !headers.has('authorization')) headers.set('authorization', opts.auth);
  if (opts.body !== undefined && !headers.has('content-type')) headers.set('content-type', 'application/json');

  try {
    const res = await fetch(opts.url, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      return {
        ok: false,
        content: `HTTP ${res.status} ${res.statusText} from ${opts.url}\n${truncate(text, 4_000)}`,
      };
    }
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      return { ok: true, content: truncate(text) };
    }
    return { ok: true, content: truncate(JSON.stringify(parsed, null, 2)) };
  } catch (error) {
    if ((error as { name?: string }).name === 'AbortError') {
      return { ok: false, content: `Request timed out after ${opts.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms: ${opts.url}` };
    }
    return { ok: false, content: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Canonical `origin + path` of a base URL (no trailing slash), or undefined
 * unless it is a plain http(s) base. Userinfo, query and fragment are refused:
 * they can hide the real host or swallow the API path appended by the tool.
 */
export function canonicalBase(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return undefined;
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
}

export interface BearerQueryOptions {
  /** Caller-supplied base URL. Model-controlled, so never trusted with the token. */
  baseUrl?: string;
  /** Env var holding the configured base URL. */
  urlVar: string;
  /** Env var holding the optional bearer token for that configured server. */
  tokenVar: string;
  hint: string;
  path: string;
  params: Record<string, string>;
}

/**
 * GET `path` with the configured bearer token, attached only when the target is
 * the configured base URL. Any other base is queried without credentials.
 */
export async function bearerQuery(opts: BearerQueryOptions): Promise<ToolExecutionResult> {
  const configured = process.env[opts.urlVar]?.trim();
  const override = opts.baseUrl?.trim();
  const requested = override || configured;
  if (!requested) return notConfigured(opts.urlVar, opts.hint);
  const base = canonicalBase(requested);
  if (!base) {
    return {
      ok: false,
      content: `${override ? 'base_url' : opts.urlVar} must be an http(s) URL without credentials, query or fragment.`,
    };
  }

  const url = new URL(`${base}${opts.path}`);
  for (const [key, value] of Object.entries(opts.params)) url.searchParams.set(key, value);
  const token = process.env[opts.tokenVar];
  const trusted = Boolean(configured) && base === canonicalBase(configured!);
  const result = await httpJson({
    url: url.toString(),
    auth: token && trusted ? `Bearer ${token}` : undefined,
  });
  if (result.ok || !token || trusted) return result;
  return {
    ...result,
    content: `${result.content}\n(${opts.tokenVar} was not sent: base_url differs from ${opts.urlVar}.)`,
  };
}
