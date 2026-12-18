import { useEffect, useRef, useSyncExternalStore } from 'react';
import { api } from './api.ts';
import {
  decodeAudioDeltaToFloat32,
  encodePcm16ToUlawBase64,
  int16ToBase64,
  RealtimePlaybackQueue,
  startRealtimeMicCapture,
  type PlaybackChunkMeta,
  type RealtimeMicCaptureHandle,
} from './realtime-voice-audio.ts';
import {
  createRealtimeVoiceTransport,
  type RealtimeVoiceBinaryAudioChunk,
  type RealtimeVoiceSocketLike,
  type RealtimeVoiceTransport,
  type RealtimeVoiceTransportDeps,
  type RealtimeVoiceTransportMode,
  type RealtimeVoiceTransportState,
} from './realtime-voice-transport.ts';
import {
  DEFAULT_REALTIME_VOICE_SETTINGS,
  fetchRealtimeVoiceSettings,
  realtimeVoiceEventsUrl,
  requestRealtimeVoiceWsTicket,
  sendRealtimeVoiceAudio,
  sendRealtimeVoiceControl,
  startRealtimeVoiceCall,
  stopRealtimeVoiceCall,
  type RealtimeVoiceAudioFormat,
  type RealtimeVoiceCallPhase,
  type RealtimeVoiceControlBody,
  type RealtimeVoiceSettings,
  type RealtimeVoiceSseEvent,
  type RealtimeVoiceStartCallResult,
} from './realtime-voice.ts';

/** Fired by the settings card after a successful save. */
export const REALTIME_VOICE_SETTINGS_EVENT = 'ppeng-realtime-voice-settings-updated';

/** Fired when voice goal updates or approvals should refresh the BotGoals panel. */
export const BOT_GOALS_CHANGED_EVENT = 'ppeng-bot-goals-changed';

const DEFAULT_AGENT_ID = 'general';
const DEFAULT_RECONNECT_GRACE_MS = 8000;
const MAX_LIVE_TURNS = 16;
const MAX_SUPERSEDED_RESPONSES = 32;

export type VoiceErrorCode = '' | 'mic' | 'session' | 'call';

export interface RealtimeVoiceLiveTurn {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  pending?: boolean;
  interrupted?: boolean;
  source?: string;
}

export interface RealtimeVoiceToolChip {
  id: string;
  name: string;
  status: 'running' | 'pending' | 'done' | 'error';
  summary?: string;
  approvalId?: string;
}

export interface RealtimeVoiceSnapshot {
  enabled: boolean;
  phase: RealtimeVoiceCallPhase | 'idle';
  voiceLabel: string;
  caption: string;
  toolName: string;
  muted: boolean;
  level: number;
  outputRms: number;
  errorCode: VoiceErrorCode;
  errorDetail: string | null;
  active: boolean;
  starting: boolean;
  transportMode: RealtimeVoiceTransportMode;
  reconnecting: boolean;
  droppedFrames: number;
  liveTurns: RealtimeVoiceLiveTurn[];
  activeTools: RealtimeVoiceToolChip[];
  activeSessionId: string | null;
}

export interface RealtimeVoiceController extends RealtimeVoiceSnapshot {
  start: () => void;
  toggleMute: () => void;
  interrupt: () => void;
  hangup: () => void;
  retry: () => void;
  syncContext: (text: string) => Promise<void>;
}

export type UseRealtimeVoiceResult = RealtimeVoiceController;

export interface UseRealtimeVoiceOptions {
  sessionId?: string | null;
  sessionTitle?: string;
  defaultAgentId?: string;
  hangupOnSessionChange?: boolean;
  onSessionCreated?: (sessionId: string) => void;
  onTranscriptPersisted?: (transcript: string) => void;
  deps?: Partial<RealtimeVoiceDeps>;
}

export interface RealtimeEventSource {
  addEventListener(type: string, listener: (event: { data?: string }) => void): void;
  close(): void;
}

export interface PlaybackQueue {
  readonly bufferedSeconds?: number;
  warm?(): void;
  enqueue(samples: Float32Array, sampleRate?: number, meta?: PlaybackChunkMeta): void;
  interrupt(): void;
  dispose(): void;
  getPlayedMs?(): number;
  getActiveResponseId?(): string;
  getActiveItemId?(): string;
}

export interface RealtimeVoiceDeps {
  fetchSettings: typeof fetchRealtimeVoiceSettings;
  startCall: typeof startRealtimeVoiceCall;
  eventsUrl: typeof realtimeVoiceEventsUrl;
  sendAudio: typeof sendRealtimeVoiceAudio;
  sendControl: typeof sendRealtimeVoiceControl;
  stopCall: typeof stopRealtimeVoiceCall;
  createSession: (title: string, agentId?: string) => Promise<string>;
  openEvents: (url: string) => RealtimeEventSource;
  startMic: typeof startRealtimeMicCapture;
  createPlayback: (options?: { onOutputRms?: (rms: number) => void }) => PlaybackQueue;
  decode: typeof decodeAudioDeltaToFloat32;
  encode: (pcm: Int16Array, format: RealtimeVoiceAudioFormat) => string;
  requestWsTicket?: typeof requestRealtimeVoiceWsTicket;
  createWebSocket?: (url: string) => RealtimeVoiceSocketLike;
  createTransport?: typeof createRealtimeVoiceTransport;
  reconnectGraceMs?: number;
  wsConnectTimeoutMs?: number;
  httpAudioTimeoutMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  keepaliveHangup?: (sessionId: string, callId: string) => void;
  dispatchWindowEvent?: (name: string) => void;
}

interface CallTarget {
  sessionId: string;
  callId: string;
}

interface PlaybackProgress {
  itemId: string;
  responseId: string;
  playedMs: number;
}

const IDLE_CONTROLLER: RealtimeVoiceController = {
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
  start() { /* no active engine */ },
  toggleMute() { /* no active engine */ },
  interrupt() { /* no active engine */ },
  hangup() { /* no active engine */ },
  retry() { /* no active engine */ },
  syncContext() { return Promise.resolve(); },
};

