import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  AuthStore,
  DEFAULT_REALTIME_VOICE_SETTINGS,
  HeuristicModelAdapter,
  RawAgentRuntime,
  httpStatusFromError
} from '@ppeng/agent-core';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { buildRoutePolicy } from '../dist/access/policy.js';
import { createDaemonApp } from '../dist/app.js';
import {
  attachShutdownController,
  GracefulShutdownController,
  MAX_SHUTDOWN_DELAY_MS,
  shutdownConfigFromEnv,
  type GracefulShutdownConfig
} from '../dist/graceful-shutdown.js';
import { json, sseInit } from '../dist/http-utils.js';
import { RealtimeVoiceBridgeManager } from '../dist/realtime-voice-bridge.js';
import { RealtimeVoiceWsServer } from '../dist/realtime-voice-ws.js';
import { realtimeVoiceRoutes } from '../dist/routes/realtime-voice.js';
import { Router } from '../dist/routing.js';

type TestHandler = (request: IncomingMessage, response: ServerResponse) => void | Promise<void>;

async function readBody(request: IncomingMessage): Promise<unknown> {
  let body = '';
  for await (const chunk of request) body += chunk.toString();
  return body ? JSON.parse(body) : {};
}

async function startDaemon(t: TestContext, config: Partial<GracefulShutdownConfig>) {
  const repoRoot = createTempDir(t, 'graceful-shutdown-');
  const runtime = new RawAgentRuntime({
    repoRoot,
    stateDir: join(repoRoot, 'state'),
    modelAdapter: new HeuristicModelAdapter()
  });
  const shutdown = new GracefulShutdownController(config);
  const testRoutes = new Map<string, TestHandler>();
  const server = createServer();
  t.after(async () => {
    try {
      await new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    } finally {
      await runtime.destroy();
    }
  });
  const app = createDaemonApp({
    runtime,
    authStore: new AuthStore(runtime.store.db),
    env: {},
    repoRoot,
    config: { storageCtx: {}, domainsMounted: [] },
    pkgName: 'graceful-shutdown-test',
    pkgVersion: '0.0.0',
    readBody,
    readBodyLimit: 1024,
    shutdownController: shutdown
  });
  server.on('request', async (request, response) => {
    try {
      const handler = testRoutes.get(request.url ?? '');
      if (handler) await handler(request, response);
      else if (!(await app.handle(request, response))) json(response, 404, { error: 'Not found' });
    } catch (error) {
      if (response.headersSent) response.destroy();
      else json(response, httpStatusFromError(error), { error: String(error) });
    }
  });
  attachShutdownController(server, shutdown);
  const listening = once(server, 'listening', { signal: t.signal });
  server.listen(0, '127.0.0.1');
  await listening;
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const request = (path: string, init?: RequestInit) => fetch(baseUrl + path, { signal: t.signal, ...init });
  return { runtime, shutdown, server, request, testRoutes };
}

function sseReader(response: Response): ReadableStreamDefaultReader<Uint8Array> {
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream\b/);
  assert.ok(response.body);
  return response.body.getReader();
}

