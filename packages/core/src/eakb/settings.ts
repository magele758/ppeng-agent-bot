/**
 * Persisted EAKB settings (`daemon_control` KV).
 * Runtime enablement and corpus defaults live here; upstream URL/key stay in
 * env or SecretVault. No new `RAW_AGENT_*` feature-flag env vars.
 */

import { currentSecretOverrides, getBoundSecretVault } from '../secrets/secret-vault.js';
import type { EakbWritableAuthorityTier } from './types.js';

export const EAKB_SETTINGS_KEY = 'eakb_settings';
export const DEFAULT_EAKB_TIMEOUT_MS = 3000;
export const MIN_EAKB_TIMEOUT_MS = 200;
export const MAX_EAKB_TIMEOUT_MS = 15000;
export const MAX_EAKB_RESPONSE_BYTES = 2 * 1024 * 1024;

const FORBIDDEN_CTRL_RE = /[\u0000-\u001f\u007f]/;
const PRINTABLE_ASCII_TOKEN_RE = /^[\x21-\x7e]+$/;
const EAKB_API_KEY_NAMES = ['EAKB_API_KEY', 'RAW_AGENT_EAKB_API_KEY'] as const;
const WRITABLE_AUTHORITY_TIERS: readonly EakbWritableAuthorityTier[] = [
  'l1_verified_agent',
  'l2_agent_draft'
];

export interface EakbSettings {
  enabled: boolean;
  defaultCorpusId: string;
  timeoutMs: number;
  defaultAuthorityTier: EakbWritableAuthorityTier;
  autoDistillOnResolve: boolean;
  baseUrl?: string;
}

export const DEFAULT_EAKB_SETTINGS: EakbSettings = {
  enabled: true,
  defaultCorpusId: '',
  timeoutMs: DEFAULT_EAKB_TIMEOUT_MS,
  defaultAuthorityTier: 'l1_verified_agent',
  autoDistillOnResolve: true
};

export interface EakbSettingsPatch {
  enabled?: boolean;
  defaultCorpusId?: string;
  timeoutMs?: number;
  defaultAuthorityTier?: EakbWritableAuthorityTier | string;
  autoDistillOnResolve?: boolean;
  baseUrl?: string | null;
}

export interface EakbSettingsStore {
  getDaemonControl<T = unknown>(key: string): T | undefined;
  setDaemonControl(key: string, value: unknown): void;
}

export interface EakbConnectionInfo {
  configured: boolean;
  endpointHost: string | null;
}

export interface ResolvedEakbConfig {
  baseUrl: string;
  apiKey?: string;
  timeoutMs: number;
  maxResponseBytes: number;
}

export interface ResolveEakbConfigOptions {
  store?: Pick<EakbSettingsStore, 'getDaemonControl'>;
  timeoutMs?: number;
  ignoreEnabled?: boolean;
}

type EnvMap = NodeJS.ProcessEnv | Record<string, string | undefined>;

function cloneDefaultSettings(): EakbSettings {
  return { ...DEFAULT_EAKB_SETTINGS };
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const numeric = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(numeric)));
}

function readBool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isWritableAuthorityTier(value: unknown): value is EakbWritableAuthorityTier {
  return typeof value === 'string' && (WRITABLE_AUTHORITY_TIERS as readonly string[]).includes(value);
}

function readCorpusId(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value.trim() : fallback;
}

function persistableSettings(settings: EakbSettings): EakbSettings {
  const next: EakbSettings = {
    enabled: settings.enabled,
    defaultCorpusId: settings.defaultCorpusId,
    timeoutMs: settings.timeoutMs,
    defaultAuthorityTier: settings.defaultAuthorityTier,
    autoDistillOnResolve: settings.autoDistillOnResolve
  };
  if (settings.baseUrl) next.baseUrl = settings.baseUrl;
  return next;
}

