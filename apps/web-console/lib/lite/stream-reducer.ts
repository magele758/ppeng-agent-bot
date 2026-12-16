import { collapseRepeatedLines } from '../collapse-repeated-lines.ts';
import { liveTurnBelongsToSelection, shouldDetachLiveTurn, UNBOUND_LIVE_TURN } from '../live-turn-session.ts';
import { renderLiteMarkdown } from './message-parts.ts';
import type { LiteLiveStreamState, LiteOptimisticUser, LiteSsePayload, LiteStreamSegment } from './types.ts';

type ModelHandler = (state: LiteLiveStreamState, payload: LiteSsePayload) => LiteLiveStreamState;
type LiteEnvelope = NonNullable<LiteSsePayload['envelope']>;

const MODEL_HANDLERS: Record<string, ModelHandler> = {
  text_delta: applyTextDelta,
  reasoning_delta: applyReasoningDelta,
  tool_call_start: applyToolStart,
  tool_call_delta: applyToolDelta,
  a2ui_message: applyA2ui,
  stream_reset: applyStreamReset,
};

export function createIdleStreamState(generation = 0): LiteLiveStreamState {
  return idleShell(generation);
}

export function beginLiteStream(prev: LiteLiveStreamState, ownerSessionId: string | null): LiteLiveStreamState {
  return {
    generation: prev.generation + 1,
    ownerSessionId: streamOwner(ownerSessionId),
    streaming: true,
    waiting: true,
    segments: [],
    error: null,
  };
}

export function bindLiteStreamSession(
  state: LiteLiveStreamState,
  generation: number,
  sessionId: string,
): LiteLiveStreamState {
  if (!canBindStream(state, generation)) return state;
  return { ...state, ownerSessionId: sessionId };
}

export function detachLiteStreamIfForeign(
  state: LiteLiveStreamState,
  selectedSessionId: string | null,
): LiteLiveStreamState {
  if (!shouldDetachLiveTurn(state.ownerSessionId, selectedSessionId)) return state;
  return idleShell(state.generation + 1);
}

export function finishLiteStream(
  state: LiteLiveStreamState,
  generation: number,
  error?: string | null,
): LiteLiveStreamState {
  if (state.generation !== generation) return state;
  return { ...state, streaming: false, waiting: false, error: finishError(state.error, error) };
}

export function extractSseSessionId(event: string, payload: LiteSsePayload): string | null {
  if (!isSessionCarrier(event)) return null;
  return readSessionId(payload);
}

export function isTerminalSseEvent(event: string, payload: LiteSsePayload): boolean {
  // Multi-step tool runs emit model `done` (stopReason tool_use) mid-turn.
  // Only result/error close the HTTP stream.
  void payload;
  return event === 'result' || event === 'error';
}

export function applyLiteSseEvent(
  state: LiteLiveStreamState,
  generation: number,
  event: string,
  payload: LiteSsePayload,
): LiteLiveStreamState {
  if (state.generation !== generation) return state;
  return reduceFreshEvent(state, generation, event, payload);
}

export function streamVisibleForSelection(state: LiteLiveStreamState, selectedSessionId: string | null): boolean {
  return liveTurnBelongsToSelection(state.ownerSessionId, selectedSessionId);
}

export function bindLiteOptimistic(opt: LiteOptimisticUser | null, sessionId: string): LiteOptimisticUser | null {
  if (!opt || opt.sessionId !== UNBOUND_LIVE_TURN) return opt;
  return { ...opt, sessionId };
}

export function optimisticVisibleForSelection(
  opt: LiteOptimisticUser | null,
  selectedSessionId: string | null,
): LiteOptimisticUser | null {
  if (!opt) return null;
  if (!liveTurnBelongsToSelection(opt.sessionId, selectedSessionId)) return null;
  return opt;
}

function idleShell(generation: number): LiteLiveStreamState {
  return {
    generation,
    ownerSessionId: null,
    streaming: false,
    waiting: false,
    segments: [],
    error: null,
  };
}

