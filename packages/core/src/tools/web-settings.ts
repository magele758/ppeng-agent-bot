/**
 * Web search URL template — Lab KV first, RAW_AGENT_WEB_SEARCH_URL as CI/bootstrap fallback.
 * A Fake-IP-only save before Lab has stored a template keeps that fallback instead of clearing it.
 * No new env vars. Empty persisted template hides web_search from the model.
 */

import { nowIso } from '../id.js';
import { ValidationError } from '../errors.js';

export const WEB_SETTINGS_KEY = 'web_settings';

export type ProxyFakeIpMode = 'auto' | 'allow' | 'deny';

export interface WebSettings {
  /** GET template; must contain `{query}` when non-empty. */
  searchUrl: string;
  /** How web_fetch/web_search handles 198.18.0.0/15 proxy Fake-IP DNS answers for public hostnames. */
  proxyFakeIpMode: ProxyFakeIpMode;
  updatedAt: string;
}

export interface WebSettingsPatch {
  searchUrl?: string;
  proxyFakeIpMode?: ProxyFakeIpMode;
}

export interface WebSettingsReadStore {
  getDaemonControl?(key: string): unknown;
}

export interface WebSettingsStore extends WebSettingsReadStore {
  getDaemonControl<T>(key: string): T | undefined;
  setDaemonControl(key: string, value: unknown): void;
}

export function defaultWebSettings(): WebSettings {
  return { searchUrl: '', proxyFakeIpMode: 'auto', updatedAt: nowIso() };
}

export function normalizeWebSettings(raw: Partial<WebSettings> | null | undefined): WebSettings {
  const base = defaultWebSettings();
  if (!raw || typeof raw !== 'object') return base;
  const mode = raw.proxyFakeIpMode;
  const proxyFakeIpMode: ProxyFakeIpMode =
    mode === 'allow' || mode === 'deny' || mode === 'auto' ? mode : 'auto';
  return {
    searchUrl: typeof raw.searchUrl === 'string' ? raw.searchUrl.trim() : '',
    proxyFakeIpMode,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : base.updatedAt
  };
}

export function readWebSettings(store: WebSettingsReadStore): WebSettings {
  const saved = store.getDaemonControl?.(WEB_SETTINGS_KEY) as Partial<WebSettings> | undefined;
  if (!saved) return defaultWebSettings();
  return normalizeWebSettings(saved);
}

export function assertSearchUrlTemplate(url: string): void {
  const trimmed = url.trim();
  if (!trimmed) return;
  if (!trimmed.includes('{query}')) {
    throw new ValidationError('searchUrl must contain {query}');
  }
  try {
    const parsed = new URL(trimmed.replace(/\{query\}/g, 'q'));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new ValidationError('searchUrl must be an http(s) URL template');
    }
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    throw new ValidationError('searchUrl must be an absolute URL template');
  }
}

export function assertProxyFakeIpMode(mode: unknown): asserts mode is ProxyFakeIpMode {
  if (mode === 'auto' || mode === 'allow' || mode === 'deny') return;
  throw new ValidationError('proxyFakeIpMode must be auto, allow, or deny');
}

function patchedProxyFakeIpMode(patch: WebSettingsPatch, current: ProxyFakeIpMode): ProxyFakeIpMode {
  if (patch.proxyFakeIpMode === undefined) return current;
  assertProxyFakeIpMode(patch.proxyFakeIpMode);
  return patch.proxyFakeIpMode;
}

function inheritedSearchUrl(env: NodeJS.ProcessEnv): string {
  return env.RAW_AGENT_WEB_SEARCH_URL?.trim() ?? '';
}

function searchUrlForWrite(
  store: WebSettingsStore,
  patch: WebSettingsPatch,
  current: WebSettings,
  env: NodeJS.ProcessEnv
): string {
  if (patch.searchUrl !== undefined) return patch.searchUrl.trim();
  if (hasPersistedWebSettings(store)) return current.searchUrl;
  return inheritedSearchUrl(env);
}

export function writeWebSettings(
  store: WebSettingsStore,
  patch: WebSettingsPatch,
  env: NodeJS.ProcessEnv = process.env
): WebSettings {
  const current = readWebSettings(store);
  const searchUrl = searchUrlForWrite(store, patch, current, env);
  assertSearchUrlTemplate(searchUrl);
  const proxyFakeIpMode = patchedProxyFakeIpMode(patch, current.proxyFakeIpMode);
  const next = normalizeWebSettings({
    ...current,
    searchUrl,
    proxyFakeIpMode,
    updatedAt: nowIso()
  });
  store.setDaemonControl(WEB_SETTINGS_KEY, next);
  return next;
}

function isReadStore(store: unknown): store is WebSettingsReadStore {
  return !!store && typeof (store as WebSettingsReadStore).getDaemonControl === 'function';
}

function isStore(store: unknown): store is WebSettingsStore {
  return (
    isReadStore(store) &&
    typeof (store as WebSettingsStore).setDaemonControl === 'function'
  );
}

export function hasPersistedWebSettings(store: WebSettingsReadStore | undefined): boolean {
  return isReadStore(store) && store.getDaemonControl?.(WEB_SETTINGS_KEY) != null;
}

/**
 * Effective search URL template.
 * Persisted Lab settings win when present (empty string disables the tool).
 * Otherwise CI/bootstrap env fallback.
 */
export function resolveWebSearchTemplate(
  store: WebSettingsReadStore | undefined,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  if (isReadStore(store) && hasPersistedWebSettings(store)) {
    const url = readWebSettings(store).searchUrl.trim();
    return url || undefined;
  }
  const fallback = env.RAW_AGENT_WEB_SEARCH_URL?.trim();
  return fallback || undefined;
}

export function resolveProxyFakeIpMode(
  store: WebSettingsReadStore | undefined,
  env: NodeJS.ProcessEnv = process.env
): ProxyFakeIpMode {
  const rawEnv = env.RAW_AGENT_WEB_FETCH_ALLOW_FAKE_IP?.trim().toLowerCase();
  if (rawEnv === '1' || rawEnv === 'true' || rawEnv === 'yes' || rawEnv === 'allow') return 'allow';
  if (rawEnv === '0' || rawEnv === 'false' || rawEnv === 'no' || rawEnv === 'deny') return 'deny';
  if (isReadStore(store) && hasPersistedWebSettings(store)) {
    return readWebSettings(store).proxyFakeIpMode;
  }
  return 'auto';
}

export const WEB_SEARCH_NOT_CONFIGURED =
  'web_search is not configured. Set a search URL template in Lab → More → Attachments & browser (must contain {query}), or RAW_AGENT_WEB_SEARCH_URL as a CI fallback.';
