import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';

const { SqliteStateStore } = await import('../dist/storage.js');
const {
  applicableContextMismatches,
  formatAdvisoryFromCases,
  matchesNegativeCondition,
  recallAgentCases
} = await import('../dist/evolving/case-recall.js');
const { applyEvolvingPositiveFeedback } = await import('../dist/evolving/feedback.js');
const {
  backgroundCaseReviewAlreadyScheduled,
  backgroundCaseReviewLaunchCount,
  backgroundCaseReviewScheduledOutcome,
  caseReviewTurnKey,
  scheduleBackgroundCaseReview
} = await import('../dist/evolving/background-reviewer.js');
const { handleTurnCompletion } = await import('../dist/runtime/session-complete.js');

const ENV_KEYS = [
  'RAW_AGENT_EVOLVING',
  'RAW_AGENT_EVOLVING_REVIEWER',
  'RAW_AGENT_EVOLVING_EMBEDDINGS',
  'RAW_AGENT_EVOLVING_FEEDBACK_DELTA',
  'RAW_AGENT_API_KEY',
  'RAW_AGENT_BASE_URL',
  'RAW_AGENT_MODEL_NAME'
];

function openStore(t, prefix) {
  const dir = createTempDir(t, prefix);
  const store = new SqliteStateStore(join(dir, 'state.db'));
  t.after(() => {
    try { store.db.close(); } catch { /* already closed */ }
  });
  return { dir, store };
}

function insertCase(store, fields) {
  return store.insertAgentCase({
    sessionId: 'sess_guard',
    agentId: 'agent_guard',
    outcome: 'success',
    source: 'manual',
    confidence: 0.5,
    taskFingerprint: 'guard case',
    ...fields
  });
}

function confidenceOf(store, id) {
  return store.db.prepare('SELECT confidence FROM agent_cases WHERE id=?').get(id).confidence;
}

function near(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-6, `expected ${expected}, got ${actual}`);
}

function advisoryCase(overrides) {
  return {
    id: 'case_fmt',
    namespace: null,
    sessionId: 'sess_guard',
    agentId: 'agent_guard',
    taskFingerprint: 'oauth token refresh',
    outcome: 'success',
    signalsJson: null,
    whatWorked: 'rotated the oauth token',
    whatFailed: null,
    pivotHint: null,
    applicableWhen: 'oauth token refresh',
    notApplicableWhen: null,
    confidence: 0.5,
    source: 'manual',
    embedding: null,
    recallCount: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    status: 'active',
    halfLifeDays: 30,
    expiresAt: null,
    extra: {},
    ...overrides
  };
}

function hostFor(store, stateDir) {
  return {
    store,
    stateDir,
    emitTrace() {},
    mergeSessionMetadata(sessionId, patch) {
      const current = store.getSession(sessionId);
      return store.updateSession(sessionId, { metadata: { ...current.metadata, ...patch } });
    }
  };
}

function withReviewerEnv(run) {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.RAW_AGENT_EVOLVING = '1';
  process.env.RAW_AGENT_EVOLVING_REVIEWER = '1';
  process.env.RAW_AGENT_EVOLVING_EMBEDDINGS = '0';
  delete process.env.RAW_AGENT_EVOLVING_FEEDBACK_DELTA;
  delete process.env.RAW_AGENT_API_KEY;
  delete process.env.RAW_AGENT_BASE_URL;
  delete process.env.RAW_AGENT_MODEL_NAME;
  const restore = () => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  };
  return Promise.resolve()
    .then(run)
    .finally(restore);
}

function flushReviews() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('matchesNegativeCondition ignores empty text, stopwords, and a single token', () => {
  assert.equal(matchesNegativeCondition(null, 'oauth token'), false);
  assert.equal(matchesNegativeCondition(undefined, 'oauth token'), false);
  assert.equal(matchesNegativeCondition('   ', 'oauth token'), false);
  assert.equal(matchesNegativeCondition('production database', ''), false);
  assert.equal(matchesNegativeCondition('production database', '   '), false);
  assert.equal(matchesNegativeCondition('when', 'when the user asks about oauth'), false);
  assert.equal(matchesNegativeCondition('the user', 'the user asks about oauth'), false);
  assert.equal(matchesNegativeCondition('oauth', 'oauth token refresh'), false);
  assert.equal(matchesNegativeCondition('production database migration', 'graphql subscription backlog'), false);
  assert.equal(
    matchesNegativeCondition('kubernetes rollback windows', 'windows desktop installer'),
    false
  );
  assert.equal(matchesNegativeCondition('not for production', 'production deploy tonight'), false);
});

