import { describe, expect, it } from 'vitest';
import { HeuristicModelAdapter } from './model-adapters.js';

describe('HeuristicModelAdapter friendly demo replies [AC:ftue-wave1-onboarding-and-modals#AC-3]', () => {
  const adapter = new HeuristicModelAdapter();

  it('explains demo mode in plain language on greeting without internal jargon', async () => {
    const result = await adapter.runTurn({
      systemPrompt: 'sys',
      messages: [{ id: 'm1', role: 'user', parts: [{ type: 'text', text: '你好，帮我介绍一下你能做什么' }], createdAt: '2026-12-14T00:00:00Z' }],
      tools: []
    });
    const text = result.assistantParts.filter((p) => p.type === 'text').map((p) => p.text).join('');
    expect(text).toContain('演示模式');
    expect(text).toContain('配置模型');
    expect(text).not.toContain('裸 agent runtime');
  });

  it('does not misclassify words containing "hi" like "What is this?" as a greeting', async () => {
    const result = await adapter.runTurn({
      systemPrompt: 'sys',
      messages: [{ id: 'm1', role: 'user', parts: [{ type: 'text', text: 'What is this?' }], createdAt: '2026-12-14T00:00:00Z' }],
      tools: []
    });
    const text = result.assistantParts.filter((p) => p.type === 'text').map((p) => p.text).join('');
    expect(text).toContain('What is this?');
    expect(text).toContain('演示模式');
    expect(text).not.toContain('Heuristic adapter reply:');
  });
});
