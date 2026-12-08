/** Parse the synthetic `[a2ui:action <name>] <json>` user message into a human-friendly bubble model. */

export interface A2uiActionField {
  key: string;
  value: string;
}

export interface A2uiActionBubble {
  name: string;
  surfaceId: string;
  label?: string;
  submittedFields: A2uiActionField[];
  truncated: boolean;
}

const ACTION_PREFIX = '[a2ui:action ';
const MAX_VALUE_CHARS = 200;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function summarizeValue(value: unknown): string {
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
  return text.length > MAX_VALUE_CHARS ? `${text.slice(0, MAX_VALUE_CHARS)}…` : text;
}

function isEmptyPlainRecord(value: unknown): boolean {
  return isPlainObj(value) && Object.keys(value).length === 0;
}

function cleanSparseToRecord(spec: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(spec)) {
    const cleaned = k === 'length' ? undefined : cleanBubbleJson(v);
    if (cleaned !== undefined) out[`#${k}`] = cleaned;
  }
  return out;
}

function cleanBubbleObj(rec: Record<string, unknown>): unknown {
  if (isKeepMarker(rec)) return undefined;
  if (isSparseArray(rec)) return cleanSparseToRecord(rec.$a2uiArray);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    const cleaned = cleanBubbleJson(v);
    if (cleaned !== undefined) out[k] = cleaned;
  }
  return out;
}

function cleanBubbleJson(value: unknown): unknown {
  if (isPlainObj(value)) return cleanBubbleObj(value);
  if (Array.isArray(value)) return value.map((v) => cleanBubbleJson(v)).filter((v) => v !== undefined);
  return value;
}

function hasArrayPatchMarkers(items: unknown[]): boolean {
  return items.some((item) => isKeepMarker(item) || isSparseArray(item) || isEmptyPlainRecord(item));
}

function sparseFieldKey(prefix: string, k: string): string {
  return prefix ? `${prefix}[${k}]` : `[${k}]`;
}

function pushSparseDisplayFields(prefix: string, spec: Record<string, unknown>, out: A2uiActionField[]): void {
  for (const [k, v] of Object.entries(spec)) {
    if (k !== 'length') pushDisplayField(sparseFieldKey(prefix, k), v, out);
  }
}

function pushRecordSubfields(prefix: string, rec: Record<string, unknown>, out: A2uiActionField[]): void {
  for (const [k, v] of Object.entries(rec)) pushDisplayField(`${prefix}.${k}`, v, out);
}

function pushObjectDisplayField(key: string, val: Record<string, unknown>, out: A2uiActionField[]): void {
  if (isKeepMarker(val) || isEmptyPlainRecord(val)) return;
  if (isSparseArray(val)) {
    pushSparseDisplayFields(key, val.$a2uiArray, out);
    return;
  }
  if (key.includes('[')) {
    pushRecordSubfields(key, val, out);
    return;
  }
  out.push({ key, value: summarizeValue(cleanBubbleJson(val)) });
}

function pushDisplayField(key: string, value: unknown, out: A2uiActionField[]): void {
  if (isPlainObj(value)) {
    pushObjectDisplayField(key, value, out);
    return;
  }
  if (Array.isArray(value) && hasArrayPatchMarkers(value)) {
    value.forEach((item, idx) => pushDisplayField(`${key}[${idx}]`, item, out));
    return;
  }
  out.push({ key, value: summarizeValue(cleanBubbleJson(value)) });
}

function pushRootSourceFields(source: Record<string, unknown>, out: A2uiActionField[]): void {
  if (isSparseArray(source)) {
    pushSparseDisplayFields('', source.$a2uiArray, out);
    return;
  }
  for (const [key, value] of Object.entries(source)) pushDisplayField(key, value, out);
}

function fieldsOf(payload: Record<string, unknown>): A2uiActionField[] {
  const formState = asRecord(payload.formState);
  const source = Object.keys(formState).length > 0 ? formState : asRecord(payload.context);
  const out: A2uiActionField[] = [];
  pushRootSourceFields(source, out);
  return out;
}

