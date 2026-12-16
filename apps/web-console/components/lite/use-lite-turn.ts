'use client';

import { useEffect, useRef, useState, type RefObject } from 'react';
import type { MessageKey } from '@/lib/i18n';
import { cancelLiteSession, createLiteChatSession, steerLiteSession } from '@/lib/lite/api';
import {
  applyLiteSseEvent,
  beginLiteStream,
  bindLiteOptimistic,
  bindLiteStreamSession,
  createIdleStreamState,
  detachLiteStreamIfForeign,
  finishLiteStream,
  optimisticVisibleForSelection,
  streamVisibleForSelection,
} from '@/lib/lite/stream-reducer';
import type { LiteLiveStreamState, LiteOptimisticUser, LiteSsePayload, LiteSubmitPayload } from '@/lib/lite/types';
import { liveTurnOwnerId } from '@/lib/live-turn-session';
import type { ModelRef } from '@/lib/model-providers';
import type { SessionSummary } from '@/lib/types';
import {
  LiteImageUploadError,
  openLiteTurnStream,
  readLiteTurnStream,
  uploadLiteTurnImages,
} from './lite-turn-request';

export interface LiteTurnOptions {
  selectedSessionId: string | null;
  selectionRef: RefObject<string | null>;
  sessionBusy: boolean;
  modelRef: ModelRef | null;
  beforePost?: (sessionId: string) => Promise<void>;
  untitledSessionTitle: string;
  onCreatedSession: (session: SessionSummary) => void;
  onSettled: (sessionId: string) => Promise<void>;
  onActivity: (sessionId: string) => void;
  onError: (key: MessageKey, detail?: string) => void;
}

interface TurnDisplay {
  stream: LiteLiveStreamState;
  optimistic: LiteOptimisticUser | null;
}

interface TurnAttempt {
  generation: number;
  sessionId: string | null;
  abort: AbortController;
  posted: boolean;
  connected: boolean;
  ended: boolean;
  stopping: boolean;
}

interface ActiveTurn {
  attempt: TurnAttempt;
  response: Promise<Response>;
}

interface TurnRuntime {
  options: LiteTurnOptions;
  display: RefObject<TurnDisplay>;
  active: RefObject<ActiveTurn | null>;
  publish: (display: TurnDisplay) => void;
}

export function useLiteTurn(options: LiteTurnOptions) {
  const [display, setDisplay] = useState<TurnDisplay>(emptyTurnDisplay);
  const displayRef = useRef(display);
  const active = useRef<ActiveTurn | null>(null);
  const publish = (next: TurnDisplay) => {
    displayRef.current = next;
    setDisplay(next);
  };
  const runtime = { options, display: displayRef, active, publish };
  useEffect(() => () => {
    closeDetachedStream(active.current);
    active.current = null;
  }, []);
  const hasLocalTurn = active.current !== null && streamVisibleForSelection(display.stream, options.selectedSessionId);

  return {
    liveStream: display.stream,
    optimisticUser: optimisticVisibleForSelection(display.optimistic, options.selectedSessionId),
    hasLocalTurn,
    isBusy: options.sessionBusy || hasLocalTurn,
    sendPrompt: (payload: LiteSubmitPayload) => sendLitePrompt(runtime, payload),
    stopGeneration: () => stopLiteGeneration(runtime),
    detach: (sessionId: string | null) => detachLiteTurn(runtime, sessionId),
    reconcilePolledTurn: (sessionId: string) => reconcilePolledTurn(runtime, sessionId),
  };
}

function emptyTurnDisplay(): TurnDisplay {
  return { stream: createIdleStreamState(), optimistic: null };
}

function detachLiteTurn(runtime: TurnRuntime, sessionId: string | null): void {
  const current = runtime.display.current.stream;
  // A steer to an already running session can be in flight even with an idle local stream.
  const next = sessionId === null || current.ownerSessionId === null
    ? createIdleStreamState(current.generation + 1)
    : detachLiteStreamIfForeign(current, sessionId);
  if (next !== current) resetTurnDisplay(runtime, next);
}

