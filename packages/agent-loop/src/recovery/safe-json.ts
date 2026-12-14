/**
 * Pure-JS, Node-free depth/node/cycle/`__proto__`-safe JSON normalization and serialization.
 * Safe for the portable `mini` preset and Node 22 recursive `JSON.stringify` / `structuredClone`.
 */

export const MAX_SAFE_DEPTH = 32;
export const MAX_SAFE_NODES = 10_000;

export interface SafeNormalizeOptions {
  maxDepth?: number;
  maxNodes?: number;
  sortKeys?: boolean;
  omitKeyPattern?: RegExp;
  omitNullishKeys?: boolean;
}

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

function normalizeRec(
  value: unknown,
  opts: Required<Pick<SafeNormalizeOptions, 'maxDepth' | 'maxNodes' | 'sortKeys' | 'omitNullishKeys'>> & {
    omitKeyPattern?: RegExp;
  },
  ancestors: Set<object>,
  depth: number,
  budget: { nodes: number }
): unknown {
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

  const obj = value as object;
  if (ancestors.has(obj)) return '[Circular]';
  if (depth >= opts.maxDepth) return '[MaxDepth]';
  budget.nodes += 1;
  if (budget.nodes > opts.maxNodes) return '[MaxNodes]';

  ancestors.add(obj);
  try {
    if (Array.isArray(value)) {
      const out: unknown[] = new Array(value.length);
      for (let i = 0; i < value.length; i += 1) {
        let item: unknown;
        try {
          item = value[i];
        } catch {
          item = '[Unreadable]';
        }
        out[i] = normalizeRec(item, opts, ancestors, depth + 1, budget);
      }
      return out;
    }

    if (value instanceof Map) {
      const entries: unknown[] = [];
      for (const [k, v] of value.entries()) {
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
        values.push(normalizeRec(v, opts, ancestors, depth + 1, budget));
      }
      return { __type: 'Set', values };
    }

    const keys = Object.keys(value as Record<string, unknown>);
    if (opts.sortKeys) keys.sort();
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      if (opts.omitKeyPattern?.test(key)) continue;
      let prop: unknown;
      try {
        prop = (value as Record<string, unknown>)[key];
      } catch {
        prop = '[Unreadable]';
      }
      if (opts.omitNullishKeys && prop == null) continue;
      if (prop === undefined) continue;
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
      omitKeyPattern: options?.omitKeyPattern,
    },
    new Set<object>(),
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
