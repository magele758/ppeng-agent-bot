import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { newMediaDerivationRecord, type MediaDerivationCachePort } from './cache-port.js';
import type { GeminiFileDerivation, MediaDerivationRecord } from './types.js';

export const GEMINI_FILE_TTL_MS = 48 * 60 * 60 * 1000;
export const GEMINI_EXPIRY_SKEW_MS = 5 * 60 * 1000;

const DEFAULT_GEMINI_ORIGIN = 'https://generativelanguage.googleapis.com';

export interface GeminiFileResult {
  derivation: GeminiFileDerivation;
  fromCache: boolean;
  record: MediaDerivationRecord;
}

export interface UploadGeminiFileInput {
  store: MediaDerivationCachePort;
  filePath: string;
  mimeType: string;
  sha256: string;
  apiKey: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  sessionId?: string;
}

export function geminiApiKeyFingerprint(apiKey: string): string {
  return createHash('sha256').update(apiKey).digest('hex').slice(0, 16);
}

export function geminiFileVariantKey(apiKey: string): string {
  return `gemini:${geminiApiKeyFingerprint(apiKey)}`;
}

export function geminiUploadUrl(baseUrl?: string): string {
  const root = (baseUrl?.trim() || DEFAULT_GEMINI_ORIGIN).replace(/\/+$/, '');
  if (root.endsWith('/upload/v1beta/files')) return root;
  return `${root}/upload/v1beta/files`;
}

export function geminiFileStillReusable(expiresAt: string, now = Date.now()): boolean {
  const expires = Date.parse(expiresAt);
  return Number.isFinite(expires) && expires - GEMINI_EXPIRY_SKEW_MS > now;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error
    ? signal.reason
    : Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
}

function effectiveExpiry(record: MediaDerivationRecord, parsed: GeminiFileDerivation): string | undefined {
  const times = [parsed.expiresAt, record.expiresAt].filter((value): value is string => Boolean(value));
  if (times.length === 0) return undefined;
  return times.reduce((earliest, value) => (Date.parse(value) < Date.parse(earliest) ? value : earliest));
}

function readReusable(record: MediaDerivationRecord): GeminiFileDerivation | undefined {
  try {
    const parsed = JSON.parse(record.payloadJson) as GeminiFileDerivation;
    if (!parsed || typeof parsed.fileUri !== 'string' || !parsed.fileUri) return undefined;
    const expiresAt = effectiveExpiry(record, parsed);
    if (!expiresAt || !geminiFileStillReusable(expiresAt)) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function multipartRelated(meta: unknown, bytes: Buffer, mimeType: string): { body: Buffer; contentType: string } {
  const boundary = `ppeng_${createHash('sha256').update(bytes.subarray(0, Math.min(64, bytes.length))).digest('hex').slice(0, 16)}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=utf-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
    'utf8'
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return { body: Buffer.concat([head, bytes, tail]), contentType: `multipart/related; boundary=${boundary}` };
}

function parseUpload(body: unknown, mimeType: string, sizeBytes: number): GeminiFileDerivation {
  const root = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const file = root.file && typeof root.file === 'object' ? (root.file as Record<string, unknown>) : root;
  const fileUri = typeof file.uri === 'string' ? file.uri : typeof file.fileUri === 'string' ? file.fileUri : '';
  const fileName = typeof file.name === 'string' ? file.name : '';
  if (!fileUri || !fileName) throw new Error('Gemini Files API response did not include a file uri');
  const reported = Number(file.sizeBytes);
  const expiration = typeof file.expirationTime === 'string' && file.expirationTime
    ? file.expirationTime
    : new Date(Date.now() + GEMINI_FILE_TTL_MS).toISOString();
  return {
    fileUri,
    fileName,
    mimeType: typeof file.mimeType === 'string' && file.mimeType ? file.mimeType : mimeType,
    sizeBytes: Number.isFinite(reported) && reported > 0 ? reported : sizeBytes,
    expiresAt: expiration
  };
}

export async function uploadOrReuseGeminiFile(input: UploadGeminiFileInput): Promise<GeminiFileResult> {
  throwIfAborted(input.signal);
  const apiKey = input.apiKey.trim();
  if (!apiKey) throw new Error('Gemini API key is required to upload files');
  const variantKey = geminiFileVariantKey(apiKey);
  const cached = input.store.getMediaDerivation(input.sha256, 'gemini_file', variantKey);
  const reusable = cached ? readReusable(cached) : undefined;
  if (cached && reusable) return { derivation: reusable, fromCache: true, record: cached };

  throwIfAborted(input.signal);
  const fileStat = await stat(input.filePath);
  const bytes = await readFile(input.filePath);
  const displayName = basename(input.filePath).replace(/[\r\n"]/g, '') || 'media';
  const payload = multipartRelated({ file: { display_name: displayName } }, bytes, input.mimeType);
  const body = new Uint8Array(payload.body.byteLength);
  body.set(payload.body);
  const fetchImpl = input.fetchImpl ?? fetch;
  const response = await fetchImpl(geminiUploadUrl(input.baseUrl), {
    method: 'POST',
    headers: {
      'x-goog-api-key': apiKey,
      'X-Goog-Upload-Protocol': 'multipart',
      'Content-Type': payload.contentType
    },
    body,
    signal: input.signal
  });
  const rawText = await response.text();
  if (!response.ok) throw new Error(`Gemini Files API upload failed (${response.status}): ${rawText.slice(0, 300)}`);
  let json: unknown;
  try {
    json = JSON.parse(rawText);
  } catch {
    throw new Error('Gemini Files API response was not JSON');
  }
  const derivation = parseUpload(json, input.mimeType, fileStat.size);
  const record = input.store.upsertMediaDerivation(
    newMediaDerivationRecord({
      sessionId: input.sessionId,
      sha256: input.sha256,
      kind: 'gemini_file',
      variantKey,
      payloadJson: JSON.stringify(derivation),
      sizeBytes: derivation.sizeBytes,
      expiresAt: derivation.expiresAt
    })
  );
  return { derivation, fromCache: false, record };
}
