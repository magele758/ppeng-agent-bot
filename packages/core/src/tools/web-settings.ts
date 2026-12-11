/**
 * Web search URL template — Lab KV first, RAW_AGENT_WEB_SEARCH_URL as CI/bootstrap fallback.
 * A Fake-IP-only save before Lab has stored a template keeps that fallback instead of clearing it.
 * Empty persisted template hides web_search. The Fake-IP env override is independent of search.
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
  return normalizeWebSettings(readSavedWebSettings(store));
}

function readSavedWebSettings(store?: WebSettingsReadStore): Partial<WebSettings> | undefined {
  return store?.getDaemonControl?.(WEB_SETTINGS_KEY) as Partial<WebSettings> | undefined;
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

function savedSearchUrl(saved: Partial<WebSettings> | undefined): string | undefined {
  if (typeof saved?.searchUrl === 'string') return saved.searchUrl.trim();
  return undefined;
}

export function writeWebSettings(
  store: WebSettingsStore,
  patch: WebSettingsPatch,
  env: NodeJS.ProcessEnv = process.env
): WebSettings {
  const saved = readSavedWebSettings(store);
  const current = normalizeWebSettings(saved);
  const searchUrl = patch.searchUrl?.trim() ?? savedSearchUrl(saved) ?? inheritedSearchUrl(env);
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

export function hasPersistedWebSettings(store: WebSettingsReadStore | undefined): boolean {
  return readSavedWebSettings(store) != null;
}

/**
 * Effective search URL template.
 * A saved template wins (empty string disables the tool). Legacy Fake-IP-only
 * records continue to inherit the bootstrap search URL.
 */
export function resolveWebSearchTemplate(
  store: WebSettingsReadStore | undefined,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const url = savedSearchUrl(readSavedWebSettings(store)) ?? inheritedSearchUrl(env);
  return url || undefined;
}

export function resolveProxyFakeIpMode(
  store: WebSettingsReadStore | undefined,
  env: NodeJS.ProcessEnv = process.env
): ProxyFakeIpMode {
  const rawEnv = env.RAW_AGENT_WEB_FETCH_ALLOW_FAKE_IP?.trim().toLowerCase();
  if (rawEnv === '1' || rawEnv === 'true' || rawEnv === 'yes' || rawEnv === 'allow') return 'allow';
  if (rawEnv === '0' || rawEnv === 'false' || rawEnv === 'no' || rawEnv === 'deny') return 'deny';
  return normalizeWebSettings(readSavedWebSettings(store)).proxyFakeIpMode;
}

export const WEB_SEARCH_NOT_CONFIGURED =
  'web_search is not configured. Set a search URL template in Lab → More → Attachments & browser (must contain {query}), or RAW_AGENT_WEB_SEARCH_URL as a CI fallback.';
