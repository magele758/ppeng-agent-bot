/**
 * Shared spawn binding for concurrent, delegated, and steering children.
 * Copies retrieval scope only. The opening message stays the task text plus
 * media and attachment references; skill bodies, file bodies, and the parent
 * transcript are not pasted into that text.
 */

import { copyFileSync, existsSync, mkdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { basename, dirname, extname, resolve, sep } from 'node:path';
import { isToolMediaObservationMessage } from '@ppeng/agent-loop';
import { createId, nowIso } from '../id.js';
import type { AttachmentRecord } from '../ingestion/attachment-ingest-service.js';
import type { AudioPart, ImageAssetRecord, ImagePart, MessagePart, SessionMessage, TextPart, VideoPart } from '../types.js';
import { requestedSkillNames, skillScopeFromMetadata } from '../runtime/run-profile.js';
import { PARENT_CONTEXT_GRAPH_ID_KEY } from '../session/bot-context-graph.js';
import { inheritWorkspaceBinding } from '../workspace/index.js';

const FENCE_BLOCK = /«external [\s\S]*?«end external»/g;

export interface ImageBindStore {
  getImageAsset(id: string): ImageAssetRecord | undefined;
  createImageAsset(asset: ImageAssetRecord): ImageAssetRecord;
  getAttachment?(id: string): AttachmentRecord | { sessionId: string; imageAssetId?: string } | undefined;
  createAttachment?(record: AttachmentRecord): AttachmentRecord;
  transaction?<T>(fn: () => T): T;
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

function copyAudioPart(part: AudioPart): AudioPart {
  return {
    type: 'audio',
    assetId: part.assetId,
    mimeType: part.mimeType,
    ...(part.durationMs !== undefined ? { durationMs: part.durationMs } : {}),
    ...(part.fileName ? { fileName: part.fileName } : {}),
    ...(part.sizeBytes !== undefined ? { sizeBytes: part.sizeBytes } : {})
  };
}

function copyVideoPart(part: VideoPart): VideoPart {
  return {
    type: 'video',
    assetId: part.assetId,
    mimeType: part.mimeType,
    ...(part.durationMs !== undefined ? { durationMs: part.durationMs } : {}),
    ...(part.width !== undefined ? { width: part.width } : {}),
    ...(part.height !== undefined ? { height: part.height } : {}),
    ...(part.posterAssetId ? { posterAssetId: part.posterAssetId } : {}),
    ...(part.fileName ? { fileName: part.fileName } : {}),
    ...(part.sizeBytes !== undefined ? { sizeBytes: part.sizeBytes } : {})
  };
}

function copyAttachmentRefs(parts: readonly MessagePart[] | undefined): NonNullable<TextPart['attachmentRefs']> {
  const refs: NonNullable<TextPart['attachmentRefs']> = [];
  const seen = new Set<string>();
  for (const part of parts ?? []) {
    if (part.type !== 'text' || !part.attachmentRefs?.length) continue;
    for (const ref of part.attachmentRefs) {
      if (seen.has(ref.id)) continue;
      seen.add(ref.id);
      refs.push({ id: ref.id, name: ref.name });
    }
  }
  return refs;
}

/** Task text, attachment references, and media parts. Fence text is not copied. */
export function forkOpeningParts(taskText: string, triggerParts?: readonly MessagePart[]): MessagePart[] {
  const text = visibleTaskText(taskText);
  const sources = copySources(triggerParts) ?? [];
  const refs = copyAttachmentRefs(triggerParts);
  const images = (triggerParts ?? [])
    .filter((part): part is ImagePart => part.type === 'image')
    .map(copyImagePart);
  const audio = (triggerParts ?? [])
    .filter((part): part is AudioPart => part.type === 'audio')
    .map(copyAudioPart);
  const video = (triggerParts ?? [])
    .filter((part): part is VideoPart => part.type === 'video')
    .map(copyVideoPart);
  const parts: MessagePart[] = [];
  if (text || sources.length > 0 || refs.length > 0) {
    const carrier: TextPart = { type: 'text', text: text || '(attachment)' };
    if (sources.length > 0) carrier.contextSources = sources;
    if (refs.length > 0) carrier.attachmentRefs = refs;
    parts.push(carrier);
  }
  parts.push(...images, ...audio, ...video);
  if (parts.length === 0) parts.push({ type: 'text', text });
  return parts;
}

export function latestUserTriggerParts(messages: readonly SessionMessage[]): MessagePart[] | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== 'user' || isToolMediaObservationMessage(message)) continue;
    return message.parts;
  }
  return undefined;
}

