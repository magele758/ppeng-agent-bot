import type { MessagePart, SessionMessage, SessionRecord, ToolCallPart } from '../types.js';
import {
  isCreateSurface,
  isDeleteSurface,
  isUpdateComponents,
  isUpdateDataModel,
  MAX_A2UI_DRAFT_BYTES,
  MAX_A2UI_SNAPSHOT_BYTES,
  surfaceIdOf,
  type A2uiAction,
  type A2uiComponent,
  type A2uiMessage
} from './protocol.js';

const MAX_SURFACES = 24;
const MAX_CLOSED_SURFACES = 128;
const ACTIVE_SURFACES_HEADER = '[Active A2UI surfaces]';
const COMPACTED_RENDER = 'active state projected in [Active A2UI surfaces]';

export type JsonObject = Record<string, unknown>;
export type JsonModel = JsonObject | unknown[];
type SourceRange = { first: number; last: number };

export interface A2uiDraftEntry {
  dataRevision: number;
  generation?: number;
  dataModel: JsonObject;
  updatedAt: string;
}

export interface PersistedA2uiSurface {
  surfaceId: string;
  catalogId: string;
  components: Record<string, A2uiComponent>;
  dataModel: JsonModel;
  sendDataModel: boolean;
  deleted?: boolean;
  dataRevision: number;
  assistantRevision?: number;
  generation?: number;
  baseBytes?: number;
  /** Recheck exposure before sending state once its source messages are compacted. */
  sourceRange?: SourceRange;
}

export interface ValidatedA2uiAction extends A2uiAction {
  surfaceId: string;
  name: string;
  context: JsonObject;
}

export class A2uiActionValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'A2uiActionValidationError';
  }
}

function isObject(value: unknown): value is JsonObject {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function objectOrEmpty(value: unknown): JsonObject {
  return isObject(value) ? value : {};
}

function modelOrEmpty(value: unknown): JsonModel {
  if (Array.isArray(value)) return [...value];
  return isObject(value) ? value : {};
}

function isModelNonEmpty(model: JsonModel): boolean {
  return Array.isArray(model) ? model.length > 0 : Object.keys(model).length > 0;
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function ownValue(record: JsonObject, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

const KEEP_MARKER: JsonObject = { $a2uiKeep: 1 };
const MAX_SPARSE_UNPOPULATED_SLOTS = 64;
const MAX_PATCH_VALIDATION_DEPTH = 32;

function isKeepMarker(value: unknown): boolean {
  return isObject(value) && value.$a2uiKeep === 1;
}

function isSparseArrayPatch(value: unknown): value is { $a2uiArray: JsonObject } {
  return isObject(value) && isObject(value.$a2uiArray) && Number.isInteger(value.$a2uiArray.length);
}

function validateSparsePatchTree(
  base: unknown,
  patch: unknown,
  budget: { unpopulatedSlots: number; maxUnpopulatedSlots: number },
  depth = 0
): void {
  if (depth > MAX_PATCH_VALIDATION_DEPTH) {
    throw new A2uiActionValidationError('patch nesting exceeds maximum depth');
  }
  if (Array.isArray(patch)) {
    const baseArr = Array.isArray(base) ? base : [];
    for (const [idx, item] of patch.entries()) {
      validateSparsePatchTree(idx < baseArr.length ? baseArr[idx] : undefined, item, budget, depth + 1);
    }
    return;
  }
  if (!isObject(patch)) return;
  if (Object.hasOwn(patch, '$a2uiArray')) {
    const spec = patch.$a2uiArray;
    if (
      Object.keys(patch).length !== 1 ||
      !isObject(spec) ||
      typeof spec.length !== 'number' ||
      !Number.isSafeInteger(spec.length) ||
      spec.length < 0
    ) {
      throw new A2uiActionValidationError('invalid $a2uiArray specification');
    }
    const baseArr = Array.isArray(base) ? base : [];
    const totalNewSlots = Math.max(0, spec.length - baseArr.length);
    if (totalNewSlots > MAX_A2UI_DRAFT_BYTES) {
      throw new A2uiActionValidationError('sparse array expansion exceeds payload budget');
    }
    let populatedNewSlots = 0;
    for (const [k, v] of Object.entries(spec)) {
      if (k === 'length') continue;
      if (!/^(0|[1-9]\d*)$/.test(k)) {
        throw new A2uiActionValidationError('invalid $a2uiArray index');
      }
      const idx = Number(k);
      if (!Number.isSafeInteger(idx) || idx >= spec.length) {
        throw new A2uiActionValidationError('$a2uiArray index out of bounds');
      }
      if (idx >= baseArr.length) populatedNewSlots += 1;
      validateSparsePatchTree(idx < baseArr.length ? baseArr[idx] : undefined, v, budget, depth + 1);
    }
    budget.unpopulatedSlots += Math.max(0, totalNewSlots - populatedNewSlots);
    if (budget.unpopulatedSlots > budget.maxUnpopulatedSlots) {
      throw new A2uiActionValidationError('sparse array expansion exceeds payload budget');
    }
    return;
  }
  const baseObj = isObject(base) ? base : {};
  for (const [k, v] of Object.entries(patch)) {
    validateSparsePatchTree(ownValue(baseObj, k), v, budget, depth + 1);
  }
}

function sanitizeUnresolvedKeep(value: unknown): unknown {
  if (isKeepMarker(value)) return null;
  if (isSparseArrayPatch(value)) return overlaySparseArray([], value.$a2uiArray);
  if (Array.isArray(value)) return value.map(item => sanitizeUnresolvedKeep(item));
  if (isObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sanitizeUnresolvedKeep(v)]));
  }
  return value;
}

function overlaySparseArray(base: readonly unknown[], spec: JsonObject, preserveTail = false): unknown[] {
  const safeCap = base.length + Object.keys(spec).length + MAX_SPARSE_UNPOPULATED_SLOTS;
  const specLen = Number(spec.length);
  const targetLen = preserveTail ? Math.max(base.length, specLen) : specLen;
  const len = Math.max(0, Math.min(targetLen, safeCap));
  const out = Array.from({ length: len }, (_, idx) => (idx < base.length ? base[idx] : null));
  for (const [k, v] of Object.entries(spec)) {
    if (k === 'length' || !/^(0|[1-9]\d*)$/.test(k)) continue;
    const idx = Number(k);
    if (idx < len) out[idx] = overlayValue(idx < base.length ? base[idx] : undefined, v, preserveTail);
  }
  return out;
}

function overlayArray(base: readonly unknown[], patch: readonly unknown[], preserveTail = false): unknown[] {
  const head = patch.map((item, idx) =>
    idx < base.length ? overlayValue(base[idx], item, preserveTail) : sanitizeUnresolvedKeep(item)
  );
  return preserveTail && patch.length < base.length ? [...head, ...base.slice(patch.length)] : head;
}

function overlayValue(previous: unknown, value: unknown, preserveTail = false): unknown {
  if (isKeepMarker(value)) return previous === undefined ? null : previous;
  if (isSparseArrayPatch(value)) {
    return overlaySparseArray(Array.isArray(previous) ? previous : [], value.$a2uiArray, preserveTail);
  }
  if (isObject(previous) && isObject(value)) return overlayModel(previous, value, preserveTail);
  if (Array.isArray(value)) {
    return Array.isArray(previous)
      ? overlayArray(previous, value, preserveTail)
      : value.map(item => sanitizeUnresolvedKeep(item));
  }
  return isObject(value) ? sanitizeUnresolvedKeep(value) : value;
}

function overlayObjectModel(base: JsonObject, patch: JsonObject, preserveTail = false): JsonObject {
  const overrides = Object.entries(patch).map(([key, value]) => {
    const previous = ownValue(base, key);
    return [key, overlayValue(previous, value, preserveTail)];
  });
  return { ...base, ...Object.fromEntries(overrides) };
}

function overlayModel(base: JsonModel, patch: JsonObject, preserveTail = false): JsonModel {
  if (isSparseArrayPatch(patch)) {
    return overlaySparseArray(Array.isArray(base) ? base : [], patch.$a2uiArray, preserveTail);
  }
  if (Array.isArray(base)) {
    const entries = Object.entries(patch);
    if (entries.length === 0) return [...base];
    if (entries.every(([key]) => /^(0|[1-9]\d*)$/.test(key))) {
      const cap = base.length + entries.length + MAX_SPARSE_UNPOPULATED_SLOTS;
      const next = [...base];
      for (const [key, val] of entries) {
        const idx = Number(key);
        if (idx >= cap) continue;
        while (next.length <= idx) next.push(null);
        next[idx] = overlayValue(idx < base.length ? base[idx] : undefined, val, preserveTail);
      }
      return next;
    }
    return overlayObjectModel({}, patch, preserveTail);
  }
  return overlayObjectModel(base, patch, preserveTail);
}

function updatePointer(node: unknown, tokens: string[], offset: number, value: unknown): unknown {
  if (offset === tokens.length) return value;
  const key = tokens[offset]!;
  if (Array.isArray(node)) {
    const at = key === '-' ? node.length : (/^(0|[1-9]\d*)$/.test(key) ? Number(key) : -1);
    if (at < 0 || at > node.length || (at === node.length && value === undefined)) return node;
    const next = [...node];
    if (value === undefined && offset === tokens.length - 1) next.splice(at, 1);
    else next[at] = updatePointer(node[at], tokens, offset + 1, value);
    return next;
  }

  if (value === undefined && !isObject(node)) return node;
  const record = objectOrEmpty(node);
  const previous = ownValue(record, key);
  const child = updatePointer(previous, tokens, offset + 1, value);
  if (child === undefined) {
    const next = { ...record };
    delete next[key];
    return next;
  }
  return { ...record, [key]: child };
}

