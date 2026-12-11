import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { RawAgentRuntime } from '../dist/runtime.js';
import { SqliteStateStore } from '../dist/storage.js';
import {
  getCurrentSchemaVersion,
  LATEST_SCHEMA_VERSION,
  MIGRATIONS
} from '../dist/stores/migrations/index.js';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';

test('the runtime catalog omits retired research and social scheduling tools [AC:simplify-hotpath-and-cleanup#AC-9]', async (t) => {
  const root = createTempDir(t, 'retired-tools-');
  const runtime = new RawAgentRuntime({ repoRoot: root, stateDir: join(root, 'state'), modelAdapter: { name: 'test' } });
  try {
    const toolNames = runtime.tools.map(tool => tool.name);
    assert.ok(toolNames.includes('tool_search'));
    assert.deepEqual(toolNames.filter(name => name === 'schedule_social_post' || name.startsWith('lab_research_task_')), []);
  } finally {
    await runtime.destroy();
  }
});

test('the runtime opens a historical v6 database without losing research records [AC:simplify-hotpath-and-cleanup#AC-9]', (t) => {
  const file = join(createTempDir(t, 'research-v6-'), 'runtime.sqlite');
  const time = '2026-01-01T00:00:00.000Z';
  const legacyDb = new DatabaseSync(file);
  try {
    legacyDb.exec('CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL, description TEXT NOT NULL)');
    const recordVersion = legacyDb.prepare('INSERT INTO schema_version VALUES (?, ?, ?)');
    // The store supplies baseline DDL when it opens the file. Seed the tables
    // from pre-v7 migrations that later upgrades expect to find.
    for (const migration of MIGRATIONS.filter(({ version }) => version >= 4 && version <= 6)) {
      migration.up(legacyDb);
      recordVersion.run(migration.version, time, migration.description);
    }
    legacyDb.exec(`
      INSERT INTO research_tasks (id, query, created_at, updated_at) VALUES ('task', 'archived query', '${time}', '${time}');
      INSERT INTO research_sources (id, task_id, title, fetched_at) VALUES ('source', 'task', 'archived source', '${time}');
      INSERT INTO research_evidence (id, source_id, task_id, quote) VALUES ('evidence', 'source', 'task', 'archived quote');
      INSERT INTO research_claims (id, task_id, text, evidence_ids, created_at)
        VALUES ('claim', 'task', 'archived claim', '["evidence"]', '${time}');
    `);
  } finally {
    legacyDb.close();
  }

  const store = new SqliteStateStore(file);
  try {
    assert.equal(getCurrentSchemaVersion(store.db), LATEST_SCHEMA_VERSION);
    assert.equal(store.db.prepare('SELECT applied_at FROM schema_version WHERE version = 6').get().applied_at, time);
    const archived = store.db.prepare(`
      SELECT t.query, s.title, e.quote, c.text, c.evidence_ids
      FROM research_tasks t
      JOIN research_sources s ON s.task_id = t.id
      JOIN research_evidence e ON e.source_id = s.id AND e.task_id = t.id
      JOIN research_claims c ON c.task_id = t.id
      WHERE t.id = 'task'
    `).get();
    assert.deepEqual({ ...archived }, {
      query: 'archived query',
      title: 'archived source',
      quote: 'archived quote',
      text: 'archived claim',
      evidence_ids: '["evidence"]'
    });
  } finally {
    store.db.close();
  }
});
