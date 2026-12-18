import { createHash } from 'node:crypto';
import { constants, copyFileSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { principalFromSession, sameBotPrincipal, type BotPrincipal } from '../bots/bot-identity.js';
import { createId, nowIso } from '../id.js';
import { extensionForMime, nextImageAccessIso, reopenImageAsset } from '../image-assets.js';
import type { AttachmentRecord } from '../ingestion/attachment-ingest-service.js';
import { originalPath } from '../ingestion/ports.js';
import type { SqliteStateStore } from '../storage.js';
import type { AudioPart, ImageAssetRecord, ImagePart, VideoPart } from '../types.js';
import { resolvePathAgainstRoots } from '../workspace/resolve.js';

function resolveEffectiveStateDir(store: SqliteStateStore, stateDir?: string): string | undefined {
  if (stateDir) return stateDir;
  const dbPath = store.dbPath;
  if (!dbPath || dbPath === ':memory:' || dbPath.startsWith('file::memory:')) return undefined;
  return dirname(dbPath);
}

function promoteToHot(store: SqliteStateStore, sessionId: string, image: ImageAssetRecord): ImageAssetRecord {
  const latest = store.getImageAsset(image.id) ?? image;
  return reopenImageAsset(store, sessionId, latest.id)
    ?? store.updateImageAsset(latest.id, { retentionTier: 'hot', lastAccessAt: nextImageAccessIso(latest.lastAccessAt) });
}

function matchesBoundImage(
  asset: ImageAssetRecord,
  sourceImage: ImageAssetRecord,
  sourceAttachmentId?: string
): boolean {
  if (asset.kind !== 'original') return false;
  if (sourceImage.sha256 && asset.sha256 === sourceImage.sha256) return true;
  if (asset.derivedFromIds.includes(sourceImage.id)) return true;
  return Boolean(sourceAttachmentId && asset.derivedFromIds.includes(sourceAttachmentId));
}

function findExistingBoundImage(
  store: SqliteStateStore,
  sourceImage: ImageAssetRecord,
  targetSessionId: string,
  sourceAttachmentId?: string
): ImageAssetRecord | undefined {
  return store.listImageAssetsForSession(targetSessionId).find((asset) =>
    matchesBoundImage(asset, sourceImage, sourceAttachmentId)
  );
}

function derivationLink(sourceImage: ImageAssetRecord, sourceAttachmentId?: string): string[] {
  const ids = [...(sourceImage.derivedFromIds ?? []), sourceImage.id];
  if (sourceAttachmentId) ids.push(sourceAttachmentId);
  return [...new Set(ids)];
}

function discardCopiedFile(copiedAbs: string | undefined): void {
  if (!copiedAbs) return;
  try { unlinkSync(copiedAbs); } catch { /* the caller still surfaces the insert error */ }
}

function resolveImageExtension(sourceImage: ImageAssetRecord): string {
  const fromMime = extensionForMime(sourceImage.mimeType);
  if (fromMime !== 'bin') return fromMime;
  const fromPath = extname(sourceImage.localRelPath).replace(/^\./, '').toLowerCase();
  return /^[a-z0-9]+$/.test(fromPath) ? fromPath : 'bin';
}

function copyRoomImageFile(
  effectiveStateDir: string | undefined,
  sourceRelPath: string,
  targetSessionId: string,
  id: string,
  ext: string
): { localRelPath: string; copiedAbs?: string } {
  if (!effectiveStateDir || !sourceRelPath) return { localRelPath: sourceRelPath };
  const sourceAbs = join(effectiveStateDir, sourceRelPath);
  if (!existsSync(sourceAbs)) return { localRelPath: sourceRelPath };
  const targetDir = join(effectiveStateDir, 'images', targetSessionId);
  const fileName = `${id}.${ext}`;
  const copiedAbs = join(targetDir, fileName);
  mkdirSync(targetDir, { recursive: true });
  copyFileSync(sourceAbs, copiedAbs);
  return { localRelPath: ['images', targetSessionId, fileName].join('/'), copiedAbs };
}

function sessionOwnedByPrincipal(store: SqliteStateStore, principal: BotPrincipal, sessionId: string): boolean {
  const session = store.getSession(sessionId);
  return Boolean(session && sameBotPrincipal(principal, principalFromSession(store, session)));
}

/** Verify both the attachment's uploader session and linked image asset's session belong to the room principal. */
export function isRoomImageAttachmentAllowed(
  store: SqliteStateStore,
  principal: BotPrincipal | undefined,
  attachmentSessionId: string,
  sourceImage: ImageAssetRecord
): boolean {
  if (!principal) return true;
  return sessionOwnedByPrincipal(store, principal, attachmentSessionId)
    && sessionOwnedByPrincipal(store, principal, sourceImage.sessionId);
}

/**
 * Bind a Room image asset to a target session (member Room context or Owner Bot private session).
 * Deduplicates by sha256/derivedFromIds within targetSessionId, promotes assets to hot with a fresh
 * lastAccessAt, and copies the physical file into the target session's images directory so uploader
 * session deletion or retention cooling cannot break the bound copy.
 */
export function bindRoomImageToSession(
  store: SqliteStateStore,
  sourceImage: ImageAssetRecord,
  targetSessionId: string,
  stateDir?: string,
  sourceAttachmentId?: string
): ImageAssetRecord {
  if (sourceImage.sessionId === targetSessionId) {
    return promoteToHot(store, targetSessionId, sourceImage);
  }
  const existing = findExistingBoundImage(store, sourceImage, targetSessionId, sourceAttachmentId);
  if (existing) {
    return promoteToHot(store, targetSessionId, existing);
  }
  const effectiveStateDir = resolveEffectiveStateDir(store, stateDir);
  const id = createId('img');
  const ext = resolveImageExtension(sourceImage);
  const { localRelPath, copiedAbs } = copyRoomImageFile(effectiveStateDir, sourceImage.localRelPath, targetSessionId, id, ext);
  const now = nowIso();
  const derivedFromIds = derivationLink(sourceImage, sourceAttachmentId);
  try {
    return store.createImageAsset({
      ...sourceImage,
      id,
      sessionId: targetSessionId,
      localRelPath,
      retentionTier: 'hot',
      kind: 'original',
      derivedFromIds,
      lastAccessAt: now,
      createdAt: now
    });
  } catch (error) {
    discardCopiedFile(copiedAbs);
    throw error;
  }
}

/** Collect unique attachment IDs across Room messages in chronological seq order. */
export function collectOrderedRoomAttachmentIds(
  messages: ReadonlyArray<{ id: string; seq: number; attachmentIds?: readonly string[] } | undefined>
): string[] {
  const uniqueMessages = new Map<string, { seq: number; attachmentIds?: readonly string[] }>();
  for (const message of messages) {
    if (!message || uniqueMessages.has(message.id)) continue;
    uniqueMessages.set(message.id, message);
  }
  const ordered = [...uniqueMessages.values()].sort((a, b) => a.seq - b.seq);
  const seen = new Set<string>();
  const attachmentIds: string[] = [];
  for (const message of ordered) {
    for (const id of message.attachmentIds ?? []) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      attachmentIds.push(id);
    }
  }
  return attachmentIds;
}