function updateModel(model: JsonModel, path: string | undefined, value: unknown): JsonModel {
  if (!path || path === '/') return modelOrEmpty(value);
  if (!path.startsWith('/') || /~(?![01])/.test(path)) return model;
  const tokens = path.slice(1).split('/').map(token => token.replaceAll('~1', '/').replaceAll('~0', '~'));
  return modelOrEmpty(updatePointer(model, tokens, 0, value));
}

function orderedEntries<T>(value: unknown, order: unknown): Map<string, T> {
  const entries = new Map(Object.entries(objectOrEmpty(value)) as [string, T][]);
  if (Array.isArray(order)) {
    for (const key of order) {
      const entry = entries.get(key);
      if (entry === undefined) continue;
      entries.delete(key);
      entries.set(key, entry);
    }
  }
  return entries;
}

function putRecent<T>(entries: Map<string, T>, key: string, value: T, max = MAX_SURFACES): string[] {
  entries.delete(key);
  entries.set(key, value);
  const evicted: string[] = [];
  while (entries.size > max) {
    const oldest = entries.keys().next().value!;
    entries.delete(oldest);
    evicted.push(oldest);
  }
  return evicted;
}

function putRecentSurface(state: SurfaceState, key: string, value: PersistedA2uiSurface): void {
  for (const evicted of putRecent(state.active, key, value)) {
    state.drafts.delete(evicted);
  }
}

function addClosedTombstone(closed: Set<string>, surfaceId: string): void {
  closed.delete(surfaceId);
  closed.add(surfaceId);
  while (closed.size > MAX_CLOSED_SURFACES) {
    const oldest = closed.values().next().value!;
    closed.delete(oldest);
  }
}

function sameSerialized(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function arrayPlaceholder(_item: unknown): unknown {
  return KEEP_MARKER;
}

function diffValueAgainstBase(
  base: unknown,
  cur: unknown,
  inArray: boolean
): { changed: boolean; value: unknown } {
  if (isKeepMarker(cur)) {
    return { changed: false, value: inArray ? arrayPlaceholder(base) : undefined };
  }
  if (sameSerialized(base, cur)) {
    return { changed: false, value: inArray ? arrayPlaceholder(cur) : undefined };
  }
  if (isObject(base) && isObject(cur)) {
    const diff = diffModelAgainstBase(base, cur);
    return { changed: Object.keys(diff).length > 0, value: diff };
  }
  if (Array.isArray(base) && Array.isArray(cur)) {
    let changed = base.length !== cur.length;
    const items = cur.map((item, idx) => {
      if (idx >= base.length) return item;
      const res = diffValueAgainstBase(base[idx], item, true);
      if (res.changed) changed = true;
      return res.value;
    });
    return { changed, value: changed ? items : KEEP_MARKER };
  }
  return { changed: true, value: cur };
}

function isUnchangedSlot(item: unknown): boolean {
  if (isKeepMarker(item)) return true;
  return isObject(item) && !isSparseArrayPatch(item) && Object.keys(item).length === 0;
}

function compactSparseValue(value: unknown): unknown {
  if (isKeepMarker(value)) return value;
  if (Array.isArray(value)) {
    const mapped = value.map(item => compactSparseValue(item));
    const spec: JsonObject = { length: mapped.length };
    for (const [idx, item] of mapped.entries()) {
      if (!isUnchangedSlot(item)) spec[String(idx)] = item;
    }
    const sparse = { $a2uiArray: spec };
    return jsonBytes(sparse) + 16 < jsonBytes(mapped) ? sparse : mapped;
  }
  if (isObject(value) && !isSparseArrayPatch(value)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, compactSparseValue(v)]));
  }
  return value;
}

function fitSparseArrayPatch(
  spec: JsonObject,
  maxBytes: number,
  wrap: (node: JsonObject) => JsonObject,
  leafLimit: number,
  minPreservedLength = 0
): JsonObject | undefined {
  let nextSpec: JsonObject = { length: spec.length };
  if (jsonBytes(wrap({ $a2uiArray: nextSpec })) > maxBytes) return undefined;
  const entries = Object.entries(spec)
    .filter(([k]) => k !== 'length')
    .map(([key, value]) => ({ key, value, size: jsonBytes(value) }));
  entries.sort((a, b) => a.size - b.size);
  let placedCount = 0;
  let maxPlacedLen = minPreservedLength;
  for (const { key, value } of entries) {
    const fitted = fitPatchAny(value, maxBytes, child => wrap({ $a2uiArray: { ...nextSpec, [key]: child } }), leafLimit);
    if (fitted === undefined) continue;
    if (isObject(value) && !isKeepMarker(value) && !isSparseArrayPatch(value) && Object.keys(value).length > 0 && isObject(fitted) && Object.keys(fitted).length === 0) {
      continue;
    }
    const candidate = { ...nextSpec, [key]: fitted };
    if (jsonBytes(wrap({ $a2uiArray: candidate })) <= maxBytes) {
      nextSpec = candidate;
      placedCount += 1;
      if (/^(0|[1-9]\d*)$/.test(key)) maxPlacedLen = Math.max(maxPlacedLen, Number(key) + 1);
    }
  }
  if (placedCount < entries.length) {
    nextSpec = { ...nextSpec, length: maxPlacedLen };
  }
  return Object.keys(nextSpec).length > 1 || Object.keys(spec).length <= 1 ? { $a2uiArray: nextSpec } : undefined;
}

function diffModelAgainstBase(base: JsonModel, cur: JsonModel): JsonObject {
  if (Array.isArray(cur)) {
    if (Array.isArray(base) && sameSerialized(base, cur)) return {};
    const baseArr = Array.isArray(base) ? base : [];
    const items = cur.map((item, idx) =>
      idx < baseArr.length ? diffValueAgainstBase(baseArr[idx], item, true).value : item
    );
    const spec: JsonObject = { length: items.length };
    for (const [idx, item] of items.entries()) {
      if (!isUnchangedSlot(item)) spec[String(idx)] = item;
    }
    return { $a2uiArray: spec };
  }
  const baseObj = isObject(base) ? base : {};
  const out: JsonObject = {};
  for (const [key, val] of Object.entries(cur)) {
    if (isKeepMarker(val)) continue;
    const prev = ownValue(baseObj, key);
    const res = diffValueAgainstBase(prev, val, false);
    if (res.changed) out[key] = res.value;
  }
  return out;
}

function trimTrailingUnchanged(
  items: readonly unknown[],
  placeholders: unknown[],
  changedMask: readonly boolean[]
): unknown[] {
  let end = placeholders.length;
  while (end > 0 && !changedMask[end - 1] && isUnchangedSlot(items[end - 1])) {
    end -= 1;
  }
  return placeholders.slice(0, end);
}

function fitPatchArray(
  items: readonly unknown[],
  maxBytes: number,
  wrap: (node: unknown) => JsonObject,
  leafLimit: number,
  allowTailTrim = false
): unknown | undefined {
  const changedMask = items.map(item => !isUnchangedSlot(item));
  let out = items.map(item => arrayPlaceholder(item));
  let trimmed = false;
  if (allowTailTrim && jsonBytes(wrap(out)) > maxBytes) {
    out = trimTrailingUnchanged(items, out, changedMask);
    trimmed = true;
  }
  if (jsonBytes(wrap(out)) > maxBytes) {
    if (!allowTailTrim) return undefined;
    let preservedLen = 0;
    for (let idx = items.length - 1; idx >= 0; idx -= 1) {
      if (isUnchangedSlot(items[idx])) {
        preservedLen = idx + 1;
        break;
      }
    }
    const sparse = compactSparseValue(items);
    return isSparseArrayPatch(sparse)
      ? fitSparseArrayPatch(sparse.$a2uiArray, maxBytes, wrap, leafLimit, preservedLen)
      : undefined;
  }
  const order = items
    .slice(0, out.length)
    .map((item, idx) => ({ item, idx, size: jsonBytes(item) }));
  order.sort((a, b) => a.size - b.size);
  const placed = new Array<boolean>(out.length).fill(false);
  for (const { item, idx } of order) {
    if (isUnchangedSlot(item)) continue;
    const nextItem = fitPatchAny(item, maxBytes, child => {
      const copy = [...out];
      copy[idx] = child;
      return wrap(copy);
    }, leafLimit, allowTailTrim);
    if (nextItem === undefined) continue;
    let candidate = [...out];
    candidate[idx] = nextItem;
    if (allowTailTrim && !trimmed && jsonBytes(wrap(candidate)) > maxBytes) {
      const tempPlaced = [...placed];
      tempPlaced[idx] = true;
      candidate = trimTrailingUnchanged(items, candidate, tempPlaced);
      if (idx < candidate.length && jsonBytes(wrap(candidate)) <= maxBytes) {
        out = candidate;
        placed[idx] = true;
        trimmed = true;
        continue;
      }
    }
    if (idx < out.length && jsonBytes(wrap(candidate)) <= maxBytes) {
      out = candidate;
      placed[idx] = true;
    }
  }
  return out;
}

function fitPatchAny(
  value: unknown,
  maxBytes: number,
  wrap: (node: unknown) => JsonObject,
  leafLimit: number,
  allowTailTrim = false
): unknown {
  if (isSparseArrayPatch(value)) return fitSparseArrayPatch(value.$a2uiArray, maxBytes, wrap, leafLimit);
  if (isObject(value)) return fitPatchRecord(value, maxBytes, wrap, leafLimit, allowTailTrim);
  if (Array.isArray(value)) return fitPatchArray(value, maxBytes, wrap, leafLimit, allowTailTrim);
  return jsonBytes(value) <= leafLimit ? value : undefined;
}

