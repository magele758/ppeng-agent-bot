import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse
} from 'node:http';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate as nextTick } from 'node:timers/promises';
import {
  ANONYMOUS_AUTH,
  AuthStore,
  DEFAULT_REALTIME_VOICE_SETTINGS,
  hashToken,
  httpStatusFromError,
  RawAgentRuntime,
  stampOwnerMetadata,
  type RealtimeVoiceHealthResult,
  type RealtimeVoiceSettings,
  type RequestAuth
} from '@ppeng/agent-core';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { createDaemonApp } from '../dist/app.js';
import { buildRoutePolicy } from '../dist/access/policy.js';
import {
  RealtimeVoiceBridgeManager,
  type ProbeDnsLookup,
  type RealtimeWebSocketLike
} from '../dist/realtime-voice-bridge.js';
import { RealtimeVoiceWsServer } from '../dist/realtime-voice-ws.js';
import {
  MAX_REALTIME_VOICE_AUDIO_BYTES,
  realtimeVoiceRoutes
} from '../dist/routes/realtime-voice.js';
import { Router } from '../dist/routing.js';

const idleAdapter = {
  name: 'realtime-voice-routes-test',
  async runTurn() {
    return { stopReason: 'end' as const, assistantParts: [] };
  },
  async summarizeMessages() {
    return '';
  }
};

class FakeSocket extends EventTarget implements RealtimeWebSocketLike {
  readyState = 0;
  closeCount = 0;
  readonly sent: Record<string, unknown>[] = [];

  send(data: string): void {
    assert.equal(this.readyState, 1, 'only an open WebSocket can send');
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    this.closeCount++;
    this.remoteClose();
  }

  remoteClose(): void {
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }

  open(): void {
    this.readyState = 1;
    this.dispatchEvent(new Event('open'));
  }

  receive(event: Record<string, unknown>): void {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }));
  }
}

async function openWebSocket(url: string): Promise<WebSocket> {
  const socket = new WebSocket(url);
  socket.binaryType = 'arraybuffer';
  const { promise: opened, resolve, reject } = Promise.withResolvers<void>();
  socket.addEventListener('open', resolve, { once: true });
  socket.addEventListener('error', () => reject(new Error('WebSocket upgrade refused')), { once: true });
  await opened;
  return socket;
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

async function startHttpServer(server: Server): Promise<{ baseUrl: string; port: number; close: () => Promise<void> }> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    port: address.port,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

function parseSseBlocks(raw: string): Array<{ event: string; data: Record<string, unknown> }> {
  return raw
    .split('\n\n')
    .map((block) => block.trim())
    .filter((block) => Boolean(block) && !block.startsWith(':'))
    .map((block) => {
      const event = block.match(/^event:\s*(\S+)$/m)?.[1] ?? '';
      const dataLine = block.match(/^data:\s*(.+)$/m)?.[1] ?? '{}';
      return { event, data: JSON.parse(dataLine) as Record<string, unknown> };
    });
}

async function readSseUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (accumulated: string) => boolean,
  existing = ''
): Promise<string> {
  const decoder = new TextDecoder();
  let text = existing;
  while (!predicate(text)) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text;
}

async function bootRouteServer(
  t: TestContext,
  opts: {
    fetchFn?: typeof fetch;
    lookupFn?: ProbeDnsLookup;
    publicWsHost?: string;
    publicWsSecure?: boolean;
    idleTimeoutMs?: number;
    sseKeepaliveMs?: number;
    enableWsServer?: boolean;
    useRouteWsServer?: boolean;
    resolveAuth?: (request: IncomingMessage) => RequestAuth;
  } = {}
) {
  const dir = createTempDir(t, 'rv-routes-');
  const runtime = new RawAgentRuntime({
    repoRoot: dir,
    stateDir: join(dir, 'state'),
    modelAdapter: idleAdapter
  });
  const sockets: FakeSocket[] = [];
  const endpoints: string[] = [];
  const bridge = new RealtimeVoiceBridgeManager(runtime, {
    idleTimeoutMs: opts.idleTimeoutMs,
    webSocketFactory(url) {
      endpoints.push(url);
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    }
  });
  const wsServer = opts.enableWsServer && !opts.useRouteWsServer
    ? new RealtimeVoiceWsServer({
      onConnection: connection => connection.onAudioFrame(frame => {
        connection.sendAudioBinary(frame.data, frame.format, frame.seq);
      })
    })
    : undefined;
  const router = new Router({
    policy: buildRoutePolicy({ runtime, owners: runtime.store.resourceOwners() }),
    readBody: readJsonBody
  }).addAll(
    realtimeVoiceRoutes(runtime, {
      bridge,
      fetchFn: opts.fetchFn,
      lookupFn: opts.lookupFn,
      publicWsHost: opts.publicWsHost,
      publicWsSecure: opts.publicWsSecure,
      sseKeepaliveMs: opts.sseKeepaliveMs,
      enableWsServer: opts.enableWsServer,
      wsServer
    })
  );

  const server = createServer((request: IncomingMessage, response: ServerResponse<IncomingMessage>) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const auth = opts.resolveAuth?.(request);
    void router
      .dispatch(request, response, url, auth)
      .then((found) => {
        if (!found && !response.writableEnded) {
          response.statusCode = 404;
          response.setHeader('content-type', 'application/json');
          response.end(JSON.stringify({ error: 'Route not found' }));
        }
      })
      .catch((error: unknown) => {
        if (response.writableEnded) return;
        response.statusCode = httpStatusFromError(error);
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      });
  });

  const started = await startHttpServer(server);
  t.after(async () => {
    bridge.destroy();
    await wsServer?.destroy();
    await started.close();
    await runtime.destroy();
  });

  const session = runtime.store.createSession({ title: 'Voice session', mode: 'chat', agentId: 'general' });

  async function req(method: string, path: string, body?: unknown, headers?: Record<string, string>) {
    const mergedHeaders: Record<string, string> = { ...headers };
    if (body !== undefined) mergedHeaders['content-type'] = 'application/json';
    const response = await fetch(`${started.baseUrl}${path}`, {
      method,
      headers: Object.keys(mergedHeaders).length ? mergedHeaders : undefined,
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await response.text();
    let data: unknown = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = text;
    }
    return { status: response.status, headers: response.headers, data: data as Record<string, any>, text };
  }

  return { runtime, bridge, sockets, endpoints, sessionId: session.id, baseUrl: started.baseUrl, req };
}