function streamOwner(ownerSessionId: string | null): string {
  return ownerSessionId ?? UNBOUND_LIVE_TURN;
}

function canBindStream(state: LiteLiveStreamState, generation: number): boolean {
  return state.generation === generation && state.ownerSessionId === UNBOUND_LIVE_TURN;
}

function finishError(current: string | null, error?: string | null): string | null {
  if (error === undefined) return current;
  return error;
}

function isSessionCarrier(event: string): boolean {
  return event === 'session' || event === 'result';
}

function readSessionId(payload: LiteSsePayload): string | null {
  const nested = payload.session?.id;
  if (nested) return nested;
  return payload.sessionId || null;
}

function reduceFreshEvent(
  state: LiteLiveStreamState,
  generation: number,
  event: string,
  payload: LiteSsePayload,
): LiteLiveStreamState {
  const bound = bindFromEvent(state, generation, event, payload);
  if (event === 'error') return applyStreamError(bound, payload);
  if (event !== 'model') return bound;
  return applyModelEvent(bound, payload);
}

function bindFromEvent(
  state: LiteLiveStreamState,
  generation: number,
  event: string,
  payload: LiteSsePayload,
): LiteLiveStreamState {
  const sessionId = extractSseSessionId(event, payload);
  if (!sessionId) return state;
  return bindLiteStreamSession(state, generation, sessionId);
}

function applyStreamError(state: LiteLiveStreamState, payload: LiteSsePayload): LiteLiveStreamState {
  return {
    ...state,
    error: payload.error || payload.message || 'error',
    streaming: false,
    waiting: false,
  };
}

function applyModelEvent(state: LiteLiveStreamState, payload: LiteSsePayload): LiteLiveStreamState {
  const handler = MODEL_HANDLERS[payload.type ?? ''];
  if (!handler) return state;
  return handler(state, payload);
}

function applyTextDelta(state: LiteLiveStreamState, payload: LiteSsePayload): LiteLiveStreamState {
  const raw = mergedText(state.segments, payload.text ?? '');
  return paintSegments(state, withTail(state.segments, textSegment(state.segments, raw)));
}

function applyReasoningDelta(state: LiteLiveStreamState, payload: LiteSsePayload): LiteLiveStreamState {
  const text = mergedReasoning(state.segments, payload.text ?? '');
  return paintSegments(state, withTail(state.segments, reasoningSegment(state.segments, text)));
}

function applyToolStart(state: LiteLiveStreamState, payload: LiteSsePayload): LiteLiveStreamState {
  return paintSegments(state, [...state.segments, toolStartSegment(state.segments, payload)]);
}

function applyToolDelta(state: LiteLiveStreamState, payload: LiteSsePayload): LiteLiveStreamState {
  const segments = patchToolArgs(state.segments, payload.toolCallId ?? '', payload.argumentsFragment ?? '');
  return paintSegments(state, segments);
}

function applyA2ui(state: LiteLiveStreamState, payload: LiteSsePayload): LiteLiveStreamState {
  if (!payload.surfaceId || !payload.envelope) return state;
  return paintSegments(state, coalesceA2ui(state.segments, payload.surfaceId, payload.envelope));
}

function applyStreamReset(state: LiteLiveStreamState, _payload: LiteSsePayload): LiteLiveStreamState {
  return { ...state, segments: [], waiting: true };
}

function paintSegments(state: LiteLiveStreamState, segments: LiteStreamSegment[]): LiteLiveStreamState {
  return { ...state, waiting: false, segments };
}

function mergedText(segments: readonly LiteStreamSegment[], delta: string): string {
  const last = tailSegment(segments);
  const base = last?.kind === 'text' ? last.raw : '';
  return collapseRepeatedLines(base + delta);
}

function mergedReasoning(segments: readonly LiteStreamSegment[], delta: string): string {
  const last = tailSegment(segments);
  const base = last?.kind === 'reasoning' ? last.text : '';
  return base + delta;
}

