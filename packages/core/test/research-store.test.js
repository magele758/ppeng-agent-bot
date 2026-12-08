import test from 'node:test';
import assert from 'node:assert/strict';

import { join } from 'node:path';
import { ResearchStore } from '../dist/deepresearch/store.js';
import { SqliteStateStore } from '../dist/storage.js';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';

test('ResearchStore: task lifecycle', (t) => {
  let sqlite;
  t.after(() => { try { sqlite?.db.close(); } catch { /* already closed */ } });
  const stateDir = createTempDir(t, 'research-store-');
  sqlite = new SqliteStateStore(join(stateDir, 'state.db'));
  const store = new ResearchStore(sqlite.db);

  const task = store.createTask({ query: 'What is X?' });
  assert.equal(task.status, 'pending');

  const updated = store.updateTaskStatus(task.id, 'searching');
  assert.equal(updated.status, 'searching');

  const source = store.addSource({
    taskId: task.id,
    kind: 'web',
    title: 'Example',
    fetchedAt: new Date().toISOString(),
    trustLevel: 'unknown'
  });
  assert.ok(source.id);
  assert.equal(store.listSources(task.id).length, 1);
  sqlite.db.close();
});
