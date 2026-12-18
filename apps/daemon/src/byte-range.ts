/**
 * HTTP byte-range streaming for session and room media.
 * Large audio/video must never be read with readFileSync.
 */

import { createReadStream, realpathSync, statSync } from 'node:fs';
import { resolveSessionImagePath, type SessionImageAsset } from './session-image.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isAbsolute, relative, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { NotFoundError } from '@ppeng/agent-core';

export const MEDIA_CACHE_CONTROL = 'private, max-age=86400, immutable';

export interface ByteRangeFile {
  absPath: string;
  mimeType: string;
  /** Raw sha256 (quotes are added). */
  etag: string;
}

const SAFE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

interface SatisfiableRange {
  ok: true;
  start: number;
  end: number;
}

interface UnsatisfiableRange {
  ok: false;
}

export function mediaMime(mimeType: string | undefined): string {
  return mimeType || 'application/octet-stream';
}

export function mediaEtag(sha256: string | undefined, fallback: string): string {
  return sha256 || fallback;
}

function blankOrParentSegment(relPath: string): boolean {
  if (!relPath) return true;
  return relPath.split('/').includes('..');
}

function escapesRoot(root: string, absPath: string): boolean {
  const rel = relative(root, absPath);
  if (!rel || rel.startsWith('..')) return true;
  return isAbsolute(rel);
}

function realInside(root: string, absPath: string): string | undefined {
  try {
    const realRoot = realpathSync(root);
    const realFile = realpathSync(absPath);
    if (escapesRoot(realRoot, realFile)) return undefined;
    return realFile;
  } catch {
    return undefined;
  }
}

/** Absolute file inside stateDir after realpath, or undefined when the path must not be served. */
export function resolveStateFile(stateDir: string, localRelPath: string | undefined): string | undefined {
  if (!localRelPath) return undefined;
  const relPath = localRelPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (blankOrParentSegment(relPath)) return undefined;
  const root = resolve(stateDir);
  const absPath = resolve(root, relPath);
  if (escapesRoot(root, absPath)) return undefined;
  return realInside(root, absPath);
}

function mimeEssence(mimeType: string): string {
  return mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
}

function markupMime(mime: string): boolean {
  return mime.includes('svg') || mime.includes('html');
}

function safeStreamMime(mime: string): boolean {
  if (markupMime(mime)) return false;
  if (mime.startsWith('audio/')) return true;
  return mime.startsWith('video/');
}

function isSafeInlineMime(mimeType: string): boolean {
  const mime = mimeEssence(mimeType);
  if (SAFE_IMAGE_TYPES.has(mime)) return true;
  return safeStreamMime(mime);
}

function downloadMime(mimeType: string): string {
  const mime = mimeEssence(mimeType);
  if (isSafeInlineMime(mimeType)) return mime;
  if (!mime || markupMime(mime)) return 'application/octet-stream';
  return mime;
}

function downloadDisposition(mimeType: string): string {
  if (isSafeInlineMime(mimeType)) return 'inline';
  return 'attachment';
}

