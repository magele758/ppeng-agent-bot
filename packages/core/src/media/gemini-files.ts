import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { Readable } from 'node:stream';
import { createLogger } from '../logger.js';
import { newMediaDerivationRecord, type MediaDerivationCachePort } from './cache-port.js';
import type { GeminiFileDerivation, MediaDerivationRecord } from './types.js';

export const GEMINI_FILE_TTL_MS = 48 * 60 * 60 * 1000;
export const GEMINI_EXPIRY_SKEW_MS = 5 * 60 * 1000;
/** Multipart fallback reads the whole file. Larger objects must use the resumable stream. */
export const GEMINI_MULTIPART_FALLBACK_MAX_BYTES = 20 * 1024 * 1024;
const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_MAX_POLL_MS = 5 * 60 * 1000;
const MAX_POLL_ATTEMPTS = 40;
const STATUS_BODY_MAX_BYTES = 1024 * 1024;

const DEFAULT_GEMINI_ORIGIN = 'https://generativelanguage.googleapis.com';
const log = createLogger('gemini-files');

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
  /** Delay before the first Files API state poll. Tests pass a small value. */
  pollIntervalMs?: number;
  /** Give up when a file stays non-ACTIVE this long. `0` fails immediately. */
  maxPollMs?: number;
}

export interface GeminiApiRoot {
  origin: string;
  /** Path prefix with no trailing slash and no `/v1` or `/v1beta` suffix. */
  basePath: string;
}

interface ParsedGeminiFile extends GeminiFileDerivation {
  state?: string;
}

interface HalfDuplexInit extends RequestInit {
  duplex?: 'half';
}

export function geminiApiKeyFingerprint(apiKey: string): string {
  return createHash('sha256').update(apiKey).digest('hex').slice(0, 16);
}

export function geminiFileVariantKey(apiKey: string): string {
  return `gemini:${geminiApiKeyFingerprint(apiKey)}`;
}

/**
 * Strip userinfo, query, and hash, then drop a trailing `/v1beta` or `/v1`
 * so Lab's `.../v1beta` base never becomes `/v1beta/upload/v1beta/files`.
 */
export function geminiApiRoot(baseUrl?: string): GeminiApiRoot {
  const raw = baseUrl?.trim() || DEFAULT_GEMINI_ORIGIN;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Gemini base URL is invalid');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('Gemini base URL is invalid');
  }
  let path = url.pathname.replace(/\/+$/, '');
  path = path.replace(/\/upload\/v1beta\/files$/i, '');
  path = path.replace(/\/(?:v1beta|v1)$/i, '');
  if (path === '/') path = '';
  return { origin: url.origin, basePath: path };
}

export function geminiUploadUrl(baseUrl?: string): string {
  const root = geminiApiRoot(baseUrl);
  return `${root.origin}${root.basePath}/upload/v1beta/files`;
}

export function geminiFileStatusUrl(baseUrl: string | undefined, fileName: string): string {
  const name = fileName.trim().replace(/^\/+/, '');
  if (!name || name.includes('..') || name.includes('://') || name.includes('?') || name.includes('#') || name.includes('\\')) {
    throw new Error('Gemini file name is invalid');
  }
  const root = geminiApiRoot(baseUrl);
  return `${root.origin}${root.basePath}/v1beta/${name}`;
}

export function geminiFileStillReusable(expiresAt: string, now = Date.now()): boolean {
  const expires = Date.parse(expiresAt);
  return Number.isFinite(expires) && expires - GEMINI_EXPIRY_SKEW_MS > now;
}

function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  return reason instanceof Error
    ? reason
    : Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw abortError(signal);
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      settle();
    };
    const onAbort = () => finish(() => reject(abortError(signal)));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error))
    );
  });
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
      );
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function effectiveExpiry(record: MediaDerivationRecord, parsed: GeminiFileDerivation): string | undefined {
  const times = [parsed.expiresAt, record.expiresAt].filter((value): value is string => Boolean(value));
  if (times.length === 0) return undefined;
  return times.reduce((earliest, value) => (Date.parse(value) < Date.parse(earliest) ? value : earliest));
}

