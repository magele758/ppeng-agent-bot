import { roomAttachmentUrl } from '../../lib/api.ts';
import { roomComposerDisabled } from '../../lib/group-chat-view.ts';
import { chatImageSrc } from '../../lib/chat-images.ts';
import { pastedComposerFiles, type PastedDataLike } from '../../lib/composer-paste.ts';
import { classifyFileMediaKind, isAcceptedMediaFile } from '../../lib/media-utils.ts';
import type { AudioPart, BotRoomMediaPart, VideoPart } from '../../lib/types.ts';
import { mediaPreviewUrl, releasePreviewUrl } from '../lite/lite-media-draft.ts';

export const ROOM_MEDIA_LIMIT = 20;

export interface RoomAttachmentMeta {
  id: string;
  fileName?: string;
  kind?: string;
  mimeType?: string;
  imageAssetId?: string;
}

export interface RoomMediaView {
  id: string;
  kind: 'image' | 'audio' | 'video' | 'file';
  name: string;
  mimeType: string;
  src: string;
}

export interface RoomMediaPick {
  accepted: File[];
  overflow: boolean;
}

export function keepGroupDrag(event: { preventDefault(): void; dataTransfer?: DataTransfer | null }): void {
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
}

export function releaseMediaPreviews(items: readonly { previewUrl?: string }[]): void {
  for (const item of items) releasePreviewUrl(item.previewUrl);
}

export function hostUploadSessionId(
  room: { hostBotId: string } | null,
  bots: readonly { id: string; canonicalSessionId: string }[],
): string {
  const hostId = room?.hostBotId ?? '';
  if (!hostId) return '';
  return bots.find((bot) => bot.id === hostId)?.canonicalSessionId ?? '';
}

export function groupComposerLocked(room: { status: string } | null, busy: boolean): boolean {
  if (busy || !room) return true;
  return room.status !== 'active';
}

export function groupSendBlocked(busy: boolean, items: readonly { attachmentId?: string }[]): boolean {
  if (busy) return true;
  return roomMediaUploading(items);
}

export function roomMediaUploading(items: readonly { attachmentId?: string }[]): boolean {
  return items.some((item) => !item.attachmentId);
}

export function groupComposerSendDisabled(
  room: { status: string } | null,
  busy: boolean,
  text: string,
  contextCount: number,
  items: readonly { attachmentId?: string }[],
  uploading: boolean,
): boolean {
  if (uploading) return true;
  return roomComposerDisabled(room, groupSendBlocked(busy, items), text, groupHasExtras(contextCount, items));
}

export function groupHasExtras(contextCount: number, items: readonly unknown[]): boolean {
  if (contextCount > 0) return true;
  return items.length > 0;
}

export function groupAttachmentFields(ids: readonly string[]): { attachmentIds: string[] } | Record<string, never> {
  if (ids.length === 0) return {};
  return { attachmentIds: [...ids] };
}

export function attachmentIdsOf(items: readonly { attachmentId?: string }[]): string[] {
  return items.map((item) => item.attachmentId ?? '').filter(Boolean);
}

export function takeRoomMediaFiles(current: number, files: readonly File[]): RoomMediaPick {
  const room = Math.max(0, ROOM_MEDIA_LIMIT - current);
  const media = files.filter(isAcceptedMediaFile);
  if (media.length <= room) return { accepted: media, overflow: false };
  return { accepted: media.slice(0, room), overflow: true };
}

export function pastedGroupFiles(data: PastedDataLike | null | undefined): File[] {
  return pastedComposerFiles(data).filter(isAcceptedMediaFile);
}

export function mediaFilesFromDrop(event: { preventDefault(): void; dataTransfer?: DataTransfer | null }): File[] {
  event.preventDefault();
  const transfer = event.dataTransfer;
  if (!transfer) return [];
  return Array.from(transfer.files).filter(isAcceptedMediaFile);
}

export function catalogFromList(rows: readonly RoomAttachmentMeta[]): Map<string, RoomAttachmentMeta> {
  return new Map(rows.map((row) => [row.id, row]));
}

export function roomMessageParts(
  message: { mediaParts?: readonly BotRoomMediaPart[]; parts?: readonly BotRoomMediaPart[] },
): readonly BotRoomMediaPart[] | undefined {
  if (hasMediaParts(message.mediaParts)) return message.mediaParts;
  return message.parts;
}

export function bubbleMediaViews(
  roomId: string,
  sessionId: string,
  ids: readonly string[] | undefined,
  parts: readonly BotRoomMediaPart[] | undefined,
  catalog: ReadonlyMap<string, RoomAttachmentMeta>,
): RoomMediaView[] {
  const clips = viewsFromMediaParts(roomId, parts);
  const catalogViews = roomMediaViews(roomId, sessionId, ids, catalog);
  if (clips.length === 0) return catalogViews;
  return mergeRoomViews(clips, catalogViews);
}

export function withoutFailedUpload<T extends { id: string }>(
  items: readonly T[],
  failedId: string,
  previewUrl?: string,
): T[] {
  releasePreviewUrl(previewUrl);
  return items.filter((item) => item.id !== failedId);
}

