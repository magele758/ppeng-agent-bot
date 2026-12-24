/**
 * Pure client-side EAKB settings model for the Lab settings card.
 * Mirrors packages/core/src/eakb/settings.ts validation without importing core.
 */

import type {
  EakbConnectionInfo,
  EakbHealthStatus,
  EakbMeta,
  EakbSettings,
  EakbSettingsPatch,
  EakbWritableAuthorityTier,
} from './stage-a-bridge-types.ts';

export type {
  EakbConnectionInfo,
  EakbHealthStatus,
  EakbMeta,
  EakbSettings,
  EakbSettingsPatch,
  EakbWritableAuthorityTier,
};

export const EAKB_SETTINGS_PATH = '/api/eakb/settings';
export const EAKB_HEALTH_PATH = '/api/eakb/health';
export const DEFAULT_EAKB_TIMEOUT_MS = 3000;
export const DEFAULT_EAKB_AUTO_DISTILL_ON_RESOLVE = true;
export const MIN_EAKB_TIMEOUT_MS = 200;
export const MAX_EAKB_TIMEOUT_MS = 15000;
export const EAKB_TIMEOUT_CHOICES = [500, 1000, 1500, 3000, 5000, 8000, 15000] as const;
export const EAKB_WRITABLE_TIERS: readonly EakbWritableAuthorityTier[] = [
  'l1_verified_agent',
  'l2_agent_draft',
];

export const DEFAULT_EAKB_SETTINGS: EakbSettings = {
  enabled: true,
  defaultCorpusId: '',
  timeoutMs: DEFAULT_EAKB_TIMEOUT_MS,
  defaultAuthorityTier: 'l1_verified_agent',
};

export type EakbDraft = {
  enabled: boolean;
  baseUrl: string;
  defaultCorpusId: string;
  defaultAuthorityTier: EakbWritableAuthorityTier;
  timeoutMs: string;
  autoDistillOnResolve: boolean;
};

export const EMPTY_EAKB_DRAFT: EakbDraft = {
  enabled: true,
  baseUrl: '',
  defaultCorpusId: '',
  defaultAuthorityTier: 'l1_verified_agent',
  timeoutMs: '3000',
  autoDistillOnResolve: true,
};

export type EakbDraftErrors = Partial<Record<keyof EakbDraft, string>>;
export type EakbConnectionState = 'unknown' | 'notConfigured' | 'configured' | 'configuredWithHost';
export type EakbHealthState = 'notConfigured' | 'reachable' | 'unreachable';
export type EakbSavePlan = { ok: true; patch: EakbSettingsPatch } | { ok: false; errors: EakbDraftErrors };

export type EakbDraftMessages = {
  invalidBaseUrl: string;
  invalidTimeout?: string;
};

const FORBIDDEN_CTRL_RE = /[\u0000-\u001f\u007f]/;
const SECRET_KEY_RE = /api[_-]?key|token|authorization|secret/i;
const LEAKED_KEY_RE = /(?:EAKB_API_KEY|RAW_AGENT_EAKB_API_KEY)\s*=\s*\S+/i;
const SECRET_WALK_DEPTH = 8;
const TIMEOUT_FALLBACK_MESSAGE = 'timeoutMs out of range';

type TimeoutOption = { value: string; label: string };
type TierOption = { value: EakbWritableAuthorityTier; label: string };

function hasForbiddenCtrl(raw: string): boolean {
  return FORBIDDEN_CTRL_RE.test(raw);
}

function trimmedOrNull(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed;
}

function rawEakbUrlText(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (hasForbiddenCtrl(raw)) return null;
  return trimmedOrNull(raw);
}

