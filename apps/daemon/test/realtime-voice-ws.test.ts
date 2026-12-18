import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { AuthorizationError, BotGoalService, RawAgentRuntime } from '@ppeng/agent-core';
import type { RequestAuth } from '@ppeng/agent-core';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { buildRoutePolicy } from '../dist/access/policy.js';
import { RealtimeVoiceWsServer } from '../dist/realtime-voice-ws.js';
import type {
  RealtimeVoiceAudioFrame,
  RealtimeVoiceWsConnection,
  RealtimeVoiceWsServerEvent,
  RealtimeVoiceWsServerOptions,
} from '../dist/realtime-voice-ws.js';
import { botGoalsRoutes } from '../dist/routes/bot-goals.js';
import { Router } from '../dist/routing.js';

async function open(url: string): Promise<WebSocket> {
  const ws = new WebSocket(url);
  ws.binaryType = 'arraybuffer';
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  ws.addEventListener('open', () => resolve(), { once: true });
  ws.addEventListener('error', () => reject(new Error('WebSocket upgrade refused')), { once: true });
  await promise;
  return ws;
}

async function wsServerFor(t: TestContext, options?: RealtimeVoiceWsServerOptions) {
  const server = new RealtimeVoiceWsServer(options);
  t.after(() => server.destroy());
  const [{ port }, concurrent] = await Promise.all([server.ensureListening('127.0.0.1', 0), server.ensureListening()]);
  assert.equal(concurrent.port, port);
  assert.ok(port > 0);
  return { server, port };
}

test('voice tickets authenticate exactly one upgrade and reject bad bindings, tampering and expiry [AC:realtime-agent-v2#AC-8]', { timeout: 5000 }, async t => {
  const { server } = await wsServerFor(t);
  const params = { callId: 'call + #1', sessionId: 'session-1' };
  const bound = await server.issueTicket(params);
  const badCall = new URL(bound.wsUrl);
  badCall.searchParams.set('callId', 'other');
  await assert.rejects(open(badCall.href), /upgrade refused/);
  await assert.rejects(open(bound.wsUrl), /upgrade refused/);
  const ticket = await server.issueTicket(params);
  assert.match(ticket.ticket, /^[0-9a-f]{64}$/);
  const badTicket = new URL(ticket.wsUrl);
  badTicket.searchParams.set('ticket', `${ticket.ticket.slice(0, -1)}${ticket.ticket.endsWith('a') ? 'b' : 'a'}`);
  await assert.rejects(open(badTicket.href), /upgrade refused/);
  const badPath = new URL(ticket.wsUrl);
  badPath.pathname = '/other';
  await assert.rejects(open(badPath.href), /upgrade refused/);
  const upgraded = await open(ticket.wsUrl);
  upgraded.close();
  await assert.rejects(open(ticket.wsUrl), /upgrade refused/);
  const expired = await server.issueTicket({ ...params, ttlMs: 0 });
  await assert.rejects(open(expired.wsUrl), /upgrade refused/);
});

test('voice exchanges PCM16, binary lengths and JSON over native WebSocket; destroy closes the call [AC:realtime-agent-v2#AC-8]', { timeout: 5000 }, async t => {
  const { promise: connected, resolve: onConnection } = Promise.withResolvers<RealtimeVoiceWsConnection>();
  const { server, port } = await wsServerFor(t, { onConnection });
  const ticket = await server.issueTicket({ callId: 'call-2', sessionId: 'session-2', userId: 'user-2' });
  const ws = await open(ticket.wsUrl);
  const conn = await connected;
  assert.deepEqual([conn.callId, conn.sessionId, conn.userId], ['call-2', 'session-2', 'user-2']);
  const { promise: control, resolve: onControl } = Promise.withResolvers<unknown>();
  conn.onControl(onControl);
  ws.send(JSON.stringify({ action: 'prompt', text: 'hello' }));
  assert.deepEqual(await control, { action: 'prompt', text: 'hello' });

  for (const [size, flags, format] of [[4, 0, 'pcm_24khz'], [256, 1, 'g711_ulaw_8khz'], [70_000, 0, 'pcm_24khz']] as const) {
    const audio = Buffer.alloc(size, 0x7f);
    const { promise: input, resolve: onAudioFrame } = Promise.withResolvers<RealtimeVoiceAudioFrame>();
    const unsubscribe = conn.onAudioFrame(onAudioFrame);
    ws.send(Buffer.concat([Buffer.from([1, flags, 0x12, 0x34]), audio]));
    assert.deepEqual(await input, { frameType: 1, flags, format, seq: 0x1234, data: audio });
    unsubscribe();
    const output = once(ws, 'message');
    assert.equal(conn.sendAudioBinary(audio, format, 0xabcd), true);
    assert.deepEqual(Buffer.from((await output)[0].data), Buffer.concat([Buffer.from([2, flags, 0xab, 0xcd]), audio]));
  }

  const event = { type: 'voice_state', callId: 'call-2', phase: 'ready' } as const;
  const output = once(ws, 'message');
  conn.sendEvent(event);
  assert.deepEqual(JSON.parse((await output)[0].data), event);
  const clientClosed = once(ws, 'close');
  const { promise: serverClosed, resolve: onClose } = Promise.withResolvers<void>();
  conn.onClose(onClose);
  await server.destroy();
  assert.equal((await clientClosed)[0].code, 1001);
  await serverClosed;
  await assert.rejects(fetch(`http://127.0.0.1:${port}`));
});

