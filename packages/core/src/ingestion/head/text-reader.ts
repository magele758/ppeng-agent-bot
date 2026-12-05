import { createReadStream } from 'node:fs';
import { open, stat, type FileHandle } from 'node:fs/promises';
import { extname } from 'node:path';
import { decodeTextBytes, looksBinary } from '../encoding-policy.js';
import type {
  AttachmentReadWindowArgs,
  AttachmentReadWindowInput,
  AttachmentReadWindowResult,
  AttachmentSearchArgs,
  AttachmentSearchItemInput,
  AttachmentWhereFilter,
  ExtractHeadOptions,
  HeadExtract,
  HeadStructure
} from '../head-types.js';
import {
  boundedInt,
  makeWindow,
  maxWindowChars,
  previewSlice,
  type SearchPosition,
  type SearchScan
} from './common.js';

const HEAD_BYTES = 32 * 1024;
const TAIL_BYTES = 8 * 1024;
const BLOCK_BYTES = 64 * 1024;
const OVERLAP_CHARS = 8 * 1024;
const PREVIEW_CHARS = 320;

type Encoding = NonNullable<HeadStructure['encoding']>;
type CsvStructure = NonNullable<HeadStructure['csv']>;
type Delimiter = keyof typeof DELIMITERS;
const DELIMITERS = { tab: '\t', comma: ',', semicolon: ';' } as const;

async function readAt(file: FileHandle, start: number, length: number): Promise<Buffer> {
  const data = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const read = await file.read(data, filled, length - filled, start + filled);
    if (!read.bytesRead) break;
    filled += read.bytesRead;
  }
  return data.subarray(0, filled);
}

async function readAtPath(path: string, start: number, length: number): Promise<Buffer> {
  const file = await open(path, 'r');
  try {
    return await readAt(file, start, length);
  } finally {
    await file.close();
  }
}

function isContinuation(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}

function utf8CompletePrefix(bytes: Buffer): number {
  let lastLead = bytes.length - 1;
  while (lastLead >= Math.max(0, bytes.length - 4) && isContinuation(bytes[lastLead])) lastLead--;
  const lead = bytes[lastLead];
  if (lead === undefined) return bytes.length;
  const width = lead >= 0xc2 && lead <= 0xdf ? 2
    : lead >= 0xe0 && lead <= 0xef ? 3
      : lead >= 0xf0 && lead <= 0xf4 ? 4 : 1;
  if (width > bytes.length - lastLead) {
    const second = bytes[lastLead + 1];
    if (second !== undefined && (
      (lead === 0xe0 && second < 0xa0) || (lead === 0xed && second >= 0xa0) ||
      (lead === 0xf0 && second < 0x90) || (lead === 0xf4 && second >= 0x90)
    )) return bytes.length;
    return lastLead;
  }
  return bytes.length;
}

function isGbkLead(byte: number): boolean {
  return byte >= 0x81 && byte <= 0xfe;
}

function isGbkTrail(byte: number): boolean {
  return byte >= 0x40 && byte <= 0xfe && byte !== 0x7f;
}

function gbkCompletePrefix(bytes: Buffer): number {
  for (let i = 0; i < bytes.length; i++) {
    if (!isGbkLead(bytes[i]!)) continue;
    const trail = bytes[i + 1];
    if (trail === undefined) return i;
    if (isGbkTrail(trail)) i++;
  }
  return bytes.length;
}

function completePrefix(bytes: Buffer, encoding: Encoding): number {
  return encoding === 'utf-8' ? utf8CompletePrefix(bytes) : gbkCompletePrefix(bytes);
}

function decode(bytes: Buffer, encoding: Encoding): string {
  return new TextDecoder(encoding, { ignoreBOM: true }).decode(bytes);
}

