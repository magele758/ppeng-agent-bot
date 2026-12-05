import { open, stat } from 'node:fs/promises';
import { extname, posix } from 'node:path';
import type {
  AttachmentReadWindowArgs,
  AttachmentReadWindowInput,
  AttachmentReadWindowResult,
  AttachmentSearchArgs,
  AttachmentSearchItemInput,
  AttachmentSearchResult,
  ExtractHeadOptions,
  HeadExtract,
  HeadExtractorKind,
  HeadStructure
} from '../head-types.js';
import {
  DEFAULT_ATTACHMENT_SCAN_BUDGET_MS, DEFAULT_HEAD_PREVIEW_CHARS, DEFAULT_HEAD_SAMPLE_LINES
} from '../settings.js';
import { boundedInt, makeWindow, maxWindowChars, previewSlice, queryMatcher, scanExhausted, whereMatcher } from './common.js';
import type { SearchPosition, SearchScan } from './common.js';
import { extractDocxHead, readDocxWindow, searchDocx } from './docx-reader.js';
import { extractPdfHead, readPdfPages, searchPdf } from './pdf-reader.js';
import { extractTextHead, readTextWindow, searchText } from './text-reader.js';
import { extractXlsxHead, readXlsxWindow, searchXlsx } from './xlsx-reader.js';
import { OLE_MAGIC, openZip } from './zip-random.js';
import type { ZipArchive, ZipEntry } from './zip-random.js';
import { xmlEvents } from './xml.js';

const extractors: Record<string, HeadExtractorKind> = {
  '.csv': 'csv', '.tsv': 'csv', '.jsonl': 'jsonl', '.ndjson': 'jsonl',
  '.xlsx': 'xlsx', '.xlsm': 'xlsx', '.docx': 'docx', '.pptx': 'pptx', '.pdf': 'pdf',
  '.xls': 'ole', '.doc': 'ole', '.ppt': 'ole'
};

async function isOle(path: string): Promise<boolean> {
  const file = await open(path, 'r');
  try {
    const magic = Buffer.alloc(4);
    const { bytesRead } = await file.read(magic, 0, magic.length, 0);
    return bytesRead === magic.length && magic.equals(OLE_MAGIC.subarray(0, 4));
  } finally {
    await file.close();
  }
}

const JSONL_MIMES = new Set(['application/x-ndjson', 'application/ndjson', 'application/jsonl', 'application/jsonlines']);

function formatFor(fileName: string, mimeType?: string): HeadExtractorKind {
  const byExt = extractors[extname(fileName).toLowerCase()];
  if (byExt) return byExt;
  const mime = mimeType?.toLowerCase().split(';')[0]?.trim() ?? '';
  if (JSONL_MIMES.has(mime)) return 'jsonl';
  return 'text';
}

function extractOptions(options: Partial<ExtractHeadOptions> | undefined): ExtractHeadOptions {
  return {
    gbkFallback: options?.gbkFallback ?? true,
    headPreviewChars: boundedInt(options?.headPreviewChars, DEFAULT_HEAD_PREVIEW_CHARS, 1, 16_000),
    headSampleLines: boundedInt(options?.headSampleLines, DEFAULT_HEAD_SAMPLE_LINES, 1, 200),
    mimeType: options?.mimeType
  };
}

function unreadable(structure: HeadStructure, reason: string, statusReason = reason): HeadExtract {
  return {
    headPreview: '',
    status: 'degraded',
    statusReason,
    structure: { ...structure, reason, scanState: 'failed' }
  };
}

function describeError(error: unknown): string {
  const detail = error instanceof Error ? error.message : '';
  return /[\u3400-\u9fff]/.test(detail) ? detail : '无法读取文件内容，文件可能损坏或使用了不受支持的格式。';
}

interface Slide {
  page: number;
  entry: ZipEntry;
}

