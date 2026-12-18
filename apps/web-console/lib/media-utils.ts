export const MEDIA_FILE_ACCEPT = 'image/*,audio/*,video/*,.png,.jpg,.jpeg,.gif,.webp,.heic,.mp3,.wav,.m4a,.aac,.ogg,.flac,.mp4,.mov,.mkv,.webm,.avi';

export type FileMediaKind = 'image' | 'audio' | 'video' | 'other';

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'heic', 'heif', 'avif']);
const AUDIO_EXT = new Set(['mp3', 'wav', 'm4a', 'aac', 'ogg', 'oga', 'flac', 'opus', 'mpga']);
const VIDEO_EXT = new Set(['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v', 'mpeg', 'mpg', 'wmv', 'ogv']);
const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const;

export interface MediaFileLike {
  type?: string;
  name?: string;
}

function fileMime(file: MediaFileLike): string {
  return (file.type ?? '').trim().toLowerCase();
}

function fileLabel(file: MediaFileLike): string {
  return file.name ?? '';
}

function kindFromMime(mime: string): FileMediaKind | '' {
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('video/')) return 'video';
  return '';
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot < 0 || dot === name.length - 1) return '';
  return name.slice(dot + 1).toLowerCase();
}

function kindFromExt(name: string): FileMediaKind {
  const ext = extensionOf(name);
  if (IMAGE_EXT.has(ext)) return 'image';
  if (AUDIO_EXT.has(ext)) return 'audio';
  if (VIDEO_EXT.has(ext)) return 'video';
  return 'other';
}

export function classifyFileMediaKind(file: MediaFileLike): FileMediaKind {
  const mimeKind = kindFromMime(fileMime(file));
  if (mimeKind) return mimeKind;
  return kindFromExt(fileLabel(file));
}

export function isAcceptedMediaFile(file: MediaFileLike): boolean {
  return classifyFileMediaKind(file) !== 'other';
}

function wholeSeconds(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.floor(ms / 1000);
}

function pad2(value: number): string {
  const text = String(value);
  if (text.length >= 2) return text;
  return `0${text}`;
}

export function formatDurationMs(ms: number): string {
  const totalSeconds = wholeSeconds(ms);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${pad2(seconds)}`;
}

function finiteBytes(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  return bytes;
}

function byteUnit(bytes: number): number {
  if (bytes < 1024) return 0;
  if (bytes < 1024 ** 2) return 1;
  if (bytes < 1024 ** 3) return 2;
  if (bytes < 1024 ** 4) return 3;
  return 4;
}

function trimDecimal(text: string): string {
  if (text.endsWith('.0')) return text.slice(0, -2);
  return text;
}

function trimScaled(value: number, unit: number): string {
  if (unit === 0) return String(Math.round(value));
  return trimDecimal(value.toFixed(1));
}

export function formatMediaBytes(bytes: number): string {
  const safe = finiteBytes(bytes);
  const unit = byteUnit(safe);
  const scaled = safe / 1024 ** unit;
  return `${trimScaled(scaled, unit)} ${BYTE_UNITS[unit]}`;
}

export function buildAttachmentMediaUrl(sessionId: string, assetId: string, variant?: string): string {
  const base = `/api/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(assetId)}`;
  if (!variant) return base;
  return `${base}?variant=${encodeURIComponent(variant)}`;
}
