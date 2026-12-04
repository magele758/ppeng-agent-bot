import { createHash, type Hash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat, statfs } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { dirname, join } from 'node:path';
import { PassThrough, Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AppError, PayloadTooLargeError } from '../errors.js';
import { exceedsByteCap } from './settings.js';

const DISK_RECHECK_BYTES = 16 * 1024 * 1024;
const STALE_PARTIAL_MS = 60 * 60 * 1000;
const DEFAULT_IDLE_MS = 60_000;
const ABORT_CODES = new Set(['ERR_STREAM_PREMATURE_CLOSE', 'ABORT_ERR', 'ECONNRESET', 'EPIPE']);
let activeReservedBytes = 0;

export interface StoreAttachmentStreamInput {
  request: IncomingMessage | Readable;
  absPartial: string;
  absFinal: string;
  maxBytes: number;
  diskReserveBytes: number;
  stateDir: string;
  idleMs?: number;
  expectedSha256?: string;
  declaredSize?: number;
  signal?: AbortSignal;
}

export interface StoredAttachmentBytes {
  sizeBytes: number;
  sha256: string;
}

interface ByteMeter {
  received: number;
  sinceCheck: number;
  hash: Hash;
}

interface BoundSource {
  stream: PassThrough;
  stop(): void;
}

class IdleWatch {
  error: AppError | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly ms: number,
    private readonly onIdle: () => void
  ) {}

  arm(): void {
    this.clear();
    this.timer = setTimeout(() => {
      this.error = new AppError('UPLOAD_IDLE_TIMEOUT', 'Upload idle timeout', 408);
      this.onIdle();
    }, this.ms);
    this.timer.unref?.();
  }

  clear(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}

function diskError(): AppError {
  return new AppError('DISK_RESERVE_EXCEEDED', 'Insufficient free disk space', 507);
}

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function asBuffer(chunk: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk);
  return Buffer.from(String(chunk));
}

function hasDeclaredSize(size: number | undefined): size is number {
  return typeof size === 'number' && Number.isFinite(size);
}

async function freeBytes(stateDir: string): Promise<number> {
  const stats = await statfs(stateDir);
  return Number(stats.bavail) * Number(stats.bsize);
}

async function assertReserve(stateDir: string, incoming: number, diskReserveBytes: number): Promise<void> {
  const free = await freeBytes(stateDir);
  if (free - incoming < diskReserveBytes) throw diskError();
}

async function sweepStalePartials(dir: string): Promise<void> {
  const cutoff = Date.now() - STALE_PARTIAL_MS;
  const entries = await readdir(dir).catch(() => [] as string[]);
  for (const name of entries) {
    if (!name.endsWith('.partial')) continue;
    await removeIfStalePartial(join(dir, name), cutoff);
  }
}

async function removeIfStalePartial(filePath: string, cutoff: number): Promise<void> {
  const info = await stat(filePath).catch(() => undefined);
  if (info && info.mtimeMs < cutoff) await rm(filePath, { force: true });
}

async function assertInitialFits(input: StoreAttachmentStreamInput): Promise<number> {
  if (hasDeclaredSize(input.declaredSize) && exceedsByteCap(input.declaredSize, input.maxBytes)) {
    throw new PayloadTooLargeError(input.maxBytes);
  }
  const claim = hasDeclaredSize(input.declaredSize) ? Math.max(0, input.declaredSize) : 0;
  activeReservedBytes += claim;
  try {
    await mkdir(input.stateDir, { recursive: true });
    await assertReserve(input.stateDir, activeReservedBytes, input.diskReserveBytes);
    return claim;
  } catch (err) {
    activeReservedBytes = Math.max(0, activeReservedBytes - claim);
    throw err;
  }
}

function unreservedChunkNeed(ownReserved: number, received: number, checkAmount: number): number {
  if (ownReserved > 0) return Math.max(0, received - ownReserved);
  return Math.min(received, checkAmount);
}

function takeChunk(meter: ByteMeter, buf: Buffer, maxBytes: number): void {
  meter.received += buf.length;
  meter.sinceCheck += buf.length;
  if (exceedsByteCap(meter.received, maxBytes)) throw new PayloadTooLargeError(maxBytes);
  meter.hash.update(buf);
}

async function consumeChunk(
  chunk: unknown,
  input: StoreAttachmentStreamInput,
  meter: ByteMeter,
  idle: IdleWatch,
  ownReserved: number
): Promise<Buffer> {
  idle.arm();
  const buf = asBuffer(chunk);
  takeChunk(meter, buf, input.maxBytes);
  if (meter.sinceCheck < DISK_RECHECK_BYTES) return buf;
  const checkAmount = meter.sinceCheck;
  meter.sinceCheck = 0;
  const otherReserved = Math.max(0, activeReservedBytes - ownReserved);
  const needed = otherReserved + unreservedChunkNeed(ownReserved, meter.received, checkAmount);
  await assertReserve(input.stateDir, needed, input.diskReserveBytes);
  if (idle.error) throw idle.error;
  return buf;
}

function createMeterTransform(
  input: StoreAttachmentStreamInput,
  meter: ByteMeter,
  idle: IdleWatch,
  ownReserved: number
): Transform {
  return new Transform({
    transform(chunk, _enc, callback) {
      void consumeChunk(chunk, input, meter, idle, ownReserved).then(
        (buf) => callback(null, buf),
        (err) => callback(asError(err))
      );
    }
  });
}

function clientAborted(clientAbort: boolean, signal?: AbortSignal): boolean {
  return clientAbort || Boolean(signal?.aborted);
}

