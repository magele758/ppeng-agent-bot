import assert from 'node:assert/strict';
import test from 'node:test';

import { evaluateUsdBudget, sumSessionCostsUsd } from '../dist/orchestrator/budget-guard.js';

test('the USD budget blocks at and above the cap and allows uncapped runs [AC:rsibench-budget-enforcement#AC-1]', () => {
  assert.deepEqual(evaluateUsdBudget({ scope: 'orchestration', maxCostUsd: 1.25, spentCostUsd: 1.25 }), {
    exceeded: true,
    maxCostUsd: 1.25,
    spentCostUsd: 1.25,
    reason: 'orchestration budget exceeded: $1.2500 >= $1.2500'
  });
  assert.deepEqual(evaluateUsdBudget({ scope: 'swarm', maxCostUsd: 1.25, spentCostUsd: 1.5 }), {
    exceeded: true,
    maxCostUsd: 1.25,
    spentCostUsd: 1.5,
    reason: 'swarm budget exceeded: $1.5000 >= $1.2500'
  });
  assert.deepEqual(evaluateUsdBudget({ scope: 'swarm', maxCostUsd: 1.25, spentCostUsd: 1 }), {
    exceeded: false,
    maxCostUsd: 1.25,
    spentCostUsd: 1
  });
  assert.equal(evaluateUsdBudget({ scope: 'swarm', maxCostUsd: 1, spentCostUsd: 0.99999 }).exceeded, false);

  for (const maxCostUsd of [undefined, null, 0, -1, NaN, Infinity, -Infinity]) {
    assert.deepEqual(evaluateUsdBudget({ scope: 'swarm', maxCostUsd, spentCostUsd: 2 }), {
      exceeded: false,
      maxCostUsd: null,
      spentCostUsd: 2
    });
  }
  for (const spentCostUsd of [undefined, null, -1, NaN, Infinity, -Infinity]) {
    assert.deepEqual(evaluateUsdBudget({ scope: 'orchestration', maxCostUsd: 1.25, spentCostUsd }), {
      exceeded: false,
      maxCostUsd: 1.25,
      spentCostUsd: 0
    });
  }
});

test('session cost aggregation sums finite nonnegative numbers and ignores malformed values [AC:rsibench-budget-enforcement#AC-2]', () => {
  const sessions = [
    { metadata: { usageCostUsd: 0.5 } },
    null,
    undefined,
    {},
    { metadata: {} },
    { metadata: { usageCostUsd: null } },
    { metadata: { usageCostUsd: NaN } },
    { metadata: { usageCostUsd: Infinity } },
    { metadata: { usageCostUsd: -Infinity } },
    { metadata: { usageCostUsd: -10 } },
    { metadata: { usageCostUsd: '2.5' } },
    { metadata: { usageCostUsd: true } },
    { metadata: { usageCostUsd: { value: 2 } } },
    { metadata: { usageCostUsd: 0 } },
    { metadata: { usageCostUsd: 1.25 } }
  ];

  assert.equal(sumSessionCostsUsd(sessions), 1.75);
  assert.equal(sumSessionCostsUsd([]), 0);
  const largeCost = { metadata: { usageCostUsd: Number.MAX_VALUE } };
  assert.equal(sumSessionCostsUsd([largeCost, largeCost]), Number.MAX_VALUE);
});
