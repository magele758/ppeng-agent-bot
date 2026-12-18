import type { NextRequest } from 'next/server.js';
import { NextResponse } from 'next/server.js';
import {
  buildDaemonProxyHeaders,
  copyProxyResponseHeaders,
  daemonBaseUrl,
  daemonProxyErrorMessage
} from './lib/daemon-proxy.ts';

const CONSOLE_ENTRY_PATHS = new Set(['/', '/full']);

export const config = {
  matcher: ['/', '/full', '/pages/:path*', '/api/((?!sessions/[^/]+/attachments/stream$).*)']
};

/** 构建时 next.config rewrites 会固化目标；e2e 随机 daemon 端口必须在运行时解析 DAEMON_PROXY_TARGET */
export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (CONSOLE_ENTRY_PATHS.has(pathname)) {
    if (request.nextUrl.searchParams.has('labRetry')) {
      const target = request.nextUrl.clone();
      target.pathname = '/lab-recovery';
      target.searchParams.set('labEntry', pathname);
      return NextResponse.rewrite(target);
    }
    return NextResponse.next();
  }
  const base = daemonBaseUrl(process.env.DAEMON_PROXY_TARGET);
  const targetUrl = `${base}${request.nextUrl.pathname}${request.nextUrl.search}`;
  const headers = buildDaemonProxyHeaders(request.headers, {
    browserHost: request.headers.get('host'),
    nextHost: request.nextUrl.host,
    nextProtocol: request.nextUrl.protocol,
    authToken: process.env.RAW_AGENT_AUTH_TOKEN
  });

  const init: RequestInit = {
    method: request.method,
    headers,
    redirect: 'manual',
    signal: request.signal
  };

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    const body = await request.arrayBuffer();
    if (body.byteLength > 0) init.body = body;
  }

  try {
    const res = await fetch(targetUrl, init);
    const outHeaders = copyProxyResponseHeaders(res.headers);
    return new NextResponse(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers: outHeaders
    });
  } catch (err) {
    return NextResponse.json(
      { error: `daemon proxy failed: ${daemonProxyErrorMessage(err)}` },
      { status: 502 }
    );
  }
}
