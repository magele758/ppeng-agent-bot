/**
 * Trajectory Handoff v2.3 — delivery-mapping regression tests.
 *
 * Issue #516: kernel `done` is local completion only, NOT delivery success.
 * The states answered, capped, failed, cancelled, timed_out, and
 * awaiting_coordinator must NEVER map to "implement delivery success".
 *
 * These tests verify the semantic contract between the handoff state machine
 * and the delivery pipeline without touching packages/core/src/quality/gate.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

// Import from the built dist so the test matches what core actually sees.
import {
  isTerminal,
  isSuspended,
  isActive,
  ALL_STATES,
  createInitialKernelState,
  applyTransition,
} from '../../../packages/agent-loop/dist/index.js';
import {
  evaluateSwarmDelivery,
  kernelStateIsDeliverySuccess,
} from '../dist/trajectory-handoff/swarm-entry.js';

// ============================================================================
// Helpers
// ============================================================================

/**
 * States that must never be treated as delivery success.
 * Includes all terminal states except done would be misuse, and the suspend state.
 */
const NON_DELIVERY_STATES = [
  'answered',
  'capped',
  'failed',
  'cancelled',
  'timed_out',
  'awaiting_coordinator',
];

function passedReport(extra = {}) {
  return {
    passed: true,
    summary: 'verified',
    checks: [{ criterion: 'correct output', passed: true, evidence: ['read-1'] }],
    ...extra,
  };
}

function boundEvidence(overrides = {}) {
  return {
    planVersion: 3,
    verifiedPlanVersion: 3,
    taskScope: 'task-1',
    verifiedTaskScope: 'task-1',
    available: true,
    ...overrides,
  };
}

function fullDeliveryInput(kernelState, extra = {}) {
  return {
    report: passedReport(),
    kernelState,
    evidence: boundEvidence(),
    gateInvoked: true,
    ...extra,
  };
}

// ============================================================================
// Tests
// ============================================================================

test('no handoff state maps to implement delivery success [AC:delivery-mapping#DM-1]', () => {
  for (const state of ALL_STATES) {
    assert.equal(
      kernelStateIsDeliverySuccess(state),
      false,
      `State "${state}" must not map to implement delivery success`
    );
  }
});

test('answered is terminal and must not map to delivery success [AC:delivery-mapping#DM-2]', () => {
  assert.ok(isTerminal('answered'), 'answered must be terminal');
  assert.equal(kernelStateIsDeliverySuccess('answered'), false);
  assert.deepEqual(
    evaluateSwarmDelivery(fullDeliveryInput('answered')),
    { success: false, reason: 'kernel_not_delivery' }
  );
});

test('capped is terminal and must not map to delivery success [AC:delivery-mapping#DM-2]', () => {
  assert.ok(isTerminal('capped'), 'capped must be terminal');
  assert.equal(kernelStateIsDeliverySuccess('capped'), false);
  assert.deepEqual(
    evaluateSwarmDelivery(fullDeliveryInput('capped')),
    { success: false, reason: 'kernel_not_delivery' }
  );
});

test('failed is terminal and must not map to delivery success [AC:delivery-mapping#DM-2]', () => {
  assert.ok(isTerminal('failed'), 'failed must be terminal');
  assert.equal(kernelStateIsDeliverySuccess('failed'), false);
  assert.deepEqual(
    evaluateSwarmDelivery(fullDeliveryInput('failed')),
    { success: false, reason: 'kernel_not_delivery' }
  );
});

test('cancelled is terminal and must not map to delivery success [AC:delivery-mapping#DM-2]', () => {
  assert.ok(isTerminal('cancelled'), 'cancelled must be terminal');
  assert.equal(kernelStateIsDeliverySuccess('cancelled'), false);
  assert.deepEqual(
    evaluateSwarmDelivery(fullDeliveryInput('cancelled')),
    { success: false, reason: 'kernel_not_delivery' }
  );
});

test('timed_out is terminal and must not map to delivery success [AC:delivery-mapping#DM-2]', () => {
  assert.ok(isTerminal('timed_out'), 'timed_out must be terminal');
  assert.equal(kernelStateIsDeliverySuccess('timed_out'), false);
  assert.deepEqual(
    evaluateSwarmDelivery(fullDeliveryInput('timed_out')),
    { success: false, reason: 'kernel_not_delivery' }
  );
});

test('awaiting_coordinator is suspended and must not map to delivery success [AC:delivery-mapping#DM-3]', () => {
  assert.ok(isSuspended('awaiting_coordinator'), 'awaiting_coordinator must be suspended');
  assert.equal(isTerminal('awaiting_coordinator'), false, 'awaiting_coordinator is not terminal');
  assert.equal(kernelStateIsDeliverySuccess('awaiting_coordinator'), false);
  assert.deepEqual(
    evaluateSwarmDelivery(fullDeliveryInput('awaiting_coordinator')),
    { success: false, reason: 'kernel_not_delivery' }
  );
});

