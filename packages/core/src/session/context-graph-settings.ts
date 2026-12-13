/**
 * Persisted settings for Context Graph integration (`daemon_control` KV).
 * Zero new `RAW_AGENT_*` feature-flag env vars: upstream URL/token remain in env/SecretVault,
 * while runtime enablement and Bot-mode behaviors are controlled here and via Lab UI.
 */

import { resolveContextGraphConfig } from './context-graph-client.js';

export const CONTEXT_GRAPH_SETTINGS_KEY = 'context_graph_settings';
export const MIN_TURN_RECALL_MAX_CHARS = 200;
export const MAX_TURN_RECALL_MAX_CHARS = 1_600;
export const MIN_CG_SETTINGS_TIMEOUT_MS = 200;
export const MAX_CG_SETTINGS_TIMEOUT_MS = 10_000;

export interface ContextGraphSettings {
  enabled: boolean;
  botPruneIngest: boolean;
  botTurnRecall: boolean;
  botRoomSync: boolean;
  botForkSync: boolean;
  turnRecallMaxChars: number;
  timeoutMs: number;
}

export const DEFAULT_CONTEXT_GRAPH_SETTINGS: ContextGraphSettings = {
  enabled: true,
  botPruneIngest: true,
  botTurnRecall: true,
  botRoomSync: true,
  botForkSync: true,
  turnRecallMaxChars: 600,
  timeoutMs: 1_500
};

export interface ContextGraphSettingsStore {
  getDaemonControl<T = unknown>(key: string): T | undefined;
  setDaemonControl(key: string, value: unknown): void;
}

export interface ContextGraphConnectionInfo {
  configured: boolean;
  endpointHost: string | null;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const numeric = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(numeric)));
}

function readBool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

export function normalizeContextGraphSettings(
  raw: unknown,
  base: ContextGraphSettings = DEFAULT_CONTEXT_GRAPH_SETTINGS
): ContextGraphSettings {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    enabled: readBool(input.enabled, base.enabled),
    botPruneIngest: readBool(input.botPruneIngest, base.botPruneIngest),
    botTurnRecall: readBool(input.botTurnRecall, base.botTurnRecall),
    botRoomSync: readBool(input.botRoomSync, base.botRoomSync),
    botForkSync: readBool(input.botForkSync, base.botForkSync),
    turnRecallMaxChars: clampInt(
      input.turnRecallMaxChars,
      base.turnRecallMaxChars,
      MIN_TURN_RECALL_MAX_CHARS,
      MAX_TURN_RECALL_MAX_CHARS
    ),
    timeoutMs: clampInt(
      input.timeoutMs,
      base.timeoutMs,
      MIN_CG_SETTINGS_TIMEOUT_MS,
      MAX_CG_SETTINGS_TIMEOUT_MS
    )
  };
}

export function readContextGraphSettings(store?: Pick<ContextGraphSettingsStore, 'getDaemonControl'>): ContextGraphSettings {
  if (!store) return { ...DEFAULT_CONTEXT_GRAPH_SETTINGS };
  try {
    const stored = store.getDaemonControl<unknown>(CONTEXT_GRAPH_SETTINGS_KEY);
    return normalizeContextGraphSettings(stored, DEFAULT_CONTEXT_GRAPH_SETTINGS);
  } catch {
    return { ...DEFAULT_CONTEXT_GRAPH_SETTINGS };
  }
}

export function writeContextGraphSettings(
  store: ContextGraphSettingsStore,
  patch: Partial<ContextGraphSettings>
): ContextGraphSettings {
  const current = readContextGraphSettings(store);
  const next = normalizeContextGraphSettings(patch, current);
  store.setDaemonControl(CONTEXT_GRAPH_SETTINGS_KEY, next);
  return next;
}

/**
 * Returns sanitized connection metadata (`host:port` only) — never exposes auth tokens,
 * credentials, paths, or query strings.
 */
export function describeContextGraphConnection(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env
): ContextGraphConnectionInfo {
  const cfg = resolveContextGraphConfig(env);
  if (!cfg) return { configured: false, endpointHost: null };
  try {
    const parsed = new URL(cfg.baseUrl);
    return { configured: true, endpointHost: parsed.host || null };
  } catch {
    return { configured: false, endpointHost: null };
  }
}
