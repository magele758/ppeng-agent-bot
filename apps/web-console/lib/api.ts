/** 浏览器侧：相对路径 `/api` 由 Next rewrites 代理到 daemon */

import { buildAttachmentMediaUrl } from './media-utils.ts';
import type { MediaSettings, MediaSettingsPatch, MediaSettingsResponse, MediaRuntimeFlags } from './types.ts';

/**
 * Per-process ETag cache for GET requests. The daemon emits `ETag: W/"<n>"`
 * on poll-friendly list endpoints (sessions, tasks, approvals, mailbox/all).
 * When the server responds 304 we reuse the cached payload instead of
 * triggering a re-render.
 *
 * Cache is best-effort and process-local (cleared on full reload).
 */
const etagCache = new Map<string, { etag: string; data: unknown }>();

function isCacheableGet(path: string, init?: RequestInit): boolean {
  if (init?.method && init.method.toUpperCase() !== 'GET') return false;
  return path.startsWith('/api/');
}

/**
 * A 401 `login_required` replaces the Lab with the login screen.
 * `loginRequired: false` means login is not configured (draft release uses 403
 * `human_login_required` for that case). Neither one should lock the workspace.
 */
export function loginFailureLocksLab(
  status: number,
  body: { error?: unknown; loginRequired?: unknown } | null | undefined
): boolean {
  if (status !== 401 || body?.error !== 'login_required') return false;
  return body.loginRequired !== false;
}

/** AuthGate ignores a login-required event that explicitly says login is off. */
export function loginRequiredEventLocksLab(detail: { loginRequired?: boolean } | undefined): boolean {
  return detail?.loginRequired !== false;
}

/** Timer-driven reads that have not returned yet, by address. */
const pendingPolls = new Map<string, Promise<unknown>>();

function isWrite(init: RequestInit | undefined): boolean {
  return Boolean(init?.method) && init!.method!.toUpperCase() !== 'GET';
}

/** A poll issued after a change must not join one sent before it, so writes drop the pending set at both ends. */
function sendWrite(path: string, init: RequestInit): Promise<unknown> {
  pendingPolls.clear();
  return request(path, init).finally(() => pendingPolls.clear());
}

/**
 * For reads repeated on a timer. While one is still out, the next tick for the
 * same address waits for it instead of stacking more work on the daemon; a slow
 * daemon otherwise collects several copies of the same large read at once.
 * Reads that follow an event (open, send, stream end) must use `api` so they
 * never receive an answer that was already on its way.
 */
export function pollApi(path: string): Promise<unknown> {
  const pending = pendingPolls.get(path);
  if (pending) return pending;
  const read = request(path).finally(() => {
    if (pendingPolls.get(path) === read) pendingPolls.delete(path);
  });
  pendingPolls.set(path, read);
  return read;
}

export function api(path: string, init?: RequestInit): Promise<unknown> {
  return isWrite(init) ? sendWrite(path, init!) : request(path, init);
}

async function request(path: string, init?: RequestInit): Promise<unknown> {
  const cacheable = isCacheableGet(path, init);
  const cached = cacheable ? etagCache.get(path) : undefined;
  const headers = new Headers(init?.headers ?? {});
  if (cached) headers.set('if-none-match', cached.etag);

  const res = await fetch(path, { ...init, headers });

  // 304 → reuse cached body without parsing or re-rendering caller.
  if (res.status === 304 && cached) {
    return cached.data;
  }

  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    data = { _raw: text };
  }
  if (!res.ok) {
    if (typeof window !== 'undefined' && loginFailureLocksLab(res.status, data)) {
      window.dispatchEvent(new CustomEvent('ppeng-login-required', { detail: { loginRequired: true } }));
    }
    throw new Error((data.error as string) ?? `HTTP ${res.status}`);
  }

  if (cacheable) {
    const etag = res.headers.get('etag');
    if (etag) etagCache.set(path, { etag, data });
  }
  return data;
}

const MEDIA_SETTINGS_PATH = '/api/media/settings';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function withoutEffective(body: Record<string, unknown>): Record<string, unknown> {
  const next = { ...body };
  delete next.effective;
  return next;
}

function asSettings(value: Record<string, unknown>): MediaSettingsResponse['settings'] {
  return value as unknown as MediaSettingsResponse['settings'];
}

function withKeyFlag(settings: MediaSettingsResponse['settings']): MediaSettingsResponse['settings'] {
  const sttApiKeySet = settings.sttApiKeySet === true || Boolean(settings.sttApiKey);
  return { ...settings, sttApiKeySet };
}

function readSettings(body: Record<string, unknown>): MediaSettingsResponse['settings'] {
  if (isRecord(body.settings)) return withKeyFlag(asSettings(body.settings));
  return withKeyFlag(asSettings(withoutEffective(body)));
}

function flag(value: unknown): boolean {
  return value === true;
}

function flagsFrom(body: Record<string, unknown>): MediaRuntimeFlags {
  return {
    ffmpegAvailable: flag(body.ffmpegAvailable),
    ffprobeAvailable: flag(body.ffprobeAvailable),
    sharpAvailable: flag(body.sharpAvailable),
    sttConfigured: flag(body.sttConfigured),
  };
}

function readEffective(body: Record<string, unknown>): MediaRuntimeFlags {
  if (isRecord(body.effective)) return flagsFrom(body.effective);
  return flagsFrom(body);
}

export function normalizeMediaSettingsBody(body: unknown): MediaSettingsResponse {
  const record = isRecord(body) ? body : {};
  return { settings: readSettings(record), effective: readEffective(record) };
}

function jsonPatch(body: MediaSettingsPatch): RequestInit {
  return {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

export function getMediaSettings(): Promise<MediaSettingsResponse> {
  return api(MEDIA_SETTINGS_PATH).then(normalizeMediaSettingsBody);
}

export function patchMediaSettings(patch: MediaSettingsPatch): Promise<MediaSettingsResponse> {
  return api(MEDIA_SETTINGS_PATH, jsonPatch(patch)).then(normalizeMediaSettingsBody);
}

export function sessionAttachmentUrl(sessionId: string, attachmentId: string, variant?: string): string {
  return buildAttachmentMediaUrl(sessionId, attachmentId, variant);
}

export function roomAttachmentUrl(roomId: string, attachmentId: string): string {
  return `/api/bot-rooms/${encodeURIComponent(roomId)}/attachments/${encodeURIComponent(attachmentId)}`;
}

export type { MediaSettings, MediaSettingsPatch, MediaSettingsResponse };
