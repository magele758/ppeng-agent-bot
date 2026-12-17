import assert from 'node:assert/strict';
import test from 'node:test';
import { pollApi } from './api.ts';
import {
  DEFAULT_REALTIME_VOICE_SETTINGS,
  fetchRealtimeVoiceHealth,
  fetchRealtimeVoiceSettings,
  probeRealtimeVoiceEndpoint,
  realtimeVoiceEventsUrl,
  saveRealtimeVoiceSettings,
  sendRealtimeVoiceAudio,
  sendRealtimeVoiceControl,
  startRealtimeVoiceCall,
  stopRealtimeVoiceCall,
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
