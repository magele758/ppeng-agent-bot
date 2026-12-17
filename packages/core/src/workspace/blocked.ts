import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

const HOME_SENSITIVE = ['.ssh', '.aws', '.gnupg', '.kube', '.docker'];
const ABS_PREFIXES = ['/etc', '/sys', '/proc', '/dev', '/root'];

export function blockedPrefixes(home = homedir()): string[] {
  const prefixes = [
    ...HOME_SENSITIVE.map((dir) => resolve(home, dir)),
    ...ABS_PREFIXES.map((p) => resolve(p))
  ];
  // macOS often realpath /etc → /private/etc
  if (process.platform === 'darwin') {
    prefixes.push(resolve('/private/etc'));
  }
  return [...new Set(prefixes)];
}

const MAX_BLOCK_LINK_DEPTH = 32;

function matchesBlockedPrefix(candidate: string, prefixes: string[]): boolean {
  const real = resolve(candidate);
  for (const prefix of prefixes) {
    if (real === prefix || real.startsWith(prefix + sep)) return true;
  }
  return false;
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
  if (!abs.startsWith(sep)) return found;
  const segments = abs.split(sep);
  let acc: string = sep;
  for (let i = 1; i < segments.length; i += 1) {
    const name = segments[i];
    if (!name) continue;
    acc = join(acc, name);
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
    const rest = segments.slice(i + 1).filter((part) => part.length > 0);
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
