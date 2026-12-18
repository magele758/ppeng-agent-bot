import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { joinAbsolutePrefix, splitAbsolutePath } from './resolve.js';

const HOME_SENSITIVE = ['.ssh', '.aws', '.gnupg', '.kube', '.docker'];
const ABS_PREFIXES = ['/etc', '/sys', '/proc', '/dev', '/root'];

function canonicalExisting(absPath: string): string {
  const abs = resolve(absPath);
  try {
    return existsSync(abs) ? realpathSync(abs) : abs;
  } catch {
    return abs;
  }
}

export function blockedPrefixes(home = homedir()): string[] {
  const root = canonicalExisting(home);
  const prefixes = [
    ...HOME_SENSITIVE.map((dir) => resolve(root, dir)),
    ...HOME_SENSITIVE.map((dir) => canonicalExisting(join(root, dir))),
    ...ABS_PREFIXES.map((p) => resolve(p)),
    ...ABS_PREFIXES.map((p) => canonicalExisting(p))
  ];
  // macOS often realpath /etc → /private/etc
  if (process.platform === 'darwin') {
    prefixes.push(resolve('/private/etc'));
  }
  return [...new Set(prefixes)];
}

const MAX_BLOCK_LINK_DEPTH = 32;

function pathHitsPrefix(candidate: string, prefixes: string[]): boolean {
  for (const prefix of prefixes) {
    if (candidate === prefix || candidate.startsWith(prefix + sep)) return true;
  }
  return false;
}

function matchesBlockedPrefix(candidate: string, prefixes: string[]): boolean {
  if (pathHitsPrefix(resolve(candidate), prefixes)) return true;
  return pathHitsPrefix(canonicalExisting(candidate), prefixes);
}

/** Real path of an existing file, or of a symlink target (including a dangling one). */
function symlinkBlockedCandidates(absPath: string, seen = new Set<string>(), depth = 0): string[] {
  if (depth > MAX_BLOCK_LINK_DEPTH) return [];
  const abs = resolve(absPath);
  if (seen.has(abs)) return [];
  seen.add(abs);
  const found: string[] = [];
  try {
    if (existsSync(abs)) found.push(realpathSync(abs));
  } catch {
    /* dangling or unreachable */
  }
  const parts = splitAbsolutePath(abs);
  if (!parts) return found;
  for (let i = 0; i < parts.segments.length; i += 1) {
    const acc = joinAbsolutePrefix(parts, i + 1);
    let linked = false;
    try {
      linked = lstatSync(acc).isSymbolicLink();
    } catch {
      break;
    }
    if (!linked) continue;
    let raw: string;
    try {
      raw = readlinkSync(acc);
    } catch {
      break;
    }
    const target = isAbsolute(raw) ? resolve(raw) : resolve(dirname(acc), raw);
    const rest = parts.segments.slice(i + 1);
    const combined = rest.length > 0 ? join(target, ...rest) : target;
    found.push(resolve(combined));
    try {
      if (existsSync(combined)) found.push(realpathSync(combined));
    } catch {
      /* dangling target */
    }
    found.push(...symlinkBlockedCandidates(combined, seen, depth + 1));
    break;
  }
  return found;
}

export function isBlockedPath(absPath: string, home = homedir()): boolean {
  const prefixes = blockedPrefixes(home);
  if (matchesBlockedPrefix(absPath, prefixes)) return true;
  for (const candidate of symlinkBlockedCandidates(absPath)) {
    if (matchesBlockedPrefix(candidate, prefixes)) return true;
  }
  return false;
}
