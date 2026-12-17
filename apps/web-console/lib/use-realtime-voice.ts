import { useEffect, useRef, useSyncExternalStore } from 'react';
import { api } from './api.ts';
import {
  decodeAudioDeltaToFloat32,
  encodePcm16ToUlawBase64,
  int16ToBase64,
  RealtimePlaybackQueue,
  startRealtimeMicCapture,
  type RealtimeMicCaptureHandle,
} from './realtime-voice-audio.ts';
import {
  DEFAULT_REALTIME_VOICE_SETTINGS,
  fetchRealtimeVoiceSettings,
  realtimeVoiceEventsUrl,
  sendRealtimeVoiceAudio,
  sendRealtimeVoiceControl,
  startRealtimeVoiceCall,
  stopRealtimeVoiceCall,
  type RealtimeVoiceAudioFormat,
  type RealtimeVoiceCallPhase,
  type RealtimeVoiceSettings,
  type RealtimeVoiceSseEvent,
  type RealtimeVoiceStartCallResult,
} from './realtime-voice.ts';

/** Fired by the settings card after a successful save. */
export const REALTIME_VOICE_SETTINGS_EVENT = 'ppeng-realtime-voice-settings-updated';

const MAX_FRAME_BACKLOG = 2;
const DATA_SSE_NAMES = [
  'message',
  'voice_state',
  'audio_delta',
  'transcript_delta',
  'transcript_done',
  'speech_started',
  'speech_stopped',
  'tool_call',
  'response_done',
] as const;

export type VoiceErrorCode = '' | 'mic' | 'session' | 'call';

export interface RealtimeVoiceSnapshot {
  enabled: boolean;
  phase: RealtimeVoiceCallPhase | 'idle';
  voiceLabel: string;
  caption: string;
  toolName: string;
  muted: boolean;
  level: number;
  errorCode: VoiceErrorCode;
  active: boolean;
  starting: boolean;
}

export interface RealtimeVoiceController extends RealtimeVoiceSnapshot {
  start: () => void;
  toggleMute: () => void;
  interrupt: () => void;
  hangup: () => void;
}

export interface UseRealtimeVoiceOptions {
  sessionId?: string | null;
  sessionTitle?: string;
  onSessionCreated?: (sessionId: string) => void;
  onTranscriptPersisted?: (transcript: string) => void;
  deps?: Partial<RealtimeVoiceDeps>;
}

export interface RealtimeEventSource {
  addEventListener(type: string, listener: (event: { data?: string }) => void): void;
  close(): void;
}

interface PlaybackQueue {
  enqueue(samples: Float32Array, sampleRate?: number): void;
  interrupt(): void;
  dispose(): void;
}

type FrameSender = (frame: Int16Array) => Promise<void>;

export interface RealtimeVoiceDeps {
  fetchSettings: typeof fetchRealtimeVoiceSettings;
  startCall: typeof startRealtimeVoiceCall;
  eventsUrl: typeof realtimeVoiceEventsUrl;
  sendAudio: typeof sendRealtimeVoiceAudio;
  sendControl: typeof sendRealtimeVoiceControl;
  stopCall: typeof stopRealtimeVoiceCall;
  createSession: (title: string) => Promise<string>;
  openEvents: (url: string) => RealtimeEventSource;
  startMic: typeof startRealtimeMicCapture;
  createPlayback: () => PlaybackQueue;
  decode: typeof decodeAudioDeltaToFloat32;
  encode: (pcm: Int16Array, format: RealtimeVoiceAudioFormat) => string;
}

interface FrameJob {
  frame: Int16Array;
  sender: FrameSender;
}

interface CallTarget {
  sessionId: string;
  callId: string;
}

const IDLE_CONTROLLER: RealtimeVoiceController = {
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
  start() { /* no active engine */ },
  toggleMute() { /* no active engine */ },
  interrupt() { /* no active engine */ },
  hangup() { /* no active engine */ },
};