function textSegment(segments: readonly LiteStreamSegment[], raw: string): LiteStreamSegment {
  const last = tailSegment(segments);
  const id = last?.kind === 'text' ? last.id : nextSegmentId(segments);
  return { kind: 'text', id, raw, html: renderLiteMarkdown(raw) };
}

function reasoningSegment(segments: readonly LiteStreamSegment[], text: string): LiteStreamSegment {
  const last = tailSegment(segments);
  const id = last?.kind === 'reasoning' ? last.id : nextSegmentId(segments);
  return { kind: 'reasoning', id, text };
}

function toolDisplayName(name: string | undefined): string {
  if (name?.trim()) return name;
  return '';
}

function toolStartSegment(segments: readonly LiteStreamSegment[], payload: LiteSsePayload): LiteStreamSegment {
  const id = nextSegmentId(segments);
  return {
    kind: 'tool',
    id,
    toolCallId: payload.toolCallId || id,
    name: toolDisplayName(payload.name),
    args: '',
  };
}

function withTail(segments: readonly LiteStreamSegment[], segment: LiteStreamSegment): LiteStreamSegment[] {
  const last = tailSegment(segments);
  if (last?.kind !== segment.kind) return [...segments, segment];
  return [...segments.slice(0, -1), segment];
}

function tailSegment(segments: readonly LiteStreamSegment[]): LiteStreamSegment | undefined {
  return segments[segments.length - 1];
}

function nextSegmentId(segments: readonly LiteStreamSegment[]): string {
  return `seg-${segments.length + 1}`;
}

function patchToolArgs(segments: readonly LiteStreamSegment[], toolCallId: string, frag: string): LiteStreamSegment[] {
  const index = findToolIndex(segments, toolCallId);
  const current = segments[index];
  if (!current || current.kind !== 'tool') return segments.slice();
  return replaceAt(segments, index, { ...current, args: current.args + frag });
}

function findToolIndex(segments: readonly LiteStreamSegment[], toolCallId: string): number {
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    if (isToolMatch(segments[i], toolCallId)) return i;
  }
  return -1;
}

function isToolMatch(segment: LiteStreamSegment | undefined, toolCallId: string): boolean {
  return segment?.kind === 'tool' && segment.toolCallId === toolCallId;
}

function coalesceA2ui(segments: readonly LiteStreamSegment[], surfaceId: string, envelope: LiteEnvelope): LiteStreamSegment[] {
  const index = findA2uiIndex(segments, surfaceId);
  const current = segments[index];
  if (!current || current.kind !== 'a2ui') return [...segments, newA2uiSegment(segments, surfaceId, envelope)];
  return replaceAt(segments, index, mergeA2ui(current, envelope));
}

function findA2uiIndex(segments: readonly LiteStreamSegment[], surfaceId: string): number {
  return segments.findIndex((segment) => segment.kind === 'a2ui' && segment.surfaceId === surfaceId);
}

function newA2uiSegment(segments: readonly LiteStreamSegment[], surfaceId: string, envelope: LiteEnvelope): LiteStreamSegment {
  return {
    kind: 'a2ui',
    id: nextSegmentId(segments),
    surfaceId,
    catalogId: catalogFromEnvelope(envelope),
    envelopes: [envelope],
  };
}

function mergeA2ui(segment: Extract<LiteStreamSegment, { kind: 'a2ui' }>, envelope: LiteEnvelope): LiteStreamSegment {
  const incoming = catalogFromEnvelope(envelope);
  return {
    ...segment,
    catalogId: incoming || segment.catalogId,
    envelopes: [...segment.envelopes, envelope],
  };
}

function catalogFromEnvelope(envelope: LiteEnvelope): string {
  if (!('createSurface' in envelope)) return '';
  return envelope.createSurface.catalogId;
}

function replaceAt(segments: readonly LiteStreamSegment[], index: number, next: LiteStreamSegment): LiteStreamSegment[] {
  const copy = segments.slice();
  copy[index] = next;
  return copy;
}