test('settings GET/PATCH persist immediately, derive healthUrl, validate inputs, and prevent start when disabled [AC:realtime-voice#AC-1]', async (t) => {
  const { req, endpoints, sessionId } = await bootRouteServer(t);

  const initial = await req('GET', '/api/realtime-voice/settings');
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.data, {
    settings: DEFAULT_REALTIME_VOICE_SETTINGS,
    defaults: DEFAULT_REALTIME_VOICE_SETTINGS,
    healthUrl: ''
  });

  // Disabled by default: start must fail with 400 and never open an upstream WS.
  const disabledStart = await req('POST', `/api/sessions/${sessionId}/realtime-voice/start`, {});
  assert.equal(disabledStart.status, 400);
  assert.deepEqual(endpoints, []);

  // Reject invalid patches (including prototype property names) with 400.
  for (const badPatch of [
    { endpointUrl: 'http://voice.local:8795/v1/realtime' },
    { endpointUrl: 'not-a-url' },
    { enabled: true, endpointUrl: '' },
    { audioFormat: 'mp3' },
    { unknownField: true },
    { toString: 'polluted' },
    { constructor: 'polluted' },
    { instructions: 'x', unexpected: true },
    ['not', 'an', 'object']
  ]) {
    const res = await req('PATCH', '/api/realtime-voice/settings', badPatch);
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(badPatch)}`);
    assert.ok(typeof res.data.error === 'string' && res.data.error.length > 0);
  }

  // Valid save persists immediately and trims fields.
  const saved = await req('PATCH', '/api/realtime-voice/settings', {
    enabled: true,
    endpointUrl: '  ws://voice.local:8795/v1/realtime  ',
    audioFormat: 'g711_ulaw_8khz',
    voiceLabel: '  Lydia Custom  ',
    instructions: '  Keep voice answers concise.  ',
    enableTools: false,
    persistTranscript: false
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.data.settings, {
    enabled: true,
    endpointUrl: 'ws://voice.local:8795/v1/realtime',
    audioFormat: 'g711_ulaw_8khz',
    voiceLabel: 'Lydia Custom',
    instructions: 'Keep voice answers concise.',
    enableTools: false,
    persistTranscript: false
  });
  assert.deepEqual(saved.data.defaults, DEFAULT_REALTIME_VOICE_SETTINGS);
  assert.equal(saved.data.healthUrl, 'http://voice.local:8795/health');

  // Re-reading reflects persisted KV immediately without restart.
  const reread = await req('GET', '/api/realtime-voice/settings');
  assert.equal(reread.status, 200);
  assert.deepEqual(reread.data, saved.data);

  // wss:// derives https:///health.
  const secure = await req('PATCH', '/api/realtime-voice/settings', {
    endpointUrl: 'wss://voice.example:8443/v1/realtime'
  });
  assert.equal(secure.status, 200);
  assert.equal(secure.data.healthUrl, 'https://voice.example:8443/health');

  // Disabling allows clearing endpointUrl back to ''.
  const disabled = await req('PATCH', '/api/realtime-voice/settings', {
    enabled: false,
    endpointUrl: ''
  });
  assert.equal(disabled.status, 200);
  assert.equal(disabled.data.settings.enabled, false);
  assert.equal(disabled.data.settings.endpointUrl, '');
  assert.equal(disabled.data.healthUrl, '');
});

test('health and probe derive /health URL, report online/offline cleanly, and reject invalid probe URLs [AC:realtime-voice#AC-2]', async (t) => {
  const probedUrls: string[] = [];
  const fetchFn: typeof fetch = async (input) => {
    const url = String(input);
    probedUrls.push(url);
    if (url === 'http://online.example:8795/health') {
      return Response.json({ ok: true, sessions: 1, capacity: 4 });
    }
    if (url === 'https://unsaved.example:9443/health') {
      return Response.json({ ok: true, sessions: 2, capacity: 8 });
    }
    if (url === 'http://overloaded.example:8795/health') {
      return new Response('busy', { status: 503 });
    }
    throw new Error('connect ECONNREFUSED');
  };

  const { req } = await bootRouteServer(t, { fetchFn });

  // Unconfigured saved endpoint: GET /health returns ok:false with zero outbound fetches.
  const unconfigured = await req('GET', '/api/realtime-voice/health');
  assert.equal(unconfigured.status, 200);
  assert.equal(unconfigured.data.health.ok, false);
  assert.equal(unconfigured.data.health.healthUrl, '');
  assert.ok(unconfigured.data.health.error);
  assert.deepEqual(probedUrls, []);

  // Unconfigured saved endpoint: POST /probe with {} returns 400.
  assert.equal((await req('POST', '/api/realtime-voice/probe', {})).status, 400);

  // Invalid probe URLs return 400 without making outbound calls.
  for (const badBody of [
    { endpointUrl: '' },
    { endpointUrl: 'http://online.example:8795/health' },
    { endpointUrl: 'not-a-url' },
    { endpointUrl: 123 },
    ['invalid']
  ]) {
    const res = await req('POST', '/api/realtime-voice/probe', badBody);
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(badBody)}`);
  }
  assert.deepEqual(probedUrls, []);

  // Probe an unsaved wss:// endpoint directly without mutating saved settings.
  const unsavedProbe = await req('POST', '/api/realtime-voice/probe', {
    endpointUrl: 'wss://unsaved.example:9443/v1/realtime'
  });
  assert.equal(unsavedProbe.status, 200);
  const unsavedHealth = unsavedProbe.data.health as RealtimeVoiceHealthResult;
  assert.equal(unsavedHealth.ok, true);
  assert.equal(unsavedHealth.healthUrl, 'https://unsaved.example:9443/health');
  assert.equal(unsavedHealth.sessions, 2);
  assert.equal(unsavedHealth.capacity, 8);
  assert.ok(Number.isFinite(unsavedHealth.latencyMs) && unsavedHealth.latencyMs >= 0);

  // Saved settings remain untouched after probe.
  assert.equal((await req('GET', '/api/realtime-voice/settings')).data.settings.endpointUrl, '');

  // Save an endpoint, then GET /health and POST /probe {} both probe the saved URL.
  assert.equal(
    (await req('PATCH', '/api/realtime-voice/settings', { endpointUrl: 'ws://online.example:8795/v1/realtime' })).status,
    200
  );
  const healthRes = await req('GET', '/api/realtime-voice/health');
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.data.health.ok, true);
  assert.equal(healthRes.data.health.healthUrl, 'http://online.example:8795/health');
  assert.equal(healthRes.data.health.sessions, 1);
  assert.equal(healthRes.data.health.capacity, 4);

  const savedProbe = await req('POST', '/api/realtime-voice/probe', {});
  assert.equal(savedProbe.status, 200);
  assert.equal(savedProbe.data.health.ok, true);
  assert.equal(savedProbe.data.health.healthUrl, 'http://online.example:8795/health');

  // Unreachable and non-200 endpoints return 200 with ok:false and clear error.
  const refused = await req('POST', '/api/realtime-voice/probe', {
    endpointUrl: 'ws://offline.example:8795/v1/realtime'
  });
  assert.equal(refused.status, 200);
  assert.equal(refused.data.health.ok, false);
  assert.match(refused.data.health.error ?? '', /ECONNREFUSED/);

  const overloaded = await req('POST', '/api/realtime-voice/probe', {
    endpointUrl: 'ws://overloaded.example:8795/v1/realtime'
  });
  assert.equal(overloaded.status, 200);
  assert.equal(overloaded.data.health.ok, false);
  assert.match(overloaded.data.health.error ?? '', /503/);
});

