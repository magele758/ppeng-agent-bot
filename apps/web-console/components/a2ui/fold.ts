/**
 * Reduce a sequence of A2UI envelope messages into per-surface state.
 *
 * Used both at initial render time (replay persisted SurfaceUpdatePart) and
 * during live streaming (apply each `a2ui_message` chunk as it arrives).
 */

import { setAtPointer } from './bindings';
import type {
  A2uiComponent,
  A2uiMessage,
  SurfaceState,
  CreateSurfaceMessage,
  UpdateComponentsMessage,
  UpdateDataModelMessage,
  DeleteSurfaceMessage
} from './types';

function isCreate(m: A2uiMessage): m is CreateSurfaceMessage {
  return 'createSurface' in m;
}
function isUpdate(m: A2uiMessage): m is UpdateComponentsMessage {
  return 'updateComponents' in m;
}
function isData(m: A2uiMessage): m is UpdateDataModelMessage {
  return 'updateDataModel' in m;
}
function isDelete(m: A2uiMessage): m is DeleteSurfaceMessage {
  return 'deleteSurface' in m;
}

function createInitialSurface(cs: CreateSurfaceMessage['createSurface']): SurfaceState {
  return {
    surfaceId: cs.surfaceId,
    catalogId: cs.catalogId,
    components: new Map(),
    dataModel: {},
    theme: cs.theme,
    sendDataModel: cs.sendDataModel === true,
    dataRevision: 0,
    deleted: false
  };
}

function mergeComponents(
  prev: Map<string, A2uiComponent>,
  items: A2uiComponent[]
): Map<string, A2uiComponent> {
  const components = new Map(prev);
  for (const item of items) {
    if (item && typeof item.id === 'string') components.set(item.id, item);
  }
  return components;
}

function asObjectRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function computeNextDataModel(
  prev: Record<string, unknown>,
  path: string | undefined,
  value: unknown
): Record<string, unknown> {
  if (!path || path === '/') return asObjectRecord(value);
  return asObjectRecord(setAtPointer(prev, path, value));
}

function applyUpdateComponents(
  state: Map<string, SurfaceState>,
  uc: UpdateComponentsMessage['updateComponents']
): Map<string, SurfaceState> {
  const surface = state.get(uc.surfaceId);
  if (!surface) return state;
  const next = new Map(state);
  next.set(uc.surfaceId, { ...surface, components: mergeComponents(surface.components, uc.components) });
  return next;
}

function applyUpdateDataModel(
  state: Map<string, SurfaceState>,
  ud: UpdateDataModelMessage['updateDataModel']
): Map<string, SurfaceState> {
  const surface = state.get(ud.surfaceId);
  if (!surface) return state;
  const next = new Map(state);
  next.set(ud.surfaceId, {
    ...surface,
    dataModel: computeNextDataModel(surface.dataModel, ud.path, ud.value),
    dataRevision: surface.dataRevision + 1
  });
  return next;
}

export function applyA2uiMessage(
  state: Map<string, SurfaceState>,
  message: A2uiMessage
): Map<string, SurfaceState> {
  if (isCreate(message)) {
    const next = new Map(state);
    next.set(message.createSurface.surfaceId, createInitialSurface(message.createSurface));
    return next;
  }
  if (isDelete(message)) {
    const next = new Map(state);
    next.delete(message.deleteSurface.surfaceId);
    return next;
  }
  if (isUpdate(message)) return applyUpdateComponents(state, message.updateComponents);
  if (isData(message)) return applyUpdateDataModel(state, message.updateDataModel);
  return state;
}

export function foldA2uiMessages(messages: A2uiMessage[]): Map<string, SurfaceState> {
  let state = new Map<string, SurfaceState>();
  for (const m of messages) state = applyA2uiMessage(state, m);
  return state;
}