async function presentationOrder(zip: ZipArchive): Promise<{ first: Slide[]; slideCount: number } | undefined> {
  const manifest = await zip.find('ppt/presentation.xml');
  const rels = await zip.find('ppt/_rels/presentation.xml.rels');
  if (!manifest || !rels) return;
  const ids: string[] = [];
  let slideCount = 0;
  for await (const event of xmlEvents(zip.stream(manifest, 512 * 1024))) {
    if (event.type !== 'start' || event.name !== 'sldId') continue;
    slideCount++;
    if (ids.length < 2 && event.attrs.id) ids.push(event.attrs.id);
  }
  const first: Slide[] = [];
  for await (const event of xmlEvents(zip.stream(rels, 512 * 1024))) {
    if (event.type !== 'start' || event.name !== 'Relationship') continue;
    const page = ids.indexOf(event.attrs.Id ?? '') + 1;
    const { Target, Type, TargetMode } = event.attrs;
    if (!page || !Target || TargetMode === 'External' || !Type?.endsWith('/slide')) continue;
    const path = posix.normalize(Target.startsWith('/') ? Target.slice(1) : posix.join('ppt', Target));
    if (!path.startsWith('ppt/slides/')) continue;
    const entry = await zip.find(path);
    if (entry) first.push({ page, entry });
    if (first.length === ids.length) break;
  }
  if (first.length) return { first: first.sort((a, b) => a.page - b.page), slideCount };
}

async function numberedSlides(zip: ZipArchive): Promise<{ first: Slide[]; slideCount: number }> {
  const first: Slide[] = [];
  let slideCount = 0;
  for await (const entry of zip.entries()) {
    const match = /^ppt\/slides\/slide(\d+)\.xml$/.exec(entry.name);
    if (!match) continue;
    slideCount++;
    first.push({ page: Number(match[1]), entry });
    first.sort((a, b) => a.page - b.page);
    if (first.length > 2) first.pop();
  }
  return { first, slideCount };
}

async function pptxHead(absPath: string, structure: HeadStructure, options: ExtractHeadOptions): Promise<HeadExtract> {
  const zip = await openZip(absPath);
  try {
    const { first, slideCount } = (await presentationOrder(zip)) ?? await numberedSlides(zip);
    if (!slideCount) return unreadable(structure, 'PPTX 文件没有可读取的幻灯片。');
    let output = '';
    let previewSlides = 0;
    for (const { page, entry } of first) {
      if (output.length >= options.headPreviewChars) break;
      previewSlides++;
      output += `${output ? '\n\n' : ''}[第 ${page} 张幻灯片]\n`;
      let text = false;
      for await (const event of xmlEvents(zip.stream(entry, 512 * 1024))) {
        if (event.type === 'start' && event.name === 't') text = true;
        if (event.type === 'end' && event.name === 't') {
          text = false;
          output += '\n';
        }
        if (event.type === 'text' && text) output += previewSlice(event.text, Math.max(0, options.headPreviewChars - output.length));
        if (output.length >= options.headPreviewChars) break;
      }
    }
    const truncated = slideCount > previewSlides || output.length >= options.headPreviewChars
      || first.some(({ entry }) => entry.size > 512 * 1024);
    return {
      headPreview: previewSlice(output.trimEnd(), options.headPreviewChars), status: 'ready',
      structure: { ...structure, pptx: { slideCount, previewSlides }, truncated, scanState: truncated ? 'head' : 'complete' }
    };
  } finally {
    await zip.close();
  }
}

