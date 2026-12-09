/**
 * PostgreSQL schema migration runner.
 * SQL files live in `migrations/pg` next to this module in src, and next to
 * the compiled file's src tree when loaded from dist.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool, PoolClient } from 'pg';

const MIGRATION_FILE_RE = /^(\d+)_(.+)\.sql$/;
const DEFAULT_PG_ADVISORY_LOCK_KEY = 84291731;
const REQUIRED_EXTENSIONS = ['vector', 'pg_trgm', 'pg_stat_statements'] as const;
const BROKEN_CONNECTION_CODES = new Set([
  '57P01',
  '57P02',
  '57P03',
  '08003',
  '08006',
  '08001',
  'ECONNRESET',
  'EPIPE',
  'CONNECTION_CLOSED'
]);

export interface PgMigrationRecord {
  version: number;
  name: string;
  checksum: string;
  appliedAt: string;
}

export interface PgApplyMigrationsOptions {
  migrationsDir?: string;
  verifyCapabilities?: boolean;
  lockKey?: number;
}

export interface PgApplyMigrationsResult {
  applied: PgMigrationRecord[];
  alreadyApplied: number;
  currentVersion: number;
}

export interface PgCapabilityReport {
  pgVersion: string;
  extensions: Record<string, string | null>;
  cjkTrigramCount: number;
  ok: boolean;
  missing: string[];
}

interface PgMigrationFile {
  version: number;
  name: string;
  sql: string;
  checksum: string;
}

function resolveDefaultMigrationsDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const adjacent = join(here, 'migrations', 'pg');
  if (existsSync(adjacent)) return adjacent;
  return join(here, '..', '..', 'src', 'storage', 'migrations', 'pg');
}

export const DEFAULT_PG_MIGRATIONS_DIR = resolveDefaultMigrationsDir();

function sha256(sql: string): string {
  return createHash('sha256').update(sql).digest('hex');
}

function pgErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object' || !('code' in err)) return undefined;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function isUndefinedTable(err: unknown): boolean {
  return pgErrorCode(err) === '42P01';
}

function isBrokenConnection(err: unknown): boolean {
  const code = pgErrorCode(err);
  if (code && BROKEN_CONNECTION_CODES.has(code)) return true;
  const message = err instanceof Error ? err.message : String(err ?? '');
  return /connection terminated|connection ended|connection closed|client has encountered a connection error|not queryable/i.test(
    message
  );
}

function timestampText(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value.length > 0) return value;
  return new Date().toISOString();
}

function mapAppliedRow(row: {
  version?: unknown;
  name?: unknown;
  checksum?: unknown;
  applied_at?: unknown;
}): PgMigrationRecord {
  return {
    version: Number(row.version),
    name: String(row.name ?? ''),
    checksum: String(row.checksum ?? ''),
    appliedAt: timestampText(row.applied_at)
  };
}

function discoverPgMigrations(dir: string): PgMigrationFile[] {
  if (!existsSync(dir)) {
    throw new Error(`pg migrations directory not found: ${dir}`);
  }
  const found: PgMigrationFile[] = [];
  for (const file of readdirSync(dir)) {
    const match = MIGRATION_FILE_RE.exec(file);
    if (!match) continue;
    const sql = readFileSync(join(dir, file), 'utf8');
    found.push({
      version: Number(match[1]),
      name: match[2] ?? '',
      sql,
      checksum: sha256(sql)
    });
  }
  found.sort((a, b) => a.version - b.version || a.name.localeCompare(b.name));
  const seen = new Set<number>();
  for (const file of found) {
    if (seen.has(file.version)) {
      throw new Error(`duplicate pg migration version ${file.version}`);
    }
    seen.add(file.version);
  }
  return found;
}

async function ensureMigrationsTable(client: PoolClient): Promise<void> {
  await client.query(
    'CREATE TABLE IF NOT EXISTS pg_schema_migrations (version INT PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())'
  );
}

async function readApplied(client: PoolClient): Promise<PgMigrationRecord[]> {
  const result = await client.query(
    'SELECT version, name, checksum, applied_at FROM pg_schema_migrations ORDER BY version ASC'
  );
  return result.rows.map((row) => mapAppliedRow(row));
}

function assertChecksums(files: PgMigrationFile[], existing: PgMigrationRecord[]): void {
  const byVersion = new Map(existing.map((row) => [row.version, row]));
  for (const file of files) {
    const row = byVersion.get(file.version);
    if (row && row.checksum !== file.checksum) {
      throw new Error(
        `checksum mismatch for pg migration ${file.version} (${file.name}): database ${row.checksum} != disk ${file.checksum}`
      );
    }
  }
}

function maxVersion(rows: Array<{ version: number }>): number {
  let max = -1;
  for (const row of rows) {
    if (row.version > max) max = row.version;
  }
  return max;
}

function wrapMigrationFailure(file: PgMigrationFile, cause: unknown): Error {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new Error(`pg migration ${file.version} (${file.name}) failed: ${detail}`, {
    cause: cause instanceof Error ? cause : undefined
  });
}

async function rollbackMigration(client: PoolClient): Promise<void> {
  try {
    await client.query('ROLLBACK');
  } catch {
    // The original migration error is the one callers need.
  }
}

async function applyOne(client: PoolClient, file: PgMigrationFile): Promise<PgMigrationRecord> {
  try {
    await client.query('BEGIN');
    await client.query(file.sql);
    const inserted = await client.query(
      'INSERT INTO pg_schema_migrations (version, name, checksum) VALUES ($1, $2, $3) RETURNING applied_at',
      [file.version, file.name, file.checksum]
    );
    await client.query('COMMIT');
    return {
      version: file.version,
      name: file.name,
      checksum: file.checksum,
      appliedAt: timestampText(inserted.rows[0]?.applied_at)
    };
  } catch (err) {
    await rollbackMigration(client);
    throw wrapMigrationFailure(file, err);
  }
}

async function migrationZeroRecorded(pool: Pool): Promise<boolean> {
  try {
    const result = await pool.query('SELECT version FROM pg_schema_migrations');
    return result.rows.some((row) => Number((row as { version?: unknown }).version) === 0);
  } catch (err) {
    if (isUndefinedTable(err)) return false;
    throw err;
  }
}

async function assertPgCapabilities(pool: Pool): Promise<void> {
  const report = await verifyPgCapabilities(pool);
  if (!report.ok) {
    throw new Error(`PostgreSQL capability check failed (missing: ${report.missing.join(', ')})`);
  }
}

async function releaseMigrationClient(client: PoolClient, locked: boolean, lockKey: number): Promise<void> {
  try {
    if (!locked) return;
    try {
      await client.query('SELECT pg_advisory_unlock($1)', [lockKey]);
    } catch (err) {
      if (!isBrokenConnection(err)) throw err;
    }
  } finally {
    client.release();
  }
}

export async function applyPgMigrations(
  pool: Pool,
  options?: PgApplyMigrationsOptions
): Promise<PgApplyMigrationsResult> {
  // Migration 000 creates the extensions. An empty catalog before that point is a
  // fresh database, not a failed gate. Gate first only after 000 is already recorded.
  const gateBeforeLock = options?.verifyCapabilities === true && (await migrationZeroRecorded(pool));
  if (gateBeforeLock) await assertPgCapabilities(pool);

  const dir = options?.migrationsDir ?? DEFAULT_PG_MIGRATIONS_DIR;
  const files = discoverPgMigrations(dir);
  const lockKey = options?.lockKey ?? DEFAULT_PG_ADVISORY_LOCK_KEY;
  const client = await pool.connect();
  let locked = false;
  let result: PgApplyMigrationsResult;
  try {
    await client.query('SELECT pg_advisory_lock($1)', [lockKey]);
    locked = true;
    await ensureMigrationsTable(client);
    const existing = await readApplied(client);
    assertChecksums(files, existing);
    const have = new Set(existing.map((row) => row.version));
    const applied: PgMigrationRecord[] = [];
    for (const file of files) {
      if (have.has(file.version)) continue;
      applied.push(await applyOne(client, file));
    }
    const alreadyApplied = files.filter((file) => have.has(file.version)).length;
    result = {
      applied,
      alreadyApplied,
      currentVersion: maxVersion([...existing, ...applied])
    };
  } finally {
    await releaseMigrationClient(client, locked, lockKey);
  }
  if (options?.verifyCapabilities === true && !gateBeforeLock) await assertPgCapabilities(pool);
  return result;
}

export async function getPgSchemaVersion(pool: Pool): Promise<number> {
  try {
    const result = await pool.query('SELECT MAX(version) AS version FROM pg_schema_migrations');
    const value = result.rows[0]?.version;
    if (value === null || value === undefined) return -1;
    const version = Number(value);
    return Number.isFinite(version) ? version : -1;
  } catch (err) {
    if (isUndefinedTable(err)) return -1;
    throw err;
  }
}

export async function listAppliedPgMigrations(pool: Pool): Promise<PgMigrationRecord[]> {
  try {
    const result = await pool.query(
      'SELECT version, name, checksum, applied_at FROM pg_schema_migrations ORDER BY version ASC'
    );
    return result.rows.map((row) => mapAppliedRow(row));
  } catch (err) {
    if (isUndefinedTable(err)) return [];
    throw err;
  }
}

export async function verifyPgCapabilities(pool: Pool): Promise<PgCapabilityReport> {
  const versionResult = await pool.query('SELECT version() AS version');
  const pgVersion = String(versionResult.rows[0]?.version ?? '');
  const extResult = await pool.query(
    "SELECT extname, extversion FROM pg_extension WHERE extname IN ('vector', 'pg_trgm', 'pg_stat_statements')"
  );
  const extensions: Record<string, string | null> = {
    vector: null,
    pg_trgm: null,
    pg_stat_statements: null
  };
  for (const row of extResult.rows) {
    const name = String(row.extname ?? '');
    if (!Object.prototype.hasOwnProperty.call(extensions, name)) continue;
    extensions[name] = row.extversion == null ? null : String(row.extversion);
  }

  let cjkTrigramCount = 0;
  if (extensions.pg_trgm) {
    const trgm = await pool.query("SELECT coalesce(array_length(show_trgm('数据库测试'), 1), 0) AS cnt");
    const count = Number(trgm.rows[0]?.cnt ?? 0);
    cjkTrigramCount = Number.isFinite(count) ? count : 0;
  }

  const missing: string[] = [];
  for (const name of REQUIRED_EXTENSIONS) {
    if (!extensions[name]) missing.push(name);
  }
  if (!(cjkTrigramCount > 0)) missing.push('cjk_trigram');
  return {
    pgVersion,
    extensions,
    cjkTrigramCount,
    ok: missing.length === 0,
    missing
  };
}