async function readSseDrainNotice(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<unknown> {
  const decoder = new TextDecoder();
  let message = '';
  while (!message.includes('\n\n')) {
    const { done, value } = await reader.read();
    assert.equal(done, false, 'SSE stream ended before the drain notice');
    message += decoder.decode(value, { stream: true });
  }
  const [event, data] = message.split('\n');
  assert.equal(event, 'event: draining');
  assert.ok(data?.startsWith('data: '));
  return JSON.parse(data.slice('data: '.length));
}

async function openVoiceSocket(t: TestContext, url: string): Promise<WebSocket> {
  const socket = new WebSocket(url);
  t.signal.addEventListener('abort', () => socket.close(), { once: true });
  await once(socket, 'open', { signal: t.signal });
  return socket;
}

async function readUpgradeStatusLine(t: TestContext, wsUrl: string): Promise<string> {
  const url = new URL(wsUrl);
  const socket = connect({ host: url.hostname, port: Number(url.port), signal: t.signal });
  try {
    socket.write([
      `GET ${url.pathname}${url.search} HTTP/1.1`,
      `Host: ${url.host}`,
      'Connection: Upgrade',
      'Upgrade: websocket',
      'Sec-WebSocket-Version: 13',
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
      '',
      ''
    ].join('\r\n'));
    let response = '';
    for await (const chunk of socket) {
      response += chunk.toString();
      const newline = response.indexOf('\r\n');
      if (newline !== -1) return response.slice(0, newline);
    }
    assert.fail('WebSocket upgrade returned no HTTP status line');
  } finally {
    socket.destroy();
  }
}

test('shutdown configuration reads integer, nonnegative overrides and falls back on invalid values', () => {
  const defaults = { preDrainMs: 0, drainGraceMs: 5000 };
  assert.deepEqual(shutdownConfigFromEnv({}), defaults);
  assert.deepEqual(shutdownConfigFromEnv({
    RAW_AGENT_SHUTDOWN_PRE_DRAIN_MS: '150',
    RAW_AGENT_SHUTDOWN_GRACE_MS: '3000'
  }), { preDrainMs: 150, drainGraceMs: 3000 });
  assert.deepEqual(shutdownConfigFromEnv({ RAW_AGENT_SHUTDOWN_GRACE_MS: '0' }), {
    preDrainMs: 0,
    drainGraceMs: 0
  });
  for (const value of ['', ' ', 'invalid', '-1', '10.5', 'Infinity', '1e30', String(MAX_SHUTDOWN_DELAY_MS + 1)]) {
    assert.deepEqual(shutdownConfigFromEnv({
      RAW_AGENT_SHUTDOWN_PRE_DRAIN_MS: value,
      RAW_AGENT_SHUTDOWN_GRACE_MS: value
    }), defaults, `invalid delay: ${JSON.stringify(value)}`);
  }
  const sanitized = new GracefulShutdownController({ preDrainMs: -5, drainGraceMs: Number.POSITIVE_INFINITY });
  assert.deepEqual(sanitized.config, defaults);
  const capped = new GracefulShutdownController({ preDrainMs: 1e30, drainGraceMs: MAX_SHUTDOWN_DELAY_MS + 1 });
  assert.deepEqual(capped.config, defaults);
});

test('[AC:daemon-graceful-drain-phase1#AC-1] readiness immediately sheds traffic while health stays live', {
  timeout: 1500
}, async t => {
  const { request, shutdown, server } = await startDaemon(t, { preDrainMs: 150 });
  const healthy = await request('/api/readiness');
  assert.equal(healthy.status, 200);
  assert.equal((await healthy.json()).ready, true);

  const draining = shutdown.drain(server);
  const [readiness, health, summary] = await Promise.all([request('/api/readiness'), request('/api/health'), draining]);
  assert.equal(readiness.status, 503);
  assert.equal(readiness.headers.get('cache-control'), 'no-store');
  const body = await readiness.json();
  assert.equal(body.ready, false);
  assert.equal(body.draining, true);
  assert.equal(body.shuttingDown, true);
  assert.equal(body.checks.acceptingTraffic, false);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);
  assert.equal(summary.forced, false);
});

test('[AC:daemon-graceful-drain-phase1#AC-2] current and late SSE streams get the notice and exit early', {
  timeout: 1800
}, async t => {
  const { request, testRoutes, shutdown, server } = await startDaemon(t, { drainGraceMs: 3000 });
  const lateAccepted = Promise.withResolvers<void>();
  const startLateSse = Promise.withResolvers<void>();
  let activeResponse: ServerResponse | undefined;
  testRoutes.set('/test/sse', (_request, response) => {
    activeResponse = response;
    sseInit(response);
  });
  testRoutes.set('/test/late-sse', async (_request, response) => {
    lateAccepted.resolve();
    await startLateSse.promise;
    sseInit(response);
  });
  // The second HTTP request was accepted before the listener closed. Its
  // streaming response is opened only once the existing SSE has been notified.
  const active = sseReader(await request('/test/sse'));
  const lateResponse = request('/test/late-sse');
  void lateResponse.catch(() => {});
  try {
    await lateAccepted.promise;
    const notice = { reason: 'test shutdown', graceMs: 3000 };
    const draining = shutdown.drain(server, { reason: notice.reason });
    void draining.catch(() => {});
    assert.deepEqual(await readSseDrainNotice(active), notice);
    startLateSse.resolve();
    const late = sseReader(await lateResponse);
    assert.deepEqual(await readSseDrainNotice(late), notice);
    assert.ok(activeResponse);
    activeResponse.end();
    assert.equal((await active.read()).done, true);
    await late.cancel();

    const summary = await draining;
    assert.equal(summary.forced, false);
    assert.equal(summary.remainingSse, 0);
    assert.ok(summary.elapsedMs < 1500, `SSE drain took ${summary.elapsedMs} ms`);
  } finally {
    startLateSse.resolve();
  }
});

