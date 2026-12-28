import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveSessionContextWindowTokens } from '../dist/runtime/context-window-resolve.js';

const DEFAULT_FALLBACK = 131_072;

test('uses catalog adapter.contextWindow above or below 131k when env override is unset and falls back otherwise [AC:rsibench-kernel-telemetry-budget#AC-2]', () => {
  assert.equal(resolveSessionContextWindowTokens({ contextWindow: 200_000 }, {}, DEFAULT_FALLBACK), 200_000);
  assert.equal(resolveSessionContextWindowTokens({ contextWindow: 1_000_000 }, {}, DEFAULT_FALLBACK), 1_000_000);
  assert.equal(resolveSessionContextWindowTokens({ contextWindow: 32_768 }, {}, DEFAULT_FALLBACK), 32_768);
  assert.equal(resolveSessionContextWindowTokens({ contextWindow: 1024 }, {}, DEFAULT_FALLBACK), 1024);

  assert.equal(resolveSessionContextWindowTokens(undefined, {}, DEFAULT_FALLBACK), DEFAULT_FALLBACK);
  assert.equal(resolveSessionContextWindowTokens({}, {}, DEFAULT_FALLBACK), DEFAULT_FALLBACK);
  assert.equal(resolveSessionContextWindowTokens({ contextWindow: undefined }, {}, DEFAULT_FALLBACK), DEFAULT_FALLBACK);
  assert.equal(resolveSessionContextWindowTokens({ contextWindow: 0 }, {}, DEFAULT_FALLBACK), DEFAULT_FALLBACK);
  assert.equal(resolveSessionContextWindowTokens({ contextWindow: -4096 }, {}, DEFAULT_FALLBACK), DEFAULT_FALLBACK);
  assert.equal(resolveSessionContextWindowTokens({ contextWindow: 1023 }, {}, DEFAULT_FALLBACK), DEFAULT_FALLBACK);
  assert.equal(resolveSessionContextWindowTokens({ contextWindow: 65_536.5 }, {}, DEFAULT_FALLBACK), DEFAULT_FALLBACK);
  assert.equal(resolveSessionContextWindowTokens({ contextWindow: Number.NaN }, {}, DEFAULT_FALLBACK), DEFAULT_FALLBACK);
  assert.equal(resolveSessionContextWindowTokens({ contextWindow: Number.POSITIVE_INFINITY }, {}, DEFAULT_FALLBACK), DEFAULT_FALLBACK);
  assert.equal(resolveSessionContextWindowTokens({ contextWindow: Number.MAX_SAFE_INTEGER + 1 }, {}, DEFAULT_FALLBACK), DEFAULT_FALLBACK);
});

test('prefers explicit RAW_AGENT_MODEL_CONTEXT_TOKENS positive integer over adapter.contextWindow and ignores invalid env values', () => {
  assert.equal(
    resolveSessionContextWindowTokens({ contextWindow: 200_000 }, { RAW_AGENT_MODEL_CONTEXT_TOKENS: '64000' }, DEFAULT_FALLBACK),
    64_000
  );
  assert.equal(
    resolveSessionContextWindowTokens({ contextWindow: 32_768 }, { RAW_AGENT_MODEL_CONTEXT_TOKENS: ' 262144 ' }, DEFAULT_FALLBACK),
    262_144
  );
  assert.equal(
    resolveSessionContextWindowTokens(undefined, { RAW_AGENT_MODEL_CONTEXT_TOKENS: '4096' }, DEFAULT_FALLBACK),
    4096
  );

  for (const raw of ['', '   ', '0', '-4096', '0.5', '32000.5', '64000abc', 'Infinity', 'NaN', '9007199254740993']) {
    assert.equal(
      resolveSessionContextWindowTokens({ contextWindow: 200_000 }, { RAW_AGENT_MODEL_CONTEXT_TOKENS: raw }, DEFAULT_FALLBACK),
      200_000,
      `expected invalid env value ${JSON.stringify(raw)} to fall through to adapter.contextWindow`
    );
    assert.equal(
      resolveSessionContextWindowTokens(undefined, { RAW_AGENT_MODEL_CONTEXT_TOKENS: raw }, DEFAULT_FALLBACK),
      DEFAULT_FALLBACK,
      `expected invalid env value ${JSON.stringify(raw)} to fall through to fallbackMaxTokens`
    );
  }
});
