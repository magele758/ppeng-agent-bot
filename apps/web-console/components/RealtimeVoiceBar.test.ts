import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { en } from '../lib/i18n/messages/en/index.ts';
import { zh } from '../lib/i18n/messages/zh/index.ts';
import { translate } from '../lib/i18n/t.ts';
import type { Messages } from '../lib/i18n/messages/types.ts';
import {
  bindRealtimeVoicePagehide,
  bindRealtimeVoiceSettings,
  BOT_GOALS_CHANGED_EVENT,
  createRealtimeVoiceEngine,
  REALTIME_VOICE_SETTINGS_EVENT,
  type PlaybackQueue,
  type RealtimeVoiceController,
  type RealtimeVoiceDeps,
  type RealtimeVoiceSnapshot,
} from '../lib/use-realtime-voice.ts';
import {
  int16ToPcm16Bytes,
  packVoiceBinaryFrame,
  VOICE_FRAME_SERVER_AUDIO_OUT,
} from '../lib/realtime-voice-audio.ts';
import type { RealtimeVoiceSocketLike } from '../lib/realtime-voice-transport.ts';
import type { RealtimeVoiceControlBody, RealtimeVoiceSettings } from '../lib/realtime-voice.ts';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = join(here, '..');
const nodeRequire = createRequire(import.meta.url);

const enabledSettings: RealtimeVoiceSettings = {
  enabled: true,
  endpointUrl: 'ws://127.0.0.1:8795/v1/realtime',
  instructions: 'be brief',
  audioFormat: 'pcm_24khz',
  enableTools: true,
  persistTranscript: true,
  voiceLabel: 'Lydia',
};

class FakeSource {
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

  emit(data: { type?: string } & Record<string, unknown>): void {
    const event = { data: JSON.stringify(data) };
    const name = typeof data.type === 'string' ? data.type : 'message';
    for (const listener of this.listeners.get(name) ?? []) listener(event);
  }

  emitRaw(type: string, event: { data?: string }): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

class FakeMic {
  muted = false;
  stopped = false;
  onFrame: (pcm: Int16Array, rms: number) => void = () => undefined;

  setMuted(muted: boolean): void {
    this.muted = muted;
  }

