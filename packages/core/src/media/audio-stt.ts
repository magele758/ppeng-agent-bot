import { createHash } from 'node:crypto';
import { stat, readFile } from 'node:fs/promises';
import { createLogger } from '../logger.js';
import { readModelCatalog, type ModelProvidersStore } from '../model/provider-catalog.js';
import type { MediaSettings } from './settings.js';
import { newMediaDerivationRecord, type MediaDerivationCachePort } from './cache-port.js';
import type { AudioTranscriptDerivation, AudioTranscriptSegment, MediaDerivationRecord } from './types.js';

/** OpenAI Whisper's upload cap is 25 MiB. Stay under it so a transcript cannot OOM the daemon. */
export const MAX_STT_UPLOAD_BYTES = 24 * 1024 * 1024;
/** Cap the STT JSON body. Counted in bytes, not JavaScript characters. */
export const MAX_STT_RESPONSE_BYTES = 2 * 1024 * 1024;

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
  // WHATWG fetch() rejects URLs with embedded credentials; never treat them as ready.
  if (url.username || url.password) return undefined;
  return url;
}

/**
 * One rule for both resolution and availability.
 * A non-empty custom URL never borrows the fallback credential or the fallback URL.
 * Returns the trimmed original base URL, not a rewritten origin.
 */
function resolveConfiguredSttEndpoint(
  settings: SttAvailabilitySettings,
  fallback?: AudioSttEndpoint
): AudioSttEndpoint | undefined {
  const customUrl = settings.sttBaseUrl.trim();
  if (customUrl) return customSttEndpoint(customUrl, settings.sttApiKey);
  return fallbackSttEndpoint(fallback, settings.sttApiKey);
}

function validApiKey(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  // Reject CR/LF, C0/C1 controls, tabs, and non-ASCII characters BEFORE trimming.
  if (/[\u0000-\u001f\u007f-\u009f]|[^\u0020-\u007e]/.test(raw)) return undefined;
  const trimmed = raw.replace(/^ +| +$/g, '');
  // Require strictly visible printable ASCII (no embedded spaces or quotes that break header redaction).
  if (!/^[\u0021-\u007e]+$/.test(trimmed)) return undefined;
  return trimmed;
}

function customSttEndpoint(baseUrl: string, settingsKey: string): AudioSttEndpoint | undefined {
  const apiKey = validApiKey(settingsKey);
  if (!httpEndpoint(baseUrl) || !apiKey) return undefined;
  return { baseUrl, apiKey };
}

function fallbackSttEndpoint(fallback: AudioSttEndpoint | undefined, settingsKey: string): AudioSttEndpoint | undefined {
  const baseUrl = (fallback?.baseUrl ?? '').trim();
  if (!httpEndpoint(baseUrl)) return undefined;
  const apiKey = validApiKey(fallback?.apiKey) ?? validApiKey(settingsKey);
  if (!apiKey) return undefined;
  return { baseUrl, apiKey };
}

export function resolveAudioSttEndpoint(settings: MediaSettings, fallback?: AudioSttEndpoint): AudioSttEndpoint {
  const endpoint = resolveConfiguredSttEndpoint(settings, fallback);
  if (!endpoint) throw new AudioSttNotConfiguredError();
  return endpoint;
}

/** True iff `resolveConfiguredSttEndpoint` would return an endpoint. */
export function isSttConfigured(settings: SttAvailabilitySettings, fallbackEndpoint?: AudioSttEndpoint): boolean {
  return resolveConfiguredSttEndpoint(settings, fallbackEndpoint) !== undefined;
}

/**
 * Default catalog provider only. No env lookup and no scan of other providers.
 */
export function resolveDefaultSttFallbackEndpoint(store: ModelProvidersStore): AudioSttEndpoint | undefined {
  const catalog = readModelCatalog(store);
  const providerId = catalog.defaultRef?.providerId;
  if (!providerId) return undefined;
  const provider = catalog.providers.find((item) => item.id === providerId);
  if (!provider || provider.kind !== 'openai-compatible') return undefined;
  if (!httpEndpoint(provider.baseUrl)) return undefined;
  const apiKey = validApiKey(provider.apiKey);
  if (!apiKey) return undefined;
  return { baseUrl: provider.baseUrl.trim(), apiKey };
}

function sttModelId(settings: Pick<MediaSettings, 'sttModel'>): string {
  return settings.sttModel.trim() || 'whisper-1';
}

function sttLanguageId(settings: Pick<MediaSettings, 'sttLanguage'>): string {
  return settings.sttLanguage.trim() || 'auto';
}

