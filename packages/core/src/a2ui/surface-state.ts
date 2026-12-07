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

type JsonObject = Record<string, unknown>;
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
  dataModel: JsonObject;
  sendDataModel: boolean;
  deleted?: boolean;
  dataRevision: number;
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

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function ownValue(record: JsonObject, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

const KEEP_MARKER: JsonObject = { $a2uiKeep: 1 };

function isKeepMarker(value: unknown): boolean {
  return isObject(value) && value.$a2uiKeep === 1;
}

function overlayArray(base: readonly unknown[], patch: readonly unknown[]): unknown[] {
  if (base.length !== patch.length) return patch.map(item => (isKeepMarker(item) ? null : item));
  return patch.map((item, idx) => overlayValue(base[idx], item));
}

function overlayValue(previous: unknown, value: unknown): unknown {
  if (isKeepMarker(value)) return previous;
  if (isObject(previous) && isObject(value)) return overlayModel(previous, value);
  if (Array.isArray(previous) && Array.isArray(value)) return overlayArray(previous, value);
  return value;
}

function overlayModel(base: JsonObject, patch: JsonObject): JsonObject {
  const overrides = Object.entries(patch).map(([key, value]) => {
    const previous = ownValue(base, key);
    return [key, overlayValue(previous, value)];
  });
  return { ...base, ...Object.fromEntries(overrides) };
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

function updateModel(model: JsonObject, path: string | undefined, value: unknown): JsonObject {
  if (!path || path === '/') return objectOrEmpty(value);
  if (!path.startsWith('/') || /~(?![01])/.test(path)) return model;
  const tokens = path.slice(1).split('/').map(token => token.replaceAll('~1', '/').replaceAll('~0', '~'));
  return objectOrEmpty(updatePointer(model, tokens, 0, value));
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

function arrayPlaceholder(item: unknown): unknown {
  if (isObject(item)) return {};
  return jsonBytes(item) <= 15 ? item : KEEP_MARKER;
}

function diffValueAgainstBase(
  base: unknown,
  cur: unknown,
  inArray: boolean
): { changed: boolean; value: unknown } {
  if (sameSerialized(base, cur)) {
    return { changed: false, value: inArray ? arrayPlaceholder(cur) : undefined };
  }
  if (isObject(base) && isObject(cur)) {
    const diff = diffModelAgainstBase(base, cur);
    return { changed: Object.keys(diff).length > 0, value: diff };
  }
  if (Array.isArray(base) && Array.isArray(cur) && base.length === cur.length) {
    let changed = false;
    const items = cur.map((item, idx) => {
      const res = diffValueAgainstBase(base[idx], item, true);
      if (res.changed) changed = true;
      return res.value;
    });
    return { changed, value: changed ? items : KEEP_MARKER };
  }
  return { changed: true, value: cur };
}

function diffModelAgainstBase(base: JsonObject, cur: JsonObject): JsonObject {
  const out: JsonObject = {};
  for (const [key, val] of Object.entries(cur)) {
    if (isKeepMarker(val)) continue;
    const prev = ownValue(base, key);
    const res = diffValueAgainstBase(prev, val, false);
    if (res.changed) out[key] = res.value;
  }
  return out;
}

function fitPatchAny(
  value: unknown,
  maxBytes: number,
  wrap: (node: unknown) => JsonObject,
  leafLimit: number
): unknown {
  if (isObject(value)) return fitPatchRecord(value, maxBytes, wrap, leafLimit);
  if (Array.isArray(value)) return fitPatchArray(value, maxBytes, wrap, leafLimit);
  return jsonBytes(value) <= leafLimit ? value : undefined;
}

function fitPatchArray(
  items: readonly unknown[],
  maxBytes: number,
  wrap: (node: unknown[]) => JsonObject,
  leafLimit: number
): unknown[] | undefined {
  const out = items.map(item => arrayPlaceholder(item));
  if (jsonBytes(wrap(out)) > maxBytes) return undefined;
  const order = items.map((item, idx) => ({ item, idx, size: jsonBytes(item) }));
  order.sort((a, b) => a.size - b.size);
  for (const { item, idx } of order) {
    const nextItem = fitPatchAny(item, maxBytes, child => {
      const copy = [...out];
      copy[idx] = child;
      return wrap(copy);
    }, leafLimit);
    if (nextItem === undefined) continue;
    const candidate = [...out];
    candidate[idx] = nextItem;
    if (jsonBytes(wrap(candidate)) <= maxBytes) out[idx] = nextItem;
  }
  return out;
}

function fitPatchRecord(
  patch: JsonObject,
  maxBytes: number,
  wrap: (node: JsonObject) => JsonObject = node => node,
  leafLimit = MAX_A2UI_DRAFT_BYTES
): JsonObject {
  if (isKeepMarker(patch)) return patch;
  let next: JsonObject = {};
  const entries = Object.entries(patch).map(([key, value]) => ({ key, value, size: jsonBytes(value) }));
  entries.sort((a, b) => a.size - b.size);
  for (const { key, value } of entries) {
    const fitted = fitPatchAny(value, maxBytes, child => wrap({ ...next, [key]: child }), leafLimit);
    if (fitted === undefined) continue;
    if (isObject(value) && !isKeepMarker(value) && Object.keys(value).length > 0 && isObject(fitted) && Object.keys(fitted).length === 0) {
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
  return { surfaceId, catalogId, components: {}, dataModel: {}, sendDataModel: false, dataRevision: 0 };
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
    if (hadPrior) state.drafts.delete(surfaceId);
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
      dataRevision: previous.dataRevision + 1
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

/** Store the canonical model and advance the cursor together, including across transcript compaction. */
export function replaySessionA2uiMetadata(
  metadata: JsonObject,
  messages: readonly SessionMessage[]
): JsonObject {
  const cursor = objectOrEmpty(metadata.a2uiSurfaceCursor);
  const afterSeq = typeof cursor.seq === 'number' ? cursor.seq : undefined;
  const afterIndex = messages.findLastIndex(message => message.id === cursor.messageId);
  let state: SurfaceState | undefined;
  let lastUpdate: { messageId: string; seq: number | undefined } | undefined;
  for (const [index, message] of messages.entries()) {
    const seq = message.replaces?.endSeq ?? message.seq;
    if (seq === undefined ? index <= afterIndex : afterSeq !== undefined && seq <= afterSeq) continue;
    for (const part of message.parts) {
      if (part.type !== 'surface_update') continue;
      for (const envelope of part.messages) {
        if (!isSurfaceEnvelope(envelope)) continue;
        state ??= readState(metadata);
        applyEnvelope(state, envelope, seq);
        lastUpdate = {
          messageId: message.id,
          seq: Math.max(lastUpdate?.seq ?? afterSeq ?? 0, seq ?? 0) || undefined
        };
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

export function recordSessionA2uiDraft(
  metadata: JsonObject,
  input: { surfaceId: string; dataRevision: number; dataModel: JsonObject; generation?: number },
  messages: readonly SessionMessage[] = []
): JsonObject {
  const surfaceId = stringValue(input.surfaceId);
  const { dataRevision, dataModel, generation } = input;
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
  const synced = messages.length > 0 ? replaySessionA2uiMetadata(metadata, messages) : metadata;
  const state = readState(synced);
  const hasA2uiHistory =
    isObject(synced.a2uiSurfaces) ||
    Array.isArray(synced.a2uiClosedSurfaces) ||
    isObject(synced.a2uiSurfaceCursor);
  if (state.closed.has(surfaceId)) {
    throw new A2uiActionValidationError('surface has been closed');
  }
  const active = state.active.get(surfaceId);
  if (hasA2uiHistory && !active) {
    throw new A2uiActionValidationError('surface is unknown or no longer active');
  }
  const activeGen = active?.generation ?? state.generations.get(surfaceId) ?? 0;
  const inputGen = generation ?? 0;
  if (active && (inputGen !== activeGen || dataRevision < active.dataRevision)) {
    return synced;
  }
  const existing = state.drafts.get(surfaceId);
  if (existing && (existing.generation ?? 0) === inputGen && dataRevision < existing.dataRevision) {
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

function declaresAction(component: A2uiComponent, name: string): boolean {
  const event = objectOrEmpty(objectOrEmpty(component.action).event);
  const rowAction = isObject(component.rowAction) ? component.rowAction.name : component.rowAction;
  if (event.name === name || rowAction === name) return true;
  if (component.component === 'ApprovalRequest') return name === 'approval.approve' || name === 'approval.deny';
  return component.component === 'TodoEditable' && name === 'todo.save';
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
  payload.context = objectOrEmpty(body.context);
  if (isObject(body.formState)) payload.formState = body.formState;
  if (isObject(body.dataModel)) payload.dataModel = body.dataModel;
  if (body.truncated === true) payload.truncated = true;
  if (jsonBytes(payload) <= MAX_A2UI_SNAPSHOT_BYTES) return payload;

  const fields = (['context', 'formState', 'dataModel'] as const).flatMap(key => {
    const value = payload[key];
    return value === undefined ? [] : [{ key, value, size: jsonBytes(value) }];
  });
  payload.truncated = true;
  for (const { key } of fields) payload[key] = {};
  let remaining = MAX_A2UI_SNAPSHOT_BYTES - bytes(JSON.stringify(payload));
  if (remaining < 0) throw new A2uiActionValidationError('action identifiers and label exceed the snapshot limit');

  fields.sort((a, b) => a.size - b.size);
  for (const [index, { key, value }] of fields.entries()) {
    const budget = 2 + Math.floor(remaining / (fields.length - index));
    const json = fitJson(value, budget, bytes, 0, '\u200c…') ?? '{}';
    payload[key] = JSON.parse(json);
    remaining -= bytes(json) - 2;
  }
  return payload;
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
  if (body.generation !== undefined && (!Number.isInteger(body.generation) || Number(body.generation) < 0)) {
    throw new A2uiActionValidationError('generation must be a non-negative integer');
  }
  const metadata = replaySessionA2uiMetadata(session.metadata ?? {}, messages);
  const state = readState(metadata);
  const hasA2uiHistory =
    isObject(metadata.a2uiSurfaces) ||
    Array.isArray(metadata.a2uiClosedSurfaces) ||
    isObject(metadata.a2uiSurfaceCursor);
  const stored = state.active.get(surfaceId);
  const surface = foldSessionA2uiSurfaces({ ...session, metadata }, []).get(surfaceId);
  if (surface?.deleted) throw new A2uiActionValidationError('surface has been closed');
  if (hasA2uiHistory && !stored) {
    throw new A2uiActionValidationError('surface is unknown or no longer active');
  }
  if (stored) {
    if (body.generation !== undefined && Number(body.generation) !== (stored.generation ?? 0)) {
      throw new A2uiActionValidationError('surface generation is stale');
    }
    const components = Object.values(surface?.components ?? {});
    if (!components.some(component => declaresAction(component, name))) {
      throw new A2uiActionValidationError('action is not declared on this surface');
    }
  }

  const payload = boundAction(surfaceId, name, body);
  let nextMetadata = metadata;
  if (stored) {
    const rawCombined =
      isObject(body.dataModel) || isObject(body.formState)
        ? diffModelAgainstBase(stored.dataModel, overlayModel(objectOrEmpty(body.dataModel), objectOrEmpty(body.formState)))
        : undefined;
    const fittedPatch = rawCombined
      ? fitPatchRecord(rawCombined, MAX_A2UI_DRAFT_BYTES, node => node, MAX_A2UI_DRAFT_BYTES)
      : undefined;
    const nextDataModel = fittedPatch
      ? JSON.parse(JSON.stringify(overlayModel(stored.dataModel, fittedPatch)))
      : stored.dataModel;
    putRecentSurface(state, surfaceId, {
      ...stored,
      dataModel: nextDataModel,
      dataRevision: stored.dataRevision + 1
    });
    nextMetadata = { ...nextMetadata, ...surfaceMetadata(state.active) };
    if (state.drafts.delete(surfaceId)) nextMetadata = { ...nextMetadata, ...draftMetadata(state.drafts) };
  } else if (state.drafts.delete(surfaceId)) {
    nextMetadata = { ...nextMetadata, ...draftMetadata(state.drafts) };
  }
  return { payload, nextMetadata };
}

export function parseA2uiActionMessageText(text: string): ValidatedA2uiAction | undefined {
  if (!text.startsWith('[a2ui:action ')) return undefined;
  const match = /^\[a2ui:action ([^\r\n]+?)\][ \t]+(\{[\s\S]*\})\s*$/.exec(text);
  if (!match) return undefined;
  try {
    const body: unknown = JSON.parse(match[2]!);
    if (!isObject(body)) return undefined;
    const surfaceId = stringValue(body.surfaceId);
    const name = stringValue(match[1]);
    if (!surfaceId || !name || (body.name !== undefined && body.name !== name)) return undefined;
    return boundAction(surfaceId, name, body);
  } catch {
    return undefined;
  }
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

function describeComponent(component: A2uiComponent): string {
  const description = `${component.id}: ${component.component}`;
  const details = [];
  if (component.child) details.push(`child=${component.child}`);
  if (component.children) details.push(`children=${fitJson(component.children, 140, chars)}`);
  if (component.component === 'Table' && component.columns !== undefined) {
    const columns = Array.isArray(component.columns)
      ? component.columns.map(column => isObject(column) ? column.key ?? column.id ?? column.label : column)
      : component.columns;
    details.push(`columns=${fitJson(columns, 160, chars)}`);
  }
  return details.length === 0 ? description : `${description}(${details.join(', ')})`;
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
    const remaining = maxChars - text.length;
    const minLength = prefix.length + dataLabel.length + '[]{}'.length;
    if (minLength > remaining) continue;
    const allowance = Math.max(minLength, Math.floor(remaining / (surfaces.length - index)));
    const valuesBudget = allowance - prefix.length - dataLabel.length;
    const components = Object.values(surface.components).map(describeComponent);
    const outline = fitJson(components, Math.max(2, Math.floor(valuesBudget / 2)), chars) ?? '[]';
    const data = fitJson(surface.dataModel, valuesBudget - outline.length, chars) ?? '{}';
    text += prefix + outline + dataLabel + data;
    projected.add(surface.surfaceId);
  }
  if (projected.size < surfaces.length && text.length + '\n…'.length <= maxChars) text += '\n…';
  return { text, projected };
}

function compactedCalls(
  messages: readonly SessionMessage[],
  projected: ReadonlySet<string>,
  surfaces: ReadonlyMap<string, PersistedA2uiSurface>
): Map<ToolCallPart, ToolCallPart> {
  const latestUpdates = new Map<string, number>();
  const pending = new Map<string, ToolCallPart>();
  const closed: Array<{ call: ToolCallPart; resultIndex: number }> = [];
  for (const [index, message] of messages.entries()) {
    for (const part of message.parts) {
      if (part.type === 'surface_update') latestUpdates.set(part.surfaceId, index);
      if (part.type === 'tool_call') pending.set(part.toolCallId, part);
      if (part.type !== 'tool_result') continue;
      const call = pending.get(part.toolCallId);
      pending.delete(part.toolCallId);
      if (call?.name === 'a2ui_render') closed.push({ call, resultIndex: index });
    }
  }

  const compacted = new Map<ToolCallPart, ToolCallPart>();
  for (const { call, resultIndex } of closed) {
    const { surfaceId, catalogId, messages: envelopes } = call.input ?? {};
    if (typeof surfaceId !== 'string' || !Array.isArray(envelopes)) continue;
    const superseded = (latestUpdates.get(surfaceId) ?? -1) > resultIndex || surfaces.get(surfaceId)?.deleted;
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
