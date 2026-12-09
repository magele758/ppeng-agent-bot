import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCoreStorageContext } from '../dist/storage/repository-factory.js';
import { createPgPool, pgPoolConfigWithDefaults } from '../dist/storage/cloud/pg-backend.js';
import {
  DEFAULT_PG_MIGRATIONS_DIR,
  applyPgMigrations,
  getPgSchemaVersion,
  listAppliedPgMigrations,
  verifyPgCapabilities
} from '../dist/storage/pg-migrations.js';

function sha256(sql) {
  return createHash('sha256').update(sql).digest('hex');
}

function pgError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function writeMigrations(files) {
  const dir = mkdtempSync(join(tmpdir(), 'pg-mig-'));
  for (const [name, sql] of Object.entries(files)) {
    writeFileSync(join(dir, name), sql);
  }
  return dir;
}

function createHarness(seed = []) {
  const rows = seed.map((row) => ({ ...row }));
  let snapshot = null;
  const calls = [];
  const state = {
    failSql: '',
    failLock: false,
    failCommit: false,
    unlockError: null
  };
  const client = {
    released: 0,
    async query(text, params) {
      const sql = String(text);
      calls.push({ text: sql, params });
      if (sql.includes('pg_advisory_unlock')) {
        if (state.unlockError) throw state.unlockError;
        return { rows: [] };
      }
      if (sql.includes('pg_advisory_lock')) {
        if (state.failLock) throw pgError('lock failed', '55P03');
        return { rows: [] };
      }
      if (state.failSql && sql.includes(state.failSql)) {
        throw pgError(`bad sql: ${state.failSql}`, '42601');
      }
      if (sql.includes('CREATE TABLE IF NOT EXISTS pg_schema_migrations')) return { rows: [] };
      if (/MAX\(version\)/i.test(sql)) {
        if (rows.length === 0) return { rows: [{ version: null }] };
        return { rows: [{ version: Math.max(...rows.map((row) => Number(row.version))) }] };
      }
      if (sql.includes('FROM pg_schema_migrations')) {
        return {
          rows: rows
            .map((row) => ({ ...row }))
            .sort((a, b) => Number(a.version) - Number(b.version))
        };
      }
      if (sql === 'BEGIN') {
        snapshot = rows.map((row) => ({ ...row }));
        return { rows: [] };
      }
      if (sql === 'ROLLBACK') {
        if (snapshot) {
          rows.splice(0, rows.length, ...snapshot);
        }
        snapshot = null;
        return { rows: [] };
      }
      if (sql === 'COMMIT') {
        if (state.failCommit) throw pgError('commit failed', '40001');
        snapshot = null;
        return { rows: [] };
      }
      if (sql.startsWith('INSERT INTO pg_schema_migrations')) {
        const appliedAt = new Date('2026-02-02T00:00:00.000Z');
        rows.push({
          version: params[0],
          name: params[1],
          checksum: params[2],
          applied_at: appliedAt
        });
        return { rows: [{ applied_at: appliedAt }] };
      }
      return { rows: [] };
    },
    release() {
      this.released += 1;
    }
  };
  const pool = {
    connectCalls: 0,
    async connect() {
      this.connectCalls += 1;
      return client;
    },
    async query(text, params) {
      return client.query(text, params);
    }
  };
  return { rows, calls, client, pool, state };
}

function texts(calls) {
  return calls.map((call) => call.text);
}

test('default migrations dir resolves from dist back to the checked-in sql', () => {
  assert.equal(existsSync(DEFAULT_PG_MIGRATIONS_DIR), true);
  assert.match(DEFAULT_PG_MIGRATIONS_DIR, /src\/storage\/migrations\/pg$/);
  assert.equal(existsSync(join(DEFAULT_PG_MIGRATIONS_DIR, '001_initial.sql')), true);
});

