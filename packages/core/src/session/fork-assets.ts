/**
 * Fork asset inheritance: a child session gets its OWN copies of the images and
 * attachments referenced by the copied history prefix (new ids, files under the
 * child's directories), so deleting the parent never breaks the child.
 * Drafts, post-fork uploads and other sessions' assets are never touched.
 */
import { copyFileSync, mkdirSync, rmdirSync, rmSync } from 'node:fs';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import {
  hasRevokedSharedContext,
  sharedExposureState,
  sharedMessageVisible
} from '../bots/shared-context-isolation.js';
import type { AttachmentRecord } from '../ingestion/attachment-ingest-service.js';
import { createId } from '../id.js';
import type { SqliteStateStore } from '../storage.js';
import type { AudioPart, ImageAssetRecord, MessagePart, VideoPart } from '../types.js';
import type { SurfaceNode } from './surface-invariants.js';

export interface ForkAssetsHost {
  store: SqliteStateStore;
  stateDir: string;
}

export interface ForkAssetsResult {
  images: number;
  attachments: number;
}

interface Referenced {
  imageIds: Set<string>;
  attachmentIds: Set<string>;
}

interface IdMaps {
  images: Map<string, string>;
  attachments: Map<string, AttachmentRecord>;
}

function isForkMediaPart(part: MessagePart): part is AudioPart | VideoPart {
  return part.type === 'audio' || part.type === 'video';
}

function collectPart(part: MessagePart, out: Referenced): void {
  if (part.type === 'image') out.imageIds.add(part.assetId);
  if (isForkMediaPart(part)) out.attachmentIds.add(part.assetId);
  if (part.type !== 'text') return;
  for (const ref of part.attachmentRefs ?? []) out.attachmentIds.add(ref.id);
}

/** Collect every image asset id and attachment id referenced by message parts. */
export function referencedAssetIds(partLists: MessagePart[][]): Referenced {
  const out: Referenced = { imageIds: new Set(), attachmentIds: new Set() };
  for (const part of partLists.flat()) collectPart(part, out);
  return out;
}

function remapMediaPart(part: AudioPart | VideoPart, maps: IdMaps): AudioPart | VideoPart | undefined {
  const attachment = maps.attachments.get(part.assetId);
  if (attachment?.kind !== part.type || !attachment.localRelPath) return undefined;
  return attachment.id === part.assetId ? part : { ...part, assetId: attachment.id };
}

function remapPart(part: MessagePart, maps: IdMaps): MessagePart | undefined {
  if (isForkMediaPart(part)) return remapMediaPart(part, maps);
  if (part.type === 'image') {
    const assetId = maps.images.get(part.assetId);
    return assetId ? { ...part, assetId } : part;
  }
  if (part.type !== 'text' || !part.attachmentRefs) return part;
  const attachmentRefs = part.attachmentRefs.map((ref) => {
    const id = maps.attachments.get(ref.id)?.id;
    return id && id !== ref.id ? { ...ref, id } : ref;
  });
  return attachmentRefs.some((ref, i) => ref !== part.attachmentRefs![i]) ? { ...part, attachmentRefs } : part;
}

/** Rewrite fork references, dropping audio and video that could not be rebound. */
export function remapParts(parts: MessagePart[], maps: IdMaps): MessagePart[] {
  return parts.flatMap((part) => remapPart(part, maps) ?? []);
}

function insideState(stateDir: string, rel: string): string | undefined {
  const root = resolve(stateDir);
  const abs = resolve(root, rel);
  return abs.startsWith(root + sep) ? abs : undefined;
}

/** Copy one state-dir file; false when the source is missing or escapes stateDir. */
function copyStateFile(stateDir: string, fromRel: string, toRel: string, copiedFiles?: string[]): boolean {
  const from = insideState(stateDir, fromRel);
  const to = insideState(stateDir, toRel);
  if (!from || !to) return false;
  try {
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
    copiedFiles?.push(to);
    return true;
  } catch {
    tryRemoveEmptyDir(dirname(to));
    return false;
  }
}

function tryRemoveEmptyDir(dir: string): void {
  try {
    rmdirSync(dir);
  } catch {
    // Directory is non-empty or already removed.
  }
}

