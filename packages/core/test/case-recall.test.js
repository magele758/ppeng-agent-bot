import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';

const { SqliteStateStore } = await import('../dist/storage.js');
const { matchesNegativeCondition, recallAgentCases } = await import('../dist/evolving/case-recall.js');
const { evolvingQueryTextFromMessages } = await import('../dist/evolving/query-text.js');
const { applyEvolvingPositiveFeedback } = await import('../dist/evolving/feedback.js');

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

test('matchesNegativeCondition matches a CJK phrase and keeps a negated staging sentence', () => {
  assert.equal(
    matchesNegativeCondition('生产环境数据库迁移', '请执行生产环境数据库迁移并核验版本'),
    true
  );
  assert.equal(
    matchesNegativeCondition(
      '生产环境数据库迁移，演练窗口',
      '今晚只做演练窗口的脚本检查'
    ),
    true
  );
  assert.equal(
    matchesNegativeCondition(
      'production database migration',
      'Run a staging database migration; production stays untouched.'
    ),
    false
  );
  assert.equal(
    matchesNegativeCondition(
      '生产环境数据库迁移',
      'user: 请执行生产环境数据库迁移并核验版本\nuser: 现在只写一个 graphql resolver'
    ),
    false
  );
  assert.equal(
    matchesNegativeCondition(
      'production database migration',
      'user: publish the maintenance window\nsystem: Not applicable when: production database migration\nassistant: Shadow coach says skip'
    ),
    false
  );
  assert.equal(
    matchesNegativeCondition(
      'production database migration',
      'user: please run the production database migration tonight\nassistant: shipped the change'
    ),
    true
  );
});

test('recall keeps a staging migration and drops a contiguous CJK exclusion', (t) => {
  const dir = createTempDir(t, 'ppeng-case-recall-boundary-');
  const store = new SqliteStateStore(join(dir, 'cases.db'));
  t.after(() => { try { store.db.close(); } catch { /* already closed */ } });
  const ac = store.getAgentCaseStore();
  const staging = ac.insert({
    sessionId: 'sess_stage',
    agentId: 'agent_boundary',
    taskFingerprint: 'database migration runbook',
    outcome: 'success',
    source: 'manual',
    whatWorked: 'paused replicas before the cutover',
    notApplicableWhen: 'production database migration',
    confidence: 0.8
  });
  const cjk = ac.insert({
    sessionId: 'sess_cjk',
    agentId: 'agent_boundary',
    taskFingerprint: 'deploy checklist 生产环境数据库迁移',
    outcome: 'success',
    source: 'manual',
    whatWorked: 'checked schema versions',
    notApplicableWhen: '生产环境数据库迁移',
    confidence: 0.9
  });
  const kept = ac.insert({
    sessionId: 'sess_keep',
    agentId: 'agent_boundary',
    taskFingerprint: 'deploy checklist graphql',
    outcome: 'success',
    source: 'manual',
    whatWorked: 'warmed the gateway',
    confidence: 0.4
  });

  const stagingRows = recallAgentCases(ac, {
    agentId: 'agent_boundary',
    namespace: null,
    keywords: ['database', 'migration'],
    queryText: 'Run a staging database migration; production stays untouched.',
    limit: 5
  }, null);
  assert.equal(stagingRows.some((row) => row.id === staging.id), true);

  const cjkRows = recallAgentCases(ac, {
    agentId: 'agent_boundary',
    namespace: null,
    keywords: ['deploy', 'checklist'],
    queryText: '请执行生产环境数据库迁移并核验版本',
    limit: 5
  }, null);
  assert.equal(cjkRows.some((row) => row.id === cjk.id), false);
  assert.equal(cjkRows.some((row) => row.id === kept.id), true);
});