function fitPatchRecord(
  patch: JsonObject,
  maxBytes: number,
  wrap: (node: JsonObject) => JsonObject = node => node,
  leafLimit = MAX_A2UI_DRAFT_BYTES,
  allowTailTrim = false
): JsonObject {
  if (isKeepMarker(patch)) return patch;
  let next: JsonObject = {};
  const entries = Object.entries(patch).map(([key, value]) => ({ key, value, size: jsonBytes(value) }));
  entries.sort((a, b) => a.size - b.size);
  for (const { key, value } of entries) {
    const fitted = fitPatchAny(value, maxBytes, child => wrap({ ...next, [key]: child }), leafLimit, allowTailTrim);
    if (fitted === undefined) continue;
    if (isObject(value) && !isKeepMarker(value) && !isSparseArrayPatch(value) && Object.keys(value).length > 0 && isObject(fitted) && Object.keys(fitted).length === 0) {
      continue;
    }
    const candidate = { ...next, [key]: fitted };
    if (jsonBytes(wrap(candidate)) <= maxBytes) next = candidate;
  }
  return next;
}

function readDrafts(metadata: JsonObject): Map<string, A2uiDraftEntry> {
  return orderedEntries(metadata.a2uiDrafts, metadata.a2uiDraftOrder);
}

function draftMetadata(drafts: Map<string, A2uiDraftEntry>): JsonObject {
  return { a2uiDrafts: Object.fromEntries(drafts), a2uiDraftOrder: [...drafts.keys()] };
}

function readSurfaces(metadata: JsonObject): Map<string, PersistedA2uiSurface> {
  return orderedEntries(metadata.a2uiSurfaces, metadata.a2uiSurfaceOrder);
}

function surfaceMetadata(surfaces: Map<string, PersistedA2uiSurface>): JsonObject {
  return { a2uiSurfaces: Object.fromEntries(surfaces), a2uiSurfaceOrder: [...surfaces.keys()] };
}

function readClosed(metadata: JsonObject): Set<string> {
  const closed = metadata.a2uiClosedSurfaces;
  return new Set(Array.isArray(closed) ? closed.filter((id): id is string => typeof id === 'string') : []);
}

function emptySurface(surfaceId: string, catalogId: string): PersistedA2uiSurface {
  return {
    surfaceId,
    catalogId,
    components: {},
    dataModel: {},
    sendDataModel: false,
    dataRevision: 0,
    assistantRevision: 0
  };
}

function readGenerations(metadata: JsonObject): Map<string, number> {
  const out = new Map<string, number>();
  for (const [k, v] of Object.entries(objectOrEmpty(metadata.a2uiSurfaceGenerations))) {
    if (typeof v === 'number' && Number.isInteger(v) && v >= 0) out.set(k, v);
  }
  return out;
}

type SurfaceState = {
  active: Map<string, PersistedA2uiSurface>;
  closed: Set<string>;
  drafts: Map<string, A2uiDraftEntry>;
  generations: Map<string, number>;
};

function readState(metadata: JsonObject): SurfaceState {
  return {
    active: readSurfaces(metadata),
    closed: readClosed(metadata),
    drafts: readDrafts(metadata),
    generations: readGenerations(metadata)
  };
}

function writeState(metadata: JsonObject, state: SurfaceState): JsonObject {
  return {
    ...metadata,
    ...surfaceMetadata(state.active),
    ...draftMetadata(state.drafts),
    a2uiClosedSurfaces: [...state.closed],
    a2uiSurfaceGenerations: Object.fromEntries(state.generations)
  };
}

function withSource(surface: PersistedA2uiSurface, seq: number | undefined): PersistedA2uiSurface {
  if (seq === undefined) return surface;
  return { ...surface, sourceRange: { first: surface.sourceRange?.first ?? seq, last: seq } };
}

function applyEnvelope(state: SurfaceState, envelope: A2uiMessage, seq?: number): void {
  const surfaceId = surfaceIdOf(envelope);
  const previous = state.active.get(surfaceId);
  if (isDeleteSurface(envelope)) {
    state.active.delete(surfaceId);
    state.drafts.delete(surfaceId);
    addClosedTombstone(state.closed, surfaceId);
    return;
  }
  if (isCreateSurface(envelope)) {
    const { catalogId, sendDataModel } = envelope.createSurface;
    const wasClosed = state.closed.delete(surfaceId);
    const hadPrior = wasClosed || Boolean(previous) || state.generations.has(surfaceId);
    state.drafts.delete(surfaceId);
    const prevGen = previous?.generation ?? state.generations.get(surfaceId) ?? 0;
    const generation = hadPrior ? prevGen + 1 : 0;
    putRecent(state.generations, surfaceId, generation, MAX_CLOSED_SURFACES);
    putRecentSurface(state, surfaceId, withSource({
      ...emptySurface(surfaceId, catalogId),
      sendDataModel: sendDataModel === true,
      generation
    }, seq));
    return;
  }
  if (!previous) return;
  if (isUpdateComponents(envelope)) {
    const components = Object.fromEntries(envelope.updateComponents.components
      .filter(item => item && typeof item.id === 'string' && typeof item.component === 'string')
      .map(item => [item.id, item]));
    putRecentSurface(state, surfaceId, withSource({ ...previous, components: { ...previous.components, ...components } }, seq));
  }
  if (isUpdateDataModel(envelope)) {
    const { path, value } = envelope.updateDataModel;
    const nextModel = updateModel(previous.dataModel, path, value);
    putRecentSurface(state, surfaceId, withSource({
      ...previous,
      dataModel: nextModel,
      baseBytes: jsonBytes(nextModel),
      dataRevision: previous.dataRevision + 1,
      assistantRevision: (previous.assistantRevision ?? previous.dataRevision) + 1
    }, seq));
  }
}

function isSurfaceEnvelope(value: unknown): value is A2uiMessage {
  if (!isObject(value)) return false;
  if ('createSurface' in value) {
    const create = objectOrEmpty(value.createSurface);
    return typeof create.surfaceId === 'string' && typeof create.catalogId === 'string';
  }
  if ('updateComponents' in value) {
    const update = objectOrEmpty(value.updateComponents);
    return typeof update.surfaceId === 'string' && Array.isArray(update.components);
  }
  if ('updateDataModel' in value) {
    const update = objectOrEmpty(value.updateDataModel);
    return typeof update.surfaceId === 'string' && (update.path === undefined || typeof update.path === 'string');
  }
  return isObject(value.deleteSurface) && typeof value.deleteSurface.surfaceId === 'string';
}

export function applyA2uiEnvelopesToSessionMetadata(
  metadata: JsonObject,
  envelopes: readonly A2uiMessage[]
): JsonObject {
  if (envelopes.length === 0) return metadata;
  const state = readState(metadata);
  for (const envelope of envelopes) applyEnvelope(state, envelope);
  return writeState(metadata, state);
}

export interface A2uiSurfaceNodeRef {
  id?: string;
  sessionId?: string;
  seq: number;
  role?: SessionMessage['role'];
  parts?: SessionMessage['parts'];
  key?: string;
  createdAt?: string;
  surfaceOp?: string;
  replacesStart?: number;
  replacesEnd?: number;
}

function resolveReplacementSourceSeq(nodes: ReadonlyMap<number, A2uiSurfaceNodeRef>, seq: number): number {
  let source = seq;
  for (;;) {
    const node = nodes.get(source);
    const start = node?.replacesStart;
    if (node?.surfaceOp !== 'replace' || start === undefined || start !== node.replacesEnd || start >= source) {
      return source;
    }
    source = start;
  }
}

function applyWalNodeToLiveMap(
  live: Map<number, A2uiSurfaceNodeRef>,
  nodesMap: ReadonlyMap<number, A2uiSurfaceNodeRef>,
  node: A2uiSurfaceNodeRef
): void {
  const op = node.surfaceOp;
  const hasSurf = Array.isArray(node.parts) && node.parts.some(p => p.type === 'surface_update');
  if (!op || op === 'append') {
    if (hasSurf) live.set(node.seq, node);
    return;
  }
  const start = node.replacesStart;
  const end = node.replacesEnd;
  if (op === 'hide' && typeof start === 'number' && typeof end === 'number') {
    for (const seq of [...live.keys()]) {
      if (start <= seq && seq <= end) live.delete(seq);
    }
    return;
  }
  if (op === 'replace' && hasSurf) {
    const sourceSeq =
      start !== undefined && start === end ? resolveReplacementSourceSeq(nodesMap, node.seq) : node.seq;
    live.set(sourceSeq, { ...node, seq: sourceSeq });
  }
}

function collectCompactedSurfaceAppends(
  indexed: Array<{ order: number; message: SessionMessage }>,
  nodesMap: ReadonlyMap<number, A2uiSurfaceNodeRef>,
  afterSeq: number,
  isSourceSeqVisible?: (seq: number) => boolean
): void {
  const coveredSeqs = new Set<number>();
  for (const { message } of indexed) {
    if (message.parts.some(p => p.type === 'surface_update')) {
      const seq = message.replaces?.endSeq ?? message.seq;
      if (seq !== undefined) coveredSeqs.add(seq);
    }
  }
  const live = new Map<number, A2uiSurfaceNodeRef>();
  for (const node of nodesMap.values()) {
    applyWalNodeToLiveMap(live, nodesMap, node);
  }
  for (const [sourceSeq, node] of live) {
    if (sourceSeq <= afterSeq || coveredSeqs.has(sourceSeq) || !Array.isArray(node.parts)) continue;
    if (isSourceSeqVisible && !isSourceSeqVisible(sourceSeq)) continue;
    indexed.push({
      order: indexed.length,
      message: {
        id: node.id ?? `a2ui-wal-${sourceSeq}`,
        sessionId: node.sessionId ?? '',
        seq: sourceSeq,
        role: node.role ?? 'tool',
        parts: node.parts,
        createdAt: node.createdAt ?? ''
      }
    });
  }
}

