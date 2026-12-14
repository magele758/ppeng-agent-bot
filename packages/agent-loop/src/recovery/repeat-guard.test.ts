import { describe, expect, it, vi } from 'vitest';
import {
  applyRepeatGuard,
  classifyModelTier,
  DEFAULT_REPEAT_GUARD_MODE,
  loopGuardStopReason,
  modelIdentity,
  parseRepeatGuardMode,
  repeatLimitsActive,
  resolveRepeatGuardMode,
  type RepeatGuardMode,
} from './repeat-guard.js';
import { formatRiskAdvisory, RiskEngine } from './risk-engine.js';

const CONTENT =
  'repeat detection: same tool-call content in 2 consecutive tool rounds (read_file, grep_files)';

describe('repeat guard model tier', () => {
  it('treats heuristic and small names as weak, and unknown names as strong [AC:loop-guard-model-switch#AC-1] [AC:loop-guard-model-switch#AC-2]', () => {
    const weak = [
      { adapterName: 'heuristic' },
      { providerKind: 'heuristic' },
      { modelName: 'heuristic' },
      { providerId: '__heuristic__' },
      { modelName: 'gpt-4o-mini' },
      { modelName: 'GPT-4o-Mini' },
      { modelName: 'gemini-2.5-flash' },
      { modelName: 'claude-3-haiku-20240307' },
      { modelName: 'o3-mini' },
      { modelName: 'gpt-5-nano' },
      { modelName: 'small' },
      { modelName: 'gemini-lite' },
    ];
    for (const identity of weak) {
      expect(classifyModelTier(identity), JSON.stringify(identity)).toBe('weak');
    }

    const strong = [
      { modelName: 'gpt-4o', adapterName: 'openai-compatible' },
      { modelName: 'gpt-4.1' },
      { modelName: 'gpt-5' },
      { modelName: 'claude-opus-4-5' },
      { modelName: 'claude-sonnet-4' },
      { modelName: 'gemini-2.5-pro' },
      { modelName: 'grok-4' },
      { modelName: 'o1-preview' },
      { modelName: 'o3' },
      { modelName: 'my-private-model' },
      { modelName: 'flashlight' },
      { modelName: 'admini' },
      { adapterName: 'stub' },
      {},
      { modelName: 'gpt-4o', providerId: 'heuristic', adapterName: 'openai-compatible' },
    ];
    for (const identity of strong) {
      expect(classifyModelTier(identity), JSON.stringify(identity)).toBe('strong');
    }

    expect(
      classifyModelTier(
        modelIdentity({
          adapterName: 'openai-compatible',
          metadata: { modelOverride: { providerId: 'openai', modelId: 'gpt-4o-mini' } },
        })
      )
    ).toBe('weak');
    expect(parseRepeatGuardMode('nope')).toBeUndefined();
    expect(DEFAULT_REPEAT_GUARD_MODE).toBe('weak');
  });

  it('keeps a weak-model content repeat under the default [AC:loop-guard-model-switch#AC-1]', () => {
    const decision = applyRepeatGuard({
      identity: { adapterName: 'heuristic' },
      decision: { abort: true, reason: CONTENT },
    });
    expect(decision.abort).toBe(true);
    expect(loopGuardStopReason(decision.abort ? decision.reason : '')).toBe('repeat_detection');
  });

  it('drops a strong-model content repeat under the default [AC:loop-guard-model-switch#AC-2]', () => {
    const decision = applyRepeatGuard({
      store: { getDaemonControl: () => undefined },
      identity: { modelName: 'gpt-4o', adapterName: 'openai-compatible' },
      decision: { abort: true, reason: CONTENT },
    });
    expect(decision).toEqual({ abort: false });
    expect(repeatLimitsActive('weak', 'strong')).toBe(false);
  });

  it('applies content repeats to strong models when the saved mode is all [AC:loop-guard-model-switch#AC-3]', () => {
    const store = {
      getDaemonControl: (key: string) => (key === 'loop_settings' ? { repeatGuard: 'all' } : undefined),
    };
    expect(resolveRepeatGuardMode(store)).toBe('all');
    const decision = applyRepeatGuard({
      store,
      identity: { modelName: 'claude-sonnet-4' },
      decision: { abort: true, reason: CONTENT },
    });
    expect(decision.abort).toBe(true);
  });

  it('drops content repeats for weak models when the saved mode is off [AC:loop-guard-model-switch#AC-4]', () => {
    const store = {
      getDaemonControl: (key: string) => (key === 'loop_settings' ? { repeatGuard: 'off' } : undefined),
    };
    const decision = applyRepeatGuard({
      store,
      identity: { adapterName: 'heuristic' },
      decision: { abort: true, reason: CONTENT },
    });
    expect(decision).toEqual({ abort: false });
    expect(repeatLimitsActive('off', 'weak')).toBe(false);
  });

  it('honors an explicit repeat mode without reading daemon settings [AC:semantic-tool-repeat-guard#AC-3]', () => {
    const store = { getDaemonControl: vi.fn(() => ({ repeatGuard: 'off' })) };
    const decision = { abort: true, reason: CONTENT } as const;
    const identity = { modelName: 'gpt-4o' };
    expect(resolveRepeatGuardMode(store, 'weak')).toBe('weak');
    expect(applyRepeatGuard({ store, identity, decision, overrideMode: 'all' })).toEqual(decision);
    store.getDaemonControl.mockReturnValue({ repeatGuard: 'all' });
    expect(applyRepeatGuard({ store, identity, decision, overrideMode: 'weak' })).toEqual({ abort: false });
    expect(applyRepeatGuard({
      store,
      identity: { modelName: 'gpt-4o-mini' },
      decision,
      overrideMode: 'off',
    })).toEqual({ abort: false });
    expect(store.getDaemonControl).not.toHaveBeenCalled();
  });

  it('falls back to the saved or default repeat mode after an invalid override [AC:semantic-tool-repeat-guard#AC-3]', () => {
    const invalidMode = 'invalid' as RepeatGuardMode;
    expect(resolveRepeatGuardMode({ getDaemonControl: () => ({ repeatGuard: 'all' }) }, invalidMode)).toBe('all');
    expect(resolveRepeatGuardMode(undefined, invalidMode)).toBe('weak');
  });

  it('drops repeated assistant prose when repeat detection is off [AC:tool-loop-same-call#AC-3]', () => {
    const decision = applyRepeatGuard({
      store: { getDaemonControl: () => ({ repeatGuard: 'off' }) },
      identity: { adapterName: 'heuristic' },
      decision: { abort: true, reason: 'repeated model output (100% identical fingerprint in last 4 turns)' },
    });
    expect(decision).toEqual({ abort: false });
  });

  it('still aborts a tool-failure streak when repeat detection is off [AC:conversation-loop-defaults#AC-6]', () => {
    const decision = applyRepeatGuard({
      store: {
        getDaemonControl: () => ({ repeatGuard: 'off' }),
      },
      identity: { adapterName: 'heuristic' },
      decision: { abort: true, reason: 'tool "read_file" failed 3 times in a row' },
    });
    expect(decision.abort).toBe(true);
    expect(loopGuardStopReason(decision.abort ? decision.reason : '')).toBe('tool_loop');
  });
});

