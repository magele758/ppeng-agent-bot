import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { Readable } from 'node:stream';
import { AppError } from '../errors.js';
import { fetchPinnedPublic, webFetchAllowsPrivate, type PublicFetchDeps } from '../net/public-fetch.js';
import type { ImageAssetRecord } from '../types.js';
import type { IngestionSettings } from './settings.js';
import { DEFAULT_DOWNLOAD_MAX_BYTES, defaultIngestionSettings, exceedsByteCap } from './settings.js';
import { storeAttachmentStream } from './stream-store.js';

export const DOWNLOAD_MAX_BYTES = DEFAULT_DOWNLOAD_MAX_BYTES;

export function originalPath(sessionId: string, attachmentId: string, fileName: string) {
  const ext = extname(fileName).toLowerCase();
  const suffix = /^\.[a-z0-9]{1,12}$/.test(ext) ? ext : '';
  return `attachments/${sessionId}/${attachmentId}/original${suffix}`;
}

export interface DownloadResult {
  ok: boolean;
  status: number;
  buffer?: Buffer;
  mimeType?: string;
  error?: string;
}

export interface IngestionPorts {
  sessionId: string;
  attachmentId?: string;
  settings: IngestionSettings;
  tmpDir: string;
  download(url: string, maxBytes?: number): Promise<DownloadResult>;
  writeFile(filePath: string, data: Buffer | string): void;
  ensureDir(dirPath: string): void;
  uploadsDir(): string;
  persistWorkspace(absPath: string, relPath: string, buf: Buffer): Promise<{ ok: true; relPath: string } | { ok: false; reason: string }>;
  ingestImage(input: {
    buffer: Buffer;
    mimeType: string;
    sourceUrl?: string;
  }): Promise<ImageAssetRecord>;
  archiveText(input: { fileName: string; text: string; fileType: string }): Promise<
    | { ok: true; handle: string; preview: string; pages: number }
    | { ok: false; reason: string }
  >;
}

interface BodyRead {
  buffer?: Buffer;
  error?: string;
}

export interface StreamUrlInput {
  url: string;
  maxBytes: number;
  diskReserveBytes: number;
  stateDir: string;
  absPartial: string;
  absFinal: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  deps?: PublicFetchDeps;
}

export type StreamUrlResult =
  | { ok: true; sizeBytes: number; sha256: string; mimeType?: string }
  | { ok: false; status: number; error: string };

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function oversizeMessage(size: number, maxBytes: number): string {
  return `文件过大（${(size / 1024 / 1024).toFixed(1)}MB，超过 ${(maxBytes / 1024 / 1024).toFixed(0)}MB 上限）`;
}

function publicFetchInit(signal: AbortSignal, deps?: PublicFetchDeps) {
  return {
    signal,
    allowPrivateHosts: deps?.allowPrivateHosts ?? webFetchAllowsPrivate(),
    allowProxyFakeIp: deps?.allowProxyFakeIp,
    localFakeIpInterfaces: deps?.localFakeIpInterfaces,
    resolveHost: deps?.resolveHost,
    request: deps?.request,
    maxRedirects: deps?.maxRedirects,
    dnsTimeoutMs: deps?.dnsTimeoutMs,
    connectTimeoutMs: deps?.connectTimeoutMs
  };
}

function declaredLength(res: Response): number | undefined {
  const raw = res.headers.get('content-length');
  if (!raw) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return n;
}

function contentType(res: Response): string | undefined {
  const raw = res.headers.get('content-type');
  if (!raw) return undefined;
  const mime = raw.split(';')[0]?.trim();
  if (!mime) return undefined;
  return mime;
}

async function cancelBody(res: Response): Promise<void> {
  await res.body?.cancel().catch(() => undefined);
}

async function failedResponse(res: Response): Promise<{ ok: false; status: number; error: string }> {
  await cancelBody(res);
  return { ok: false, status: res.status, error: `下载失败 HTTP ${res.status}` };
}

async function rejectDeclared(res: Response, maxBytes: number): Promise<{ ok: false; status: number; error: string } | undefined> {
  const declared = declaredLength(res);
  if (declared === undefined || !exceedsByteCap(declared, maxBytes)) return undefined;
  await cancelBody(res);
  return { ok: false, status: res.status, error: oversizeMessage(declared, maxBytes) };
}

async function acceptChunk(
  chunks: Buffer[],
  total: number,
  value: Uint8Array,
  maxBytes: number,
  reader: ReadableStreamDefaultReader<Uint8Array>
): Promise<BodyRead & { total: number }> {
  const buf = Buffer.from(value);
  const next = total + buf.length;
  if (!exceedsByteCap(next, maxBytes)) {
    chunks.push(buf);
    return { total: next };
  }
  await reader.cancel().catch(() => undefined);
  return { error: oversizeMessage(next, maxBytes), total: next };
}