const FATAL_ERROR_CODES = new Set([
  'connection_closed',
  'connection_lost',
  'connection_failed',
  'session_closed',
  'call_closed',
  'transport_closed',
  'upstream_closed',
  'fatal',
]);

const FATAL_ERROR_MESSAGE_PATTERNS: readonly RegExp[] = [
  /\bconnection\s+(?:closed|lost|terminated|error|failed|refused|reset)\b/i,
  /\bwebsocket\s+(?:connection\s+(?:error|closed)|closed|error|send\s+failed)\b/i,
  /\breconnect\s+grace\s+window\s+expired\b/i,
  /\bcall\s+(?:closed|ended|terminated)\b/i,
  /\bupstream\s+(?:closed|disconnected|terminated)\b/i,
  /\bsession\s+closed\b/i,
  /\bcontext\s+could\s+not\s+be\s+compiled\b/i,
  /\bupstream\s+message\s+could\s+not\s+be\s+processed\b/i,
  /\bslot\s+exhausted\b/i,
];

function defaultSetTimer(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
  return globalThis.setTimeout(fn, ms);
}

function defaultClearTimer(handle: ReturnType<typeof setTimeout>): void {
  globalThis.clearTimeout(handle);
}

function stringOrEmpty(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function remainingPlayoutMs(bufferedSeconds: number | undefined): number {
  if (typeof bufferedSeconds !== 'number' || !Number.isFinite(bufferedSeconds)) return 0;
  return bufferedSeconds > 0 ? Math.ceil(bufferedSeconds * 1000) : 0;
}

function hasFatalErrorCode(code: string | undefined): boolean {
  const normalized = code?.trim().toLowerCase() ?? '';
  return normalized !== '' && FATAL_ERROR_CODES.has(normalized);
}

function hasFatalErrorMessage(message: string | undefined): boolean {
  const text = message?.trim() ?? '';
  if (!text) return false;
  if (FATAL_ERROR_CODES.has(text.toLowerCase())) return true;
  return FATAL_ERROR_MESSAGE_PATTERNS.some((pattern) => pattern.test(text));
}

function isExplicitFatalError(err: Extract<RealtimeVoiceSseEvent, { type: 'error' }>): boolean {
  return err.recoverable === false || err.fatal === true;
}

function isFatalUpstreamError(err: Extract<RealtimeVoiceSseEvent, { type: 'error' }>): boolean {
  if (err.recoverable === true) return false;
  if (isExplicitFatalError(err)) return true;
  return hasFatalErrorCode(err.code) || hasFatalErrorMessage(err.message);
}

function pick<T>(value: T | undefined, fallback: T): T {
  return value === undefined ? fallback : value;
}

function encodeFrame(pcm: Int16Array, format: RealtimeVoiceAudioFormat): string {
  if (format === 'g711_ulaw_8khz') return encodePcm16ToUlawBase64(pcm);
  return int16ToBase64(pcm);
}

function base64ToInt16(b64: string): Int16Array {
  const binary = atob(b64.trim());
  const sampleCount = Math.floor(binary.length / 2);
  const bytes = new Uint8Array(sampleCount * 2);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = binary.charCodeAt(i);
  const view = new DataView(bytes.buffer);
  const out = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) out[i] = view.getInt16(i * 2, true);
  return out;
}

function decodeSamplesForCustomEncode(b64: string, format: RealtimeVoiceAudioFormat): Int16Array {
  if (format === 'pcm_24khz') return base64ToInt16(b64);
  const decoded = decodeAudioDeltaToFloat32(b64, format).samples;
  const out = new Int16Array(decoded.length);
  for (let i = 0; i < decoded.length; i += 1) {
    out[i] = Math.max(-32768, Math.min(32767, Math.round(decoded[i] * 32768)));
  }
  return out;
}

function buildHttpAudioSender(
  sendAudio: typeof sendRealtimeVoiceAudio,
  audioFormat: RealtimeVoiceAudioFormat,
  customEncode: ((pcm: Int16Array, format: RealtimeVoiceAudioFormat) => string) | undefined,
): typeof sendRealtimeVoiceAudio {
  if (!customEncode) return sendAudio;
  return (sessionId, callId, base64, opts) => {
    const encoded = customEncode(decodeSamplesForCustomEncode(base64, audioFormat), audioFormat);
    if (!encoded) return Promise.resolve();
    return sendAudio(sessionId, callId, encoded, opts);
  };
}

function openBrowserEvents(url: string): RealtimeEventSource {
  return new EventSource(url);
}

function resolveAgentId(agentId?: string): string {
  const trimmed = agentId?.trim() ?? '';
  return trimmed || DEFAULT_AGENT_ID;
}

function sessionCreateInit(title: string, agentId?: string): RequestInit {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'chat', agentId: resolveAgentId(agentId), title, autoRun: false }),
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

async function createChatSession(title: string, agentId?: string): Promise<string> {
  return sessionIdFrom(await api('/api/sessions', sessionCreateInit(title, agentId)));
}

function defaultKeepaliveHangup(sessionId: string, callId: string): void {
  if (typeof fetch !== 'function') return;
  const url = `/api/sessions/${encodeURIComponent(sessionId)}/realtime-voice/${encodeURIComponent(callId)}`;
  void fetch(url, { method: 'DELETE', keepalive: true }).catch(() => undefined);
}

function defaultDispatchWindowEvent(name: string): void {
  if (typeof window === 'undefined' || typeof CustomEvent !== 'function') return;
  window.dispatchEvent(new CustomEvent(name));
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
    createPlayback: (options) => new RealtimePlaybackQueue({ onOutputRms: options?.onOutputRms }),
    decode: decodeAudioDeltaToFloat32,
    encode: encodeFrame,
    requestWsTicket: requestRealtimeVoiceWsTicket,
    createTransport: createRealtimeVoiceTransport,
    keepaliveHangup: defaultKeepaliveHangup,
    dispatchWindowEvent: defaultDispatchWindowEvent,
  };
}

