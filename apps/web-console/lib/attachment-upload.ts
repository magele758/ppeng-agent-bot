/**
 * Pure helpers and XHR binary streaming uploader for session attachments.
 * Kept modular with low cyclomatic complexity (<= 4 per function) for CRAP gate.
 */

export interface UploadedAttachment {
  id: string;
  fileName: string;
  kind: string;
  status: string;
  statusReason?: string;
  localRelPath?: string;
  imageAssetId?: string;
}

export interface StreamUploadResult {
  attachment: UploadedAttachment;
  imageAsset?: { id: string };
}

export class UploadCanceledError extends Error {
  readonly canceled = true;
  constructor() {
    super('UPLOAD_CANCELED');
    this.name = 'UploadCanceledError';
  }
}

export function isUploadCanceledError(error: unknown): error is UploadCanceledError {
  return error instanceof UploadCanceledError || (error as { canceled?: boolean } | null)?.canceled === true;
}

export function attachmentStreamUrl(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/attachments/stream`;
}

export function attachmentStreamHeaders(fileName: string, mimeType?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/octet-stream',
    'X-File-Name': encodeURIComponent(fileName || 'upload.bin')
  };
  if (mimeType) headers['X-File-Mime'] = mimeType;
  return headers;
}

export function formatUploadPercent(loaded: number, total: number): string {
  if (!Number.isFinite(total) || total <= 0) return '0%';
  const pct = Math.min(100, Math.max(0, Math.round((loaded / total) * 100)));
  return `${pct}%`;
}

export function shouldEmitUploadProgress(now: number, lastEmitAt: number, intervalMs = 200): boolean {
  return now - lastEmitAt >= intervalMs;
}

function extractErrorMessage(parsed: Record<string, unknown>, fallbackError: string): string {
  if (typeof parsed.error === 'string' && parsed.error) return parsed.error;
  if (typeof parsed.message === 'string' && parsed.message) return parsed.message;
  return fallbackError;
}

export function parseStreamUploadResponse(
  status: number,
  rawText: string,
  fallbackError: string
): StreamUploadResult {
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(rawText || '{}') as Record<string, unknown>;
  } catch {
    throw new Error(fallbackError);
  }
  if (status >= 200 && status < 300 && parsed.attachment) {
    return parsed as unknown as StreamUploadResult;
  }
  throw new Error(extractErrorMessage(parsed, fallbackError));
}

export function bytesToMegabytesInput(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return '0';
  return String(Math.round((bytes / (1024 * 1024)) * 100) / 100);
}

export function megabytesInputToBytes(input: string): number | null {
  const trimmed = input.trim();
  if (!trimmed || trimmed === '0') return 0;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 1024 * 1024);
}

export interface XhrUploadOptions {
  sessionId: string;
  file: File;
  signal?: AbortSignal;
  fallbackError: string;
  onProgress?: (percent: string) => void;
}

function bindXhrProgress(xhr: XMLHttpRequest, onProgress?: (percent: string) => void): void {
  if (!onProgress || !xhr.upload) return;
  let lastEmitAt = 0;
  xhr.upload.onprogress = (ev: ProgressEvent) => {
    const now = Date.now();
    if (!ev.lengthComputable || !shouldEmitUploadProgress(now, lastEmitAt)) return;
    lastEmitAt = now;
    onProgress(formatUploadPercent(ev.loaded, ev.total));
  };
}

export function xhrUploadAttachment(options: XhrUploadOptions): Promise<StreamUploadResult> {
  if (options.signal?.aborted) return Promise.reject(new UploadCanceledError());
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', attachmentStreamUrl(options.sessionId), true);
    const headers = attachmentStreamHeaders(options.file.name, options.file.type);
    for (const [key, val] of Object.entries(headers)) xhr.setRequestHeader(key, val);
    bindXhrProgress(xhr, options.onProgress);
    const onAbortSignal = () => xhr.abort();
    options.signal?.addEventListener('abort', onAbortSignal, { once: true });
    const cleanup = () => options.signal?.removeEventListener('abort', onAbortSignal);
    xhr.onload = () => {
      cleanup();
      try {
        resolve(parseStreamUploadResponse(xhr.status, xhr.responseText, options.fallbackError));
      } catch (err) {
        reject(err);
      }
    };
    xhr.onerror = () => {
      cleanup();
      reject(new Error(options.fallbackError));
    };
    xhr.onabort = () => {
      cleanup();
      reject(new UploadCanceledError());
    };
    xhr.send(options.file);
  });
}
