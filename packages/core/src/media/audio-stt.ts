import { stat, readFile } from 'node:fs/promises';
import { createLogger } from '../logger.js';
import type { MediaSettings } from './settings.js';
import { newMediaDerivationRecord, type MediaDerivationCachePort } from './cache-port.js';
import type { AudioTranscriptDerivation, AudioTranscriptSegment, MediaDerivationRecord } from './types.js';

/** OpenAI Whisper's upload cap is 25 MiB. Stay under it so a transcript cannot OOM the daemon. */
export const MAX_STT_UPLOAD_BYTES = 24 * 1024 * 1024;

const log = createLogger('audio-stt');

export class AudioSttNotConfiguredError extends Error {
  constructor() {
    super('语音转写服务未配置。请在 Lab 设置页配置语音转写服务。');
    this.name = 'AudioSttNotConfiguredError';
  }
}

export interface AudioSttEndpoint {
  baseUrl: string;
  apiKey?: string;
}

export interface AudioTranscriptResult {
  derivation: AudioTranscriptDerivation;
  fromCache: boolean;
  record: MediaDerivationRecord;
}

export interface TranscribeAudioInput {
  store: MediaDerivationCachePort;
  filePath: string;
  mimeType: string;
  fileName: string;
  sha256: string;
  settings: MediaSettings;
  fallbackEndpoint?: AudioSttEndpoint;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  sessionId?: string;
}

export type SttAvailabilitySettings = Pick<MediaSettings, 'sttBaseUrl' | 'sttApiKey' | 'sttModel' | 'sttLanguage'>;

export function resolveAudioSttEndpoint(settings: MediaSettings, fallback?: AudioSttEndpoint): AudioSttEndpoint {
  const configured = settings.sttBaseUrl.trim();
  if (configured) return { baseUrl: configured, apiKey: settings.sttApiKey.trim() };
  const fallbackUrl = fallback?.baseUrl.trim() ?? '';
  if (fallbackUrl) return { baseUrl: fallbackUrl, apiKey: (fallback?.apiKey ?? '').trim() };
  throw new AudioSttNotConfiguredError();
}

function httpEndpoint(raw: string | undefined): URL | undefined {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return undefined;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  if (!url.hostname) return undefined;
  return url;
}

/**
 * True only when a parseable http(s) URL and a credential are both present.
 * A key without a URL is not configured.
 */
export function isSttConfigured(settings: SttAvailabilitySettings, fallbackEndpoint?: AudioSttEndpoint): boolean {
  const settingsKey = settings.sttApiKey.trim();
  const fallbackKey = (fallbackEndpoint?.apiKey ?? '').trim();
  const primary = httpEndpoint(settings.sttBaseUrl);
  if (primary) return Boolean(settingsKey || fallbackKey);
  const fallback = httpEndpoint(fallbackEndpoint?.baseUrl);
  if (!fallback) return false;
  return Boolean(fallbackKey || settingsKey);
}

/** Cache discriminator: configured flag, host, model, and language. Omits secrets. */
export function sttCacheFingerprint(settings: SttAvailabilitySettings, fallbackEndpoint?: AudioSttEndpoint): string {
  if (!isSttConfigured(settings, fallbackEndpoint)) return 'stt=0';
  const base = httpEndpoint(settings.sttBaseUrl) ? settings.sttBaseUrl.trim() : (fallbackEndpoint?.baseUrl.trim() ?? '');
  let host = 'custom';
  try {
    host = new URL(base).host || 'custom';
  } catch {
    host = 'custom';
  }
  const model = settings.sttModel.trim() || 'whisper-1';
  const lang = settings.sttLanguage.trim() || 'auto';
  return `stt=1:${host}:${model}:${lang}`;
}

export function audioTranscriptionUrl(baseUrl: string): string {
  return `${baseUrl.trim().replace(/\/+$/, '')}/audio/transcriptions`;
}

export function audioSttVariantKey(settings: Pick<MediaSettings, 'sttModel' | 'sttLanguage'>, baseUrl: string): string {
  let host = 'custom';
  try {
    host = new URL(baseUrl).host || 'custom';
  } catch {
    host = 'custom';
  }
  const model = settings.sttModel.trim() || 'whisper-1';
  const lang = settings.sttLanguage.trim() || 'auto';
  return `stt:${host}:${model}:${lang}`;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error
    ? signal.reason
    : Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
}