function mergeCoreDeps(src: Partial<RealtimeVoiceDeps>, base: RealtimeVoiceDeps): RealtimeVoiceDeps {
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

function mergeDeps(partial?: Partial<RealtimeVoiceDeps>): RealtimeVoiceDeps {
  const base = defaultDeps();
  const src = partial ?? {};
  return {
    ...mergeCoreDeps(src, base),
    requestWsTicket: pick(src.requestWsTicket, base.requestWsTicket),
    createWebSocket: src.createWebSocket,
    createTransport: pick(src.createTransport, base.createTransport),
    reconnectGraceMs: src.reconnectGraceMs,
    wsConnectTimeoutMs: src.wsConnectTimeoutMs,
    httpAudioTimeoutMs: src.httpAudioTimeoutMs,
    initialBackoffMs: src.initialBackoffMs,
    maxBackoffMs: src.maxBackoffMs,
    now: src.now,
    setTimer: src.setTimer,
    clearTimer: src.clearTimer,
    keepaliveHangup: pick(src.keepaliveHangup, base.keepaliveHangup),
    dispatchWindowEvent: pick(src.dispatchWindowEvent, base.dispatchWindowEvent),
  };
}

function hasCustomWsOrTransport(partial?: Partial<RealtimeVoiceDeps>): boolean {
  if (!partial) return false;
  if (partial.requestWsTicket !== undefined) return true;
  if (partial.createWebSocket !== undefined) return true;
  return partial.createTransport !== undefined;
}

function isLegacySseOnlyMock(partial?: Partial<RealtimeVoiceDeps>): boolean {
  if (!partial || partial.openEvents === undefined) return false;
  return !hasCustomWsOrTransport(partial);
}

function shouldPreferWs(settings: RealtimeVoiceSettings, legacySseOnly: boolean): boolean {
  if (settings.enableWsTransport === false) return false;
  if (settings.enableWsTransport === true) return true;
  return !legacySseOnly;
}

function resolveReconnectGraceMs(explicit: number | undefined, legacySseOnly: boolean): number {
  if (explicit !== undefined) return explicit;
  return legacySseOnly ? 0 : DEFAULT_RECONNECT_GRACE_MS;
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
  };
}

function connectingPatch(preferWs: boolean): Partial<RealtimeVoiceSnapshot> {
  return {
    starting: true,
    active: true,
    phase: 'connecting',
    errorCode: '',
    errorDetail: null,
    caption: '',
    toolName: '',
    level: 0,
    outputRms: 0,
    transportMode: preferWs ? 'ws' : 'http_sse',
    reconnecting: false,
    droppedFrames: 0,
    liveTurns: [],
    activeTools: [],
    activeSessionId: null,
  };
}

function clearedCallPatch(settings: RealtimeVoiceSettings): Partial<RealtimeVoiceSnapshot> {
  return {
    active: false,
    starting: false,
    phase: 'idle',
    muted: false,
    level: 0,
    outputRms: 0,
    toolName: '',
    caption: '',
    errorCode: '',
    errorDetail: null,
    reconnecting: false,
    droppedFrames: 0,
    liveTurns: [],
    activeTools: [],
    activeSessionId: null,
    enabled: settings.enabled,
    voiceLabel: settings.voiceLabel,
  };
}

function acceptedCallPatch(
  sessionId: string,
  started: RealtimeVoiceStartCallResult,
  settings: RealtimeVoiceSettings,
): Partial<RealtimeVoiceSnapshot> {
  return {
    voiceLabel: started.voiceLabel || settings.voiceLabel,
    phase: 'connecting',
    active: true,
    starting: false,
    activeSessionId: sessionId,
  };
}

function normalizeSessionId(value: string | null | undefined): string {
  return value?.trim() ?? '';
}

function sessionTitleOf(options: UseRealtimeVoiceOptions | undefined): string {
  return options?.sessionTitle?.trim() ?? '';
}