function pick<T>(value: T | undefined, fallback: T): T {
  return value === undefined ? fallback : value;
}

function encodeFrame(pcm: Int16Array, format: RealtimeVoiceAudioFormat): string {
  if (format === 'g711_ulaw_8khz') return encodePcm16ToUlawBase64(pcm);
  return int16ToBase64(pcm);
}

function openBrowserEvents(url: string): RealtimeEventSource {
  return new EventSource(url);
}

function sessionCreateInit(title: string): RequestInit {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'chat', title, autoRun: false }),
  };
}

function readSessionId(data: unknown): string {
  const session = (data as { session?: { id?: unknown } }).session;
  return typeof session?.id === 'string' ? session.id : '';
}

function sessionIdFrom(data: unknown): string {
  const id = readSessionId(data);
  if (!id) throw new Error('session');
  return id;
}

async function createChatSession(title: string): Promise<string> {
  return sessionIdFrom(await api('/api/sessions', sessionCreateInit(title)));
}

function defaultDeps(): RealtimeVoiceDeps {
  return {
    fetchSettings: fetchRealtimeVoiceSettings,
    startCall: startRealtimeVoiceCall,
    eventsUrl: realtimeVoiceEventsUrl,
    sendAudio: sendRealtimeVoiceAudio,
    sendControl: sendRealtimeVoiceControl,
    stopCall: stopRealtimeVoiceCall,
    createSession: createChatSession,
    openEvents: openBrowserEvents,
    startMic: startRealtimeMicCapture,
    createPlayback: () => new RealtimePlaybackQueue(),
    decode: decodeAudioDeltaToFloat32,
    encode: encodeFrame,
  };
}

function mergeDeps(partial?: Partial<RealtimeVoiceDeps>): RealtimeVoiceDeps {
  const base = defaultDeps();
  const src = partial ?? {};
  return {
    fetchSettings: pick(src.fetchSettings, base.fetchSettings),
    startCall: pick(src.startCall, base.startCall),
    eventsUrl: pick(src.eventsUrl, base.eventsUrl),
    sendAudio: pick(src.sendAudio, base.sendAudio),
    sendControl: pick(src.sendControl, base.sendControl),
    stopCall: pick(src.stopCall, base.stopCall),
    createSession: pick(src.createSession, base.createSession),
    openEvents: pick(src.openEvents, base.openEvents),
    startMic: pick(src.startMic, base.startMic),
    createPlayback: pick(src.createPlayback, base.createPlayback),
    decode: pick(src.decode, base.decode),
    encode: pick(src.encode, base.encode),
  };
}

function initialSnapshot(): RealtimeVoiceSnapshot {
  return {
    enabled: false,
    phase: 'idle',
    voiceLabel: DEFAULT_REALTIME_VOICE_SETTINGS.voiceLabel,
    caption: '',
    toolName: '',
    muted: false,
    level: 0,
    errorCode: '',
    active: false,
    starting: false,
  };
}

function connectingPatch(): Partial<RealtimeVoiceSnapshot> {
  return {
    starting: true,
    active: true,
    phase: 'connecting',
    errorCode: '',
    caption: '',
    toolName: '',
    level: 0,
  };
}

function clearedCallPatch(settings: RealtimeVoiceSettings): Partial<RealtimeVoiceSnapshot> {
  return {
    active: false,
    starting: false,
    phase: 'idle',
    muted: false,
    level: 0,
    toolName: '',
    caption: '',
    errorCode: '',
    enabled: settings.enabled,
    voiceLabel: settings.voiceLabel,
  };
}

function normalizeSessionId(value: string | null | undefined): string {
  return value?.trim() ?? '';
}

function sessionTitleOf(options: UseRealtimeVoiceOptions | undefined): string {
  return options?.sessionTitle?.trim() ?? '';
}

function shouldRetire(live: boolean, callSessionId: string, previous: string, next: string): boolean {
  if (!live) return false;
  if (previous === next) return false;
  if (callSessionId && next === callSessionId) return false;
  return true;
}

