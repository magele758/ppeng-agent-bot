'use client';

/**
 * Render a fully-folded A2UI surface state.
 *
 * Inputs come from `<ChatTurnFromMessage>` (persisted SurfaceUpdatePart) or
 * the streaming overlay (live a2ui_message chunks). Either way we hand a
 * `SurfaceState` to this component and it walks the component tree starting
 * at id "root".
 *
 * Two-way bindings: TextField / CheckBox / etc. mutate a local copy of the
 * data model. We do NOT push every keystroke back to the server; the agent
 * only sees the data when the user dispatches an action that includes it
 * via `context: { ..., field: { path: "/..." } }`.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useI18n } from '@/lib/i18n';
import {
  evalDynamic,
  evalDynamicString,
  resolveJsonPointer,
  resolveScopedPath,
  setAtPointer,
  type BindingScope
} from './bindings';
import { findRenderer, type RenderProps } from './registry';
import './register-catalogs';
import {
  boundClientDataModelSnapshot,
  boundClientFormState,
  clearLocalA2uiDraftUpTo,
  DRAFT_STATE_MAX_BYTES,
  FORM_STATE_MAX_BYTES,
  hasMatchingLocalA2uiDraft,
  readLocalA2uiDraft,
  resolveSurfaceDataModel,
  writeLocalA2uiDraft,
  type A2uiDraft
} from './draft-storage';
import type { PostA2uiActionResult, RemoteA2uiState, RemoteA2uiSurfaceSnapshot } from './actions';
import type { A2uiComponent, ActionPayload, SurfaceDraftPayload, SurfaceState } from './types';

const DEFAULT_SCOPE: BindingScope = {};

interface SurfaceProps {
  state: SurfaceState;
  sessionId: string;
  /** Server-persisted draft (optional); only used when its revision matches `state.dataRevision`. */
  serverDraft?: A2uiDraft;
}

const DRAFT_DEBOUNCE_MS = 350;

function matchesSubmitted(
  submitted: { rev: number; gen: number; model: Record<string, unknown> } | null,
  rev: number,
  gen: number
): submitted is { rev: number; gen: number; model: Record<string, unknown> } {
  if (!submitted) return false;
  return submitted.gen === gen && submitted.rev > rev;
}

function matchesRemoteSurface(
  remote: RemoteA2uiSurfaceSnapshot | undefined,
  rev: number,
  gen: number
): remote is RemoteA2uiSurfaceSnapshot {
  if (!remote) return false;
  return remote.generation === gen && remote.dataRevision >= rev;
}

export interface AuthoritativeServerSnapshot {
  base: Record<string, unknown>;
  rev: number;
  assistantRev?: number;
}

function remoteAssistantRevision(
  state: SurfaceState,
  remote: RemoteA2uiSurfaceSnapshot
): number | undefined {
  if (typeof remote.assistantRevision === 'number') return remote.assistantRevision;
  return remote.dataRevision === state.dataRevision ? state.assistantRevision : undefined;
}

function pickAuthoritativeServer(
  state: SurfaceState,
  remoteSurface?: RemoteA2uiSurfaceSnapshot
): AuthoritativeServerSnapshot {
  const gen = state.generation ?? 0;
  if (matchesRemoteSurface(remoteSurface, state.dataRevision, gen)) {
    return {
      base: remoteSurface.dataModel,
      rev: remoteSurface.dataRevision,
      assistantRev: remoteAssistantRevision(state, remoteSurface)
    };
  }
  return { base: state.dataModel, rev: state.dataRevision, assistantRev: state.assistantRevision };
}

export function pickBaseModel(
  state: SurfaceState,
  submitted: { rev: number; gen: number; model: Record<string, unknown> } | null,
  remoteSurface?: RemoteA2uiSurfaceSnapshot
): { base: Record<string, unknown>; rev: number } {
  const gen = state.generation ?? 0;
  const server = pickAuthoritativeServer(state, remoteSurface);
  if (matchesSubmitted(submitted, server.rev, gen)) {
    return { base: submitted.model, rev: submitted.rev };
  }
  return { base: server.base, rev: server.rev };
}

function resolveFor(
  sessionId: string,
  state: SurfaceState,
  serverDraft: A2uiDraft | undefined,
  submitted: { rev: number; gen: number; model: Record<string, unknown> } | null,
  remoteSurface?: RemoteA2uiSurfaceSnapshot
): Record<string, unknown> {
  const gen = state.generation ?? 0;
  const local = readLocalA2uiDraft(sessionId, state.surfaceId);
  const picked = pickBaseModel(state, submitted, remoteSurface);
  return resolveSurfaceDataModel(picked.base, picked.rev, local, serverDraft, gen);
}

function applyPointer(prev: Record<string, unknown>, path: string, value: unknown): Record<string, unknown> {
  const updated = setAtPointer(prev, path, value);
  return (updated && typeof updated === 'object' ? updated : prev) as Record<string, unknown>;
}

async function sendDraft(sessionId: string, payload: SurfaceDraftPayload, signal: AbortSignal): Promise<void> {
  try {
    const mod = await import('./actions');
    await mod.putA2uiDraft(sessionId, payload, signal);
  } catch {
    // Best-effort: the local draft already survives a refresh.
  }
}

function scheduleDraftPut(
  prev: ReturnType<typeof setTimeout> | undefined,
  abortRef: { current: AbortController | undefined },
  sessionId: string,
  payload: SurfaceDraftPayload
): ReturnType<typeof setTimeout> {
  if (prev) clearTimeout(prev);
  return setTimeout(() => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    void sendDraft(sessionId, payload, ctrl.signal);
  }, DRAFT_DEBOUNCE_MS);
}

async function loadRemoteState(
  sessionId: string,
  surfaceId: string,
  signal: AbortSignal
): Promise<RemoteA2uiState | undefined> {
  try {
    const mod = await import('./actions');
    return await mod.fetchServerA2uiState(sessionId, surfaceId, signal);
  } catch {
    return undefined;
  }
}

function draftPayload(
  surfaceId: string,
  dataRevision: number,
  generation: number,
  dataModel: Record<string, unknown>,
  baseModel: Record<string, unknown>
): SurfaceDraftPayload {
  return {
    surfaceId,
    dataRevision,
    ...(generation > 0 ? { generation } : {}),
    dataModel: boundClientFormState(dataModel, DRAFT_STATE_MAX_BYTES, baseModel)
  };
}

function shouldFetchRemoteState(serverDraft: A2uiDraft | undefined, sessionId: string): boolean {
  return !serverDraft && Boolean(sessionId);
}

function maybeAdoptRemoteDraft(
  draft: A2uiDraft | undefined,
  hasLocalDraft: boolean,
  setFetchedDraft: (draft: A2uiDraft | undefined) => void
): void {
  if (!hasLocalDraft && draft) setFetchedDraft(draft);
}

function applyRemoteHydration(
  remote: RemoteA2uiState | undefined,
  aborted: boolean,
  hasLocalDraft: boolean,
  setFetchedDraft: (draft: A2uiDraft | undefined) => void,
  setFetchedSurface: (surface: RemoteA2uiSurfaceSnapshot | undefined) => void
): void {
  if (aborted || !remote) return;
  if (remote.surface) setFetchedSurface(remote.surface);
  maybeAdoptRemoteDraft(remote.draft, hasLocalDraft, setFetchedDraft);
}

interface PendingSubmit {
  seqAtSubmit: number;
  targetRev: number;
  gen: number;
}

interface DraftMeta {
  sessionId: string;
  surfaceId: string;
  generation: number;
}

interface DraftTracker {
  settledRev: number;
  assistantRev: number;
  inFlight: number;
  batchBaseRev: number;
  batchSucceeded: number;
  batchHadDirty: boolean;
  lastSubmitSeq: number;
  submitOrder: number;
  latestCommitRev: number;
  ownCommittedRevs: Set<number>;
  inFlightModels: Map<number, Record<string, unknown>>;
}

export function createDraftTracker(rev: number, assistantRev = rev): DraftTracker {
  return {
    settledRev: rev,
    assistantRev,
    inFlight: 0,
    batchBaseRev: rev,
    batchSucceeded: 0,
    batchHadDirty: false,
    lastSubmitSeq: 0,
    submitOrder: 0,
    latestCommitRev: rev,
    ownCommittedRevs: new Set<number>(),
    inFlightModels: new Map<number, Record<string, unknown>>()
  };
}