function normalizeBaseUrl(value: unknown, fallback: string | undefined): string | undefined {
  if (value === undefined) return fallback;
  if (value === null) return undefined;
  if (typeof value !== 'string') return fallback;
  if (!value.trim()) return undefined;
  return parseValidatedEakbBaseUrl(value) ?? fallback;
}

/**
 * Accepts `http:` / `https:` URLs with no userinfo, query, hash, or control chars.
 * Trailing slashes on the path are stripped. Returns `null` when invalid.
 */
export function parseValidatedEakbBaseUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  if (FORBIDDEN_CTRL_RE.test(rawUrl)) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (!parsed.hostname) return null;
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

export function normalizeEakbSettings(
  raw: unknown,
  base: EakbSettings = DEFAULT_EAKB_SETTINGS
): EakbSettings {
  const input = isPlainObject(raw) ? raw : {};
  const next: EakbSettings = {
    enabled: readBool(input.enabled, base.enabled),
    defaultCorpusId: readCorpusId(input.defaultCorpusId, base.defaultCorpusId),
    timeoutMs: clampInt(input.timeoutMs, base.timeoutMs, MIN_EAKB_TIMEOUT_MS, MAX_EAKB_TIMEOUT_MS),
    defaultAuthorityTier: isWritableAuthorityTier(input.defaultAuthorityTier)
      ? input.defaultAuthorityTier
      : base.defaultAuthorityTier,
    autoDistillOnResolve: readBool(input.autoDistillOnResolve, base.autoDistillOnResolve)
  };
  const baseUrl = normalizeBaseUrl(input.baseUrl, base.baseUrl);
  if (baseUrl) next.baseUrl = baseUrl;
  return next;
}

function isReadStore(
  store: unknown
): store is Pick<EakbSettingsStore, 'getDaemonControl'> {
  return !!store && typeof (store as EakbSettingsStore).getDaemonControl === 'function';
}

export function hasPersistedEakbSettings(
  store?: Pick<EakbSettingsStore, 'getDaemonControl'>
): boolean {
  if (!isReadStore(store)) return false;
  try {
    const stored = store.getDaemonControl<unknown>(EAKB_SETTINGS_KEY);
    return stored != null && typeof stored === 'object';
  } catch {
    return false;
  }
}

export function readEakbSettings(store?: Pick<EakbSettingsStore, 'getDaemonControl'>): EakbSettings {
  if (!isReadStore(store)) return cloneDefaultSettings();
  try {
    const stored = store.getDaemonControl<unknown>(EAKB_SETTINGS_KEY);
    if (stored == null) return cloneDefaultSettings();
    return normalizeEakbSettings(stored, DEFAULT_EAKB_SETTINGS);
  } catch {
    return cloneDefaultSettings();
  }
}

export function writeEakbSettings(store: EakbSettingsStore, patch: EakbSettingsPatch): EakbSettings {
  const current = readEakbSettings(store);
  const input = isPlainObject(patch) ? { ...patch } : {};
  delete input.apiKey;
  delete input.api_key;
  delete input.token;
  const merged: Record<string, unknown> = { ...current, ...input };
  if ('baseUrl' in input && (input.baseUrl == null || input.baseUrl === '')) {
    merged.baseUrl = null;
  }
  const next = persistableSettings(normalizeEakbSettings(merged, current));
  store.setDaemonControl(EAKB_SETTINGS_KEY, next);
  return next;
}

