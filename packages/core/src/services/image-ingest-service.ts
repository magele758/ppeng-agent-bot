/**
 * Image ingest / retention service — extracted from RawAgentRuntime.
 *
 * Owns the surface around adding session-scoped image assets (base64 / URL)
 * and the post-write retention sweep. Message rewriting (warm contact sheet
 * insertion etc.) stays on the runtime because it's tightly coupled to the
 * model call path.
 */
import { rmSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import type { Logger } from '../logger.js';
import type { AttachmentRecord } from '../ingestion/attachment-ingest-service.js';
import { createId, nowIso } from '../id.js';
import type { SqliteStateStore } from '../storage.js';
import type { ImageAssetRecord } from '../types.js';
import { NotFoundError, ValidationError } from '../errors.js';
import {
  extensionForMime,
  fetchImageFromUrl,
  ingestImageAsset,
  maintainImageRetention
} from '../image-assets.js';
import { envInt } from '../env.js';

/** Session-scoped state directories removed when a session is deleted. */
const SESSION_DIRS = ['attachments', 'images', 'working-logs'] as const;

/**
 * Fail-soft recursive removal of <stateDir>/{attachments,images,working-logs}/<sessionId>.
 * Every target is resolved and must stay strictly inside its stateDir subdirectory.
 */
export function removeSessionFiles(stateDir: string, sessionId: string): void {
  for (const dir of SESSION_DIRS) {
    const base = resolve(stateDir, dir);
    const target = resolve(base, sessionId);
    if (!sessionId || !target.startsWith(base + sep)) continue;
    try {
      rmSync(target, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

interface ImageIngestCtx {
  store: SqliteStateStore;
  stateDir: string;
  log: Logger;
  /** Append a system note when retention created a contact-sheet summary. */
  appendSystemNote: (sessionId: string, note: string) => void;
}

export class ImageIngestService {
  constructor(private readonly ctx: ImageIngestCtx) {}

  /** Shared by HTTP ingest and the attachment pipeline (image kind). */
  async ingestBuffer(
    sessionId: string,
    input: { buffer: Buffer; mimeType: string; sourceUrl?: string }
  ): Promise<ImageAssetRecord> {
    const session = this.ctx.store.getSession(sessionId);
    if (!session) throw new NotFoundError('Session', sessionId);
    return ingestImageAsset(this.ctx.store, this.ctx.stateDir, {
      sessionId,
      buffer: input.buffer,
      mimeType: input.mimeType,
      sourceType: input.sourceUrl ? 'url' : 'upload',
      sourceUrl: input.sourceUrl
    });
  }

  async ingestBase64(
    sessionId: string,
    input: { dataBase64: string; mimeType: string; sourceUrl?: string }
  ): Promise<ImageAssetRecord> {
    return this.ingestBuffer(sessionId, {
      buffer: Buffer.from(input.dataBase64, 'base64'),
      mimeType: input.mimeType,
      sourceUrl: input.sourceUrl
    });
  }

  async ingestFromUrl(
    sessionId: string,
    imageUrl: string,
    signal?: AbortSignal
  ): Promise<ImageAssetRecord> {
    const session = this.ctx.store.getSession(sessionId);
    if (!session) throw new NotFoundError('Session', sessionId);
    const maxBytes = envInt(process.env, 'RAW_AGENT_IMAGE_MAX_BYTES', 12_000_000);
    const timeoutMs = envInt(process.env, 'RAW_AGENT_IMAGE_FETCH_TIMEOUT_MS', 30_000);
    const { buffer, mimeType } = await fetchImageFromUrl(imageUrl, maxBytes, timeoutMs, signal);
    return ingestImageAsset(this.ctx.store, this.ctx.stateDir, {
      sessionId,
      buffer,
      mimeType,
      sourceType: 'url',
      sourceUrl: imageUrl
    });
  }

  /**
   * Attachment ids for image assets of this session (reuse a linked ready attachment or
   * create one) so a later message/steer expands them like uploaded attachments.
   */
  imageAttachmentIds(sessionId: string, imageAssetIds: string[]): string[] {
    const rows = this.ctx.store.listAttachmentsForSession(sessionId);
    return [...new Set(imageAssetIds)].map((id) => this.attachmentForImage(sessionId, id, rows));
  }

  private attachmentForImage(sessionId: string, imageAssetId: string, rows: AttachmentRecord[]): string {
    const asset = this.ctx.store.getImageAsset(imageAssetId);
    if (!asset || asset.sessionId !== sessionId) throw new ValidationError('Image unavailable in this session');
    const existing = rows.find((row) => row.imageAssetId === imageAssetId);
    if (existing) return existing.id;
    const row: AttachmentRecord = {
      id: createId('att'),
      sessionId,
      fileName: `image-${asset.id}.${extensionForMime(asset.mimeType)}`,
      mimeType: asset.mimeType,
      kind: 'image',
      sourceType: asset.sourceType === 'url' ? 'url' : 'upload',
      sourceUrl: asset.sourceUrl,
      sizeBytes: asset.sizeBytes,
      status: 'ready',
      imageAssetId,
      sha256: asset.sha256,
      createdAt: nowIso()
    };
    this.ctx.store.createAttachment(row);
    return row.id;
  }

  /** Per-session tail of the retention queue (same session runs strictly one at a time). */
  private readonly retentionTail = new Map<string, Promise<void>>();

  /** Run maintenance + emit a system note when a fresh contact sheet was generated. Serialized per session. */
  runRetention(sessionId: string): Promise<void> {
    const prev = this.retentionTail.get(sessionId) ?? Promise.resolve();
    const next = prev.then(() => this.runRetentionNow(sessionId));
    this.retentionTail.set(sessionId, next);
    void next.then(() => {
      if (this.retentionTail.get(sessionId) === next) this.retentionTail.delete(sessionId);
    });
    return next;
  }

  private async runRetentionNow(sessionId: string): Promise<void> {
    const session = this.ctx.store.getSession(sessionId);
    if (!session) return;
    try {
      const r = await maintainImageRetention({
        store: this.ctx.store,
        stateDir: this.ctx.stateDir,
        session
      });
      if (r.contactAsset && r.summaryNote) {
        this.ctx.appendSystemNote(sessionId, r.summaryNote);
      }
    } catch (e) {
      this.ctx.log.error('image retention failed', e);
    }
  }
}