function resetDraftTracker(
  tracker: DraftTracker,
  rev: number,
  assistantRev: number,
  submittedRef: { current: { rev: number; gen: number; model: Record<string, unknown> } | null },
  pendingRef: { current: PendingSubmit | null }
): void {
  tracker.settledRev = rev;
  tracker.assistantRev = assistantRev;
  tracker.inFlight = 0;
  tracker.batchBaseRev = rev;
  tracker.batchSucceeded = 0;
  tracker.batchHadDirty = false;
  tracker.lastSubmitSeq = 0;
  tracker.submitOrder = 0;
  tracker.latestCommitRev = rev;
  tracker.ownCommittedRevs.clear();
  tracker.inFlightModels.clear();
  submittedRef.current = null;
  pendingRef.current = null;
}

function sameModelSnapshot(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  if (a === b) return true;
  return JSON.stringify(a) === JSON.stringify(b);
}

function countOwnedUpTo(ownCommittedRevs: ReadonlySet<number>, rev: number): number {
  let count = 0;
  for (const r of ownCommittedRevs) {
    if (r <= rev) count += 1;
  }
  return count;
}

function matchesAnyInFlightModel(
  inFlightModels: ReadonlyMap<number, Record<string, unknown>> | undefined,
  base: Record<string, unknown> | undefined
): number {
  if (!inFlightModels || !base) return 0;
  for (const model of inFlightModels.values()) {
    if (sameModelSnapshot(model, base)) return 1;
  }
  return 0;
}

function resolveAssistantRev(
  explicitAssistantRev: number | undefined,
  totalRev: number,
  tracker?: DraftTracker,
  serverBase?: Record<string, unknown>
): number {
  if (typeof explicitAssistantRev === 'number') return explicitAssistantRev;
  const owned = tracker ? countOwnedUpTo(tracker.ownCommittedRevs, totalRev) : 0;
  const pendingMatch = owned < totalRev ? matchesAnyInFlightModel(tracker?.inFlightModels, serverBase) : 0;
  return Math.max(0, totalRev - owned - pendingMatch);
}

function currentServerAssistantRev(
  tracker: DraftTracker,
  authServer: AuthoritativeServerSnapshot
): number {
  const fromAuth = resolveAssistantRev(authServer.assistantRev, authServer.rev, tracker, authServer.base);
  return Math.max(tracker.assistantRev, fromAuth);
}

export function advanceSettledFloor(tracker: DraftTracker, rev: number): void {
  if (rev > tracker.settledRev) tracker.settledRev = rev;
  if (rev > tracker.latestCommitRev) tracker.latestCommitRev = rev;
}

function advanceAssistantFloor(tracker: DraftTracker, assistantRev: number): void {
  if (assistantRev > tracker.assistantRev) tracker.assistantRev = assistantRev;
}

function ensureBatchBase(tracker: DraftTracker, stateRev: number): void {
  if (tracker.inFlight > 0) return;
  tracker.batchBaseRev = Math.max(tracker.settledRev, stateRev);
  tracker.batchSucceeded = 0;
  tracker.batchHadDirty = false;
}

export function beginTrackedSubmit(
  tracker: DraftTracker,
  pendingRef: { current: PendingSubmit | null },
  editSeq: number,
  stateRev: number,
  generation: number
): number {
  ensureBatchBase(tracker, stateRev);
  tracker.inFlight += 1;
  tracker.lastSubmitSeq = editSeq;
  tracker.submitOrder += 1;
  const seqAtSubmit = pendingRef.current ? pendingRef.current.seqAtSubmit : editSeq;
  const targetRev = tracker.batchBaseRev + tracker.batchSucceeded + tracker.inFlight;
  pendingRef.current = { seqAtSubmit, targetRev, gen: generation };
  return tracker.submitOrder;
}

function matchesServerActionGen(res: PostA2uiActionResult | void, generation: number): number | undefined {
  if (!res || typeof res.dataRevision !== 'number') return undefined;
  return (res.generation ?? 0) === generation ? res.dataRevision : undefined;
}

export interface SettledRevOutcome {
  commitRev: number;
  settledRev: number;
}

export function activateSurfaceLife(lifeRef: { current: number }): void {
  if (lifeRef.current <= 0) lifeRef.current = -lifeRef.current + 1;
}

export function bumpSurfaceLife(lifeRef: { current: number }): void {
  lifeRef.current = lifeRef.current > 0 ? lifeRef.current + 1 : lifeRef.current - 1;
}

export function disposeSurfaceLife(lifeRef: { current: number }): void {
  lifeRef.current = -Math.abs(lifeRef.current);
}

export function isLiveSubmitLife(currentLife: number, submitLife: number): boolean {
  return submitLife > 0 && currentLife === submitLife;
}

function canAdoptLatestSurface(
  authRev: number,
  generation: number,
  latest: RemoteA2uiSurfaceSnapshot | undefined
): latest is RemoteA2uiSurfaceSnapshot {
  if (!latest || latest.generation !== generation) return false;
  return latest.dataRevision > authRev;
}

function pickLatestServer(
  authServer: AuthoritativeServerSnapshot,
  generation: number,
  res?: PostA2uiActionResult | void
): { server: AuthoritativeServerSnapshot; adopted?: RemoteA2uiSurfaceSnapshot } {
  const latest = res ? res.latestSurface : undefined;
  if (!canAdoptLatestSurface(authServer.rev, generation, latest)) return { server: authServer };
  return {
    server: { base: latest.dataModel, rev: latest.dataRevision, assistantRev: latest.assistantRevision },
    adopted: latest
  };
}

export function mergePostLatestServer(
  authServer: AuthoritativeServerSnapshot,
  generation: number,
  res?: PostA2uiActionResult | void,
  onLatestSurface?: (next: RemoteA2uiSurfaceSnapshot) => void
): AuthoritativeServerSnapshot {
  const picked = pickLatestServer(authServer, generation, res);
  if (picked.adopted && onLatestSurface) onLatestSurface(picked.adopted);
  return picked.server;
}

export function settleActionRevision(
  tracker: DraftTracker,
  authRev: number,
  generation: number,
  res?: PostA2uiActionResult | void
): SettledRevOutcome {
  tracker.batchSucceeded += 1;
  const serverRev = matchesServerActionGen(res, generation);
  const commitRev = serverRev ?? (tracker.batchBaseRev + tracker.batchSucceeded);
  tracker.ownCommittedRevs.add(commitRev);
  const settledRev = Math.max(tracker.settledRev, authRev, commitRev);
  tracker.settledRev = settledRev;
  if (tracker.inFlight === 0) {
    tracker.batchSucceeded = 0;
    tracker.batchHadDirty = false;
  }
  return { commitRev, settledRev };
}

export function computeNextSettledRev(
  tracker: DraftTracker,
  authRev: number,
  generation: number,
  res?: PostA2uiActionResult | void
): number {
  return settleActionRevision(tracker, authRev, generation, res).settledRev;
}

function resGenOf(res: PostA2uiActionResult): number {
  return typeof res.generation === 'number' ? res.generation : 0;
}

function readConfirmedServerModel(
  res: PostA2uiActionResult | void,
  generation: number
): Record<string, unknown> | undefined {
  if (!res || !res.dataModel) return undefined;
  return resGenOf(res) === generation ? res.dataModel : undefined;
}

export function optimisticConfirmedModel(
  baseModel: Record<string, unknown>,
  snapshotModel: Record<string, unknown>,
  generation: number,
  res?: PostA2uiActionResult | void
): Record<string, unknown> {
  const server = readConfirmedServerModel(res, generation);
  if (server) return server;
  const patch = boundClientFormState(snapshotModel, FORM_STATE_MAX_BYTES - 128, baseModel);
  return resolveSurfaceDataModel(baseModel, 0, { dataRevision: 0, dataModel: patch });
}

function clearSupersededSubmitted(
  commitRev: number,
  authServer: { base: Record<string, unknown>; rev: number },
  submittedRef: { current: { rev: number; gen: number; model: Record<string, unknown> } | null },
  baseModelRef: { current: Record<string, unknown> }
): boolean {
  if (commitRev > authServer.rev) return false;
  if (!submittedRef.current || submittedRef.current.rev <= authServer.rev) {
    submittedRef.current = null;
    baseModelRef.current = authServer.base;
  }
  return true;
}

