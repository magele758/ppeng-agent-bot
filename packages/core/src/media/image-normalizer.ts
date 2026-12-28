import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { newMediaDerivationRecord, type MediaDerivationCachePort } from './cache-port.js';
import type { ImageNormalizedDerivation, MediaDerivationRecord } from './types.js';

export const MIN_IMAGE_EDGE_PX = 8;
export const MIN_IMAGE_AREA_PX = 512;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface ImageIntegrityError {
  code: 'empty' | 'bad_magic' | 'truncated' | 'mime_mismatch' | 'too_small';
  message: string;
}

export interface NormalizedImage {
  buffer: Buffer;
  mimeType: string;
  dataUrl: string;
  resized: boolean;
  fromCache: boolean;
}

export interface NormalizeImageInput {
  store: MediaDerivationCachePort;
  stateDir: string;
  sessionId: string;
  buffer: Buffer;
  mimeType: string;
  sha256: string;
  maxDim: number;
  maxBytes: number;
}

export class ImageIntegrityRejectedError extends Error {
  constructor(readonly integrity: ImageIntegrityError) {
    super(integrity.message);
    this.name = 'ImageIntegrityRejectedError';
  }
}

interface SharpInfo {
  width?: number;
  height?: number;
}

interface SharpPipeline {
  rotate(): SharpPipeline;
  resize(options: { width: number; height: number; fit: 'inside'; withoutEnlargement: boolean }): SharpPipeline;
  png(options?: { compressionLevel?: number }): SharpPipeline;
  jpeg(options?: { quality?: number }): SharpPipeline;
  raw(): SharpPipeline;
  metadata(): Promise<SharpInfo>;
  toBuffer(): Promise<Buffer>;
  toBuffer(options: { resolveWithObject: true }): Promise<{ data: Buffer; info: SharpInfo }>;
}

interface SharpFactory {
  (input: Buffer, options?: { failOn?: 'error' | 'truncated' }): SharpPipeline;
  concurrency(threads: number): number;
}

function integrity(code: ImageIntegrityError['code'], message: string): ImageIntegrityError {
  return { code, message };
}

function mimeBase(mimeType: string): string {
  return mimeType.toLowerCase().split(';')[0]?.trim() ?? '';
}

function detectImageKind(buffer: Buffer): string | undefined {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return 'image/png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length >= 6) {
    const header = buffer.toString('ascii', 0, 6);
    if (header === 'GIF87a' || header === 'GIF89a') return 'image/gif';
  }
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  return undefined;
}

function validatePng(buffer: Buffer): ImageIntegrityError | null {
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return integrity('bad_magic', 'Image magic bytes do not match image/png');
  }
  let offset = 8;
  let sawIhdr = false;
  let sawIend = false;
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const dataEnd = offset + 8 + length;
    if (length > buffer.length || dataEnd + 4 > buffer.length) {
      return integrity('truncated', 'Image is truncated or malformed (image/png)');
    }
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    if (!sawIhdr && type !== 'IHDR') return integrity('truncated', 'Image is truncated or malformed (image/png)');
    if (type === 'IHDR') {
      if (length !== 13) return integrity('truncated', 'Image is truncated or malformed (image/png)');
      sawIhdr = true;
    }
    offset = dataEnd + 4;
    if (type === 'IEND') {
      if (length !== 0) return integrity('truncated', 'Image is truncated or malformed (image/png)');
      sawIend = true;
      break;
    }
  }
  if (!sawIhdr || !sawIend) {
    return integrity('truncated', 'Image is truncated or malformed (image/png)');
  }
  return null;
}

function validateJpeg(buffer: Buffer): ImageIntegrityError | null {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8 || buffer[2] !== 0xff) {
    return integrity('bad_magic', 'Image magic bytes do not match image/jpeg');
  }
  const end = buffer.length - 2;
  if (buffer[end] !== 0xff || buffer[end + 1] !== 0xd9) {
    return integrity('truncated', 'Image is truncated or malformed (image/jpeg)');
  }
  return null;
}