function parsePayload(json: string): Record<string, unknown> | undefined {
  if (!/^[ \t]+\{/.test(json)) return undefined;
  try {
    const parsed: unknown = JSON.parse(json.trimStart());
    return isPlainObj(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function actionNameMatches(name: string, payloadName: unknown): boolean {
  return payloadName === undefined || payloadName === name;
}

function trySplitActionAt(
  trimmed: string,
  closeIdx: number
): { name: string; payload: Record<string, unknown> } | undefined {
  const name = trimmed.slice(ACTION_PREFIX.length, closeIdx).trim();
  const payload = name ? parsePayload(trimmed.slice(closeIdx + 1)) : undefined;
  if (!payload) return undefined;
  return actionNameMatches(name, payload.name) ? { name, payload } : undefined;
}

function splitActionEnvelope(text: string): { name: string; payload: Record<string, unknown> } | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith(ACTION_PREFIX)) return undefined;
  for (let idx = trimmed.indexOf(']', ACTION_PREFIX.length); idx !== -1; idx = trimmed.indexOf(']', idx + 1)) {
    const hit = trySplitActionAt(trimmed, idx);
    if (hit) return hit;
  }
  return undefined;
}

function stringField(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function buildBubble(name: string, payload: Record<string, unknown>): A2uiActionBubble {
  const label = stringField(payload.label);
  return {
    name,
    surfaceId: stringField(payload.surfaceId),
    ...(label ? { label } : {}),
    submittedFields: fieldsOf(payload),
    truncated: payload.truncated === true
  };
}

export function parseA2uiActionBubble(text: string): A2uiActionBubble | undefined {
  const hit = splitActionEnvelope(text);
  return hit ? buildBubble(hit.name, hit.payload) : undefined;
}

const TRUNCATED_SUFFIX = '\u200c…';

function isKeepMarker(value: unknown): boolean {
  return isPlainObj(value) && value.$a2uiKeep === 1;
}

function isSparseArray(value: unknown): value is { $a2uiArray: Record<string, unknown> } {
  return isPlainObj(value) && isPlainObj(value.$a2uiArray);
}

function parseSparseIdx(key: string, len: number): number {
  if (!/^(0|[1-9]\d*)$/.test(key)) return -1;
  const idx = Number(key);
  return idx < len ? idx : -1;
}

function initSparseOut(base: unknown[], len: number): unknown[] {
  return Array.from({ length: len }, (_, idx) => (idx < base.length ? base[idx] : null));
}

function applySparseSlot(
  out: unknown[],
  base: unknown[],
  key: string,
  val: unknown,
  preserveTail: boolean
): void {
  const idx = parseSparseIdx(key, out.length);
  if (idx < 0) return;
  out[idx] = overlayA2uiValue(base[idx], val, preserveTail);
}

const MAX_SPARSE_OUT_PADDING = 64;

function clampSparseOutLen(baseLen: number, spec: Record<string, unknown>): number {
  const raw = typeof spec.length === 'number' ? spec.length : baseLen;
  const cap = baseLen + Object.keys(spec).length + MAX_SPARSE_OUT_PADDING;
  return Math.max(0, Math.min(raw, cap));
}

function overlaySparseA2ui(
  prev: unknown,
  spec: Record<string, unknown>,
  preserveTail: boolean
): unknown[] {
  const base = Array.isArray(prev) ? prev : [];
  const out = initSparseOut(base, clampSparseOutLen(base.length, spec));
  for (const [k, v] of Object.entries(spec)) applySparseSlot(out, base, k, v, preserveTail);
  return out;
}

function sanitizeKeepMap(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) out[k] = sanitizeKeepA2ui(v);
  return out;
}

function sanitizeKeepObj(record: Record<string, unknown>): unknown {
  if (isKeepMarker(record)) return null;
  if (isSparseArray(record)) return overlaySparseA2ui([], record.$a2uiArray, false);
  return sanitizeKeepMap(record);
}

function sanitizeKeepA2ui(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => sanitizeKeepA2ui(item));
  if (isPlainObj(value)) return sanitizeKeepObj(value);
  return value;
}

function overlayArrayHead(prev: unknown[], next: unknown[], preserveTail: boolean): unknown[] {
  return next.map((item, idx) =>
    idx < prev.length ? overlayA2uiValue(prev[idx], item, preserveTail) : sanitizeKeepA2ui(item)
  );
}

function overlayArrayItems(prev: unknown[], next: unknown[], preserveTail: boolean): unknown[] {
  const head = overlayArrayHead(prev, next, preserveTail);
  if (preserveTail && next.length < prev.length) return [...head, ...prev.slice(next.length)];
  return head;
}

function resolveKeepPrev(prev: unknown): unknown {
  return prev === undefined ? null : prev;
}

function overlayObjectOrReplace(prev: unknown, val: Record<string, unknown>, preserveTail: boolean): unknown {
  if (isKeepMarker(val)) return resolveKeepPrev(prev);
  if (isSparseArray(val)) return overlaySparseA2ui(prev, val.$a2uiArray, preserveTail);
  return isPlainObj(prev) ? overlayA2uiRecords(prev, val, preserveTail) : sanitizeKeepMap(val);
}

function overlayArrayOrReplace(prev: unknown, val: unknown[], preserveTail: boolean): unknown[] {
  return Array.isArray(prev) ? overlayArrayItems(prev, val, preserveTail) : val.map((item) => sanitizeKeepA2ui(item));
}

function overlayA2uiValue(prev: unknown, val: unknown, preserveTail: boolean): unknown {
  if (isPlainObj(val)) return overlayObjectOrReplace(prev, val, preserveTail);
  if (Array.isArray(val)) return overlayArrayOrReplace(prev, val, preserveTail);
  return val;
}

function overlayObjectEntries(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
  preserveArrayTail: boolean
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, val] of Object.entries(patch)) {
    const prev = Object.hasOwn(base, key) ? base[key] : undefined;
    out[key] = overlayA2uiValue(prev, val, preserveArrayTail);
  }
  return out;
}