export function resolveA2uiSourceMessages(
  messages: readonly SessionMessage[],
  options?: {
    afterSeq?: number;
    readHistoryById?: (messageId: string) => unknown;
    listSurfaceNodes?: () => readonly A2uiSurfaceNodeRef[];
    isSourceSeqVisible?: (seq: number) => boolean;
  }
): SessionMessage[] {
  const afterSeq = options?.afterSeq ?? 0;
  const readHistoryById = options?.readHistoryById;
  const listSurfaceNodes = options?.listSurfaceNodes;
  let nodes: Map<number, A2uiSurfaceNodeRef> | undefined;
  const indexed: Array<{ order: number; message: SessionMessage }> = [];
  let hasCompactedSummary = false;
  for (const [order, message] of messages.entries()) {
    if (message.replaces || message.key === 'compact-summary') hasCompactedSummary = true;
    if (
      message.seq === undefined ||
      !readHistoryById ||
      !listSurfaceNodes ||
      message.replaces ||
      message.seq <= afterSeq ||
      readHistoryById(message.id)
    ) {
      indexed.push({ order, message });
      continue;
    }
    nodes ??= new Map(listSurfaceNodes().map(node => [node.seq, node]));
    const seq = resolveReplacementSourceSeq(nodes, message.seq);
    if (options?.isSourceSeqVisible ? options.isSourceSeqVisible(seq) : true) {
      indexed.push({ order, message: { ...message, seq } });
    }
  }
  if (listSurfaceNodes && (hasCompactedSummary || messages.length === 0)) {
    nodes ??= new Map(listSurfaceNodes().map(node => [node.seq, node]));
    collectCompactedSurfaceAppends(indexed, nodes, afterSeq, options?.isSourceSeqVisible);
  }
  indexed.sort((a, b) => {
    const aSeq = a.message.replaces?.endSeq ?? a.message.seq;
    const bSeq = b.message.replaces?.endSeq ?? b.message.seq;
    if (aSeq !== undefined && bSeq !== undefined && aSeq !== bSeq) return aSeq - bSeq;
    return a.order - b.order;
  });
  return indexed.map(entry => entry.message);
}

/** Store the canonical model and advance the cursor together, including across transcript compaction. */
export function replaySessionA2uiMetadata(
  metadata: JsonObject,
  messages: readonly SessionMessage[]
): JsonObject {
  const cursor = objectOrEmpty(metadata.a2uiSurfaceCursor);
  const afterSeq = typeof cursor.seq === 'number' ? cursor.seq : undefined;
  const afterIndex = messages.findLastIndex(message => message.id === cursor.messageId);
  const ordered = [...messages.entries()].sort(([ai, a], [bi, b]) => {
    const aSeq = a.replaces?.endSeq ?? a.seq;
    const bSeq = b.replaces?.endSeq ?? b.seq;
    if (aSeq !== undefined && bSeq !== undefined && aSeq !== bSeq) return aSeq - bSeq;
    return ai - bi;
  });
  const seenSeqs = new Set<number>();
  let state: SurfaceState | undefined;
  let lastUpdate: { messageId: string; seq: number | undefined } | undefined;
  for (const [index, message] of ordered) {
    const seq = message.replaces?.endSeq ?? message.seq;
    if (seq === undefined ? index <= afterIndex : afterSeq !== undefined && seq <= afterSeq) continue;
    if (seq !== undefined) {
      if (seenSeqs.has(seq)) continue;
      seenSeqs.add(seq);
    }
    for (const part of message.parts) {
      if (part.type !== 'surface_update') continue;
      for (const envelope of part.messages) {
        if (!isSurfaceEnvelope(envelope)) continue;
        state ??= readState(metadata);
        applyEnvelope(state, envelope, seq);
        const prevMaxSeq = lastUpdate?.seq ?? afterSeq ?? 0;
        if (seq === undefined || seq >= prevMaxSeq) {
          lastUpdate = {
            messageId: message.id,
            seq: Math.max(prevMaxSeq, seq ?? 0) || undefined
          };
        }
      }
    }
  }
  if (!state || !lastUpdate) return metadata;
  return {
    ...writeState(metadata, state),
    a2uiSurfaceCursor: lastUpdate
  };
}

export function foldSessionA2uiSurfaces(
  session: SessionRecord,
  messages: readonly SessionMessage[]
): Map<string, PersistedA2uiSurface> {
  const state = readState(replaySessionA2uiMetadata(session.metadata ?? {}, messages));
  for (const [id, surface] of state.active) {
    const draft = state.drafts.get(id);
    if (draft?.dataRevision === surface.dataRevision && (draft.generation ?? 0) === (surface.generation ?? 0)) {
      state.active.set(id, { ...surface, dataModel: overlayModel(surface.dataModel, draft.dataModel) });
    }
  }
  // Keep only an ID for each closed surface so compacted cards still reject stale clicks.
  for (const id of state.closed) state.active.set(id, { ...emptySurface(id, ''), deleted: true });
  return state.active;
}

function serializeValidatedDraftModel(
  surfaceId: string,
  dataRevision: number,
  dataModel: JsonObject,
  generation: number | undefined
): string {
  const validGen = generation === undefined || (Number.isInteger(generation) && generation >= 0);
  if (!surfaceId || !Number.isInteger(dataRevision) || dataRevision < 0 || !validGen || !isObject(dataModel)) {
    throw new A2uiActionValidationError('surfaceId, a non-negative dataRevision and a dataModel object are required');
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(dataModel);
  } catch {
    throw new A2uiActionValidationError('draft dataModel must be JSON serializable');
  }
  if (!serialized || Buffer.byteLength(serialized) > MAX_A2UI_DRAFT_BYTES) {
    throw new A2uiActionValidationError(`draft dataModel exceeds ${MAX_A2UI_DRAFT_BYTES} bytes`);
  }
  return serialized;
}

function hasRecordedA2uiHistory(metadata: JsonObject): boolean {
  return (
    isObject(metadata.a2uiSurfaces) ||
    Array.isArray(metadata.a2uiClosedSurfaces) ||
    isObject(metadata.a2uiSurfaceCursor)
  );
}

function assertDraftExpandedBudget(baseDataModel: JsonModel, dataModel: JsonObject): void {
  validateSparsePatchTree(baseDataModel, dataModel, {
    unpopulatedSlots: 0,
    maxUnpopulatedSlots: MAX_SPARSE_UNPOPULATED_SLOTS
  });
  if (jsonBytes(overlayModel(baseDataModel, dataModel)) - jsonBytes(baseDataModel) > MAX_A2UI_DRAFT_BYTES) {
    throw new A2uiActionValidationError(`draft dataModel exceeds ${MAX_A2UI_DRAFT_BYTES} bytes`);
  }
}

function isStaleDraftWrite(
  active: PersistedA2uiSurface | undefined,
  existing: A2uiDraftEntry | undefined,
  activeGen: number,
  inputGen: number,
  dataRevision: number
): boolean {
  if (inputGen !== activeGen) return true;
  if (active && dataRevision !== active.dataRevision) return true;
  return Boolean(existing && (existing.generation ?? 0) === inputGen && dataRevision < existing.dataRevision);
}

export function recordSessionA2uiDraft(
  metadata: JsonObject,
  input: { surfaceId: string; dataRevision: number; dataModel: JsonObject; generation?: number },
  messages: readonly SessionMessage[] = []
): JsonObject {
  const surfaceId = stringValue(input.surfaceId);
  const { dataRevision, dataModel, generation } = input;
  const serialized = serializeValidatedDraftModel(surfaceId, dataRevision, dataModel, generation);
  const synced = messages.length > 0 ? replaySessionA2uiMetadata(metadata, messages) : metadata;
  const state = readState(synced);
  if (state.closed.has(surfaceId)) throw new A2uiActionValidationError('surface has been closed');
  const active = state.active.get(surfaceId);
  if (hasRecordedA2uiHistory(synced) && !active) {
    throw new A2uiActionValidationError('surface is unknown or no longer active');
  }
  assertDraftExpandedBudget(active?.dataModel ?? {}, dataModel);
  const activeGen = active?.generation ?? state.generations.get(surfaceId) ?? 0;
  const inputGen = generation ?? 0;
  if (isStaleDraftWrite(active, state.drafts.get(surfaceId), activeGen, inputGen, dataRevision)) {
    return synced;
  }
  putRecent(state.drafts, surfaceId, {
    dataRevision,
    generation: inputGen,
    dataModel: JSON.parse(serialized),
    updatedAt: new Date().toISOString()
  });
  return { ...synced, ...draftMetadata(state.drafts) };
}

function resolveServerPointer(model: unknown, pointer: string): unknown {
  if (pointer === '' || pointer === '/') return model;
  const rawPath = pointer.startsWith('/') ? pointer : `/${pointer}`;
  if (/~(?![01])/.test(rawPath)) return undefined;
  const tokens = rawPath.slice(1).split('/').map(t => t.replaceAll('~1', '/').replaceAll('~0', '~'));
  let cur: unknown = model;
  for (const token of tokens) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur)) {
      if (!/^(0|[1-9]\d*)$/.test(token)) return undefined;
      cur = cur[Number(token)];
    } else if (isObject(cur)) {
      cur = ownValue(cur, token);
    } else {
      return undefined;
    }
  }
  return cur;
}