test('[AC:daemon-graceful-drain-phase1#AC-3] tickets and upgrades return 503 and an active voice socket drains early', {
  timeout: 1800
}, async t => {
  const sigtermListeners = process.listeners('SIGTERM');
  const wsServer = new RealtimeVoiceWsServer();
  let bridge: RealtimeVoiceBridgeManager | undefined;
  t.after(async () => {
    bridge?.destroy();
    await wsServer.destroy();
  });
  const { request, testRoutes, runtime, shutdown, server } = await startDaemon(t, {
    preDrainMs: 150,
    drainGraceMs: 3000
  });
  bridge = new RealtimeVoiceBridgeManager(runtime, {
    // The upstream model is idle. The browser-facing HTTP and WebSocket are real.
    webSocketFactory: () => Object.assign(new EventTarget(), {
      readyState: WebSocket.CONNECTING,
      send() {},
      close() {}
    })
  });
  const router = new Router({
    readBody,
    policy: buildRoutePolicy({ runtime, owners: runtime.store.resourceOwners() })
  }).addAll(realtimeVoiceRoutes(runtime, { bridge, wsServer, shutdownController: shutdown }));
  const session = runtime.store.createSession({ title: 'Drain test voice call', mode: 'chat', agentId: 'general' });
  const { callId } = bridge.start(session.id, {
    ...DEFAULT_REALTIME_VOICE_SETTINGS,
    enabled: true,
    endpointUrl: 'ws://127.0.0.1:8795/v1/realtime'
  });
  const ticketPath = `/api/sessions/${session.id}/realtime-voice/${callId}/ws-ticket`;
  testRoutes.set(ticketPath, async (req, res) => {
    assert.ok(await router.dispatch(req, res, new URL(ticketPath, 'http://daemon.local')));
  });
  const issueTicket = () => request(ticketPath, { method: 'POST' });
  const issued = await issueTicket();
  assert.equal(issued.status, 201);
  const { wsUrl } = await issued.json();
  const queued = await issueTicket();
  assert.equal(queued.status, 201);
  const { wsUrl: queuedUrl } = await queued.json();
  assert.deepEqual(process.listeners('SIGTERM'), sigtermListeners);
  assert.ok(!sigtermListeners.some(listener => listener.name === 'destroyActiveBridges'));

  const socket = await openVoiceSocket(t, wsUrl);
  assert.equal(shutdown.activeResourceCount(), 1);
  const notice = once(socket, 'message', { signal: t.signal });
  const draining = shutdown.drain(server, { reason: 'deploy' });
  void draining.catch(() => {});
  // The main HTTP listener is still available during pre-drain.
  const [refusedTicket, [message]] = await Promise.all([issueTicket(), notice]);
  assert.equal(refusedTicket.status, 503);
  await refusedTicket.json();
  assert.deepEqual(JSON.parse(message.data), { type: 'draining', callId, reason: 'deploy', graceMs: 3000 });
  assert.equal(await readUpgradeStatusLine(t, queuedUrl), 'HTTP/1.1 503 Service Unavailable');

  assert.equal(socket.readyState, WebSocket.OPEN);
  const closed = once(socket, 'close', { signal: t.signal });
  socket.close(1000, 'Complete');
  await closed;
  const summary = await draining;
  assert.equal(summary.forced, false);
  assert.equal(summary.remainingResources, 0);
  assert.ok(summary.elapsedMs < 1500, `voice drain took ${summary.elapsedMs} ms`);
});