function parseUrlOrNull(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function isHttpProtocol(protocol: string): boolean {
  if (protocol === 'http:') return true;
  return protocol === 'https:';
}

function hasUserinfo(parsed: URL): boolean {
  if (parsed.username) return true;
  return Boolean(parsed.password);
}

function hasQueryOrHash(parsed: URL): boolean {
  if (parsed.search) return true;
  return Boolean(parsed.hash);
}

function isRejectedEakbUrl(parsed: URL): boolean {
  if (!isHttpProtocol(parsed.protocol)) return true;
  if (hasUserinfo(parsed)) return true;
  if (hasQueryOrHash(parsed)) return true;
  return !parsed.hostname;
}

function stripTrailingSlashes(pathname: string): string {
  return pathname.replace(/\/+$/, '');
}

function formatEakbBaseUrl(parsed: URL): string {
  return `${parsed.origin}${stripTrailingSlashes(parsed.pathname)}`;
}

/** Accepts http/https URLs with no userinfo, query, hash, or control chars. */
export function parseValidatedEakbBaseUrl(raw: unknown): string | null {
  const trimmed = rawEakbUrlText(raw);
  if (!trimmed) return null;
  const parsed = parseUrlOrNull(trimmed);
  if (!parsed) return null;
  if (isRejectedEakbUrl(parsed)) return null;
  return formatEakbBaseUrl(parsed);
}

function numericTimeout(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string') return NaN;
  const trimmed = value.trim();
  if (!trimmed) return NaN;
  return Number(trimmed);
}

function clampRange(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.floor(value)));
}

export function clampEakbTimeoutMs(value: unknown, fallback = DEFAULT_EAKB_TIMEOUT_MS): number {
  const numeric = numericTimeout(value);
  if (!Number.isFinite(numeric)) return fallback;
  return clampRange(numeric, MIN_EAKB_TIMEOUT_MS, MAX_EAKB_TIMEOUT_MS);
}

export function isEakbWritableTier(value: unknown): value is EakbWritableAuthorityTier {
  if (typeof value !== 'string') return false;
  return (EAKB_WRITABLE_TIERS as readonly string[]).includes(value);
}

function settingsOrEmpty(settings?: Partial<EakbSettings> | null): Partial<EakbSettings> {
  if (settings) return settings;
  return {};
}

function draftEnabled(settings: Partial<EakbSettings>): boolean {
  if (typeof settings.enabled === 'boolean') return settings.enabled;
  return DEFAULT_EAKB_SETTINGS.enabled;
}

function draftAutoDistillOnResolve(settings: Partial<EakbSettings>): boolean {
  if (typeof settings.autoDistillOnResolve === 'boolean') return settings.autoDistillOnResolve;
  return DEFAULT_EAKB_AUTO_DISTILL_ON_RESOLVE;
}

function draftBaseUrl(settings: Partial<EakbSettings>): string {
  if (typeof settings.baseUrl === 'string') return settings.baseUrl;
  return '';
}

function draftCorpusId(settings: Partial<EakbSettings>): string {
  if (typeof settings.defaultCorpusId === 'string') return settings.defaultCorpusId;
  return DEFAULT_EAKB_SETTINGS.defaultCorpusId;
}

function draftTier(settings: Partial<EakbSettings>): EakbWritableAuthorityTier {
  if (isEakbWritableTier(settings.defaultAuthorityTier)) return settings.defaultAuthorityTier;
  return DEFAULT_EAKB_SETTINGS.defaultAuthorityTier;
}

function draftTimeoutMs(settings: Partial<EakbSettings>): string {
  if (settings.timeoutMs === undefined) return String(DEFAULT_EAKB_TIMEOUT_MS);
  return String(clampEakbTimeoutMs(settings.timeoutMs));
}

export function eakbSettingsToDraft(settings?: Partial<EakbSettings> | null): EakbDraft {
  const source = settingsOrEmpty(settings);
  return {
    enabled: draftEnabled(source),
    baseUrl: draftBaseUrl(source),
    defaultCorpusId: draftCorpusId(source),
    defaultAuthorityTier: draftTier(source),
    timeoutMs: draftTimeoutMs(source),
    autoDistillOnResolve: draftAutoDistillOnResolve(source),
  };
}

function numberOptions(choices: readonly number[], current: number): TimeoutOption[] {
  const values = new Set<number>([...choices, current]);
  return [...values].sort((a, b) => a - b).map((value) => ({ value: String(value), label: String(value) }));
}

