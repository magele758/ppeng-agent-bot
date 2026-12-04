/**
 * `@attachments/<attachmentId>/original...` and `@attachments/<attachmentId>/derived/...`
 * virtual read-only paths for files sent in the current session.
 */

import { realpathSync, existsSync } from 'node:fs';
import { basename, join, sep } from 'node:path';
import type { RunContext } from '../types.js';

export const ATTACHMENT_VIRTUAL_PREFIX = '@attachments';
export const ATTACHMENT_WRITE_REFUSAL = '@attachments/ paths are read-only.';

export interface AttachmentPathStore {
  listSentAttachments(sessionId: string): Array<{ id: string }>;
  getAttachment(id: string):
    | { id: string; sessionId: string; localRelPath?: string; imageAssetId?: string }
    | undefined;
}

export type AttachmentPathResult =
  | { ok: true; absPath: string; attachmentId: string; area: 'root' | 'original' | 'derived' }
  | { ok: false; error: string };

export function isAttachmentVirtualPath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    (path === ATTACHMENT_VIRTUAL_PREFIX || path.startsWith(`${ATTACHMENT_VIRTUAL_PREFIX}/`))
  );
}

function within(parent: string, child: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

function realOrUndefined(p: string): string | undefined {
  try {
    return realpathSync(p);
  } catch {
    return undefined;
  }
}

const refuse = (error: string): AttachmentPathResult => ({ ok: false, error });

/**
 * Resolve a virtual attachment path to a real file. The attachment must have been
 * sent in this session and the real path must stay inside its own directory.
 * Callers use the result for read-only tools only.
 */
export function resolveAttachmentVirtualPath(
  context: Pick<RunContext, 'session' | 'stateDir'>,
  store: AttachmentPathStore,
  path: string
): AttachmentPathResult {
  if (!isAttachmentVirtualPath(path)) return refuse('Not an @attachments path.');
  const segments = path.slice(ATTACHMENT_VIRTUAL_PREFIX.length).split('/').filter((s) => s.length > 0);
  if (segments.some((s) => s === '.' || s === '..' || s.includes('\\') || s.includes('\0'))) {
    return refuse('Invalid @attachments path.');
  }
  const [attachmentId, area, ...rest] = segments;
  if (!attachmentId) return refuse('Attachment id required: @attachments/<id>/original or @attachments/<id>/derived/...');

  const sessionId = context.session.id;
  if (!store.listSentAttachments(sessionId).some((entry) => entry.id === attachmentId)) {
    return refuse('Attachment unavailable in this conversation.');
  }
  const row = store.getAttachment(attachmentId);
  if (!row || row.sessionId !== sessionId) return refuse('Attachment unavailable in this conversation.');
  if (!context.stateDir) return refuse('Attachment storage unavailable.');

  const sessionsRoot = realOrUndefined(join(context.stateDir, 'attachments', sessionId));
  const base = realOrUndefined(join(context.stateDir, 'attachments', sessionId, attachmentId));
  if (!sessionsRoot || !base || !within(sessionsRoot, base) || base === sessionsRoot) {
    return refuse('Attachment files are not available on disk.');
  }

  if (!area) return { ok: true, absPath: base, attachmentId, area: 'root' };

  let target: string | undefined;
  let kind: 'original' | 'derived';
  if (area === 'derived') {
    kind = 'derived';
    target = realOrUndefined(join(base, 'derived', ...rest));
  } else if (rest.length === 0 && row.localRelPath && (area === 'original' || area === basename(row.localRelPath))) {
    kind = 'original';
    target = realOrUndefined(join(context.stateDir, row.localRelPath));
  } else if (rest.length === 0 && area.startsWith('original')) {
    kind = 'original';
    target = realOrUndefined(join(base, area));
  } else {
    return refuse('Unknown @attachments path. Use original or derived/...');
  }
  if (!target || !existsSync(target)) return refuse('Not found under @attachments.');
  if (!within(base, target)) return refuse('Path escapes the attachment directory.');
  return { ok: true, absPath: target, attachmentId, area: kind };
}

/** Split `@attachments/<id>/derived/**\/*.json` into the concrete directory prefix and the glob remainder. */
export function splitVirtualGlob(pattern: string): { dir: string; pattern: string } {
  const wild = pattern.search(/[*?[{]/);
  if (wild < 0) return { dir: pattern, pattern: '' };
  const cut = pattern.lastIndexOf('/', wild);
  return cut < 0 ? { dir: pattern, pattern: '' } : { dir: pattern.slice(0, cut), pattern: pattern.slice(cut + 1) };
}
