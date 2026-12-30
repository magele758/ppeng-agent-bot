import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTsxModuleLoader } from '../test-utils/tsx-module-loader.ts';
import {
  attachDrainingEventSource,
  createPlayStreamDrainState,
  fetchPlayStreamResume,
  notePlayStreamDrain,
  playDrainReconnectsExhausted,
  playDrainResumeRequest,
  PLAY_STREAM_DRAIN_BASE_DELAY_MS,
  PLAY_STREAM_DRAIN_MAX_RECONNECTS,
  readPlayStreamWithDrain,
  sessionIdFromStreamUrl,
  sseSessionId,
  takePlayDrainReconnectDelayMs,
  waitForPlayStreamDrain,
  type PlayEventSourceLike,
} from './play-stream-draining.ts';

function sseResponse(frames: readonly string[]): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const SESSION_FRAME = 'event: session\ndata: {"session":{"id":"s-1"}}\n\n';
const DELTA_FRAME = 'event: model\ndata: {"type":"text_delta","text":"hi"}\n\n';
const DRAIN_FRAME = 'event: draining\ndata: {"reason":"deploy","graceMs":3000}\n\n';
const RESULT_FRAME = 'event: result\ndata: {"session":{"id":"s-1"}}\n\n';

test('notePlayStreamDrain records draining frames without reporting them to the stream consumer [AC:daemon-blue-green-phase2a#AC-5]', () => {
  const state = createPlayStreamDrainState();
  assert.equal(notePlayStreamDrain(state, 'model', { type: 'text_delta', text: 'x' }), false);
  assert.equal(state.notice, undefined);
  assert.equal(notePlayStreamDrain(state, 'draining', { reason: 'deploy', graceMs: 3000 }), true);
  assert.deepEqual(state.notice, { reason: 'deploy', graceMs: 3000 });
  assert.equal(notePlayStreamDrain(state, 'message', { type: 'draining', reason: 'deploy', graceMs: 1500 }), true);
  assert.deepEqual(state.notice, { reason: 'deploy', graceMs: 1500 });
  assert.equal(playDrainReconnectsExhausted(state), false);
});

test('takePlayDrainReconnectDelayMs bumps attempts with bounded jittered backoff [AC:daemon-blue-green-phase2a#AC-5]', () => {
  const state = createPlayStreamDrainState();
  assert.equal(
    takePlayDrainReconnectDelayMs(state, { baseDelayMs: 400, maxDelayMs: 2500, random: () => 1 }),
    500,
  );
  assert.equal(state.reconnects, 1);
  assert.equal(
    takePlayDrainReconnectDelayMs(state, { baseDelayMs: 400, maxDelayMs: 2500, random: () => 0 }),
    800,
  );
  assert.equal(state.reconnects, 2);
  assert.equal(playDrainReconnectsExhausted(state, { maxReconnects: 2 }), true);
  assert.equal(playDrainReconnectsExhausted(state, { maxReconnects: 3 }), false);
  assert.equal(
    playDrainReconnectsExhausted({ reconnects: PLAY_STREAM_DRAIN_MAX_RECONNECTS }),
    true,
  );
});

test('playDrainResumeRequest follows the session stream without a message body [AC:daemon-blue-green-phase2a#AC-5]', () => {
  assert.equal(sessionIdFromStreamUrl('/api/sessions/s%2F1/stream'), 's/1');
  assert.equal(sessionIdFromStreamUrl('/api/chat/stream'), undefined);
  assert.equal(sessionIdFromStreamUrl('/api/sessions/s-1/stream?after=2'), 's-1');
  assert.equal(sseSessionId('session', { session: { id: 's-1' } }), 's-1');
  assert.equal(sseSessionId('result', { session: { id: 's-2' } }), 's-2');
  assert.equal(sseSessionId('model', { session: { id: 's-3' } }), undefined);
  assert.equal(sseSessionId('session', { session: { id: '' } }), undefined);
  assert.deepEqual(playDrainResumeRequest('s/1'), {
    url: '/api/sessions/s%2F1/stream',
    body: { follow: true },
  });
  assert.equal(playDrainResumeRequest('   '), undefined);
  assert.equal(playDrainResumeRequest(undefined), undefined);
});

test('readPlayStreamWithDrain resumes a drained Play SSE stream without replaying user input [AC:daemon-blue-green-phase2a#AC-5]', async () => {
  const events: Array<{ event: string; payload: unknown }> = [];
  const waits: number[] = [];
  let resumes = 0;
  const result = await readPlayStreamWithDrain(
    sseResponse([SESSION_FRAME, DELTA_FRAME, DRAIN_FRAME]),
    (event, payload) => events.push({ event, payload }),
    {
      random: () => 0,
      wait: async (delayMs) => { waits.push(delayMs); },
      resume: async () => {
        resumes += 1;
        return sseResponse([DELTA_FRAME, RESULT_FRAME]);
      },
    },
  );
  assert.equal(resumes, 1);
  assert.deepEqual(waits, [PLAY_STREAM_DRAIN_BASE_DELAY_MS]);
  assert.deepEqual(events.map((item) => item.event), ['session', 'model', 'model', 'result']);
  assert.deepEqual(result, { drained: false, reconnects: 1 });
});