function resetTurnDisplay(runtime: TurnRuntime, stream: LiteLiveStreamState): void {
  closeDetachedStream(runtime.active.current);
  runtime.active.current = null;
  runtime.publish({ stream, optimistic: null });
}

function closeDetachedStream(active: ActiveTurn | null): void {
  if (!active || active.attempt.stopping) return;
  // Closing the browser stream leaves the daemon run alive.
  active.attempt.abort.abort();
}

async function sendLitePrompt(runtime: TurnRuntime, payload: LiteSubmitPayload): Promise<void> {
  if (!payload.text.trim() && !payload.images.length) return;
  const active = runtime.active.current;
  if (active || runtime.options.sessionBusy) {
    await steerLiteTurn(runtime, payload, active);
    return;
  }
  await startLiteTurn(runtime, payload);
}

async function startLiteTurn(runtime: TurnRuntime, payload: LiteSubmitPayload): Promise<void> {
  const sessionId = runtime.options.selectionRef.current;
  const stream = beginLiteStream(runtime.display.current.stream, sessionId);
  runtime.publish({ stream, optimistic: optimisticLiteUser(sessionId, payload) });
  const attempt: TurnAttempt = {
    generation: stream.generation,
    sessionId,
    abort: new AbortController(),
    posted: false,
    connected: false,
    ended: false,
    stopping: false,
  };
  const response = prepareLiteTurn(runtime, attempt, payload);
  runtime.active.current = { attempt, response };
  await playLiteTurn(runtime, attempt, response);
  await settleLiteTurn(runtime, attempt);
}

function optimisticLiteUser(sessionId: string | null, payload: LiteSubmitPayload): LiteOptimisticUser {
  return {
    sessionId: liveTurnOwnerId(sessionId),
    text: payload.text.trim(),
    imagePreviews: payload.images.map(({ id, dataUrl, name }) => ({ id, dataUrl, name })),
  };
}

async function prepareLiteTurn(
  runtime: TurnRuntime,
  attempt: TurnAttempt,
  payload: LiteSubmitPayload,
): Promise<Response> {
  const sessionId = attempt.sessionId ?? await createTurnSession(runtime, attempt, payload.text);
  await runtime.options.beforePost?.(sessionId);
  assertTurnActive(runtime, attempt);
  const assets = await uploadLiteTurnImages(sessionId, payload.images);
  assertTurnActive(runtime, attempt);
  attempt.posted = true;
  const response = await openLiteTurnStream(sessionId, payload.text.trim(), assets, attempt.abort.signal);
  attempt.connected = true;
  return response;
}

async function createTurnSession(runtime: TurnRuntime, attempt: TurnAttempt, text: string): Promise<string> {
  const { onCreatedSession, modelRef, untitledSessionTitle } = runtime.options;
  const title = text.trim().slice(0, 60) || untitledSessionTitle;
  const session = await createLiteChatSession({ title, modelRef });
  assertTurnActive(runtime, attempt);
  const { stream, optimistic } = runtime.display.current;
  attempt.sessionId = session.id;
  onCreatedSession(session);
  runtime.publish({
    stream: bindLiteStreamSession(stream, attempt.generation, session.id),
    optimistic: bindLiteOptimistic(optimistic, session.id),
  });
  return session.id;
}

function assertTurnActive(runtime: TurnRuntime, attempt: TurnAttempt): void {
  attempt.abort.signal.throwIfAborted();
  if (!ownsTurn(runtime, attempt)) throw new DOMException('Selection changed', 'AbortError');
}

function ownsTurn(runtime: TurnRuntime, attempt: TurnAttempt): boolean {
  const stream = runtime.display.current.stream;
  return runtime.active.current?.attempt === attempt
    && stream.generation === attempt.generation
    && streamVisibleForSelection(stream, runtime.options.selectionRef.current);
}

