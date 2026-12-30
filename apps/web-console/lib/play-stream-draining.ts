/**
 * Play chat / Lite turn / Bot Goals SSE draining reconnect helpers (blue-green handover).
 * Daemon drain frames are `event: draining` with `{ reason, graceMs }`.
 * A drained stream closes the old connection and resumes through the session follow
 * endpoint (or a fresh EventSource) with bounded jitter backoff; user input is never re-sent.
 * Every function keeps cyclomatic complexity ≤ 5 (console 0% coverage ratchet).
 */

import { liveSessionFollowRequest } from './live-stream-attach.ts';
import { feedSseBuffer } from './sse.ts';
import {
  computeSseDrainReconnectDelayMs,
  nextSseDrainAttempt,
  parseSseDrainNotice,
  SSE_DRAINING_EVENT,
  type SseDrainNotice,
} from './sse-draining.ts';

export const PLAY_STREAM_DRAIN_MAX_RECONNECTS = 5;
export const PLAY_STREAM_DRAIN_BASE_DELAY_MS = 250;
export const PLAY_STREAM_DRAIN_MAX_DELAY_MS = 5_000;

export interface PlayStreamDrainOptions {
  maxReconnects?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  random?: () => number;
}

export interface PlayStreamDrainState {
  notice?: SseDrainNotice;
  reconnects: number;
}

export interface PlayStreamResumeRequest {
  url: string;
  body: { follow: true };
}

export interface PlayStreamDrainResult {
  drained: boolean;
  reconnects: number;
}

export interface PlayStreamResumeOptions extends PlayStreamDrainOptions {
  signal?: AbortSignal;
  canResume?: () => boolean;
  resume: () => Promise<Response | undefined>;
  wait?: (delayMs: number, signal?: AbortSignal) => Promise<void>;
}

export interface PlayEventSourceLike {
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
  close(): void;
}

export interface PlayEventSourceOptions extends PlayStreamDrainOptions {
  open: () => PlayEventSourceLike | null;
  eventNames: readonly string[];
  onData: (event: Event) => void;
  setTimer?: (run: () => void, delayMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

interface PlayEventSourceState {
  closed: boolean;
  source: PlayEventSourceLike | null;
  detach?: () => void;
  timer?: unknown;
}

export function createPlayStreamDrainState(): PlayStreamDrainState {
  return { reconnects: 0 };
}

export function notePlayStreamDrain(
  state: PlayStreamDrainState,
  event: string,
  payload: unknown,
): boolean {
  const notice = parseSseDrainNotice(event, payload);
  if (!notice) return false;
  state.notice = notice;
  return true;
}

export function playDrainReconnectsExhausted(
  state: PlayStreamDrainState,
  options: PlayStreamDrainOptions = {},
): boolean {
  const limit = options.maxReconnects ?? PLAY_STREAM_DRAIN_MAX_RECONNECTS;
  return state.reconnects >= limit;
}

export function takePlayDrainReconnectDelayMs(
  state: PlayStreamDrainState,
  options: PlayStreamDrainOptions = {},
): number {
  const delayMs = computeSseDrainReconnectDelayMs({
    attempt: state.reconnects,
    baseMs: options.baseDelayMs ?? PLAY_STREAM_DRAIN_BASE_DELAY_MS,
    maxMs: options.maxDelayMs ?? PLAY_STREAM_DRAIN_MAX_DELAY_MS,
    random: options.random,
  });
  state.reconnects = nextSseDrainAttempt(state.reconnects);
  state.notice = undefined;
  return delayMs;
}

/** `/api/sessions/<encoded-id>/stream` → decoded id; other stream paths have no session yet. */
export function sessionIdFromStreamUrl(url: string): string | undefined {
  const matched = /^\/api\/sessions\/([^/?#]+)\/stream(?:[?#].*)?$/.exec(url);
  if (!matched) return undefined;
  return decodeStreamId(matched[1]);
}

function decodeStreamId(encoded: string): string | undefined {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return undefined;
  }
}

export function sseSessionId(event: string, payload: unknown): string | undefined {
  if (!isSessionSseEventName(event)) return undefined;
  return sessionRecordId(payload);
}

function isSessionSseEventName(event: string): boolean {
  return event === 'session' || event === 'result';
}

function sessionRecordId(payload: unknown): string | undefined {
  const record = payload as { session?: { id?: unknown } } | null | undefined;
  const id = record?.session?.id;
  if (typeof id !== 'string') return undefined;
  return id || undefined;
}

/** Follow request that resumes a drained session stream without re-sending user input. */
export function playDrainResumeRequest(
  sessionId: string | null | undefined,
): PlayStreamResumeRequest | undefined {
  const trimmed = sessionId?.trim();
  if (!trimmed) return undefined;
  return liveSessionFollowRequest(trimmed);
}

export async function fetchPlayStreamResume(
  request: PlayStreamResumeRequest | undefined,
  signal?: AbortSignal,
): Promise<Response | undefined> {
  if (!request) return undefined;
  const response = await fetch(request.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request.body),
    signal,
  });
  return response.ok ? response : undefined;
}

export function waitForPlayStreamDrain(delayMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    const finish = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    timer = setTimeout(finish, Math.max(0, delayMs));
    signal?.addEventListener('abort', finish, { once: true });
  });
}

