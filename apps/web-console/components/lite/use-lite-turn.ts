'use client';

import { useEffect, useRef, useState, type RefObject } from 'react';
import type { MessageKey } from '@/lib/i18n';
import { cancelLiteSession, steerLiteSession } from '@/lib/lite/api';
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
import { releaseLiteDrafts } from './lite-media-draft';
import {
  LiteImageUploadError,
  createLiteTurnSession,
  openLiteTurnStream,
  readLiteTurnStream,
  steerLiteBody,
  uploadLiteTurnImages,
  type LiteUploadedMedia,
} from './lite-turn-request';

export interface LiteTurnOptions {
  selectedSessionId: string | null;
  selectionRef: RefObject<string | null>;
  getActiveTarget?: () => string;
  sessionBusy: boolean;
  modelRef: ModelRef | null;
  beforePost?: (sessionId: string) => Promise<void>;
  untitledSessionTitle: string;
  onCreatedSession: (session: SessionSummary) => void;
  onSettled: (sessionId: string) => Promise<void>;
  onActivity: (sessionId: string) => void;
  onError: (key: MessageKey, detail?: string) => void;
  onDraftFailed?: (payload: LiteSubmitPayload) => void;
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
  canceling: boolean;
}

interface ActiveTurn {
  attempt: TurnAttempt;
  response: Promise<Response>;
  done: Promise<void>;
}

interface TurnRuntime {
  options: LiteTurnOptions;
  display: RefObject<TurnDisplay>;
  active: RefObject<ActiveTurn | null>;
  pendingDraft: RefObject<LiteSubmitPayload | null>;
  heldPreviews: RefObject<LiteSubmitPayload['images']>;
  navEpoch: RefObject<number>;
  publish: (display: TurnDisplay) => void;
}

export function useLiteTurn(options: LiteTurnOptions) {
  const [display, setDisplay] = useState<TurnDisplay>(emptyTurnDisplay);
  const displayRef = useRef(display);
  const active = useRef<ActiveTurn | null>(null);
  const pendingDraft = useRef<LiteSubmitPayload | null>(null);
  const heldPreviews = useRef<LiteSubmitPayload['images']>([]);
  const navEpoch = useRef(0);
  const publish = (next: TurnDisplay) => {
    displayRef.current = next;
    setDisplay(next);
  };
  const runtime = { options, display: displayRef, active, pendingDraft, heldPreviews, navEpoch, publish };
  useEffect(() => () => {
    navEpoch.current += 1;
    closeDetachedStream(active.current);
    active.current = null;
    releaseTurnPreviews(pendingDraft, heldPreviews);
  }, []);
  const hasLocalTurn = active.current !== null && streamVisibleForSelection(display.stream, options.selectedSessionId);

  return {
    liveStream: display.stream,
    optimisticUser: optimisticVisibleForSelection(display.optimistic, options.selectedSessionId),
    hasLocalTurn,
    hasLiveTurn: () => isLiveAttempt(active.current),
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
  runtime.navEpoch.current += 1;
  dropPendingDraft(runtime);
  releaseHeldPreviews(runtime);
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
  if (!active || active.attempt.canceling) return;
  // Closing the browser stream leaves the daemon run alive.
  active.attempt.abort.abort();
}

interface TurnOrigin {
  sessionId: string | null;
  targetKey: string | undefined;
  navEpoch: number;
}

async function sendLitePrompt(runtime: TurnRuntime, payload: LiteSubmitPayload): Promise<void> {
  if (emptyLitePrompt(payload)) return;
  const origin = captureTurnOrigin(runtime, payload);
  runtime.pendingDraft.current = payload;
  if (shouldSteerPrompt(runtime)) {
    await steerLiteTurn(runtime, payload, runtime.active.current, origin);
    return;
  }
  // Paint the optimistic bubble synchronously. Waiting here only happens after
  // the previous attempt has already ended or the user has asked it to stop.
  if (needsSettleWait(runtime)) {
    await waitAndStartLiteTurn(runtime, payload, origin);
    return;
  }
  await startLiteTurn(runtime, payload, origin.sessionId);
}

function captureTurnOrigin(runtime: TurnRuntime, payload: LiteSubmitPayload): TurnOrigin {
  return {
    sessionId: runtime.options.selectionRef.current,
    targetKey: payload.targetKey ?? runtime.options.getActiveTarget?.(),
    navEpoch: runtime.navEpoch.current,
  };
}

function liteTargetDrifted(runtime: TurnRuntime, origin: TurnOrigin): boolean {
  if (runtime.navEpoch.current !== origin.navEpoch) return true;
  if (runtime.options.selectionRef.current !== origin.sessionId) return true;
  return activeTargetChanged(runtime, origin.targetKey);
}

function activeTargetChanged(runtime: TurnRuntime, originTargetKey: string | undefined): boolean {
  if (!originTargetKey || !runtime.options.getActiveTarget) return false;
  return runtime.options.getActiveTarget() !== originTargetKey;
}

function dropPendingPayload(runtime: TurnRuntime, payload: LiteSubmitPayload): void {
  if (runtime.pendingDraft.current === payload) runtime.pendingDraft.current = null;
  releaseLiteDrafts(payload.images);
}

async function waitAndStartLiteTurn(
  runtime: TurnRuntime,
  payload: LiteSubmitPayload,
  origin: TurnOrigin,
): Promise<void> {
  await releaseSettledTurn(runtime);
  if (liteTargetDrifted(runtime, origin)) {
    dropPendingPayload(runtime, payload);
    return;
  }
  if (blocksNewTurn(runtime)) return;
  await startLiteTurn(runtime, payload, origin.sessionId);
}

function emptyLitePrompt(payload: LiteSubmitPayload): boolean {
  return !litePromptHasContent(payload);
}

function litePromptHasContent(payload: LiteSubmitPayload): boolean {
  if (payload.text.trim()) return true;
  if (payload.images.length > 0) return true;
  return hasStoredId(payload.imageAssetIds) || hasStoredId(payload.attachmentIds);
}

function hasStoredId(ids: readonly string[] | undefined): boolean {
  return joinIds(ids).length > 0;
}

function mergeUploadedIds(uploaded: LiteUploadedMedia, payload: LiteSubmitPayload): LiteUploadedMedia {
  return {
    imageAssetIds: joinIds(uploaded.imageAssetIds, payload.imageAssetIds),
    attachmentIds: joinIds(uploaded.attachmentIds, payload.attachmentIds),
  };
}

function joinIds(...groups: Array<readonly string[] | undefined>): string[] {
  return uniqueTrimmed(groups.flatMap((ids) => ids ?? []));
}

function uniqueTrimmed(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) pushTrimmedId(seen, out, id);
  return out;
}