async function playLiteTurn(runtime: TurnRuntime, attempt: TurnAttempt, response: Promise<Response>): Promise<void> {
  try {
    const endedCleanly = await readLiteTurnStream(
      await response,
      (event, payload) => recordLiteTurnEvent(runtime, attempt, event, payload),
    );
    if (!endedCleanly) markLiteStreamInterrupted(runtime, attempt);
  } catch (error) {
    handleLiteTurnFailure(runtime, attempt, error);
  } finally {
    attempt.ended = true;
  }
}

function recordLiteTurnEvent(runtime: TurnRuntime, attempt: TurnAttempt, event: string, payload: LiteSsePayload): void {
  if (!ownsTurn(runtime, attempt)) return;
  if (attempt.stopping && event === 'error') return;
  const current = runtime.display.current;
  const stream = applyLiteSseEvent(current.stream, attempt.generation, event, payload);
  if (stream !== current.stream) runtime.publish({ ...current, stream });
  reportTurnActivity(runtime, attempt.sessionId, event, payload);
}

function reportTurnActivity(runtime: TurnRuntime, sessionId: string | null, event: string, payload: LiteSsePayload): void {
  if (sessionId && turnEventNeedsActivity(event, payload)) runtime.options.onActivity(sessionId);
}

function turnEventNeedsActivity(event: string, payload: LiteSsePayload): boolean {
  return event === 'ready' || (event === 'model' && payload.type === 'tool_call_start');
}

function handleLiteTurnFailure(runtime: TurnRuntime, attempt: TurnAttempt, error: unknown): void {
  if (!ownsTurn(runtime, attempt) || attempt.stopping) return;
  if (attempt.connected) markLiteStreamInterrupted(runtime, attempt);
  else reportLiteSubmitError(runtime, 'lite.errorSendFailed', error);
}

function markLiteStreamInterrupted(runtime: TurnRuntime, attempt: TurnAttempt): void {
  if (!ownsTurn(runtime, attempt) || attempt.stopping) return;
  const current = runtime.display.current;
  const stream = finishLiteStream(current.stream, attempt.generation, 'error');
  runtime.publish({ ...current, stream });
}

async function settleLiteTurn(runtime: TurnRuntime, attempt: TurnAttempt): Promise<void> {
  if (!ownsTurn(runtime, attempt)) return;
  const synced = await refreshLiteTurn(runtime, attempt);
  if (!ownsTurn(runtime, attempt)) return;
  runtime.active.current = null;
  const current = runtime.display.current;
  runtime.publish(synced ? reconciledLiteDisplay(current) : retainedLiteDisplay(current, attempt));
}

async function refreshLiteTurn(runtime: TurnRuntime, attempt: TurnAttempt): Promise<boolean> {
  if (!attempt.sessionId) return true;
  try {
    await runtime.options.onSettled(attempt.sessionId);
    return true;
  } catch {
    if (ownsTurn(runtime, attempt)) runtime.options.onError('lite.errorLoadFailed');
    return false;
  }
}

function reconciledLiteDisplay(current: TurnDisplay): TurnDisplay {
  const settled = createIdleStreamState(current.stream.generation);
  const { error, ownerSessionId } = current.stream;
  return { stream: error ? { ...settled, error, ownerSessionId } : settled, optimistic: null };
}

function retainedLiteDisplay(current: TurnDisplay, attempt: TurnAttempt): TurnDisplay {
  return {
    stream: finishLiteStream(current.stream, attempt.generation),
    optimistic: attempt.connected ? current.optimistic : null,
  };
}

function reconcilePolledTurn(runtime: TurnRuntime, sessionId: string): void {
  if (runtime.active.current || runtime.options.selectionRef.current !== sessionId) return;
  const current = runtime.display.current;
  if (!streamVisibleForSelection(current.stream, sessionId) || !hasRetainedPaint(current)) return;
  runtime.publish(reconciledLiteDisplay(current));
}

function hasRetainedPaint(display: TurnDisplay): boolean {
  return display.optimistic !== null || display.stream.segments.length > 0;
}