test('session call HTTP/SSE lifecycle streams events, bounds audio at 256 KB, forwards controls, and handles multi-subscriber/replacement/keepalive [AC:realtime-voice#AC-3] [AC:realtime-voice#AC-4]', async (t) => {
  const { req, baseUrl, runtime, bridge, sockets, sessionId } = await bootRouteServer(t, { sseKeepaliveMs: 25 });
  const otherSession = runtime.store.createSession({ title: 'Other', mode: 'chat', agentId: 'general' });

  assert.equal(
    (await req('PATCH', '/api/realtime-voice/settings', {
      enabled: true,
      endpointUrl: 'ws://voice.example:8795/v1/realtime',
      audioFormat: 'pcm_24khz',
      voiceLabel: 'Lydia (audio-book / Koto)',
      instructions: 'Default saved instructions.'
    })).status,
    200
  );

  // Unknown session -> 404.
  assert.equal((await req('POST', '/api/sessions/missing-session/realtime-voice/start', {})).status, 404);

  // Invalid start overrides -> 400.
  assert.equal((await req('POST', `/api/sessions/${sessionId}/realtime-voice/start`, { instructions: 123 })).status, 400);
  assert.equal((await req('POST', `/api/sessions/${sessionId}/realtime-voice/start`, { instructions: 'x'.repeat(8001) })).status, 400);
  assert.equal((await req('POST', `/api/sessions/${sessionId}/realtime-voice/start`, { voiceLabel: 'x'.repeat(121) })).status, 400);

  // Start call -> 201 (blank instructions falls back to saved instructions).
  const started = await req('POST', `/api/sessions/${sessionId}/realtime-voice/start`, {
    instructions: '   ',
    voiceLabel: 'Lydia Live'
  });
  assert.equal(started.status, 201);
  const { callId } = started.data as { callId: string };
  assert.equal(started.data.sessionId, sessionId);
  assert.equal(started.data.audioFormat, 'pcm_24khz');
  assert.equal(started.data.voiceLabel, 'Lydia Live');
  assert.equal(sockets.length, 1);
  const socket = sockets[0]!;

  // Missing callId or wrong session on events -> 404 (not SSE 200).
  assert.equal((await req('GET', `/api/sessions/${sessionId}/realtime-voice/missing-call/events`)).status, 404);
  assert.equal((await req('GET', `/api/sessions/${otherSession.id}/realtime-voice/${callId}/events`)).status, 404);

  // Control queue overflow while connecting (> 25 queued controls) -> 400.
  for (let i = 0; i < 25; i++) {
    assert.equal((await req('POST', `/api/sessions/${sessionId}/realtime-voice/${callId}/control`, { action: 'cancel' })).status, 200);
  }
  assert.equal((await req('POST', `/api/sessions/${sessionId}/realtime-voice/${callId}/control`, { action: 'cancel' })).status, 400);

  // Connect two SSE subscribers; both immediately receive voice_state, and keepalive comments stream while idle.
  const sseRes = await fetch(`${baseUrl}/api/sessions/${sessionId}/realtime-voice/${callId}/events`);
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/);
  const reader = sseRes.body!.getReader();
  let sseText = await readSseUntil(reader, (txt) => txt.includes('\n\n'));
  const firstEvents = parseSseBlocks(sseText);
  assert.equal(firstEvents[0]?.event, 'voice_state');
  assert.deepEqual(firstEvents[0]?.data, { type: 'voice_state', callId, phase: 'connecting' });
  sseText = await readSseUntil(reader, (txt) => txt.includes(': keepalive\n\n'), sseText);

  const acSecond = new AbortController();
  const sseResSecond = await fetch(`${baseUrl}/api/sessions/${sessionId}/realtime-voice/${callId}/events`, {
    signal: acSecond.signal
  });
  const readerSecond = sseResSecond.body!.getReader();
  await readSseUntil(readerSecond, (txt) => txt.includes('event: voice_state'));
  // Disconnecting one of two subscribers keeps the call and upstream WS alive.
  acSecond.abort();
  await readerSecond.cancel().catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(socket.closeCount, 0);
  assert.equal(bridge.hasCall(sessionId, callId), true);

  // Complete upstream handshake and verify saved instructions fallback + listening state.
  socket.open();
  socket.receive({ type: 'session.created', session: { id: 'up-1' } });
  await nextTick();
  assert.match(String((socket.sent[0]?.session as Record<string, unknown>)?.instructions ?? ''), /Default saved instructions\./);
  socket.receive({ type: 'session.updated', session: { id: 'up-1' } });
  sseText = await readSseUntil(reader, (txt) => txt.includes('"phase":"listening"'), sseText);
  socket.sent.length = 0;

  // Audio validation: empty/missing/malformed base64 padding -> 400; > 256 KB -> 413; exact 256 KB -> 204.
  for (const badBody of [
    {},
    { audio: '   ' },
    { audio: 'not!valid!base64!' },
    { audio: 'A=' },
    { audio: 'A==' },
    { audio: 'AA=' },
    { audio: 'AAAA==' },
    { audio: 'AA' },
    { audio: 'AAA' }
  ]) {
    const res = await req('POST', `/api/sessions/${sessionId}/realtime-voice/${callId}/audio`, badBody);
    assert.equal(res.status, 400, `expected 400 for audio ${JSON.stringify(badBody)}`);
  }
  const maxAudio = 'A'.repeat(MAX_REALTIME_VOICE_AUDIO_BYTES);
  const tooLargeAudio = 'A'.repeat(MAX_REALTIME_VOICE_AUDIO_BYTES + 4);
  assert.equal((await req('POST', `/api/sessions/${sessionId}/realtime-voice/${callId}/audio`, { audio: tooLargeAudio })).status, 413);
  assert.equal((await req('POST', `/api/sessions/${sessionId}/realtime-voice/${callId}/audio`, { audio: maxAudio })).status, 204);
  assert.equal((await req('POST', `/api/sessions/${sessionId}/realtime-voice/${callId}/audio`, { audio: 'AAAAAA==' })).status, 204);
  assert.equal((await req('POST', `/api/sessions/${otherSession.id}/realtime-voice/${callId}/audio`, { audio: 'AAAAAA==' })).status, 404);

  // Controls: cancel, greet, prompt -> 200; invalid -> 400; missing call -> 404.
  assert.equal((await req('POST', `/api/sessions/${sessionId}/realtime-voice/${callId}/control`, { action: 'cancel' })).status, 200);
  assert.equal((await req('POST', `/api/sessions/${sessionId}/realtime-voice/${callId}/control`, { action: 'greet' })).status, 200);
  assert.equal((await req('POST', `/api/sessions/${sessionId}/realtime-voice/${callId}/control`, { action: 'prompt', text: 'Say hello' })).status, 200);
  assert.equal((await req('POST', `/api/sessions/${sessionId}/realtime-voice/${callId}/control`, { action: 'prompt', text: '   ' })).status, 400);
  assert.equal((await req('POST', `/api/sessions/${sessionId}/realtime-voice/${callId}/control`, { action: 'nope' })).status, 400);
  assert.equal((await req('POST', `/api/sessions/${otherSession.id}/realtime-voice/${callId}/control`, { action: 'cancel' })).status, 404);

  assert.deepEqual(
    socket.sent.map((m) => m.type),
    [
      'input_audio_buffer.append',
      'input_audio_buffer.append',
      'response.cancel',
      'response.create',
      'conversation.item.create',
      'response.create'
    ]
  );

  // Upstream audio & transcript deltas stream over SSE.
  socket.receive({ type: 'response.created', response: { id: 'r1' } });
  socket.receive({ type: 'response.output_audio.delta', response_id: 'r1', item_id: 'i1', delta: 'AQID' });
  socket.receive({ type: 'response.output_audio_transcript.delta', response_id: 'r1', item_id: 'i1', delta: 'Hi!' });
  sseText = await readSseUntil(reader, (txt) => txt.includes('event: transcript_delta'), sseText);
  const streamed = parseSseBlocks(sseText);
  assert.ok(streamed.some((e) => e.event === 'audio_delta' && e.data.delta === 'AQID'));
  assert.ok(streamed.some((e) => e.event === 'transcript_delta' && e.data.delta === 'Hi!'));

  // DELETE with wrong session does not close active call.
  const wrongDelete = await req('DELETE', `/api/sessions/${otherSession.id}/realtime-voice/${callId}`);
  assert.equal(wrongDelete.status, 200);
  assert.deepEqual(wrongDelete.data, { ok: true, closed: false });
  assert.equal(bridge.hasCall(sessionId, callId), true);

  // Starting a replacement call on the same session closes the old WS and ends the old SSE stream cleanly.
  const replaced = await req('POST', `/api/sessions/${sessionId}/realtime-voice/start`, {});
  assert.equal(replaced.status, 201);
  const replacedCallId = replaced.data.callId as string;
  assert.notEqual(replacedCallId, callId);
  assert.equal(socket.closeCount, 1);
  sseText = await readSseUntil(reader, (txt) => txt.includes('"phase":"closed"'), sseText);
  assert.equal((await reader.read()).done, true);

  // DELETE closes replacement call and is idempotent on repeat.
  const hungup = await req('DELETE', `/api/sessions/${sessionId}/realtime-voice/${replacedCallId}`);
  assert.equal(hungup.status, 200);
  assert.deepEqual(hungup.data, { ok: true, closed: true });
  assert.equal(sockets[1]!.closeCount, 1);
  const secondHangup = await req('DELETE', `/api/sessions/${sessionId}/realtime-voice/${replacedCallId}`);
  assert.equal(secondHangup.status, 200);
  assert.deepEqual(secondHangup.data, { ok: true, closed: false });

  // Disconnecting the sole SSE client closes the call and upstream WebSocket immediately.
  const third = await req('POST', `/api/sessions/${sessionId}/realtime-voice/start`, {});
  assert.equal(third.status, 201);
  const thirdCallId = third.data.callId as string;
  const thirdSocket = sockets[2]!;
  const ac = new AbortController();
  const sseRes3 = await fetch(`${baseUrl}/api/sessions/${sessionId}/realtime-voice/${thirdCallId}/events`, {
    signal: ac.signal
  });
  const reader3 = sseRes3.body!.getReader();
  await readSseUntil(reader3, (txt) => txt.includes('event: voice_state'));
  ac.abort();
  await reader3.cancel().catch(() => undefined);
  for (let i = 0; i < 40 && thirdSocket.closeCount === 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.equal(thirdSocket.closeCount, 1, 'last SSE disconnect must close upstream WebSocket');
  assert.equal(bridge.hasCall(sessionId, thirdCallId), false);
});

test('SIGTERM/SIGINT cleanup destroys active bridge calls without piling up process listeners [AC:realtime-voice#AC-4]', async (t) => {
  const { req, bridge, sockets, sessionId, runtime } = await bootRouteServer(t);
  const sigtermCountBefore = process.listenerCount('SIGTERM');
  const sigintCountBefore = process.listenerCount('SIGINT');

  // Repeated route creation must not accumulate duplicate SIGTERM/SIGINT listeners.
  for (let i = 0; i < 5; i++) {
    realtimeVoiceRoutes(runtime, { bridge });
  }
  assert.equal(process.listenerCount('SIGTERM'), sigtermCountBefore);
  assert.equal(process.listenerCount('SIGINT'), sigintCountBefore);

  assert.equal(
    (await req('PATCH', '/api/realtime-voice/settings', {
      enabled: true,
      endpointUrl: 'ws://voice.example:8795/v1/realtime'
    })).status,
    200
  );
  const started = await req('POST', `/api/sessions/${sessionId}/realtime-voice/start`, {});
  assert.equal(started.status, 201);
  const callId = started.data.callId as string;
  assert.equal(bridge.hasCall(sessionId, callId), true);

  // Locate and invoke the registered process.once('SIGTERM') handler safely (without exiting node:test).
  const rawListeners = process.rawListeners('SIGTERM') as Array<(() => void) & { listener?: { name?: string } }>;
  const cleanupWrapper = rawListeners.find((fn) => fn.listener?.name === 'destroyActiveBridges');
  assert.ok(cleanupWrapper, 'expected process.once SIGTERM cleanup handler');
  cleanupWrapper();

  assert.equal(sockets[0]!.closeCount, 1);
  assert.equal(bridge.hasCall(sessionId, callId), false);
});