function extractRawBaseUrl(settings: EakbSettings, env: EnvMap): string | null {
  if (settings.baseUrl) return settings.baseUrl;
  for (const candidate of [env.EAKB_BASE_URL, env.RAW_AGENT_EAKB_BASE_URL]) {
    if (candidate === undefined) continue;
    if (FORBIDDEN_CTRL_RE.test(candidate)) return null;
    const trimmed = candidate.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return null;
}

function validateTokenCandidate(
  candidate: string
): { status: 'empty' } | { status: 'invalid' } | { status: 'ok'; token: string } {
  if (FORBIDDEN_CTRL_RE.test(candidate)) return { status: 'invalid' };
  const trimmed = candidate.trim();
  if (!trimmed) return { status: 'empty' };
  if (!PRINTABLE_ASCII_TOKEN_RE.test(trimmed)) return { status: 'invalid' };
  return { status: 'ok', token: trimmed };
}

function resolveApiKey(env: EnvMap): { valid: true; apiKey?: string } | { valid: false } {
  const als = currentSecretOverrides();
  const vault = getBoundSecretVault();
  for (const key of EAKB_API_KEY_NAMES) {
    for (const candidate of [als[key], vault?.get(key), env[key]]) {
      if (candidate === undefined) continue;
      const checked = validateTokenCandidate(candidate);
      if (checked.status === 'invalid') return { valid: false };
      if (checked.status === 'ok') return { valid: true, apiKey: checked.token };
    }
  }
  return { valid: true };
}

function clampTimeoutMs(value: number): number {
  return Math.min(MAX_EAKB_TIMEOUT_MS, Math.max(MIN_EAKB_TIMEOUT_MS, Math.floor(value)));
}

function resolveTimeoutMs(
  env: EnvMap,
  settings: EakbSettings,
  persisted: boolean,
  explicitTimeoutMs?: number
): number {
  if (typeof explicitTimeoutMs === 'number' && Number.isFinite(explicitTimeoutMs)) {
    return clampTimeoutMs(explicitTimeoutMs);
  }
  if (persisted) return clampTimeoutMs(settings.timeoutMs);
  const envRaw = env.EAKB_TIMEOUT_MS;
  if (typeof envRaw === 'string' && envRaw.trim()) {
    const parsed = Number(envRaw.trim());
    return Number.isFinite(parsed) ? clampTimeoutMs(parsed) : DEFAULT_EAKB_TIMEOUT_MS;
  }
  return clampTimeoutMs(settings.timeoutMs);
}

function resolveBaseUrl(settings: EakbSettings, env: EnvMap): string | null {
  const rawUrl = extractRawBaseUrl(settings, env);
  if (!rawUrl) return null;
  return parseValidatedEakbBaseUrl(rawUrl);
}

/**
 * Resolves the live EAKB HTTP config. Returns `null` when disabled, URL missing/invalid,
 * or the API key contains control chars / non-printable ASCII. Empty key is allowed.
 */
export function resolveEakbConfig(
  env: EnvMap = process.env,
  options: ResolveEakbConfigOptions = {}
): ResolvedEakbConfig | null {
  const settings = readEakbSettings(options.store);
  if (!options.ignoreEnabled && !settings.enabled) return null;

  const baseUrl = resolveBaseUrl(settings, env);
  if (!baseUrl) return null;

  const auth = resolveApiKey(env);
  if (!auth.valid) return null;

  const resolved: ResolvedEakbConfig = {
    baseUrl,
    timeoutMs: resolveTimeoutMs(
      env,
      settings,
      hasPersistedEakbSettings(options.store),
      options.timeoutMs
    ),
    maxResponseBytes: MAX_EAKB_RESPONSE_BYTES
  };
  if (auth.apiKey) resolved.apiKey = auth.apiKey;
  return resolved;
}

/** Sanitized connection metadata (`host:port` only). Never includes API keys or URL paths. */
export function describeEakbConnection(
  env: EnvMap = process.env,
  store?: Pick<EakbSettingsStore, 'getDaemonControl'>
): EakbConnectionInfo {
  const settings = readEakbSettings(store);
  const baseUrl = resolveBaseUrl(settings, env);
  if (!baseUrl) return { configured: false, endpointHost: null };
  try {
    const parsed = new URL(baseUrl);
    const endpointHost = parsed.host || null;
    if (!endpointHost) return { configured: false, endpointHost: null };
    return { configured: true, endpointHost };
  } catch {
    return { configured: false, endpointHost: null };
  }
}
