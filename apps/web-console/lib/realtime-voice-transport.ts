/**
 * Full-duplex WebSocket-first voice transport with seamless HTTP POST + SSE
 * downgrade, bounded HTTP audio backpressure, and exponential-backoff reconnect
 * inside a configurable grace window.
 */
import {
  VOICE_FRAME_CLIENT_AUDIO_IN,
  bytesToBase64,
  decodeAudioBytesToFloat32,
  encodeAudioFrameBytes,
  encodePcm16ToUlawBase64,
  int16ToBase64,
  packVoiceBinaryFrame,
  unpackVoiceBinaryFrame,
} from './realtime-voice-audio.ts';
import {
  realtimeVoiceEventsUrl,
  requestRealtimeVoiceWsTicket,
  sendRealtimeVoiceAudio,
  sendRealtimeVoiceControl,
  type RealtimeVoiceAudioFormat,
  type RealtimeVoiceControlBody,
  type RealtimeVoiceSseEvent,
  type RealtimeVoiceWsTicket,
} from './realtime-voice.ts';
import {
  computeSseDrainReconnectDelayMs,
  nextSseDrainAttempt,
  parseSseDrainNotice,
  SSE_DRAINING_EVENT,
} from './sse-draining.ts';

const WS_READY_STATE_OPEN = 1;
const DEFAULT_WS_CONNECT_TIMEOUT_MS = 3000;
const DEFAULT_HTTP_AUDIO_TIMEOUT_MS = 4000;
const DEFAULT_RECONNECT_GRACE_MS = 8000;
const DEFAULT_INITIAL_BACKOFF_MS = 400;
const DEFAULT_MAX_BACKOFF_MS = 2500;
const DEFAULT_MAX_HTTP_QUEUE_SIZE = 2;
const GRACE_EXPIRED_MESSAGE = 'Voice transport reconnect grace window expired';

const SSE_DATA_EVENT_NAMES = [
  'message',
  'voice_state',
  'audio_delta',
  'audio_meta',
  'transcript_delta',
  'transcript_done',
  'user_transcript_placeholder',
  'user_transcript_done',
  'speech_started',
  'speech_stopped',
  'tool_call',
  'approval_required',
  'goal_update',
  'announcement',
  'transport_state',
  'response_done',
] as const;

export type RealtimeVoiceTransportMode = 'ws' | 'http_sse';

export interface RealtimeVoiceTransportState {
  mode: RealtimeVoiceTransportMode;
  reconnecting: boolean;
  droppedFrames: number;
  connected: boolean;
}

export interface RealtimeVoiceSocketLike {
  binaryType: string;
  readonly readyState: number;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event?: unknown) => void) | null;
  onclose: ((event?: { code?: number; reason?: string }) => void) | null;
  send(data: string | Uint8Array | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
}

export interface RealtimeVoiceEventSourceLike {
  addEventListener(type: string, listener: (event: { data?: string }) => void): void;
  close(): void;
}

export interface RealtimeVoiceBinaryAudioChunk {
  samples: Float32Array<ArrayBuffer>;
  sampleRate: number;
  format: RealtimeVoiceAudioFormat;
  seq: number;
  responseId?: string;
  itemId?: string;
}

export interface RealtimeVoiceTransportDeps {
  requestWsTicket?: typeof requestRealtimeVoiceWsTicket;
  createWebSocket?: (url: string) => RealtimeVoiceSocketLike;
  eventsUrl?: typeof realtimeVoiceEventsUrl;
  openEventSource?: (url: string) => RealtimeVoiceEventSourceLike;
  sendHttpAudio?: typeof sendRealtimeVoiceAudio;
  sendHttpControl?: typeof sendRealtimeVoiceControl;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  random?: () => number;
}

export interface RealtimeVoiceTransportOptions {
  sessionId: string;
  callId: string;
  audioFormat: RealtimeVoiceAudioFormat;
  preferWs?: boolean;
  wsConnectTimeoutMs?: number;
  httpAudioTimeoutMs?: number;
  reconnectGraceMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  maxHttpQueueSize?: number;
  onEvent: (event: RealtimeVoiceSseEvent) => void;
  onBinaryAudio?: (chunk: RealtimeVoiceBinaryAudioChunk) => void;
  onTransportState?: (state: RealtimeVoiceTransportState) => void;
  onAudioError?: (error: Error, droppedFrames: number) => void;
  onFatalError?: (message: string) => void;
  deps?: RealtimeVoiceTransportDeps;
}

export interface RealtimeVoiceTransport {
  connect(): Promise<RealtimeVoiceTransportMode>;
  sendAudioFrame(pcm16: Int16Array): void;
  sendControl(body: RealtimeVoiceControlBody): Promise<void>;
  getState(): RealtimeVoiceTransportState;
  close(): void;
}

interface ResolvedConfig {
  preferWs: boolean;
  wsConnectTimeoutMs: number;
  httpAudioTimeoutMs: number;
  reconnectGraceMs: number;
  initialBackoffMs: number;
  maxBackoffMs: number;
  maxHttpQueueSize: number;
}

interface ResolvedDeps {
  requestWsTicket: typeof requestRealtimeVoiceWsTicket;
  createWebSocket: ((url: string) => RealtimeVoiceSocketLike) | null;
  eventsUrl: typeof realtimeVoiceEventsUrl;
  openEventSource: (url: string) => RealtimeVoiceEventSourceLike;
  sendHttpAudio: typeof sendRealtimeVoiceAudio;
  sendHttpControl: typeof sendRealtimeVoiceControl;
  now: () => number;
  setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer: (handle: ReturnType<typeof setTimeout>) => void;
  random: () => number;
}

