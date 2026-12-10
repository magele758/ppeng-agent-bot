import { describe, expect, it } from 'vitest';
import { createAssembledLoop } from '../src/assembly/create-assembled-loop.js';
import { resolveRunProfile } from '../src/runtime/run-profile.js';
import { createMemorySurfaceStore } from '../src/session/surface-store.js';
import type { AgentSpec, ModelAdapter, ModelTurnResult, SessionMessage, ToolContract } from '../src/types.js';
import type { TurnKernelHost, TurnKernelStore } from '../src/turn/host.js';
import { runSessionKernel } from '../src/turn/kernel.js';

function agent(): AgentSpec {
  return {
    id: 'agent-1',
    name: 'Test',
    role: 'assistant',
    instructions: 'test',
    capabilities: [],
  };
}

function textResult(text: string): ModelTurnResult {
  return { stopReason: 'end', assistantParts: [{ type: 'text', text }] };
}

function stubAdapter(impl: () => Promise<ModelTurnResult> | ModelTurnResult): ModelAdapter {
  return {
    name: 'stub',
    async runTurn() {
      return impl();
    },
    async summarizeMessages() {
      return '';
    },
  };
}

function messageHas(messages: readonly SessionMessage[], needle: string): boolean {
  return messages.some((message) =>
    message.parts.some((part) => part.type === 'text' && part.text.includes(needle))
  );
}

function createHarness(hostPatch?: Partial<TurnKernelHost>) {
  const surface = createMemorySurfaceStore();
  const spec = agent();
  const session = surface.createSession({ title: 't', mode: 'chat', agentId: spec.id });
  surface.appendMessage(session.id, 'user', [{ type: 'text', text: 'hi' }]);
  const store: TurnKernelStore = {
    getSession: (id) => surface.getSession(id),
    updateSession: (id, patch) => surface.updateSession(id, patch),
    foldMessages: (id) => surface.foldMessages(id),
    appendMessage: (id, role, parts, appendOpts) => surface.appendMessage(id, role, parts, appendOpts),
    appendReplacement: (id, input) => surface.appendReplacement(id, input),
    getAgent: (id) => (id === spec.id ? spec : undefined),
    claimWriter: (id, runId) => surface.claimWriter(id, runId),
    releaseWriter: (id, runId) => surface.releaseWriter(id, runId),
    listApprovals: () => [],
    claimInbox: (id, target) => surface.claimInbox(id, target),
    hideByKey: (id, key) => surface.hideByKey(id, key),
    hideRange: (id, start, end, opts) => surface.hideRange(id, start, end, opts),
    getDaemonControl: () => undefined,
  };
  const echo: ToolContract = {
    name: 'echo',
    description: 'echo',
    inputSchema: {},
    approvalMode: 'never',
    sideEffectLevel: 'none',
    execute: async () => ({ ok: true, content: 'ok' }),
  };
  const host: TurnKernelHost = {
    store,
    repoRoot: '/tmp/repo',
    stateDir: '/tmp/state',
    modelAdapter: stubAdapter(() => textResult('done')),
    promptBuilder: {
      buildSystemPrompt: async () => 'sys',
      buildMemoryAppendix: () => '',
    },
    tools: [echo],
    maxTurnsPerRun: 1,
    emitTrace: () => undefined,
    mergeSessionMetadata: (id, patch) => {
      const cur = store.getSession(id)!;
      return store.updateSession(id, { metadata: { ...cur.metadata, ...patch } });
    },
    runTurnWithRetries: (input) => host.modelAdapter.runTurn(input),
    executeToolCalls: async (toolCalls) =>
      toolCalls.map((call) => ({
        toolCallId: call.toolCallId,
        name: call.name,
        ok: true,
        content: 'ok',
      })),
    prepareMessagesForModel: async (_session, messages) => messages,
    autoCompact: async () => ({}),
    handleTurnCompletion: async (current) => store.updateSession(current.id, { status: 'idle' }),
    processToolResults: () => undefined,
    ...hostPatch,
  };
  return { host, store, session };
}