test('readPlayStreamWithDrain retries a failed resume handshake within the budget [AC:daemon-blue-green-phase2a#AC-5]', async () => {
  const events: string[] = [];
  const waits: number[] = [];
  let resumes = 0;
  const result = await readPlayStreamWithDrain(
    sseResponse([DRAIN_FRAME]),
    (event) => events.push(event),
    {
      baseDelayMs: 100,
      maxDelayMs: 1000,
      random: () => 0,
      wait: async (delayMs) => { waits.push(delayMs); },
      resume: async () => {
        resumes += 1;
        if (resumes === 1) throw new Error('new instance still starting');
        return sseResponse([RESULT_FRAME]);
      },
    },
  );
  assert.equal(resumes, 2);
  assert.deepEqual(waits, [100, 200]);
  assert.deepEqual(events, ['result']);
  assert.deepEqual(result, { drained: false, reconnects: 2 });
});

test('readPlayStreamWithDrain stops cleanly after the reconnect cap [AC:daemon-blue-green-phase2a#AC-5]', async () => {
  const waits: number[] = [];
  let resumes = 0;
  const result = await readPlayStreamWithDrain(
    sseResponse([DRAIN_FRAME]),
    () => {
      throw new Error('a draining frame must not reach the consumer');
    },
    {
      maxReconnects: 2,
      baseDelayMs: 100,
      maxDelayMs: 1000,
      random: () => 0,
      wait: async (delayMs) => { waits.push(delayMs); },
      resume: async () => {
        resumes += 1;
        return undefined;
      },
    },
  );
  assert.equal(resumes, 2);
  assert.deepEqual(waits, [100, 200]);
  assert.deepEqual(result, { drained: true, reconnects: 2 });
});

test('readPlayStreamWithDrain stops on abort without issuing another resume [AC:daemon-blue-green-phase2a#AC-5]', async () => {
  const controller = new AbortController();
  let resumes = 0;
  const result = await readPlayStreamWithDrain(
    sseResponse([DRAIN_FRAME]),
    () => undefined,
    {
      signal: controller.signal,
      wait: async () => { controller.abort(); },
      resume: async () => {
        resumes += 1;
        return sseResponse([RESULT_FRAME]);
      },
    },
  );
  assert.equal(resumes, 0);
  assert.deepEqual(result, { drained: true, reconnects: 1 });
});

test('waitForPlayStreamDrain settles immediately when the signal is already aborted', async () => {
  const controller = new AbortController();
  controller.abort();
  await waitForPlayStreamDrain(10_000, controller.signal);
});

test('fetchPlayStreamResume posts a follow-only body and ignores failed handshakes [AC:daemon-blue-green-phase2a#AC-5]', async () => {
  const previousFetch = globalThis.fetch;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return new Response('{}', { status: url.includes('s-2') ? 404 : 200 });
  }) as typeof fetch;
  try {
    const ok = await fetchPlayStreamResume(playDrainResumeRequest('s-1'));
    assert.equal(ok?.status, 200);
    assert.equal(calls[0]?.url, '/api/sessions/s-1/stream');
    assert.equal(calls[0]?.init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), { follow: true });
    assert.equal(await fetchPlayStreamResume(playDrainResumeRequest('s-2')), undefined);
    assert.equal(await fetchPlayStreamResume(undefined), undefined);
    assert.equal(calls.length, 2);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('readLiteTurnStream resumes a drained Lite turn through the follow endpoint [AC:daemon-blue-green-phase2a#AC-5]', async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const webRoot = resolve(here, '..');
  const loader = createTsxModuleLoader({ webRoot });
  const readLiteTurnStream = loader.load(join(webRoot, 'components/lite/lite-turn-request.ts'))
    .readLiteTurnStream as (
      response: Response,
      onEvent: (event: string, payload: unknown) => void,
      options: { sessionId?: string; signal?: AbortSignal },
    ) => Promise<boolean>;
  const previousFetch = globalThis.fetch;
  const followCalls: Array<{ url: string; body: unknown }> = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    followCalls.push({ url, body: JSON.parse(String(init?.body)) });
    return sseResponse([DELTA_FRAME, RESULT_FRAME]);
  }) as typeof fetch;
  const events: string[] = [];
  try {
    const endedCleanly = await readLiteTurnStream(
      sseResponse([DELTA_FRAME, DRAIN_FRAME]),
      (event) => events.push(event),
      { sessionId: 's-1' },
    );
    assert.equal(endedCleanly, true);
    assert.deepEqual(events, ['model', 'model', 'result']);
    assert.deepEqual(followCalls, [{ url: '/api/sessions/s-1/stream', body: { follow: true } }]);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

class FakeEventSource implements PlayEventSourceLike {
  readonly listeners = new Map<string, Set<(event: Event) => void>>();
  readonly url: string;
  closed = false;

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, listener: (event: Event) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: Event) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }

  emit(type: string, payload: unknown): void {
    const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener({ type, data } as unknown as Event);
    }
  }

  close(): void {
    this.closed = true;
  }
}