function hashesMatch(expected: string | undefined, actual: string): boolean {
  const wanted = expected?.trim().toLowerCase();
  if (!wanted) return true;
  return wanted === actual.toLowerCase();
}

async function commitPartial(absPartial: string, absFinal: string, sha256: string, expected?: string): Promise<void> {
  if (!hashesMatch(expected, sha256)) throw new AppError('CHECKSUM_MISMATCH', 'SHA-256 mismatch', 422);
  await rename(absPartial, absFinal);
}

function runPipeline(source: Readable, transform: Transform, absPartial: string, signal?: AbortSignal): Promise<void> {
  const output = createWriteStream(absPartial);
  if (!signal) return pipeline(source, transform, output);
  return pipeline(source, transform, output, { signal });
}

function isIncomingAborted(source: Readable): boolean {
  return (source as IncomingMessage).aborted === true;
}

function unbind(source: Readable, stream: PassThrough, onError: (err: Error) => void, onAbort: () => void, onClose: () => void): void {
  source.unpipe(stream);
  source.pause();
  source.off('error', onError);
  source.off('aborted', onAbort);
  source.off('close', onClose);
}

function bindSource(source: Readable, markAbort: () => void): BoundSource {
  const stream = new PassThrough();
  const onError = (err: Error) => {
    stream.destroy(err);
  };
  const onAbort = () => markAbort();
  const onClose = () => {
    if (source.readableEnded || stream.destroyed) return;
    markAbort();
    stream.destroy(new AppError('UPLOAD_ABORTED', 'Client aborted upload', 400));
  };
  source.on('error', onError);
  source.on('aborted', onAbort);
  source.on('close', onClose);
  stream.on('error', () => {
    source.unpipe(stream);
    source.pause();
  });
  source.pipe(stream);
  if (isIncomingAborted(source)) {
    markAbort();
    stream.destroy(new AppError('UPLOAD_ABORTED', 'Client aborted upload', 400));
  }
  return {
    stream,
    stop: () => unbind(source, stream, onError, onAbort, onClose)
  };
}

function watchSignal(signal: AbortSignal | undefined, onAbort: () => void): () => void {
  if (!signal) return () => undefined;
  const listener = () => onAbort();
  if (signal.aborted) onAbort();
  signal.addEventListener('abort', listener, { once: true });
  return () => signal.removeEventListener('abort', listener);
}

function mappedStreamError(err: unknown, clientAbort: boolean): Error | undefined {
  const code = (err as { code?: string } | null)?.code;
  if (code === 'ENOSPC') return diskError();
  if (clientAbort || (typeof code === 'string' && ABORT_CODES.has(code))) {
    return new AppError('UPLOAD_ABORTED', 'Client aborted upload', 400);
  }
  return undefined;
}

function normalizeFailure(err: unknown, idle: IdleWatch, clientAbort: boolean): Error {
  if (idle.error) return idle.error;
  if (err instanceof AppError) return err;
  const mapped = mappedStreamError(err, clientAbort);
  if (mapped) return mapped;
  return asError(err);
}

async function removePartial(absPartial: string): Promise<void> {
  await rm(absPartial, { force: true });
}

async function pumpAttachment(
  input: StoreAttachmentStreamInput,
  source: Readable,
  idle: IdleWatch,
  aborted: () => boolean
): Promise<StoredAttachmentBytes> {
  const ownReserved = await assertInitialFits(input);
  try {
    const parentDir = dirname(input.absPartial);
    await mkdir(parentDir, { recursive: true });
    await sweepStalePartials(parentDir);
    const meter: ByteMeter = { received: 0, sinceCheck: 0, hash: createHash('sha256') };
    const transform = createMeterTransform(input, meter, idle, ownReserved);
    idle.arm();
    await runPipeline(source, transform, input.absPartial, input.signal);
    idle.clear();
    if (aborted()) throw new AppError('UPLOAD_ABORTED', 'Client aborted upload', 400);
    const otherReserved = Math.max(0, activeReservedBytes - ownReserved);
    await assertReserve(input.stateDir, otherReserved, input.diskReserveBytes);
    const sha256 = meter.hash.digest('hex');
    await commitPartial(input.absPartial, input.absFinal, sha256, input.expectedSha256);
    return { sizeBytes: meter.received, sha256 };
  } finally {
    activeReservedBytes = Math.max(0, activeReservedBytes - ownReserved);
  }
}

/**
 * Stream an upload to `absPartial`, then atomically rename it to `absFinal`.
 * Size, checksum, idle, and disk-reserve failures delete the partial file.
 * The original request is paused, not destroyed, so the HTTP server can still
 * answer 413/507 after the body stops.
 */
export async function storeAttachmentStream(input: StoreAttachmentStreamInput): Promise<StoredAttachmentBytes> {
  let clientAbort = false;
  const bound = bindSource(input.request, () => {
    clientAbort = true;
  });
  const idle = new IdleWatch(input.idleMs ?? DEFAULT_IDLE_MS, () => {
    bound.stream.destroy(idle.error);
  });
  const unsignal = watchSignal(input.signal, () => {
    clientAbort = true;
    bound.stream.destroy(new AppError('UPLOAD_ABORTED', 'Client aborted upload', 400));
  });
  try {
    return await pumpAttachment(input, bound.stream, idle, () => clientAborted(clientAbort, input.signal));
  } catch (err) {
    bound.stop();
    await removePartial(input.absPartial);
    throw normalizeFailure(err, idle, clientAborted(clientAbort, input.signal));
  } finally {
    idle.clear();
    unsignal();
    bound.stop();
  }
}