function resolveServerScopedPath(path: string, scopePrefix = ''): string {
  if (path === '') return scopePrefix || '/';
  if (path.startsWith('/')) return path;
  return scopePrefix ? `${scopePrefix}/${path}` : `/${path}`;
}

function isServerPathRef(value: unknown): value is { path: string } {
  return isObject(value) && typeof value.path === 'string' && Object.keys(value).length === 1;
}

function isServerCallRef(value: unknown): value is { call: string; args?: JsonObject } {
  if (!isObject(value) || typeof value.call !== 'string') return false;
  if (value.args !== undefined && !isObject(value.args)) return false;
  return Object.keys(value).every(k => k === 'call' || k === 'args' || k === 'returnType');
}

function stringifyServerDynamic(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

const SERVER_ISO_PARTS_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:([Zz])|([+-])(\d{2}):?(\d{2})?)?)?$/;

function parseServerIsoDate(raw: string): Date | null {
  const m = SERVER_ISO_PARTS_RE.exec(raw.trim());
  if (!m) return null;
  const [y, mo, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const [h, mi, s] = [m[4] ? Number(m[4]) : 0, m[5] ? Number(m[5]) : 0, m[6] ? Number(m[6]) : 0];
  const ms = m[7] ? Number(m[7].slice(0, 3).padEnd(3, '0')) : 0;
  const wall = new Date(0);
  wall.setUTCFullYear(y, mo - 1, day);
  wall.setUTCHours(h, mi, s, ms);
  if (
    wall.getUTCFullYear() !== y ||
    wall.getUTCMonth() !== mo - 1 ||
    wall.getUTCDate() !== day ||
    wall.getUTCHours() !== h ||
    wall.getUTCMinutes() !== mi ||
    wall.getUTCSeconds() !== s
  ) {
    return null;
  }
  if (!m[9]) return wall;
  const tzH = m[10] ? Number(m[10]) : 0;
  const tzM = m[11] ? Number(m[11]) : 0;
  if (tzH > 23 || tzM > 59) return null;
  const offsetMin = m[9] === '-' ? -(tzH * 60 + tzM) : tzH * 60 + tzM;
  return new Date(wall.getTime() - offsetMin * 60_000);
}

function formatServerDateArg(v: unknown): string {
  let d: Date | null = null;
  if (v instanceof Date) d = v;
  else if (typeof v === 'number') d = new Date(v);
  else if (typeof v === 'string') d = parseServerIsoDate(v);
  if (!d || Number.isNaN(d.getTime())) return '';
  return d.toISOString();
}

function evalServerCall(
  ref: { call: string; args?: JsonObject },
  model: unknown,
  scopePrefix: string,
  depth: number
): unknown {
  const rawArgs = ref.args;
  if (ref.call === 'concat') {
    const rawValues = rawArgs ? ownValue(rawArgs, 'values') : undefined;
    if (Array.isArray(rawValues)) {
      return rawValues.map(item => stringifyServerDynamic(resolveServerDynamic(item, model, scopePrefix, depth + 1))).join('');
    }
    const resolved = resolveServerDynamic(rawValues, model, scopePrefix, depth + 1);
    return Array.isArray(resolved) ? resolved.map(stringifyServerDynamic).join('') : '';
  }
  if (ref.call === 'formatDate') {
    const v = resolveServerDynamic(rawArgs ? ownValue(rawArgs, 'value') : undefined, model, scopePrefix, depth + 1);
    return formatServerDateArg(v);
  }
  return `[fn ${ref.call}]`;
}

function isServerDynamicRef(value: unknown): boolean {
  return isServerPathRef(value) || isServerCallRef(value);
}

function resolveServerDynamic(value: unknown, model: unknown, scopePrefix = '', depth = 0): unknown {
  if (depth > 16) return undefined;
  if (isServerPathRef(value)) {
    return resolveServerPointer(model, resolveServerScopedPath(value.path, scopePrefix));
  }
  if (isServerCallRef(value)) {
    return evalServerCall(value, model, scopePrefix, depth);
  }
  return value;
}

function resolveDeclaredButtonActionName(component: A2uiComponent, dataModel: JsonModel, scopePrefix: string): unknown {
  if (isServerDynamicRef(component.action)) {
    const bound = objectOrEmpty(resolveServerDynamic(component.action, dataModel, scopePrefix));
    return objectOrEmpty(bound.event).name;
  }
  const action = objectOrEmpty(component.action);
  if (isServerDynamicRef(action.event)) {
    return objectOrEmpty(resolveServerDynamic(action.event, dataModel, scopePrefix)).name;
  }
  return resolveServerDynamic(objectOrEmpty(action.event).name, dataModel, scopePrefix);
}

function resolveDeclaredRowActionName(component: A2uiComponent, dataModel: JsonModel, scopePrefix: string): unknown {
  if (isServerDynamicRef(component.rowAction)) {
    const bound = resolveServerDynamic(component.rowAction, dataModel, scopePrefix);
    return isObject(bound) ? bound.name : bound;
  }
  return isObject(component.rowAction)
    ? resolveServerDynamic(component.rowAction.name, dataModel, scopePrefix)
    : component.rowAction;
}

function declaresAction(component: A2uiComponent, name: string, dataModel: JsonModel, scopePrefix = ''): boolean {
  const eventName = resolveDeclaredButtonActionName(component, dataModel, scopePrefix);
  const rowAction = resolveDeclaredRowActionName(component, dataModel, scopePrefix);
  if (eventName === name || rowAction === name) return true;
  if (component.component === 'ApprovalRequest') return name === 'approval.approve' || name === 'approval.deny';
  return component.component === 'TodoEditable' && name === 'todo.save';
}

function scopeVisitKey(id: string, scope: string): string {
  return JSON.stringify([id, scope]);
}

function enqueueTemplateScopes(
  queue: Array<{ id: string; scope: string }>,
  visited: Set<string>,
  children: unknown,
  dataModel: JsonModel,
  scopePrefix: string
): void {
  if (Array.isArray(children)) {
    for (const cid of children) {
      if (typeof cid === 'string' && !visited.has(scopeVisitKey(cid, scopePrefix))) {
        queue.push({ id: cid, scope: scopePrefix });
      }
    }
    return;
  }
  if (!isObject(children) || typeof children.path !== 'string' || typeof children.componentId !== 'string') return;
  const base = resolveServerScopedPath(children.path, scopePrefix);
  const arr = resolveServerPointer(dataModel, base);
  if (!Array.isArray(arr)) return;
  const prefix = base === '/' ? '' : base;
  for (let i = 0; i < arr.length; i += 1) {
    const childScope = `${prefix}/${i}`;
    if (!visited.has(scopeVisitKey(children.componentId, childScope))) {
      queue.push({ id: children.componentId, scope: childScope });
    }
  }
}

function hasChildrenListOrTemplate(children: unknown): boolean {
  if (Array.isArray(children)) return true;
  return isObject(children) && typeof children.path === 'string' && typeof children.componentId === 'string';
}

function pushComponentChildRefs(comp: A2uiComponent, out: string[]): void {
  const isButton = comp.component === 'Button';
  if ((isButton || !hasChildrenListOrTemplate(comp.children)) && typeof comp.child === 'string') {
    out.push(comp.child);
  }
  if (isButton) return;
  if (Array.isArray(comp.children)) {
    for (const cid of comp.children) {
      if (typeof cid === 'string') out.push(cid);
    }
  } else if (isObject(comp.children) && typeof comp.children.componentId === 'string') {
    out.push(comp.children.componentId);
  }
}

function collectTemplateSubtreeIds(componentsMap: Record<string, A2uiComponent>): Set<string> {
  const ids = new Set<string>();
  const stack: string[] = [];
  for (const comp of Object.values(componentsMap)) {
    if (comp && comp.component !== 'Button' && isObject(comp.children) && typeof comp.children.componentId === 'string') {
      stack.push(comp.children.componentId);
    }
  }
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (ids.has(id)) continue;
    ids.add(id);
    const comp = componentsMap[id];
    if (comp) pushComponentChildRefs(comp, stack);
  }
  return ids;
}

function surfaceDeclaresAction(
  componentsMap: Record<string, A2uiComponent>,
  dataModel: JsonModel,
  name: string
): boolean {
  const queue: Array<{ id: string; scope: string }> = [];
  const visited = new Set<string>();
  const templateSubtree = collectTemplateSubtreeIds(componentsMap);
  if (componentsMap.root) queue.push({ id: 'root', scope: '' });
  for (const id of Object.keys(componentsMap)) {
    if (id !== 'root' && !templateSubtree.has(id)) queue.push({ id, scope: '' });
  }
  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head]!;
    const visitKey = scopeVisitKey(current.id, current.scope);
    if (visited.has(visitKey)) continue;
    visited.add(visitKey);
    const comp = componentsMap[current.id];
    if (!comp) continue;
    if (declaresAction(comp, name, dataModel, current.scope)) return true;
    const isButton = comp.component === 'Button';
    if (
      (isButton || !hasChildrenListOrTemplate(comp.children)) &&
      typeof comp.child === 'string' &&
      !visited.has(scopeVisitKey(comp.child, current.scope))
    ) {
      queue.push({ id: comp.child, scope: current.scope });
    }
    if (!isButton) {
      enqueueTemplateScopes(queue, visited, comp.children, dataModel, current.scope);
    }
  }
  return false;
}

type Measure = (text: string) => number;
const bytes: Measure = text => Buffer.byteLength(text);
const chars: Measure = text => text.length;