test('multi-user auth and live-call session ownership enforced across all realtime-voice routes [AC:realtime-voice#AC-6] [AC:realtime-agent-v2#AC-2]', async (t) => {
  const repoRoot = createTempDir(t, 'rv-auth-repo-');
  const stateDir = createTempDir(t, 'rv-auth-state-');
  const runtime = new RawAgentRuntime({ repoRoot, stateDir, modelAdapter: idleAdapter });
  const authStore = new AuthStore(runtime.store.db);

  // Local mock upstream /health server for real end-to-end health & probe verification.
  const upstreamHealth = await startHttpServer(
    createServer((req, res) => {
      if (req.url === '/health') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true, sessions: 1, capacity: 4 }));
        return;
      }
      res.statusCode = 404;
      res.end();
    })
  );

  const daemonToken = `rv-${randomBytes(8).toString('hex')}`;
  const env: NodeJS.ProcessEnv = {
    RAW_AGENT_AUTH_TOKEN: daemonToken,
    RAW_AGENT_OAUTH_GITHUB_CLIENT_ID: 'rv-client',
    RAW_AGENT_OAUTH_GITHUB_CLIENT_SECRET: 'rv-secret'
  };
  const app = createDaemonApp({
    runtime,
    authStore,
    env,
    repoRoot,
    config: { storageCtx: {}, domainsMounted: [] },
    pkgName: 'rv-auth-test',
    pkgVersion: '0.0.0',
    readBody: readJsonBody,
    readBodyLimit: 2_000_000
  });

  const server = await startHttpServer(
    createServer(async (request, response) => {
      try {
        if (!(await app.handle(request, response))) {
          response.statusCode = 404;
          response.end('not found');
        }
      } catch (error: unknown) {
        response.statusCode = httpStatusFromError(error);
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      }
    })
  );

  t.after(async () => {
    await server.close();
    await upstreamHealth.close();
    await runtime.destroy();
  });

  const memory = runtime.store.agentMemory();
  const tokens: Record<string, string> = {};
  const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
  memory.upsertTenant({ id: 'default', name: 'Default', createdAt: new Date().toISOString() });
  for (const [who, id, role] of [
    ['A', 'user_a', 'member'],
    ['B', 'user_b', 'member'],
    ['C', 'user_c', 'admin']
  ] as const) {
    memory.upsertUser({ id, email: `${id}@example.test`, status: 'active', createdAt: new Date().toISOString() });
    memory.addMembership({ userId: id, tenantId: 'default', role });
    tokens[who] = randomBytes(16).toString('hex');
    authStore.createAuthSession({
      tokenHash: hashToken(tokens[who]!),
      userId: id,
      expiresAt,
      createdAt: new Date().toISOString()
    });
  }

  async function call(as: 'A' | 'B' | 'C' | 'anon' | 'raw', method: string, path: string, body?: unknown) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (as !== 'raw') {
      headers['x-ppeng-lab'] = '1';
      headers.authorization = `Bearer ${daemonToken}`;
    }
    if (tokens[as]) headers.cookie = `ppeng_lab_session=${tokens[as]}`;
    const res = await fetch(`${server.baseUrl}${path}`, {
      method,
      headers,
      body: method === 'GET' || body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await res.text();
    let data: Record<string, any> = {};
    try {
      data = text ? (JSON.parse(text) as Record<string, any>) : {};
    } catch {
      data = { raw: text };
    }
    return { status: res.status, data };
  }

  const createdSession = await call('A', 'POST', '/api/sessions', { title: 'A voice session', autoRun: false });
  assert.equal(createdSession.status, 201);
  const sessionA = createdSession.data.session.id as string;

  // All routes reject anonymous and raw requests with 401.
  const allRoutes: Array<[string, string, unknown?]> = [
    ['GET', '/api/realtime-voice/settings'],
    ['PATCH', '/api/realtime-voice/settings', { enabled: false }],
    ['GET', '/api/realtime-voice/health'],
    ['POST', '/api/realtime-voice/probe', {}],
    ['POST', `/api/sessions/${sessionA}/realtime-voice/start`, {}],
    ['GET', `/api/sessions/${sessionA}/realtime-voice/call-1/events`],
    ['POST', `/api/sessions/${sessionA}/realtime-voice/call-1/audio`, { audio: 'AAAA' }],
    ['POST', `/api/sessions/${sessionA}/realtime-voice/call-1/control`, { action: 'cancel' }],
    ['DELETE', `/api/sessions/${sessionA}/realtime-voice/call-1`],
    ['POST', `/api/sessions/${sessionA}/realtime-voice/call-1/ws-ticket`]
  ];
  for (const [method, path, body] of allRoutes) {
    assert.equal((await call('anon', method, path, body)).status, 401, `anon ${method} ${path}`);
    assert.equal((await call('raw', method, path, body)).status, 401, `raw ${method} ${path}`);
  }

  // Plain member can GET settings & health, but gets 403 on PATCH settings & POST probe.
  assert.equal((await call('B', 'GET', '/api/realtime-voice/settings')).status, 200);
  assert.equal((await call('B', 'GET', '/api/realtime-voice/health')).status, 200);
  const memberPatch = await call('B', 'PATCH', '/api/realtime-voice/settings', { voiceLabel: 'Hijacked' });
  assert.equal(memberPatch.status, 403);
  assert.equal(memberPatch.data.error, 'admin_required');
  const memberProbe = await call('B', 'POST', '/api/realtime-voice/probe', {
    endpointUrl: `ws://127.0.0.1:${upstreamHealth.port}/v1/realtime`
  });
  assert.equal(memberProbe.status, 403);
  assert.equal(memberProbe.data.error, 'admin_required');

  // Admin can PATCH settings and POST probe against real local upstream /health.
  const wsUrl = `ws://127.0.0.1:${upstreamHealth.port}/v1/realtime`;
  const adminPatch = await call('C', 'PATCH', '/api/realtime-voice/settings', {
    enabled: true,
    endpointUrl: wsUrl
  });
  assert.equal(adminPatch.status, 200);
  assert.equal((adminPatch.data.settings as RealtimeVoiceSettings).endpointUrl, wsUrl);

  const adminProbe = await call('C', 'POST', '/api/realtime-voice/probe', { endpointUrl: wsUrl });
  assert.equal(adminProbe.status, 200);
  assert.equal(adminProbe.data.health.ok, true);
  assert.equal(adminProbe.data.health.sessions, 1);
  assert.equal(adminProbe.data.health.capacity, 4);

  const memberHealth = await call('A', 'GET', '/api/realtime-voice/health');
  assert.equal(memberHealth.status, 200);
  assert.equal(memberHealth.data.health.ok, true);

  // User B is blocked with session-level 404 (not call-level) on all session-scoped routes.
  for (const [method, path, body] of allRoutes.slice(4)) {
    const res = await call('B', method, path, body);
    assert.equal(res.status, 404, `B ${method} ${path} -> ${res.status}`);
    assert.match(String(res.data.error ?? ''), /^session not found/i, `B ${method} ${path} error: ${res.data.error}`);
  }

  // Also verify live-call ownership isolation with an active call owned by User A:
  // User B cannot subscribe, push audio, send controls, hang up A's call, or issue a ticket.
  const authPrincipals: Record<string, RequestAuth> = {
    A: { isolate: true, labProxy: true, user: { id: 'user_a', email: 'user_a@example.test', role: 'member' }, admin: false },
    B: { isolate: true, labProxy: true, user: { id: 'user_b', email: 'user_b@example.test', role: 'member' }, admin: false },
    C: { isolate: true, labProxy: true, user: { id: 'user_c', email: 'user_c@example.test', role: 'admin' }, admin: true }
  };
  const live = await bootRouteServer(t, {
    enableWsServer: true,
    resolveAuth: (request) => authPrincipals[String(request.headers['x-test-user'] ?? 'A')]!
  });
  const ownedA = live.runtime.store.createSession({
    title: 'A live call',
    mode: 'chat',
    agentId: 'general',
    metadata: stampOwnerMetadata({}, authPrincipals.A!)
  });
  assert.equal(
    (await live.req('PATCH', '/api/realtime-voice/settings', {
      enabled: true,
      endpointUrl: 'ws://voice.example:8795/v1/realtime'
    }, { 'x-test-user': 'C' })).status,
    200
  );
  const liveStarted = await live.req('POST', `/api/sessions/${ownedA.id}/realtime-voice/start`, {}, { 'x-test-user': 'A' });
  assert.equal(liveStarted.status, 201);
  const liveCallId = liveStarted.data.callId as string;
  const ticketPath = `/api/sessions/${ownedA.id}/realtime-voice/${liveCallId}/ws-ticket`;
  const issuedTicket = await live.req('POST', ticketPath, undefined, { 'x-test-user': 'A', host: 'attacker.example:443' });
  assert.equal(issuedTicket.status, 201);
  assert.equal(issuedTicket.data.callId, liveCallId);
  assert.equal(issuedTicket.data.transport, 'ws', '[AC:realtime-agent-v2#AC-8] ticket advertises WS transport');
  assert.equal(new URL(issuedTicket.data.wsUrl).searchParams.get('ticket'), issuedTicket.data.ticket, '[AC:realtime-agent-v2#AC-8] ticket is embedded in its websocket URL');
  const ticketWsUrl = new URL(issuedTicket.data.wsUrl);
  assert.equal(ticketWsUrl.hostname, '127.0.0.1', 'ticket URL uses the daemon local address, not the HTTP Host header');
  assert.notEqual(ticketWsUrl.hostname, 'attacker.example');
  const ws = await openWebSocket(ticketWsUrl.href);
  const { promise: binaryReply, resolve: resolveBinaryReply } = Promise.withResolvers<Buffer>();
  ws.addEventListener('message', event => resolveBinaryReply(Buffer.from(event.data as ArrayBuffer)), { once: true });
  ws.send(Buffer.concat([Buffer.from([1, 0, 0x12, 0x34]), Buffer.from([1, 2, 3, 4])]));
  assert.deepEqual(await binaryReply, Buffer.from([2, 0, 0x12, 0x34, 1, 2, 3, 4]));
  const { promise: socketClosed, resolve: resolveSocketClosed } = Promise.withResolvers<void>();
  ws.addEventListener('close', () => resolveSocketClosed(), { once: true });
  ws.close();
  await socketClosed;
  const deniedTicket = await live.req('POST', ticketPath, undefined, { 'x-test-user': 'B' });
  assert.equal(deniedTicket.status, 404);
  const liveSocket = live.sockets[0]!;
  liveSocket.open();
  liveSocket.receive({ type: 'session.created', session: { id: 'up-live' } });
  await nextTick();
  liveSocket.receive({ type: 'session.updated', session: { id: 'up-live' } });
  await nextTick();
  liveSocket.sent.length = 0;

  for (const [method, path, body] of [
    ['POST', `/api/sessions/${ownedA.id}/realtime-voice/start`, {}],
    ['GET', `/api/sessions/${ownedA.id}/realtime-voice/${liveCallId}/events`],
    ['POST', `/api/sessions/${ownedA.id}/realtime-voice/${liveCallId}/audio`, { audio: 'AAAAAA==' }],
    ['POST', `/api/sessions/${ownedA.id}/realtime-voice/${liveCallId}/control`, { action: 'cancel' }],
    ['DELETE', `/api/sessions/${ownedA.id}/realtime-voice/${liveCallId}`],
    ['POST', ticketPath]
  ] as Array<[string, string, unknown?]>) {
    const res = await live.req(method, path, body, { 'x-test-user': 'B' });
    assert.equal(res.status, 404, `B live ${method} ${path}`);
    assert.match(String(res.data.error ?? ''), /^session not found/i);
  }
  assert.equal(live.bridge.hasCall(ownedA.id, liveCallId), true, 'A live call must remain active');
  assert.equal(liveSocket.closeCount, 0, 'B cannot close A upstream socket');
  assert.deepEqual(liveSocket.sent, [], 'B cannot inject audio or control frames into A call');

  // User A can still control and hang up their own live call.
  const oversizedPrompt = await live.req(
    'POST',
    `/api/sessions/${ownedA.id}/realtime-voice/${liveCallId}/control`,
    { action: 'prompt', text: 'a'.repeat(4001) },
    { 'x-test-user': 'A' }
  );
  assert.equal(oversizedPrompt.status, 400);

  assert.equal(
    (await live.req('POST', `/api/sessions/${ownedA.id}/realtime-voice/${liveCallId}/control`, { action: 'greet' }, { 'x-test-user': 'A' })).status,
    200
  );
  const negativeTruncate = await live.req(
    'POST',
    `/api/sessions/${ownedA.id}/realtime-voice/${liveCallId}/control`,
    { action: 'truncate', itemId: 'item-1', audioEndMs: -1 },
    { 'x-test-user': 'A' }
  );
  assert.equal(negativeTruncate.status, 400);
  const aHangup = await live.req('DELETE', `/api/sessions/${ownedA.id}/realtime-voice/${liveCallId}`, undefined, { 'x-test-user': 'A' });
  assert.equal(aHangup.status, 200);
  assert.deepEqual(aHangup.data, { ok: true, closed: true });
});

