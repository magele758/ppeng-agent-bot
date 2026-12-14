import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LIVE_GOAL_STRATEGIES,
  LIVE_TASK_MODES,
  cancelGoalBody,
  liveGoalItems,
  liveGoalStripSummary,
  retargetGoalBody,
  shouldKeepOptimisticUserOnClear,
  shouldShowParentThinkingMood,
  type BotGoalView,
} from './bot-goals.ts';

function goal(partial: Partial<BotGoalView> & Pick<BotGoalView, 'id' | 'status'>): BotGoalView {
  return {
    title: partial.id,
    progress: '',
    evidence: [],
    priority: 0,
    budgetUsd: 0,
    costUsd: 0,
    attempts: 0,
    ...partial,
  };
}

test('liveGoalItems keeps active child goals and sorts by seq then priority', () => {
  const items = liveGoalItems([
    goal({ id: 'done', status: 'completed', seq: 1, priority: 0 }),
    goal({ id: 'review', status: 'pending_review', seq: 2, priority: 0 }),
    goal({ id: 'late', status: 'running', seq: 3, priority: 1 }),
    goal({ id: 'second', status: 'queued', seq: 1, priority: 5 }),
    goal({ id: 'first', status: 'paused', seq: 1, priority: 1 }),
    goal({ id: 'tied', status: 'waiting', seq: 1, priority: 1 }),
    goal({ id: 'blocked', status: 'blocked', seq: 2, priority: 9 }),
    goal({ id: 'failed', status: 'failed', seq: 0, priority: 0 }),
    goal({ id: 'cancelled', status: 'cancelled', seq: 0, priority: 0 }),
  ]);
  assert.deepEqual(items.map((item) => item.id), ['first', 'tied', 'second', 'blocked', 'late']);
});

test('liveGoalItems puts missing seq after numbered goals without reordering equal keys', () => {
  const items = liveGoalItems([
    goal({ id: 'plain', status: 'running', priority: 2 }),
    goal({ id: 'numbered', status: 'queued', seq: 4, priority: 8 }),
    goal({ id: 'plain-sooner', status: 'running', priority: 1 }),
  ]);
  assert.deepEqual(items.map((item) => item.id), ['numbered', 'plain-sooner', 'plain']);
});

test('retargetGoalBody trims partial updates and keeps the expected revision', () => {
  assert.deepEqual(retargetGoalBody({
    sessionId: '  sess-1  ',
    expectedRevision: 4,
    desiredTaskMode: '  fast  ',
    strategy: '   ',
    criteriaText: '',
    steer: '  ',
  }), {
    sessionId: 'sess-1',
    action: 'retarget',
    expectedRevision: 4,
    desiredTaskMode: 'fast',
  });
});

test('retargetGoalBody sends a pure steer without restart fields', () => {
  assert.deepEqual(retargetGoalBody({
    sessionId: 'sess',
    expectedRevision: 2,
    steer: '  先看延迟  ',
  }), {
    sessionId: 'sess',
    action: 'retarget',
    expectedRevision: 2,
    steer: '先看延迟',
  });
});

test('retargetGoalBody splits non-empty criteria lines and drops a blank patch', () => {
  assert.deepEqual(retargetGoalBody({
    sessionId: 'sess',
    criteriaText: '  单测全绿  \n\n  给出摘要 \n',
  }), {
    sessionId: 'sess',
    action: 'retarget',
    completionCriteria: ['单测全绿', '给出摘要'],
  });
  assert.equal(retargetGoalBody({ sessionId: 'sess', expectedRevision: 9, criteriaText: ' \n  \n', strategy: '  ', steer: '' }), null);
  assert.equal(retargetGoalBody({ sessionId: 'sess' }), null);
});

test('shouldShowParentThinkingMood follows the main chat stream, not background work', () => {
  assert.equal(shouldShowParentThinkingMood(false, 'thinking'), false);
  assert.equal(shouldShowParentThinkingMood(false, 'idle'), false);
  assert.equal(shouldShowParentThinkingMood(true, 'idle'), true);
  assert.equal(shouldShowParentThinkingMood(true, 'thinking'), true);
});

test('shouldKeepOptimisticUserOnClear holds the bubble until it lands, and through a steer', () => {
  assert.equal(shouldKeepOptimisticUserOnClear(false, false), true);
  assert.equal(shouldKeepOptimisticUserOnClear(true, true), true);
  assert.equal(shouldKeepOptimisticUserOnClear(true, false), true);
  assert.equal(shouldKeepOptimisticUserOnClear(false, true), false);
});

test('live strip catalogs exclude the main-bot direct strategy', () => {
  assert.equal(LIVE_GOAL_STRATEGIES.includes('direct' as never), false);
  assert.deepEqual(LIVE_TASK_MODES[0], 'auto');
  assert.equal(LIVE_GOAL_STRATEGIES.includes('factory'), true);
});

test('liveGoalStripSummary classifies active, mixed, blocked, and paused goals accurately', () => {
  assert.deepEqual(liveGoalStripSummary([goal({ id: 'a', status: 'running' })]), {
    key: 'goals.liveStripActive',
    vars: { count: 1, active: 1, blocked: 0 },
  });
  assert.deepEqual(liveGoalStripSummary([
    goal({ id: 'a', status: 'running' }),
    goal({ id: 'b', status: 'blocked' }),
  ]), {
    key: 'goals.liveStripMixed',
    vars: { count: 2, active: 1, blocked: 1 },
  });
  assert.deepEqual(liveGoalStripSummary([
    goal({ id: 'a', status: 'blocked' }),
    goal({ id: 'b', status: 'paused' }),
  ]), {
    key: 'goals.liveStripBlocked',
    vars: { count: 2, active: 0, blocked: 1 },
  });
  assert.deepEqual(liveGoalStripSummary([goal({ id: 'a', status: 'paused' })]), {
    key: 'goals.liveStripOpen',
    vars: { count: 1, active: 0, blocked: 0 },
  });
  assert.deepEqual(cancelGoalBody('  sess-9  '), { sessionId: 'sess-9', action: 'cancel' });
});
