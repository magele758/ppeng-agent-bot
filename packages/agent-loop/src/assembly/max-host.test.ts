import { describe, expect, it } from 'vitest';
import { createAssembledLoop } from './create-assembled-loop.js';
import { createDefaultMemoryStore, DEFAULT_EMBED_AGENT } from './store-adapter.js';
import { shellHistoryFromFold } from '../tools/shell-policy.js';
import type { ModelAdapter, ModelTurnResult, ToolContract } from '../types.js';

function stubAdapter(
  impl: () => ModelTurnResult | Promise<ModelTurnResult>,
  identity: { name?: string; modelName?: string } = {}
): ModelAdapter {
  return {
    name: identity.name ?? 'heuristic',
    ...(identity.modelName ? { modelName: identity.modelName } : {}),
    async runTurn() {
      return impl();
    },
    async summarizeMessages() {
      return 'summary';
    },
  };
}

async function runCommand(opts: {
  name?: string;
  modelName?: string;
  repeatGuard?: 'weak' | 'all' | 'off';
  prior?: string[];
  command: string;
}) {
  const { store, surface } = createDefaultMemoryStore({ agent: DEFAULT_EMBED_AGENT });
  if (opts.repeatGuard) {
    store.getDaemonControl = (key: string) =>
      key === 'loop_settings' ? { repeatGuard: opts.repeatGuard } : undefined;
  }
  const session = surface.createSession({
    title: 't',
    mode: 'chat',
    agentId: DEFAULT_EMBED_AGENT.id,
  });
  surface.appendMessage(session.id, 'user', [{ type: 'text', text: 'hi' }]);
  for (const [i, command] of (opts.prior ?? []).entries()) {
    surface.appendMessage(session.id, 'assistant', [
      { type: 'tool_call', toolCallId: `prior-${i}`, name: 'bash', input: { command } },
    ]);
    surface.appendMessage(session.id, 'tool', [
      { type: 'tool_result', toolCallId: `prior-${i}`, name: 'bash', ok: true, content: 'ok' },
    ]);
  }
  const historyLength = shellHistoryFromFold(store.foldMessages(session.id)).length;
  let executed = 0;
  const bash: ToolContract<Record<string, unknown>> = {
    name: 'bash',
    description: 'bash',
    inputSchema: {},
    approvalMode: 'never',
    sideEffectLevel: 'none',
    execute: async () => {
      executed += 1;
      return { ok: true, content: 'ran' };
    },
  };
  let calls = 0;
  const assembled = await createAssembledLoop({
    preset: 'max',
    io: {
      store,
      tools: [bash],
      model: stubAdapter(() => {
        calls += 1;
        if (calls === 1) {
          return {
            stopReason: 'tool_use',
            assistantParts: [
              {
                type: 'tool_call',
                toolCallId: 'next',
                name: 'bash',
                input: { command: opts.command },
              },
            ],
          };
        }
        return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'done' }] };
      }, { name: opts.name, modelName: opts.modelName }),
    },
  });
  await assembled.run(session.id);
  const text = store
    .foldMessages(session.id)
    .flatMap((message) => message.parts)
    .map((part) => (part.type === 'tool_result' && typeof part.content === 'string' ? part.content : ''))
    .join('\n');
  return { text, executed, historyLength };
}

const eightLists = Array.from({ length: 8 }, (_, i) => `ls src ${i}`);
const fourSearches = ['rg a', 'rg b', 'rg c', 'rg d'];

type FoldPart = {
  type: string;
  toolCallId?: string;
  name?: string;
  ok?: boolean;
  content?: string;
};

