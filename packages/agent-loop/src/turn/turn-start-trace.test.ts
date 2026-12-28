import { describe, expect, it } from 'vitest';
import { turnStartTraceData } from './turn-start-trace.js';

describe('turn start execution log', () => {
  it('names the model and the tools offered this turn [AC:execution-log-analysis#AC-7]', () => {
    expect(turnStartTraceData({
      turn: 2,
      adapterName: 'openai-compatible',
      modelName: 'gpt-test',
      promptCacheKey: 'ppeng:s1:abc',
      toolNames: ['read_file', 'bash'],
    })).toEqual({
      turn: 2,
      adapter: 'openai-compatible',
      model: 'gpt-test',
      promptCacheKey: 'ppeng:s1:abc',
      tools: ['read_file', 'bash'],
    });
  });

  it('omits an empty model name and an empty cache key', () => {
    expect(turnStartTraceData({
      turn: 0,
      adapterName: 'heuristic',
      toolNames: [],
    })).toEqual({ turn: 0, adapter: 'heuristic', tools: [] });
  });

  it('includes stablePrefixHash when provided and omits it when absent or empty [AC:rsibench-kernel-telemetry-budget#AC-1]', () => {
    const withHash = turnStartTraceData({
      turn: 3,
      adapterName: 'openai-compatible',
      modelName: 'gpt-test',
      promptCacheKey: 'ppeng:s1:abc',
      stablePrefixHash: 'a3f1c2d09e7b4581',
      toolNames: ['read_file'],
    });
    expect(withHash).toEqual({
      turn: 3,
      adapter: 'openai-compatible',
      model: 'gpt-test',
      promptCacheKey: 'ppeng:s1:abc',
      stablePrefixHash: 'a3f1c2d09e7b4581',
      tools: ['read_file'],
    });

    const withoutHash = turnStartTraceData({
      turn: 3,
      adapterName: 'openai-compatible',
      modelName: 'gpt-test',
      promptCacheKey: 'ppeng:s1:abc',
      toolNames: ['read_file'],
    });
    expect('stablePrefixHash' in withoutHash).toBe(false);
    expect(withoutHash).toEqual({
      turn: 3,
      adapter: 'openai-compatible',
      model: 'gpt-test',
      promptCacheKey: 'ppeng:s1:abc',
      tools: ['read_file'],
    });

    const withEmptyHash = turnStartTraceData({
      turn: 3,
      adapterName: 'openai-compatible',
      stablePrefixHash: '',
      toolNames: [],
    });
    expect('stablePrefixHash' in withEmptyHash).toBe(false);
    expect(withEmptyHash).toEqual({
      turn: 3,
      adapter: 'openai-compatible',
      tools: [],
    });
  });
});
