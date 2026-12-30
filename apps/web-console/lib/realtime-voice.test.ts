import assert from 'node:assert/strict';
import test from 'node:test';
import { pollApi } from './api.ts';
import { en as enMessages } from './i18n/messages/en/index.ts';
import { zh as zhMessages } from './i18n/messages/zh/index.ts';
import { translate } from './i18n/t.ts';
import {
  VOICE_SYNC_PREFIX,
  formatLiteSubmitWithTextFiles,
  formatVoiceSyncSummary,
  redactVoiceSyncText,
  summarizeLitePayloadForVoice,
} from './lite-media-draft.ts';
import {
  VOICE_FRAME_CLIENT_AUDIO_IN,
  VOICE_FRAME_SERVER_AUDIO_OUT,
  int16ToPcm16Bytes,
  packVoiceBinaryFrame,
  unpackVoiceBinaryFrame,
} from './realtime-voice-audio.ts';
import {
  createRealtimeVoiceTransport,
  type RealtimeVoiceBinaryAudioChunk,
  type RealtimeVoiceEventSourceLike,
  type RealtimeVoiceSocketLike,
  type RealtimeVoiceTransportState,
} from './realtime-voice-transport.ts';
import {
  DEFAULT_REALTIME_VOICE_SETTINGS,
  botGoalsEventsUrl,
  fetchRealtimeVoiceHealth,
  fetchRealtimeVoiceSettings,
  probeRealtimeVoiceEndpoint,
  realtimeVoiceEventsUrl,
  requestRealtimeVoiceWsTicket,
  saveRealtimeVoiceSettings,
  sendRealtimeVoiceAudio,
  sendRealtimeVoiceControl,
  startRealtimeVoiceCall,
  stopRealtimeVoiceCall,
  type RealtimeVoiceAgentOptions,
  type RealtimeVoiceAudioFormat,
  type RealtimeVoiceCallPhase,
  type RealtimeVoiceControlAction,
  type RealtimeVoiceControlBody,
  type RealtimeVoiceHealthResult,
  type RealtimeVoiceSettings,
  type RealtimeVoiceSettingsResponse,
  type RealtimeVoiceSseEvent,
  type RealtimeVoiceStartCallBody,
  type RealtimeVoiceStartCallResult,
  type RealtimeVoiceWireFormat,
  type RealtimeVoiceWsTicket,
  type VoiceAnnouncementPriority,
  type VoiceAnnouncementStatus,
  type VoiceToolTier,
} from './realtime-voice.ts';

interface RecordedRequest {
  url: string;
  init: RequestInit | undefined;
}

function stubFetch(
  t: { after: (fn: () => void) => void },
  responder: (url: string, init?: RequestInit) => Response | Promise<Response>,
): RecordedRequest[] {
  const calls: RecordedRequest[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    return await responder(url, init);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  return calls;
}

function headerValue(headers: HeadersInit | undefined, name: string): string | null {
  return new Headers(headers ?? {}).get(name);
}

test('DEFAULT_REALTIME_VOICE_SETTINGS matches contract defaults [AC:realtime-voice#AC-1]', () => {
  const expected: RealtimeVoiceSettings = {
    enabled: false,
    endpointUrl: '',
    instructions: '',
    audioFormat: 'pcm_24khz',
    enableTools: true,
    persistTranscript: true,
    voiceLabel: 'Lydia (audio-book / Koto)',
  };
  assert.deepEqual(DEFAULT_REALTIME_VOICE_SETTINGS, expected);

  // Compile-time smoke references for mirror types exported by realtime-voice.ts
  const format: RealtimeVoiceAudioFormat = 'g711_ulaw_8khz';
  const wire: RealtimeVoiceWireFormat = { type: 'audio/pcmu' };
  const phase: RealtimeVoiceCallPhase = 'listening';
  const action: RealtimeVoiceControlAction = 'cancel';
  const event: RealtimeVoiceSseEvent = { type: 'voice_state', callId: 'c1', phase };
  assert.equal(format, 'g711_ulaw_8khz');
  assert.equal(wire.type, 'audio/pcmu');
  assert.equal(action, 'cancel');
  assert.equal(event.type, 'voice_state');
});

test('fetchRealtimeVoiceSettings and saveRealtimeVoiceSettings hit settings endpoints with JSON [AC:realtime-voice#AC-1]', async (t) => {
  const savedPayload: RealtimeVoiceSettingsResponse = {
    settings: {
      ...DEFAULT_REALTIME_VOICE_SETTINGS,
      enabled: true,
      endpointUrl: 'ws://relay.example.test:8795/v1/realtime',
    },
    defaults: DEFAULT_REALTIME_VOICE_SETTINGS,
    healthUrl: 'http://relay.example.test:8795/health',
  };

  let step = 0;
  const calls = stubFetch(t, () => {
    step += 1;
    if (step === 1) {
      return new Response(
        JSON.stringify({
          settings: DEFAULT_REALTIME_VOICE_SETTINGS,
          defaults: DEFAULT_REALTIME_VOICE_SETTINGS,
          healthUrl: '',
        }),
        { status: 200 },
      );
    }
    if (step === 2) {
      return new Response(JSON.stringify(savedPayload), { status: 200 });
    }
    return new Response(JSON.stringify({ error: 'invalid_endpoint_url' }), { status: 400 });
  });

  const initial = await fetchRealtimeVoiceSettings();
  assert.deepEqual(initial.settings, DEFAULT_REALTIME_VOICE_SETTINGS);
  assert.equal(initial.healthUrl, '');
  assert.equal(calls[0].url, '/api/realtime-voice/settings');
  assert.equal(calls[0].init?.method, undefined);

  const patch: Partial<RealtimeVoiceSettings> = {
    enabled: true,
    endpointUrl: 'ws://relay.example.test:8795/v1/realtime',
  };
  const saved = await saveRealtimeVoiceSettings(patch);
  assert.deepEqual(saved, savedPayload);
  assert.equal(calls[1].url, '/api/realtime-voice/settings');
  assert.equal(calls[1].init?.method, 'PATCH');
  assert.equal(headerValue(calls[1].init?.headers, 'content-type'), 'application/json');
  assert.deepEqual(JSON.parse(String(calls[1].init?.body)), patch);

  await assert.rejects(
    () => saveRealtimeVoiceSettings({ endpointUrl: 'http://invalid' }),
    /invalid_endpoint_url/,
  );
});

test('fetchRealtimeVoiceHealth and probeRealtimeVoiceEndpoint unwrap { health } [AC:realtime-voice#AC-2]', async (t) => {
  const onlineHealth: RealtimeVoiceHealthResult = {
    ok: true,
    healthUrl: 'http://relay.example.test:8795/health',
    sessions: 1,
    capacity: 4,
    latencyMs: 18,
  };
  const offlineHealth: RealtimeVoiceHealthResult = {
    ok: false,
    healthUrl: 'http://127.0.0.1:9999/health',
    latencyMs: 52,
    error: 'connect ECONNREFUSED',
  };

  let idx = 0;
  const responses = [onlineHealth, onlineHealth, offlineHealth, offlineHealth];
  const calls = stubFetch(t, () => {
    const health = responses[idx++];
    return new Response(JSON.stringify({ health }), { status: 200 });
  });

  const health = await fetchRealtimeVoiceHealth();
  assert.deepEqual(health, onlineHealth);
  assert.equal(calls[0].url, '/api/realtime-voice/health');
  assert.equal(calls[0].init?.cache, 'no-store');
  assert.equal(calls[0].init?.method, undefined);

  const probeSaved = await probeRealtimeVoiceEndpoint();
  assert.deepEqual(probeSaved, onlineHealth);
  assert.equal(calls[1].url, '/api/realtime-voice/probe');
  assert.equal(calls[1].init?.method, 'POST');
  assert.equal(headerValue(calls[1].init?.headers, 'content-type'), 'application/json');
  assert.deepEqual(JSON.parse(String(calls[1].init?.body)), {});

  const probeExplicit = await probeRealtimeVoiceEndpoint('ws://127.0.0.1:9999/v1/realtime');
  assert.deepEqual(probeExplicit, offlineHealth);
  assert.equal(calls[2].url, '/api/realtime-voice/probe');
  assert.equal(calls[2].init?.method, 'POST');
  assert.deepEqual(JSON.parse(String(calls[2].init?.body)), {
    endpointUrl: 'ws://127.0.0.1:9999/v1/realtime',
  });

  await probeRealtimeVoiceEndpoint('');
  assert.deepEqual(JSON.parse(String(calls[3].init?.body)), { endpointUrl: '' });
});

test('startRealtimeVoiceCall encodes sessionId and posts optional call options [AC:realtime-voice#AC-3]', async (t) => {
  const result: RealtimeVoiceStartCallResult = {
    callId: 'call_42',
    sessionId: 'sess/a b?c#1',
    audioFormat: 'pcm_24khz',
    voiceLabel: 'Lydia (audio-book / Koto)',
  };

  const calls = stubFetch(t, () => new Response(JSON.stringify(result), { status: 201 }));

  const first = await startRealtimeVoiceCall('sess/a b?c#1');
  assert.deepEqual(first, result);
  assert.equal(calls[0].url, '/api/sessions/sess%2Fa%20b%3Fc%231/realtime-voice/start');
  assert.equal(calls[0].init?.method, 'POST');
  assert.equal(headerValue(calls[0].init?.headers, 'content-type'), 'application/json');
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), {});

  const body: RealtimeVoiceStartCallBody = {
    instructions: 'Speak concisely in Chinese.',
    voiceLabel: 'Lydia',
  };
  const second = await startRealtimeVoiceCall('sess-2', body);
  assert.deepEqual(second, result);
  assert.equal(calls[1].url, '/api/sessions/sess-2/realtime-voice/start');
  assert.deepEqual(JSON.parse(String(calls[1].init?.body)), body);
});

