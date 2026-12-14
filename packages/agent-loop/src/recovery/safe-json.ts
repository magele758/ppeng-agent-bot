/**
 * Pure-JS, Node-free depth/node/cycle/`__proto__`-safe JSON normalization and serialization.
 * Safe for the portable `mini` preset and Node 22 recursive `JSON.stringify` / `structuredClone`.
 */

import { fingerprintHash } from '../helpers.js';

export const MAX_SAFE_DEPTH = 32;
export const MAX_SAFE_NODES = 10_000;

export interface SafeNormalizeOptions {
  maxDepth?: number;
  maxNodes?: number;
  sortKeys?: boolean;
  omitKeyPattern?: RegExp;
  omitNullishKeys?: boolean;
  /** Identify circular references and fingerprint truncated subtrees for repeat detection. */
  preserveTruncatedIdentity?: boolean;
}

type NormalizeSettings = Required<Omit<SafeNormalizeOptions, 'omitKeyPattern'>> & {
  omitKeyPattern?: RegExp;
};

type NodeBudget = { nodes: number };

function setOwnDataProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

const CONTAINER = Symbol('container');
const MAX_NODES_MARKER = '[MaxNodes]';

function normalizeLeaf(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'bigint') return `[BigInt:${value.toString()}]`;
  if (t === 'function' || t === 'symbol') return undefined;
  if (t !== 'object') return value;

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? '[Invalid Date]' : value.toISOString();
  }
  if (value instanceof RegExp) {
    return `[RegExp:${value.toString()}]`;
  }
  return CONTAINER;
}

function readProperty(value: object, key: string | number): unknown {
  try {
    return (value as Record<string | number, unknown>)[key];
  } catch {
    return '[Unreadable]';
  }
}

function* objectEntries(value: object, opts: NormalizeSettings): Generator<[string, unknown]> {
  const keys = Object.keys(value);
  if (opts.sortKeys) keys.sort();
  const omit = opts.omitKeyPattern;
  for (const key of keys) {
    if (omit) {
      omit.lastIndex = 0;
      if (omit.test(key)) continue;
    }
    const prop = readProperty(value, key);
    if (prop === undefined || (opts.omitNullishKeys && prop === null)) continue;
    yield [key, prop];
  }
}

// Value visits carry a wrapper so structural tokens cannot be confused with user strings.
type FingerprintToken = string | { value: unknown };
type FingerprintFrame = { children: Iterator<FingerprintToken>; container?: object };

function* fingerprintArrayChildren(value: readonly unknown[]): Generator<FingerprintToken> {
  yield 'array';
  for (let i = 0; i < value.length; i += 1) yield { value: readProperty(value, i) };
}

function* fingerprintMapChildren(value: Map<unknown, unknown>): Generator<FingerprintToken> {
  yield 'map';
  for (const [key, item] of value.entries()) {
    yield 'entry';
    yield { value: key };
    yield { value: item };
  }
}

function* fingerprintSetChildren(value: Set<unknown>): Generator<FingerprintToken> {
  yield 'set';
  for (const item of value.values()) yield { value: item };
}

function* fingerprintObjectChildren(value: object, opts: NormalizeSettings): Generator<FingerprintToken> {
  yield 'object';
  for (const [key, prop] of objectEntries(value, opts)) {
    yield `key:${JSON.stringify(key)}`;
    yield { value: prop };
  }
}

function fingerprintChildren(value: object, opts: NormalizeSettings): Generator<FingerprintToken> {
  if (Array.isArray(value)) return fingerprintArrayChildren(value);
  if (value instanceof Map) return fingerprintMapChildren(value);
  if (value instanceof Set) return fingerprintSetChildren(value);
  return fingerprintObjectChildren(value, opts);
}

function fingerprintBeyondDepth(
  value: object,
  opts: NormalizeSettings,
  ancestors: Map<object, number>,
  budget: NodeBudget,
): string {
  const tokens: string[] = [];
  const root = [{ value }][Symbol.iterator]();
  const stack: FingerprintFrame[] = [{ children: root }];
  const positions = new Map(ancestors);
  // Visit one child at a time. A deep array uses iterator frames instead of nested JS calls.
  while (stack.length > 0 && budget.nodes < opts.maxNodes) {
    const frame = stack[stack.length - 1]!;
    const next = frame.children.next();
    if (next.done) {
      if (frame.container) positions.delete(frame.container);
      tokens.push('end');
      stack.pop();
    } else if (typeof next.value === 'string') {
      tokens.push(next.value);
    } else {
      budget.nodes += 1;
      appendFingerprintValue(next.value.value, opts, positions, stack, tokens);
    }
  }
  if (stack.length > 0) tokens.push('maxNodes');
  return `[MaxDepth:${fingerprintHash(tokens.join('\n'))}]`;
}

function appendFingerprintValue(
  value: unknown,
  opts: NormalizeSettings,
  positions: Map<object, number>,
  stack: FingerprintFrame[],
  tokens: string[],
): void {
  const leaf = normalizeLeaf(value);
  if (leaf !== CONTAINER) {
    tokens.push(`value:${typeof value}:${JSON.stringify(leaf)}`);
    return;
  }
  const container = value as object;
  const position = positions.get(container);
  if (position !== undefined) {
    tokens.push(`ref:${position}`);
    return;
  }
  positions.set(container, positions.size);
  stack.push({ children: fingerprintChildren(container, opts), container });
}

