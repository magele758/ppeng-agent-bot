import { api, pollApi } from '../api.ts';
import { attachmentStreamHeaders, attachmentStreamUrl, parseStreamUploadResponse, type StreamUploadResult } from '../attachment-upload.ts';
import { sessionFeedSearch } from '../feed-window.ts';
import type { ModelProvidersResponse, ModelRef } from '../model-providers.ts';
import { approvalPostInit } from '../session-tool-grant.ts';
import type { ApprovalItem, BotInfo, ChatMessage, SessionSummary } from '../types.ts';
import {
  isLiteImageBase64WithinLimit,
  LITE_MAX_IMAGE_BYTES,
  normalizeLiteImageMime,
} from './session-list.ts';

export type LiteRequestSignal = AbortSignal | { signal?: AbortSignal };

export interface LiteBootstrapData {
  sessions: SessionSummary[];
  bots: BotInfo[];
  modelProviders: ModelProvidersResponse | null;
  approvals: ApprovalItem[];
}

export interface LiteSessionDetail {
  session: SessionSummary;
  messages: ChatMessage[];
  hasMore: boolean;
  nextCursor: number | null;
}

function sessionPath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}`;
}

function resolveSignal(options?: LiteRequestSignal): AbortSignal | undefined {
  if (!options) return undefined;
  if ('aborted' in options) return options;
  return options.signal;
}

function jsonWrite(method: 'POST' | 'PATCH', body: object, signal?: AbortSignal): RequestInit {
  return {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {})
  };
}

export async function fetchLiteBootstrap(usePoll = false): Promise<LiteBootstrapData> {
  const read = usePoll ? pollApi : api;
  const [sessionList, botList, modelProviders, approvalList] = await Promise.all([
    read('/api/sessions?view=summary') as Promise<{ sessions: SessionSummary[] }>,
    read('/api/bots').catch(() => ({ bots: [] })) as Promise<{ bots?: BotInfo[] }>,
    read('/api/model-providers').catch(() => null) as Promise<ModelProvidersResponse | null>,
    read('/api/approvals').catch(() => ({ approvals: [] })) as Promise<{ approvals?: ApprovalItem[] }>
  ]);
  return {
    sessions: sessionList.sessions,
    bots: botList.bots ?? [],
    modelProviders,
    approvals: approvalList.approvals ?? []
  };
}

export async function fetchLiteSessionDetail(
  sessionId: string,
  beforeSeq?: number | null
): Promise<LiteSessionDetail> {
  const detail = await api(`${sessionPath(sessionId)}?${sessionFeedSearch(beforeSeq)}`) as
    Pick<LiteSessionDetail, 'session'> & Partial<Omit<LiteSessionDetail, 'session'>>;
  return {
    session: detail.session,
    messages: detail.messages ?? [],
    hasMore: detail.hasMore ?? false,
    nextCursor: detail.nextCursor ?? null
  };
}

export async function createLiteChatSession(input: {
  title: string;
  modelRef?: ModelRef | null;
}): Promise<SessionSummary> {
  const { session } = await api('/api/sessions', jsonWrite('POST', {
    mode: 'chat',
    title: input.title,
    autoRun: false,
    ...(input.modelRef ? { modelRef: input.modelRef } : {})
  })) as { session: SessionSummary };
  return session;
}

export async function deleteLiteSession(sessionId: string): Promise<void> {
  await api(sessionPath(sessionId), { method: 'DELETE' });
}

export async function openLiteBot(botId: string): Promise<{ bot: BotInfo; session: SessionSummary }> {
  return api(`/api/bots/${encodeURIComponent(botId)}/open`, { method: 'POST' }) as
    Promise<{ bot: BotInfo; session: SessionSummary }>;
}

export async function updateLiteSessionModel(sessionId: string, modelRef: ModelRef): Promise<SessionSummary> {
  const { session } = await api(sessionPath(sessionId), jsonWrite('PATCH', { modelRef })) as {
    session: SessionSummary;
  };
  return session;
}

function validatedImagePayload(image: { dataBase64: string; mimeType: string }): {
  dataBase64: string;
  mimeType: string;
} {
  const mimeType = normalizeLiteImageMime(image.mimeType);
  if (!mimeType) throw new Error(`Unsupported image mime: ${image.mimeType}`);
  if (!isLiteImageBase64WithinLimit(image.dataBase64)) {
    throw new Error(`Image exceeds limit of ${LITE_MAX_IMAGE_BYTES} bytes`);
  }
  return { dataBase64: image.dataBase64, mimeType };
}

export function liteUploadBlob(image: { file?: Blob; dataBase64: string; mimeType: string }): Blob {
  if (image.file) return image.file;
  return new Blob([base64Bytes(image.dataBase64)], { type: image.mimeType });
}

function base64Bytes(dataBase64: string): ArrayBuffer {
  const binary = atob(dataBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

export async function uploadLiteAttachmentStream(
  sessionId: string,
  file: Blob,
  fileName: string,
  mimeType: string,
  signal?: AbortSignal,
): Promise<StreamUploadResult> {
  signal?.throwIfAborted();
  const response = await fetch(attachmentStreamUrl(sessionId), {
    method: 'POST',
    headers: attachmentStreamHeaders(fileName, mimeType),
    body: file,
    signal,
  });
  return parseStreamUploadResponse(response.status, await response.text(), 'upload failed');
}

export async function uploadLiteImageBase64(
  sessionId: string,
  image: { dataBase64: string; mimeType: string },
  options?: LiteRequestSignal
): Promise<{ id: string; mimeType: string }> {
  const signal = resolveSignal(options);
  signal?.throwIfAborted();
  const payload = validatedImagePayload(image);
  const { asset } = await api(
    `${sessionPath(sessionId)}/images/ingest-base64`,
    jsonWrite('POST', payload, signal)
  ) as { asset: { id: string; mimeType: string } };
  return asset;
}

export async function cancelLiteSession(sessionId: string): Promise<void> {
  await api(`${sessionPath(sessionId)}/cancel`, { method: 'POST' });
}

export async function steerLiteSession(
  sessionId: string,
  input: { text: string; imageAssetIds?: string[]; attachmentIds?: string[] }
): Promise<void> {
  const receipt = await api(`${sessionPath(sessionId)}/steer`, jsonWrite('POST', input)) as {
    status?: string;
    reason?: string;
  };
  // A rejected steer can arrive as an HTTP 200 receipt.
  if (receipt.status === 'rejected') throw new Error(receipt.reason ?? 'not_submitted');
}

export async function decideLiteApproval(approvalId: string, decision: 'approve' | 'reject'): Promise<void> {
  await api(`/api/approvals/${encodeURIComponent(approvalId)}/${decision}`, approvalPostInit(false));
}
