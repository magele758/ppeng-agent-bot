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

function forwardStreamToDaemon(
  target: URL,
  headers: Record<string, string>,
  body: Readable
): Promise<{ status: number; headers: Headers; payload: Buffer }> {
  const transport = target.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = transport(
      target,
      { method: 'POST', headers },
      async (res) => {
        try {
          const payload = await collectUpstreamBody(res);
          settled = true;
          resolve({
            status: res.statusCode ?? 502,
            headers: copyProxyResponseHeaders(incomingToHeaders(res.headers)),
            payload
          });
        } catch (err) {
          if (!settled) reject(err);
        }
      }
    );
    req.on('error', (err) => {
      if (settled || isEarlyUpstreamClose(err)) return;
      settled = true;
      reject(err);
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
    const upstream = await forwardStreamToDaemon(target, headersToRecord(outHeaders), stream);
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
