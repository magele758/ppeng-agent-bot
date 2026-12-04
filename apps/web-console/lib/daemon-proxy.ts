/** Shared helpers for Next → daemon `/api/*` proxy (middleware + streaming route). */

export const LAB_PROXY_HEADER = 'x-ppeng-lab';
/** Must match `@ppeng/agent-core` `LAB_BROWSER_HOST_HEADER`. The real browser Host, not Next's bind address. */
export const LAB_BROWSER_HOST_HEADER = 'x-ppeng-browser-host';

/**
 * Former release-secret header. The proxy strips it and never sets it.
 * `Sec-Fetch-Site: same-origin` is forgeable, so it must not cause the Lab to
 * attach `RAW_AGENT_HUMAN_RELEASE_SECRET`. Draft release is a login session.
 */
export const HUMAN_RELEASE_HEADER = 'x-ppeng-human-release';

export const ATTACHMENT_STREAM_EXCLUDED_API_MATCHER =
  '/api/((?!sessions/[^/]+/attachments/stream$).*)';

export function isAttachmentStreamPathname(pathname: string): boolean {
  return /^\/api\/sessions\/[^/]+\/attachments\/stream$/.test(pathname);
}

export function daemonBaseUrl(envTarget?: string): string {
  const target = envTarget ?? 'http://127.0.0.1:37070';
  return target.replace(/\/$/, '');
}

export function stripHumanReleaseHeader(headers: Headers): void {
  headers.delete(HUMAN_RELEASE_HEADER);
}

const HOP_BY_HOP = [
  'connection',
  'content-length',
  'host',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade'
] as const;

export function sanitizeProxyHeaders(src: Headers): Headers {
  const headers = new Headers(src);
  for (const name of HOP_BY_HOP) headers.delete(name);
  return headers;
}

export function appendDaemonBearer(headers: Headers, rawToken?: string): void {
  const token = String(rawToken ?? '').trim();
  if (!token) return;
  if (headers.get('authorization')?.trim()) return;
  headers.set('authorization', `Bearer ${token}`);
}

export function appendLabForwardingHeaders(
  headers: Headers,
  browserHost: string | null,
  nextHost: string,
  nextProtocol: string
): void {
  headers.set(LAB_PROXY_HEADER, '1');
  if (browserHost) headers.set(LAB_BROWSER_HOST_HEADER, browserHost);
  else headers.delete(LAB_BROWSER_HOST_HEADER);
  const proto = nextProtocol.replace(/:$/, '');
  headers.set('x-forwarded-host', nextHost);
  headers.set('x-forwarded-proto', proto || 'http');
}

export interface DaemonProxyHeaderContext {
  browserHost: string | null;
  nextHost: string;
  nextProtocol: string;
  authToken?: string;
}

export function buildDaemonProxyHeaders(src: Headers, ctx: DaemonProxyHeaderContext): Headers {
  const headers = sanitizeProxyHeaders(src);
  appendDaemonBearer(headers, ctx.authToken);
  stripHumanReleaseHeader(headers);
  appendLabForwardingHeaders(headers, ctx.browserHost, ctx.nextHost, ctx.nextProtocol);
  return headers;
}

export function proxyHeadersForStream(src: Headers, ctx: DaemonProxyHeaderContext): Headers {
  const headers = buildDaemonProxyHeaders(src, ctx);
  const contentLength = src.get('content-length');
  if (contentLength) headers.set('content-length', contentLength);
  return headers;
}

/** Copy daemon response headers, preserving multiple Set-Cookie values. */
export function copyProxyResponseHeaders(res: Headers): Headers {
  const headers = sanitizeProxyHeaders(res);
  const getSetCookie = (res as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  if (typeof getSetCookie === 'function') {
    headers.delete('set-cookie');
    for (const cookie of getSetCookie.call(res)) {
      headers.append('set-cookie', cookie);
    }
  }
  return headers;
}

export function daemonProxyErrorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const cause =
    err instanceof Error && err.cause instanceof Error
      ? err.cause.message
      : err instanceof Error && err.cause
        ? String(err.cause)
        : '';
  return cause ? `${message} (${cause})` : message;
}