  stop(): void {
    this.stopped = true;
  }
}

interface Harness {
  engine: ReturnType<typeof createRealtimeVoiceEngine>;
  playback: { enqueued: number[]; interrupts: number; disposed: boolean };
  events: FakeSource[];
  mics: FakeMic[];
  audio: string[];
  controls: string[];
  stops: string[];
  starts: Array<{ sessionId: string; voiceLabel?: string; instructions?: string }>;
  sessions: string[];
  persisted: string[];
  settings: RealtimeVoiceSettings;
}

function settingsResponse(settings: RealtimeVoiceSettings) {
  return { settings, defaults: settings, healthUrl: 'http://127.0.0.1/health' };
}

function setup(patch: Partial<RealtimeVoiceDeps> = {}): Harness {
  const playback = { enqueued: [] as number[], interrupts: 0, disposed: false };
  const events: FakeSource[] = [];
  const mics: FakeMic[] = [];
  const audio: string[] = [];
  const controls: string[] = [];
  const stops: string[] = [];
  const starts: Harness['starts'] = [];
  const sessions: string[] = [];
  const persisted: string[] = [];
  const settings = { ...enabledSettings };
  const deps: Partial<RealtimeVoiceDeps> = {
    fetchSettings: async () => settingsResponse(settings),
    startCall: async (sessionId, body) => {
      starts.push({ sessionId, voiceLabel: body?.voiceLabel, instructions: body?.instructions });
      return { callId: 'call-1', sessionId, audioFormat: 'pcm_24khz', voiceLabel: 'Lydia' };
    },
    eventsUrl: (sessionId, callId) => `/api/sessions/${sessionId}/realtime-voice/${callId}/events`,
    sendAudio: async (_sessionId, _callId, data) => {
      audio.push(data);
    },
    sendControl: async (_sessionId, _callId, body) => {
      controls.push(body.action);
    },
    stopCall: async (sessionId, callId) => {
      stops.push(`${sessionId}:${callId}`);
    },
    createSession: async (title) => {
      sessions.push(title);
      return 'created-session';
    },
    openEvents: (url) => {
      const source = new FakeSource(url);
      events.push(source);
      return source;
    },
    startMic: async ({ onFrame }) => {
      const mic = new FakeMic();
      mic.onFrame = onFrame;
      mics.push(mic);
      return mic;
    },
    createPlayback: () => ({
      enqueue(samples) {
        playback.enqueued.push(samples.length);
      },
      interrupt() {
        playback.interrupts += 1;
      },
      dispose() {
        playback.disposed = true;
      },
    }),
    encode: (pcm) => `f${pcm[0] ?? 0}`,
    decode: () => ({ samples: Float32Array.of(0.25, 0.5), sampleRate: 24000 }),
    ...patch,
  };
  const engine = createRealtimeVoiceEngine(deps);
  engine.bindHandlers({ current: { onTranscriptPersisted: (text) => persisted.push(text) } });
  return { engine, playback, events, mics, audio, controls, stops, starts, sessions, persisted, settings };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

async function boot(harness: Harness, sessionId = 'sess-1'): Promise<void> {
  harness.engine.noteSession(sessionId);
  await harness.engine.loadSettings(() => true);
  harness.engine.start();
  await settle();
}

function voice(partial: Partial<RealtimeVoiceController> = {}): RealtimeVoiceController {
  return {
    enabled: false,
    phase: 'idle',
    voiceLabel: '',
    caption: '',
    toolName: '',
    muted: false,
    level: 0,
    outputRms: 0,
    errorCode: '',
    errorDetail: null,
    active: false,
    starting: false,
    transportMode: 'ws',
    reconnecting: false,
    droppedFrames: 0,
    liveTurns: [],
    activeTools: [],
    activeSessionId: null,
    start() { /* fixture */ },
    toggleMute() { /* fixture */ },
    interrupt() { /* fixture */ },
    hangup() { /* fixture */ },
    retry() { /* fixture */ },
    syncContext() { return Promise.resolve(); },
    ...partial,
  };
}

const jsx = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.CommonJS,
  jsx: ts.JsxEmit.ReactJSX,
  esModuleInterop: true,
} as const;

let uiMessages: Messages = zh;

function renderCall(controller: RealtimeVoiceController): string {
  const barModule = tsModule();
  return renderToStaticMarkup(React.createElement(
    barModule.RealtimeVoiceProvider as React.ComponentType<{ voice: RealtimeVoiceController; children?: React.ReactNode }>,
    { voice: controller },
    React.createElement(barModule.RealtimeVoiceTrigger as React.ComponentType),
  ));
}

const tsModuleCache = new Map<string, Record<string, unknown>>();

function loadTsComponent(file: string): Record<string, unknown> {
  const cached = tsModuleCache.get(file);
  if (cached) return cached;
  const module = { exports: {} as Record<string, unknown> };
  tsModuleCache.set(file, module.exports);
  const compiled = ts.transpileModule(readFileSync(file, 'utf8'), { fileName: file, compilerOptions: jsx }).outputText;
  const requireFrom = (id: string): unknown => {
    if (id === 'react') return React;
    if (id === 'react/jsx-runtime' || id === 'react/jsx-dev-runtime') return nodeRequire(id);
    if (id === '@/lib/i18n') {
      return {
        useI18n: () => ({
          t: (key: string, vars?: Record<string, string | number>) => translate(uiMessages, key, vars, uiMessages),
        }),
      };
    }
    if (id.endsWith('.css')) return {};
    const base = id.startsWith('@/') ? join(webRoot, id.slice(2)) : join(dirname(file), id);
    const resolved = [base, `${base}.ts`, `${base}.tsx`].find((candidate) => {
      try {
        readFileSync(candidate);
        return true;
      } catch {
        return false;
      }
    });
    if (!resolved) return nodeRequire(id);
    return loadTsComponent(resolved);
  };
  new Function('require', 'module', 'exports', compiled)(requireFrom, module, module.exports);
  return module.exports;
}

function tsModule(): Record<string, React.ComponentType> {
  return loadTsComponent(join(here, 'RealtimeVoiceBar.tsx')) as Record<string, React.ComponentType>;
}

test('[AC:realtime-voice#AC-4] barge-in stops playback, mute still sends frames, and captions survive audio', async () => {
  const sent: string[] = [];
  let release = () => undefined as void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let audioCalls = 0;
  const harness = setup({
    encode: (pcm) => String(pcm[0] ?? 0),
    sendAudio: async (_sessionId, _callId, data) => {
      audioCalls += 1;
      sent.push(data);
      if (audioCalls === 1) await gate;
    },
  });
  await boot(harness);
  assert.equal(harness.events[0]?.url, '/api/sessions/sess-1/realtime-voice/call-1/events');
  assert.equal(harness.starts[0]?.instructions, 'be brief');
  assert.equal(harness.starts[0]?.voiceLabel, 'Lydia');

  const mic = harness.mics[0];
  assert.ok(mic);
  mic.onFrame(Int16Array.of(1), 0.2);
  mic.onFrame(Int16Array.of(2), 0);
  mic.onFrame(Int16Array.of(3), 0);
  mic.onFrame(Int16Array.of(4), 0);
  mic.onFrame(Int16Array.of(5), 0);
  release();
  await settle();
  assert.deepEqual(sent, ['1', '4', '5']);

  harness.engine.toggleMute();
  assert.equal(mic.muted, true);
  assert.equal(harness.engine.getSnapshot().muted, true);
  mic.onFrame(Int16Array.of(0), 0);
  await settle();
  assert.equal(sent.at(-1), '0');

  harness.events[0]?.emit({ type: 'transcript_delta', callId: 'call-1', responseId: 'r', itemId: 'i', delta: '你' });
  harness.events[0]?.emit({ type: 'transcript_delta', callId: 'call-1', responseId: 'r', itemId: 'i', delta: '好' });
  harness.events[0]?.emit({ type: 'audio_delta', callId: 'call-1', responseId: 'r', itemId: 'i', delta: 'AAAA', audioFormat: 'pcm_24khz' });
  assert.equal(harness.engine.getSnapshot().caption, '你好');
  assert.equal(harness.playback.enqueued.length, 1);
  const interruptsBefore = harness.playback.interrupts;
  harness.events[0]?.emit({ type: 'speech_started', callId: 'call-1', audioStartMs: 80 });
  assert.equal(harness.playback.interrupts, interruptsBefore + 1);
  assert.equal(harness.engine.getSnapshot().phase, 'listening');

  harness.events[0]?.emit({
    type: 'transcript_done',
    callId: 'call-1',
    responseId: 'r',
    itemId: 'i',
    transcript: '你好',
    persisted: true,
  });
  assert.deepEqual(harness.persisted, ['你好']);
  harness.events[0]?.emit({
    type: 'transcript_done',
    callId: 'call-1',
    responseId: 'r',
    itemId: 'i2',
    transcript: '忽略',
    persisted: false,
  });
  assert.deepEqual(harness.persisted, ['你好']);
});

test('[AC:realtime-voice#AC-4] interrupt, hangup, disconnect, and session changes close the upstream call', async () => {
  const harness = setup();
  await boot(harness);
  harness.engine.interrupt();
  await settle();
  assert.deepEqual(harness.controls, ['cancel']);
  assert.equal(harness.stops.length, 0);
  assert.ok(harness.playback.interrupts >= 1);

  harness.engine.hangup();
  await settle();
  assert.equal(harness.events[0]?.closed, true);
  assert.equal(harness.mics[0]?.stopped, true);
  assert.deepEqual(harness.stops, ['sess-1:call-1']);
  assert.equal(harness.engine.getSnapshot().active, false);

  const again = setup();
  await boot(again);
  again.engine.dispose();
  await settle();
  assert.equal(again.events[0]?.closed, true);
  assert.equal(again.playback.disposed, true);
  assert.deepEqual(again.stops, ['sess-1:call-1']);

  const moving = setup();
  await boot(moving, 'alpha');
  moving.engine.noteSession('beta');
  await settle();
  assert.deepEqual(moving.stops, ['alpha:call-1']);

  const fresh = setup();
  fresh.engine.bindHandlers({
    current: {
      sessionTitle: '开始通话',
      onTranscriptPersisted: (text) => fresh.persisted.push(text),
    },
  });
  fresh.engine.noteSession('');
  await fresh.engine.loadSettings(() => true);
  fresh.engine.start();
  await settle();
  assert.deepEqual(fresh.sessions, ['开始通话']);
  assert.equal(fresh.starts[0]?.sessionId, 'created-session');
  const stopsBefore = fresh.stops.length;
  fresh.engine.noteSession('created-session');
  assert.equal(fresh.stops.length, stopsBefore);

  fresh.settings.enabled = false;
  await fresh.engine.loadSettings(() => true);
  await settle();
  assert.equal(fresh.engine.getSnapshot().enabled, false);
  assert.equal(fresh.engine.getSnapshot().active, false);
  assert.deepEqual(fresh.stops, ['created-session:call-1']);
});

test('[AC:realtime-voice#AC-4] a settings update reloads the call switch without a restart', async () => {
  const harness = setup();
  const target = new EventTarget();
  const unwatch = bindRealtimeVoiceSettings(harness.engine, target);
  target.dispatchEvent(new Event(REALTIME_VOICE_SETTINGS_EVENT));
  await settle();
  assert.equal(harness.engine.getSnapshot().enabled, true);
  harness.settings.enabled = false;
  target.dispatchEvent(new Event(REALTIME_VOICE_SETTINGS_EVENT));
  await settle();
  const snapshot: RealtimeVoiceSnapshot = harness.engine.getSnapshot();
  assert.equal(snapshot.enabled, false);
  harness.engine.start();
  await settle();
  assert.equal(harness.starts.length, 0);
  unwatch();
  harness.settings.enabled = true;
  target.dispatchEvent(new Event(REALTIME_VOICE_SETTINGS_EVENT));
  await settle();
  assert.equal(harness.engine.getSnapshot().enabled, false);
});

test('[AC:realtime-voice#AC-7] lite and full composers show bilingual call chrome only while voice is enabled', () => {
  uiMessages = zh;
  const hidden = renderCall(voice({ enabled: false }));
  assert.equal(hidden.includes('realtime-voice-trigger'), false);
  assert.equal(hidden.includes('realtime-voice-bar'), false);

  const idle = renderCall(voice({ enabled: true, voiceLabel: 'Lydia' }));
  assert.match(idle, /data-testid="realtime-voice-trigger"/);
  assert.match(idle, /开始实时语音通话/);
  assert.match(idle, /开始通话/);
  assert.doesNotMatch(idle, /data-testid="realtime-voice-bar"/);

  const micFailed = renderCall(voice({
    enabled: true,
    active: false,
    phase: 'error',
    errorCode: 'mic',
  }));
  assert.match(micFailed, /data-testid="realtime-voice-bar"/);
  assert.match(micFailed, /data-phase="error"/);
  assert.match(micFailed, /无法访问麦克风。/);

  const live = renderCall(voice({
    enabled: true,
    active: true,
    phase: 'speaking',
    voiceLabel: 'Lydia',
    caption: '你好',
    toolName: 'read_file',
    muted: true,
    level: 0.4,
    errorCode: '',
  }));
  assert.match(live, /data-testid="realtime-voice-bar"/);
  assert.match(live, /data-phase="speaking"/);
  assert.match(live, /data-muted="true"/);
  assert.match(live, /说话中/);
  assert.match(live, /音色：Lydia/);
  assert.match(live, /你好/);
  assert.match(live, /正在运行：read_file/);
  assert.match(live, /取消静音/);
  assert.match(live, /打断回复/);
  assert.match(live, /挂断/);
  assert.match(live, /已静音，仍会保持连接。/);
  assert.match(live, /rv-level__dot/);
  assert.doesNotMatch(live, /data-testid="realtime-voice-trigger"/);

  uiMessages = en;
  const english = renderCall(voice({
    enabled: true,
    active: true,
    phase: 'listening',
    voiceLabel: 'Lydia',
    caption: '',
    muted: false,
    level: 0.1,
  }));
  assert.match(english, /Listening/);
  assert.match(english, /Voice: Lydia/);
  assert.match(english, /Waiting for a voice transcript…/);
  assert.match(english, />Mute</);
  assert.match(english, /Interrupt response/);
  assert.match(english, /Hang up/);
  const englishIdle = renderCall(voice({ enabled: true }));
  assert.match(englishIdle, /Start realtime voice call/);
  assert.match(englishIdle, /Start call/);
});

test('[AC:realtime-voice#AC-7] both composers mount the dock and trigger, and copy stays in i18n', () => {
  const composer = readFileSync(join(here, 'lite/LiteComposer.tsx'), 'utf8');
  const workspace = readFileSync(join(here, 'lite/LiteWorkspace.tsx'), 'utf8');
  const play = readFileSync(join(here, 'PlayPanel.tsx'), 'utf8');
  const icons = readFileSync(join(here, 'lite/LiteIcons.tsx'), 'utf8');
  const bar = readFileSync(join(here, 'RealtimeVoiceBar.tsx'), 'utf8');
  const hook = readFileSync(join(webRoot, 'lib/use-realtime-voice.ts'), 'utf8');
  assert.match(composer, /<RealtimeVoiceDock/);
  assert.match(composer, /<RealtimeVoiceTrigger/);
  assert.match(workspace, /sessionId=\{workspace\.selectedSessionId\}/);
  assert.match(workspace, /onVoiceSessionCreated=\{workspace\.adoptVoiceSession\}/);
  const liteHook = readFileSync(join(here, 'lite/use-lite-workspace.ts'), 'utf8');
  assert.match(liteHook, /adoptSessionById\s*=\s*\(sessionId: string\)\s*=>\s*\{[\s\S]*?epoch:\s*epoch\.current/);
  assert.doesNotMatch(
    liteHook.slice(liteHook.indexOf('const adoptSessionById'), liteHook.indexOf('const openBot')),
    /epoch\.current\s*\+=/,
  );
  assert.match(workspace, /onTranscriptPersisted=\{workspace\.refreshActiveTranscript\}/);
  assert.match(play, /<RealtimeVoiceDock[\s\S]*?sessionId=\{selectedSessionId\}/);
  assert.match(play, /onSessionCreated=\{onSelectSession\}/);
  assert.match(play, /refreshPlayPanel/);
  assert.match(play, /<RealtimeVoiceTrigger \/>/);
  assert.match(icons, /waveform:/);
  assert.match(bar, /useI18n\(\)/);
  assert.doesNotMatch(bar, /[\u4e00-\u9fff]/);
  assert.match(hook, /ppeng-realtime-voice-settings-updated/);
  assert.match(hook, /startRealtimeMicCapture|startMic/);
  assert.match(hook, /realtimeVoiceEventsUrl|eventsUrl/);
  for (const key of ['start', 'mute', 'unmute', 'interrupt', 'hangup', 'voiceBadge', 'captionPlaceholder'] as const) {
    assert.equal(typeof zh.realtimeVoice.call[key], 'string');
    assert.equal(typeof en.realtimeVoice.call[key], 'string');
  }
});

test('[AC:realtime-voice#AC-4] StrictMode remount, server closed, SSE transport error, and tool completion stay clean', async () => {
  // 1. StrictMode mount -> unmount -> remount preserves listeners and starts calls cleanly.
  const strict = setup();
  let notifications = 0;
  strict.engine.subscribe(() => {
    notifications += 1;
  });
  strict.engine.mount();
  strict.engine.unmount();
  strict.engine.mount();
  const createdSessions: string[] = [];
  strict.engine.bindHandlers({
    current: {
      sessionTitle: 'StrictMode Call',
      onSessionCreated: (id) => createdSessions.push(id),
    },
  });
  await strict.engine.loadSettings(() => true);
  assert.equal(strict.engine.getSnapshot().enabled, true);
  assert.ok(notifications > 0);
  strict.engine.start();
  await settle();
  assert.deepEqual(createdSessions, ['created-session']);
  assert.equal(strict.engine.getSnapshot().active, true);

  // 2. tool_call running -> done and error both transition phase back to listening with empty toolName.
  strict.events[0]?.emit({ type: 'tool_call', callId: 'call-1', toolCallId: 'tc-1', name: 'read_file', status: 'running' });
  assert.equal(strict.engine.getSnapshot().phase, 'tool_running');
  assert.equal(strict.engine.getSnapshot().toolName, 'read_file');
  strict.events[0]?.emit({ type: 'tool_call', callId: 'call-1', toolCallId: 'tc-1', name: 'read_file', status: 'done' });
  assert.equal(strict.engine.getSnapshot().phase, 'listening');
  assert.equal(strict.engine.getSnapshot().toolName, '');
  strict.events[0]?.emit({ type: 'tool_call', callId: 'call-1', toolCallId: 'tc-2', name: 'bash', status: 'running' });
  assert.equal(strict.engine.getSnapshot().phase, 'tool_running');
  strict.events[0]?.emit({ type: 'tool_call', callId: 'call-1', toolCallId: 'tc-2', name: 'bash', status: 'error' });
  assert.equal(strict.engine.getSnapshot().phase, 'listening');
  assert.equal(strict.engine.getSnapshot().toolName, '');

  // 3. Server-initiated voice_state closed tears down mic, EventSource, and playback.
  strict.events[0]?.emit({ type: 'voice_state', callId: 'call-1', phase: 'closed' });
  await settle();
  assert.equal(strict.engine.getSnapshot().active, false);
  assert.equal(strict.engine.getSnapshot().phase, 'closed');
  assert.equal(strict.engine.getSnapshot().errorCode, '');
  assert.equal(strict.mics[0]?.stopped, true);
  assert.equal(strict.events[0]?.closed, true);

  // 4. Fatal server error immediately followed by voice_state closed preserves errorCode for ErrorBannerBar.
  const fatal = setup();
  await boot(fatal);
  fatal.events[0]?.emit({ type: 'error', callId: 'call-1', message: 'upstream crashed' });
  fatal.events[0]?.emit({ type: 'voice_state', callId: 'call-1', phase: 'closed' });
  await settle();
  assert.equal(fatal.engine.getSnapshot().active, false);
  assert.equal(fatal.engine.getSnapshot().phase, 'error');
  assert.equal(fatal.engine.getSnapshot().errorCode, 'call');
  assert.equal(fatal.mics[0]?.stopped, true);
  assert.equal(fatal.events[0]?.closed, true);

  // Disabling realtime voice clears any stale error banner state.
  fatal.settings.enabled = false;
  await fatal.engine.loadSettings(() => true);
  assert.equal(fatal.engine.getSnapshot().enabled, false);
  assert.equal(fatal.engine.getSnapshot().errorCode, '');
  assert.equal(fatal.engine.getSnapshot().phase, 'idle');
  assert.equal(renderCall(voice({ enabled: false, active: false, phase: 'error', errorCode: 'call' })).includes('realtime-voice-bar'), false);

  // 5. Native EventSource transport error (empty data) tears down local resources and surfaces errorCode.
  const broken = setup();
  await boot(broken);
  broken.events[0]?.emitRaw('error', {});
  await settle();
  assert.equal(broken.engine.getSnapshot().active, false);
  assert.equal(broken.engine.getSnapshot().phase, 'error');
  assert.equal(broken.engine.getSnapshot().errorCode, 'call');
  assert.equal(broken.mics[0]?.stopped, true);
  assert.equal(broken.events[0]?.closed, true);
});

class FakeWsSocket implements RealtimeVoiceSocketLike {
  readonly url: string;
  binaryType = '';
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event?: unknown) => void) | null = null;
  onclose: ((event?: { code?: number; reason?: string }) => void) | null = null;
  readonly sent: Array<string | Uint8Array | ArrayBuffer> = [];
  closed = false;

