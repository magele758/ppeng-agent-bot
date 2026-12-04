import { createReadStream, read } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { createInflateRaw } from 'node:zlib';

export const OLE_MAGIC = Buffer.from('d0cf11e0a1b11ae1', 'hex');

const EOCD = 0x06054b50;
const EOCD64 = 0x06064b50;
const EOCD64_LOCATOR = 0x07064b50;
const CENTRAL_ENTRY = 0x02014b50;
const LOCAL_ENTRY = 0x04034b50;
const SPLIT_ARCHIVE = 0x08074b50;
const MAX_U16 = 0xffff;
const MAX_U32 = 0xffffffff;
const EOCD_BYTES = 22;
const CENTRAL_ENTRY_BYTES = 46;
const LOCAL_ENTRY_BYTES = 30;
const STREAM_CHUNK_BYTES = 16 * 1024;

interface Directory {
  offset: number;
  bytes: number;
  entries: number;
}

export interface ZipEntry {
  name: string;
  size: number;
  compressedSize: number;
  offset: number;
  flags: number;
  method: number;
}

function invalidZip(): Error {
  return new Error('ZIP 文档损坏，无法读取压缩目录或内容。');
}

function singleVolume(condition: boolean): void {
  if (!condition) throw new Error('暂不支持读取分卷 ZIP 文档。');
}

function unencrypted(flags: number): void {
  if (flags & 0x2041) throw new Error('ZIP 文档已加密，无法提取正文。');
}

function safeU64(buffer: Buffer, offset: number): number {
  const value = Number(buffer.readBigUInt64LE(offset));
  if (!Number.isSafeInteger(value)) {
    throw new Error('ZIP64 偏移或大小超出本机可读取的范围。');
  }
  return value;
}

async function readAt(file: FileHandle, start: number, length: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, start + offset);
    if (bytesRead === 0) throw invalidZip();
    offset += bytesRead;
  }
  return buffer;
}

function findEndRecord(tail: Buffer): number {
  for (let index = tail.length - EOCD_BYTES; index >= 0; index--) {
    if (tail.readUInt32LE(index) !== EOCD) continue;
    const commentBytes = tail.readUInt16LE(index + 20);
    if (index + EOCD_BYTES + commentBytes === tail.length) return index;
  }
  throw invalidZip();
}

async function readDirectory64(
  file: FileHandle,
  locator: Buffer,
  locatorOffset: number
): Promise<Directory> {
  singleVolume(locator.readUInt32LE(4) === 0 && locator.readUInt32LE(16) === 1);
  const recordOffset = safeU64(locator, 8);
  if (recordOffset > locatorOffset - 56) throw invalidZip();

  const record = await readAt(file, recordOffset, 56);
  if (record.readUInt32LE(0) !== EOCD64) throw invalidZip();
  const recordBytes = safeU64(record, 4);
  if (recordBytes < 44 || recordBytes !== locatorOffset - recordOffset - 12) throw invalidZip();
  singleVolume(record.readUInt32LE(16) === 0 && record.readUInt32LE(20) === 0);
  const entries = safeU64(record, 32);
  singleVolume(safeU64(record, 24) === entries);
  const directory = { entries, bytes: safeU64(record, 40), offset: safeU64(record, 48) };
  validateDirectory(directory, recordOffset);
  return directory;
}

function validateDirectory(directory: Directory, boundary: number): void {
  if (directory.bytes > boundary - directory.offset) throw invalidZip();
  if (directory.entries > Math.floor(directory.bytes / CENTRAL_ENTRY_BYTES)) throw invalidZip();
}

async function readDirectory(file: FileHandle, size: number): Promise<Directory> {
  const signature = await readAt(file, 0, Math.min(size, OLE_MAGIC.length));
  if (signature.subarray(0, 4).equals(OLE_MAGIC.subarray(0, 4))) {
    throw new Error('OLE/CFB 二进制或加密 Office 文档无法直接读取，请转换为未加密的新版 Office 格式。');
  }
  singleVolume(signature.length < 4 || signature.readUInt32LE(0) !== SPLIT_ARCHIVE);
  const tailStart = Math.max(0, size - EOCD_BYTES - MAX_U16);
  const tail = await readAt(file, tailStart, size - tailStart);
  const endIndex = findEndRecord(tail);
  const endOffset = tailStart + endIndex;
  const end = tail.subarray(endIndex);
  const disk = end.readUInt16LE(4);
  const directoryDisk = end.readUInt16LE(6);
  singleVolume((disk === 0 || disk === MAX_U16) && (directoryDisk === 0 || directoryDisk === MAX_U16));

  if (endOffset >= 20) {
    const locator = endIndex >= 20
      ? tail.subarray(endIndex - 20, endIndex)
      : await readAt(file, endOffset - 20, 20);
    if (locator.readUInt32LE(0) === EOCD64_LOCATOR) {
      return readDirectory64(file, locator, endOffset - 20);
    }
  }

  singleVolume(disk === 0 && directoryDisk === 0);
  const entries = end.readUInt16LE(10);
  singleVolume(end.readUInt16LE(8) === entries);
  const directory = { entries, bytes: end.readUInt32LE(12), offset: end.readUInt32LE(16) };
  validateDirectory(directory, endOffset);
  return directory;
}

function zip64Extra(extra: Buffer): Buffer {
  let offset = 0;
  while (offset + 4 <= extra.length) {
    const tag = extra.readUInt16LE(offset);
    const bytes = extra.readUInt16LE(offset + 2);
    const end = offset + 4 + bytes;
    if (end > extra.length) break;
    if (tag === 0x0001) return extra.subarray(offset + 4, end);
    offset = end;
  }
  throw invalidZip();
}

