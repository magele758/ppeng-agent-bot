import test from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, mkdirSync, openSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { applyPlanEvent, commitVersionedPlan, loadPlanState, planStatePath, savePlanState } from '../dist/tools/plan-tools.js';

test('plan: submit → confirm → start → complete', () => {
  const submitted = applyPlanEvent(null, { type: 'submit', analysis: 'do it', steps: ['a', 'b'] });
  assert.equal(submitted.ok, true);
  assert.equal(submitted.state.confirmed, false);
  const confirmed = applyPlanEvent(submitted.state, { type: 'confirm' });
  assert.equal(confirmed.ok, true);
  const started = applyPlanEvent(confirmed.state, { type: 'start', stepIndex: 1 });
  assert.equal(started.ok, true);
  assert.equal(started.state.steps[0].status, 'in_progress');
  const done = applyPlanEvent(started.state, { type: 'complete', stepIndex: 1, result: 'ok' });
  assert.equal(done.ok, true);
  assert.equal(done.state.steps[0].status, 'completed');
});

test('plan: 非法转移', () => {
  assert.equal(applyPlanEvent(null, { type: 'confirm' }).ok, false);
  const submitted = applyPlanEvent(null, { type: 'submit', analysis: 'x', steps: ['a', 'b'] });
  assert.equal(applyPlanEvent(submitted.state, { type: 'start', stepIndex: 1 }).ok, false);
  const confirmed = applyPlanEvent(submitted.state, { type: 'confirm' });
  assert.equal(applyPlanEvent(confirmed.state, { type: 'complete', stepIndex: 1 }).ok, false);
  const started = applyPlanEvent(confirmed.state, { type: 'start', stepIndex: 1 });
  assert.equal(applyPlanEvent(started.state, { type: 'start', stepIndex: 2 }).ok, false);
  assert.match(applyPlanEvent(started.state, { type: 'start', stepIndex: 2 }).error, /仍在进行中/);
  const failed = applyPlanEvent(started.state, { type: 'fail', stepIndex: 1, error: 'boom' });
  assert.equal(failed.ok, true);
  assert.equal(applyPlanEvent(failed.state, { type: 'complete', stepIndex: 1 }).ok, false);
});

test('plan: submit 步骤数量', () => {
  assert.equal(applyPlanEvent(null, { type: 'submit', analysis: 'x', steps: ['only'] }).ok, false);
  assert.equal(
    applyPlanEvent(null, { type: 'submit', analysis: 'x', steps: Array.from({ length: 11 }, (_, i) => `s${i}`) }).ok,
    false
  );
});

function pendingPlan(analysis) {
  return {
    analysis,
    steps: [
      { title: 'a', status: 'pending' },
      { title: 'b', status: 'pending' },
    ],
    confirmed: false,
  };
}

test('plan lock: evicts a stale lock and serializes concurrent writes', async (t) => {
  const sessionId = 'session-1';
  const staleDir = createTempDir(t, 'plan-lock-stale-');
  const lock = `${planStatePath(staleDir, sessionId)}.lock`;
  mkdirSync(join(staleDir, 'plans'), { recursive: true });
  writeFileSync(lock, '');
  const staleAt = new Date(Date.now() - 20_000);
  utimesSync(lock, staleAt, staleAt);
  const started = performance.now();
  await savePlanState(staleDir, sessionId, pendingPlan('from-stale'));
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 500, `stale plan lock eviction took ${elapsed}ms`);
  assert.equal(statSync(lock, { throwIfNoEntry: false }), undefined);
  assert.equal((await loadPlanState(staleDir, sessionId)).analysis, 'from-stale');

  const heldDir = createTempDir(t, 'plan-lock-held-');
  const heldLock = `${planStatePath(heldDir, sessionId)}.lock`;
  mkdirSync(join(heldDir, 'plans'), { recursive: true });
  const fd = openSync(heldLock, 'wx');
  let settled = false;
  const pending = savePlanState(heldDir, sessionId, pendingPlan('after-release')).then(() => {
    settled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(settled, false);
  assert.equal(await loadPlanState(heldDir, sessionId), null);
  closeSync(fd);
  unlinkSync(heldLock);
  await Promise.race([
    pending,
    new Promise((_, reject) => setTimeout(() => reject(new Error('plan lock waiter did not proceed after release')), 1_500)),
  ]);
  assert.equal((await loadPlanState(heldDir, sessionId)).analysis, 'after-release');
  assert.equal(statSync(heldLock, { throwIfNoEntry: false }), undefined);

  const raceDir = createTempDir(t, 'plan-lock-race-');
  await Promise.all([0, 1, 2, 3].map((writer) => savePlanState(raceDir, sessionId, pendingPlan(`writer-${writer}`))));
  const raced = await loadPlanState(raceDir, sessionId);
  assert.match(raced.analysis, /^writer-[0-3]$/);
  assert.equal(raced.steps.length, 2);
  assert.equal(statSync(`${planStatePath(raceDir, sessionId)}.lock`, { throwIfNoEntry: false }), undefined);
});

test('plan lock: concurrent stale-lock evictors admit exactly one versioned winner', async (t) => {
  const sessionId = 'session-evict-race';
  for (let round = 0; round < 5; round += 1) {
    const dir = createTempDir(t, `plan-evict-race-${round}-`);
    const lock = `${planStatePath(dir, sessionId)}.lock`;
    mkdirSync(join(dir, 'plans'), { recursive: true });
    writeFileSync(lock, '');
    const staleAt = new Date(Date.now() - 20_000);
    utimesSync(lock, staleAt, staleAt);
    const results = await Promise.all(
      [0, 1, 2, 3, 4, 5].map((writer) =>
        commitVersionedPlan(dir, sessionId, pendingPlan(`evictor-${writer}`), {
          expectedOldVersion: 0,
          newVersion: 1,
        }),
      ),
    );
    const winners = results.filter((entry) => entry.ok);
    const conflicts = results.filter((entry) => !entry.ok);
    assert.equal(winners.length, 1, `round ${round}: expected 1 winner, got ${winners.length}`);
    assert.equal(conflicts.length, 5);
    assert.ok(conflicts.every((entry) => entry.conflict && entry.currentVersion === 1));
    assert.equal(statSync(lock, { throwIfNoEntry: false }), undefined);
    assert.equal(statSync(`${lock}.evict`, { throwIfNoEntry: false }), undefined);
  }
});
