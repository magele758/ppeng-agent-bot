import { pastedComposerFiles, type PastedDataLike } from '../../lib/composer-paste.ts';
import { classifyFileMediaKind, isAcceptedMediaFile } from '../../lib/media-utils.ts';
import { LITE_STREAM_IMAGE_MAX_BYTES } from '../../lib/lite/session-list.ts';
import type { LitePendingImage, LiteSubmitPayload } from '../../lib/lite/types.ts';
import type { LiteImageRejection, LiteIngestBatch } from './lite-composer-state.ts';

export interface LitePreviewItem {
  id: string;
  kind: 'image' | 'audio' | 'video';
  name: string;
  sizeBytes?: number;
  previewUrl?: string;
  file?: File;
}

export interface LiteDraftToken {
  nonce: number;
  /** `session:<id>` or `bot:<id>`. `session:new` is an unsaved chat. */
  targetKey: string;
  payload: LiteSubmitPayload;
}

type StagedKind = 'image' | 'audio' | 'video';

const REJECTION_FLAGS = {
  'unsupported-type': 'unsupportedType',
  'too-large': 'tooLarge',
  'limit-reached': 'limitReached',
  'read-failed': 'readFailed',
} as const;

export function liteTargetKey(kind: 'session' | 'bot', id: string): string {
  return `${kind}:${id}`;
}

/** Bot wins while a bot chat is opening or open. Otherwise the session, or a new chat. */
export function activeLiteTarget(botId: string | null, sessionId: string | null): string {
  if (botId) return liteTargetKey('bot', botId);
  return sessionTargetKey(sessionId);
}

export function withDraftTarget(payload: LiteSubmitPayload, targetKey: string): LiteSubmitPayload {
  return { ...payload, targetKey };
}

/** Keep a failed draft only when it still belongs to the active session or bot. */
export function acceptFailedDraft(
  prev: LiteDraftToken | null,
  payload: LiteSubmitPayload,
  activeKey: string,
): LiteDraftToken | null {
  const targetKey = resolveDraftKey(payload.targetKey, activeKey);
  if (targetKey !== activeKey) return discardForeignDraft(prev, payload);
  return nextDraftToken(prev, payload, targetKey);
}

export function nextDraftToken(
  prev: { nonce: number; payload?: LiteSubmitPayload } | null,
  payload: LiteSubmitPayload,
  targetKey = liteTargetKey('session', 'new'),
): LiteDraftToken {
  releaseReplacedDraft(prev, payload.images);
  return { nonce: tokenNonce(prev) + 1, payload, targetKey };
}

function tokenNonce(prev: { nonce: number } | null): number {
  if (!prev) return 0;
  return prev.nonce;
}

function sessionTargetKey(sessionId: string | null): string {
  if (sessionId) return liteTargetKey('session', sessionId);
  return liteTargetKey('session', 'new');
}

function resolveDraftKey(stamped: string | undefined, activeKey: string): string {
  if (!stamped || stamped === activeKey) return activeKey;
  if (adoptedNewChat(stamped, activeKey)) return activeKey;
  return stamped;
}

function adoptedNewChat(stamped: string, activeKey: string): boolean {
  if (stamped !== liteTargetKey('session', 'new')) return false;
  return isSavedSessionKey(activeKey);
}

function isSavedSessionKey(activeKey: string): boolean {
  if (!activeKey.startsWith('session:')) return false;
  return activeKey !== liteTargetKey('session', 'new');
}

function discardForeignDraft(prev: LiteDraftToken | null, payload: LiteSubmitPayload): null {
  releaseLiteDrafts(payload.images);
  releaseDraftToken(prev);
  return null;
}

function releaseReplacedDraft(
  prev: { payload?: LiteSubmitPayload } | null,
  nextImages: readonly { dataUrl?: string }[],
): void {
  if (!prev?.payload) return;
  releaseLiteDrafts(replacedImages(prev.payload.images, nextImages));
}

function replacedImages(
  previous: readonly { dataUrl?: string }[],
  next: readonly { dataUrl?: string }[],
): { dataUrl?: string }[] {
  const kept = keptBlobUrls(next);
  return previous.filter((image) => blobLeft(image.dataUrl, kept));
}

function keptBlobUrls(images: readonly { dataUrl?: string }[]): Set<string> {
  return new Set(images.map((image) => blobUrlOrEmpty(image.dataUrl)).filter(Boolean));
}

function blobUrlOrEmpty(url: string | undefined): string {
  if (!url || !url.startsWith('blob:')) return '';
  return url;
}

function blobLeft(url: string | undefined, kept: Set<string>): boolean {
  const blob = blobUrlOrEmpty(url);
  if (!blob) return false;
  return !kept.has(blob);
}

function canRestoreDraft(
  token: LiteDraftToken | null | undefined,
  activeTargetKey: string,
  seenNonce: number,
): token is LiteDraftToken {
  if (!token) return false;
  if (token.nonce === seenNonce) return false;
  return token.targetKey === activeTargetKey;
}

