import { glob, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { isBlockedPath } from '../workspace/blocked.js';
import { resolvePathAgainstRoots } from '../workspace/resolve.js';
import { pathHasSensitiveSecretName } from '../workspace/sensitive-read.js';
import { posixRelPathCrossesVaultMetadataDir } from './markdown-vault-noise.js';

/** 与 evolution 本地扫描对齐：跳过 Obsidian / VCS / 依赖目录，避免知识库式仓库里无意义暴扫 */
const GLOB_SKIP_PATH_SEGMENTS = new Set(['.git', '.obsidian', 'node_modules', '.trash']);

export interface GlobFilesOptions {
  cwd: string;
  pattern: string;
  maxResults?: number;
  isPathAllowed?: (absPath: string) => boolean;
}

/** 任一路径段命中 {@link GLOB_SKIP_PATH_SEGMENTS} 则排除（用于 `glob` 的 `exclude` 与单测） */
export function shouldExcludeGlobRelPath(rel: string): boolean {
  const normalized = rel.replace(/\\/g, '/');
  for (const seg of normalized.split('/')) {
    if (seg === '' || seg === '.' || seg === '..') continue;
    if (GLOB_SKIP_PATH_SEGMENTS.has(seg)) return true;
  }
  return false;
}

/**
 * Workspace-relative glob using Node built-in `glob` (Node 22+).
 */
function globMatchAllowed(options: GlobFilesOptions, full: string, normalized: string): boolean {
  if (options.isPathAllowed && !options.isPathAllowed(full)) return false;
  if (posixRelPathCrossesVaultMetadataDir(normalized)) return false;
  return true;
}

function relativePathEscapes(rel: string): boolean {
  return rel === '..' || rel.startsWith('../') || rel.includes('/../');
}

/** Drop blocked paths, secret filenames, and symlink results that resolve outside cwd. */
function globHitRejected(cwd: string, full: string, rel: string): boolean {
  if (relativePathEscapes(rel)) return true;
  if (pathHasSensitiveSecretName(rel) || pathHasSensitiveSecretName(full)) return true;
  let resolved = full;
  try {
    resolved = resolvePathAgainstRoots([{ alias: 'root', path: cwd, primary: true }], full);
  } catch {
    return true;
  }
  if (pathHasSensitiveSecretName(resolved) || isBlockedPath(full) || isBlockedPath(resolved)) return true;
  return false;
}

export async function globWorkspaceFiles(options: GlobFilesOptions): Promise<{ ok: boolean; content: string }> {
  const max = typeof options.maxResults === 'number' && options.maxResults > 0 ? options.maxResults : 200;
  const matches: string[] = [];
  try {
    const iter = glob(options.pattern, {
      cwd: options.cwd,
      exclude: (name) => shouldExcludeGlobRelPath(String(name))
    });
    for await (const entry of iter) {
      const rel = String(entry).replace(/\\/g, '/');
      const full = join(options.cwd, rel);
      const normalized = relative(options.cwd, full).replace(/\\/g, '/') || rel;
      if (!globMatchAllowed(options, full, normalized)) continue;
      if (globHitRejected(options.cwd, full, normalized)) continue;
      try {
        const st = await stat(full);
        if (!st.isFile()) {
          continue;
        }
      } catch {
        continue;
      }
      matches.push(normalized);
      if (matches.length >= max) {
        matches.push(`... (truncated at ${max} paths)`);
        break;
      }
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, content: `glob error: ${msg}` };
  }
  if (matches.length === 0) {
    return { ok: true, content: '(no matches)' };
  }
  return { ok: true, content: matches.join('\n') };
}
