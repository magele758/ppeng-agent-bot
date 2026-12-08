/**
 * Pure helpers for unsubmitted A2UI form drafts (browser localStorage mirror
 * of the server draft). A draft is only valid for the exact `dataRevision` it
 * was typed against; a newer server revision always wins.
 */

export interface A2uiDraft {
  dataRevision: number;
  generation?: number;
  dataModel: Record<string, unknown>;
}

export const FORM_STATE_MAX_BYTES = 8192;
export const DRAFT_STATE_MAX_BYTES = 16000;

export function draftStorageKey(sessionId: string, surfaceId: string): string {
  return `a2ui.draft:${sessionId}:${surfaceId}`;
}

function browserStorage(): Storage | undefined {
  return typeof localStorage === 'undefined' ? undefined : localStorage;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validGeneration(gen: unknown): boolean {
  return gen === undefined || (typeof gen === 'number' && Number.isInteger(gen) && gen >= 0);
}

function isModelObjOrArray(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object';
}

function isDraftShape(parsed: Partial<A2uiDraft>): parsed is A2uiDraft {
  if (typeof parsed.dataRevision !== 'number') return false;
  return validGeneration(parsed.generation) && isModelObjOrArray(parsed.dataModel);
}

function parseDraft(raw: string | null | undefined): A2uiDraft | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<A2uiDraft>;
    return isDraftShape(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function readLocalA2uiDraft(sessionId: string, surfaceId: string): A2uiDraft | undefined {
  try {
    return parseDraft(browserStorage()?.getItem(draftStorageKey(sessionId, surfaceId)));
  } catch {
    return undefined;
  }
}

export function writeLocalA2uiDraft(
  sessionId: string,
  surfaceId: string,
  dataRevision: number,
  dataModel: Record<string, unknown>,
  generation = 0
): void {
  try {
    const payload = generation > 0 ? { dataRevision, generation, dataModel } : { dataRevision, dataModel };
    browserStorage()?.setItem(draftStorageKey(sessionId, surfaceId), JSON.stringify(payload));
  } catch {
    // Quota / privacy mode: the server draft still covers the refresh case.
  }
}

export function clearLocalA2uiDraft(sessionId: string, surfaceId: string): void {
  try {
    browserStorage()?.removeItem(draftStorageKey(sessionId, surfaceId));
  } catch {
    // Best-effort cleanup only.
  }
}

function isNewerStoredDraft(draft: A2uiDraft | undefined, maxRevision: number, generation: number): boolean {
  if (!draft) return false;
  const draftGen = draft.generation ?? 0;
  return draftGen > generation || (draftGen === generation && draft.dataRevision > maxRevision);
}

export function clearLocalA2uiDraftUpTo(
  sessionId: string,
  surfaceId: string,
  maxRevision: number,
  generation = 0
): void {
  if (isNewerStoredDraft(readLocalA2uiDraft(sessionId, surfaceId), maxRevision, generation)) return;
  clearLocalA2uiDraft(sessionId, surfaceId);
}

function draftMatches(draft: A2uiDraft | undefined, dataRevision: number, generation: number): boolean {
  if (!draft) return false;
  return draft.dataRevision === dataRevision && (draft.generation ?? 0) === generation;
}

function draftModelFor(
  draft: A2uiDraft | undefined,
  dataRevision: number,
  generation: number
): Record<string, unknown> | undefined {
  return draftMatches(draft, dataRevision, generation) ? draft?.dataModel : undefined;
}

export function hasMatchingLocalA2uiDraft(
  sessionId: string,
  surfaceId: string,
  dataRevision: number,
  generation = 0
): boolean {
  return draftMatches(readLocalA2uiDraft(sessionId, surfaceId), dataRevision, generation);
}

const KEEP_CELL = { $a2uiKeep: 1 } as const;
const MAX_SPARSE_DRAFT_PADDING = 64;

function isKeepCell(value: unknown): boolean {
  return isRecord(value) && value.$a2uiKeep === 1;
}

function isSparseDraftArray(value: unknown): value is { $a2uiArray: Record<string, unknown> } {
  return isRecord(value) && isRecord(value.$a2uiArray);
}

function parseDraftIdx(key: string, len: number): number {
  if (!/^(0|[1-9]\d*)$/.test(key)) return -1;
  const idx = Number(key);
  return idx < len ? idx : -1;
}

function initSparseDraft(base: unknown[], len: number): unknown[] {
  return Array.from({ length: len }, (_, idx) => (idx < base.length ? base[idx] : null));
}

function applySparseDraftSlot(out: unknown[], base: unknown[], key: string, val: unknown): void {
  const idx = parseDraftIdx(key, out.length);
  if (idx < 0) return;
  out[idx] = overlayDraftValue(base[idx], val);
}

function clampSparseLength(baseLen: number, spec: Record<string, unknown>): number {
  const raw = typeof spec.length === 'number' ? spec.length : baseLen;
  const cap = baseLen + Object.keys(spec).length + MAX_SPARSE_DRAFT_PADDING;
  return Math.max(0, Math.min(raw, cap));
}

function overlaySparseDraft(prev: unknown, spec: Record<string, unknown>): unknown[] {
  const base = Array.isArray(prev) ? prev : [];
  const out = initSparseDraft(base, clampSparseLength(base.length, spec));
  for (const [k, v] of Object.entries(spec)) applySparseDraftSlot(out, base, k, v);
  return out;
}

function sanitizeKeepObj(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) out[k] = sanitizeKeepValue(v);
  return out;
}

function sanitizeRecordOrSpecial(record: Record<string, unknown>): unknown {
  if (isKeepCell(record)) return null;
  if (isSparseDraftArray(record)) return overlaySparseDraft([], record.$a2uiArray);
  return sanitizeKeepObj(record);
}

function sanitizeKeepValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => sanitizeKeepValue(item));
  if (isRecord(value)) return sanitizeRecordOrSpecial(value);
  return value;
}