/** Origin plus path, plus a hashed query discriminator when search params are present. */
function sttEndpointCachePart(baseUrl: string): string {
  const url = httpEndpoint(baseUrl);
  if (!url) return 'invalid';
  const base = `${url.origin}${url.pathname}`;
  if (!url.search) return base;
  const qHash = createHash('sha256').update(url.search).digest('hex').slice(0, 12);
  return `${base}?q=${qHash}`;
}

function sttOriginPath(baseUrl: string): string {
  const url = httpEndpoint(baseUrl);
  if (!url) return 'invalid';
  return `${url.origin}${url.pathname}`;
}

function sttKeyHash(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (!trimmed) return '0';
  return createHash('sha256').update(trimmed).digest('hex').slice(0, 12);
}

/** `stt=1:${endpointPart}:${model}:${lang}:${keyHash}`, or `stt=0` when not configured. */
export function sttCacheFingerprint(settings: SttAvailabilitySettings, fallbackEndpoint?: AudioSttEndpoint): string {
  const endpoint = resolveConfiguredSttEndpoint(settings, fallbackEndpoint);
  if (!endpoint) return 'stt=0';
  const endpointPart = sttEndpointCachePart(endpoint.baseUrl);
  const keyHash = sttKeyHash(endpoint.apiKey ?? '');
  return `stt=1:${endpointPart}:${sttModelId(settings)}:${sttLanguageId(settings)}:${keyHash}`;
}

