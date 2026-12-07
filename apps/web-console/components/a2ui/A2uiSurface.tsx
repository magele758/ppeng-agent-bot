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
import { evalDynamic, evalDynamicString, setAtPointer, type BindingScope } from './bindings';
import { findRenderer, type RenderProps } from './registry';
import './register-catalogs';
import {
  boundClientFormState,
  clearLocalA2uiDraft,
  DRAFT_STATE_MAX_BYTES,
  hasMatchingLocalA2uiDraft,
  readLocalA2uiDraft,
  resolveSurfaceDataModel,
  writeLocalA2uiDraft,
  type A2uiDraft
} from './draft-storage';
import type { RemoteA2uiState, RemoteA2uiSurfaceSnapshot } from './actions';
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
  return submitted.gen === gen && submitted.rev >= rev;
}

function matchesRemoteSurface(
  remote: RemoteA2uiSurfaceSnapshot | undefined,
  rev: number,
  gen: number
): remote is RemoteA2uiSurfaceSnapshot {
  if (!remote) return false;
  return remote.generation === gen && remote.dataRevision >= rev;
}

function pickBaseModel(
  state: SurfaceState,
  submitted: { rev: number; gen: number; model: Record<string, unknown> } | null,
  remoteSurface?: RemoteA2uiSurfaceSnapshot
): { base: Record<string, unknown>; rev: number } {
  const gen = state.generation ?? 0;
  if (matchesSubmitted(submitted, state.dataRevision, gen)) {
    return { base: submitted.model, rev: submitted.rev };
  }
  if (matchesRemoteSurface(remoteSurface, state.dataRevision, gen)) {
    return { base: remoteSurface.dataModel, rev: remoteSurface.dataRevision };
  }
  return { base: state.dataModel, rev: state.dataRevision };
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

function preserveInFlightEdit(
  pending: PendingSubmit | null,
  currentEditSeq: number,
  dataRevision: number,
  generation: number
): boolean {
  if (!pending || pending.gen !== generation) return false;
  return currentEditSeq !== pending.seqAtSubmit && dataRevision <= pending.targetRev;
}

/** Local data model with draft restore (on mount / revision change) and debounced persistence. */
function useSurfaceDraft(state: SurfaceState, sessionId: string, serverDraft?: A2uiDraft) {
  const { surfaceId, dataRevision } = state;
  const generation = state.generation ?? 0;
  const [floorRev, setFloorRev] = useState(0);
  const [fetchedDraft, setFetchedDraft] = useState<A2uiDraft | undefined>(undefined);
  const [fetchedSurface, setFetchedSurface] = useState<RemoteA2uiSurfaceSnapshot | undefined>(undefined);
  const activeServerDraft = serverDraft ?? fetchedDraft;
  const effectiveRevision = Math.max(dataRevision, floorRev, fetchedSurface?.dataRevision ?? 0);
  const stateRevRef = useRef(dataRevision);
  stateRevRef.current = dataRevision;
  const submittedRef = useRef<{ rev: number; gen: number; model: Record<string, unknown> } | null>(null);
  const pendingSubmitRef = useRef<PendingSubmit | null>(null);
  const authoritativeBase = pickBaseModel(state, submittedRef.current, fetchedSurface).base;
  const baseModelRef = useRef(authoritativeBase);
  baseModelRef.current = authoritativeBase;
  const [dataModel, setDataModel] = useState(() => resolveFor(sessionId, state, activeServerDraft, null));
  const userEditedModelRef = useRef(dataModel);
  const editSeqRef = useRef(0);
  const dirty = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const inflightAbort = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    setFloorRev(0);
    setFetchedDraft(undefined);
    setFetchedSurface(undefined);
    pendingSubmitRef.current = null;
  }, [sessionId, surfaceId, generation]);

  useEffect(() => {
    if (!shouldFetchRemoteState(serverDraft, sessionId)) return;
    const ctrl = new AbortController();
    void loadRemoteState(sessionId, surfaceId, ctrl.signal).then((remote) => {
      const hasLocal = hasMatchingLocalA2uiDraft(sessionId, surfaceId, effectiveRevision, generation);
      applyRemoteHydration(remote, ctrl.signal.aborted, hasLocal, setFetchedDraft, setFetchedSurface);
    });
    return () => ctrl.abort();
  }, [serverDraft, sessionId, surfaceId, effectiveRevision, generation]);

  // Re-sync when the server pushes a new frame; preserves edits typed while an action POST is still in flight.
  useEffect(() => {
    if (preserveInFlightEdit(pendingSubmitRef.current, editSeqRef.current, dataRevision, generation)) return;
    dirty.current = false;
    const resolved = resolveFor(sessionId, state, activeServerDraft, submittedRef.current, fetchedSurface);
    userEditedModelRef.current = resolved;
    setDataModel(resolved);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.dataModel, dataRevision, generation, sessionId, surfaceId, activeServerDraft, fetchedSurface]);

  useEffect(() => {
    if (!dirty.current || pendingSubmitRef.current) return;
    writeLocalA2uiDraft(sessionId, surfaceId, effectiveRevision, dataModel, generation);
    const payload = draftPayload(surfaceId, effectiveRevision, generation, dataModel, baseModelRef.current);
    timer.current = scheduleDraftPut(timer.current, inflightAbort, sessionId, payload);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dataModel]);

  useEffect(
    () => () => {
      clearTimeout(timer.current);
      inflightAbort.current?.abort();
    },
    []
  );

  const setAt = useCallback((path: string, value: unknown) => {
    editSeqRef.current += 1;
    dirty.current = true;
    setDataModel((prev) => {
      const next = applyPointer(prev, path, value);
      userEditedModelRef.current = next;
      return next;
    });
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
    (nextRev: number, editedDuringFlight: boolean, snapshotModel: Record<string, unknown>) => {
      submittedRef.current = { rev: nextRev, gen: generation, model: snapshotModel };
      baseModelRef.current = snapshotModel;
      setFloorRev((prev) => Math.max(prev, nextRev));
      if (editedDuringFlight) {
        dirty.current = true;
        setDataModel(userEditedModelRef.current);
        persistDraftAt(Math.max(stateRevRef.current, nextRev), userEditedModelRef.current, snapshotModel);
        return;
      }
      dirty.current = false;
      clearLocalA2uiDraft(sessionId, surfaceId);
    },
    [generation, persistDraftAt, sessionId, surfaceId]
  );

  const settlePostFailure = useCallback(
    (snapshotRev: number, wasDirty: boolean, editedDuringFlight: boolean, snapshotModel: Record<string, unknown>) => {
      if (editedDuringFlight) {
        dirty.current = true;
        persistDraftAt(Math.max(stateRevRef.current, snapshotRev), userEditedModelRef.current);
        return;
      }
      if (wasDirty) persistDraftAt(snapshotRev, snapshotModel);
    },
    [persistDraftAt]
  );

  const submitAction = useCallback(
    async (payload: ActionPayload, snapshotModel: Record<string, unknown>) => {
      const wasDirty = dirty.current;
      const seqAtSubmit = editSeqRef.current;
      const snapshotRev = effectiveRevision;
      pendingSubmitRef.current = { seqAtSubmit, targetRev: snapshotRev + 1, gen: generation };
      clearTimeout(timer.current);
      inflightAbort.current?.abort();
      try {
        await postAction(sessionId, payload);
        pendingSubmitRef.current = null;
        settlePostSuccess(snapshotRev + 1, editSeqRef.current !== seqAtSubmit, snapshotModel);
      } catch {
        pendingSubmitRef.current = null;
        settlePostFailure(snapshotRev, wasDirty, editSeqRef.current !== seqAtSubmit, snapshotModel);
      }
    },
    [effectiveRevision, generation, sessionId, settlePostFailure, settlePostSuccess]
  );

  return { dataModel, authoritativeBase, setAt, submitAction };
}