describe('fast-mode skill appendix and cache tag [AC:bot-skill-explicit-and-save-ux#AC-4]', () => {
  it('keeps bot skill appendix in fast mode and skips the working log [AC:bot-skill-explicit-and-save-ux#AC-4]', async () => {
    const appendixOpts: Array<{ skipMemory?: boolean }> = [];
    let workingLogReads = 0;
    let sawSkill = false;
    const { host, session } = createHarness({
      resolveRunProfile: () => resolveRunProfile('fast'),
      readWorkingLogAppendix: () => {
        workingLogReads += 1;
        return 'working-log-tail';
      },
      promptBuilder: {
        buildSystemPrompt: async () => 'sys',
        buildMemoryAppendix: (_ctx, opts) => {
          appendixOpts.push({ skipMemory: opts?.skipMemory });
          return '[bot-default-skills]\n### bro';
        },
      },
      runTurnWithRetries: async (input) => {
        sawSkill = messageHas(input.messages, '[bot-default-skills]');
        return textResult('ok');
      },
    });

    const out = await runSessionKernel(host, session.id);
    expect(out.status).toBe('idle');
    expect(appendixOpts).toEqual([{ skipMemory: true }]);
    expect(sawSkill).toBe(true);
    expect(workingLogReads).toBe(0);
  });

  it('skips buildMemoryAppendix on overflow retry [AC:bot-skill-explicit-and-save-ux#AC-4]', async () => {
    let appendixCalls = 0;
    let attempts = 0;
    let retrySawSkill = true;
    const { host, session } = createHarness({
      promptBuilder: {
        buildSystemPrompt: async () => 'sys',
        buildMemoryAppendix: () => {
          appendixCalls += 1;
          return '[bot-default-skills]\nkeep-me';
        },
      },
      runTurnWithRetries: async (input) => {
        attempts += 1;
        if (attempts === 1) throw new Error('context_length_exceeded');
        retrySawSkill = messageHas(input.messages, '[bot-default-skills]');
        return textResult('recovered');
      },
    });

    const out = await runSessionKernel(host, session.id);
    expect(out.status).toBe('idle');
    expect(attempts).toBe(2);
    expect(appendixCalls).toBe(1);
    expect(retrySawSkill).toBe(false);
  });

  it('invalidates the prepare appendix cache when appendixCacheTag changes on an identical fold [AC:bot-skill-explicit-and-save-ux#AC-4]', async () => {
    let tag = 'rev-1';
    let appendixCalls = 0;
    const { host, session, store } = createHarness({
      promptBuilder: {
        buildSystemPrompt: async () => 'sys',
        buildMemoryAppendix: () => {
          appendixCalls += 1;
          return `[bot-default-skills]\n${tag}`;
        },
        appendixCacheTag: () => tag,
      },
      runTurnWithRetries: async () => {
        throw new Error('temporary failure');
      },
    });
    const frozenAt = store.getSession(session.id)!.updatedAt;
    const readSession = store.getSession.bind(store);
    store.getSession = (id) => {
      const current = readSession(id);
      if (!current) return current;
      return { ...current, updatedAt: frozenAt };
    };

    await expect(runSessionKernel(host, session.id)).rejects.toThrow(/temporary failure/);
    expect(appendixCalls).toBe(1);
    await expect(runSessionKernel(host, session.id)).rejects.toThrow(/temporary failure/);
    expect(appendixCalls).toBe(1);
    tag = 'rev-2';
    await expect(runSessionKernel(host, session.id)).rejects.toThrow(/temporary failure/);
    expect(appendixCalls).toBe(2);
    expect(store.foldMessages(session.id).map((message) => message.role)).toEqual(['user']);
  });

  it('skips full-preset recallContextSources when fast mode passes skipMemory [AC:bot-skill-explicit-and-save-ux#AC-4]', async () => {
    let recalled = 0;
    const { store, session } = createHarness();
    const loop = await createAssembledLoop({
      preset: 'full',
      io: {
        store,
        model: stubAdapter(() => textResult('ok')),
        agent: agent(),
        resolveRunProfile: () => resolveRunProfile('fast'),
        recallContextSources: () => {
          recalled += 1;
          return [{ kind: 'memory', text: 'SHOULD_NOT_RECALL' }];
        },
      },
    });

    const out = await loop.run(session.id);
    expect(out.status).toBe('idle');
    expect(recalled).toBe(0);
  });
});