function resolveImageStateDir(store: ImageBindStore, stateDir?: string): string | undefined {
  if (stateDir) return stateDir;
  if (store.dbPath && store.dbPath !== ':memory:') return dirname(store.dbPath);
  return undefined;
}

function tryRemoveEmptyDir(dir: string): void {
  try {
    rmdirSync(dir);
  } catch {
    // Directory is non-empty or already removed.
  }
}

/** Remove copied fork asset files and their empty parent directories on rollback. */
export function cleanupForkCopiedFiles(copiedFiles: readonly string[]): void {
  for (let index = copiedFiles.length - 1; index >= 0; index -= 1) {
    const abs = copiedFiles[index]!;
    try {
      unlinkSync(abs);
    } catch {
      // Best-effort rollback cleanup.
    }
    const dir = dirname(abs);
    tryRemoveEmptyDir(dir);
    const parent = dirname(dir);
    if (basename(dirname(parent)) === 'attachments') tryRemoveEmptyDir(parent);
  }
}

function copyImageFile(stateDir: string, sourceRel: string, destRel: string, copiedFiles?: string[]): boolean {
  const root = resolve(stateDir);
  const prefix = root.endsWith(sep) ? root : root + sep;
  const from = resolve(root, sourceRel);
  const to = resolve(root, destRel);
  if (!from.startsWith(prefix) || !to.startsWith(prefix) || !existsSync(from)) return false;
  try {
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
    copiedFiles?.push(to);
    return true;
  } catch {
    return false;
  }
}

function childImageRel(
  stateDir: string | undefined,
  asset: ImageAssetRecord,
  childSessionId: string,
  id: string,
  copiedFiles?: string[]
): string {
  const destRel = `images/${childSessionId}/${id}${extname(asset.localRelPath)}`;
  if (!stateDir || !copyImageFile(stateDir, asset.localRelPath, destRel, copiedFiles)) return asset.localRelPath;
  return destRel;
}