function readReusable(record: MediaDerivationRecord): GeminiFileDerivation | undefined {
  try {
    const parsed = JSON.parse(record.payloadJson) as GeminiFileDerivation & { state?: string };
    if (!parsed || typeof parsed.fileUri !== 'string' || !parsed.fileUri) return undefined;
    const state = typeof parsed.state === 'string' ? parsed.state.toUpperCase() : '';
    if (state && state !== 'ACTIVE') return undefined;
    const expiresAt = effectiveExpiry(record, parsed);
    if (!expiresAt || !geminiFileStillReusable(expiresAt)) return undefined;
    return {
      fileUri: parsed.fileUri,
      fileName: parsed.fileName,
      mimeType: parsed.mimeType,
      sizeBytes: parsed.sizeBytes,
      expiresAt
    };
  } catch {
    return undefined;
  }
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

function upstreamFailure(scope: string, status: number, raw: string, secrets: string[]): Error {
  log.debug(`${scope} upstream error`, { status, body: redactForLog(raw, secrets) });
  return new Error(`${scope} failed (HTTP ${status})`);
}

function fileRecord(body: unknown): Record<string, unknown> | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const root = body as Record<string, unknown>;
  const file = root.file && typeof root.file === 'object' ? (root.file as Record<string, unknown>) : root;
  return file;
}

function hasFileIdentity(body: unknown): boolean {
  const file = fileRecord(body);
  if (!file) return false;
  const uri = typeof file.uri === 'string' ? file.uri : typeof file.fileUri === 'string' ? file.fileUri : '';
  const name = typeof file.name === 'string' ? file.name : '';
  return Boolean(uri && name);
}

function parseUpload(body: unknown, mimeType: string, sizeBytes: number): ParsedGeminiFile {
  const file = fileRecord(body);
  const fileUri = file && typeof file.uri === 'string' ? file.uri : file && typeof file.fileUri === 'string' ? file.fileUri : '';
  const fileName = file && typeof file.name === 'string' ? file.name : '';
  if (!fileUri || !fileName) throw new Error('Gemini Files API response did not include a file uri');
  const reported = Number(file?.sizeBytes);
  const expiration = file && typeof file.expirationTime === 'string' && file.expirationTime
    ? file.expirationTime
    : new Date(Date.now() + GEMINI_FILE_TTL_MS).toISOString();
  const state = file && typeof file.state === 'string' && file.state.trim() ? file.state.trim().toUpperCase() : undefined;
  return {
    fileUri,
    fileName,
    mimeType: file && typeof file.mimeType === 'string' && file.mimeType ? file.mimeType : mimeType,
    sizeBytes: Number.isFinite(reported) && reported > 0 ? reported : sizeBytes,
    expiresAt: expiration,
    state
  };
}

function persistableDerivation(parsed: ParsedGeminiFile): GeminiFileDerivation {
  return {
    fileUri: parsed.fileUri,
    fileName: parsed.fileName,
    mimeType: parsed.mimeType,
    sizeBytes: parsed.sizeBytes,
    expiresAt: parsed.expiresAt
  };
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

function resolveUploadTarget(header: string, baseUrl?: string): string {
  let target: URL;
  try {
    target = new URL(header.trim(), geminiUploadUrl(baseUrl));
  } catch {
    throw new Error('Gemini upload URL is invalid');
  }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') {
    throw new Error('Gemini upload URL is invalid');
  }
  target.username = '';
  target.password = '';
  target.hash = '';
  target.searchParams.delete('key');
  target.searchParams.delete('api_key');
  return target.toString();
}

async function parseJsonResponse(response: Response, scope: string, apiKey: string): Promise<unknown> {
  const raw = await response.text();
  if (!response.ok) throw upstreamFailure(scope, response.status, raw, [apiKey]);
  try {
    return raw ? JSON.parse(raw) as unknown : {};
  } catch {
    throw new Error(`${scope} response was not JSON`);
  }
}

