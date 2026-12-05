import type {
  AttachmentReadWindowArgs,
  AttachmentReadWindowInput,
  AttachmentReadWindowResult,
  AttachmentSearchArgs,
  AttachmentSearchItemInput,
  ExtractHeadOptions,
  HeadExtract,
  HeadStructure,
  XlsxColumnSummary,
  XlsxSheetStructure
} from '../head-types.js';
import { DEFAULT_ATTACHMENT_DERIVED_MAX_BYTES_PER_SESSION } from '../settings.js';
import { boundedInt, makeWindow, maxWindowChars, previewSlice, scanExhausted } from './common.js';
import type { SearchPosition, SearchScan } from './common.js';
import { derivedRows, getDerivedSheet } from './derived-cache.js';
import type { DerivedSheet } from './derived-cache.js';
import { openZip } from './zip-random.js';
import type { ZipArchive, ZipEntry } from './zip-random.js';
import {
  columnLetters, columnNumber, indexedSharedRows, MAX_SHARED_IDS, rawRows, resolveRow, resolveShared, sharedIds, workbookSheets
} from './xlsx-xml.js';
import type { RawRow, SheetPosition, WorkbookSheet, XlsxRow } from './xlsx-xml.js';

const SHEET_HEAD_BYTES = 2 * 1024 * 1024;
const SHARED_HEAD_BYTES = 32 * 1024 * 1024;
const BATCH_ROWS = 64;
const EXCEL_ROWS = 1_048_576;

function asText(value: string | number | undefined): string {
  return value === undefined ? '' : String(value);
}

