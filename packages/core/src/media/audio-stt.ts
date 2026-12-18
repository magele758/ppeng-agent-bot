import { stat, readFile } from 'node:fs/promises';
import type { MediaSettings } from './settings.js';
import { newMediaDerivationRecord, type MediaDerivationCachePort } from './cache-port.js';
import type { AudioTranscriptDerivation, AudioTranscriptSegment, MediaDerivationRecord } from './types.js';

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

export function resolveAudioSttEndpoint(settings: MediaSettings, fallback?: AudioSttEndpoint): AudioSttEndpoint {
  const configured = settings.sttBaseUrl.trim();
  if (configured) return { baseUrl: configured, apiKey: settings.sttApiKey.trim() };
  const fallbackUrl = fallback?.baseUrl.trim() ?? '';
  if (fallbackUrl) return { baseUrl: fallbackUrl, apiKey: (fallback?.apiKey ?? '').trim() };
  throw new AudioSttNotConfiguredError();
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
    throw new Error(`Audio transcription failed (${response.status}): ${rawText.slice(0, 300)}`);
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