test('realtimeVoiceEventsUrl URL-encodes both sessionId and callId [AC:realtime-voice#AC-3]', () => {
  assert.equal(
    realtimeVoiceEventsUrl('sess-1', 'call-9'),
    '/api/sessions/sess-1/realtime-voice/call-9/events',
  );
  assert.equal(
    realtimeVoiceEventsUrl('sess/1 a?b', 'call/2#c%d'),
    '/api/sessions/sess%2F1%20a%3Fb/realtime-voice/call%2F2%23c%25d/events',
  );
});

test('sendRealtimeVoiceAudio posts base64 audio via direct fetch, handles 204/200/errors, and preserves pendingPolls [AC:realtime-voice#AC-3]', async (t) => {
  let releasePoll!: (res: Response) => void;
  let pollFetches = 0;
  let audioStep = 0;

  const calls = stubFetch(t, (url) => {
    if (url === '/api/rv-audio-poll-check') {
      pollFetches += 1;
      return new Promise<Response>((resolve) => {
        releasePoll = resolve;
      });
    }
    audioStep += 1;
    if (audioStep === 1) return new Response(null, { status: 204 });
    if (audioStep === 2) return new Response(JSON.stringify({ ok: true }), { status: 200 });
    if (audioStep === 3) return new Response(JSON.stringify({ error: 'call_not_found' }), { status: 404 });
    if (audioStep === 4) return new Response('Bad Gateway', { status: 502 });
    return new Response(JSON.stringify({ error: '' }), { status: 400 });
  });

  // Start an in-flight poll; sending audio frames must NOT clear api.ts pendingPolls.
  const poll1 = pollApi('/api/rv-audio-poll-check');
  await Promise.resolve();

  await sendRealtimeVoiceAudio('sess/1', 'call/2', 'AAAA');
  await sendRealtimeVoiceAudio('sess/1', 'call/2', 'BBBB');

  const poll2 = pollApi('/api/rv-audio-poll-check');
  await Promise.resolve();
  assert.equal(pollFetches, 1, 'direct fetch in sendRealtimeVoiceAudio must not clear pendingPolls');
  releasePoll(new Response(JSON.stringify({ ok: true }), { status: 200 }));
  assert.deepEqual(await poll1, { ok: true });
  assert.deepEqual(await poll2, { ok: true });

  const audioCalls = calls.filter((c) => c.url.endsWith('/audio'));
  assert.equal(audioCalls.length, 2);
  assert.equal(audioCalls[0].url, '/api/sessions/sess%2F1/realtime-voice/call%2F2/audio');
  assert.equal(audioCalls[0].init?.method, 'POST');
  assert.equal(headerValue(audioCalls[0].init?.headers, 'content-type'), 'application/json');
  assert.deepEqual(JSON.parse(String(audioCalls[0].init?.body)), { audio: 'AAAA' });
  assert.deepEqual(JSON.parse(String(audioCalls[1].init?.body)), { audio: 'BBBB' });

  await assert.rejects(() => sendRealtimeVoiceAudio('sess/1', 'call/2', 'CCCC'), /^Error: call_not_found$/);
  await assert.rejects(() => sendRealtimeVoiceAudio('sess/1', 'call/2', 'DDDD'), /^Error: HTTP 502$/);
  await assert.rejects(() => sendRealtimeVoiceAudio('sess/1', 'call/2', 'EEEE'), /^Error: HTTP 400$/);
});

test('sendRealtimeVoiceControl sends cancel, greet, and prompt actions cleanly [AC:realtime-voice#AC-4]', async (t) => {
  let step = 0;
  const calls = stubFetch(t, () => {
    step += 1;
    if (step <= 3) return new Response(JSON.stringify({ ok: true }), { status: 200 });
    return new Response(JSON.stringify({ error: 'call_closed' }), { status: 409 });
  });

  const bodies: RealtimeVoiceControlBody[] = [
    { action: 'cancel' },
    { action: 'greet' },
    { action: 'prompt', text: 'Summarize the latest search results.' },
  ];

  for (const body of bodies) {
    await sendRealtimeVoiceControl('sess 1', 'call/9', body);
  }

  assert.equal(calls.length, 3);
  for (let i = 0; i < bodies.length; i += 1) {
    assert.equal(calls[i].url, '/api/sessions/sess%201/realtime-voice/call%2F9/control');
    assert.equal(calls[i].init?.method, 'POST');
    assert.equal(headerValue(calls[i].init?.headers, 'content-type'), 'application/json');
    assert.deepEqual(JSON.parse(String(calls[i].init?.body)), bodies[i]);
  }

  await assert.rejects(
    () => sendRealtimeVoiceControl('sess 1', 'call/9', { action: 'cancel' }),
    /call_closed/,
  );
});

test('stopRealtimeVoiceCall sends DELETE with keepalive: true and surfaces errors [AC:realtime-voice#AC-4]', async (t) => {
  let step = 0;
  const calls = stubFetch(t, () => {
    step += 1;
    if (step === 1) return new Response(JSON.stringify({ ok: true, closed: true }), { status: 200 });
    if (step === 2) return new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 });
    return new Response('Internal Server Error', { status: 500 });
  });

  await stopRealtimeVoiceCall('sess/x', 'call#y');
  assert.equal(calls[0].url, '/api/sessions/sess%2Fx/realtime-voice/call%23y');
  assert.equal(calls[0].init?.method, 'DELETE');
  assert.equal(calls[0].init?.keepalive, true);

  await assert.rejects(() => stopRealtimeVoiceCall('sess/x', 'call#y'), /^Error: forbidden$/);
  await assert.rejects(() => stopRealtimeVoiceCall('sess/x', 'call#y'), /^Error: HTTP 500$/);
});

class MockVoiceSocket implements RealtimeVoiceSocketLike {
  readonly url: string;
  binaryType = '';
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event?: unknown) => void) | null = null;
  onclose: ((event?: { code?: number; reason?: string }) => void) | null = null;
  readonly sent: Array<string | Uint8Array | ArrayBuffer> = [];
  closed = false;
  throwOnSend = false;

  constructor(url: string) {
    this.url = url;
  }

  send(data: string | Uint8Array | ArrayBuffer): void {
    if (this.throwOnSend) throw new Error('socket write failed');
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  triggerOpen(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  triggerMessage(data: unknown): void {
    this.onmessage?.({ data });
  }

  triggerError(err?: unknown): void {
    this.onerror?.(err);
  }

  triggerClose(code = 1006, reason = ''): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

class MockVoiceEventSource implements RealtimeVoiceEventSourceLike {
  readonly url: string;
  closed = false;
  private readonly listeners = new Map<string, Array<(event: { data?: string }) => void>>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, listener: (event: { data?: string }) => void): void {
    const bucket = this.listeners.get(type) ?? [];
    bucket.push(listener);
    this.listeners.set(type, bucket);
  }

  close(): void {
    this.closed = true;
  }

  emit(type: string, data?: string): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(data === undefined ? {} : { data });
    }
  }

  emitJson(event: RealtimeVoiceSseEvent): void {
    this.emit(event.type, JSON.stringify(event));
  }
}

