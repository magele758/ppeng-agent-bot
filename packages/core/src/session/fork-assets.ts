/**
 * Fork asset inheritance: a child session gets its OWN copies of the images and
 * attachments referenced by the copied history prefix (new ids, files under the
 * child's directories), so deleting the parent never breaks the child.
 * Drafts, post-fork uploads and other sessions' assets are never touched.
 */
import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import type { AttachmentRecord } from '../ingestion/attachment-ingest-service.js';
import { createId } from '../id.js';
import type { SqliteStateStore } from '../storage.js';
import type { ImageAssetRecord, MessagePart } from '../types.js';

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
  attachments: Map<string, string>;
}

function collectPart(part: MessagePart, out: Referenced): void {
  if (part.type === 'image') out.imageIds.add(part.assetId);
  if (part.type !== 'text') return;
  for (const ref of part.attachmentRefs ?? []) out.attachmentIds.add(ref.id);
}

/** Collect every image asset id and attachment id referenced by message parts. */
export function referencedAssetIds(partLists: MessagePart[][]): Referenced {
  const out: Referenced = { imageIds: new Set(), attachmentIds: new Set() };
  for (const part of partLists.flat()) collectPart(part, out);
  return out;
}

function remapPart(part: MessagePart, maps: IdMaps): MessagePart {
  if (part.type === 'image') return { ...part, assetId: maps.images.get(part.assetId) ?? part.assetId };
  if (part.type !== 'text' || !part.attachmentRefs) return part;
  const attachmentRefs = part.attachmentRefs.map((ref) => ({ ...ref, id: maps.attachments.get(ref.id) ?? ref.id }));
  return { ...part, attachmentRefs };
}

/** Rewrite image/attachment references through the id maps (unmapped ids are left as-is). */
export function remapParts(parts: MessagePart[], maps: IdMaps): MessagePart[] {
  return parts.map((part) => remapPart(part, maps));
}

function insideState(stateDir: string, rel: string): string | undefined {
  const root = resolve(stateDir);
  const abs = resolve(root, rel);
  return abs.startsWith(root + sep) ? abs : undefined;
}

/** Copy one state-dir file; false when the source is missing or escapes stateDir. */
function copyStateFile(stateDir: string, fromRel: string, toRel: string): boolean {
  const from = insideState(stateDir, fromRel);
  const to = insideState(stateDir, toRel);
  if (!from || !to) return false;
  try {
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
    return true;
  } catch {
    return false;
  }
}

function planImage(host: ForkAssetsHost, parentId: string, childId: string, id: string): ImageAssetRecord | undefined {
  const asset = host.store.getImageAsset(id);
  if (!asset || asset.sessionId !== parentId) return undefined;
  const newId = createId('img');
  const rel = join('images', childId, `${newId}${extname(asset.localRelPath)}`).split(sep).join('/');
  if (!copyStateFile(host.stateDir, asset.localRelPath, rel)) return undefined;
  return { ...asset, id: newId, sessionId: childId, localRelPath: rel };
}

function planAttachment(
  host: ForkAssetsHost,
  parentId: string,
  childId: string,
  row: AttachmentRecord,
  images: Map<string, string>
): AttachmentRecord {
  const newId = createId('att');
  const rel = row.localRelPath
    ? join('attachments', childId, newId, basename(row.localRelPath)).split(sep).join('/')
    : undefined;
  const copied = row.localRelPath && rel ? copyStateFile(host.stateDir, row.localRelPath, rel) : false;
  const linked = row.imageAssetId ? images.get(row.imageAssetId) : undefined;
  return { ...row, id: newId, sessionId: childId, localRelPath: copied ? rel : undefined, imageAssetId: linked ?? row.imageAssetId };
}

function parentAttachments(host: ForkAssetsHost, parentId: string, ids: Set<string>): AttachmentRecord[] {
  const rows: AttachmentRecord[] = [];
  for (const id of ids) {
    const row = host.store.getAttachment(id);
    if (row && row.sessionId === parentId) rows.push(row);
  }
  return rows;
}

function planAll(host: ForkAssetsHost, parentId: string, childId: string, refs: Referenced) {
  const rows = parentAttachments(host, parentId, refs.attachmentIds);
  const imageIds = new Set(refs.imageIds);
  for (const row of rows) if (row.imageAssetId) imageIds.add(row.imageAssetId);
  const images: ImageAssetRecord[] = [];
  const maps: IdMaps = { images: new Map(), attachments: new Map() };
  for (const id of imageIds) {
    const clone = planImage(host, parentId, childId, id);
    if (!clone) continue;
    images.push(clone);
    maps.images.set(id, clone.id);
  }
  const attachments = rows.map((row) => planAttachment(host, parentId, childId, row, maps.images));
  rows.forEach((row, i) => maps.attachments.set(row.id, attachments[i]!.id));
  return { images, attachments, maps };
}

function cleanupChildFiles(stateDir: string, childId: string): void {
  for (const dir of ['images', 'attachments']) {
    const abs = insideState(stateDir, join(dir, childId));
    if (abs) rmSync(abs, { recursive: true, force: true });
  }
}

/**
 * Clone the parent assets referenced by the child's copied messages. Child DB rows and
 * message references are written in one transaction; files are copied beforehand and
 * removed again if the transaction fails.
 */
export function cloneForkAssets(host: ForkAssetsHost, parentId: string, childId: string): ForkAssetsResult {
  const nodes = host.store.listSurfaceNodes(childId).filter((n) => n.surfaceOp === 'append');
  const refs = referencedAssetIds(nodes.map((n) => n.parts));
  if (refs.imageIds.size + refs.attachmentIds.size === 0) return { images: 0, attachments: 0 };
  const plan = planAll(host, parentId, childId, refs);
  try {
    host.store.transaction(() => {
      for (const image of plan.images) host.store.createImageAsset(image);
      for (const row of plan.attachments) host.store.createAttachment(row);
      for (const node of nodes) host.store.rewriteMessageParts(childId, node.id, remapParts(node.parts, plan.maps));
    });
  } catch (err) {
    cleanupChildFiles(host.stateDir, childId);
    throw err;
  }
  return { images: plan.images.length, attachments: plan.attachments.length };
}