function overlayDraftArray(prev: unknown[], next: unknown[]): unknown[] {
  return next.map((item, idx) =>
    idx < prev.length ? overlayDraftValue(prev[idx], item) : sanitizeKeepValue(item)
  );
}

function resolveDraftKeep(prev: unknown): unknown {
  return prev === undefined ? null : prev;
}

function overlayDraftObj(prev: unknown, val: Record<string, unknown>): unknown {
  if (isKeepCell(val)) return resolveDraftKeep(prev);
  if (isSparseDraftArray(val)) return overlaySparseDraft(prev, val.$a2uiArray);
  return isRecord(prev) ? overlayDraftRecord(prev, val) : sanitizeKeepObj(val);
}

function overlayDraftArr(prev: unknown, val: unknown[]): unknown[] {
  return Array.isArray(prev) ? overlayDraftArray(prev, val) : val.map((item) => sanitizeKeepValue(item));
}

function overlayDraftValue(prev: unknown, val: unknown): unknown {
  if (isRecord(val)) return overlayDraftObj(prev, val);
  if (Array.isArray(val)) return overlayDraftArr(prev, val);
  return val;
}

function overlayDraftObjectEntries(
  base: Record<string, unknown>,
  patch: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, val] of Object.entries(patch)) {
    const prev = Object.hasOwn(base, key) ? base[key] : undefined;
    out[key] = overlayDraftValue(prev, val);
  }
  return out;
}

function isNumericDraftEntries(entries: Array<[string, unknown]>): boolean {
  return entries.every(([key]) => /^(0|[1-9]\d*)$/.test(key));
}

function applyNumericDraftSlot(
  next: unknown[],
  base: unknown[],
  key: string,
  val: unknown,
  cap: number
): void {
  const idx = Number(key);
  if (idx >= cap) return;
  while (next.length <= idx) next.push(null);
  next[idx] = overlayDraftValue(idx < base.length ? base[idx] : undefined, val);
}

function overlayNumericRootDraft(base: unknown[], entries: Array<[string, unknown]>): unknown[] {
  const cap = base.length + entries.length + MAX_SPARSE_DRAFT_PADDING;
  const next = [...base];
  for (const [key, val] of entries) applyNumericDraftSlot(next, base, key, val, cap);
  return next;
}

function overlayRootArrayDraft(
  base: unknown[],
  patch: Record<string, unknown>
): Record<string, unknown> {
  if (Array.isArray(patch)) return overlayDraftArray(base, patch) as unknown as Record<string, unknown>;
  if (isSparseDraftArray(patch)) return overlaySparseDraft(base, patch.$a2uiArray) as unknown as Record<string, unknown>;
  const entries = Object.entries(patch);
  if (entries.length === 0) return [...base] as unknown as Record<string, unknown>;
  if (isNumericDraftEntries(entries)) return overlayNumericRootDraft(base, entries) as unknown as Record<string, unknown>;
  return overlayDraftObjectEntries({}, patch);
}