export function eakbTimeoutOptions(current: number): Array<{ value: string; label: string }> {
  return numberOptions(EAKB_TIMEOUT_CHOICES, current);
}

export function eakbTierOptions(
  labelFor: (tier: EakbWritableAuthorityTier) => string,
): TierOption[] {
  return EAKB_WRITABLE_TIERS.map((tier) => ({ value: tier, label: labelFor(tier) }));
}

function parseDraftTimeout(raw: string): number | null {
  const text = raw.trim();
  if (!/^-?\d+$/.test(text)) return null;
  const value = Number(text);
  if (!Number.isInteger(value)) return null;
  return value;
}

function timeoutInRange(value: number): boolean {
  if (value < MIN_EAKB_TIMEOUT_MS) return false;
  return value <= MAX_EAKB_TIMEOUT_MS;
}

function isValidDraftTimeout(raw: string): boolean {
  const value = parseDraftTimeout(raw);
  if (value === null) return false;
  return timeoutInRange(value);
}

function timeoutErrorMessage(messages: EakbDraftMessages): string {
  if (messages.invalidTimeout) return messages.invalidTimeout;
  return TIMEOUT_FALLBACK_MESSAGE;
}

function baseUrlDraftError(baseUrl: string, invalidBaseUrl: string): string | undefined {
  if (!baseUrl.trim()) return undefined;
  if (parseValidatedEakbBaseUrl(baseUrl)) return undefined;
  return invalidBaseUrl;
}

function timeoutDraftError(timeoutMs: string, messages: EakbDraftMessages): string | undefined {
  if (isValidDraftTimeout(timeoutMs)) return undefined;
  return timeoutErrorMessage(messages);
}

export function validateEakbDraft(draft: EakbDraft, messages: EakbDraftMessages): EakbDraftErrors {
  const errors: EakbDraftErrors = {};
  const baseUrlError = baseUrlDraftError(draft.baseUrl, messages.invalidBaseUrl);
  if (baseUrlError) errors.baseUrl = baseUrlError;
  const timeoutError = timeoutDraftError(draft.timeoutMs, messages);
  if (timeoutError) errors.timeoutMs = timeoutError;
  return errors;
}

function normalizedDraftBaseUrl(baseUrl: string): string | null {
  if (!baseUrl.trim()) return null;
  return parseValidatedEakbBaseUrl(baseUrl);
}

function patchEnabled(draft: EakbDraft, saved: EakbDraft, patch: EakbSettingsPatch): void {
  if (draft.enabled === saved.enabled) return;
  patch.enabled = draft.enabled;
}

function patchAutoDistillOnResolve(draft: EakbDraft, saved: EakbDraft, patch: EakbSettingsPatch): void {
  if (draft.autoDistillOnResolve === saved.autoDistillOnResolve) return;
  patch.autoDistillOnResolve = draft.autoDistillOnResolve;
}

function patchCorpus(draft: EakbDraft, saved: EakbDraft, patch: EakbSettingsPatch): void {
  const next = draft.defaultCorpusId.trim();
  if (next === saved.defaultCorpusId.trim()) return;
  patch.defaultCorpusId = next;
}

function patchTier(draft: EakbDraft, saved: EakbDraft, patch: EakbSettingsPatch): void {
  if (draft.defaultAuthorityTier === saved.defaultAuthorityTier) return;
  patch.defaultAuthorityTier = draft.defaultAuthorityTier;
}

function parsedDraftTimeout(raw: string): number {
  return Number(raw.trim());
}

function patchTimeout(draft: EakbDraft, saved: EakbDraft, patch: EakbSettingsPatch): void {
  const next = parsedDraftTimeout(draft.timeoutMs);
  if (next === parsedDraftTimeout(saved.timeoutMs)) return;
  patch.timeoutMs = next;
}

function patchBaseUrl(draft: EakbDraft, saved: EakbDraft, patch: EakbSettingsPatch): void {
  const next = normalizedDraftBaseUrl(draft.baseUrl);
  if (next === normalizedDraftBaseUrl(saved.baseUrl)) return;
  patch.baseUrl = next;
}