interface ScheduledTimer {
  id: number;
  at: number;
  delay: number;
  fn: () => void;
  cancelled: boolean;
}

function createFakeClock() {
  let currentMs = 1000;
  let nextId = 1;
  const timers: ScheduledTimer[] = [];
  const recordedDelays: number[] = [];

  return {
    now: () => currentMs,
    recordedDelays,
    pendingCount: () => timers.filter((t) => !t.cancelled).length,
    setTimer: (fn: () => void, ms: number) => {
      const id = nextId++;
      recordedDelays.push(ms);
      timers.push({ id, at: currentMs + ms, delay: ms, fn, cancelled: false });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (handle: ReturnType<typeof setTimeout>) => {
      const id = handle as unknown as number;
      const found = timers.find((t) => t.id === id);
      if (found) found.cancelled = true;
    },
    async advance(ms: number): Promise<void> {
      const target = currentMs + ms;
      while (true) {
        const next = timers
          .filter((t) => !t.cancelled && t.at <= target)
          .sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!next) break;
        next.cancelled = true;
        currentMs = next.at;
        next.fn();
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      }
      currentMs = target;
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    },
  };
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

test('sendRealtimeVoiceControl supports truncate and context_sync plus V2 mirror types [AC:realtime-agent-v2#AC-7]', async (t) => {
  const calls = stubFetch(t, () => new Response(JSON.stringify({ ok: true }), { status: 200 }));

  const truncateBody: RealtimeVoiceControlBody = {
    action: 'truncate',
    itemId: 'item_9',
    responseId: 'resp_4',
    audioEndMs: 1420,
  };
  const syncBody: RealtimeVoiceControlBody = {
    action: 'context_sync',
    text: 'User attached build.log with 3 errors.',
  };

  await sendRealtimeVoiceControl('sess/1', 'call-7', truncateBody);
  await sendRealtimeVoiceControl('sess/1', 'call-7', syncBody);

  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, '/api/sessions/sess%2F1/realtime-voice/call-7/control');
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), truncateBody);
  assert.deepEqual(JSON.parse(String(calls[1].init?.body)), syncBody);

  // Compile-time smoke coverage for V2 mirrored contracts
  const agentOpts: RealtimeVoiceAgentOptions = {
    enableUserStt: true,
    enableDualBrain: true,
    enableWsTransport: true,
  };
  const tier: VoiceToolTier = 'L0_readonly';
  const prio: VoiceAnnouncementPriority = 'approval';
  const status: VoiceAnnouncementStatus = 'queued';
  const v2Settings: RealtimeVoiceSettings = {
    ...DEFAULT_REALTIME_VOICE_SETTINGS,
    ...agentOpts,
  };
  const v2Event: RealtimeVoiceSseEvent = {
    type: 'announcement',
    callId: 'call-7',
    eventId: 'ev-1',
    priority: prio,
    status,
    summary: 'Approval needed',
  };
  assert.equal(tier, 'L0_readonly');
  assert.equal(v2Settings.enableWsTransport, true);
  assert.equal(v2Event.type, 'announcement');
});

test('requestRealtimeVoiceWsTicket, botGoalsEventsUrl, and sendRealtimeVoiceAudio signal forwarding work cleanly [AC:realtime-agent-v2#AC-8]', async (t) => {
  const ticketPayload: RealtimeVoiceWsTicket = {
    callId: 'call/9',
    ticket: 'tok_abc123',
    wsUrl: 'ws://127.0.0.1:41234/ws/realtime-voice?callId=call%2F9&ticket=tok_abc123',
    expiresAt: '2026-12-18T08:00:00.000Z',
    transport: 'ws',
  };

  let step = 0;
  const calls = stubFetch(t, () => {
    step += 1;
    if (step === 1) return new Response(JSON.stringify(ticketPayload), { status: 200 });
    if (step === 2) return new Response(JSON.stringify({ error: 'ws_disabled' }), { status: 503 });
    return new Response(null, { status: 204 });
  });

  const ticket = await requestRealtimeVoiceWsTicket('sess/a b', 'call/9');
  assert.deepEqual(ticket, ticketPayload);
  assert.equal(calls[0].url, '/api/sessions/sess%2Fa%20b/realtime-voice/call%2F9/ws-ticket');
  assert.equal(calls[0].init?.method, 'POST');
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), {});

  await assert.rejects(() => requestRealtimeVoiceWsTicket('sess/a b', 'call/9'), /ws_disabled/);

  assert.equal(
    botGoalsEventsUrl('bot/1', 'sess/a b?c'),
    '/api/bots/bot%2F1/goals/events?sessionId=sess%2Fa%20b%3Fc',
  );
  assert.equal(botGoalsEventsUrl('bot-2', '   '), '/api/bots/bot-2/goals/events');
  assert.equal(botGoalsEventsUrl('bot-2'), '/api/bots/bot-2/goals/events');

  const controller = new AbortController();
  await sendRealtimeVoiceAudio('sess-1', 'call-1', 'AAAA', { signal: controller.signal });
  assert.equal(calls[2].init?.signal, controller.signal);
});

test('createRealtimeVoiceTransport prefers full-duplex binary WS for audio frames, controls, and V2 events [AC:realtime-agent-v2#AC-8]', async () => {
  const clock = createFakeClock();
  const sockets: MockVoiceSocket[] = [];
  const events: RealtimeVoiceSseEvent[] = [];
  const binaryChunks: RealtimeVoiceBinaryAudioChunk[] = [];
  const states: RealtimeVoiceTransportState[] = [];
  let httpControlCalls = 0;

  const transport = createRealtimeVoiceTransport({
    sessionId: 'sess-ws',
    callId: 'call-ws',
    audioFormat: 'pcm_24khz',
    onEvent: (event) => events.push(event),
    onBinaryAudio: (chunk) => binaryChunks.push(chunk),
    onTransportState: (state) => states.push(state),
    deps: {
      requestWsTicket: async () => ({
        callId: 'call-ws',
        ticket: 't1',
        wsUrl: 'ws://127.0.0.1:9001/ws/realtime-voice?callId=call-ws&ticket=t1',
        expiresAt: '2026-12-18T08:00:00.000Z',
        transport: 'ws',
      }),
      createWebSocket: (url) => {
        const socket = new MockVoiceSocket(url);
        sockets.push(socket);
        return socket;
      },
      sendHttpControl: async () => {
        httpControlCalls += 1;
      },
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    },
  });

  const connectPromise = transport.connect();
  await flushMicrotasks();
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].binaryType, 'arraybuffer');
  sockets[0].triggerOpen();

  const mode = await connectPromise;
  assert.equal(mode, 'ws');
  assert.deepEqual(transport.getState(), {
    mode: 'ws',
    reconnecting: false,
    droppedFrames: 0,
    connected: true,
  });
  assert.equal(states.at(-1)?.mode, 'ws');

  // Outbound binary PCM16 frames use 4-byte [type=1, flags=0, seqHi, seqLo] header
  transport.sendAudioFrame(new Int16Array([1024, -1024]));
  transport.sendAudioFrame(new Int16Array([2048, -2048]));
  assert.equal(sockets[0].sent.length, 2);
  const unpacked0 = unpackVoiceBinaryFrame(sockets[0].sent[0] as Uint8Array);
  const unpacked1 = unpackVoiceBinaryFrame(sockets[0].sent[1] as Uint8Array);
  assert.ok(unpacked0 && unpacked1);
  assert.equal(unpacked0.type, VOICE_FRAME_CLIENT_AUDIO_IN);
  assert.equal(unpacked0.format, 'pcm_24khz');
  assert.equal(unpacked0.seq, 0);
  assert.equal(unpacked0.payload.byteLength, 4);
  assert.equal(unpacked1.seq, 1);

  // Outbound control goes over open WS JSON frame without touching HTTP
  await transport.sendControl({ action: 'truncate', itemId: 'i1', responseId: 'r1', audioEndMs: 320 });
  assert.equal(httpControlCalls, 0);
  assert.deepEqual(JSON.parse(sockets[0].sent[2] as string), {
    type: 'control',
    action: 'truncate',
    itemId: 'i1',
    responseId: 'r1',
    audioEndMs: 320,
  });

  // Inbound binary server audio frames (ArrayBuffer and Blob) decode into Float32Array
  const pcmBytes = int16ToPcm16Bytes(new Int16Array([16384, -16384]));
  const serverFrame = packVoiceBinaryFrame(pcmBytes, 'pcm_24khz', 42, VOICE_FRAME_SERVER_AUDIO_OUT);
  sockets[0].triggerMessage(serverFrame.buffer.slice(0));
  sockets[0].triggerMessage({
    async arrayBuffer() {
      return packVoiceBinaryFrame(pcmBytes, 'pcm_24khz', 43, VOICE_FRAME_SERVER_AUDIO_OUT).buffer.slice(0);
    },
  });
  await flushMicrotasks();
  assert.equal(binaryChunks.length, 2);
  assert.equal(binaryChunks[0].seq, 42);
  assert.equal(binaryChunks[0].sampleRate, 24000);
  assert.ok(Math.abs(binaryChunks[0].samples[0] - 0.5) < 1e-6);
  assert.equal(binaryChunks[1].seq, 43);

  // Inbound JSON V2 events forward intact
  sockets[0].triggerMessage(JSON.stringify({
    type: 'user_transcript_done',
    callId: 'call-ws',
    itemId: 'u1',
    transcript: '查一下进度',
    source: 'shadow_stt',
    persisted: true,
  }));
  assert.equal(events.at(-1)?.type, 'user_transcript_done');

  transport.close();
  assert.equal(sockets[0].closed, true);
  assert.equal(clock.pendingCount(), 0);
});