/**
 * Deduplicate image attachments in order, bind each authorized image asset into targetSessionId,
 * and return ready-to-append hot ImageParts.
 */
export function collectBoundRoomImageParts(
  store: SqliteStateStore,
  attachmentIds: readonly string[],
  targetSessionId: string,
  stateDir?: string,
  principal?: BotPrincipal
): ImagePart[] {
  const seenSourceIds = new Set<string>();
  const seenBoundIds = new Set<string>();
  const parts: ImagePart[] = [];
  for (const attachmentId of attachmentIds) {
    const attachment = store.getAttachment(attachmentId);
    const sourceImageId = attachment?.imageAssetId;
    if (!attachment || !sourceImageId || seenSourceIds.has(sourceImageId)) continue;
    seenSourceIds.add(sourceImageId);
    const sourceImage = store.getImageAsset(sourceImageId);
    if (!sourceImage || !isRoomImageAttachmentAllowed(store, principal, attachment.sessionId, sourceImage)) continue;
    const bound = bindRoomImageToSession(store, sourceImage, targetSessionId, stateDir, attachmentId);
    if (seenBoundIds.has(bound.id)) continue;
    seenBoundIds.add(bound.id);
    parts.push({
      type: 'image',
      assetId: bound.id,
      mimeType: bound.mimeType,
      retentionTier: 'hot'
    });
  }
  return parts;
}

function copyRoomAttachment(
  store: SqliteStateStore,
  stateDir: string,
  targetSessionId: string,
  source: AttachmentRecord
): string | undefined {
  if (!source.localRelPath) return undefined;
  if (source.sessionId === targetSessionId) return source.id;
  // Repeated delivery of the same attachment to one member reuses its copy.
  const id = `att_${createHash('sha256').update(JSON.stringify([targetSessionId, source.id])).digest('hex').slice(0, 32)}`;
  const existing = store.getAttachment(id);
  if (existing) return existing.sessionId === targetSessionId && existing.kind === source.kind ? id : undefined;

  const localRelPath = originalPath(targetSessionId, id, source.fileName);
  const roots = [{ alias: 'state', path: stateDir }];
  let destination: string;
  try {
    const origin = resolvePathAgainstRoots(roots, source.localRelPath);
    destination = resolvePathAgainstRoots(roots, localRelPath);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(origin, destination, constants.COPYFILE_FICLONE);
  } catch {
    return undefined;
  }
  try {
    store.createAttachment({
      id,
      sessionId: targetSessionId,
      fileName: source.fileName,
      mimeType: source.mimeType,
      kind: source.kind,
      sourceType: source.sourceType,
      localRelPath,
      sizeBytes: source.sizeBytes,
      status: source.status,
      sha256: source.sha256,
      createdAt: nowIso()
    });
  } catch (error) {
    discardCopiedFile(destination);
    throw error;
  }
  return id;
}

/** Bind authorized audio and video from a Room message to the receiving Bot session. */
export function collectBoundRoomAudioVideoParts(
  store: SqliteStateStore,
  attachmentIds: readonly string[],
  targetSessionId: string,
  principal: BotPrincipal
): Array<AudioPart | VideoPart> {
  const stateDir = resolveEffectiveStateDir(store);
  if (!stateDir || !sessionOwnedByPrincipal(store, principal, targetSessionId)) return [];
  const parts: Array<AudioPart | VideoPart> = [];
  for (const id of new Set(attachmentIds)) {
    const attachment = store.getAttachment(id);
    if (!attachment) continue;
    const type = attachment.kind;
    if (type !== 'audio' && type !== 'video') continue;
    if (!sessionOwnedByPrincipal(store, principal, attachment.sessionId)) continue;
    const assetId = copyRoomAttachment(store, stateDir, targetSessionId, attachment);
    if (!assetId) continue;
    parts.push({
      type,
      assetId,
      mimeType: attachment.mimeType ?? (type === 'audio' ? 'audio/mpeg' : 'video/mp4'),
      sizeBytes: attachment.sizeBytes,
      fileName: attachment.fileName
    });
  }
  return parts;
}