function cleanupCopiedFiles(copiedFiles: readonly string[]): void {
  for (const abs of copiedFiles) {
    try {
      rmSync(abs, { force: true });
    } catch {
      // Best-effort rollback cleanup.
    }
    tryRemoveEmptyDir(dirname(abs));
  }
}

function planImage(
  host: ForkAssetsHost,
  parentId: string,
  childId: string,
  id: string,
  copiedFiles?: string[]
): ImageAssetRecord | undefined {
  const asset = host.store.getImageAsset(id);
  if (!asset || asset.sessionId !== parentId) return undefined;
  const newId = createId('img');
  const rel = join('images', childId, `${newId}${extname(asset.localRelPath)}`).split(sep).join('/');
  if (!copyStateFile(host.stateDir, asset.localRelPath, rel, copiedFiles)) return undefined;
  return { ...asset, id: newId, sessionId: childId, localRelPath: rel };
}

function copyAttachmentFile(
  stateDir: string,
  childId: string,
  newId: string,
  localRelPath: string | undefined,
  copiedFiles?: string[]
): string | undefined {
  if (!localRelPath) return undefined;
  const rel = join('attachments', childId, newId, basename(localRelPath)).split(sep).join('/');
  return copyStateFile(stateDir, localRelPath, rel, copiedFiles) ? rel : undefined;
}

function planAttachment(
  host: ForkAssetsHost,
  childId: string,
  row: AttachmentRecord,
  images: Map<string, string>,
  copiedFiles?: string[]
): AttachmentRecord | undefined {
  const newId = createId('att');
  const localRelPath = copyAttachmentFile(host.stateDir, childId, newId, row.localRelPath, copiedFiles);
  if ((row.kind === 'audio' || row.kind === 'video') && !localRelPath) return undefined;
  const linked = row.imageAssetId ? images.get(row.imageAssetId) : undefined;
  return { ...row, id: newId, sessionId: childId, localRelPath, imageAssetId: linked ?? row.imageAssetId };
}

function referencedAttachments(
  host: ForkAssetsHost,
  parentId: string,
  childId: string,
  ids: Set<string>,
  alreadyBound: Map<string, AttachmentRecord>
): AttachmentRecord[] {
  const rows: AttachmentRecord[] = [];
  for (const id of ids) {
    const row = host.store.getAttachment(id);
    if (row?.sessionId === parentId) rows.push(row);
    if (row?.sessionId === childId) alreadyBound.set(id, row);
  }
  return rows;
}

function planAll(
  host: ForkAssetsHost,
  parentId: string,
  childId: string,
  refs: Referenced,
  copiedFiles?: string[]
) {
  const maps: IdMaps = { images: new Map(), attachments: new Map() };
  const rows = referencedAttachments(host, parentId, childId, refs.attachmentIds, maps.attachments);
  const imageIds = new Set(refs.imageIds);
  for (const row of rows) if (row.imageAssetId) imageIds.add(row.imageAssetId);
  const images: ImageAssetRecord[] = [];
  for (const id of imageIds) {
    const clone = planImage(host, parentId, childId, id, copiedFiles);
    if (!clone) continue;
    images.push(clone);
    maps.images.set(id, clone.id);
  }
  const attachments: AttachmentRecord[] = [];
  for (const row of rows) {
    const clone = planAttachment(host, childId, row, maps.images, copiedFiles);
    if (!clone) continue;
    attachments.push(clone);
    maps.attachments.set(row.id, clone);
  }
  return { images, attachments, maps };
}

function cleanupChildFiles(stateDir: string, childId: string, copiedFiles: readonly string[] = []): void {
  cleanupCopiedFiles(copiedFiles);
  for (const dir of ['images', 'attachments']) {
    const abs = insideState(stateDir, join(dir, childId));
    if (abs) tryRemoveEmptyDir(abs);
  }
}

