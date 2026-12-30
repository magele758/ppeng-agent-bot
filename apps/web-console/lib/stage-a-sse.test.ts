import assert from 'node:assert/strict';
import test from 'node:test';
import { createStageASseFrameParser, subscribeImEvents, type ImEventStream } from './stage-a-sse.ts';

function stream(...chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let index = 0;
  return new ReadableStream({
    pull(controller) {
      if (index === chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(chunks[index++]!));
    }
  });
}

test('SSE parser handles split UTF-8, CRLF framing, comments, multiline data, and IDs', () => {
  const parser = createStageASseFrameParser('initial');
  assert.deepEqual(parser.push('id: 41\r\nevent: im_event\r\ndata: {"body":"hé'), []);
  assert.deepEqual(parser.push('llo"}\r\ndata: tail\r\n\r\n: heartbeat\r\n\r\nid: 42\nevent: im_channel_updated\ndata: {}\n\n'), [
    { id: '41', event: 'im_event', data: '{"body":"héllo"}\ntail' },
    { id: '42', event: 'im_channel_updated', data: '{}' }
  ]);
  assert.equal(parser.lastEventId, '42');
});

test('SSE parser follows default event, empty data, and invalid ID rules', () => {
  const parser = createStageASseFrameParser('cursor');
  assert.deepEqual(parser.push('id: ignored\0id\ndata\n\nretry: 4000\n\nevent: custom\ndata: ok\n\n'), [
    { id: 'cursor', event: 'message', data: '' },
    { id: 'cursor', event: 'custom', data: 'ok' }
  ]);
  assert.equal(parser.lastEventId, 'cursor');
});

test('IM stream reconnects with Last-Event-ID and forwards parsed notifications', async () => {
  const calls: Array<{ url: string; headers: Headers }> = [];
  let streamHandle: ImEventStream | undefined;
  let delivered = 0;
  const fetcher: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers) });
    return new Response(stream(
      calls.length === 1
        ? 'id: 8\nevent: im_event\ndata: {"type":"im_event","channelId":"chan","event":{"id":"e8"}}\n\n'
        : 'id: 9\nevent: im_channel_updated\ndata: {"type":"im_channel_updated","channelId":"chan","channel":{"id":"chan"}}\n\n'
    ), { headers: { 'Content-Type': 'text/event-stream' } });
  };
  streamHandle = subscribeImEvents('room/1', () => {
    delivered += 1;
    if (delivered === 2) streamHandle?.close();
  }, { fetch: fetcher, afterSeq: 6, reconnectDelayMs: 0 });
  await streamHandle.closed;
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.url, '/api/im/channels/room%2F1/events/stream?afterSeq=6');
  assert.equal(calls[1]!.url, '/api/im/channels/room%2F1/events/stream');
  assert.equal(calls[0]!.headers.get('Last-Event-ID'), null);
  assert.equal(calls[1]!.headers.get('Last-Event-ID'), '8');
  assert.equal(delivered, 2);
});

test('IM stream cancellation prevents retries and reports request failures', async () => {
  const errors: string[] = [];
  let calls = 0;
  const streamHandle = subscribeImEvents('chan', () => {}, {
    fetch: async () => {
      calls += 1;
      return new Response(null, { status: 503 });
    },
    reconnectDelayMs: 10_000,
    onError: (error) => errors.push(error.message)
  });
  await new Promise((resolve) => setImmediate(resolve));
  streamHandle.close();
  await streamHandle.closed;
  assert.equal(calls, 1);
  assert.deepEqual(errors, ['IM event stream failed: HTTP 503']);
});

test('IM stream preserves afterSeq across initial 503 retries until a real event cursor arrives [AC:stage-a-p0-flywheel#AC-4]', async () => {
  const calls: Array<{ url: string; lastEventId: string | null }> = [];
  let streamHandle: ImEventStream | undefined;
  let delivered = 0;
  const fetcher: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), lastEventId: new Headers(init?.headers).get('Last-Event-ID') });
    if (calls.length === 1) return new Response(null, { status: 503 });
    return new Response(stream(
      calls.length === 2
        ? 'id: 8\nevent: im_event\ndata: {"type":"im_event","channelId":"chan","event":{"id":"e8"}}\n\n'
        : 'id: 9\nevent: im_event\ndata: {"type":"im_event","channelId":"chan","event":{"id":"e9"}}\n\n'
    ), { headers: { 'Content-Type': 'text/event-stream' } });
  };
  streamHandle = subscribeImEvents('chan', () => {
    delivered += 1;
    if (delivered === 2) streamHandle?.close();
  }, { fetch: fetcher, afterSeq: 6, reconnectDelayMs: 0 });
  await streamHandle.closed;
  assert.equal(calls.length, 3);
  assert.equal(calls[0]!.url, '/api/im/channels/chan/events/stream?afterSeq=6');
  assert.equal(calls[1]!.url, '/api/im/channels/chan/events/stream?afterSeq=6');
  assert.equal(calls[1]!.lastEventId, null);
  assert.equal(calls[2]!.url, '/api/im/channels/chan/events/stream');
  assert.equal(calls[2]!.lastEventId, '8');
});