test('discovers sql files, sorts by numeric version, and hashes utf8 contents', async () => {
  const dir = writeMigrations({
    '010_later.sql': 'SELECT 10;\n',
    '002_second.sql': 'SELECT 2;\n',
    '001_first.sql': 'SELECT 1;\n',
    'notes.sql': 'SELECT 0;\n',
    'README.txt': 'skip'
  });
  try {
    const harness = createHarness();
    const result = await applyPgMigrations(harness.pool, { migrationsDir: dir, lockKey: 77 });
    assert.deepEqual(
      result.applied.map((row) => row.version),
      [1, 2, 10]
    );
    assert.deepEqual(
      result.applied.map((row) => row.name),
      ['first', 'second', 'later']
    );
    assert.equal(result.applied[0].checksum, sha256('SELECT 1;\n'));
    assert.equal(result.applied[0].appliedAt, '2026-02-02T00:00:00.000Z');
    assert.equal(result.alreadyApplied, 0);
    assert.equal(result.currentVersion, 10);
    assert.deepEqual(
      texts(harness.calls).filter((sql) => sql.startsWith('SELECT ') && !sql.includes('pg_')),
      ['SELECT 1;\n', 'SELECT 2;\n', 'SELECT 10;\n']
    );
    assert.equal(harness.calls[0].text, 'SELECT pg_advisory_lock($1)');
    assert.deepEqual(harness.calls[0].params, [77]);
    assert.equal(harness.calls.at(-1).text, 'SELECT pg_advisory_unlock($1)');
    assert.equal(harness.client.released, 1);
    assert.equal(
      harness.calls.some((call) => call.text.includes('CREATE TABLE IF NOT EXISTS pg_schema_migrations')),
      true
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('advisory unlock runs after a migration failure and the transaction rolls back', async () => {
  const dir = writeMigrations({
    '001_ok.sql': 'SELECT 1;\n',
    '002_bad.sql': 'BAD SQL;\n'
  });
  try {
    const harness = createHarness();
    harness.state.failSql = 'BAD SQL';
    await assert.rejects(
      () => applyPgMigrations(harness.pool, { migrationsDir: dir }),
      /pg migration 2 \(bad\) failed: bad sql: BAD SQL/
    );
    assert.deepEqual(
      harness.rows.map((row) => row.version),
      [1]
    );
    const order = texts(harness.calls);
    const begin = order.lastIndexOf('BEGIN');
    const rollback = order.lastIndexOf('ROLLBACK');
    assert.ok(begin >= 0 && rollback > begin);
    assert.equal(order.filter((sql) => sql.includes('pg_advisory_lock')).length, 1);
    assert.equal(order.filter((sql) => sql.includes('pg_advisory_unlock')).length, 1);
    assert.equal(harness.calls[0].params[0], 84291731);
    assert.equal(harness.client.released, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('commit failure rolls the inserted migration row back', async () => {
  const dir = writeMigrations({ '003_third.sql': 'SELECT 3;\n' });
  try {
    const harness = createHarness();
    harness.state.failCommit = true;
    await assert.rejects(
      () => applyPgMigrations(harness.pool, { migrationsDir: dir }),
      /pg migration 3 \(third\) failed: commit failed/
    );
    assert.deepEqual(harness.rows, []);
    assert.equal(texts(harness.calls).includes('ROLLBACK'), true);
    assert.equal(harness.client.released, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a broken unlock does not hide the migration error', async () => {
  const dir = writeMigrations({ '001_bad.sql': 'BAD SQL;\n' });
  try {
    const harness = createHarness();
    harness.state.failSql = 'BAD SQL';
    harness.state.unlockError = pgError('Connection terminated unexpectedly', '57P01');
    await assert.rejects(
      () => applyPgMigrations(harness.pool, { migrationsDir: dir }),
      /pg migration 1 \(bad\) failed/
    );
    assert.equal(harness.client.released, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('releases the client when the advisory lock itself fails', async () => {
  const dir = writeMigrations({ '001_first.sql': 'SELECT 1;\n' });
  try {
    const harness = createHarness();
    harness.state.failLock = true;
    await assert.rejects(() => applyPgMigrations(harness.pool, { migrationsDir: dir }), /lock failed/);
    assert.equal(texts(harness.calls).some((sql) => sql.includes('pg_advisory_unlock')), false);
    assert.equal(harness.client.released, 1);
    assert.deepEqual(harness.rows, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('re-running applied migrations is idempotent', async () => {
  const dir = writeMigrations({
    '001_first.sql': 'SELECT 1;\n',
    '002_second.sql': 'SELECT 2;\n'
  });
  try {
    const harness = createHarness();
    const first = await applyPgMigrations(harness.pool, { migrationsDir: dir });
    assert.equal(first.applied.length, 2);
    const insertsBefore = texts(harness.calls).filter((sql) => sql.startsWith('INSERT INTO pg_schema_migrations')).length;
    const second = await applyPgMigrations(harness.pool, { migrationsDir: dir });
    assert.deepEqual(second.applied, []);
    assert.equal(second.alreadyApplied, 2);
    assert.equal(second.currentVersion, 2);
    const insertsAfter = texts(harness.calls).filter((sql) => sql.startsWith('INSERT INTO pg_schema_migrations')).length;
    assert.equal(insertsAfter, insertsBefore);
    assert.equal(harness.client.released, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checksum mismatch throws before any new migration runs', async () => {
  const sql = 'SELECT 1;\n';
  const dir = writeMigrations({
    '001_first.sql': sql,
    '002_second.sql': 'SELECT 2;\n'
  });
  try {
    const harness = createHarness([
      { version: 1, name: 'first', checksum: 'deadbeef', applied_at: '2020-01-01T00:00:00.000Z' }
    ]);
    await assert.rejects(
      () => applyPgMigrations(harness.pool, { migrationsDir: dir }),
      new RegExp(`checksum mismatch for pg migration 1 \\(first\\): database deadbeef != disk ${sha256(sql)}`)
    );
    assert.equal(texts(harness.calls).includes('BEGIN'), false);
    assert.equal(texts(harness.calls).some((sqlText) => sqlText.startsWith('INSERT INTO')), false);
    assert.equal(texts(harness.calls).some((sqlText) => sqlText.includes('pg_advisory_unlock')), true);
    assert.equal(harness.rows.length, 1);
    assert.equal(harness.client.released, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('duplicate version files are rejected', async () => {
  const dir = writeMigrations({
    '001_a.sql': 'SELECT 1;\n',
    '1_b.sql': 'SELECT 1;\n'
  });
  try {
    const harness = createHarness();
    await assert.rejects(
      () => applyPgMigrations(harness.pool, { migrationsDir: dir }),
      /duplicate pg migration version 1/
    );
    assert.equal(harness.pool.connectCalls, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('getPgSchemaVersion returns -1 when the table is missing or empty', async () => {
  const missing = {
    async query() {
      throw pgError('relation "pg_schema_migrations" does not exist', '42P01');
    }
  };
  assert.equal(await getPgSchemaVersion(missing), -1);
  assert.deepEqual(await listAppliedPgMigrations(missing), []);

  const empty = {
    async query(text) {
      if (String(text).includes('MAX(version)')) return { rows: [{ version: null }] };
      return { rows: [] };
    }
  };
  assert.equal(await getPgSchemaVersion(empty), -1);

  const populated = {
    async query(text) {
      const sql = String(text);
      if (sql.includes('MAX(version)')) return { rows: [{ version: 4 }] };
      if (sql.includes('ORDER BY version ASC')) {
        return {
          rows: [
            { version: 1, name: 'a', checksum: 'aa', applied_at: new Date('2026-01-01T00:00:00.000Z') },
            { version: 4, name: 'b', checksum: 'bb', applied_at: '2026-01-02T00:00:00.000Z' }
          ]
        };
      }
      throw pgError('unexpected', 'XX000');
    }
  };
  assert.equal(await getPgSchemaVersion(populated), 4);
  const listed = await listAppliedPgMigrations(populated);
  assert.deepEqual(
    listed.map((row) => row.version),
    [1, 4]
  );
  assert.equal(listed[0].appliedAt, '2026-01-01T00:00:00.000Z');
  assert.equal(listed[1].name, 'b');

  const denied = {
    async query() {
      throw pgError('password authentication failed', '28P01');
    }
  };
  await assert.rejects(getPgSchemaVersion(denied), /password authentication failed/);
  await assert.rejects(listAppliedPgMigrations(denied), /password authentication failed/);
});

function capabilityPool(exts, cnt) {
  const queries = [];
  const pool = {
    async query(text) {
      const sql = String(text);
      queries.push(sql);
      if (sql.includes('version()')) return { rows: [{ version: 'PostgreSQL 18.1' }] };
      if (sql.includes('pg_extension')) return { rows: exts };
      if (sql.includes("show_trgm('数据库测试')")) return { rows: [{ cnt }] };
      throw new Error(`unexpected query: ${sql}`);
    }
  };
  return { pool, queries };
}

const ALL_EXTENSIONS = [
  { extname: 'vector', extversion: '0.8.0' },
  { extname: 'pg_trgm', extversion: '1.6' },
  { extname: 'pg_stat_statements', extversion: '1.11' }
];

test('verifyPgCapabilities passes only when required extensions and cjk trigrams exist', async () => {
  const pass = capabilityPool(ALL_EXTENSIONS, 3);
  const ok = await verifyPgCapabilities(pass.pool);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.missing, []);
  assert.equal(ok.pgVersion, 'PostgreSQL 18.1');
  assert.equal(ok.cjkTrigramCount, 3);
  assert.equal(ok.extensions.vector, '0.8.0');
  assert.equal(ok.extensions.pg_trgm, '1.6');
  assert.equal(pass.queries.some((sql) => sql.includes('show_trgm')), true);

  const missingExt = capabilityPool(
    ALL_EXTENSIONS.filter((row) => row.extname !== 'vector'),
    2
  );
  const missing = await verifyPgCapabilities(missingExt.pool);
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.missing, ['vector']);
  assert.equal(missing.extensions.vector, null);
  assert.equal(missingExt.queries.some((sql) => sql.includes('show_trgm')), true);

  const noTrgm = capabilityPool(
    ALL_EXTENSIONS.filter((row) => row.extname !== 'pg_trgm'),
    9
  );
  const without = await verifyPgCapabilities(noTrgm.pool);
  assert.equal(without.ok, false);
  assert.ok(without.missing.includes('pg_trgm'));
  assert.equal(without.cjkTrigramCount, 0);
  assert.equal(noTrgm.queries.some((sql) => sql.includes('show_trgm')), false);

  const zero = capabilityPool(ALL_EXTENSIONS, 0);
  const zeroReport = await verifyPgCapabilities(zero.pool);
  assert.equal(zeroReport.ok, false);
  assert.deepEqual(zeroReport.missing, ['cjk_trigram']);
  assert.equal(zeroReport.cjkTrigramCount, 0);
});

test('empty extension catalog applies migration 000 before the capability gate [AC:pg18-v44-bootstrap#AC-1]', async () => {
  const dir = writeMigrations({
    '000_extensions.sql': 'SELECT 0;\n',
    '001_next.sql': 'SELECT 1;\n'
  });
  try {
    const harness = createHarness();
    await assert.rejects(
      () => applyPgMigrations(harness.pool, { migrationsDir: dir, verifyCapabilities: true }),
      /PostgreSQL capability check failed/
    );
    assert.equal(harness.pool.connectCalls, 1);
    assert.deepEqual(
      harness.rows.map((row) => row.version),
      [0, 1]
    );
    const order = texts(harness.calls);
    const lockAt = order.findIndex((sql) => sql.includes('pg_advisory_lock('));
    const versionAt = order.findIndex((sql) => sql.includes('version()'));
    assert.ok(lockAt >= 0, 'migration connection acquired the advisory lock');
    assert.ok(versionAt > lockAt, 'capability probe runs after the migration lock');
    assert.ok(order.indexOf('SELECT 0;\n') > lockAt && order.indexOf('SELECT 0;\n') < versionAt);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('recorded bootstrap migration still rejects missing capabilities before the advisory lock [AC:pg18-v44-bootstrap#AC-2]', async () => {
  const dir = writeMigrations({ '000_extensions.sql': 'SELECT 0;\n' });
  try {
    const harness = createHarness([
      { version: 0, name: 'extensions', checksum: sha256('SELECT 0;\n'), applied_at: '2026-02-02T00:00:00.000Z' }
    ]);
    await assert.rejects(
      () => applyPgMigrations(harness.pool, { migrationsDir: dir, verifyCapabilities: true }),
      /PostgreSQL capability check failed/
    );
    assert.equal(harness.pool.connectCalls, 0);
    assert.equal(
      harness.calls.some((call) => call.text.includes('pg_advisory_lock(')),
      false
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createPgPool applies defaults without overriding explicit pool settings', async () => {
  assert.deepEqual(pgPoolConfigWithDefaults('postgres://db.example/app'), {
    connectionString: 'postgres://db.example/app',
    max: 16,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    application_name: 'ppeng-agent-core'
  });
  assert.deepEqual(
    pgPoolConfigWithDefaults({
      connectionString: 'postgres://db.example/app',
      max: 4,
      application_name: 'custom',
      statement_timeout: 12_000,
      connectionTimeoutMillis: 800
    }),
    {
      connectionString: 'postgres://db.example/app',
      max: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 800,
      application_name: 'custom',
      statement_timeout: 12_000
    }
  );

  const fromString = await createPgPool('postgres://127.0.0.1:1/none');
  try {
    assert.equal(fromString.pool.options.max, 16);
    assert.equal(fromString.pool.options.idleTimeoutMillis, 30_000);
    assert.equal(fromString.pool.options.connectionTimeoutMillis, 5_000);
    assert.equal(fromString.pool.options.application_name, 'ppeng-agent-core');
    assert.equal(fromString.pool.options.statement_timeout, undefined);
    assert.equal(fromString.pool.options.connectionString, 'postgres://127.0.0.1:1/none');
  } finally {
    await fromString.end();
  }

  const overridden = await createPgPool({
    connectionString: 'postgres://127.0.0.1:1/none',
    max: 4,
    application_name: 'custom',
    statement_timeout: 12_000,
    connectionTimeoutMillis: 800
  });
  try {
    assert.equal(overridden.pool.options.max, 4);
    assert.equal(overridden.pool.options.idleTimeoutMillis, 30_000);
    assert.equal(overridden.pool.options.application_name, 'custom');
    assert.equal(overridden.pool.options.statement_timeout, 12_000);
    assert.equal(overridden.pool.options.connectionTimeoutMillis, 800);
  } finally {
    await overridden.end();
  }
});

test('autoMigrate stays off unless opted in, and then only explicit postgres errors escape', async () => {
  const url = 'postgres://u:p@127.0.0.1:1/db';
  const off = await createCoreStorageContext({ DATABASE_URL: url }, { pgConnectTimeoutMs: 400 });
  assert.equal(off.fallbacks.eventBuffer?.code, 'pg_unreachable');
  assert.equal(off.eventBuffer, undefined);
  await off.shutdown();

  const forcedOff = await createCoreStorageContext(
    { DATABASE_URL: url, RAW_AGENT_PG_AUTO_MIGRATE: '1' },
    { autoMigrate: false, pgConnectTimeoutMs: 400 }
  );
  assert.equal(forcedOff.fallbacks.eventBuffer?.code, 'pg_unreachable');
  await forcedOff.shutdown();

  const auto = await createCoreStorageContext(
    { DATABASE_URL: url, RAW_AGENT_PG_AUTO_MIGRATE: '1' },
    { pgConnectTimeoutMs: 400 }
  );
  assert.equal(auto.fallbacks.eventBuffer?.code, 'pg_migration_failed');
  assert.equal(auto.fallbacks.skillRegistry?.code, 'pg_migration_failed');
  assert.equal(auto.config.eventBuffer, 'local');
  assert.equal(auto.config.skillRegistry, 'local_fs');
  assert.equal(auto.eventBuffer, undefined);
  await auto.shutdown();

  await assert.rejects(
    () =>
      createCoreStorageContext(
        { DATABASE_URL: url, RAW_AGENT_EVENT_BUFFER_PROVIDER: 'redis_postgres' },
        { autoMigrate: true, pgConnectTimeoutMs: 400 }
      ),
    (err) => {
      assert.equal(err instanceof Error, true);
      assert.doesNotMatch(err.message, /missing required settings/);
      return true;
    }
  );
});

test('default migrations apply through the real sql files on a mock pool', async () => {
  const harness = createHarness();
  const result = await applyPgMigrations(harness.pool);
  assert.deepEqual(
    result.applied.map((row) => row.version),
    [0, 1]
  );
  assert.deepEqual(
    result.applied.map((row) => row.name),
    ['extensions', 'initial']
  );
  const extensions = readFileSync(join(DEFAULT_PG_MIGRATIONS_DIR, '000_extensions.sql'), 'utf8');
  const initial = readFileSync(join(DEFAULT_PG_MIGRATIONS_DIR, '001_initial.sql'), 'utf8');
  assert.equal(result.applied[0].checksum, sha256(extensions));
  assert.equal(result.applied[1].checksum, sha256(initial));
  assert.equal(result.currentVersion, 1);
});