// The WHATWG WebSocket cannot send Ping frames. Exercise those and the upgrade head over TCP.
function maskedFrame(first: number, text: string): Buffer {
  const mask = Buffer.from([0x17, 0x29, 0x41, 0xff]);
  const payload = Buffer.from(text);
  for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ mask[i % 4]!;
  return Buffer.concat([Buffer.from([first, 0x80 | payload.length]), mask, payload]);
}

function socketReader(socket: Socket) {
  const iterator = socket.iterator({ destroyOnReturn: false });
  let buffer = Buffer.alloc(0);
  return async (end: (buffer: Buffer) => number): Promise<Buffer> => {
    let used = end(buffer);
    while (!used) {
      const chunk = await iterator.next();
      assert.equal(chunk.done, false, 'unexpected TCP EOF');
      buffer = Buffer.concat([buffer, chunk.value]);
      used = end(buffer);
    }
    const data = buffer.subarray(0, used);
    buffer = buffer.subarray(used);
    return data;
  };
}

async function rawSocket(t: TestContext, port: number, wsUrl: string, head = Buffer.alloc(0)) {
  const socket = connect(port, '127.0.0.1');
  t.after(() => { socket.destroy(); });
  await once(socket, 'connect');
  const read = socketReader(socket);
  const url = new URL(wsUrl);
  const request = Buffer.from(`GET ${url.pathname}${url.search} HTTP/1.1\r\nHost: ${url.host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`);
  socket.write(Buffer.concat([request, head]));
  const headers = await read(bytes => bytes.indexOf('\r\n\r\n') < 0 ? 0 : bytes.indexOf('\r\n\r\n') + 4);
  assert.match(headers.toString(), /^HTTP\/1\.1 101 /);
  assert.match(headers.toString(), /Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/);
  return { socket, read };
}

const smallFrameEnd = (bytes: Buffer) => bytes.length >= 2 && bytes.length >= 2 + bytes[1]! ? 2 + bytes[1]! : 0;

test('voice handles Ping/Pong, joined and split frames, fragmentation and the 256 KiB limit [AC:realtime-agent-v2#AC-8]', { timeout: 5000 }, async t => {
  const { promise: control, resolve } = Promise.withResolvers<unknown>();
  const { server, port } = await wsServerFor(t, { onConnection: conn => conn.onControl(resolve) });
  const ticket = await server.issueTicket({ callId: 'call-3', sessionId: 'session-3' });
  const { socket, read } = await rawSocket(t, port, ticket.wsUrl, maskedFrame(0x09 | 0x80, 'head'));
  assert.deepEqual(await read(smallFrameEnd), Buffer.concat([Buffer.from([0x8a, 4]), Buffer.from('head')]));
  const last = maskedFrame(0x80, '"prompt"}');
  socket.write(Buffer.concat([maskedFrame(0x01, '{"action":'), maskedFrame(0x89, 'ping'), last.subarray(0, 3)]));
  assert.deepEqual(await read(smallFrameEnd), Buffer.concat([Buffer.from([0x8a, 4]), Buffer.from('ping')]));
  socket.write(last.subarray(3));
  assert.deepEqual(await control, { action: 'prompt' });

  const oversized = Buffer.alloc(14);
  oversized[0] = 0x82;
  oversized[1] = 0xff;
  oversized.writeBigUInt64BE(BigInt(256 * 1024 + 1), 2);
  socket.write(oversized);
  const close = await read(smallFrameEnd);
  assert.equal(close[0], 0x88);
  assert.equal(close.readUInt16BE(2), 1009);
});

async function rawUpgrade(t: TestContext, port: number, wsUrl: string, origin?: string) {
  const socket = connect(port, '127.0.0.1');
  t.after(() => { socket.destroy(); });
  await once(socket, 'connect');
  const read = socketReader(socket);
  const url = new URL(wsUrl);
  const originHeader = origin === undefined ? '' : `Origin: ${origin}\r\n`;
  socket.write(
    `GET ${url.pathname}${url.search} HTTP/1.1\r\n` +
    `Host: ${url.host}\r\n` +
    originHeader +
    `Connection: Upgrade\r\n` +
    `Upgrade: websocket\r\n` +
    `Sec-WebSocket-Version: 13\r\n` +
    `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`
  );
  const headers = await read(bytes => bytes.indexOf('\r\n\r\n') < 0 ? 0 : bytes.indexOf('\r\n\r\n') + 4);
  return { socket, read, statusLine: headers.toString().split('\r\n', 1)[0] ?? '' };
}