test('createRealtimeVoiceTransport seamlessly downgrades to HTTP POST + SSE when ticket or WS handshake fails [AC:realtime-agent-v2#AC-8]', async () => {
  // Case 1: ws-ticket fails -> instant downgrade to HTTP+SSE, no fatal error
  const sources1: MockVoiceEventSource[] = [];
  const events1: RealtimeVoiceSseEvent[] = [];
  const fatal1: string[] = [];
  const httpControls: RealtimeVoiceControlBody[] = [];

  const t1 = createRealtimeVoiceTransport({
    sessionId: 'sess-fb',
    callId: 'call-fb',
    audioFormat: 'pcm_24khz',
    onEvent: (event) => events1.push(event),
    onFatalError: (msg) => fatal1.push(msg),
    deps: {
      requestWsTicket: async () => {
        throw new Error('ticket_endpoint_unavailable');
      },
      createWebSocket: () => {
        throw new Error('should not open socket when ticket fails');
      },
      openEventSource: (url) => {
        const es = new MockVoiceEventSource(url);
        sources1.push(es);
        return es;
      },
      sendHttpControl: async (_s, _c, body) => {
        httpControls.push(body);
      },
    },
  });

  const mode1 = await t1.connect();
  assert.equal(mode1, 'http_sse');
  assert.equal(fatal1.length, 0);
  assert.equal(sources1.length, 1);
  assert.equal(sources1[0].url, '/api/sessions/sess-fb/realtime-voice/call-fb/events');
  assert.equal(t1.getState().mode, 'http_sse');
  assert.equal(t1.getState().connected, true);

  sources1[0].emitJson({
    type: 'goal_update',
    callId: 'call-fb',
    botId: 'bot-1',
    goalId: 'g-1',
    revision: 2,
    status: 'running',
  });
  assert.equal(events1.at(-1)?.type, 'goal_update');

  await t1.sendControl({ action: 'context_sync', text: 'new attachment' });
  assert.deepEqual(httpControls, [{ action: 'context_sync', text: 'new attachment' }]);
  t1.close();

  // Case 2: WS handshake times out -> seamless downgrade to HTTP+SSE without fatal error
  const clock = createFakeClock();
  const sockets2: MockVoiceSocket[] = [];
  const sources2: MockVoiceEventSource[] = [];
  const fatal2: string[] = [];

  const t2 = createRealtimeVoiceTransport({
    sessionId: 'sess-to',
    callId: 'call-to',
    audioFormat: 'pcm_24khz',
    wsConnectTimeoutMs: 1200,
    onEvent: () => undefined,
    onFatalError: (msg) => fatal2.push(msg),
    deps: {
      requestWsTicket: async () => ({
        callId: 'call-to',
        ticket: 'tok2',
        wsUrl: 'ws://127.0.0.1:9002/ws/realtime-voice?callId=call-to&ticket=tok2',
        expiresAt: '2026-12-18T08:00:00.000Z',
        transport: 'ws',
      }),
      createWebSocket: (url) => {
        const s = new MockVoiceSocket(url);
        sockets2.push(s);
        return s;
      },
      openEventSource: (url) => {
        const es = new MockVoiceEventSource(url);
        sources2.push(es);
        return es;
      },
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    },
  });

  const connect2 = t2.connect();
  await flushMicrotasks();
  assert.equal(sockets2.length, 1);
  await clock.advance(1200);
  const mode2 = await connect2;
  assert.equal(mode2, 'http_sse');
  assert.equal(sockets2[0].closed, true);
  assert.equal(sources2.length, 1);
  assert.equal(fatal2.length, 0);
  t2.close();
});

test('createRealtimeVoiceTransport HTTP audio pump applies AbortSignal.timeout, bounds backlog, and reports errors non-silently [AC:realtime-agent-v2#AC-8]', async () => {
  const sentAudio: string[] = [];
  const seenSignals: Array<AbortSignal | undefined> = [];
  const audioErrors: Array<{ message: string; dropped: number }> = [];
  let releaseFirst!: () => void;
  let callIndex = 0;

  const transport = createRealtimeVoiceTransport({
    sessionId: 'sess-http',
    callId: 'call-http',
    audioFormat: 'pcm_24khz',
    preferWs: false,
    httpAudioTimeoutMs: 40,
    maxHttpQueueSize: 2,
    onEvent: () => undefined,
    onAudioError: (err, dropped) => audioErrors.push({ message: err.message, dropped }),
    deps: {
      openEventSource: (url) => new MockVoiceEventSource(url),
      sendHttpAudio: async (_s, _c, audio, opts) => {
        callIndex += 1;
        sentAudio.push(audio);
        seenSignals.push(opts?.signal);
        if (callIndex === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          return;
        }
        if (callIndex === 2) {
          throw new Error('upstream_busy');
        }
        // 3rd call hangs until AbortSignal.timeout fires (~40ms)
        await new Promise<void>((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => {
            reject(opts.signal?.reason ?? new Error('aborted'));
          });
        });
      },
    },
  });

  assert.equal(await transport.connect(), 'http_sse');

  // Frame 1 starts immediately; frames 2..5 exceed queue cap 2 -> frames 2 & 3 dropped!
  transport.sendAudioFrame(new Int16Array([1]));
  transport.sendAudioFrame(new Int16Array([2]));
  transport.sendAudioFrame(new Int16Array([3]));
  transport.sendAudioFrame(new Int16Array([4]));
  transport.sendAudioFrame(new Int16Array([5]));
  assert.equal(transport.getState().droppedFrames, 2);

  releaseFirst();
  // Wait for frame 4 (fails with upstream_busy) and frame 5 (aborts via 40ms AbortSignal.timeout)
  await new Promise((resolve) => setTimeout(resolve, 90));

  assert.equal(sentAudio.length, 3);
  assert.ok(seenSignals.every((s) => s instanceof AbortSignal));
  assert.equal(audioErrors.length, 2);
  assert.equal(audioErrors[0].message, 'upstream_busy');
  assert.equal(audioErrors[0].dropped, 3);
  assert.equal(audioErrors[1].dropped, 4);
  assert.equal(transport.getState().droppedFrames, 4);
  transport.close();
});

