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

const ACTION_RE = /^\[a2ui:action ([^\]\n]+)\]\s*(\{[\s\S]*\})\s*$/;
const MAX_VALUE_CHARS = 200;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function summarizeValue(value: unknown): string {
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
  return text.length > MAX_VALUE_CHARS ? `${text.slice(0, MAX_VALUE_CHARS)}…` : text;
}

function fieldsOf(payload: Record<string, unknown>): A2uiActionField[] {
  const formState = asRecord(payload.formState);
  const source = Object.keys(formState).length > 0 ? formState : asRecord(payload.context);
  return Object.entries(source).map(([key, value]) => ({ key, value: summarizeValue(value) }));
}

function parsePayload(json: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(json));
  } catch {
    return undefined;
  }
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
  const match = ACTION_RE.exec(text.trim());
  const payload = match ? parsePayload(match[2]) : undefined;
  return match && payload ? buildBubble(match[1].trim(), payload) : undefined;
}

const TRUNCATED_SUFFIX = '\u200c…';

function isKeepMarker(value: unknown): boolean {
  return isPlainObj(value) && value.$a2uiKeep === 1;
}

function sanitizeKeepMap(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) out[k] = sanitizeKeepA2ui(v);
  return out;
}

function sanitizeKeepA2ui(value: unknown): unknown {
  if (isKeepMarker(value)) return null;
  if (Array.isArray(value)) return value.map((item) => sanitizeKeepA2ui(item));
  if (isPlainObj(value)) return sanitizeKeepMap(value);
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

function overlayObjectOrReplace(prev: unknown, val: Record<string, unknown>, preserveTail: boolean): unknown {
  if (isKeepMarker(val)) return prev === undefined ? null : prev;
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

export function overlayA2uiRecords(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
  preserveArrayTail = false
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, val] of Object.entries(patch)) {
    const prev = Object.hasOwn(base, key) ? base[key] : undefined;
    out[key] = overlayA2uiValue(prev, val, preserveArrayTail);
  }
  return out;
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

function cleanTruncatedValue(value: unknown): unknown {
  if (isPlainObj(value)) return stripTruncatedMap(value);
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

function isPlainNonKeep(value: unknown): value is Record<string, unknown> {
  return isPlainObj(value) && !isKeepMarker(value);
}

function mergePatchObj(prev: unknown, val: Record<string, unknown>): unknown {
  if (isKeepMarker(val)) return prev === undefined ? val : prev;
  return isPlainNonKeep(prev) ? mergeActionPatches(prev, val) : val;
}

function mergePatchValue(prev: unknown, val: unknown): unknown {
  if (isPlainObj(val)) return mergePatchObj(prev, val);
  if (Array.isArray(val) && Array.isArray(prev)) return mergePatchArray(prev, val);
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
  const match = ACTION_RE.exec(text.trim());
  const payload = match ? parsePayload(match[2]) : undefined;
  const surfaceId = payload ? stringField(payload.surfaceId) : '';
  return payload && surfaceId ? buildActionModelPatch(surfaceId, payload) : undefined;
}