function decodeHead(bytes: Buffer, more: boolean, gbkFallback: boolean): { text: string; encoding: Encoding } {
  const utf8Bytes = more ? bytes.subarray(0, utf8CompletePrefix(bytes)) : bytes;
  const detected = decodeTextBytes(utf8Bytes, gbkFallback);
  if (detected.encoding === 'utf-8' && (!gbkFallback || !detected.text.includes('\uFFFD'))) return detected;
  const gbkBytes = more ? bytes.subarray(0, gbkCompletePrefix(bytes)) : bytes;
  if (detected.encoding === 'utf-8') {
    // A mostly ASCII CSV can fall below the replacement-density threshold.
    // Switch only if the prefix is invalid UTF-8 and valid GBK.
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(utf8Bytes);
      return detected;
    } catch {
      try {
        return { encoding: 'gbk', text: new TextDecoder('gbk', { fatal: true }).decode(gbkBytes) };
      } catch {
        return detected;
      }
    }
  }
  return { encoding: 'gbk', text: decode(gbkBytes, 'gbk') };
}

function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split(/\r\n|[\r\n]/);
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

// Quotes at a field boundary open a quoted field. A second closing quote
// reopens it and contributes a literal quote.
type CsvState = 'start' | 'plain' | 'quoted' | 'quote';

function csvNext(state: CsvState, value: number, delimiter: number): CsvState {
  if (value === 34) {
    if (state === 'quoted') return 'quote';
    if (state === 'start' || state === 'quote') return 'quoted';
  }
  if (state === 'quoted') return 'quoted';
  if (value === delimiter) return 'start';
  return 'plain';
}

function csvFields(text: string, delimiter: string): string[] {
  let state: CsvState = 'start';
  const fields: string[] = [];
  let field = '';
  for (const char of text.replace(/^\uFEFF/, '')) {
    const before = state;
    state = csvNext(state, char.charCodeAt(0), delimiter.charCodeAt(0));
    if (state === 'start') {
      fields.push(field);
      field = '';
    } else if (char !== '"' || before === 'plain' || before === 'quote') {
      field += char;
    }
  }
  fields.push(field);
  return fields;
}

function csvSample(text: string, delimiter: string, limit: number): string[] {
  text = text.replace(/^\uFEFF/, '');
  let start = 0;
  let state: CsvState = 'start';
  const sample: string[] = [];
  for (let i = 0; i < text.length && sample.length < limit; i++) {
    const byte = text.charCodeAt(i);
    if ((byte === 10 || byte === 13) && state !== 'quoted') {
      sample.push(text.slice(start, i));
      if (byte === 13 && text.charCodeAt(i + 1) === 10) i++;
      start = i + 1;
      state = 'start';
      continue;
    }
    state = csvNext(state, byte, delimiter.charCodeAt(0));
  }
  if (sample.length < limit && start < text.length && state !== 'quoted') sample.push(text.slice(start));
  return sample;
}

function inspectCsv(
  text: string,
  extension: string,
  sampleLines: number,
  more: boolean,
  totalLines: number | null
): CsvStructure {
  const preferred: Delimiter = extension === '.tsv' ? 'tab' : 'comma';
  let delimiter: Delimiter = preferred;
  let sample: string[] = [];
  let columns: string[] = [];
  let bestScore = -1;
  const alternatives: Delimiter[] = [preferred, 'tab', 'comma', 'semicolon'];
  for (const candidate of new Set(alternatives)) {
    const rows = csvSample(text, DELIMITERS[candidate], sampleLines + 2);
    const header = rows[0] === undefined ? [] : csvFields(rows[0], DELIMITERS[candidate]);
    const consistentRows = rows.slice(1).filter((row) => csvFields(row, DELIMITERS[candidate]).length === header.length).length;
    const score = header.length > 1 ? consistentRows + 1 : 0;
    if (score < bestScore || (score === bestScore && header.length <= columns.length)) continue;
    delimiter = candidate;
    sample = rows;
    columns = header.map((value) => value.trim());
    bestScore = score;
    if (candidate === 'tab' && preferred === 'tab' && header.length > 1) break;
  }
  return {
    delimiter, columns, totalLines,
    sampleRowCount: Math.max(0, Math.min(sampleLines, sample.length - 1)),
    sampleTruncated: more || sample.length > sampleLines + 1
  };
}

const JSONL_MIMES = new Set(['application/x-ndjson', 'application/ndjson', 'application/jsonl', 'application/jsonlines']);