function pushTrimmedId(seen: Set<string>, out: string[], id: string): void {
  const trimmed = id.trim();
  if (!trimmed || seen.has(trimmed)) return;
  seen.add(trimmed);
  out.push(trimmed);
}

function shouldSteerPrompt(runtime: TurnRuntime): boolean {
  const active = runtime.active.current;
  if (isLiveAttempt(active)) return true;
  return active === null && runtime.options.sessionBusy;
}

function isLiveAttempt(active: ActiveTurn | null): active is ActiveTurn {
  if (!active) return false;
  return !active.attempt.ended && !active.attempt.stopping;
}

function needsSettleWait(runtime: TurnRuntime): boolean {
  const active = runtime.active.current;
  return active !== null && !isLiveAttempt(active);
}

function blocksNewTurn(runtime: TurnRuntime): boolean {
  const active = runtime.active.current;
  return active !== null && !active.attempt.ended;
}

async function releaseSettledTurn(runtime: TurnRuntime): Promise<void> {
  const active = runtime.active.current;
  if (!active) return;
  await active.done;
  if (runtime.active.current === active) runtime.active.current = null;
}

async function startLiteTurn(
  runtime: TurnRuntime,
  payload: LiteSubmitPayload,
  sessionId: string | null,
): Promise<void> {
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
    canceling: false,
  };
  const response = prepareLiteTurn(runtime, attempt, payload);
  const turn = registerLiteTurn(runtime, attempt, response);
  await turn.done;
}

function registerLiteTurn(runtime: TurnRuntime, attempt: TurnAttempt, response: Promise<Response>): ActiveTurn {
  const turn: ActiveTurn = { attempt, response, done: Promise.resolve() };
  runtime.active.current = turn;
  turn.done = finishLiteAttempt(runtime, attempt, response);
  return turn;
}