  constructor(url: string) {
    this.url = url;
  }

  send(data: string | Uint8Array | ArrayBuffer): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  receive(data: unknown): void {
    this.onmessage?.({ data });
  }

  drop(): void {
    this.readyState = 3;
    this.onclose?.({ code: 1006, reason: 'network_drop' });
  }
}

function createFakeClock() {
  let nowMs = 1000;
  let nextId = 1;
  const timers: Array<{ id: number; at: number; fn: () => void; cancelled: boolean }> = [];
  return {
    now: () => nowMs,
    setTimer: (fn: () => void, ms: number) => {
      const id = nextId++;
      timers.push({ id, at: nowMs + ms, fn, cancelled: false });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (handle: ReturnType<typeof setTimeout>) => {
      const id = handle as unknown as number;
      const entry = timers.find((item) => item.id === id);
      if (entry) entry.cancelled = true;
    },
    async advance(ms: number): Promise<void> {
      const target = nowMs + ms;
      while (true) {
        const next = timers
          .filter((item) => !item.cancelled && item.at <= target)
          .sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!next) break;
        next.cancelled = true;
        nowMs = next.at;
        next.fn();
        await settle();
      }
      nowMs = target;
      await settle();
    },
  };
}

test('[AC:realtime-agent-v2#AC-7] start warms playback and requests mic before POST /start, and mic denial skips call creation until retry', async () => {
  const order: string[] = [];
  let denyMic = true;
  const harness = setup({
    createPlayback: () => ({
      warm() {
        order.push('playback.warm');
      },
      enqueue() {
        order.push('playback.enqueue');
      },
      interrupt() {
        order.push('playback.interrupt');
      },
      dispose() {
        order.push('playback.dispose');
      },
    }),
    startMic: async ({ onFrame }) => {
      order.push('startMic');
      if (denyMic) throw new Error('Permission denied by user');
      const mic = new FakeMic();
      mic.onFrame = onFrame;
      harness.mics.push(mic);
      return mic;
    },
    createSession: async (title) => {
      order.push(`createSession:${title}`);
      return 'sess-new';
    },
    startCall: async (sessionId) => {
      order.push(`startCall:${sessionId}`);
      return { callId: 'call-after-mic', sessionId, audioFormat: 'pcm_24khz', voiceLabel: 'Lydia' };
    },
  });

  harness.engine.noteSession('');
  await harness.engine.loadSettings(() => true);
  harness.engine.start();
  await settle();

  assert.deepEqual(order, ['playback.warm', 'startMic', 'playback.interrupt', 'playback.dispose']);
  assert.equal(harness.engine.getSnapshot().active, false);
  assert.equal(harness.engine.getSnapshot().phase, 'error');
  assert.equal(harness.engine.getSnapshot().errorCode, 'mic');
  assert.equal(harness.engine.getSnapshot().errorDetail, 'Permission denied by user');

  // Grant mic and retry: warm -> startMic -> createSession -> startCall.
  denyMic = false;
  order.length = 0;
  harness.engine.retry();
  await settle();

  assert.deepEqual(order, ['playback.warm', 'startMic', 'createSession:', 'startCall:sess-new']);
  assert.equal(harness.engine.getSnapshot().active, true);
  assert.equal(harness.engine.getSnapshot().errorCode, '');
  assert.equal(harness.engine.getSnapshot().errorDetail, null);
  assert.equal(harness.engine.getSnapshot().activeSessionId, 'sess-new');
});

test('[AC:realtime-agent-v2#AC-1] blank session creation binds defaultAgentId (default general) instead of main', async (t) => {
  const createdAgents: Array<{ title: string; agentId?: string }> = [];
  const harness = setup({
    createSession: async (title, agentId) => {
      createdAgents.push({ title, agentId });
      return 'sess-general';
    },
  });
  harness.engine.bindHandlers({ current: { sessionTitle: 'Voice Chat' } });
  harness.engine.noteSession('');
  await harness.engine.loadSettings(() => true);
  harness.engine.start();
  await settle();
  assert.deepEqual(createdAgents, [{ title: 'Voice Chat', agentId: 'general' }]);

  const custom = setup({
    createSession: async (title, agentId) => {
      createdAgents.push({ title, agentId });
      return 'sess-bot';
    },
  });
  custom.engine.bindHandlers({ current: { sessionTitle: 'Ops Call', defaultAgentId: 'bot-ops' } });
  custom.engine.noteSession('');
  await custom.engine.loadSettings(() => true);
  custom.engine.start();
  await settle();
  assert.deepEqual(createdAgents.at(-1), { title: 'Ops Call', agentId: 'bot-ops' });

  // Verify default createChatSession posts { mode: 'chat', agentId: 'general' } over fetch.
  const postedBodies: Array<Record<string, unknown>> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === '/api/sessions') {
      postedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ session: { id: 'sess-fetch-1' } }), { status: 201 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const engine = createRealtimeVoiceEngine({
    fetchSettings: async () => settingsResponse(enabledSettings),
    startCall: async (sessionId) => ({ callId: 'call-f', sessionId, audioFormat: 'pcm_24khz', voiceLabel: 'Lydia' }),
    openEvents: (url) => new FakeSource(url),
    startMic: async () => new FakeMic(),
    createPlayback: () => ({ enqueue() {}, interrupt() {}, dispose() {} }),
  });
  engine.bindHandlers({ current: { sessionTitle: 'Blank Call' } });
  await engine.loadSettings(() => true);
  engine.start();
  await settle();
  assert.equal(postedBodies.length, 1);
  assert.equal(postedBodies[0].mode, 'chat');
  assert.equal(postedBodies[0].agentId, 'general');
  assert.equal(postedBodies[0].title, 'Blank Call');
  engine.dispose();
});