function entryLocation(header: Buffer, extra: Buffer): Pick<ZipEntry, 'size' | 'compressedSize' | 'offset'> {
  const size = header.readUInt32LE(24);
  const compressedSize = header.readUInt32LE(20);
  const offset = header.readUInt32LE(42);
  const disk = header.readUInt16LE(34);
  if (disk !== MAX_U16) singleVolume(disk === 0);
  if (size !== MAX_U32 && compressedSize !== MAX_U32 && offset !== MAX_U32 && disk !== MAX_U16) {
    return { size, compressedSize, offset };
  }

  const values = zip64Extra(extra);
  let cursor = 0;
  function use64(value: number): number {
    if (value !== MAX_U32) return value;
    if (cursor + 8 > values.length) throw invalidZip();
    const resolved = safeU64(values, cursor);
    cursor += 8;
    return resolved;
  }
  // ZIP64 fields appear in this order and only replace saturated fields.
  const location = { size: use64(size), compressedSize: use64(compressedSize), offset: use64(offset) };
  if (disk === MAX_U16) {
    if (cursor + 4 > values.length) throw invalidZip();
    singleVolume(values.readUInt32LE(cursor) === 0);
  }
  return location;
}

export class ZipArchive {
  constructor(
    private readonly path: string,
    private readonly file: FileHandle,
    private readonly directory: Directory
  ) {}

  async close(): Promise<void> {
    await this.file.close();
  }

  async *entries(signal?: AbortSignal): AsyncGenerator<ZipEntry> {
    let position = this.directory.offset;
    const end = position + this.directory.bytes;
    for (let index = 0; index < this.directory.entries; index++) {
      signal?.throwIfAborted();
      if (position + CENTRAL_ENTRY_BYTES > end) throw invalidZip();
      const header = await readAt(this.file, position, CENTRAL_ENTRY_BYTES);
      if (header.readUInt32LE(0) !== CENTRAL_ENTRY) throw invalidZip();

      const nameBytes = header.readUInt16LE(28);
      const extraBytes = header.readUInt16LE(30);
      const commentBytes = header.readUInt16LE(32);
      position += CENTRAL_ENTRY_BYTES;
      if (position + nameBytes + extraBytes + commentBytes > end) throw invalidZip();
      const details = await readAt(this.file, position, nameBytes + extraBytes);
      position += nameBytes + extraBytes + commentBytes;

      const location = entryLocation(header, details.subarray(nameBytes));
      if (location.offset > this.directory.offset - LOCAL_ENTRY_BYTES) throw invalidZip();
      yield {
        name: details.toString('utf-8', 0, nameBytes),
        flags: header.readUInt16LE(8),
        method: header.readUInt16LE(10),
        ...location
      };
    }
  }

  async find(name: string, signal?: AbortSignal): Promise<ZipEntry | undefined> {
    for await (const entry of this.entries(signal)) {
      if (entry.name === name) return entry;
    }
    return undefined;
  }

  async *stream(entry: ZipEntry, maxBytes: number, signal?: AbortSignal): AsyncGenerator<Buffer> {
    signal?.throwIfAborted();
    unencrypted(entry.flags);
    if (entry.method !== 0 && entry.method !== 8) {
      throw new Error('ZIP 文档使用了不支持的压缩算法。');
    }
    if (entry.method === 0 && entry.compressedSize !== entry.size) throw invalidZip();
    const header = await readAt(this.file, entry.offset, LOCAL_ENTRY_BYTES);
    if (header.readUInt32LE(0) !== LOCAL_ENTRY) throw invalidZip();
    unencrypted(header.readUInt16LE(6));
    if (header.readUInt16LE(8) !== entry.method) throw invalidZip();

    const start = entry.offset + LOCAL_ENTRY_BYTES + header.readUInt16LE(26) + header.readUInt16LE(28);
    if (entry.compressedSize > this.directory.offset - start) throw invalidZip();
    if (entry.compressedSize === 0 && entry.size !== 0) throw invalidZip();
    if (maxBytes <= 0 || entry.compressedSize === 0) return;

    const input = createReadStream(this.path, {
      // The archive owns this descriptor. A stream reads the same original as
      // the directory scan and can stop without closing other entries.
      fd: this.file.fd,
      fs: { read, close: (_fd: number, callback: () => void) => callback() },
      start,
      end: start + entry.compressedSize - 1,
      highWaterMark: STREAM_CHUNK_BYTES,
      signal
    });
    const closed = new Promise<void>((resolve) => input.once('close', resolve));
    const inflater = entry.method === 8 ? createInflateRaw({ chunkSize: STREAM_CHUNK_BYTES }) : undefined;
    if (inflater) {
      input.on('error', (error) => inflater.destroy(error));
      input.pipe(inflater);
    }
    const output = inflater ?? input;

    const bounded = maxBytes <= entry.size;
    let remaining = Math.min(maxBytes, entry.size);
    try {
      for await (const chunk of output as AsyncIterable<Buffer>) {
        if (bounded && chunk.length >= remaining) {
          input.destroy();
          inflater?.destroy();
          yield chunk.subarray(0, remaining);
          return;
        }
        if (chunk.length > remaining) throw invalidZip();
        remaining -= chunk.length;
        yield chunk;
      }
      if (remaining !== 0) throw invalidZip();
    } finally {
      input.destroy();
      inflater?.destroy();
      await closed;
    }
  }
}

export async function openZip(path: string): Promise<ZipArchive> {
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    return new ZipArchive(path, file, await readDirectory(file, size));
  } catch (error) {
    await file.close();
    throw error;
  }
}