function rebindParentImage(
  store: ImageBindStore,
  stateDir: string | undefined,
  parentSessionId: string,
  childSessionId: string,
  part: ImagePart,
  copiedFiles?: string[]
): ImagePart | undefined {
  const asset = store.getImageAsset(part.assetId);
  if (!asset || asset.sessionId !== parentSessionId) return undefined;
  const id = createId('img');
  const created = store.createImageAsset({
    ...asset,
    id,
    sessionId: childSessionId,
    localRelPath: childImageRel(stateDir, asset, childSessionId, id, copiedFiles),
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
  stateDir?: string,
  copiedFiles?: string[]
): MessagePart[] {
  const resolved = resolveImageStateDir(store, stateDir);
  const localCopied = copiedFiles ?? [];
  try {
    const bound: MessagePart[] = [];
    for (const part of parts) {
      if (part.type !== 'image') {
        bound.push(part);
        continue;
      }
      const rebound = rebindParentImage(store, resolved, parentSessionId, childSessionId, part, localCopied);
      if (rebound) bound.push(rebound);
    }
    return bound;
  } catch (err) {
    if (!copiedFiles) cleanupForkCopiedFiles(localCopied);
    throw err;
  }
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
  id: string,
  copiedFiles?: string[]
): string | undefined {
  if (!stateDir || !sourceRel) return undefined;
  const destRel = `attachments/${childSessionId}/${id}/${basename(sourceRel)}`;
  return copyImageFile(stateDir, sourceRel, destRel, copiedFiles) ? destRel : undefined;
}

function childAttachmentRecord(
  stateDir: string | undefined,
  row: AttachmentRecord,
  childSessionId: string,
  copiedFiles?: string[]
): AttachmentRecord | undefined {
  const id = createId('att');
  const localRelPath = copiedAttachmentRel(stateDir, row.localRelPath, childSessionId, id, copiedFiles);
  if ((row.kind === 'audio' || row.kind === 'video') && !localRelPath) return undefined;
  return {
    ...row,
    id,
    sessionId: childSessionId,
    localRelPath,
    imageAssetId: undefined,
    createdAt: nowIso()
  };
}

type BindAttachment = (id: string, kind?: 'audio' | 'video') => AttachmentRecord | undefined;

function copyParentAttachment(
  store: ImageBindStore,
  stateDir: string | undefined,
  parentSessionId: string,
  childSessionId: string,
  id: string,
  kind: 'audio' | 'video' | undefined,
  copiedFiles: string[]
): AttachmentRecord | undefined {
  const row = parentFileAttachment(store.getAttachment?.(id), parentSessionId);
  if (!row || (kind && row.kind !== kind)) return undefined;
  const beforeLen = copiedFiles.length;
  const next = childAttachmentRecord(stateDir, row, childSessionId, copiedFiles);
  if (!next) return undefined;
  const created = store.createAttachment?.(next);
  if (!created) cleanupForkCopiedFiles(copiedFiles.splice(beforeLen));
  return created;
}

function remapAttachmentPart(part: MessagePart, bind: BindAttachment): MessagePart | undefined {
  if (part.type === 'audio' || part.type === 'video') {
    const row = bind(part.assetId, part.type);
    return row ? { ...part, assetId: row.id } : undefined;
  }
  if (part.type !== 'text' || !part.attachmentRefs?.length) return part;
  const attachmentRefs = part.attachmentRefs.flatMap((ref) => {
    const row = bind(ref.id);
    return row ? [{ id: row.id, name: ref.name || row.fileName }] : [];
  });
  if (attachmentRefs.length === 0) {
    const { attachmentRefs: _dropped, ...rest } = part;
    return rest;
  }
  return { ...part, attachmentRefs };
}

/**
 * Re-home parent-owned attachments referenced by the child opening text and media.
 * Images stay on the image-copy path. Foreign and unavailable media are dropped.
 */
export function bindInheritedAttachments(
  store: ImageBindStore,
  stateDir: string | undefined,
  parentSessionId: string,
  childSessionId: string,
  parts: readonly MessagePart[],
  copiedFiles?: string[]
): MessagePart[] {
  if (!store.getAttachment || !store.createAttachment) {
    return parts.filter((part) => part.type !== 'audio' && part.type !== 'video');
  }
  const resolved = resolveImageStateDir(store, stateDir);
  const localCopied = copiedFiles ?? [];
  const attachments = new Map<string, AttachmentRecord>();
  const bind: BindAttachment = (id, kind) => {
    const existing = attachments.get(id);
    if (existing) return !kind || existing.kind === kind ? existing : undefined;
    const row = copyParentAttachment(store, resolved, parentSessionId, childSessionId, id, kind, localCopied);
    if (row) attachments.set(id, row);
    return row;
  };
  try {
    return parts.flatMap((part) => remapAttachmentPart(part, bind) ?? []);
  } catch (err) {
    if (!copiedFiles) cleanupForkCopiedFiles(localCopied);
    throw err;
  }
}

function runBindTransaction<T>(store: ImageBindStore, fn: () => T): T {
  return store.transaction ? store.transaction(fn) : fn();
}

export function forkOpeningMessage(input: {
  store: ImageBindStore;
  parentSessionId: string;
  childSessionId: string;
  taskText: string;
  triggerParts?: readonly MessagePart[];
  stateDir?: string;
  copiedFiles?: string[];
}): MessagePart[] {
  const localCopied = input.copiedFiles ?? [];
  const startLen = localCopied.length;
  try {
    return runBindTransaction(input.store, () => {
      const expanded = expandAttachmentImages(input.store, input.parentSessionId, input.triggerParts);
      const opened = bindInheritedImages(
        input.store,
        input.parentSessionId,
        input.childSessionId,
        forkOpeningParts(input.taskText, expanded),
        input.stateDir,
        localCopied
      );
      const parts = bindInheritedAttachments(
        input.store,
        input.stateDir,
        input.parentSessionId,
        input.childSessionId,
        opened,
        localCopied
      );
      return parts.length > 0 ? parts : [{ type: 'text', text: visibleTaskText(input.taskText) }];
    });
  } catch (err) {
    cleanupForkCopiedFiles(localCopied.splice(startLen));
    throw err;
  }
}
