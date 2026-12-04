import { spawn } from 'node:child_process';
import { open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInflate } from 'node:zlib';
import { sanitizeSpawnEnv } from '../../sandbox/env-sanitizer.js';
import type {
  AttachmentReadWindowArgs,
  AttachmentReadWindowInput,
  AttachmentReadWindowResult,
  AttachmentSearchArgs,
  AttachmentSearchItemInput,
  ExtractHeadOptions,
  HeadExtract,
  HeadStructure
} from '../head-types.js';
import {
  boundedInt, makeWindow, maxWindowChars, previewSlice, scanExhausted, type SearchPosition, type SearchScan
} from './common.js';

const NATIVE_TIMEOUT_MS = 1_800;
const PDF_READ_TIMEOUT_MS = 6_000;
const OUTPUT_BYTES = 256 * 1024;
const FALLBACK_HEAD_BYTES = 2 * 1024 * 1024;
const FALLBACK_TAIL_BYTES = 64 * 1024;
const FALLBACK_OBJECTS = 20_000;
const MAX_WINDOW_PAGES = 24;

interface NativeOutput {
  text: string;
  stderr: string;
  ok: boolean;
  truncated: boolean;
  unavailable: boolean;
}

interface PdfPage {
  text: string;
  truncated: boolean;
}

interface PdfObject {
  header: string;
  stream?: Buffer;
}

interface FallbackPdf {
  pages?: number;
  encrypted: boolean;
  content: PdfObject[][];
}

interface PdfReader {
  path: string;
  version?: string;
  linearized: boolean;
  title?: string;
  pages?: number;
  encrypted: boolean;
  fallback?: Promise<FallbackPdf>;
  nativeTextUnavailable?: boolean;
}

