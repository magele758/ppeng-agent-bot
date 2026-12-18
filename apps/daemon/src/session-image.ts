import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export interface SessionImageAsset {
  sessionId: string;
  localRelPath: string;
  mimeType: string;
}

export interface SessionImageFile {
  absPath: string;
  mimeType: string;
}

function pathEscapes(root: string, absPath: string): boolean {
  const rel = relative(root, absPath);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return true;
  return false;
}

function realImageInside(root: string, absPath: string): boolean {
  try {
    return !pathEscapes(realpathSync(root), realpathSync(absPath));
  } catch {
    return false;
  }
}

function imageMime(mimeType: string): string {
  return mimeType.toLowerCase().split(';')[0]?.trim() ?? '';
}

function normalizedRel(localRelPath: string): string {
  return localRelPath.replace(/\\/g, '/').replace(/^\/+/, '');
}

function blankOrParent(relPath: string): boolean {
  if (!relPath) return true;
  return relPath.split('/').includes('..');
}

/** File to serve for a session-owned image, or undefined when it must not be sent. */
export function resolveSessionImagePath(
  stateDir: string,
  asset: SessionImageAsset | undefined,
  sessionId: string
): SessionImageFile | undefined {
  if (!asset || asset.sessionId !== sessionId) return undefined;
  const mimeType = imageMime(asset.mimeType);
  if (!ALLOWED_IMAGE_MIMES.has(mimeType)) return undefined;
  const relPath = normalizedRel(asset.localRelPath);
  if (blankOrParent(relPath)) return undefined;
  const root = resolve(stateDir);
  const absPath = resolve(root, relPath);
  if (pathEscapes(root, absPath)) return undefined;
  if (!existsSync(absPath) || !realImageInside(root, absPath)) return undefined;
  return { absPath, mimeType };
}