/**
 * Consume an SSE response, silently resuming through `options.resume` whenever the
 * daemon sends `event: draining`; retries are bounded by jittered exponential backoff.
 */
export async function readPlayStreamWithDrain(
  response: Response,
  onEvent: (event: string, payload: unknown) => void,
  options: PlayStreamResumeOptions,
): Promise<PlayStreamDrainResult> {
  const drain = createPlayStreamDrainState();
  let current: Response | undefined = response;
  while (current) {
    const drained = await consumePlayResponse(current, onEvent, drain);
    if (!drained) return { drained: false, reconnects: drain.reconnects };
    current = await resumePlayStreamAfterDrain(options, drain);
  }
  return { drained: true, reconnects: drain.reconnects };
}

async function consumePlayResponse(
  response: Response,
  onEvent: (event: string, payload: unknown) => void,
  drain: PlayStreamDrainState,
): Promise<boolean> {
  const reader = response.body?.getReader();
  if (!reader) return false;
  return consumePlaySseReader(reader, new TextDecoder(), onEvent, drain);
}

async function consumePlaySseReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  decoder: TextDecoder,
  onEvent: (event: string, payload: unknown) => void,
  drain: PlayStreamDrainState,
): Promise<boolean> {
  let buf = '';
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return false;
      buf = feedSseBuffer(buf, chunk.value, decoder, (event, payload) => {
        dispatchPlayStreamEvent(onEvent, drain, event, payload);
      });
      if (drain.notice) {
        await cancelPlaySseReader(reader);
        return true;
      }
    }
  } finally {
    releasePlaySseReader(reader);
  }
}

function dispatchPlayStreamEvent(
  onEvent: (event: string, payload: unknown) => void,
  drain: PlayStreamDrainState,
  event: string,
  payload: unknown,
): void {
  if (drain.notice) return;
  if (notePlayStreamDrain(drain, event, payload)) return;
  onEvent(event, payload);
}

function releasePlaySseReader(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  try {
    reader.releaseLock();
  } catch {
    /* Reader lock may already be released after cancel. */
  }
}

async function cancelPlaySseReader(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  try {
    await reader.cancel();
  } catch {
    /* The draining daemon may already have closed the old connection. */
  }
}

function canResumePlayStream(options: PlayStreamResumeOptions): boolean {
  return options.canResume ? options.canResume() : true;
}

async function resumePlayStreamAfterDrain(
  options: PlayStreamResumeOptions,
  drain: PlayStreamDrainState,
): Promise<Response | undefined> {
  if (!canResumePlayStream(options)) return undefined;
  while (!playDrainReconnectsExhausted(drain, options)) {
    const delayMs = takePlayDrainReconnectDelayMs(drain, options);
    await playStreamDrainWait(options, delayMs);
    if (options.signal?.aborted) return undefined;
    const response = await tryPlayStreamResume(options.resume);
    if (response) return response;
  }
  return undefined;
}

async function playStreamDrainWait(options: PlayStreamResumeOptions, delayMs: number): Promise<void> {
  const wait = options.wait ?? waitForPlayStreamDrain;
  await wait(delayMs, options.signal);
}

async function tryPlayStreamResume(
  resume: () => Promise<Response | undefined>,
): Promise<Response | undefined> {
  try {
    return await resume();
  } catch {
    return undefined;
  }
}