export function applySettledActionModel(
  tracker: DraftTracker,
  commitRev: number,
  authServer: { base: Record<string, unknown>; rev: number },
  generation: number,
  snapshotModel: Record<string, unknown>,
  submittedRef: { current: { rev: number; gen: number; model: Record<string, unknown> } | null },
  baseModelRef: { current: Record<string, unknown> },
  res?: PostA2uiActionResult | void
): void {
  if (clearSupersededSubmitted(commitRev, authServer, submittedRef, baseModelRef)) return;
  if (commitRev < tracker.latestCommitRev) return;
  tracker.latestCommitRev = commitRev;
  const confirmed = optimisticConfirmedModel(baseModelRef.current, snapshotModel, generation, res);
  submittedRef.current = { rev: commitRev, gen: generation, model: confirmed };
  baseModelRef.current = confirmed;
}

export function syncDraftOnModelChange(
  isDirty: boolean,
  inFlight: number,
  meta: DraftMeta,
  rev: number,
  dataModel: Record<string, unknown>,
  baseModel: Record<string, unknown>,
  timer: { current: ReturnType<typeof setTimeout> | undefined },
  abortRef: { current: AbortController | undefined }
): void {
  if (!isDirty) return;
  writeLocalA2uiDraft(meta.sessionId, meta.surfaceId, rev, dataModel, meta.generation);
  if (inFlight > 0) return;
  const payload = draftPayload(meta.surfaceId, rev, meta.generation, dataModel, baseModel);
  timer.current = scheduleDraftPut(timer.current, abortRef, meta.sessionId, payload);
}

function finalizeEditedSuccess(
  inFlight: number,
  meta: DraftMeta,
  nextRev: number,
  editedModel: Record<string, unknown>,
  baseModel: Record<string, unknown>,
  dirtyRef: { current: boolean },
  setDataModel: (model: Record<string, unknown>) => void,
  persistDraftAt: (rev: number, model: Record<string, unknown>, baseOverride?: Record<string, unknown>) => void
): void {
  dirtyRef.current = true;
  setDataModel(editedModel);
  if (inFlight > 0) {
    writeLocalA2uiDraft(meta.sessionId, meta.surfaceId, nextRev, editedModel, meta.generation);
    return;
  }
  persistDraftAt(nextRev, editedModel, baseModel);
}

export interface DraftPointerOp {
  path: string;
  value: unknown;
}

export function recordDraftPointerOp(
  ops: readonly DraftPointerOp[],
  path: string,
  value: unknown
): DraftPointerOp[] {
  const next = ops.filter((op) => op.path !== path);
  next.push({ path, value });
  return next;
}

export function replayDraftPointerOps(
  base: Record<string, unknown>,
  ops: readonly DraftPointerOp[]
): Record<string, unknown> {
  let next = base;
  for (const op of ops) next = applyPointer(next, op.path, op.value);
  return next;
}

export function computeEditMaxOwnRev(
  settledRev: number,
  pending: PendingSubmit | null,
  generation: number
): number {
  const targetRev = pending && pending.gen === generation ? pending.targetRev : 0;
  return Math.max(settledRev, targetRev);
}

export function isEditSupersededByServer(
  serverRev: number,
  editMaxOwnRev: number,
  commitRev: number
): boolean {
  return serverRev > Math.max(editMaxOwnRev, commitRev);
}

function canApplyCleanBaseWhileInFlight(
  inFlight: number,
  settledRev: number,
  pending: PendingSubmit | null
): boolean {
  if (inFlight === 0) return true;
  return settledRev >= (pending ? pending.targetRev : 0);
}

export function rebaseDirtyModel(
  dirtyBase: Record<string, unknown>,
  editedModel: Record<string, unknown>,
  nextBase: Record<string, unknown>
): Record<string, unknown> {
  const patch = boundClientFormState(editedModel, DRAFT_STATE_MAX_BYTES, dirtyBase);
  return resolveSurfaceDataModel(nextBase, 0, { dataRevision: 0, dataModel: patch });
}

export function finalizeCleanSuccess(
  inFlight: number,
  meta: DraftMeta,
  settledRev: number,
  dirtyRef: { current: boolean },
  confirmedBase: Record<string, unknown>,
  userEditedRef: { current: Record<string, unknown> },
  setDataModel: (model: Record<string, unknown>) => void,
  pending: PendingSubmit | null = null
): void {
  if (!canApplyCleanBaseWhileInFlight(inFlight, settledRev, pending)) return;
  dirtyRef.current = false;
  clearLocalA2uiDraftUpTo(meta.sessionId, meta.surfaceId, settledRev, meta.generation);
  userEditedRef.current = confirmedBase;
  setDataModel(confirmedBase);
}

function effectiveDraftRevision(
  dataRevision: number,
  floorRev: number,
  fetchedSurface: RemoteA2uiSurfaceSnapshot | undefined
): number {
  return Math.max(dataRevision, floorRev, fetchedSurface ? fetchedSurface.dataRevision : 0);
}

function cancelPendingDraftPut(
  timer: { current: ReturnType<typeof setTimeout> | undefined },
  abortRef: { current: AbortController | undefined }
): void {
  clearTimeout(timer.current);
  abortRef.current?.abort();
}

function updateRemainingPendingTarget(
  tracker: DraftTracker,
  pendingRef: { current: PendingSubmit | null }
): void {
  const cur = pendingRef.current;
  if (!cur) return;
  const targetRev = tracker.batchBaseRev + tracker.batchSucceeded + tracker.inFlight;
  pendingRef.current = { ...cur, targetRev };
}

function decrementInFlight(
  tracker: DraftTracker,
  pendingRef: { current: PendingSubmit | null },
  clearSucceeded: boolean
): void {
  tracker.inFlight = Math.max(0, tracker.inFlight - 1);
  if (tracker.inFlight !== 0) {
    updateRemainingPendingTarget(tracker, pendingRef);
    return;
  }
  pendingRef.current = null;
  if (clearSucceeded) tracker.batchSucceeded = 0;
}

async function invokeTrackedAction(
  sendAction: (sessionId: string, payload: ActionPayload) => Promise<PostA2uiActionResult | void>,
  sessionId: string,
  payload: ActionPayload
): Promise<{ ok: true; res: PostA2uiActionResult | void } | { ok: false }> {
  try {
    return { ok: true, res: await sendAction(sessionId, payload) };
  } catch {
    return { ok: false };
  }
}

export interface SubmittedActionCapture {
  wasDirty: boolean;
  submitBaseRev: number;
  submitAssistantRev: number;
  submitOrder: number;
  priorDirtyBase: Record<string, unknown>;
}

export interface TrackedSubmitContext {
  sessionId: string;
  generation: number;
  lifeRef: { current: number };
  tracker: DraftTracker;
  pendingSubmitRef: { current: PendingSubmit | null };
  dirtyBaseModelRef?: { current: Record<string, unknown> };
  unsubmittedOpsRef?: { current: DraftPointerOp[] };
  editSeqRef: { current: number };
  dirtyRef: { current: boolean };
  authServerRef: { current: AuthoritativeServerSnapshot };
  timer: { current: ReturnType<typeof setTimeout> | undefined };
  inflightAbort: { current: AbortController | undefined };
  sendAction: (sessionId: string, payload: ActionPayload) => Promise<PostA2uiActionResult | void>;
  onSuccess: (snapshotModel: Record<string, unknown>, res?: PostA2uiActionResult | void) => void;
  onFailure: (
    wasDirty: boolean,
    snapshotModel: Record<string, unknown>,
    capture?: SubmittedActionCapture
  ) => void;
}

function clearSubmittedPointerOps(opsRef: { current: DraftPointerOp[] } | undefined): void {
  if (opsRef) opsRef.current = [];
}

function markBatchDirty(tracker: DraftTracker, rawWasDirty: boolean): boolean {
  if (rawWasDirty) tracker.batchHadDirty = true;
  return tracker.batchHadDirty;
}