test('done is terminal and local completion only — not delivery success [AC:delivery-mapping#DM-4]', () => {
  assert.ok(isTerminal('done'), 'done must be terminal');
  // done is local kernel completion; it does NOT imply quality gate passed
  // or delivery artifact accepted. The delivery pipeline must run its own
  // quality gate check independently.
  assert.equal(kernelStateIsDeliverySuccess('done'), false, 'done alone must not map to delivery success');
  assert.equal(
    evaluateSwarmDelivery(fullDeliveryInput('done', { gateInvoked: false })).success,
    false,
    'done without an invoked quality gate must not succeed'
  );
  assert.equal(
    evaluateSwarmDelivery(fullDeliveryInput('done', { evidence: null })).success,
    false,
    'done without evidence must not succeed'
  );
  assert.equal(
    evaluateSwarmDelivery(fullDeliveryInput('done', { evidence: boundEvidence({ verifiedPlanVersion: 2 }) })).success,
    false,
    'done with stale evidence must not succeed'
  );
  assert.deepEqual(
    evaluateSwarmDelivery(fullDeliveryInput('done')),
    { success: true, via: 'quality_gate' }
  );
});

test('all NON_DELIVERY_STATES are accounted for in ALL_STATES [AC:delivery-mapping#DM-5]', () => {
  for (const state of NON_DELIVERY_STATES) {
    assert.ok(
      ALL_STATES.includes(state),
      `${state} must be in ALL_STATES`
    );
  }
});

test('terminal states have no outgoing edges (kernel enforces no re-entry) [AC:delivery-mapping#DM-6]', () => {
  const terminalStates = ALL_STATES.filter(isTerminal);
  for (const state of terminalStates) {
    const kernelState = {
      state,
      plan: null,
      counters: { sessionHandoffs: 0, turnHandoffs: 0 },
      enteredAt: new Date().toISOString(),
      turnNumber: 0,
    };
    // Attempting any event from a terminal state must fail.
    const result = applyTransition(kernelState, 'activate_executor');
    assert.equal(result.ok, false, `Terminal state "${state}" must reject all transitions`);
  }
});

test('active states are not delivery success [AC:delivery-mapping#DM-7]', () => {
  const activeStates = ALL_STATES.filter(isActive);
  for (const state of activeStates) {
    assert.equal(
      kernelStateIsDeliverySuccess(state),
      false,
      `Active state "${state}" must not map to delivery success`
    );
    assert.equal(
      evaluateSwarmDelivery(fullDeliveryInput(state, { gateInvoked: false })).success,
      false,
      `Active state "${state}" without an invoked quality gate must not succeed delivery`
    );
    assert.equal(
      evaluateSwarmDelivery(fullDeliveryInput(state, { evidence: null })).success,
      false,
      `Active state "${state}" without bound evidence must not succeed delivery`
    );
    assert.equal(
      evaluateSwarmDelivery(fullDeliveryInput(state, { report: { passed: false } })).success,
      false,
      `Active state "${state}" with failing quality report must not succeed delivery`
    );
  }
});

test('initial kernel state is active planner_readonly, not delivery success [AC:delivery-mapping#DM-8]', () => {
  const initial = createInitialKernelState({ now: new Date().toISOString() });
  assert.equal(initial.state, 'planner_readonly', 'initial state must be planner_readonly');
  assert.ok(isActive(initial.state), 'initial state must be active');
  assert.equal(kernelStateIsDeliverySuccess(initial.state), false);
});

test('state exhaustiveness: all states in NON_DELIVERY_STATES are non-delivery [AC:delivery-mapping#DM-9]', () => {
  // Regression guard: if new terminal states are added, this test forces
  // an explicit decision about their delivery mapping.
  const terminalStates = ALL_STATES.filter(isTerminal);
  const knownTerminals = new Set(['answered', 'done', 'capped', 'failed', 'cancelled', 'timed_out']);

  for (const state of terminalStates) {
    assert.ok(
      knownTerminals.has(state),
      `New terminal state "${state}" added without delivery-mapping review. ` +
      `Add it to knownTerminals and explicitly document its delivery mapping.`
    );
  }
  assert.equal(
    terminalStates.length,
    knownTerminals.size,
    'Terminal state count must match known set'
  );
  for (const state of NON_DELIVERY_STATES) {
    assert.equal(kernelStateIsDeliverySuccess(state), false, state);
    assert.deepEqual(
      evaluateSwarmDelivery(fullDeliveryInput(state)),
      { success: false, reason: 'kernel_not_delivery' },
      `${state} must stay non-delivery even with a passing gate and fresh evidence`
    );
  }
});
