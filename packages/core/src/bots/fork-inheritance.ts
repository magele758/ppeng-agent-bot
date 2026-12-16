/**
 * Shared spawn binding for concurrent, delegated, and steering children.
 * Copies retrieval scope only. The opening message stays the task text plus
 * image and attachment references; skill bodies, file bodies, and the parent
 * transcript are not pasted into that text.
 */

import { copyFileSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { basename, dirname, extname, resolve, sep } from 'node:path';
import { createId, nowIso } from '../id.js';
import type { AttachmentRecord } from '../ingestion/attachment-ingest-service.js';
import type { ImageAssetRecord, ImagePart, MessagePart, SessionMessage, TextPart } from '../types.js';
import { requestedSkillNames, skillScopeFromMetadata } from '../runtime/run-profile.js';
import { PARENT_CONTEXT_GRAPH_ID_KEY } from '../session/bot-context-graph.js';
import { inheritWorkspaceBinding } from '../workspace/index.js';

const FENCE_BLOCK = /«external [\s\S]*?«end external»/g;

export interface ImageBindStore {
  getImageAsset(id: string): ImageAssetRecord | undefined;
  createImageAsset(asset: ImageAssetRecord): ImageAssetRecord;
  getAttachment?(id: string): AttachmentRecord | { sessionId: string; imageAssetId?: string } | undefined;
  createAttachment?(record: AttachmentRecord): AttachmentRecord;
  readonly dbPath?: string;
}

/** Task text with attachment fences removed so file bodies stay out of the prompt. */
export function visibleTaskText(text: string): string {
  return text.replace(FENCE_BLOCK, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Workspace binding, explicit skillScope, requested skill names, and an explicit
 * optional-tool-group selection. Missing keys stay missing so a child does not
 * invent a narrower or wider default than the parent session.
 */
export function inheritForkRetrievalMetadata(
  metadata: Record<string, unknown> | undefined
): Record<string, unknown> {
  const patch: Record<string, unknown> = { ...inheritWorkspaceBinding(metadata) };
  if (!metadata) return patch;
  if (metadata.skillScope != null || metadata.skill_scope != null) {
    patch.skillScope = skillScopeFromMetadata(metadata);
  }
  const requested = requestedSkillNames(metadata);
  if (requested.length > 0) patch.requestedSkills = requested;
  if (Object.prototype.hasOwnProperty.call(metadata, 'enabledOptionalToolGroups')) {
    const raw = metadata.enabledOptionalToolGroups;
    patch.enabledOptionalToolGroups = Array.isArray(raw)
      ? raw
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .map((item) => item.trim())
      : [];
  }
  const parentContextGraphId = metadata[PARENT_CONTEXT_GRAPH_ID_KEY];
  if (typeof parentContextGraphId === 'string' && parentContextGraphId.trim()) {
    patch[PARENT_CONTEXT_GRAPH_ID_KEY] = parentContextGraphId;
  }
  return patch;
}

function copySources(parts: readonly MessagePart[] | undefined): TextPart['contextSources'] {
  const sources: NonNullable<TextPart['contextSources']> = [];
  for (const part of parts ?? []) {
    if (part.type !== 'text' || !part.contextSources?.length) continue;
    for (const source of part.contextSources) {
      if (sources.length >= 20) return sources;
      if (source.kind === 'file') {
        sources.push({ kind: 'file', name: source.name, text: source.text });
      } else {
        sources.push({
          kind: 'folder',
          name: source.name,
          entries: source.entries.map((entry) => ({ path: entry.path, text: entry.text }))
        });
      }
    }
  }
  return sources;
}

function copyImagePart(part: ImagePart): ImagePart {
  return {
    type: 'image',
    assetId: part.assetId,
    mimeType: part.mimeType,
    ...(part.alt ? { alt: part.alt } : {}),
    ...(part.sourceUrl ? { sourceUrl: part.sourceUrl } : {}),
    ...(part.retentionTier ? { retentionTier: part.retentionTier } : {})
  };
}

function copyAttachmentRefs(parts: readonly MessagePart[] | undefined): NonNullable<TextPart['attachmentRefs']> {
  const refs: NonNullable<TextPart['attachmentRefs']> = [];
  for (const part of parts ?? []) {
    if (part.type !== 'text' || !part.attachmentRefs?.length) continue;
    for (const ref of part.attachmentRefs) {
      if (refs.length >= 20) return refs;
      refs.push({ id: ref.id, name: ref.name });
    }
  }
  return refs;
}

/** Task text, attachment references, and image parts. Fence text is not copied. */
export function forkOpeningParts(taskText: string, triggerParts?: readonly MessagePart[]): MessagePart[] {
  const text = visibleTaskText(taskText);
  const sources = copySources(triggerParts) ?? [];
  const refs = copyAttachmentRefs(triggerParts);
  const images = (triggerParts ?? [])
    .filter((part): part is ImagePart => part.type === 'image')
    .map(copyImagePart);
  const parts: MessagePart[] = [];
  if (text || sources.length > 0 || refs.length > 0) {
    const carrier: TextPart = { type: 'text', text: text || '(attachment)' };
    if (sources.length > 0) carrier.contextSources = sources;
    if (refs.length > 0) carrier.attachmentRefs = refs;
    parts.push(carrier);
  }
  parts.push(...images);
  if (parts.length === 0) parts.push({ type: 'text', text });
  return parts;
}

export function latestUserTriggerParts(messages: readonly SessionMessage[]): MessagePart[] | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === 'user') return message.parts;
  }
  return undefined;
}

