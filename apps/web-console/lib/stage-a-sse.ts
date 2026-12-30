import type { ImStreamNotification } from './stage-a-bridge-types.ts';
import {
  computeSseDrainReconnectDelayMs,
  nextSseDrainAttempt,
  parseSseDrainNotice,
  type SseDrainNotice
} from './sse-draining.ts';

export interface StageASseMessage {
  event: string;
  data: string;
  id: string;
}

export interface StageASseFrameParser {
  push(chunk: string): StageASseMessage[];
  finish(): StageASseMessage[];
  lastEventId: string;
  retryDelayMs: number | undefined;
}

interface SseBlockState {
  event: string;
  data: string;
  hasData: boolean;
  id: string;
  retry: number | undefined;
}

function sseFieldName(line: string, colon: number): string {
  return colon < 0 ? line : line.slice(0, colon);
}

function sseFieldValue(line: string, colon: number): string {
  const rawValue = colon < 0 ? '' : line.slice(colon + 1);
  return rawValue.startsWith(' ') ? rawValue.slice(1) : rawValue;
}

function parseSseLine(line: string): { field: string; value: string } | undefined {
  if (!line || line.startsWith(':')) return undefined;
  const colon = line.indexOf(':');
  return { field: sseFieldName(line, colon), value: sseFieldValue(line, colon) };
}

const SSE_FIELD_HANDLERS: Record<string, (state: SseBlockState, value: string) => void> = {
  data(state, value) {
    state.data += `${state.hasData ? '\n' : ''}${value}`;
    state.hasData = true;
  },
  event(state, value) {
    state.event = value;
  },
  id: updateSseId,
  retry: updateSseRetry,
};

function updateSseField(state: SseBlockState, field: string, value: string): void {
  SSE_FIELD_HANDLERS[field]?.(state, value);
}

function updateSseId(state: SseBlockState, value: string): void {
  if (!value.includes('\0')) state.id = value;
}

function updateSseRetry(state: SseBlockState, value: string): void {
  if (/^\d+$/.test(value)) state.retry = Number(value);
}

function parseSseField(line: string, state: SseBlockState): void {
  const parsed = parseSseLine(line);
  if (parsed) updateSseField(state, parsed.field, parsed.value);
}

function parseSseBlock(block: string, lastEventId: string): { message?: StageASseMessage; id: string; retry?: number } {
  const state: SseBlockState = { event: '', data: '', hasData: false, id: lastEventId, retry: undefined };
  for (const line of block.split(/\r\n|\r|\n/)) parseSseField(line, state);
  if (!state.hasData) return { id: state.id, retry: state.retry };
  return { id: state.id, retry: state.retry, message: { event: state.event || 'message', data: state.data, id: state.id } };
}

/** Incrementally parses SSE framing, retaining partial lines and the protocol's last event ID. */
export function createStageASseFrameParser(initialEventId = ''): StageASseFrameParser {
  let buffer = '';
  let lastEventId = initialEventId;
  let retryDelay: number | undefined;
  const consumeBlock = (block: string, frames: StageASseMessage[]) => {
    const parsed = parseSseBlock(block, lastEventId);
    lastEventId = parsed.id;
    retryDelay = parsed.retry ?? retryDelay;
    if (parsed.message) frames.push(parsed.message);
  };
  const parse = (flush: boolean): StageASseMessage[] => {
    const frames: StageASseMessage[] = [];
    const separator = /\r\n\r\n|\n\n|\r\r/g;
    let boundary = separator.exec(buffer);
    while (boundary) {
      consumeBlock(buffer.slice(0, boundary.index), frames);
      buffer = buffer.slice(boundary.index + boundary[0].length);
      separator.lastIndex = 0;
      boundary = separator.exec(buffer);
    }
    if (flush && buffer) {
      consumeBlock(buffer, frames);
      buffer = '';
    }
    return frames;
  };
  return {
    push(chunk) {
      buffer += chunk;
      return parse(false);
    },
    finish() {
      return parse(true);
    },
    get lastEventId() {
      return lastEventId;
    },
    get retryDelayMs() {
      return retryDelay;
    }
  };
}

export interface ImEventStreamOptions {
  signal?: AbortSignal;
  afterSeq?: number;
  fetch?: typeof fetch;
  reconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  onError?: (error: Error) => void;
}

export interface ImEventStream {
  close(): void;
  closed: Promise<void>;
}

function streamUrl(channelId: string, afterSeq?: number): string {
  const url = `/api/im/channels/${encodeURIComponent(channelId)}/events/stream`;
  return afterSeq === undefined ? url : `${url}?afterSeq=${encodeURIComponent(String(afterSeq))}`;
}

function abortError(): Error {
  return new DOMException('The IM event stream was closed', 'AbortError');
}

function waitForReconnect(delayMs: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, delayMs);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

interface ImStreamRunState {
  cursor: string;
  afterSeq: number | undefined;
  retryDelay: number;
  drainNotice?: SseDrainNotice;
  drainAttempt: number;
}

