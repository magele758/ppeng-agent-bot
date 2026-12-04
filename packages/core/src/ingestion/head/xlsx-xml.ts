import { mkdtemp, open, rm } from 'node:fs/promises';
import { join, posix } from 'node:path';
import type { ZipArchive, ZipEntry } from './zip-random.js';
import { xmlEvents } from './xml.js';

const METADATA_BYTES = 2 * 1024 * 1024;
const MAX_COLUMNS = 16_384;
const MAX_ROWS = 1_048_576;
const MAX_CELL_CHARS = 32_767;
// Room for the decompressor, XML lexer, UTF-16 values and the requested-id map.
const SHARED_TEXT_CHARS = 64 * 1024;
export const MAX_SHARED_IDS = 512;

export interface WorkbookSheet {
  index: number;
  name: string;
  state: 'visible' | 'hidden';
  target?: string;
  entry?: ZipEntry;
}

type Cell = string | number | { shared: number };

export interface RawRow {
  number: number;
  cells: (Cell | undefined)[];
}

export interface XlsxRow {
  number: number;
  cells: (string | number | undefined)[];
}

export function columnNumber(letters: string): number {
  let number = 0;
  for (const letter of letters.toUpperCase()) number = number * 26 + letter.charCodeAt(0) - 64;
  return number;
}

export function columnLetters(index: number): string {
  let letters = '';
  for (let value = index + 1; value; value = Math.floor((value - 1) / 26)) {
    letters = String.fromCharCode(65 + (value - 1) % 26) + letters;
  }
  return letters;
}

function worksheetTarget(target: string): string | undefined {
  const path = posix.normalize(target.startsWith('/') ? target.slice(1) : posix.join('xl', target));
  return path.startsWith('../') ? undefined : path;
}

export async function workbookSheets(zip: ZipArchive, signal?: AbortSignal): Promise<WorkbookSheet[]> {
  const workbook = await zip.find('xl/workbook.xml', signal);
  const rels = await zip.find('xl/_rels/workbook.xml.rels', signal);
  if (!workbook || !rels) throw new Error('无法读取 XLSX 工作簿或其工作表关系。');
  const targets = new Map<string, string>();
  for await (const event of xmlEvents(zip.stream(rels, METADATA_BYTES, signal))) {
    if (event.type !== 'start' || event.name !== 'Relationship') continue;
    const { Id, Target, TargetMode, Type } = event.attrs;
    if (!Id || !Target || TargetMode === 'External') continue;
    if (Type && !Type.endsWith('/worksheet')) continue;
    const path = worksheetTarget(Target);
    if (path) targets.set(Id, path);
  }

  const sheets: WorkbookSheet[] = [];
  for await (const event of xmlEvents(zip.stream(workbook, METADATA_BYTES, signal))) {
    if (event.type !== 'start' || event.name !== 'sheet') continue;
    const { name, id, state } = event.attrs;
    if (!name) continue;
    sheets.push({ index: sheets.length, name, state: state && state !== 'visible' ? 'hidden' : 'visible', target: targets.get(id ?? '') });
  }
  if (sheets.length === 0) throw new Error('XLSX 工作簿没有工作表。');
  const needed = new Map<string, WorkbookSheet[]>();
  for (const sheet of sheets) {
    if (!sheet.target) continue;
    const aliases = needed.get(sheet.target) ?? [];
    aliases.push(sheet);
    needed.set(sheet.target, aliases);
  }
  if (needed.size) {
    for await (const entry of zip.entries(signal)) {
      for (const sheet of needed.get(entry.name) ?? []) sheet.entry = entry;
      needed.delete(entry.name);
      if (!needed.size) break;
    }
  }
  return sheets;
}

export interface SheetPosition {
  ref?: string;
  rows?: number;
  cols?: number;
  bytes?: number;
}

function dimension(output: SheetPosition, ref: string | undefined): void {
  if (!ref) return;
  const last = /(?:^|:)\$?([a-z]{1,3})\$?(\d+)$/i.exec(ref);
  if (!last) return;
  output.ref = ref;
  output.rows = Math.min(MAX_ROWS, Number(last[2]));
  output.cols = Math.min(MAX_COLUMNS, columnNumber(last[1]!));
}

