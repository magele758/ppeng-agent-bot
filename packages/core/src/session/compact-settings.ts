/**
 * Tool-result micro-compact Lab settings.
 * Persisted in daemon_control KV. UI / PATCH /api/compact/settings is the
 * control plane — no new RAW_AGENT_* switch for policy.
 *
 * Env supplies bootstrap values before the first save. Old saves without an
 * explicit enabled flag still use RAW_AGENT_MICRO_COMPACT.
 */

import { nowIso } from '../id.js';
import {
  DEFAULT_MICRO_COMPACT_CONFIG,
  microCompactConfigFromEnv,
  type MicroCompactConfig,
  type MicroCompactPolicy
} from './micro-compact.js';

export const COMPACT_SETTINGS_KEY = 'compact_settings';

export const COMPACT_POLICIES: readonly MicroCompactPolicy[] = [
  'keep_recent',
  'after_any_assistant',
  'after_text_assistant'
] as const;

export interface CompactSettings {
  policy: MicroCompactPolicy;
  /** Verbatim tool results kept under `keep_recent`. Ignored by after_* policies. */
  keepRecent: number;
  /** Tool output size thresholds in characters. */
  minChars: number;
  hardMaxChars: number;
  /**
   * Master switch. When set, overrides `RAW_AGENT_MICRO_COMPACT`.
   * Absent means the env flag still decides, so older saves do not change behavior.
   */
  enabled?: boolean;
  updatedAt: string;
}

export interface CompactSettingsPatch {
  policy?: MicroCompactPolicy;
  keepRecent?: number;
  enabled?: boolean;
  minChars?: number;
  hardMaxChars?: number;
}

export interface CompactSettingsStore {
  getDaemonControl(key: string): unknown;
  setDaemonControl?(key: string, value: unknown): void;
}

export function parseCompactPolicy(raw: unknown): MicroCompactPolicy | undefined {
  if (typeof raw !== 'string') return undefined;
  return (COMPACT_POLICIES as readonly string[]).includes(raw)
    ? (raw as MicroCompactPolicy)
    : undefined;
}

export function parseKeepRecent(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= 50) {
    return raw;
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 0 && n <= 50) return n;
  }
  return undefined;
}

export function defaultCompactSettings(): CompactSettings {
  return {
    policy: DEFAULT_MICRO_COMPACT_CONFIG.policy ?? 'keep_recent',
    keepRecent: DEFAULT_MICRO_COMPACT_CONFIG.keepRecent,
    minChars: DEFAULT_MICRO_COMPACT_CONFIG.minChars,
    hardMaxChars: DEFAULT_MICRO_COMPACT_CONFIG.hardMaxChars,
    updatedAt: nowIso()
  };
}

function parseCharLimit(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
  return undefined;
}

export function normalizeCompactSettings(
  raw: Partial<CompactSettings> | null | undefined
): CompactSettings {
  const base = defaultCompactSettings();
  if (!raw || typeof raw !== 'object') return base;
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : undefined;
  return {
    policy: parseCompactPolicy(raw.policy) ?? base.policy,
    keepRecent: parseKeepRecent(raw.keepRecent) ?? base.keepRecent,
    minChars: parseCharLimit(raw.minChars) ?? base.minChars,
    hardMaxChars: parseCharLimit(raw.hardMaxChars) ?? base.hardMaxChars,
    ...(enabled === undefined ? {} : { enabled }),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : base.updatedAt
  };
}

function isReadStore(store: unknown): store is CompactSettingsStore {
  return !!store && typeof (store as CompactSettingsStore).getDaemonControl === 'function';
}

export function hasPersistedCompactSettings(
  store: { getDaemonControl?(key: string): unknown } | undefined
): boolean {
  if (!isReadStore(store)) return false;
  return store.getDaemonControl(COMPACT_SETTINGS_KEY) != null;
}

export function readCompactSettings(store: CompactSettingsStore): CompactSettings {
  const saved = store.getDaemonControl(COMPACT_SETTINGS_KEY);
  if (!saved) return defaultCompactSettings();
  return normalizeCompactSettings(saved as Partial<CompactSettings>);
}

export function writeCompactSettings(
  store: CompactSettingsStore,
  patch: CompactSettingsPatch
): CompactSettings {
  if (typeof store.setDaemonControl !== 'function') {
    throw new Error('compact settings store cannot persist');
  }
  const current = readCompactSettings(store);
  const next = normalizeCompactSettings({
    ...current,
    ...patch,
    updatedAt: nowIso()
  });
  store.setDaemonControl(COMPACT_SETTINGS_KEY, next);
  return next;
}

/**
 * Effective micro-compact config for the model view.
 * After a save, persisted policy and thresholds drive the model view.
 */
export function resolveMicroCompactConfig(input: {
  store?: { getDaemonControl?(key: string): unknown };
  env?: NodeJS.ProcessEnv;
}): MicroCompactConfig {
  const envCfg = microCompactConfigFromEnv(input.env);
  const raw = input.store?.getDaemonControl?.(COMPACT_SETTINGS_KEY) as Partial<CompactSettings> | undefined;
  if (!raw) {
    return { ...envCfg, policy: envCfg.policy ?? 'keep_recent' };
  }
  const saved = normalizeCompactSettings(raw);
  return {
    enabled: saved.enabled ?? envCfg.enabled,
    policy: saved.policy,
    keepRecent: saved.keepRecent,
    minChars: saved.minChars,
    hardMaxChars: saved.hardMaxChars
  };
}
