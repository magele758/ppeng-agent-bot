import assert from 'node:assert/strict';
import test from 'node:test';
import {
  goalControlReceipt,
  goalControlStatusKey,
  goalControlUiEffect,
  newClientRequestId,
  nextStickyGoalId,
  selectionAfterSend,
  steerSuccessStatus,
  type GoalControlOutcome,
  type GoalControlReceiptView,
  type SteerReceiptPayload,
} from './running-goal-control.ts';

const STATUS_KEYS: Record<GoalControlOutcome, string> = {
  applied: 'play.status.goalControlApplied',
  queued: 'play.status.goalControlQueued',
  clarify: 'play.status.goalControlClarify',
  refused: 'play.status.goalControlRefused',
  status: 'play.status.goalControlStatus',
};

function receipt(outcome: GoalControlOutcome, extra: Partial<GoalControlReceiptView> = {}): GoalControlReceiptView {
  return {
    receiptId: 'msg-1',
    duplicate: false,
    usedExplicitTarget: false,
    intents: [{ kind: 'cancel', outcome }],
    residualSteer: false,
    ...extra,
  };
}

function controlPayload(outcome: GoalControlOutcome, extra: Partial<GoalControlReceiptView> = {}): SteerReceiptPayload {
  return { status: 'steered', route: 'goal_control', goalControl: receipt(outcome, extra) };
}

function echo(key: string): string {
  return key;
}

test('goal control outcomes map to status keys [AC:bot-running-goal-control#AC-1]', () => {
  for (const outcome of Object.keys(STATUS_KEYS) as GoalControlOutcome[]) {
    assert.equal(goalControlStatusKey(receipt(outcome)), STATUS_KEYS[outcome]);
  }
  const mixed = receipt('applied', {
    intents: [
      { kind: 'cancel', outcome: 'applied' },
      { kind: 'query', outcome: 'clarify' },
    ],
  });
  assert.equal(goalControlStatusKey(mixed), 'play.status.goalControlClarify');
  assert.equal(goalControlStatusKey(receipt('status', { intents: [] })), 'play.status.goalControlStatus');
  assert.equal(goalControlReceipt(controlPayload('applied'))?.receiptId, 'msg-1');
  assert.equal(goalControlReceipt({ status: 'steered' }), undefined);
  assert.equal(goalControlReceipt(null), undefined);
});

test('explicit goal target clears the sticky selection once [AC:bot-running-goal-control#AC-1]', () => {
  const explicit = controlPayload('applied', { usedExplicitTarget: true });
  assert.equal(selectionAfterSend(explicit, 'goal-b'), null);
  assert.equal(selectionAfterSend(controlPayload('applied', { usedExplicitTarget: false }), 'goal-b'), 'goal-b');
  assert.equal(selectionAfterSend({ status: 'steered' }, 'goal-b'), 'goal-b');
  assert.equal(selectionAfterSend(undefined, 'goal-b'), 'goal-b');
  assert.equal(selectionAfterSend(null, null), null);
});

test('plain steer status matches the previous branches [AC:bot-running-goal-control#AC-5]', () => {
  const cases = [
    { immediate: true, execMode: 'steering', status: 'queued', interruptPolicy: 'queue', key: 'play.status.steered' },
    { immediate: false, execMode: 'subagent', status: 'queued', interruptPolicy: 'steer', key: 'play.status.queuedSubagent' },
    { immediate: false, execMode: 'steering', status: 'steered', interruptPolicy: 'queue', key: 'play.status.steered' },
    { immediate: false, execMode: 'steering', status: 'queued', interruptPolicy: 'queue', key: 'play.status.queuedEnd' },
    { immediate: false, execMode: 'steering', status: 'queued', interruptPolicy: 'steer', key: 'play.status.queuedNext' },
  ];
  for (const row of cases) {
    const data = { status: row.status };
    assert.equal(
      steerSuccessStatus(echo, data, row),
      row.key,
    );
  }
  assert.equal(
    steerSuccessStatus(echo, controlPayload('queued'), { immediate: true, execMode: 'subagent', interruptPolicy: 'queue' }),
    'play.status.goalControlQueued',
  );
  assert.equal(
    steerSuccessStatus(echo, { status: 'steered', route: 'goal_control' }, { immediate: false, execMode: 'steering', interruptPolicy: 'steer' }),
    'play.status.steered',
  );
});

test('goal control without a residual steer clears the optimistic bubble and refreshes goals', () => {
  assert.deepEqual(goalControlUiEffect(controlPayload('applied', { residualSteer: false })), {
    refreshGoals: true,
    clearOptimistic: true,
  });
  assert.deepEqual(goalControlUiEffect({ status: 'steered', route: 'goal_control' }), {
    refreshGoals: true,
    clearOptimistic: true,
  });
  assert.deepEqual(goalControlUiEffect(controlPayload('queued', { residualSteer: true })), {
    refreshGoals: true,
    clearOptimistic: false,
  });
  assert.deepEqual(goalControlUiEffect({ status: 'steered' }), { refreshGoals: false, clearOptimistic: false });
  assert.deepEqual(goalControlUiEffect(null), { refreshGoals: false, clearOptimistic: false });
  assert.deepEqual(goalControlUiEffect(undefined), { refreshGoals: false, clearOptimistic: false });
});

test('an accepted idle bot send consumes the sticky goal once [AC:bot-running-goal-control#AC-1]', () => {
  assert.equal(nextStickyGoalId({ surface: 'bot', selectedGoalId: 'goal-b', accepted: true }), null);
  assert.equal(nextStickyGoalId({ surface: 'bot', selectedGoalId: 'goal-b', accepted: false }), 'goal-b');
  assert.equal(nextStickyGoalId({ surface: 'chat', selectedGoalId: 'goal-b', accepted: true }), 'goal-b');
  assert.equal(nextStickyGoalId({ surface: 'bot', selectedGoalId: null, accepted: true }), null);
  assert.equal(nextStickyGoalId({ surface: 'bot', selectedGoalId: '', accepted: true }), '');
});

test('client request ids are non-empty and distinct [AC:bot-running-goal-control#AC-6]', () => {
  const first = newClientRequestId();
  const second = newClientRequestId();
  assert.equal(first.length > 0, true);
  assert.equal(second.length > 0, true);
  assert.notEqual(first, second);
});