function captureSubmitState(
  ctx: TrackedSubmitContext,
  snapshotModel: Record<string, unknown>
): SubmittedActionCapture {
  const rawWasDirty = ctx.dirtyRef.current;
  const submitBaseRev = Math.max(ctx.tracker.settledRev, ctx.authServerRef.current.rev);
  const submitAssistantRev = currentServerAssistantRev(ctx.tracker, ctx.authServerRef.current);
  const priorDirtyBase = ctx.dirtyBaseModelRef ? ctx.dirtyBaseModelRef.current : ctx.authServerRef.current.base;
  const submitOrder = beginTrackedSubmit(
    ctx.tracker,
    ctx.pendingSubmitRef,
    ctx.editSeqRef.current,
    ctx.authServerRef.current.rev,
    ctx.generation
  );
  ctx.tracker.inFlightModels.set(submitOrder, snapshotModel);
  const wasDirty = markBatchDirty(ctx.tracker, rawWasDirty);
  ctx.dirtyRef.current = false;
  if (ctx.dirtyBaseModelRef) ctx.dirtyBaseModelRef.current = snapshotModel;
  clearSubmittedPointerOps(ctx.unsubmittedOpsRef);
  return { wasDirty, submitBaseRev, submitAssistantRev, submitOrder, priorDirtyBase };
}

export async function executeTrackedActionSubmit(
  ctx: TrackedSubmitContext,
  payload: ActionPayload,
  snapshotModel: Record<string, unknown>
): Promise<void> {
  const submitLife = ctx.lifeRef.current;
  if (submitLife <= 0) return;
  const capture = captureSubmitState(ctx, snapshotModel);
  cancelPendingDraftPut(ctx.timer, ctx.inflightAbort);
  try {
    const outcome = await invokeTrackedAction(ctx.sendAction, ctx.sessionId, payload);
    if (!isLiveSubmitLife(ctx.lifeRef.current, submitLife)) return;
    decrementInFlight(ctx.tracker, ctx.pendingSubmitRef, !outcome.ok);
    if (outcome.ok) {
      ctx.onSuccess(snapshotModel, outcome.res);
      return;
    }
    ctx.onFailure(capture.wasDirty, snapshotModel, capture);
  } finally {
    ctx.tracker.inFlightModels.delete(capture.submitOrder);
  }
}

export interface PostFailureSettleDeps {
  tracker: DraftTracker;
  meta: DraftMeta;
  pendingSubmitRef: { current: PendingSubmit | null };
  authServerRef: { current: AuthoritativeServerSnapshot };
  stateRevRef: { current: number };
  baseModelRef: { current: Record<string, unknown> };
  dirtyBaseModelRef: { current: Record<string, unknown> };
  userEditedModelRef: { current: Record<string, unknown> };
  editMaxOwnRevRef: { current: number };
  editServerRevRef: { current: number };
  editAssistantRevRef?: { current: number };
  editSeqRef: { current: number };
  dirtyRef: { current: boolean };
  setDataModel: (model: Record<string, unknown>) => void;
  persistDraftAt: (rev: number, model: Record<string, unknown>, baseOverride?: Record<string, unknown>) => void;
}

function currentKnownRevision(deps: PostFailureSettleDeps): number {
  return Math.max(deps.tracker.settledRev, deps.authServerRef.current.rev, deps.stateRevRef.current);
}

function hasUnownedRevisionSince(
  ownCommittedRevs: ReadonlySet<number>,
  fromRev: number,
  currentRev: number
): boolean {
  if (currentRev <= fromRev) return false;
  for (let r = fromRev + 1; r <= currentRev; r += 1) {
    if (!ownCommittedRevs.has(r)) return true;
  }
  return false;
}

function maxPossibleBatchOwnRev(tracker: DraftTracker): number {
  return tracker.batchBaseRev + tracker.batchSucceeded + tracker.inFlight;
}

function isFailureSuperseded(
  deps: PostFailureSettleDeps,
  capture: SubmittedActionCapture,
  currentRev: number,
  currentAssistantRev: number
): boolean {
  if (currentAssistantRev > capture.submitAssistantRev) return true;
  if (currentRev <= maxPossibleBatchOwnRev(deps.tracker)) return false;
  return hasUnownedRevisionSince(deps.tracker.ownCommittedRevs, capture.submitBaseRev, currentRev);
}

function shouldClearTentativeDraftOnFailure(
  deps: PostFailureSettleDeps,
  currentRev: number,
  currentAssistantRev: number
): boolean {
  if (deps.editAssistantRevRef && currentAssistantRev > deps.editAssistantRevRef.current) return true;
  if (deps.editServerRevRef.current >= currentRev) return false;
  return currentRev > maxPossibleBatchOwnRev(deps.tracker);
}

function clearSupersededFailureDraft(deps: PostFailureSettleDeps, currentRev: number): void {
  const { meta } = deps;
  deps.dirtyRef.current = false;
  deps.editSeqRef.current = deps.tracker.lastSubmitSeq;
  clearLocalA2uiDraftUpTo(meta.sessionId, meta.surfaceId, currentRev, meta.generation);
  deps.dirtyBaseModelRef.current = deps.baseModelRef.current;
  deps.userEditedModelRef.current = deps.baseModelRef.current;
  deps.setDataModel(deps.baseModelRef.current);
}

function handleSupersededPostFailure(
  deps: PostFailureSettleDeps,
  currentRev: number,
  currentAssistantRev: number
): void {
  if (!deps.dirtyRef.current) return;
  if (shouldClearTentativeDraftOnFailure(deps, currentRev, currentAssistantRev)) {
    clearSupersededFailureDraft(deps, currentRev);
    return;
  }
  if (deps.tracker.inFlight === 0) {
    deps.persistDraftAt(currentRev, deps.userEditedModelRef.current, deps.baseModelRef.current);
  }
}

function flushOlderBatchFailure(deps: PostFailureSettleDeps, currentRev: number): void {
  if (deps.tracker.inFlight !== 0 || !deps.dirtyRef.current) return;
  deps.dirtyBaseModelRef.current = deps.baseModelRef.current;
  deps.persistDraftAt(currentRev, deps.userEditedModelRef.current, deps.baseModelRef.current);
}

function composeFailedRestoredModel(
  deps: PostFailureSettleDeps,
  snapshotModel: Record<string, unknown>,
  editedAfterSubmit: boolean
): Record<string, unknown> {
  if (!editedAfterSubmit) return snapshotModel;
  return rebaseDirtyModel(snapshotModel, deps.userEditedModelRef.current, snapshotModel);
}

function rebaseRestoredForRevision(
  currentRev: number,
  capture: SubmittedActionCapture,
  currentBase: Record<string, unknown>,
  restoredAtSubmit: Record<string, unknown>
): Record<string, unknown> {
  if (currentRev <= capture.submitBaseRev) return restoredAtSubmit;
  return rebaseDirtyModel(capture.priorDirtyBase, restoredAtSubmit, currentBase);
}

function bumpEditSeqIfNeeded(editSeqRef: { current: number }, lastSubmitSeq: number): void {
  if (editSeqRef.current === lastSubmitSeq) editSeqRef.current += 1;
}

function nextDirtyBaseOnFailure(
  deps: PostFailureSettleDeps,
  capture: SubmittedActionCapture
): Record<string, unknown> {
  return deps.tracker.inFlight > 0 ? capture.priorDirtyBase : deps.baseModelRef.current;
}

function nextEditServerRevOnFailure(
  deps: PostFailureSettleDeps,
  capture: SubmittedActionCapture,
  currentRev: number
): number {
  return deps.tracker.inFlight > 0 ? capture.submitBaseRev : currentRev;
}

function hasNothingToRestoreOnFailure(wasDirty: boolean, editedAfter: boolean): boolean {
  return !wasDirty && !editedAfter;
}

function finalizeIdenticalFailedModel(deps: PostFailureSettleDeps, currentRev: number): void {
  deps.dirtyBaseModelRef.current = deps.baseModelRef.current;
  if (deps.tracker.inFlight !== 0) return;
  deps.dirtyRef.current = false;
  clearLocalA2uiDraftUpTo(deps.meta.sessionId, deps.meta.surfaceId, currentRev, deps.meta.generation);
}

function persistFailedDraftRestore(
  deps: PostFailureSettleDeps,
  capture: SubmittedActionCapture,
  currentRev: number,
  currentAssistantRev: number,
  restored: Record<string, unknown>
): void {
  const { meta } = deps;
  deps.dirtyRef.current = true;
  deps.dirtyBaseModelRef.current = nextDirtyBaseOnFailure(deps, capture);
  bumpEditSeqIfNeeded(deps.editSeqRef, deps.tracker.lastSubmitSeq);
  deps.editMaxOwnRevRef.current = computeEditMaxOwnRev(currentRev, deps.pendingSubmitRef.current, meta.generation);
  deps.editServerRevRef.current = nextEditServerRevOnFailure(deps, capture, currentRev);
  if (deps.editAssistantRevRef) deps.editAssistantRevRef.current = currentAssistantRev;
  deps.userEditedModelRef.current = restored;
  deps.setDataModel(restored);
  writeLocalA2uiDraft(meta.sessionId, meta.surfaceId, currentRev, restored, meta.generation);
  if (deps.tracker.inFlight === 0) deps.persistDraftAt(currentRev, restored, deps.baseModelRef.current);
}

