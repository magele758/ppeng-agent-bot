import { access, readFile, stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import type { SqliteStateStore } from '../storage.js';
import type { ToolContract, ToolExecutionResult } from '../types.js';
import { decodeTextBytes } from '../ingestion/encoding-policy.js';
import { fenceExternalContent } from '../safety/external-content.js';
import type { AttachmentRecord } from '../ingestion/attachment-ingest-service.js';
import { readAttachmentWindow } from '../ingestion/head/index.js';
import type { AttachmentReadWindowArgs, AttachmentReadWindowInput } from '../ingestion/head-types.js';
import { resolveIngestionSettings, type IngestionSettings } from '../ingestion/settings.js';

type ReadArgs = AttachmentReadWindowArgs & Record<string, unknown>;

const WINDOW_ARG_KEYS = [
  'mode', 'startLine', 'lineCount', 'byteOffset', 'sheet', 'startRow', 'endRow', 'rowOffset',
  'maxRows', 'columns', 'headerRow', 'section', 'startPara', 'paraCount', 'pageStart', 'pageEnd'
] as const;

const EXTERNAL_FENCE_START = '«external ';
const EXTERNAL_FENCE_END = '«end external»';

function hasWindowArgs(args: ReadArgs): boolean {
  const bag = args as Record<string, unknown>;
  return WINDOW_ARG_KEYS.some((key) => bag[key] !== undefined && bag[key] !== null);
}

/** emitText is stored fenced. Page the inner body, then fence the returned slice once. */
function unwrapFence(text: string): string {
  if (!text.startsWith(EXTERNAL_FENCE_START) || !text.endsWith(EXTERNAL_FENCE_END)) return text;
  const headerEnd = text.indexOf('»\n');
  const footerAt = text.lastIndexOf(`\n${EXTERNAL_FENCE_END}`);
  return headerEnd < 0 || footerAt <= headerEnd ? text : text.slice(headerEnd + 2, footerAt);
}

/** Absolute original path, only when it stays inside stateDir. */
export function attachmentOriginalPath(stateDir: string, row: Pick<AttachmentRecord, 'localRelPath'>): string | undefined {
  if (!row.localRelPath) return undefined;
  const root = resolve(stateDir);
  const abs = resolve(root, row.localRelPath);
  return abs.startsWith(root + sep) ? abs : undefined;
}

/** Shared input for readAttachmentWindow / searchAttachmentContent. */
export function attachmentWindowInput(
  row: AttachmentRecord,
  absPath: string,
  stateDir: string,
  sessionId: string,
  settings: Pick<IngestionSettings, 'attachmentDerivedMaxBytesPerSession'>
): AttachmentReadWindowInput {
  return {
    absPath,
    fileName: row.fileName,
    derivedDir: join(stateDir, 'attachments', sessionId, row.id, 'derived'),
    sessionAttachmentsDir: join(stateDir, 'attachments', sessionId),
    encoding: row.encoding,
    structure: row.structure,
    maxDerivedBytes: settings.attachmentDerivedMaxBytesPerSession
  };
}

async function fileSize(abs: string): Promise<number | undefined> {
  try {
    return (await stat(abs)).size;
  } catch {
    return undefined;
  }
}

function smallInlineText(row: AttachmentRecord, inlineMaxBytes: number): boolean {
  return row.kind === 'rawtext' && row.sizeBytes <= inlineMaxBytes;
}

/** Window reads are used for structured files, new window args, and large raw text. */
function wantsWindow(row: AttachmentRecord, args: ReadArgs, inlineMaxBytes: number): boolean {
  if (!row.localRelPath) return false;
  const windowArgs = hasWindowArgs(args);
  if (!windowArgs && smallInlineText(row, inlineMaxBytes)) return false;
  return Boolean(row.structure) || windowArgs || row.kind === 'rawtext';
}

async function readWindow(
  row: AttachmentRecord,
  args: ReadArgs,
  abs: string,
  stateDir: string,
  sessionId: string,
  settings: IngestionSettings
): Promise<ToolExecutionResult> {
  const actual = await fileSize(abs);
  const modified = actual !== undefined && actual !== row.sizeBytes;
  const result = await readAttachmentWindow(
    attachmentWindowInput(row, abs, stateDir, sessionId, settings),
    { ...args, id: row.id }
  );
  const integrity = modified ? 'original_modified' : (result.integrity ?? 'ok');
  const reason = modified
    ? `Original on disk is ${actual} bytes but ${row.sizeBytes} were stored at upload. The file may have been modified.`
    : result.reason;
  const next = result.next ? { id: row.id, ...result.next } : null;
  return {
    ok: true,
    content: JSON.stringify({
      file: row.fileName,
      id: row.id,
      format: result.format,
      range: result.range,
      total: result.total,
      truncated: result.truncated,
      next,
      source: result.source,
      integrity,
      ...(reason ? { reason } : {}),
      archive: row.artifactHandle,
      content: fenceExternalContent({ source: 'attachment', label: row.fileName, body: result.content })
    })
  };
}

/**
 * Legacy character paging. Small inline text (at most inlineTextMaxBytes, a few
 * hundred KB at most) is decoded from the original; anything larger goes through
 * bounded windows instead, never a whole-file read.
 */
async function legacyText(row: AttachmentRecord, abs: string | undefined, inlineMaxBytes: number): Promise<string> {
  if (abs && smallInlineText(row, inlineMaxBytes)) {
    try {
      return decodeTextBytes(await readFile(abs), row.encoding === 'gbk').text;
    } catch {
      /* fall back to the stored emit text */
    }
  }
  return unwrapFence(row.emitText ?? '');
}

function imageLimitNote(row: AttachmentRecord): string {
  if (row.status === 'degraded' || row.statusReason === 'image_too_large_for_inline') {
    return '原件已落盘，但超出内联图片字节大小上限，无法作为内联图片读取。';
  }
  const reason = row.statusReason ? `原因: ${row.statusReason}。` : '';
  return `原件已落盘，但没有可内联的图片资产。${reason}`;
}

function imageWithoutAsset(row: AttachmentRecord): ToolExecutionResult {
  return {
    ok: true,
    content: JSON.stringify({
      file: row.fileName,
      id: row.id,
      kind: 'image',
      sizeBytes: row.sizeBytes,
      status: row.status,
      reason: row.statusReason ?? null,
      content: fenceExternalContent({ source: 'attachment', label: row.fileName, body: imageLimitNote(row) })
    })
  };
}

function legacySlice(row: AttachmentRecord, args: ReadArgs, text: string): ToolExecutionResult {
  const offset = Math.max(0, Math.trunc(args.offset ?? 0));
  const limit = Math.min(16000, Math.max(1, args.maxChars ?? 12000));
  return {
    ok: true,
    content: JSON.stringify({
      file: row.fileName,
      id: row.id,
      offset,
      totalChars: text.length,
      archive: row.artifactHandle,
      content: fenceExternalContent({ source: 'attachment', label: row.fileName, body: text.slice(offset, offset + limit) })
    })
  };
}

/** Guarantees lastAccessAt strictly advances so concurrent retention sweeps detect every reopen. */
function nextAccessIso(previous?: string): string {
  const nowMs = Date.now();
  const prevMs = previous ? Date.parse(previous) : Number.NaN;
  const nextMs = Number.isFinite(prevMs) && nowMs <= prevMs ? prevMs + 1 : nowMs;
  return new Date(nextMs).toISOString();
}

async function readImage(store: SqliteStateStore, row: AttachmentRecord, sessionId: string, stateDir: string): Promise<ToolExecutionResult> {
  const asset = store.getImageAsset(row.imageAssetId!);
  if (asset?.sessionId !== sessionId) return { ok: false, content: 'Original image unavailable.' };
  await access(join(stateDir, asset.localRelPath));
  const latest = store.getImageAsset(asset.id);
  if (latest?.sessionId !== sessionId) return { ok: false, content: 'Original image unavailable.' };
  store.updateImageAsset(asset.id, { retentionTier: 'hot', lastAccessAt: nextAccessIso(latest.lastAccessAt) });
  return {
    ok: true,
    content: JSON.stringify({ file: row.fileName, id: row.id, imageAssetId: asset.id }),
    images: [{ type: 'image', assetId: asset.id, mimeType: asset.mimeType }]
  };
}

const sheetSchema = { oneOf: [{ type: 'string' }, { type: 'integer', minimum: 0 }] };
const columnsSchema = { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] };

