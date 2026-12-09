import type { Pool, PoolConfig } from 'pg';
import { createLogger } from '../../logger.js';

export type PgPoolHolder = {
  pool: Pool;
  /** Idempotent shutdown for tests / graceful exit. */
  end(): Promise<void>;
};

const DEFAULT_PG_POOL_MAX = 16;
const DEFAULT_PG_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_PG_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_PG_APPLICATION_NAME = 'ppeng-agent-core';

/** Fill pool defaults only for fields the caller left unset. `statement_timeout` stays opt-in. */
export function pgPoolConfigWithDefaults(config: PoolConfig | string): PoolConfig {
  const resolved: PoolConfig = typeof config === 'string' ? { connectionString: config } : { ...config };
  if (resolved.max === undefined) resolved.max = DEFAULT_PG_POOL_MAX;
  if (resolved.idleTimeoutMillis === undefined) resolved.idleTimeoutMillis = DEFAULT_PG_IDLE_TIMEOUT_MS;
  if (resolved.connectionTimeoutMillis === undefined) resolved.connectionTimeoutMillis = DEFAULT_PG_CONNECT_TIMEOUT_MS;
  if (resolved.application_name === undefined) resolved.application_name = DEFAULT_PG_APPLICATION_NAME;
  return resolved;
}

/**
 * Small helper around `pg.Pool` with lazy import so installs without native build
 * still compile if tree-shaken (optional: not used in pure local mode).
 */
export async function createPgPool(config: PoolConfig | string): Promise<PgPoolHolder> {
  const pg = await import('pg');
  const pool = new pg.default.Pool(pgPoolConfigWithDefaults(config));
  // An idle client losing its connection emits 'error' on the pool; unhandled, that would crash the daemon.
  pool.on('error', (err: Error) => {
    createLogger('storage').warn('pg pool idle client error', err.message);
  });
  return {
    pool,
    end: () => pool.end(),
  };
}