test('createRealtimeVoiceTransport reconnects WS and SSE with exponential backoff inside 8s grace window and fails after expiry [AC:realtime-agent-v2#AC-8]', async () => {
  // 1) WS transient disconnect -> exponential backoff -> recovers on 2nd reconnect attempt
  const wsClock = createFakeClock();
  const wsSockets: MockVoiceSocket[] = [];
  const wsEvents: RealtimeVoiceSseEvent[] = [];
  const wsFatal: string[] = [];
  let ticketSeq = 0;

  const wsTransport = createRealtimeVoiceTransport({
    sessionId: 'sess-rec-ws',
    callId: 'call-rec-ws',
    audioFormat: 'pcm_24khz',
    reconnectGraceMs: 8000,
    initialBackoffMs: 400,
    maxBackoffMs: 2500,
    onEvent: (ev) => wsEvents.push(ev),
    onFatalError: (msg) => wsFatal.push(msg),
    deps: {
      requestWsTicket: async () => {
        ticketSeq += 1;
        return {
          callId: 'call-rec-ws',
          ticket: `tok-${ticketSeq}`,
          wsUrl: `ws://127.0.0.1:9003/ws/realtime-voice?ticket=tok-${ticketSeq}`,
          expiresAt: '2026-12-18T08:00:00.000Z',
          transport: 'ws',
        };
      },
      createWebSocket: (url) => {
        const s = new MockVoiceSocket(url);
        wsSockets.push(s);
        return s;
      },
      now: wsClock.now,
      setTimer: wsClock.setTimer,
      clearTimer: wsClock.clearTimer,
    },
  });

  const wsConnect = wsTransport.connect();
  await flushMicrotasks();
  wsSockets[0].triggerOpen();
  assert.equal(await wsConnect, 'ws');

  // Drop active WS -> enters reconnecting=true, schedules 400ms backoff
  wsSockets[0].triggerClose(1006);
  assert.equal(wsTransport.getState().reconnecting, true);
  assert.equal(wsTransport.getState().connected, false);
  const reconnectingEvent = wsEvents.find(
    (e) => e.type === 'transport_state' && e.mode === 'ws' && e.reconnecting === true,
  );
  assert.ok(reconnectingEvent, 'must emit transport_state with reconnecting=true');

  // Sending audio while WS reconnecting increments droppedFrames
  wsTransport.sendAudioFrame(new Int16Array([100, -100]));
  assert.equal(wsTransport.getState().droppedFrames, 1);

  // Attempt 1 at +400ms fails handshake -> next backoff is 800ms
  await wsClock.advance(400);
  assert.equal(wsSockets.length, 2);
  wsSockets[1].triggerError();
  await flushMicrotasks();
  assert.equal(wsTransport.getState().reconnecting, true);

  // Attempt 2 at +800ms succeeds -> recovers cleanly without fatal error
  await wsClock.advance(800);
  assert.equal(wsSockets.length, 3);
  wsSockets[2].triggerOpen();
  await flushMicrotasks();
  assert.equal(wsTransport.getState().reconnecting, false);
  assert.equal(wsTransport.getState().connected, true);
  assert.equal(wsFatal.length, 0);
  assert.equal(ticketSeq, 3);

  // Server voice_state: closed suppresses reconnect on subsequent socket close
  wsSockets[2].triggerMessage(JSON.stringify({ type: 'voice_state', callId: 'call-rec-ws', phase: 'closed' }));
  wsSockets[2].triggerClose(1000);
  await wsClock.advance(10000);
  assert.equal(wsSockets.length, 3);
  assert.equal(wsFatal.length, 0);
  wsTransport.close();

  // 2) SSE transient native error -> reconnects with backoff -> recovers; then prolonged drop exceeds 8s grace -> fatal
  const sseClock = createFakeClock();
  const sseSources: MockVoiceEventSource[] = [];
  const sseEvents: RealtimeVoiceSseEvent[] = [];
  const sseFatal: string[] = [];

  const sseTransport = createRealtimeVoiceTransport({
    sessionId: 'sess-rec-sse',
    callId: 'call-rec-sse',
    audioFormat: 'pcm_24khz',
    preferWs: false,
    reconnectGraceMs: 8000,
    initialBackoffMs: 400,
    maxBackoffMs: 2500,
    onEvent: (ev) => sseEvents.push(ev),
    onFatalError: (msg) => sseFatal.push(msg),
    deps: {
      openEventSource: (url) => {
        const es = new MockVoiceEventSource(url);
        sseSources.push(es);
        return es;
      },
      now: sseClock.now,
      setTimer: sseClock.setTimer,
      clearTimer: sseClock.clearTimer,
    },
  });

  assert.equal(await sseTransport.connect(), 'http_sse');
  assert.equal(sseSources.length, 1);

  // JSON application-level SSE error does NOT trigger reconnect
  sseSources[0].emit('error', JSON.stringify({ type: 'error', callId: 'call-rec-sse', message: 'model_busy' }));
  assert.equal(sseTransport.getState().reconnecting, false);
  assert.equal(sseEvents.at(-1)?.type, 'error');

  // Empty-data native EventSource error triggers reconnect inside grace window
  sseSources[0].emit('error');
  assert.equal(sseSources[0].closed, true);
  assert.equal(sseTransport.getState().reconnecting, true);
  await sseClock.advance(400);
  assert.equal(sseSources.length, 2);
  sseSources[1].emit('open');
  assert.equal(sseTransport.getState().reconnecting, false);
  assert.equal(sseTransport.getState().connected, true);
  assert.equal(sseFatal.length, 0);

  // Prolonged disconnect exceeding 8000ms grace window fires single fatal error
  sseSources[1].emit('error');
  assert.equal(sseTransport.getState().reconnecting, true);
  await sseClock.advance(400); // opens sseSources[2], which immediately fails
  sseSources[2].emit('error');
  await sseClock.advance(800); // opens sseSources[3], which immediately fails
  sseSources[3].emit('error');
  await sseClock.advance(1600); // opens sseSources[4], which stays silent until grace expires
  await sseClock.advance(6000);

  assert.equal(sseTransport.getState().reconnecting, false);
  assert.equal(sseTransport.getState().connected, false);
  assert.equal(sseFatal.length, 1);
  assert.match(sseFatal[0], /grace/i);
  const fatalEvent = sseEvents.filter((e) => e.type === 'error' && /grace/i.test(e.message));
  assert.equal(fatalEvent.length, 1);
  assert.equal(sseClock.pendingCount(), 0);
  sseTransport.close();
});

test('realtimeVoice zh and en i18n catalogs stay 100% aligned with all V2 keys and placeholders [AC:realtime-agent-v2#AC-9]', () => {
  const zhSettingsKeys = Object.keys(zhMessages.realtimeVoice.settings).sort();
  const enSettingsKeys = Object.keys(enMessages.realtimeVoice.settings).sort();
  assert.deepEqual(enSettingsKeys, zhSettingsKeys);

  const zhCallKeys = Object.keys(zhMessages.realtimeVoice.call).sort();
  const enCallKeys = Object.keys(enMessages.realtimeVoice.call).sort();
  assert.deepEqual(enCallKeys, zhCallKeys);

  const requiredSettingsKeys = [
    'enableUserStt',
    'enableUserSttHint',
    'enableDualBrain',
    'enableDualBrainHint',
    'enableWsTransport',
    'enableWsTransportHint',
  ] as const;
  for (const key of requiredSettingsKeys) {
    assert.ok(zhMessages.realtimeVoice.settings[key].trim().length > 0, `zh.settings.${key} non-empty`);
    assert.ok(enMessages.realtimeVoice.settings[key].trim().length > 0, `en.settings.${key} non-empty`);
    assert.doesNotMatch(enMessages.realtimeVoice.settings[key], /[\u4e00-\u9fff]/);
  }

  const requiredCallKeys = [
    'userTranscribing',
    'interrupted',
    'toolPendingApproval',
    'reconnecting',
    'transportWs',
    'transportHttp',
    'floatingCallFrom',
    'returnToCall',
    'retry',
    'liveGoalsActive',
  ] as const;
  for (const key of requiredCallKeys) {
    assert.ok(zhMessages.realtimeVoice.call[key].trim().length > 0, `zh.call.${key} non-empty`);
    assert.ok(enMessages.realtimeVoice.call[key].trim().length > 0, `en.call.${key} non-empty`);
    assert.doesNotMatch(enMessages.realtimeVoice.call[key], /[\u4e00-\u9fff]/);
  }

  assert.equal(
    translate(zhMessages, 'realtimeVoice.call.toolPendingApproval', { name: 'bash' }),
    '等待审批：bash',
  );
  assert.equal(
    translate(enMessages, 'realtimeVoice.call.toolPendingApproval', { name: 'bash' }),
    'Pending approval: bash',
  );
  assert.equal(
    translate(zhMessages, 'realtimeVoice.call.floatingCallFrom', { session: 'Herdr' }),
    '正在通话：Herdr',
  );
  assert.equal(
    translate(enMessages, 'realtimeVoice.call.floatingCallFrom', { session: 'Herdr' }),
    'In call: Herdr',
  );
});