export function roomMediaViews(
  roomId: string,
  sessionId: string,
  ids: readonly string[] | undefined,
  catalog: ReadonlyMap<string, RoomAttachmentMeta>,
): RoomMediaView[] {
  return (ids ?? []).map((id) => roomMediaView(roomId, sessionId, id, catalog.get(id)));
}

export function playablePart(view: RoomMediaView): AudioPart | VideoPart | null {
  if (view.kind === 'audio') return { type: 'audio', assetId: view.id, mimeType: view.mimeType, fileName: view.name };
  if (view.kind === 'video') return { type: 'video', assetId: view.id, mimeType: view.mimeType, fileName: view.name };
  return null;
}

export function playerSession(sessionId: string, roomId: string): string {
  if (sessionId) return sessionId;
  return roomId;
}

export function metaFromUpload(file: File, result: { attachment: RoomAttachmentMeta & { id: string; fileName?: string; kind?: string; imageAssetId?: string }; imageAsset?: { id: string } }): RoomAttachmentMeta {
  return {
    id: result.attachment.id,
    fileName: result.attachment.fileName || file.name,
    kind: result.attachment.kind || classifyFileMediaKind(file),
    mimeType: file.type,
    imageAssetId: result.imageAsset?.id || result.attachment.imageAssetId,
  };
}

export function stageRoomFile(file: File): { id: string; kind: 'image' | 'audio' | 'video'; name: string; sizeBytes: number; previewUrl?: string; file: File } {
  const kind = previewKind(classifyFileMediaKind(file));
  return {
    id: crypto.randomUUID(),
    kind,
    name: file.name,
    sizeBytes: file.size,
    previewUrl: mediaPreviewUrl(file, kind),
    file,
  };
}

export function mediaKindOf(kind: string | undefined, fallback: 'image' | 'audio' | 'video'): 'image' | 'audio' | 'video' {
  if (kind === 'audio' || kind === 'video' || kind === 'image') return kind;
  return fallback;
}

function previewKind(kind: string): 'image' | 'audio' | 'video' {
  return mediaKindOf(kind, 'image');
}

function roomMediaView(
  roomId: string,
  sessionId: string,
  id: string,
  meta: RoomAttachmentMeta | undefined,
): RoomMediaView {
  const kind = knownKind(meta);
  return {
    id,
    kind,
    name: meta?.fileName || id,
    mimeType: meta?.mimeType || defaultMime(kind),
    src: mediaSrc(roomId, sessionId, id, meta),
  };
}

function knownKind(meta: RoomAttachmentMeta | undefined): RoomMediaView['kind'] {
  if (meta?.kind === 'audio') return 'audio';
  if (meta?.kind === 'video') return 'video';
  if (meta?.kind === 'image') return 'image';
  return 'file';
}

function defaultMime(kind: RoomMediaView['kind']): string {
  if (kind === 'audio') return 'audio/webm';
  if (kind === 'video') return 'video/mp4';
  if (kind === 'image') return 'image/png';
  return 'application/octet-stream';
}

function mediaSrc(roomId: string, sessionId: string, id: string, meta: RoomAttachmentMeta | undefined): string {
  if (meta?.imageAssetId && sessionId) return chatImageSrc(sessionId, meta.imageAssetId);
  return roomAttachmentUrl(roomId, id);
}

function hasMediaParts(parts: readonly BotRoomMediaPart[] | undefined): parts is readonly BotRoomMediaPart[] {
  if (!parts) return false;
  return parts.length > 0;
}

function viewsFromMediaParts(roomId: string, parts: readonly BotRoomMediaPart[] | undefined): RoomMediaView[] {
  return listedParts(parts).flatMap((part) => clipView(roomId, part));
}

function listedParts(parts: readonly BotRoomMediaPart[] | undefined): readonly BotRoomMediaPart[] {
  if (!parts) return [];
  return parts;
}

function clipView(roomId: string, part: BotRoomMediaPart): RoomMediaView[] {
  if (!isAvPart(part)) return [];
  return clipViewFor(roomId, part);
}

function isAvPart(part: BotRoomMediaPart): boolean {
  if (part.type === 'audio') return true;
  return part.type === 'video';
}

function clipViewFor(roomId: string, part: BotRoomMediaPart): RoomMediaView[] {
  const assetId = part.assetId.trim();
  if (!assetId) return [];
  return [avRoomView(roomId, part, assetId)];
}

function avKind(type: string): 'audio' | 'video' {
  if (type === 'video') return 'video';
  return 'audio';
}

function avRoomView(roomId: string, part: BotRoomMediaPart, assetId: string): RoomMediaView {
  const kind = avKind(part.type);
  return {
    id: assetId,
    kind,
    name: part.fileName || assetId,
    mimeType: part.mimeType || defaultMime(kind),
    src: roomAttachmentUrl(roomId, assetId),
  };
}

function mergeRoomViews(clips: RoomMediaView[], catalogViews: RoomMediaView[]): RoomMediaView[] {
  const covered = new Set(clips.map((view) => view.id));
  return clips.concat(catalogViews.filter((view) => keepUncoveredImage(covered, view)));
}

function keepUncoveredImage(covered: Set<string>, view: RoomMediaView): boolean {
  if (covered.has(view.id)) return false;
  return view.kind === 'image';
}