export async function extractHead(
  absPath: string,
  fileName: string,
  options?: Partial<ExtractHeadOptions>
): Promise<HeadExtract> {
  const info = await stat(absPath);
  const structure: HeadStructure = {
    version: 1, extractor: formatFor(fileName, options?.mimeType), byteSize: info.size,
    mtimeMs: info.mtimeMs, truncated: false, scanState: 'head'
  };
  const opts = extractOptions(options);
  try {
    if (structure.extractor === 'ole' || await isOle(absPath)) {
      const suffix = extname(fileName).toLowerCase();
      const kind = suffix === '.xls' ? 'xls' : suffix === '.doc' ? 'doc' : 'unknown';
      return unreadable({ ...structure, extractor: 'ole', ole: { kind, streams: [] } },
        '旧版 OLE/CFB 或加密 Office 文档无法直接读取，请转存为未加密的 XLSX、DOCX 或文本后上传。');
    }
    switch (structure.extractor) {
      case 'xlsx': return await extractXlsxHead(absPath, structure, opts);
      case 'docx': return await extractDocxHead(absPath, structure, opts);
      case 'pdf': return await extractPdfHead(absPath, structure, opts);
      case 'pptx': return await pptxHead(absPath, structure, opts);
      default: return await extractTextHead(absPath, fileName, structure, opts);
    }
  } catch (error) {
    return unreadable(structure, describeError(error));
  }
}

function hasChanged(info: { size: number; mtimeMs: number }, structure: HeadStructure | undefined): boolean {
  if (!structure) return false;
  return info.size !== structure.byteSize || (structure.mtimeMs !== undefined && info.mtimeMs !== structure.mtimeMs);
}

function needsFreshHead(
  args: AttachmentReadWindowArgs,
  format: HeadStructure['extractor'],
  changed: boolean
): boolean {
  if (args.mode === 'outline' || format === 'pptx' || format === 'ole') return true;
  if (!changed) return false;
  return format === 'text' || format === 'csv' || format === 'jsonl';
}

function resolveWindowStructure(
  head: Awaited<ReturnType<typeof extractHead>> | undefined,
  changed: boolean,
  input: AttachmentReadWindowInput,
  format: HeadStructure['extractor'],
  info: { size: number; mtimeMs: number }
): HeadStructure {
  if (head?.structure) return head.structure;
  if (!changed && input.structure) return input.structure;
  return {
    version: 1,
    extractor: format,
    byteSize: info.size,
    mtimeMs: info.mtimeMs,
    truncated: false,
    scanState: 'head'
  };
}

function pptxWindowSlice(
  fallback: AttachmentReadWindowResult,
  text: string,
  structure: HeadStructure,
  limit: number
): AttachmentReadWindowResult {
  return {
    ...fallback,
    content: previewSlice(text, limit),
    truncated: structure.truncated || text.length > limit
  };
}

async function dispatchExtractorWindow(
  input: AttachmentReadWindowInput,
  args: AttachmentReadWindowArgs,
  structure: HeadStructure,
  headPreview: string | undefined,
  fallback: AttachmentReadWindowResult,
  changed: boolean
): Promise<AttachmentReadWindowResult> {
  if (structure.extractor === 'xlsx') return readXlsxWindow(input, args, structure);
  if (structure.extractor === 'docx') return readDocxWindow(input, args, structure);
  if (structure.extractor === 'pdf') return readPdfPages(input, args, structure);
  if (structure.extractor === 'pptx') return pptxWindowSlice(fallback, headPreview ?? '', structure, maxWindowChars(args));
  if (structure.extractor === 'text' || structure.extractor === 'csv' || structure.extractor === 'jsonl') {
    return readTextWindow(changed ? { ...input, encoding: undefined } : input, args, structure);
  }
  return { ...fallback, reason: structure.reason };
}

export async function readAttachmentWindow(
  input: AttachmentReadWindowInput,
  args: AttachmentReadWindowArgs
): Promise<AttachmentReadWindowResult> {
  const info = await stat(input.absPath);
  const changed = hasChanged(info, input.structure);
  const format = formatFor(input.fileName);
  const head = needsFreshHead(args, format, changed) ? await extractHead(input.absPath, input.fileName) : undefined;
  const structure = resolveWindowStructure(head, changed, input, format, info);
  const fallback = makeWindow(structure.extractor, info.size);
  let result: AttachmentReadWindowResult;
  try {
    if (structure.scanState === 'failed') {
      result = { ...fallback, reason: structure.reason };
    } else if (args.mode === 'outline') {
      const outline = JSON.stringify(structure, null, 2);
      const limit = maxWindowChars(args);
      result = { ...fallback, content: previewSlice(outline, limit), truncated: outline.length > limit };
    } else {
      result = await dispatchExtractorWindow(input, args, structure, head?.headPreview, fallback, changed);
    }
  } catch (error) {
    result = { ...fallback, reason: describeError(error) };
  }
  return { ...result, integrity: changed ? 'original_modified' : 'ok' };
}