function defaultAgentIdOf(options: UseRealtimeVoiceOptions | undefined): string {
  return resolveAgentId(options?.defaultAgentId);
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

function readMessageProp(err: unknown): string {
  if (!err || typeof err !== 'object') return '';
  const msg = (err as { message?: unknown }).message;
  return typeof msg === 'string' ? msg : '';
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return readMessageProp(err);
}

function nonEmptyOrNull(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed ? trimmed : null;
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

function stopIfPresent(deps: RealtimeVoiceDeps, sessionId: string, callId: string): Promise<void> {
  if (!sessionId || !callId) return Promise.resolve();
  return deps.stopCall(sessionId, callId).catch(() => undefined);
}

function emptyToUndef(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function startBody(settings: RealtimeVoiceSettings): { instructions?: string; voiceLabel?: string } {
  return {
    instructions: emptyToUndef(settings.instructions),
    voiceLabel: emptyToUndef(settings.voiceLabel),
  };
}

async function ensureSession(current: string, create: () => Promise<string>): Promise<string> {
  if (current) return current;
  return create();
}

function remoteClosePatch(
  settings: RealtimeVoiceSettings,
  errorCode: VoiceErrorCode,
  errorDetail: string | null,
): Partial<RealtimeVoiceSnapshot> {
  return {
    ...clearedCallPatch(settings),
    phase: errorCode ? 'error' : 'closed',
    errorCode,
    errorDetail: errorCode ? errorDetail : null,
  };
}

function disabledPatch(settings: RealtimeVoiceSettings): Partial<RealtimeVoiceSnapshot> {
  return {
    enabled: false,
    voiceLabel: settings.voiceLabel,
    phase: 'idle',
    errorCode: '',
    errorDetail: null,
  };
}

function notifyListeners(listeners: Set<() => void>): void {
  for (const listener of [...listeners]) listener();
}

function playbackMeta(responseId: string, itemId: string): PlaybackChunkMeta | undefined {
  if (!responseId && !itemId) return undefined;
  return { responseId: responseId || undefined, itemId: itemId || undefined };
}

function buildTruncateControl(progress: PlaybackProgress): RealtimeVoiceControlBody {
  return {
    action: 'truncate',
    itemId: progress.itemId,
    responseId: progress.responseId || undefined,
    audioEndMs: Math.max(0, Math.round(progress.playedMs)),
  };
}

function trimLiveTurns(turns: RealtimeVoiceLiveTurn[]): RealtimeVoiceLiveTurn[] {
  if (turns.length <= MAX_LIVE_TURNS) return turns;
  return turns.slice(turns.length - MAX_LIVE_TURNS);
}

function findTurnIndex(turns: readonly RealtimeVoiceLiveTurn[], id: string, role: 'user' | 'assistant'): number {
  return turns.findIndex((turn) => turn.id === id && turn.role === role);
}

function upsertLiveTurn(
  turns: readonly RealtimeVoiceLiveTurn[],
  nextTurn: RealtimeVoiceLiveTurn,
): RealtimeVoiceLiveTurn[] {
  const index = findTurnIndex(turns, nextTurn.id, nextTurn.role);
  if (index < 0) return trimLiveTurns([...turns, nextTurn]);
  const copy = [...turns];
  copy[index] = nextTurn;
  return copy;
}

function turnIdFor(itemId: string, responseId: string, fallback: string): string {
  if (itemId) return itemId;
  if (responseId) return responseId;
  return fallback;
}

function appendAssistantTurnDelta(
  turns: readonly RealtimeVoiceLiveTurn[],
  id: string,
  delta: string,
): RealtimeVoiceLiveTurn[] {
  const index = findTurnIndex(turns, id, 'assistant');
  if (index < 0) {
    return trimLiveTurns([...turns, { id, role: 'assistant', text: delta, pending: true }]);
  }
  const existing = turns[index];
  const copy = [...turns];
  copy[index] = { ...existing, text: `${existing.text}${delta}`, pending: true };
  return copy;
}

function matchesTurnId(turnId: string, itemId: string, responseId: string): boolean {
  if (itemId && turnId === itemId) return true;
  return Boolean(responseId && turnId === responseId);
}

function shouldMarkTurnInterrupted(turn: RealtimeVoiceLiveTurn, itemId: string, responseId: string): boolean {
  if (turn.role !== 'assistant') return false;
  if (turn.pending) return true;
  return matchesTurnId(turn.id, itemId, responseId);
}

function markAssistantTurnInterrupted(
  turns: readonly RealtimeVoiceLiveTurn[],
  itemId: string,
  responseId: string,
): RealtimeVoiceLiveTurn[] {
  return turns.map((turn) => (
    shouldMarkTurnInterrupted(turn, itemId, responseId)
      ? { ...turn, pending: false, interrupted: true }
      : turn
  ));
}

function isToolBusy(tool: RealtimeVoiceToolChip): boolean {
  return tool.status === 'running' || tool.status === 'pending';
}

function findBusyToolName(tools: readonly RealtimeVoiceToolChip[]): string {
  const busy = tools.find(isToolBusy);
  return busy ? busy.name : '';
}

function upsertToolChip(
  tools: readonly RealtimeVoiceToolChip[],
  chip: RealtimeVoiceToolChip,
): RealtimeVoiceToolChip[] {
  const index = tools.findIndex((item) => item.id === chip.id);
  if (index < 0) return [...tools, chip];
  const copy = [...tools];
  copy[index] = chip;
  return copy;
}

function approvalMatchesChip(chip: RealtimeVoiceToolChip, approvalId: string, toolName: string): boolean {
  if (chip.approvalId === approvalId) return true;
  return chip.status === 'running' && chip.name === toolName;
}

function upsertApprovalChip(
  tools: readonly RealtimeVoiceToolChip[],
  event: Extract<RealtimeVoiceSseEvent, { type: 'approval_required' }>,
): RealtimeVoiceToolChip[] {
  const index = tools.findIndex((chip) => approvalMatchesChip(chip, event.approvalId, event.toolName));
  const id = index >= 0 ? tools[index].id : `approval:${event.approvalId}`;
  return upsertToolChip(tools, {
    id,
    name: event.toolName,
    status: 'pending',
    summary: event.summary,
    approvalId: event.approvalId,
  });
}

function shouldResetCaption(currentResponseId: string, nextResponseId: string): boolean {
  if (!nextResponseId || !currentResponseId) return false;
  return currentResponseId !== nextResponseId;
}

function nextCaptionValue(current: string, delta: string, reset: boolean): string {
  return reset ? delta : `${current}${delta}`;
}

function phaseAfterInterrupt(phase: RealtimeVoiceSnapshot['phase']): RealtimeVoiceSnapshot['phase'] {
  return phase === 'speaking' ? 'listening' : phase;
}

function recordSuperseded(set: Set<string>, responseId: string): void {
  if (!responseId) return;
  set.add(responseId);
  if (set.size <= MAX_SUPERSEDED_RESPONSES) return;
  const oldest = set.values().next().value;
  if (typeof oldest === 'string') set.delete(oldest);
}

function buildTransportDeps(
  deps: RealtimeVoiceDeps,
  audioFormat: RealtimeVoiceAudioFormat,
  customEncode: ((pcm: Int16Array, format: RealtimeVoiceAudioFormat) => string) | undefined,
): RealtimeVoiceTransportDeps {
  return {
    requestWsTicket: deps.requestWsTicket,
    createWebSocket: deps.createWebSocket,
    eventsUrl: deps.eventsUrl,
    openEventSource: deps.openEvents,
    sendHttpAudio: buildHttpAudioSender(deps.sendAudio, audioFormat, customEncode),
    sendHttpControl: deps.sendControl,
    now: deps.now,
    setTimer: deps.setTimer,
    clearTimer: deps.clearTimer,
  };
}

export class RealtimeVoiceEngine {
  private readonly deps: RealtimeVoiceDeps;
  private readonly customEncode?: (pcm: Int16Array, format: RealtimeVoiceAudioFormat) => string;
  private readonly legacySseOnly: boolean;
  private playback: PlaybackQueue | null;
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
  private activeResponseId = '';
  private activeItemId = '';
  private audioMetaResponseId = '';
  private audioMetaItemId = '';
  private playoutDrainTimer: ReturnType<typeof setTimeout> | null = null;
  private captionResponseId = '';
  private interruptedAwaitingNewTurn = false;
  private readonly supersededResponseIds = new Set<string>();
  private mic: RealtimeMicCaptureHandle | null = null;
  private transport: RealtimeVoiceTransport | null = null;

  private readonly eventHandlers: Record<string, (event: RealtimeVoiceSseEvent) => void> = {
    voice_state: (event) => this.onVoiceState(event),
    audio_delta: (event) => this.onAudioDelta(event),
    audio_meta: (event) => this.onAudioMeta(event),
    transcript_delta: (event) => this.onTranscriptDelta(event),
    transcript_done: (event) => this.onTranscriptDone(event),
    user_transcript_placeholder: (event) => this.onUserTranscriptPlaceholder(event),
    user_transcript_done: (event) => this.onUserTranscriptDone(event),
    speech_started: () => this.onSpeechStarted(),
    speech_stopped: () => this.onSpeechStopped(),
    tool_call: (event) => this.onToolCall(event),
    approval_required: (event) => this.onApprovalRequired(event),
    goal_update: () => this.onGoalUpdate(),
    transport_state: (event) => this.onTransportStateEvent(event),
    response_done: (event) => this.onResponseDone(event),
    error: (event) => this.onError(event),
  };

  constructor(partial?: Partial<RealtimeVoiceDeps>) {
    this.deps = mergeDeps(partial);
    this.customEncode = partial?.encode;
    this.legacySseOnly = isLegacySseOnlyMock(partial);
    this.playback = this.makePlayback();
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
    if (!this.shouldHangupOnSessionChange()) return;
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
    this.ensurePlayback().warm?.();
    this.emit(connectingPatch(shouldPreferWs(this.settings, this.legacySseOnly)));
    void this.openCall(token);
  }

  retry(): void {
    if (this.callIsLive()) this.hangup();
    this.start();
  }

  toggleMute(): void {
    const muted = !this.snapshot.muted;
    this.emit({ muted });
    this.mic?.setMuted(muted);
  }

  interrupt(): void {
    this.applyLocalInterrupt(true);
  }

  async syncContext(text: string): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) return;
    await this.sendControlQuiet({ action: 'context_sync', text: trimmed });
  }

  hangup(): void {
    this.finishCall(clearedCallPatch(this.settings));
  }

  handlePageHide(): void {
    const target = this.currentTarget();
    if (!target && !this.callIsLive()) return;
    this.generation += 1;
    this.teardownLocal();
    this.emit(clearedCallPatch(this.settings));
    if (target) this.deps.keepaliveHangup?.(target.sessionId, target.callId);
  }

  mount(): void {
    if (!this.disposed) return;
    this.disposed = false;
    this.ensurePlayback();
  }

  unmount(): void {
    if (this.disposed) return;
    this.hangup();
    this.disposed = true;
    this.releasePlayback();
  }

  dispose(): void {
    this.unmount();
    this.listeners.clear();
  }

  private makePlayback(): PlaybackQueue {
    return this.deps.createPlayback({ onOutputRms: (rms) => this.onOutputRms(rms) });
  }

  private ensurePlayback(): PlaybackQueue {
    if (!this.playback) {
      this.playback = this.makePlayback();
    }
    return this.playback;
  }

  private releasePlayback(): void {
    const playback = this.playback;
    if (!playback) return;
    this.playback = null;
    playback.interrupt();
    playback.dispose();
  }

  private onOutputRms(rms: number): void {
    if (this.disposed) return;
    this.emit({ outputRms: clampLevel(rms) });
  }

  private shouldHangupOnSessionChange(): boolean {
    return this.handlers.current.hangupOnSessionChange !== false;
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
      this.failCall(token, classifyError(err), errorText(err));
    }
  }

  private async connect(token: number): Promise<void> {
    const micReady = await this.openMic(token);
    if (!micReady) return;
    const sessionId = await this.resolveSession(token);
    if (!sessionId) return;
    const started = await this.deps.startCall(sessionId, startBody(this.settings));
    await this.finishConnect(token, sessionId, started);
  }

  private async finishConnect(
    token: number,
    sessionId: string,
    started: RealtimeVoiceStartCallResult,
  ): Promise<void> {
    if (!this.keepToken(token)) {
      await stopIfPresent(this.deps, sessionId, started.callId);
      return;
    }
    await this.acceptCall(token, sessionId, started);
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
    return this.deps.createSession(
      sessionTitleOf(this.handlers.current),
      defaultAgentIdOf(this.handlers.current),
    );
  }

  private async acceptCall(
    token: number,
    sessionId: string,
    started: RealtimeVoiceStartCallResult,
  ): Promise<void> {
    this.callSessionId = sessionId;
    this.callId = started.callId;
    this.audioFormat = started.audioFormat;
    this.resetTurnTracking();
    this.emit(acceptedCallPatch(sessionId, started, this.settings));
    await this.startTransport(token, sessionId, started);
  }

  private async startTransport(
    token: number,
    sessionId: string,
    started: RealtimeVoiceStartCallResult,
  ): Promise<void> {
    const transport = this.buildTransport(token, sessionId, started);
    this.transport = transport;
    await transport.connect();
    if (!this.keepToken(token)) transport.close();
  }

  private buildTransport(
    token: number,
    sessionId: string,
    started: RealtimeVoiceStartCallResult,
  ): RealtimeVoiceTransport {
    const create = this.deps.createTransport ?? createRealtimeVoiceTransport;
    return create({
      sessionId,
      callId: started.callId,
      audioFormat: started.audioFormat,
      preferWs: shouldPreferWs(this.settings, this.legacySseOnly),
      reconnectGraceMs: resolveReconnectGraceMs(this.deps.reconnectGraceMs, this.legacySseOnly),
      wsConnectTimeoutMs: this.deps.wsConnectTimeoutMs,
      httpAudioTimeoutMs: this.deps.httpAudioTimeoutMs,
      initialBackoffMs: this.deps.initialBackoffMs,
      maxBackoffMs: this.deps.maxBackoffMs,
      onEvent: (event) => this.onTransportEvent(token, event),
      onBinaryAudio: (chunk) => this.onBinaryAudio(token, chunk),
      onTransportState: (state) => this.onTransportState(token, state),
      onFatalError: (message) => this.onTransportFatal(token, message),
      deps: buildTransportDeps(this.deps, started.audioFormat, this.customEncode),
    });
  }

  private onTransportEvent(token: number, event: RealtimeVoiceSseEvent): void {
    if (!this.keepToken(token)) return;
    this.dispatch(event);
  }

  private onTransportState(token: number, state: RealtimeVoiceTransportState): void {
    if (!this.keepToken(token)) return;
    this.emit({
      transportMode: state.mode,
      reconnecting: state.reconnecting,
      droppedFrames: state.droppedFrames,
    });
  }

  private onTransportFatal(token: number, message: string): void {
    if (!this.keepToken(token)) return;
    this.failCall(token, 'call', message);
  }

  private async openMic(token: number): Promise<boolean> {
    try {
      const handle = await this.deps.startMic({
        onFrame: (pcm, rms) => this.onMicFrame(token, pcm, rms),
      });
      return this.attachMic(token, handle);
    } catch (err) {
      this.failCall(token, 'mic', errorText(err));
      return false;
    }
  }

  private attachMic(token: number, handle: RealtimeMicCaptureHandle): boolean {
    if (!this.keepToken(token)) {
      handle.stop();
      return false;
    }
    this.mic = handle;
    handle.setMuted(this.snapshot.muted);
    return true;
  }

  private onMicFrame(token: number, pcm: Int16Array, rms: number): void {
    if (!this.keepToken(token)) return;
    this.emit({ level: clampLevel(rms) });
    this.transport?.sendAudioFrame(copySamples(pcm));
  }

  private dispatch(event: RealtimeVoiceSseEvent): void {
    const handler = this.eventHandlers[event.type];
    if (!handler) return;
    handler(event);
  }

  private onVoiceState(event: RealtimeVoiceSseEvent): void {
    const state = event as Extract<RealtimeVoiceSseEvent, { type: 'voice_state' }>;
    if (state.phase === 'closed') {
      this.closeFromRemote();
      return;
    }
    if (state.phase === 'speaking') this.interruptedAwaitingNewTurn = false;
    this.showPhase(state.phase, state.detail);
  }

  private closeFromRemote(): void {
    const patch = remoteClosePatch(this.settings, this.snapshot.errorCode, this.snapshot.errorDetail);
    this.generation += 1;
    this.teardownLocal();
    this.emit(patch);
  }

  private shouldDropResponse(responseId: string): boolean {
    if (responseId) return this.supersededResponseIds.has(responseId);
    return this.interruptedAwaitingNewTurn;
  }

  private clearPlayoutDrainTimer(): void {
    if (this.playoutDrainTimer === null) return;
    const handle = this.playoutDrainTimer;
    this.playoutDrainTimer = null;
    const clear = this.deps.clearTimer ?? defaultClearTimer;
    clear(handle);
  }

  private onNewResponseStarting(nextResponseId: string): void {
    if (!nextResponseId || nextResponseId === this.activeResponseId) return;
    this.clearPlayoutDrainTimer();
    if (this.activeResponseId) {
      recordSuperseded(this.supersededResponseIds, this.activeResponseId);
    }
  }

  private trackActiveResponse(responseId: string, itemId: string): void {
    this.onNewResponseStarting(responseId);
    if (responseId) this.activeResponseId = responseId;
    if (itemId) this.activeItemId = itemId;
    this.interruptedAwaitingNewTurn = false;
  }

  private isNewLiveAudioMeta(responseId: string): boolean {
    if (!responseId || responseId === this.audioMetaResponseId) return false;
    return !this.supersededResponseIds.has(responseId);
  }

  private onAudioMeta(event: RealtimeVoiceSseEvent): void {
    const meta = event as Extract<RealtimeVoiceSseEvent, { type: 'audio_meta' }>;
    const nextResponseId = stringOrEmpty(meta.responseId);
    if (this.isNewLiveAudioMeta(nextResponseId)) {
      this.clearPlayoutDrainTimer();
    }
    this.audioMetaResponseId = nextResponseId;
    this.audioMetaItemId = stringOrEmpty(meta.itemId);
  }

  private onAudioDelta(event: RealtimeVoiceSseEvent): void {
    const audio = event as Extract<RealtimeVoiceSseEvent, { type: 'audio_delta' }>;
    if (this.shouldDropResponse(audio.responseId)) return;
    this.trackActiveResponse(audio.responseId, audio.itemId);
    const decoded = this.deps.decode(audio.delta, audio.audioFormat);
    this.ensurePlayback().enqueue(decoded.samples, decoded.sampleRate, playbackMeta(audio.responseId, audio.itemId));
    this.markSpeaking();
  }

  private resolveBinaryAudioIds(chunk: RealtimeVoiceBinaryAudioChunk): { responseId: string; itemId: string } {
    return {
      responseId: chunk.responseId || this.audioMetaResponseId,
      itemId: chunk.itemId || this.audioMetaItemId,
    };
  }

  private trackBinaryResponseIfTagged(responseId: string, itemId: string): void {
    if (!responseId && !itemId) return;
    this.trackActiveResponse(responseId, itemId);
  }

  private onBinaryAudio(token: number, chunk: RealtimeVoiceBinaryAudioChunk): void {
    if (!this.keepToken(token)) return;
    const { responseId, itemId } = this.resolveBinaryAudioIds(chunk);
    if (this.shouldDropResponse(responseId)) return;
    this.trackBinaryResponseIfTagged(responseId, itemId);
    this.ensurePlayback().enqueue(chunk.samples, chunk.sampleRate, playbackMeta(responseId, itemId));
    this.markSpeaking();
  }

  private markSpeaking(): void {
    this.emit({ phase: 'speaking', errorCode: '', errorDetail: null });
  }

  private onTranscriptDelta(event: RealtimeVoiceSseEvent): void {
    const delta = event as Extract<RealtimeVoiceSseEvent, { type: 'transcript_delta' }>;
    if (this.shouldDropResponse(delta.responseId)) return;
    const reset = shouldResetCaption(this.captionResponseId, delta.responseId);
    this.trackActiveResponse(delta.responseId, delta.itemId);
    if (delta.responseId) this.captionResponseId = delta.responseId;
    const caption = nextCaptionValue(this.snapshot.caption, delta.delta, reset);
    const turnId = turnIdFor(delta.itemId, delta.responseId, 'assistant-live');
    const liveTurns = appendAssistantTurnDelta(this.snapshot.liveTurns, turnId, delta.delta);
    this.emit({ caption, liveTurns });
  }

  private isInterruptedTranscript(done: Extract<RealtimeVoiceSseEvent, { type: 'transcript_done' }>): boolean {
    if (done.interrupted || done.truncated) return true;
    return Boolean(done.responseId && this.supersededResponseIds.has(done.responseId));
  }

  private onTranscriptDone(event: RealtimeVoiceSseEvent): void {
    const done = event as Extract<RealtimeVoiceSseEvent, { type: 'transcript_done' }>;
    const interrupted = this.isInterruptedTranscript(done);
    const turnId = turnIdFor(done.itemId, done.responseId, 'assistant-live');
    const liveTurns = upsertLiveTurn(this.snapshot.liveTurns, {
      id: turnId,
      role: 'assistant',
      text: done.transcript,
      pending: false,
      interrupted: interrupted || undefined,
    });
    const caption = this.captionAfterDone(done.responseId, done.transcript);
    this.emit({ caption, liveTurns });
    this.notifyPersisted(done.persisted === true, done.transcript);
  }

  private captionAfterDone(responseId: string, transcript: string): string {
    if (this.activeResponseId && responseId && this.activeResponseId !== responseId) {
      return this.snapshot.caption;
    }
    return transcript;
  }

  private onUserTranscriptPlaceholder(event: RealtimeVoiceSseEvent): void {
    const ph = event as Extract<RealtimeVoiceSseEvent, { type: 'user_transcript_placeholder' }>;
    const liveTurns = upsertLiveTurn(this.snapshot.liveTurns, {
      id: ph.itemId || 'user-live',
      role: 'user',
      text: '',
      pending: true,
    });
    this.emit({ liveTurns });
  }

  private onUserTranscriptDone(event: RealtimeVoiceSseEvent): void {
    const done = event as Extract<RealtimeVoiceSseEvent, { type: 'user_transcript_done' }>;
    const liveTurns = upsertLiveTurn(this.snapshot.liveTurns, {
      id: done.itemId || 'user-live',
      role: 'user',
      text: done.transcript,
      pending: false,
      source: done.source,
    });
    this.emit({ liveTurns });
    this.notifyPersisted(done.persisted === true, done.transcript);
  }

  private notifyPersisted(persisted: boolean, transcript: string): void {
    if (!persisted) return;
    this.handlers.current.onTranscriptPersisted?.(transcript);
  }

  private capturePlaybackProgress(): PlaybackProgress {
    const playedMs = this.playback?.getPlayedMs?.() ?? 0;
    const itemId = this.playback?.getActiveItemId?.() || this.activeItemId;
    const responseId = this.playback?.getActiveResponseId?.() || this.activeResponseId;
    return { itemId, responseId, playedMs };
  }

  private applyLocalInterrupt(sendCancel: boolean): void {
    this.clearPlayoutDrainTimer();
    const progress = this.capturePlaybackProgress();
    this.playback?.interrupt();
    recordSuperseded(this.supersededResponseIds, progress.responseId);
    this.interruptedAwaitingNewTurn = true;
    this.activeResponseId = '';
    this.activeItemId = '';
    const liveTurns = markAssistantTurnInterrupted(this.snapshot.liveTurns, progress.itemId, progress.responseId);
    this.emit({ phase: phaseAfterInterrupt(this.snapshot.phase), outputRms: 0, liveTurns });
    this.sendInterruptControls(sendCancel, progress);
  }

  private sendInterruptControls(sendCancel: boolean, progress: PlaybackProgress): void {
    if (sendCancel) void this.sendControlQuiet({ action: 'cancel' });
    if (!progress.itemId) return;
    void this.sendControlQuiet(buildTruncateControl(progress));
  }

  private async sendControlQuiet(body: RealtimeVoiceControlBody): Promise<void> {
    try {
      if (this.transport) {
        await this.transport.sendControl(body);
        return;
      }
      const target = this.currentTarget();
      if (!target) return;
      await this.deps.sendControl(target.sessionId, target.callId, body);
    } catch {
      // Control delivery errors are non-fatal to local call state.
    }
  }

  private onSpeechStarted(): void {
    this.applyLocalInterrupt(false);
    this.showPhase('listening');
  }

  private onSpeechStopped(): void {
    this.showPhase('listening');
  }

  private onToolCall(event: RealtimeVoiceSseEvent): void {
    const tool = event as Extract<RealtimeVoiceSseEvent, { type: 'tool_call' }>;
    const activeTools = upsertToolChip(this.snapshot.activeTools, {
      id: tool.toolCallId,
      name: tool.name,
      status: tool.status,
      summary: tool.summary,
      approvalId: tool.approvalId,
    });
    const busyName = findBusyToolName(activeTools);
    this.emit({
      activeTools,
      toolName: busyName,
      phase: busyName ? 'tool_running' : 'listening',
    });
  }

  private onApprovalRequired(event: RealtimeVoiceSseEvent): void {
    const approval = event as Extract<RealtimeVoiceSseEvent, { type: 'approval_required' }>;
    const activeTools = upsertApprovalChip(this.snapshot.activeTools, approval);
    this.emit({
      activeTools,
      toolName: findBusyToolName(activeTools),
      phase: 'tool_running',
    });
    this.deps.dispatchWindowEvent?.(BOT_GOALS_CHANGED_EVENT);
  }

  private onGoalUpdate(): void {
    this.deps.dispatchWindowEvent?.(BOT_GOALS_CHANGED_EVENT);
  }

  private onTransportStateEvent(event: RealtimeVoiceSseEvent): void {
    const state = event as Extract<RealtimeVoiceSseEvent, { type: 'transport_state' }>;
    this.emit({
      transportMode: state.mode,
      reconnecting: Boolean(state.reconnecting),
      droppedFrames: pick(state.droppedFrames, this.snapshot.droppedFrames),
    });
  }

  private isStaleResponseDone(responseId: string): boolean {
    if (!responseId) return false;
    if (this.supersededResponseIds.has(responseId)) return true;
    return Boolean(this.activeResponseId && responseId !== this.activeResponseId);
  }

  private clearAudioMetaIfMatching(responseId: string): void {
    if (!responseId || this.audioMetaResponseId !== responseId) return;
    this.audioMetaResponseId = '';
    this.audioMetaItemId = '';
  }

  private canSendPlayoutDrained(token: number, responseId: string): boolean {
    if (!this.keepToken(token)) return false;
    return !this.supersededResponseIds.has(responseId);
  }

  private onPlayoutDrainTimer(token: number, responseId: string): void {
    this.playoutDrainTimer = null;
    if (!this.canSendPlayoutDrained(token, responseId)) return;
    void this.sendControlQuiet({ action: 'playout_drained', responseId });
  }

  private schedulePlayoutDrained(responseId: string): void {
    this.clearPlayoutDrainTimer();
    if (!responseId) return;
    const waitMs = remainingPlayoutMs(this.playback?.bufferedSeconds);
    if (waitMs <= 0) {
      void this.sendControlQuiet({ action: 'playout_drained', responseId });
      return;
    }
    const token = this.generation;
    const setTimer = this.deps.setTimer ?? defaultSetTimer;
    this.playoutDrainTimer = setTimer(() => this.onPlayoutDrainTimer(token, responseId), waitMs);
  }

  private onResponseDone(event: RealtimeVoiceSseEvent): void {
    const done = event as Extract<RealtimeVoiceSseEvent, { type: 'response_done' }>;
    if (this.isStaleResponseDone(done.responseId)) return;
    this.interruptedAwaitingNewTurn = false;
    this.activeResponseId = '';
    this.activeItemId = '';
    this.clearAudioMetaIfMatching(done.responseId);
    const remaining = this.snapshot.activeTools.filter(isToolBusy);
    const busyName = findBusyToolName(remaining);
    this.emit({
      activeTools: remaining,
      toolName: busyName,
      phase: busyName ? 'tool_running' : 'listening',
      errorCode: '',
      errorDetail: null,
      outputRms: 0,
    });
    this.schedulePlayoutDrained(done.responseId);
  }

  private onError(event: RealtimeVoiceSseEvent): void {
    const err = event as Extract<RealtimeVoiceSseEvent, { type: 'error' }>;
    const detail = nonEmptyOrNull(err.message);
    if (isFatalUpstreamError(err)) {
      this.failCall(this.generation, 'call', detail ?? undefined);
      return;
    }
    this.emit({ errorCode: 'call', errorDetail: detail });
  }

  private showPhase(phase: RealtimeVoiceCallPhase, detail?: string): void {
    if (phase === 'speaking') {
      this.captionResponseId = '';
      this.emit({ phase, caption: '', toolName: '', errorCode: '', errorDetail: null });
      return;
    }
    const errorCode = phaseErrorCode(phase);
    this.emit({
      phase,
      errorCode,
      errorDetail: errorCode ? nonEmptyOrNull(detail ?? this.snapshot.errorDetail) : null,
    });
  }

  private keepToken(token: number): boolean {
    return token === this.generation && !this.disposed;
  }

  private currentTarget(): CallTarget | null {
    if (!this.callSessionId || !this.callId) return null;
    return { sessionId: this.callSessionId, callId: this.callId };
  }

  private failCall(token: number, code: VoiceErrorCode, detail?: string): void {
    if (token !== this.generation) return;
    this.finishCall({
      ...clearedCallPatch(this.settings),
      phase: 'error',
      errorCode: code,
      errorDetail: nonEmptyOrNull(detail),
    });
  }

  private finishCall(patch: Partial<RealtimeVoiceSnapshot>): void {
    const sessionId = this.callSessionId;
    const callId = this.callId;
    this.generation += 1;
    this.teardownLocal();
    this.emit(patch);
    void stopIfPresent(this.deps, sessionId, callId);
  }

  private resetTurnTracking(): void {
    this.clearPlayoutDrainTimer();
    this.activeResponseId = '';
    this.activeItemId = '';
    this.audioMetaResponseId = '';
    this.audioMetaItemId = '';
    this.captionResponseId = '';
    this.interruptedAwaitingNewTurn = false;
    this.supersededResponseIds.clear();
  }

  private teardownLocal(): void {
    this.clearPlayoutDrainTimer();
    const mic = this.mic;
    const transport = this.transport;
    this.mic = null;
    this.transport = null;
    this.callId = '';
    this.callSessionId = '';
    this.resetTurnTracking();
    mic?.stop();
    transport?.close();
    this.releasePlayback();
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

export function bindRealtimeVoicePagehide(engine: RealtimeVoiceEngine, target: EventTarget = window): () => void {
  const onPageHide = () => engine.handlePageHide();
  target.addEventListener('pagehide', onPageHide);
  return () => {
    target.removeEventListener('pagehide', onPageHide);
  };
}

function useVoiceEngine(deps: Partial<RealtimeVoiceDeps> | undefined): RealtimeVoiceEngine {
  const ref = useRef<RealtimeVoiceEngine | null>(null);
  if (!ref.current) ref.current = new RealtimeVoiceEngine(deps);
  return ref.current;
}

function releaseVoiceSession(
  unwatchSettings: () => void,
  unwatchPagehide: () => void,
  engine: RealtimeVoiceEngine,
): void {
  unwatchSettings();
  unwatchPagehide();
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
  const unwatchSettings = bindRealtimeVoiceSettings(engine);
  const unwatchPagehide = bindRealtimeVoicePagehide(engine);
  return () => {
    alive = false;
    releaseVoiceSession(unwatchSettings, unwatchPagehide, engine);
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
    start: () => engine.start(),
    toggleMute: () => engine.toggleMute(),
    interrupt: () => engine.interrupt(),
    hangup: () => engine.hangup(),
    retry: () => engine.retry(),
    syncContext: (text: string) => engine.syncContext(text),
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