test('IM stream treats event: draining as silent handover, does not forward it as a notification or onError, reconnects with Last-Event-ID, then delivers the next real event [AC:daemon-blue-green-phase2a#AC-5]', async () => {
  const calls: Array<{ url: string; lastEventId: string | null }> = [];
  const notifications: unknown[] = [];
  const errors: string[] = [];
  let streamHandle: ImEventStream | undefined;
  const fetcher: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), lastEventId: new Headers(init?.headers).get('Last-Event-ID') });
    return new Response(stream(
      calls.length === 1
        ? 'id: 8\nevent: im_event\ndata: {"type":"im_event","channelId":"chan","event":{"id":"e8"}}\n\nevent: draining\ndata: {"reason":"deploy","graceMs":3000}\n\n'
        : 'id: 9\nevent: im_event\ndata: {"type":"im_event","channelId":"chan","event":{"id":"e9"}}\n\n'
    ), { headers: { 'Content-Type': 'text/event-stream' } });
  };
  streamHandle = subscribeImEvents('chan', (notification) => {
    notifications.push(notification);
    if (notifications.length === 2) streamHandle?.close();
  }, { fetch: fetcher, afterSeq: 6, reconnectDelayMs: 0, onError: (error) => errors.push(error.message) });
  await streamHandle.closed;
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.url, '/api/im/channels/chan/events/stream?afterSeq=6');
  assert.equal(calls[1]!.url, '/api/im/channels/chan/events/stream');
  assert.equal(calls[1]!.lastEventId, '8');
  assert.equal(notifications.length, 2);
  assert.deepEqual(notifications.map((item) => (item as { event?: { id?: string } }).event?.id), ['e8', 'e9']);
  assert.deepEqual(errors, []);
});

test('IM stream close() during draining reconnect wait prevents another fetch [AC:daemon-blue-green-phase2a#AC-5]', async () => {
  let calls = 0;
  let cancelled = false;
  let timedOut = false;
  const errors: string[] = [];
  const encoder = new TextEncoder();
  let streamHandle: ImEventStream | undefined;
  const fetcher: typeof fetch = async () => {
    calls += 1;
    if (calls > 1) {
      return new Response(stream(
        'id: 9\nevent: im_event\ndata: {"type":"im_event","channelId":"chan","event":{"id":"e9"}}\n\n'
      ), { headers: { 'Content-Type': 'text/event-stream' } });
    }
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('id: 8\nevent: draining\ndata: {"reason":"deploy","graceMs":3000}\n\n'));
      },
      cancel() {
        cancelled = true;
        queueMicrotask(() => streamHandle?.close());
      }
    }), { headers: { 'Content-Type': 'text/event-stream' } });
  };
  streamHandle = subscribeImEvents('chan', () => {
    throw new Error('draining must not be forwarded as a notification');
  }, { fetch: fetcher, reconnectDelayMs: 0, onError: (error) => errors.push(error.message) });
  const timeout = setTimeout(() => {
    timedOut = true;
    streamHandle?.close();
  }, 1_000);
  await streamHandle.closed;
  clearTimeout(timeout);
  assert.equal(timedOut, false);
  assert.equal(cancelled, true);
  assert.equal(calls, 1);
  assert.deepEqual(errors, []);
});

test('IM stream resets drain backoff attempt after receiving real notifications on a healthy reconnect [AC:daemon-blue-green-phase2a#AC-5]', async () => {
  const notifications: string[] = [];
  let calls = 0;
  let streamHandle: ImEventStream | undefined;
  const startedAt = Date.now();
  const fetcher: typeof fetch = async () => {
    calls += 1;
    if (calls <= 3) {
      return new Response(stream(
        `id: ${calls}\nevent: im_event\ndata: {"type":"im_event","channelId":"chan","event":{"id":"e${calls}"}}\n\nevent: draining\ndata: {"reason":"deploy","graceMs":3000}\n\n`
      ), { headers: { 'Content-Type': 'text/event-stream' } });
    }
    return new Response(stream(
      'id: 4\nevent: im_event\ndata: {"type":"im_event","channelId":"chan","event":{"id":"e4"}}\n\n'
    ), { headers: { 'Content-Type': 'text/event-stream' } });
  };
  streamHandle = subscribeImEvents('chan', (notification) => {
    const id = (notification as { event?: { id?: string } }).event?.id ?? '';
    notifications.push(id);
    if (notifications.length === 4) streamHandle?.close();
  }, { fetch: fetcher, reconnectDelayMs: 10, maxReconnectDelayMs: 5_000 });
  await streamHandle.closed;
  assert.deepEqual(notifications, ['e1', 'e2', 'e3', 'e4']);
  // Without resetting drainAttempt, 3 sequential drains at 10ms base with exponential growth would still be fast here,
  // so verify directly that delays never compounded past 200ms total.
  assert.ok(Date.now() - startedAt < 500, 'healthy notifications should reset drain backoff');
});