export function buildEakbSettingsPatch(draft: EakbDraft, saved: EakbDraft): EakbSettingsPatch {
  const patch: EakbSettingsPatch = {};
  patchEnabled(draft, saved, patch);
  patchAutoDistillOnResolve(draft, saved, patch);
  patchCorpus(draft, saved, patch);
  patchTier(draft, saved, patch);
  patchTimeout(draft, saved, patch);
  patchBaseUrl(draft, saved, patch);
  return patch;
}

function hasDraftErrors(errors: EakbDraftErrors): boolean {
  return Object.keys(errors).length > 0;
}

export function prepareEakbSave(
  draft: EakbDraft,
  saved: EakbDraft,
  messages: EakbDraftMessages,
): EakbSavePlan {
  const errors = validateEakbDraft(draft, messages);
  if (hasDraftErrors(errors)) return { ok: false, errors };
  return { ok: true, patch: buildEakbSettingsPatch(draft, saved) };
}

export function eakbConnectionOf(meta: EakbMeta | null | undefined): EakbConnectionInfo | null {
  if (!meta) return null;
  if (!meta.connection) return null;
  return meta.connection;
}

export function eakbConnectionFromHealth(health: EakbHealthStatus): EakbConnectionInfo {
  return { configured: health.configured, endpointHost: health.endpointHost };
}

export function eakbConnectionState(connection: EakbConnectionInfo | null): EakbConnectionState {
  if (!connection) return 'unknown';
  if (!connection.configured) return 'notConfigured';
  return connection.endpointHost ? 'configuredWithHost' : 'configured';
}

export function eakbHealthState(health: EakbHealthStatus): EakbHealthState {
  if (!health.configured) return 'notConfigured';
  return health.reachable ? 'reachable' : 'unreachable';
}

function dashIfEmpty(value: string | null | undefined): string {
  if (value) return value;
  return '-';
}

function latencyText(latencyMs: number | null): string {
  if (latencyMs === null) return '-';
  return String(latencyMs);
}

export function eakbHealthVars(health: EakbHealthStatus): Record<string, string> {
  return {
    latency: latencyText(health.latencyMs),
    status: dashIfEmpty(health.status),
    error: dashIfEmpty(health.error),
    host: dashIfEmpty(health.endpointHost),
  };
}

function isSecretKey(key: string): boolean {
  return SECRET_KEY_RE.test(key);
}

function isNonEmptySecretValue(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return value.length > 0;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null) return false;
  if (typeof value !== 'object') return false;
  return !Array.isArray(value);
}

function entryIsSecret(key: string, value: unknown): boolean {
  if (!isSecretKey(key)) return false;
  return isNonEmptySecretValue(value);
}

function payloadContainsSecretAt(value: unknown, depth: number): boolean {
  if (depth > SECRET_WALK_DEPTH) return false;
  if (Array.isArray(value)) return arrayContainsSecret(value, depth);
  if (!isPlainRecord(value)) return false;
  return recordContainsSecret(value, depth);
}

function arrayContainsSecret(items: unknown[], depth: number): boolean {
  for (const item of items) {
    if (payloadContainsSecretAt(item, depth + 1)) return true;
  }
  return false;
}

function recordContainsSecret(record: Record<string, unknown>, depth: number): boolean {
  for (const [key, value] of Object.entries(record)) {
    if (entryIsSecret(key, value)) return true;
    if (payloadContainsSecretAt(value, depth + 1)) return true;
  }
  return false;
}

export function eakbPayloadContainsSecret(value: unknown): boolean {
  return payloadContainsSecretAt(value, 0);
}

function textHasProvidedSecret(text: string, secrets: readonly string[]): boolean {
  for (const secret of secrets) {
    if (!secret) continue;
    if (text.includes(secret)) return true;
  }
  return false;
}

function textHasLeakedMarker(text: string): boolean {
  return LEAKED_KEY_RE.test(text);
}

export function eakbTextContainsSecret(text: string, secrets?: readonly string[]): boolean {
  if (textHasLeakedMarker(text)) return true;
  if (!secrets) return false;
  return textHasProvidedSecret(text, secrets);
}