function normalizeRec(
  value: unknown,
  opts: NormalizeSettings,
  ancestors: Map<object, number>,
  depth: number,
  budget: NodeBudget,
): unknown {
  if (budget.nodes >= opts.maxNodes) return MAX_NODES_MARKER;
  const leaf = normalizeLeaf(value);
  if (leaf !== CONTAINER) {
    budget.nodes += 1;
    return leaf;
  }
  const obj = value as object;
  if (depth >= opts.maxDepth && opts.preserveTruncatedIdentity) {
    return fingerprintBeyondDepth(obj, opts, ancestors, budget);
  }
  budget.nodes += 1;
  const ancestor = ancestors.get(obj);
  if (ancestor !== undefined) return opts.preserveTruncatedIdentity ? `[Circular:${ancestor}]` : '[Circular]';
  if (depth >= opts.maxDepth) return '[MaxDepth]';

  ancestors.set(obj, depth);
  try {
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (let i = 0; i < value.length; i += 1) {
        if (budget.nodes >= opts.maxNodes) {
          out.push(MAX_NODES_MARKER);
          break;
        }
        out.push(normalizeRec(readProperty(value, i), opts, ancestors, depth + 1, budget));
      }
      return out;
    }

    if (value instanceof Map) {
      const entries: unknown[] = [];
      for (const [k, v] of value.entries()) {
        if (budget.nodes >= opts.maxNodes) {
          entries.push([MAX_NODES_MARKER, MAX_NODES_MARKER]);
          break;
        }
        entries.push([
          normalizeRec(k, opts, ancestors, depth + 1, budget),
          normalizeRec(v, opts, ancestors, depth + 1, budget),
        ]);
      }
      return { __type: 'Map', entries };
    }

    if (value instanceof Set) {
      const values: unknown[] = [];
      for (const v of value.values()) {
        if (budget.nodes >= opts.maxNodes) {
          values.push(MAX_NODES_MARKER);
          break;
        }
        values.push(normalizeRec(v, opts, ancestors, depth + 1, budget));
      }
      return { __type: 'Set', values };
    }

    const out: Record<string, unknown> = {};
    for (const [key, prop] of objectEntries(obj, opts)) {
      if (budget.nodes >= opts.maxNodes) {
        setOwnDataProperty(out, key, MAX_NODES_MARKER);
        break;
      }
      const normalized = normalizeRec(prop, opts, ancestors, depth + 1, budget);
      if (normalized === undefined) continue;
      setOwnDataProperty(out, key, normalized);
    }
    return out;
  } catch {
    return '[Unserializable]';
  } finally {
    ancestors.delete(obj);
  }
}

export function normalizeBoundedValue(value: unknown, options?: SafeNormalizeOptions): unknown {
  return normalizeRec(
    value,
    {
      maxDepth: options?.maxDepth ?? MAX_SAFE_DEPTH,
      maxNodes: options?.maxNodes ?? MAX_SAFE_NODES,
      sortKeys: options?.sortKeys ?? true,
      omitNullishKeys: options?.omitNullishKeys ?? false,
      omitKeyPattern: options?.omitKeyPattern ? new RegExp(options.omitKeyPattern) : undefined,
      preserveTruncatedIdentity: options?.preserveTruncatedIdentity ?? false,
    },
    new Map<object, number>(),
    0,
    { nodes: 0 }
  );
}

/**
 * Bound JSON nesting depth in-place-compatible (returns original value when within maxDepth).
 * Used at JSON.parse boundaries (e.g. parseModelToolArguments) so downstream JSON.stringify /
 * structuredClone never overflows V8's stack on Node 22.
 */
export function boundJsonDepth(value: unknown, maxDepth = MAX_SAFE_DEPTH, depth = 0): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (depth >= maxDepth) return '[MaxDepth]';
  if (Array.isArray(value)) {
    let changed = false;
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      const item = boundJsonDepth(value[i], maxDepth, depth + 1);
      if (item !== value[i]) changed = true;
      out[i] = item;
    }
    return changed ? out : value;
  }
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>)) {
    const prop = boundJsonDepth((value as Record<string, unknown>)[key], maxDepth, depth + 1);
    if (prop !== (value as Record<string, unknown>)[key]) changed = true;
    setOwnDataProperty(out, key, prop);
  }
  return changed ? out : value;
}

export function safeCanonicalJson(value: unknown, options?: SafeNormalizeOptions): string {
  try {
    const normalized = normalizeBoundedValue(value, { ...options, sortKeys: options?.sortKeys ?? true });
    return JSON.stringify(normalized) ?? 'null';
  } catch {
    return '"[Unserializable]"';
  }
}

export function safeJsonStringify(value: unknown, options?: SafeNormalizeOptions): string {
  try {
    const normalized = normalizeBoundedValue(value, { ...options, sortKeys: options?.sortKeys ?? false });
    return JSON.stringify(normalized) ?? '';
  } catch {
    return '"[Unserializable]"';
  }
}
