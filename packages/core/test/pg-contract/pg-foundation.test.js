import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import {
  applyPgMigrations,
  createCoreStorageContext,
  createPgPool,
  extractSearchableText,
  getPgSchemaVersion,
  listAppliedPgMigrations,
  verifyPgCapabilities,
} from '../../dist/index.js';
import { SqliteStateStore } from '../../dist/storage.js';
import { PgSkillRegistryClient } from '../../dist/storage/cloud/pg-skill-registry-client.js';
import { RedisEventBufferRepository } from '../../dist/storage/cloud/redis-event-buffer-repository.js';

const DSN = process.env.PG_CONTRACT_TEST_URL || process.env.DATABASE_URL;
const skip = DSN ? false : 'PG_CONTRACT_TEST_URL not set';

/** @type {{ pool: import('pg').Pool, end(): Promise<void> } | undefined} */
let holder;

before(async () => {
  if (!DSN) return;
  holder = await createPgPool(DSN);
  try {
    // Migration 000 creates extensions. The capability gate runs after that on a fresh database.
    await applyPgMigrations(holder.pool, { verifyCapabilities: true });
  } catch (error) {
    await holder.end();
    holder = undefined;
    throw error;
  }
});

after(async () => {
  if (holder) await holder.end();
});

function pool() {
  if (!holder) throw new Error('PG pool was not opened');
  return holder.pool;
}

function likeContains(value) {
  const escaped = value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
  return `%${escaped}%`;
}

test('applyPgMigrations is idempotent and records versions 0 and 1', { skip }, async () => {
  const first = await applyPgMigrations(pool(), { verifyCapabilities: true });
  assert.ok(Array.isArray(first.applied));
  const second = await applyPgMigrations(pool(), { verifyCapabilities: true });
  assert.equal(second.applied.length, 0);
  assert.ok(Number(await getPgSchemaVersion(pool())) >= 1);
  const versions = (await listAppliedPgMigrations(pool())).map((row) => Number(row.version));
  assert.ok(versions.includes(0), `missing version 0 in ${versions.join(',')}`);
  assert.ok(versions.includes(1), `missing version 1 in ${versions.join(',')}`);
});

test('verifyPgCapabilities reports pgvector, pg_trgm, and CJK trigrams', { skip }, async () => {
  const report = await verifyPgCapabilities(pool());
  assert.equal(report.ok, true);
  assert.ok(Number(report.cjkTrigramCount) > 0);
  assert.ok(report.extensions.vector);
  assert.ok(report.extensions.pg_trgm);
  assert.ok(report.extensions.pg_stat_statements);

  const client = await pool().connect();
  try {
    await client.query('CREATE EXTENSION IF NOT EXISTS vector');
    await client.query('DROP TABLE IF EXISTS pg_contract_halfvec');
    await client.query('CREATE TEMP TABLE pg_contract_halfvec (id int PRIMARY KEY, embedding halfvec(3))');
    await client.query(
      `INSERT INTO pg_contract_halfvec (id, embedding) VALUES (1, '[1,0,0]'), (2, '[0,1,0]')`
    );
    const nearest = await client.query(
      `SELECT id FROM pg_contract_halfvec ORDER BY embedding <=> '[1,0,0]'::halfvec(3) LIMIT 1`
    );
    assert.equal(Number(nearest.rows[0]?.id), 1);

    await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
    await client.query('DROP TABLE IF EXISTS pg_contract_trgm');
    await client.query('CREATE TEMP TABLE pg_contract_trgm (id int PRIMARY KEY, body text)');
    await client.query('CREATE INDEX pg_contract_trgm_gin ON pg_contract_trgm USING gin (body gin_trgm_ops)');
    await client.query(`INSERT INTO pg_contract_trgm (id, body) VALUES (1, 'hello 中文 world'), (2, 'other')`);
    const cjk = await client.query(`SELECT id FROM pg_contract_trgm WHERE body LIKE '%中文%'`);
    assert.deepEqual(cjk.rows.map((row) => Number(row.id)), [1]);
  } finally {
    await client.query('DROP TABLE IF EXISTS pg_contract_halfvec');
    await client.query('DROP TABLE IF EXISTS pg_contract_trgm');
    client.release();
  }
});

test('RedisEventBufferRepository assigns contiguous seq and preserves omitted meta', { skip }, async () => {
  const tenantId = `pg-contract-${randomUUID()}`;
  const userId = 'pg-contract-user';
  const sessionId = `session-${randomUUID()}`;
  const repo = new RedisEventBufferRepository(pool(), undefined, 60);
  try {
    await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        repo.appendEvent({
          tenantId,
          userId,
          sessionId,
          eventType: `contract-${index}`,
          payload: { index },
          metaPatch:
            index === 0
              ? { status: 'running', taskContent: 'keep-me', agentId: 'general' }
              : undefined,
        })
      )
    );
    const events = await repo.listEvents({ tenantId, userId, sessionId });
    assert.deepEqual(
      events.map((row) => row.seq),
      [0, 1, 2, 3, 4, 5, 6, 7]
    );
    assert.equal(new Set(events.map((row) => row.seq)).size, 8);
    const meta = await repo.getMeta({ tenantId, userId, sessionId });
    assert.equal(meta?.status, 'running');
    assert.equal(meta?.taskContent, 'keep-me');
    assert.equal(meta?.agentId, 'general');
    assert.equal(meta?.sequence, 7);

    await repo.appendEvent({
      tenantId,
      userId,
      sessionId,
      eventType: 'follow-up',
      payload: { index: 8 },
    });
    const kept = await repo.getMeta({ tenantId, userId, sessionId });
    assert.equal(kept?.status, 'running');
    assert.equal(kept?.taskContent, 'keep-me');
    assert.equal(kept?.agentId, 'general');
    assert.equal(kept?.sequence, 8);
    const listed = await repo.listEvents({ tenantId, userId, sessionId });
    assert.equal(listed.at(-1)?.eventType, 'follow-up');
    assert.equal(listed.at(-1)?.seq, 8);
    assert.deepEqual(
      listed.slice(0, 8).map((row) => row.eventType).sort(),
      Array.from({ length: 8 }, (_, index) => `contract-${index}`)
    );
  } finally {
    await pool().query('DELETE FROM ppeng_event_buffer_events WHERE tenant_id = $1', [tenantId]);
    await pool().query('DELETE FROM ppeng_event_buffer_meta WHERE tenant_id = $1', [tenantId]);
  }
});