function resolveImageStateDir(store: ImageBindStore, stateDir?: string): string | undefined {
  if (stateDir) return stateDir;
  if (store.dbPath && store.dbPath !== ':memory:') return dirname(store.dbPath);
  return undefined;
}

function copyImageFile(stateDir: string, sourceRel: string, destRel: string): boolean {
  const root = resolve(stateDir);
  const prefix = root.endsWith(sep) ? root : root + sep;
  const from = resolve(root, sourceRel);
  const to = resolve(root, destRel);
  if (!from.startsWith(prefix) || !to.startsWith(prefix) || !existsSync(from)) return false;
  try {
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
    return true;
  } catch {
    return false;
  }
}

function childImageRel(stateDir: string | undefined, asset: ImageAssetRecord, childSessionId: string, id: string): string {
  const destRel = `images/${childSessionId}/${id}${extname(asset.localRelPath)}`;
  if (!stateDir || !copyImageFile(stateDir, asset.localRelPath, destRel)) return asset.localRelPath;
  return destRel;
}

function rebindParentImage(
  store: ImageBindStore,
  stateDir: string | undefined,
  parentSessionId: string,
  childSessionId: string,
  part: ImagePart
): ImagePart | undefined {
  const asset = store.getImageAsset(part.assetId);
  if (!asset || asset.sessionId !== parentSessionId) return undefined;
  const id = createId('img');
  const created = store.createImageAsset({
    ...asset,
    id,
    sessionId: childSessionId,
    localRelPath: childImageRel(stateDir, asset, childSessionId, id),
    derivedFromIds: [...(asset.derivedFromIds ?? []), asset.id],
    retentionTier: 'hot',
    lastAccessAt: nowIso()
  });
  return { ...part, assetId: created.id, retentionTier: 'hot' };
}

/**
 * Re-home parent-owned image rows onto the child so existing session checks can
 * read them. Unknown ids and assets from any other session are dropped. Each
 * child gets its own hot copy when the parent bytes exist on disk.
 */
export function bindInheritedImages(
  store: ImageBindStore,
  parentSessionId: string,
  childSessionId: string,
  parts: readonly MessagePart[],
  stateDir?: string
): MessagePart[] {
  const resolved = resolveImageStateDir(store, stateDir);
  const bound: MessagePart[] = [];
  for (const part of parts) {
    if (part.type !== 'image') {
      bound.push(part);
      continue;
    }
    const rebound = rebindParentImage(store, resolved, parentSessionId, childSessionId, part);
    if (rebound) bound.push(rebound);
  }
  return bound;
}

function attachmentImagePart(
  store: ImageBindStore,
  parentSessionId: string,
  attachmentId: string
): ImagePart | undefined {
  const row = store.getAttachment?.(attachmentId);
  if (!row || row.sessionId !== parentSessionId || !row.imageAssetId) return undefined;
  const asset = store.getImageAsset(row.imageAssetId);
  if (!asset || asset.sessionId !== parentSessionId) return undefined;
  return {
    type: 'image',
    assetId: asset.id,
    mimeType: asset.mimeType,
    ...(asset.sourceUrl ? { sourceUrl: asset.sourceUrl } : {}),
    retentionTier: asset.retentionTier
  };
}

function expandAttachmentImages(
  store: ImageBindStore,
  parentSessionId: string,
  triggerParts?: readonly MessagePart[]
): readonly MessagePart[] | undefined {
  if (!triggerParts?.length || !store.getAttachment) return triggerParts;
  const out: MessagePart[] = [...triggerParts];
  const seen = new Set(
    triggerParts.filter((part): part is ImagePart => part.type === 'image').map((part) => part.assetId)
  );
  for (const part of triggerParts) {
    if (part.type !== 'text') continue;
    for (const ref of part.attachmentRefs ?? []) {
      const img = attachmentImagePart(store, parentSessionId, ref.id);
      if (img && !seen.has(img.assetId)) {
        seen.add(img.assetId);
        out.push(img);
      }
    }
  }
  return out;
}