function cellValue(type: string | undefined, value: string): Cell | undefined {
  if (value === '') return undefined;
  if (type === 's') {
    const shared = Number(value);
    return Number.isSafeInteger(shared) && shared >= 0 ? { shared } : undefined;
  }
  if (type === 'b') return value === '1' ? 'TRUE' : 'FALSE';
  if ((!type || type === 'n') && Number.isFinite(Number(value))) return Number(value);
  return value;
}

export async function* rawRows(
  zip: ZipArchive,
  sheet: WorkbookSheet,
  position: SheetPosition,
  budget: number,
  signal?: AbortSignal
): AsyncGenerator<RawRow> {
  const entry = sheet.entry;
  if (!entry) throw new Error(`无法读取工作表「${sheet.name}」。`);
  let row: RawRow | undefined;
  let lastRow = 0;
  let col = 0;
  let type: string | undefined;
  let value = '';
  let capture = false;
  let cellOpen = false;
  let rowChars = 0;
  const chunks = (async function* () {
    for await (const chunk of zip.stream(entry, budget, signal)) {
      position.bytes = (position.bytes ?? 0) + chunk.length;
      yield chunk;
    }
  })();
  for await (const event of xmlEvents(chunks)) {
    if (event.type === 'start') {
      const { name, attrs } = event;
      if (name === 'dimension') dimension(position, attrs.ref);
      if (name === 'row') {
        const number = Number(attrs.r ?? lastRow + 1);
        if (Number.isSafeInteger(number) && number > lastRow && number <= MAX_ROWS) row = { number, cells: [] };
        col = 0;
        rowChars = 0;
      }
      if (name === 'c' && row) {
        const letters = /^[a-z]{1,3}/i.exec(attrs.r ?? '')?.[0];
        col = letters ? columnNumber(letters) : col + 1;
        type = attrs.t;
        value = '';
        cellOpen = true;
      }
      if (cellOpen && (name === 'v' || (name === 't' && type === 'inlineStr'))) capture = true;
    } else if (event.type === 'text') {
      if (capture) {
        const remaining = Math.min(MAX_CELL_CHARS - value.length, 256 * 1024 - rowChars - value.length);
        if (remaining > 0) value += event.text.slice(0, remaining);
      }
    } else if (event.name === 'c' && row && cellOpen) {
      if (col > 0 && col <= MAX_COLUMNS) row.cells[col - 1] = cellValue(type, value);
      rowChars += value.length;
      cellOpen = false;
      capture = false;
    } else if (event.name === 'v' || event.name === 't') {
      capture = false;
    } else if (event.name === 'row' && row) {
      lastRow = row.number;
      yield row;
      row = undefined;
    }
  }
}

export async function* sharedStringValues(
  zip: ZipArchive,
  entry: ZipEntry,
  budget: number,
  wanted: (index: number) => boolean,
  signal?: AbortSignal
): AsyncGenerator<[number, string, boolean]> {
  let index = -1;
  let capture = false;
  let selected = false;
  let inPhonetic = false;
  let value = '';
  let clipped = false;
  for await (const event of xmlEvents(zip.stream(entry, budget, signal))) {
    if (event.type === 'start') {
      if (event.name === 'si') {
        selected = wanted(++index);
        value = '';
        clipped = false;
      }
      if (event.name === 'rPh') inPhonetic = true;
      if (event.name === 't') capture = selected && !inPhonetic;
    } else if (event.type === 'end') {
      if (event.name === 't') capture = false;
      if (event.name === 'rPh') inPhonetic = false;
      if (event.name === 'si' && selected) yield [index, value, clipped];
    } else if (capture) {
      clipped ||= value.length + event.text.length > MAX_CELL_CHARS;
      value += event.text.slice(0, MAX_CELL_CHARS - value.length);
    }
  }
}