test('[AC:realtime-agent-v2#AC-7] barge-in and manual interrupt isolate late audio/transcript by responseId, report outputRms, and send truncate', async () => {
  const controlBodies: RealtimeVoiceControlBody[] = [];
  let playedMs = 640;
  let activeItemId = '';
  let activeResponseId = '';
  let emitOutputRms: ((rms: number) => void) | undefined;
  let enqueuedMeta: Array<{ responseId?: string; itemId?: string }> = [];

  const harness = setup({
    sendControl: async (_sessionId, _callId, body) => {
      controlBodies.push(body);
    },
    createPlayback: (options): PlaybackQueue => {
      emitOutputRms = options?.onOutputRms;
      return {
        warm() {},
        enqueue(_samples, _rate, meta) {
          enqueuedMeta.push(meta ?? {});
          if (meta?.responseId) activeResponseId = meta.responseId;
          if (meta?.itemId) activeItemId = meta.itemId;
          emitOutputRms?.(0.72);
        },
        interrupt() {
          harness.playback.interrupts += 1;
          emitOutputRms?.(0);
        },
        dispose() {
          harness.playback.disposed = true;
        },
        getPlayedMs: () => playedMs,
        getActiveResponseId: () => activeResponseId,
        getActiveItemId: () => activeItemId,
      };
    },
  });

  await boot(harness);
  const sse = harness.events[0];
  assert.ok(sse);

  // Turn 1 starts speaking and streams caption + audio.
  sse.emit({ type: 'transcript_delta', callId: 'call-1', responseId: 'resp-1', itemId: 'item-1', delta: 'First part' });
  sse.emit({ type: 'audio_delta', callId: 'call-1', responseId: 'resp-1', itemId: 'item-1', delta: 'AAAA', audioFormat: 'pcm_24khz' });
  assert.equal(harness.engine.getSnapshot().phase, 'speaking');
  assert.equal(harness.engine.getSnapshot().outputRms, 0.72);
  assert.equal(enqueuedMeta.length, 1);

  // User barges in -> sends truncate with playedMs & itemId, marks turn interrupted, resets outputRms.
  sse.emit({ type: 'speech_started', callId: 'call-1', audioStartMs: 120 });
  await settle();
  assert.equal(harness.engine.getSnapshot().outputRms, 0);
  assert.deepEqual(controlBodies, [{
    action: 'truncate',
    itemId: 'item-1',
    responseId: 'resp-1',
    audioEndMs: 640,
  }]);
  assert.equal(harness.engine.getSnapshot().liveTurns[0]?.interrupted, true);
  assert.equal(harness.engine.getSnapshot().liveTurns[0]?.pending, false);

  // Late audio_delta & transcript_delta from superseded resp-1 MUST be dropped.
  sse.emit({ type: 'audio_delta', callId: 'call-1', responseId: 'resp-1', itemId: 'item-1', delta: 'BBBB', audioFormat: 'pcm_24khz' });
  sse.emit({ type: 'transcript_delta', callId: 'call-1', responseId: 'resp-1', itemId: 'item-1', delta: ' stale tail' });
  assert.equal(enqueuedMeta.length, 1);
  assert.equal(harness.engine.getSnapshot().caption, 'First part');
  assert.equal(harness.engine.getSnapshot().liveTurns[0]?.text, 'First part');

  // Turn 2 (resp-2) starts fresh and is accepted.
  playedMs = 315;
  sse.emit({ type: 'transcript_delta', callId: 'call-1', responseId: 'resp-2', itemId: 'item-2', delta: 'Second reply' });
  sse.emit({ type: 'audio_delta', callId: 'call-1', responseId: 'resp-2', itemId: 'item-2', delta: 'CCCC', audioFormat: 'pcm_24khz' });
  assert.equal(enqueuedMeta.length, 2);
  assert.equal(harness.engine.getSnapshot().caption, 'Second reply');

  // Manual interrupt() sends BOTH cancel and truncate.
  controlBodies.length = 0;
  harness.engine.interrupt();
  await settle();
  assert.deepEqual(controlBodies, [
    { action: 'cancel' },
    { action: 'truncate', itemId: 'item-2', responseId: 'resp-2', audioEndMs: 315 },
  ]);
  assert.equal(harness.engine.getSnapshot().phase, 'listening');
});