function parseImNotification(message: StageASseMessage): ImStreamNotification | undefined {
  try {
    return JSON.parse(message.data) as ImStreamNotification;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function deliverImNotification(
  state: ImStreamRunState,
  notification: ImStreamNotification,
  message: StageASseMessage,
  onNotification: (notification: ImStreamNotification, message: StageASseMessage) => void
): void {
  state.drainAttempt = 0;
  onNotification(notification, message);
}

function dispatchImMessage(
  message: StageASseMessage,
  state: ImStreamRunState,
  onNotification: (notification: ImStreamNotification, message: StageASseMessage) => void
): void {
  state.cursor = message.id;
  const drainNotice = parseSseDrainNotice(message.event, message.data);
  if (drainNotice) {
    state.drainNotice = drainNotice;
    return;
  }
  const notification = parseImNotification(message);
  if (notification) deliverImNotification(state, notification, message, onNotification);
}

function dispatchImMessages(
  messages: readonly StageASseMessage[],
  parser: StageASseFrameParser,
  state: ImStreamRunState,
  onNotification: (notification: ImStreamNotification, message: StageASseMessage) => void
): void {
  state.cursor = parser.lastEventId;
  for (const message of messages) {
    dispatchImMessage(message, state, onNotification);
    if (state.drainNotice) return;
  }
}

function decodeImChunk(
  value: Uint8Array | undefined,
  done: boolean,
  decoder: TextDecoder,
  parser: StageASseFrameParser
): StageASseMessage[] {
  const decoded = done ? decoder.decode() : decoder.decode(value, { stream: true });
  const messages = parser.push(decoded);
  return done ? [...messages, ...parser.finish()] : messages;
}

async function consumeImResponse(
  response: Response,
  state: ImStreamRunState,
  signal: AbortSignal,
  onNotification: (notification: ImStreamNotification, message: StageASseMessage) => void,
  baseDelay: number,
  maxDelay: number
): Promise<void> {
  const reader = requireImStreamReader(response);
  const parser = createStageASseFrameParser(state.cursor);
  await readImStream(reader, parser, state, signal, onNotification);
  await reader.cancel().catch(() => undefined);
  state.cursor = parser.lastEventId;
  state.retryDelay = Math.min(maxDelay, Math.max(baseDelay, parser.retryDelayMs ?? baseDelay));
}

function requireImStreamReader(response: Response): ReadableStreamDefaultReader<Uint8Array> {
  if (!response.ok) throw new Error(`IM event stream failed: HTTP ${response.status}`);
  if (!response.body) throw new Error('IM event stream response has no body');
  return response.body.getReader();
}

async function readImStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  parser: StageASseFrameParser,
  state: ImStreamRunState,
  signal: AbortSignal,
  onNotification: (notification: ImStreamNotification, message: StageASseMessage) => void
): Promise<void> {
  const decoder = new TextDecoder();
  while (!signal.aborted) {
    const result = await reader.read();
    dispatchImMessages(decodeImChunk(result.value, result.done, decoder, parser), parser, state, onNotification);
    if (result.done) break;
    if (state.drainNotice) break;
  }
}

async function pauseBeforeImReconnect(
  state: ImStreamRunState,
  signal: AbortSignal,
  baseDelay: number,
  maxDelay: number
): Promise<void> {
  if (signal.aborted) return;
  const drainNotice = state.drainNotice;
  state.drainNotice = undefined;
  if (drainNotice) {
    const delayMs = computeSseDrainReconnectDelayMs({
      attempt: state.drainAttempt,
      baseMs: baseDelay,
      maxMs: maxDelay
    });
    await waitForReconnect(delayMs, signal);
    state.drainAttempt = nextSseDrainAttempt(state.drainAttempt);
    return;
  }
  await waitForReconnect(state.retryDelay, signal);
  state.retryDelay = Math.min(maxDelay, Math.max(baseDelay, state.retryDelay * 2));
}

async function runImStreamRequest(
  request: typeof fetch,
  channelId: string,
  state: ImStreamRunState,
  signal: AbortSignal,
  onNotification: (notification: ImStreamNotification, message: StageASseMessage) => void,
  baseDelay: number,
  maxDelay: number
): Promise<void> {
  const headers = new Headers({ Accept: 'text/event-stream' });
  if (state.cursor) headers.set('Last-Event-ID', state.cursor);
  const response = await request(streamUrl(channelId, state.cursor ? undefined : state.afterSeq), {
    method: 'GET',
    headers,
    signal
  });
  await consumeImResponse(response, state, signal, onNotification, baseDelay, maxDelay);
}

function reportImStreamError(error: unknown, onError: ImEventStreamOptions['onError']): void {
  onError?.(error instanceof Error ? error : new Error(String(error)));
}
/** Opens the same-origin IM stream and resumes subsequent requests from the last SSE event ID. */
export function subscribeImEvents(
  channelId: string,
  onNotification: (notification: ImStreamNotification, message: StageASseMessage) => void,
  options: ImEventStreamOptions = {}
): ImEventStream {
  const controller = new AbortController();
  const parentSignal = options.signal;
  const abortFromParent = () => controller.abort(parentSignal?.reason);
  if (parentSignal?.aborted) abortFromParent();
  else parentSignal?.addEventListener('abort', abortFromParent, { once: true });
  const request = options.fetch ?? fetch;
  const baseDelay = Math.max(0, options.reconnectDelayMs ?? 1_000);
  const maxDelay = Math.max(baseDelay, options.maxReconnectDelayMs ?? 30_000);
  const state: ImStreamRunState = { cursor: '', afterSeq: options.afterSeq, retryDelay: baseDelay, drainAttempt: 0 };
  const run = async () => {
    try {
      while (!controller.signal.aborted) {
        try {
          await runImStreamRequest(request, channelId, state, controller.signal, onNotification, baseDelay, maxDelay);
        } catch (error) {
          if (controller.signal.aborted) break;
          reportImStreamError(error, options.onError);
        }
        await pauseBeforeImReconnect(state, controller.signal, baseDelay, maxDelay);
      }
    } finally {
      parentSignal?.removeEventListener('abort', abortFromParent);
    }
  };
  const closed = run();
  return {
    close() {
      controller.abort(abortError());
    },
    closed
  };
}