export function quotedEtag(sha256: string): string {
  const raw = sha256.trim().replace(/^W\//i, '').replace(/^"|"$/g, '');
  return `"${raw}"`;
}

function etagToken(value: string): string {
  return value.trim().replace(/^W\//i, '').replace(/^"|"$/g, '');
}

export function ifNoneMatchHits(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(',') : header;
  if (raw.trim() === '*') return true;
  return raw.split(',').some((part) => etagToken(part) === etagToken(etag));
}

function byteSpec(header: string): string | undefined {
  const raw = header.trim();
  if (!/^bytes=/i.test(raw)) return undefined;
  const spec = raw.slice(raw.indexOf('=') + 1).trim();
  if (!spec || spec.includes(',')) return undefined;
  return spec;
}

function rangeBounds(match: RegExpExecArray): { startRaw: string; endRaw: string } | undefined {
  const startRaw = match[1] ?? '';
  const endRaw = match[2] ?? '';
  if (startRaw === '' && endRaw === '') return undefined;
  return { startRaw, endRaw };
}

function suffixRange(suffix: number, size: number): SatisfiableRange | UnsatisfiableRange {
  if (!Number.isInteger(suffix) || suffix <= 0 || size === 0) return { ok: false };
  const length = Math.min(suffix, size);
  return { ok: true, start: size - length, end: size - 1 };
}

function badStart(start: number, size: number): boolean {
  if (!Number.isInteger(start) || start < 0) return true;
  return start >= size;
}

function clampedEnd(end: number | undefined, start: number, size: number): number | undefined {
  const last = end === undefined ? size - 1 : end;
  if (!Number.isInteger(last) || last < start) return undefined;
  return Math.min(last, size - 1);
}

function endBound(endRaw: string): number | undefined {
  if (endRaw === '') return undefined;
  return Number(endRaw);
}

function startEndRange(
  start: number,
  end: number | undefined,
  size: number
): SatisfiableRange | UnsatisfiableRange {
  if (badStart(start, size)) return { ok: false };
  const last = clampedEnd(end, start, size);
  if (last === undefined) return { ok: false };
  return { ok: true, start, end: last };
}

function rangeFromMatch(
  match: RegExpExecArray | null,
  size: number
): SatisfiableRange | UnsatisfiableRange {
  if (!match || size < 0) return { ok: false };
  const bounds = rangeBounds(match);
  if (!bounds) return { ok: false };
  if (bounds.startRaw === '') return suffixRange(Number(bounds.endRaw), size);
  return startEndRange(Number(bounds.startRaw), endBound(bounds.endRaw), size);
}

/** Single `bytes=` range. Absent header returns undefined. Anything else is unsatisfiable. */
export function parseSingleByteRange(
  header: string | string[] | undefined,
  size: number
): SatisfiableRange | UnsatisfiableRange | undefined {
  if (header === undefined) return undefined;
  if (Array.isArray(header)) return { ok: false };
  const spec = byteSpec(header);
  if (!spec) return { ok: false };
  return rangeFromMatch(/^(\d*)-(\d*)$/.exec(spec), size);
}

function fileSize(absPath: string): number {
  try {
    const stat = statSync(absPath);
    if (!stat.isFile()) throw new Error('not a file');
    return stat.size;
  } catch {
    throw new NotFoundError('File');
  }
}

function pipeFile(response: ServerResponse, absPath: string, start?: number, end?: number): void {
  const stream: Readable =
    start === undefined ? createReadStream(absPath) : createReadStream(absPath, { start, end });
  const fail = () => {
    stream.destroy();
    if (!response.headersSent) response.statusCode = 500;
    if (!response.writableEnded) response.end();
  };
  stream.on('error', fail);
  response.on('close', () => {
    if (!stream.readableEnded) stream.destroy();
  });
  stream.pipe(response);
}

function strongTag(value: string): string {
  const raw = value.trim();
  if (/^W\//i.test(raw) || raw === '*') return '';
  return raw.replace(/^"|"$/g, '');
}

function ifRangeAgrees(header: string | string[] | undefined, etag: string): boolean {
  if (typeof header !== 'string') return false;
  const presented = strongTag(header);
  const current = strongTag(etag);
  if (!presented || !current) return false;
  return presented === current;
}

function ifRangeRejectsRange(request: IncomingMessage, etag: string): boolean {
  if (request.headers.range === undefined) return false;
  if (request.headers['if-range'] === undefined) return false;
  return !ifRangeAgrees(request.headers['if-range'], etag);
}

function applyMediaHeaders(response: ServerResponse, file: ByteRangeFile, etag: string): void {
  response.setHeader('accept-ranges', 'bytes');
  response.setHeader('cache-control', MEDIA_CACHE_CONTROL);
  response.setHeader('etag', etag);
  response.setHeader('content-type', downloadMime(file.mimeType));
  response.setHeader('content-disposition', downloadDisposition(file.mimeType));
  if (!isSafeInlineMime(file.mimeType)) response.setHeader('x-content-type-options', 'nosniff');
}

function sendNotModified(response: ServerResponse): void {
  response.statusCode = 304;
  response.end();
}

function sendUnsatisfiable(response: ServerResponse, size: number): void {
  response.statusCode = 416;
  response.setHeader('content-range', `bytes */${size}`);
  response.end();
}

function sendPartial(response: ServerResponse, file: ByteRangeFile, start: number, end: number, size: number): void {
  response.statusCode = 206;
  response.setHeader('content-range', `bytes ${start}-${end}/${size}`);
  response.setHeader('content-length', String(end - start + 1));
  pipeFile(response, file.absPath, start, end);
}

function sendWhole(response: ServerResponse, file: ByteRangeFile, size: number): void {
  response.statusCode = 200;
  response.setHeader('content-length', String(size));
  pipeFile(response, file.absPath);
}

function isUnsatisfiable(parsed: SatisfiableRange | UnsatisfiableRange | undefined): boolean {
  return Boolean(parsed && !parsed.ok);
}

/** 200 full stream, 206 one range, 304 when the ETag matches, 416 when the range is illegal. */
export function serveLocalByteRange(
  request: IncomingMessage,
  response: ServerResponse,
  file: ByteRangeFile
): void {
  const etag = quotedEtag(file.etag);
  const size = fileSize(file.absPath);
  applyMediaHeaders(response, file, etag);
  if (ifNoneMatchHits(request.headers['if-none-match'], etag)) {
    sendNotModified(response);
    return;
  }
  if (ifRangeRejectsRange(request, etag)) {
    sendWhole(response, file, size);
    return;
  }
  const parsed = parseSingleByteRange(request.headers.range, size);
  if (isUnsatisfiable(parsed)) {
    sendUnsatisfiable(response, size);
    return;
  }
  if (parsed?.ok) {
    sendPartial(response, file, parsed.start, parsed.end, size);
    return;
  }
  sendWhole(response, file, size);
}

/** Stream one session image with ETag, 304, and byte ranges. False when the asset must not be sent. */
export function serveSessionImage(
  request: IncomingMessage,
  response: ServerResponse,
  stateDir: string,
  asset: (SessionImageAsset & { sha256?: string }) | undefined,
  sessionId: string
): boolean {
  const file = resolveSessionImagePath(stateDir, asset, sessionId);
  if (!file) return false;
  serveLocalByteRange(request, response, {
    absPath: file.absPath,
    mimeType: file.mimeType,
    etag: asset?.sha256 || '0'
  });
  return true;
}
