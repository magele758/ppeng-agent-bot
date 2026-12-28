import { describe, it, expect } from 'vitest';
import {
  estimateUsageCostUsd,
  mergeCostUsd,
  resolveModelPrice,
  DEFAULT_MODEL_PRICES,
  type TokenPricePerMillion,
} from './token-cost.js';
import type { TokenUsage } from '../types.js';

// Helper: minimal valid TokenUsage
const usage = (inputTokens: number, outputTokens: number, extra: Partial<TokenUsage> = {}): TokenUsage => ({
  inputTokens,
  outputTokens,
  totalTokens: inputTokens + outputTokens,
  requests: 1,
  ...extra,
});

const CONTEMPORARY_MODEL_PRICES: Array<[string, TokenPricePerMillion]> = [
  // OpenAI
  ['gpt-4.1-mini', { input: 0.4, output: 1.6, cachedInput: 0.1 }],
  ['gpt-4.1-nano', { input: 0.1, output: 0.4, cachedInput: 0.025 }],
  ['gpt-5', { input: 1.25, output: 10, cachedInput: 0.125 }],
  ['gpt-5-mini', { input: 0.25, output: 2, cachedInput: 0.025 }],
  ['gpt-5-nano', { input: 0.05, output: 0.4, cachedInput: 0.005 }],
  ['gpt-5.5', { input: 5, output: 30, cachedInput: 0.5 }],
  ['gpt-5.6', { input: 4, output: 20, cachedInput: 0.4 }],
  ['gpt-6.1', { input: 2, output: 10, cachedInput: 0.1 }],
  ['gpt-6.2', { input: 2, output: 10, cachedInput: 0.1 }],
  ['o3', { input: 2, output: 8, cachedInput: 0.5 }],
  ['o3-mini', { input: 1.1, output: 4.4, cachedInput: 0.55 }],
  ['o4-mini', { input: 1.1, output: 4.4, cachedInput: 0.275 }],
  // Anthropic
  ['claude-opus-4', { input: 15, output: 75, cachedInput: 1.5 }],
  ['claude-opus-5', { input: 4, output: 20, cachedInput: 0.4 }],
  ['claude-sonnet-5', { input: 2, output: 10, cachedInput: 0.1 }],
  ['claude-3-5-haiku', { input: 0.8, output: 4, cachedInput: 0.08 }],
  ['claude-sonnet-4-5-20250929', { input: 3, output: 15, cachedInput: 0.3 }],
  // Google
  ['gemini-2.5-pro', { input: 1.25, output: 10, cachedInput: 0.125 }],
  ['gemini-2.5-flash', { input: 0.3, output: 2.5, cachedInput: 0.03 }],
  ['gemini-3', { input: 2, output: 10, cachedInput: 0.2 }],
  ['gemini-4', { input: 3, output: 15, cachedInput: 0.3 }],
  // DeepSeek
  ['deepseek-v3', { input: 0.27, output: 1.1, cachedInput: 0.07 }],
  ['deepseek-v4', { input: 0.6, output: 2.4, cachedInput: 0.15 }],
  ['deepseek-v4-flash', { input: 0.15, output: 0.6, cachedInput: 0.04 }],
  ['deepseek-r1', { input: 0.55, output: 2.19, cachedInput: 0.14 }],
  ['deepseek-chat', { input: 0.27, output: 1.1, cachedInput: 0.07 }],
  ['deepseek-reasoner', { input: 0.55, output: 2.19, cachedInput: 0.14 }],
  // Kimi / GLM / Grok / Qwen
  ['kimi-k2', { input: 0.55, output: 2.2, cachedInput: 0.14 }],
  ['kimi-k3', { input: 0.3, output: 14, cachedInput: 0.075 }],
  ['glm-4', { input: 0.6, output: 2.2, cachedInput: 0.11 }],
  ['glm-5', { input: 1, output: 3.2, cachedInput: 0.2 }],
  ['grok-3', { input: 3, output: 15, cachedInput: 0.75 }],
  ['grok-4', { input: 2, output: 6, cachedInput: 0.5 }],
  ['qwen3', { input: 0.4, output: 1.6, cachedInput: 0.1 }],
  ['qwen4', { input: 1.5, output: 4.5, cachedInput: 0.25 }],
];