function overlayDraftRecord(
  base: Record<string, unknown>,
  patch: Record<string, unknown>
): Record<string, unknown> {
  if (Array.isArray(base)) return overlayRootArrayDraft(base, patch);
  if (Array.isArray(patch)) return overlayDraftArr(base, patch) as unknown as Record<string, unknown>;
  if (isSparseDraftArray(patch)) return overlaySparseDraft(base, patch.$a2uiArray) as unknown as Record<string, unknown>;
  return overlayDraftObjectEntries(base, patch);
}

/**
 * Pick the data model to render: a draft typed against the current revision,
 * otherwise the (newer) server state. Stale drafts are dropped.
 */
export function resolveSurfaceDataModel(
  stateDataModel: Record<string, unknown>,
  dataRevision: number,
  localDraft?: A2uiDraft,
  serverDraft?: A2uiDraft,
  generation = 0
): Record<string, unknown> {
  const matched =
    draftModelFor(localDraft, dataRevision, generation) ??
    draftModelFor(serverDraft, dataRevision, generation);
  return matched ? overlayDraftRecord(stateDataModel, matched) : stateDataModel;
}

const utf8 = new TextEncoder();

function jsonUtf8Bytes(value: unknown): number {
  const encoded = JSON.stringify(value);
  return encoded === undefined ? Infinity : utf8.encode(encoded).length;
}

function isEmptyFittedRecord(raw: Record<string, unknown>, fitted: unknown): boolean {
  if (!isRecord(fitted)) return false;
  return Object.keys(raw).length > 0 && Object.keys(fitted).length === 0;
}

function isEmptyFittedArray(raw: unknown[], fitted: unknown): boolean {
  if (!Array.isArray(fitted)) return false;
  return raw.length > 0 && fitted.length === 0;
}

function isNonEmptyPrunedContainer(raw: unknown, fitted: unknown): boolean {
  if (isRecord(raw)) return isEmptyFittedRecord(raw, fitted);
  if (Array.isArray(raw)) return isEmptyFittedArray(raw, fitted);
  return false;
}

function isNonNullObj(value: unknown): value is object {
  return Boolean(value) && typeof value === 'object';
}

function sameJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!isNonNullObj(a) || !isNonNullObj(b)) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function isSpecialPatchMarker(item: unknown): boolean {
  return isKeepCell(item) || isSparseDraftArray(item);
}

function placeholderFor(item: unknown): unknown {
  if (isSpecialPatchMarker(item)) return KEEP_CELL;
  if (isRecord(item)) return {};
  return jsonUtf8Bytes(item) <= 15 ? item : KEEP_CELL;
}

function diffArrayItem(base: unknown[], item: unknown, idx: number): { changed: boolean; value: unknown } {
  if (idx >= base.length) return { changed: true, value: item };
  return diffValueAgainstBase(base[idx], item, true);
}

function diffArrayAgainstBase(base: unknown[], cur: unknown[]): { changed: boolean; items: unknown[] } {
  let changed = base.length !== cur.length;
  const items = cur.map((item, idx) => {
    const res = diffArrayItem(base, item, idx);
    if (res.changed) changed = true;
    return res.value;
  });
  return { changed, items };
}

function diffArraysPair(base: unknown[], cur: unknown[]): { changed: boolean; value: unknown } {
  const arr = diffArrayAgainstBase(base, cur);
  return { changed: arr.changed, value: arr.changed ? arr.items : KEEP_CELL };
}

function diffObjectPair(
  base: Record<string, unknown>,
  cur: Record<string, unknown>
): { changed: boolean; value: Record<string, unknown> } {
  const diff = diffRecordAgainstBase(base, cur);
  return { changed: Object.keys(diff).length > 0, value: diff };
}

function bothRecords(a: unknown, b: unknown): boolean {
  return isRecord(a) && isRecord(b);
}

function bothArrays(a: unknown, b: unknown): boolean {
  return Array.isArray(a) && Array.isArray(b);
}

function unchangedDiffResult(cur: unknown, inArray: boolean): { changed: boolean; value: unknown } {
  return { changed: false, value: inArray ? placeholderFor(cur) : undefined };
}

function diffValueAgainstBase(
  base: unknown,
  cur: unknown,
  inArray: boolean
): { changed: boolean; value: unknown } {
  if (sameJson(base, cur)) return unchangedDiffResult(cur, inArray);
  if (bothRecords(base, cur)) return diffObjectPair(base as Record<string, unknown>, cur as Record<string, unknown>);
  if (bothArrays(base, cur)) return diffArraysPair(base as unknown[], cur as unknown[]);
  return { changed: true, value: cur };
}