function textKind(fileName: string, mimeType?: string): 'csv' | 'jsonl' | 'text' {
  const extension = extname(fileName).toLowerCase();
  if (extension === '.csv' || extension === '.tsv') return 'csv';
  if (extension === '.jsonl' || extension === '.ndjson') return 'jsonl';
  const mime = mimeType?.toLowerCase().split(';')[0]?.trim() ?? '';
  if (JSONL_MIMES.has(mime)) return 'jsonl';
  return 'text';
}

export async function extractTextHead(
  absPath: string, fileName: string, structure: HeadStructure, options: ExtractHeadOptions
): Promise<HeadExtract> {
  const head = await readAtPath(absPath, 0, Math.min(structure.byteSize, HEAD_BYTES));
  if (looksBinary(head)) {
    const reason = '文件开头包含二进制数据，无法按文本读取。';
    return {
      status: 'degraded', statusReason: 'binary_text_unsupported', headPreview: '',
      structure: { ...structure, extractor: 'none', scanState: 'failed', reason }
    };
  }
  const more = head.length < structure.byteSize;
  const { text, encoding } = decodeHead(head, more, options.gbkFallback);
  const lines = splitLines(text);
  const extension = extname(fileName).toLowerCase();
  const extractor = textKind(fileName, options.mimeType);
  const csv = extractor === 'csv'
    ? inspectCsv(text, extension, options.headSampleLines, more, more ? null : lines.length)
    : undefined;
  const leading = lines.slice(0, options.headSampleLines).join('\n');
  let headPreview = previewSlice(leading, options.headPreviewChars);
  let tailIncluded = false;
  if (extension === '.log' && more && options.headPreviewChars >= 8) {
    const tailStart = Math.max(head.length, structure.byteSize - TAIL_BYTES);
    const tailBytes = await readAtPath(absPath, tailStart, structure.byteSize - tailStart);
    // The first bytes of the suffix may belong to a character or an earlier line.
    const lineBreak = tailBytes.indexOf(10);
    let alignedStart = 0;
    if (lineBreak >= 0 && lineBreak + 1 < tailBytes.length) alignedStart = lineBreak + 1;
    else if (encoding === 'utf-8') {
      while (isContinuation(tailBytes[alignedStart])) alignedStart++;
    }
    const tail = decode(tailBytes.subarray(alignedStart), encoding).trimEnd();
    if (tail) {
      const suffixLength = Math.floor(options.headPreviewChars / 3);
      let suffixStart = Math.max(0, tail.length - suffixLength);
      const first = tail.charCodeAt(suffixStart);
      if (first >= 0xdc00 && first <= 0xdfff) suffixStart++;
      const suffix = tail.slice(suffixStart);
      headPreview = previewSlice(leading, options.headPreviewChars - suffix.length - 3) + '\n…\n' + suffix;
      tailIncluded = true;
    }
  }
  const truncated = more || lines.length > options.headSampleLines || headPreview.length < leading.length;
  return {
    status: 'ready', encoding, headPreview,
    structure: {
      ...structure, extractor, encoding, truncated, scanState: more ? 'head' : 'complete',
      text: {
        sampleLines: Math.min(lines.length, options.headSampleLines),
        totalLines: more ? null : lines.length,
        tailIncluded
      },
      ...(csv ? { csv } : {})
    }
  };
}

interface RecordPiece {
  bytes: Buffer;
  separator: Buffer;
  offset: number;
  next: number;
  line: number;
  nextLine: number;
  complete: boolean;
}

interface RecordSource {
  path: string;
  encoding: Encoding;
  size: number;
  offset: number;
  line: number;
  delimiter?: string;
  signal?: AbortSignal;
}

