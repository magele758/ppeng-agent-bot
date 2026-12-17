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
  bindRealtimeVoiceSettings,
  createRealtimeVoiceEngine,
  REALTIME_VOICE_SETTINGS_EVENT,
  type RealtimeVoiceController,
  type RealtimeVoiceDeps,
  type RealtimeVoiceSnapshot,
} from '../lib/use-realtime-voice.ts';
import type { RealtimeVoiceSettings } from '../lib/realtime-voice.ts';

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
    errorCode: '',
    active: false,
    starting: false,
    start() { /* fixture */ },
    toggleMute() { /* fixture */ },
    interrupt() { /* fixture */ },
    hangup() { /* fixture */ },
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

let barModuleCache: Record<string, unknown> | null = null;

function tsModule(): Record<string, React.ComponentType> {
  if (barModuleCache) return barModuleCache as Record<string, React.ComponentType>;
  const cache = new Map<string, Record<string, unknown>>();
  const load = (file: string): Record<string, unknown> => {
    const cached = cache.get(file);
    if (cached) return cached;
    const module = { exports: {} as Record<string, unknown> };
    cache.set(file, module.exports);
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
      return load(resolved);
    };
    new Function('require', 'module', 'exports', compiled)(requireFrom, module, module.exports);
    return module.exports;
  };
  barModuleCache = load(join(here, 'RealtimeVoiceBar.tsx'));
  return barModuleCache as Record<string, React.ComponentType>;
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