function toSparseRootDiff(items: unknown[]): Record<string, unknown> {
  const spec: Record<string, unknown> = { length: items.length };
  items.forEach((item, idx) => {
    if (!isUnchangedDraftSlot(item)) spec[String(idx)] = item;
  });
  return { $a2uiArray: spec };
}

function diffRootArrayAgainstBase(base: unknown, cur: unknown[]): Record<string, unknown> {
  const baseArr = Array.isArray(base) ? base : [];
  const res = diffArrayAgainstBase(baseArr, cur);
  return res.changed ? toSparseRootDiff(res.items) : {};
}

function diffRecordEntries(
  baseObj: Record<string, unknown>,
  cur: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(cur)) {
    const prev = Object.hasOwn(baseObj, key) ? baseObj[key] : undefined;
    const res = diffValueAgainstBase(prev, val, false);
    if (res.changed) out[key] = res.value;
  }
  return out;
}

export function diffRecordAgainstBase(
  base: Record<string, unknown>,
  cur: Record<string, unknown>
): Record<string, unknown> {
  if (Array.isArray(cur)) return diffRootArrayAgainstBase(base, cur);
  return diffRecordEntries(isRecord(base) ? base : {}, cur);
}

function isUnchangedDraftSlot(item: unknown): boolean {
  if (isKeepCell(item)) return true;
  return isRecord(item) && !isSparseDraftArray(item) && Object.keys(item).length === 0;
}

function changedArrayEntries(items: unknown[]): Array<{ key: string; value: unknown; size: number }> {
  const entries: Array<{ key: string; value: unknown; size: number }> = [];
  items.forEach((item, idx) => {
    if (!isUnchangedDraftSlot(item)) {
      entries.push({ key: String(idx), value: item, size: jsonUtf8Bytes(item) });
    }
  });
  entries.sort((a, b) => a.size - b.size);
  return entries;
}

function tryPlaceSparseSlot(
  nextSpec: Record<string, unknown>,
  key: string,
  value: unknown,
  maxBytes: number,
  wrap: (node: unknown) => Record<string, unknown>
): Record<string, unknown> {
  const nextVal = fitAnyValue(value, maxBytes, (child) => wrap({ $a2uiArray: { ...nextSpec, [key]: child } }));
  if (shouldSkipFittedField(value, nextVal)) return nextSpec;
  const candidate = { ...nextSpec, [key]: nextVal };
  return jsonUtf8Bytes(wrap({ $a2uiArray: candidate })) <= maxBytes ? candidate : nextSpec;
}

function finalizeSparseDraft(
  nextSpec: Record<string, unknown>,
  totalChanged: number
): Record<string, unknown> | undefined {
  if (Object.keys(nextSpec).length > 1) return { $a2uiArray: nextSpec };
  return totalChanged === 0 ? { $a2uiArray: nextSpec } : undefined;
}

function lastUnchangedSlotLength(items: unknown[]): number {
  for (let idx = items.length - 1; idx >= 0; idx -= 1) {
    if (isUnchangedDraftSlot(items[idx])) return idx + 1;
  }
  return 0;
}

function maxPlacedSparseLength(nextSpec: Record<string, unknown>, minLen: number): number {
  let len = minLen;
  for (const key of Object.keys(nextSpec)) {
    if (key !== 'length') len = Math.max(len, Number(key) + 1);
  }
  return len;
}

function trimTruncatedSparseSpec(
  nextSpec: Record<string, unknown>,
  minLen: number,
  totalChanged: number
): Record<string, unknown> {
  const placed = Object.keys(nextSpec).length - 1;
  if (placed >= totalChanged) return nextSpec;
  return { ...nextSpec, length: maxPlacedSparseLength(nextSpec, minLen) };
}

function fitSparseDraftArray(
  items: unknown[],
  maxBytes: number,
  wrap: (node: unknown) => Record<string, unknown>
): Record<string, unknown> | undefined {
  let nextSpec: Record<string, unknown> = { length: items.length };
  if (jsonUtf8Bytes(wrap({ $a2uiArray: nextSpec })) > maxBytes) return undefined;
  const entries = changedArrayEntries(items);
  for (const { key, value } of entries) {
    nextSpec = tryPlaceSparseSlot(nextSpec, key, value, maxBytes, wrap);
  }
  const trimmed = trimTruncatedSparseSpec(nextSpec, lastUnchangedSlotLength(items), entries.length);
  return finalizeSparseDraft(trimmed, entries.length);
}

