import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateUsageCostUsd, mergeCostUsd, resolveModelPrice } from '../dist/model/token-cost.js';

test('resolveModelPrice falls back to default', () => {
  const { price } = resolveModelPrice('unknown-model-xyz', {});
  assert.equal(price.input, 3);
  assert.equal(price.output, 15);
});

test('estimateUsageCostUsd uses cached rate', () => {
  const est = estimateUsageCostUsd(
    { inputTokens: 1_000_000, outputTokens: 0, totalTokens: 1_000_000, cachedInputTokens: 500_000, requests: 1 },
    'gpt-4o-mini',
    {}
  );
  // 500k uncached * 0.15 + 500k cached * 0.075 = 0.075 + 0.0375 = 0.1125
  assert.ok(est.usd > 0.1 && est.usd < 0.12);
});

test('mergeCostUsd sums', () => {
  assert.equal(mergeCostUsd(0.1, 0.2), 0.3);
  assert.equal(mergeCostUsd(undefined, 0.5), 0.5);
});

test('[AC:rsibench-token-cost#AC-1] re-export resolves updated default catalog with boundary-safe matching', () => {
  assert.deepEqual(resolveModelPrice('gpt-4.1-mini', {}).price, {
    input: 0.4,
    output: 1.6,
    cachedInput: 0.1
  });
  assert.deepEqual(resolveModelPrice('deepseek-v4-flash-0731', {}).price, {
    input: 0.15,
    output: 0.6,
    cachedInput: 0.04
  });
  assert.deepEqual(resolveModelPrice('claude-opus-5', {}).price, {
    input: 4,
    output: 20,
    cachedInput: 0.4
  });
  for (const model of ['gpt-4.10', 'gpt', '4']) {
    assert.deepEqual(resolveModelPrice(model, {}).price, {
      input: 3,
      output: 15
    });
  }
});

test('[AC:rsibench-token-cost#AC-2] re-export strips provider/@ suffixes and applies segmented prefix matching to env overrides', () => {
  assert.deepEqual(resolveModelPrice('codex/gpt-6.2-sol', {}).price, {
    input: 2,
    output: 10,
    cachedInput: 0.1
  });
  assert.deepEqual(resolveModelPrice('magpie/grok/grok-4.7@500k', {}).price, {
    input: 2,
    output: 6,
    cachedInput: 0.5
  });

  const env = {
    RAW_AGENT_TOKEN_PRICE_JSON: JSON.stringify({
      acme: { input: 1, output: 2 },
      'acme-pro': { input: 5, output: 10 },
      'acme-pro-max': { input: 8, output: 16 },
      'other-v1': { input: 4, output: 8 },
      default: { input: 7, output: 14 }
    })
  };
  assert.deepEqual(resolveModelPrice('acme-pro-max', env).price, { input: 8, output: 16 });
  assert.deepEqual(resolveModelPrice('vendor/acme-pro-max@1m', env).price, { input: 8, output: 16 });
  assert.deepEqual(resolveModelPrice('vendor/acme-pro-2026@500k', env).price, { input: 5, output: 10 });
  assert.deepEqual(resolveModelPrice('other-v10', env).price, { input: 7, output: 14 });
  assert.deepEqual(resolveModelPrice('other', env).price, { input: 7, output: 14 });
  assert.deepEqual(resolveModelPrice('unlisted-model', env).price, { input: 7, output: 14 });
});