async function pullCapped(reader: ReadableStreamDefaultReader<Uint8Array>, maxBytes: number): Promise<BodyRead> {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) return { buffer: Buffer.concat(chunks, total) };
    const grown = await acceptChunk(chunks, total, next.value, maxBytes, reader);
    if (grown.error) return { error: grown.error };
    total = grown.total;
  }
}

function readCappedBody(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<BodyRead> {
  if (!body) return Promise.resolve({ buffer: Buffer.alloc(0) });
  return pullCapped(body.getReader(), maxBytes);
}

function bodyFailed(read: BodyRead): read is { error: string } {
  return typeof read.error === 'string';
}

async function downloadResult(res: Response, maxBytes: number): Promise<DownloadResult> {
  if (!res.ok) return failedResponse(res);
  const blocked = await rejectDeclared(res, maxBytes);
  if (blocked) return blocked;
  const read = await readCappedBody(res.body, maxBytes);
  if (bodyFailed(read)) return { ok: false, status: res.status, error: read.error };
  return { ok: true, status: res.status, buffer: read.buffer, mimeType: contentType(res) };
}

export async function defaultDownload(
  url: string,
  maxBytes: number,
  timeoutMs = 30_000,
  deps?: PublicFetchDeps
): Promise<DownloadResult> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchPinnedPublic(url, publicFetchInit(ctrl.signal, deps));
    return await downloadResult(res, maxBytes);
  } catch (err) {
    return { ok: false, status: 0, error: errorText(err) };
  } finally {
    clearTimeout(timer);
  }
}

function urlFailureStatus(status: number, err: unknown): number {
  if (!(err instanceof AppError)) return status;
  if (err.statusCode === 413 || err.statusCode === 507 || err.statusCode === 422) return err.statusCode;
  return status;
}

function nodeBody(body: ReadableStream<Uint8Array>): Readable {
  return Readable.fromWeb(body as unknown as import('node:stream/web').ReadableStream);
}

async function writeUrlBody(res: Response, input: StreamUrlInput): Promise<StreamUrlResult> {
  if (!res.body) return { ok: false, status: res.status, error: '下载失败' };
  try {
    const stored = await storeAttachmentStream({
      request: nodeBody(res.body),
      absPartial: input.absPartial,
      absFinal: input.absFinal,
      maxBytes: input.maxBytes,
      diskReserveBytes: input.diskReserveBytes,
      stateDir: input.stateDir,
      declaredSize: declaredLength(res),
      idleMs: 60_000,
      signal: input.signal
    });
    return { ok: true, sizeBytes: stored.sizeBytes, sha256: stored.sha256, mimeType: contentType(res) };
  } catch (err) {
    return { ok: false, status: urlFailureStatus(res.status, err), error: errorText(err) };
  }
}

async function saveUrlBody(res: Response, input: StreamUrlInput): Promise<StreamUrlResult> {
  if (!res.ok) return failedResponse(res);
  const blocked = await rejectDeclared(res, input.maxBytes);
  if (blocked) return blocked;
  return writeUrlBody(res, input);
}

/** Stream a public URL onto disk. Bodies stay capped and are not buffered past the spill path. */
export async function streamUrlToFile(input: StreamUrlInput): Promise<StreamUrlResult> {
  if (input.signal?.aborted) {
    return { ok: false, status: 0, error: 'Upload aborted' };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), input.timeoutMs ?? 30_000);
  const onAbort = () => ctrl.abort();
  input.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetchPinnedPublic(input.url, publicFetchInit(ctrl.signal, input.deps));
    clearTimeout(timer);
    return await saveUrlBody(res, input);
  } catch (err) {
    return { ok: false, status: 0, error: errorText(err) };
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', onAbort);
  }
}

export function makeFsPorts(input: {
  sessionId: string;
  attachmentId?: string;
  stateDir: string;
  settings?: IngestionSettings;
  download?: IngestionPorts['download'];
  ingestImage: IngestionPorts['ingestImage'];
  archiveText: IngestionPorts['archiveText'];
}): IngestionPorts {
  const settings = input.settings ?? defaultIngestionSettings();
  const tmp = join(tmpdir(), 'ppeng-ingest', input.sessionId);
  const uploads = join(input.stateDir, 'attachments', input.sessionId);
  return {
    sessionId: input.sessionId,
    attachmentId: input.attachmentId,
    settings,
    tmpDir: tmp,
    download: input.download ?? ((url, maxBytes) => defaultDownload(url, maxBytes ?? settings.maxBytes)),
    writeFile: (filePath, data) => writeFileSync(filePath, data),
    ensureDir: (dirPath) => mkdirSync(dirPath, { recursive: true }),
    uploadsDir: () => uploads,
    persistWorkspace: async (_abs, relPath, buf) => {
      try {
        mkdirSync(uploads, { recursive: true });
        const dest = join(input.stateDir, relPath);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, buf);
        return { ok: true, relPath };
      } catch (e) {
        return { ok: false, reason: e instanceof Error ? e.message : String(e) };
      }
    },
    ingestImage: input.ingestImage,
    archiveText: input.archiveText
  };
}