function phaseErrorCode(phase: RealtimeVoiceCallPhase): VoiceErrorCode {
  return phase === 'error' ? 'call' : '';
}

function toolNameFor(status: string, name: string): string {
  return status === 'running' ? name : '';
}

function toolPhaseFor(status: string): RealtimeVoiceCallPhase {
  return status === 'running' ? 'tool_running' : 'listening';
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : '';
}

function classifyError(err: unknown): VoiceErrorCode {
  if (errorText(err) === 'session') return 'session';
  return 'call';
}

function clampLevel(rms: number): number {
  if (!Number.isFinite(rms)) return 0;
  return Math.min(1, Math.max(0, rms));
}

function copySamples(samples: Int16Array): Int16Array {
  return new Int16Array(samples);
}

function eventText(event: { data?: string }): string {
  return typeof event.data === 'string' ? event.data : '';
}

function parseSsePayload(raw: string): RealtimeVoiceSseEvent | null {
  const text = raw.trim();
  if (!text || text === '[DONE]') return null;
  return parseSseJson(text);
}

function parseSseJson(text: string): RealtimeVoiceSseEvent | null {
  try {
    return eventFromJson(JSON.parse(text));
  } catch {
    return null;
  }
}

function eventFromJson(value: unknown): RealtimeVoiceSseEvent | null {
  if (!value || typeof value !== 'object') return null;
  const event = value as RealtimeVoiceSseEvent;
  if (typeof event.type !== 'string') return null;
  return event;
}

function handleSseErrorEvent(
  event: { data?: string },
  onData: (data: string) => void,
  onTransportError: () => void,
): void {
  const text = eventText(event);
  if (text) {
    onData(text);
    return;
  }
  onTransportError();
}

function bindSseName(source: RealtimeEventSource, name: string, onData: (data: string) => void): void {
  source.addEventListener(name, (event) => onData(eventText(event)));
}

function bindSse(
  source: RealtimeEventSource,
  onData: (data: string) => void,
  onTransportError: () => void,
): void {
  for (const name of DATA_SSE_NAMES) bindSseName(source, name, onData);
  source.addEventListener('error', (event) => handleSseErrorEvent(event, onData, onTransportError));
}

function trimBacklog(pending: Int16Array[]): void {
  const extra = pending.length - MAX_FRAME_BACKLOG;
  if (extra > 0) pending.splice(0, extra);
}

function frameJob(frame: Int16Array | undefined, sender: FrameSender | null): FrameJob | null {
  if (!frame) return null;
  if (!sender) return null;
  return { frame, sender };
}

async function sendFrameSafe(send: FrameSender, frame: Int16Array): Promise<void> {
  try {
    await send(frame);
  } catch {
    // One failed append must not stall the ordered frame clock.
  }
}

function stopIfPresent(deps: RealtimeVoiceDeps, sessionId: string, callId: string): Promise<void> {
  if (!sessionId || !callId) return Promise.resolve();
  return deps.stopCall(sessionId, callId).catch(() => undefined);
}

function startBody(settings: RealtimeVoiceSettings): { instructions?: string; voiceLabel?: string } {
  return {
    instructions: emptyToUndef(settings.instructions),
    voiceLabel: emptyToUndef(settings.voiceLabel),
  };
}