test('requestRealtimeVoiceWsTicket forwards AbortSignal and control allows playout_drained [AC:realtime-agent-v2#AC-8]', async (t) => {
  const ticketPayload: RealtimeVoiceWsTicket = {
    callId: 'call-sig',
    ticket: 'tok_sig',
    wsUrl: 'ws://127.0.0.1:9100/ws/realtime-voice?callId=call-sig&ticket=tok_sig',
    expiresAt: '2026-12-18T12:00:00.000Z',
    transport: 'ws',
  };
  let step = 0;
  const calls = stubFetch(t, () => {
    step += 1;
    if (step === 1) return new Response(JSON.stringify(ticketPayload), { status: 201 });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });

  const controller = new AbortController();
  const ticket = await requestRealtimeVoiceWsTicket('sess-sig', 'call-sig', { signal: controller.signal });
  assert.deepEqual(ticket, ticketPayload);
  assert.equal(calls[0].init?.signal, controller.signal);

  const drainedBody: RealtimeVoiceControlBody = { action: 'playout_drained', responseId: 'resp-drained-1' };
  await sendRealtimeVoiceControl('sess-sig', 'call-sig', drainedBody);
  assert.equal(calls[1].url, '/api/sessions/sess-sig/realtime-voice/call-sig/control');
  assert.deepEqual(JSON.parse(String(calls[1].init?.body)), drainedBody);
});

test('createRealtimeVoiceTransport aborts hung WS tickets across connect/reconnect, downgrades to HTTP/SSE, and exits reconnecting cleanly [AC:realtime-agent-v2#AC-8]', async () => {
  // 1) Initial connect: hung ticket aborted immediately on close(), leaving zero leaked timers
  const closeClock = createFakeClock();
  const closeSignals: Array<AbortSignal | undefined> = [];
  let closeSocketsOpened = 0;
  let closeSseOpened = 0;
  const closeTransport = createRealtimeVoiceTransport({
    sessionId: 'sess-close',
    callId: 'call-close',
    audioFormat: 'pcm_24khz',
    wsConnectTimeoutMs: 2000,
    onEvent: () => undefined,
    deps: {
      requestWsTicket: (_s, _c, opts) => {
        closeSignals.push(opts?.signal);
        return new Promise<RealtimeVoiceWsTicket>(() => undefined);
      },
      createWebSocket: () => {
        closeSocketsOpened += 1;
        return new MockVoiceSocket('ws://unused');
      },
      openEventSource: (url) => {
        closeSseOpened += 1;
        return new MockVoiceEventSource(url);
      },
      now: closeClock.now,
      setTimer: closeClock.setTimer,
      clearTimer: closeClock.clearTimer,
    },
  });

  const pendingCloseConnect = closeTransport.connect();
  await flushMicrotasks();
  assert.equal(closeSignals.length, 1);
  assert.equal(closeSignals[0]?.aborted, false);
  closeTransport.close();
  await pendingCloseConnect;
  assert.equal(closeSignals[0]?.aborted, true);
  assert.equal(closeSocketsOpened, 0);
  assert.equal(closeSseOpened, 0);
  assert.equal(closeClock.pendingCount(), 0);

  // 2) Cross-phase combined budget: ticket takes 700ms out of 1200ms -> WS handshake times out at +500ms (total 1200ms)
  const crossClock = createFakeClock();
  const crossSockets: MockVoiceSocket[] = [];
  const crossSources: MockVoiceEventSource[] = [];
  let resolveSlowTicket!: (ticket: RealtimeVoiceWsTicket) => void;
  const crossTransport = createRealtimeVoiceTransport({
    sessionId: 'sess-cross',
    callId: 'call-cross',
    audioFormat: 'pcm_24khz',
    wsConnectTimeoutMs: 1200,
    onEvent: () => undefined,
    deps: {
      requestWsTicket: () => new Promise<RealtimeVoiceWsTicket>((resolve) => {
        resolveSlowTicket = resolve;
      }),
      createWebSocket: (url) => {
        const sock = new MockVoiceSocket(url);
        crossSockets.push(sock);
        return sock;
      },
      openEventSource: (url) => {
        const es = new MockVoiceEventSource(url);
        crossSources.push(es);
        return es;
      },
      now: crossClock.now,
      setTimer: crossClock.setTimer,
      clearTimer: crossClock.clearTimer,
    },
  });

  const crossConnect = crossTransport.connect();
  await flushMicrotasks();
  await crossClock.advance(700);
  resolveSlowTicket({
    callId: 'call-cross',
    ticket: 'tok-slow',
    wsUrl: 'ws://127.0.0.1:9101/ws/realtime-voice?ticket=tok-slow',
    expiresAt: '2026-12-18T12:00:00.000Z',
    transport: 'ws',
  });
  await flushMicrotasks();
  assert.equal(crossSockets.length, 1);
  await crossClock.advance(500);
  assert.equal(await crossConnect, 'http_sse');
  assert.equal(crossSockets[0].closed, true);
  assert.equal(crossSources.length, 1);
  assert.equal(crossClock.pendingCount(), 0);
  crossTransport.close();

  // 3) Audit repro: WS drops -> reconnect ticket stays pending forever -> timeout aborts ticket & downgrades to HTTP/SSE with 0 timers
  const recClock = createFakeClock();
  const recSockets: MockVoiceSocket[] = [];
  const recSources: MockVoiceEventSource[] = [];
  const recSignals: Array<AbortSignal | undefined> = [];
  const recFatal: string[] = [];
  const httpControls: RealtimeVoiceControlBody[] = [];
  let recTicketCalls = 0;

  const recTransport = createRealtimeVoiceTransport({
    sessionId: 'sess-rec-hang',
    callId: 'call-rec-hang',
    audioFormat: 'pcm_24khz',
    wsConnectTimeoutMs: 1500,
    reconnectGraceMs: 8000,
    initialBackoffMs: 400,
    onEvent: () => undefined,
    onFatalError: (msg) => recFatal.push(msg),
    deps: {
      requestWsTicket: (_s, _c, opts) => {
        recTicketCalls += 1;
        recSignals.push(opts?.signal);
        if (recTicketCalls === 1) {
          return Promise.resolve({
            callId: 'call-rec-hang',
            ticket: 'tok-init',
            wsUrl: 'ws://127.0.0.1:9102/ws/realtime-voice?ticket=tok-init',
            expiresAt: '2026-12-18T12:00:00.000Z',
            transport: 'ws',
          });
        }
        // Reconnect ticket intentionally stays pending forever and ignores AbortSignal
        return new Promise<RealtimeVoiceWsTicket>(() => undefined);
      },
      createWebSocket: (url) => {
        const sock = new MockVoiceSocket(url);
        recSockets.push(sock);
        return sock;
      },
      openEventSource: (url) => {
        const es = new MockVoiceEventSource(url);
        recSources.push(es);
        return es;
      },
      sendHttpControl: async (_s, _c, body) => {
        httpControls.push(body);
      },
      now: recClock.now,
      setTimer: recClock.setTimer,
      clearTimer: recClock.clearTimer,
    },
  });

  const recConnect = recTransport.connect();
  await flushMicrotasks();
  recSockets[0].triggerOpen();
  assert.equal(await recConnect, 'ws');

  recSockets[0].triggerClose(1006);
  assert.equal(recTransport.getState().reconnecting, true);

  await recClock.advance(400);
  assert.equal(recTicketCalls, 2);
  assert.equal(recSignals[1]?.aborted, false);
  assert.equal(recSockets.length, 1);

  await recClock.advance(1500);
  assert.equal(recSignals[1]?.aborted, true, 'hung reconnect ticket must be aborted on timeout');
  assert.equal(recSockets.length, 1, 'no zombie socket after aborted ticket');
  assert.equal(recSources.length, 1, 'must automatically downgrade to HTTP/SSE');
  assert.deepEqual(recTransport.getState(), {
    mode: 'http_sse',
    reconnecting: false,
    droppedFrames: 0,
    connected: true,
  });
  assert.equal(recFatal.length, 0);
  assert.equal(recClock.pendingCount(), 0, 'zero leaked timers after HTTP/SSE downgrade');

  await recTransport.sendControl({ action: 'playout_drained', responseId: 'resp-1' });
  assert.deepEqual(httpControls, [{ action: 'playout_drained', responseId: 'resp-1' }]);
  recTransport.close();

  // 4) Reconnect hung ticket when HTTP/SSE is ALSO unavailable -> exits reconnecting with fatal error and 0 leaked timers
  const deadClock = createFakeClock();
  const deadSockets: MockVoiceSocket[] = [];
  const deadSignals: Array<AbortSignal | undefined> = [];
  const deadEvents: RealtimeVoiceSseEvent[] = [];
  const deadFatal: string[] = [];
  let deadTicketCalls = 0;

  const deadTransport = createRealtimeVoiceTransport({
    sessionId: 'sess-dead',
    callId: 'call-dead',
    audioFormat: 'pcm_24khz',
    wsConnectTimeoutMs: 1500,
    reconnectGraceMs: 4000,
    initialBackoffMs: 400,
    onEvent: (ev) => deadEvents.push(ev),
    onFatalError: (msg) => deadFatal.push(msg),
    deps: {
      requestWsTicket: (_s, _c, opts) => {
        deadTicketCalls += 1;
        deadSignals.push(opts?.signal);
        if (deadTicketCalls === 1) {
          return Promise.resolve({
            callId: 'call-dead',
            ticket: 'tok-dead-1',
            wsUrl: 'ws://127.0.0.1:9103/ws/realtime-voice?ticket=tok-dead-1',
            expiresAt: '2026-12-18T12:00:00.000Z',
            transport: 'ws',
          });
        }
        return new Promise<RealtimeVoiceWsTicket>(() => undefined);
      },
      createWebSocket: (url) => {
        const sock = new MockVoiceSocket(url);
        deadSockets.push(sock);
        return sock;
      },
      openEventSource: () => {
        throw new Error('sse_unavailable');
      },
      now: deadClock.now,
      setTimer: deadClock.setTimer,
      clearTimer: deadClock.clearTimer,
    },
  });

  const deadConnect = deadTransport.connect();
  await flushMicrotasks();
  deadSockets[0].triggerOpen();
  assert.equal(await deadConnect, 'ws');

  deadSockets[0].triggerClose(1006);
  assert.equal(deadTransport.getState().reconnecting, true);

  await deadClock.advance(5000);
  assert.ok(deadSignals.slice(1).every((sig) => sig?.aborted === true));
  assert.equal(deadTransport.getState().reconnecting, false, 'must exit reconnecting when HTTP/SSE also fails');
  assert.equal(deadTransport.getState().connected, false);
  assert.equal(deadFatal.length, 1);
  const fatalErrEvent = deadEvents.find((e) => e.type === 'error');
  assert.ok(fatalErrEvent && fatalErrEvent.type === 'error');
  assert.equal(fatalErrEvent.recoverable, false);
  assert.equal(deadClock.pendingCount(), 0, 'zero leaked timers after fatal grace expiry');
  deadTransport.close();
});

