import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, opendir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import type { AttachmentReadWindowInput } from '../head-types.js';
import type { XlsxRow } from './xlsx-xml.js';

const STATE = 'state.json';
const INDEX_INTERVAL = 500;
const INDEX_BYTES = 16;
const STATE_BYTES = 256 * 1024;
const DEFAULT_QUOTA = 2 * 1024 * 1024 * 1024;

interface SheetCache {
  bytes: number;
  lastRow: number;
  rows?: number;
  cols?: number;
}

interface State {
  version: 1;
  source: string;
  size: number;
  mtimeMs: number;
  sheets: Record<string, SheetCache>;
}

export interface DerivedSheet extends SheetCache {
  path: string;
  indexPath: string;
}

const pending = new Map<string, Promise<unknown>>();

async function serialized<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = pending.get(key);
  const next = (previous?.catch(() => undefined) ?? Promise.resolve()).then(task);
  pending.set(key, next);
  try {
    return await next;
  } finally {
    if (pending.get(key) === next) pending.delete(key);
  }
}

function sheetFiles(dir: string, index: string | number): DerivedSheet {
  return { path: join(dir, `sheet-${index}.tsv`), indexPath: join(dir, `sheet-${index}.rowidx`), bytes: 0, lastRow: 0 };
}

async function stateAt(dir: string): Promise<State | undefined> {
  const path = join(dir, STATE);
  const info = await lstat(path).catch(() => undefined);
  if (!info?.isFile() || info.size > STATE_BYTES) return;
  const file = await open(path, 'r').catch(() => undefined);
  if (!file) return;
  try {
    const data = Buffer.alloc(info.size);
    const { bytesRead } = await file.read(data, 0, data.length, 0);
    const state: State = JSON.parse(data.toString('utf8', 0, bytesRead));
    return state.version === 1 && typeof state.source === 'string' && state.sheets ? state : undefined;
  } catch {
    return undefined;
  } finally {
    await file.close();
  }
}

async function removeCache(dir: string, state: State): Promise<void> {
  await rm(join(dir, STATE), { force: true });
  for (const index of Object.keys(state.sheets)) {
    if (!/^\d+$/.test(index)) continue;
    const sheet = sheetFiles(dir, index);
    await Promise.all([rm(sheet.path, { force: true }), rm(sheet.indexPath, { force: true })]);
  }
}