export function sharedIds(rows: RawRow[]): Set<number> {
  const ids = new Set<number>();
  for (const row of rows) {
    for (const cell of row.cells) {
      if (typeof cell === 'object') ids.add(cell.shared);
      if (ids.size >= MAX_SHARED_IDS) return ids;
    }
  }
  return ids;
}

export function resolveRow(row: RawRow, strings: Map<number, string>): XlsxRow {
  return { number: row.number, cells: row.cells.map((cell) => typeof cell === 'object' ? strings.get(cell.shared) : cell) };
}

export async function resolveShared(
  zip: ZipArchive,
  entry: ZipEntry | undefined,
  ids: Set<number>,
  budget: number,
  signal?: AbortSignal
): Promise<{ values: Map<number, string>; truncated: boolean }> {
  const values = new Map<number, string>();
  if (!entry || ids.size === 0) return { values, truncated: ids.size > 0 };
  let remaining = SHARED_TEXT_CHARS;
  let truncated = false;
  for await (const [index, value, clipped] of sharedStringValues(zip, entry, budget, (index) => ids.has(index), signal)) {
    truncated ||= clipped || value.length > remaining;
    values.set(index, value.slice(0, remaining));
    remaining -= Math.min(value.length, remaining);
    if (values.size === ids.size || remaining === 0) break;
  }
  return { values, truncated: truncated || values.size !== ids.size };
}

/** Keep the dictionary on disk while materializing a whole sheet. */
export async function* indexedSharedRows(
  zip: ZipArchive, entry: ZipEntry, rows: AsyncIterable<RawRow>, dir: string, maxBytes: number
): AsyncGenerator<XlsxRow> {
  const scratch = await mkdtemp(join(dir, '.strings-'));
  const data = await open(join(scratch, 'strings'), 'wx+');
  try {
    const offsets = await open(join(scratch, 'offsets'), 'wx+');
    try {
      const indexes = Buffer.alloc(12 * 512);
      let indexBytes = 0;
      let dataPosition = 0;
      let pending: Buffer[] = [];
      let pendingBytes = 0;
      let entries = 0;

      async function flush(): Promise<void> {
        await Promise.all([
          data.writeFile(Buffer.concat(pending, pendingBytes)),
          offsets.writeFile(indexes.subarray(0, indexBytes))
        ]);
        pending = [];
        pendingBytes = 0;
        indexBytes = 0;
      }

      for await (const [, value] of sharedStringValues(zip, entry, Infinity, () => true)) {
        const encoded = Buffer.from(value);
        if (dataPosition + encoded.length + (entries + 1) * 12 > maxBytes) {
          throw new Error('共享字符串派生索引超出缓存配额。');
        }
        indexes.writeDoubleLE(dataPosition, indexBytes);
        indexes.writeUInt32LE(encoded.length, indexBytes + 8);
        dataPosition += encoded.length;
        entries++;
        indexBytes += 12;
        pending.push(encoded);
        pendingBytes += encoded.length;
        if (indexBytes === indexes.length || pendingBytes >= 64 * 1024) await flush();
      }
      await flush();
      const index = Buffer.alloc(12);
      for await (const row of rows) {
        const cells: XlsxRow['cells'] = [];
        for (const [column, cell] of row.cells.entries()) {
          if (typeof cell !== 'object') {
            cells[column] = cell;
          } else if (cell.shared < entries) {
            const header = await offsets.read(index, 0, index.length, cell.shared * index.length);
            if (header.bytesRead !== index.length) throw new Error('共享字符串派生索引不完整。');
            const bytes = Buffer.alloc(index.readUInt32LE(8));
            const content = await data.read(bytes, 0, bytes.length, index.readDoubleLE());
            if (content.bytesRead !== bytes.length) throw new Error('共享字符串派生数据不完整。');
            cells[column] = bytes.toString('utf8');
          }
        }
        yield { number: row.number, cells };
      }
    } finally {
      await offsets.close();
    }
  } finally {
    await data.close();
    await rm(scratch, { recursive: true, force: true });
  }
}