interface TimedAbortHandle {
  signal: AbortSignal | undefined;
  cleanup: () => void;
}

type WsAttemptOutcome = 'connected' | 'server_http_sse' | 'failed' | 'cancelled';

interface WsAttemptHandle {
  readonly signal: AbortSignal | undefined;
  isAborted(): boolean;
  isCancelled(): boolean;
  onAbort(listener: () => void): () => void;
  cancel(): void;
  cleanup(): void;
}

interface BinaryAudioMeta {
  responseId: string;
  itemId: string;
}

interface BlobLike {
  arrayBuffer(): Promise<ArrayBuffer>;
}

function noop(): void {
  // Intentional no-op callback.
}

function pick<T>(value: T | undefined, fallback: T): T {
  return value === undefined ? fallback : value;
}

function nonNegativeOrDefault(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return value >= 0 ? value : fallback;
}

function positiveIntOrDefault(value: number | undefined, fallback: number): number {
  const n = nonNegativeOrDefault(value, fallback);
  return n >= 1 ? Math.floor(n) : fallback;
}

function defaultWebSocketFactory(): ((url: string) => RealtimeVoiceSocketLike) | null {
  const g = globalThis as unknown as { WebSocket?: new (url: string) => unknown };
  if (typeof g.WebSocket !== 'function') return null;
  const Ctor = g.WebSocket;
  return (url: string) => new Ctor(url) as RealtimeVoiceSocketLike;
}

function openBrowserEventSource(url: string): RealtimeVoiceEventSourceLike {
  return new EventSource(url) as unknown as RealtimeVoiceEventSourceLike;
}

function defaultSetTimer(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
  return globalThis.setTimeout(fn, ms);
}

function defaultClearTimer(handle: ReturnType<typeof setTimeout>): void {
  globalThis.clearTimeout(handle);
}

function defaultNow(): number {
  return Date.now();
}

function defaultRandom(): number {
  return Math.random();
}

function resolveConfig(options: RealtimeVoiceTransportOptions): ResolvedConfig {
  return {
    preferWs: pick(options.preferWs, true),
    wsConnectTimeoutMs: nonNegativeOrDefault(options.wsConnectTimeoutMs, DEFAULT_WS_CONNECT_TIMEOUT_MS),
    httpAudioTimeoutMs: nonNegativeOrDefault(options.httpAudioTimeoutMs, DEFAULT_HTTP_AUDIO_TIMEOUT_MS),
    reconnectGraceMs: nonNegativeOrDefault(options.reconnectGraceMs, DEFAULT_RECONNECT_GRACE_MS),
    initialBackoffMs: nonNegativeOrDefault(options.initialBackoffMs, DEFAULT_INITIAL_BACKOFF_MS),
    maxBackoffMs: nonNegativeOrDefault(options.maxBackoffMs, DEFAULT_MAX_BACKOFF_MS),
    maxHttpQueueSize: positiveIntOrDefault(options.maxHttpQueueSize, DEFAULT_MAX_HTTP_QUEUE_SIZE),
  };
}