async function uploadMultipart(
  input: UploadGeminiFileInput,
  apiKey: string,
  sizeBytes: number,
  fetchImpl: typeof fetch
): Promise<ParsedGeminiFile> {
  if (sizeBytes > GEMINI_MULTIPART_FALLBACK_MAX_BYTES) {
    throw new Error(
      `Gemini resumable upload URL missing and file is ${sizeBytes} bytes, above the ${GEMINI_MULTIPART_FALLBACK_MAX_BYTES}-byte multipart fallback cap`
    );
  }
  const bytes = await readFile(input.filePath);
  if (bytes.length > GEMINI_MULTIPART_FALLBACK_MAX_BYTES) {
    throw new Error(
      `Gemini resumable upload URL missing and file is ${bytes.length} bytes, above the ${GEMINI_MULTIPART_FALLBACK_MAX_BYTES}-byte multipart fallback cap`
    );
  }
  const displayName = basename(input.filePath).replace(/[\r\n"]/g, '') || 'media';
  const payload = multipartRelated({ file: { display_name: displayName } }, bytes, input.mimeType);
  const body = new Uint8Array(payload.body.byteLength);
  body.set(payload.body);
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
  const json = await parseJsonResponse(response, 'Gemini Files API upload', apiKey);
  return parseUpload(json, input.mimeType, bytes.length);
}

async function streamResumable(
  input: UploadGeminiFileInput,
  apiKey: string,
  uploadTarget: string,
  sizeBytes: number,
  fetchImpl: typeof fetch
): Promise<ParsedGeminiFile> {
  const body = Readable.toWeb(createReadStream(input.filePath)) as ReadableStream<Uint8Array>;
  const init: HalfDuplexInit = {
    method: 'POST',
    headers: {
      'Content-Length': String(sizeBytes),
      'X-Goog-Upload-Offset': '0',
      'X-Goog-Upload-Command': 'upload, finalize',
      'x-goog-api-key': apiKey
    },
    body,
    duplex: 'half',
    signal: input.signal
  };
  const response = await fetchImpl(uploadTarget, init);
  const json = await parseJsonResponse(response, 'Gemini Files API upload', apiKey);
  return parseUpload(json, input.mimeType, sizeBytes);
}

async function startResumableUpload(
  input: UploadGeminiFileInput,
  apiKey: string,
  sizeBytes: number,
  fetchImpl: typeof fetch
): Promise<ParsedGeminiFile> {
  const displayName = basename(input.filePath).replace(/[\r\n"]/g, '') || 'media';
  const response = await fetchImpl(geminiUploadUrl(input.baseUrl), {
    method: 'POST',
    headers: {
      'x-goog-api-key': apiKey,
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(sizeBytes),
      'X-Goog-Upload-Header-Content-Type': input.mimeType,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ file: { display_name: displayName } }),
    signal: input.signal
  });
  const uploadHeader = response.headers.get('x-goog-upload-url')?.trim();
  if (uploadHeader) {
    if (!response.ok) {
      const raw = await response.text();
      throw upstreamFailure('Gemini Files API upload', response.status, raw, [apiKey]);
    }
    await response.arrayBuffer().catch(() => undefined);
    return streamResumable(input, apiKey, resolveUploadTarget(uploadHeader, input.baseUrl), sizeBytes, fetchImpl);
  }
  const json = await parseJsonResponse(response, 'Gemini Files API upload', apiKey);
  if (hasFileIdentity(json)) return parseUpload(json, input.mimeType, sizeBytes);
  return uploadMultipart(input, apiKey, sizeBytes, fetchImpl);
}

function geminiFileReady(state: string | undefined, seenProcessing: boolean): boolean {
  if (state === 'ACTIVE') return true;
  if (seenProcessing) return false;
  return !state;
}

function isAbortLike(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== 'object' || depth > 3) return false;
  const named = error as { name?: unknown; code?: unknown; cause?: unknown };
  if (named.name === 'AbortError' || named.code === 20 || named.code === 'ABORT_ERR') return true;
  return isAbortLike(named.cause, depth + 1);
}

function throwStatusPollError(
  error: unknown,
  parent: AbortSignal | undefined,
  timerFired: boolean
): never {
  if (parent?.aborted) throwIfAborted(parent);
  if (timerFired && isAbortLike(error)) throw new Error('Gemini file processing timed out');
  throw error;
}

async function readCappedResponseText(response: Response, maxBytes: number, signal: AbortSignal): Promise<string> {
  const body = response.body;
  if (!body) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await untilAborted(reader.read(), signal);
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maxBytes) throw new Error('Gemini Files API status response exceeded 1 MiB');
      chunks.push(next.value);
    }
  } catch (error) {
    // Fire-and-forget so a hung cancel implementation cannot delay timeout or abort.
    void reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // A pending read can keep the lock until cancel settles.
    }
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseStatusJson(raw: string, response: Response, apiKey: string): unknown {
  if (!response.ok) throw upstreamFailure('Gemini Files API status', response.status, raw, [apiKey]);
  try {
    return raw ? JSON.parse(raw) as unknown : {};
  } catch {
    throw new Error('Gemini Files API status response was not JSON');
  }
}

