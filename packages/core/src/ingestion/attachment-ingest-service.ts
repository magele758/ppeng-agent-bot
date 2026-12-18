import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readFile, rm, stat } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { dirname, join, resolve, sep } from 'node:path';
import type { Readable } from 'node:stream';
import { createPagedArtifact, formatArchivePreview } from '../artifact/paged-artifact.js';
import { AppError, NotFoundError, PayloadTooLargeError, ValidationError } from '../errors.js';
import { createId, nowIso } from '../id.js';
import { ingestImageAsset } from '../image-assets.js';
import type { Logger } from '../logger.js';
import { readMediaSettings, type MediaSettingsStore } from '../media/settings.js';
import { fenceExternalContent } from '../safety/external-content.js';
import { concealHtmlForFence } from '../tools/web-fetch.js';
import type { SqliteStateStore } from '../storage.js';
import type { ImageAssetRecord } from '../types.js';
import { extOf, isAudioFileName, isImageFileName, isTextFileName, isVideoFileName, isWorkspaceFileName } from './classify.js';
import { extractHead } from './head/index.js';
import type { HeadExtract, HeadStructure, PdfOutlineItem, XlsxSheetStructure } from './head-types.js';
import type { AttachmentInput } from './normalize.js';
import { makeFsPorts, originalPath, streamUrlToFile, type IngestionPorts, type StreamUrlResult } from './ports.js';
import { runIngestion } from './pipeline.js';
import { exceedsByteCap, resolveIngestionSettings, type IngestionSettings } from './settings.js';
import type { AttachmentStatus } from './status.js';
import { storeAttachmentStream } from './stream-store.js';
import type { AttachmentKind } from './types.js';

export interface AttachmentRecord {
  id: string;
  sessionId: string;
  fileName: string;
  mimeType?: string;
  kind: AttachmentKind;
  sourceType: 'upload' | 'url';
  sourceUrl?: string;
  localRelPath?: string;
  sizeBytes: number;
  status: AttachmentStatus['state'];
  statusReason?: string;
  encoding?: 'utf-8' | 'gbk';
  imageAssetId?: string;
  artifactHandle?: string;
  emitText?: string;
  sha256?: string;
  headPreview?: string;
  structureJson?: string;
  structure?: HeadStructure;
  createdAt: string;
}

export interface AttachmentStoreApi {
  createAttachment(row: AttachmentRecord): AttachmentRecord;
  getAttachment(id: string): AttachmentRecord | undefined;
  listAttachmentsForSession(sessionId: string): AttachmentRecord[];
}

export interface AttachmentIngestCtx {
  store: SqliteStateStore;
  stateDir: string;
  log: Logger;
}

const NOT_FULL_TEXT =
  '以上仅是文档结构目录与开头预览，并非全文；如需读取指定工作表行列、章节、页码或搜索关键词，请调用 read_chat_attachment 或 search_chat_attachment';
const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
};
const AUDIO_MIME: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.webm': 'audio/webm',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.aiff': 'audio/aiff',
  '.aif': 'audio/aiff',
  '.amr': 'audio/amr',
  '.3gp': 'audio/3gpp',
  '.opus': 'audio/opus'
};
const VIDEO_MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.m4v': 'video/x-m4v',
  '.avi': 'video/x-msvideo',
  '.mpeg': 'video/mpeg',
  '.mpg': 'video/mpeg'
};
const MEDIA_MIME_BY_KIND = {
  audio: { byExt: AUDIO_MIME, fallback: 'audio/mpeg' },
  video: { byExt: VIDEO_MIME, fallback: 'video/mp4' }
} as const;

interface StreamMeta {
  fileName?: string;
  mimeType?: string;
  declaredSize?: number;
  expectedSha256?: string;
  signal?: AbortSignal;
}

interface StoredFile {
  sessionId: string;
  attachmentId: string;
  fileName: string;
  mimeType?: string;
  sourceType: 'upload' | 'url';
  sourceUrl?: string;
  relPath: string;
  absFinal: string;
  sizeBytes: number;
  sha256: string;
}

interface RecordFields {
  kind: AttachmentKind;
  status: AttachmentRecord['status'];
  statusReason?: string;
  encoding?: AttachmentRecord['encoding'];
  imageAssetId?: string;
  localRelPath?: string;
  emitText?: string;
  sha256?: string;
  headPreview?: string;
  structure?: HeadStructure;
}