test('PgSkillRegistryClient reads an inserted catalog row', { skip }, async () => {
  const id = `pg-contract-skill-${randomUUID()}`;
  const client = new PgSkillRegistryClient(pool(), undefined, 60);
  try {
    await pool().query(
      `INSERT INTO ppeng_skill_catalog (id, version, sha256, size_bytes, download_url, meta)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [
        id,
        '1.0.0',
        'abc123',
        24,
        null,
        JSON.stringify({
          id,
          name: `Contract ${id}`,
          description: 'pg contract skill',
          body: 'contract skill body',
        }),
      ]
    );
    const rows = await client.listCatalogRows();
    const row = rows.find((item) => item.id === id);
    assert.ok(row);
    assert.equal(row.version, '1.0.0');
    assert.equal(row.meta.body, 'contract skill body');
    const specs = await client.listSkillsAsSpecs();
    const spec = specs.find((item) => item.id === id);
    assert.ok(spec);
    assert.equal(spec.content, 'contract skill body');
    assert.equal(spec.name, `Contract ${id}`);
  } finally {
    await pool().query('DELETE FROM ppeng_skill_catalog WHERE id = $1', [id]);
  }
});

test('createCoreStorageContext opens PG event buffer and skill registry', { skip }, async () => {
  const ctx = await createCoreStorageContext({ DATABASE_URL: DSN });
  try {
    assert.ok(ctx.eventBuffer);
    assert.ok(ctx.skillRegistryClient);
    assert.deepEqual(ctx.fallbacks, {});
  } finally {
    await ctx.shutdown();
  }
});

test('extractSearchableText matches between SQLite search and PG pg_trgm', { skip }, async () => {
  const hiddenToolCallId = 'toolCallId-secret';
  const samples = [
    {
      label: 'ascii',
      role: 'user',
      parts: [{ type: 'text', text: 'Hello ASCII searchable' }],
      needle: 'Hello ASCII searchable',
    },
    {
      label: 'cjk',
      role: 'user',
      parts: [{ type: 'text', text: '中文_原始内容' }],
      needle: '中文_原始内容',
    },
    {
      label: 'quotes',
      role: 'user',
      parts: [{ type: 'text', text: 'say "quoted" and C:\\path\\file' }],
      needle: 'say "quoted" and C:\\path\\file',
    },
    {
      label: 'tool_result',
      role: 'tool',
      parts: [
        { type: 'tool_call', toolCallId: hiddenToolCallId, name: 'bash', arguments: { cmd: 'hidden_arg_token' } },
        { type: 'tool_result', toolCallId: hiddenToolCallId, name: 'bash', ok: true, content: 'tool_result_identifier_7' },
      ],
      needle: 'tool_result_identifier_7',
    },
  ];

  const store = new SqliteStateStore(':memory:');
  const client = await pool().connect();
  try {
    const session = store.createSession({ title: 'pg-contract-search', mode: 'chat', agentId: 'general' });
    await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
    await client.query('DROP TABLE IF EXISTS pg_contract_search');
    await client.query('CREATE TEMP TABLE pg_contract_search (label text PRIMARY KEY, search_text text)');
    await client.query(
      'CREATE INDEX pg_contract_search_gin ON pg_contract_search USING gin (search_text gin_trgm_ops)'
    );

    for (const sample of samples) {
      const extracted = extractSearchableText(sample.parts);
      assert.equal(extracted.includes(sample.needle), true, sample.label);
      assert.equal(extracted.includes('toolCallId'), false, sample.label);
      assert.equal(extracted.includes(hiddenToolCallId), false, sample.label);
      assert.equal(extracted.includes('hidden_arg_token'), false, sample.label);
      store.appendMessage(session.id, sample.role, sample.parts);
      await client.query('INSERT INTO pg_contract_search (label, search_text) VALUES ($1, $2)', [
        sample.label,
        extracted,
      ]);
    }

    const sqliteLabels = [];
    const pgLabels = [];
    for (const sample of samples) {
      const sqliteHits = store.searchSessionMessageBodies([session.id], sample.needle.toLowerCase(), 20);
      if (sqliteHits.length > 0) sqliteLabels.push(sample.label);
      const pgHits = await client.query('SELECT label FROM pg_contract_search WHERE search_text LIKE $1', [
        likeContains(sample.needle),
      ]);
      pgLabels.push(...pgHits.rows.map((row) => String(row.label)));
    }
    const expected = samples.map((sample) => sample.label).sort();
    assert.deepEqual([...sqliteLabels].sort(), expected);
    assert.deepEqual([...pgLabels].sort(), expected);

    assert.equal(store.searchSessionMessageBodies([session.id], hiddenToolCallId.toLowerCase(), 20).length, 0);
    const leaked = await client.query(`SELECT label FROM pg_contract_search WHERE search_text LIKE '%toolCallId%'`);
    assert.equal(leaked.rows.length, 0);
  } finally {
    await client.query('DROP TABLE IF EXISTS pg_contract_search');
    client.release();
    store.db.close();
  }
});