/**
 * Attach an EventSource-like stream that reconnects with bounded jitter backoff on
 * `event: draining` (and resets its retry budget after any data frame).
 */
export function attachDrainingEventSource(options: PlayEventSourceOptions): () => void {
  const state: PlayEventSourceState = { closed: false, source: null };
  connectPlayEventSource(state, options, createPlayStreamDrainState());
  return () => closePlayEventSource(state, options);
}

function connectPlayEventSource(
  state: PlayEventSourceState,
  options: PlayEventSourceOptions,
  drain: PlayStreamDrainState,
): void {
  if (state.closed) return;
  const source = options.open();
  if (!source) return;
  state.source = source;
  state.detach = bindPlayEventSourceListeners(state, options, source, drain);
}

function bindPlayEventSourceListeners(
  state: PlayEventSourceState,
  options: PlayEventSourceOptions,
  source: PlayEventSourceLike,
  drain: PlayStreamDrainState,
): () => void {
  const onData = (event: Event) => handlePlayEventSourceData(state, options, source, drain, event);
  const onDrain = (event: Event) => handlePlayEventSourceDrain(state, options, source, drain, event);
  const entries: Array<{ name: string; listener: (event: Event) => void }> = [];
  for (const name of options.eventNames) entries.push({ name, listener: onData });
  entries.push({ name: SSE_DRAINING_EVENT, listener: onDrain });
  for (const entry of entries) source.addEventListener(entry.name, entry.listener);
  return () => {
    for (const entry of entries) source.removeEventListener(entry.name, entry.listener);
  };
}

function handlePlayEventSourceData(
  state: PlayEventSourceState,
  options: PlayEventSourceOptions,
  source: PlayEventSourceLike,
  drain: PlayStreamDrainState,
  event: Event,
): void {
  if (playEventSourceStale(state, source)) return;
  drain.reconnects = 0;
  options.onData(event);
}

function handlePlayEventSourceDrain(
  state: PlayEventSourceState,
  options: PlayEventSourceOptions,
  source: PlayEventSourceLike,
  drain: PlayStreamDrainState,
  event: Event,
): void {
  if (playEventSourceStale(state, source)) return;
  if (!notePlayStreamDrain(drain, SSE_DRAINING_EVENT, (event as MessageEvent).data)) return;
  schedulePlayEventSourceReconnect(state, options, source, drain);
}

function schedulePlayEventSourceReconnect(
  state: PlayEventSourceState,
  options: PlayEventSourceOptions,
  source: PlayEventSourceLike,
  drain: PlayStreamDrainState,
): void {
  if (playEventSourceStale(state, source)) return;
  detachAndClosePlayEventSource(state);
  if (playDrainReconnectsExhausted(drain, options)) return;
  const delayMs = takePlayDrainReconnectDelayMs(drain, options);
  const setTimer = options.setTimer ?? defaultSetTimer;
  state.timer = setTimer(() => retryPlayEventSource(state, options, drain), delayMs);
}

function retryPlayEventSource(
  state: PlayEventSourceState,
  options: PlayEventSourceOptions,
  drain: PlayStreamDrainState,
): void {
  state.timer = undefined;
  connectPlayEventSource(state, options, drain);
}

function playEventSourceStale(state: PlayEventSourceState, source: PlayEventSourceLike): boolean {
  return state.closed || state.source !== source;
}

function detachAndClosePlayEventSource(state: PlayEventSourceState): void {
  state.detach?.();
  state.detach = undefined;
  state.source?.close();
  state.source = null;
}

function closePlayEventSource(state: PlayEventSourceState, options: PlayEventSourceOptions): void {
  state.closed = true;
  clearPlayEventSourceTimer(state, options);
  detachAndClosePlayEventSource(state);
}

function clearPlayEventSourceTimer(state: PlayEventSourceState, options: PlayEventSourceOptions): void {
  if (state.timer === undefined) return;
  const clearTimer = options.clearTimer ?? defaultClearTimer;
  clearTimer(state.timer);
  state.timer = undefined;
}

function defaultSetTimer(run: () => void, delayMs: number): unknown {
  return setTimeout(run, delayMs);
}

function defaultClearTimer(handle: unknown): void {
  clearTimeout(handle as ReturnType<typeof setTimeout>);
}