function rewriteForkNode(host: ForkAssetsHost, childId: string, node: SurfaceNode, maps: IdMaps): void {
  const parts = node.surfaceOp === 'append'
    ? remapParts(node.parts, maps)
    : node.parts.flatMap((part) => isForkMediaPart(part) ? (remapMediaPart(part, maps) ?? []) : part);
  if (parts.length === node.parts.length && parts.every((part, i) => part === node.parts[i])) return;
  if (node.surfaceOp === 'append') {
    host.store.rewriteMessageParts(childId, node.id, parts);
  } else {
    // Replacement nodes keep their WAL boundaries and indexed text when only media changes.
    host.store.db.prepare("UPDATE session_messages SET parts_json = ? WHERE session_id = ? AND id = ? AND surface_op = 'replace'")
      .run(JSON.stringify(parts), childId, node.id);
  }
}

function writeForkPlan(
  host: ForkAssetsHost,
  childId: string,
  nodes: SurfaceNode[],
  plan: ReturnType<typeof planAll>
): void {
  for (const image of plan.images) host.store.createImageAsset(image);
  for (const row of plan.attachments) host.store.createAttachment(row);
  for (const node of nodes) rewriteForkNode(host, childId, node, plan.maps);
}

function partMentionsImage(store: SqliteStateStore, part: MessagePart, imageId: string): boolean {
  if (part.type === 'image') return part.assetId === imageId;
  if (part.type !== 'text') return false;
  return (part.attachmentRefs ?? []).some((ref) => store.getAttachment(ref.id)?.imageAssetId === imageId);
}

function readSeedSeq(store: SqliteStateStore, childId: string): number | undefined {
  const raw = store.getSession(childId)?.metadata?.seedSeq;
  return typeof raw === 'number' && Number.isSafeInteger(raw) ? raw : undefined;
}

function inCopiedPrefix(node: SurfaceNode, seedSeq: number | undefined): boolean {
  return node.surfaceOp !== 'hide' && (seedSeq === undefined || node.seq <= seedSeq);
}

function nodeMentionsImage(store: SqliteStateStore, node: SurfaceNode, imageId: string): boolean {
  return node.parts.some((part) => partMentionsImage(store, part, imageId));
}

function prefixNodesForImage(
  store: SqliteStateStore,
  nodes: readonly SurfaceNode[],
  seedSeq: number | undefined,
  imageId: string
): SurfaceNode[] {
  return nodes.filter((node) => inCopiedPrefix(node, seedSeq) && nodeMentionsImage(store, node, imageId));
}

function emptyDerivedBlocked(
  store: SqliteStateStore,
  parentId: string,
  childId: string,
  nodes: readonly SurfaceNode[],
  seedSeq: number | undefined
): boolean {
  if (hasRevokedSharedContext(store, parentId) || hasRevokedSharedContext(store, childId)) return true;
  if (sharedExposureState(store, parentId).active) return true;
  return seedSeq !== undefined && nodes.some((node) => node.surfaceOp !== 'hide' && node.seq > seedSeq);
}

function nodeAllowedForFork(
  store: SqliteStateStore,
  parentId: string,
  childId: string,
  parentActiveFrom: number | undefined,
  node: SurfaceNode
): boolean {
  if (parentActiveFrom !== undefined && node.seq >= parentActiveFrom) return false;
  return sharedMessageVisible(store, parentId, node) && sharedMessageVisible(store, childId, node);
}

function derivedIdAllowed(
  store: SqliteStateStore,
  parentId: string,
  childId: string,
  nodes: readonly SurfaceNode[],
  seedSeq: number | undefined,
  parentActiveFrom: number | undefined,
  imageId: string
): boolean {
  const refs = prefixNodesForImage(store, nodes, seedSeq, imageId);
  if (refs.length === 0) return false;
  return refs.every((node) => nodeAllowedForFork(store, parentId, childId, parentActiveFrom, node));
}

function contactSheetBlocked(
  store: SqliteStateStore,
  parentId: string,
  childId: string,
  sheet: ImageAssetRecord
): boolean {
  const ids = Array.isArray(sheet.derivedFromIds) ? sheet.derivedFromIds : [];
  const nodes = store.listSurfaceNodes(parentId);
  const seedSeq = readSeedSeq(store, childId);
  if (ids.length === 0) return emptyDerivedBlocked(store, parentId, childId, nodes, seedSeq);
  const parentActiveFrom = sharedExposureState(store, parentId).active?.fromSeq;
  return ids.some((id) => !derivedIdAllowed(store, parentId, childId, nodes, seedSeq, parentActiveFrom, id));
}