test('[AC:daemon-graceful-drain-phase1#AC-3] a remaining voice socket gets a 1001 close at the deadline', {
  timeout: 1800
}, async t => {
  const drainGraceMs = 150;
  const wsServer = new RealtimeVoiceWsServer();
  t.after(() => wsServer.destroy());
  const { shutdown, server } = await startDaemon(t, { drainGraceMs });
  await wsServer.ensureListening('127.0.0.1', 0);
  shutdown.registerResource(wsServer.asDrainableResource());
  const { wsUrl } = await wsServer.issueTicket({ sessionId: 'session', callId: 'voice' });
  const socket = await openVoiceSocket(t, wsUrl);
  const notice = once(socket, 'message', { signal: t.signal });
  const closed = once(socket, 'close', { signal: t.signal });
  const [[message], [close], summary] = await Promise.all([notice, closed, shutdown.drain(server)]);
  assert.equal(JSON.parse(message.data).type, 'draining');
  assert.equal(close.code, 1001);
  assert.ok(summary.elapsedMs >= drainGraceMs - 10, 'voice socket closed before its grace period');
  assert.equal(summary.forced, true);
  assert.equal(summary.remainingResources, 1);
  assert.equal(wsServer.activeConnectionCount(), 0);
});

test('[AC:daemon-graceful-drain-phase1#AC-4] stubborn SSE is disconnected and repeated drain calls share the result', {
  timeout: 1500
}, async t => {
  const drainGraceMs = 150;
  const { request, testRoutes, shutdown, server } = await startDaemon(t, { drainGraceMs });
  testRoutes.set('/test/sse', (_request, response) => sseInit(response));
  const reader = sseReader(await request('/test/sse'));
  const draining = shutdown.drain(server);
  void draining.catch(() => {});
  assert.strictEqual(shutdown.drain(server), draining);
  await readSseDrainNotice(reader);

  const summary = await draining;
  assert.equal(summary.forced, true);
  assert.equal(summary.remainingSse, 1);
  assert.ok(summary.elapsedMs >= drainGraceMs - 10, 'SSE stream closed before its grace period');
  assert.equal(shutdown.activeSseCount(), 0);
  const tail = await reader.read().catch(error => {
    assert.equal(error.cause?.code, 'UND_ERR_SOCKET');
    return { done: true };
  });
  assert.equal(tail.done, true);
  const repeated = shutdown.drain(server);
  assert.strictEqual(repeated, draining);
  assert.strictEqual(await repeated, summary);
});

test('[AC:daemon-graceful-drain-phase1#AC-4] an idle listener drains immediately', {
  timeout: 1200
}, async t => {
  const { shutdown, server } = await startDaemon(t, { drainGraceMs: 3000 });
  const summary = await shutdown.drain(server);
  assert.equal(summary.forced, false);
  assert.equal(summary.remainingSse, 0);
  assert.equal(summary.remainingResources, 0);
  assert.ok(summary.elapsedMs < 500, `idle drain took ${summary.elapsedMs} ms`);
});

