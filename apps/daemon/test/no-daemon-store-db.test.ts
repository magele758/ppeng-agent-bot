import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const srcRoot = join(repoRoot, 'apps/daemon/src');
const storeDb = /\bstore\.db\b/;
const nodeSqlite = /['"]node:sqlite['"]/;

function walkTs(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) files.push(...walkTs(path));
    else if (entry.endsWith('.ts')) files.push(path);
  }
  return files;
}

test('daemon src has no raw store.db or node:sqlite', () => {
  const hits: string[] = [];
  for (const file of walkTs(srcRoot)) {
    const lines = readFileSync(file, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (storeDb.test(lines[i]) || nodeSqlite.test(lines[i])) {
        hits.push(`${relative(repoRoot, file)}:${i + 1}`);
      }
    }
  }
  assert.equal(hits.length, 0, hits.join('\n'));
});