export function audioTranscriptionUrl(baseUrl: string): string {
  const url = httpEndpoint(baseUrl);
  if (url) {
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/audio/transcriptions`;
    url.hash = '';
    return url.toString();
  }
  return `${baseUrl.trim().replace(/\/+$/, '')}/audio/transcriptions`;
}

export function audioSttVariantKey(
  settings: Pick<MediaSettings, 'sttModel' | 'sttLanguage' | 'sttApiKey'>,
  baseUrl: string,
  apiKey?: string
): string {
  const keyMaterial = (apiKey ?? settings.sttApiKey).trim();
  return `stt:${sttEndpointCachePart(baseUrl)}:${sttModelId(settings)}:${sttLanguageId(settings)}:${sttKeyHash(keyMaterial)}`;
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

function discardResponseBody(response: Response): void {
  // Fire-and-forget so a hung response.body.cancel() cannot stall error or abort return.
  void response.body?.cancel?.().catch(() => undefined);
}

function assertSttResponseSize(byteLength: number): void {
  if (byteLength > MAX_STT_RESPONSE_BYTES) {
    throw new Error(`Audio transcription response exceeds ${MAX_STT_RESPONSE_BYTES} bytes`);
  }
}

async function readSttTextFallback(response: Response, signal?: AbortSignal): Promise<string> {
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    throwIfAborted(signal);
    throw error;
  }
  throwIfAborted(signal);
  assertSttResponseSize(Buffer.byteLength(text));
  return text;
}

function abortWatcher(signal: AbortSignal): { promise: Promise<never>; dispose: () => void } {
  let dispose = () => {};
  const promise = new Promise<never>((_resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    dispose = () => signal.removeEventListener('abort', onAbort);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  void promise.catch(() => undefined);
  return { promise, dispose };
}

async function readSttChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal?: AbortSignal
): Promise<ReadableStreamReadResult<Uint8Array>> {
  throwIfAborted(signal);
  const pending = reader.read();
  void pending.catch(() => undefined);
  if (!signal) return pending;
  const aborted = abortWatcher(signal);
  try {
    const chunk = await Promise.race([pending, aborted.promise]);
    throwIfAborted(signal);
    return chunk;
  } catch (error) {
    throwIfAborted(signal);
    throw error;
  } finally {
    aborted.dispose();
  }
}

function takeSttChunk(chunks: Uint8Array[], total: number, value: Uint8Array): number {
  if (value.byteLength === 0) return total;
  const next = total + value.byteLength;
  assertSttResponseSize(next);
  chunks.push(value);
  return next;
}

function decodeSttBytes(chunks: Uint8Array[], total: number): string {
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function cancelSttReader(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  // Fire-and-forget so a stalled stream cancel cannot block timeout or abort return.
  void reader.cancel().catch(() => undefined);
}

async function readSttStream(body: ReadableStream<Uint8Array>, signal?: AbortSignal): Promise<string> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await readSttChunk(reader, signal);
      if (next.done) return decodeSttBytes(chunks, total);
      if (next.value) total = takeSttChunk(chunks, total, next.value);
    }
  } catch (error) {
    cancelSttReader(reader);
    throw error;
  }
}

async function readCappedSttResponse(response: Response, signal?: AbortSignal): Promise<string> {
  throwIfAborted(signal);
  if (!response.body) return readSttTextFallback(response, signal);
  return readSttStream(response.body, signal);
}

function redactSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  const unique = new Set<string>();
  for (const raw of secrets) {
    if (!raw) continue;
    unique.add(raw);
    const trimmed = raw.trim();
    if (trimmed) unique.add(trimmed);
  }
  const ranges: Array<[number, number]> = [];
  for (const secret of unique) {
    let at = text.indexOf(secret);
    while (at !== -1) {
      ranges.push([at, at + secret.length]);
      at = text.indexOf(secret, at + 1);
    }
  }
  if (ranges.length === 0) return text;
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: Array<[number, number]> = [ranges[0]!];
  for (let i = 1; i < ranges.length; i += 1) {
    const [start, end] = ranges[i]!;
    const last = merged[merged.length - 1]!;
    if (start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  let out = '';
  let cursor = 0;
  for (const [start, end] of merged) {
    out += text.slice(cursor, start) + '[redacted]';
    cursor = end;
  }
  return out + text.slice(cursor);
}

async function postTranscription(input: TranscribeAudioInput, endpoint: AudioSttEndpoint): Promise<Response> {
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
  try {
    return await fetchImpl(audioTranscriptionUrl(endpoint.baseUrl), {
      method: 'POST',
      headers,
      body: form,
      signal: input.signal
    });
  } catch (error) {
    throwIfAborted(input.signal);
    const reason = error instanceof Error ? error.message : String(error);
    const safeReason = redactSecrets(reason, [endpoint.apiKey, input.settings.sttApiKey, input.fallbackEndpoint?.apiKey])
      .replace(/Bearer\s+[^\r\n]+/gi, 'Bearer [redacted]')
      .replace(/https?:\/\/[^\s"'<>]+/gi, (match) => sttOriginPath(match))
      .replace(/https?:[^\s"'<>@]*@[^\s"'<>]+/gi, '[redacted-url]');
    throw new Error(`Audio transcription request failed: ${safeReason}`);
  }
}

function transcriptFromJson(rawText: string, settings: MediaSettings, endpoint: AudioSttEndpoint, language: string): AudioTranscriptDerivation {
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
  return {
    text: body.text,
    segments: mapSegments(body.segments),
    durationMs: durationMsOf(body),
    language: typeof body.language === 'string' ? body.language : language || undefined,
    model: settings.sttModel.trim() || 'whisper-1',
    provider: host
  };
}

export async function transcribeAudioFile(input: TranscribeAudioInput): Promise<AudioTranscriptResult> {
  throwIfAborted(input.signal);
  const endpoint = resolveAudioSttEndpoint(input.settings, input.fallbackEndpoint);
  const variantKey = audioSttVariantKey(input.settings, endpoint.baseUrl, endpoint.apiKey);
  const cached = input.store.getMediaDerivation(input.sha256, 'audio_stt', variantKey);
  const cachedTranscript = cached ? readCachedTranscript(cached) : undefined;
  if (cached && cachedTranscript) return { derivation: cachedTranscript, fromCache: true, record: cached };

  throwIfAborted(input.signal);
  const fileStat = await stat(input.filePath);
  if (fileStat.size > MAX_STT_UPLOAD_BYTES) {
    throw new Error(
      `Audio file is ${fileStat.size} bytes and exceeds the ${MAX_STT_UPLOAD_BYTES}-byte transcription upload limit`
    );
  }
  throwIfAborted(input.signal);
  const response = await postTranscription(input, endpoint);
  if (input.signal?.aborted) {
    discardResponseBody(response);
    throwIfAborted(input.signal);
  }
  if (!response.ok) {
    discardResponseBody(response);
    log.debug('audio transcription upstream error', { status: response.status });
    throw new Error(`Audio transcription failed (HTTP ${response.status})`);
  }
  const rawText = await readCappedSttResponse(response, input.signal);
  const language = input.settings.sttLanguage.trim();
  const derivation = transcriptFromJson(rawText, input.settings, endpoint, language);
  const payloadJson = JSON.stringify(derivation);
  const record = input.store.upsertMediaDerivation(
    newMediaDerivationRecord({
      sessionId: input.sessionId,
      sha256: input.sha256,
      kind: 'audio_stt',
      variantKey,
      payloadJson,
      sizeBytes: fileStat.size,
      expiresAt: undefined
    })
  );
  return { derivation, fromCache: false, record };
}