function parentFileAttachment(
  row: AttachmentRecord | { sessionId: string; imageAssetId?: string } | undefined,
  parentSessionId: string
): AttachmentRecord | undefined {
  if (!row || row.sessionId !== parentSessionId || row.imageAssetId) return undefined;
  if (!('fileName' in row) || typeof row.fileName !== 'string') return undefined;
  if (!('kind' in row) || !('status' in row) || !('sourceType' in row)) return undefined;
  return row;
}

function copiedAttachmentRel(
  stateDir: string | undefined,
  sourceRel: string | undefined,
  childSessionId: string,
  id: string
): string | undefined {
  if (!stateDir || !sourceRel) return undefined;
  const destRel = `attachments/${childSessionId}/${id}/${basename(sourceRel)}`;
  return copyImageFile(stateDir, sourceRel, destRel) ? destRel : undefined;
}

function childAttachmentRecord(
  stateDir: string | undefined,
  row: AttachmentRecord,
  childSessionId: string
): AttachmentRecord {
  const id = createId('att');
  return {
    ...row,
    id,
    sessionId: childSessionId,
    localRelPath: copiedAttachmentRel(stateDir, row.localRelPath, childSessionId, id),
    imageAssetId: undefined,
    createdAt: nowIso()
  };
}

function unlinkCopiedRel(stateDir: string | undefined, rel: string | undefined): void {
  if (!stateDir || !rel) return;
  const root = resolve(stateDir);
  const prefix = root.endsWith(sep) ? root : root + sep;
  const target = resolve(root, rel);
  if (!target.startsWith(prefix)) return;
  try {
    unlinkSync(target);
  } catch {
    // Best-effort cleanup if DB insert failed.
  }
}

function remapAttachmentRef(
  store: ImageBindStore,
  stateDir: string | undefined,
  parentSessionId: string,
  childSessionId: string,
  ref: { id: string; name: string }
): Array<{ id: string; name: string }> {
  const current = store.getAttachment?.(ref.id);
  const row = parentFileAttachment(current, parentSessionId);
  if (!row) return [];
  const next = childAttachmentRecord(stateDir, row, childSessionId);
  try {
    const created = store.createAttachment?.(next);
    if (!created) {
      unlinkCopiedRel(stateDir, next.localRelPath);
      return [];
    }
    return [{ id: created.id, name: ref.name || created.fileName }];
  } catch (err) {
    unlinkCopiedRel(stateDir, next.localRelPath);
    throw err;
  }
}

function remapTextAttachmentPart(
  store: ImageBindStore,
  stateDir: string | undefined,
  parentSessionId: string,
  childSessionId: string,
  part: MessagePart
): MessagePart {
  if (part.type !== 'text' || !part.attachmentRefs?.length) return part;
  const attachmentRefs = part.attachmentRefs.flatMap((ref) =>
    remapAttachmentRef(store, stateDir, parentSessionId, childSessionId, ref)
  );
  if (attachmentRefs.length === 0) {
    const { attachmentRefs: _dropped, ...rest } = part;
    return rest;
  }
  return { ...part, attachmentRefs };
}

/**
 * Re-home parent-owned non-image attachments onto the child opening text.
 * Image attachments stay on the image-copy path. Revoked or foreign rows are dropped.
 */
export function bindInheritedAttachments(
  store: ImageBindStore,
  stateDir: string | undefined,
  parentSessionId: string,
  childSessionId: string,
  parts: readonly MessagePart[]
): MessagePart[] {
  if (!store.getAttachment || !store.createAttachment) return [...parts];
  const resolved = resolveImageStateDir(store, stateDir);
  return parts.map((part) => remapTextAttachmentPart(store, resolved, parentSessionId, childSessionId, part));
}

export function forkOpeningMessage(input: {
  store: ImageBindStore;
  parentSessionId: string;
  childSessionId: string;
  taskText: string;
  triggerParts?: readonly MessagePart[];
  stateDir?: string;
}): MessagePart[] {
  const expanded = expandAttachmentImages(input.store, input.parentSessionId, input.triggerParts);
  const opened = bindInheritedImages(
    input.store,
    input.parentSessionId,
    input.childSessionId,
    forkOpeningParts(input.taskText, expanded),
    input.stateDir
  );
  const parts = bindInheritedAttachments(
    input.store,
    input.stateDir,
    input.parentSessionId,
    input.childSessionId,
    opened
  );
  return parts.length > 0 ? parts : [{ type: 'text', text: visibleTaskText(input.taskText) }];
}