function tsv(values: (string | number | undefined)[]): string {
  return Array.from(values, (value) => {
    const text = asText(value);
    return /[\t\r\n"]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  }).join('\t');
}

function headerLabels(row: XlsxRow | undefined, width: number): string[] {
  return Array.from({ length: Math.max(width, row?.cells.length ?? 0) }, (_, index) =>
    asText(row?.cells[index]).trim() || columnLetters(index));
}

function accumulateStats(stats: XlsxColumnSummary[], row: XlsxRow): void {
  row.cells.forEach((cell, index) => {
    if (cell === undefined || cell === '') return;
    const stat = stats[index];
    if (!stat) return;
    stat.nonNullCount++;
    if (typeof cell !== 'number') return;
    stat.numericCount++;
    stat.min = Math.min(stat.min ?? cell, cell);
    stat.max = Math.max(stat.max ?? cell, cell);
    stat.sum = (stat.sum ?? 0) + cell;
  });
}

async function sheetHead(
  zip: ZipArchive, sheet: WorkbookSheet, strings: ZipEntry | undefined, options: ExtractHeadOptions
): Promise<{ model: XlsxSheetStructure; preview: string; sharedTruncated: boolean }> {
  const dim: SheetPosition = {};
  const rows: RawRow[] = [];
  let partial = false;
  let count = 0;
  let rowChars = 0;
  for await (const row of rawRows(zip, sheet, dim, SHEET_HEAD_BYTES)) {
    if (!rows.length && !row.cells.some((cell) => cell !== undefined && cell !== '')) continue;
    count++;
    if (count > options.headSampleLines + 1 || rowChars >= 96 * 1024) {
      partial = true;
      break;
    }
    rows.push(row);
    for (const cell of row.cells) if (typeof cell === 'string') rowChars += cell.length;
  }

  const ids = sharedIds(rows);
  const shared = await resolveShared(zip, strings, ids, SHARED_HEAD_BYTES);
  const sample = rows.map((row) => resolveRow(row, shared.values));
  const width = Math.max(dim.cols ?? 0, ...sample.map((row) => row.cells.length));
  const columns = headerLabels(sample[0], width);
  const statistics = columns.map((name) => ({ name, nonNullCount: 0, numericCount: 0 }));
  for (const row of sample.slice(1)) accumulateStats(statistics, row);
  if ((dim.bytes ?? 0) >= SHEET_HEAD_BYTES) partial = true;
  const previewBudget = options.headPreviewChars;
  let preview = `[${sheet.name}]\n`;
  for (const row of sample) {
    if (preview.length >= previewBudget) break;
    preview += tsv(Array.from({ length: width }, (_, index) => row.cells[index])) + '\n';
  }
  const totalRows = dim.rows ?? rows.at(-1)?.number ?? 0;
  return {
    model: {
      index: sheet.index, name: sheet.name, state: sheet.state, ref: dim.ref,
      rows: totalRows, cols: width, rowsApprox: dim.rows === undefined && partial,
      columns, previewRows: Math.max(0, sample.length - 1),
      previewTruncated: partial || preview.length > previewBudget,
      columnStats: statistics
    },
    preview: previewSlice(preview.trimEnd(), previewBudget),
    sharedTruncated: shared.truncated || ids.size === MAX_SHARED_IDS
  };
}

export async function extractXlsxHead(absPath: string, structure: HeadStructure, options: ExtractHeadOptions): Promise<HeadExtract> {
  const zip = await openZip(absPath);
  try {
    const sheets = await workbookSheets(zip);
    const strings = await zip.find('xl/sharedStrings.xml');
    const summaries: XlsxSheetStructure[] = [];
    let sharedStringsTruncated = false;
    let headPreview = '';
    let outlineOnly = false;
    for (const sheet of sheets) {
      if (!sheet.entry) {
        summaries.push({ index: sheet.index, name: sheet.name, state: sheet.state, columns: [], previewRows: 0, previewTruncated: true });
        continue;
      }
      const result = await sheetHead(zip, sheet, strings, options);
      summaries.push(result.model);
      sharedStringsTruncated ||= result.sharedTruncated;
      const remaining = options.headPreviewChars - headPreview.length;
      const section = (headPreview ? '\n\n' : '') + result.preview;
      if (remaining > 0) headPreview += previewSlice(section, remaining);
      outlineOnly ||= section.length > remaining;
    }
    const truncated = outlineOnly || sharedStringsTruncated || summaries.some((sheet) => sheet.previewTruncated);
    return {
      status: 'ready', headPreview,
      structure: { ...structure, xlsx: { sheets: summaries, sharedStringsTruncated }, truncated, scanState: truncated ? 'head' : 'complete' }
    };
  } finally {
    await zip.close();
  }
}

function selectSheet(sheets: WorkbookSheet[], sheet: string | number | undefined): WorkbookSheet | undefined {
  if (typeof sheet === 'number') return sheets[sheet];
  if (sheet !== undefined) return sheets.find((value) => value.name === sheet) ?? (/^\d+$/.test(sheet) ? sheets[Number(sheet)] : undefined);
  return sheets.find((value) => value.state === 'visible') ?? sheets[0];
}

async function* selectedRows(rows: AsyncIterable<RawRow>, start: number): AsyncGenerator<RawRow> {
  for await (const row of rows) if (row.number >= start) yield row;
}

function sharedOverflowed(
  strings: ZipEntry | undefined,
  ids: Set<number>,
  truncated: boolean
): boolean {
  if (!strings) return false;
  return ids.size === MAX_SHARED_IDS || truncated;
}

async function fillSingleWideRow(
  zip: ZipArchive,
  strings: ZipEntry | undefined,
  row: RawRow,
  signal?: AbortSignal
): Promise<XlsxRow> {
  const cells: XlsxRow['cells'] = [];
  for (let col = 0; col < row.cells.length; col += 2) {
    const portion = { number: row.number, cells: row.cells.slice(col, col + 2) };
    const values = await resolveShared(zip, strings, sharedIds([portion]), Infinity, signal);
    resolveRow(portion, values.values).cells.forEach((cell, offset) => { cells[col + offset] = cell; });
  }
  return { number: row.number, cells };
}

/** Resolve only references encountered in this batch. Split large matches before retaining more values. */
async function* fillRows(
  zip: ZipArchive, strings: ZipEntry | undefined, rows: RawRow[], signal?: AbortSignal
): AsyncGenerator<XlsxRow> {
  const ids = sharedIds(rows);
  const shared = await resolveShared(zip, strings, ids, Infinity, signal);
  if (sharedOverflowed(strings, ids, shared.truncated)) {
    if (rows.length > 1) {
      const mid = Math.floor(rows.length / 2);
      yield* fillRows(zip, strings, rows.slice(0, mid), signal);
      yield* fillRows(zip, strings, rows.slice(mid), signal);
      return;
    }
    yield await fillSingleWideRow(zip, strings, rows[0]!, signal);
    return;
  }
  for (const row of rows) yield resolveRow(row, shared.values);
}

async function* resolvedRows(
  zip: ZipArchive, strings: ZipEntry | undefined, source: AsyncIterable<RawRow>, signal?: AbortSignal, batchLimit = BATCH_ROWS
): AsyncGenerator<XlsxRow> {
  let batch: RawRow[] = [];
  let cells = 0;
  for await (const row of source) {
    if (row.cells.every((cell) => typeof cell !== 'object')) {
      if (batch.length) yield* fillRows(zip, strings, batch, signal);
      batch = [];
      cells = 0;
      yield resolveRow(row, new Map());
      continue;
    }
    batch.push(row);
    cells += row.cells.length;
    if (batch.length >= batchLimit || cells >= MAX_SHARED_IDS / 2) {
      yield* fillRows(zip, strings, batch, signal);
      batch = [];
      cells = 0;
    }
  }
  if (batch.length) yield* fillRows(zip, strings, batch, signal);
}

async function firstHeader(
  rows: AsyncIterable<XlsxRow>, header: number | undefined, width: () => number
): Promise<{ number?: number; columns: string[] }> {
  for await (const row of rows) {
    if (header !== undefined && row.number < header) continue;
    if (header !== undefined && row.number > header) break;
    if (header === undefined && !row.cells.some((cell) => cell !== undefined)) continue;
    return { number: row.number, columns: headerLabels(row, width()) };
  }
  return { columns: headerLabels(undefined, width()) };
}

function selectColumns(selection: AttachmentReadWindowArgs['columns'], headers: string[]): number[] | undefined {
  if (selection === undefined) return;
  if (typeof selection === 'string') {
    const letters = /^\$?([A-Z]{1,3})(?::\$?([A-Z]{1,3}))?$/i.exec(selection.trim());
    if (!letters) throw new Error('列范围格式应为 A:D，或传入表头列名数组。');
    const start = columnNumber(letters[1]!);
    const end = columnNumber(letters[2] ?? letters[1]!);
    if (start > end || end > 16_384) throw new Error('XLSX 列范围超出有效范围。');
    return Array.from({ length: end - start + 1 }, (_, index) => start + index - 1);
  }
  const names = headers.map((name) => name.trim().toLowerCase());
  return selection.map((name) => {
    const index = names.indexOf(name.trim().toLowerCase());
    if (index < 0) throw new Error(`找不到表头列「${name}」。`);
    return index;
  });
}

interface SheetWindowBuffer {
  maxChars: number;
  output: string[];
  chars: number;
  current: number;
  lastSeen: number;
  more: boolean;
  truncated: boolean;
  partialOffset?: number;
  partialChars: number;
}

function appendSheetLine(buf: SheetWindowBuffer, text: string, offset = 0): boolean {
  const cost = text.length + Number(buf.output.length > 0);
  if (buf.chars + cost <= buf.maxChars) {
    buf.output.push(text);
    buf.chars += cost;
    buf.current++;
    return true;
  }
  if (!buf.output.length) {
    const part = previewSlice(text, buf.maxChars);
    buf.output.push(part);
    buf.partialChars = part.length;
    buf.partialOffset = offset + part.length;
  }
  buf.truncated = true;
  return false;
}

function padBlankRows(buf: SheetWindowBuffer, untilInclusive: number): void {
  while (!buf.truncated && buf.current <= untilInclusive && appendSheetLine(buf, '')) {
    /* Preserve sparse Excel row numbers and dimension trailing blanks. */
  }
}

function consumeSheetRow(
  buf: SheetWindowBuffer,
  row: XlsxRow,
  start: number,
  end: number,
  initialOffset: number,
  columns: number[] | undefined
): boolean {
  padBlankRows(buf, Math.min(end, row.number - 1));
  if (row.number > end || buf.truncated) return false;
  const cells = columns ? columns.map((column) => row.cells[column]) : row.cells;
  const offset = row.number === start ? initialOffset : 0;
  return appendSheetLine(buf, tsv(cells).slice(offset), offset);
}

function buildSheetNextArgs(
  buf: SheetWindowBuffer,
  args: AttachmentReadWindowArgs,
  sheetName: string,
  start: number,
  end: number
): Record<string, unknown> {
  const next: Record<string, unknown> = {
    mode: 'sheet',
    sheet: sheetName,
    startRow: buf.current,
    endRow: buf.current <= end ? end : Math.min(EXCEL_ROWS, buf.current + end - start)
  };
  applyOptionalWindowFields(next, args);
  applyPartialOffsetFields(next, buf);
  return next;
}

function applyOptionalWindowFields(next: Record<string, unknown>, args: AttachmentReadWindowArgs): void {
  if (args.columns !== undefined) next.columns = args.columns;
  if (args.headerRow !== undefined) next.headerRow = args.headerRow;
  if (args.maxChars !== undefined) next.maxChars = args.maxChars;
}

function applyPartialOffsetFields(next: Record<string, unknown>, buf: SheetWindowBuffer): void {
  if (buf.partialOffset === undefined) return;
  next.offset = buf.partialOffset;
  if (buf.partialChars === 0) next.maxChars = 2;
}

function resolveSheetTotal(dimensionRows: number | undefined, lastSeen: number): number | undefined {
  return dimensionRows === undefined ? undefined : Math.max(dimensionRows, lastSeen);
}

async function drainSheetRows(
  buf: SheetWindowBuffer,
  source: AsyncIterable<XlsxRow>,
  start: number,
  end: number,
  initialOffset: number,
  columns: number[] | undefined,
  size: () => SheetPosition
): Promise<void> {
  for await (const row of source) {
    buf.lastSeen = row.number;
    if (row.number < start) continue;
    if (!consumeSheetRow(buf, row, start, end, initialOffset, columns)) {
      buf.more = true;
      return;
    }
    if (hasMoreBeyondEnd(buf.current, end, size().rows)) {
      buf.more = true;
      return;
    }
  }
}

function hasMoreBeyondEnd(current: number, end: number, dimRows: number | undefined): boolean {
  return current > end && (dimRows ?? 0) > end;
}

async function renderWindow(
  result: AttachmentReadWindowResult,
  source: AsyncIterable<XlsxRow>,
  args: AttachmentReadWindowArgs,
  sheet: WorkbookSheet,
  start: number,
  end: number,
  size: () => SheetPosition,
  columns: number[] | undefined
): Promise<AttachmentReadWindowResult> {
  const buf: SheetWindowBuffer = {
    maxChars: maxWindowChars(args),
    output: [],
    chars: 0,
    current: start,
    lastSeen: 0,
    more: false,
    truncated: false,
    partialChars: 0
  };
  const initialOffset = boundedInt(args.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  await drainSheetRows(buf, source, start, end, initialOffset, columns, size);
  const total = resolveSheetTotal(size().rows, buf.lastSeen);
  padBlankRows(buf, Math.min(end, total ?? buf.lastSeen));
  const hasNext = buf.more || (total !== undefined && buf.current <= total);
  result.range = { sheet: sheet.name, startRow: start, endRow: buf.partialOffset === undefined ? buf.current - 1 : buf.current };
  result.total.rows = total ?? (buf.more ? undefined : buf.lastSeen);
  result.content = buf.output.join('\n');
  result.truncated = result.truncated || buf.truncated || hasNext;
  if (hasNext && buf.current <= EXCEL_ROWS) {
    result.next = buildSheetNextArgs(buf, args, sheet.name, start, end);
  }
  return result;
}

export async function readXlsxWindow(
  input: AttachmentReadWindowInput, args: AttachmentReadWindowArgs, structure: HeadStructure
): Promise<AttachmentReadWindowResult> {
  const result = makeWindow('xlsx', structure.byteSize);
  const start = boundedInt(args.startRow, boundedInt(args.rowOffset, 0, 0, EXCEL_ROWS - 1) + 1, 1, EXCEL_ROWS);
  const end = boundedInt(args.endRow, Math.min(EXCEL_ROWS, start + boundedInt(args.maxRows, 50, 1, EXCEL_ROWS) - 1), start, EXCEL_ROWS);
  const zip = await openZip(input.absPath);
  try {
    const sheet = selectSheet(await workbookSheets(zip), args.sheet);
    if (!sheet) return { ...result, reason: '找不到指定工作表。' };
    const strings = await zip.find('xl/sharedStrings.xml');
    const known = structure.xlsx?.sheets.find((value) => value.index === sheet.index);
    const size: SheetPosition = {};
    const fromOriginal = (startRow: number, batchLimit = BATCH_ROWS) => resolvedRows(
      zip, strings, selectedRows(rawRows(zip, sheet, size, Infinity), startRow), undefined, batchLimit
    );
    const cache = await getDerivedSheet(input, sheet.index, start > 1000, () => {
      if (!strings || !input.derivedDir) return fromOriginal(1);
      return indexedSharedRows(
        zip, strings, rawRows(zip, sheet, size, Infinity), input.derivedDir,
        input.maxDerivedBytes ?? DEFAULT_ATTACHMENT_DERIVED_MAX_BYTES_PER_SESSION
      );
    }, () => size).catch(() => undefined);
    if (cache) {
      try {
        const headers = Array.isArray(args.columns)
          ? (await firstHeader(derivedRows(cache, args.headerRow), args.headerRow, () => cache.cols ?? known?.cols ?? 0)).columns
          : [];
        const cols = selectColumns(args.columns, headers);
        const rows = Math.max(cache.lastRow, cache.rows ?? 0, known?.rowsApprox ? 0 : known?.rows ?? 0);
        return await renderWindow({ ...result, source: 'derived' }, derivedRows(cache, start), args, sheet, start, end, () => ({ rows }), cols);
      } catch {
        // A concurrent session read may evict a cache between lookup and open.
      }
    }
    const headers = Array.isArray(args.columns)
      ? (await firstHeader(fromOriginal(args.headerRow ?? 1, 1), args.headerRow, () => size.cols ?? known?.cols ?? 0)).columns
      : [];
    const cols = selectColumns(args.columns, headers);
    return await renderWindow(result, fromOriginal(start), args, sheet, start, end, () => size, cols);
  } finally {
    await zip.close();
  }
}

async function* searchableRows(
  cache: DerivedSheet | undefined, start: number, signal: AbortSignal, original: (start: number) => AsyncIterable<XlsxRow>
): AsyncGenerator<XlsxRow> {
  if (cache) {
    try {
      for await (const row of derivedRows(cache, start, signal)) {
        start = row.number + 1;
        yield row;
      }
      return;
    } catch {
      signal.throwIfAborted();
    }
  }
  yield* original(start);
}

function matchXlsxRow(
  item: AttachmentSearchItemInput,
  sheetName: string,
  row: XlsxRow,
  header: { number?: number; columns: string[] },
  cols: number[] | undefined,
  args: AttachmentSearchArgs,
  scan: SearchScan
): void {
  if (args.where?.length && (row.number === header.number || !scan.where(header.columns, Array.from(row.cells, asText)))) {
    return;
  }
  const indices = cols ?? Object.keys(row.cells).map(Number);
  const values = indices.map((index) => row.cells[index]);
  const text = tsv(values);
  const hit = args.query ? values.findIndex((value) => value !== undefined && scan.query(asText(value))) : -1;
  if (hit < 0 && !scan.query(text)) return;
  scan.matches.push({
    id: item.id, fileName: item.fileName, sheet: sheetName, row: row.number,
    ...(hit >= 0 ? { cell: `${columnLetters(indices[hit]!)}${row.number}` } : {}),
    preview: previewSlice(text, 500)
  });
}

async function resolveSheetSearchColumns(
  args: AttachmentSearchArgs,
  orig: (start: number, batch: number) => AsyncGenerator<XlsxRow>,
  size: SheetPosition
): Promise<{ skip: true } | { skip: false; header: { number?: number; columns: string[] }; cols: number[] | undefined }> {
  const needsHeader = Boolean(args.where?.length) || Array.isArray(args.columns);
  const header = needsHeader ? await firstHeader(orig(1, 1), undefined, () => size.cols ?? 0) : { columns: [] };
  try {
    return { skip: false, header, cols: selectColumns(args.columns, header.columns) };
  } catch (error) {
    if (args.sheet !== undefined || !Array.isArray(args.columns)) throw error;
    // Sheet schemas can differ. Continue looking for the named columns on the other sheets.
    return { skip: true };
  }
}

async function searchXlsxSheet(
  zip: ZipArchive,
  strings: ZipEntry | undefined,
  item: AttachmentSearchItemInput,
  sheet: WorkbookSheet,
  first: number,
  args: AttachmentSearchArgs,
  scan: SearchScan,
  setResume: (next: SearchPosition) => void
): Promise<SearchPosition | undefined> {
  const size: SheetPosition = {};
  const orig = (start: number, batch: number) => resolvedRows(zip, strings,
    selectedRows(rawRows(zip, sheet, size, Infinity, scan.signal), start), scan.signal, batch);
  const plan = await resolveSheetSearchColumns(args, orig, size);
  if (plan.skip) return undefined;
  const cache = await getDerivedSheet(item, sheet.index, false, () => orig(1, BATCH_ROWS)).catch(() => undefined);
  try {
    for await (const row of searchableRows(cache, first, scan.signal, (start) => orig(start, BATCH_ROWS))) {
      const current = { sheet: sheet.index, row: row.number };
      setResume(current);
      if (scanExhausted(scan)) return current;
      setResume({ sheet: sheet.index, row: row.number + 1 });
      scan.rows++;
      matchXlsxRow(item, sheet.name, row, plan.header, plan.cols, args, scan);
    }
  } finally {
    scan.bytes += size.bytes ?? 0;
  }
  return undefined;
}

export async function searchXlsx(
  item: AttachmentSearchItemInput, args: AttachmentSearchArgs, position: SearchPosition, scan: SearchScan
): Promise<SearchPosition | undefined> {
  const zip = await openZip(item.absPath);
  let resume = { sheet: position.sheet ?? 0, row: position.row ?? 1 };
  try {
    const sheets = await workbookSheets(zip, scan.signal);
    const selected = args.sheet === undefined ? sheets.filter((sheet) => sheet.state === 'visible') : [selectSheet(sheets, args.sheet)];
    const strings = await zip.find('xl/sharedStrings.xml', scan.signal);
    for (const sheet of selected) {
      if (!sheet || sheet.index < resume.sheet || !sheet.entry) continue;
      const first = sheet.index === resume.sheet ? resume.row : 1;
      resume = { sheet: sheet.index, row: first };
      if (scanExhausted(scan)) return resume;
      const stopped = await searchXlsxSheet(zip, strings, item, sheet, first, args, scan, (next) => { resume = { sheet: next.sheet ?? sheet.index, row: next.row ?? first }; });
      if (stopped) return stopped;
      resume = { sheet: sheet.index + 1, row: 1 };
    }
    return undefined;
  } catch (error) {
    if (scan.signal.aborted) return resume;
    throw error;
  } finally {
    await zip.close();
  }
}
