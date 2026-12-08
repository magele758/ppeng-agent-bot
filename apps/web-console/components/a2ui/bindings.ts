/**
 * A2UI v0.9 data-binding helpers.
 *
 * Implements the JSON-Pointer reference resolver (RFC 6901) plus A2UI's
 * relative-path extension (paths that don't start with "/" are resolved
 * against the active iteration scope when inside a List/Column template).
 *
 * Dynamic* values can be:
 *  - a literal of the value's natural type
 *  - { path: "/...|relative" }
 *  - { call: "fnName", args?: {...} }   ← we currently treat function calls
 *    as opaque and return a string serialization; full function-call evaluator
 *    is a future-extension hook (mirror catalog-side functions).
 */

export type DynamicLike =
  | unknown
  | { path: string }
  | { call: string; args?: Record<string, unknown> };

export interface BindingScope {
  /** Pointer to the array item the current template iteration is bound to (e.g. "/users/2"). */
  templatePath?: string;
  /** Index in the array (for ${index} substitutions). */
  templateIndex?: number;
}

const ROOT_SCOPE: BindingScope = {};

/** Decode a single JSON Pointer reference token (RFC 6901 §4). */
function decodePointerToken(raw: string): string {
  return raw.replace(/~1/g, '/').replace(/~0/g, '~');
}

function stepJsonPointer(cursor: unknown, token: string): unknown {
  if (Array.isArray(cursor)) return isNonNegativeIntToken(token) ? cursor[Number(token)] : undefined;
  return isObject(cursor) ? ownProp(cursor, token) : undefined;
}

/** Resolve a JSON Pointer against `model`. Returns undefined for missing keys. */
export function resolveJsonPointer(model: unknown, pointer: string): unknown {
  if (isRootPointer(pointer)) return model;
  if (!isValidPointerPath(pointer)) return undefined;
  let cursor: unknown = model;
  for (const raw of pointer.slice(1).split('/')) {
    if (cursor == null) return undefined;
    cursor = stepJsonPointer(cursor, decodePointerToken(raw));
  }
  return cursor;
}

function relativeBase(scope?: BindingScope): string {
  return scope?.templatePath ?? '';
}

/** Compose a relative path with the current scope. Absolute paths win. */
export function resolveScopedPath(path: string, scope?: BindingScope): string {
  if (path.startsWith('/')) return path;
  const base = relativeBase(scope);
  if (!path) return base || '/';
  return base ? `${base}/${path}` : `/${path}`;
}

function hasOnlyPathKey(value: Record<string, unknown>): boolean {
  return typeof value.path === 'string' && Object.keys(value).length === 1;
}

/** Detect a Dynamic* "{ path }" reference. */
export function isPathRef(value: unknown): value is { path: string } {
  return isObject(value) && hasOnlyPathKey(value);
}

function isOptionalArgsRecord(value: unknown): boolean {
  return value === undefined || isObject(value);
}

function hasOnlyCallKeys(value: Record<string, unknown>): boolean {
  if (typeof value.call !== 'string' || !isOptionalArgsRecord(value.args)) return false;
  return Object.keys(value).every((k) => k === 'call' || k === 'args' || k === 'returnType');
}

/** Detect a Dynamic* "{ call }" reference. */
export function isCallRef(value: unknown): value is { call: string; args?: Record<string, unknown> } {
  return isObject(value) && hasOnlyCallKeys(value);
}

/** Detect any Dynamic* "{ path }" or "{ call }" descriptor. */
export function isDynamicRef(value: unknown): boolean {
  return isPathRef(value) || isCallRef(value);
}

function callArg(ref: { args?: Record<string, unknown> }, key: string): unknown {
  return ref.args ? ownProp(ref.args, key) : undefined;
}

const ISO_PARTS_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:([Zz])|([+-])(\d{2})(?::?(\d{2}))?)?)?$/;

function numOrZero(raw: string | undefined): number {
  return raw ? Number(raw) : 0;
}

function parseFractionMs(frac: string | undefined): number {
  return frac ? Number(frac.slice(0, 3).padEnd(3, '0')) : 0;
}

function isSameUtcYmd(d: Date, y: number, mo: number, day: number): boolean {
  return d.getUTCFullYear() === y && d.getUTCMonth() === mo - 1 && d.getUTCDate() === day;
}

function isSameUtcHms(d: Date, h: number, mi: number, s: number): boolean {
  return d.getUTCHours() === h && d.getUTCMinutes() === mi && d.getUTCSeconds() === s;
}

function isValidTzRange(hours: number, mins: number): boolean {
  return hours <= 23 && mins <= 59;
}

function parseTzOffsetMinutes(sign: string | undefined, hh: string | undefined, mm: string | undefined): number | null {
  if (!sign) return 0;
  const hours = numOrZero(hh);
  const mins = numOrZero(mm);
  if (!isValidTzRange(hours, mins)) return null;
  return sign === '-' ? -(hours * 60 + mins) : hours * 60 + mins;
}