async function finishLiteAttempt(
  runtime: TurnRuntime,
  attempt: TurnAttempt,
  response: Promise<Response>,
): Promise<void> {
  await playLiteTurn(runtime, attempt, response);
  await settleLiteTurn(runtime, attempt);
}

function optimisticLiteUser(sessionId: string | null, payload: LiteSubmitPayload): LiteOptimisticUser {
  return {
    sessionId: liveTurnOwnerId(sessionId),
    text: payload.text.trim(),
    imagePreviews: imagePreviewsOf(payload.images),
    mediaPreviews: clipPreviewsOf(payload.images),
  };
}

function imagePreviewsOf(images: LiteSubmitPayload['images']): LiteOptimisticUser['imagePreviews'] {
  return images.filter(isImageDraft).map(({ id, dataUrl, name }) => ({ id, dataUrl, name }));
}

function isImageDraft(image: LiteSubmitPayload['images'][number]): boolean {
  if (!image.kind) return true;
  return image.kind === 'image';
}

function clipPreviewsOf(images: LiteSubmitPayload['images']): NonNullable<LiteOptimisticUser['mediaPreviews']> {
  return images.filter(isClipDraft).map(clipPreview);
}

function isClipDraft(image: LiteSubmitPayload['images'][number]): boolean {
  return image.kind === 'audio' || image.kind === 'video';
}