export function settleTrackedPostFailure(
  deps: PostFailureSettleDeps,
  snapshotModel: Record<string, unknown>,
  capture: SubmittedActionCapture
): void {
  const currentRev = currentKnownRevision(deps);
  const currentAssistantRev = currentServerAssistantRev(deps.tracker, deps.authServerRef.current);
  if (isFailureSuperseded(deps, capture, currentRev, currentAssistantRev)) {
    handleSupersededPostFailure(deps, currentRev, currentAssistantRev);
    return;
  }
  if (capture.submitOrder < deps.tracker.submitOrder) {
    flushOlderBatchFailure(deps, currentRev);
    return;
  }
  const editedAfter = deps.editSeqRef.current !== deps.tracker.lastSubmitSeq;
  if (hasNothingToRestoreOnFailure(capture.wasDirty, editedAfter)) {
    deps.dirtyBaseModelRef.current = deps.baseModelRef.current;
    return;
  }
  const atSubmit = composeFailedRestoredModel(deps, snapshotModel, editedAfter);
  const restored = rebaseRestoredForRevision(currentRev, capture, deps.baseModelRef.current, atSubmit);
  if (sameModelSnapshot(restored, deps.baseModelRef.current)) {
    finalizeIdenticalFailedModel(deps, currentRev);
    return;
  }
  persistFailedDraftRestore(deps, capture, currentRev, currentAssistantRev, restored);
}

export interface PostSuccessSettleDeps {
  tracker: DraftTracker;
  meta: DraftMeta;
  pendingSubmitRef: { current: PendingSubmit | null };
  authServerRef: { current: AuthoritativeServerSnapshot };
  submittedRef: { current: { rev: number; gen: number; model: Record<string, unknown> } | null };
  baseModelRef: { current: Record<string, unknown> };
  dirtyBaseModelRef?: { current: Record<string, unknown> };
  userEditedModelRef: { current: Record<string, unknown> };
  unsubmittedOpsRef?: { current: DraftPointerOp[] };
  editMaxOwnRevRef: { current: number };
  editServerRevRef?: { current: number };
  editAssistantRevRef?: { current: number };
  editSeqRef: { current: number };
  dirtyRef: { current: boolean };
  onLatestSurface?: (next: RemoteA2uiSurfaceSnapshot) => void;
  onFloorRev: (rev: number) => void;
  setDataModel: (model: Record<string, unknown>) => void;
  persistDraftAt: (rev: number, model: Record<string, unknown>, baseOverride?: Record<string, unknown>) => void;
}

function readOptionalDirtyBase(
  dirtyBaseRef: { current: Record<string, unknown> } | undefined,
  fallbackBaseRef: { current: Record<string, unknown> }
): Record<string, unknown> {
  return dirtyBaseRef ? dirtyBaseRef.current : fallbackBaseRef.current;
}

function writeOptionalDirtyBase(
  dirtyBaseRef: { current: Record<string, unknown> } | undefined,
  base: Record<string, unknown>
): void {
  if (dirtyBaseRef) dirtyBaseRef.current = base;
}

function isPostEditSuperseded(
  deps: PostSuccessSettleDeps,
  server: AuthoritativeServerSnapshot,
  serverAssistantRev: number,
  commitRev: number
): boolean {
  if (deps.editAssistantRevRef && serverAssistantRev > deps.editAssistantRevRef.current) return true;
  return isEditSupersededByServer(server.rev, deps.editMaxOwnRevRef.current, commitRev);
}

function updatePreservedEditRevs(
  deps: PostSuccessSettleDeps,
  settledRev: number,
  assistantRev: number
): void {
  deps.editMaxOwnRevRef.current = Math.max(deps.editMaxOwnRevRef.current, settledRev);
  if (deps.editServerRevRef) deps.editServerRevRef.current = settledRev;
  if (deps.editAssistantRevRef) deps.editAssistantRevRef.current = assistantRev;
}

function hasActiveUnsubmittedEdit(
  deps: PostSuccessSettleDeps,
  server: AuthoritativeServerSnapshot,
  serverAssistantRev: number,
  commitRev: number
): boolean {
  if (!deps.dirtyRef.current || deps.editSeqRef.current === deps.tracker.lastSubmitSeq) return false;
  if (!isPostEditSuperseded(deps, server, serverAssistantRev, commitRev)) return true;
  clearSubmittedPointerOps(deps.unsubmittedOpsRef);
  deps.dirtyRef.current = false;
  deps.editSeqRef.current = deps.tracker.lastSubmitSeq;
  return false;
}

function notifyAdoptedLatestSurface(
  adopted: RemoteA2uiSurfaceSnapshot | undefined,
  onLatestSurface?: (next: RemoteA2uiSurfaceSnapshot) => void
): void {
  if (adopted && onLatestSurface) onLatestSurface(adopted);
}

function resolveRebasedPostEdit(
  deps: PostSuccessSettleDeps,
  priorDirtyBase: Record<string, unknown>,
  server: AuthoritativeServerSnapshot,
  commitRev: number,
  settledRev: number
): Record<string, unknown> | undefined {
  if (!hasActiveUnsubmittedEdit(deps, server, deps.tracker.assistantRev, commitRev)) return undefined;
  const rebased = rebaseDirtyModel(priorDirtyBase, deps.userEditedModelRef.current, deps.baseModelRef.current);
  if (sameModelSnapshot(rebased, deps.baseModelRef.current)) {
    clearSubmittedPointerOps(deps.unsubmittedOpsRef);
    deps.dirtyRef.current = false;
    deps.editSeqRef.current = deps.tracker.lastSubmitSeq;
    return undefined;
  }
  updatePreservedEditRevs(deps, settledRev, deps.tracker.assistantRev);
  return rebased;
}

export function settleTrackedPostSuccess(
  deps: PostSuccessSettleDeps,
  snapshotModel: Record<string, unknown>,
  res?: PostA2uiActionResult | void
): void {
  const { tracker, meta } = deps;
  const priorDirtyBase = readOptionalDirtyBase(deps.dirtyBaseModelRef, deps.baseModelRef);
  const { server, adopted } = pickLatestServer(deps.authServerRef.current, meta.generation, res);
  deps.authServerRef.current = server;
  const { commitRev, settledRev } = settleActionRevision(tracker, server.rev, meta.generation, res);
  const serverAssistantRev = resolveAssistantRev(server.assistantRev, server.rev, tracker, server.base);
  advanceAssistantFloor(tracker, serverAssistantRev);
  applySettledActionModel(
    tracker,
    commitRev,
    server,
    meta.generation,
    snapshotModel,
    deps.submittedRef,
    deps.baseModelRef,
    res
  );
  const rebased = resolveRebasedPostEdit(deps, priorDirtyBase, server, commitRev, settledRev);
  writeOptionalDirtyBase(deps.dirtyBaseModelRef, deps.baseModelRef.current);
  if (rebased) {
    deps.userEditedModelRef.current = rebased;
    notifyAdoptedLatestSurface(adopted, deps.onLatestSurface);
    deps.onFloorRev(settledRev);
    finalizeEditedSuccess(
      tracker.inFlight,
      meta,
      settledRev,
      rebased,
      deps.baseModelRef.current,
      deps.dirtyRef,
      deps.setDataModel,
      deps.persistDraftAt
    );
    return;
  }
  notifyAdoptedLatestSurface(adopted, deps.onLatestSurface);
  deps.onFloorRev(settledRev);
  finalizeCleanSuccess(
    tracker.inFlight,
    meta,
    settledRev,
    deps.dirtyRef,
    deps.baseModelRef.current,
    deps.userEditedModelRef,
    deps.setDataModel,
    deps.pendingSubmitRef.current
  );
}

function maxIncomingServerRevision(
  dataRevision: number,
  fetchedSurface: RemoteA2uiSurfaceSnapshot | undefined
): number {
  return Math.max(dataRevision, fetchedSurface ? fetchedSurface.dataRevision : 0);
}