/** A physical line or a quoted CSV record may span any number of bounded pieces. */
async function* recordPieces(source: RecordSource): AsyncGenerator<RecordPiece> {
  const file = await open(source.path, 'r');
  try {
    const delimiter = source.delimiter?.charCodeAt(0);
    let state: CsvState = 'start';
    let line = source.line;
    let recordLine = line;
    let offset = source.offset;
    while (offset < source.size && !source.signal?.aborted) {
      const block = await readAt(file, offset, Math.min(BLOCK_BYTES + 1, source.size - offset));
      if (!block.length) return;
      const completeBytes = block.length <= BLOCK_BYTES ? block.length
        : block[BLOCK_BYTES - 1] === 13 && block[BLOCK_BYTES] === 10 ? block.length
          : completePrefix(block.subarray(0, BLOCK_BYTES), source.encoding);
      const nextBlock = offset + completeBytes;
      let start = 0;
      const hasBom = offset === 0 && block[0] === 0xef && block[1] === 0xbb && block[2] === 0xbf;
      for (let i = hasBom ? 3 : 0; i < completeBytes; i++) {
        const byte = block[i]!;
        if (byte === 10 || byte === 13) {
          const end = byte === 13 && block[i + 1] === 10 ? i + 2 : i + 1;
          line++;
          if (state !== 'quoted') {
            yield {
              bytes: block.subarray(start, i), separator: block.subarray(i, end),
              offset: offset + start, next: offset + end, line: recordLine, nextLine: line, complete: true
            };
            start = end;
            recordLine = line;
            state = 'start';
          }
          i = end - 1;
        } else if (delimiter !== undefined) {
          state = csvNext(state, byte, delimiter);
        }
      }
      if (start < completeBytes) {
        const complete = nextBlock === source.size;
        yield {
          bytes: block.subarray(start, completeBytes), separator: Buffer.alloc(0),
          offset: offset + start, next: nextBlock, line: recordLine, nextLine: complete ? line + 1 : recordLine,
          complete
        };
      }
      offset = nextBlock;
    }
  } finally {
    await file.close();
  }
}

function fitBytes(bytes: Buffer, encoding: Encoding, maxChars: number): { text: string; length: number } {
  const whole = decode(bytes, encoding);
  if (whole.length <= maxChars) return { text: whole, length: bytes.length };

  // Find a character boundary without reversing through the string or
  // re-encoding GBK, which TextEncoder does not support.
  let low = 0;
  let high = bytes.length;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    const end = completePrefix(bytes.subarray(0, middle), encoding);
    if (decode(bytes.subarray(0, end), encoding).length <= maxChars) low = middle;
    else high = middle;
  }
  const length = completePrefix(bytes.subarray(0, low), encoding);
  return { text: decode(bytes.subarray(0, length), encoding), length };
}

function setContinuation(
  result: AttachmentReadWindowResult, next: NonNullable<AttachmentReadWindowResult['next']>
): void {
  result.truncated = true;
  result.next = next;
}

async function alignGbkOffset(absPath: string, requested: number, firstByte: number | undefined): Promise<number> {
  if (requested <= 0 || firstByte === undefined || !isGbkTrail(firstByte)) return 0;
  const lookback = Math.min(requested, 64);
  const prefix = await readAtPath(absPath, requested - lookback, lookback);
  return gbkCompletePrefix(prefix) < prefix.length ? 1 : 0;
}

async function alignByteStart(
  absPath: string,
  requested: number,
  bytes: Buffer,
  encoding: Encoding
): Promise<number> {
  if (requested <= 0) return 0;
  if (encoding === 'utf-8') {
    let skip = 0;
    while (isContinuation(bytes[skip])) skip++;
    return skip;
  }
  return alignGbkOffset(absPath, requested, bytes[0]);
}

async function readByteWindow(
  input: AttachmentReadWindowInput, args: AttachmentReadWindowArgs, encoding: Encoding,
  result: AttachmentReadWindowResult
): Promise<AttachmentReadWindowResult> {
  const byteSize = result.total.bytes!;
  const requested = boundedInt(args.byteOffset, 0, 0, byteSize);
  const maxChars = maxWindowChars(args);
  const bytes = await readAtPath(input.absPath, requested, Math.min(byteSize - requested, maxChars * 4 + 4));
  const aligned = await alignByteStart(input.absPath, requested, bytes, encoding);
  const end = requested + bytes.length === byteSize ? bytes.length : completePrefix(bytes, encoding);
  const fitted = fitBytes(bytes.subarray(aligned, end), encoding, maxChars);
  const start = requested + aligned;
  const nextByteOffset = start + fitted.length;
  result.range = { byteOffset: start, nextByteOffset };
  result.content = fitted.text;
  if (nextByteOffset < byteSize) {
    const next = { mode: 'bytes', byteOffset: nextByteOffset, maxChars };
    if (!fitted.length) next.maxChars = Math.max(2, maxChars);
    setContinuation(result, next);
  }
  return result;
}