test('voice tickets enforce RFC 6455 Origin binding without consuming on 403 and stay single-use [AC:realtime-agent-v2#AC-8]', { timeout: 5000 }, async t => {
  const { server, port } = await wsServerFor(t);
  await assert.rejects(
    server.issueTicket({ callId: 'bad-origin', sessionId: 'session-origin', allowedOrigin: 'javascript:alert(1)' }),
    TypeError
  );
  await assert.rejects(
    server.issueTicket({ callId: 'empty-origin', sessionId: 'session-origin', allowedOrigin: '   ' }),
    TypeError
  );

  const ticket = await server.issueTicket({
    callId: 'call-origin',
    sessionId: 'session-origin',
    userId: 'user-origin',
    allowedOrigin: 'https://lab.example.com:8443',
  });

  const evil = await rawUpgrade(t, port, ticket.wsUrl, 'https://evil.example');
  assert.equal(evil.statusLine, 'HTTP/1.1 403 Forbidden');
  evil.socket.destroy();

  const missingOrigin = await rawUpgrade(t, port, ticket.wsUrl);
  assert.equal(missingOrigin.statusLine, 'HTTP/1.1 403 Forbidden');
  missingOrigin.socket.destroy();

  const accepted = await rawUpgrade(t, port, ticket.wsUrl, 'https://lab.example.com:8443');
  assert.equal(accepted.statusLine, 'HTTP/1.1 101 Switching Protocols');
  accepted.socket.destroy();

  const replayed = await rawUpgrade(t, port, ticket.wsUrl, 'https://lab.example.com:8443');
  assert.equal(replayed.statusLine, 'HTTP/1.1 403 Forbidden');
  replayed.socket.destroy();

  const normalized = await server.issueTicket({
    callId: 'call-origin-case',
    sessionId: 'session-origin',
    userId: 'user-origin',
    allowedOrigin: 'HTTPS://LAB.EXAMPLE.COM:8443/',
  });
  const wrongUser = new URL(normalized.wsUrl);
  wrongUser.searchParams.set('userId', 'other-user');
  const mismatchUser = await rawUpgrade(t, port, wrongUser.href, 'https://lab.example.com:8443');
  assert.equal(mismatchUser.statusLine, 'HTTP/1.1 403 Forbidden');
  mismatchUser.socket.destroy();
  const afterUserBurn = await rawUpgrade(t, port, normalized.wsUrl, 'https://lab.example.com:8443');
  assert.equal(afterUserBurn.statusLine, 'HTTP/1.1 403 Forbidden');
  afterUserBurn.socket.destroy();
});

test('voice sends audio_meta server events cleanly as JSON over WebSocket [AC:realtime-agent-v2#AC-8]', { timeout: 5000 }, async t => {
  const { promise: connected, resolve: onConnection } = Promise.withResolvers<RealtimeVoiceWsConnection>();
  const { server } = await wsServerFor(t, { onConnection });
  const ticket = await server.issueTicket({ callId: 'call-meta', sessionId: 'session-meta' });
  const ws = await open(ticket.wsUrl);
  t.after(() => { ws.close(); });
  const conn = await connected;

  const metaEvent: RealtimeVoiceWsServerEvent = {
    type: 'audio_meta',
    callId: 'call-meta',
    responseId: 'r1',
    itemId: 'i1',
    format: 'pcm_24khz',
  };
  const received = once(ws, 'message');
  conn.sendEvent(metaEvent);
  assert.deepEqual(JSON.parse((await received)[0].data), metaEvent);
  ws.close();
});

test('voice drops audio for a slow reader and still shuts down [AC:realtime-agent-v2#AC-8]', { timeout: 5000 }, async t => {
  const { server, port } = await wsServerFor(t, { onConnection: conn => {
    conn.onControl(() => {
      const data = Buffer.alloc(256 * 1024 - 4);
      let queued = 0;
      for (; queued < 128; queued++) {
        if (!conn.sendAudioBinary(data, 'pcm_24khz', queued)) break;
      }
      result.resolve(queued);
    });
  } });
  const result = Promise.withResolvers<number>();
  const ticket = await server.issueTicket({ callId: 'slow', sessionId: 'slow' });
  const { socket } = await rawSocket(t, port, ticket.wsUrl);
  socket.write(maskedFrame(0x81, '{"action":"greet"}'));
  const queued = await result.promise;
  assert.ok(queued > 0 && queued < 128, `expected a bounded queue, accepted ${queued} frames`);
  await server.destroy();
});