function clipPreview(image: LiteSubmitPayload['images'][number]): NonNullable<LiteOptimisticUser['mediaPreviews']>[number] {
  return {
    id: image.id,
    kind: image.kind === 'video' ? 'video' : 'audio',
    name: image.name,
    sizeBytes: image.sizeBytes,
    previewUrl: image.dataUrl || undefined,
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
  const uploaded = await uploadLiteTurnImages(sessionId, payload.images, attempt.abort.signal);
  assertTurnActive(runtime, attempt);
  attempt.posted = true;
  const response = await openLiteTurnStream(sessionId, payload.text.trim(), mergeUploadedIds(uploaded, payload), attempt.abort.signal);
  attempt.connected = true;
  parkDraftPreviews(runtime);
  return response;
}

async function createTurnSession(runtime: TurnRuntime, attempt: TurnAttempt, text: string): Promise<string> {
  const { onCreatedSession, modelRef, untitledSessionTitle } = runtime.options;
  const title = text.trim().slice(0, 60) || untitledSessionTitle;
  const session = await createLiteTurnSession({ title, modelRef }, attempt.abort.signal);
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
      { sessionId: attempt.sessionId, signal: attempt.abort.signal },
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
  publishSettledDisplay(runtime, synced, runtime.display.current, attempt);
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

async function steerLiteTurn(
  runtime: TurnRuntime,
  payload: LiteSubmitPayload,
  active: ActiveTurn | null,
  origin: TurnOrigin,
): Promise<void> {
  const generation = runtime.display.current.stream.generation;
  try {
    const sessionId = await steerSessionId(runtime, active);
    if (settledWithoutSession(runtime, sessionId)) {
      await resumeSettledPrompt(runtime, payload, origin);
      return;
    }
    await sendLiteSteer(runtime, generation, sessionId, payload);
  } catch (error) {
    if (runtime.display.current.stream.generation === generation) {
      reportLiteSubmitError(runtime, 'lite.errorSteerFailed', error);
    }
  }
}

function settledWithoutSession(runtime: TurnRuntime, sessionId: string | null): boolean {
  if (sessionId !== null) return false;
  const active = runtime.active.current;
  return active !== null && active.attempt.ended;
}

async function resumeSettledPrompt(
  runtime: TurnRuntime,
  payload: LiteSubmitPayload,
  origin: TurnOrigin,
): Promise<void> {
  await releaseSettledTurn(runtime);
  if (liteTargetDrifted(runtime, origin)) {
    dropPendingPayload(runtime, payload);
    return;
  }
  if (blocksNewTurn(runtime)) return;
  await startLiteTurn(runtime, payload, origin.sessionId);
}

async function sendLiteSteer(
  runtime: TurnRuntime,
  generation: number,
  sessionId: string | null,
  payload: LiteSubmitPayload,
): Promise<void> {
  if (!steerTurnCurrent(runtime, generation, sessionId)) return;
  const uploaded = await uploadLiteTurnImages(sessionId, payload.images, runtime.active.current?.attempt.abort.signal);
  if (!steerTurnCurrent(runtime, generation, sessionId)) return;
  await steerLiteSession(sessionId, steerLiteBody(payload.text.trim(), mergeUploadedIds(uploaded, payload)));
  parkDraftPreviews(runtime);
  if (steerTurnCurrent(runtime, generation, sessionId)) runtime.options.onActivity(sessionId);
}

async function steerSessionId(runtime: TurnRuntime, active: ActiveTurn | null): Promise<string | null> {
  if (!isLiveAttempt(active)) return idleSteerSession(runtime, active);
  await active.response;
  if (!isLiveAttempt(active)) return null;
  return active.attempt.sessionId;
}

function idleSteerSession(runtime: TurnRuntime, active: ActiveTurn | null): string | null {
  if (active) return null;
  return runtime.options.selectionRef.current;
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
  const detail = errorDetail(error);
  runtime.options.onError(submitFailureKey(error, key, detail), detail);
  restoreFailedDraft(runtime);
}

function publishSettledDisplay(
  runtime: TurnRuntime,
  synced: boolean,
  current: TurnDisplay,
  attempt: TurnAttempt,
): void {
  const display = settledDisplay(synced, current, attempt);
  runtime.publish(display);
  releaseIfNoOptimistic(runtime, display);
}

function settledDisplay(synced: boolean, current: TurnDisplay, attempt: TurnAttempt): TurnDisplay {
  if (synced) return reconciledLiteDisplay(current);
  return retainedLiteDisplay(current, attempt);
}

function releaseIfNoOptimistic(runtime: TurnRuntime, display: TurnDisplay): void {
  if (display.optimistic) return;
  releaseHeldPreviews(runtime);
}

function parkDraftPreviews(runtime: TurnRuntime): void {
  const draft = runtime.pendingDraft.current;
  runtime.pendingDraft.current = null;
  if (!draft) return;
  runtime.heldPreviews.current = runtime.heldPreviews.current.concat(draft.images);
}

function releaseHeldPreviews(runtime: TurnRuntime): void {
  releaseLiteDrafts(runtime.heldPreviews.current);
  runtime.heldPreviews.current = [];
}

function dropPendingDraft(runtime: TurnRuntime): void {
  const draft = runtime.pendingDraft.current;
  runtime.pendingDraft.current = null;
  if (!draft) return;
  releaseLiteDrafts(draft.images);
}

function releaseTurnPreviews(
  pending: RefObject<LiteSubmitPayload | null>,
  held: RefObject<LiteSubmitPayload['images']>,
): void {
  releaseLiteDrafts(pendingImages(pending.current));
  releaseLiteDrafts(held.current);
  pending.current = null;
  held.current = [];
}

function pendingImages(payload: LiteSubmitPayload | null): LiteSubmitPayload['images'] {
  if (!payload) return [];
  return payload.images;
}

function restoreFailedDraft(runtime: TurnRuntime): void {
  const draft = runtime.pendingDraft.current;
  if (!draft) return;
  runtime.options.onDraftFailed?.(draft);
}

function submitFailureKey(
  error: unknown,
  key: 'lite.errorSendFailed' | 'lite.errorSteerFailed',
  detail: string,
): 'lite.imageUploadFailed' | 'lite.errorSendFailed' | 'lite.errorSteerFailed' {
  if (!(error instanceof LiteImageUploadError)) return key;
  if (hasUploadDetail(detail)) return 'lite.errorSendFailed';
  return 'lite.imageUploadFailed';
}

function hasUploadDetail(detail: string): boolean {
  if (!detail) return false;
  return detail !== 'LiteImageUploadError';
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
  await runStopCancel(runtime, active);
}

async function runStopCancel(runtime: TurnRuntime, active: ActiveTurn): Promise<void> {
  active.attempt.canceling = true;
  try {
    await cancelActiveSession(runtime, active);
  } finally {
    active.attempt.canceling = false;
  }
  abortIfDetached(runtime, active.attempt);
}

function abortIfDetached(runtime: TurnRuntime, attempt: TurnAttempt): void {
  if (ownsTurn(runtime, attempt)) return;
  attempt.abort.abort();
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
