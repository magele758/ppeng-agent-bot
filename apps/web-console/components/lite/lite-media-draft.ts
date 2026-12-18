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
  payload: LiteSubmitPayload;
}

type StagedKind = 'image' | 'audio' | 'video';

const REJECTION_FLAGS = {
  'unsupported-type': 'unsupportedType',
  'too-large': 'tooLarge',
  'limit-reached': 'limitReached',
  'read-failed': 'readFailed',
} as const;

export function nextDraftToken(prev: { nonce: number } | null, payload: LiteSubmitPayload): LiteDraftToken {
  return { nonce: tokenNonce(prev) + 1, payload };
}

function tokenNonce(prev: { nonce: number } | null): number {
  if (!prev) return 0;
  return prev.nonce;
}

export function applyRestoredDraft(
  token: LiteDraftToken | null | undefined,
  seen: { current: number },
  setText: (value: string) => void,
  applyImages: (images: LitePendingImage[]) => void,
  versionRef: { current: number },
): void {
  if (!token) return;
  if (token.nonce === seen.current) return;
  seen.current = token.nonce;
  versionRef.current += 1;
  setText(token.payload.text);
  applyImages([...token.payload.images]);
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