test('matchesNegativeCondition hits phrases, two tokens, and exact clauses', () => {
  assert.equal(
    matchesNegativeCondition('production database migration', 'run production database migration tonight'),
    true
  );
  assert.equal(
    matchesNegativeCondition('kubernetes rollback', 'please kubernetes cluster rollback now'),
    true
  );
  assert.equal(
    matchesNegativeCondition('not for production', 'skip this, not for production environments'),
    true
  );
});

test('applicableContextMismatches requires a specific clause with no overlap', () => {
  assert.equal(applicableContextMismatches(null, 'graphql subscription backlog'), false);
  assert.equal(applicableContextMismatches('oauth token refresh', ''), false);
  assert.equal(applicableContextMismatches('oauth', 'graphql subscription backlog'), false);
  assert.equal(
    applicableContextMismatches('oauth token refresh', 'graphql subscription backlog'),
    true
  );
  assert.equal(
    applicableContextMismatches('oauth token refresh', 'fix the oauth token refresh'),
    false
  );
});

test('formatAdvisoryFromCases shows the negative boundary', () => {
  const shown = formatAdvisoryFromCases(
    [advisoryCase({ notApplicableWhen: ' production database migration ' })],
    'tools: boom'
  );
  assert.match(shown, /Not applicable when: production database migration/);
  assert.match(shown, /When: oauth token refresh/);
  const hidden = formatAdvisoryFromCases([advisoryCase({ notApplicableWhen: '   ' })], 'tools: boom');
  assert.equal(hidden.includes('Not applicable when'), false);
});

test('recall filters negative matches before topK and leaves their recall_count unchanged', (t) => {
  const { store } = openStore(t, 'ppeng-guard-recall-');
  const ac = store.getAgentCaseStore();
  const excluded = insertCase(store, {
    taskFingerprint: 'oauth token refresh',
    whatWorked: 'rotated the oauth token',
    notApplicableWhen: 'production database migration',
    confidence: 0.95
  });
  const keptHigh = insertCase(store, {
    taskFingerprint: 'oauth token cache',
    whatWorked: 'warmed the oauth token cache',
    confidence: 0.7
  });
  const stopword = insertCase(store, {
    taskFingerprint: 'oauth token clock',
    whatWorked: 'fixed oauth token clock skew',
    notApplicableWhen: 'when',
    confidence: 0.6
  });
  const single = insertCase(store, {
    taskFingerprint: 'oauth token nonce',
    whatWorked: 'rotated the oauth token nonce',
    notApplicableWhen: 'oauth',
    confidence: 0.55
  });
  const keptLow = insertCase(store, {
    taskFingerprint: 'oauth token audit',
    whatWorked: 'audited oauth token scopes',
    confidence: 0.4
  });
  const query = {
    agentId: 'agent_guard',
    namespace: null,
    keywords: ['oauth', 'token'],
    queryText: 'oauth token during production database migration',
    limit: 2
  };
  const top = recallAgentCases(ac, query, null).map((row) => row.id);
  assert.deepEqual(top, [keptHigh.id, stopword.id]);
  const all = recallAgentCases(ac, { ...query, limit: 8 }, null);
  const ids = all.map((row) => row.id);
  assert.equal(ids.includes(excluded.id), false);
  assert.deepEqual(ids, [keptHigh.id, stopword.id, single.id, keptLow.id]);
  for (const row of all) ac.incrementRecall(row.id);
  assert.equal(ac.getById(excluded.id).recallCount, 0);
  assert.equal(ac.getById(keptHigh.id).recallCount, 1);
  assert.equal(ac.getById(keptLow.id).recallCount, 1);
});

