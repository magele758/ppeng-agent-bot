/**
 * Reduce a sequence of A2UI envelope messages into per-surface state.
 *
 * Used both at initial render time (replay persisted SurfaceUpdatePart) and
 * during live streaming (apply each `a2ui_message` chunk as it arrives).
 */

import { overlayA2uiRecords } from '@/lib/a2ui-action-display';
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

const generationMapByState = new WeakMap<Map<string, SurfaceState>, Map<string, number>>();

function generationsFor(state: Map<string, SurfaceState>): Map<string, number> {
  return new Map(generationMapByState.get(state) ?? []);
}

function withGenerations(
  next: Map<string, SurfaceState>,
  generations: Map<string, number>
): Map<string, SurfaceState> {
  generationMapByState.set(next, generations);
  return next;
}

function createInitialSurface(
  cs: CreateSurfaceMessage['createSurface'],
  generation: number
): SurfaceState {
  return {
    surfaceId: cs.surfaceId,
    catalogId: cs.catalogId,
    components: new Map(),
    dataModel: {},
    theme: cs.theme,
    sendDataModel: cs.sendDataModel === true,
    dataRevision: 0,
    assistantRevision: 0,
    generation,
    deleted: false
  };
}

function applyCreateSurface(
  state: Map<string, SurfaceState>,
  cs: CreateSurfaceMessage['createSurface']
): Map<string, SurfaceState> {
  const gens = generationsFor(state);
  const hadPrior = state.has(cs.surfaceId) || gens.has(cs.surfaceId);
  const prevGen = state.get(cs.surfaceId)?.generation ?? gens.get(cs.surfaceId) ?? 0;
  const generation = hadPrior ? prevGen + 1 : 0;
  gens.set(cs.surfaceId, generation);
  const next = new Map(state);
  next.set(cs.surfaceId, createInitialSurface(cs, generation));
  return withGenerations(next, gens);
}

function applyDeleteSurface(
  state: Map<string, SurfaceState>,
  surfaceId: string
): Map<string, SurfaceState> {
  const gens = generationsFor(state);
  const prevGen = state.get(surfaceId)?.generation ?? gens.get(surfaceId) ?? 0;
  gens.set(surfaceId, prevGen);
  const next = new Map(state);
  next.delete(surfaceId);
  return withGenerations(next, gens);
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
  return withGenerations(next, generationsFor(state));
}

function currentAssistantRevision(surface: SurfaceState): number {
  return surface.assistantRevision ?? surface.dataRevision;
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
    dataRevision: surface.dataRevision + 1,
    assistantRevision: currentAssistantRevision(surface) + 1
  });
  return withGenerations(next, generationsFor(state));
}

export function applyA2uiMessage(
  state: Map<string, SurfaceState>,
  message: A2uiMessage
): Map<string, SurfaceState> {
  if (isCreate(message)) return applyCreateSurface(state, message.createSurface);
  if (isDelete(message)) return applyDeleteSurface(state, message.deleteSurface.surfaceId);
  if (isUpdate(message)) return applyUpdateComponents(state, message.updateComponents);
  if (isData(message)) return applyUpdateDataModel(state, message.updateDataModel);
  return state;
}

function actionGenMatches(surface: SurfaceState, generation: number | undefined): boolean {
  const expected = generation ?? 0;
  return (surface.generation ?? 0) === expected;
}

export function applyA2uiActionModelPatch(
  state: Map<string, SurfaceState>,
  surfaceId: string,
  patch: Record<string, unknown>,
  opts?: { generation?: number; truncated?: boolean }
): Map<string, SurfaceState> {
  const surface = state.get(surfaceId);
  if (!surface || !actionGenMatches(surface, opts?.generation)) return state;
  const next = new Map(state);
  next.set(surfaceId, {
    ...surface,
    dataModel: overlayA2uiRecords(surface.dataModel, patch, opts?.truncated === true),
    dataRevision: surface.dataRevision + 1,
    assistantRevision: currentAssistantRevision(surface)
  });
  return withGenerations(next, generationsFor(state));
}

export function foldA2uiMessages(messages: A2uiMessage[]): Map<string, SurfaceState> {
  let state = new Map<string, SurfaceState>();
  for (const m of messages) state = applyA2uiMessage(state, m);
  return state;
}