function resolveDeps(partial?: RealtimeVoiceTransportDeps): ResolvedDeps {
  const src = partial ?? {};
  return {
    requestWsTicket: pick(src.requestWsTicket, requestRealtimeVoiceWsTicket),
    createWebSocket: pick(src.createWebSocket, defaultWebSocketFactory()),
    eventsUrl: pick(src.eventsUrl, realtimeVoiceEventsUrl),
    openEventSource: pick(src.openEventSource, openBrowserEventSource),
    sendHttpAudio: pick(src.sendHttpAudio, sendRealtimeVoiceAudio),
    sendHttpControl: pick(src.sendHttpControl, sendRealtimeVoiceControl),
    now: pick(src.now, defaultNow),
    setTimer: pick(src.setTimer, defaultSetTimer),
    clearTimer: pick(src.clearTimer, defaultClearTimer),
    random: pick(src.random, defaultRandom),
  };
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function isValidWsUrl(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  return url.startsWith('ws://') || url.startsWith('wss://');
}

function isValidWsTicket(ticket: RealtimeVoiceWsTicket | null | undefined): ticket is RealtimeVoiceWsTicket {
  if (!ticket || ticket.transport !== 'ws') return false;
  return isValidWsUrl(ticket.wsUrl);
}

function computeBackoffDelay(
  attempt: number,
  initialMs: number,
  maxMs: number,
  remainingMs: number,
): number {
  const raw = Math.min(maxMs, initialMs * (2 ** attempt));
  return Math.max(0, Math.min(remainingMs, raw));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function eventFromJson(value: unknown): RealtimeVoiceSseEvent | null {
  if (!isRecord(value)) return null;
  return typeof value.type === 'string' ? (value as RealtimeVoiceSseEvent) : null;
}

function parseVoiceEventJson(text: string): RealtimeVoiceSseEvent | null {
  try {
    return eventFromJson(JSON.parse(text));
  } catch {
    return null;
  }
}

function parseVoiceEvent(raw: string): RealtimeVoiceSseEvent | null {
  const text = raw.trim();
  if (!text || text === '[DONE]') return null;
  return parseVoiceEventJson(text);
}

function eventText(event: { data?: string }): string {
  return typeof event.data === 'string' ? event.data : '';
}

function isRemoteCloseEvent(event: RealtimeVoiceSseEvent): boolean {
  return event.type === 'voice_state' && event.phase === 'closed';
}

function isBlobLike(value: unknown): value is BlobLike {
  if (!isRecord(value)) return false;
  return typeof value.arrayBuffer === 'function';
}

function toUint8ArraySync(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

function encodeHttpAudio(pcm16: Int16Array, format: RealtimeVoiceAudioFormat): string {
  if (format === 'g711_ulaw_8khz') return encodePcm16ToUlawBase64(pcm16);
  return int16ToBase64(pcm16);
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function buildBinaryFallbackEvent(
  callId: string,
  payload: Uint8Array,
  audioFormat: RealtimeVoiceAudioFormat,
  meta: BinaryAudioMeta,
): RealtimeVoiceSseEvent {
  return {
    type: 'audio_delta',
    callId,
    responseId: meta.responseId,
    itemId: meta.itemId,
    delta: bytesToBase64(payload),
    audioFormat,
  };
}

function buildBinaryAudioChunk(
  decoded: { samples: Float32Array<ArrayBuffer>; sampleRate: number },
  format: RealtimeVoiceAudioFormat,
  seq: number,
  meta: BinaryAudioMeta,
): RealtimeVoiceBinaryAudioChunk {
  const chunk: RealtimeVoiceBinaryAudioChunk = {
    samples: decoded.samples,
    sampleRate: decoded.sampleRate,
    format,
    seq,
  };
  if (meta.responseId) chunk.responseId = meta.responseId;
  if (meta.itemId) chunk.itemId = meta.itemId;
  return chunk;
}

function detachSocketHandlers(socket: RealtimeVoiceSocketLike): void {
  socket.onopen = null;
  socket.onmessage = null;
  socket.onerror = null;
  socket.onclose = null;
}

function closeSocketQuietly(socket: RealtimeVoiceSocketLike | null): void {
  if (!socket) return;
  detachSocketHandlers(socket);
  try {
    socket.close();
  } catch {
    // Ignore socket close errors during teardown or fallback.
  }
}

function closeEventSourceQuietly(source: RealtimeVoiceEventSourceLike | null): void {
  if (!source) return;
  try {
    source.close();
  } catch {
    // Ignore EventSource close errors during teardown.
  }
}

function createFallbackTimeoutSignal(
  ms: number,
  setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>,
  clearTimer: (handle: ReturnType<typeof setTimeout>) => void,
): TimedAbortHandle {
  if (typeof AbortController !== 'function') {
    return { signal: undefined, cleanup: noop };
  }
  const controller = new AbortController();
  const handle = setTimer(() => controller.abort(new Error('Audio upload timed out')), ms);
  return {
    signal: controller.signal,
    cleanup: () => clearTimer(handle),
  };
}

function createAbortController(): AbortController | null {
  return typeof AbortController === 'function' ? new AbortController() : null;
}

function flushListeners(listeners: Set<() => void>): void {
  const snapshot = [...listeners];
  listeners.clear();
  for (const listener of snapshot) listener();
}

function abortQuietly(controller: AbortController | null, reason: Error): void {
  if (!controller || controller.signal.aborted) return;
  controller.abort(reason);
}

function createWsAttemptHandle(
  timeoutMs: number,
  setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>,
  clearTimer: (handle: ReturnType<typeof setTimeout>) => void,
): WsAttemptHandle {
  const controller = createAbortController();
  const listeners = new Set<() => void>();
  let done = false;
  let aborted = false;
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const disarmTimer = (): void => {
    if (timer === null) return;
    const handle = timer;
    timer = null;
    clearTimer(handle);
  };

  const triggerAbort = (isCancel: boolean, message: string): void => {
    if (done || aborted) return;
    aborted = true;
    cancelled = isCancel;
    disarmTimer();
    abortQuietly(controller, new Error(message));
    flushListeners(listeners);
  };

  timer = setTimer(() => triggerAbort(false, 'WS connect timed out'), timeoutMs);

  return {
    signal: controller?.signal,
    isAborted: () => aborted,
    isCancelled: () => cancelled,
    onAbort: (listener: () => void): (() => void) => {
      if (aborted) {
        listener();
        return noop;
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    cancel: () => triggerAbort(true, 'WS connect cancelled'),
    cleanup: () => {
      done = true;
      disarmTimer();
      listeners.clear();
    },
  };
}

function invokeTicketRequest(
  requestWsTicket: typeof requestRealtimeVoiceWsTicket,
  sessionId: string,
  callId: string,
  signal: AbortSignal | undefined,
): Promise<RealtimeVoiceWsTicket> {
  try {
    return Promise.resolve(requestWsTicket(sessionId, callId, signal ? { signal } : undefined));
  } catch (err) {
    return Promise.reject(err);
  }
}

function raceTicketWithAbort(
  requestPromise: Promise<RealtimeVoiceWsTicket>,
  attempt: WsAttemptHandle,
): Promise<RealtimeVoiceWsTicket | null> {
  if (attempt.isAborted()) {
    void requestPromise.catch(noop);
    return Promise.resolve(null);
  }
  return new Promise<RealtimeVoiceWsTicket | null>((resolve) => {
    let settled = false;
    let offAbort: () => void = noop;
    const finish = (ticket: RealtimeVoiceWsTicket | null): void => {
      if (settled) return;
      settled = true;
      offAbort();
      resolve(ticket);
    };
    offAbort = attempt.onAbort(() => finish(null));
    void requestPromise.then(
      (ticket) => finish(ticket),
      () => finish(null),
    );
  });
}

function createTimeoutSignal(
  ms: number,
  setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>,
  clearTimer: (handle: ReturnType<typeof setTimeout>) => void,
): TimedAbortHandle {
  if (typeof AbortSignal === 'function' && typeof AbortSignal.timeout === 'function') {
    return { signal: AbortSignal.timeout(ms), cleanup: noop };
  }
  return createFallbackTimeoutSignal(ms, setTimer, clearTimer);
}

function handleSseErrorEvent(
  event: { data?: string },
  onData: (raw: string) => void,
  onTransportError: () => void,
): void {
  const text = eventText(event).trim();
  if (text) {
    onData(text);
    return;
  }
  onTransportError();
}

function bindEventSourceListeners(
  source: RealtimeVoiceEventSourceLike,
  onOpen: () => void,
  onData: (raw: string) => void,
  onTransportError: () => void,
  onDrain: (raw: string) => void,
): void {
  source.addEventListener('open', () => onOpen());
  for (const name of SSE_DATA_EVENT_NAMES) {
    source.addEventListener(name, (event) => onData(eventText(event)));
  }
  source.addEventListener(SSE_DRAINING_EVENT, (event) => onDrain(eventText(event)));
  source.addEventListener('error', (event) => handleSseErrorEvent(event, onData, onTransportError));
}

class RealtimeVoiceTransportController implements RealtimeVoiceTransport {
  private readonly options: RealtimeVoiceTransportOptions;
  private readonly config: ResolvedConfig;
  private readonly deps: ResolvedDeps;

  private mode: RealtimeVoiceTransportMode;
  private reconnecting = false;
  private droppedFrames = 0;
  private connected = false;
  private closed = false;
  private remoteClosed = false;
  private fatalNotified = false;

  private generation = 0;
  private httpWave = 0;
  private txSeq = 0;

  private ws: RealtimeVoiceSocketLike | null = null;
  private connectingWs: RealtimeVoiceSocketLike | null = null;
  private activeWsAttempt: WsAttemptHandle | null = null;
  private es: RealtimeVoiceEventSourceLike | null = null;

  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private graceStartedAt: number | null = null;
  private reconnectAttempt = 0;

  private binaryAudioResponseId = '';
  private binaryAudioItemId = '';

  private httpQueue: string[] = [];
  private httpInFlight = false;

  constructor(options: RealtimeVoiceTransportOptions) {
    this.options = options;
    this.config = resolveConfig(options);
    this.deps = resolveDeps(options.deps);
    this.mode = this.config.preferWs ? 'ws' : 'http_sse';
  }

  getState(): RealtimeVoiceTransportState {
    return {
      mode: this.mode,
      reconnecting: this.reconnecting,
      droppedFrames: this.droppedFrames,
      connected: this.connected,
    };
  }

  async connect(): Promise<RealtimeVoiceTransportMode> {
    if (!this.canStartConnect()) return this.mode;
    const token = this.generation;
    const outcome = await this.attemptWsConnect(this.config.wsConnectTimeoutMs, token);
    if (outcome === 'connected') return 'ws';
    if (!this.shouldFallbackAfterConnect(outcome, token)) return this.mode;
    this.startHttpSse(token);
    return 'http_sse';
  }

  sendAudioFrame(pcm16: Int16Array): void {
    if (this.closed || this.remoteClosed) return;
    if (this.mode === 'ws') {
      this.sendWsAudioFrame(pcm16);
      return;
    }
    this.enqueueHttpAudioFrame(pcm16);
  }

  async sendControl(body: RealtimeVoiceControlBody): Promise<void> {
    if (this.closed) return;
    if (this.trySendWsControl(body)) return;
    await this.deps.sendHttpControl(this.options.sessionId, this.options.callId, body);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.generation += 1;
    this.httpWave += 1;
    this.clearAllTimers();
    this.cancelConnectHandshake();
    this.closeActiveConnections();
    this.resetQueuesAndFlags();
  }

  private canStartConnect(): boolean {
    return !this.closed && !this.connected;
  }

  private isActiveToken(token: number): boolean {
    return token === this.generation && !this.closed;
  }

  private canReconnect(token: number): boolean {
    return this.isActiveToken(token) && !this.remoteClosed;
  }

  private isHttpPumpAlive(wave: number): boolean {
    return wave === this.httpWave && !this.closed && !this.remoteClosed;
  }

  private isWsOpen(): boolean {
    if (this.mode !== 'ws' || this.reconnecting) return false;
    return this.ws !== null && this.ws.readyState === WS_READY_STATE_OPEN;
  }

  private canAttemptWs(): boolean {
    return this.config.preferWs && this.deps.createWebSocket !== null;
  }

  private emitTransportState(): void {
    if (this.closed) return;
    const state = this.getState();
    this.options.onTransportState?.(state);
    this.options.onEvent({
      type: 'transport_state',
      callId: this.options.callId,
      mode: state.mode,
      reconnecting: state.reconnecting,
      droppedFrames: state.droppedFrames,
    });
  }

  private recordDroppedFrame(): void {
    this.droppedFrames += 1;
    this.emitTransportState();
  }

  private recordAudioSendError(err: unknown): void {
    this.droppedFrames += 1;
    this.options.onAudioError?.(toError(err), this.droppedFrames);
    this.emitTransportState();
  }

  private shouldFallbackAfterConnect(outcome: WsAttemptOutcome, token: number): boolean {
    return outcome !== 'cancelled' && this.isActiveToken(token);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer === null) return;
    const handle = this.reconnectTimer;
    this.reconnectTimer = null;
    this.deps.clearTimer(handle);
  }

  private clearAllTimers(): void {
    this.clearReconnectTimer();
  }

  private cancelConnectHandshake(): void {
    const attempt = this.activeWsAttempt;
    this.activeWsAttempt = null;
    if (attempt) attempt.cancel();
    const pending = this.connectingWs;
    this.connectingWs = null;
    closeSocketQuietly(pending);
  }

  private closeWebSocket(): void {
    const socket = this.ws;
    this.ws = null;
    closeSocketQuietly(socket);
  }

  private closeEventSource(): void {
    const source = this.es;
    this.es = null;
    closeEventSourceQuietly(source);
  }

  private closeActiveConnections(): void {
    this.closeWebSocket();
    this.closeEventSource();
  }

  private resetBinaryAudioMeta(): void {
    this.binaryAudioResponseId = '';
    this.binaryAudioItemId = '';
  }

  private snapshotBinaryAudioMeta(): BinaryAudioMeta {
    return {
      responseId: this.binaryAudioResponseId,
      itemId: this.binaryAudioItemId,
    };
  }

  private resetQueuesAndFlags(): void {
    this.httpQueue = [];
    this.httpInFlight = false;
    this.graceStartedAt = null;
    this.reconnectAttempt = 0;
    this.reconnecting = false;
    this.connected = false;
    this.resetBinaryAudioMeta();
  }

  private resetReconnectState(): void {
    this.clearReconnectTimer();
    this.graceStartedAt = null;
    this.reconnectAttempt = 0;
  }

  private fetchTicketWithAttempt(attempt: WsAttemptHandle): Promise<RealtimeVoiceWsTicket | null> {
    const req = invokeTicketRequest(
      this.deps.requestWsTicket,
      this.options.sessionId,
      this.options.callId,
      attempt.signal,
    );
    return raceTicketWithAbort(req, attempt);
  }

  private createSocketQuietly(url: string): RealtimeVoiceSocketLike | null {
    const create = this.deps.createWebSocket;
    if (!create) return null;
    try {
      const socket = create(url);
      socket.binaryType = 'arraybuffer';
      return socket;
    } catch {
      return null;
    }
  }

  private clearConnectingSocket(socket: RealtimeVoiceSocketLike): void {
    if (this.connectingWs !== socket) return;
    this.connectingWs = null;
  }

  private finalizeHandshake(
    socket: RealtimeVoiceSocketLike,
    opened: boolean,
    token: number,
  ): boolean {
    this.clearConnectingSocket(socket);
    if (!opened || !this.isActiveToken(token)) {
      closeSocketQuietly(socket);
      return false;
    }
    this.attachOpenWebSocket(socket, token);
    return true;
  }

  private openAndAttachWebSocket(
    url: string,
    attempt: WsAttemptHandle,
    token: number,
  ): Promise<boolean> {
    if (attempt.isAborted() || !this.isActiveToken(token)) return Promise.resolve(false);
    const socket = this.createSocketQuietly(url);
    if (!socket) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let offAbort: () => void = noop;
      const finish = (opened: boolean): void => {
        if (settled) return;
        settled = true;
        offAbort();
        attempt.cleanup();
        resolve(this.finalizeHandshake(socket, opened, token));
      };
      this.connectingWs = socket;
      offAbort = attempt.onAbort(() => finish(false));
      socket.onopen = () => finish(true);
      socket.onerror = () => finish(false);
      socket.onclose = () => finish(false);
    });
  }

  private isAttemptCancelled(attempt: WsAttemptHandle, token: number): boolean {
    return attempt.isCancelled() || !this.isActiveToken(token);
  }

  private canOpenWsWithTicket(
    ticket: RealtimeVoiceWsTicket | null,
    attempt: WsAttemptHandle,
    token: number,
  ): ticket is RealtimeVoiceWsTicket {
    if (attempt.isAborted() || !this.isActiveToken(token)) return false;
    return isValidWsTicket(ticket);
  }

  private classifyTicketFailure(
    ticket: RealtimeVoiceWsTicket | null,
    attempt: WsAttemptHandle,
    token: number,
  ): WsAttemptOutcome {
    if (this.isAttemptCancelled(attempt, token)) return 'cancelled';
    if (ticket?.transport === 'http_sse') return 'server_http_sse';
    return 'failed';
  }

  private clearActiveWsAttempt(attempt: WsAttemptHandle): void {
    if (this.activeWsAttempt === attempt) {
      this.activeWsAttempt = null;
    }
    attempt.cleanup();
  }

  private async runWsAttempt(attempt: WsAttemptHandle, token: number): Promise<WsAttemptOutcome> {
    const ticket = await this.fetchTicketWithAttempt(attempt);
    if (!this.canOpenWsWithTicket(ticket, attempt, token)) {
      return this.classifyTicketFailure(ticket, attempt, token);
    }
    const opened = await this.openAndAttachWebSocket(ticket.wsUrl, attempt, token);
    if (opened) return 'connected';
    return this.isAttemptCancelled(attempt, token) ? 'cancelled' : 'failed';
  }

  private async attemptWsConnect(budgetMs: number, token: number): Promise<WsAttemptOutcome> {
    if (!this.canAttemptWs()) return 'failed';
    const attempt = createWsAttemptHandle(budgetMs, this.deps.setTimer, this.deps.clearTimer);
    this.activeWsAttempt = attempt;
    try {
      return await this.runWsAttempt(attempt, token);
    } finally {
      this.clearActiveWsAttempt(attempt);
    }
  }

  private attachOpenWebSocket(socket: RealtimeVoiceSocketLike, token: number): void {
    this.closeWebSocket();
    this.closeEventSource();
    this.resetReconnectState();
    this.resetBinaryAudioMeta();
    this.ws = socket;
    this.mode = 'ws';
    this.reconnecting = false;
    this.connected = true;
    socket.onopen = null;
    socket.onerror = noop;
    socket.onmessage = (event) => this.onWsMessage(socket, token, event.data);
    socket.onclose = () => this.onWsClose(socket, token);
    this.emitTransportState();
  }

  private sendWsAudioFrame(pcm16: Int16Array): void {
    if (!this.isWsOpen() || !this.ws) {
      this.recordDroppedFrame();
      return;
    }
    const bytes = encodeAudioFrameBytes(pcm16, this.options.audioFormat);
    if (bytes.byteLength === 0) return;
    this.dispatchWsBinaryFrame(this.ws, bytes);
  }

  private dispatchWsBinaryFrame(socket: RealtimeVoiceSocketLike, bytes: Uint8Array): void {
    const seq = this.txSeq;
    this.txSeq = (this.txSeq + 1) & 0xffff;
    const frame = packVoiceBinaryFrame(
      bytes,
      this.options.audioFormat,
      seq,
      VOICE_FRAME_CLIENT_AUDIO_IN,
    );
    try {
      socket.send(frame);
    } catch (err) {
      this.recordAudioSendError(err);
    }
  }

  private trySendWsControl(body: RealtimeVoiceControlBody): boolean {
    if (!this.isWsOpen() || !this.ws) return false;
    try {
      this.ws.send(JSON.stringify({ type: 'control', ...body }));
      return true;
    } catch {
      return false;
    }
  }

  private onWsMessage(socket: RealtimeVoiceSocketLike, token: number, data: unknown): void {
    if (this.ws !== socket || !this.isActiveToken(token)) return;
    if (typeof data === 'string') {
      this.handleIncomingTextEvent(data);
      return;
    }
    this.handleIncomingBinaryData(token, data);
  }

  private trackBinaryAudioMeta(event: RealtimeVoiceSseEvent): void {
    if (event.type === 'audio_meta') {
      this.binaryAudioResponseId = asString(event.responseId);
      this.binaryAudioItemId = asString(event.itemId);
      return;
    }
    if (event.type === 'response_done' && event.responseId === this.binaryAudioResponseId) {
      this.resetBinaryAudioMeta();
    }
  }

  private handleIncomingTextEvent(raw: string): void {
    if (this.consumeWsDrainNotice(raw)) return;
    const event = parseVoiceEvent(raw);
    if (!event) return;
    this.trackBinaryAudioMeta(event);
    this.deliverIncomingEvent(event);
  }

  private consumeWsDrainNotice(raw: string): boolean {
    if (!parseSseDrainNotice('message', raw)) return false;
    this.handleDrainHandover(this.generation);
    return true;
  }

  private onSseDrainNotice(
    source: RealtimeVoiceEventSourceLike,
    token: number,
    raw: string,
  ): void {
    if (this.es !== source || !this.isActiveToken(token)) return;
    if (!parseSseDrainNotice(SSE_DRAINING_EVENT, raw)) return;
    this.handleDrainHandover(token);
  }

  private handleDrainHandover(token: number): void {
    if (!this.canReconnect(token)) return;
    this.closeActiveConnections();
    this.scheduleDrainReconnect(token);
  }

  private deliverIncomingEvent(event: RealtimeVoiceSseEvent): void {
    if (isRemoteCloseEvent(event)) {
      this.markRemoteClosed();
    }
    this.options.onEvent(event);
  }

  private markRemoteClosed(): void {
    this.remoteClosed = true;
    this.clearAllTimers();
    this.cancelConnectHandshake();
    this.graceStartedAt = null;
    this.reconnectAttempt = 0;
    this.reconnecting = false;
    this.connected = false;
  }

  private handleIncomingBinaryData(token: number, data: unknown): void {
    const meta = this.snapshotBinaryAudioMeta();
    const bytes = toUint8ArraySync(data);
    if (bytes) {
      this.deliverBinaryFrame(bytes, meta);
      return;
    }
    if (isBlobLike(data)) {
      void data.arrayBuffer().then((buf) => this.onBlobBuffer(token, buf, meta)).catch(noop);
    }
  }

  private onBlobBuffer(token: number, buf: ArrayBuffer, meta: BinaryAudioMeta): void {
    if (!this.isActiveToken(token)) return;
    this.deliverBinaryFrame(new Uint8Array(buf), meta);
  }

  private deliverBinaryFrame(bytes: Uint8Array, meta: BinaryAudioMeta): void {
    const frame = unpackVoiceBinaryFrame(bytes);
    if (!frame) return;
    if (this.options.onBinaryAudio) {
      const decoded = decodeAudioBytesToFloat32(frame.payload, frame.format);
      this.options.onBinaryAudio(buildBinaryAudioChunk(decoded, frame.format, frame.seq, meta));
      return;
    }
    this.options.onEvent(buildBinaryFallbackEvent(this.options.callId, frame.payload, frame.format, meta));
  }

  private onWsClose(socket: RealtimeVoiceSocketLike, token: number): void {
    if (this.ws !== socket || !this.isActiveToken(token)) return;
    detachSocketHandlers(socket);
    this.ws = null;
    this.handleTransientDisconnect(token);
  }

  private openEventSourceQuietly(url: string): RealtimeVoiceEventSourceLike | null {
    try {
      return this.deps.openEventSource(url);
    } catch {
      return null;
    }
  }

  private bindFreshEventSource(token: number): boolean {
    const url = this.deps.eventsUrl(this.options.sessionId, this.options.callId);
    const source = this.openEventSourceQuietly(url);
    if (!source) return false;
    this.es = source;
    bindEventSourceListeners(
      source,
      () => this.onSseOpen(source, token),
      (raw) => this.onSseData(source, token, raw),
      () => this.onSseTransportError(source, token),
      (raw) => this.onSseDrainNotice(source, token, raw),
    );
    return true;
  }

  private trySwitchToHttpSse(token: number): boolean {
    this.closeWebSocket();
    this.closeEventSource();
    if (!this.bindFreshEventSource(token)) return false;
    this.resetReconnectState();
    this.mode = 'http_sse';
    this.reconnecting = false;
    this.connected = true;
    this.emitTransportState();
    return true;
  }

  private startHttpSse(token: number): void {
    if (this.trySwitchToHttpSse(token)) return;
    this.mode = 'http_sse';
    this.connected = false;
    this.scheduleReconnect(token);
  }

  private onSseOpen(source: RealtimeVoiceEventSourceLike, token: number): void {
    if (this.es !== source || !this.isActiveToken(token)) return;
    this.markSseRecovered();
  }

  private onSseData(source: RealtimeVoiceEventSourceLike, token: number, raw: string): void {
    if (this.es !== source || !this.isActiveToken(token)) return;
    const event = parseVoiceEvent(raw);
    if (!event) return;
    this.markSseRecovered();
    this.deliverIncomingEvent(event);
  }

  private markSseRecovered(): void {
    if (!this.reconnecting && this.connected) return;
    this.resetReconnectState();
    this.reconnecting = false;
    this.connected = true;
    this.emitTransportState();
  }

  private onSseTransportError(source: RealtimeVoiceEventSourceLike, token: number): void {
    if (this.es !== source || !this.isActiveToken(token)) return;
    this.closeEventSource();
    this.handleTransientDisconnect(token);
  }

  private enqueueHttpAudioFrame(pcm16: Int16Array): void {
    const encoded = encodeHttpAudio(pcm16, this.options.audioFormat);
    if (!encoded) return;
    this.httpQueue.push(encoded);
    this.trimHttpQueue();
    this.kickHttpPump();
  }

  private trimHttpQueue(): void {
    const overflow = this.httpQueue.length - this.config.maxHttpQueueSize;
    if (overflow <= 0) return;
    this.httpQueue.splice(0, overflow);
    this.droppedFrames += overflow;
    this.emitTransportState();
  }

  private kickHttpPump(): void {
    if (this.httpInFlight) return;
    this.httpInFlight = true;
    void this.drainHttpQueue(this.httpWave);
  }

  private async drainHttpQueue(wave: number): Promise<void> {
    while (this.isHttpPumpAlive(wave)) {
      const encoded = this.httpQueue.shift();
      if (!encoded) {
        this.httpInFlight = false;
        return;
      }
      await this.postHttpAudioFrame(encoded, wave);
    }
  }

  private async postHttpAudioFrame(encoded: string, wave: number): Promise<void> {
    const timeout = createTimeoutSignal(
      this.config.httpAudioTimeoutMs,
      this.deps.setTimer,
      this.deps.clearTimer,
    );
    try {
      const opts = timeout.signal ? { signal: timeout.signal } : undefined;
      await this.deps.sendHttpAudio(this.options.sessionId, this.options.callId, encoded, opts);
    } catch (err) {
      if (this.isHttpPumpAlive(wave)) this.recordAudioSendError(err);
    } finally {
      timeout.cleanup();
    }
  }

  private handleTransientDisconnect(token: number): void {
    if (this.remoteClosed) {
      this.connected = false;
      return;
    }
    this.scheduleReconnect(token);
  }

  private ensureGraceStart(): number {
    const nowMs = this.deps.now();
    if (this.graceStartedAt === null) {
      this.graceStartedAt = nowMs;
      this.reconnectAttempt = 0;
    }
    return this.config.reconnectGraceMs - (nowMs - this.graceStartedAt);
  }

  private remainingGraceMs(): number {
    if (this.graceStartedAt === null) return this.config.reconnectGraceMs;
    return this.config.reconnectGraceMs - (this.deps.now() - this.graceStartedAt);
  }

  private scheduleReconnect(token: number): void {
    if (!this.canReconnect(token)) return;
    this.clearReconnectTimer();
    const remaining = this.ensureGraceStart();
    if (remaining <= 0) {
      this.expireReconnectGrace();
      return;
    }
    this.enterReconnectingState();
    this.armNextBackoffTimer(token, remaining);
  }

  private enterReconnectingState(): void {
    this.reconnecting = true;
    this.connected = false;
    this.emitTransportState();
  }

  private armNextBackoffTimer(token: number, remaining: number): void {
    const delay = computeBackoffDelay(
      this.reconnectAttempt,
      this.config.initialBackoffMs,
      this.config.maxBackoffMs,
      remaining,
    );
    this.reconnectAttempt += 1;
    this.reconnectTimer = this.deps.setTimer(() => this.onReconnectTimer(token), delay);
  }

  private scheduleDrainReconnect(token: number): void {
    if (!this.canReconnect(token)) return;
    this.clearReconnectTimer();
    const remaining = this.ensureGraceStart();
    if (remaining <= 0) {
      this.expireReconnectGrace();
      return;
    }
    this.enterReconnectingState();
    this.armDrainBackoffTimer(token, remaining);
  }

  private drainReconnectDelayMs(remaining: number): number {
    const delay = computeSseDrainReconnectDelayMs({
      attempt: this.reconnectAttempt,
      baseMs: this.config.initialBackoffMs,
      maxMs: this.config.maxBackoffMs,
      random: this.deps.random,
    });
    return Math.max(0, Math.min(remaining, delay));
  }

  private armDrainBackoffTimer(token: number, remaining: number): void {
    const delay = this.drainReconnectDelayMs(remaining);
    this.reconnectAttempt = nextSseDrainAttempt(this.reconnectAttempt);
    this.reconnectTimer = this.deps.setTimer(() => this.onReconnectTimer(token), delay);
  }

  private expireOrFallbackOnTimer(token: number): void {
    if (this.mode === 'ws') {
      this.tryFallbackOrExpire(token);
      return;
    }
    this.expireReconnectGrace();
  }

  private onReconnectTimer(token: number): void {
    this.reconnectTimer = null;
    if (!this.canReconnect(token)) return;
    if (this.remainingGraceMs() <= 0) {
      this.expireOrFallbackOnTimer(token);
      return;
    }
    this.executeReconnectAttempt(token);
  }

  private executeReconnectAttempt(token: number): void {
    if (this.mode === 'ws') {
      void this.runWsReconnect(token);
      return;
    }
    this.runSseReconnect(token);
  }

  private tryFallbackOrExpire(token: number): void {
    if (this.trySwitchToHttpSse(token)) return;
    this.expireReconnectGrace();
  }

  private shouldHandleReconnectFailure(outcome: WsAttemptOutcome, token: number): boolean {
    if (outcome === 'connected' || outcome === 'cancelled') return false;
    return this.canReconnect(token);
  }

  private handleWsReconnectOutcome(outcome: WsAttemptOutcome, token: number): void {
    if (!this.shouldHandleReconnectFailure(outcome, token)) return;
    if (outcome === 'server_http_sse') {
      this.tryFallbackOrExpire(token);
      return;
    }
    if (this.trySwitchToHttpSse(token)) return;
    this.scheduleReconnect(token);
  }

  private async runWsReconnect(token: number): Promise<void> {
    const remaining = this.remainingGraceMs();
    if (remaining <= 0) {
      this.tryFallbackOrExpire(token);
      return;
    }
    const budgetMs = Math.max(1, Math.min(this.config.wsConnectTimeoutMs, remaining));
    const outcome = await this.attemptWsConnect(budgetMs, token);
    this.handleWsReconnectOutcome(outcome, token);
  }

  private runSseReconnect(token: number): void {
    this.closeEventSource();
    if (!this.bindFreshEventSource(token)) {
      this.scheduleReconnect(token);
      return;
    }
    this.armSseRecoveryDeadline(token);
  }

  private armSseRecoveryDeadline(token: number): void {
    if (!this.reconnecting || !this.canReconnect(token)) return;
    const remaining = this.remainingGraceMs();
    if (remaining <= 0) {
      this.expireReconnectGrace();
      return;
    }
    this.reconnectTimer = this.deps.setTimer(() => this.onSseRecoveryTimeout(token), remaining);
  }

  private onSseRecoveryTimeout(token: number): void {
    this.reconnectTimer = null;
    if (!this.canReconnect(token) || !this.reconnecting) return;
    if (this.remainingGraceMs() <= 0) {
      this.expireReconnectGrace();
      return;
    }
    this.closeEventSource();
    this.scheduleReconnect(token);
  }

  private expireReconnectGrace(): void {
    if (this.closed || this.fatalNotified) return;
    this.fatalNotified = true;
    this.generation += 1;
    this.httpWave += 1;
    this.clearAllTimers();
    this.cancelConnectHandshake();
    this.closeActiveConnections();
    this.resetQueuesAndFlags();
    this.emitTransportState();
    this.options.onEvent({
      type: 'error',
      callId: this.options.callId,
      message: GRACE_EXPIRED_MESSAGE,
      recoverable: false,
    });
    this.options.onFatalError?.(GRACE_EXPIRED_MESSAGE);
  }
}

export function createRealtimeVoiceTransport(
  options: RealtimeVoiceTransportOptions,
): RealtimeVoiceTransport {
  return new RealtimeVoiceTransportController(options);
}