function runExtractor(
  command: 'pdfinfo' | 'pdftotext',
  args: string[],
  limit: number,
  signal?: AbortSignal
): Promise<NativeOutput> {
  if (signal?.aborted) return Promise.resolve({ text: '', stderr: '', ok: false, truncated: false, unavailable: false });
  return new Promise((finish) => {
    const child = spawn(command, args, {
      env: sanitizeSpawnEnv({ stripCredentials: true, overrides: { LC_ALL: 'C' } }),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    const output: Buffer[] = [];
    const errors: Buffer[] = [];
    let outputBytes = 0;
    let errorBytes = 0;
    let truncated = false;
    let stopped = false;
    let unavailable = false;
    const stop = () => {
      stopped = true;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(stop, NATIVE_TIMEOUT_MS);
    signal?.addEventListener('abort', stop, { once: true });
    child.stdout.on('data', (chunk: Buffer) => {
      const accepted = chunk.subarray(0, limit - outputBytes);
      if (accepted.length) {
        output.push(accepted);
        outputBytes += accepted.length;
      }
      if (accepted.length < chunk.length) {
        truncated = true;
        stop();
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      const accepted = chunk.subarray(0, 4_096 - errorBytes);
      if (accepted.length) {
        errors.push(accepted);
        errorBytes += accepted.length;
      }
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      unavailable ||= error.code === 'ENOENT';
      stopped = true;
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      // A capped UTF-8 prefix may end mid-character.
      const decoder = new TextDecoder();
      finish({
        text: decoder.decode(Buffer.concat(output, outputBytes), { stream: truncated }),
        stderr: Buffer.concat(errors, errorBytes).toString('utf8'),
        ok: code === 0 && !stopped,
        truncated,
        unavailable
      });
    });
  });
}

async function readAt(path: string, maxBytes: number): Promise<Buffer> {
  const file = await open(path, 'r');
  try {
    const bytes = Buffer.alloc(maxBytes);
    const { bytesRead } = await file.read(bytes, 0, maxBytes, 0);
    return bytes.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

function pageCount(value: string | undefined): number | undefined {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function indirectRefs(value: string): string[] {
  return Array.from(value.matchAll(/(\d{1,10})[\t\r\n ]+(\d{1,10})[\t\r\n ]+R\b/g), (match) => match[1] + ' ' + match[2]);
}

function propertyRefs(header: string, name: 'Kids' | 'Contents' | 'Pages'): string[] {
  const prop = new RegExp('/' + name + '\\s*(\\[[^\\]]*\\]|\\d{1,10}\\s+\\d{1,10}\\s+R\\b)', 'u');
  return indirectRefs(prop.exec(header)?.[1] ?? '');
}

function bodyOfObject(
  source: string,
  bytes: Buffer,
  start: number,
  headerEnd: number,
  end = headerEnd
): PdfObject {
  const prefix = source.slice(start, Math.min(headerEnd, start + 16 * 1024));
  const marker = /\bstream(?:\r\n|\r|\n)/u.exec(prefix);
  if (!marker) return { header: prefix };
  const header = prefix.slice(0, marker.index);
  const from = start + marker.index + marker[0].length;
  const directLength = /\/Length[\t\r\n ]+(\d+)\b(?![\t\r\n ]+\d+[\t\r\n ]+R\b)/u.exec(header);
  if (directLength) {
    const to = from + Number(directLength[1]);
    return { header, stream: to <= end ? bytes.subarray(from, to) : undefined };
  }
  const to = source.indexOf('endstream', from);
  return { header, stream: to >= from && to < end ? bytes.subarray(from, to) : undefined };
}

function indexObjects(bytes: Buffer, source: string, result: Map<string, PdfObject>): void {
  const objects = /(?:^|\s)(\d{1,10})\s+(\d{1,10})\s+obj\b/gu;
  for (let match = objects.exec(source); match && result.size < FALLBACK_OBJECTS; match = objects.exec(source)) {
    const start = objects.lastIndex;
    let end = source.indexOf('endobj', start);
    if (end === -1) break;
    const object = bodyOfObject(source, bytes, start, end, source.length);
    if (object.stream) {
      const streamEnd = object.stream.byteOffset - bytes.byteOffset + object.stream.byteLength;
      end = source.indexOf('endobj', streamEnd);
      if (end === -1) break;
    }
    result.set(match[1] + ' ' + match[2], object);
    objects.lastIndex = end + 'endobj'.length;
  }
}

function treePages(objects: Map<string, PdfObject>, root: string): PdfObject[] | undefined {
  const pending = [root];
  const visited = new Set<string>();
  const pages: PdfObject[] = [];
  while (pending.length) {
    const id = pending.pop()!;
    if (visited.has(id)) return undefined;
    visited.add(id);
    const object = objects.get(id);
    if (!object) return undefined;
    if (/\/Type\s*\/Page\b/u.test(object.header)) pages.push(object);
    else {
      const children = propertyRefs(object.header, 'Kids');
      if (!children.length) return undefined;
      for (let index = children.length - 1; index >= 0; index--) pending.push(children[index]!);
    }
  }
  return pages;
}

function contentStreams(page: PdfObject, objects: Map<string, PdfObject>): PdfObject[] {
  const streams: PdfObject[] = [];
  for (const id of propertyRefs(page.header, 'Contents')) {
    const content = objects.get(id);
    if (content?.stream) streams.push(content);
    else if (content?.header.trimStart().startsWith('[')) {
      for (const nestedRef of indirectRefs(content.header)) {
        const stream = objects.get(nestedRef);
        if (stream?.stream) streams.push(stream);
      }
    }
  }
  return streams;
}

function extractBoundedStreamObject(
  bytes: Buffer,
  source: string,
  start: number,
  matchIndex: number,
  endAfterStream: number
): PdfObject | undefined {
  if (start < 0 || matchIndex - start > 16 * 1024) return undefined;
  const object = bodyOfObject(source, bytes, start, endAfterStream);
  return object.stream ? object : undefined;
}

function standaloneStreams(bytes: Buffer, source: string): PdfObject[][] {
  const results: PdfObject[][] = [];
  const starts = /\bstream(?:\r\n|\r|\n)/gu;
  for (let match = starts.exec(source); match && results.length < 128; match = starts.exec(source)) {
    const end = source.indexOf('endstream', starts.lastIndex);
    if (end === -1) break;
    const endAfter = end + 'endstream'.length;
    const object = extractBoundedStreamObject(bytes, source, source.lastIndexOf('<<', match.index), match.index, endAfter);
    if (object) results.push([object]);
    starts.lastIndex = endAfter;
  }
  return results;
}

function hasTrailerEncryption(source: string): boolean {
  const offset = source.lastIndexOf('trailer');
  return offset >= 0 && /\/Encrypt\b/u.test(source.slice(offset, offset + 8_192));
}

async function fallbackPdf(path: string): Promise<FallbackPdf> {
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    const prefix = Buffer.alloc(Math.min(size, FALLBACK_HEAD_BYTES));
    const { bytesRead } = await file.read(prefix, 0, prefix.length, 0);
    const head = prefix.subarray(0, bytesRead);
    const tail = Buffer.alloc(Math.min(Math.max(0, size - head.length), FALLBACK_TAIL_BYTES));
    const tailRead = tail.length ? await file.read(tail, 0, tail.length, size - tail.length) : { bytesRead: 0 };
    const tailBytes = tail.subarray(0, tailRead.bytesRead);
    const headText = head.toString('latin1');
    const tailText = tailBytes.toString('latin1');
    const objects = new Map<string, PdfObject>();
    indexObjects(head, headText, objects);
    indexObjects(tailBytes, tailText, objects);
    const entries = [...objects.values()];
    const encrypted = hasTrailerEncryption(tailText) || hasTrailerEncryption(headText)
      || entries.some((object) => /\/Type\s*\/XRef\b/u.test(object.header) && /\/Encrypt\b/u.test(object.header));
    if (encrypted) return { encrypted, content: [] };
    const catalog = entries.find((object) => /\/Type\s*\/Catalog\b/u.test(object.header));
    const treeRoot = catalog ? propertyRefs(catalog.header, 'Pages')[0] : undefined;
    const treeHeader = treeRoot ? objects.get(treeRoot)?.header : undefined;
    const count = pageCount(/\/Count\s+(\d+)/u.exec(treeHeader ?? headText)?.[1]);
    const complete = bytesRead + tailRead.bytesRead === size;
    if (treeRoot) {
      const pages = treePages(objects, treeRoot);
      // Do not shift page numbers when a child object is outside the sampled bytes.
      const content = pages && (count === undefined || pages.length === count)
        ? pages.map((page) => contentStreams(page, objects))
        : [];
      return { encrypted, pages: count ?? pageCount(String(pages?.length)), content };
    }
    if (!complete) return { encrypted, pages: count, content: [] };
    const pageObjects = entries.filter((object) => /\/Type\s*\/Page\b/u.test(object.header));
    const content = pageObjects.length ? pageObjects.map((page) => contentStreams(page, objects))
      : count ? standaloneStreams(head, headText) : [];
    return { encrypted, pages: count ?? pageCount(String(content.length)), content };
  } finally {
    await file.close();
  }
}

function getFallback(reader: PdfReader): Promise<FallbackPdf> {
  reader.fallback ??= fallbackPdf(reader.path);
  return reader.fallback;
}

async function inspectPdf(absPath: string, signal?: AbortSignal): Promise<PdfReader> {
  const path = resolve(absPath);
  const header = (await readAt(path, 1_024)).toString('latin1');
  const version = /^%PDF-(\d+\.\d+)\b/u.exec(header)?.[1];
  const reader: PdfReader = { path, version, linearized: /\/Linearized\b/u.test(header), encrypted: false };
  if (!version || signal?.aborted) return reader;
  const info = await runExtractor('pdfinfo', [path], 16_384, signal);
  reader.encrypted = /^Encrypted:\s*yes\b/imu.test(info.text)
    || /incorrect password|password required|encrypted file/iu.test(info.stderr);
  reader.title = /^Title:[ \t]+([^\r\n]+)/imu.exec(info.text)?.[1]?.trim();
  reader.pages = pageCount(/^Pages:[ \t]+(\d+)/imu.exec(info.text)?.[1]);
  if (!reader.pages && !reader.encrypted && !signal?.aborted) {
    const fallback = await getFallback(reader);
    reader.encrypted = fallback.encrypted;
    reader.pages = fallback.pages;
  }
  return reader;
}

async function inflatePrefix(data: Buffer, limit: number, signal?: AbortSignal): Promise<string> {
  const inflate = createInflate();
  const abort = () => { inflate.destroy(); };
  if (signal?.aborted) return '';
  signal?.addEventListener('abort', abort, { once: true });
  try {
    inflate.end(data);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of inflate) {
      const part = (chunk as Buffer).subarray(0, limit - size);
      chunks.push(part);
      size += part.length;
      if (size >= limit) break;
    }
    return Buffer.concat(chunks, size).toString('latin1');
  } catch {
    return '';
  } finally {
    signal?.removeEventListener('abort', abort);
    inflate.destroy();
  }
}

const escapeChars: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };

function decodePdfString(value: string): string {
  if (!value.startsWith('\xfe\xff')) return value;
  let result = '';
  for (let index = 2; index + 1 < value.length; index += 2) {
    result += String.fromCharCode(value.charCodeAt(index) * 256 + value.charCodeAt(index + 1));
  }
  return result;
}

function readOctalEscape(source: string, first: string, at: number): { text: string; next: number } {
  let octal = first;
  while (octal.length < 3 && at < source.length && /[0-7]/u.test(source[at]!)) octal += source[at++]!;
  return { text: String.fromCharCode(parseInt(octal, 8) & 255), next: at };
}

function isOctalDigit(char: string): boolean {
  return char >= '0' && char <= '7';
}

function readLineBreakEscape(source: string, escaped: string, at: number): { text: string; next: number } | undefined {
  if (escaped === '\r') return { text: '', next: source[at] === '\n' ? at + 1 : at };
  if (escaped === '\n') return { text: '', next: at };
  return undefined;
}

function readLiteralEscape(source: string, at: number): { text: string; next: number } {
  const escaped = source[at++] ?? '';
  if (isOctalDigit(escaped)) return readOctalEscape(source, escaped, at);
  return readLineBreakEscape(source, escaped, at) ?? { text: escapeChars[escaped] ?? escaped, next: at };
}

function readLiteral(source: string, at: number): { value: string; end: number } {
  let result = '';
  let depth = 1;
  while (at < source.length) {
    const char = source[at++]!;
    if (char === ')') {
      if (--depth === 0) return { value: decodePdfString(result), end: at };
    } else if (char === '(') {
      depth++;
    } else if (char === '\\') {
      const esc = readLiteralEscape(source, at);
      result += esc.text;
      at = esc.next;
      continue;
    }
    result += char;
  }
  return { value: '', end: at };
}

interface PdfShowState {
  text: string[];
  pending: string;
  array: boolean;
  inText: boolean;
}

function pushPdfPending(state: PdfShowState, piece: string): void {
  state.pending = state.array ? state.pending + piece : piece;
}

function isSingleHexOpen(source: string, matchIndex: number, lastIndex: number): boolean {
  return source[lastIndex] !== '<' && source[matchIndex - 1] !== '<';
}

function consumeHexLiteral(source: string, from: number, state: PdfShowState): number {
  const end = source.indexOf('>', from);
  if (end === -1) return -1;
  const hex = source.slice(from, end).replace(/\s/g, '');
  if (/^[\da-f]*$/iu.test(hex)) {
    const padded = hex.length % 2 ? hex + '0' : hex;
    pushPdfPending(state, decodePdfString(Buffer.from(padded, 'hex').toString('latin1')));
  }
  return end + 1;
}

function isPdfShowOp(word: string): boolean {
  return word === 'Tj' || word === 'TJ' || word === "'" || word === '"';
}

function applyPdfWord(state: PdfShowState, word: string): void {
  if (word === '[' || word === ']') {
    if (word === '[') state.pending = '';
    state.array = word === '[';
    return;
  }
  if (word === 'BT' || word === 'ET') {
    state.inText = word === 'BT';
    state.pending = '';
    return;
  }
  flushOrResetPdfWord(state, word);
}

function flushOrResetPdfWord(state: PdfShowState, word: string): void {
  if (state.inText && isPdfShowOp(word)) {
    if (state.pending) state.text.push(state.pending);
    state.pending = '';
    return;
  }
  if (!state.array && /^[/a-z*]/iu.test(word)) {
    state.pending = '';
  }
}

function skipPdfComment(source: string, from: number): number {
  const lineEnd = source.indexOf('\n', from);
  return lineEnd === -1 ? source.length : lineEnd + 1;
}

function showText(source: string): string {
  const state: PdfShowState = { text: [], pending: '', array: false, inText: false };
  const token = /[%()[\]<>]|[^\s%()[\]<>]+/gu;
  for (let match = token.exec(source); match; match = token.exec(source)) {
    const word = match[0];
    if (word === '%') {
      token.lastIndex = skipPdfComment(source, token.lastIndex);
    } else if (word === '(') {
      const literal = readLiteral(source, token.lastIndex);
      token.lastIndex = literal.end;
      pushPdfPending(state, literal.value);
    } else if (word === '<' && isSingleHexOpen(source, match.index, token.lastIndex)) {
      const next = consumeHexLiteral(source, token.lastIndex, state);
      if (next === -1) break;
      token.lastIndex = next;
    } else {
      applyPdfWord(state, word);
    }
  }
  return state.text.join('\n');
}

async function fallbackPage(reader: PdfReader, page: number, signal?: AbortSignal): Promise<PdfPage> {
  const fallback = await getFallback(reader);
  const contents = fallback.encrypted ? [] : fallback.content[page - 1] ?? [];
  let text = '';
  let truncated = contents.length > 128;
  let bytesRemaining = OUTPUT_BYTES;
  for (const object of contents.slice(0, 128)) {
    if (signal?.aborted || bytesRemaining <= 0) break;
    if (!object.stream || /\/Subtype\s*\/Image\b/u.test(object.header)) continue;
    const flate = /\/Filter\s*(?:\/FlateDecode\b|\[\s*\/FlateDecode\s*\])/u.test(object.header);
    if (/\/Filter\b/u.test(object.header) && !flate) continue;
    const source = flate
      ? await inflatePrefix(object.stream, bytesRemaining, signal)
      : object.stream.subarray(0, bytesRemaining).toString('latin1');
    truncated ||= source.length >= bytesRemaining;
    bytesRemaining -= source.length;
    const excerpt = showText(source).trim();
    if (!excerpt) continue;
    const part = text ? '\n' + excerpt : excerpt;
    const room = OUTPUT_BYTES - text.length;
    text += previewSlice(part, room);
    truncated ||= part.length > room;
    if (text.length >= OUTPUT_BYTES) break;
  }
  return { text, truncated };
}

async function readPage(reader: PdfReader, page: number, signal?: AbortSignal): Promise<PdfPage> {
  if (!reader.version || reader.encrypted || signal?.aborted) return { text: '', truncated: false };
  if (!reader.nativeTextUnavailable) {
    const number = String(page);
    const output = await runExtractor('pdftotext', ['-f', number, '-l', number, '-layout', '-nopgbrk', reader.path, '-'], OUTPUT_BYTES, signal);
    reader.nativeTextUnavailable = output.unavailable;
    if (output.ok || output.truncated) {
      const text = output.text.trim();
      if (text) return { text, truncated: output.truncated };
    }
  }
  if (signal?.aborted) return { text: '', truncated: false };
  return fallbackPage(reader, page, signal);
}

function pdfReason(reader: PdfReader): string {
  if (!reader.version) return '文件缺少有效的 %PDF- 文件头，无法提取文字。';
  if (reader.encrypted) return 'PDF 已加密，无法读取其文字层，请提供已解密的副本。';
  return '未提取到可读的 PDF 文字。文件可能是扫描件、空白文档或已损坏。';
}

function pdfHeadScanState(hasTextLayer: boolean, allPagesRead: boolean, laterPagesUnchecked: boolean): HeadStructure['scanState'] {
  if (hasTextLayer) return allPagesRead ? 'complete' : 'head';
  return laterPagesUnchecked ? 'head' : 'failed';
}

function pdfHeadReason(hasTextLayer: boolean, reader: PdfReader, laterPagesUnchecked: boolean): string | undefined {
  if (hasTextLayer) return undefined;
  if (laterPagesUnchecked) return 'PDF 开头两页未提取到可读文字，可按页读取其它位置。';
  return pdfReason(reader);
}

export async function extractPdfHead(
  absPath: string,
  structure: HeadStructure,
  options: ExtractHeadOptions
): Promise<HeadExtract> {
  const signal = AbortSignal.timeout(PDF_READ_TIMEOUT_MS);
  const reader = await inspectPdf(absPath, signal);
  let headPreview = '';
  let hasTextLayer = false;
  let previewTruncated = false;
  const previewPages = Math.min(reader.pages ?? 2, 2);
  for (let page = 1; page <= previewPages && !signal.aborted; page++) {
    const extracted = await readPage(reader, page, signal);
    if (!extracted.text) continue;
    hasTextLayer = true;
    const excerpt = headPreview ? '\n\n' + extracted.text : extracted.text;
    const room = options.headPreviewChars - headPreview.length;
    headPreview += previewSlice(excerpt, room);
    previewTruncated ||= extracted.truncated || excerpt.length > room;
  }
  const validUnencrypted = Boolean(reader.version && !reader.encrypted);
  const allPagesRead = Boolean(reader.pages && reader.pages <= previewPages);
  const laterPagesUnchecked = !hasTextLayer && validUnencrypted && (reader.pages ?? 0) > previewPages;
  return {
    headPreview,
    structure: {
      ...structure,
      extractor: 'pdf',
      scanState: pdfHeadScanState(hasTextLayer, allPagesRead, laterPagesUnchecked),
      truncated: previewTruncated || (reader.pages ?? previewPages) > previewPages,
      reason: pdfHeadReason(hasTextLayer, reader, laterPagesUnchecked),
      pdf: {
        version: reader.version,
        linearized: reader.linearized,
        title: reader.title,
        pages: reader.pages,
        hasTextLayer: laterPagesUnchecked ? undefined : hasTextLayer
      }
    },
    status: hasTextLayer ? 'ready' : 'degraded',
    statusReason: hasTextLayer ? undefined : (laterPagesUnchecked ? 'pdf_lead_pages_blank' : 'pdf_no_text_layer')
  };
}

function morePages(
  result: AttachmentReadWindowResult,
  nextPage: number,
  endPage: number,
  span: number,
  maxChars: number | undefined,
  offset = 0
): void {
  if (result.total.pages !== undefined && nextPage > result.total.pages) return;
  const nextEnd = nextPage > endPage ? nextPage + span - 1 : endPage;
  result.next = {
    mode: 'pages',
    pageStart: nextPage,
    pageEnd: Math.min(result.total.pages ?? nextEnd, nextEnd),
    maxChars,
    offset
  };
  result.truncated = true;
}

interface PdfPageLoopSpec {
  start: number;
  end: number;
  span: number;
  last: number;
  charLimit: number;
  cursorMaxChars: number | undefined;
  offset: number;
}

function buildPdfLoopSpec(args: AttachmentReadWindowArgs, pages: number | undefined): PdfPageLoopSpec {
  const start = boundedInt(args.pageStart, 1, 1, Number.MAX_SAFE_INTEGER);
  const end = boundedInt(args.pageEnd, start, start, Number.MAX_SAFE_INTEGER);
  const span = Math.min(MAX_WINDOW_PAGES, end - start + 1);
  const last = Math.min(end, pages ?? end, start + span - 1);
  const charLimit = maxWindowChars(args);
  return {
    start,
    end,
    span,
    last,
    charLimit,
    cursorMaxChars: args.maxChars === undefined ? undefined : charLimit,
    offset: boundedInt(args.offset, 0, 0, OUTPUT_BYTES)
  };
}

function minConsumedStep(excerpt: string, accepted: string): number {
  if (accepted.length) return accepted.length;
  return excerpt.codePointAt(0)! > 0xffff ? 2 : 1;
}

function appendPdfExcerpt(
  result: AttachmentReadWindowResult,
  spec: PdfPageLoopSpec,
  page: number,
  extracted: PdfPage
): boolean {
  const at = page === spec.start ? spec.offset : 0;
  const excerpt = extracted.text.slice(at);
  const separator = result.content && excerpt ? '\n\n' : '';
  const room = spec.charLimit - result.content.length - separator.length;
  if (result.content && excerpt.length > room) {
    morePages(result, page, spec.end, spec.span, spec.cursorMaxChars);
    return false;
  }
  result.range.pageStart ??= page;
  result.range.pageEnd = page;
  const accepted = previewSlice(excerpt, Math.max(0, room));
  result.content += separator + accepted;
  if (excerpt.length > room) {
    if (!accepted.length) result.reason = 'PDF 文字超出本次字符预算。';
    morePages(result, page, spec.end, spec.span, spec.cursorMaxChars, at + minConsumedStep(excerpt, accepted));
    return false;
  }
  result.truncated ||= extracted.truncated;
  return true;
}

function finalizePdfPages(
  result: AttachmentReadWindowResult,
  reader: PdfReader,
  spec: PdfPageLoopSpec
): AttachmentReadWindowResult {
  if (spec.last >= spec.start && (reader.pages !== undefined || result.content)) {
    morePages(result, spec.last + 1, spec.end, spec.span, spec.cursorMaxChars);
  }
  if (!result.content) {
    result.reason = spec.start > (reader.pages ?? spec.start) ? '请求的页码超出 PDF 页数。' : pdfReason(reader);
  }
  return result;
}

export async function readPdfPages(
  input: AttachmentReadWindowInput,
  args: AttachmentReadWindowArgs,
  structure: HeadStructure
): Promise<AttachmentReadWindowResult> {
  const result = makeWindow('pdf', structure.byteSize);
  const signal = AbortSignal.timeout(PDF_READ_TIMEOUT_MS);
  const reader = await inspectPdf(input.absPath, signal);
  result.total.pages = reader.pages;
  if (!reader.version || reader.encrypted) {
    result.reason = pdfReason(reader);
    return result;
  }
  const spec = buildPdfLoopSpec(args, reader.pages);
  for (let page = spec.start; page <= spec.last; page++) {
    const extracted = await readPage(reader, page, signal);
    if (signal.aborted) {
      morePages(result, page, spec.end, spec.span, spec.cursorMaxChars, page === spec.start ? spec.offset : undefined);
      return result;
    }
    if (!appendPdfExcerpt(result, spec, page, extracted)) return result;
  }
  return finalizePdfPages(result, reader, spec);
}

function matchPreview(text: string, args: AttachmentSearchArgs, query: SearchScan['query']): string {
  if (args.query && args.mode !== 'regex') {
    const haystack = args.caseSensitive ? text : text.toLowerCase();
    const needle = args.caseSensitive ? args.query : args.query.toLowerCase();
    const hit = haystack.indexOf(needle);
    if (hit >= 0) return previewSlice(text.slice(Math.max(0, hit - 80)), 320);
  }
  const line = text.split(/\r?\n/u).find((part) => query(part));
  return previewSlice(line ?? text, 320);
}

export async function searchPdf(
  item: AttachmentSearchItemInput,
  args: AttachmentSearchArgs,
  position: SearchPosition,
  scan: SearchScan
): Promise<SearchPosition | undefined> {
  const start = position.page ?? 1;
  const reader = await inspectPdf(item.absPath, scan.signal);
  if (scan.signal.aborted) return { page: start };
  if (!reader.version || reader.encrypted || reader.pages === undefined) return undefined;
  for (let page = start; page <= reader.pages; page++) {
    if (scanExhausted(scan)) return { page };
    const result = await readPage(reader, page, scan.signal);
    if (scan.signal.aborted) return { page };
    scan.pages++;
    scan.bytes += Buffer.byteLength(result.text, 'utf8');
    if (result.text && scan.query(result.text)) {
      scan.matches.push({ id: item.id, fileName: item.fileName, page, preview: matchPreview(result.text, args, scan.query) });
    }
  }
  return undefined;
}
