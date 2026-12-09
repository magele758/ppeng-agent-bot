// Live PostgreSQL 18 contract lane. Without a DSN this exits 0 so local and
// unit runs stay green; CI passes --required and fails closed.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const contractRoot = path.join(root, 'packages/core/test/pg-contract');

function discover(dir) {
  const found = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error && error.code === 'ENOENT') return found;
    throw error;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...discover(full));
    else if (entry.isFile() && entry.name.endsWith('.test.js')) found.push(full);
  }
  return found;
}

const required = process.argv.includes('--required');
const dsn = (process.env.PG_CONTRACT_TEST_URL || process.env.DATABASE_URL || '').trim();
if (!dsn) {
  if (required) {
    console.error('[pg-contract] error: PG_CONTRACT_TEST_URL / DATABASE_URL is required');
    process.exit(1);
  }
  console.log('[pg-contract] skipped: PG_CONTRACT_TEST_URL / DATABASE_URL not set');
  process.exit(0);
}

const files = discover(contractRoot)
  .map((file) => path.relative(root, file))
  .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
if (files.length === 0) {
  console.error('[pg-contract] error: no packages/core/test/pg-contract/**/*.test.js files found');
  process.exit(1);
}

console.log(`[pg-contract] running ${files.length} file(s)`);
const result = spawnSync(
  process.execPath,
  ['--experimental-strip-types', '--test', '--test-concurrency=1', ...files],
  {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, PG_CONTRACT_TEST_URL: dsn },
  }
);
if (result.error) {
  console.error(`[pg-contract] error: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