async function readCharacterWindow(
  input: AttachmentReadWindowInput, args: AttachmentReadWindowArgs, encoding: Encoding,
  result: AttachmentReadWindowResult
): Promise<AttachmentReadWindowResult> {
  const offset = boundedInt(args.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = maxWindowChars(args);
  const decoder = new TextDecoder(encoding, { ignoreBOM: true });
  // The original offset is a UTF-16 string index. Keep that interpretation
  // while skipping incrementally through the file.
  let seen = 0;
  const append = (text: string) => {
    const start = Math.max(0, offset - seen);
    seen += text.length;
    result.content += text.slice(start, start + limit + 1 - result.content.length);
  };
  for await (const bytes of createReadStream(input.absPath, { highWaterMark: BLOCK_BYTES })) {
    append(decoder.decode(bytes as Buffer, { stream: true }));
    if (result.content.length > limit) break;
  }
  if (result.content.length <= limit) append(decoder.decode());
  if (result.content.length > limit) {
    result.content = result.content.slice(0, limit);
    setContinuation(result, { offset: offset + limit, maxChars: limit });
  }
  return result;
}

async function readLineWindow(
  input: AttachmentReadWindowInput, args: AttachmentReadWindowArgs, encoding: Encoding,
  result: AttachmentReadWindowResult
): Promise<AttachmentReadWindowResult> {
  const size = result.total.bytes!;
  const startLine = boundedInt(args.startLine, 1, 1, Number.MAX_SAFE_INTEGER);
  const lineCount = boundedInt(args.lineCount, 50, 1, 16_000);
  const offset = boundedInt(args.byteOffset, 0, 0, size);
  const lastLine = startLine + lineCount - 1;
  const maxChars = maxWindowChars(args);
  const parts: Buffer[] = [];
  let selectedStart: number | undefined;
  let length = 0;
  let lastPiece: RecordPiece | undefined;

  for await (const piece of recordPieces({ path: input.absPath, encoding, size, offset, line: offset ? startLine : 1 })) {
    if (piece.line < startLine) continue;
    selectedStart ??= piece.offset;
    lastPiece = piece;
    parts.push(piece.bytes);
    length += piece.bytes.length;
    if (piece.line === lastLine && piece.complete) break;
    if (piece.next < size) {
      parts.push(piece.separator);
      length += piece.separator.length;
    }
    if (length > maxChars * 4 + 4) break;
  }
  if (!lastPiece || selectedStart === undefined) {
    result.range = { startLine };
    return result;
  }
  const fitted = fitBytes(Buffer.concat(parts, length), encoding, maxChars);
  result.content = fitted.text;
  if (fitted.length < length) {
    // CRLF is a single separator, including when the character limit
    // falls between its two bytes.
    let used = fitted.length;
    if (result.content.endsWith('\r')) {
      const following = await readAtPath(input.absPath, selectedStart + used, 1);
      if (following[0] === 10) used++;
    }
    const lines = (result.content.match(/\r\n|[\r\n]/g) ?? []).length;
    const nextLine = startLine + lines;
    result.range = {
      startLine,
      endLine: Math.max(startLine, nextLine - (/[\r\n]$/.test(result.content) ? 1 : 0))
    };
    const next = { mode: 'lines', startLine: nextLine, byteOffset: selectedStart + used, lineCount, maxChars };
    if (!used) next.maxChars = Math.max(2, maxChars);
    setContinuation(result, next);
    return result;
  }
  result.range = { startLine, endLine: lastPiece.line };
  if (lastPiece.next < size) {
    setContinuation(result, { mode: 'lines', startLine: lastPiece.nextLine, byteOffset: lastPiece.next, lineCount, maxChars });
  }
  return result;
}

export async function readTextWindow(
  input: AttachmentReadWindowInput, args: AttachmentReadWindowArgs, structure: HeadStructure
): Promise<AttachmentReadWindowResult> {
  const result = makeWindow(textKind(input.fileName), structure.byteSize);
  const lines = structure.text?.totalLines;
  if (lines != null) result.total.lines = lines;
  let encoding = input.encoding ?? structure.encoding;
  if (!encoding) {
    const head = await readAtPath(input.absPath, 0, Math.min(structure.byteSize, HEAD_BYTES));
    if (looksBinary(head)) {
      result.format = 'none';
      result.reason = '文件开头包含二进制数据，无法按文本读取。';
      return result;
    }
    encoding = decodeHead(head, head.length < structure.byteSize, true).encoding;
  }
  if (args.mode === 'bytes') return readByteWindow(input, args, encoding, result);
  if (args.mode === 'lines' || args.startLine !== undefined || args.lineCount !== undefined) {
    return readLineWindow(input, args, encoding, result);
  }
  if (args.byteOffset !== undefined) return readByteWindow(input, args, encoding, result);
  return readCharacterWindow(input, args, encoding, result);
}

function matchPreview(text: string, args: AttachmentSearchArgs): string {
  const query = args.query;
  if (!query || args.mode === 'regex') return previewSlice(text, PREVIEW_CHARS);
  const target = args.caseSensitive ? text : text.toLowerCase();
  const at = target.indexOf(args.caseSensitive ? query : query.toLowerCase());
  const start = Math.max(0, at - 80);
  return (start ? '…' : '') + previewSlice(text.slice(start), PREVIEW_CHARS);
}

interface TextSearchFormat {
  encoding: Encoding;
  csv?: CsvStructure;
}

async function searchFormat(
  item: AttachmentSearchItemInput, size: number
): Promise<TextSearchFormat | undefined> {
  const kind = textKind(item.fileName);
  const csv = item.structure?.csv;
  const encoding = item.encoding ?? item.structure?.encoding;
  if (encoding && (kind !== 'csv' || csv)) return { encoding, csv };

  const head = await readAtPath(item.absPath, 0, Math.min(size, HEAD_BYTES));
  if (looksBinary(head)) return undefined;
  const decoded = decodeHead(head, head.length < size, encoding !== 'utf-8');
  const actual = encoding ?? decoded.encoding;
  if (kind !== 'csv') return { encoding: actual };
  const content = actual === decoded.encoding ? decoded.text : decode(head, actual);
  return {
    encoding: actual,
    csv: csv ?? inspectCsv(content, extname(item.fileName).toLowerCase(), 0, head.length < size, null)
  };
}

interface PendingContext { match: number; lines: number }

function csvFilterColumns(columns: string[], where: AttachmentWhereFilter[]): Set<number> {
  const names = columns.map((column) => column.trim().toLowerCase());
  return new Set(where.map(({ column }) => names.indexOf(column.trim().toLowerCase())));
}

class FilteredCsvRecord {
  private state: CsvState = 'start';
  private column = 0;
  private used = 0;
  private complete = true;
  private values: string[] = [];
  private readonly selected: Set<number>;
  private readonly delimiter: number;

  constructor(selected: Set<number>, delimiter: number) {
    this.selected = selected;
    this.delimiter = delimiter;
  }

  append(text: string): void {
    if (!this.complete) return;
    for (let i = 0; i < text.length; i++) {
      const char = text.charCodeAt(i);
      const previous = this.state;
      this.state = csvNext(previous, char, this.delimiter);
      if (this.state === 'start') {
        this.column++;
      } else if (this.selected.has(this.column) && (char !== 34 || previous === 'plain' || previous === 'quote')) {
        if (++this.used > BLOCK_BYTES) {
          this.complete = false;
          return;
        }
        this.values[this.column] = (this.values[this.column] ?? '') + text[i]!;
      }
    }
  }

  matches(columns: string[], where: SearchScan['where']): boolean {
    return this.complete && where(columns, this.values);
  }
}

function appendContext(scan: SearchScan, pending: PendingContext[], text: string): void {
  for (let i = pending.length - 1; i >= 0; i--) {
    const context = pending[i]!;
    scan.matches[context.match]!.preview += '\n' + text;
    context.lines--;
    if (!context.lines) pending.splice(i, 1);
  }
}

async function precedingContext(path: string, encoding: Encoding, offset: number, limit: number): Promise<string[]> {
  if (!offset || !limit) return [];
  const start = Math.max(0, offset - BLOCK_BYTES);
  const bytes = await readAtPath(path, start, offset - start);
  const rows = splitLines(decode(bytes, encoding));
  if (start) rows.shift();
  if (bytes.length && bytes.at(-1) !== 10 && bytes.at(-1) !== 13) rows.pop();
  return rows.slice(-limit).map((row) => previewSlice(row, PREVIEW_CHARS));
}

interface TextSearchState {
  item: AttachmentSearchItemInput;
  args: AttachmentSearchArgs;
  scan: SearchScan;
  csv: NonNullable<Awaited<ReturnType<typeof searchFormat>>>['csv'];
  newSelection: () => FilteredCsvRecord | undefined;
  contextLimit: number;
  previous: string[];
  pending: PendingContext[];
  cursor: SearchPosition;
  limitCursor?: SearchPosition;
  recordOffset: number;
  recordLine: number;
  boundedRecord: string;
  overlap: string;
  matchingPiece?: string;
  overflow: boolean;
  selection?: FilteredCsvRecord;
  reportedInLine: boolean;
}

function isSearchAborted(scan: SearchScan): boolean {
  return scan.signal.aborted || Date.now() >= scan.deadline;
}

function addTextMatch(state: TextSearchState, body: string): void {
  const match = state.scan.matches.length;
  state.scan.matches.push({
    id: state.item.id,
    fileName: state.item.fileName,
    line: state.recordLine,
    ...(state.csv ? { row: state.recordLine } : {}),
    byteOffset: state.recordOffset,
    preview: [...state.previous, body].join('\n')
  });
  if (state.contextLimit) state.pending.push({ match, lines: state.contextLimit });
}

function ingestSearchPiece(state: TextSearchState, decoded: string, pieceBytes: number): string {
  state.scan.bytes += pieceBytes;
  if (state.recordLine !== 1) state.selection?.append(decoded);
  const segment = state.overlap + decoded;
  if (state.boundedRecord.length + decoded.length > BLOCK_BYTES) state.overflow = true;
  if (!state.overflow) state.boundedRecord += decoded;
  if (!state.matchingPiece && state.scan.query(segment)) state.matchingPiece = segment;
  state.overlap = segment.slice(-OVERLAP_CHARS);
  return segment;
}

function handleIncompleteOverflow(state: TextSearchState, nextOffset: number): SearchPosition | undefined {
  if (state.csv || !state.overflow) return undefined;
  if (state.matchingPiece && !state.reportedInLine && state.scan.matches.length < state.scan.limit) {
    addTextMatch(state, matchPreview(state.matchingPiece, state.args));
    state.reportedInLine = true;
  }
  state.cursor = { offset: nextOffset, line: state.recordLine, row: state.reportedInLine ? 1 : undefined };
  return state.scan.matches.length >= state.scan.limit ? (state.limitCursor ?? state.cursor) : undefined;
}

function recordMatchesWhere(state: TextSearchState): boolean {
  if (!state.args.where?.length) return true;
  if (!state.csv || state.recordLine === 1) return false;
  return Boolean(state.selection?.matches(state.csv.columns, state.scan.where));
}

function recordMatchesQuery(state: TextSearchState): boolean {
  return state.overflow ? Boolean(state.matchingPiece) : state.scan.query(state.boundedRecord);
}

function maybeEmitCompletedMatch(state: TextSearchState, body: string): void {
  if (state.reportedInLine || state.limitCursor) return;
  if (!recordMatchesQuery(state) || !recordMatchesWhere(state)) return;
  const source = state.overflow ? (state.matchingPiece ?? body) : state.boundedRecord;
  addTextMatch(state, matchPreview(source, state.args));
  if (state.scan.matches.length >= state.scan.limit) state.limitCursor = state.cursor;
}

function pushPreviousLine(state: TextSearchState, body: string): void {
  if (!state.contextLimit) return;
  state.previous.push(body);
  if (state.previous.length > state.contextLimit) state.previous.shift();
}

function resetSearchRecord(state: TextSearchState, nextOffset: number, nextLine: number): void {
  state.recordOffset = nextOffset;
  state.recordLine = nextLine;
  state.boundedRecord = '';
  state.matchingPiece = undefined;
  state.overlap = '';
  state.overflow = false;
  state.selection = state.newSelection();
  state.reportedInLine = false;
}

function finishCompletedPiece(state: TextSearchState, segment: string, nextOffset: number, nextLine: number): boolean {
  state.scan.lines++;
  if (state.csv) state.scan.rows++;
  state.cursor = { offset: nextOffset, line: nextLine };
  const body = previewSlice(state.boundedRecord || segment, PREVIEW_CHARS);
  appendContext(state.scan, state.pending, body);
  maybeEmitCompletedMatch(state, body);
  pushPreviousLine(state, body);
  if (state.limitCursor && !state.pending.length) return true;
  resetSearchRecord(state, nextOffset, nextLine);
  return false;
}

function makeCsvSelectionFactory(
  csv: TextSearchState['csv'],
  where: AttachmentSearchArgs['where'],
  delimiter: string | undefined
): () => FilteredCsvRecord | undefined {
  const selected = csv && where?.length ? csvFilterColumns(csv.columns, where) : undefined;
  if (!selected || !delimiter) return () => undefined;
  const code = delimiter.charCodeAt(0);
  return () => new FilteredCsvRecord(selected, code);
}

function canSearchFormat(
  format: Awaited<ReturnType<typeof searchFormat>>,
  offset: number,
  size: number,
  where: AttachmentSearchArgs['where']
): format is NonNullable<Awaited<ReturnType<typeof searchFormat>>> {
  if (!format || offset === size) return false;
  return !(where?.length && !format.csv);
}

export async function searchText(
  item: AttachmentSearchItemInput, args: AttachmentSearchArgs, position: SearchPosition, scan: SearchScan
): Promise<SearchPosition | undefined> {
  const size = (await stat(item.absPath)).size;
  const offset = Math.min(position.offset ?? 0, size);
  const startLine = position.line ?? 1;
  if (isSearchAborted(scan)) return { offset, line: startLine, row: position.row };
  const format = await searchFormat(item, size);
  if (!canSearchFormat(format, offset, size, args.where)) return undefined;

  const { encoding, csv } = format;
  const delimiter = csv && DELIMITERS[csv.delimiter];
  const newSelection = makeCsvSelectionFactory(csv, args.where, delimiter);
  const contextLimit = boundedInt(args.contextLines, 0, 0, 10);
  const state: TextSearchState = {
    item,
    args,
    scan,
    csv,
    newSelection,
    contextLimit,
    previous: await precedingContext(item.absPath, encoding, offset, contextLimit),
    pending: [],
    cursor: { offset, line: startLine, row: position.row },
    recordOffset: offset,
    recordLine: startLine,
    boundedRecord: '',
    overlap: '',
    overflow: false,
    selection: newSelection(),
    reportedInLine: position.row === 1 && !csv
  };
  const decoder = new TextDecoder(encoding, { ignoreBOM: true });

  for await (const piece of recordPieces({ path: item.absPath, encoding, delimiter, size, offset, line: startLine, signal: scan.signal })) {
    if (isSearchAborted(scan)) break;
    const segment = ingestSearchPiece(state, decoder.decode(piece.bytes), piece.next - piece.offset);
    if (!piece.complete) {
      const stopAt = handleIncompleteOverflow(state, piece.next);
      if (stopAt) return stopAt;
      continue;
    }
    if (finishCompletedPiece(state, segment, piece.next, piece.nextLine)) break;
  }
  const next = state.limitCursor ?? state.cursor;
  return (next.offset ?? 0) < size ? next : undefined;
}
