/**
 * `@attachments/<attachmentId>/original...` and `@attachments/<attachmentId>/derived/...`
 * virtual read-only paths for files sent in the current session.
 */

import { realpathSync, existsSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import type { RunContext } from '../types.js';
import {
  decideForkSiblingFileRead,
  relativeTo,
  type ForkSiblingFileFacts
} from '../bots/fork-sibling-isolation.js';

export const ATTACHMENT_VIRTUAL_PREFIX = '@attachments';
export const ATTACHMENT_WRITE_REFUSAL = '@attachments/ paths are read-only.';
export const ATTACHMENT_CROSS_SESSION_REFUSAL = 'Attachment unavailable in this conversation.';
const MAX_ATTACHMENT_READ_BYTES = 128 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;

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

function canonicalizePath(target: string): string {
  const direct = realOrUndefined(target);
  if (direct) return direct;
  const parent = realOrUndefined(dirname(target));
  return parent ? join(parent, basename(target)) : resolve(target);
}

/**
 * Guard physical paths under `<stateDir>/attachments` and `<stateDir>/images` when `stateDir`
 * lives inside the workspace root: writes are always refused, and reads are restricted to
 * `<stateDir>/attachments/<session.id>/...`.
 */
export function physicalStateRefusal(
  context: Pick<RunContext, 'session' | 'stateDir'>,
  absPath: string,
  mode: 'read' | 'write'
): string | undefined {
  if (!context.stateDir) return undefined;
  const stateRoot = canonicalizePath(context.stateDir);
  const target = canonicalizePath(absPath);
  const attachmentsRoot = join(stateRoot, 'attachments');
  const imagesRoot = join(stateRoot, 'images');
  if (!within(attachmentsRoot, target) && !within(imagesRoot, target)) return undefined;
  if (mode === 'write') return ATTACHMENT_WRITE_REFUSAL;
  if (within(imagesRoot, target)) return ATTACHMENT_CROSS_SESSION_REFUSAL;
  const ownRoot = join(attachmentsRoot, context.session.id);
  return within(ownRoot, target) && target !== attachmentsRoot ? undefined : ATTACHMENT_CROSS_SESSION_REFUSAL;
}

function underImageTree(facts: ForkSiblingFileFacts, absPath: string): boolean {
  const rel = relativeTo(facts.stateDir, absPath) ?? relativeTo(facts.workspaceRoot, absPath);
  return Boolean(rel?.startsWith('images/'));
}

/** Sub-agents may read an own or shared file, or a parent attachment that is not an image tree. */
function forkOverridesPhysicalRead(facts: ForkSiblingFileFacts, absPath: string): boolean {
  const decision = decideForkSiblingFileRead(facts, absPath);
  if (!decision.allow) return false;
  if (decision.kind === 'own' || decision.kind === 'shared') return true;
  if (decision.kind !== 'parent-attachment') return false;
  return !underImageTree(facts, absPath);
}

/**
 * Same physical guard as `physicalStateRefusal`, but a fork inheritance decision of
 * `parent-attachment`, `own`, or `shared` may override a *read* refusal.
 * Writes stay refused. `not-subtask` must not override, or a parent chat could
 * read another session's attachments.
 */
export function physicalStateRefusalForReader(
  context: Pick<RunContext, 'session' | 'stateDir'>,
  absPath: string,
  mode: 'read' | 'write',
  facts?: ForkSiblingFileFacts
): string | undefined {
  const refusal = physicalStateRefusal(context, absPath, mode);
  if (!refusal || mode === 'write' || !facts) return refusal;
  return forkOverridesPhysicalRead(facts, absPath) ? undefined : refusal;
}

export function isAttachmentStorageFile(
  context: Pick<RunContext, 'stateDir'>,
  absPath: string
): boolean {
  if (!context.stateDir) return false;
  const attachmentsRoot = join(canonicalizePath(context.stateDir), 'attachments');
  return within(attachmentsRoot, canonicalizePath(absPath));
}

export function filterAttachmentGrepOutput(
  context: Pick<RunContext, 'session' | 'stateDir'>,
  content: string,
  cwd: string,
  facts?: ForkSiblingFileFacts
): string {
  if (!context.stateDir || !content) return content;
  return content
    .split('\n')
    .filter((line) => !isBlockedGrepLine(context, line, cwd, facts))
    .join('\n');
}

function isBlockedGrepLine(
  context: Pick<RunContext, 'session' | 'stateDir'>,
  line: string,
  cwd: string,
  facts?: ForkSiblingFileFacts
): boolean {
  const sepIdx = line.search(/[:-]\d+[:-]/);
  if (sepIdx <= 0) return false;
  const candidate = resolve(cwd, line.slice(0, sepIdx));
  return Boolean(physicalStateRefusalForReader(context, candidate, 'read', facts));
}

/**
 * Bounded 128 KiB chunked reader for `@attachments/...` and `<stateDir>/attachments/...`
 * so single-line multi-hundred-MB files never buffer unbounded lines in memory.
 */
export async function readBoundedAttachmentLines(
  absPath: string,
  offsetLine: number,
  limit: number
): Promise<{ lines: string[]; truncated: boolean }> {
  const fh = await open(absPath, 'r');
  try {
    return await scanBoundedLines(fh, offsetLine, Math.max(1, limit));
  } finally {
    await fh.close();
  }
}

function trimUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let end = Math.min(text.length, maxBytes);
  while (end > 0 && Buffer.byteLength(text.slice(0, end), 'utf8') > maxBytes) {
    end = Math.floor(end * 0.9);
  }
  return text.slice(0, end);
}

