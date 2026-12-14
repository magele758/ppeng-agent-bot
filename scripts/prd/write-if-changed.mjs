import { randomBytes } from 'node:crypto';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Skip disk writes when the target already has identical UTF-8 content so
 * concurrent catalog builds never truncate tracked files mid-check. When
 * content differs or the file is absent, write via a unique sibling temp file
 * and replace atomically with renameSync.
 */
export function writeIfChanged(filePath, content) {
  try {
    if (readFileSync(filePath, 'utf8') === content) return false;
  } catch {
    // Missing or unreadable file; write below.
  }
  const tmp = join(dirname(filePath), `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    writeFileSync(tmp, content);
    renameSync(tmp, filePath);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* ignore cleanup error */ }
    throw error;
  }
  return true;
}