describe('token-cost', () => {
  describe('resolveModelPrice', () => {
    it('returns known gpt-4o price', () => {
      const { price } = resolveModelPrice('gpt-4o');
      expect(price.input).toBe(2.5);
      expect(price.output).toBe(10);
    });

    it('returns default price for unknown model', () => {
      const { price } = resolveModelPrice('unknown-model-xyz');
      expect(price.input).toBe(DEFAULT_MODEL_PRICES.default!.input);
      expect(price.output).toBe(DEFAULT_MODEL_PRICES.default!.output);
    });

    it('returns a non-empty model key', () => {
      const { model } = resolveModelPrice('gpt-4o');
      expect(typeof model).toBe('string');
      expect(model.length).toBeGreaterThan(0);
    });

    it('uses env JSON override when set', () => {
      const env = { RAW_AGENT_TOKEN_PRICE_JSON: JSON.stringify({ default: { input: 99, output: 199 } }) };
      const { price } = resolveModelPrice('anything', env);
      expect(price.input).toBe(99);
      expect(price.output).toBe(199);
    });

    it('[AC:rsibench-token-cost#AC-1] prefers exact match and longest segmented prefix', () => {
      expect(resolveModelPrice('gpt-4.1-mini').price).toEqual({
        input: 0.4,
        output: 1.6,
        cachedInput: 0.1,
      });
      expect(resolveModelPrice('gpt-4.1-mini-2025-04-14').price).toEqual({
        input: 0.4,
        output: 1.6,
        cachedInput: 0.1,
      });
      expect(resolveModelPrice('gpt-4.1-nano').price).toEqual({
        input: 0.1,
        output: 0.4,
        cachedInput: 0.025,
      });
      expect(resolveModelPrice('gpt-5-mini').price).toEqual({
        input: 0.25,
        output: 2,
        cachedInput: 0.025,
      });
      expect(resolveModelPrice('deepseek-v4-flash-0731').price).toEqual({
        input: 0.15,
        output: 0.6,
        cachedInput: 0.04,
      });
    });

    it.each(['gpt-4.10', 'gpt-50', 'o30', 'qwen30b'])(
      '[AC:rsibench-token-cost#AC-1] enforces segment boundaries for %s',
      (model) => {
        expect(resolveModelPrice(model).price).toEqual(DEFAULT_MODEL_PRICES.default);
      }
    );

    it.each([
      'gpt',
      'gpt-4',
      '4',
      'o',
      'mini',
      'sonnet',
      'claude',
      'grok',
      'deepseek',
      '__proto__',
      'constructor',
      'toString',
    ])('[AC:rsibench-token-cost#AC-1] avoids reverse short-string and prototype matching for %s', (model) => {
      expect(resolveModelPrice(model).price).toEqual(DEFAULT_MODEL_PRICES.default);
    });

    it.each(CONTEMPORARY_MODEL_PRICES)(
      '[AC:rsibench-token-cost#AC-1] maps contemporary model %s to expected coarse reference price',
      (model, expectedPrice) => {
        expect(resolveModelPrice(model)).toEqual({ model, price: expectedPrice });
      }
    );

    it('[AC:rsibench-token-cost#AC-1] matches date and version suffixes on valid segment boundaries', () => {
      expect(resolveModelPrice('qwen3.6-27b').price).toEqual({
        input: 0.4,
        output: 1.6,
        cachedInput: 0.1,
      });
      expect(resolveModelPrice('grok-4.7').price).toEqual({
        input: 2,
        output: 6,
        cachedInput: 0.5,
      });
      expect(resolveModelPrice('claude-3-5-haiku-20241022').price).toEqual({
        input: 0.8,
        output: 4,
        cachedInput: 0.08,
      });
      expect(resolveModelPrice('o3-2025-04-16').price).toEqual({
        input: 2,
        output: 8,
        cachedInput: 0.5,
      });
      expect(resolveModelPrice('o4-mini-high').price).toEqual({
        input: 1.1,
        output: 4.4,
        cachedInput: 0.275,
      });
    });

    it.each<[string, string, TokenPricePerMillion]>([
      ['codex/gpt-6.2-sol', 'codex/gpt-6.2-sol', { input: 2, output: 10, cachedInput: 0.1 }],
      ['magpie/grok/grok-4.7@500k', 'magpie/grok/grok-4.7@500k', { input: 2, output: 6, cachedInput: 0.5 }],
      ['openrouter/openai/gpt-4o-mini', 'openrouter/openai/gpt-4o-mini', { input: 0.15, output: 0.6, cachedInput: 0.075 }],
      ['anthropic/claude-opus-4', 'anthropic/claude-opus-4', { input: 15, output: 75, cachedInput: 1.5 }],
      ['google/gemini-4-hydrogen', 'google/gemini-4-hydrogen', { input: 3, output: 15, cachedInput: 0.3 }],
      ['deepseek-ai/deepseek-v3', 'deepseek-ai/deepseek-v3', { input: 0.27, output: 1.1, cachedInput: 0.07 }],
      ['@org/gpt-5', '@org/gpt-5', { input: 1.25, output: 10, cachedInput: 0.125 }],
      ['  CODEX/GPT-6.2-SOL  ', 'codex/gpt-6.2-sol', { input: 2, output: 10, cachedInput: 0.1 }],
    ])(
      '[AC:rsibench-token-cost#AC-2] handles provider prefix, context suffix, and normalization for %s',
      (inputModel, expectedModel, expectedPrice) => {
        expect(resolveModelPrice(inputModel)).toEqual({
          model: expectedModel,
          price: expectedPrice,
        });
      }
    );

    it('[AC:rsibench-token-cost#AC-2] falls back to env.RAW_AGENT_MODEL_NAME when model is undefined or whitespace', () => {
      const env = { RAW_AGENT_MODEL_NAME: 'codex/gpt-6.2-sol' };
      expect(resolveModelPrice(undefined, env)).toEqual({
        model: 'codex/gpt-6.2-sol',
        price: { input: 2, output: 10, cachedInput: 0.1 },
      });
      expect(resolveModelPrice('   ', env)).toEqual({
        model: 'codex/gpt-6.2-sol',
        price: { input: 2, output: 10, cachedInput: 0.1 },
      });
    });

    it('[AC:rsibench-token-cost#AC-2] prioritizes exact match over longest segmented prefix in RAW_AGENT_TOKEN_PRICE_JSON', () => {
      const env = {
        RAW_AGENT_TOKEN_PRICE_JSON: JSON.stringify({
          'gpt-4.1': { input: 9, output: 19 },
          'gpt-4.1-mini': { input: 1, output: 2 },
        }),
      };
      expect(resolveModelPrice('gpt-4.1-mini', env).price).toEqual({ input: 1, output: 2 });
      expect(resolveModelPrice('gpt-4.1-mini-2025-04-14', env).price).toEqual({ input: 1, output: 2 });
      expect(resolveModelPrice('codex/gpt-4.1-mini@200k', env).price).toEqual({ input: 1, output: 2 });
      expect(resolveModelPrice('gpt-4.1-turbo', env).price).toEqual({ input: 9, output: 19 });
      expect(resolveModelPrice('gpt-4.10', env).price).toEqual({ input: 3, output: 15 });
      expect(resolveModelPrice('gpt', env).price).toEqual({ input: 3, output: 15 });
    });

    it('[AC:rsibench-token-cost#AC-2] prefers provider-qualified override over bare model override after stripping @ suffix', () => {
      const env = {
        RAW_AGENT_TOKEN_PRICE_JSON: JSON.stringify({
          'magpie/grok/grok-4.7': { input: 5, output: 15 },
          'grok-4.7': { input: 4, output: 12 },
        }),
      };
      expect(resolveModelPrice('magpie/grok/grok-4.7@500k', env)).toEqual({
        model: 'magpie/grok/grok-4.7@500k',
        price: { input: 5, output: 15 },
      });
    });

    it('[AC:rsibench-token-cost#AC-2] normalizes uppercase keys in RAW_AGENT_TOKEN_PRICE_JSON', () => {
      const env = {
        RAW_AGENT_TOKEN_PRICE_JSON: JSON.stringify({
          'GPT-4.1-MINI': { input: 7, output: 14 },
        }),
      };
      expect(resolveModelPrice('gpt-4.1-mini', env)).toEqual({
        model: 'gpt-4.1-mini',
        price: { input: 7, output: 14 },
      });
    });

    it.each([
      '{not-json',
      JSON.stringify([{ input: 1, output: 2 }]),
      'null',
      '42',
      JSON.stringify({ 'gpt-4o': null }),
      JSON.stringify({ 'gpt-4o': { input: 1 } }),
      JSON.stringify({ 'gpt-4o': { input: '1', output: 2 } }),
      JSON.stringify({ 'gpt-4o': { input: -1, output: 2 } }),
      JSON.stringify({ 'gpt-4o': { input: 1, output: -2 } }),
      JSON.stringify({ 'gpt-4o': { input: 1, output: 2, cachedInput: -0.5 } }),
      JSON.stringify({ 'gpt-4o': { input: 1, output: 2, cachedInput: null } }),
      JSON.stringify({ 'gpt-4o': { input: 1, output: 2, cachedInput: '0.5' } }),
      '{"gpt-4o":{"input":1e309,"output":2}}',
      '{"__proto__":{"input":1,"output":2}}',
    ])(
      '[AC:rsibench-token-cost#AC-2] safely ignores malformed RAW_AGENT_TOKEN_PRICE_JSON (%s)',
      (rawJson) => {
        expect(resolveModelPrice('gpt-4o', { RAW_AGENT_TOKEN_PRICE_JSON: rawJson }).price).toEqual(
          DEFAULT_MODEL_PRICES['gpt-4o']
        );
      }
    );

    it('[AC:rsibench-token-cost#AC-2] uses env default fallback for unknown models with no exact or prefix match', () => {
      const env = {
        RAW_AGENT_TOKEN_PRICE_JSON: JSON.stringify({
          'gpt-4.1-mini': { input: 1, output: 2 },
          default: { input: 11, output: 22 },
        }),
      };
      expect(resolveModelPrice('unknown-model-xyz', env)).toEqual({
        model: 'unknown-model-xyz',
        price: { input: 11, output: 22 },
      });
    });

    it('[AC:rsibench-token-cost#AC-2] matches trailing colon tag overrides such as openai/gpt-4o-mini:free', () => {
      const env = {
        RAW_AGENT_TOKEN_PRICE_JSON: JSON.stringify({
          'gpt-4o-mini': { input: 0.5, output: 1.5, cachedInput: 0.1 },
        }),
      };
      expect(resolveModelPrice('openai/gpt-4o-mini:free', env)).toEqual({
        model: 'openai/gpt-4o-mini:free',
        price: { input: 0.5, output: 1.5, cachedInput: 0.1 },
      });
      expect(resolveModelPrice('openai/gpt-4o-mini:free')).toEqual({
        model: 'openai/gpt-4o-mini:free',
        price: { input: 0.15, output: 0.6, cachedInput: 0.075 },
      });
    });
  });

  describe('estimateUsageCostUsd', () => {
    it('calculates input cost proportional to tokens', () => {
      const cost = estimateUsageCostUsd(usage(1_000_000, 0), 'gpt-4o');
      expect(cost.usd).toBeCloseTo(2.5, 2);
    });

    it('calculates output cost proportional to tokens', () => {
      const cost = estimateUsageCostUsd(usage(0, 1_000_000), 'gpt-4o');
      expect(cost.usd).toBeCloseTo(10, 2);
    });

    it('returns the resolved model name in result', () => {
      const cost = estimateUsageCostUsd(usage(1000, 500), 'gpt-4o');
      expect(typeof cost.model).toBe('string');
      expect(cost.usd).toBeGreaterThanOrEqual(0);
    });

    it('charges cached tokens at lower rate than uncached', () => {
      const withCache = estimateUsageCostUsd(
        usage(10000, 0, { cachedInputTokens: 10000 }),
        'gpt-4o'
      );
      const withoutCache = estimateUsageCostUsd(usage(10000, 0), 'gpt-4o');
      expect(withCache.usd).toBeLessThan(withoutCache.usd);
    });

    it('returns zero for zero tokens', () => {
      const cost = estimateUsageCostUsd(usage(0, 0), 'gpt-4o');
      expect(cost.usd).toBe(0);
    });

    it('[AC:rsibench-token-cost#AC-2] computes exact cached/uncached USD for provider-prefixed and @-suffixed models', () => {
      const codexCost = estimateUsageCostUsd(
        usage(1_000_000, 200_000, { cachedInputTokens: 400_000 }),
        'codex/gpt-6.2-sol'
      );
      expect(codexCost).toEqual({
        model: 'codex/gpt-6.2-sol',
        price: { input: 2, output: 10, cachedInput: 0.1 },
        usd: 3.24,
      });

      const grokCost = estimateUsageCostUsd(
        usage(1_000_000, 500_000, { cachedInputTokens: 200_000 }),
        'magpie/grok/grok-4.7@500k'
      );
      expect(grokCost).toEqual({
        model: 'magpie/grok/grok-4.7@500k',
        price: { input: 2, output: 6, cachedInput: 0.5 },
        usd: 4.7,
      });
    });
  });

  describe('mergeCostUsd', () => {
    it('sums two defined costs', () => {
      expect(mergeCostUsd(0.05, 0.03)).toBeCloseTo(0.08, 5);
    });

    it('returns b when a is undefined', () => {
      expect(mergeCostUsd(undefined, 0.03)).toBeCloseTo(0.03, 5);
    });

    it('returns a when b is undefined', () => {
      expect(mergeCostUsd(0.05, undefined)).toBeCloseTo(0.05, 5);
    });

    it('returns undefined when both undefined', () => {
      expect(mergeCostUsd(undefined, undefined)).toBeUndefined();
    });
  });
});