function fenceAttachmentEmit(fileName: string | undefined, text: string): string | undefined {
  if (!text) return undefined;
  return fenceExternalContent({
    source: 'attachment',
    label: fileName || 'file',
    body: concealHtmlForFence(text, { fileName })
  });
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function imageByteLimit(): number {
  return Number(process.env.RAW_AGENT_IMAGE_MAX_BYTES) || 12_000_000;
}

function mimeHead(mimeType: string | undefined): string {
  if (!mimeType) return '';
  return mimeType.toLowerCase().split(';')[0]?.trim() ?? '';
}

function imageMime(fileName: string, mimeType?: string): string {
  const given = mimeHead(mimeType);
  if (given.startsWith('image/')) return given;
  return IMAGE_MIME[extOf(fileName)] ?? mimeType ?? 'application/octet-stream';
}

function mediaKindOf(fileName: string, mimeType?: string): 'audio' | 'video' | undefined {
  if (isImageFileName(fileName, mimeType)) return undefined;
  if (isAudioFileName(fileName, mimeType)) return 'audio';
  if (isVideoFileName(fileName, mimeType)) return 'video';
  return undefined;
}

function uploadByteCap(
  fileName: string,
  mimeType: string | undefined,
  settings: IngestionSettings,
  store: Pick<MediaSettingsStore, 'getDaemonControl'>
): number {
  const kind = mediaKindOf(fileName, mimeType);
  if (!kind) return settings.maxBytes;
  const media = readMediaSettings(store);
  const mediaCap = kind === 'audio' ? media.audioMaxBytes : media.videoMaxBytes;
  if (settings.maxBytes > 0) return Math.min(mediaCap, settings.maxBytes);
  return mediaCap;
}

function mediaMime(fileName: string, kind: 'audio' | 'video', mimeType?: string): string {
  const given = mimeHead(mimeType);
  if (given.startsWith('audio/') || given.startsWith('video/')) return given;
  const spec = MEDIA_MIME_BY_KIND[kind];
  return spec.byExt[extOf(fileName)] ?? spec.fallback;
}

function readyMedia(input: StoredFile, kind: 'audio' | 'video'): RecordFields {
  return {
    kind,
    status: 'ready',
    localRelPath: input.relPath,
    sha256: input.sha256
  };
}

function attachmentKind(fileName: string, mimeType?: string): AttachmentKind {
  if (isImageFileName(fileName, mimeType)) return 'image';
  if (isTextFileName(fileName, mimeType)) return 'rawtext';
  if (isWorkspaceFileName(fileName, mimeType)) return 'workspace';
  return 'unsupported';
}

function headerOf(request: Readable, name: string): string | undefined {
  const headers = (request as IncomingMessage).headers;
  if (!headers) return undefined;
  const value = headers[name];
  if (Array.isArray(value)) return value[0];
  if (typeof value === 'string') return value;
  return undefined;
}

function decodeName(raw: string): string {
  try {
    return decodeURIComponent(raw.trim());
  } catch {
    return raw.trim();
  }
}

function sanitizeFileName(raw: string): string {
  const base = decodeName(raw).replace(/[\u0000-\u001f\u007f]/g, '').replace(/\\/g, '/').split('/').pop() ?? '';
  const cleaned = base.trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return '';
  return cleaned;
}

function rawFileName(meta: StreamMeta | undefined, request: Readable): string {
  if (meta?.fileName && meta.fileName.trim()) return meta.fileName;
  return headerOf(request, 'x-file-name') ?? '';
}

function resolveFileName(request: Readable, meta: StreamMeta | undefined): string {
  const name = sanitizeFileName(rawFileName(meta, request));
  if (name) return name;
  throw new ValidationError('Missing file name');
}

function resolveMime(meta: StreamMeta | undefined, request: Readable): string | undefined {
  if (meta?.mimeType?.trim()) return meta.mimeType;
  return headerOf(request, 'x-file-mime');
}

function parseLength(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return n;
}

function resolveDeclared(meta: StreamMeta | undefined, request: Readable): number | undefined {
  if (typeof meta?.declaredSize === 'number' && Number.isFinite(meta.declaredSize)) return meta.declaredSize;
  return parseLength(headerOf(request, 'content-length'));
}

function resolveSha(meta: StreamMeta | undefined, request: Readable): string | undefined {
  const raw = meta?.expectedSha256 || headerOf(request, 'x-content-sha256');
  if (!raw) return undefined;
  return raw.trim().toLowerCase().replace(/^sha256:/, '');
}

function signalOf(request: IncomingMessage | NodeJS.ReadableStream): AbortSignal | undefined {
  const signal = (request as { signal?: AbortSignal }).signal;
  if (!signal || typeof signal.aborted !== 'boolean') return undefined;
  return signal;
}

function resolveStreamSignal(
  request: IncomingMessage | NodeJS.ReadableStream,
  meta?: StreamMeta
): AbortSignal | undefined {
  const reqSig = signalOf(request);
  const metaSig = meta?.signal;
  if (reqSig && metaSig) return AbortSignal.any([reqSig, metaSig]);
  return metaSig ?? reqSig;
}

function asReadable(request: IncomingMessage | NodeJS.ReadableStream): Readable {
  return request as Readable;
}

function formatSheet(sheet: XlsxSheetStructure): string {
  const rows = sheet.rows ?? '?';
  const cols = sheet.cols ?? sheet.columns.length;
  const header = `工作表「${sheet.name}」: ${rows} 行 × ${cols} 列`;
  if (sheet.columns.length === 0) return header;
  return `${header}；列: ${sheet.columns.join('、')}`;
}

function pushXlsx(lines: string[], structure: HeadStructure): void {
  const sheets = structure.xlsx?.sheets;
  if (!sheets) return;
  for (const sheet of sheets) lines.push(formatSheet(sheet));
}

function formatHeading(level: number, text: string, para: number): string {
  return `${'#'.repeat(level)} ${text}（段落 ${para}）`;
}

function pushDocx(lines: string[], structure: HeadStructure): void {
  const docx = structure.docx;
  if (!docx) return;
  lines.push(`段落开头: ${docx.leadParagraphs}；标题: ${docx.headings.length}`);
  for (const heading of docx.headings) lines.push(formatHeading(heading.level, heading.text, heading.para));
}

function pushPdfTitle(lines: string[], title: string | undefined): void {
  if (!title) return;
  lines.push(`标题: ${title}`);
}

function pushPdfPages(lines: string[], pages: number | undefined): void {
  if (typeof pages !== 'number') return;
  lines.push(`页数: ${pages}`);
}

function formatOutline(item: PdfOutlineItem): string {
  if (!item.page) return `目录: ${item.title}`;
  return `目录: ${item.title} 第 ${item.page} 页`;
}

function pushOutline(lines: string[], outline: PdfOutlineItem[]): void {
  for (const item of outline) lines.push(formatOutline(item));
}

function pushPdf(lines: string[], structure: HeadStructure): void {
  const pdf = structure.pdf;
  if (!pdf) return;
  pushPdfTitle(lines, pdf.title);
  pushPdfPages(lines, pdf.pages);
  pushOutline(lines, pdf.outline ?? []);
}

function pushCsv(lines: string[], structure: HeadStructure): void {
  const csv = structure.csv;
  if (!csv) return;
  lines.push(`分隔: ${csv.delimiter}；列: ${csv.columns.join('、')}`);
}

function pushTextMeta(lines: string[], structure: HeadStructure): void {
  const total = structure.text?.totalLines;
  if (typeof total !== 'number') return;
  lines.push(`行数: ${total}`);
}

function pushPptx(lines: string[], structure: HeadStructure): void {
  const pptx = structure.pptx;
  if (!pptx) return;
  lines.push(`幻灯片: ${pptx.slideCount ?? '?'}；预览: ${pptx.previewSlides}`);
}

function structureLines(fileName: string, structure: HeadStructure): string[] {
  const lines = [
    '【附件结构与开头预览】',
    `文件名: ${fileName}`,
    `抽取: ${structure.extractor}`,
    `大小: ${structure.byteSize} 字节`
  ];
  pushXlsx(lines, structure);
  pushDocx(lines, structure);
  pushPdf(lines, structure);
  pushCsv(lines, structure);
  pushTextMeta(lines, structure);
  pushPptx(lines, structure);
  return lines;
}

function buildHeadBody(fileName: string, head: HeadExtract): string {
  const lines = structureLines(fileName, head.structure);
  const preview = head.headPreview.trim();
  if (preview) lines.push(preview);
  lines.push(NOT_FULL_TEXT);
  return lines.join('\n');
}

function headOptions(settings: IngestionSettings, mimeType?: string) {
  return {
    gbkFallback: settings.gbkFallback,
    headPreviewChars: settings.headPreviewChars,
    headSampleLines: settings.headSampleLines,
    ...(mimeType ? { mimeType } : {})
  };
}

function failedHead(byteSize: number, err: unknown): HeadExtract {
  const reason = errorText(err);
  return {
    headPreview: '',
    structure: {
      version: 1,
      extractor: 'none',
      byteSize,
      truncated: false,
      scanState: 'failed',
      reason
    },
    status: 'degraded',
    statusReason: reason
  };
}

async function readHeadSafe(
  abs: string,
  fileName: string,
  settings: IngestionSettings,
  mimeType?: string
): Promise<HeadExtract> {
  try {
    return await extractHead(abs, fileName, headOptions(settings, mimeType));
  } catch (err) {
    const info = await stat(abs).catch(() => undefined);
    return failedHead(info?.size ?? 0, err);
  }
}

function statusOf(fileName: string, fields: RecordFields): AttachmentStatus {
  return {
    fileName,
    index: 0,
    state: fields.status,
    kind: fields.kind,
    encoding: fields.encoding,
    reason: fields.statusReason
  };
}

function resolvedDocumentKind(fileName: string, mimeType: string | undefined, head: HeadExtract): AttachmentKind {
  const base = attachmentKind(fileName, mimeType);
  if (base !== 'unsupported') return base;
  const ex = head.structure.extractor;
  if (head.status === 'ready' && (ex === 'text' || ex === 'csv' || ex === 'jsonl')) return 'rawtext';
  return base;
}

function documentFields(input: StoredFile, head: HeadExtract): RecordFields {
  return {
    kind: resolvedDocumentKind(input.fileName, input.mimeType, head),
    status: head.status,
    statusReason: head.statusReason,
    encoding: head.encoding,
    localRelPath: input.relPath,
    sha256: input.sha256,
    headPreview: head.headPreview,
    structure: head.structure,
    emitText: fenceAttachmentEmit(input.fileName, buildHeadBody(input.fileName, head))
  };
}

function degradedImage(input: StoredFile): RecordFields {
  return {
    kind: 'image',
    status: 'degraded',
    statusReason: 'image_too_large_for_inline',
    localRelPath: input.relPath,
    sha256: input.sha256
  };
}

function readyImage(input: StoredFile, imageAssetId: string): RecordFields {
  return {
    kind: 'image',
    status: 'ready',
    imageAssetId,
    sha256: input.sha256
  };
}

function failedImage(input: StoredFile, reason: string): RecordFields {
  return {
    kind: 'image',
    status: 'failed',
    statusReason: reason,
    localRelPath: input.relPath,
    sha256: input.sha256
  };
}

function stripDataUrl(b64: string): string {
  const t = b64.trim();
  if (!t.startsWith('data:')) return t;
  const comma = t.indexOf(',');
  return comma >= 0 ? t.slice(comma + 1) : '';
}

function pickUrlMime(serverMime: string | undefined, callerMime: string | undefined): string | undefined {
  const server = mimeHead(serverMime);
  const caller = mimeHead(callerMime);
  if (server && server !== 'application/octet-stream') return serverMime;
  return caller ? callerMime : serverMime;
}

function pruneEmptyDirs(stateDir: string, subdir: 'attachments' | 'images', startDir: string): void {
  const root = resolve(stateDir, subdir);
  let dir = resolve(startDir);
  while (dir.startsWith(root + sep)) {
    try {
      if (readdirSync(dir).length > 0) break;
      rmSync(dir, { recursive: true, force: true });
    } catch {
      break;
    }
    dir = dirname(dir);
  }
}

function cleanupSessionAttachmentFile(stateDir: string, absFinal: string): void {
  try {
    rmSync(`${absFinal}.partial`, { force: true });
    rmSync(absFinal, { force: true });
  } catch {
    /* best effort */
  }
  pruneEmptyDirs(stateDir, 'attachments', dirname(absFinal));
}

function sha256Of(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

export class AttachmentIngestService {
  constructor(private readonly ctx: AttachmentIngestCtx) {}

  expandForMessage(
    sessionId: string,
    attachmentIds?: string[]
  ): { imageAssetIds: string[]; textParts: string[]; refs: Array<{id: string; name: string}> } {
    const imageAssetIds: string[] = [];
    const textParts: string[] = [];
    const refs = [];
    for (const id of new Set(attachmentIds)) {
      const row = this.ctx.store.getAttachment(id);
      if (!row || row.sessionId !== sessionId) throw new ValidationError('Attachment unavailable in this session');
      refs.push({ id, name: row.fileName });
      if (row.imageAssetId) imageAssetIds.push(row.imageAssetId);
      if (row.emitText) textParts.push(row.emitText);
    }
    return { imageAssetIds, textParts, refs };
  }

  async ingestBase64(
    sessionId: string,
    input: { dataBase64: string; mimeType?: string; fileName?: string }
  ): Promise<{ attachment: AttachmentRecord; imageAsset?: ImageAssetRecord; statuses: AttachmentStatus[] }> {
    const session = this.ctx.store.getSession(sessionId);
    if (!session) throw new NotFoundError('Session', sessionId);
    const dataBase64 = stripDataUrl(String(input.dataBase64 ?? ''));
    if (!dataBase64) throw new ValidationError('Missing dataBase64');
    const fileName = input.fileName || 'upload.bin';
    const buffer = Buffer.from(dataBase64, 'base64');
    const settings = resolveIngestionSettings(this.ctx.store);
    const cap = uploadByteCap(fileName, input.mimeType, settings, this.ctx.store);
    if (exceedsByteCap(buffer.length, cap)) {
      throw new PayloadTooLargeError(cap);
    }
    return this.persistBuffer(sessionId, fileName, input.mimeType, buffer, 'upload');
  }

  async ingestFromUrl(
    sessionId: string,
    input: { url: string; fileName?: string; mimeType?: string },
    signal?: AbortSignal
  ): Promise<{ attachment: AttachmentRecord; imageAsset?: ImageAssetRecord; statuses: AttachmentStatus[] }> {
    const session = this.ctx.store.getSession(sessionId);
    if (!session) throw new NotFoundError('Session', sessionId);
    const url = String(input.url ?? '').trim();
    if (!url) throw new ValidationError('Missing url');
    return this.ingestUrlFile(sessionId, url, input, signal);
  }

  async ingestStream(
    sessionId: string,
    request: IncomingMessage | NodeJS.ReadableStream,
    meta?: StreamMeta
  ): Promise<{ attachment: AttachmentRecord; imageAsset?: ImageAssetRecord; statuses: AttachmentStatus[] }> {
    const session = this.ctx.store.getSession(sessionId);
    if (!session) throw new NotFoundError('Session', sessionId);
    return this.ingestStreamBody(sessionId, request, meta);
  }

  private persistIngestedOriginal(
    sessionId: string,
    attachmentId: string,
    resolved: Awaited<ReturnType<typeof runIngestion>>['resolved'][0] | undefined
  ): { localRelPath?: string; sizeBytes: number } {
    if (!resolved?.fetched.buffer) return { sizeBytes: 0 };
    const sizeBytes = resolved.fetched.buffer.length;
    if (resolved.route.mode === 'workspace') return { localRelPath: resolved.route.relPath, sizeBytes };
    if (resolved.kind === 'image') return { sizeBytes };
    const localRelPath = originalPath(sessionId, attachmentId, resolved.fileName);
    const abs = join(this.ctx.stateDir, localRelPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, resolved.fetched.buffer);
    return { localRelPath, sizeBytes };
  }

  private resolveArtifactHandle(
    resolved: Awaited<ReturnType<typeof runIngestion>>['resolved'][0] | undefined
  ): string | undefined {
    const route = resolved?.route;
    if (route?.mode === 'archive' || route?.mode === 'workspace') return route.handle;
    return undefined;
  }

  private resolveImageAssetId(
    resolved: Awaited<ReturnType<typeof runIngestion>>['resolved'][0] | undefined,
    fallbackImageAssetId: string | undefined
  ): string | undefined {
    if (resolved?.route.mode === 'inline-image') return resolved.route.imageAssetId;
    return fallbackImageAssetId;
  }

  private resolveAttachmentMeta(
    file: AttachmentInput,
    resolved: Awaited<ReturnType<typeof runIngestion>>['resolved'][0] | undefined
  ): Pick<AttachmentRecord, 'fileName' | 'mimeType' | 'kind' | 'sourceType'> {
    return {
      fileName: file.fileName || 'file',
      mimeType: file.mimeType ?? resolved?.fetched.mimeType,
      kind: resolved?.kind ?? 'unsupported',
      sourceType: file.base64 ? 'upload' : 'url'
    };
  }

  private buildIngestedAttachment(input: {
    attachmentId: string;
    sessionId: string;
    file: AttachmentInput;
    resolved: Awaited<ReturnType<typeof runIngestion>>['resolved'][0] | undefined;
    status: AttachmentStatus | undefined;
    emitText: string;
    localRelPath?: string;
    sizeBytes: number;
    artifactHandle?: string;
    imageAssetId?: string;
  }): AttachmentRecord {
    const { file, resolved, status } = input;
    return {
      id: input.attachmentId,
      sessionId: input.sessionId,
      ...this.resolveAttachmentMeta(file, resolved),
      sourceUrl: file.url,
      localRelPath: input.localRelPath,
      sizeBytes: input.sizeBytes,
      status: status?.state ?? 'failed',
      statusReason: status?.reason,
      encoding: resolved?.encoding,
      imageAssetId: input.imageAssetId,
      artifactHandle: input.artifactHandle,
      emitText: fenceAttachmentEmit(file.fileName, input.emitText),
      createdAt: nowIso()
    };
  }

  private async ingestOne(
    sessionId: string,
    file: AttachmentInput,
    download?: IngestionPorts['download']
  ): Promise<{ attachment: AttachmentRecord; imageAsset?: ImageAssetRecord; statuses: AttachmentStatus[] }> {
    const settings = resolveIngestionSettings(this.ctx.store);
    const attachmentId = createId('att');
    const ports = makeFsPorts({
      attachmentId,
      sessionId,
      stateDir: this.ctx.stateDir,
      settings,
      download,
      ingestImage: async ({ buffer, mimeType, sourceUrl }) =>
        ingestImageAsset(this.ctx.store, this.ctx.stateDir, {
          sessionId,
          buffer,
          mimeType,
          sourceType: sourceUrl ? 'url' : 'upload',
          sourceUrl,
          requireSession: true
        }),
      archiveText: async ({ fileName, text, fileType }) => {
        try {
          const manifest = createPagedArtifact({
            stateDir: this.ctx.stateDir,
            sessionId,
            sourceTool: 'user_upload',
            content: text,
            mimeType: 'text/plain',
            pageSizeChars: settings.pageSizeChars,
            fileName
          });
          this.ctx.store.createArtifactIndex({
            id: manifest.handle,
            sessionId,
            sourceTool: manifest.sourceTool,
            fileName,
            mimeType: manifest.mimeType,
            localRelPath: manifest.storageRelPath,
            totalBytes: manifest.totalBytes,
            totalChars: manifest.totalChars,
            pageSizeChars: manifest.pageSizeChars,
            totalPages: manifest.totalPages,
            createdAt: manifest.createdAt
          });
          return {
            ok: true as const,
            handle: manifest.handle,
            pages: manifest.totalPages,
            preview: formatArchivePreview({
              fileName,
              fileType,
              sizeBytes: Buffer.byteLength(text, 'utf-8'),
              inlineMaxBytes: settings.inlineTextMaxBytes,
              previewChars: settings.archivePreviewChars,
              manifest,
              fullText: text
            })
          };
        } catch (e) {
          return { ok: false as const, reason: e instanceof Error ? e.message : String(e) };
        }
      }
    });

    const result = await runIngestion({ files: [file], ports });
    const resolved = result.resolved[0];
    if (!this.ctx.store.getSession(sessionId)) {
      if (resolved?.route.mode === 'workspace') {
        cleanupSessionAttachmentFile(this.ctx.stateDir, join(this.ctx.stateDir, resolved.route.relPath));
      }
      throw new NotFoundError('Session', sessionId);
    }
    const emitText = result.contentParts
      .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
      .map((p) => p.text)
      .join('\n\n');
    const { localRelPath, sizeBytes } = this.persistIngestedOriginal(sessionId, attachmentId, resolved);
    const artifactHandle = this.resolveArtifactHandle(resolved);
    const imageAssetId = this.resolveImageAssetId(resolved, result.imageAssetIds[0]);
    const attachment = this.buildIngestedAttachment({
      attachmentId,
      sessionId,
      file,
      resolved,
      status: result.statuses[0],
      emitText,
      localRelPath,
      sizeBytes,
      artifactHandle,
      imageAssetId
    });
    this.ctx.store.createAttachment(attachment);
    const imageAsset = imageAssetId ? this.ctx.store.getImageAsset(imageAssetId) : undefined;
    return { attachment, imageAsset, statuses: result.statuses };
  }

  private ingestUrlFile(
    sessionId: string,
    url: string,
    input: { fileName?: string; mimeType?: string },
    signal?: AbortSignal
  ): Promise<{ attachment: AttachmentRecord; imageAsset?: ImageAssetRecord; statuses: AttachmentStatus[] }> {
    const fileName = input.fileName || url.split('/').pop() || 'remote.bin';
    const settings = resolveIngestionSettings(this.ctx.store);
    const maxBytes = uploadByteCap(fileName, input.mimeType, settings, this.ctx.store);
    const attachmentId = createId('att');
    const relPath = originalPath(sessionId, attachmentId, fileName);
    const absFinal = join(this.ctx.stateDir, relPath);
    return this.finishUrlDownload(
      sessionId,
      url,
      fileName,
      input.mimeType,
      attachmentId,
      relPath,
      absFinal,
      settings,
      maxBytes,
      signal
    );
  }

  private async finishUrlDownload(
    sessionId: string,
    url: string,
    fileName: string,
    mimeType: string | undefined,
    attachmentId: string,
    relPath: string,
    absFinal: string,
    settings: IngestionSettings,
    maxBytes: number,
    signal?: AbortSignal
  ): Promise<{ attachment: AttachmentRecord; imageAsset?: ImageAssetRecord; statuses: AttachmentStatus[] }> {
    const saved = await streamUrlToFile({
      url,
      maxBytes,
      diskReserveBytes: settings.diskReserveBytes,
      stateDir: this.ctx.stateDir,
      absPartial: `${absFinal}.partial`,
      absFinal,
      signal
    });
    if (!this.ctx.store.getSession(sessionId)) {
      cleanupSessionAttachmentFile(this.ctx.stateDir, absFinal);
      throw new NotFoundError('Session', sessionId);
    }
    if (!saved.ok) return this.finishUrlFailure(sessionId, fileName, mimeType, url, saved, maxBytes);
    try {
      return await this.finishUrlSuccess(sessionId, fileName, mimeType, url, attachmentId, relPath, absFinal, saved);
    } catch (err) {
      cleanupSessionAttachmentFile(this.ctx.stateDir, absFinal);
      throw err;
    }
  }

  private finishUrlFailure(
    sessionId: string,
    fileName: string,
    mimeType: string | undefined,
    url: string,
    saved: Extract<StreamUrlResult, { ok: false }>,
    maxBytes: number
  ): Promise<{ attachment: AttachmentRecord; imageAsset?: ImageAssetRecord; statuses: AttachmentStatus[] }> {
    if (saved.status === 413) throw new PayloadTooLargeError(maxBytes);
    if (saved.status === 507) throw new AppError('DISK_RESERVE_EXCEEDED', 'Insufficient free disk space', 507);
    if (saved.status === 422) throw new AppError('CHECKSUM_MISMATCH', 'SHA-256 mismatch', 422);
    return this.failUrl(sessionId, fileName, mimeType, url, saved.error);
  }

  private failUrl(
    sessionId: string,
    fileName: string,
    mimeType: string | undefined,
    url: string,
    error: string
  ): Promise<{ attachment: AttachmentRecord; imageAsset?: ImageAssetRecord; statuses: AttachmentStatus[] }> {
    return this.ingestOne(sessionId, { fileName, mimeType, url }, async () => ({ ok: false, status: 0, error }));
  }

  private async finishUrlSuccess(
    sessionId: string,
    fileName: string,
    mimeType: string | undefined,
    url: string,
    attachmentId: string,
    relPath: string,
    absFinal: string,
    saved: Extract<StreamUrlResult, { ok: true }>
  ): Promise<{ attachment: AttachmentRecord; imageAsset?: ImageAssetRecord; statuses: AttachmentStatus[] }> {
    const resolvedMime = pickUrlMime(saved.mimeType, mimeType);
    return this.persistStored({
      sessionId,
      attachmentId,
      fileName,
      mimeType: resolvedMime,
      sourceType: 'url',
      sourceUrl: url,
      relPath,
      absFinal,
      sizeBytes: saved.sizeBytes,
      sha256: saved.sha256
    });
  }

  private async persistBuffer(
    sessionId: string,
    fileName: string,
    mimeType: string | undefined,
    buffer: Buffer,
    sourceType: 'upload' | 'url',
    sourceUrl?: string
  ): Promise<{ attachment: AttachmentRecord; imageAsset?: ImageAssetRecord; statuses: AttachmentStatus[] }> {
    const attachmentId = createId('att');
    const relPath = originalPath(sessionId, attachmentId, fileName);
    const absFinal = join(this.ctx.stateDir, relPath);
    const absPartial = `${absFinal}.partial`;
    try {
      mkdirSync(dirname(absFinal), { recursive: true });
      writeFileSync(absPartial, buffer);
      renameSync(absPartial, absFinal);
    } catch (err) {
      rmSync(absPartial, { force: true });
      rmSync(absFinal, { force: true });
      throw err;
    }
    try {
      return await this.persistStored({
        sessionId,
        attachmentId,
        fileName,
        mimeType,
        sourceType,
        sourceUrl,
        relPath,
        absFinal,
        sizeBytes: buffer.length,
        sha256: sha256Of(buffer)
      });
    } catch (err) {
      cleanupSessionAttachmentFile(this.ctx.stateDir, absFinal);
      throw err;
    }
  }

  private ingestStreamBody(
    sessionId: string,
    request: IncomingMessage | NodeJS.ReadableStream,
    meta?: StreamMeta
  ): Promise<{ attachment: AttachmentRecord; imageAsset?: ImageAssetRecord; statuses: AttachmentStatus[] }> {
    const body = asReadable(request);
    const fileName = resolveFileName(body, meta);
    const settings = resolveIngestionSettings(this.ctx.store);
    const maxBytes = uploadByteCap(fileName, resolveMime(meta, body), settings, this.ctx.store);
    const attachmentId = createId('att');
    const relPath = originalPath(sessionId, attachmentId, fileName);
    const absFinal = join(this.ctx.stateDir, relPath);
    return this.storeThenPersist(sessionId, request, meta, fileName, attachmentId, relPath, absFinal, settings, maxBytes);
  }

  private async storeThenPersist(
    sessionId: string,
    request: IncomingMessage | NodeJS.ReadableStream,
    meta: StreamMeta | undefined,
    fileName: string,
    attachmentId: string,
    relPath: string,
    absFinal: string,
    settings: IngestionSettings,
    maxBytes: number
  ): Promise<{ attachment: AttachmentRecord; imageAsset?: ImageAssetRecord; statuses: AttachmentStatus[] }> {
    let stored: Awaited<ReturnType<typeof storeAttachmentStream>>;
    try {
      stored = await storeAttachmentStream({
        request: asReadable(request),
        absPartial: `${absFinal}.partial`,
        absFinal,
        maxBytes,
        diskReserveBytes: settings.diskReserveBytes,
        stateDir: this.ctx.stateDir,
        expectedSha256: resolveSha(meta, asReadable(request)),
        declaredSize: resolveDeclared(meta, asReadable(request)),
        signal: resolveStreamSignal(request, meta)
      });
    } catch (err) {
      cleanupSessionAttachmentFile(this.ctx.stateDir, absFinal);
      if (!this.ctx.store.getSession(sessionId)) throw new NotFoundError('Session', sessionId);
      throw err;
    }
    if (!this.ctx.store.getSession(sessionId)) {
      cleanupSessionAttachmentFile(this.ctx.stateDir, absFinal);
      throw new NotFoundError('Session', sessionId);
    }
    try {
      return await this.persistStored({
        sessionId,
        attachmentId,
        fileName,
        mimeType: resolveMime(meta, asReadable(request)),
        sourceType: 'upload',
        relPath,
        absFinal,
        sizeBytes: stored.sizeBytes,
        sha256: stored.sha256
      });
    } catch (err) {
      cleanupSessionAttachmentFile(this.ctx.stateDir, absFinal);
      throw err;
    }
  }

  private persistStored(
    input: StoredFile
  ): Promise<{ attachment: AttachmentRecord; imageAsset?: ImageAssetRecord; statuses: AttachmentStatus[] }> {
    if (isImageFileName(input.fileName, input.mimeType)) return this.persistImage(input);
    const kind = mediaKindOf(input.fileName, input.mimeType);
    if (kind) return this.persistMedia(input, kind);
    return this.persistDocument(input, resolveIngestionSettings(this.ctx.store));
  }

  private persistMedia(
    input: StoredFile,
    kind: 'audio' | 'video'
  ): Promise<{ attachment: AttachmentRecord; imageAsset?: ImageAssetRecord; statuses: AttachmentStatus[] }> {
    const mimeType = mediaMime(input.fileName, kind, input.mimeType);
    const settings = resolveIngestionSettings(this.ctx.store);
    const cap = uploadByteCap(input.fileName, mimeType, settings, this.ctx.store);
    if (exceedsByteCap(input.sizeBytes, cap)) {
      cleanupSessionAttachmentFile(this.ctx.stateDir, input.absFinal);
      throw new PayloadTooLargeError(cap);
    }
    return Promise.resolve(this.saveRecord({ ...input, mimeType }, readyMedia(input, kind)));
  }

  private persistImage(
    input: StoredFile
  ): Promise<{ attachment: AttachmentRecord; imageAsset?: ImageAssetRecord; statuses: AttachmentStatus[] }> {
    if (input.sizeBytes > imageByteLimit()) return Promise.resolve(this.saveRecord(input, degradedImage(input)));
    return this.saveInlineImage(input);
  }

  private async saveInlineImage(
    input: StoredFile
  ): Promise<{ attachment: AttachmentRecord; imageAsset?: ImageAssetRecord; statuses: AttachmentStatus[] }> {
    try {
      const image = await ingestImageAsset(this.ctx.store, this.ctx.stateDir, {
        sessionId: input.sessionId,
        buffer: await readFile(input.absFinal),
        mimeType: imageMime(input.fileName, input.mimeType),
        sourceType: input.sourceType,
        sourceUrl: input.sourceUrl,
        requireSession: true
      });
      await rm(input.absFinal, { force: true });
      pruneEmptyDirs(this.ctx.stateDir, 'attachments', dirname(input.absFinal));
      return this.saveRecord(input, readyImage(input, image.id));
    } catch (err) {
      if (err instanceof NotFoundError) throw err;
      return this.saveRecord(input, failedImage(input, errorText(err)));
    }
  }

  private async persistDocument(
    input: StoredFile,
    settings: IngestionSettings
  ): Promise<{ attachment: AttachmentRecord; imageAsset?: ImageAssetRecord; statuses: AttachmentStatus[] }> {
    const head = await readHeadSafe(input.absFinal, input.fileName, settings, input.mimeType);
    return this.saveRecord(input, documentFields(input, head));
  }

  private imageFor(id: string | undefined): ImageAssetRecord | undefined {
    if (!id) return undefined;
    return this.ctx.store.getImageAsset(id);
  }

  private attachmentRow(input: StoredFile, fields: RecordFields): AttachmentRecord {
    return {
      id: input.attachmentId,
      sessionId: input.sessionId,
      fileName: input.fileName,
      mimeType: input.mimeType,
      kind: fields.kind,
      sourceType: input.sourceType,
      sourceUrl: input.sourceUrl,
      localRelPath: fields.localRelPath,
      sizeBytes: input.sizeBytes,
      status: fields.status,
      statusReason: fields.statusReason,
      encoding: fields.encoding,
      imageAssetId: fields.imageAssetId,
      emitText: fields.emitText,
      sha256: fields.sha256 ?? input.sha256,
      headPreview: fields.headPreview,
      structure: fields.structure,
      createdAt: nowIso()
    };
  }

  private saveRecord(
    input: StoredFile,
    fields: RecordFields
  ): { attachment: AttachmentRecord; imageAsset?: ImageAssetRecord; statuses: AttachmentStatus[] } {
    if (!this.ctx.store.getSession(input.sessionId)) {
      this.cleanupOrphanImage(fields.imageAssetId);
      cleanupSessionAttachmentFile(this.ctx.stateDir, input.absFinal);
      throw new NotFoundError('Session', input.sessionId);
    }
    const attachment = this.attachmentRow(input, fields);
    this.ctx.store.createAttachment(attachment);
    return { attachment, imageAsset: this.imageFor(fields.imageAssetId), statuses: [statusOf(input.fileName, fields)] };
  }

  private cleanupOrphanImage(imageAssetId: string | undefined): void {
    if (!imageAssetId) return;
    const asset = this.ctx.store.getImageAsset(imageAssetId);
    if (!asset) return;
    this.ctx.store.deleteImageAsset(imageAssetId);
    try {
      const abs = join(this.ctx.stateDir, asset.localRelPath);
      rmSync(abs, { force: true });
      pruneEmptyDirs(this.ctx.stateDir, 'images', dirname(abs));
    } catch {
      /* best effort */
    }
  }
}
