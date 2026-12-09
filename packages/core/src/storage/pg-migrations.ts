/**
 * PostgreSQL schema migration runner contract.
 * Implemented in full by Stage 1 (`pg-migrator` shard).
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';

export const DEFAULT_PG_MIGRATIONS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  'migrations',
  'pg'
);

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

export async function applyPgMigrations(
  _pool: Pool,
  _options?: PgApplyMigrationsOptions
): Promise<PgApplyMigrationsResult> {
  throw new Error('applyPgMigrations not implemented yet');
}

export async function getPgSchemaVersion(_pool: Pool): Promise<number> {
  throw new Error('getPgSchemaVersion not implemented yet');
}

export async function listAppliedPgMigrations(_pool: Pool): Promise<PgMigrationRecord[]> {
  throw new Error('listAppliedPgMigrations not implemented yet');
}

export async function verifyPgCapabilities(_pool: Pool): Promise<PgCapabilityReport> {
  throw new Error('verifyPgCapabilities not implemented yet');
}