describe('risk engine error buckets', () => {
  it('tracks alternating failures and clears only the successful tool’s signatures [AC:semantic-tool-repeat-guard#AC-3]', () => {
    const engine = new RiskEngine({ toolErrorStreakThreshold: 2 });
    const tick = { iteration: 1, iterationLimit: 20 };

    for (let count = 0; count < 2; count++) {
      engine.observeTool({ toolName: 'read', success: false, errorMessage: 'permission denied' });
      engine.observeTool({ toolName: 'read_more', success: false, errorMessage: 'not found' });
      engine.observeTool({ toolName: 'read', success: false, errorMessage: 'not found' });
    }

    const errorSignal = (signature: string) => ({
      type: 'tool_error_streak',
      magnitude: 2,
      meta: { signature },
    });
    expect(engine.tick(tick).signals).toEqual(expect.arrayContaining([
      errorSignal('read::permission denied'),
      errorSignal('read_more::not found'),
      errorSignal('read::not found'),
    ]));

    engine.observeTool({ toolName: 'read', success: true });
    expect(engine.tick(tick).signals).toEqual([errorSignal('read_more::not found')]);
    engine.reset();
    expect(engine.tick(tick).signals).toEqual([]);
  });

  it('bounds error buckets to 32 recent signatures and normalizes whitespace [AC:semantic-tool-repeat-guard#AC-3]', () => {
    const engine = new RiskEngine({ toolErrorStreakThreshold: 1 });
    const message = 'x'.repeat(78);
    for (let count = 0; count < 32; count++) {
      engine.observeTool({ toolName: `tool_${count}`, success: false, errorMessage: `  ${message}\n  12` });
    }
    engine.observeTool({ toolName: 'tool_0', success: false, errorMessage: `${message} 13` });
    engine.observeTool({ toolName: 'tool_32', success: false, errorMessage: 'bad input' });

    const { reason, signals } = engine.tick({ iteration: 1, iterationLimit: 20 });
    expect(signals).toHaveLength(32);
    expect(signals).toContainEqual({
      type: 'tool_error_streak',
      magnitude: 2,
      meta: { signature: `tool_0::${message} 1` },
    });
    expect(signals.some((signal) => signal.meta?.signature === `tool_1::${message} 1`)).toBe(false);
    expect(reason).toBe('tool_error_streak');
    expect(formatRiskAdvisory(signals)).toContain('Change strategy first');
  });
});
