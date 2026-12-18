import { extname } from 'node:path';
import { looksBinary } from './encoding-policy.js';
import type { AttachmentKind, ClassifiedAttachment, FetchedAttachment, RawAttachment } from './types.js';

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const TEXT_EXT = new Set(['.txt', '.md', '.csv', '.json', '.jsonl', '.ndjson', '.html', '.htm', '.xml', '.log', '.tsv', '.ts', '.mts', '.cts', '.tsx', '.js', '.jsx', '.mjs', '.py', '.go', '.rs', '.java', '.sh', '.yaml', '.yml', '.toml', '.css', '.sql', '.c', '.cpp', '.h']);
const TEXT_MIME = new Set([
  'application/json',
  'application/xml',
  'application/x-ndjson',
  'application/ndjson',
  'application/jsonl',
  'application/jsonlines'
]);
const WORKSPACE_EXT = new Set(['.xlsx', '.xlsm', '.xls', '.docx', '.doc', '.pptx', '.ppt', '.pdf']);
/** TypeScript source. Never treat these as MPEG-TS video. */
const SOURCE_TEXT_EXT = new Set(['.ts', '.mts', '.cts']);
const AUDIO_EXT = new Set(['.mp3', '.wav', '.m4a', '.ogg', '.flac', '.aac', '.aiff', '.aif', '.amr', '.3gp', '.opus']);
const VIDEO_EXT = new Set(['.mp4', '.mov', '.mkv', '.m4v', '.avi', '.mpeg', '.mpg']);

function normalizeMime(mimeType?: string): string {
  return mimeType?.toLowerCase().split(';')[0]?.trim() ?? '';
}

export function extOf(fileName: string): string {
  return extname(fileName || '').toLowerCase();
}

export function isImageFileName(fileName: string, mimeType?: string): boolean {
  const mime = normalizeMime(mimeType);
  if (mime.startsWith('image/')) return true;
  return IMAGE_EXT.has(extOf(fileName));
}

export function isTextFileName(fileName: string, mimeType?: string): boolean {
  const mime = normalizeMime(mimeType);
  if (mime.startsWith('text/')) return true;
  if (TEXT_MIME.has(mime)) return true;
  return TEXT_EXT.has(extOf(fileName));
}

export function isWorkspaceFileName(fileName: string, mimeType?: string): boolean {
  const mime = normalizeMime(mimeType);
  if (
    mime.includes('officedocument') ||
    mime === 'application/pdf' ||
    mime === 'application/vnd.ms-excel' ||
    mime === 'application/msword'
  ) {
    return true;
  }
  return WORKSPACE_EXT.has(extOf(fileName));
}

function isSourceTextExt(fileName: string): boolean {
  return SOURCE_TEXT_EXT.has(extOf(fileName));
}

/**
 * Audio by extension or `audio/*`.
 * `.webm` is audio only when the mime is `audio/*` (typically `audio/webm`).
 * `.ts` / `.mts` / `.cts` are never audio.
 */
export function isAudioFileName(fileName: string, mimeType?: string): boolean {
  if (isSourceTextExt(fileName)) return false;
  const ext = extOf(fileName);
  const mime = normalizeMime(mimeType);
  if (ext === '.webm') return mime.startsWith('audio/');
  if (mime.startsWith('audio/')) return true;
  return AUDIO_EXT.has(ext);
}

/**
 * Video by extension or `video/*`.
 * `.webm` defaults to video unless the mime is `audio/*`.
 * `.ts` / `.mts` / `.cts` stay source text, even if mime is `video/*` (MPEG-TS trap).
 */
export function isVideoFileName(fileName: string, mimeType?: string): boolean {
  if (isSourceTextExt(fileName)) return false;
  const ext = extOf(fileName);
  const mime = normalizeMime(mimeType);
  if (ext === '.webm') return !mime.startsWith('audio/');
  if (mime.startsWith('video/')) return true;
  return VIDEO_EXT.has(ext);
}

/** Expected kind from name/mime only — fetch uses this to decide what to download. */
export function preClassifyKind(raw: RawAttachment): AttachmentKind {
  const mime = raw.mimeType ?? (raw.spec.via !== 'none' ? raw.spec.mimeType : undefined);
  if (isSourceTextExt(raw.fileName)) return 'rawtext';
  if (isImageFileName(raw.fileName, mime)) return 'image';
  if (isAudioFileName(raw.fileName, mime)) return 'audio';
  if (isVideoFileName(raw.fileName, mime)) return 'video';
  if (isTextFileName(raw.fileName, mime)) return 'rawtext';
  if (isWorkspaceFileName(raw.fileName, mime)) return 'workspace';
  return 'unsupported';
}

export function classify(raw: RawAttachment, fetched: FetchedAttachment['fetched']): ClassifiedAttachment {
  const pre = preClassifyKind(raw);
  if (fetched.skip) {
    return { ...raw, fetched, kind: pre };
  }
  if (fetched.error) {
    return { ...raw, fetched, kind: 'unsupported', reason: fetched.error };
  }
  if (pre === 'rawtext' && fetched.buffer && looksBinary(fetched.buffer)) {
    return { ...raw, fetched, kind: 'unsupported', reason: '文件内容疑似二进制，无法按文本读取' };
  }
  return { ...raw, fetched, kind: pre };
}