test('recall also excludes a negative match that arrives only through abort keywords or embeddings', (t) => {
  const { store } = openStore(t, 'ppeng-guard-recall-embed-');
  const ac = store.getAgentCaseStore();
  const byKeyword = insertCase(store, {
    taskFingerprint: 'invoice export',
    whatWorked: 'paged the invoice export',
    notApplicableWhen: 'deadlock retry storm',
    confidence: 0.8
  });
  const byEmbedding = insertCase(store, {
    taskFingerprint: 'graphql subscription backlog',
    whatWorked: 'debounced resolver updates',
    notApplicableWhen: 'production database migration',
    embedding: [1, 0, 0],
    confidence: 0.9
  });
  const kept = insertCase(store, {
    taskFingerprint: 'invoice pipeline',
    whatWorked: 'oauth token refresh was fixed',
    embedding: [0, 1, 0],
    confidence: 0.5
  });
  const keywordRows = recallAgentCases(ac, {
    agentId: 'agent_guard',
    namespace: null,
    keywords: ['deadlock', 'retry', 'storm'],
    queryText: 'invoice export',
    limit: 5
  }, null);
  assert.equal(keywordRows.some((row) => row.id === byKeyword.id), false);

  const embeddedRows = recallAgentCases(ac, {
    agentId: 'agent_guard',
    namespace: null,
    keywords: ['oauth'],
    queryText: 'oauth token production database migration',
    limit: 5
  }, [1, 0, 0]);
  assert.equal(embeddedRows.some((row) => row.id === byEmbedding.id), false);
  assert.equal(embeddedRows.some((row) => row.id === kept.id), true);
});

test('positive feedback bumps active cases and skips missing, archived, negative, and mismatched ones', (t) => {
  const { store } = openStore(t, 'ppeng-guard-feedback-');
  const env = { RAW_AGENT_EVOLVING: '1' };
  const active = insertCase(store, {
    taskFingerprint: 'oauth token refresh',
    applicableWhen: 'oauth token refresh',
    notApplicableWhen: 'production database migration',
    confidence: 0.4
  });
  const archived = insertCase(store, { taskFingerprint: 'archived case', confidence: 0.4 });
  store.getAgentCaseStore().setStatus(archived.id, 'archived');
  const legacy = store.createSession({
    title: 'legacy',
    mode: 'chat',
    agentId: 'agent_guard',
    metadata: { evolvingPendingCaseIds: [active.id, archived.id, 'case_missing'] }
  });
  applyEvolvingPositiveFeedback(env, store, legacy.id);
  near(confidenceOf(store, active.id), 0.46);
  near(confidenceOf(store, archived.id), 0.4);
  assert.deepEqual(store.getSession(legacy.id).metadata.evolvingPendingCaseIds, []);

  const blocked = insertCase(store, {
    taskFingerprint: 'schema change',
    applicableWhen: 'schema change window',
    notApplicableWhen: 'production database migration',
    confidence: 0.4
  });
  const mismatched = insertCase(store, {
    taskFingerprint: 'oauth token refresh',
    applicableWhen: 'oauth token refresh',
    confidence: 0.4
  });
  const triggerOnly = insertCase(store, {
    taskFingerprint: 'billing export',
    signals: { trigger: 'oauth token refresh' },
    confidence: 0.4
  });
  const matched = insertCase(store, {
    taskFingerprint: 'graphql subscription backlog',
    applicableWhen: 'graphql subscription backlog',
    confidence: 0.4
  });
  const judged = store.createSession({
    title: 'judged',
    mode: 'chat',
    agentId: 'agent_guard',
    metadata: { evolvingPendingCaseIds: [blocked.id, mismatched.id, triggerOnly.id, matched.id] }
  });
  applyEvolvingPositiveFeedback(env, store, judged.id, undefined, {
    queryText: 'run production database migration tonight',
    turnContext: 'graphql subscription backlog',
    trigger: 'graphql subscription backlog'
  });
  near(confidenceOf(store, blocked.id), 0.4);
  near(confidenceOf(store, mismatched.id), 0.4);
  near(confidenceOf(store, triggerOnly.id), 0.4);
  near(confidenceOf(store, matched.id), 0.46);
  assert.deepEqual(store.getSession(judged.id).metadata.evolvingPendingCaseIds, []);

  const onlyBlocked = store.createSession({
    title: 'cleared',
    mode: 'chat',
    agentId: 'agent_guard',
    metadata: { evolvingPendingCaseIds: [blocked.id] }
  });
  applyEvolvingPositiveFeedback(env, store, onlyBlocked.id, 0.06, {
    queryText: 'production database migration'
  });
  near(confidenceOf(store, blocked.id), 0.4);
  assert.deepEqual(store.getSession(onlyBlocked.id).metadata.evolvingPendingCaseIds, []);
});