export function applyRestoredDraft(
  token: LiteDraftToken | null | undefined,
  activeTargetKey: string,
  seen: { current: number },
  setText: (value: string) => void,
  applyImages: (images: LitePendingImage[]) => void,
  versionRef: { current: number },
): void {
  if (!canRestoreDraft(token, activeTargetKey, seen.current)) return;
  seen.current = token.nonce;
  versionRef.current += 1;
  setText(token.payload.text);
  applyImages([...token.payload.images]);
}

export function releaseDraftToken(token: LiteDraftToken | null): void {
  if (!token) return;
  releaseLiteDrafts(token.payload.images);
}

export function pastedMediaFiles(data: PastedDataLike | null | undefined): File[] {
  return pastedComposerFiles(data).filter(isAcceptedMediaFile);
}

export function showLiteDrag(event: { preventDefault(): void; dataTransfer?: DataTransfer | null }, setDragOver: (active: boolean) => void): void {
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  setDragOver(true);
}

export function dropLiteFiles(
  event: { preventDefault(): void; dataTransfer?: DataTransfer | null },
  onFiles: (files: readonly File[]) => void,
  setDragOver: (active: boolean) => void,
): void {
  const files = mediaFilesFromTransfer(event);
  setDragOver(false);
  if (files.length === 0) return;
  onFiles(files);
}

export function mediaFilesFromTransfer(event: { preventDefault(): void; dataTransfer?: DataTransfer | null }): File[] {
  event.preventDefault();
  const transfer = event.dataTransfer;
  if (!transfer) return [];
  return Array.from(transfer.files).filter(isAcceptedMediaFile);
}

export function stageComposerFiles(files: readonly File[], initialSlots: number, nextId: () => string): LiteIngestBatch {
  const batch = blankBatch();
  let remaining = Math.max(0, initialSlots);
  for (const file of files) {
    const draft = stageComposerFile(file, nextId(), remaining);
    pushDraft(batch, draft);
    remaining = slotsAfter(remaining, draft);
  }
  return batch;
}

export function stageComposerFile(file: File, id: string, remainingSlots: number): LitePendingImage | LiteImageRejection {
  const kind = acceptedKind(file);
  if (!kind) return 'unsupported-type';
  if (imageTooLarge(file, kind)) return 'too-large';
  if (remainingSlots <= 0) return 'limit-reached';
  return stagedMedia(file, id, kind);
}

export function toPendingItems(images: readonly LitePendingImage[]): LitePreviewItem[] {
  return images.map(pendingItemFromLite);
}

export function pendingItemFromLite(image: LitePendingImage): LitePreviewItem {
  return {
    id: image.id,
    kind: image.kind ?? 'image',
    name: image.name,
    sizeBytes: image.sizeBytes,
    previewUrl: image.dataUrl || undefined,
    file: image.file,
  };
}

export function releaseLitePreview(images: readonly LitePendingImage[], id: string): void {
  const image = images.find((item) => item.id === id);
  releasePreviewUrl(image?.dataUrl);
}

export function mediaPreviewUrl(file: File, kind: string): string | undefined {
  if (!canPreview(kind)) return undefined;
  if (typeof URL.createObjectURL !== 'function') return undefined;
  return URL.createObjectURL(file);
}

export function releasePreviewUrl(url: string | undefined): void {
  if (!url || !url.startsWith('blob:')) return;
  if (typeof URL.revokeObjectURL !== 'function') return;
  URL.revokeObjectURL(url);
}

export function releaseLiteDrafts(images: readonly { dataUrl?: string }[]): void {
  for (const image of images) releasePreviewUrl(image.dataUrl);
}

function canPreview(kind: string): boolean {
  return kind === 'image' || kind === 'video';
}

function acceptedKind(file: File): StagedKind | null {
  const kind = classifyFileMediaKind(file);
  if (kind === 'image' || kind === 'audio' || kind === 'video') return kind;
  return null;
}

function imageTooLarge(file: File, kind: string): boolean {
  if (kind !== 'image') return false;
  return file.size > LITE_STREAM_IMAGE_MAX_BYTES;
}

function stagedMedia(file: File, id: string, kind: StagedKind): LitePendingImage {
  return {
    id,
    kind,
    name: file.name.trim(),
    mimeType: mimeFor(file, kind),
    dataUrl: mediaPreviewUrl(file, kind) ?? '',
    dataBase64: '',
    sizeBytes: file.size,
    file,
  };
}

function mimeFor(file: File, kind: StagedKind): string {
  const typed = file.type.split(';')[0].trim().toLowerCase();
  if (typed) return typed;
  return fallbackMime(kind);
}

function fallbackMime(kind: StagedKind): string {
  if (kind === 'audio') return 'audio/webm';
  if (kind === 'video') return 'video/mp4';
  return 'image/png';
}

function blankBatch(): LiteIngestBatch {
  return { images: [], unsupportedType: false, tooLarge: false, limitReached: false, readFailed: false };
}

function pushDraft(batch: LiteIngestBatch, draft: LitePendingImage | LiteImageRejection): void {
  if (typeof draft === 'string') {
    batch[REJECTION_FLAGS[draft]] = true;
    return;
  }
  batch.images.push(draft);
}

function slotsAfter(remaining: number, draft: LitePendingImage | LiteImageRejection): number {
  if (typeof draft === 'string') return remaining;
  return Math.max(0, remaining - 1);
}
