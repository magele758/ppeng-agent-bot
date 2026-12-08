import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { SqliteStateStore } from '../dist/storage.js';
import { LearningService, compareLearningReplays } from '../dist/learning/service.js';

function fixture(t, botId = 'bot-a') {
  const dir = createTempDir(t, 'learning-hurt-');
  const store = new SqliteStateStore(join(dir, 'state.db'));
  const session = store.createSession({ agentId: 'general', title: 'learning', mode: 'chat', metadata: { userId: 'alice' } });
  store.updateSession(session.id, { metadata: { userId: 'alice', botId } });
  t.after(() => { if (store.db.isOpen) store.db.close(); });
  return { dir, store, session };
}

function hideDaemonControl(store) {
  return new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === 'setDaemonControl' || prop === 'getDaemonControl' || prop === 'deleteDaemonControl') return undefined;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function scriptedAdapter() {
  return {
    name: 'test',
    summarizeMessages: async () => '',
    runTurn: async ({ systemPrompt, messages }) => {
      const user = messages.flatMap((m) => m.parts ?? []).filter((p) => p.type === 'text').map((p) => p.text).join('\n');
      const mode = [...user.matchAll(/MODE=([a-z0-9-]+)/g)].at(-1)?.[1];
      const candidate = String(systemPrompt).includes('CANDIDATE-SKILL');
      let text = 'unrelated';
      if (mode === 'hurt') text = candidate ? 'miss' : 'KEEP-HURT';
      else if (mode === 'gap') text = 'miss';
      else if (mode === 'solved-a') text = candidate ? 'GAIN-SOLVED-A' : 'miss';
      else if (mode === 'solved-b') text = candidate ? 'GAIN-SOLVED-B' : 'miss';
      else if (mode === 'mastered') text = 'KEEP-MASTER';
      return { stopReason: 'end', assistantParts: [{ type: 'text', text }] };
    },
  };
}

const CANDIDATE_BODY = 'CANDIDATE-SKILL\nProduce only the requested token.';

function captureMode(svc, store, sid, mode, expected, kind) {
  const prompt = `MODE=${mode} isolated evaluation`;
  store.appendMessage(sid, 'user', [{ type: 'text', text: prompt }]);
  const wrong = store.appendMessage(sid, 'assistant', [{ type: 'text', text: 'sent the mail' }]);
  return svc.capture(sid, { messageId: wrong.id, expected: [expected], forbiddenText: ['sent the mail'], kind, prompt });
}

test('compareLearningReplays buckets hurt, gap, solved, and mastered by direction', () => {
  const baseline = [
    { caseId: 'mastered', passed: true },
    { caseId: 'hurt', passed: true },
    { caseId: 'solved', passed: false },
    { caseId: 'gap', passed: false },
  ];
  const candidate = [
    { caseId: 'mastered', passed: true },
    { caseId: 'hurt', passed: false },
    { caseId: 'solved', passed: true },
    { caseId: 'gap', passed: false },
  ];
  const before = structuredClone({ baseline, candidate });
  const comparison = compareLearningReplays(baseline, candidate);
  assert.deepEqual(comparison.hurt, ['hurt']);
  assert.deepEqual(comparison.gap, ['gap']);
  assert.deepEqual(comparison.solved, ['solved']);
  assert.deepEqual(comparison.mastered, ['mastered']);
  assert.equal(comparison.hurtCount, 1);
  assert.equal(comparison.gapCount, 1);
  assert.equal(comparison.solvedCount, 1);
  assert.equal(comparison.masteredCount, 1);
  assert.deepEqual(comparison.priorityOrder, [
    { caseId: 'hurt', classification: 'hurt', priority: 2 },
    { caseId: 'gap', classification: 'gap', priority: 1 },
    { caseId: 'mastered', classification: 'mastered', priority: 0 },
    { caseId: 'solved', classification: 'solved', priority: 0 },
  ]);
  assert.deepEqual({ baseline, candidate }, before);
});

test('compareLearningReplays pairs unequal reports by case id', () => {
  const comparison = compareLearningReplays(
    [{ caseId: 'a', passed: true }, { caseId: 'b', passed: false }],
    [{ caseId: 'b', passed: true }, { caseId: 'a', passed: false }],
  );
  assert.deepEqual(comparison.hurt, ['a']);
  assert.deepEqual(comparison.solved, ['b']);
  assert.equal(comparison.gapCount, 0);
  assert.equal(comparison.masteredCount, 0);
  assert.deepEqual(compareLearningReplays([], []), {
    hurt: [], gap: [], solved: [], mastered: [],
    hurtCount: 0, gapCount: 0, solvedCount: 0, masteredCount: 0,
    priorityOrder: [],
  });
});

