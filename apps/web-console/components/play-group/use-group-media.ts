'use client';

import { useEffect, useRef, useState } from 'react';
import type { ClipboardEvent, DragEvent } from 'react';
import { api } from '@/lib/api';
import { isUploadCanceledError, xhrUploadAttachment, type StreamUploadResult } from '@/lib/attachment-upload';
import { uploadFailureMessage } from '@/lib/lite/upload-result';
import { useI18n } from '@/lib/i18n';
import type { PendingMediaItem } from '@/components/MediaPartPlayer';
import { releasePreviewUrl } from '../lite/lite-media-draft';
import {
  attachmentIdsOf,
  mediaFilesFromDrop,
  mediaKindOf,
  metaFromUpload,
  pastedGroupFiles,
  releaseMediaPreviews,
  roomMediaUploading,
  stageRoomFile,
  takeRoomMediaFiles,
  withoutFailedUpload,
  type RoomAttachmentMeta,
} from './group-media';

export function useGroupMediaDraft(sessionId: string, roomId: string, onError: (message: string) => void) {
  const { t } = useI18n();
  const uploadFailed = t('play.status.uploadFailed');
  const [items, setItems] = useState<PendingMediaItem[]>([]);
  const [metas, setMetas] = useState<RoomAttachmentMeta[]>([]);
  const itemsRef = useRef(items);
  const generation = useRef(0);
  itemsRef.current = items;
  useEffect(() => {
    generation.current += 1;
    releaseMediaPreviews(itemsRef.current);
    itemsRef.current = [];
    setItems([]);
    return () => {
      generation.current += 1;
      releaseMediaPreviews(itemsRef.current);
    };
  }, [sessionId, roomId]);
  useEffect(() => rememberRoomCatalog(sessionId, setMetas), [sessionId]);
  const addFiles = (files: readonly File[]) => {
    void stageAndUpload(files, sessionId, itemsRef, generation, setItems, setMetas, onError, uploadFailed);
  };
  return {
    items,
    metas,
    uploading: roomMediaUploading(items),
    addFiles,
    onDrop: (event: DragEvent<HTMLElement>) => addFiles(mediaFilesFromDrop(event)),
    onPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => acceptGroupPaste(event, addFiles),
    remove: (id: string) => removeItem(itemsRef.current, id, setItems),
    replace: (next: PendingMediaItem[]) => setItems(next),
    attachmentIds: attachmentIdsOf(items),
  };
}

function rememberRoomCatalog(
  sessionId: string,
  setMetas: (value: RoomAttachmentMeta[] | ((curr: RoomAttachmentMeta[]) => RoomAttachmentMeta[])) => void,
): () => void {
  if (!sessionId) return () => undefined;
  let active = true;
  void loadRoomAttachmentCatalog(sessionId).then((rows) => {
    if (active) setMetas((curr) => mergeMetas(curr, rows));
  }).catch(() => undefined);
  return () => { active = false; };
}

export async function loadRoomAttachmentCatalog(sessionId: string): Promise<RoomAttachmentMeta[]> {
  const body = await api(`/api/sessions/${encodeURIComponent(sessionId)}/attachments`) as { attachments?: RoomAttachmentMeta[] };
  return body.attachments ?? [];
}

function acceptGroupPaste(event: ClipboardEvent<HTMLTextAreaElement>, addFiles: (files: File[]) => void): void {
  const files = pastedGroupFiles(event.clipboardData);
  if (files.length === 0) return;
  event.preventDefault();
  addFiles(files);
}

function removeItem(items: readonly PendingMediaItem[], id: string, setItems: (next: PendingMediaItem[]) => void): void {
  const item = items.find((row) => row.id === id);
  releasePreviewUrl(item?.previewUrl);
  setItems(items.filter((row) => row.id !== id));
}

async function stageAndUpload(
  files: readonly File[],
  sessionId: string,
  itemsRef: { current: PendingMediaItem[] },
  generation: { current: number },
  setItems: (value: PendingMediaItem[] | ((curr: PendingMediaItem[]) => PendingMediaItem[])) => void,
  setMetas: (value: RoomAttachmentMeta[] | ((curr: RoomAttachmentMeta[]) => RoomAttachmentMeta[])) => void,
  onError: (message: string) => void,
  uploadFailed: string,
): Promise<void> {
  const picked = takeRoomMediaFiles(itemsRef.current.length, files);
  if (picked.overflow) onError(uploadFailed);
  if (!sessionId) return rejectEmptySession(picked.accepted.length, onError, uploadFailed);
  const ticket = generation.current;
  const staged = picked.accepted.map(stageRoomFile);
  setItems((curr) => [...curr, ...staged]);
  await uploadStaged(sessionId, staged, ticket, generation, setItems, setMetas, onError, uploadFailed);
}