function fitJsonString(value: string, budget: number, size: Measure, ellipsis = '…'): string | undefined {
  if (budget < 2) return undefined;
  // Each code point consumes at least one character/byte in JSON.
  const prefix = Array.from(value.slice(0, budget * 2));
  if (/^[\uD800-\uDBFF]$/.test(prefix.at(-1) ?? '') && value.length > budget * 2) prefix.pop();
  const full = JSON.stringify(prefix.join(''));
  if (size(full) <= budget) return full;
  if (budget < size(JSON.stringify(ellipsis))) return '""';
  let low = 0;
  let high = prefix.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = JSON.stringify(prefix.slice(0, mid).join('') + ellipsis);
    if (size(candidate) <= budget) low = mid;
    else high = mid - 1;
  }
  return JSON.stringify(prefix.slice(0, low).join('') + ellipsis);
}

function fitJson(value: unknown, budget: number, size: Measure, depth = 0, ellipsis = '…'): string | undefined {
  if (typeof value === 'string') return fitJsonString(value, budget, size, ellipsis);
  if (isKeepMarker(value)) {
    const keepJson = JSON.stringify(KEEP_MARKER);
    return size(keepJson) <= budget ? keepJson : undefined;
  }
  if (depth < 32 && Array.isArray(value)) return fitJsonEntries(value.entries(), budget, size, depth, true, ellipsis);
  if (depth < 32 && isObject(value)) return fitJsonEntries(Object.entries(value), budget, size, depth, false, ellipsis);
  if (value !== null && typeof value === 'object') return undefined;
  const json = JSON.stringify(value);
  return json !== undefined && size(json) <= budget ? json : undefined;
}

function rawMeasuredSize(value: unknown, size: Measure): number {
  try {
    const raw = JSON.stringify(value);
    return raw === undefined ? Infinity : size(raw);
  } catch {
    return Infinity;
  }
}

function fitJsonEntries(
  entries: Iterable<[string | number, unknown]>,
  budget: number,
  size: Measure,
  depth: number,
  array: boolean,
  ellipsis = '…'
): string | undefined {
  if (budget < 2) return undefined;
  const list = [...entries];
  const meta = list.map(([key, value]) => ({
    key,
    value,
    prefix: array ? '' : JSON.stringify(key) + ':',
    rawSize: rawMeasuredSize(value, size)
  }));
  const output: string[] = [];
  let remaining = budget - 2;
  for (const [index, item] of meta.entries()) {
    if (remaining < 1) break;
    const comma = output.length === 0 ? 0 : 1;
    const avail = remaining - comma - size(item.prefix);
    const laterCount = meta.length - index - 1;
    const perSlotCap = Math.max(4, Math.floor(avail / (laterCount + 1)));
    let reserveLater = 0;
    for (let j = index + 1; j < meta.length; j += 1) {
      const sibling = meta[j]!;
      const sibNeed = Math.min(sibling.rawSize, perSlotCap);
      if (Number.isFinite(sibNeed)) reserveLater += 1 + size(sibling.prefix) + sibNeed;
    }
    const cappedReserve = Math.min(reserveLater, Math.floor(avail / 2));
    const itemBudget = Math.max(perSlotCap, avail - cappedReserve);
    const json = fitJson(item.value, Math.min(avail, itemBudget), size, depth + 1, ellipsis);
    if (json === undefined && array) break;
    if (json === undefined) continue;
    output.push(item.prefix + json);
    remaining -= comma + size(item.prefix) + size(json);
  }
  return array ? `[${output.join(',')}]` : `{${output.join(',')}}`;
}

function actionLabel(value: unknown): string {
  return Array.from(stringValue(value).replace(/\p{Cc}/gu, '').trim()).slice(0, 120).join('');
}

function jsonBytes(value: unknown): number {
  try {
    return bytes(JSON.stringify(value));
  } catch {
    return Infinity;
  }
}

function boundAction(surfaceId: string, name: string, body: JsonObject): ValidatedA2uiAction {
  const label = actionLabel(body.label);
  const payload: ValidatedA2uiAction = { surfaceId, name, context: {} };
  if (label) payload.label = label;
  if (typeof body.generation === 'number' && Number.isInteger(body.generation) && body.generation > 0) {
    payload.generation = body.generation;
  }
  payload.context = objectOrEmpty(body.context);
  if (isObject(body.formState)) payload.formState = body.formState;
  if (isObject(body.dataModel)) payload.dataModel = body.dataModel;
  if (body.truncated === true) payload.truncated = true;
  if (jsonBytes(payload) <= MAX_A2UI_SNAPSHOT_BYTES) return payload;

  const fields = (['formState', 'context', 'dataModel'] as const).flatMap(key => {
    const value = payload[key];
    return value === undefined ? [] : [{ key, value, size: jsonBytes(value) }];
  });
  payload.truncated = true;
  for (const { key } of fields) payload[key] = {};
  let remaining = MAX_A2UI_SNAPSHOT_BYTES - bytes(JSON.stringify(payload));
  if (remaining < 0) throw new A2uiActionValidationError('action identifiers and label exceed the snapshot limit');

  for (const [index, { key, value }] of fields.entries()) {
    let reserveLater = 0;
    for (let j = index + 1; j < fields.length; j += 1) {
      reserveLater += Math.max(0, Math.min(512, fields[j]!.size - 2));
    }
    const budget = Math.max(2, 2 + remaining - reserveLater);
    if (key === 'formState' || key === 'dataModel') {
      const fitted = fitPatchRecord(value, budget, node => node, budget, true);
      const useFallback =
        key === 'dataModel' && Object.keys(fitted).length === 0 && Object.keys(value).length > 0 && budget > 16;
      const json = useFallback ? (fitJson(value, budget, bytes, 0, WIRE_TRUNCATED_SUFFIX) ?? '{}') : JSON.stringify(fitted);
      payload[key] = JSON.parse(json);
      remaining -= bytes(json) - 2;
    } else {
      const json = fitJson(value, budget, bytes, 0, WIRE_TRUNCATED_SUFFIX) ?? '{}';
      payload[key] = JSON.parse(json);
      remaining -= bytes(json) - 2;
    }
  }
  return payload;
}

function parseActionGeneration(raw: unknown): number {
  if (raw === undefined) return 0;
  if (!Number.isInteger(raw) || Number(raw) < 0) {
    throw new A2uiActionValidationError('generation must be a non-negative integer');
  }
  return Number(raw);
}

function assertActionLifecycleTarget(
  surfaceId: string,
  actionGen: number,
  hasA2uiHistory: boolean,
  state: SurfaceState,
  stored: PersistedA2uiSurface | undefined,
  foldedSurface: PersistedA2uiSurface | undefined
): void {
  if (foldedSurface?.deleted) throw new A2uiActionValidationError('surface has been closed');
  if (hasA2uiHistory && !stored) {
    throw new A2uiActionValidationError('surface is unknown or no longer active');
  }
  if (!stored) {
    if (actionGen !== (state.generations.get(surfaceId) ?? 0)) {
      throw new A2uiActionValidationError('surface generation is stale');
    }
    return;
  }
  if (actionGen !== (stored.generation ?? 0)) {
    throw new A2uiActionValidationError('surface generation is stale');
  }
}

function assertActionDeclaredOnSurface(
  name: string,
  foldedSurface: PersistedA2uiSurface | undefined,
  postActionModel: JsonModel,
  hasCompleteBaseDiff: boolean
): void {
  const componentsMap = foldedSurface?.components ?? {};
  if (hasCompleteBaseDiff) {
    if (!surfaceDeclaresAction(componentsMap, postActionModel, name)) {
      throw new A2uiActionValidationError('action is not declared on this surface');
    }
    return;
  }
  const currentModel = foldedSurface?.dataModel ?? {};
  const declaredNow = surfaceDeclaresAction(componentsMap, currentModel, name);
  const declaredAfterEdit =
    !declaredNow &&
    postActionModel !== currentModel &&
    surfaceDeclaresAction(componentsMap, postActionModel, name);
  if (!declaredNow && !declaredAfterEdit) {
    throw new A2uiActionValidationError('action is not declared on this surface');
  }
}

function prepareWireActionBody(
  body: JsonObject,
  actionGen: number,
  stored: PersistedA2uiSurface | undefined
): JsonObject {
  const wireBody: JsonObject = actionGen > 0 ? { ...body, generation: actionGen } : body;
  if (jsonBytes(wireBody) <= MAX_A2UI_SNAPSHOT_BYTES) return wireBody;
  const base = stored?.dataModel ?? {};
  const nextWire: JsonObject = { ...wireBody };
  let resolvedForm: JsonModel | undefined;
  let formDiff: JsonObject | undefined;
  if (isObject(body.formState)) {
    resolvedForm = overlayModel(base, body.formState);
    formDiff = stored ? diffModelAgainstBase(base, resolvedForm) : body.formState;
    nextWire.formState = formDiff;
  }
  if (isObject(body.dataModel)) {
    const resolvedData = overlayModel(base, body.dataModel);
    const dataDiff = stored ? diffModelAgainstBase(base, resolvedData) : body.dataModel;
    if (Object.keys(dataDiff).length > 0) {
      nextWire.dataModel = dataDiff;
      if (formDiff && jsonBytes(nextWire) > MAX_A2UI_SNAPSHOT_BYTES) {
        const afterForm = stored ? overlayModel(base, formDiff) : resolvedForm!;
        const afterFormDiff = diffModelAgainstBase(afterForm, resolvedData);
        if (Object.keys(afterFormDiff).length > 0) nextWire.dataModel = afterFormDiff;
      }
    }
  }
  if (stored && jsonBytes(nextWire) > jsonBytes(wireBody)) return wireBody;
  return nextWire;
}