async function pollGeminiFileStatus(
  input: UploadGeminiFileInput,
  apiKey: string,
  current: ParsedGeminiFile,
  fetchImpl: typeof fetch,
  deadline: number
): Promise<ParsedGeminiFile> {
  const controller = new AbortController();
  const parent = input.signal;
  const deadlineAbort = { fired: false };
  const onParentAbort = () => {
    controller.abort(parent?.reason);
  };
  if (parent?.aborted) controller.abort(parent.reason);
  else if (parent) parent.addEventListener('abort', onParentAbort);
  const timer = setTimeout(() => {
    if (controller.signal.aborted) return;
    deadlineAbort.fired = true;
    controller.abort();
  }, Math.max(1, deadline - Date.now()));
  let json: unknown;
  try {
    throwIfAborted(parent);
    const response = await untilAborted(fetchImpl(geminiFileStatusUrl(input.baseUrl, current.fileName), {
      method: 'GET',
      headers: { 'x-goog-api-key': apiKey },
      signal: controller.signal
    }), controller.signal);
    const raw = await readCappedResponseText(response, STATUS_BODY_MAX_BYTES, controller.signal);
    json = parseStatusJson(raw, response, apiKey);
  } catch (error) {
    throwStatusPollError(error, parent, deadlineAbort.fired);
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', onParentAbort);
  }
  if (parent?.aborted) throwIfAborted(parent);
  if (Date.now() >= deadline) throw new Error('Gemini file processing timed out');
  return parseUpload(json, current.mimeType, current.sizeBytes);
}

async function waitUntilActive(
  input: UploadGeminiFileInput,
  apiKey: string,
  parsed: ParsedGeminiFile,
  fetchImpl: typeof fetch
): Promise<ParsedGeminiFile> {
  const maxPollMs = Math.max(0, input.maxPollMs ?? DEFAULT_MAX_POLL_MS);
  const interval = Math.max(0, input.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const deadline = Date.now() + maxPollMs;
  let current = parsed;
  let wait = interval;
  let polls = 0;
  let seenProcessing = current.state === 'PROCESSING';
  for (;;) {
    throwIfAborted(input.signal);
    if (current.state === 'FAILED') throw new Error('Gemini file processing failed');
    if (geminiFileReady(current.state, seenProcessing)) return current;
    if (maxPollMs === 0 || Date.now() >= deadline || polls >= MAX_POLL_ATTEMPTS) {
      throw new Error('Gemini file processing timed out');
    }
    const remaining = deadline - Date.now();
    const step = Math.min(Math.max(wait, 0), remaining);
    if (step > 0) await delay(step, input.signal);
    if (Date.now() >= deadline) throw new Error('Gemini file processing timed out');
    current = await pollGeminiFileStatus(input, apiKey, current, fetchImpl, deadline);
    if (current.state === 'PROCESSING') seenProcessing = true;
    polls += 1;
    wait = Math.min(Math.max(wait, interval, 1) * 2, 15_000);
  }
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
  const fetchImpl = input.fetchImpl ?? fetch;
  const uploaded = await startResumableUpload(input, apiKey, fileStat.size, fetchImpl);
  const active = await waitUntilActive(input, apiKey, uploaded, fetchImpl);
  if (active.state && active.state !== 'ACTIVE') {
    throw new Error('Gemini file processing failed');
  }
  const derivation = persistableDerivation(active);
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