function validateWebp(buffer: Buffer): ImageIntegrityError | null {
  if (buffer.length < 12 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WEBP') {
    return integrity('bad_magic', 'Image magic bytes do not match image/webp');
  }
  const declared = buffer.readUInt32LE(4);
  if (declared + 8 !== buffer.length) return integrity('truncated', 'Image is truncated or malformed (image/webp)');
  return null;
}

function validateGif(buffer: Buffer): ImageIntegrityError | null {
  if (buffer.length < 13) return integrity('truncated', 'Image is truncated or malformed (image/gif)');
  const header = buffer.toString('ascii', 0, 6);
  if (header !== 'GIF87a' && header !== 'GIF89a') {
    return integrity('bad_magic', 'Image magic bytes do not match image/gif');
  }
  if (buffer[buffer.length - 1] !== 0x3b) return integrity('truncated', 'Image is truncated or malformed (image/gif)');
  return null;
}

/** Strict magic and trailer checks. Empty and truncated poison images return a structured error. */
export function validateImageIntegrity(buffer: Buffer, mimeType: string): ImageIntegrityError | null {
  if (!buffer || buffer.length === 0) return integrity('empty', 'Image is empty');
  const mime = mimeBase(mimeType);
  const detected = detectImageKind(buffer);
  if (!detected) return integrity('bad_magic', `Image magic bytes do not match ${mime || 'image'}`);
  if (detected !== mime) return integrity('mime_mismatch', 'Image MIME type does not match its contents');
  if (mime === 'image/png') return validatePng(buffer);
  if (mime === 'image/jpeg') return validateJpeg(buffer);
  if (mime === 'image/webp') return validateWebp(buffer);
  if (mime === 'image/gif') return validateGif(buffer);
  return integrity('bad_magic', `Image magic bytes do not match ${mime}`);
}

export function detectImageIntegrityError(buffer: Buffer, mimeType: string): ImageIntegrityError | null {
  return validateImageIntegrity(buffer, mimeType);
}

/**
 * Ingest keeps historical JPEG SOI prefixes (FF D8 FF Ex, no EOI yet).
 * Send-time `validateImageIntegrity` still rejects those as truncated.
 */
export function detectIngestImageError(buffer: Buffer, mimeType: string): ImageIntegrityError | null {
  const found = validateImageIntegrity(buffer, mimeType);
  if (found?.code !== 'truncated' || mimeBase(mimeType) !== 'image/jpeg') return found;
  const marker = buffer[3] ?? 0;
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff && marker >= 0xc0) {
    return null;
  }
  return found;
}

export function imageTooSmallError(width: number, height: number): ImageIntegrityError | null {
  if (width < MIN_IMAGE_EDGE_PX || height < MIN_IMAGE_EDGE_PX || width * height < MIN_IMAGE_AREA_PX) {
    return integrity(
      'too_small',
      `Image is too small (${width}x${height}); minimum edge is ${MIN_IMAGE_EDGE_PX}px and minimum area is ${MIN_IMAGE_AREA_PX}px`
    );
  }
  return null;
}

export function imageNormalizeVariantKey(maxDim: number, maxBytes: number): string {
  return `dim=${Math.floor(maxDim)}:bytes=${Math.floor(maxBytes)}`;
}

function imageDataUrl(mimeType: string, buffer: Buffer): string {
  return `data:${mimeType};base64,${buffer.toString('base64')}`;
}

function pngHeaderSize(buffer: Buffer): { width: number; height: number } | undefined {
  if (buffer.length < 24) return undefined;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function gifHeaderSize(buffer: Buffer): { width: number; height: number } | undefined {
  if (buffer.length < 10) return undefined;
  return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
}

function webpHeaderSize(buffer: Buffer): { width: number; height: number } | undefined {
  if (buffer.length < 30 || buffer.toString('ascii', 12, 16) !== 'VP8X') return undefined;
  return {
    width: 1 + (buffer[24]! | (buffer[25]! << 8) | (buffer[26]! << 16)),
    height: 1 + (buffer[27]! | (buffer[28]! << 8) | (buffer[29]! << 16))
  };
}

const JPEG_STANDALONE_MARKERS = new Set([0xd8, 0xd9, 0x01, 0xd0, 0xd1, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7]);
const JPEG_SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3]);