interface Cursor {
  id: string;
  position: SearchPosition;
}

const cursorKeys = ['offset', 'row', 'sheet', 'para', 'page', 'line'] as const;

function readCursor(encoded: string | undefined): Cursor | undefined {
  if (!encoded) return;
  try {
    if (encoded.length > 2048) throw new RangeError();
    const { id, position } = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Cursor;
    if (typeof id !== 'string' || typeof position !== 'object' || !position) throw new TypeError();
    const clean: SearchPosition = {};
    for (const key of cursorKeys) {
      const value = position[key];
      if (value === undefined) continue;
      if (!Number.isSafeInteger(value) || value < 0) throw new RangeError();
      clean[key] = value;
    }
    return { id, position: clean };
  } catch {
    throw new Error('搜索游标无效，请重新开始搜索。');
  }
}

async function searchItem(
  item: AttachmentSearchItemInput, args: AttachmentSearchArgs, position: SearchPosition, scan: SearchScan
): Promise<SearchPosition | undefined> {
  const format = item.structure?.extractor ?? formatFor(item.fileName);
  if (item.structure?.scanState === 'failed') return;
  switch (format) {
    case 'xlsx': return searchXlsx(item, args, position, scan);
    case 'docx': return args.where?.length ? undefined : searchDocx(item, args, position, scan);
    case 'pdf': return args.where?.length ? undefined : searchPdf(item, args, position, scan);
    case 'text':
    case 'csv':
    case 'jsonl': return searchText(item, args, position, scan);
    default: return;
  }
}

export async function searchAttachmentContent(
  items: AttachmentSearchItemInput[],
  args: AttachmentSearchArgs
): Promise<AttachmentSearchResult> {
  const begun = Date.now();
  const budget = boundedInt(args.budgetMs, DEFAULT_ATTACHMENT_SCAN_BUDGET_MS, 1, 60_000);
  const scan: SearchScan = {
    deadline: begun + budget,
    signal: AbortSignal.timeout(budget),
    matches: [], bytes: 0, rows: 0, lines: 0, pages: 0,
    limit: boundedInt(args.maxResults, 20, 1, 200),
    query: queryMatcher(args.query ?? '', args.mode ?? 'substring', args.caseSensitive === true),
    where: whereMatcher(args.where ?? [], args.caseSensitive === true)
  };
  const selected = args.id === undefined ? items : items.filter((item) => item.id === args.id);
  const cursor = readCursor(args.cursor);
  const first = cursor ? selected.findIndex((item) => item.id === cursor.id) : 0;
  let nextCursor: string | undefined;
  if ((args.query || args.where?.length) && first >= 0) {
    for (let index = first; index < selected.length; index++) {
      const item = selected[index]!;
      const start = index === first ? cursor?.position ?? {} : {};
      let position: SearchPosition | undefined = start;
      if (!scanExhausted(scan)) {
        try {
          position = await searchItem(item, args, start, scan);
        } catch {
          // A corrupt or unavailable original does not block searching the remaining attachments.
          position = scan.signal.aborted ? start : undefined;
        }
      }
      if (position) {
        nextCursor = Buffer.from(JSON.stringify({ id: item.id, position })).toString('base64url');
        break;
      }
    }
  }
  return {
    matches: scan.matches, ...(nextCursor ? { nextCursor } : {}),
    scanned: {
      bytes: scan.bytes, rows: scan.rows, lines: scan.lines, pages: scan.pages,
      elapsedMs: Date.now() - begun, complete: nextCursor === undefined
    }
  };
}