function remoteHydrationTargetRev(settledRev: number, remote: RemoteA2uiState | undefined): number {
  const remoteRev = remote && remote.surface ? remote.surface.dataRevision : 0;
  return Math.max(settledRev, remoteRev);
}

export interface SurfaceFrameSyncDeps {
  sessionId: string;
  state: SurfaceState;
  activeServerDraft: A2uiDraft | undefined;
  fetchedSurface: RemoteA2uiSurfaceSnapshot | undefined;
  tracker: DraftTracker;
  pendingSubmitRef: { current: PendingSubmit | null };
  submittedRef: { current: { rev: number; gen: number; model: Record<string, unknown> } | null };
  baseModelRef: { current: Record<string, unknown> };
  dirtyBaseModelRef?: { current: Record<string, unknown> };
  userEditedModelRef: { current: Record<string, unknown> };
  unsubmittedOpsRef?: { current: DraftPointerOp[] };
  editMaxOwnRevRef: { current: number };
  editAssistantRevRef?: { current: number };
  editSeqRef: { current: number };
  dirtyRef: { current: boolean };
  setDataModel: (model: Record<string, unknown>) => void;
}

function pendingTargetForGen(pending: PendingSubmit | null, generation: number): number {
  return pending && pending.gen === generation ? pending.targetRev : 0;
}

function allowedDirtyRevision(
  editMaxOwnRev: number,
  pending: PendingSubmit | null,
  generation: number
): number {
  return Math.max(editMaxOwnRev, pendingTargetForGen(pending, generation));
}

function isFrameSupersededByAssistant(
  deps: SurfaceFrameSyncDeps,
  incomingAssistantRev: number | undefined
): boolean {
  if (incomingAssistantRev === undefined || !deps.editAssistantRevRef) return false;
  return incomingAssistantRev > deps.editAssistantRevRef.current;
}

export function shouldPreserveDirtyOnFrame(
  deps: SurfaceFrameSyncDeps,
  incomingRev: number,
  generation: number,
  incomingAssistantRev?: number
): boolean {
  if (!deps.dirtyRef.current) return false;
  if (isFrameSupersededByAssistant(deps, incomingAssistantRev)) return false;
  const allowed = allowedDirtyRevision(
    deps.editMaxOwnRevRef.current,
    deps.pendingSubmitRef.current,
    generation
  );
  return incomingRev <= allowed;
}

function pruneStrictlyOlderLocalDraft(
  sessionId: string,
  surfaceId: string,
  activeRev: number,
  generation: number
): void {
  if (activeRev > 0) clearLocalA2uiDraftUpTo(sessionId, surfaceId, activeRev - 1, generation);
}

function computeFrameAssistantRev(deps: SurfaceFrameSyncDeps): number {
  const server = pickAuthoritativeServer(deps.state, deps.fetchedSurface);
  const resolved = resolveAssistantRev(server.assistantRev, server.rev, deps.tracker, server.base);
  return Math.max(deps.tracker.assistantRev, resolved);
}

function tryApplyPreservedDirtyFrame(
  deps: SurfaceFrameSyncDeps,
  priorDirtyBase: Record<string, unknown>,
  picked: { base: Record<string, unknown>; rev: number },
  incomingRev: number,
  incomingAssistantRev: number,
  generation: number
): boolean {
  const rebased = rebaseDirtyModel(priorDirtyBase, deps.userEditedModelRef.current, picked.base);
  if (sameModelSnapshot(rebased, picked.base)) {
    clearLocalA2uiDraftUpTo(deps.sessionId, deps.state.surfaceId, picked.rev, generation);
    return false;
  }
  writeOptionalDirtyBase(deps.dirtyBaseModelRef, picked.base);
  advanceSettledFloor(deps.tracker, incomingRev);
  advanceAssistantFloor(deps.tracker, incomingAssistantRev);
  deps.userEditedModelRef.current = rebased;
  deps.setDataModel(rebased);
  writeLocalA2uiDraft(deps.sessionId, deps.state.surfaceId, picked.rev, rebased, generation);
  return true;
}

export function syncSurfaceFrame(deps: SurfaceFrameSyncDeps): void {
  const generation = deps.state.generation ?? 0;
  const priorDirtyBase = readOptionalDirtyBase(deps.dirtyBaseModelRef, deps.baseModelRef);
  const picked = pickBaseModel(deps.state, deps.submittedRef.current, deps.fetchedSurface);
  deps.baseModelRef.current = picked.base;
  const incomingRev = Math.max(
    maxIncomingServerRevision(deps.state.dataRevision, deps.fetchedSurface),
    picked.rev
  );
  const incomingAssistantRev = computeFrameAssistantRev(deps);
  if (
    shouldPreserveDirtyOnFrame(deps, incomingRev, generation, incomingAssistantRev) &&
    tryApplyPreservedDirtyFrame(deps, priorDirtyBase, picked, incomingRev, incomingAssistantRev, generation)
  ) {
    return;
  }
  deps.dirtyRef.current = false;
  clearSubmittedPointerOps(deps.unsubmittedOpsRef);
  pruneStrictlyOlderLocalDraft(deps.sessionId, deps.state.surfaceId, picked.rev, generation);
  deps.tracker.lastSubmitSeq = deps.editSeqRef.current;
  writeOptionalDirtyBase(deps.dirtyBaseModelRef, picked.base);
  deps.editMaxOwnRevRef.current = incomingRev;
  if (deps.editAssistantRevRef) deps.editAssistantRevRef.current = incomingAssistantRev;
  advanceSettledFloor(deps.tracker, incomingRev);
  advanceAssistantFloor(deps.tracker, incomingAssistantRev);
  const resolved = resolveFor(
    deps.sessionId,
    deps.state,
    deps.activeServerDraft,
    deps.submittedRef.current,
    deps.fetchedSurface
  );
  deps.userEditedModelRef.current = resolved;
  deps.setDataModel(resolved);
}