function jpegSofDimensions(buffer: Buffer, offset: number): { width: number; height: number } | undefined {
  if (offset + 9 >= buffer.length) return undefined;
  return { width: buffer.readUInt16BE(offset + 7), height: buffer.readUInt16BE(offset + 5) };
}

function nextJpegMarkerStep(buffer: Buffer, offset: number): { size?: { width: number; height: number }; next: number } {
  if (buffer[offset] !== 0xff) return { next: offset + 1 };
  const marker = buffer[offset + 1]!;
  if (JPEG_STANDALONE_MARKERS.has(marker)) return { next: offset + 2 };
  const segmentLength = buffer.readUInt16BE(offset + 2);
  if (segmentLength < 2) return { next: buffer.length };
  if (JPEG_SOF_MARKERS.has(marker)) return { size: jpegSofDimensions(buffer, offset), next: buffer.length };
  return { next: offset + 2 + segmentLength };
}

function jpegHeaderSize(buffer: Buffer): { width: number; height: number } | undefined {
  let offset = 2;
  while (offset + 8 < buffer.length) {
    const step = nextJpegMarkerStep(buffer, offset);
    if (step.size) return step.size;
    offset = step.next;
  }
  return undefined;
}

const HEADER_SIZE_READERS: Record<string, (buffer: Buffer) => { width: number; height: number } | undefined> = {
  'image/png': pngHeaderSize,
  'image/gif': gifHeaderSize,
  'image/webp': webpHeaderSize,
  'image/jpeg': jpegHeaderSize
};

function headerSize(buffer: Buffer, mime: string): { width: number; height: number } | undefined {
  return HEADER_SIZE_READERS[mime]?.(buffer);
}

let cachedSharp: SharpFactory | null | undefined;
let loadingSharp: Promise<SharpFactory | null> | undefined;

/**
 * With several libvips threads, a decode error in one worker can be lost and the pipeline
 * resolves with blank or uninitialized pixels. One thread per image reports it every time.
 * The setting is process-wide; images still run in parallel on the libuv pool.
 */
function withReliableDecodeErrors(sharp: SharpFactory): SharpFactory {
  sharp.concurrency(1);
  return sharp;
}

async function loadSharp(): Promise<SharpFactory | null> {
  if (cachedSharp !== undefined) return cachedSharp;
  if (!loadingSharp) {
    loadingSharp = import('sharp')
      .then((loaded: { default?: SharpFactory }) => {
        cachedSharp = typeof loaded.default === 'function' ? withReliableDecodeErrors(loaded.default) : null;
        return cachedSharp;
      })
      .catch(() => {
        if (cachedSharp === undefined) cachedSharp = null;
        return cachedSharp ?? null;
      });
  }
  return loadingSharp;
}

function cacheRelPath(sha256: string, variantKey: string, mimeType: string): string {
  const ext = mimeType === 'image/png' ? 'png' : mimeType === 'image/jpeg' ? 'jpg' : 'img';
  const safe = variantKey.replace(/[^A-Za-z0-9._-]+/g, '_');
  return `media-cache/${sha256}/${safe}.${ext}`;
}