test('evolvingQueryTextFromMessages ignores system and shadow-coach advisories', () => {
  const query = evolvingQueryTextFromMessages([
    {
      id: 'u1',
      sessionId: 's',
      role: 'user',
      parts: [{ type: 'text', text: 'publish the maintenance window' }],
      createdAt: '2026-01-01T00:00:00.000Z'
    },
    {
      id: 'sys',
      sessionId: 's',
      role: 'system',
      parts: [{ type: 'text', text: '[evolving] (tools) Retrieved 1 similar case(s):\nNot applicable when: production database migration' }],
      createdAt: '2026-01-01T00:00:01.000Z'
    },
    {
      id: 'coach',
      sessionId: 's',
      role: 'assistant',
      parts: [{ type: 'text', text: 'Shadow coach says wait for the window' }],
      createdAt: '2026-01-01T00:00:02.000Z'
    },
    {
      id: 'fold',
      sessionId: 's',
      role: 'system',
      key: 'compact-summary',
      parts: [{ type: 'text', text: 'fold-summary' }],
      createdAt: '2026-01-01T00:00:03.000Z'
    }
  ]);
  assert.match(query, /publish the maintenance window/);
  assert.match(query, /fold-summary/);
  assert.doesNotMatch(query, /Not applicable when/);
  assert.doesNotMatch(query, /Shadow coach/);
  assert.doesNotMatch(query, /production database migration/);
});

test('positive feedback refuses an unrelated case and a partial outcome', (t) => {
  const dir = createTempDir(t, 'ppeng-case-recall-feedback-');
  const store = new SqliteStateStore(join(dir, 'cases.db'));
  t.after(() => { try { store.db.close(); } catch { /* already closed */ } });
  const env = { RAW_AGENT_EVOLVING: '1' };
  const unrelated = store.insertAgentCase({
    sessionId: 'sess_fb',
    agentId: 'agent_fb',
    taskFingerprint: 'graphql subscriptions backlog',
    outcome: 'success',
    source: 'manual',
    applicableWhen: 'graphql subscriptions backlog',
    confidence: 0.4
  });
  const related = store.insertAgentCase({
    sessionId: 'sess_fb',
    agentId: 'agent_fb',
    taskFingerprint: 'maintenance window banner',
    outcome: 'success',
    source: 'manual',
    applicableWhen: 'maintenance window',
    confidence: 0.4
  });
  const confidenceOf = (id) => store.db.prepare('SELECT confidence FROM agent_cases WHERE id=?').get(id).confidence;

  const maintenance = store.createSession({
    title: 'maintenance',
    mode: 'chat',
    agentId: 'agent_fb',
    metadata: { evolvingPendingCaseIds: [unrelated.id, related.id] }
  });
  applyEvolvingPositiveFeedback(env, store, maintenance.id, undefined, {
    queryText: 'publish the maintenance window and verify the banner',
    outcome: 'success'
  });
  assert.ok(Math.abs(confidenceOf(unrelated.id) - 0.4) < 1e-6);
  assert.ok(Math.abs(confidenceOf(related.id) - 0.46) < 1e-6);
  assert.deepEqual(store.getSession(maintenance.id).metadata.evolvingPendingCaseIds, []);

  const partial = store.createSession({
    title: 'partial',
    mode: 'chat',
    agentId: 'agent_fb',
    metadata: { evolvingPendingCaseIds: [related.id] }
  });
  applyEvolvingPositiveFeedback(env, store, partial.id, undefined, {
    queryText: 'publish the maintenance window and verify the banner',
    outcome: 'partial'
  });
  assert.ok(Math.abs(confidenceOf(related.id) - 0.46) < 1e-6);
  assert.deepEqual(store.getSession(partial.id).metadata.evolvingPendingCaseIds, []);

  const failed = store.createSession({
    title: 'failure',
    mode: 'chat',
    agentId: 'agent_fb',
    metadata: { evolvingPendingCaseIds: [related.id] }
  });
  applyEvolvingPositiveFeedback(env, store, failed.id, undefined, {
    queryText: 'publish the maintenance window and verify the banner',
    outcome: 'failure'
  });
  assert.ok(Math.abs(confidenceOf(related.id) - 0.46) < 1e-6);
  assert.deepEqual(store.getSession(failed.id).metadata.evolvingPendingCaseIds, []);

  const legacy = store.createSession({
    title: 'legacy',
    mode: 'chat',
    agentId: 'agent_fb',
    metadata: { evolvingPendingCaseIds: [unrelated.id] }
  });
  applyEvolvingPositiveFeedback(env, store, legacy.id);
  assert.ok(Math.abs(confidenceOf(unrelated.id) - 0.46) < 1e-6);
  assert.deepEqual(store.getSession(legacy.id).metadata.evolvingPendingCaseIds, []);
});