async function steerLiteTurn(runtime: TurnRuntime, payload: LiteSubmitPayload, active: ActiveTurn | null): Promise<void> {
  const generation = runtime.display.current.stream.generation;
  try {
    const sessionId = await steerSessionId(runtime, active);
    await sendLiteSteer(runtime, generation, sessionId, payload);
  } catch (error) {
    if (runtime.display.current.stream.generation === generation) {
      reportLiteSubmitError(runtime, 'lite.errorSteerFailed', error);
    }
  }
}

async function sendLiteSteer(
  runtime: TurnRuntime,
  generation: number,
  sessionId: string | null,
  payload: LiteSubmitPayload,
): Promise<void> {
  if (!steerTurnCurrent(runtime, generation, sessionId)) return;
  const imageAssetIds = await uploadLiteTurnImages(sessionId, payload.images);
  if (!steerTurnCurrent(runtime, generation, sessionId)) return;
  await steerLiteSession(sessionId, { text: payload.text.trim(), imageAssetIds });
  if (steerTurnCurrent(runtime, generation, sessionId)) runtime.options.onActivity(sessionId);
}

async function steerSessionId(runtime: TurnRuntime, active: ActiveTurn | null): Promise<string | null> {
  if (!active) return runtime.options.selectionRef.current;
  await active.response;
  if (active.attempt.ended || active.attempt.stopping) throw new Error('Inactive turn');
  return active.attempt.sessionId;
}

function steerTurnCurrent(runtime: TurnRuntime, generation: number, sessionId: string | null): sessionId is string {
  return sessionId !== null
    && runtime.options.selectionRef.current === sessionId
    && runtime.display.current.stream.generation === generation;
}

function reportLiteSubmitError(
  runtime: TurnRuntime,
  key: 'lite.errorSendFailed' | 'lite.errorSteerFailed',
  error: unknown,
): void {
  if (error instanceof LiteImageUploadError) runtime.options.onError('lite.imageUploadFailed');
  else runtime.options.onError(key, errorDetail(error));
}

async function stopLiteGeneration(runtime: TurnRuntime): Promise<void> {
  const active = runtime.active.current;
  if (active && !active.attempt.ended) {
    await stopActiveTurn(runtime, active);
    return;
  }
  const sessionId = runtime.options.selectionRef.current;
  if (sessionId && runtime.options.sessionBusy) await cancelSelectedSession(runtime, sessionId);
}

async function stopActiveTurn(runtime: TurnRuntime, active: ActiveTurn): Promise<void> {
  const { attempt } = active;
  if (attempt.stopping) return;
  if (!attempt.posted) {
    resetTurnDisplay(runtime, createIdleStreamState(attempt.generation + 1));
    return;
  }
  attempt.stopping = true;
  await cancelActiveSession(runtime, active);
  if (!ownsTurn(runtime, attempt)) attempt.abort.abort();
}

async function cancelActiveSession(runtime: TurnRuntime, { attempt, response }: ActiveTurn): Promise<void> {
  try {
    // Wait for daemon acknowledgement so cancel cannot overtake the send.
    await response;
    if (!attempt.ended && attempt.sessionId) await cancelLiteSession(attempt.sessionId);
  } catch (error) {
    attempt.stopping = false;
    if (ownsTurn(runtime, attempt)) runtime.options.onError('play.status.stopFailed', errorDetail(error));
  }
}

async function cancelSelectedSession(runtime: TurnRuntime, sessionId: string): Promise<void> {
  try {
    await cancelLiteSession(sessionId);
  } catch (error) {
    if (runtime.options.selectionRef.current === sessionId) runtime.options.onError('play.status.stopFailed', errorDetail(error));
    return;
  }
  if (runtime.options.selectionRef.current === sessionId) {
    await runtime.options.onSettled(sessionId).catch(() => reportSelectedLoadFailure(runtime, sessionId));
  }
}

function reportSelectedLoadFailure(runtime: TurnRuntime, sessionId: string): void {
  if (runtime.options.selectionRef.current === sessionId) runtime.options.onError('lite.errorLoadFailed');
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
