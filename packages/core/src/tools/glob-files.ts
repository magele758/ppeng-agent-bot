import { glob, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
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
