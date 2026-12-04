import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import { NextResponse, type NextRequest } from 'next/server.js';
import {
  copyProxyResponseHeaders,
  daemonBaseUrl,
  daemonProxyErrorMessage,
  proxyHeadersForStream
} from '@/lib/daemon-proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function headersToRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

function incomingToHeaders(raw: IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else if (typeof value === 'string') {
      headers.set(key, value);
    }
  }
  return headers;
}

function isEarlyUpstreamClose(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === 'ECONNRESET' || code === 'EPIPE' || code === 'ERR_STREAM_PREMATURE_CLOSE';
}

function collectUpstreamBody(res: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    res.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    res.on('end', () => resolve(Buffer.concat(chunks)));
    res.on('error', reject);
  });
}

function stopSourcePipe(body: Readable, req: ReturnType<typeof httpRequest>): void {
  body.unpipe(req);
  body.destroy();
}

function toUpstreamResult(res: IncomingMessage, payload: Buffer): { status: number; headers: Headers; payload: Buffer } {
  return {
    status: res.statusCode ?? 502,
    headers: copyProxyResponseHeaders(incomingToHeaders(res.headers)),
    payload
  };
}

function maybeStopPipeOnErrorStatus(res: IncomingMessage, body: Readable, req: ReturnType<typeof httpRequest>): void {
  if ((res.statusCode ?? 502) >= 400) stopSourcePipe(body, req);
}

function forwardStreamToDaemon(
  target: URL,
  headers: Record<string, string>,
  body: Readable,
  signal?: AbortSignal
): Promise<{ status: number; headers: Headers; payload: Buffer }> {
  const transport = target.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    let settled = false;
    let responded = false;
    const failOnce = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const req = transport(target, { method: 'POST', headers }, async (res) => {
      responded = true;
      maybeStopPipeOnErrorStatus(res, body, req);
      try {
        const payload = await collectUpstreamBody(res);
        if (!settled) {
          settled = true;
          resolve(toUpstreamResult(res, payload));
        }
      } catch (err) {
        failOnce(err);
      }
    });
    const onAbort = () => {
      stopSourcePipe(body, req);
      req.destroy(new Error('client aborted upload'));
      failOnce(new Error('client aborted upload'));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('error', (err) => {
      if (responded && isEarlyUpstreamClose(err)) return;
      failOnce(err);
    });
    req.on('close', () => {
      signal?.removeEventListener('abort', onAbort);
      if (!responded) failOnce(new Error('upstream closed before responding'));
    });
    body.on('error', (err) => req.destroy(err));
    body.pipe(req);
  });
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const { id } = await context.params;
  const base = daemonBaseUrl(process.env.DAEMON_PROXY_TARGET);
  const target = new URL(`${base}/api/sessions/${encodeURIComponent(id)}/attachments/stream${request.nextUrl.search}`);
  const outHeaders = proxyHeadersForStream(request.headers, {
    browserHost: request.headers.get('host'),
    nextHost: request.nextUrl.host,
    nextProtocol: request.nextUrl.protocol,
    authToken: process.env.RAW_AGENT_AUTH_TOKEN
  });
  const stream = request.body
    ? Readable.fromWeb(request.body as unknown as NodeWebReadableStream)
    : Readable.from([]);

  try {
    const upstream = await forwardStreamToDaemon(target, headersToRecord(outHeaders), stream, request.signal);
    return new NextResponse(new Uint8Array(upstream.payload), {
      status: upstream.status,
      headers: upstream.headers
    });
  } catch (err) {
    return NextResponse.json(
      { error: `daemon proxy failed: ${daemonProxyErrorMessage(err)}` },
      { status: 502 }
    );
  }
}