async function runWave(opts: {
  name?: string;
  modelName?: string;
  configModelName?: string;
  loopConfigModelName?: string;
  commands: string[];
  prior?: Array<{ command: string; result?: 'ok' | 'fail' | 'none' }>;
  archivePreview?: string;
  bashContent?: string;
}) {
  const { store, surface } = createDefaultMemoryStore({ agent: DEFAULT_EMBED_AGENT });
  const session = surface.createSession({
    title: 't',
    mode: 'chat',
    agentId: DEFAULT_EMBED_AGENT.id,
  });
  surface.appendMessage(session.id, 'user', [{ type: 'text', text: 'hi' }]);
  for (const [i, prior] of (opts.prior ?? []).entries()) {
    surface.appendMessage(session.id, 'assistant', [
      { type: 'tool_call', toolCallId: `prior-${i}`, name: 'bash', input: { command: prior.command } },
    ]);
    if (prior.result === 'none') continue;
    surface.appendMessage(session.id, 'tool', [
      {
        type: 'tool_result',
        toolCallId: `prior-${i}`,
        name: 'bash',
        ok: prior.result !== 'fail',
        content: prior.result === 'fail' ? 'failed' : 'ok',
      },
    ]);
  }
  const ran: string[] = [];
  const bash: ToolContract<Record<string, unknown>> = {
    name: 'bash',
    description: 'bash',
    inputSchema: {},
    approvalMode: 'never',
    sideEffectLevel: 'none',
    execute: async (_ctx, input) => {
      const command = typeof input.command === 'string' ? input.command : '';
      ran.push(command);
      return { ok: true, content: opts.bashContent ?? 'ran' };
    },
  };
  let archiveCalls = 0;
  let calls = 0;
  const assembled = await createAssembledLoop({
    preset: 'max',
    ...(opts.configModelName ? { config: { modelName: opts.configModelName } } : {}),
    io: {
      store,
      tools: [bash],
      ...(opts.loopConfigModelName ? { loopConfig: { modelName: opts.loopConfigModelName } } : {}),
      ...(opts.archivePreview
        ? {
            archiveToolResult: () => {
              archiveCalls += 1;
              return opts.archivePreview!;
            },
          }
        : {}),
      model: stubAdapter(() => {
        calls += 1;
        if (calls === 1) {
          return {
            stopReason: 'tool_use',
            assistantParts: opts.commands.map((command, i) => ({
              type: 'tool_call' as const,
              toolCallId: `wave-${i}`,
              name: 'bash',
              input: { command },
            })),
          };
        }
        return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'done' }] };
      }, { name: opts.name, modelName: opts.modelName }),
    },
  });
  await assembled.run(session.id);
  const results = store
    .foldMessages(session.id)
    .flatMap((message) => message.parts)
    .filter((part): part is FoldPart => part.type === 'tool_result' && String(part.toolCallId ?? '').startsWith('wave-'));
  return { ran, results, archiveCalls, store, sessionId: session.id };
}