function isNumericA2uiEntries(entries: Array<[string, unknown]>): boolean {
  return entries.every(([key]) => /^(0|[1-9]\d*)$/.test(key));
}

function applyNumericA2uiSlot(
  next: unknown[],
  base: unknown[],
  key: string,
  val: unknown,
  cap: number,
  preserveTail: boolean
): void {
  const idx = Number(key);
  if (idx >= cap) return;
  while (next.length <= idx) next.push(null);
  next[idx] = overlayA2uiValue(idx < base.length ? base[idx] : undefined, val, preserveTail);
}

function overlayNumericRootA2ui(
  base: unknown[],
  entries: Array<[string, unknown]>,
  preserveTail: boolean
): unknown[] {
  const cap = base.length + entries.length + MAX_SPARSE_OUT_PADDING;
  const next = [...base];
  for (const [key, val] of entries) applyNumericA2uiSlot(next, base, key, val, cap, preserveTail);
  return next;
}

function overlayRootArrayRecords(
  base: unknown[],
  patch: Record<string, unknown>,
  preserveTail: boolean
): Record<string, unknown> {
  if (Array.isArray(patch)) return overlayArrayItems(base, patch, preserveTail) as unknown as Record<string, unknown>;
  if (isSparseArray(patch)) return overlaySparseA2ui(base, patch.$a2uiArray, preserveTail) as unknown as Record<string, unknown>;
  const entries = Object.entries(patch);
  if (entries.length === 0) return [...base] as unknown as Record<string, unknown>;
  if (isNumericA2uiEntries(entries)) {
    return overlayNumericRootA2ui(base, entries, preserveTail) as unknown as Record<string, unknown>;
  }
  return overlayObjectEntries({}, patch, preserveTail);
}

export function overlayA2uiRecords(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
  preserveArrayTail = false
): Record<string, unknown> {
  if (Array.isArray(base)) return overlayRootArrayRecords(base, patch, preserveArrayTail);
  if (Array.isArray(patch)) return overlayArrayOrReplace(base, patch, preserveArrayTail) as unknown as Record<string, unknown>;
  if (isSparseArray(patch)) return overlaySparseA2ui(base, patch.$a2uiArray, preserveArrayTail) as unknown as Record<string, unknown>;
  return overlayObjectEntries(base, patch, preserveArrayTail);
}

function isPlainObj(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isTruncatedString(value: unknown): boolean {
  return typeof value === 'string' && value.endsWith(TRUNCATED_SUFFIX);
}

function cleanTruncatedArray(items: unknown[]): unknown[] {
  return items.map((item) => (isTruncatedString(item) ? { $a2uiKeep: 1 } : cleanTruncatedValue(item)));
}

function cleanSparseSpec(spec: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(spec)) {
    out[k] = isTruncatedString(v) ? { $a2uiKeep: 1 } : cleanTruncatedValue(v);
  }
  return out;
}

