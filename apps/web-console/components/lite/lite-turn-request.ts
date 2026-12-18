import { loginFailureLocksLab } from '@/lib/api';
import { createLiteChatSession, liteUploadBlob, uploadLiteAttachmentStream } from '@/lib/lite/api';
import { isTerminalSseEvent } from '@/lib/lite/stream-reducer';
import type { LitePendingImage, LiteSsePayload } from '@/lib/lite/types';
import type { ModelRef } from '@/lib/model-providers';
import type { StreamUploadResult } from '@/lib/attachment-upload';
import type { SessionSummary } from '@/lib/types';
import { feedSseBuffer } from '@/lib/sse';
import { uploadFailureMessage } from '../../lib/lite/upload-result.ts';

export class LiteImageUploadError extends Error {
  constructor(message = '') {
    super(message);
    this.name = 'LiteImageUploadError';
  }
}

export interface LiteUploadedMedia {
  imageAssetIds: string[];
  attachmentIds: string[];
}

export function createLiteTurnSession(
  input: { title: string; modelRef?: ModelRef | null },
  signal?: AbortSignal,
): Promise<SessionSummary> {
  return callWithSignal(createLiteChatSession, [input], signal);
}

export async function uploadLiteTurnImages(
  sessionId: string,
  images: readonly LitePendingImage[],
  signal?: AbortSignal,
): Promise<LiteUploadedMedia> {
  try {
    const uploaded = await Promise.all(images.map((image) => uploadLiteTurnImage(sessionId, image, signal)));
    return collectUploaded(uploaded.map(uploadedIds));
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw new LiteImageUploadError(errorText(error));
  }
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  return (error as { name?: string }).name === 'AbortError';
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return '';
}

function uploadLiteTurnImage(sessionId: string, image: LitePendingImage, signal?: AbortSignal) {
  return uploadLiteAttachmentStream(sessionId, liteUploadBlob(image), image.name || 'upload.bin', image.mimeType, signal);
}

function uploadedIds(result: StreamUploadResult): { imageAssetId: string; attachmentId: string } {
  assertAcceptedUpload(result);
  return {
    imageAssetId: result.imageAsset?.id || result.attachment.imageAssetId || '',
    attachmentId: result.attachment.id,
  };
}

function assertAcceptedUpload(result: StreamUploadResult): void {
  const reason = uploadFailureMessage(result);
  if (reason) throw new Error(reason);
}

function collectUploaded(rows: Array<{ imageAssetId: string; attachmentId: string }>): LiteUploadedMedia {
  return {
    imageAssetIds: rows.map((row) => row.imageAssetId).filter(Boolean),
    attachmentIds: rows.map((row) => row.attachmentId).filter(Boolean),
  };
}

export function liteStreamBody(message: string, uploaded: LiteUploadedMedia): { message: string; imageAssetIds: string[]; attachmentIds?: string[] } {
  return { message, imageAssetIds: uploaded.imageAssetIds, ...idFields('attachmentIds', uploaded.attachmentIds) };
}

export function steerLiteBody(text: string, uploaded: LiteUploadedMedia): { text: string; imageAssetIds: string[]; attachmentIds?: string[] } {
  return { text, imageAssetIds: uploaded.imageAssetIds, ...idFields('attachmentIds', uploaded.attachmentIds) };
}

function idFields(key: 'attachmentIds', ids: string[]): { attachmentIds?: string[] } {
  if (ids.length === 0) return {};
  return { [key]: ids };
}

function callWithSignal<A extends unknown[], T>(
  fn: (...args: A) => Promise<T>,
  args: A,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return fn(...args);
  const signaled = fn as unknown as (...args: [...A, AbortSignal]) => Promise<T>;
  return signaled(...args, signal);
}

export async function openLiteTurnStream(
  sessionId: string,
  message: string,
  uploaded: LiteUploadedMedia,
  signal: AbortSignal,
): Promise<Response> {
  const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(liteStreamBody(message, uploaded)),
    signal,
  });
  if (!response.ok) await throwStreamRequestError(response);
  return response;
}

export async function readLiteTurnStream(
  response: Response,
  onEvent: (event: string, payload: LiteSsePayload) => void,
): Promise<boolean> {
  // A canonical Bot's synchronous chat commands return JSON on the same endpoint.
  if (response.headers.get('content-type')?.startsWith('application/json')) {
    await response.json();
    return true;
  }
  const reader = response.body?.getReader();
  if (!reader) return false;
  return consumeLiteEvents(reader, onEvent);
}

async function consumeLiteEvents(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  onEvent: (event: string, payload: LiteSsePayload) => void,
): Promise<boolean> {
  const decoder = new TextDecoder();
  let buffer = '';
  let sawTerminal = false;
  const handleEvent = (event: string, value: unknown) => {
    const payload = readLiteEventPayload(value);
    sawTerminal = sawTerminal || isTerminalSseEvent(event, payload);
    onEvent(event, payload);
  };
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      buffer = feedSseBuffer(buffer, chunk.value, decoder, handleEvent);
    }
    return sawTerminal;
  } finally {
    reader.releaseLock();
  }
}

function readLiteEventPayload(value: unknown): LiteSsePayload {
  if (value !== null && typeof value === 'object') return value as LiteSsePayload;
  return {};
}

async function throwStreamRequestError(response: Response): Promise<never> {
  const body = await streamErrorBody(response);
  if (loginFailureLocksLab(response.status, body)) dispatchLoginRequired();
  const message = body?.error;
  throw new Error(typeof message === 'string' ? message : `HTTP ${response.status}`);
}

function dispatchLoginRequired(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('ppeng-login-required', { detail: { loginRequired: true } }));
}

async function streamErrorBody(
  response: Response,
): Promise<{ error?: unknown; loginRequired?: boolean } | null> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}