test('one terminal turn keeps the first background review outcome', async (t) => {
  const { dir, store } = openStore(t, 'ppeng-guard-review-');
  const session = store.createSession({ title: 'review', mode: 'chat', agentId: 'general' });
  store.appendMessage(session.id, 'user', [{ type: 'text', text: 'plan the migration' }]);
  store.appendMessage(session.id, 'assistant', [{ type: 'text', text: 'migration plan ready' }]);
  const env = {
    RAW_AGENT_EVOLVING: '1',
    RAW_AGENT_EVOLVING_REVIEWER: '1',
    RAW_AGENT_EVOLVING_EMBEDDINGS: '0'
  };
  const input = {
    stateDir: dir,
    sessionId: session.id,
    agentId: 'general'
  };
  scheduleBackgroundCaseReview(store, env, { ...input, outcome: 'failure', signals: { reason: 'tools' } });
  scheduleBackgroundCaseReview(store, env, { ...input, outcome: 'success' });
  const turnKey = caseReviewTurnKey(store, session.id);
  assert.equal(backgroundCaseReviewAlreadyScheduled(session.id, turnKey), true);
  assert.equal(backgroundCaseReviewLaunchCount(session.id), 1);
  assert.equal(backgroundCaseReviewScheduledOutcome(session.id), 'failure');

  scheduleBackgroundCaseReview(store, { RAW_AGENT_EVOLVING: '0' }, { ...input, outcome: 'partial' });
  assert.equal(backgroundCaseReviewLaunchCount(session.id), 1);

  store.appendMessage(session.id, 'user', [{ type: 'text', text: 'next question about graphql' }]);
  store.appendMessage(session.id, 'assistant', [{ type: 'text', text: 'next answer' }]);
  scheduleBackgroundCaseReview(store, env, { ...input, outcome: 'partial' });
  assert.equal(backgroundCaseReviewLaunchCount(session.id), 2);
  assert.equal(backgroundCaseReviewScheduledOutcome(session.id), 'partial');
  await flushReviews();
});

test('handleTurnCompletion does not schedule a second success review or bump excluded cases', async (t) => {
  await withReviewerEnv(async () => {
    const { dir, store } = openStore(t, 'ppeng-guard-complete-');
    const blocked = insertCase(store, {
      sessionId: 'pending',
      agentId: 'general',
      taskFingerprint: 'schema change',
      notApplicableWhen: 'production database migration',
      confidence: 0.4
    });
    const open = insertCase(store, {
      sessionId: 'pending',
      agentId: 'general',
      taskFingerprint: 'graphql subscription backlog',
      applicableWhen: 'graphql subscription backlog',
      confidence: 0.4
    });
    const session = store.createSession({
      title: 'complete',
      mode: 'chat',
      agentId: 'general',
      metadata: { evolvingPendingCaseIds: [blocked.id, open.id] }
    });
    store.appendMessage(session.id, 'user', [{ type: 'text', text: 'please run the production database migration tonight' }]);
    store.appendMessage(session.id, 'assistant', [{ type: 'text', text: 'shipped the change' }]);
    scheduleBackgroundCaseReview(store, process.env, {
      stateDir: dir,
      sessionId: session.id,
      agentId: 'general',
      outcome: 'failure',
      signals: { trigger: 'tools' }
    });
    const updated = await handleTurnCompletion(hostFor(store, dir), store.getSession(session.id), { id: 'general' });
    assert.equal(updated.status, 'idle');
    assert.equal(backgroundCaseReviewLaunchCount(session.id), 1);
    assert.equal(backgroundCaseReviewScheduledOutcome(session.id), 'failure');
    near(confidenceOf(store, blocked.id), 0.4);
    near(confidenceOf(store, open.id), 0.46);
    assert.deepEqual(store.getSession(session.id).metadata.evolvingPendingCaseIds, []);

    const solo = store.createSession({ title: 'solo', mode: 'chat', agentId: 'general' });
    store.appendMessage(solo.id, 'user', [{ type: 'text', text: 'hello from the next session' }]);
    store.appendMessage(solo.id, 'assistant', [{ type: 'text', text: 'hello back' }]);
    await handleTurnCompletion(hostFor(store, dir), store.getSession(solo.id), { id: 'general' });
    assert.equal(backgroundCaseReviewLaunchCount(solo.id), 1);
    assert.equal(backgroundCaseReviewScheduledOutcome(solo.id), 'success');

    process.env.RAW_AGENT_EVOLVING_REVIEWER = '0';
    const quiet = store.createSession({ title: 'quiet', mode: 'chat', agentId: 'general' });
    store.appendMessage(quiet.id, 'user', [{ type: 'text', text: 'quiet user' }]);
    store.appendMessage(quiet.id, 'assistant', [{ type: 'text', text: 'quiet assistant' }]);
    await handleTurnCompletion(hostFor(store, dir), store.getSession(quiet.id), { id: 'general' });
    assert.equal(backgroundCaseReviewLaunchCount(quiet.id), 0);
    await flushReviews();
  });
});
