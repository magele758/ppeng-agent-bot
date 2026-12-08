import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MISSING_AFTER = 'createTempDir requires t.after to be a function; refusing to create a temp directory that would not be cleaned up';

function normalizedPrefix(prefix = 'ppeng-test-') {
  const value = prefix == null || prefix === '' ? 'ppeng-test-' : String(prefix);
  return value.endsWith('-') ? value : `${value}-`;
}

function requireAfter(t) {
  if (typeof t?.after !== 'function') throw new TypeError(MISSING_AFTER);
}

export function createTempDir(t, prefix = 'ppeng-test-') {
  requireAfter(t);
  const dir = mkdtempSync(join(tmpdir(), normalizedPrefix(prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function createTempDirs(t, ...prefixes) {
  requireAfter(t);
  return prefixes.map((prefix) => createTempDir(t, prefix));
}