const WIRE_TRUNCATED_SUFFIX = '\u200c…';

function isWireTruncatedString(value: unknown): boolean {
  return typeof value === 'string' && value.endsWith(WIRE_TRUNCATED_SUFFIX);
}

function stripTruncatedServerValue(value: unknown): unknown {
  if (isSparseArrayPatch(value)) {
    const spec: JsonObject = {};
    for (const [k, v] of Object.entries(value.$a2uiArray)) {
      spec[k] = isWireTruncatedString(v) ? KEEP_MARKER : stripTruncatedServerValue(v);
    }
    return { $a2uiArray: spec };
  }
  if (isObject(value)) return stripTruncatedServerMap(value);
  if (Array.isArray(value)) {
    return value.map(item => (isWireTruncatedString(item) ? KEEP_MARKER : stripTruncatedServerValue(item)));
  }
  return value;
}

function stripTruncatedServerMap(patch: JsonObject): JsonObject {
  const out: JsonObject = {};
  for (const [k, v] of Object.entries(patch)) {
    if (!isWireTruncatedString(v)) out[k] = stripTruncatedServerValue(v);
  }
  return out;
}

function toSparseArraySpec(items: readonly unknown[]): JsonObject {
  const spec: JsonObject = { length: items.length };
  items.forEach((item, idx) => {
    spec[String(idx)] = item;
  });
  return spec;
}

function mergeServerPatchValue(prev: unknown, val: unknown): unknown {
  if (isObject(val)) {
    if (isKeepMarker(val)) return prev === undefined ? val : prev;
    if (isSparseArrayPatch(val)) {
      if (isSparseArrayPatch(prev)) return { $a2uiArray: mergeServerActionPatches(prev.$a2uiArray, val.$a2uiArray) };
      if (Array.isArray(prev)) return { $a2uiArray: mergeServerActionPatches(toSparseArraySpec(prev), val.$a2uiArray) };
      return val;
    }
    return isObject(prev) && !isKeepMarker(prev) && !isSparseArrayPatch(prev)
      ? mergeServerActionPatches(prev, val)
      : val;
  }
  if (Array.isArray(val)) {
    if (Array.isArray(prev)) {
      return val.map((item, idx) => (idx < prev.length ? mergeServerPatchValue(prev[idx], item) : item));
    }
    if (isSparseArrayPatch(prev)) {
      return { $a2uiArray: mergeServerActionPatches(prev.$a2uiArray, toSparseArraySpec(val)) };
    }
    return val;
  }
  return val;
}

function mergeServerActionPatches(basePatch: JsonObject, overridePatch: JsonObject): JsonObject {
  const out: JsonObject = { ...basePatch };
  for (const [k, v] of Object.entries(overridePatch)) {
    out[k] = mergeServerPatchValue(ownValue(basePatch, k), v);
  }
  return out;
}

function parseBaseDataRevision(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) return undefined;
  return raw;
}

function modelToWireObject(model: JsonModel): JsonObject {
  if (!Array.isArray(model)) return model;
  return { $a2uiArray: toSparseArraySpec(model) };
}

function computeNextStoredSurfaceModel(
  stored: PersistedA2uiSurface,
  payload: ValidatedA2uiAction,
  ignoreStaleDataModel = false,
  preserveStaleTail = false
): JsonModel {
  if (ignoreStaleDataModel) {
    if (!isObject(payload.formState)) return stored.dataModel;
    const truncated = payload.truncated === true;
    const cleanForm = truncated ? stripTruncatedServerMap(payload.formState) : payload.formState;
    return JSON.parse(JSON.stringify(overlayModel(stored.dataModel, cleanForm, truncated || preserveStaleTail)));
  }
  if (!isObject(payload.dataModel) && !isObject(payload.formState)) return stored.dataModel;
  const truncated = payload.truncated === true;
  const merged = mergeServerActionPatches(objectOrEmpty(payload.dataModel), objectOrEmpty(payload.formState));
  const cleanPatch = truncated ? stripTruncatedServerMap(merged) : merged;
  const applied = overlayModel(stored.dataModel, cleanPatch, truncated);
  return JSON.parse(JSON.stringify(applied));
}

function validateActionSparseInputs(baseDataModel: JsonModel, body: JsonObject): void {
  if (isObject(body.formState)) {
    validateSparsePatchTree(baseDataModel, body.formState, {
      unpopulatedSlots: 0,
      maxUnpopulatedSlots: MAX_SPARSE_UNPOPULATED_SLOTS
    });
  }
  if (isObject(body.dataModel)) {
    validateSparsePatchTree(baseDataModel, body.dataModel, {
      unpopulatedSlots: 0,
      maxUnpopulatedSlots: MAX_SPARSE_UNPOPULATED_SLOTS
    });
  }
  if (isObject(body.context)) {
    validateSparsePatchTree({}, body.context, {
      unpopulatedSlots: 0,
      maxUnpopulatedSlots: MAX_SPARSE_UNPOPULATED_SLOTS
    });
  }
}

function buildDeclarationCandidateModel(
  baseModel: JsonModel,
  body: JsonObject,
  ignoreStaleDataModel: boolean,
  preserveStaleTail: boolean
): JsonModel {
  const truncated = body.truncated === true;
  if (ignoreStaleDataModel) {
    if (!isObject(body.formState)) return baseModel;
    const cleanForm = truncated ? stripTruncatedServerMap(body.formState) : body.formState;
    return overlayModel(baseModel, cleanForm, truncated || preserveStaleTail);
  }
  if (!isObject(body.dataModel) && !isObject(body.formState)) return baseModel;
  const merged = mergeServerActionPatches(objectOrEmpty(body.dataModel), objectOrEmpty(body.formState));
  const cleanPatch = truncated ? stripTruncatedServerMap(merged) : merged;
  return overlayModel(baseModel, cleanPatch, truncated);
}

export function validateAndBoundA2uiAction(input: {
  session: SessionRecord;
  messages: readonly SessionMessage[];
  body: JsonObject;
}): { payload: ValidatedA2uiAction; nextMetadata: JsonObject } {
  const { session, messages, body } = input;
  const surfaceId = stringValue(body.surfaceId);
  const name = stringValue(body.name);
  if (!surfaceId || !name) throw new A2uiActionValidationError('surfaceId and name are required');
  const actionGen = parseActionGeneration(body.generation);
  const metadata = replaySessionA2uiMetadata(session.metadata ?? {}, messages);
  const state = readState(metadata);
  const stored = state.active.get(surfaceId);
  const surface = foldSessionA2uiSurfaces({ ...session, metadata }, []).get(surfaceId);
  assertActionLifecycleTarget(surfaceId, actionGen, hasRecordedA2uiHistory(metadata), state, stored, surface);
  validateActionSparseInputs(stored?.dataModel ?? {}, body);

  const baseDataRev = parseBaseDataRevision(body.baseDataRevision);
  const revIsStale = stored !== undefined && baseDataRev !== undefined && baseDataRev < stored.dataRevision;
  const staleClientSnapshot =
    stored !== undefined &&
    baseDataRev !== undefined &&
    (revIsStale || !isObject(body.formState));
  if (stored) {
    const postActionModel = buildDeclarationCandidateModel(
      stored.dataModel,
      body,
      staleClientSnapshot,
      revIsStale
    );
    const hasCompleteBaseDiff = baseDataRev !== undefined;
    assertActionDeclaredOnSurface(name, surface, postActionModel, hasCompleteBaseDiff);
  }
  const mergedForSnapshot =
    staleClientSnapshot && stored
      ? (isObject(body.formState) ? overlayModel(stored.dataModel, body.formState, revIsStale) : stored.dataModel)
      : undefined;
  const rebasedForm =
    revIsStale && stored && mergedForSnapshot !== undefined && isObject(body.formState)
      ? diffModelAgainstBase(stored.dataModel, mergedForSnapshot)
      : undefined;
  let effectiveBody = body;
  if (staleClientSnapshot && mergedForSnapshot !== undefined && isObject(body.dataModel)) {
    effectiveBody = { ...effectiveBody, dataModel: modelToWireObject(mergedForSnapshot) };
  }
  if (rebasedForm !== undefined) {
    effectiveBody = { ...effectiveBody, formState: rebasedForm };
  }

  const payload = boundAction(surfaceId, name, prepareWireActionBody(effectiveBody, actionGen, stored));
  let nextMetadata = metadata;
  if (stored) {
    putRecentSurface(state, surfaceId, {
      ...stored,
      dataModel: computeNextStoredSurfaceModel(stored, payload, staleClientSnapshot, revIsStale),
      dataRevision: stored.dataRevision + 1,
      assistantRevision: stored.assistantRevision ?? stored.dataRevision
    });
    nextMetadata = { ...nextMetadata, ...surfaceMetadata(state.active) };
    if (state.drafts.delete(surfaceId)) nextMetadata = { ...nextMetadata, ...draftMetadata(state.drafts) };
  } else if (state.drafts.delete(surfaceId)) {
    nextMetadata = { ...nextMetadata, ...draftMetadata(state.drafts) };
  }
  return { payload, nextMetadata };
}

const ACTION_TEXT_PREFIX = '[a2ui:action ';