test('createRealtimeVoiceTransport binds audio_meta onto sync and async Blob binary frames and clears on matching response_done [AC:realtime-agent-v2#AC-8]', async () => {
  const sockets: MockVoiceSocket[] = [];
  const chunks: RealtimeVoiceBinaryAudioChunk[] = [];
  const events: RealtimeVoiceSseEvent[] = [];

  const transport = createRealtimeVoiceTransport({
    sessionId: 'sess-meta',
    callId: 'call-meta',
    audioFormat: 'pcm_24khz',
    onEvent: (ev) => events.push(ev),
    onBinaryAudio: (chunk) => chunks.push(chunk),
    deps: {
      requestWsTicket: async () => ({
        callId: 'call-meta',
        ticket: 'tok-meta',
        wsUrl: 'ws://127.0.0.1:9104/ws/realtime-voice?ticket=tok-meta',
        expiresAt: '2026-12-18T12:00:00.000Z',
        transport: 'ws',
      }),
      createWebSocket: (url) => {
        const sock = new MockVoiceSocket(url);
        sockets.push(sock);
        return sock;
      },
    },
  });

  const connecting = transport.connect();
  await flushMicrotasks();
  sockets[0].triggerOpen();
  assert.equal(await connecting, 'ws');

  const pcm = int16ToPcm16Bytes(new Int16Array([4096, -4096]));
  let releaseFirstBlob!: (buf: ArrayBuffer) => void;

  // Turn 1 audio_meta -> sync ArrayBuffer + delayed Blob
  sockets[0].triggerMessage(JSON.stringify({ type: 'audio_meta', responseId: 'resp-1', itemId: 'item-1' }));
  sockets[0].triggerMessage(packVoiceBinaryFrame(pcm, 'pcm_24khz', 1, VOICE_FRAME_SERVER_AUDIO_OUT).buffer.slice(0));
  sockets[0].triggerMessage({
    arrayBuffer: () => new Promise<ArrayBuffer>((resolve) => {
      releaseFirstBlob = resolve;
    }),
  });

  // Turn 2 audio_meta arrives BEFORE Turn 1 Blob finishes arrayBuffer()
  sockets[0].triggerMessage(JSON.stringify({ type: 'audio_meta', responseId: 'resp-2', itemId: 'item-2' }));
  sockets[0].triggerMessage(packVoiceBinaryFrame(pcm, 'pcm_24khz', 3, VOICE_FRAME_SERVER_AUDIO_OUT).buffer.slice(0));

  releaseFirstBlob(packVoiceBinaryFrame(pcm, 'pcm_24khz', 2, VOICE_FRAME_SERVER_AUDIO_OUT).buffer.slice(0));
  await flushMicrotasks();

  assert.equal(chunks.length, 3);
  assert.equal(chunks[0].seq, 1);
  assert.equal(chunks[0].responseId, 'resp-1');
  assert.equal(chunks[0].itemId, 'item-1');
  assert.equal(chunks[1].seq, 3);
  assert.equal(chunks[1].responseId, 'resp-2');
  assert.equal(chunks[1].itemId, 'item-2');
  assert.equal(chunks[2].seq, 2);
  assert.equal(chunks[2].responseId, 'resp-1');
  assert.equal(chunks[2].itemId, 'item-1');

  // Matching response_done clears active audio_meta so subsequent untagged frames don't inherit resp-2
  sockets[0].triggerMessage(JSON.stringify({ type: 'response_done', callId: 'call-meta', responseId: 'resp-2', status: 'completed' }));
  sockets[0].triggerMessage(packVoiceBinaryFrame(pcm, 'pcm_24khz', 4, VOICE_FRAME_SERVER_AUDIO_OUT).buffer.slice(0));
  assert.equal(chunks[3].seq, 4);
  assert.equal(chunks[3].responseId, undefined);
  assert.equal(chunks[3].itemId, undefined);
  assert.ok(events.some((e) => e.type === 'audio_meta' && e.responseId === 'resp-1'));
  transport.close();
});