function dateFromIsoMatch(m: RegExpExecArray): Date | null {
  const [y, mo, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const [h, mi, s] = [numOrZero(m[4]), numOrZero(m[5]), numOrZero(m[6])];
  const wall = new Date(0);
  wall.setUTCFullYear(y, mo - 1, day);
  wall.setUTCHours(h, mi, s, parseFractionMs(m[7]));
  if (!isSameUtcYmd(wall, y, mo, day) || !isSameUtcHms(wall, h, mi, s)) return null;
  const offsetMin = parseTzOffsetMinutes(m[9], m[10], m[11]);
  return offsetMin === null ? null : new Date(wall.getTime() - offsetMin * 60_000);
}

function dateFromString(raw: string): Date | null {
  const m = ISO_PARTS_RE.exec(raw.trim());
  return m ? dateFromIsoMatch(m) : null;
}

function toDateOrNull(v: unknown): Date | null {
  if (v instanceof Date) return v;
  if (typeof v === 'number') return new Date(v);
  return typeof v === 'string' ? dateFromString(v) : null;
}

function formatDateArg(v: unknown): string {
  const d = toDateOrNull(v);
  if (!d || Number.isNaN(d.getTime())) return '';
  return d.toISOString();
}

function evalConcatValues(rawValues: unknown, model: unknown, scope: BindingScope, depth: number): string {
  if (Array.isArray(rawValues)) {
    return rawValues.map((item) => stringifyForRender(evalDynamicAtDepth(item, model, scope, depth + 1))).join('');
  }
  const resolved = evalDynamicAtDepth(rawValues, model, scope, depth + 1);
  return Array.isArray(resolved) ? resolved.map(stringifyForRender).join('') : '';
}

function evalFunctionCall(
  ref: { call: string; args?: Record<string, unknown> },
  model: unknown,
  scope: BindingScope,
  depth: number
): unknown {
  if (ref.call === 'concat') return evalConcatValues(callArg(ref, 'values'), model, scope, depth);
  if (ref.call === 'formatDate') {
    return formatDateArg(evalDynamicAtDepth(callArg(ref, 'value'), model, scope, depth + 1));
  }
  return `[fn ${ref.call}]`;
}

function evalDynamicAtDepth(value: DynamicLike, model: unknown, scope: BindingScope, depth: number): unknown {
  if (depth > 16) return undefined;
  if (isPathRef(value)) return resolveJsonPointer(model, resolveScopedPath(value.path, scope));
  if (isCallRef(value)) return evalFunctionCall(value, model, scope, depth);
  return value;
}

/**
 * Evaluate a Dynamic* value against the model + current scope.
 * Returns the literal for raw values, the resolved data for path refs,
 * and a stringified call descriptor for unknown function calls.
 */
export function evalDynamic(value: DynamicLike, model: unknown, scope?: BindingScope): unknown {
  return evalDynamicAtDepth(value, model, scope ?? ROOT_SCOPE, 0);
}

/** Convert any resolved value to the string A2UI's text components expect. */
export function stringifyForRender(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** Convenience: dynamic-string evaluator. */
export function evalDynamicString(value: DynamicLike, model: unknown, scope: BindingScope = ROOT_SCOPE): string {
  return stringifyForRender(evalDynamic(value, model, scope));
}

/** Convenience: dynamic-boolean evaluator (truthy semantics). */
export function evalDynamicBoolean(value: DynamicLike, model: unknown, scope: BindingScope = ROOT_SCOPE): boolean {
  const v = evalDynamic(value, model, scope);
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') return v.length > 0 && v !== 'false';
  if (typeof v === 'number') return v !== 0;
  return Boolean(v);
}

function isRootPointer(pointer: string): boolean {
  return pointer === '' || pointer === '/';
}

function isValidPointerPath(pointer: string): boolean {
  return pointer.startsWith('/') && !/~(?![01])/.test(pointer);
}

function isNonNegativeIntToken(token: string): boolean {
  return /^(0|[1-9]\d*)$/.test(token);
}

function resolveArrayIndex(key: string, len: number): number {
  if (key === '-') return len;
  return isNonNegativeIntToken(key) ? Number(key) : -1;
}

function isOutOfArrayBounds(at: number, len: number, value: unknown): boolean {
  if (at < 0 || at > len) return true;
  return at === len && value === undefined;
}

function updateArrayPointer(
  node: unknown[],
  tokens: string[],
  offset: number,
  value: unknown
): unknown[] {
  const at = resolveArrayIndex(tokens[offset] as string, node.length);
  if (isOutOfArrayBounds(at, node.length, value)) return node;
  const next = [...node];
  if (value === undefined && offset === tokens.length - 1) next.splice(at, 1);
  else next[at] = updateNodePointer(node[at], tokens, offset + 1, value);
  return next;
}

function asPlainRecord(node: unknown): Record<string, unknown> {
  return isObject(node) ? node : {};
}

function ownProp(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function deleteRecordKey(record: Record<string, unknown>, key: string): Record<string, unknown> {
  const next = { ...record };
  delete next[key];
  return next;
}

function updateRecordPointer(
  node: unknown,
  tokens: string[],
  offset: number,
  value: unknown
): unknown {
  if (value === undefined && !isObject(node)) return node;
  const record = asPlainRecord(node);
  const key = tokens[offset] as string;
  const child = updateNodePointer(ownProp(record, key), tokens, offset + 1, value);
  return child === undefined ? deleteRecordKey(record, key) : { ...record, [key]: child };
}

function updateNodePointer(
  node: unknown,
  tokens: string[],
  offset: number,
  value: unknown
): unknown {
  if (offset === tokens.length) return value;
  if (Array.isArray(node)) return updateArrayPointer(node, tokens, offset, value);
  return updateRecordPointer(node, tokens, offset, value);
}

/** Set a value at a JSON Pointer, creating intermediate objects as needed. */
export function setAtPointer(model: unknown, pointer: string, value: unknown): unknown {
  if (isRootPointer(pointer)) return value;
  if (!isValidPointerPath(pointer)) return model;
  const tokens = pointer.slice(1).split('/').map(decodePointerToken);
  return updateNodePointer(model, tokens, 0, value);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}
