import type { IncomingMessage, ServerResponse } from 'node:http';

const sseServerTrackers = new WeakMap<object, (response: ServerResponse<IncomingMessage>) => void>();

/** Register a per-HTTP-server hook invoked whenever `sseInit()` opens a stream. */
export function registerSseServerTracker(
  server: object,
  track: (response: ServerResponse<IncomingMessage>) => void
): void {
  sseServerTrackers.set(server, track);
}

export function json(response: ServerResponse<IncomingMessage>, status: number, body: unknown): void {
  response.statusCode = status;
  response.setHeader('content-type', 'application/json; charset=utf-8');
  response.end(JSON.stringify(body));
}

/**
 * Conditional GET helper: when client sends `If-None-Match` matching the
 * current `etag`, respond 304 with no body. Otherwise set `ETag` and let
 * the caller emit JSON via {@link json}.
 *
 * Usage:
 *   if (sendIfNotModified(request, response, etagFromState(version))) return;
 *   json(response, 200, body);
 */
export function sendIfNotModified(
  request: IncomingMessage,
  response: ServerResponse<IncomingMessage>,
  etag: string
): boolean {
  const ifNoneMatch = request.headers['if-none-match'];
  if (typeof ifNoneMatch === 'string' && ifNoneMatch === etag) {
    response.statusCode = 304;
    response.setHeader('etag', etag);
    response.end();
    return true;
  }
  response.setHeader('etag', etag);
  return false;
}

/** Build a weak ETag from a monotonic state version. */
export function etagFromState(version: number): string {
  return `W/"${version}"`;
}

export function sseInit(response: ServerResponse<IncomingMessage>): void {
  response.statusCode = 200;
  response.setHeader('content-type', 'text/event-stream; charset=utf-8');
  response.setHeader('cache-control', 'no-cache');
  response.setHeader('connection', 'keep-alive');
  response.setHeader('X-Accel-Buffering', 'no');
  response.flushHeaders?.();
  const server = (response.socket as { server?: object } | null)?.server;
  if (server) sseServerTrackers.get(server)?.(response);
}

function isSessionSseEvent(event: string): boolean {
  return event === 'session' || event === 'result';
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stripSessionRunLogs(session: Record<string, unknown>): Record<string, unknown> {
  const metadata = session.metadata;
  if (!isObjectRecord(metadata)) return session;
  if (!('eventLog' in metadata) && !('stepCheckpoints' in metadata)) return session;
  const { eventLog: _e, stepCheckpoints: _s, ...slim } = metadata;
  return { ...session, metadata: slim };
}

function slimSsePayload(event: string, data: unknown): unknown {
  if (!isSessionSseEvent(event) || !isObjectRecord(data)) return data;
  if (!isObjectRecord(data.session)) return data;
  const slim = stripSessionRunLogs(data.session);
  return slim === data.session ? data : { ...data, session: slim };
}

export function sseSend(
  response: ServerResponse<IncomingMessage>,
  event: string,
  data: unknown
): void {
  if (response.destroyed || response.writableEnded) return;
  try {
    response.write(`event: ${event}\ndata: ${JSON.stringify(slimSsePayload(event, data))}\n\n`);
  } catch {
    /* A disconnected client must not fail the run that is still writing. */
  }
}

export function html(response: ServerResponse<IncomingMessage>, status: number, body: string): void {
  response.statusCode = status;
  response.setHeader('content-type', 'text/html; charset=utf-8');
  response.setHeader('cache-control', 'no-store');
  response.setHeader(
    'content-security-policy',
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
  );
  response.end(body);
}