/** Local data model with draft restore (on mount / revision change) and debounced persistence. */
function useSurfaceDraft(state: SurfaceState, sessionId: string, serverDraft?: A2uiDraft) {
  const { surfaceId, dataRevision } = state;
  const generation = state.generation ?? 0;
  const initialAssistantRev = state.assistantRevision ?? dataRevision;
  const [floorRev, setFloorRev] = useState(0);
  const [fetchedDraft, setFetchedDraft] = useState<A2uiDraft | undefined>(undefined);
  const [fetchedSurface, setFetchedSurface] = useState<RemoteA2uiSurfaceSnapshot | undefined>(undefined);
  const activeServerDraft = serverDraft ?? fetchedDraft;
  const effectiveRevision = effectiveDraftRevision(dataRevision, floorRev, fetchedSurface);
  const stateRevRef = useRef(dataRevision);
  stateRevRef.current = dataRevision;
  const stateAssistantRevRef = useRef(initialAssistantRev);
  stateAssistantRevRef.current = initialAssistantRev;
  const authServer = pickAuthoritativeServer(state, fetchedSurface);
  const authServerRef = useRef(authServer);
  authServerRef.current = authServer;
  const metaRef = useRef<DraftMeta>({ sessionId, surfaceId, generation });
  metaRef.current = { sessionId, surfaceId, generation };
  const lifeRef = useRef(1);
  const trackerRef = useRef<DraftTracker>(createDraftTracker(dataRevision, initialAssistantRev));
  const submittedRef = useRef<{ rev: number; gen: number; model: Record<string, unknown> } | null>(null);
  const pendingSubmitRef = useRef<PendingSubmit | null>(null);
  const pickedBase = pickBaseModel(state, submittedRef.current, fetchedSurface);
  const authoritativeBase = pickedBase.base;
  const baseModelRef = useRef(authoritativeBase);
  baseModelRef.current = authoritativeBase;
  const baseRevRef = useRef(pickedBase.rev);
  baseRevRef.current = pickedBase.rev;
  const dirtyBaseModelRef = useRef(authoritativeBase);
  const [dataModel, setDataModel] = useState(() => resolveFor(sessionId, state, activeServerDraft, null));
  const userEditedModelRef = useRef(dataModel);
  const unsubmittedOpsRef = useRef<DraftPointerOp[]>([]);
  const editMaxOwnRevRef = useRef(dataRevision);
  const editServerRevRef = useRef(dataRevision);
  const editAssistantRevRef = useRef(initialAssistantRev);
  const editSeqRef = useRef(0);
  const dirty = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const inflightAbort = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    bumpSurfaceLife(lifeRef);
    setFloorRev(0);
    setFetchedDraft(undefined);
    setFetchedSurface(undefined);
    unsubmittedOpsRef.current = [];
    dirtyBaseModelRef.current = baseModelRef.current;
    editMaxOwnRevRef.current = stateRevRef.current;
    editServerRevRef.current = stateRevRef.current;
    editAssistantRevRef.current = stateAssistantRevRef.current;
    resetDraftTracker(
      trackerRef.current,
      stateRevRef.current,
      stateAssistantRevRef.current,
      submittedRef,
      pendingSubmitRef
    );
  }, [sessionId, surfaceId, generation]);

  // Re-sync when the server pushes a new frame; preserves unsubmitted edits up to their target revision.
  useEffect(() => {
    syncSurfaceFrame({
      sessionId,
      state,
      activeServerDraft,
      fetchedSurface,
      tracker: trackerRef.current,
      pendingSubmitRef,
      submittedRef,
      baseModelRef,
      dirtyBaseModelRef,
      userEditedModelRef,
      unsubmittedOpsRef,
      editMaxOwnRevRef,
      editAssistantRevRef,
      editSeqRef,
      dirtyRef: dirty,
      setDataModel
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    state.dataModel,
    dataRevision,
    state.assistantRevision,
    generation,
    sessionId,
    surfaceId,
    activeServerDraft,
    fetchedSurface
  ]);

  useEffect(() => {
    if (!shouldFetchRemoteState(serverDraft, sessionId)) return;
    const ctrl = new AbortController();
    void loadRemoteState(sessionId, surfaceId, ctrl.signal).then((remote) => {
      const targetRev = remoteHydrationTargetRev(trackerRef.current.settledRev, remote);
      const hasLocal = hasMatchingLocalA2uiDraft(sessionId, surfaceId, targetRev, generation);
      applyRemoteHydration(remote, ctrl.signal.aborted, hasLocal, setFetchedDraft, setFetchedSurface);
    });
    return () => ctrl.abort();
  }, [serverDraft, sessionId, surfaceId, effectiveRevision, generation]);

  useEffect(() => {
    syncDraftOnModelChange(
      dirty.current,
      trackerRef.current.inFlight,
      metaRef.current,
      trackerRef.current.settledRev,
      dataModel,
      baseModelRef.current,
      timer,
      inflightAbort
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dataModel]);

  useEffect(() => {
    activateSurfaceLife(lifeRef);
    return () => {
      disposeSurfaceLife(lifeRef);
      cancelPendingDraftPut(timer, inflightAbort);
    };
  }, []);

  const setAt = useCallback((path: string, value: unknown) => {
    editSeqRef.current += 1;
    dirty.current = true;
    unsubmittedOpsRef.current = recordDraftPointerOp(unsubmittedOpsRef.current, path, value);
    const m = metaRef.current;
    editServerRevRef.current = Math.max(trackerRef.current.settledRev, authServerRef.current.rev);
    editAssistantRevRef.current = currentServerAssistantRev(trackerRef.current, authServerRef.current);
    editMaxOwnRevRef.current = computeEditMaxOwnRev(trackerRef.current.settledRev, pendingSubmitRef.current, m.generation);
    const next = applyPointer(userEditedModelRef.current, path, value);
    userEditedModelRef.current = next;
    writeLocalA2uiDraft(m.sessionId, m.surfaceId, trackerRef.current.settledRev, next, m.generation);
    setDataModel(next);
  }, []);

  const persistDraftAt = useCallback(
    (rev: number, model: Record<string, unknown>, baseOverride?: Record<string, unknown>) => {
      writeLocalA2uiDraft(sessionId, surfaceId, rev, model, generation);
      const base = baseOverride ?? baseModelRef.current;
      const payload = draftPayload(surfaceId, rev, generation, model, base);
      timer.current = scheduleDraftPut(timer.current, inflightAbort, sessionId, payload);
    },
    [generation, sessionId, surfaceId]
  );

  const settlePostSuccess = useCallback(
    (snapshotModel: Record<string, unknown>, res?: PostA2uiActionResult | void) => {
      settleTrackedPostSuccess(
        {
          tracker: trackerRef.current,
          meta: metaRef.current,
          pendingSubmitRef,
          authServerRef,
          submittedRef,
          baseModelRef,
          dirtyBaseModelRef,
          userEditedModelRef,
          unsubmittedOpsRef,
          editMaxOwnRevRef,
          editServerRevRef,
          editAssistantRevRef,
          editSeqRef,
          dirtyRef: dirty,
          onLatestSurface: setFetchedSurface,
          onFloorRev: (settledRev) => setFloorRev((prev) => Math.max(prev, settledRev)),
          setDataModel,
          persistDraftAt
        },
        snapshotModel,
        res
      );
    },
    [persistDraftAt]
  );

  const settlePostFailure = useCallback(
    (wasDirty: boolean, snapshotModel: Record<string, unknown>, capture?: SubmittedActionCapture) => {
      const resolvedCapture = capture ?? {
        wasDirty,
        submitBaseRev: trackerRef.current.settledRev,
        submitAssistantRev: trackerRef.current.assistantRev,
        submitOrder: trackerRef.current.submitOrder,
        priorDirtyBase: dirtyBaseModelRef.current
      };
      settleTrackedPostFailure(
        {
          tracker: trackerRef.current,
          meta: metaRef.current,
          pendingSubmitRef,
          authServerRef,
          stateRevRef,
          baseModelRef,
          dirtyBaseModelRef,
          userEditedModelRef,
          editMaxOwnRevRef,
          editServerRevRef,
          editAssistantRevRef,
          editSeqRef,
          dirtyRef: dirty,
          setDataModel,
          persistDraftAt
        },
        snapshotModel,
        resolvedCapture
      );
    },
    [persistDraftAt]
  );

  const submitAction = useCallback(
    async (payload: ActionPayload, snapshotModel: Record<string, unknown>) => {
      await executeTrackedActionSubmit(
        {
          sessionId,
          generation,
          lifeRef,
          tracker: trackerRef.current,
          pendingSubmitRef,
          dirtyBaseModelRef,
          unsubmittedOpsRef,
          editSeqRef,
          dirtyRef: dirty,
          authServerRef,
          timer,
          inflightAbort,
          sendAction: postAction,
          onSuccess: settlePostSuccess,
          onFailure: settlePostFailure
        },
        payload,
        snapshotModel
      );
    },
    [generation, sessionId, settlePostFailure, settlePostSuccess]
  );

  return { dataModel, baseModelRef, baseRevRef, setAt, submitAction };
}

function copyContextRecord(contextDef: Record<string, unknown> | undefined): Record<string, unknown> {
  return contextDef ? { ...contextDef } : {};
}

function evalDynamicContext(
  contextDef: Record<string, unknown>,
  dataModel: Record<string, unknown>,
  scope: BindingScope
): Record<string, unknown> {
  const context: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(contextDef)) {
    Object.defineProperty(context, k, {
      value: evalDynamic(v, dataModel, scope),
      enumerable: true,
      configurable: true,
      writable: true
    });
  }
  return context;
}

function evalContext(
  contextDef: Record<string, unknown> | undefined,
  dataModel: Record<string, unknown>,
  scope?: BindingScope,
  literalContext?: boolean
): Record<string, unknown> {
  if (!contextDef || literalContext) return copyContextRecord(contextDef);
  return evalDynamicContext(contextDef, dataModel, scope ?? DEFAULT_SCOPE);
}

function formStateField(
  dataModel: Record<string, unknown>,
  baseModel: Record<string, unknown>
): Pick<ActionPayload, 'formState'> {
  const formState = boundClientFormState(dataModel, undefined, baseModel);
  return Object.keys(formState).length > 0 ? { formState } : {};
}

function dataModelField(
  sendDataModel: boolean | undefined,
  dataModel: Record<string, unknown>,
  baseModel: Record<string, unknown>
): Pick<ActionPayload, 'dataModel'> {
  if (!sendDataModel) return {};
  return { dataModel: boundClientDataModelSnapshot(dataModel, DRAFT_STATE_MAX_BYTES, baseModel) };
}

function buildActionPayload(
  state: SurfaceState,
  baseModel: Record<string, unknown>,
  name: string,
  label: string | undefined,
  context: Record<string, unknown>,
  dataModel: Record<string, unknown>,
  baseDataRevision = state.dataRevision
): ActionPayload {
  return {
    surfaceId: state.surfaceId,
    name,
    ...(label ? { label } : {}),
    generation: state.generation ?? 0,
    baseDataRevision,
    context,
    ...formStateField(dataModel, baseModel),
    ...dataModelField(state.sendDataModel, dataModel, baseModel)
  };
}

export function A2uiSurface({ state, sessionId, serverDraft }: SurfaceProps) {
  const { t } = useI18n();
  const { dataModel, baseModelRef, baseRevRef, setAt, submitAction } = useSurfaceDraft(
    state,
    sessionId,
    serverDraft
  );

  const dispatchAction = useCallback(
    (
      name: string,
      contextDef?: Record<string, unknown>,
      label?: string,
      scope?: BindingScope,
      literalContext?: boolean
    ) => {
      const context = evalContext(contextDef, dataModel, scope, literalContext);
      const payload = buildActionPayload(
        state,
        baseModelRef.current,
        name,
        label,
        context,
        dataModel,
        baseRevRef.current
      );
      void submitAction(payload, dataModel);
    },
    [baseModelRef, baseRevRef, dataModel, state, submitAction]
  );

  const root = state.components.get('root');
  if (state.deleted) return null;

  if (!root) {
    return (
      <div className="a2ui-surface a2ui-surface--placeholder">
        <span className="a2ui-debug">{t('play.a2ui.waitingRoot', { surfaceId: state.surfaceId })}</span>
      </div>
    );
  }

  return (
    <div
      className="a2ui-surface"
      data-surface-id={state.surfaceId}
      data-catalog-id={state.catalogId}
    >
      <RenderNode
        component={root}
        state={state}
        dataModel={dataModel}
        scope={DEFAULT_SCOPE}
        setAt={setAt}
        dispatchAction={dispatchAction}
      />
    </div>
  );
}

function childTemplatePath(path: string, scope: BindingScope, index: number): string {
  const base = resolveScopedPath(path, scope);
  return base === '/' ? `/${index}` : `${base}/${index}`;
}

function hasPreResolvedContext(kind: string): boolean {
  return kind === 'Table' || kind === 'Button';
}

interface RenderNodeProps {
  component: A2uiComponent;
  state: SurfaceState;
  dataModel: Record<string, unknown>;
  scope: BindingScope;
  setAt: (path: string, value: unknown) => void;
  dispatchAction: (
    name: string,
    context?: Record<string, unknown>,
    label?: string,
    scope?: BindingScope,
    literalContext?: boolean
  ) => void;
}

function RenderNode({ component, state, dataModel, scope, setAt, dispatchAction }: RenderNodeProps) {
  const renderChild = useCallback(
    (id: string): ReactNode => {
      const child = state.components.get(id);
      if (!child) {
        return <UnknownChild key={id} id={id} />;
      }
      return (
        <RenderNode
          key={child.id}
          component={child}
          state={state}
          dataModel={dataModel}
          scope={scope}
          setAt={setAt}
          dispatchAction={dispatchAction}
        />
      );
    },
    [state, dataModel, scope, setAt, dispatchAction]
  );

  const renderChildren = useCallback((): ReactNode => {
    const ch = component.children;
    if (Array.isArray(ch)) {
      return ch.map((id) => renderChild(id));
    }
    if (ch && typeof ch === 'object' && 'path' in ch && 'componentId' in ch) {
      const path = (ch as { path: string }).path;
      const tplId = (ch as { componentId: string }).componentId;
      const tpl = state.components.get(tplId);
      const arr = resolvePath(dataModel, scope, path);
      if (!Array.isArray(arr) || !tpl) return null;
      return arr.map((_, i) => {
        const childScope: BindingScope = {
          templatePath: childTemplatePath(path, scope, i),
          templateIndex: i
        };
        return (
          <RenderNode
            key={`${tplId}-${i}`}
            component={tpl}
            state={state}
            dataModel={dataModel}
            scope={childScope}
            setAt={setAt}
            dispatchAction={dispatchAction}
          />
        );
      });
    }
    if (typeof component.child === 'string') return renderChild(component.child);
    return null;
  }, [component.children, component.child, state, dataModel, scope, renderChild, setAt, dispatchAction]);

  const evalProp = useCallback((value: unknown) => evalDynamic(value, dataModel, scope), [dataModel, scope]);
  const evalText = useCallback((value: unknown) => evalDynamicString(value, dataModel, scope), [dataModel, scope]);
  const scopedSetAt = useCallback(
    (path: string, value: unknown) => setAt(resolveScopedPath(path, scope), value),
    [setAt, scope]
  );
  const literalContext = hasPreResolvedContext(component.component);
  const scopedDispatch = useCallback(
    (name: string, context?: Record<string, unknown>, label?: string) =>
      dispatchAction(name, context, label, scope, literalContext),
    [dispatchAction, scope, literalContext]
  );

  const resolveChildText = useCallback(
    (id: string) => childText(id, state.components, evalText, new Set()),
    [state.components, evalText]
  );

  const props = useMemo<RenderProps>(
    () => ({
      component,
      renderChild,
      renderChildren,
      evalProp,
      evalText,
      setAt: scopedSetAt,
      dispatchAction: scopedDispatch,
      resolveChildText,
      surfaceId: state.surfaceId,
      scopePath: scope.templatePath
    }),
    [
      component,
      renderChild,
      renderChildren,
      evalProp,
      evalText,
      scopedSetAt,
      scopedDispatch,
      resolveChildText,
      state.surfaceId,
      scope.templatePath
    ]
  );

  const Renderer = findRenderer(state.catalogId, component.component);
  if (!Renderer) {
    return <UnknownComponent component={component} catalogId={state.catalogId} renderChildren={renderChildren} />;
  }
  return <Renderer {...props} />;
}

function collectNestedChildTexts(
  ids: readonly unknown[],
  components: Map<string, A2uiComponent>,
  evalText: (value: unknown) => string,
  visited: Set<string>
): string {
  const parts: string[] = [];
  for (const rawId of ids) {
    const part = typeof rawId === 'string' ? childText(rawId, components, evalText, visited) : '';
    if (part) parts.push(part);
  }
  return parts.join(' ');
}

function childNodeText(
  child: A2uiComponent,
  components: Map<string, A2uiComponent>,
  evalText: (value: unknown) => string,
  visited: Set<string>
): string {
  if (child.component === 'Text') return evalText(child.text);
  if (Array.isArray(child.children)) return collectNestedChildTexts(child.children, components, evalText, visited);
  return typeof child.child === 'string' ? childText(child.child, components, evalText, visited) : '';
}

function childText(
  id: string,
  components: Map<string, A2uiComponent>,
  evalText: (value: unknown) => string,
  visited: Set<string>
): string {
  if (visited.has(id)) return '';
  visited.add(id);
  const child = components.get(id);
  return child ? childNodeText(child, components, evalText, visited) : '';
}

function UnknownChild({ id }: { id: string }) {
  const { t } = useI18n();
  return <span className="a2ui-debug a2ui-debug--missing">{t('play.a2ui.missingComponent', { id })}</span>;
}

function UnknownComponent({
  component,
  catalogId,
  renderChildren
}: {
  component: A2uiComponent;
  catalogId: string;
  renderChildren: () => ReactNode;
}) {
  const { t } = useI18n();
  return (
    <details className="a2ui-unknown">
      <summary>
        <span className="a2ui-unknown__pill">A2UI</span>
        <span className="a2ui-unknown__name">{component.component}</span>
        <span className="a2ui-unknown__hint">{t('play.a2ui.unknownComponentHint', { catalogId })}</span>
      </summary>
      <pre className="a2ui-unknown__pre">{JSON.stringify(component, null, 2)}</pre>
      <div className="a2ui-unknown__children">{renderChildren()}</div>
    </details>
  );
}

function resolvePath(model: unknown, scope: BindingScope, path: string): unknown {
  return resolveJsonPointer(model, resolveScopedPath(path, scope));
}

export { buildActionPayload, draftPayload, useSurfaceDraft };
async function postAction(sessionId: string, payload: ActionPayload): Promise<PostA2uiActionResult> {
  const mod = await import('./actions');
  return await mod.postA2uiAction(sessionId, payload);
}
