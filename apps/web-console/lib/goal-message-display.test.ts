import assert from 'node:assert/strict';
import test from 'node:test';
import {
  A2UI_ACTION_SUBMITTED_EVENT,
  BOT_GOALS_CHANGED_EVENT,
  a2uiActionTargetsSession,
  botGoalsChangeTargetsSession,
  parseGoalDirectedMessage,
  readEventSessionId,
  stripGoalDirectedPrefix,
} from './goal-message-display.ts';

const GOAL_ID = 'goal_ee99168d-e96e-4574-ab79-beba626873a4';

test('parseGoalDirectedMessage reads a goal prefix and keeps the human body', () => {
  const parsed = parseGoalDirectedMessage(`[goal:${GOAL_ID}] 把 g2 改成等待发布`);
  assert.deepEqual(parsed, { goalRef: GOAL_ID, body: '把 g2 改成等待发布' });
  assert.deepEqual(parseGoalDirectedMessage(`  [GOAL:${GOAL_ID}]\n取消 g3`), {
    goalRef: GOAL_ID,
    body: '取消 g3',
  });
  assert.equal(parseGoalDirectedMessage('取消 g3'), undefined);
  assert.equal(parseGoalDirectedMessage('[goal:] empty ref'), undefined);
  assert.equal(parseGoalDirectedMessage('[goal:   ] blank ref'), undefined);
  assert.equal(parseGoalDirectedMessage(''), undefined);
  assert.equal(parseGoalDirectedMessage(null), undefined);
  assert.equal(parseGoalDirectedMessage(undefined), undefined);
});

test('stripGoalDirectedPrefix hides the raw goal id from optimistic bubbles', () => {
  assert.equal(stripGoalDirectedPrefix(`[goal:${GOAL_ID}] 把 g2 改成等待发布`), '把 g2 改成等待发布');
  assert.equal(stripGoalDirectedPrefix('普通消息'), '普通消息');
  assert.equal(stripGoalDirectedPrefix(`[goal:${GOAL_ID}]`), `[goal:${GOAL_ID}]`);
  assert.equal(stripGoalDirectedPrefix(`[goal:${GOAL_ID}]   `), `[goal:${GOAL_ID}]   `);
});

test('refresh events name the open session and ignore other sessions', () => {
  assert.equal(A2UI_ACTION_SUBMITTED_EVENT, 'ppeng-a2ui-action-submitted');
  assert.equal(BOT_GOALS_CHANGED_EVENT, 'ppeng-bot-goals-changed');
  assert.equal(readEventSessionId({ detail: { sessionId: 'sess-1' } }), 'sess-1');
  assert.equal(readEventSessionId({ detail: { sessionId: 12 } }), undefined);
  assert.equal(readEventSessionId({ detail: {} }), undefined);
  assert.equal(readEventSessionId(null), undefined);
  assert.equal(a2uiActionTargetsSession('sess-1', 'sess-1'), true);
  assert.equal(a2uiActionTargetsSession('sess-1', 'sess-2'), false);
  assert.equal(a2uiActionTargetsSession(undefined, 'sess-1'), false);
  assert.equal(a2uiActionTargetsSession('', null), false);
  assert.equal(botGoalsChangeTargetsSession(undefined, 'sess-1'), true);
  assert.equal(botGoalsChangeTargetsSession('', 'sess-1'), true);
  assert.equal(botGoalsChangeTargetsSession('sess-1', 'sess-1'), true);
  assert.equal(botGoalsChangeTargetsSession('sess-2', 'sess-1'), false);
});