function readPayload(record: MediaDerivationRecord): ImageNormalizedDerivation | undefined {
  try {
    const parsed = JSON.parse(record.payloadJson) as ImageNormalizedDerivation;
    if (!parsed || typeof parsed.mimeType !== 'string' || typeof parsed.resized !== 'boolean') return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

async function readCachedImage(
  stateDir: string,
  record: MediaDerivationRecord
): Promise<{ buffer: Buffer; payload: ImageNormalizedDerivation } | undefined> {
  const payload = readPayload(record);
  const rel = record.localRelPath || payload?.localRelPath;
  if (!payload || !rel) return undefined;
  try {
    const buffer = await readFile(join(stateDir, rel));
    if (buffer.length === 0) return undefined;
    return { buffer, payload };
  } catch {
    return undefined;
  }
}

type TranscodedImage = { buffer: Buffer; mimeType: string; width: number; height: number };

function pickSmallerImage(current: TranscodedImage | undefined, candidate: TranscodedImage): TranscodedImage {
  if (!current || candidate.buffer.length < current.buffer.length) return candidate;
  return current;
}

function toTranscodedImage(
  rendered: { data: Buffer; info: { width?: number; height?: number } },
  mimeType: string,
  dim: number
): TranscodedImage {
  return {
    buffer: rendered.data,
    mimeType,
    width: rendered.info.width ?? dim,
    height: rendered.info.height ?? dim
  };
}

function resizePipeline(sharp: SharpFactory, input: Buffer, dim: number) {
  return sharp(input, { failOn: 'truncated' }).rotate().resize({
    width: dim,
    height: dim,
    fit: 'inside',
    withoutEnlargement: true
  });
}

async function tryJpegQualities(
  sharp: SharpFactory,
  input: Buffer,
  dim: number,
  maxBytes: number,
  smallest: TranscodedImage | undefined
): Promise<{ hit?: TranscodedImage; smallest?: TranscodedImage }> {
  let best = smallest;
  for (const quality of [85, 75, 65, 55, 45, 35, 25]) {
    const rendered = await resizePipeline(sharp, input, dim).jpeg({ quality }).toBuffer({ resolveWithObject: true });
    const candidate = toTranscodedImage(rendered, 'image/jpeg', dim);
    best = pickSmallerImage(best, candidate);
    if (candidate.buffer.length <= maxBytes) return { hit: candidate, smallest: best };
  }
  return { smallest: best };
}

async function transcodeAtScale(
  sharp: SharpFactory,
  input: Buffer,
  dim: number,
  scale: number,
  maxBytes: number,
  smallest: TranscodedImage | undefined
): Promise<{ hit?: TranscodedImage; smallest?: TranscodedImage }> {
  let best = smallest;
  if (scale === 1) {
    const png = await resizePipeline(sharp, input, dim).png({ compressionLevel: 9 }).toBuffer({ resolveWithObject: true });
    const candidate = toTranscodedImage(png, 'image/png', dim);
    best = pickSmallerImage(best, candidate);
    if (candidate.buffer.length <= maxBytes) return { hit: candidate, smallest: best };
  }
  return tryJpegQualities(sharp, input, dim, maxBytes, best);
}

async function transcode(
  sharp: SharpFactory,
  input: Buffer,
  maxDim: number,
  maxBytes: number
): Promise<TranscodedImage> {
  let smallest: TranscodedImage | undefined;
  for (const scale of [1, 0.85, 0.7, 0.55, 0.4, 0.3]) {
    const dim = Math.max(MIN_IMAGE_EDGE_PX, Math.round(maxDim * scale));
    const step = await transcodeAtScale(sharp, input, dim, scale, maxBytes, smallest);
    smallest = step.smallest;
    if (step.hit) return step.hit;
  }
  if (!smallest) throw new Error('Image normalization produced no output');
  return smallest;
}

async function writeNormalized(input: NormalizeImageInput, image: {
  buffer: Buffer;
  mimeType: string;
  width: number;
  height: number;
  resized: boolean;
  originalWidth: number;
  originalHeight: number;
}, variantKey: string): Promise<void> {
  const rel = cacheRelPath(input.sha256, variantKey, image.mimeType);
  const abs = join(input.stateDir, rel);
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, image.buffer);
  const payload: ImageNormalizedDerivation = {
    mimeType: image.mimeType,
    localRelPath: rel,
    width: image.width,
    height: image.height,
    sizeBytes: image.buffer.length,
    originalWidth: image.originalWidth,
    originalHeight: image.originalHeight,
    resized: image.resized
  };
  try {
    input.store.upsertMediaDerivation(
      newMediaDerivationRecord({
        sessionId: input.sessionId,
        sha256: input.sha256,
        kind: 'image_normalized',
        variantKey,
        payloadJson: JSON.stringify(payload),
        localRelPath: rel,
        sizeBytes: image.buffer.length
      })
    );
  } catch (error) {
    await unlink(abs).catch(() => undefined);
    throw error;
  }
}

function packaged(buffer: Buffer, mimeType: string, resized: boolean, fromCache: boolean): NormalizedImage {
  return { buffer, mimeType, dataUrl: imageDataUrl(mimeType, buffer), resized, fromCache };
}

async function dimensionsOf(
  sharp: SharpFactory | null,
  buffer: Buffer,
  mime: string
): Promise<{ width: number; height: number }> {
  if (sharp) {
    try {
      const meta = await sharp(buffer, { failOn: 'truncated' }).metadata();
      if (meta.width && meta.height) return { width: meta.width, height: meta.height };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'undecodable image';
      throw new ImageIntegrityRejectedError(integrity('truncated', `Image is truncated or malformed (${message})`));
    }
  }
  const header = headerSize(buffer, mime);
  if (!header?.width || !header.height) {
    throw new ImageIntegrityRejectedError(integrity('truncated', 'Image is truncated or malformed (dimensions unavailable)'));
  }
  return header;
}

async function decodePassthroughPixels(sharp: SharpFactory, buffer: Buffer): Promise<void> {
  try {
    await sharp(buffer, { failOn: 'truncated' }).raw().toBuffer();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'undecodable image';
    throw new ImageIntegrityRejectedError(integrity('truncated', `Image is truncated or malformed (${message})`));
  }
}

export async function normalizeImageForModel(input: NormalizeImageInput): Promise<NormalizedImage> {
  const variantKey = imageNormalizeVariantKey(input.maxDim, input.maxBytes);
  const cached = input.store.getMediaDerivation(input.sha256, 'image_normalized', variantKey);
  if (cached) {
    const hit = await readCachedImage(input.stateDir, cached);
    if (hit) return packaged(hit.buffer, hit.payload.mimeType, hit.payload.resized, true);
  }

  const mime = mimeBase(input.mimeType);
  const broken = validateImageIntegrity(input.buffer, mime);
  if (broken) throw new ImageIntegrityRejectedError(broken);

  const sharp = await loadSharp();
  const size = await dimensionsOf(sharp, input.buffer, mime);
  const tooSmall = imageTooSmallError(size.width, size.height);
  if (tooSmall) throw new ImageIntegrityRejectedError(tooSmall);

  const within = size.width <= input.maxDim && size.height <= input.maxDim && input.buffer.length <= input.maxBytes;
  const passthrough = mime === 'image/png' || mime === 'image/jpeg';
  if (!sharp || (within && passthrough)) {
    if (sharp && within && passthrough) await decodePassthroughPixels(sharp, input.buffer);
    const image = packaged(input.buffer, mime, false, false);
    if (sharp || (within && passthrough)) {
      await writeNormalized(
        input,
        {
          buffer: input.buffer,
          mimeType: mime,
          width: size.width,
          height: size.height,
          resized: false,
          originalWidth: size.width,
          originalHeight: size.height
        },
        variantKey
      );
    }
    return image;
  }

  let encoded: { buffer: Buffer; mimeType: string; width: number; height: number };
  try {
    encoded = await transcode(sharp, input.buffer, input.maxDim, input.maxBytes);
  } catch (error) {
    if (error instanceof ImageIntegrityRejectedError) throw error;
    const message = error instanceof Error ? error.message : 'undecodable image';
    throw new ImageIntegrityRejectedError(integrity('truncated', `Image is truncated or malformed (${message})`));
  }
  const stillSmall = imageTooSmallError(encoded.width, encoded.height);
  if (stillSmall) throw new ImageIntegrityRejectedError(stillSmall);
  const resized =
    encoded.width !== size.width ||
    encoded.height !== size.height ||
    encoded.mimeType !== mime ||
    encoded.buffer.length !== input.buffer.length;
  await writeNormalized(
    input,
    {
      ...encoded,
      resized,
      originalWidth: size.width,
      originalHeight: size.height
    },
    variantKey
  );
  return packaged(encoded.buffer, encoded.mimeType, resized, false);
}