function cleanPlainObj(obj: Record<string, unknown>): Record<string, unknown> {
  if (isSparseArray(obj)) return { $a2uiArray: cleanSparseSpec(obj.$a2uiArray) };
  return stripTruncatedMap(obj);
}

function cleanTruncatedValue(value: unknown): unknown {
  if (isPlainObj(value)) return cleanPlainObj(value);
  if (Array.isArray(value)) return cleanTruncatedArray(value);
  return value;
}

function stripTruncatedMap(patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(patch)) {
    if (!isTruncatedString(val)) out[key] = cleanTruncatedValue(val);
  }
  return out;
}

function stripTruncatedLeaves(
  patch: Record<string, unknown>,
  truncated: boolean
): Record<string, unknown> {
  return truncated ? stripTruncatedMap(patch) : patch;
}

function optionalInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) ? value : undefined;
}

function mergePatchArray(prev: unknown[], next: unknown[]): unknown[] {
  return next.map((item, idx) => (idx < prev.length ? mergePatchValue(prev[idx], item) : item));
}

function arrayToSparseSpec(items: unknown[]): Record<string, unknown> {
  const spec: Record<string, unknown> = { length: items.length };
  items.forEach((item, idx) => {
    spec[String(idx)] = item;
  });
  return spec;
}

function mergeWithSparseSpec(prev: unknown, spec: Record<string, unknown>): Record<string, unknown> {
  if (isSparseArray(prev)) return { $a2uiArray: mergeActionPatches(prev.$a2uiArray, spec) };
  if (Array.isArray(prev)) return { $a2uiArray: mergeActionPatches(arrayToSparseSpec(prev), spec) };
  return { $a2uiArray: spec };
}

function mergeArrayPatch(prev: unknown, next: unknown[]): unknown {
  if (Array.isArray(prev)) return mergePatchArray(prev, next);
  if (isSparseArray(prev)) return { $a2uiArray: mergeActionPatches(prev.$a2uiArray, arrayToSparseSpec(next)) };
  return next;
}

function isPlainNonKeep(value: unknown): value is Record<string, unknown> {
  if (!isPlainObj(value) || isKeepMarker(value)) return false;
  return !isSparseArray(value);
}

function mergePatchObj(prev: unknown, val: Record<string, unknown>): unknown {
  if (isKeepMarker(val)) return prev === undefined ? val : prev;
  if (isSparseArray(val)) return mergeWithSparseSpec(prev, val.$a2uiArray);
  return isPlainNonKeep(prev) ? mergeActionPatches(prev, val) : val;
}

function mergePatchValue(prev: unknown, val: unknown): unknown {
  if (isPlainObj(val)) return mergePatchObj(prev, val);
  if (Array.isArray(val)) return mergeArrayPatch(prev, val);
  return val;
}

function mergeActionPatches(
  basePatch: Record<string, unknown>,
  overridePatch: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...basePatch };
  for (const [key, val] of Object.entries(overridePatch)) {
    const prev = Object.hasOwn(basePatch, key) ? basePatch[key] : undefined;
    out[key] = mergePatchValue(prev, val);
  }
  return out;
}

function buildActionModelPatch(
  surfaceId: string,
  payload: Record<string, unknown>
): { surfaceId: string; generation?: number; truncated: boolean; patch: Record<string, unknown> } {
  const truncated = payload.truncated === true;
  const generation = optionalInt(payload.generation);
  const combined = mergeActionPatches(asRecord(payload.dataModel), asRecord(payload.formState));
  return {
    surfaceId,
    ...(generation !== undefined ? { generation } : {}),
    truncated,
    patch: stripTruncatedLeaves(combined, truncated)
  };
}

export function parseA2uiActionModelPatch(
  text: string
): { surfaceId: string; generation?: number; truncated: boolean; patch: Record<string, unknown> } | undefined {
  const hit = splitActionEnvelope(text);
  const surfaceId = hit ? stringField(hit.payload.surfaceId) : '';
  return hit && surfaceId ? buildActionModelPatch(surfaceId, hit.payload) : undefined;
}