async function scanBoundedLines(
  fh: Awaited<ReturnType<typeof open>>,
  offsetLine: number,
  limit: number
): Promise<{ lines: string[]; truncated: boolean }> {
  const decoder = new TextDecoder('utf-8');
  const buf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  const collected: string[] = [];
  let carry = '';
  let lineIndex = 0;
  let keptBytes = 0;
  let pos = 0;
  while (keptBytes < MAX_ATTACHMENT_READ_BYTES && collected.length < limit) {
    const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
    if (bytesRead === 0) break;
    pos += bytesRead;
    carry += decoder.decode(buf.subarray(0, bytesRead), { stream: true });
    ({ carry, lineIndex, keptBytes } = drainCompleteLines(carry, lineIndex, offsetLine, limit, keptBytes, collected));
    if (Buffer.byteLength(carry, 'utf8') > MAX_ATTACHMENT_READ_BYTES) {
      if (lineIndex < offsetLine) {
        carry = '';
        continue;
      }
      return flushOversizedLine(carry, collected, keptBytes);
    }
  }
  const rest = carry + decoder.decode();
  const room = MAX_ATTACHMENT_READ_BYTES - keptBytes;
  if (rest && collected.length < limit && lineIndex >= offsetLine && room > 0) {
    collected.push(trimUtf8Bytes(rest, room));
  }
  const { size } = await fh.stat();
  return { lines: collected, truncated: pos < size || Buffer.byteLength(rest, 'utf8') > room };
}

function drainCompleteLines(
  carry: string,
  lineIndex: number,
  offsetLine: number,
  limit: number,
  keptBytes: number,
  collected: string[]
): { carry: string; lineIndex: number; keptBytes: number } {
  let idx = carry.indexOf('\n');
  while (idx >= 0 && collected.length < limit && keptBytes < MAX_ATTACHMENT_READ_BYTES) {
    const raw = carry.slice(0, idx).replace(/\r$/, '');
    carry = carry.slice(idx + 1);
    if (lineIndex >= offsetLine) {
      const clipped = trimUtf8Bytes(raw, MAX_ATTACHMENT_READ_BYTES - keptBytes);
      collected.push(clipped);
      keptBytes += Buffer.byteLength(clipped, 'utf8') + 1;
    }
    lineIndex++;
    idx = carry.indexOf('\n');
  }
  return { carry, lineIndex, keptBytes };
}

function flushOversizedLine(
  carry: string,
  collected: string[],
  keptBytes: number
): { lines: string[]; truncated: boolean } {
  if (collected.length === 0) {
    collected.push(trimUtf8Bytes(carry, MAX_ATTACHMENT_READ_BYTES - keptBytes));
  }
  return { lines: collected, truncated: true };
}