test('[AC:daemon-graceful-drain-phase1#AC-3] lazy ownedWsServer drains cleanly and direct wsServer.beginDrain returns 503 on ws-ticket', {
  timeout: 1800
}, async t => {
  let bridge: RealtimeVoiceBridgeManager | undefined;
  t.after(() => { bridge?.destroy(); });
  const { request, testRoutes, runtime, shutdown, server } = await startDaemon(t, { drainGraceMs: 3000 });
  bridge = new RealtimeVoiceBridgeManager(runtime, {
    webSocketFactory: () => Object.assign(new EventTarget(), {
      readyState: WebSocket.CONNECTING,
      send() {},
      close() {}
    })
  });
  const router = new Router({
    readBody,
    policy: buildRoutePolicy({ runtime, owners: runtime.store.resourceOwners() })
  }).addAll(realtimeVoiceRoutes(runtime, { bridge, shutdownController: shutdown }));
  const session = runtime.store.createSession({ title: 'Lazy WS drain test', mode: 'chat', agentId: 'general' });
  const { callId } = bridge.start(session.id, {
    ...DEFAULT_REALTIME_VOICE_SETTINGS,
    enabled: true,
    endpointUrl: 'ws://127.0.0.1:8795/v1/realtime'
  });
  const ticketPath = `/api/sessions/${session.id}/realtime-voice/${callId}/ws-ticket`;
  testRoutes.set(ticketPath, async (req, res) => {
    assert.ok(await router.dispatch(req, res, new URL(ticketPath, 'http://daemon.local')));
  });
  const issued = await request(ticketPath, { method: 'POST' });
  assert.equal(issued.status, 201);
  const { wsUrl } = await issued.json();
  const socket = await openVoiceSocket(t, wsUrl);
  assert.equal(shutdown.activeResourceCount(), 1);
  const drainedEvent = new Promise<Record<string, unknown>>((resolve, reject) => {
    t.signal.addEventListener('abort', () => reject(new Error('timed out waiting for draining event')), { once: true });
    socket.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return;
      const parsed = JSON.parse(event.data) as Record<string, unknown>;
      if (parsed.type === 'draining') resolve(parsed);
    });
  });
  const draining = shutdown.drain(server, { reason: 'lazy-drain' });
  void draining.catch(() => {});
  const notice = await drainedEvent;
  assert.equal(notice.type, 'draining');
  assert.equal(notice.reason, 'lazy-drain');
  const closed = once(socket, 'close', { signal: t.signal });
  socket.close(1000, 'Done');
  await closed;
  const summary = await draining;
  assert.equal(summary.forced, false);
  assert.equal(summary.remainingResources, 0);
  assert.ok(summary.elapsedMs < 1500, `lazy WS drain took ${summary.elapsedMs} ms`);

  // Also verify direct wsServer.beginDrain() maps RealtimeVoiceWsDrainingError to HTTP 503.
  const directWs = new RealtimeVoiceWsServer();
  t.after(() => directWs.destroy());
  await directWs.ensureListening('127.0.0.1', 0);
  directWs.beginDrain({ reason: 'direct-drain', graceMs: 100 });
  const { request: directReq, testRoutes: directRoutes, runtime: directRuntime } = await startDaemon(t, { drainGraceMs: 500 });
  const s2 = directRuntime.store.createSession({ title: 'Direct draining ws-ticket', mode: 'chat', agentId: 'general' });
  const directBridge = new RealtimeVoiceBridgeManager(directRuntime, {
    webSocketFactory: () => Object.assign(new EventTarget(), { readyState: WebSocket.CONNECTING, send() {}, close() {} })
  });
  t.after(() => directBridge.destroy());
  const { callId: c2 } = directBridge.start(s2.id, {
    ...DEFAULT_REALTIME_VOICE_SETTINGS,
    enabled: true,
    endpointUrl: 'ws://127.0.0.1:8795/v1/realtime'
  });
  const directRouteRouter = new Router({
    readBody,
    policy: buildRoutePolicy({ runtime: directRuntime, owners: directRuntime.store.resourceOwners() })
  }).addAll(realtimeVoiceRoutes(directRuntime, { bridge: directBridge, wsServer: directWs }));
  const p2 = `/api/sessions/${s2.id}/realtime-voice/${c2}/ws-ticket`;
  directRoutes.set(p2, async (req, res) => {
    assert.ok(await directRouteRouter.dispatch(req, res, new URL(p2, 'http://daemon.local')));
  });
  const raced = await directReq(p2, { method: 'POST' });
  assert.equal(raced.status, 503);
});

test('[AC:daemon-graceful-drain-phase1#AC-4] in-flight non-SSE keep-alive HTTP request completes and reaps socket early', {
  timeout: 1800
}, async t => {
  const { request, testRoutes, shutdown, server } = await startDaemon(t, { drainGraceMs: 3000 });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  testRoutes.set('/test/slow-json', async (_req, res) => {
    entered.resolve();
    await release.promise;
    json(res, 200, { ok: true });
  });
  const inFlight = request('/test/slow-json', { headers: { connection: 'keep-alive' } });
  await entered.promise;
  const draining = shutdown.drain(server);
  release.resolve();
  const [res, summary] = await Promise.all([inFlight, draining]);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(summary.forced, false);
  assert.ok(summary.elapsedMs < 1500, `keep-alive HTTP drain took ${summary.elapsedMs} ms`);
});