function tryPlaceArrayItem(
  out: unknown[],
  idx: number,
  item: unknown,
  maxBytes: number,
  wrap: (node: unknown) => Record<string, unknown>
): void {
  if (isUnchangedDraftSlot(item)) return;
  const nextItem = fitAnyValue(item, maxBytes, (child) => {
    const copy = [...out];
    copy[idx] = child;
    return wrap(copy);
  });
  if (nextItem === undefined) return;
  const candidate = [...out];
  candidate[idx] = nextItem;
  if (jsonUtf8Bytes(wrap(candidate)) <= maxBytes) out[idx] = nextItem;
}

function fitAnyValue(
  value: unknown,
  maxBytes: number,
  wrap: (node: unknown) => Record<string, unknown>
): unknown {
  if (isRecord(value)) return fitNestedRecord(value, maxBytes, wrap);
  if (Array.isArray(value)) return fitNestedArray(value, maxBytes, wrap);
  return value;
}

function fitNestedArray(
  items: unknown[],
  maxBytes: number,
  wrap: (node: unknown) => Record<string, unknown>
): unknown {
  const out = items.map((item) => placeholderFor(item));
  if (jsonUtf8Bytes(wrap(out)) > maxBytes) return fitSparseDraftArray(items, maxBytes, wrap);
  const order = items.map((item, idx) => ({ item, idx, size: jsonUtf8Bytes(item) }));
  order.sort((a, b) => a.size - b.size);
  for (const { item, idx } of order) {
    tryPlaceArrayItem(out, idx, item, maxBytes, wrap);
  }
  return out;
}

function shouldSkipFittedField(raw: unknown, fitted: unknown): boolean {
  if (fitted === undefined) return true;
  return isNonEmptyPrunedContainer(raw, fitted);
}

function fitNestedRecord(
  current: Record<string, unknown>,
  maxBytes: number,
  wrap: (node: Record<string, unknown>) => Record<string, unknown>
): Record<string, unknown> {
  if (isKeepCell(current)) return current;
  const out: Record<string, unknown> = {};
  const entries = Object.entries(current).map(([key, value]) => ({ key, value, size: jsonUtf8Bytes(value) }));
  entries.sort((a, b) => a.size - b.size);
  for (const { key, value } of entries) {
    const nextVal = fitAnyValue(value, maxBytes, (child) => wrap({ ...out, [key]: child }));
    if (shouldSkipFittedField(value, nextVal)) continue;
    const candidate = { ...out, [key]: nextVal };
    if (jsonUtf8Bytes(wrap(candidate)) <= maxBytes) out[key] = nextVal;
  }
  return out;
}

function boundRootArrayState(
  cur: unknown[],
  maxBytes: number,
  baseDataModel?: Record<string, unknown>
): Record<string, unknown> {
  const diff = Array.isArray(baseDataModel)
    ? diffArrayAgainstBase(baseDataModel, cur)
    : { changed: cur.length > 0, items: cur };
  if (!diff.changed) return {};
  return fitSparseDraftArray(diff.items, maxBytes, (node) => node as Record<string, unknown>) ?? {};
}

/** Keep valid leaf fields (smallest first, stripping unchanged base fields when base is given) within `maxBytes`. */
export function boundClientFormState(
  dataModel: Record<string, unknown>,
  maxBytes = FORM_STATE_MAX_BYTES,
  baseDataModel?: Record<string, unknown>
): Record<string, unknown> {
  if (Array.isArray(dataModel)) return boundRootArrayState(dataModel, maxBytes, baseDataModel);
  const source = baseDataModel ? diffRecordAgainstBase(baseDataModel, dataModel) : dataModel;
  return fitNestedRecord(source, maxBytes, (node) => node);
}

/** Send full opt-in dataModel snapshot when it fits `maxBytes`; diff only oversized payloads. */
export function boundClientDataModelSnapshot(
  dataModel: Record<string, unknown>,
  maxBytes = DRAFT_STATE_MAX_BYTES,
  baseDataModel?: Record<string, unknown>
): Record<string, unknown> {
  if (jsonUtf8Bytes(dataModel) <= maxBytes) return boundClientFormState(dataModel, maxBytes);
  return boundClientFormState(dataModel, maxBytes, baseDataModel);
}