test('route-wired WS transport bridges binary audio/controls, toggles enableWsTransport live, and replaces connections safely [AC:realtime-agent-v2#AC-8]', async (t) => {
  const { req, bridge, sockets, sessionId } = await bootRouteServer(t, { useRouteWsServer: true });

  // V2 optional settings keys persist cleanly via PATCH.
  const v2Patch = await req('PATCH', '/api/realtime-voice/settings', {
    enabled: true,
    endpointUrl: 'ws://voice.example:8795/v1/realtime',
    enableUserStt: true,
    enableDualBrain: true,
    enableWsTransport: false
  });
  assert.equal(v2Patch.status, 200);
  assert.equal(v2Patch.data.settings.enableUserStt, true);
  assert.equal(v2Patch.data.settings.enableDualBrain, true);
  assert.equal(v2Patch.data.settings.enableWsTransport, false);

  const started = await req('POST', `/api/sessions/${sessionId}/realtime-voice/start`, {});
  assert.equal(started.status, 201);
  const callId = started.data.callId as string;
  const upstream = sockets[0]!;
  upstream.open();
  upstream.receive({ type: 'session.created', session: { id: 'up-ws' } });
  await nextTick();
  upstream.receive({ type: 'session.updated', session: { id: 'up-ws' } });
  await nextTick();
  upstream.sent.length = 0;

  // When enableWsTransport is false, ws-ticket immediately degrades to http_sse without restarting daemon.
  const degraded = await req('POST', `/api/sessions/${sessionId}/realtime-voice/${callId}/ws-ticket`, {});
  assert.equal(degraded.status, 200);
  assert.equal(degraded.data.transport, 'http_sse');
  assert.equal(degraded.data.wsUrl, '');

  // Re-enabling enableWsTransport takes effect immediately and issues a live WS ticket.
  assert.equal((await req('PATCH', '/api/realtime-voice/settings', { enableWsTransport: true })).status, 200);
  const ticketRes = await req('POST', `/api/sessions/${sessionId}/realtime-voice/${callId}/ws-ticket`, {});
  assert.equal(ticketRes.status, 201);
  assert.equal(ticketRes.data.transport, 'ws');

  const ws1 = await openWebSocket(ticketRes.data.wsUrl as string);
  ws1.binaryType = 'arraybuffer';
  const receivedJson: Array<Record<string, unknown>> = [];
  const receivedBinary: Buffer[] = [];
  ws1.addEventListener('message', (event) => {
    if (typeof event.data === 'string') receivedJson.push(JSON.parse(event.data) as Record<string, unknown>);
    else receivedBinary.push(Buffer.from(event.data as ArrayBuffer));
  });

  // Wait for initial voice_state + transport_state events.
  for (let i = 0; i < 40 && receivedJson.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(receivedJson.some((e) => e.type === 'voice_state' && e.phase === 'listening'));
  assert.ok(receivedJson.some((e) => e.type === 'transport_state' && e.mode === 'ws'));

  // Client -> server binary PCM16 frame reaches upstream as input_audio_buffer.append.
  const pcmPayload = Buffer.from([10, 20, 30, 40]);
  ws1.send(Buffer.concat([Buffer.from([1, 0, 0x00, 0x01]), pcmPayload]));
  // Client -> server JSON control messages (frontend format with type:'control' + invalid control error handling).
  ws1.send(JSON.stringify({ type: 'control', action: 'truncate', itemId: 'item-1', responseId: 'resp-1', audioEndMs: 320 }));
  ws1.send(JSON.stringify({ type: 'control', action: 'context_sync', text: 'Attached screenshot' }));
  ws1.send(JSON.stringify({ type: 'control', action: 'truncate', itemId: 'item-1', audioEndMs: -1 }));
  for (let i = 0; i < 40 && upstream.sent.length < 4; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(upstream.sent, [
    { type: 'input_audio_buffer.append', audio: pcmPayload.toString('base64') },
    { type: 'conversation.item.truncate', item_id: 'item-1', content_index: 0, audio_end_ms: 320 },
    { type: 'response.cancel' },
    { type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Attached screenshot' }] } }
  ]);
  for (let i = 0; i < 40 && !receivedJson.some((e) => e.type === 'error'); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(receivedJson.some((e) => e.type === 'error'), 'invalid WS control should emit error event instead of crashing');

  // Server -> client upstream audio_delta streams over WS as binary frame type 2.
  const outPcm = Buffer.from([1, 2, 3, 4, 5, 6]);
  upstream.receive({ type: 'response.output_audio.delta', response_id: 'r2', item_id: 'i2', delta: outPcm.toString('base64') });
  for (let i = 0; i < 40 && receivedBinary.length < 1; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(receivedBinary[0], Buffer.concat([Buffer.from([2, 0, 0x00, 0x00]), outPcm]));

  // Replacing WS connection keeps call alive even when bridge has disconnectGraceMs === 0.
  const ticketRes2 = await req('POST', `/api/sessions/${sessionId}/realtime-voice/${callId}/ws-ticket`, {});
  assert.equal(ticketRes2.status, 201);
  const ws1Closed = new Promise<void>((resolve) => ws1.addEventListener('close', () => resolve(), { once: true }));
  const ws2 = await openWebSocket(ticketRes2.data.wsUrl as string);
  await ws1Closed;
  assert.equal(bridge.hasCall(sessionId, callId), true, 'WS handoff must keep call alive');

  const ws2Closed = new Promise<void>((resolve) => ws2.addEventListener('close', () => resolve(), { once: true }));
  bridge.destroy();
  await ws2Closed;
  await nextTick();
});

function rawWsUpgrade(port: number, pathWithQuery: string, origin?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      Host: `127.0.0.1:${port}`,
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': randomBytes(16).toString('base64')
    };
    if (origin !== undefined) headers.Origin = origin;
    const req = httpRequest({ hostname: '127.0.0.1', port, path: pathWithQuery, headers });
    req.once('upgrade', (res, socket) => {
      socket.on('error', () => undefined);
      socket.once('close', () => resolve(res.statusCode ?? 101));
      socket.destroy();
    });
    req.once('response', (res) => {
      res.resume();
      res.once('end', () => resolve(res.statusCode ?? 0));
    });
    req.once('error', reject);
    req.end();
  });
}

class MockSseResponse extends EventEmitter {
  statusCode = 0;
  writableLength = 0;
  writableEnded = false;
  destroyed = false;
  destroyCount = 0;
  readonly headers: Record<string, string> = {};
  readonly chunks: string[] = [];

  setHeader(name: string, value: string | number | readonly string[]) {
    this.headers[name.toLowerCase()] = String(value);
    return this;
  }

  flushHeaders() {}

  write(chunk: string | Buffer): boolean {
    this.chunks.push(String(chunk));
    return true;
  }

  end() {
    this.writableEnded = true;
    return this;
  }

  destroy() {
    this.destroyed = true;
    this.destroyCount++;
    return this;
  }
}

test('ws-ticket sets Cache-Control no-store, binds Origin and reverse-proxy wsUrl, wires lookupFn, and checks userId consistency [AC:realtime-agent-v2#AC-8]', async (t) => {
  const fetchedUrls: string[] = [];
  const lookedUpHosts: string[] = [];
  const { req, bridge, sockets, sessionId } = await bootRouteServer(t, {
    useRouteWsServer: true,
    fetchFn: async (input) => {
      fetchedUrls.push(String(input));
      return Response.json({ ok: true });
    },
    lookupFn: async (hostname) => {
      lookedUpHosts.push(hostname);
      return [{ address: '169.254.169.254', family: 4 }];
    }
  });

  // lookupFn is forwarded to both /health and /probe to block link-local DNS rebinding.
  assert.equal(
    (await req('PATCH', '/api/realtime-voice/settings', {
      enabled: true,
      endpointUrl: 'ws://rebind.example:8795/v1/realtime',
      enableWsTransport: false
    })).status,
    200
  );
  const healthBlocked = await req('GET', '/api/realtime-voice/health');
  assert.equal(healthBlocked.status, 200);
  assert.equal(healthBlocked.data.health.ok, false);
  const probeBlocked = await req('POST', '/api/realtime-voice/probe', { endpointUrl: 'ws://rebind2.example:8795/v1/realtime' });
  assert.equal(probeBlocked.status, 200);
  assert.equal(probeBlocked.data.health.ok, false);
  assert.deepEqual(lookedUpHosts, ['rebind.example', 'rebind2.example']);
  assert.deepEqual(fetchedUrls, []);

  const started = await req('POST', `/api/sessions/${sessionId}/realtime-voice/start`, {});
  assert.equal(started.status, 201);
  const callId = started.data.callId as string;
  const upstream = sockets[0]!;
  upstream.open();
  upstream.receive({ type: 'session.created', session: { id: 'up-fix3' } });
  await nextTick();
  upstream.receive({ type: 'session.updated', session: { id: 'up-fix3' } });
  await nextTick();

  // Fallback http_sse (200) must include Cache-Control: no-store.
  const fallbackRes = await req('POST', `/api/sessions/${sessionId}/realtime-voice/${callId}/ws-ticket`, {});
  assert.equal(fallbackRes.status, 200);
  assert.equal(fallbackRes.data.transport, 'http_sse');
  assert.equal(fallbackRes.headers.get('cache-control'), 'no-store');

  // Re-enable WS transport; direct local ticket (201) includes Cache-Control: no-store and reveals local WS port.
  assert.equal((await req('PATCH', '/api/realtime-voice/settings', { enableWsTransport: true })).status, 200);
  const directTicket = await req('POST', `/api/sessions/${sessionId}/realtime-voice/${callId}/ws-ticket`, {});
  assert.equal(directTicket.status, 201);
  assert.equal(directTicket.headers.get('cache-control'), 'no-store');
  const directUrl = new URL(directTicket.data.wsUrl as string);
  assert.equal(directUrl.hostname, '127.0.0.1');
  const wsPort = Number(directUrl.port);
  assert.ok(wsPort > 0);

  // Malformed X-Forwarded-Host, cross-origin spoofed X-Forwarded-Host, and local HTTP Next.js Lab proxy
  // all safely fall back to the daemon local direct WS listener; invalid Origin returns HTTP 400 (not 500).
  const badForwarded = await req(
    'POST',
    `/api/sessions/${sessionId}/realtime-voice/${callId}/ws-ticket`,
    {},
    { 'x-forwarded-host': 'evil.example/inject' }
  );
  assert.equal(badForwarded.status, 201);
  assert.equal(badForwarded.headers.get('cache-control'), 'no-store');
  assert.equal(new URL(badForwarded.data.wsUrl as string).hostname, '127.0.0.1');

  const spoofedForwarded = await req(
    'POST',
    `/api/sessions/${sessionId}/realtime-voice/${callId}/ws-ticket`,
    {},
    { origin: 'http://localhost:23000', 'x-forwarded-host': 'evil.example' }
  );
  assert.equal(spoofedForwarded.status, 201);
  assert.equal(new URL(spoofedForwarded.data.wsUrl as string).hostname, '127.0.0.1');

  const localLabTicket = await req(
    'POST',
    `/api/sessions/${sessionId}/realtime-voice/${callId}/ws-ticket`,
    {},
    { origin: 'http://localhost:23000', 'x-ppeng-lab': '1', 'x-forwarded-host': 'localhost:23000', 'x-forwarded-proto': 'http' }
  );
  assert.equal(localLabTicket.status, 201);
  assert.equal(new URL(localLabTicket.data.wsUrl as string).protocol, 'ws:');
  assert.equal(new URL(localLabTicket.data.wsUrl as string).hostname, '127.0.0.1');

  const invalidOrigin = await req(
    'POST',
    `/api/sessions/${sessionId}/realtime-voice/${callId}/ws-ticket`,
    {},
    { origin: 'javascript:alert(1)' }
  );
  assert.equal(invalidOrigin.status, 400);

  // Reverse-proxied ticket uses X-Forwarded-Host + X-Forwarded-Proto and binds Origin.
  const proxiedTicket = await req(
    'POST',
    `/api/sessions/${sessionId}/realtime-voice/${callId}/ws-ticket`,
    {},
    {
      origin: 'https://voice.example.com',
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'voice.example.com'
    }
  );
  assert.equal(proxiedTicket.status, 201);
  assert.equal(proxiedTicket.headers.get('cache-control'), 'no-store');
  const proxiedUrl = new URL(proxiedTicket.data.wsUrl as string);
  assert.equal(proxiedUrl.protocol, 'wss:');
  assert.equal(proxiedUrl.hostname, 'voice.example.com');
  assert.equal(proxiedUrl.pathname, '/ws/realtime-voice');
  assert.equal(proxiedUrl.searchParams.get('callId'), callId);
  assert.equal(proxiedUrl.searchParams.get('ticket'), proxiedTicket.data.ticket);

  // Direct upgrade to route-owned server: wrong Origin gets 403 WITHOUT consuming the ticket;
  // matching Origin then succeeds (101) with the SAME ticket, and replay gets 403.
  const upgradePath = `${proxiedUrl.pathname}${proxiedUrl.search}`;
  assert.equal(await rawWsUpgrade(wsPort, upgradePath, 'https://attacker.example'), 403);
  assert.equal(await rawWsUpgrade(wsPort, upgradePath, 'https://voice.example.com'), 101);
  assert.equal(await rawWsUpgrade(wsPort, upgradePath, 'https://voice.example.com'), 403);

  // Explicit publicWsHost + publicWsSecure override X-Forwarded-* headers.
  const configured = await bootRouteServer(t, {
    useRouteWsServer: true,
    publicWsHost: 'public.voice.example:8443',
    publicWsSecure: true
  });
  assert.equal(
    (await configured.req('PATCH', '/api/realtime-voice/settings', {
      enabled: true,
      endpointUrl: 'ws://voice.example:8795/v1/realtime'
    })).status,
    200
  );
  const cfgStart = await configured.req('POST', `/api/sessions/${configured.sessionId}/realtime-voice/start`, {});
  assert.equal(cfgStart.status, 201);
  const cfgTicket = await configured.req(
    'POST',
    `/api/sessions/${configured.sessionId}/realtime-voice/${cfgStart.data.callId}/ws-ticket`,
    {},
    { 'x-forwarded-host': 'ignored.example', 'x-forwarded-proto': 'http' }
  );
  assert.equal(cfgTicket.status, 201);
  assert.equal(cfgTicket.headers.get('cache-control'), 'no-store');
  assert.equal(new URL(cfgTicket.data.wsUrl as string).origin, 'wss://public.voice.example:8443');

  // handleWsConnection enforces userId consistency against live session metadata.
  const principalA: RequestAuth = {
    isolate: true,
    labProxy: true,
    user: { id: 'user_a', email: 'a@example.test', role: 'member' },
    admin: true
  };
  const scoped = await bootRouteServer(t, {
    useRouteWsServer: true,
    resolveAuth: () => principalA
  });
  const ownedSession = scoped.runtime.store.createSession({
    title: 'Owned WS session',
    mode: 'chat',
    agentId: 'general',
    metadata: stampOwnerMetadata({}, principalA)
  });
  assert.equal(
    (await scoped.req('PATCH', '/api/realtime-voice/settings', {
      enabled: true,
      endpointUrl: 'ws://voice.example:8795/v1/realtime'
    })).status,
    200
  );
  const scopedStart = await scoped.req('POST', `/api/sessions/${ownedSession.id}/realtime-voice/start`, {});
  assert.equal(scopedStart.status, 201);
  const scopedTicket = await scoped.req(
    'POST',
    `/api/sessions/${ownedSession.id}/realtime-voice/${scopedStart.data.callId}/ws-ticket`,
    {}
  );
  assert.equal(scopedTicket.status, 201);
  scoped.runtime.store.updateSession(ownedSession.id, {
    metadata: { ...ownedSession.metadata, userId: 'user_b' }
  });
  const mismatchedWs = new WebSocket(scopedTicket.data.wsUrl as string);
  const mismatchClose = await new Promise<{ code: number; reason: string }>((resolve) => {
    mismatchedWs.addEventListener('close', (event) => resolve({ code: event.code, reason: event.reason }), { once: true });
  });
  assert.equal(mismatchClose.code, 1008);
  assert.equal(mismatchClose.reason, 'Forbidden');

  bridge.destroy();
  configured.bridge.destroy();
  scoped.bridge.destroy();
  await nextTick();
});

test('SSE slow-consumer backpressure drops audio_delta above 512 KiB and closes/unsubscribes above 2 MiB [AC:realtime-voice#AC-3]', async (t) => {
  const dir = createTempDir(t, 'rv-sse-bp-');
  const runtime = new RawAgentRuntime({
    repoRoot: dir,
    stateDir: join(dir, 'state'),
    modelAdapter: idleAdapter
  });
  const sockets: FakeSocket[] = [];
  const bridge = new RealtimeVoiceBridgeManager(runtime, {
    webSocketFactory() {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    }
  });
  t.after(async () => {
    bridge.destroy();
    await runtime.destroy();
  });

  const session = runtime.store.createSession({ title: 'SSE backpressure', mode: 'chat', agentId: 'general' });
  const call = bridge.start(session.id, {
    ...DEFAULT_REALTIME_VOICE_SETTINGS,
    enabled: true,
    endpointUrl: 'ws://voice.example:8795/v1/realtime'
  });
  const socket = sockets[0]!;
  socket.open();
  socket.receive({ type: 'session.created', session: { id: 'up-bp' } });
  await nextTick();
  socket.receive({ type: 'session.updated', session: { id: 'up-bp' } });
  await nextTick();

  const routes = realtimeVoiceRoutes(runtime, { bridge, sseKeepaliveMs: 0 });
  const eventsRoute = routes.find((r) => r.method === 'GET' && r.pattern === '/api/sessions/:id/realtime-voice/:callId/events');
  assert.ok(eventsRoute);

  const mockReq = Object.assign(new EventEmitter(), { socket: new EventEmitter() });
  const mockRes = new MockSseResponse();
  await eventsRoute.handler({
    request: mockReq as unknown as IncomingMessage,
    response: mockRes as unknown as ServerResponse<IncomingMessage>,
    url: new URL(`http://127.0.0.1/api/sessions/${session.id}/realtime-voice/${call.callId}/events`),
    parts: ['api', 'sessions', session.id, 'realtime-voice', call.callId, 'events'],
    params: { id: session.id, callId: call.callId },
    requireParam: (name) => (name === 'id' ? session.id : call.callId),
    readBody: async () => ({}),
    auth: ANONYMOUS_AUTH
  });
  assert.ok(parseSseBlocks(mockRes.chunks.join('')).some((b) => b.event === 'voice_state' && b.data.phase === 'listening'));

  // Backlog between 512 KiB and 2 MiB: drop audio_delta while preserving control/text/tool/error events.
  mockRes.writableLength = 600 * 1024;
  mockRes.chunks.length = 0;
  socket.receive({ type: 'response.created', response: { id: 'r-bp' } });
  socket.receive({ type: 'response.output_audio.delta', response_id: 'r-bp', item_id: 'i-bp', delta: 'AQID' });
  socket.receive({ type: 'response.output_audio_transcript.delta', response_id: 'r-bp', item_id: 'i-bp', delta: 'kept' });
  socket.receive({ type: 'response.function_call_arguments.done', call_id: 'tc-bp', name: 'unlisted_tool', arguments: '{}' });
  socket.receive({ type: 'error', error: { message: 'minor warning' } });
  await nextTick();

  const midBlocks = parseSseBlocks(mockRes.chunks.join(''));
  assert.equal(midBlocks.some((b) => b.event === 'audio_delta'), false, 'audio_delta must be dropped above 512 KiB backlog');
  assert.ok(midBlocks.some((b) => b.event === 'voice_state' && b.data.phase === 'speaking'));
  assert.ok(midBlocks.some((b) => b.event === 'transcript_delta' && b.data.delta === 'kept'));
  assert.ok(midBlocks.some((b) => b.event === 'tool_call' && b.data.toolCallId === 'tc-bp'));
  assert.ok(midBlocks.some((b) => b.event === 'error' && b.data.message === 'minor warning'));
  assert.equal(mockRes.destroyed, false);
  assert.equal(bridge.hasCall(session.id, call.callId), true);

  // Backlog above 2 MiB: destroy SSE connection and unsubscribe from bridge.
  mockRes.writableLength = 2 * 1024 * 1024 + 64;
  mockRes.chunks.length = 0;
  socket.receive({ type: 'response.output_audio_transcript.delta', response_id: 'r-bp', item_id: 'i-bp', delta: 'after-overflow' });
  assert.equal(mockRes.destroyed, true);
  assert.equal(mockRes.destroyCount, 1);
  assert.equal(mockRes.writableEnded, true);
  assert.deepEqual(mockRes.chunks, []);
  assert.equal(bridge.hasCall(session.id, call.callId), false, 'slow SSE client must be unsubscribed');
  assert.equal(socket.closeCount, 1);

  // Keepalive tick also disconnects and destroys slow consumers above 2 MiB.
  const call2 = bridge.start(session.id, {
    ...DEFAULT_REALTIME_VOICE_SETTINGS,
    enabled: true,
    endpointUrl: 'ws://voice.example:8795/v1/realtime'
  });
  const keepaliveRoutes = realtimeVoiceRoutes(runtime, { bridge, sseKeepaliveMs: 15 });
  const keepaliveEventsRoute = keepaliveRoutes.find(
    (r) => r.method === 'GET' && r.pattern === '/api/sessions/:id/realtime-voice/:callId/events'
  );
  assert.ok(keepaliveEventsRoute);
  const mockReq2 = Object.assign(new EventEmitter(), { socket: new EventEmitter() });
  const mockRes2 = new MockSseResponse();
  await keepaliveEventsRoute.handler({
    request: mockReq2 as unknown as IncomingMessage,
    response: mockRes2 as unknown as ServerResponse<IncomingMessage>,
    url: new URL(`http://127.0.0.1/api/sessions/${session.id}/realtime-voice/${call2.callId}/events`),
    parts: ['api', 'sessions', session.id, 'realtime-voice', call2.callId, 'events'],
    params: { id: session.id, callId: call2.callId },
    requireParam: (name) => (name === 'id' ? session.id : call2.callId),
    readBody: async () => ({}),
    auth: ANONYMOUS_AUTH
  });
  mockRes2.writableLength = 2 * 1024 * 1024 + 64;
  for (let i = 0; i < 30 && !mockRes2.destroyed; i++) {
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.equal(mockRes2.destroyed, true);
  assert.equal(bridge.hasCall(session.id, call2.callId), false);
});

test('WS transport emits audio_meta before binary frames without duplicates, drops mismatched inbound format, and accepts playout_drained [AC:realtime-agent-v2#AC-8]', async (t) => {
  const { req, bridge, sockets, sessionId } = await bootRouteServer(t, { useRouteWsServer: true });

  assert.equal(
    (await req('PATCH', '/api/realtime-voice/settings', {
      enabled: true,
      endpointUrl: 'ws://voice.example:8795/v1/realtime',
      audioFormat: 'pcm_24khz',
      enableWsTransport: true
    })).status,
    200
  );

  const started = await req('POST', `/api/sessions/${sessionId}/realtime-voice/start`, {});
  assert.equal(started.status, 201);
  const callId = started.data.callId as string;
  const upstream = sockets[0]!;
  upstream.open();
  upstream.receive({ type: 'session.created', session: { id: 'up-fix6' } });
  await nextTick();
  upstream.receive({ type: 'session.updated', session: { id: 'up-fix6' } });
  await nextTick();
  upstream.sent.length = 0;

  const ticketRes = await req('POST', `/api/sessions/${sessionId}/realtime-voice/${callId}/ws-ticket`, {});
  assert.equal(ticketRes.status, 201);
  const ws = await openWebSocket(ticketRes.data.wsUrl as string);
  ws.binaryType = 'arraybuffer';

  const receivedOrder: Array<
    | { kind: 'json'; data: Record<string, unknown> }
    | { kind: 'binary'; data: Buffer }
  > = [];
  ws.addEventListener('message', (event) => {
    if (typeof event.data === 'string') {
      receivedOrder.push({ kind: 'json', data: JSON.parse(event.data) as Record<string, unknown> });
    } else {
      receivedOrder.push({ kind: 'binary', data: Buffer.from(event.data as ArrayBuffer) });
    }
  });

  // Wait for initial voice_state + transport_state before testing audio_meta ordering.
  for (let i = 0; i < 40 && receivedOrder.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
  receivedOrder.length = 0;

  const out1 = Buffer.from([1, 2, 3, 4]);
  const out2 = Buffer.from([5, 6, 7, 8]);
  const out3 = Buffer.from([9, 10, 11, 12]);
  const out4 = Buffer.from([13, 14, 15, 16]);
  upstream.receive({ type: 'response.output_audio.delta', response_id: 'r1', item_id: 'i1', delta: out1.toString('base64') });
  upstream.receive({ type: 'response.output_audio.delta', response_id: 'r1', item_id: 'i1', delta: out2.toString('base64') });
  upstream.receive({ type: 'response.output_audio.delta', response_id: 'r1', item_id: 'i2', delta: out3.toString('base64') });
  upstream.receive({ type: 'response.output_audio.delta', response_id: 'r2', item_id: 'i2', delta: out4.toString('base64') });

  for (let i = 0; i < 40 && receivedOrder.filter((item) => item.kind === 'binary').length < 4; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const audioStream = receivedOrder.filter(
    (item) => item.kind === 'binary' || item.data.type === 'audio_meta'
  );
  assert.deepEqual(audioStream, [
    { kind: 'json', data: { type: 'audio_meta', callId, responseId: 'r1', itemId: 'i1', format: 'pcm_24khz' } },
    { kind: 'binary', data: Buffer.concat([Buffer.from([2, 0, 0x00, 0x00]), out1]) },
    { kind: 'binary', data: Buffer.concat([Buffer.from([2, 0, 0x00, 0x01]), out2]) },
    { kind: 'json', data: { type: 'audio_meta', callId, responseId: 'r1', itemId: 'i2', format: 'pcm_24khz' } },
    { kind: 'binary', data: Buffer.concat([Buffer.from([2, 0, 0x00, 0x02]), out3]) },
    { kind: 'json', data: { type: 'audio_meta', callId, responseId: 'r2', itemId: 'i2', format: 'pcm_24khz' } },
    { kind: 'binary', data: Buffer.concat([Buffer.from([2, 0, 0x00, 0x03]), out4]) }
  ]);

  // Inbound WS binary audio frame with mismatched format flag (flags=1 g711_ulaw_8khz on pcm_24khz call)
  // is dropped without calling upstream and emits an error event.
  upstream.sent.length = 0;
  receivedOrder.length = 0;
  ws.send(Buffer.concat([Buffer.from([1, 1, 0x00, 0x01]), Buffer.from([10, 20, 30, 40])]));
  for (let i = 0; i < 40 && !receivedOrder.some((m) => m.kind === 'json' && m.data.type === 'error'); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const mismatchError = receivedOrder.find((m) => m.kind === 'json' && m.data.type === 'error');
  assert.ok(mismatchError && mismatchError.kind === 'json');
  assert.equal(mismatchError.data.callId, callId);
  assert.match(String(mismatchError.data.message), /expected pcm_24khz, got g711_ulaw_8khz/);
  assert.deepEqual(upstream.sent, []);

  // Subsequent matching format frame (flags=0 pcm_24khz) still flows through cleanly.
  const validPcm = Buffer.from([41, 42, 43, 44]);
  ws.send(Buffer.concat([Buffer.from([1, 0, 0x00, 0x02]), validPcm]));
  for (let i = 0; i < 40 && upstream.sent.length < 1; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(upstream.sent, [{ type: 'input_audio_buffer.append', audio: validPcm.toString('base64') }]);

  // HTTP POST .../control accepts playout_drained (with or without responseId) and rejects blank/non-string responseId.
  const httpDrained = await req('POST', `/api/sessions/${sessionId}/realtime-voice/${callId}/control`, {
    action: 'playout_drained',
    responseId: 'r1'
  });
  assert.equal(httpDrained.status, 200);
  assert.deepEqual(httpDrained.data, { ok: true });
  const httpDrainedBare = await req('POST', `/api/sessions/${sessionId}/realtime-voice/${callId}/control`, {
    action: 'playout_drained'
  });
  assert.equal(httpDrainedBare.status, 200);
  assert.equal(
    (await req('POST', `/api/sessions/${sessionId}/realtime-voice/${callId}/control`, { action: 'playout_drained', responseId: '' })).status,
    400
  );
  assert.equal(
    (await req('POST', `/api/sessions/${sessionId}/realtime-voice/${callId}/control`, { action: 'playout_drained', responseId: '   ' })).status,
    400
  );
  assert.equal(
    (await req('POST', `/api/sessions/${sessionId}/realtime-voice/${callId}/control`, { action: 'playout_drained', responseId: 123 })).status,
    400
  );

  // WS control accepts playout_drained cleanly and rejects invalid empty responseId with an error event.
  receivedOrder.length = 0;
  ws.send(JSON.stringify({ type: 'control', action: 'playout_drained', responseId: 'r1' }));
  ws.send(JSON.stringify({ type: 'control', action: 'playout_drained', responseId: '' }));
  for (let i = 0; i < 40 && !receivedOrder.some((m) => m.kind === 'json' && m.data.type === 'error'); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const wsErrors = receivedOrder.filter((m) => m.kind === 'json' && m.data.type === 'error');
  assert.equal(wsErrors.length, 1, 'valid WS playout_drained must not emit an error');
  assert.match(String(wsErrors[0]!.kind === 'json' ? wsErrors[0]!.data.message : ''), /Invalid responseId/);

  const wsClosed = new Promise<void>((resolve) => ws.addEventListener('close', () => resolve(), { once: true }));
  bridge.destroy();
  await wsClosed;
  await nextTick();
});
