import { loginFailureLocksLab } from '@/lib/api';
import { uploadLiteImageBase64 } from '@/lib/lite/api';
import { isTerminalSseEvent } from '@/lib/lite/stream-reducer';
import type { LitePendingImage, LiteSsePayload } from '@/lib/lite/types';
import { feedSseBuffer } from '@/lib/sse';

export class LiteImageUploadError extends Error {}

export async function uploadLiteTurnImages(
  sessionId: string,
  images: readonly LitePendingImage[],
): Promise<string[]> {
  try {
    const assets = await Promise.all(images.map((image) => uploadLiteImageBase64(sessionId, image)));
    return assets.map((asset) => asset.id);
  } catch {
    throw new LiteImageUploadError();
  }
}

export async function openLiteTurnStream(
  sessionId: string,
  message: string,
  imageAssetIds: string[],
  signal: AbortSignal,
): Promise<Response> {
  const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, imageAssetIds }),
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
  if (loginFailureLocksLab(response.status, body)) {
    window.dispatchEvent(new CustomEvent('ppeng-login-required', { detail: { loginRequired: true } }));
  }
  const message = body?.error;
  throw new Error(typeof message === 'string' ? message : `HTTP ${response.status}`);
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