function createTimerQueue() {
  const pending: Array<{ run: () => void; delayMs: number }> = [];
  const cleared: unknown[] = [];
  let handle = 0;
  return {
    pending,
    cleared,
    setTimer(run: () => void, delayMs: number): unknown {
      handle += 1;
      pending.push({ run, delayMs });
      return handle;
    },
    clearTimer(timer: unknown): void {
      cleared.push(timer);
    },
    fireNext(): void {
      pending.shift()?.run();
    },
  };
}

function createGoalSourceHarness(maxReconnects?: number) {
  const sources: FakeEventSource[] = [];
  const timers = createTimerQueue();
  const received: string[] = [];
  const close = attachDrainingEventSource({
    eventNames: ['goals_snapshot', 'goals_changed'],
    onData: (event) => received.push(event.type),
    open: () => {
      const source = new FakeEventSource('/api/bots/bot-a/goals/events?sessionId=s-1');
      sources.push(source);
      return source;
    },
    random: () => 0,
    baseDelayMs: 250,
    maxDelayMs: 5_000,
    maxReconnects,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  return { sources, timers, received, close };
}

test('attachDrainingEventSource reconnects Bot Goals streams after draining and cleans up on unmount [AC:daemon-blue-green-phase2a#AC-5]', () => {
  const harness = createGoalSourceHarness();
  try {
    assert.equal(harness.sources.length, 1);
    const first = harness.sources[0]!;
    assert.equal(first.listenerCount('goals_snapshot'), 1);
    assert.equal(first.listenerCount('goals_changed'), 1);
    assert.equal(first.listenerCount('draining'), 1);

    first.emit('goals_snapshot', { goals: [] });
    assert.deepEqual(harness.received, ['goals_snapshot']);

    first.emit('draining', { reason: 'deploy', graceMs: 3000 });
    assert.equal(first.closed, true);
    assert.equal(first.listenerCount('goals_snapshot'), 0);
    assert.equal(first.listenerCount('draining'), 0);
    assert.equal(harness.timers.pending.length, 1);
    assert.equal(harness.timers.pending[0]!.delayMs, 250);

    harness.timers.fireNext();
    assert.equal(harness.sources.length, 2);
    const second = harness.sources[1]!;
    assert.equal(second.closed, false);
    assert.equal(second.listenerCount('goals_snapshot'), 1);
    assert.equal(second.listenerCount('draining'), 1);

    second.emit('goals_changed', { goals: [] });
    assert.deepEqual(harness.received, ['goals_snapshot', 'goals_changed']);

    second.emit('draining', { reason: 'deploy', graceMs: 3000 });
    assert.equal(harness.timers.pending[0]!.delayMs, 250, 'data resets the drain retry backoff');
  } finally {
    harness.close();
  }
  assert.equal(harness.sources[1]?.closed, true);
  assert.deepEqual(harness.timers.cleared.length, 1);
});

test('attachDrainingEventSource stops after the reconnect cap is reached [AC:daemon-blue-green-phase2a#AC-5]', () => {
  const harness = createGoalSourceHarness(1);
  try {
    harness.sources[0]!.emit('draining', { reason: 'deploy', graceMs: 3000 });
    harness.timers.fireNext();
    assert.equal(harness.sources.length, 2);
    harness.sources[1]!.emit('draining', { reason: 'deploy', graceMs: 3000 });
    assert.equal(harness.sources[1]!.closed, true);
    assert.equal(harness.timers.pending.length, 0);
    assert.equal(harness.sources.length, 2);
  } finally {
    harness.close();
  }
});

test('attachDrainingEventSource still hands over when the draining frame has no JSON payload [AC:daemon-blue-green-phase2a#AC-5]', () => {
  const harness = createGoalSourceHarness();
  try {
    const source = harness.sources[0]!;
    source.emit('draining', '');
    assert.equal(source.closed, true);
    assert.equal(harness.timers.pending.length, 1);
  } finally {
    harness.close();
  }
});

test('readPlayStreamWithDrain releases reader lock when onEvent throws and skips retry sleeps when canResume is false [AC:daemon-blue-green-phase2a#AC-5]', async () => {
  const errorRes = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('event: error\ndata: {"message":"boom"}\n\n'));
        controller.close();
      },
    }),
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
  await assert.rejects(
    readPlayStreamWithDrain(
      errorRes,
      () => { throw new Error('stream error'); },
      { resume: async () => undefined },
    ),
    /stream error/,
  );
  assert.equal(errorRes.body?.locked, false, 'reader lock must be released after onEvent throws');

  let waited = 0;
  let resumed = 0;
  const drainRes = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('event: draining\ndata: {"reason":"deploy","graceMs":1000}\n\n'));
        controller.close();
      },
    }),
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
  const outcome = await readPlayStreamWithDrain(
    drainRes,
    () => {},
    {
      canResume: () => false,
      wait: async () => { waited += 1; },
      resume: async () => { resumed += 1; return undefined; },
    },
  );
  assert.deepEqual(outcome, { drained: true, reconnects: 0 });
  assert.equal(waited, 0, 'should not sleep through retry intervals when no resume target exists');
  assert.equal(resumed, 0);
});