function emptyToUndef(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

async function ensureSession(current: string, create: () => Promise<string>): Promise<string> {
  if (current) return current;
  return create();
}

function remoteClosePatch(
  settings: RealtimeVoiceSettings,
  errorCode: VoiceErrorCode,
): Partial<RealtimeVoiceSnapshot> {
  return {
    ...clearedCallPatch(settings),
    phase: errorCode ? 'error' : 'closed',
    errorCode,
  };
}

function disabledPatch(settings: RealtimeVoiceSettings): Partial<RealtimeVoiceSnapshot> {
  return {
    enabled: false,
    voiceLabel: settings.voiceLabel,
    phase: 'idle',
    errorCode: '',
  };
}

function notifyListeners(listeners: Set<() => void>): void {
  for (const listener of [...listeners]) listener();
}

class AudioFramePump {
  private pending: Int16Array[] = [];
  private sender: FrameSender | null = null;
  private pumping = false;
  private wave = 0;

  setSender(sender: FrameSender): void {
    this.sender = sender;
  }

  push(frame: Int16Array): void {
    this.pending.push(frame);
    trimBacklog(this.pending);
    this.kick();
  }

  reset(): void {
    this.wave += 1;
    this.pending = [];
    this.sender = null;
    this.pumping = false;
  }

  private kick(): void {
    if (this.pumping) return;
    this.pumping = true;
    void this.drain(this.wave);
  }

  private takeFrame(): FrameJob | null {
    if (!this.sender) return null;
    return frameJob(this.pending.shift(), this.sender);
  }

  private releasePump(wave: number): void {
    if (wave !== this.wave) return;
    this.pumping = false;
  }

  private async drain(wave: number): Promise<void> {
    if (wave !== this.wave) return;
    const next = this.takeFrame();
    if (!next) {
      this.releasePump(wave);
      return;
    }
    await sendFrameSafe(next.sender, next.frame);
    await this.drain(wave);
  }
}

export class RealtimeVoiceEngine {
  private readonly deps: RealtimeVoiceDeps;
  private playback: PlaybackQueue;
  private readonly pump = new AudioFramePump();
  private readonly listeners = new Set<() => void>();
  private settings: RealtimeVoiceSettings = { ...DEFAULT_REALTIME_VOICE_SETTINGS };
  private snapshot: RealtimeVoiceSnapshot = initialSnapshot();
  private handlers: { current: UseRealtimeVoiceOptions } = { current: {} };
  private generation = 0;
  private disposed = false;
  private boundSessionId = '';
  private callSessionId = '';
  private callId = '';
  private audioFormat: RealtimeVoiceAudioFormat = 'pcm_24khz';
  private mic: RealtimeMicCaptureHandle | null = null;
  private events: RealtimeEventSource | null = null;

  private readonly sseHandlers: Record<string, (event: RealtimeVoiceSseEvent) => void> = {
    voice_state: (event) => this.onVoiceState(event),
    audio_delta: (event) => this.onAudioDelta(event),
    transcript_delta: (event) => this.onTranscriptDelta(event),
    transcript_done: (event) => this.onTranscriptDone(event),
    speech_started: () => this.onSpeechStarted(),
    speech_stopped: () => this.onSpeechStopped(),
    tool_call: (event) => this.onToolCall(event),
    response_done: () => this.onResponseDone(),
    error: () => this.onError(),
  };

  constructor(partial?: Partial<RealtimeVoiceDeps>) {
    this.deps = mergeDeps(partial);
    this.playback = this.deps.createPlayback();
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): RealtimeVoiceSnapshot => this.snapshot;

  bindHandlers(ref: { current: UseRealtimeVoiceOptions }): void {
    this.handlers = ref;
  }

  noteSession(next: string | null | undefined): void {
    if (this.disposed) return;
    const id = normalizeSessionId(next);
    const previous = this.boundSessionId;
    this.boundSessionId = id;
    if (shouldRetire(this.callIsLive(), this.callSessionId, previous, id)) this.hangup();
  }

  async loadSettings(alive: () => boolean): Promise<void> {
    try {
      const res = await this.deps.fetchSettings();
      this.applyIfAlive(alive, res.settings);
    } catch {
      // Keep the last settings when the endpoint is unreachable.
    }
  }

  start(): void {
    if (!this.canStart()) return;
    this.generation += 1;
    const token = this.generation;
    this.emit(connectingPatch());
    void this.openCall(token);
  }

  toggleMute(): void {
    const muted = !this.snapshot.muted;
    this.emit({ muted });
    this.mic?.setMuted(muted);
  }

  interrupt(): void {
    this.playback.interrupt();
    const target = this.currentTarget();
    if (!target) return;
    void this.deps.sendControl(target.sessionId, target.callId, { action: 'cancel' }).catch(() => undefined);
  }

  hangup(): void {
    this.finishCall(clearedCallPatch(this.settings));
  }

  mount(): void {
    if (!this.disposed) return;
    this.disposed = false;
    this.playback = this.deps.createPlayback();
  }

  unmount(): void {
    if (this.disposed) return;
    this.hangup();
    this.disposed = true;
    this.playback.dispose();
  }

  dispose(): void {
    this.unmount();
    this.listeners.clear();
  }

  private canStart(): boolean {
    if (this.disposed) return false;
    if (!this.settings.enabled) return false;
    if (this.snapshot.active) return false;
    return !this.snapshot.starting;
  }

  private callIsLive(): boolean {
    if (this.snapshot.active) return true;
    if (this.snapshot.starting) return true;
    return this.callSessionId !== '';
  }

  private applyIfAlive(alive: () => boolean, settings: RealtimeVoiceSettings): void {
    if (!alive()) return;
    this.applySettings(settings);
  }

  private applySettings(settings: RealtimeVoiceSettings): void {
    this.settings = settings;
    if (settings.enabled) {
      this.emit({ enabled: true, voiceLabel: settings.voiceLabel });
      return;
    }
    this.applyDisabled(settings);
  }

  private applyDisabled(settings: RealtimeVoiceSettings): void {
    if (this.callIsLive()) {
      this.hangup();
      return;
    }
    this.emit(disabledPatch(settings));
  }

  private async openCall(token: number): Promise<void> {
    try {
      await this.connect(token);
    } catch (err) {
      this.failCall(token, classifyError(err));
    }
  }

  private async connect(token: number): Promise<void> {
    const sessionId = await this.resolveSession(token);
    if (!sessionId) return;
    const started = await this.deps.startCall(sessionId, startBody(this.settings));
    if (!this.keepToken(token)) {
      await stopIfPresent(this.deps, sessionId, started.callId);
      return;
    }
    this.acceptCall(sessionId, started);
    await this.openMic(token);
  }

  private async resolveSession(token: number): Promise<string> {
    const created = !this.boundSessionId;
    const sessionId = await ensureSession(this.boundSessionId, () => this.requestSession());
    if (!this.keepToken(token)) return '';
    if (created) this.adoptCreatedSession(sessionId);
    return sessionId;
  }

  private adoptCreatedSession(sessionId: string): void {
    this.boundSessionId = sessionId;
    this.handlers.current.onSessionCreated?.(sessionId);
  }

  private requestSession(): Promise<string> {
    return this.deps.createSession(sessionTitleOf(this.handlers.current));
  }

  private acceptCall(sessionId: string, started: RealtimeVoiceStartCallResult): void {
    this.callSessionId = sessionId;
    this.callId = started.callId;
    this.audioFormat = started.audioFormat;
    this.pump.setSender((frame) => this.sendFrame(frame));
    this.emit({
      voiceLabel: started.voiceLabel || this.settings.voiceLabel,
      phase: 'connecting',
      active: true,
      starting: false,
    });
    this.openEvents(sessionId, started.callId);
  }

  private openEvents(sessionId: string, callId: string): void {
    const source = this.deps.openEvents(this.deps.eventsUrl(sessionId, callId));
    this.events = source;
    const token = this.generation;
    bindSse(
      source,
      (raw) => this.onSse(token, raw),
      () => this.onSseTransportError(token),
    );
  }

  private onSseTransportError(token: number): void {
    if (!this.keepToken(token)) return;
    this.failCall(token, 'call');
  }

  private async openMic(token: number): Promise<void> {
    try {
      const handle = await this.deps.startMic({
        onFrame: (pcm, rms) => this.onMicFrame(token, pcm, rms),
      });
      this.attachMic(token, handle);
    } catch {
      this.failCall(token, 'mic');
    }
  }

  private attachMic(token: number, handle: RealtimeMicCaptureHandle): void {
    if (!this.keepToken(token)) {
      handle.stop();
      return;
    }
    this.mic = handle;
    handle.setMuted(this.snapshot.muted);
  }

  private onMicFrame(token: number, pcm: Int16Array, rms: number): void {
    if (!this.keepToken(token)) return;
    this.emit({ level: clampLevel(rms) });
    this.pump.push(copySamples(pcm));
  }

  private async sendFrame(frame: Int16Array): Promise<void> {
    const target = this.currentTarget();
    if (!target) return;
    const audio = this.deps.encode(frame, this.audioFormat);
    if (!audio) return;
    await this.deps.sendAudio(target.sessionId, target.callId, audio);
  }

  private onSse(token: number, raw: string): void {
    if (!this.keepToken(token)) return;
    const event = parseSsePayload(raw);
    if (!event) return;
    this.dispatch(event);
  }

  private dispatch(event: RealtimeVoiceSseEvent): void {
    const handler = this.sseHandlers[event.type];
    if (!handler) return;
    handler(event);
  }

  private onVoiceState(event: RealtimeVoiceSseEvent): void {
    const state = event as Extract<RealtimeVoiceSseEvent, { type: 'voice_state' }>;
    if (state.phase === 'closed') {
      this.closeFromRemote();
      return;
    }
    this.showPhase(state.phase);
  }

  private closeFromRemote(): void {
    const patch = remoteClosePatch(this.settings, this.snapshot.errorCode);
    this.generation += 1;
    this.teardownLocal();
    this.emit(patch);
  }

  private onAudioDelta(event: RealtimeVoiceSseEvent): void {
    const audio = event as Extract<RealtimeVoiceSseEvent, { type: 'audio_delta' }>;
    const decoded = this.deps.decode(audio.delta, audio.audioFormat);
    this.playback.enqueue(decoded.samples, decoded.sampleRate);
    this.markSpeaking();
  }

  private markSpeaking(): void {
    this.emit({ phase: 'speaking', errorCode: '' });
  }

  private onTranscriptDelta(event: RealtimeVoiceSseEvent): void {
    const delta = event as Extract<RealtimeVoiceSseEvent, { type: 'transcript_delta' }>;
    this.emit({ caption: `${this.snapshot.caption}${delta.delta}` });
  }

  private onTranscriptDone(event: RealtimeVoiceSseEvent): void {
    const done = event as Extract<RealtimeVoiceSseEvent, { type: 'transcript_done' }>;
    this.emit({ caption: done.transcript });
    this.notifyPersisted(done.persisted === true, done.transcript);
  }

  private notifyPersisted(persisted: boolean, transcript: string): void {
    if (!persisted) return;
    this.handlers.current.onTranscriptPersisted?.(transcript);
  }

  private onSpeechStarted(): void {
    this.playback.interrupt();
    this.showPhase('listening');
  }

  private onSpeechStopped(): void {
    this.showPhase('listening');
  }

  private onToolCall(event: RealtimeVoiceSseEvent): void {
    const tool = event as Extract<RealtimeVoiceSseEvent, { type: 'tool_call' }>;
    this.emit({ phase: toolPhaseFor(tool.status), toolName: toolNameFor(tool.status, tool.name) });
  }

  private onResponseDone(): void {
    this.emit({ toolName: '', phase: 'listening', errorCode: '' });
  }

  private onError(): void {
    this.showPhase('error');
  }

  private showPhase(phase: RealtimeVoiceCallPhase): void {
    if (phase === 'speaking') {
      this.emit({ phase, caption: '', toolName: '', errorCode: '' });
      return;
    }
    this.emit({ phase, errorCode: phaseErrorCode(phase) });
  }

  private keepToken(token: number): boolean {
    return token === this.generation && !this.disposed;
  }

  private currentTarget(): CallTarget | null {
    if (!this.callSessionId || !this.callId) return null;
    return { sessionId: this.callSessionId, callId: this.callId };
  }

  private failCall(token: number, code: VoiceErrorCode): void {
    if (token !== this.generation) return;
    this.finishCall({ ...clearedCallPatch(this.settings), phase: 'error', errorCode: code });
  }

  private finishCall(patch: Partial<RealtimeVoiceSnapshot>): void {
    const sessionId = this.callSessionId;
    const callId = this.callId;
    this.generation += 1;
    this.teardownLocal();
    this.emit(patch);
    void stopIfPresent(this.deps, sessionId, callId);
  }

  private teardownLocal(): void {
    const mic = this.mic;
    const events = this.events;
    this.mic = null;
    this.events = null;
    this.callId = '';
    this.callSessionId = '';
    mic?.stop();
    events?.close();
    this.playback.interrupt();
    this.pump.reset();
  }

  private emit(patch: Partial<RealtimeVoiceSnapshot>): void {
    if (this.disposed) return;
    this.snapshot = { ...this.snapshot, ...patch };
    notifyListeners(this.listeners);
  }
}

export function createRealtimeVoiceEngine(deps?: Partial<RealtimeVoiceDeps>): RealtimeVoiceEngine {
  return new RealtimeVoiceEngine(deps);
}

export function bindRealtimeVoiceSettings(engine: RealtimeVoiceEngine, target: EventTarget = window): () => void {
  let alive = true;
  const onUpdate = () => {
    void engine.loadSettings(() => alive);
  };
  target.addEventListener(REALTIME_VOICE_SETTINGS_EVENT, onUpdate);
  return () => {
    alive = false;
    target.removeEventListener(REALTIME_VOICE_SETTINGS_EVENT, onUpdate);
  };
}

function useVoiceEngine(deps: Partial<RealtimeVoiceDeps> | undefined): RealtimeVoiceEngine {
  const ref = useRef<RealtimeVoiceEngine | null>(null);
  if (!ref.current) ref.current = new RealtimeVoiceEngine(deps);
  return ref.current;
}

function releaseVoiceSession(unwatch: () => void, engine: RealtimeVoiceEngine): void {
  unwatch();
  engine.unmount();
}

function bindVoiceSession(
  engine: RealtimeVoiceEngine,
  optionsRef: { current: UseRealtimeVoiceOptions },
): () => void {
  let alive = true;
  engine.mount();
  engine.bindHandlers(optionsRef);
  void engine.loadSettings(() => alive);
  const unwatch = bindRealtimeVoiceSettings(engine);
  return () => {
    alive = false;
    releaseVoiceSession(unwatch, engine);
  };
}

function useVoiceEffects(
  engine: RealtimeVoiceEngine,
  optionsRef: { current: UseRealtimeVoiceOptions },
  sessionId: string | null | undefined,
): void {
  useEffect(() => bindVoiceSession(engine, optionsRef), [engine]);
  useEffect(() => {
    engine.noteSession(sessionId);
  }, [engine, sessionId]);
}

function toController(engine: RealtimeVoiceEngine, snapshot: RealtimeVoiceSnapshot): RealtimeVoiceController {
  return {
    ...snapshot,
    start: () => {
      void engine.start();
    },
    toggleMute: () => engine.toggleMute(),
    interrupt: () => engine.interrupt(),
    hangup: () => engine.hangup(),
  };
}

export function useRealtimeVoice(options: UseRealtimeVoiceOptions): RealtimeVoiceController {
  const engine = useVoiceEngine(options.deps);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  useVoiceEffects(engine, optionsRef, options.sessionId);
  const snapshot = useSyncExternalStore(engine.subscribe, engine.getSnapshot, engine.getSnapshot);
  return toController(engine, snapshot);
}

export { IDLE_CONTROLLER };