test('lite-media-draft voice sync redacts secrets, strips raw log bodies, and adds [chat-sync] prefix [AC:realtime-agent-v2#AC-7]', () => {
  const secretLog = [
    '2026-12-18 INFO starting deploy',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload123.signature456',
    'OPENAI_API_KEY=sk-proj-secretValue9876543210',
    'api_key=rawApiKeySecret123',
    'token=sessionTokenSecret456',
    'db_password="SuperSecretPassword!99"',
    'url=https://admin:hunter2pass@internal.example.test/hook?token=urlTok999&api_key=urlKey888',
    'TRAILING_RAW_LOG_SENTINEL_MUST_NOT_LEAK_TO_VOICE_MODEL_'.repeat(6),
  ].join('\n');

  const redacted = redactVoiceSyncText(secretLog);
  for (const leaked of [
    'eyJhbGciOiJIUzI1NiJ9',
    'sk-proj-secretValue9876543210',
    'rawApiKeySecret123',
    'sessionTokenSecret456',
    'SuperSecretPassword!99',
    'hunter2pass',
    'urlTok999',
    'urlKey888',
  ]) {
    assert.equal(redacted.includes(leaked), false, `must redact ${leaked}`);
  }
  assert.match(redacted, /Bearer \[REDACTED\]/);
  assert.match(redacted, /api_key=\[REDACTED\]/);
  assert.match(redacted, /token=\[REDACTED\]/);
  assert.match(redacted, /db_password=\[REDACTED\]/);

  const mergedText = formatLiteSubmitWithTextFiles(
    'Please inspect deploy failure with sk-live-userKey12345678',
    [{ id: 'f1', name: 'deploy.log', content: secretLog, sizeBytes: secretLog.length, truncated: false }],
  );
  const summary = summarizeLitePayloadForVoice({
    text: mergedText,
    images: [{ name: 'screen.png' }],
  });

  assert.ok(summary.startsWith(`${VOICE_SYNC_PREFIX} `), 'summary must carry [chat-sync] prefix');
  assert.ok(summary.includes('deploy.log'), 'summary must retain filename');
  assert.ok(summary.includes('screen.png'), 'summary must retain image filename');
  assert.equal(summary.includes('sk-live-userKey12345678'), false);
  assert.equal(summary.includes('sk-proj-secretValue9876543210'), false);
  assert.equal(summary.includes('rawApiKeySecret123'), false);
  assert.equal(summary.includes('sessionTokenSecret456'), false);
  assert.equal(summary.includes('SuperSecretPassword!99'), false);
  assert.equal(summary.includes('TRAILING_RAW_LOG_SENTINEL'), false, 'raw log body must not be dumped to voice model');
  assert.ok(summary.length <= 500);

  assert.equal(formatVoiceSyncSummary('   '), '');
  const formatted = formatVoiceSyncSummary('Check Bearer tok_abc1234567 and password=mySecret99');
  assert.ok(formatted.startsWith(`${VOICE_SYNC_PREFIX} `));
  assert.equal(formatted.includes('tok_abc1234567'), false);
  assert.equal(formatted.includes('mySecret99'), false);
});

test('createRealtimeVoiceTransport HTTP+SSE draining event reconnects without fatal error [AC:daemon-blue-green-phase2a#AC-5]', async () => {
  const clock = createFakeClock();
  const sources: MockVoiceEventSource[] = [];
  const events: RealtimeVoiceSseEvent[] = [];
  const fatal: string[] = [];

  const transport = createRealtimeVoiceTransport({
    sessionId: 'sess-drain-sse',
    callId: 'call-drain-sse',
    audioFormat: 'pcm_24khz',
    preferWs: false,
    reconnectGraceMs: 8000,
    initialBackoffMs: 400,
    maxBackoffMs: 2500,
    onEvent: (ev) => events.push(ev),
    onFatalError: (msg) => fatal.push(msg),
    deps: {
      openEventSource: (url) => {
        const es = new MockVoiceEventSource(url);
        sources.push(es);
        return es;
      },
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      random: () => 0,
    },
  });

  assert.equal(await transport.connect(), 'http_sse');
  assert.equal(sources.length, 1);

  sources[0].emit('error', JSON.stringify({ type: 'error', callId: 'call-drain-sse', message: 'model_busy' }));
  assert.equal(transport.getState().reconnecting, false);
  assert.equal(events.at(-1)?.type, 'error');

  sources[0].emit('draining', JSON.stringify({ reason: 'deploy', graceMs: 3000 }));
  assert.equal(sources[0].closed, true);
  assert.equal(transport.getState().reconnecting, true);
  assert.equal(transport.getState().connected, false);
  assert.equal(fatal.length, 0);
  assert.equal(events.some((e) => e.type === 'error' && /grace/i.test(e.message)), false);
  assert.equal(clock.recordedDelays.at(-1), 400);

  await clock.advance(400);
  assert.equal(sources.length, 2);
  sources[1].emit('open');
  assert.equal(transport.getState().reconnecting, false);
  assert.equal(transport.getState().connected, true);
  assert.equal(fatal.length, 0);

  transport.close();
  assert.equal(clock.pendingCount(), 0);
  assert.equal(sources[1].closed, true);
});

test('createRealtimeVoiceTransport WS draining JSON reconnects without fatal error and close clears timers [AC:daemon-blue-green-phase2a#AC-5]', async () => {
  const clock = createFakeClock();
  const sockets: MockVoiceSocket[] = [];
  const events: RealtimeVoiceSseEvent[] = [];
  const fatal: string[] = [];
  let ticketSeq = 0;

  const transport = createRealtimeVoiceTransport({
    sessionId: 'sess-drain-ws',
    callId: 'call-drain-ws',
    audioFormat: 'pcm_24khz',
    reconnectGraceMs: 8000,
    initialBackoffMs: 400,
    maxBackoffMs: 2500,
    onEvent: (ev) => events.push(ev),
    onFatalError: (msg) => fatal.push(msg),
    deps: {
      requestWsTicket: async () => {
        ticketSeq += 1;
        return {
          callId: 'call-drain-ws',
          ticket: `tok-drain-${ticketSeq}`,
          wsUrl: `ws://127.0.0.1:9200/ws/realtime-voice?ticket=tok-drain-${ticketSeq}`,
          expiresAt: '2026-12-18T08:00:00.000Z',
          transport: 'ws',
        };
      },
      createWebSocket: (url) => {
        const socket = new MockVoiceSocket(url);
        sockets.push(socket);
        return socket;
      },
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      random: () => 0,
    },
  });

  const connecting = transport.connect();
  await flushMicrotasks();
  sockets[0].triggerOpen();
  assert.equal(await connecting, 'ws');

  sockets[0].triggerMessage(JSON.stringify({
    type: 'error',
    callId: 'call-drain-ws',
    message: 'model_busy',
  }));
  assert.equal(transport.getState().reconnecting, false);
  assert.equal(events.at(-1)?.type, 'error');

  sockets[0].triggerMessage(JSON.stringify({
    type: 'draining',
    callId: 'call-drain-ws',
    reason: 'deploy',
    graceMs: 3000,
  }));
  assert.equal(sockets[0].closed, true);
  assert.equal(transport.getState().reconnecting, true);
  assert.equal(transport.getState().connected, false);
  assert.equal(fatal.length, 0);
  assert.equal(events.some((e) => (e as { type: string }).type === 'draining'), false);
  assert.equal(clock.recordedDelays.at(-1), 400);

  sockets[0].triggerClose(1001, 'draining');
  assert.equal(sockets.length, 1);
  assert.equal(clock.pendingCount(), 1);
  assert.equal(transport.getState().reconnecting, true);

  await clock.advance(400);
  assert.equal(sockets.length, 2);
  sockets[1].triggerOpen();
  await flushMicrotasks();
  assert.equal(transport.getState().reconnecting, false);
  assert.equal(transport.getState().connected, true);
  assert.equal(fatal.length, 0);
  assert.equal(ticketSeq, 2);

  sockets[1].triggerMessage(JSON.stringify({
    type: 'draining',
    callId: 'call-drain-ws',
    reason: 'deploy',
    graceMs: 3000,
  }));
  assert.equal(transport.getState().reconnecting, true);
  transport.close();
  assert.equal(clock.pendingCount(), 0);
  assert.equal(sockets[1].closed, true);
  await clock.advance(8000);
  assert.equal(sockets.length, 2);
  assert.equal(fatal.length, 0);
});