async function startGoalHttp(t: TestContext) {
  const dir = createTempDir(t, 'realtime-voice-goals-');
  const runtime = new RawAgentRuntime({
    repoRoot: dir, stateDir: join(dir, 'state'),
    modelAdapter: { name: 'goals-sse', async runTurn() { return { stopReason: 'end', assistantParts: [] }; }, async summarizeMessages() { return ''; } }
  });
  const router = new Router({
    readBody: async () => ({}), policy: buildRoutePolicy({ runtime, owners: runtime.store.resourceOwners() })
  }).addAll(botGoalsRoutes(runtime));
  const server = createServer((request, response) => {
    const user = request.headers.authorization;
    const auth: RequestAuth = { isolate: true, labProxy: true, user: user ? { id: user, tenantId: 'test' } : null };
    void router.dispatch(request, response, new URL(request.url!, 'http://localhost'), auth).then(found => {
      if (!found) { response.statusCode = 404; response.end(); }
    }).catch(error => {
      response.statusCode = error instanceof AuthorizationError ? 403 : 400;
      response.end(String(error));
    });
  });
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    await runtime.destroy();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { root: `http://127.0.0.1:${address.port}`, runtime };
}

function goalEventReader(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decode = new TextDecoder();
  let buffer = '';
  return {
    cancel: () => reader.cancel(),
    async read() {
      while (!buffer.includes('\n\n')) {
        const { done, value } = await reader.read();
        assert.equal(done, false, 'unexpected SSE EOF');
        buffer += decode.decode(value, { stream: true });
      }
      const end = buffer.indexOf('\n\n');
      const [event, data] = buffer.slice(0, end).split('\n');
      buffer = buffer.slice(end + 2);
      return { event: event!.slice(7), data: JSON.parse(data!.slice(6)) };
    }
  };
}

test('goals SSE checks session visibility and pushes scoped goal/approval changes without proxy buffering [AC:realtime-agent-v2#AC-5]', { timeout: 15_000 }, async t => {
  const { root, runtime } = await startGoalHttp(t);
  const bot = runtime.createBot({ name: 'Goals SSE' });
  const sessionId = runtime.openBot(bot.id, { userId: 'alice', tenantId: 'test' }).sessionId;
  const other = runtime.openBot(bot.id, { userId: 'bob', tenantId: 'test' }).sessionId;
  const service = new BotGoalService(runtime.store, Date.now, sessionId);
  const otherService = new BotGoalService(runtime.store, Date.now, other);
  const goal = service.create({ botId: bot.id, sessionId, title: 'Stream me', objective: 'Stream me' });
  otherService.create({ botId: bot.id, sessionId: other, title: 'Private', objective: 'Private' });
  runtime.store.createApproval({ sessionId: other, toolName: 'private', reason: 'private', args: {} });
  const url = `${root}/api/bots/${bot.id}/goals/events?sessionId=${sessionId}`;
  const denied = await fetch(url, { headers: { authorization: 'bob' } });
  assert.equal(denied.status, 403);
  assert.doesNotMatch(denied.headers.get('content-type') ?? '', /event-stream/);
  const abort = new AbortController();
  const response = await fetch(url, { headers: { authorization: 'alice' }, signal: abort.signal });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-accel-buffering'), 'no');
  assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
  const stream = goalEventReader(response.body!);
  try {
    const first = await stream.read();
    assert.equal(first.event, 'goals_snapshot');
    assert.deepEqual(first.data.goals.map((item: { id: string }) => item.id), [goal.id]);
    assert.deepEqual(first.data.pendingApprovals, []);
    assert.match(first.data.revisionDigest, /^[0-9a-f]{64}$/);

    service.control(bot.id, goal.id, 'pause');
    const next = await stream.read();
    assert.equal(next.event, 'goals_changed');
    assert.equal(next.data.goals[0].status, 'paused');
    assert.notEqual(first.data.revisionDigest, next.data.revisionDigest);

    const approval = runtime.store.createApproval({ sessionId, toolName: 'example', reason: 'test', args: {} });
    const pending = await stream.read();
    assert.equal(pending.event, 'goals_changed');
    assert.deepEqual(pending.data.pendingApprovals.map((item: { id: string }) => item.id), [approval.id]);
    assert.notEqual(pending.data.revisionDigest, next.data.revisionDigest);

    runtime.store.updateApproval(approval.id, 'rejected');
    const cleared = await stream.read();
    assert.deepEqual(cleared.data.pendingApprovals, []);
    assert.equal(cleared.data.revisionDigest, next.data.revisionDigest);
    await stream.cancel();
  } finally {
    abort.abort();
  }
});