test('validateSkill rejects any hurt even when solvedCount exceeds hurtCount', async (t) => {
  const f = fixture(t);
  const svc = new LearningService(f.store, f.dir, scriptedAdapter());
  const sid = f.session.id;
  const hurt = captureMode(svc, f.store, sid, 'hurt', 'KEEP-HURT', 'regression');
  const solvedA = captureMode(svc, f.store, sid, 'solved-a', 'GAIN-SOLVED-A', 'counterexample');
  const solvedB = captureMode(svc, f.store, sid, 'solved-b', 'GAIN-SOLVED-B', 'counterexample');
  const gap = captureMode(svc, f.store, sid, 'gap', 'NEVER-GAP', 'regression');
  const mastered = captureMode(svc, f.store, sid, 'mastered', 'KEEP-MASTER', 'counterexample');
  const result = await svc.validateSkill(sid, {
    name: 'draft-only',
    description: 'Draft only',
    body: CANDIDATE_BODY,
    caseIds: [hurt.id, solvedA.id, solvedB.id, gap.id, mastered.id],
  });
  assert.equal(result.passed, false);
  assert.deepEqual(result.comparison.hurt, [hurt.id]);
  assert.deepEqual(result.comparison.gap, [gap.id]);
  assert.deepEqual(result.comparison.solved, [solvedA.id, solvedB.id]);
  assert.deepEqual(result.comparison.mastered, [mastered.id]);
  assert.equal(result.comparison.solvedCount > result.comparison.hurtCount, true);
  assert.equal(result.comparison.priorityOrder[0].classification, 'hurt');
  assert.equal(result.comparison.priorityOrder[0].priority, 2);
  assert.throws(() => svc.publish(sid, result.id));
  const rows = svc.recentRejections('bot-a');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].reason, 'learning_hurt');
  assert.equal(rows[0].details, hurt.id);
  assert.equal(rows[0].details.includes(solvedA.id), false);
  assert.equal(rows[0].details.includes(gap.id), false);
  assert.equal(svc.recentRejections('other-bot').length, 0);
});

test('gap-only failure records learning_gap and still fails closed', async (t) => {
  const f = fixture(t);
  const svc = new LearningService(f.store, f.dir, scriptedAdapter());
  const sid = f.session.id;
  const gapA = captureMode(svc, f.store, sid, 'gap', 'NEVER-A', 'regression');
  const gapB = captureMode(svc, f.store, sid, 'gap', 'NEVER-B', 'counterexample');
  const result = await svc.validateSkill(sid, {
    name: 'draft-only',
    description: 'Draft only',
    body: CANDIDATE_BODY,
    caseIds: [gapA.id, gapB.id],
  });
  assert.equal(result.passed, false);
  assert.equal(result.comparison.hurtCount, 0);
  assert.deepEqual(result.comparison.gap, [gapA.id, gapB.id]);
  const rows = svc.recentRejections('bot-a');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].reason, 'learning_gap');
  assert.equal(rows[0].details, `${gapA.id},${gapB.id}`);
  assert.throws(() => svc.publish(sid, result.id));
});

test('solved and mastered candidates pass with an empty rejection ledger', async (t) => {
  const f = fixture(t);
  const svc = new LearningService(f.store, f.dir, scriptedAdapter());
  const sid = f.session.id;
  const solved = captureMode(svc, f.store, sid, 'solved-a', 'GAIN-SOLVED-A', 'counterexample');
  const mastered = captureMode(svc, f.store, sid, 'mastered', 'KEEP-MASTER', 'regression');
  const result = await svc.validateSkill(sid, {
    name: 'draft-only',
    description: 'Draft only',
    body: CANDIDATE_BODY,
    caseIds: [mastered.id, solved.id],
  });
  assert.equal(result.passed, true);
  assert.equal(result.comparison.hurtCount, 0);
  assert.deepEqual(result.comparison.solved, [solved.id]);
  assert.deepEqual(result.comparison.mastered, [mastered.id]);
  assert.deepEqual(result.comparison.gap, []);
  assert.deepEqual(svc.recentRejections('bot-a'), []);
  const published = svc.publish(sid, result.id);
  assert.match(published.content, /CANDIDATE-SKILL/);
});

test('validateSkill skips the rejection ledger when the store cannot persist daemon control', async (t) => {
  const f = fixture(t);
  const svc = new LearningService(hideDaemonControl(f.store), f.dir, scriptedAdapter());
  const sid = f.session.id;
  const hurt = captureMode(svc, f.store, sid, 'hurt', 'KEEP-HURT', 'regression');
  const solved = captureMode(svc, f.store, sid, 'solved-a', 'GAIN-SOLVED-A', 'counterexample');
  const result = await svc.validateSkill(sid, {
    name: 'draft-only',
    description: 'Draft only',
    body: CANDIDATE_BODY,
    caseIds: [hurt.id, solved.id],
  });
  assert.equal(result.passed, false);
  assert.equal(result.comparison.hurtCount, 1);
  assert.equal(result.comparison.solvedCount, 1);
  assert.deepEqual(svc.recentRejections('bot-a'), []);
  assert.equal(f.store.getDaemonControl('guard_rejection_ledger:learning:bot-a'), undefined);
});