function within(root: string, dir: string): boolean {
  const path = relative(root, dir);
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`));
}

async function* cacheDirectories(root: string): AsyncGenerator<string> {
  const children = await opendir(root).catch(() => undefined);
  if (!children) return;
  for await (const child of children) {
    if (child.name === STATE && child.isFile()) yield root;
    if (child.isDirectory()) yield* cacheDirectories(join(root, child.name));
  }
}

function stateBytes(state: State): number {
  return Object.values(state.sheets).reduce((sum, sheet) => sum + sheet.bytes, 0);
}

async function trimSession(root: string, current: string, maxBytes: number): Promise<void> {
  const candidates = [];
  let total = 0;
  for await (const dir of cacheDirectories(root)) {
    const info = await stat(join(dir, STATE)).catch(() => undefined);
    const state = await stateAt(dir);
    if (!state || !info) continue;
    const bytes = stateBytes(state);
    total += bytes;
    candidates.push({ dir, state, bytes, time: info.mtimeMs });
  }
  candidates.sort((a, b) => a.time - b.time);
  for (const entry of candidates) {
    if (total <= maxBytes) break;
    if (entry.dir === current) continue;
    await removeCache(entry.dir, entry.state);
    total -= entry.bytes;
  }
}

function formatRow(row: XlsxRow): Buffer {
  const fields = row.cells.map((cell) => cell === undefined ? '' : JSON.stringify(cell));
  return Buffer.from(`${row.number}\t${fields.join('\t')}\n`);
}

async function writeAll(file: Awaited<ReturnType<typeof open>>, buffer: Buffer): Promise<void> {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await file.write(buffer, offset, buffer.length - offset);
    if (!bytesWritten) throw new Error('无法写入表格派生缓存。');
    offset += bytesWritten;
  }
}

async function buildFiles(
  path: string, indexPath: string, rows: () => AsyncIterable<XlsxRow>, maxBytes: number
): Promise<SheetCache | undefined> {
  const data = await open(path, 'wx');
  try {
    const index = await open(indexPath, 'wx');
    try {
      let offset = 0;
      let indexSize = 0;
      let physical = 0;
      let lastRow = 0;
      let bufferedBytes = 0;
      let pendingRows: Buffer[] = [];
      for await (const row of rows()) {
        const line = formatRow(row);
        if (physical++ % INDEX_INTERVAL === 0) {
          const record = Buffer.alloc(INDEX_BYTES);
          record.writeDoubleLE(row.number);
          record.writeDoubleLE(offset, 8);
          await writeAll(index, record);
          indexSize += record.length;
        }
        offset += line.length;
        if (offset + indexSize > maxBytes) return;
        pendingRows.push(line);
        bufferedBytes += line.length;
        if (bufferedBytes >= 64 * 1024) {
          await writeAll(data, Buffer.concat(pendingRows, bufferedBytes));
          pendingRows = [];
          bufferedBytes = 0;
        }
        lastRow = row.number;
      }
      await writeAll(data, Buffer.concat(pendingRows, bufferedBytes));
      return { bytes: offset + indexSize, lastRow };
    } finally {
      await index.close();
    }
  } finally {
    await data.close();
  }
}

async function cachedSheet(dir: string, index: number, state: State): Promise<DerivedSheet | undefined> {
  const existing = state.sheets[index];
  if (!existing) return;
  const files = sheetFiles(dir, index);
  const [tsv, idx] = await Promise.all([lstat(files.path), lstat(files.indexPath)]).catch(() => []);
  if (!tsv?.isFile() || !idx?.isFile() || tsv.size + idx.size !== existing.bytes) return;
  const now = new Date();
  await utimes(join(dir, STATE), now, now).catch(() => undefined);
  return { ...files, ...existing };
}

export async function getDerivedSheet(
  input: AttachmentReadWindowInput, index: number, build: boolean, rows: () => AsyncIterable<XlsxRow>,
  dimensions?: () => { rows?: number; cols?: number }
): Promise<DerivedSheet | undefined> {
  if (!input.derivedDir) return;
  const dir = resolve(input.derivedDir);
  const root = resolve(input.sessionAttachmentsDir ?? dir);
  const quota = input.maxDerivedBytes ?? DEFAULT_QUOTA;
  if (!within(root, dir) || quota <= 0) return;
  return serialized(dir, async () => {
    const original = resolve(input.absPath);
    const info = await stat(original);
    let state = await stateAt(dir);
    if (state && (state.source !== original || state.size !== info.size || state.mtimeMs !== info.mtimeMs)) {
      await removeCache(dir, state);
      state = undefined;
    }
    state ??= { version: 1, source: original, size: info.size, mtimeMs: info.mtimeMs, sheets: {} };
    const existing = await cachedSheet(dir, index, state);
    if (existing) {
      if (stateBytes(state) <= quota) {
        await serialized(`quota:${root}`, () => trimSession(root, dir, quota));
        return existing;
      }
      await removeCache(dir, state);
      state.sheets = {};
    }
    if (!build) return;

    await mkdir(dir, { recursive: true });
    const files = sheetFiles(dir, index);
    const suffix = `.${randomUUID()}.tmp`;
    const temp = files.path + suffix;
    const tempIndex = files.indexPath + suffix;
    const tempState = join(dir, STATE + suffix);
    try {
      const built = await buildFiles(temp, tempIndex, rows, quota);
      const current = await stat(original);
      if (!built || current.size !== info.size || current.mtimeMs !== info.mtimeMs) return;
      const dimension = dimensions?.();
      built.rows = dimension?.rows;
      built.cols = dimension?.cols;
      return await serialized(`quota:${root}`, async () => {
        const live = await stateAt(dir);
        state.sheets = live?.sheets ?? {};
        if (stateBytes(state) + built.bytes > quota) {
          await removeCache(dir, state);
          state.sheets = {};
        }
        state.sheets[index] = built;
        await writeFile(tempState, JSON.stringify(state), { flag: 'wx' });
        await rename(temp, files.path);
        await rename(tempIndex, files.indexPath);
        await rename(tempState, join(dir, STATE));
        await trimSession(root, dir, quota);
        return { ...files, ...built };
      });
    } finally {
      await Promise.all([temp, tempIndex, tempState].map((path) => rm(path, { force: true })));
    }
  });
}

async function seekIndex(sheet: DerivedSheet, start: number): Promise<number> {
  const file = await open(sheet.indexPath, 'r');
  try {
    let low = 0;
    let high = Math.floor((await file.stat()).size / INDEX_BYTES);
    let offset = 0;
    const record = Buffer.alloc(INDEX_BYTES);
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      const read = await file.read(record, 0, record.length, mid * INDEX_BYTES);
      if (read.bytesRead !== record.length) throw new Error('表格派生索引不完整。');
      if (record.readDoubleLE() > start) {
        high = mid;
      } else {
        offset = record.readDoubleLE(8);
        low = mid + 1;
      }
    }
    return offset;
  } finally {
    await file.close();
  }
}

export async function* derivedRows(sheet: DerivedSheet, start = 1, signal?: AbortSignal): AsyncGenerator<XlsxRow> {
  const offset = await seekIndex(sheet, start);
  const stream = createReadStream(sheet.path, { start: offset, signal });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const fields = line.split('\t');
      const number = Number(fields.shift());
      if (number < start) continue;
      yield { number, cells: fields.map((field) => field ? JSON.parse(field) as string | number : undefined) };
    }
  } finally {
    lines.close();
    stream.destroy();
  }
}