function parentContactSheet(host: ForkAssetsHost, parentId: string): ImageAssetRecord | undefined {
  const raw = host.store.getSession(parentId)?.metadata?.imageWarmContactAssetId;
  if (typeof raw !== 'string' || !raw) return undefined;
  const asset = host.store.getImageAsset(raw);
  if (!asset || asset.sessionId !== parentId) return undefined;
  return asset;
}

function linkedChildContact(host: ForkAssetsHost, childId: string): string | undefined {
  const raw = host.store.getSession(childId)?.metadata?.imageWarmContactAssetId;
  if (typeof raw !== 'string' || !raw) return undefined;
  const asset = host.store.getImageAsset(raw);
  return asset?.sessionId === childId ? asset.id : undefined;
}

function remapDerivedIds(ids: readonly string[] | undefined, imageMap: ReadonlyMap<string, string>): string[] {
  return (Array.isArray(ids) ? ids : []).map((id) => imageMap.get(id) ?? id);
}

function cloneContactFile(
  host: ForkAssetsHost,
  childId: string,
  sheet: ImageAssetRecord,
  imageMap: ReadonlyMap<string, string>,
  copiedFiles?: string[]
): string | undefined {
  const child = host.store.getSession(childId);
  if (!child) return undefined;
  const newId = createId('img');
  const rel = join('images', childId, `${newId}${extname(sheet.localRelPath)}`).split(sep).join('/');
  const localCopied: string[] = [];
  if (!copyStateFile(host.stateDir, sheet.localRelPath, rel, localCopied)) return undefined;
  copiedFiles?.push(...localCopied);
  try {
    return host.store.transaction(() => {
      const created = host.store.createImageAsset({
        ...sheet,
        id: newId,
        sessionId: childId,
        localRelPath: rel,
        derivedFromIds: remapDerivedIds(sheet.derivedFromIds, imageMap)
      });
      host.store.updateSession(childId, {
        metadata: { ...(child.metadata ?? {}), imageWarmContactAssetId: created.id }
      });
      return created.id;
    });
  } catch (err) {
    cleanupCopiedFiles(localCopied);
    throw err;
  }
}

function inheritWarmContactSheetInternal(
  host: ForkAssetsHost,
  parentId: string,
  childId: string,
  imageMap: ReadonlyMap<string, string>,
  copiedFiles?: string[]
): string | undefined {
  const existing = linkedChildContact(host, childId);
  if (existing) return existing;
  const sheet = parentContactSheet(host, parentId);
  if (!sheet || contactSheetBlocked(host.store, parentId, childId, sheet)) return undefined;
  return cloneContactFile(host, childId, sheet, imageMap, copiedFiles);
}

/** Copy a parent warm contact sheet when every source is visible in the copied prefix for both parent and child. */
export function inheritWarmContactSheet(
  host: ForkAssetsHost,
  parentId: string,
  childId: string,
  imageMap: ReadonlyMap<string, string> = new Map()
): string | undefined {
  return inheritWarmContactSheetInternal(host, parentId, childId, imageMap);
}

/**
 * Clone the parent assets referenced by the child's visible copied messages. Child DB rows and
 * message references are written in one transaction; files are copied beforehand and
 * removed again if any write fails. Hidden or revoked messages do not contribute assets.
 */
export function cloneForkAssets(host: ForkAssetsHost, parentId: string, childId: string): ForkAssetsResult {
  const copiedFiles: string[] = [];
  try {
    const nodes = host.store.listSurfaceNodes(childId).filter((node) => node.surfaceOp !== 'hide');
    const visible = nodes.filter((node) => sharedMessageVisible(host.store, childId, node));
    const refs = referencedAssetIds(visible.map((node) =>
      node.surfaceOp === 'append' ? node.parts : node.parts.filter(isForkMediaPart)
    ));
    const planned = planAll(host, parentId, childId, refs, copiedFiles);
    host.store.transaction(() => {
      writeForkPlan(host, childId, nodes, planned);
      inheritWarmContactSheetInternal(host, parentId, childId, planned.maps.images, copiedFiles);
    });
    return { images: planned.images.length, attachments: planned.attachments.length };
  } catch (err) {
    cleanupChildFiles(host.stateDir, childId, copiedFiles);
    throw err;
  }
}