test('[AC:realtime-agent-v2#AC-7] WS-first transport, 8s grace reconnect, syncContext, and pagehide keepalive DELETE', async (t) => {
  const clock = createFakeClock();
  const sockets: FakeWsSocket[] = [];
  const keepaliveCalls: Array<{ sessionId: string; callId: string }> = [];
  const binaryEnqueued: number[] = [];

  const engine = createRealtimeVoiceEngine({
    fetchSettings: async () => settingsResponse({ ...enabledSettings, enableWsTransport: true }),
    startCall: async (sessionId) => ({ callId: 'call-ws', sessionId, audioFormat: 'pcm_24khz', voiceLabel: 'Lydia' }),
    requestWsTicket: async () => ({
      callId: 'call-ws',
      ticket: 'tok-1',
      wsUrl: 'ws://127.0.0.1:9009/ws/realtime-voice?callId=call-ws&ticket=tok-1',
      expiresAt: '2026-12-18T09:00:00.000Z',
      transport: 'ws',
    }),
    createWebSocket: (url) => {
      const sock = new FakeWsSocket(url);
      sockets.push(sock);
      return sock;
    },
    openEvents: (url) => new FakeSource(url),
    startMic: async () => new FakeMic(),
    createPlayback: () => ({
      warm() {},
      enqueue(samples) {
        binaryEnqueued.push(samples.length);
      },
      interrupt() {},
      dispose() {},
    }),
    keepaliveHangup: (sessionId, callId) => {
      keepaliveCalls.push({ sessionId, callId });
    },
    reconnectGraceMs: 8000,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  engine.noteSession('sess-ws');
  await engine.loadSettings(() => true);
  engine.start();
  await settle();
  assert.equal(sockets.length, 1);
  sockets[0].open();
  await settle();

  assert.equal(engine.getSnapshot().transportMode, 'ws');
  assert.equal(engine.getSnapshot().reconnecting, false);

  // Inbound binary audio frame plays directly.
  const pcmBytes = int16ToPcm16Bytes(new Int16Array([4096, -4096]));
  const frame = packVoiceBinaryFrame(pcmBytes, 'pcm_24khz', 7, VOICE_FRAME_SERVER_AUDIO_OUT);
  sockets[0].receive(frame.buffer.slice(0));
  assert.deepEqual(binaryEnqueued, [2]);
  assert.equal(engine.getSnapshot().phase, 'speaking');

  // syncContext sends context_sync over open WS.
  await engine.syncContext('Attached build.log with 2 failures');
  const lastText = sockets[0].sent.at(-1);
  assert.equal(typeof lastText, 'string');
  assert.deepEqual(JSON.parse(lastText as string), {
    type: 'control',
    action: 'context_sync',
    text: 'Attached build.log with 2 failures',
  });

  // Drop WS -> enters reconnecting within 8s grace window and recovers on next socket open.
  sockets[0].drop();
  await settle();
  assert.equal(engine.getSnapshot().active, true);
  assert.equal(engine.getSnapshot().reconnecting, true);
  await clock.advance(400);
  assert.equal(sockets.length, 2);
  sockets[1].open();
  await settle();
  assert.equal(engine.getSnapshot().reconnecting, false);
  assert.equal(engine.getSnapshot().active, true);

  // Pagehide listener tears down and calls keepaliveHangup.
  const pageTarget = new EventTarget();
  const unbindPage = bindRealtimeVoicePagehide(engine, pageTarget);
  pageTarget.dispatchEvent(new Event('pagehide'));
  unbindPage();
  assert.deepEqual(keepaliveCalls, [{ sessionId: 'sess-ws', callId: 'call-ws' }]);
  assert.equal(sockets[1].closed, true);

  // Verify default keepaliveHangup invokes fetch(..., { method: 'DELETE', keepalive: true }).
  const deleteCalls: Array<{ url: string; method?: string; keepalive?: boolean }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    deleteCalls.push({ url, method: init?.method, keepalive: init?.keepalive });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const keepaliveEngine = createRealtimeVoiceEngine({
    fetchSettings: async () => settingsResponse(enabledSettings),
    startCall: async (sessionId) => ({ callId: 'call-ka', sessionId, audioFormat: 'pcm_24khz', voiceLabel: 'Lydia' }),
    openEvents: (url) => new FakeSource(url),
    startMic: async () => new FakeMic(),
    createPlayback: () => ({ enqueue() {}, interrupt() {}, dispose() {} }),
  });
  keepaliveEngine.noteSession('sess/ka');
  await keepaliveEngine.loadSettings(() => true);
  keepaliveEngine.start();
  await settle();
  keepaliveEngine.handlePageHide();
  assert.deepEqual(deleteCalls, [{
    url: '/api/sessions/sess%2Fka/realtime-voice/call-ka',
    method: 'DELETE',
    keepalive: true,
  }]);
  keepaliveEngine.dispose();
  engine.dispose();
});

test('[AC:realtime-agent-v2#AC-9] bidirectional liveTurns, multi-tool concurrency, hangupOnSessionChange=false, and ppeng-bot-goals-changed dispatch', async () => {
  const dispatchedEvents: string[] = [];
  const harness = setup({
    dispatchWindowEvent: (name) => dispatchedEvents.push(name),
  });
  harness.engine.bindHandlers({
    current: {
      hangupOnSessionChange: false,
      onTranscriptPersisted: (text) => harness.persisted.push(text),
    },
  });

  await boot(harness, 'sess-call');
  const sse = harness.events[0];
  assert.ok(sse);

  // Switching session with hangupOnSessionChange=false preserves call & activeSessionId.
  harness.engine.noteSession('sess-other');
  await settle();
  assert.equal(harness.stops.length, 0);
  assert.equal(harness.engine.getSnapshot().active, true);
  assert.equal(harness.engine.getSnapshot().activeSessionId, 'sess-call');

  // Bidirectional user placeholder -> shadow STT done -> assistant stream -> done.
  sse.emit({ type: 'user_transcript_placeholder', callId: 'call-1', itemId: 'u-1' });
  assert.deepEqual(harness.engine.getSnapshot().liveTurns, [
    { id: 'u-1', role: 'user', text: '', pending: true },
  ]);
  sse.emit({
    type: 'user_transcript_done',
    callId: 'call-1',
    itemId: 'u-1',
    transcript: 'Check server status',
    source: 'shadow_stt',
    persisted: true,
  });
  assert.deepEqual(harness.engine.getSnapshot().liveTurns, [
    { id: 'u-1', role: 'user', text: 'Check server status', pending: false, source: 'shadow_stt' },
  ]);
  assert.deepEqual(harness.persisted, ['Check server status']);

  // Concurrent multi-tool chips (running + pending approval with summary).
  sse.emit({
    type: 'tool_call',
    callId: 'call-1',
    toolCallId: 'tc-1',
    name: 'read_file',
    status: 'running',
    summary: 'Reading error.log',
  });
  sse.emit({
    type: 'tool_call',
    callId: 'call-1',
    toolCallId: 'tc-2',
    name: 'bash',
    status: 'pending',
    summary: 'Restart worker',
    approvalId: 'apr-9',
  });
  assert.equal(harness.engine.getSnapshot().activeTools.length, 2);
  assert.equal(harness.engine.getSnapshot().activeTools[1]?.status, 'pending');
  assert.equal(harness.engine.getSnapshot().activeTools[1]?.approvalId, 'apr-9');
  assert.equal(harness.engine.getSnapshot().phase, 'tool_running');

  // goal_update & approval_required dispatch ppeng-bot-goals-changed.
  sse.emit({
    type: 'goal_update',
    callId: 'call-1',
    botId: 'bot-1',
    goalId: 'g-1',
    revision: 2,
    status: 'running',
  });
  sse.emit({
    type: 'approval_required',
    callId: 'call-1',
    approvalId: 'apr-9',
    toolName: 'bash',
    summary: 'Restart worker',
  });
  assert.deepEqual(dispatchedEvents, [BOT_GOALS_CHANGED_EVENT, BOT_GOALS_CHANGED_EVENT]);

  // Real error.message is surfaced in errorDetail even after voice_state closed.
  sse.emit({ type: 'error', callId: 'call-1', message: 'Upstream H20 slot exhausted' });
  assert.equal(harness.engine.getSnapshot().errorDetail, 'Upstream H20 slot exhausted');
  sse.emit({ type: 'voice_state', callId: 'call-1', phase: 'closed' });
  await settle();
  assert.equal(harness.engine.getSnapshot().active, false);
  assert.equal(harness.engine.getSnapshot().errorDetail, 'Upstream H20 slot exhausted');
});

test('[AC:realtime-agent-v2#AC-9] RealtimeVoiceBar V2 renders outputRms, transport badge, reconnecting, multi-tool pills, errorDetail+retry, and disabled interrupt', () => {
  uiMessages = zh;
  const speakingHtml = renderCall(voice({
    enabled: true,
    active: true,
    phase: 'speaking',
    voiceLabel: 'Lydia',
    level: 0.12,
    outputRms: 0.85,
    transportMode: 'ws',
    reconnecting: true,
    activeTools: [
      { id: 't1', name: 'read_file', status: 'running', summary: 'package.json' },
      { id: 't2', name: 'bash', status: 'pending', summary: 'Run deploy', approvalId: 'apr-1' },
    ],
  }));
  assert.match(speakingHtml, /--rv-level:0\.85/);
  assert.match(speakingHtml, /data-testid="realtime-voice-transport"[^>]*data-transport="ws"[^>]*>WS</);
  assert.match(speakingHtml, /data-reconnecting="true"/);
  assert.match(speakingHtml, /连接中断，正在重连…/);
  assert.match(speakingHtml, /正在运行：read_file/);
  assert.match(speakingHtml, /package\.json/);
  assert.match(speakingHtml, /等待审批：bash/);
  assert.match(speakingHtml, /Run deploy/);
  // Interrupt button is enabled in speaking phase.
  assert.doesNotMatch(speakingHtml, /data-testid="realtime-voice-interrupt"[^>]*disabled/);

  uiMessages = en;
  const listeningHtml = renderCall(voice({
    enabled: true,
    active: true,
    phase: 'listening',
    voiceLabel: 'Lydia',
    level: 0.25,
    outputRms: 0.9,
    transportMode: 'http_sse',
  }));
  assert.match(listeningHtml, /--rv-level:0\.25/);
  assert.match(listeningHtml, /data-testid="realtime-voice-transport"[^>]*data-transport="http_sse"[^>]*>HTTP</);
  // Interrupt button is disabled when not speaking.
  assert.match(listeningHtml, /data-testid="realtime-voice-interrupt"[^>]*disabled/);

  // Error banner surfaces real errorDetail + Retry button.
  const errHtml = renderCall(voice({
    enabled: true,
    active: false,
    phase: 'error',
    errorCode: 'call',
    errorDetail: 'H20 relay returned 503',
  }));
  assert.match(errHtml, /data-testid="realtime-voice-error-detail"[^>]*>H20 relay returned 503</);
  assert.match(errHtml, /data-testid="realtime-voice-retry"[^>]*>Retry</);
});

test('[AC:realtime-agent-v2#AC-9] RealtimeVoiceFloatingPill and RealtimeVoiceTurnOverlay render bilingual V2 UI with session scoping and zero CJK copy', () => {
  const barMod = loadTsComponent(join(here, 'RealtimeVoiceBar.tsx')) as {
    RealtimeVoiceProvider: React.ComponentType<{ voice: RealtimeVoiceController; renderBar?: boolean; children?: React.ReactNode }>;
  };
  const pillMod = loadTsComponent(join(here, 'RealtimeVoiceFloatingPill.tsx')) as {
    RealtimeVoiceFloatingPill: React.ComponentType<{
      voice?: RealtimeVoiceController;
      currentSessionId?: string | null;
      awayFromCallView?: boolean;
      sessionLabel?: string;
      onReturnToCall?: (sessionId: string) => void;
    }>;
    shouldShowFloatingPill: (voice: RealtimeVoiceController, currentSessionId?: string | null, awayFromCallView?: boolean) => boolean;
  };
  const overlayMod = loadTsComponent(join(here, 'RealtimeVoiceTurnOverlay.tsx')) as {
    RealtimeVoiceTurnOverlay: React.ComponentType<{
      voice?: RealtimeVoiceController;
      sessionId?: string | null;
    }>;
    shouldShowTurnOverlay: (voice: RealtimeVoiceController, sessionId?: string | null) => boolean;
  };

  const activeCall = voice({
    enabled: true,
    active: true,
    phase: 'speaking',
    voiceLabel: 'Lydia',
    level: 0.1,
    outputRms: 0.77,
    activeSessionId: 'sess-a',
    reconnecting: true,
    liveTurns: [
      { id: 'u1', role: 'user', text: '', pending: true },
      { id: 'a1', role: 'assistant', text: 'Working on it', pending: false, interrupted: true },
    ],
    activeTools: [
      { id: 't1', name: 'dispatch_agent_task', status: 'pending', summary: 'Deploy fix', approvalId: 'apr-2' },
      { id: 't2', name: 'read_file', status: 'running', summary: 'src/index.ts' },
    ],
  });

  // Floating pill visibility rules.
  assert.equal(pillMod.shouldShowFloatingPill(voice({ active: false }), 'sess-b'), false);
  assert.equal(pillMod.shouldShowFloatingPill(activeCall, 'sess-a', false), false);
  assert.equal(pillMod.shouldShowFloatingPill(activeCall, 'sess-b', false), true);
  assert.equal(pillMod.shouldShowFloatingPill(activeCall, 'sess-a', true), true);

  // Render floating pill via RealtimeVoiceProvider context (renderBar=false) in zh & en.
  uiMessages = zh;
  const pillZh = renderToStaticMarkup(React.createElement(
    barMod.RealtimeVoiceProvider,
    { voice: activeCall, renderBar: false },
    React.createElement(pillMod.RealtimeVoiceFloatingPill, {
      currentSessionId: 'sess-b',
      sessionLabel: 'Herdr Ops',
      onReturnToCall: () => undefined,
    }),
  ));
  assert.doesNotMatch(pillZh, /data-testid="realtime-voice-bar"/);
  assert.match(pillZh, /data-testid="realtime-voice-floating-pill"/);
  assert.match(pillZh, /--rv-level:0\.77/);
  assert.match(pillZh, /data-reconnecting="true"/);
  assert.match(pillZh, /正在通话：Herdr Ops/);
  assert.match(pillZh, /返回通话/);
  assert.match(pillZh, /静音/);
  assert.match(pillZh, /挂断/);

  // Turn overlay scoping: hidden on sess-b, visible on sess-a.
  assert.equal(overlayMod.shouldShowTurnOverlay(activeCall, 'sess-b'), false);
  assert.equal(overlayMod.shouldShowTurnOverlay(activeCall, 'sess-a'), true);

  const overlayZh = renderToStaticMarkup(React.createElement(
    overlayMod.RealtimeVoiceTurnOverlay,
    { voice: activeCall, sessionId: 'sess-a' },
  ));
  assert.match(overlayZh, /data-testid="realtime-voice-turn-overlay"/);
  assert.match(overlayZh, /正在转写你的语音…/);
  assert.match(overlayZh, /Working on it/);
  assert.match(overlayZh, /data-testid="realtime-voice-turn-interrupted"[^>]*>已打断</);
  assert.match(overlayZh, /data-testid="realtime-voice-turn-tools"/);
  assert.match(overlayZh, /等待审批：dispatch_agent_task/);
  assert.match(overlayZh, /\+1/);

  uiMessages = en;
  const pillEn = renderToStaticMarkup(React.createElement(
    pillMod.RealtimeVoiceFloatingPill,
    { voice: activeCall, currentSessionId: 'sess-b', sessionLabel: 'Herdr Ops', onReturnToCall: () => undefined },
  ));
  assert.match(pillEn, /In call: Herdr Ops/);
  assert.match(pillEn, /Return to call/);
  assert.match(pillEn, /Hang up/);

  const overlayEn = renderToStaticMarkup(React.createElement(
    overlayMod.RealtimeVoiceTurnOverlay,
    { voice: activeCall, sessionId: 'sess-a' },
  ));
  assert.match(overlayEn, /Transcribing your speech…/);
  assert.match(overlayEn, /Interrupted/);
  assert.match(overlayEn, /Pending approval: dispatch_agent_task/);

  // Static check: zero hardcoded CJK characters across all 3 TSX component files.
  for (const file of ['RealtimeVoiceBar.tsx', 'RealtimeVoiceFloatingPill.tsx', 'RealtimeVoiceTurnOverlay.tsx']) {
    const src = readFileSync(join(here, file), 'utf8');
    assert.match(src, /useI18n\(\)/);
    assert.doesNotMatch(src, /[\u4e00-\u9fff]/);
  }
});

test('[AC:realtime-agent-v2#AC-7] WS audio_meta attributes binary frames, late response_done does not clobber newer turn, and playout_drained fires after drain', async () => {
  const clock = createFakeClock();
  const sockets: FakeWsSocket[] = [];
  const enqueuedMeta: Array<{ responseId?: string; itemId?: string }> = [];
  let activeResp = '';
  let activeItem = '';
  let bufferedSeconds = 0.25;
  let emitOutputRms: ((rms: number) => void) | undefined;

  const engine = createRealtimeVoiceEngine({
    fetchSettings: async () => settingsResponse({ ...enabledSettings, enableWsTransport: true }),
    startCall: async (sessionId) => ({ callId: 'call-meta', sessionId, audioFormat: 'pcm_24khz', voiceLabel: 'Lydia' }),
    requestWsTicket: async () => ({
      callId: 'call-meta',
      ticket: 'tok-meta',
      wsUrl: 'ws://127.0.0.1:9110/ws/realtime-voice?callId=call-meta&ticket=tok-meta',
      expiresAt: '2026-12-18T12:00:00.000Z',
      transport: 'ws',
    }),
    createWebSocket: (url) => {
      const sock = new FakeWsSocket(url);
      sockets.push(sock);
      return sock;
    },
    openEvents: (url) => new FakeSource(url),
    startMic: async () => new FakeMic(),
    createPlayback: (opts): PlaybackQueue => {
      emitOutputRms = opts?.onOutputRms;
      return {
        warm() {},
        get bufferedSeconds() {
          return bufferedSeconds;
        },
        enqueue(_samples, _rate, meta) {
          enqueuedMeta.push(meta ?? {});
          if (meta?.responseId) activeResp = meta.responseId;
          if (meta?.itemId) activeItem = meta.itemId;
          emitOutputRms?.(0.66);
        },
        interrupt() {
          emitOutputRms?.(0);
        },
        dispose() {},
        getPlayedMs: () => 220,
        getActiveResponseId: () => activeResp,
        getActiveItemId: () => activeItem,
      };
    },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  engine.noteSession('sess-meta');
  await engine.loadSettings(() => true);
  engine.start();
  await settle();
  sockets[0].open();
  await settle();

  const pcm = int16ToPcm16Bytes(new Int16Array([4096, -4096]));

  // Turn 1 starts via caption + audio_meta + binary frame
  sockets[0].receive(JSON.stringify({ type: 'transcript_delta', callId: 'call-meta', responseId: 'resp-1', itemId: 'item-1', delta: 'Old answer' }));
  sockets[0].receive(JSON.stringify({ type: 'audio_meta', responseId: 'resp-1', itemId: 'item-1' }));
  sockets[0].receive(packVoiceBinaryFrame(pcm, 'pcm_24khz', 1, VOICE_FRAME_SERVER_AUDIO_OUT).buffer.slice(0));
  assert.deepEqual(enqueuedMeta[0], { responseId: 'resp-1', itemId: 'item-1' });

  // Turn 2 starts via audio_meta + binary frame WITHOUT any Turn 2 caption yet (must use audio_meta, not old caption!)
  sockets[0].receive(JSON.stringify({ type: 'audio_meta', responseId: 'resp-2', itemId: 'item-2' }));
  sockets[0].receive(packVoiceBinaryFrame(pcm, 'pcm_24khz', 2, VOICE_FRAME_SERVER_AUDIO_OUT).buffer.slice(0));
  assert.deepEqual(enqueuedMeta[1], { responseId: 'resp-2', itemId: 'item-2' });
  assert.equal(engine.getSnapshot().phase, 'speaking');
  assert.equal(engine.getSnapshot().outputRms, 0.66);

  // Late response_done for Turn 1 arrives AFTER Turn 2 started -> MUST be ignored without wiping Turn 2!
  sockets[0].receive(JSON.stringify({ type: 'response_done', callId: 'call-meta', responseId: 'resp-1', status: 'cancelled' }));
  await settle();
  assert.equal(engine.getSnapshot().phase, 'speaking');
  assert.equal(engine.getSnapshot().outputRms, 0.66);
  assert.equal(sockets[0].sent.length, 0, 'stale response_done must not emit playout_drained');

  // Late binary frame tagged with superseded resp-1 MUST be dropped
  sockets[0].receive(JSON.stringify({ type: 'audio_meta', responseId: 'resp-1', itemId: 'item-1' }));
  sockets[0].receive(packVoiceBinaryFrame(pcm, 'pcm_24khz', 3, VOICE_FRAME_SERVER_AUDIO_OUT).buffer.slice(0));
  assert.equal(enqueuedMeta.length, 2);

  // Matching response_done for Turn 2 finishes Turn 2 and sends playout_drained after 250ms buffered audio drains
  sockets[0].receive(JSON.stringify({ type: 'response_done', callId: 'call-meta', responseId: 'resp-2', status: 'completed' }));
  await settle();
  assert.equal(engine.getSnapshot().phase, 'listening');
  assert.equal(engine.getSnapshot().outputRms, 0);
  assert.equal(sockets[0].sent.length, 0, 'playout_drained waits for bufferedSeconds drain');

  await clock.advance(250);
  assert.equal(sockets[0].sent.length, 1);
  assert.deepEqual(JSON.parse(sockets[0].sent[0] as string), {
    type: 'control',
    action: 'playout_drained',
    responseId: 'resp-2',
  });
  engine.dispose();
});

test('[AC:realtime-agent-v2#AC-7] pagehide during start, hangup playback AudioContext disposal+rebuild, and fatal vs recoverable upstream errors', async () => {
  // 1) pagehide during start() before callId exists: bumps generation, disposes playback, resets UI, stops late mic & call
  let resolveMic!: (mic: FakeMic) => void;
  const startPlaybackEvents: string[] = [];
  const keepaliveDuringStart: Array<{ sessionId: string; callId: string }> = [];
  const startCallsDuringPagehide: string[] = [];

  const startingHarness = setup({
    createPlayback: () => ({
      warm() {
        startPlaybackEvents.push('warm');
      },
      enqueue() {},
      interrupt() {
        startPlaybackEvents.push('interrupt');
      },
      dispose() {
        startPlaybackEvents.push('dispose');
      },
    }),
    startMic: () => new Promise<FakeMic>((resolve) => {
      resolveMic = resolve;
    }),
    startCall: async (sessionId) => {
      startCallsDuringPagehide.push(sessionId);
      return { callId: 'late-call', sessionId, audioFormat: 'pcm_24khz', voiceLabel: 'Lydia' };
    },
    keepaliveHangup: (sessionId, callId) => {
      keepaliveDuringStart.push({ sessionId, callId });
    },
  });

  startingHarness.engine.noteSession('sess-starting');
  await startingHarness.engine.loadSettings(() => true);
  startingHarness.engine.start();
  assert.equal(startingHarness.engine.getSnapshot().starting, true);
  assert.equal(startingHarness.engine.getSnapshot().active, true);

  startingHarness.engine.handlePageHide();
  assert.deepEqual(startPlaybackEvents, ['warm', 'interrupt', 'dispose']);
  assert.equal(startingHarness.engine.getSnapshot().active, false);
  assert.equal(startingHarness.engine.getSnapshot().starting, false);
  assert.equal(startingHarness.engine.getSnapshot().phase, 'idle');
  assert.equal(keepaliveDuringStart.length, 0);

  // Late mic resolves after pagehide -> must immediately stop without starting a server call
  const lateMic = new FakeMic();
  resolveMic(lateMic);
  await settle();
  assert.equal(lateMic.stopped, true);
  assert.equal(startCallsDuringPagehide.length, 0);
  assert.equal(startingHarness.engine.getSnapshot().active, false);

  // Also cover pagehide while startCall() is in-flight (mic already live, callId not yet returned)
  let resolveStartCall!: (res: { callId: string; sessionId: string; audioFormat: 'pcm_24khz'; voiceLabel: string }) => void;
  const midStartHarness = setup({
    startCall: () => new Promise((resolve) => {
      resolveStartCall = resolve;
    }),
  });
  midStartHarness.engine.noteSession('sess-mid');
  await midStartHarness.engine.loadSettings(() => true);
  midStartHarness.engine.start();
  await settle();
  assert.equal(midStartHarness.mics.length, 1);
  assert.equal(midStartHarness.mics[0].stopped, false);

  midStartHarness.engine.handlePageHide();
  assert.equal(midStartHarness.mics[0].stopped, true);
  assert.equal(midStartHarness.playback.disposed, true);
  assert.equal(midStartHarness.engine.getSnapshot().active, false);

  resolveStartCall({ callId: 'call-orphan', sessionId: 'sess-mid', audioFormat: 'pcm_24khz', voiceLabel: 'Lydia' });
  await settle();
  assert.deepEqual(midStartHarness.stops, ['sess-mid:call-orphan']);

  // 2) Ordinary hangup() disposes playback AudioContext immediately (not deferred to unmount), and next start() rebuilds cleanly
  const playbackInstances: Array<{ warmed: number; interrupted: number; disposed: number; enqueued: number }> = [];
  const hangupHarness = setup({
    createPlayback: () => {
      const rec = { warmed: 0, interrupted: 0, disposed: 0, enqueued: 0 };
      playbackInstances.push(rec);
      return {
        warm() { rec.warmed += 1; },
        enqueue() { rec.enqueued += 1; },
        interrupt() { rec.interrupted += 1; },
        dispose() { rec.disposed += 1; },
      };
    },
  });
  await boot(hangupHarness);
  assert.equal(playbackInstances.length, 1);
  assert.equal(playbackInstances[0].warmed, 1);
  assert.equal(playbackInstances[0].disposed, 0);

  hangupHarness.engine.hangup();
  await settle();
  assert.equal(playbackInstances[0].interrupted, 1);
  assert.equal(playbackInstances[0].disposed, 1, 'ordinary hangup must dispose playback AudioContext immediately');

  // Next start() creates a fresh playback instance and plays audio normally
  hangupHarness.engine.start();
  await settle();
  assert.equal(playbackInstances.length, 2, 'next start must rebuild playback queue');
  assert.equal(playbackInstances[1].warmed, 1);
  assert.equal(playbackInstances[1].disposed, 0);
  hangupHarness.events[1]?.emit({ type: 'audio_delta', callId: 'call-1', responseId: 'r2', itemId: 'i2', delta: 'AAAA', audioFormat: 'pcm_24khz' });
  assert.equal(playbackInstances[1].enqueued, 1);
  hangupHarness.engine.dispose();

  // 3) Upstream recoverable vs fatal error: recoverable keeps mic/stream alive; fatal stops mic/stream/playback immediately
  const errHarness = setup();
  await boot(errHarness);
  errHarness.events[0]?.emit({ type: 'voice_state', callId: 'call-1', phase: 'listening' });
  errHarness.events[0]?.emit({ type: 'error', callId: 'call-1', message: 'Temporary rate limit', recoverable: true });
  await settle();
  assert.equal(errHarness.engine.getSnapshot().active, true, 'recoverable error must keep call active');
  assert.equal(errHarness.engine.getSnapshot().phase, 'listening');
  assert.equal(errHarness.engine.getSnapshot().errorDetail, 'Temporary rate limit');
  assert.equal(errHarness.mics[0]?.stopped, false, 'recoverable error must not stop mic');
  assert.equal(errHarness.events[0]?.closed, false);
  assert.equal(errHarness.playback.disposed, false);

  // Explicit recoverable: false terminates immediately even without voice_state: closed
  errHarness.events[0]?.emit({ type: 'error', callId: 'call-1', message: 'Upstream fatal failure', recoverable: false });
  await settle();
  assert.equal(errHarness.engine.getSnapshot().active, false);
  assert.equal(errHarness.engine.getSnapshot().phase, 'error');
  assert.equal(errHarness.engine.getSnapshot().errorCode, 'call');
  assert.equal(errHarness.engine.getSnapshot().errorDetail, 'Upstream fatal failure');
  assert.equal(errHarness.mics[0]?.stopped, true, 'fatal error must immediately stop mic');
  assert.equal(errHarness.events[0]?.closed, true, 'fatal error must immediately close transport');
  assert.equal(errHarness.playback.disposed, true, 'fatal error must dispose playback');

  // Connection-terminating error message without recoverable flag also terminates immediately
  const connErrHarness = setup();
  await boot(connErrHarness);
  connErrHarness.events[0]?.emit({ type: 'error', callId: 'call-1', message: 'Realtime voice WebSocket connection error' });
  await settle();
  assert.equal(connErrHarness.engine.getSnapshot().active, false);
  assert.equal(connErrHarness.engine.getSnapshot().phase, 'error');
  assert.equal(connErrHarness.mics[0]?.stopped, true);
  assert.equal(connErrHarness.events[0]?.closed, true);
  assert.equal(connErrHarness.playback.disposed, true);
});

test('[AC:realtime-agent-v2#AC-7] PlayPanel and LiteWorkspace sync voice context only after confirmed send/upload success with secret redaction', async () => {
  // Lightweight hook runner + loader for PlayPanel.tsx and LiteWorkspace.tsx exports
  let cursor = 0;
  const slots: unknown[] = [];
  const pendingEffects: Array<() => void> = [];
  const reactStub = {
    ...React,
    useRef<T>(current: T) {
      const idx = cursor++;
      if (!(idx in slots)) slots[idx] = { current };
      return slots[idx];
    },
    useState<T>(initial: T | (() => T)) {
      const idx = cursor++;
      if (!(idx in slots)) slots[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      const set = (next: T | ((prev: T) => T)) => {
        slots[idx] = typeof next === 'function' ? (next as (prev: T) => T)(slots[idx] as T) : next;
      };
      return [slots[idx], set];
    },
    useEffect(effect: () => void | (() => void), deps?: readonly unknown[]) {
      const idx = cursor++;
      const prev = slots[idx] as { deps?: readonly unknown[] } | undefined;
      const same = Boolean(prev?.deps && deps && prev.deps.length === deps.length && prev.deps.every((v, i) => Object.is(v, deps[i])));
      if (!same) {
        slots[idx] = { deps };
        pendingEffects.push(() => { effect(); });
      }
    },
  };
  const runHook = <T>(fn: () => T): T => {
    cursor = 0;
    const out = fn();
    while (pendingEffects.length > 0) pendingEffects.shift()?.();
    return out;
  };
  const resetHook = () => {
    cursor = 0;
    slots.length = 0;
    pendingEffects.length = 0;
  };

  const liteDraftMod = await import('../lib/lite-media-draft.ts');
  const loadIsolated = (file: string): Record<string, unknown> => {
    const mod = { exports: {} as Record<string, unknown> };
    const compiled = ts.transpileModule(readFileSync(file, 'utf8'), { fileName: file, compilerOptions: jsx }).outputText;
    const req = (id: string): unknown => {
      if (id === 'react') return reactStub;
      if (id === 'react-dom') return { createPortal: (node: unknown) => node };
      if (id === 'react/jsx-runtime' || id === 'react/jsx-dev-runtime') return nodeRequire(id);
      if (id === '@/lib/lite-media-draft') return liteDraftMod;
      if (id === '@/lib/i18n') return { useI18n: () => ({ t: (k: string) => k, locale: 'en' }) };
      return new Proxy({}, { get: (_target, prop) => (prop === '__esModule' ? true : () => null) });
    };
    new Function('require', 'module', 'exports', compiled)(req, mod, mod.exports);
    return mod.exports;
  };

  const playMod = loadIsolated(join(here, 'PlayPanel.tsx')) as {
    summarizePlayTextSend: (text: string, ids: readonly string[], labels: Record<string, string>, images?: number) => string;
    summarizePlayFiles: (files: readonly File[]) => string;
    summarizePlayUrl: (url: string) => string;
    runPlayFileUploadWithVoiceSync: (args: {
      files: readonly File[];
      sessionId: string | null;
      voice?: Pick<RealtimeVoiceController, 'active' | 'activeSessionId' | 'syncContext'> | null;
      upload: (files: File[]) => Promise<boolean | undefined>;
    }) => Promise<boolean>;
    usePlayVoiceSync: (input: {
      chat: {
        composerUnavailable: boolean;
        playInput: string;
        imageUrlInput: string;
        playStatus: { text: string; ok?: boolean; err?: boolean };
        sessionMessages: readonly unknown[];
        pendingAttachmentIds: readonly string[];
        attachmentLabels: Record<string, string>;
        pendingImageAssetIds: readonly string[];
        sendPlayMessage: () => Promise<void>;
        handleFileUpload: (files: FileList | File[]) => Promise<boolean | undefined>;
        handleUrlFetch: () => Promise<void>;
      };
      voiceRef: { current: Pick<RealtimeVoiceController, 'active' | 'activeSessionId' | 'syncContext'> | null };
      selectedSessionId: string | null;
      chatRunning: boolean;
      steerDisabled: boolean;
    }) => {
      sendPlayMessageWithVoice: () => void;
      uploadFilesWithVoice: (files: FileList | File[]) => void;
      fetchUrlWithVoice: () => void;
    };
  };

  // 1) PlayPanel file upload: canceled (false) and failed (false / reject) NEVER sync; success (true) syncs AFTER upload resolves
  const syncedPlay: string[] = [];
  const activePlayVoice = {
    active: true,
    activeSessionId: 'sess-play',
    syncContext: async (text: string) => { syncedPlay.push(text); },
  };
  const logFile = { name: 'server-api_key=leak123.log', type: 'text/plain' } as File;

  assert.equal(
    await playMod.runPlayFileUploadWithVoiceSync({
      files: [logFile],
      sessionId: 'sess-play',
      voice: activePlayVoice,
      upload: async () => false, // canceled or failed
    }),
    false,
  );
  assert.equal(syncedPlay.length, 0, 'canceled/failed upload must not sync voice context');

  assert.equal(
    await playMod.runPlayFileUploadWithVoiceSync({
      files: [logFile],
      sessionId: 'sess-play',
      voice: activePlayVoice,
      upload: async () => { throw new Error('network_reset'); },
    }),
    false,
  );
  assert.equal(syncedPlay.length, 0, 'throwing upload must not sync voice context');

  let releaseUpload!: (ok: boolean) => void;
  const uploadRun = playMod.runPlayFileUploadWithVoiceSync({
    files: [logFile],
    sessionId: 'sess-play',
    voice: activePlayVoice,
    upload: () => new Promise<boolean>((resolve) => { releaseUpload = resolve; }),
  });
  await settle();
  assert.equal(syncedPlay.length, 0, 'must not sync before upload completes');
  releaseUpload(true);
  assert.equal(await uploadRun, true);
  assert.equal(syncedPlay.length, 1);
  assert.ok(syncedPlay[0].startsWith('[chat-sync] '));
  assert.equal(syncedPlay[0].includes('leak123'), false);

  // 2) PlayPanel message send + URL fetch via usePlayVoiceSync: failure never syncs, success syncs redacted [chat-sync]
  resetHook();
  syncedPlay.length = 0;
  let playStatus: { text: string; ok?: boolean; err?: boolean } = { text: '' };
  let playMessages: unknown[] = [];
  let playAttachments: string[] = [];
  let releaseSend!: () => void;
  let sendShouldFail = true;
  const makePlayInput = () => ({
    chat: {
      composerUnavailable: false,
      playInput: 'Check OPENAI_API_KEY=sk-proj-playSecret999 and Bearer bearerTok888\n\n[file: prod.log]\n```\n2026-12-18 ERROR worker startup failed\npassword=dbPass777\napi_key=playKey666\ntoken=playTok555\n' + 'info: verbose log context line\n'.repeat(4) + 'RAW_PLAY_LOG_TAIL_SENTINEL\n```',
      imageUrlInput: 'https://user:urlPass555@files.example.test/a.png?token=urlSecret444',
      playStatus,
      sessionMessages: playMessages,
      pendingAttachmentIds: playAttachments,
      attachmentLabels: {},
      pendingImageAssetIds: [],
      sendPlayMessage: () => new Promise<void>((resolve) => {
        releaseSend = () => {
          playStatus = sendShouldFail ? { text: 'send failed', err: true } : { text: 'sent', ok: true, err: false };
          if (!sendShouldFail) playMessages = [...playMessages, { id: 'm1' }];
          resolve();
        };
      }),
      handleFileUpload: async () => false,
      handleUrlFetch: async () => {
        playStatus = sendShouldFail ? { text: 'upload canceled' } : { text: 'added', ok: true, err: false };
        if (!sendShouldFail) playAttachments = [...playAttachments, 'att-1'];
      },
    },
    voiceRef: { current: activePlayVoice },
    selectedSessionId: 'sess-play',
    chatRunning: false,
    steerDisabled: false,
  });

  let playHandlers = runHook(() => playMod.usePlayVoiceSync(makePlayInput()));
  playHandlers.sendPlayMessageWithVoice();
  assert.equal(syncedPlay.length, 0, 'must not sync before sendPlayMessage finishes');
  releaseSend();
  await settle();
  playHandlers = runHook(() => playMod.usePlayVoiceSync(makePlayInput()));
  assert.equal(syncedPlay.length, 0, 'failed sendPlayMessage must not sync voice context');

  // Canceled URL fetch must not sync
  playHandlers.fetchUrlWithVoice();
  await settle();
  playHandlers = runHook(() => playMod.usePlayVoiceSync(makePlayInput()));
  assert.equal(syncedPlay.length, 0, 'canceled URL fetch must not sync voice context');

  // Confirmed sendPlayMessage + URL fetch sync with redaction & [chat-sync] prefix
  sendShouldFail = false;
  playHandlers.sendPlayMessageWithVoice();
  assert.equal(syncedPlay.length, 0, 'still must wait for sendPlayMessage confirmation');
  releaseSend();
  await settle();
  playHandlers = runHook(() => playMod.usePlayVoiceSync(makePlayInput()));
  assert.equal(syncedPlay.length, 1);
  assert.ok(syncedPlay[0].startsWith('[chat-sync] '));
  assert.equal(syncedPlay[0].includes('sk-proj-playSecret999'), false);
  assert.equal(syncedPlay[0].includes('bearerTok888'), false);
  assert.equal(syncedPlay[0].includes('dbPass777'), false);
  assert.equal(syncedPlay[0].includes('playKey666'), false);
  assert.equal(syncedPlay[0].includes('playTok555'), false);
  assert.equal(syncedPlay[0].includes('RAW_PLAY_LOG_TAIL_SENTINEL'), false);
  assert.ok(syncedPlay[0].includes('prod.log'));
  assert.ok(syncedPlay[0].includes('password=[REDACTED]'));

  playHandlers.fetchUrlWithVoice();
  await settle();
  runHook(() => playMod.usePlayVoiceSync(makePlayInput()));
  assert.equal(syncedPlay.length, 2);
  assert.ok(syncedPlay[1].startsWith('[chat-sync] '));
  assert.equal(syncedPlay[1].includes('urlPass555'), false);
  assert.equal(syncedPlay[1].includes('urlSecret444'), false);

  // 3) LiteWorkspace useLiteVoiceSubmit: failed/canceled upload never syncs; confirmed send syncs redacted [chat-sync]
  const liteMod = loadIsolated(join(here, 'lite/LiteWorkspace.tsx')) as {
    useLiteVoiceSubmit: (
      workspace: {
        selectedSessionId: string | null;
        selectionKey: number;
        statusBanner: string | null;
        draftToken: unknown;
        isBusy: boolean;
        liveStream: { generation: number };
        messages: readonly unknown[];
        sendPrompt: (payload: { text: string; images: readonly { name: string }[] }) => Promise<void>;
      },
      voice: Pick<RealtimeVoiceController, 'active' | 'activeSessionId' | 'syncContext'>,
    ) => (payload: { text: string; images: readonly { name: string }[] }) => Promise<void>;
  };

  resetHook();
  const syncedLite: string[] = [];
  const liteVoice = {
    active: true,
    activeSessionId: 'sess-lite',
    syncContext: async (text: string) => { syncedLite.push(text); },
  };
  let liteBanner: string | null = null;
  let liteDraftToken: unknown = null;
  let liteMessages: Array<{ id: string }> = [];
  let liteGen = 1;
  let liteOutcome: 'fail' | 'cancel' | 'ok' = 'fail';
  let releaseLitePrompt!: () => void;

  const makeLiteWorkspace = () => ({
    selectedSessionId: 'sess-lite',
    selectionKey: 1,
    statusBanner: liteBanner,
    draftToken: liteDraftToken,
    isBusy: false,
    liveStream: { generation: liteGen },
    messages: liteMessages,
    sendPrompt: () => new Promise<void>((resolve) => {
      releaseLitePrompt = () => {
        if (liteOutcome === 'fail') {
          liteBanner = 'Image upload failed';
          liteDraftToken = { id: 1 };
        } else if (liteOutcome === 'cancel') {
          liteBanner = null;
          liteGen += 2;
        } else {
          liteBanner = null;
          liteMessages = [...liteMessages, { id: 'msg-persisted-1' }];
        }
        resolve();
      };
    }),
  });

  const sensitivePayload = {
    text: liteDraftMod.formatLiteSubmitWithTextFiles(
      'Check token=liteTokSecret123',
      [{
        id: 'tf-1',
        name: 'error.log',
        content: '2026-12-18 ERROR auth middleware failed\nBearer secretJwt99999\napi_key=sk-liteKey88888888\npassword=litePass777\n' + 'debug: verbose request dump line\n'.repeat(4) + 'RAW_LITE_LOG_BODY_SENTINEL',
        sizeBytes: 400,
        truncated: false,
      }],
    ),
    images: [{ name: 'shot.png' }],
  };

  let submitLite = runHook(() => liteMod.useLiteVoiceSubmit(makeLiteWorkspace(), liteVoice));

  // Case A: upload failure -> no voice sync
  const failRun = submitLite(sensitivePayload);
  assert.equal(syncedLite.length, 0, 'must not sync before sendPrompt resolves');
  releaseLitePrompt();
  await failRun;
  submitLite = runHook(() => liteMod.useLiteVoiceSubmit(makeLiteWorkspace(), liteVoice));
  assert.equal(syncedLite.length, 0, 'failed Lite upload/send must not sync voice context');

  // Case B: canceled before post -> no voice sync
  liteOutcome = 'cancel';
  liteBanner = null;
  const cancelRun = submitLite(sensitivePayload);
  releaseLitePrompt();
  await cancelRun;
  submitLite = runHook(() => liteMod.useLiteVoiceSubmit(makeLiteWorkspace(), liteVoice));
  assert.equal(syncedLite.length, 0, 'canceled Lite upload/send must not sync voice context');

  // Case C: confirmed success -> syncs sanitized [chat-sync] summary
  liteOutcome = 'ok';
  const okRun = submitLite(sensitivePayload);
  assert.equal(syncedLite.length, 0, 'must wait for sendPrompt confirmation');
  releaseLitePrompt();
  await okRun;
  runHook(() => liteMod.useLiteVoiceSubmit(makeLiteWorkspace(), liteVoice));
  assert.equal(syncedLite.length, 1);
  assert.ok(syncedLite[0].startsWith('[chat-sync] '));
  assert.ok(syncedLite[0].includes('error.log'));
  assert.ok(syncedLite[0].includes('shot.png'));
  assert.equal(syncedLite[0].includes('liteTokSecret123'), false);
  assert.equal(syncedLite[0].includes('secretJwt99999'), false);
  assert.equal(syncedLite[0].includes('sk-liteKey88888888'), false);
  assert.equal(syncedLite[0].includes('litePass777'), false);
  assert.equal(syncedLite[0].includes('RAW_LITE_LOG_BODY_SENTINEL'), false);
});