export function chatAttachmentTool(store: SqliteStateStore): ToolContract<ReadArgs> {
  return {
    name: 'read_chat_attachment',
    description:
      'List versions sent in this conversation in message order (no id). Pass an id to reopen an original, including after compaction; large originals are read as bounded windows, never whole. mode: auto|outline|lines|bytes|sheet|section|pages. Spreadsheets: sheet + startRow/endRow (real row numbers) or rowOffset/maxRows, columns, headerRow. Text/CSV: startLine+lineCount or byteOffset. Documents: section or startPara+paraCount. PDF: pageStart..pageEnd. Follow the returned next for the following window. Legacy offset/maxChars still page character text. Images return pixels or can be inspected with vision_analyze using the image asset id. Use search_chat_attachment to find content.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        offset: { type: 'integer', minimum: 0 },
        maxChars: { type: 'integer', minimum: 1, maximum: 16000 },
        mode: { type: 'string', enum: ['auto', 'outline', 'lines', 'bytes', 'sheet', 'section', 'pages'] },
        startLine: { type: 'integer', minimum: 0 },
        lineCount: { type: 'integer', minimum: 1 },
        byteOffset: { type: 'integer', minimum: 0 },
        sheet: sheetSchema,
        startRow: { type: 'integer', minimum: 1 },
        endRow: { type: 'integer', minimum: 1 },
        rowOffset: { type: 'integer', minimum: 0 },
        maxRows: { type: 'integer', minimum: 1 },
        columns: columnsSchema,
        headerRow: { type: 'integer', minimum: 1 },
        section: sheetSchema,
        startPara: { type: 'integer', minimum: 0 },
        paraCount: { type: 'integer', minimum: 1 },
        pageStart: { type: 'integer', minimum: 1 },
        pageEnd: { type: 'integer', minimum: 1 }
      },
      additionalProperties: false
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    ptc: { kind: 'read' },
    async execute(context, args) {
      const sessionId = context.session.id;
      const rows = store.listSentAttachments(sessionId);
      const offset = Math.max(0, Math.trunc(args.offset ?? 0));
      if (!args.id) {
        return {
          ok: true,
          content: JSON.stringify({ versions: rows.slice(offset, offset + 50), total: rows.length, offset })
        };
      }

      const row = rows.some((entry) => entry.id === args.id) ? store.getAttachment(args.id) : undefined;
      if (!row) return { ok: false, content: 'Attachment unavailable in this conversation.' };
      if (row.imageAssetId) return readImage(store, row, sessionId, context.stateDir);
      if (row.kind === 'image') return imageWithoutAsset(row);

      const settings = resolveIngestionSettings(store);
      const abs = attachmentOriginalPath(context.stateDir, row);
      if (abs && wantsWindow(row, args, settings.inlineTextMaxBytes) && (await fileSize(abs)) !== undefined) {
        return readWindow(row, args, abs, context.stateDir, sessionId, settings);
      }
      return legacySlice(row, args, await legacyText(row, abs, settings.inlineTextMaxBytes));
    }
  };
}