function rejectEmptySession(accepted: number, onError: (message: string) => void, uploadFailed: string): void {
  if (accepted > 0) onError(uploadFailed);
}

async function uploadStaged(
  sessionId: string,
  staged: PendingMediaItem[],
  ticket: number,
  generation: { current: number },
  setItems: (value: PendingMediaItem[] | ((curr: PendingMediaItem[]) => PendingMediaItem[])) => void,
  setMetas: (value: RoomAttachmentMeta[] | ((curr: RoomAttachmentMeta[]) => RoomAttachmentMeta[])) => void,
  onError: (message: string) => void,
  uploadFailed: string,
): Promise<void> {
  for (const item of staged) {
    await uploadOneItem(sessionId, item, ticket, generation, setItems, setMetas, onError, uploadFailed);
  }
}

async function uploadOneItem(
  sessionId: string,
  item: PendingMediaItem,
  ticket: number,
  generation: { current: number },
  setItems: (value: PendingMediaItem[] | ((curr: PendingMediaItem[]) => PendingMediaItem[])) => void,
  setMetas: (value: RoomAttachmentMeta[] | ((curr: RoomAttachmentMeta[]) => RoomAttachmentMeta[])) => void,
  onError: (message: string) => void,
  uploadFailed: string,
): Promise<void> {
  if (!item.file) return;
  try {
    await commitGroupUpload(item, sessionId, ticket, generation, setItems, setMetas, uploadFailed);
  } catch (error) {
    forgetFailedUpload(error, item, setItems, onError, uploadFailed);
  }
}

async function commitGroupUpload(
  item: PendingMediaItem,
  sessionId: string,
  ticket: number,
  generation: { current: number },
  setItems: (value: PendingMediaItem[] | ((curr: PendingMediaItem[]) => PendingMediaItem[])) => void,
  setMetas: (value: RoomAttachmentMeta[] | ((curr: RoomAttachmentMeta[]) => RoomAttachmentMeta[])) => void,
  uploadFailed: string,
): Promise<void> {
  const file = item.file;
  if (!file) return;
  const result = await xhrUploadAttachment({ sessionId, file, fallbackError: uploadFailed });
  if (generation.current !== ticket) return;
  publishUploaded(item.id, file, result, setItems, setMetas);
}

function publishUploaded(
  id: string,
  file: File,
  result: StreamUploadResult,
  setItems: (value: PendingMediaItem[] | ((curr: PendingMediaItem[]) => PendingMediaItem[])) => void,
  setMetas: (value: RoomAttachmentMeta[] | ((curr: RoomAttachmentMeta[]) => RoomAttachmentMeta[])) => void,
): void {
  assertUploadReady(result);
  const meta = metaFromUpload(file, result);
  setMetas((curr) => upsertMeta(curr, meta));
  setItems((curr) => bindUploaded(curr, id, meta));
}

function assertUploadReady(result: StreamUploadResult): void {
  const reason = uploadFailureMessage(result);
  if (reason) throw new Error(reason);
}

function forgetFailedUpload(
  error: unknown,
  item: PendingMediaItem,
  setItems: (value: PendingMediaItem[] | ((curr: PendingMediaItem[]) => PendingMediaItem[])) => void,
  onError: (message: string) => void,
  uploadFailed: string,
): void {
  if (isUploadCanceledError(error)) return;
  setItems((curr) => withoutFailedUpload(curr, item.id, item.previewUrl));
  onError(uploadErrorText(error, uploadFailed));
}

function uploadErrorText(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

function mergeMetas(current: RoomAttachmentMeta[], rows: readonly RoomAttachmentMeta[]): RoomAttachmentMeta[] {
  return rows.reduce(upsertMeta, [...current]);
}

function upsertMeta(rows: RoomAttachmentMeta[], meta: RoomAttachmentMeta): RoomAttachmentMeta[] {
  return [...rows.filter((row) => row.id !== meta.id), meta];
}

function bindUploaded(items: PendingMediaItem[], id: string, meta: RoomAttachmentMeta): PendingMediaItem[] {
  return items.map((item) => boundItem(item, id, meta));
}

function boundItem(item: PendingMediaItem, id: string, meta: RoomAttachmentMeta): PendingMediaItem {
  if (item.id !== id) return item;
  return { ...item, attachmentId: meta.id, imageAssetId: meta.imageAssetId, kind: mediaKindOf(meta.kind, item.kind) };
}
