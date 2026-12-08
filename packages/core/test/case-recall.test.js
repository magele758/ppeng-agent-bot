import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';

const { SqliteStateStore } = await import('../dist/storage.js');
const { recallAgentCases } = await import('../dist/evolving/case-recall.js');

test('recallAgentCases (hybrid FTS + embedding RRF)', async (t) => {
  const dir = createTempDir(t, 'ppeng-case-recall-');
  const dbPath = join(dir, 'cases.db');
  const store = new SqliteStateStore(dbPath);
  t.after(() => { try { store.db.close(); } catch { /* already closed */ } });
  const ac = store.getAgentCaseStore();

  ac.insert({
    sessionId: 'sess_lex',
    agentId: 'agent_rrf',
    taskFingerprint: 'invoice pipeline',
    outcome: 'success',
    source: 'manual',
    whatWorked: 'oauth token refresh was misconfigured; fixed scopes',
    embedding: [0, 1, 0],
    confidence: 0.9
  });

  ac.insert({
    sessionId: 'sess_sem',
    agentId: 'agent_rrf',
    taskFingerprint: 'graphql subscription backlog',
    outcome: 'success',
    source: 'manual',
    whatWorked: 'debounced resolver updates',
    embedding: [0.99, 0.01, 0],
    confidence: 0.5
  });

  await t.test('includes a high-similarity case even when only the lexical case matched FTS', () => {
    const rows = recallAgentCases(
      store.getAgentCaseStore(),
      {
        agentId: 'agent_rrf',
        namespace: null,
        keywords: ['oauth'],
        queryText: 'oauth token',
        limit: 5
      },
      [1, 0, 0]
    );
    const fps = new Set(rows.map((r) => r.taskFingerprint));
    assert.ok(fps.has('invoice pipeline'), 'expected lexical oauth hit');
    assert.ok(
      fps.has('graphql subscription backlog'),
      'semantic-only row should survive RRF fusion'
    );
  });
});