describe('max-host', () => {
  it('blocks extra directory listing and code search for a weak model by default [AC:loop-guard-model-switch#AC-1]', async () => {
    const listed = await runCommand({ prior: eightLists, command: 'ls src extra' });
    expect(listed.historyLength).toBe(8);
    expect(listed.text).toMatch(/Directory browse limit/);
    expect(listed.executed).toBe(0);

    const searched = await runCommand({ prior: fourSearches, command: 'rg zzz' });
    expect(searched.text).toMatch(/Code search limit/);
    expect(searched.executed).toBe(0);
  });

  it('lets a strong model list and search past the old caps [AC:loop-guard-model-switch#AC-2]', async () => {
    const listed = await runCommand({
      name: 'openai-compatible',
      modelName: 'gpt-4o',
      prior: eightLists,
      command: 'ls src extra',
    });
    expect(listed.text).toContain('ran');
    expect(listed.text).not.toMatch(/Directory browse limit/);
    expect(listed.executed).toBe(1);

    const searched = await runCommand({
      name: 'openai-compatible',
      modelName: 'gpt-4o',
      prior: fourSearches,
      command: 'rg zzz',
    });
    expect(searched.text).toContain('ran');
    expect(searched.executed).toBe(1);
  });

  it('blocks a strong model after repeat detection is saved as all [AC:loop-guard-model-switch#AC-3]', async () => {
    const listed = await runCommand({
      name: 'openai-compatible',
      modelName: 'gpt-4o',
      repeatGuard: 'all',
      prior: eightLists,
      command: 'ls src extra',
    });
    expect(listed.text).toMatch(/Directory browse limit/);
    expect(listed.executed).toBe(0);
  });

  it('lets a weak model list directories after repeat detection is turned off [AC:loop-guard-model-switch#AC-4]', async () => {
    const listed = await runCommand({
      repeatGuard: 'off',
      prior: eightLists,
      command: 'ls src extra',
    });
    expect(listed.text).toContain('ran');
    expect(listed.executed).toBe(1);
  });

  it('still blocks GUI launch and unbounded walks when repeat detection is off [AC:loop-guard-model-switch#AC-4]', async () => {
    const gui = await runCommand({ repeatGuard: 'off', command: 'open /Applications' });
    expect(gui.text).toMatch(/GUI launch/);
    expect(gui.executed).toBe(0);

    const walk = await runCommand({ repeatGuard: 'off', command: 'find /usr -name "*.so"' });
    expect(walk.text).toMatch(/maxdepth/);
    expect(walk.executed).toBe(0);
  });

  it('allows a weak model to run parallel rg -n searches on the first turn [AC:semantic-tool-repeat-guard#AC-5]', async () => {
    const wave = await runWave({ commands: ['rg -n alpha', 'rg -n beta'] });
    expect(wave.ran).toEqual(['rg -n alpha', 'rg -n beta']);
    expect(wave.results.map((part) => part.toolCallId)).toEqual(['wave-0', 'wave-1']);
    expect(wave.results.every((part) => part.ok === true)).toBe(true);
  });

  it('keeps blocked and executed tool results in the original call order [AC:semantic-tool-repeat-guard#AC-5]', async () => {
    const wave = await runWave({ commands: ['open /Applications', 'echo ok'] });
    expect(wave.ran).toEqual(['echo ok']);
    expect(wave.results.map((part) => part.toolCallId)).toEqual(['wave-0', 'wave-1']);
    expect(wave.results[0]?.ok).toBe(false);
    expect(String(wave.results[0]?.content ?? '')).toMatch(/GUI launch/);
    expect(wave.results[1]?.ok).toBe(true);
    expect(wave.results[1]?.content).toBe('ran');
  });

  it('does not count failed or unpaired prior searches against a new search [AC:semantic-tool-repeat-guard#AC-5]', async () => {
    const unpaired = await runWave({
      prior: fourSearches.map((command) => ({ command, result: 'none' as const })),
      commands: ['rg zzz'],
    });
    expect(unpaired.ran).toEqual(['rg zzz']);
    expect(unpaired.results[0]?.ok).toBe(true);

    const failed = await runWave({
      prior: fourSearches.map((command) => ({ command, result: 'fail' as const })),
      commands: ['rg zzz'],
    });
    expect(failed.ran).toEqual(['rg zzz']);
    expect(failed.results[0]?.ok).toBe(true);
  });

  it('falls back to config.modelName when the adapter omits modelName [AC:semantic-tool-repeat-guard#AC-5]', async () => {
    const wave = await runWave({
      name: 'gpt-4o-mini',
      configModelName: 'gpt-4o',
      prior: eightLists.map((command) => ({ command, result: 'ok' as const })),
      commands: ['ls src extra'],
    });
    expect(wave.ran).toEqual(['ls src extra']);
    expect(wave.results[0]?.ok).toBe(true);
    expect(String(wave.results[0]?.content ?? '')).not.toMatch(/Directory browse limit/);
  });

  it('falls back to io.loopConfig.modelName when adapter.modelName is blank [AC:semantic-tool-repeat-guard#AC-5]', async () => {
    const wave = await runWave({
      name: 'openai-compatible',
      modelName: '   ',
      loopConfigModelName: 'gpt-4o-mini',
      prior: eightLists.map((command) => ({ command, result: 'ok' as const })),
      commands: ['ls src extra'],
    });
    expect(wave.ran).toEqual([]);
    expect(wave.results[0]?.ok).toBe(false);
    expect(String(wave.results[0]?.content ?? '')).toMatch(/Directory browse limit/);
  });

  it('does not archive a tool result that is already an archive preview [AC:semantic-tool-repeat-guard#AC-5]', async () => {
    const preview = [
      '[Tool result archived — context protected]',
      'Source: bash',
      'Handle: `art-1` (1 pages / 2400 chars)',
      'Preview:',
      'x'.repeat(1800),
    ].join('\n');
    expect(preview.length).toBeGreaterThan(1800);
    const wave = await runWave({
      commands: ['echo long'],
      bashContent: 'y'.repeat(2000),
      archivePreview: preview,
    });
    expect(wave.archiveCalls).toBe(1);
    const persisted = String(wave.results[0]?.content ?? '');
    expect(persisted.startsWith('[Tool result archived')).toBe(true);
    expect(persisted.split('[Tool result archived').length - 1).toBe(1);
    expect(persisted).toContain('Handle: `art-1`');

    const productPreview = [
      '【工具结果 · 已归档为分页 artifact】',
      '来源工具: bash',
      'Artifact Handle: `art-2`（共 1 页 / 2400 字符）',
      '预览：',
      'x'.repeat(1800),
    ].join('\n');
    expect(productPreview.length).toBeGreaterThan(1800);
    const product = await runWave({
      commands: ['echo long'],
      bashContent: 'y'.repeat(2000),
      archivePreview: productPreview,
    });
    expect(product.archiveCalls).toBe(1);
    const productPersisted = String(product.results[0]?.content ?? '');
    expect(productPersisted.startsWith('【工具结果 · 已归档为分页 artifact】')).toBe(true);
    expect(productPersisted.split('【工具结果 · 已归档为分页 artifact】').length - 1).toBe(1);
    expect(productPersisted).toContain('Artifact Handle: `art-2`');
  });

  it('archives ordinary long business output that contains a Handle line [AC:semantic-tool-repeat-guard#AC-5]', async () => {
    const bashContent = `Status: ok\nHandle: art-1\n${'x'.repeat(1800)}`;
    expect(bashContent.length).toBeGreaterThan(1800);
    const wave = await runWave({
      commands: ['echo long'],
      bashContent,
      archivePreview: '[Tool result archived]\nHandle: `art-archived`\nPreview:\nok',
    });
    expect(wave.archiveCalls).toBe(1);
  });
});