export function parseA2uiActionMessageText(text: string): ValidatedA2uiAction | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith(ACTION_TEXT_PREFIX)) return undefined;
  for (
    let idx = trimmed.indexOf(']', ACTION_TEXT_PREFIX.length);
    idx !== -1;
    idx = trimmed.indexOf(']', idx + 1)
  ) {
    const rawName = trimmed.slice(ACTION_TEXT_PREFIX.length, idx);
    const name = stringValue(rawName);
    const rest = trimmed.slice(idx + 1);
    if (!name || !/^[ \t]+\{/.test(rest)) continue;
    try {
      const body: unknown = JSON.parse(rest.trimStart());
      if (!isObject(body)) continue;
      const surfaceId = stringValue(body.surfaceId);
      if (!surfaceId || (body.name !== undefined && body.name !== name && body.name !== rawName)) {
        continue;
      }
      return boundAction(surfaceId, name, body);
    } catch {
      continue;
    }
  }
  return undefined;
}

function projectAction(part: MessagePart): MessagePart {
  if (part.type !== 'text') return part;
  const action = parseA2uiActionMessageText(part.text);
  if (!action) return part;
  const { surfaceId, name, label, ...values } = action;
  const title = label || name;
  return {
    ...part,
    text: `User action: ${title} (action=${JSON.stringify(name)}, surface=${JSON.stringify(surfaceId)})\n`
      + `context and form values = ${JSON.stringify(values)}`
  };
}

const INLINE_PROP_FIT_CAP = MAX_A2UI_DRAFT_BYTES;

function pushComponentDetail(details: string[], key: string, value: unknown, budget = INLINE_PROP_FIT_CAP): void {
  if (value === undefined) return;
  const fitted = fitJson(value, budget, chars);
  if (fitted !== undefined) details.push(`${key}=${fitted}`);
}

function describeComponent(component: A2uiComponent): string {
  const description = `${component.id}: ${component.component}`;
  const details: string[] = [];
  if (component.child !== undefined) {
    if (typeof component.child === 'string') details.push(`child=${component.child}`);
    else pushComponentDetail(details, 'child', component.child);
  }
  pushComponentDetail(details, 'children', component.children);
  if (component.component === 'Table' && component.columns !== undefined) {
    pushComponentDetail(details, 'columns', component.columns);
  }
  for (const [key, value] of Object.entries(component)) {
    if (key === 'id' || key === 'component' || key === 'child' || key === 'children') continue;
    if (component.component === 'Table' && key === 'columns') continue;
    pushComponentDetail(details, key, value);
  }
  return details.length === 0 ? description : `${description}(${details.join(', ')})`;
}

function fitSurfaceSnapshotEntry(
  components: string[],
  dataModel: JsonModel,
  valuesBudget: number,
  rawOutlineLen: number,
  rawDataLen: number,
  minOutlineNeed: number
): { outline: string; data: string } | undefined {
  const hasComponents = components.length > 0;
  const hasData = isModelNonEmpty(dataModel);
  let outlineBudget = !hasComponents
    ? 2
    : !hasData
      ? valuesBudget - 2
      : Math.max(minOutlineNeed, Math.min(rawOutlineLen, Math.floor(valuesBudget / 2)));
  if (hasComponents && rawDataLen < valuesBudget - outlineBudget) {
    outlineBudget = Math.min(valuesBudget - Math.max(2, rawDataLen), rawOutlineLen);
  }
  const outline = fitJson(components, Math.max(2, outlineBudget), chars) ?? '[]';
  const emptyDataLiteral = Array.isArray(dataModel) ? '[]' : '{}';
  const data = fitJson(dataModel, Math.max(2, valuesBudget - outline.length), chars) ?? emptyDataLiteral;
  if ((hasComponents && (outline === '[]' || outline === '[""]')) || (hasData && (data === '{}' || data === '[]'))) {
    return undefined;
  }
  return { outline, data };
}

function describeSnapshot(
  surfaces: PersistedA2uiSurface[],
  maxChars: number
): { text: string; projected: Set<string> } {
  const projected = new Set<string>();
  if (surfaces.length === 0 || maxChars < ACTIVE_SURFACES_HEADER.length) return { text: '', projected };
  let text = ACTIVE_SURFACES_HEADER;
  for (const [index, surface] of surfaces.entries()) {
    const prefix = `\n- surfaceId=${JSON.stringify(surface.surfaceId)} catalogId=${JSON.stringify(surface.catalogId)} components=`;
    const dataLabel = ' dataModel=';
    const needsEllipsis = projected.size < index || index + 1 < surfaces.length;
    const tailReserve = needsEllipsis ? '\n…'.length : 0;
    const remaining = maxChars - text.length - tailReserve;
    const components = Object.values(surface.components).map(describeComponent);
    const hasComponents = components.length > 0;
    const hasData = isModelNonEmpty(surface.dataModel);
    const rawOutlineLen = rawMeasuredSize(components, chars);
    const rawDataLen = rawMeasuredSize(surface.dataModel, chars);
    const minOutlineNeed = hasComponents ? Math.min(rawOutlineLen, 96) : 2;
    const minDataNeed = hasData ? Math.min(rawDataLen, 96) : 2;
    const minUsefulLength = prefix.length + dataLabel.length + minOutlineNeed + minDataNeed;
    if (minUsefulLength > remaining) continue;
    const fairShare = Math.floor((maxChars - text.length) / (surfaces.length - index));
    const allowance = Math.min(remaining, Math.max(minUsefulLength, fairShare));
    const overhead = prefix.length + dataLabel.length;
    let fitted = fitSurfaceSnapshotEntry(
      components,
      surface.dataModel,
      allowance - overhead,
      rawOutlineLen,
      rawDataLen,
      minOutlineNeed
    );
    if (!fitted && remaining > allowance) {
      const expanded = Math.min(remaining, Math.max(allowance * 2, overhead + 512));
      fitted = fitSurfaceSnapshotEntry(
        components,
        surface.dataModel,
        expanded - overhead,
        rawOutlineLen,
        rawDataLen,
        minOutlineNeed
      );
    }
    if (!fitted) continue;
    text += prefix + fitted.outline + dataLabel + fitted.data;
    projected.add(surface.surfaceId);
  }
  if (projected.size < surfaces.length && text.length + '\n…'.length <= maxChars) text += '\n…';
  return { text, projected };
}

function callResetsSurface(envelopes: unknown, surfaceId: string): boolean {
  if (!Array.isArray(envelopes)) return false;
  return envelopes.some(
    env =>
      isSurfaceEnvelope(env) &&
      surfaceIdOf(env) === surfaceId &&
      (isCreateSurface(env) || isDeleteSurface(env))
  );
}

function compactedCalls(
  messages: readonly SessionMessage[],
  projected: ReadonlySet<string>,
  surfaces: ReadonlyMap<string, PersistedA2uiSurface>
): Map<ToolCallPart, ToolCallPart> {
  const latestResetCallIndex = new Map<string, number>();
  const pending = new Map<string, { call: ToolCallPart; callIndex: number }>();
  const closed: Array<{ call: ToolCallPart; callIndex: number }> = [];
  for (const [index, message] of messages.entries()) {
    for (const part of message.parts) {
      if (part.type === 'tool_call') pending.set(part.toolCallId, { call: part, callIndex: index });
      if (part.type !== 'tool_result') continue;
      const entry = pending.get(part.toolCallId);
      pending.delete(part.toolCallId);
      if (entry?.call.name === 'a2ui_render') {
        closed.push(entry);
        const sid = entry.call.input?.surfaceId;
        if (part.ok !== false && typeof sid === 'string' && callResetsSurface(entry.call.input?.messages, sid)) {
          latestResetCallIndex.set(sid, Math.max(latestResetCallIndex.get(sid) ?? -1, entry.callIndex));
        }
      }
    }
  }

  const compacted = new Map<ToolCallPart, ToolCallPart>();
  for (const { call, callIndex } of closed) {
    const { surfaceId, catalogId, messages: envelopes } = call.input ?? {};
    if (typeof surfaceId !== 'string' || !Array.isArray(envelopes)) continue;
    const superseded = (latestResetCallIndex.get(surfaceId) ?? -1) > callIndex || surfaces.get(surfaceId)?.deleted;
    if (!projected.has(surfaceId) && !superseded) continue;
    compacted.set(call, {
      ...call,
      input: {
        surfaceId,
        ...(typeof catalogId === 'string' && catalogId ? { catalogId } : {}),
        _compacted: COMPACTED_RENDER,
        envelopeCount: envelopes.length
      }
    });
  }
  return compacted;
}

export function projectA2uiMessagesForModel(
  session: SessionRecord,
  messages: SessionMessage[],
  options?: {
    maxSnapshotChars?: number;
    replaySurfaceUpdates?: boolean;
    isSourceVisible?: (range: SourceRange | undefined) => boolean;
  }
): SessionMessage[] {
  const surfaces = foldSessionA2uiSurfaces(session, options?.replaySurfaceUpdates === false ? [] : messages);
  const lastUser = messages.findLastIndex(message => message.role === 'user');
  const active = [...surfaces.values()].reverse().filter(surface =>
    !surface.deleted && (options?.isSourceVisible?.(surface.sourceRange) ?? true)
  );
  const maxChars = options?.maxSnapshotChars ?? 4800;
  const snapshot = describeSnapshot(lastUser >= 0 ? active : [], maxChars);
  const compacted = compactedCalls(messages, snapshot.projected, surfaces);

  return messages.map((message, index) => {
    const parts = message.parts.map(part => {
      if (message.role === 'user') return projectAction(part);
      if (part.type === 'tool_call') return compacted.get(part) ?? part;
      return part;
    });
    if (index === lastUser && snapshot.text) parts.push({ type: 'text', text: snapshot.text });
    return parts.length === message.parts.length && parts.every((part, i) => part === message.parts[i])
      ? message
      : { ...message, parts };
  });
}