function evalContext(contextDef: Record<string, unknown> | undefined, dataModel: Record<string, unknown>) {
  const context: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(contextDef ?? {})) {
    context[k] = evalDynamic(v, dataModel, DEFAULT_SCOPE);
  }
  return context;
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
  return { dataModel: boundClientFormState(dataModel, DRAFT_STATE_MAX_BYTES, baseModel) };
}

function buildActionPayload(
  state: SurfaceState,
  baseModel: Record<string, unknown>,
  name: string,
  label: string | undefined,
  context: Record<string, unknown>,
  dataModel: Record<string, unknown>
): ActionPayload {
  return {
    surfaceId: state.surfaceId,
    name,
    ...(label ? { label } : {}),
    generation: state.generation ?? 0,
    context,
    ...formStateField(dataModel, baseModel),
    ...dataModelField(state.sendDataModel, dataModel, baseModel)
  };
}

export function A2uiSurface({ state, sessionId, serverDraft }: SurfaceProps) {
  const { t } = useI18n();
  const { dataModel, authoritativeBase, setAt, submitAction } = useSurfaceDraft(state, sessionId, serverDraft);

  const dispatchAction = useCallback(
    (name: string, contextDef?: Record<string, unknown>, label?: string) => {
      const context = evalContext(contextDef, dataModel);
      void submitAction(buildActionPayload(state, authoritativeBase, name, label, context, dataModel), dataModel);
    },
    [authoritativeBase, dataModel, state, submitAction]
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

interface RenderNodeProps {
  component: A2uiComponent;
  state: SurfaceState;
  dataModel: Record<string, unknown>;
  scope: BindingScope;
  setAt: (path: string, value: unknown) => void;
  dispatchAction: (name: string, context?: Record<string, unknown>, label?: string) => void;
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
          templatePath: path.startsWith('/') ? `${path}/${i}` : `/${path}/${i}`,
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

  const resolveChildText = useCallback(
    (id: string) => childText(state.components.get(id), evalText),
    [state.components, evalText]
  );

  const props = useMemo<RenderProps>(
    () => ({
      component,
      renderChild,
      renderChildren,
      evalProp,
      evalText,
      setAt,
      dispatchAction,
      resolveChildText,
      surfaceId: state.surfaceId
    }),
    [component, renderChild, renderChildren, evalProp, evalText, setAt, dispatchAction, resolveChildText, state.surfaceId]
  );

  const Renderer = findRenderer(state.catalogId, component.component);
  if (!Renderer) {
    return <UnknownComponent component={component} catalogId={state.catalogId} renderChildren={renderChildren} />;
  }
  return <Renderer {...props} />;
}

function childText(child: A2uiComponent | undefined, evalText: (value: unknown) => string): string {
  return child?.component === 'Text' ? evalText(child.text) : '';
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
  if (path.startsWith('/')) return walk(model, path);
  if (scope.templatePath) return walk(model, `${scope.templatePath}/${path}`);
  return walk(model, `/${path}`);
}

function walk(model: unknown, pointer: string): unknown {
  if (pointer === '' || pointer === '/') return model;
  const tokens = pointer.slice(1).split('/');
  let cursor: unknown = model;
  for (const token of tokens) {
    if (cursor === null || cursor === undefined) return undefined;
    if (Array.isArray(cursor)) {
      const idx = Number(token);
      cursor = Number.isFinite(idx) ? cursor[idx] : undefined;
    } else if (typeof cursor === 'object') {
      cursor = (cursor as Record<string, unknown>)[token];
    } else {
      return undefined;
    }
  }
  return cursor;
}

// Lazy import to keep the "actions" module out of the SSR critical path.
async function postAction(sessionId: string, payload: ActionPayload) {
  const mod = await import('./actions');
  await mod.postA2uiAction(sessionId, payload);
}