function redactForLog(text: string, secrets: string[]): string {
  let out = text.slice(0, 500);
  for (const secret of secrets) {
    if (secret && secret.length >= 6) out = out.split(secret).join('[REDACTED]');
  }
  return out
    .replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, 'Bearer [REDACTED]')
    .replace(/([?&](?:key|api_key)=)[^&\s]+/gi, '$1[REDACTED]');
}

function mapSegments(raw: unknown): AudioTranscriptSegment[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const segments: AudioTranscriptSegment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const start = Number(row.startSec ?? row.start);
    const end = Number(row.endSec ?? row.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    segments.push({ startSec: start, endSec: end, text: typeof row.text === 'string' ? row.text : '' });
  }
  return segments;
}

function durationMsOf(body: Record<string, unknown>): number | undefined {
  if (typeof body.durationMs === 'number' && Number.isFinite(body.durationMs)) return Math.round(body.durationMs);
  if (typeof body.duration_ms === 'number' && Number.isFinite(body.duration_ms)) return Math.round(body.duration_ms);
  if (typeof body.duration === 'number' && Number.isFinite(body.duration)) return Math.round(body.duration * 1000);
  return undefined;
}

function readCachedTranscript(record: MediaDerivationRecord): AudioTranscriptDerivation | undefined {
  try {
    const parsed = JSON.parse(record.payloadJson) as AudioTranscriptDerivation;
    if (!parsed || typeof parsed.text !== 'string') return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

export async function transcribeAudioFile(input: TranscribeAudioInput): Promise<AudioTranscriptResult> {
  throwIfAborted(input.signal);
  const baseUrl = input.settings.sttBaseUrl.trim() || input.fallbackEndpoint?.baseUrl.trim() || '';
  if (baseUrl) {
    const variantKey = audioSttVariantKey(input.settings, baseUrl);
    const cached = input.store.getMediaDerivation(input.sha256, 'audio_stt', variantKey);
    const cachedTranscript = cached ? readCachedTranscript(cached) : undefined;
    if (cached && cachedTranscript) return { derivation: cachedTranscript, fromCache: true, record: cached };
  }
  const endpoint = resolveAudioSttEndpoint(input.settings, input.fallbackEndpoint);
  const variantForEndpoint = audioSttVariantKey(input.settings, endpoint.baseUrl);
  throwIfAborted(input.signal);
  const fileStat = await stat(input.filePath);
  if (fileStat.size > MAX_STT_UPLOAD_BYTES) {
    throw new Error(
      `Audio file is ${fileStat.size} bytes and exceeds the ${MAX_STT_UPLOAD_BYTES}-byte transcription upload limit`
    );
  }
  const bytes = await readFile(input.filePath);
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: input.mimeType }), input.fileName);
  form.append('model', input.settings.sttModel.trim() || 'whisper-1');
  form.append('response_format', 'verbose_json');
  const language = input.settings.sttLanguage.trim();
  if (language) form.append('language', language);

  const headers: Record<string, string> = {};
  if (endpoint.apiKey) headers.Authorization = `Bearer ${endpoint.apiKey}`;
  const fetchImpl = input.fetchImpl ?? fetch;
  const response = await fetchImpl(audioTranscriptionUrl(endpoint.baseUrl), {
    method: 'POST',
    headers,
    body: form,
    signal: input.signal
  });
  const rawText = await response.text();
  if (!response.ok) {
    log.debug('audio transcription upstream error', {
      status: response.status,
      body: redactForLog(rawText, [endpoint.apiKey ?? ''])
    });
    throw new Error(`Audio transcription failed (HTTP ${response.status})`);
  }
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(rawText) as Record<string, unknown>;
  } catch {
    throw new Error('Audio transcription response was not JSON');
  }
  if (typeof body.text !== 'string') throw new Error('Audio transcription response did not include text');

  let host = 'custom';
  try {
    host = new URL(endpoint.baseUrl).host || 'custom';
  } catch {
    host = 'custom';
  }
  const derivation: AudioTranscriptDerivation = {
    text: body.text,
    segments: mapSegments(body.segments),
    durationMs: durationMsOf(body),
    language: typeof body.language === 'string' ? body.language : language || undefined,
    model: input.settings.sttModel.trim() || 'whisper-1',
    provider: host
  };
  const payloadJson = JSON.stringify(derivation);
  const record = input.store.upsertMediaDerivation(
    newMediaDerivationRecord({
      sessionId: input.sessionId,
      sha256: input.sha256,
      kind: 'audio_stt',
      variantKey: variantForEndpoint,
      payloadJson,
      sizeBytes: fileStat.size,
      expiresAt: undefined
    })
  );
  return { derivation, fromCache: false, record };
}
