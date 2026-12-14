import { mkdtempSync, rmSync } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { midStreamError } from '../model/upstream-error.js';
import { retryDelayMs, runTurnWithRetries, type ToolLoopHost } from '../runtime/tool-loop.js';
import { isContextOverflowError } from '../session/auto-compact.js';
import { resolveRunProfile } from '../runtime/run-profile.js';
import { CHECKPOINTS_METADATA_KEY } from '../session/checkpoint.js';
import { createWaitingApprovalInterrupt } from '../session/interrupt.js';
import { createMemorySurfaceStore } from '../session/surface-store.js';
import { TOOL_WAVE_INTERRUPTED_CONTENT } from '../session/tool-wave-close.js';
import { unmatchedToolCallIds } from '../session/surface-invariants.js';
import { appendWorkingLogEntry, readWorkingLogTail, workingLogPath } from '../session/working-log.js';
import type { AgentSpec, ModelAdapter, ModelTurnResult, ToolContract } from '../types.js';
import type { TurnKernelHost, TurnKernelStore } from './host.js';
import { createKernelHookRegistry } from './hooks.js';
import { createGoalGateFromMetadata } from '../goal/goal-gate.js';
import { runSessionKernel } from './kernel.js';
import { WORKING_LOG_APPENDIX_HEAD } from './prepare-turn-input.js';
import { ReasoningSpinWatchdog } from '../streaming/reasoning-spin-watchdog.js';
import { createEventLogStepTx } from '../session/event-log-saga.js';
import { messageViewKey } from './startup-input-cache.js';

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

function toolResult(name: string, id = 'call-1'): ModelTurnResult {
  return {
    stopReason: 'tool_use',
    assistantParts: [{ type: 'tool_call', toolCallId: id, name, input: {} }],
  };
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

function createHarness(opts?: {
  model?: () => Promise<ModelTurnResult> | ModelTurnResult;
  host?: Partial<TurnKernelHost>;
}) {
  const surface = createMemorySurfaceStore();
  const spec = agent();
  const session = surface.createSession({ title: 't', mode: 'chat', agentId: spec.id });
  surface.appendMessage(session.id, 'user', [{ type: 'text', text: 'hi' }]);

  const approvals: Array<{
    id: string;
    sessionId: string;
    toolName: string;
    status: 'pending' | 'approved' | 'rejected';
    args: Record<string, unknown>;
    createdAt: string;
  }> = [];

  const store: TurnKernelStore = {
    getSession: (id) => surface.getSession(id),
    updateSession: (id, patch) => surface.updateSession(id, patch),
    foldMessages: (id) => surface.foldMessages(id),
    appendMessage: (id, role, parts, appendOpts) =>
      surface.appendMessage(id, role, parts, appendOpts),
    appendReplacement: (id, input) => surface.appendReplacement(id, input),
    getAgent: (id) => (id === spec.id ? spec : undefined),
    claimWriter: (id, runId) => surface.claimWriter(id, runId),
    releaseWriter: (id, runId) => surface.releaseWriter(id, runId),
    listApprovals: (filter) =>
      filter?.status ? approvals.filter((a) => a.status === filter.status) : approvals,
    claimInbox: (id, target) => surface.claimInbox(id, target),
    hideByKey: (id, key) => surface.hideByKey(id, key),
    hideRange: (id, start, end, opts) => surface.hideRange(id, start, end, opts),
    getDaemonControl: () => undefined,
  };

  const calls = {
    mcp: 0,
    resolveTools: 0,
    goal: 0,
    lifecycle: [] as string[],
    execute: 0,
    tx: [] as string[],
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
    modelAdapter: stubAdapter(opts?.model ?? (() => textResult('done'))),
    promptBuilder: {
      buildSystemPrompt: async () => 'sys',
      buildMemoryAppendix: () => '',
    },
    tools: [echo],
    maxTurnsPerRun: 4,
    emitTrace: () => undefined,
    mergeSessionMetadata: (id, patch) => {
      const cur = store.getSession(id)!;
      return store.updateSession(id, { metadata: { ...cur.metadata, ...patch } });
    },
    runTurnWithRetries: (input) => host.modelAdapter.runTurn(input),
    executeToolCalls: async (toolCalls) => {
      calls.execute += 1;
      return toolCalls.map((c) => ({
        toolCallId: c.toolCallId,
        name: c.name,
        ok: true,
        content: 'ok',
      }));
    },
    prepareMessagesForModel: async (_s, messages) => messages,
    autoCompact: async () => ({}),
    handleTurnCompletion: async (s) => store.updateSession(s.id, { status: 'idle' }),
    processToolResults: (results, _calls, _session, _task, sessionId) => {
      store.appendMessage(
        sessionId,
        'tool',
        results.map((r) => ({
          type: 'tool_result' as const,
          toolCallId: r.toolCallId,
          name: r.name,
          ok: r.ok,
          content: r.content,
        }))
      );
    },
    ...opts?.host,
  };

  return { host, store, session, surface, spec, calls, echo, approvals };
}

describe('saved replies commit identities [AC:trace-stream-retention#AC-1]', () => {
  function savedHarness(model: () => ModelTurnResult, env: Record<string, string> = {}) {
    const h = createHarness({ model, host: { maxTurnsPerRun: 12, env } });
    h.host.modelAdapter = { ...h.host.modelAdapter, name: 'heuristic' };
    const order: string[] = [];
    const systemTexts: string[] = [];
    const append = h.store.appendMessage;
    h.store.appendMessage = (sid, role, parts, opts) => {
      if (role === 'system') systemTexts.push(...parts.flatMap(p => p.type === 'text' ? [p.text] : []));
      return append(sid, role, parts, opts);
    };
    let committedSeq = 1;
    h.host.stepTx = {
      beginStep: () => { order.push('begin'); },
      commitStep: async () => {
        await Promise.resolve();
        committedSeq = h.store.foldMessages(h.session.id).at(-1)?.seq ?? 1;
        order.push('commit');
      },
      rollbackUncommitted: () => {
        const last = h.store.foldMessages(h.session.id).at(-1)?.seq ?? committedSeq;
        if (last > committedSeq) h.store.hideRange?.(h.session.id, committedSeq + 1, last);
      },
    };
    h.host.latestClosedCheckpoint = () => ({
      id: 'committed', sessionId: h.session.id, seq: committedSeq,
      turn: 0, label: 'model_done', createdAt: new Date().toISOString(),
    });
    const ids: string[] = [];
    const onModelStreamChunk = (chunk: { type: string; messageId?: string }) => {
      if (chunk.type !== 'assistant_saved') return;
      expect(order.at(-1)).toBe('commit');
      const saved = h.store.foldMessages(h.session.id).find(m => m.id === chunk.messageId);
      expect(saved?.role).toBe('assistant');
      ids.push(chunk.messageId!);
      order.push('saved');
    };
    const run = () => runSessionKernel(h.host, h.session.id, { onModelStreamChunk });
    const assertSaved = () => {
      const messages = h.store.foldMessages(h.session.id).filter(m => m.role === 'assistant');
      expect(ids).toEqual(messages.map(m => m.id));
      expect(new Set(ids).size).toBe(ids.length);
      return messages;
    };
    return { ...h, run, assertSaved, order, ids, systemTexts };
  }

  it('publishes the normal reply after commit', async () => {
    const h = savedHarness(() => textResult('answer'));
    await h.run();
    expect(h.assertSaved()).toHaveLength(1);
  });

  it('commits a truncated retained shot before the next shot', async () => {
    let count = 0;
    const h = savedHarness(() => count++ === 0
      ? { ...textResult('partial reply'), truncated: true, finishReason: 'length' }
      : textResult('continued reply'));
    await h.run();
    expect(h.assertSaved()).toHaveLength(2);
  });

  it('can retain the first truncated reply on an empty surface', async () => {
    let count = 0;
    const h = createHarness({ model: () => count++ === 0
      ? { ...textResult('first partial reply'), truncated: true, finishReason: 'length' }
      : textResult('continued reply') });
    const opening = h.store.foldMessages(h.session.id)[0]!;
    h.surface.hideRange(h.session.id, opening.seq!, opening.seq!);
    expect(h.store.foldMessages(h.session.id)).toEqual([]);
    h.host.stepTx = createEventLogStepTx(h.surface);
    const ids: string[] = [];
    await runSessionKernel(h.host, h.session.id, { onModelStreamChunk(chunk) {
      if (chunk.type === 'assistant_saved') ids.push(chunk.messageId);
    } });
    const replies = h.store.foldMessages(h.session.id).filter(m => m.role === 'assistant');
    expect(replies).toHaveLength(2);
    expect(ids).toEqual(replies.map(m => m.id));
  });

  it('retries a truncated complete tool request without retaining or executing the unfinished wave [AC:trace-stream-retention#AC-3]', async () => {
    let count = 0;
    const h = createHarness({ model: () => count++ === 0
      ? { ...toolResult('echo', 'truncated-complete-call'), truncated: true, finishReason: 'length' }
      : textResult('recovered answer') });
    h.host.stepTx = createEventLogStepTx(h.surface);
    const ids: string[] = [];
    await runSessionKernel(h.host, h.session.id, { onModelStreamChunk(chunk) {
      if (chunk.type === 'assistant_saved') ids.push(chunk.messageId);
    } });
    const messages = h.store.foldMessages(h.session.id).filter(m => m.role === 'assistant');
    expect(messages).toHaveLength(1);
    expect(messages.flatMap(m => m.parts).some(p => p.type === 'tool_call')).toBe(false);
    expect(ids).toEqual(messages.map(m => m.id));
    expect(h.calls.execute).toBe(0);
  });

  it('bounds retries for repeatedly truncated complete tool requests [AC:trace-stream-retention#AC-3]', async () => {
    let attempts = 0;
    const h = createHarness({
      model: () => {
        attempts += 1;
        return { ...toolResult('echo', `truncated-${attempts}`), truncated: true, finishReason: 'length' };
      },
      host: { maxTurnsPerRun: 12 },
    });
    h.host.stepTx = createEventLogStepTx(h.surface);
    const ids: string[] = [];
    await runSessionKernel(h.host, h.session.id, { onModelStreamChunk(chunk) {
      if (chunk.type === 'assistant_saved') ids.push(chunk.messageId);
    } });
    expect(attempts).toBe(3);
    expect(ids).toEqual([]);
    expect(h.store.foldMessages(h.session.id).some(m => m.role === 'assistant')).toBe(false);
    expect(h.calls.execute).toBe(0);
  });

  it('retains a reasoning-spin terminal shot through rollback', async () => {
    const spin = vi.spyOn(ReasoningSpinWatchdog.prototype, 'noteParts').mockReturnValue('reasoning spin');
    try {
      const h = savedHarness(() => textResult('retained spin response'));
      await h.run();
      expect(h.assertSaved()).toHaveLength(1);
    } finally { spin.mockRestore(); }
  });

  it('retains the repeat-abort shot through rollback', async () => {
    const h = savedHarness(() => textResult('same answer'), { RAW_AGENT_RECOVERY_ADVISORY_GRACE_BUDGET: '0' });
    h.host.evaluateGoalGate = async () => ({ met: false, reason: 'continue' });
    await h.run();
    expect(h.assertSaved()).toHaveLength(4);
    expect(h.systemTexts.some(text => text.includes('Stopped: repeated model output'))).toBe(true);
  });

  it('retains the critical-strike shot through rollback', async () => {
    const h = savedHarness(() => textResult('same answer'), { RAW_AGENT_RECOVERY_ADVISORY_GRACE_BUDGET: '2' });
    h.host.evaluateGoalGate = async () => ({ met: false, reason: 'continue' });
    await h.run();
    expect(h.assertSaved()).toHaveLength(5);
    expect(h.systemTexts.some(text => text.includes('critical strike'))).toBe(true);
  });

  it('does not publish a saved identity when append fails', async () => {
    const h = savedHarness(() => ({ ...textResult('partial reply'), truncated: true }));
    const append = h.store.appendMessage;
    h.store.appendMessage = (sid, role, parts, opts) => {
      if (role === 'assistant') throw new Error('append failed');
      return append(sid, role, parts, opts);
    };
    await expect(h.run()).rejects.toThrow('append failed');
    expect(h.ids).toEqual([]);
  });

  it('does not publish a retained identity when commit fails', async () => {
    const h = savedHarness(() => ({ ...textResult('partial reply'), truncated: true }));
    h.host.stepTx!.commitStep = async () => { throw new Error('commit failed'); };
    await expect(h.run()).rejects.toThrow('commit failed');
    expect(h.ids).toEqual([]);
    expect(h.store.foldMessages(h.session.id).some(m => m.role === 'assistant')).toBe(false);
  });
});

describe('runSessionKernel wiring', () => {
  it('completes without optional hooks (compat)', async () => {
    const { host, session } = createHarness();
    const out = await runSessionKernel(host, session.id);
    expect(out.status).toBe('idle');
  });

  it('calls ensureMcpLoaded, resolveTurnTools, evaluateGoalGate, runLifecycleHook', async () => {
    const seen: string[] = [];
    let goalTurns = 0;
    const { host, session, echo } = createHarness({
      model: () => textResult('answer'),
      host: {
        maxTurnsPerRun: 3,
        ensureMcpLoaded: async () => {
          seen.push('mcp');
        },
        resolveTurnTools: () => {
          seen.push('tools');
          return { tools: [echo], allowExternalAiTools: true };
        },
        runLifecycleHook: async ({ phase }) => {
          seen.push(phase);
          return {};
        },
        evaluateGoalGate: async () => {
          goalTurns += 1;
          seen.push('goal');
          return goalTurns === 1 ? { met: false, reason: 'keep going' } : { met: true };
        },
      },
    });
    await runSessionKernel(host, session.id);
    expect(seen[0]).toBe('mcp');
    expect(seen).toContain('tools');
    expect(seen).toContain('session_start');
    expect(seen).toContain('before_turn');
    expect(seen).toContain('goal');
    expect(seen).toContain('stop');
    expect(goalTurns).toBe(2);
  });

  it('fits the model request before the adapter call', async () => {
    let seen = '';
    const { host, session } = createHarness({
      host: {
        fitModelRequest: async (input) => ({
          ...input,
          systemPrompt: `${input.systemPrompt}\nFITTED`,
        }),
        runTurnWithRetries: async (input) => {
          seen = input.systemPrompt;
          return textResult('ok');
        },
      },
    });
    await runSessionKernel(host, session.id);
    expect(seen).toContain('FITTED');
  });

  it('does not silently drop resolveTurnTools tools', async () => {
    let names: string[] = [];
    const extra: ToolContract = {
      name: 'dyn_echo',
      description: 'dyn',
      inputSchema: {},
      approvalMode: 'never',
      sideEffectLevel: 'none',
      execute: async () => ({ ok: true, content: 'dyn' }),
    };
    const { host, session } = createHarness({
      host: {
        resolveTurnTools: () => ({ tools: [extra], allowExternalAiTools: false }),
        runTurnWithRetries: async (input) => {
          names = input.tools.map((t) => t.name);
          return textResult('ok');
        },
      },
    });
    await runSessionKernel(host, session.id);
    expect(names).toEqual(['dyn_echo']);
  });

  it('injects a next-step steer before the run ends [AC:bot-immediate-steer#AC-1]', async () => {
    const seen: string[] = [];
    const { host, session, surface } = createHarness({
      model: () => textResult('draft'),
    });
    const orig = host.runTurnWithRetries.bind(host);
    host.runTurnWithRetries = async (input, onStream) => {
      const text = input.messages
        .flatMap((message) => message.parts)
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('\n');
      seen.push(text);
      if (seen.length === 1) surface.enqueueSteer(session.id, 'listen now', { target: 'next-step' });
      return orig(input, onStream);
    };
    await runSessionKernel(host, session.id);
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen[0]).not.toContain('listen now');
    expect(seen[1]).toContain('listen now');
    expect(surface.listUnclaimedInbox(session.id)).toEqual([]);
  });

  it('tool-launch steer preserves planned tools [AC:steer-tool-continuity#AC-2]', async () => {
    let executed = 0;
    const { host, session, surface } = createHarness({
      model: () => toolResult('echo'),
      host: {
        executeToolCalls: async () => {
          executed += 1;
          return [];
        },
      },
    });
    const orig = host.runTurnWithRetries;
    host.runTurnWithRetries = async (input, onStream) => {
      surface.enqueueSteer(session.id, 'also include a summary', { target: 'next-step' });
      return orig(input, onStream);
    };
    host.store.updateSession(session.id, {
      metadata: { ...(host.store.getSession(session.id)?.metadata ?? {}), steerDrainPolicy: 'tool_launch' },
    });
    await runSessionKernel(host, session.id, { steerDrainPolicy: 'tool_launch' });
    expect(executed).toBeGreaterThan(0);
    const folded = host.store.foldMessages(session.id);
    expect(unmatchedToolCallIds(folded)).toEqual([]);
  });

  it('closes an open tool wave on abort latch', async () => {
    const { host, session } = createHarness({
      model: () => toolResult('echo', 'abort-call'),
      host: {
        shouldLatchBeforeTools: () => 'steer',
        executeToolCalls: async () => {
          throw new Error('should not execute');
        },
      },
    });
    const out = await runSessionKernel(host, session.id);
    expect(out.status).toBe('idle');
    const folded = host.store.foldMessages(session.id);
    expect(unmatchedToolCallIds(folded)).toEqual([]);
    const result = folded.flatMap((m) => m.parts).find((p) => p.type === 'tool_result');
    expect(result && result.type === 'tool_result' ? result.content : '').toContain('interrupted');
    expect(TOOL_WAVE_INTERRUPTED_CONTENT).toBeTruthy();
  });

  it('rolls back an open step when the model throws and pairing cannot recover', async () => {
    const tx: string[] = [];
    const { host, session } = createHarness({
      host: {
        stepTx: {
          beginStep: () => {
            tx.push('begin');
          },
          commitStep: () => {
            tx.push('commit');
          },
          rollbackUncommitted: (reason) => {
            tx.push(`rollback:${reason}`);
          },
        },
        runTurnWithRetries: async () => {
          throw new Error('upstream 500');
        },
      },
    });
    await expect(runSessionKernel(host, session.id)).rejects.toThrow('upstream 500');
    expect(tx.some((x) => x.startsWith('rollback:'))).toBe(true);
  });

  it('pairs unmatched tool_calls before the next model turn', async () => {
    let firstFoldHasResult = false;
    const { host, session } = createHarness({
      host: {
        runTurnWithRetries: async (input) => {
          firstFoldHasResult = input.messages.some((m) =>
            m.parts.some((p) => p.type === 'tool_result' && p.toolCallId === 'orphan-1')
          );
          return textResult('ok');
        },
      },
    });
    host.store.appendMessage(session.id, 'assistant', [
      { type: 'tool_call', toolCallId: 'orphan-1', name: 'echo', input: {} },
    ]);
    await runSessionKernel(host, session.id);
    expect(firstFoldHasResult).toBe(true);
  });

  it('recovers model-behavior errors by synthesizing pending tool results', async () => {
    let turns = 0;
    const { host, session } = createHarness({
      host: {
        maxTurnsPerRun: 3,
        runTurnWithRetries: async () => {
          turns += 1;
          if (turns === 1) {
            host.store.appendMessage(session.id, 'assistant', [
              { type: 'tool_call', toolCallId: 'pending-1', name: 'echo', input: {} },
            ]);
            throw new Error('Tool echo is not available');
          }
          return textResult('recovered');
        },
      },
    });
    const out = await runSessionKernel(host, session.id);
    expect(out.status).toBe('idle');
    expect(turns).toBeGreaterThanOrEqual(2);
    const folded = host.store.foldMessages(session.id);
    expect(unmatchedToolCallIds(folded)).toEqual([]);
  });

  it('passes filePolicy into checkToolApprovals extras', async () => {
    let extras: unknown;
    const { host, session } = createHarness({
      model: () => toolResult('echo'),
      host: {
        resolveFilePolicy: () => ({ requireApprovalForBash: true }),
        checkToolApprovals: (_calls, _ctx, _session, extra) => {
          extras = extra;
          return 'skip';
        },
      },
    });
    await runSessionKernel(host, session.id);
    expect(extras).toMatchObject({ filePolicy: { requireApprovalForBash: true } });
  });

  it('calls autoCompact every turn and injects appendix on the model view only', async () => {
    let turns = 0;
    let compactCalls = 0;
    const seenAppendix: boolean[] = [];
    const { host, session, store } = createHarness({
      host: {
        maxTurnsPerRun: 3,
        autoCompact: async () => {
          compactCalls += 1;
          return {};
        },
        promptBuilder: {
          buildSystemPrompt: async () => 'sys',
          buildMemoryAppendix: () => '[memory] appendix',
        },
        runTurnWithRetries: async (input) => {
          turns += 1;
          seenAppendix.push(
            input.messages.some((m) =>
              m.parts.some((p) => p.type === 'text' && p.text.includes('[memory] appendix'))
            )
          );
          if (turns === 1) {
            return {
              stopReason: 'end',
              assistantParts: [{ type: 'text', text: 'first' }],
            };
          }
          return textResult('done');
        },
        evaluateGoalGate: async () =>
          turns === 1 ? { met: false, reason: 'again', action: 'continue' } : { met: true },
      },
    });
    await runSessionKernel(host, session.id);
    expect(compactCalls).toBeGreaterThanOrEqual(2);
    expect(seenAppendix.every(Boolean)).toBe(true);
    const wal = store.foldMessages(session.id);
    expect(
      wal.some((m) => m.parts.some((p) => p.type === 'text' && p.text.includes('[memory] appendix')))
    ).toBe(false);
  });

  it('does not count-slice history that still fits the token budget', async () => {
    let seen = 0;
    const { host, session } = createHarness({
      host: {
        loopConfig: { maxVisibleMessages: 3, foldBudgetClamp: true },
        runTurnWithRetries: async (input) => {
          seen = input.messages.length;
          const text = input.messages.flatMap((m) =>
            m.parts.filter((p) => p.type === 'text').map((p) => p.text)
          );
          expect(text).toContain('hi');
          expect(text).toContain('pad-0');
          return textResult('ok');
        },
      },
    });
    for (let i = 0; i < 8; i += 1) {
      host.store.appendMessage(session.id, i % 2 ? 'assistant' : 'user', [
        { type: 'text', text: `pad-${i}` },
      ]);
    }
    await runSessionKernel(host, session.id);
    expect(seen).toBeGreaterThan(3);
  });

  it('keeps the latest user when summary does not shrink an over-budget fold', async () => {
    let roles: string[] = [];
    let sawQuestion = false;
    const { host, session } = createHarness({
      host: {
        env: { RAW_AGENT_COMPACT_TOKEN_THRESHOLD: '80' },
        autoCompact: async () => ({}),
        loopConfig: { maxVisibleMessages: 3, foldBudgetClamp: true },
        runTurnWithRetries: async (input) => {
          roles = input.messages.map((m) => m.role);
          sawQuestion = input.messages.some(
            (m) => m.role === 'user' && m.parts.some((p) => p.type === 'text' && p.text === 'hi')
          );
          const open = new Set<string>();
          for (const message of input.messages) {
            const calls: string[] = [];
            const results: string[] = [];
            for (const part of message.parts) {
              if (part.type === 'tool_call') calls.push(part.toolCallId);
              if (part.type === 'tool_result') results.push(part.toolCallId);
            }
            for (const id of results) expect(open.has(id)).toBe(true);
            for (const id of calls) open.add(id);
            for (const id of results) open.delete(id);
          }
          return textResult('ok');
        },
      },
    });
    for (let w = 0; w < 12; w += 1) {
      host.store.appendMessage(session.id, 'assistant', [
        { type: 'tool_call', toolCallId: `c${w}a`, name: 'navigate_tab', input: {} },
        { type: 'tool_call', toolCallId: `c${w}b`, name: 'get_page_info', input: {} },
      ]);
      host.store.appendMessage(session.id, 'tool', [
        {
          type: 'tool_result',
          toolCallId: `c${w}a`,
          name: 'navigate_tab',
          ok: true,
          content: 'x'.repeat(500),
        },
      ]);
      host.store.appendMessage(session.id, 'tool', [
        {
          type: 'tool_result',
          toolCallId: `c${w}b`,
          name: 'get_page_info',
          ok: true,
          content: 'x'.repeat(500),
        },
      ]);
    }
    await runSessionKernel(host, session.id);
    expect(sawQuestion).toBe(true);
    expect(roles[0]).not.toBe('tool');
  });

  it('delivers latch + hooks + onEvent for turn_prepared / ended', async () => {
    const seen: string[] = [];
    const { host, session } = createHarness();
    const hooks = createKernelHookRegistry();
    hooks.register((ev) => {
      seen.push(`hook:${ev.type}`);
    });
    await runSessionKernel(host, session.id, {
      latch: {
        emit: async (ev) => {
          seen.push(`latch:${ev.type}`);
        },
      },
      hooks,
      onEvent: (ev) => {
        seen.push(`on:${ev.type}`);
      },
    });
    expect(seen.some((s) => s === 'latch:turn_prepared')).toBe(true);
    expect(seen.some((s) => s === 'hook:turn_prepared')).toBe(true);
    expect(seen.some((s) => s === 'on:ended')).toBe(true);
  });

  it('falls back to working-log tail when memory appendix is empty', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'al-kernel-wlog-'));
    const { host, session, store } = createHarness({
      host: {
        stateDir,
        readWorkingLogAppendix: (id) => readWorkingLogTail(workingLogPath(stateDir, id)),
      },
    });
    appendWorkingLogEntry(workingLogPath(stateDir, session.id), {
      kind: 'step_outcome',
      content: 'compact survived this fact',
    });
    let sawTail = false;
    host.runTurnWithRetries = async (input) => {
      sawTail = input.messages.some((m) =>
        m.parts.some(
          (p) =>
            p.type === 'text' &&
            p.text.includes(WORKING_LOG_APPENDIX_HEAD) &&
            p.text.includes('compact survived this fact')
        )
      );
      return textResult('ok');
    };
    try {
      await runSessionKernel(host, session.id);
      expect(sawTail).toBe(true);
      const wal = store.foldMessages(session.id);
      expect(
        wal.some((m) =>
          m.parts.some((p) => p.type === 'text' && p.text.includes(WORKING_LOG_APPENDIX_HEAD))
        )
      ).toBe(false);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('calls resolveRunProfile when preparing a turn and resolving tools', async () => {
    const phases: string[] = [];
    const { host, session, echo } = createHarness({
      host: {
        resolveRunProfile: () => {
          phases.push('profile');
          return resolveRunProfile('auto');
        },
        resolveTurnTools: () => {
          phases.push('tools');
          return { tools: [echo], allowExternalAiTools: false };
        },
      },
    });
    await runSessionKernel(host, session.id);
    expect(phases).toContain('profile');
    expect(phases).toContain('tools');
    expect(phases.indexOf('profile')).toBeLessThan(phases.indexOf('tools'));
    expect(phases.filter((p) => p === 'profile').length).toBeGreaterThanOrEqual(2);
  });

  it('treats maxTurns<=0 as unlimited and still runs a turn', async () => {
    let calls = 0;
    const { host, session } = createHarness({
      model: () => {
        calls += 1;
        return textResult('ok');
      },
      host: { maxTurnsPerRun: 0, loopConfig: { maxTurns: 0 } },
    });
    const out = await runSessionKernel(host, session.id);
    expect(calls).toBe(1);
    expect(out.status).toBe('idle');
  });

  it('empties tools on the last finite turn', async () => {
    let names: string[] = ['sentinel'];
    const { host, session, echo } = createHarness({
      host: {
        maxTurnsPerRun: 1,
        resolveTurnTools: () => ({ tools: [echo], allowExternalAiTools: true }),
        runTurnWithRetries: async (input) => {
          names = input.tools.map((t) => t.name);
          return textResult('final');
        },
      },
    });
    await runSessionKernel(host, session.id);
    expect(names).toEqual([]);
  });

  it('does not re-union resolveTurnTools against host.tools', async () => {
    let names: string[] = [];
    const extra: ToolContract = {
      name: 'dyn_echo',
      description: 'dyn',
      inputSchema: {},
      approvalMode: 'never',
      sideEffectLevel: 'none',
      execute: async () => ({ ok: true, content: 'dyn' }),
    };
    const spawn: ToolContract = {
      name: 'spawn_subagent',
      description: 'spawn',
      inputSchema: {},
      approvalMode: 'never',
      sideEffectLevel: 'none',
      execute: async () => ({ ok: true, content: 'spawn' }),
    };
    const { host, session } = createHarness({
      host: {
        tools: [spawn],
        resolveRunProfile: () => resolveRunProfile('teams'),
        resolveTurnTools: () => ({ tools: [extra], allowExternalAiTools: false }),
        runTurnWithRetries: async (input) => {
          names = input.tools.map((t) => t.name);
          return textResult('ok');
        },
      },
    });
    await runSessionKernel(host, session.id);
    expect(names).toEqual(['dyn_echo']);
  });

  it('ends the run when goal_checkpoint says not to retry', async () => {
    let modelCalls = 0;
    const { host, session } = createHarness({
      model: () => {
        modelCalls += 1;
        return toolResult('goal_checkpoint', `goal-${modelCalls}`);
      },
      host: {
        maxTurnsPerRun: 4,
        executeToolCalls: async (toolCalls) => toolCalls.map((call) => ({
          toolCallId: call.toolCallId,
          name: call.name,
          ok: false,
          content: 'No goal is assigned to this execution',
          metadata: { retry: false },
        })),
      },
    });
    const out = await runSessionKernel(host, session.id);
    expect(modelCalls).toBe(1);
    expect(out.status).toBe('idle');
    expect(out.metadata?.outcome).toMatchObject({ kind: 'idle', reason: 'goal_checkpoint_unassigned' });
    const saved = host.store.foldMessages(session.id).flatMap((message) => message.parts).filter((part) => part.type === 'tool_result');
    expect(saved).toEqual([
      expect.objectContaining({ ok: false, name: 'goal_checkpoint', content: 'No goal is assigned to this execution' }),
    ]);
  });

  it('does not save progress again after a resumed unassigned goal_checkpoint [AC:goal-checkpoint-no-goal-once#AC-4]', async () => {
    let modelCalls = 0;
    const { host, session, store } = createHarness({
      model: () => {
        modelCalls += 1;
        return toolResult('goal_checkpoint', `goal-${modelCalls}`);
      },
      host: {
        maxTurnsPerRun: 4,
        executeToolCalls: async (toolCalls) => toolCalls.map((call) => ({
          toolCallId: call.toolCallId,
          name: call.name,
          ok: false,
          content: 'No goal is assigned to this execution',
          metadata: { retry: false },
        })),
      },
    });
    host.store.appendMessage(session.id, 'assistant', [
      {
        type: 'tool_call',
        toolCallId: 'resume-goal',
        name: 'goal_checkpoint',
        input: { kind: 'progress', summary: 'nothing assigned' },
      },
    ]);
    host.store.updateSession(session.id, {
      metadata: {
        ...(store.getSession(session.id)?.metadata ?? {}),
        interrupt: createWaitingApprovalInterrupt({
          toolCallIds: ['resume-goal'],
          approvalIds: [],
        }),
      },
    });
    const out = await runSessionKernel(host, session.id);
    expect(modelCalls).toBe(0);
    expect(out.status).toBe('idle');
    expect(out.metadata?.outcome).toMatchObject({ kind: 'idle', reason: 'goal_checkpoint_unassigned' });
    const saved = host.store.foldMessages(session.id).flatMap((message) => message.parts).filter((part) => part.type === 'tool_result');
    expect(saved).toEqual([
      expect.objectContaining({
        toolCallId: 'resume-goal',
        ok: false,
        name: 'goal_checkpoint',
        content: 'No goal is assigned to this execution',
      }),
    ]);
  });

  it('stops an invalid or unauthorized goal_checkpoint without labeling it unassigned [AC:goal-checkpoint-no-goal-once#AC-5]', async () => {
    const samples = [
      {
        content: 'Invalid checkpoint kind',
        metadata: { retry: false, endReason: 'goal_checkpoint_invalid_kind' },
        reason: 'goal_checkpoint_invalid_kind',
      },
      {
        content: 'Waiting requires an execution reference authorized by goal_dispatch',
        metadata: { retry: false, endReason: 'goal_checkpoint_wait_unauthorized' },
        reason: 'goal_checkpoint_wait_unauthorized',
      },
    ];
    for (const sample of samples) {
      let modelCalls = 0;
      const { host, session } = createHarness({
        model: () => {
          modelCalls += 1;
          return toolResult('goal_checkpoint', `goal-${modelCalls}`);
        },
        host: {
          maxTurnsPerRun: 4,
          executeToolCalls: async (toolCalls) => toolCalls.map((call) => ({
            toolCallId: call.toolCallId,
            name: call.name,
            ok: false,
            content: sample.content,
            metadata: sample.metadata,
          })),
        },
      });
      const out = await runSessionKernel(host, session.id);
      const outcome = out.metadata?.outcome as { kind?: string; reason?: string } | undefined;
      expect(modelCalls).toBe(1);
      expect(out.status).toBe('idle');
      expect(outcome).toMatchObject({ kind: 'idle', reason: sample.reason });
      expect(outcome?.reason).not.toBe('goal_checkpoint_unassigned');
      const saved = host.store.foldMessages(session.id).flatMap((message) => message.parts).filter((part) => part.type === 'tool_result');
      expect(saved).toEqual([
        expect.objectContaining({ ok: false, name: 'goal_checkpoint', content: sample.content }),
      ]);
    }
  });

  it('stops after a successful stopAt tool', async () => {
    let modelCalls = 0;
    const { host, session } = createHarness({
      model: () => {
        modelCalls += 1;
        return toolResult('echo', 'stop-1');
      },
      host: {
        maxTurnsPerRun: 4,
        loopConfig: { stopAtToolNames: ['echo'] },
      },
    });
    const out = await runSessionKernel(host, session.id);
    expect(modelCalls).toBe(1);
    expect(out.metadata?.outcome).toMatchObject({ reason: 'stop_at:echo' });
  });

  it('skips appendix on overflow reprepare', async () => {
    let appendixCalls = 0;
    let turns = 0;
    const { host, session } = createHarness({
      host: {
        maxTurnsPerRun: 2,
        promptBuilder: {
          buildSystemPrompt: async () => 'sys',
          buildMemoryAppendix: () => {
            appendixCalls += 1;
            return 'MEM';
          },
        },
        runTurnWithRetries: async () => {
          turns += 1;
          if (turns === 1) {
            throw new Error('context_length_exceeded');
          }
          return textResult('recovered');
        },
      },
    });
    await runSessionKernel(host, session.id);
    expect(appendixCalls).toBe(1);
    expect(turns).toBe(2);
  });

  it('force-compacts and recovers from upstream context overflow with shrunk input [AC:agent-loop-overflow-resilience#AC-1]', async () => {
    const errors: unknown[] = [
      new Error('HTTP 413'),
      Object.assign(new Error('Request rejected'), { status: 413 }),
      new Error('Context length exceeded'),
      new Error('the context window is full'),
    ];
    for (const err of errors) {
      let turns = 0;
      let forced = 0;
      const seenCounts: number[] = [];
      const { host, session } = createHarness({
        host: {
          autoCompact: async (ctx, opts) => {
            if (!opts?.force) return {};
            forced += 1;
            const folded = host.store.foldMessages(ctx.session.id);
            const firstSeq = folded[0]?.seq ?? 1;
            const endSeq = folded[Math.max(0, folded.length - 2)]?.seq ?? firstSeq;
            host.store.appendReplacement(ctx.session.id, {
              startSeq: firstSeq,
              endSeq,
              role: 'assistant',
              parts: [{ type: 'text', text: 'compact summary' }],
              key: 'compact-summary',
            });
            return { replaced: { startSeq: firstSeq, endSeq } };
          },
          runTurnWithRetries: async (input) => {
            turns += 1;
            seenCounts.push(input.messages.length);
            if (turns === 1) throw err;
            return textResult('recovered');
          },
        },
      });
      host.store.appendMessage(session.id, 'assistant', [
        { type: 'text', text: 'older reply with lengthy historical context to compact' },
      ]);
      host.store.appendMessage(session.id, 'user', [{ type: 'text', text: 'follow up' }]);
      const out = await runSessionKernel(host, session.id);
      expect(out.status).toBe('idle');
      expect(forced).toBe(1);
      expect(turns).toBe(2);
      expect(seenCounts[1]).toBeLessThan(seenCounts[0]!);
      const saved = host.store.foldMessages(session.id).flatMap((item) =>
        item.parts.filter((part) => part.type === 'text').map((part) => part.text)
      );
      expect(saved).toContain('recovered');
    }
  });

  it('distinguishes real HTTP 413 overflow from stray 413 digits and skips backoff retries on SSE overflow [AC:agent-loop-overflow-resilience#AC-1]', () => {
    expect(isContextOverflowError(Object.assign(new Error('too big'), { status: 413 }))).toBe(true);
    expect(isContextOverflowError(new Error('HTTP 413 Payload Too Large'))).toBe(true);
    expect(isContextOverflowError(new Error('HTTP 401 unauthorized request_id=gw-413-a'))).toBe(false);
    expect(isContextOverflowError(Object.assign(new Error('401 req gw-413-a'), { status: 401 }))).toBe(false);
    expect(isContextOverflowError(new Error('GET https://api.example.com/v1/413 failed: ECONNRESET'))).toBe(false);
    expect(retryDelayMs(new Error('context_length_exceeded'), 0)).toBeUndefined();
    expect(retryDelayMs(Object.assign(new Error('Request rejected'), { status: 413 }), 0)).toBeUndefined();
  });

  it('emits stream_reset before overflow retry when a failed attempt streamed partial output [AC:agent-loop-overflow-resilience#AC-1]', async () => {
    let turns = 0;
    const chunks: Array<{ type: string; text?: string; reason?: string }> = [];
    const { host, session } = createHarness({
      host: {
        autoCompact: async (ctx, opts) => {
          if (!opts?.force) return {};
          const folded = host.store.foldMessages(ctx.session.id);
          const firstSeq = folded[0]?.seq ?? 1;
          const endSeq = folded[Math.max(0, folded.length - 2)]?.seq ?? firstSeq;
          host.store.appendReplacement(ctx.session.id, {
            startSeq: firstSeq,
            endSeq,
            role: 'assistant',
            parts: [{ type: 'text', text: 'sum' }],
            key: 'compact-summary',
          });
          return { replaced: { startSeq: firstSeq, endSeq } };
        },
        runTurnWithRetries: async (_input, onStream) => {
          turns += 1;
          if (turns === 1) {
            onStream?.({ type: 'text_delta', text: 'PARTIAL' });
            throw new Error('context_length_exceeded');
          }
          onStream?.({ type: 'text_delta', text: 'FINAL' });
          return textResult('FINAL');
        },
      },
    });
    host.store.appendMessage(session.id, 'assistant', [{ type: 'text', text: 'x'.repeat(200) }]);
    host.store.appendMessage(session.id, 'user', [{ type: 'text', text: 'continue' }]);
    const out = await runSessionKernel(host, session.id, {
      onModelStreamChunk: (chunk) => {
        chunks.push({
          type: chunk.type,
          text: chunk.type === 'text_delta' ? chunk.text : undefined,
          reason: chunk.type === 'stream_reset' ? chunk.reason : undefined,
        });
      },
    });
    expect(out.status).toBe('idle');
    expect(chunks.filter((c) => c.type !== 'assistant_saved')).toEqual([
      { type: 'text_delta', text: 'PARTIAL', reason: undefined },
      { type: 'stream_reset', text: undefined, reason: 'retry' },
      { type: 'text_delta', text: 'FINAL', reason: undefined },
    ]);
  });

  it('stops overflow recovery immediately when aborted during a retry [AC:agent-loop-overflow-resilience#AC-2]', async () => {
    const abortControllers = new Map<string, AbortController>();
    let turns = 0;
    let forced = 0;
    const { host, session } = createHarness({
      host: {
        sessionAbortControllers: abortControllers,
        autoCompact: async (ctx, opts) => {
          if (!opts?.force) return {};
          forced += 1;
          const folded = host.store.foldMessages(ctx.session.id);
          const firstSeq = folded[0]?.seq ?? 1;
          const endSeq = folded[Math.max(0, folded.length - 2)]?.seq ?? firstSeq;
          host.store.appendReplacement(ctx.session.id, {
            startSeq: firstSeq,
            endSeq,
            role: 'assistant',
            parts: [{ type: 'text', text: `s${forced}` }],
            key: 'compact-summary',
          });
          return { replaced: { startSeq: firstSeq, endSeq } };
        },
        runTurnWithRetries: async () => {
          turns += 1;
          if (turns === 2) abortControllers.get(session.id)?.abort(new Error('cancelled'));
          throw new Error('HTTP 413');
        },
      },
    });
    host.store.appendMessage(session.id, 'assistant', [{ type: 'text', text: 'y'.repeat(200) }]);
    host.store.appendMessage(session.id, 'user', [{ type: 'text', text: 'continue' }]);
    const out = await runSessionKernel(host, session.id);
    expect(out.status).toBe('failed');
    expect(forced).toBe(1);
    expect(turns).toBe(2);
  });

  it('keeps prepare view caching enabled in fast mode while isolating overflow skipCache [AC:agent-loop-overflow-resilience#AC-3]', async () => {
    let viewBuilds = 0;
    let attempts = 0;
    const { host, session } = createHarness({
      host: {
        resolveRunProfile: () => resolveRunProfile('fast'),
        prepareMessagesForModel: async (_s, messages) => {
          viewBuilds += 1;
          return messages;
        },
        runTurnWithRetries: async () => {
          attempts += 1;
          if (attempts === 1) throw new Error('temporary failure');
          return textResult('fast ok');
        },
      },
    });
    await expect(runSessionKernel(host, session.id)).rejects.toThrow(/temporary failure/);
    const out = await runSessionKernel(host, session.id);
    expect(out.status).toBe('idle');
    expect(viewBuilds).toBe(1);
  });

  it('compacts a second time with refreshed session summary when the first shrink still overflows [AC:agent-loop-overflow-resilience#AC-2]', async () => {
    let turns = 0;
    let forced = 0;
    const seenSummaries: Array<string | undefined> = [];
    const { host, session } = createHarness({
      host: {
        autoCompact: async (ctx, opts) => {
          if (!opts?.force) return {};
          forced += 1;
          seenSummaries.push(ctx.session.summary);
          const folded = host.store.foldMessages(ctx.session.id);
          const firstSeq = folded[0]?.seq ?? 1;
          const endSeq = folded[Math.max(0, folded.length - 2)]?.seq ?? firstSeq;
          const summaryText = forced === 1 ? 'a'.repeat(80) : 'short';
          host.store.appendReplacement(ctx.session.id, {
            startSeq: firstSeq,
            endSeq,
            role: 'assistant',
            parts: [{ type: 'text', text: summaryText }],
            key: 'compact-summary',
          });
          host.store.updateSession(ctx.session.id, { summary: `round-${forced}` });
          return { replaced: { startSeq: firstSeq, endSeq } };
        },
        runTurnWithRetries: async () => {
          turns += 1;
          if (turns < 3) throw new Error('prompt is too long');
          return textResult('recovered');
        },
      },
    });
    host.store.appendMessage(session.id, 'assistant', [{ type: 'text', text: 'b'.repeat(300) }]);
    host.store.appendMessage(session.id, 'user', [{ type: 'text', text: 'continue' }]);
    const out = await runSessionKernel(host, session.id);
    expect(out.status).toBe('idle');
    expect(forced).toBe(2);
    expect(turns).toBe(3);
    expect(seenSummaries).toEqual([undefined, 'round-1']);
  });

  it('preserves plain-object HTTP 413 status across runTurnWithRetries [AC:agent-loop-overflow-resilience#AC-1]', async () => {
    const adapter: ModelAdapter = {
      name: 'plain-413',
      async runTurn() {
        throw { status: 413, message: 'Payload rejected' };
      },
      async summarizeMessages() {
        return 'summary';
      },
    };
    const stubHost = { env: {}, emitTrace: () => {} } as unknown as ToolLoopHost;
    let caught: unknown;
    try {
      await runTurnWithRetries(
        stubHost,
        adapter,
        {
          agent: agent(),
          systemPrompt: 'sys',
          messages: [],
          tools: [],
        },
        undefined,
        { maxRetries: 2 }
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(isContextOverflowError(caught)).toBe(true);
  });

  it('preserves plain-object SSE overflow error codes across runTurnWithRetries and rejects stray 413 in URLs/non-413 HTTP errors [AC:agent-loop-overflow-resilience#AC-1]', async () => {
    const adapter: ModelAdapter = {
      name: 'plain-sse-code',
      async runTurn() {
        throw { code: 'context_length_exceeded', message: 'upstream rejected' };
      },
      async summarizeMessages() {
        return 'summary';
      },
    };
    const stubHost = { env: {}, emitTrace: () => {} } as unknown as ToolLoopHost;
    let caught: unknown;
    try {
      await runTurnWithRetries(
        stubHost,
        adapter,
        {
          agent: agent(),
          systemPrompt: 'sys',
          messages: [],
          tools: [],
        },
        undefined,
        { maxRetries: 2 }
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(isContextOverflowError(caught)).toBe(true);

    expect(isContextOverflowError(new Error('GET https://api.example.com/v1?status=413 failed'))).toBe(false);
    expect(isContextOverflowError(new Error('upstream failed (request_id=status:413)'))).toBe(false);
    expect(isContextOverflowError(new Error('HTTP 401 Unauthorized (status=413)'))).toBe(false);
    expect(isContextOverflowError(new Error('HTTP/1.1 502 Bad Gateway: status 413'))).toBe(false);
    expect(isContextOverflowError(new Error('HTTP 413 Payload Too Large'))).toBe(true);
    expect(isContextOverflowError(new Error('HTTP error 413'))).toBe(true);
    expect(isContextOverflowError(new Error('HTTP 413: upstream diagnostic status 502'))).toBe(true);
    expect(isContextOverflowError(new Error('Upstream failed (status: 413)'))).toBe(true);

    // Generic outer code must not shadow nested cause overflow code or sibling SSE type.
    expect(
      isContextOverflowError({
        code: 'ERR_UPSTREAM',
        message: 'upstream failed',
        cause: { code: 'context_length_exceeded', message: 'rejected' },
      })
    ).toBe(true);
    expect(
      isContextOverflowError(
        midStreamError('openai', {
          code: 'invalid_request_error',
          type: 'context_length_exceeded',
          message: 'rejected',
        })
      )
    ).toBe(true);

    // Plain object message is classified as overflow immediately on first retry check (no backoff).
    const plainMsgOverflow = { message: 'context window is full' };
    expect(isContextOverflowError(plainMsgOverflow)).toBe(true);
    expect(retryDelayMs(plainMsgOverflow, 0)).toBeUndefined();

    // Deep error -> cause -> error -> cause chains, string `error` field, wrapped HTTP error 413, and `failed with 401` prefix.
    const deepOverflow = {
      error: {
        cause: {
          error: {
            cause: { type: 'context_length_exceeded', message: 'rejected' },
          },
        },
      },
    };
    expect(isContextOverflowError(deepOverflow)).toBe(true);
    expect(retryDelayMs(deepOverflow, 0)).toBeUndefined();
    expect(isContextOverflowError({ error: 'context window is full' })).toBe(true);
    expect(isContextOverflowError(new Error('outer failure', { cause: new Error('HTTP error 413') }))).toBe(true);
    expect(isContextOverflowError(new Error('Remote adapter request failed with 401 (diagnostic status 413)'))).toBe(false);
  });

  it('compares pre-fit against pre-fit when initial fitModelRequest throws HTTP 413 [AC:agent-loop-overflow-resilience#AC-2]', async () => {
    let fitCalls = 0;
    let modelCalls = 0;
    const { host, session } = createHarness({
      host: {
        autoCompact: async (_ctx, opts) => (opts?.force ? { replaced: { startSeq: 1, endSeq: 1 } } : {}),
        fitModelRequest: async (input) => {
          fitCalls += 1;
          if (fitCalls === 1) throw new Error('HTTP 413');
          return {
            ...input,
            messages: [
              {
                id: 'shorter-fitted',
                sessionId: session.id,
                role: 'user',
                parts: [{ type: 'text', text: 'S'.repeat(10) }],
                createdAt: new Date(0).toISOString(),
              },
            ],
          };
        },
        runTurnWithRetries: async () => {
          modelCalls += 1;
          return textResult('should-not-run');
        },
      },
    });
    host.store.appendMessage(session.id, 'assistant', [{ type: 'text', text: 'x'.repeat(200) }]);
    await expect(runSessionKernel(host, session.id)).rejects.toThrow(/413/);
    expect(fitCalls).toBe(1);
    expect(modelCalls).toBe(0);
  });

  it('uses the second forced compact attempt when retry fitModelRequest throws HTTP 413 after shrinking pre-fit input [AC:agent-loop-overflow-resilience#AC-2]', async () => {
    let compactCalls = 0;
    let fitCalls = 0;
    let modelCalls = 0;
    const sizes = [600, 320, 80];
    const { host, session } = createHarness({
      host: {
        autoCompact: async (_ctx, opts) => {
          if (!opts?.force) return {};
          compactCalls += 1;
          return { replaced: { startSeq: compactCalls, endSeq: compactCalls } };
        },
        prepareMessagesForModel: async (_s, messages) => {
          const len = sizes[Math.min(compactCalls, sizes.length - 1)]!;
          return [
            {
              ...messages[0]!,
              parts: [{ type: 'text', text: 'P'.repeat(len) }],
            },
          ];
        },
        fitModelRequest: async (input) => {
          fitCalls += 1;
          const total = input.messages.reduce(
            (sum, m) => sum + m.parts.reduce((ps, p) => ps + (p.type === 'text' ? p.text.length : 0), 0),
            0
          );
          if (total > 150) throw new Error('HTTP 413');
          return input;
        },
        runTurnWithRetries: async () => {
          modelCalls += 1;
          return textResult('recovered-on-second-compact');
        },
      },
    });
    const out = await runSessionKernel(host, session.id);
    expect(out.status).toBe('idle');
    expect(compactCalls).toBe(2);
    expect(fitCalls).toBe(3);
    expect(modelCalls).toBe(1);
  });

  it('compares shrink after handoff and fitModelRequest so equal final model input does not retry [AC:agent-loop-overflow-resilience#AC-2]', async () => {
    let turns = 0;
    let forced = 0;
    const { host, session } = createHarness({
      host: {
        autoCompact: async (ctx, opts) => {
          if (!opts?.force) return {};
          forced += 1;
          const folded = host.store.foldMessages(ctx.session.id);
          const firstSeq = folded[0]?.seq ?? 1;
          const endSeq = folded[Math.max(0, folded.length - 2)]?.seq ?? firstSeq;
          host.store.appendReplacement(ctx.session.id, {
            startSeq: firstSeq,
            endSeq,
            role: 'assistant',
            parts: [{ type: 'text', text: 'tiny' }],
            key: 'compact-summary',
          });
          return { replaced: { startSeq: firstSeq, endSeq } };
        },
        fitModelRequest: async (input) => ({
          ...input,
          messages: [
            {
              id: 'fixed-fitted',
              sessionId: session.id,
              role: 'user',
              parts: [{ type: 'text', text: 'F'.repeat(155) }],
              createdAt: new Date(0).toISOString(),
            },
          ],
        }),
        runTurnWithRetries: async () => {
          turns += 1;
          throw new Error('context_length_exceeded');
        },
      },
    });
    host.store.appendMessage(session.id, 'assistant', [{ type: 'text', text: 'x'.repeat(200) }]);
    host.store.appendMessage(session.id, 'user', [{ type: 'text', text: 'continue' }]);
    await expect(runSessionKernel(host, session.id)).rejects.toThrow(/context_length_exceeded/);
    expect(forced).toBe(1);
    expect(turns).toBe(1);
  });

  it('routes abort errors during overflow reprepare through standard abort handling [AC:agent-loop-overflow-resilience#AC-2]', async () => {
    const abortControllers = new Map<string, AbortController>();
    let prepareCalls = 0;
    const { host, session } = createHarness({
      host: {
        sessionAbortControllers: abortControllers,
        autoCompact: async (_ctx, opts) => (opts?.force ? { replaced: { startSeq: 1, endSeq: 1 } } : {}),
        prepareMessagesForModel: async (_s, messages) => {
          prepareCalls += 1;
          if (prepareCalls === 2) {
            abortControllers.get(session.id)?.abort(new Error('aborted during reprepare'));
            throw new Error('aborted during reprepare');
          }
          return messages;
        },
        runTurnWithRetries: async () => {
          throw new Error('HTTP 413');
        },
      },
    });
    const out = await runSessionKernel(host, session.id);
    expect(out.status).toBe('failed');
    expect(prepareCalls).toBe(2);
  });

  it('stops overflow retries immediately when compaction grows or fails to shrink prepared message size [AC:agent-loop-overflow-resilience#AC-2]', async () => {
    for (const extraText of ['G'.repeat(5000), '']) {
      let turns = 0;
      let forced = 0;
      let prepareCalls = 0;
      const { host, session } = createHarness({
        host: {
          autoCompact: async (_ctx, opts) => {
            if (!opts?.force) return {};
            forced += 1;
            return { replaced: { startSeq: forced, endSeq: forced } };
          },
          prepareMessagesForModel: async (_s, messages) => {
            prepareCalls += 1;
            if (prepareCalls === 2 && extraText) {
              return [
                ...messages,
                {
                  id: 'grown-summary',
                  sessionId: session.id,
                  role: 'assistant',
                  parts: [{ type: 'text', text: extraText }],
                  createdAt: new Date(0).toISOString(),
                },
              ];
            }
            return messages;
          },
          runTurnWithRetries: async () => {
            turns += 1;
            throw new Error('context_length_exceeded');
          },
        },
      });
      await expect(runSessionKernel(host, session.id)).rejects.toThrow(/context_length_exceeded/);
      expect(forced).toBe(1);
      expect(turns).toBe(1);
    }
  });

  it('stops overflow retries when compaction replaces nothing [AC:agent-loop-overflow-resilience#AC-2]', async () => {
    let turns = 0;
    let forced = 0;
    const { host, session } = createHarness({
      host: {
        autoCompact: async (_ctx, opts) => {
          if (opts?.force) forced += 1;
          return {};
        },
        runTurnWithRetries: async () => {
          turns += 1;
          throw new Error('HTTP 413');
        },
      },
    });
    await expect(runSessionKernel(host, session.id)).rejects.toThrow(/413/);
    expect(forced).toBe(1);
    expect(turns).toBe(1);
  });

  it('stops after one appendix-only overflow retry when compaction replaces nothing [AC:agent-loop-overflow-resilience#AC-2]', async () => {
    let turns = 0;
    let forced = 0;
    const { host, session } = createHarness({
      host: {
        autoCompact: async (_ctx, opts) => {
          if (opts?.force) forced += 1;
          return {};
        },
        promptBuilder: {
          buildSystemPrompt: async () => 'sys',
          buildMemoryAppendix: () => 'MEM',
        },
        runTurnWithRetries: async () => {
          turns += 1;
          throw new Error('HTTP 413');
        },
      },
    });
    await expect(runSessionKernel(host, session.id)).rejects.toThrow(/413/);
    expect(forced).toBe(1);
    expect(turns).toBe(2);
  });

  it('does not spin when a later overflow compaction replaces nothing [AC:agent-loop-overflow-resilience#AC-2]', async () => {
    let turns = 0;
    let forced = 0;
    const { host, session } = createHarness({
      host: {
        autoCompact: async (ctx, opts) => {
          if (!opts?.force) return {};
          forced += 1;
          if (forced > 1) return {};
          const folded = host.store.foldMessages(ctx.session.id);
          const firstSeq = folded[0]?.seq ?? 1;
          const endSeq = folded[Math.max(0, folded.length - 2)]?.seq ?? firstSeq;
          host.store.appendReplacement(ctx.session.id, {
            startSeq: firstSeq,
            endSeq,
            role: 'assistant',
            parts: [{ type: 'text', text: 'shrunk' }],
            key: 'compact-summary',
          });
          return { replaced: { startSeq: firstSeq, endSeq } };
        },
        runTurnWithRetries: async () => {
          turns += 1;
          throw new Error('exceeds token limit');
        },
      },
    });
    host.store.appendMessage(session.id, 'assistant', [{ type: 'text', text: 'z'.repeat(200) }]);
    host.store.appendMessage(session.id, 'user', [{ type: 'text', text: 'continue' }]);
    await expect(runSessionKernel(host, session.id)).rejects.toThrow(/exceeds token limit/);
    expect(forced).toBe(2);
    expect(turns).toBe(2);
  });

  it('composes promptCacheKey from turn tools, epoch, and bust key', async () => {
    let cacheKey: string | undefined;
    const { host, session, echo } = createHarness({
      host: {
        promptCacheEpoch: 7,
        loopConfig: { promptCacheBustKey: 'bust' },
        resolveTurnTools: () => ({
          tools: [echo],
          allowExternalAiTools: false,
          promptCacheKey: 'toolset',
        }),
        runTurnWithRetries: async (input) => {
          cacheKey = input.promptCacheKey;
          return textResult('ok');
        },
      },
    });
    await runSessionKernel(host, session.id);
    expect(cacheKey).toBe('toolset:7:bust');
  });

  it('promotes reasoning to text when the assistant body is empty', async () => {
    const { host, session, store } = createHarness({
      model: () => ({
        stopReason: 'end',
        assistantParts: [{ type: 'reasoning', text: 'the real answer' }],
      }),
    });
    await runSessionKernel(host, session.id);
    const fold = store.foldMessages(session.id);
    const texts = fold.flatMap((m) =>
      m.parts.filter((p) => p.type === 'text').map((p) => (p.type === 'text' ? p.text : ''))
    );
    expect(texts).toContain('the real answer');
  });

  it('resumes interrupt tools with resolved turn tools and allowExternal', async () => {
    let seen: { allow?: boolean; names?: string[] } = {};
    const extra: ToolContract = {
      name: 'dyn_echo',
      description: 'dyn',
      inputSchema: {},
      approvalMode: 'never',
      sideEffectLevel: 'none',
      execute: async () => ({ ok: true, content: 'dyn' }),
    };
    const { host, session, surface } = createHarness({
      model: () => textResult('after resume'),
      host: {
        resolveTurnTools: () => ({ tools: [extra], allowExternalAiTools: true }),
        executeToolCalls: async (calls, _ctx, allowExternal, _sid, turnTools) => {
          seen = { allow: allowExternal, names: (turnTools ?? []).map((t) => t.name) };
          return calls.map((c) => ({
            toolCallId: c.toolCallId,
            name: c.name,
            ok: true,
            content: 'ok',
          }));
        },
      },
    });
    surface.appendMessage(session.id, 'assistant', [
      { type: 'tool_call', toolCallId: 'resume-1', name: 'dyn_echo', input: {} },
    ]);
    host.store.updateSession(session.id, {
      metadata: {
        interrupt: createWaitingApprovalInterrupt({
          toolCallIds: ['resume-1'],
          approvalIds: [],
        }),
      },
    });
    await runSessionKernel(host, session.id);
    expect(seen.allow).toBe(true);
    expect(seen.names).toEqual(['dyn_echo']);
  });

  it('does not execute a repeated call the approval gate already closed on a normal turn', async () => {
    const executed: string[] = [];
    let live: TurnKernelStore | undefined;
    let turns = 0;
    const { host, session, store } = createHarness({
      model: () => {
        turns += 1;
        if (turns === 1) {
          return {
            stopReason: 'tool_use',
            assistantParts: [
              { type: 'tool_call', toolCallId: 'nope', name: 'echo', input: { n: 1 } },
              { type: 'tool_call', toolCallId: 'yes', name: 'echo', input: { n: 2 } },
            ],
          };
        }
        return textResult('done');
      },
      host: {
        checkToolApprovals: (calls, _ctx, current) => {
          const rejected = calls.filter((call) => call.toolCallId === 'nope');
          live?.appendMessage(
            current.id,
            'tool',
            rejected.map((call) => ({
              type: 'tool_result' as const,
              toolCallId: call.toolCallId,
              name: call.name,
              ok: false,
              content: 'Approval was rejected.',
            }))
          );
          return 'proceed';
        },
        executeToolCalls: async (calls) => {
          executed.push(...calls.map((call) => call.toolCallId));
          return calls.map((call) => ({
            toolCallId: call.toolCallId,
            name: call.name,
            ok: true,
            content: 'ran',
          }));
        },
      },
    });
    live = store;
    await runSessionKernel(host, session.id);
    expect(executed).toEqual(['yes']);
    const results = store.foldMessages(session.id).flatMap((message) =>
      message.parts.filter((part) => part.type === 'tool_result' && part.toolCallId === 'nope')
    );
    expect(results).toHaveLength(1);
  });

  it('skips calls the approval gate reports closed without folding them back open', async () => {
    const executed: string[] = [];
    let turns = 0;
    const { host, session } = createHarness({
      model: () => {
        turns += 1;
        if (turns === 1) {
          return {
            stopReason: 'tool_use',
            assistantParts: [
              { type: 'tool_call', toolCallId: 'nope', name: 'echo', input: { n: 1 } },
              { type: 'tool_call', toolCallId: 'yes', name: 'echo', input: { n: 2 } },
            ],
          };
        }
        return textResult('done');
      },
      host: {
        checkToolApprovals: (_calls, _ctx, _session, extras) => {
          if (extras?.closedByGate) {
            extras.closedByGate.reported = true;
            extras.closedByGate.ids.push('nope');
          }
          return 'proceed';
        },
        executeToolCalls: async (calls) => {
          executed.push(...calls.map((call) => call.toolCallId));
          return calls.map((call) => ({
            toolCallId: call.toolCallId,
            name: call.name,
            ok: true,
            content: 'ran',
          }));
        },
      },
    });
    await runSessionKernel(host, session.id);
    expect(executed).toEqual(['yes']);
  });

  it('ID 复用连续两轮只执行一次', async () => {
    const waves: Array<Array<{ id: string; n: unknown }>> = [];
    let turns = 0;
    const { host, session } = createHarness({
      model: () => {
        turns += 1;
        if (turns <= 2) {
          return {
            stopReason: 'tool_use',
            assistantParts: [
              {
                type: 'tool_call',
                toolCallId: 'heuristic_read_dir',
                name: 'echo',
                input: { n: turns },
              },
            ],
          };
        }
        return textResult('done');
      },
      host: {
        executeToolCalls: async (calls) => {
          waves.push(calls.map((call) => ({ id: call.toolCallId, n: call.input.n })));
          return calls.map((call) => ({
            toolCallId: call.toolCallId,
            name: call.name,
            ok: true,
            content: 'ran',
          }));
        },
      },
    });
    await runSessionKernel(host, session.id);
    expect(waves).toEqual([
      [{ id: 'heuristic_read_dir', n: 1 }],
      [{ id: 'heuristic_read_dir', n: 2 }],
    ]);
  });

  it('恢复波次时把已定审批交给审批门，不再另建审批', async () => {
    const executed: string[] = [];
    let settled: readonly string[] | undefined;
    let created = 0;
    const { host, session } = createHarness({
      model: () => textResult('after'),
      host: {
        checkToolApprovals: (_calls, _ctx, _session, extras) => {
          settled = extras?.settledApprovalIds;
          if (settled?.includes('ap-approved')) return 'proceed';
          created += 1;
          return 'waiting';
        },
        executeToolCalls: async (calls) => {
          executed.push(...calls.map((call) => call.toolCallId));
          return calls.map((call) => ({
            toolCallId: call.toolCallId,
            name: call.name,
            ok: true,
            content: 'ran',
          }));
        },
      },
    });
    host.store.appendMessage(session.id, 'assistant', [
      { type: 'tool_call', toolCallId: 'bash-1', name: 'echo', input: { cmd: 'ls' } },
    ]);
    host.store.updateSession(session.id, {
      status: 'idle',
      metadata: {
        interrupt: createWaitingApprovalInterrupt({
          toolCallIds: ['bash-1'],
          approvalIds: ['ap-approved'],
        }),
      },
    });
    await runSessionKernel(host, session.id);
    expect(settled).toEqual(['ap-approved']);
    expect(created).toBe(0);
    expect(executed).toEqual(['bash-1']);
  });

  it('does not execute a tool the approval gate already closed', async () => {
    const executed: string[] = [];
    let live: TurnKernelStore | undefined;
    const { host, session, store } = createHarness({
      model: () => textResult('after'),
      host: {
        checkToolApprovals: (calls, _ctx, current) => {
          live?.appendMessage(
            current.id,
            'tool',
            calls.map((call) => ({
              type: 'tool_result' as const,
              toolCallId: call.toolCallId,
              name: call.name,
              ok: false,
              content: 'Approval was rejected.',
            }))
          );
          return 'proceed';
        },
        executeToolCalls: async (calls) => {
          executed.push(...calls.map((call) => call.toolCallId));
          return calls.map((call) => ({
            toolCallId: call.toolCallId,
            name: call.name,
            ok: true,
            content: 'ran',
          }));
        },
      },
    });
    live = store;
    host.store.appendMessage(session.id, 'assistant', [
      { type: 'tool_call', toolCallId: 'rejected-1', name: 'echo', input: {} },
    ]);
    host.store.updateSession(session.id, {
      metadata: {
        interrupt: createWaitingApprovalInterrupt({
          toolCallIds: ['rejected-1'],
          approvalIds: ['ap-rejected'],
        }),
      },
    });
    await runSessionKernel(host, session.id);
    expect(executed).toEqual([]);
    const folded = store.foldMessages(session.id);
    expect(
      folded.some((message) =>
        message.parts.some(
          (part) => part.type === 'tool_result' && part.content === 'Approval was rejected.'
        )
      )
    ).toBe(true);
    expect(store.getSession(session.id)?.metadata?.interrupt).toBeUndefined();
  });

  it('keeps metadata written while resumed tools run', async () => {
    let live: TurnKernelStore | undefined;
    const { host, session, store } = createHarness({
      model: () => textResult('after'),
      host: {
        executeToolCalls: async (calls, _ctx, _allow, sessionId) => {
          const current = live?.getSession(sessionId);
          live?.updateSession(sessionId, {
            metadata: { ...(current?.metadata ?? {}), dynToolsUsed: ['dyn_echo'] },
          });
          return calls.map((call) => ({
            toolCallId: call.toolCallId,
            name: call.name,
            ok: true,
            content: 'ok',
          }));
        },
      },
    });
    live = store;
    host.store.appendMessage(session.id, 'assistant', [
      { type: 'tool_call', toolCallId: 'resume-meta', name: 'echo', input: {} },
    ]);
    host.store.updateSession(session.id, {
      metadata: {
        interrupt: createWaitingApprovalInterrupt({
          toolCallIds: ['resume-meta'],
          approvalIds: [],
        }),
      },
    });
    await runSessionKernel(host, session.id);
    const metadata = store.getSession(session.id)?.metadata ?? {};
    expect(metadata.dynToolsUsed).toEqual(['dyn_echo']);
    expect(metadata.interrupt).toBeUndefined();
  });

  it('returns to waiting_approval while a sibling approval is still pending', async () => {
    const { host, session, approvals, calls } = createHarness();
    approvals.push({
      id: 'ap-2',
      sessionId: session.id,
      toolName: 'bash',
      status: 'pending',
      args: {},
      createdAt: '',
    });
    host.store.updateSession(session.id, {
      status: 'idle',
      metadata: {
        interrupt: createWaitingApprovalInterrupt({
          toolCallIds: ['c1'],
          approvalIds: ['ap-2'],
        }),
      },
    });
    const out = await runSessionKernel(host, session.id);
    expect(out.status).toBe('waiting_approval');
    expect(calls.execute).toBe(0);
  });

  it('rewinds uncommitted tail on finishFailed', async () => {
    const { host, session, store, surface } = createHarness({
      host: {
        runTurnWithRetries: async () => {
          throw new Error('boom-no-recover');
        },
      },
    });
    const userSeq = store.foldMessages(session.id).at(-1)?.seq ?? 1;
    host.store.updateSession(session.id, {
      metadata: {
        [CHECKPOINTS_METADATA_KEY]: [
          {
            id: 'ck-1',
            sessionId: session.id,
            seq: userSeq,
            turn: 0,
            label: 'closed',
            createdAt: new Date().toISOString(),
          },
        ],
      },
    });
    surface.appendMessage(session.id, 'assistant', [{ type: 'text', text: 'uncommitted' }]);
    await expect(runSessionKernel(host, session.id)).rejects.toThrow('boom-no-recover');
    const fold = store.foldMessages(session.id);
    expect(fold.some((m) => m.parts.some((p) => p.type === 'text' && p.text === 'uncommitted'))).toBe(
      false
    );
  });

  it('replaces last-turn tool calls with fallback copy', async () => {
    const { host, session, store } = createHarness({
      model: () => ({
        stopReason: 'tool_use',
        finishReason: 'tool_calls',
        assistantParts: [
          { type: 'text', text: 'I will keep searching.' },
          { type: 'tool_call', toolCallId: 'c1', name: 'echo', input: {} },
        ],
      }),
      host: {
        maxTurnsPerRun: 1,
        loopConfig: {
          forceAnswerOnLastTurn: true,
          lastTurnFallback: '到上限了',
        },
        executeToolCalls: async () => {
          throw new Error('must not run');
        },
      },
    });
    await runSessionKernel(host, session.id);
    const fold = store.foldMessages(session.id);
    const last = fold.filter((m) => m.role === 'assistant').at(-1);
    expect(last?.parts.some((p) => p.type === 'text' && p.text.includes('到上限了'))).toBe(true);
    expect(last?.parts.some((p) => p.type === 'tool_call')).toBe(false);
  });

  it('records a forced last-turn answer as a turn-limit end, not a normal end [AC:bot-finish-follow-through#AC-11]', async () => {
    const outcomes: Array<{ outcome: string; reason?: unknown; answered?: unknown }> = [];
    const gateTurns: Array<boolean | undefined> = [];
    let calls = 0;
    const { host, session } = createHarness({
      model: () => {
        calls += 1;
        return calls === 1
          ? toolResult('echo', 'c-first')
          : { stopReason: 'end', finishReason: 'stop', assistantParts: [{ type: 'text', text: 'ran out of turns' }] };
      },
      host: {
        maxTurnsPerRun: 2,
        loopConfig: { forceAnswerOnLastTurn: true },
        evaluateGoalGate: async ({ finalTurn }) => {
          gateTurns.push(finalTurn);
          return { met: true };
        },
        onSessionOutcome: (input) => {
          outcomes.push({ outcome: input.outcome, reason: input.signals?.reason, answered: input.signals?.answered });
        },
      },
    });
    const out = await runSessionKernel(host, session.id);
    expect(out.metadata?.outcome).toEqual({ kind: 'idle', reason: 'max_turns', answered: true });
    expect(gateTurns).toEqual([true]);
    expect(outcomes).toEqual([{ outcome: 'partial', reason: 'max_turns_exhausted', answered: true }]);
  });

  it('keeps a normal end as `end` and tells the goal gate it is not the last turn [AC:bot-finish-follow-through#AC-11]', async () => {
    const gateTurns: Array<boolean | undefined> = [];
    const { host, session } = createHarness({
      model: () => ({ stopReason: 'end', finishReason: 'stop', assistantParts: [{ type: 'text', text: 'done' }] }),
      host: {
        maxTurnsPerRun: 5,
        loopConfig: { forceAnswerOnLastTurn: true },
        evaluateGoalGate: async ({ finalTurn }) => {
          gateTurns.push(finalTurn);
          return { met: true };
        },
      },
    });
    const out = await runSessionKernel(host, session.id);
    expect(out.metadata?.outcome).toEqual({ kind: 'idle', reason: 'end' });
    expect(gateTurns).toEqual([false]);
  });

  it('emits onSessionOutcome partial for max_turns', async () => {
    const outcomes: Array<{ outcome: string; reason?: unknown }> = [];
    const { host, session } = createHarness({
      model: () => toolResult('echo', `c-${Date.now()}`),
      host: {
        maxTurnsPerRun: 1,
        loopConfig: { forceAnswerOnLastTurn: false },
        onSessionOutcome: (input) => {
          outcomes.push({ outcome: input.outcome, reason: input.signals?.reason });
        },
      },
    });
    await runSessionKernel(host, session.id);
    expect(outcomes.some((o) => o.outcome === 'partial' && o.reason === 'max_turns_exhausted')).toBe(
      true
    );
  });

  it('feeds the refreshed session into the goal gate so turns accumulate', async () => {
    const turns: number[] = [];
    const { host, session, store } = createHarness({
      model: () => textResult('still working'),
      host: {
        maxTurnsPerRun: 2,
        evaluateGoalGate: async ({ session: live }) => {
          const gate = createGoalGateFromMetadata(live.metadata, {
            RAW_AGENT_GOAL_GATE: '1',
            RAW_AGENT_GOAL_MAX_TURNS: '8',
          });
          if (!gate) throw new Error('goal gate missing');
          await gate.evaluate({
            snapshot: 'work',
            judge: async () => JSON.stringify({ met: false, reason: 'not yet' }),
          });
          host.mergeSessionMetadata!(live.id, gate.metadataPatch());
          turns.push(gate.getTurnsUsed());
          return { met: false, reason: 'not yet' };
        },
      },
    });
    store.updateSession(session.id, { metadata: { goalCondition: 'ship the fix' } });
    await runSessionKernel(host, session.id);
    expect(turns).toEqual([1, 2]);
    const ledger = store.getSession(session.id)?.metadata?.goalLedger;
    expect(Array.isArray(ledger) && ledger.length).toBe(2);
  });

  it('re-reads permission mode before the next tool wave', async () => {
    const modes: unknown[] = [];
    let executes = 0;
    const { host, session, store } = createHarness({
      model: () => {
        executes += 1;
        return executes < 3 ? toolResult('echo', `c-${executes}`) : textResult('done');
      },
      host: {
        maxTurnsPerRun: 3,
        checkToolApprovals: (_calls, _ctx, current) => {
          modes.push(current.metadata?.permissionMode ?? 'auto');
          return current.metadata?.permissionMode === 'plan' ? 'skip' : 'proceed';
        },
        executeToolCalls: async (calls) => {
          const current = store.getSession(session.id);
          store.updateSession(session.id, {
            metadata: { ...(current?.metadata ?? {}), permissionMode: 'plan' },
          });
          return calls.map((call) => ({
            toolCallId: call.toolCallId,
            name: call.name,
            ok: true,
            content: 'ok',
          }));
        },
      },
    });
    await runSessionKernel(host, session.id);
    expect(modes[0]).toBe('auto');
    expect(modes[1]).toBe('plan');
    expect(executes).toBe(3);
  });

  it('parks the session when a tool wave is held for approval', async () => {
    const persisted: string[] = [];
    const { host, session, store } = createHarness({
      model: () => toolResult('echo', 'call-1'),
      host: {
        executeToolCalls: async (calls) =>
          calls.map((call) => ({
            toolCallId: call.toolCallId,
            name: call.name,
            ok: false,
            content: '',
            hold: 'approval' as const,
          })),
        processToolResults: (results) => {
          persisted.push(...results.map((result) => result.toolCallId));
        },
      },
    });
    const out = await runSessionKernel(host, session.id);
    expect(out.status).toBe('waiting_approval');
    expect(persisted).toEqual([]);
    expect(store.foldMessages(session.id).some((message) => message.role === 'tool')).toBe(false);
  });

  it('parks again when a resumed tool wave is held for approval', async () => {
    const { host, session, store, approvals } = createHarness({
      host: {
        executeToolCalls: async (calls) =>
          calls.map((call) => ({
            toolCallId: call.toolCallId,
            name: call.name,
            ok: false,
            content: '',
            hold: 'approval' as const,
          })),
        processToolResults: (results) => {
          if (results.length > 0) throw new Error('held result must not be persisted');
        },
      },
    });
    store.appendMessage(session.id, 'assistant', [
      { type: 'tool_call', toolCallId: 'call-1', name: 'echo', input: {} },
    ]);
    approvals.push({
      id: 'ap-approved',
      sessionId: session.id,
      toolName: 'echo',
      status: 'approved',
      args: {},
      createdAt: new Date().toISOString(),
    });
    store.updateSession(session.id, {
      status: 'idle',
      metadata: {
        interrupt: createWaitingApprovalInterrupt({
          toolCallIds: ['call-1'],
          approvalIds: ['ap-approved'],
        }),
      },
    });
    const out = await runSessionKernel(host, session.id);
    expect(out.status).toBe('waiting_approval');
  });
});

it('rejected contender preserves the active controller [AC:session-multiprocess-state-consistency#AC-2]', async () => {
  let entered!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const controllers = new Map<string, AbortController>();
  const { host, session } = createHarness({ model: async () => { entered(); await gate; return textResult('done'); }, host: {sessionAbortControllers:controllers} });
  const running = runSessionKernel(host, session.id);
  try {
    await ready;
    const controller = controllers.get(session.id);
    expect(controller).toBeDefined();
    await expect(runSessionKernel(host,session.id)).rejects.toThrow(/writer claim/i);
    expect(controllers.get(session.id)).toBe(controller);
  } finally { release(); await running; }
  expect(controllers.has(session.id)).toBe(false);
});

it('public kernel keeps model, asynchronous completion and release inside its admitted writer scope', async () => {
  const scope = new AsyncLocalStorage<string>();
  const observed: string[] = [];
  const { host, store, session } = createHarness();
  const checkScope = (phase: string) => {
    expect(scope.getStore()).toBeTruthy();
    expect(scope.getStore()).toBe(store.getSession(session.id)?.activeWriterRunId);
    observed.push(phase);
  };
  store.runWithWriter = (_id, runId, fn) => scope.run(runId, fn);
  host.runTurnWithRetries = async () => { checkScope('model'); return textResult('done'); };
  host.handleTurnCompletion = async record => {
    await Promise.resolve();
    checkScope('completion');
    return store.updateSession(record.id, { status: 'idle' });
  };
  const release = store.releaseWriter;
  store.releaseWriter = (id, runId) => { checkScope('release'); release(id, runId); };
  await runSessionKernel(host, session.id);
  expect(observed).toEqual(['model', 'completion', 'release']);
  expect(store.getSession(session.id)?.activeWriterRunId).toBeUndefined();
  expect(scope.getStore()).toBeUndefined();
});


it('continues after a completed tool wave without replaying it [AC:model-retry-progress#AC-2]', async () => {
  vi.useFakeTimers();
  try {
    let count = 0;
    const { host, session, calls, store } = createHarness({ model: () => {
      count++;
      if (count === 1) return toolResult('echo');
      if (count <= 4) throw new Error('fetch failed');
      return textResult('recovered after tool');
    }});
    host.runTurnWithRetries = (input, stream) => runTurnWithRetries({ env: {} } as ToolLoopHost, host.modelAdapter, input, stream);
    const pending = runSessionKernel(host, session.id).catch(e => e);
    await vi.runAllTimersAsync();
    const ended = await pending;
    expect(ended.status).toBe('idle');
    expect(calls.execute).toBe(1);
    expect(store.foldMessages(session.id).filter(m => m.role === 'user')).toHaveLength(1);
    expect(store.foldMessages(session.id).at(-1)?.parts).toEqual([{ type: 'text', text: 'recovered after tool' }]);
  } finally { vi.useRealTimers(); }
});

describe('kernel runtime safety regressions [AC:semantic-tool-repeat-guard#AC-4]', () => {
  it('delivers [risk-advisory] on the immediate next turn (including lastTurn) and hook systemMessage on the same turn [AC:semantic-tool-repeat-guard#AC-4]', async () => {
    const seenByTurn: string[][] = [];
    let callCount = 0;
    const { host, session } = createHarness({
      host: {
        maxTurnsPerRun: 2,
        env: {
          RAW_AGENT_RISK_ENGINE: '1',
          RAW_AGENT_RISK_ITERATION_NEAR_GAP: '2',
          RAW_AGENT_RECOVERY_TOOL_FAIL_STREAK: '99',
          RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '99',
        },
        loopConfig: {
          forceAnswerOnLastTurn: true,
          compactEveryTurn: false,
          spinWatchdog: false,
          hitlLatch: false,
        },
        runLifecycleHook: async ({ phase, turn }) => {
          if (phase === 'session_start') return { systemMessage: '[hook] session-start-visible' };
          if (phase === 'before_turn') return { systemMessage: `[hook] before-turn-${turn}` };
          return {};
        },
        runTurnWithRetries: async (input) => {
          const texts = input.messages.flatMap((m) =>
            m.parts.filter((p) => p.type === 'text').map((p) => (p.type === 'text' ? p.text : ''))
          );
          seenByTurn.push(texts);
          callCount += 1;
          if (callCount === 1) return toolResult('echo', 'c-risk-1');
          return textResult('final answer');
        },
      },
    });

    const out = await runSessionKernel(host, session.id);
    expect(out.status).toBe('idle');
    expect(seenByTurn).toHaveLength(2);
    // Turn 0 must immediately see both session_start and before_turn systemMessages
    expect(seenByTurn[0]?.some((t) => t.includes('[hook] session-start-visible'))).toBe(true);
    expect(seenByTurn[0]?.some((t) => t.includes('[hook] before-turn-0'))).toBe(true);
    // Turn 1 (which is also lastTurn) must immediately see [risk-advisory] enqueued at end of turn 0 + before-turn-1
    expect(seenByTurn[1]?.some((t) => t.includes('[risk-advisory]'))).toBe(true);
    expect(seenByTurn[1]?.some((t) => t.includes('[hook] before-turn-1'))).toBe(true);
  });

  it('fires ReasoningSpinWatchdog on real consecutive reasoning-only turns without mocking noteParts [AC:semantic-tool-repeat-guard#AC-4]', async () => {
    let turns = 0;
    const traces: Array<{ kind: string; data?: Record<string, unknown> }> = [];
    const { host, session, store } = createHarness({
      model: () => {
        turns += 1;
        return {
          stopReason: 'end',
          assistantParts: [{ type: 'reasoning', text: `unique thinking step ${turns}` }],
        };
      },
      host: {
        maxTurnsPerRun: 6,
        loopConfig: {
          spinWatchdog: true,
          spinWatchdogMaxConsecutive: 3,
          forceAnswerOnLastTurn: false,
          compactEveryTurn: false,
        },
        evaluateGoalGate: async () => ({ met: false, reason: 'still thinking' }),
        emitTrace: (_id, event) => {
          traces.push({ kind: event.kind, data: event.data });
        },
      },
    });

    const out = await runSessionKernel(host, session.id);
    expect(turns).toBe(3);
    expect(out.metadata?.outcome).toMatchObject({ reason: 'reasoning_spin' });
    expect(traces.some((t) => t.kind === 'reasoning_spin_abort')).toBe(true);
    const systemTexts = store
      .foldMessages(session.id)
      .filter((m) => m.role === 'system')
      .flatMap((m) => m.parts)
      .filter((p) => p.type === 'text')
      .map((p) => (p.type === 'text' ? p.text : ''));
    expect(systemTexts.some((t) => t.includes('[recovery] Stopped:') && t.includes('reasoning'))).toBe(true);

    // A legitimate 1-turn reasoning-only reply still promotes to text and ends normally without tripping spin abort.
    const single = createHarness({
      model: () => ({
        stopReason: 'end',
        assistantParts: [{ type: 'reasoning', text: 'concise final answer in reasoning channel' }],
      }),
      host: {
        maxTurnsPerRun: 3,
        loopConfig: {
          spinWatchdog: true,
          spinWatchdogMaxConsecutive: 3,
          forceAnswerOnLastTurn: false,
          compactEveryTurn: false,
        },
      },
    });
    const singleOut = await runSessionKernel(single.host, single.session.id);
    expect(singleOut.status).toBe('idle');
    expect(singleOut.metadata?.outcome).toMatchObject({ reason: 'end' });
    const singleAssistant = single.store.foldMessages(single.session.id).find((m) => m.role === 'assistant');
    expect(singleAssistant?.parts.some((p) => p.type === 'text' && p.text.includes('concise final answer'))).toBe(true);
  });

  it('safely recovers captureTurnMessages on deeply nested or non-cloneable objects without stranding session running [AC:semantic-tool-repeat-guard#AC-4]', async () => {
    let deep: unknown = 'leaf';
    for (let i = 0; i < 6000; i += 1) deep = { next: deep };

    const outcomes: Array<{ outcome: string; messagesSnapshot?: unknown }> = [];
    const { host, session, store } = createHarness({
      host: {
        runTurnWithRetries: async () => {
          throw new Error('upstream boom');
        },
        onSessionOutcome: (input) => {
          outcomes.push(input as { outcome: string; messagesSnapshot?: unknown });
        },
      },
    });
    // Append a tool call containing a 6000-deep object and a non-cloneable function
    store.appendMessage(session.id, 'assistant', [
      {
        type: 'tool_call',
        toolCallId: 'deep-call',
        name: 'echo',
        input: { deep, fn: (() => 'nope') as unknown } as Record<string, unknown>,
      },
    ]);
    store.appendMessage(session.id, 'tool', [
      { type: 'tool_result', toolCallId: 'deep-call', name: 'echo', ok: true, content: 'ok' },
    ]);

    // messageViewKey must also survive deep/non-cloneable parts
    expect(() => messageViewKey(store.foldMessages(session.id))).not.toThrow();

    await expect(runSessionKernel(host, session.id)).rejects.toThrow('upstream boom');
    // Session MUST transition to failed rather than stranding in running
    expect(store.getSession(session.id)?.status).toBe('failed');
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]?.outcome).toBe('failure');
    expect(Array.isArray(outcomes[0]?.messagesSnapshot)).toBe(true);
  });

  it('returns structurally valid SessionMessage[] and MessagePart[] when structuredClone fails on a large over-budget message array [AC:semantic-tool-repeat-guard#AC-4]', async () => {
    let deep: unknown = 'leaf';
    for (let i = 0; i < 6000; i += 1) deep = { next: deep };

    const outcomes: Array<{ outcome: string; messagesSnapshot?: unknown }> = [];
    const { host, session, store } = createHarness({
      host: {
        runTurnWithRetries: async () => {
          throw new Error('upstream boom large');
        },
        onSessionOutcome: (input) => {
          outcomes.push(input as { outcome: string; messagesSnapshot?: unknown });
        },
      },
    });

    // Build 25 messages totaling >15,000 nodes (exceeds MAX_SAFE_NODES=10,000) plus non-cloneable fn and deep nesting.
    for (let i = 0; i < 25; i += 1) {
      const items = Array.from({ length: 650 }, (_, j) => ({ idx: j, label: `m${i}-${j}` }));
      store.appendMessage(session.id, 'assistant', [
        {
          type: 'tool_call',
          toolCallId: `big-call-${i}`,
          name: 'echo',
          input: {
            items,
            ...(i === 0 ? { deep, fn: (() => 'uncloneable') as unknown } : {}),
          } as Record<string, unknown>,
        },
      ]);
      store.appendMessage(session.id, 'tool', [
        {
          type: 'tool_result',
          toolCallId: `big-call-${i}`,
          name: 'echo',
          ok: true,
          content: `ok-${i}`,
        },
      ]);
    }
    store.appendMessage(session.id, 'assistant', [
      {
        type: 'surface_update',
        surfaceId: 'surf-1',
        catalogId: 'cat-1',
        messages: [{ kind: 'createSurface', fn: () => 'strip' }],
      },
    ]);

    await expect(runSessionKernel(host, session.id)).rejects.toThrow('upstream boom large');
    expect(store.getSession(session.id)?.status).toBe('failed');
    expect(outcomes).toHaveLength(1);

    const snapshot = outcomes[0]?.messagesSnapshot;
    expect(Array.isArray(snapshot)).toBe(true);
    const messages = snapshot as Array<Record<string, unknown>>;
    expect(messages.length).toBeGreaterThanOrEqual(51);

    // Every single element MUST be a structurally valid SessionMessage with valid MessagePart objects (never bare strings like '[MaxNodes]').
    for (const msg of messages) {
      expect(typeof msg).toBe('object');
      expect(msg).not.toBeNull();
      expect(typeof msg.id).toBe('string');
      expect(typeof msg.role).toBe('string');
      expect(Array.isArray(msg.parts)).toBe(true);
      for (const part of msg.parts as Array<Record<string, unknown>>) {
        expect(typeof part).toBe('object');
        expect(part).not.toBeNull();
        expect(typeof part.type).toBe('string');
        if (part.type === 'tool_call') {
          expect(typeof part.input).toBe('object');
          expect(part.input).not.toBeNull();
          expect(Array.isArray(part.input)).toBe(false);
        }
        if (part.type === 'surface_update') {
          expect(Array.isArray(part.messages)).toBe(true);
        }
      }
    }
    expect(() => JSON.stringify(messages)).not.toThrow();
  });

  it('preserves [recovery] Stopped and coach notices in foldMessages under stepTx on finishFailed [AC:semantic-tool-repeat-guard#AC-4]', async () => {
    // 1) Assistant-repetition abort under EventLog stepTx
    const rep = createHarness({
      model: () => textResult('same repeated answer'),
      host: {
        maxTurnsPerRun: 8,
        env: { RAW_AGENT_RECOVERY_ADVISORY_GRACE_BUDGET: '0' },
        loopConfig: { forceAnswerOnLastTurn: false, compactEveryTurn: false, spinWatchdog: false },
        evaluateGoalGate: async () => ({ met: false, reason: 'keep going' }),
      },
    });
    rep.host.modelAdapter = { ...rep.host.modelAdapter, name: 'heuristic' };
    rep.host.stepTx = createEventLogStepTx(rep.surface);
    rep.host.injectRecoveryCoach = async ({ session: s }) => {
      rep.store.appendMessage(s.id, 'system', [{ type: 'text', text: '[coach] repetition diagnostic' }]);
    };

    await runSessionKernel(rep.host, rep.session.id);
    const repFoldTexts = rep.store
      .foldMessages(rep.session.id)
      .filter((m) => m.role === 'system')
      .flatMap((m) => m.parts)
      .filter((p) => p.type === 'text')
      .map((p) => (p.type === 'text' ? p.text : ''));
    expect(repFoldTexts.some((t) => t.includes('[coach] repetition diagnostic'))).toBe(true);
    expect(repFoldTexts.some((t) => t.includes('[recovery] Stopped: repeated model output'))).toBe(true);

    // 2) Tool-loop abort under EventLog stepTx
    let toolShot = 0;
    const toolLoop = createHarness({
      model: () => {
        toolShot += 1;
        return {
          stopReason: 'tool_use',
          assistantParts: [{ type: 'tool_call', toolCallId: `c-${toolShot}`, name: 'echo', input: { q: 'same' } }],
        };
      },
      host: {
        maxTurnsPerRun: 6,
        env: {
          RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '2',
          RAW_AGENT_RECOVERY_ADVISORY_GRACE_BUDGET: '0',
          RAW_AGENT_RISK_ENGINE: '0',
        },
        loopConfig: {
          repeatGuard: 'all',
          forceAnswerOnLastTurn: false,
          compactEveryTurn: false,
          spinWatchdog: false,
        },
      },
    });
    toolLoop.host.stepTx = createEventLogStepTx(toolLoop.surface);
    toolLoop.host.injectRecoveryCoach = async ({ session: s }) => {
      toolLoop.store.appendMessage(s.id, 'system', [{ type: 'text', text: '[coach] tool-loop diagnostic' }]);
    };

    await runSessionKernel(toolLoop.host, toolLoop.session.id);
    const toolFoldTexts = toolLoop.store
      .foldMessages(toolLoop.session.id)
      .filter((m) => m.role === 'system')
      .flatMap((m) => m.parts)
      .filter((p) => p.type === 'text')
      .map((p) => (p.type === 'text' ? p.text : ''));
    expect(toolFoldTexts.some((t) => t.includes('[coach] tool-loop diagnostic'))).toBe(true);
    expect(toolFoldTexts.some((t) => t.includes('[recovery] Stopped: repeat detection:'))).toBe(true);
  });

  it('resets loopGuard, advisoryGrace, and recoveryState after tryAutoFork so the forked turn does not immediately re-abort [AC:semantic-tool-repeat-guard#AC-4]', async () => {
    let turns = 0;
    let forkCalls = 0;
    const { host, session, store } = createHarness({
      model: () => {
        turns += 1;
        // Turns 1-2 trigger repeat detection (streak=2) -> auto-fork fires and resets guards.
        // Turn 3 repeats the same tool ONCE -> must NOT immediately re-abort because streak reset to 0->1.
        // Turn 4 completes cleanly.
        if (turns <= 3) {
          return {
            stopReason: 'tool_use',
            assistantParts: [{ type: 'tool_call', toolCallId: `af-${turns}`, name: 'echo', input: { k: 'same' } }],
          };
        }
        return textResult('recovered after fork');
      },
      host: {
        maxTurnsPerRun: 6,
        env: {
          RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '2',
          RAW_AGENT_RECOVERY_ADVISORY_GRACE_BUDGET: '0',
          RAW_AGENT_RISK_ENGINE: '0',
        },
        loopConfig: {
          repeatGuard: 'all',
          forceAnswerOnLastTurn: false,
          compactEveryTurn: false,
          spinWatchdog: false,
        },
        latestClosedCheckpoint: () => ({ seq: 1 }),
        applyAutoFork: async ({ session: s, guidance }) => {
          forkCalls += 1;
          store.appendMessage(s.id, 'system', [{ type: 'text', text: guidance }]);
          return { applied: true };
        },
      },
    });

    const out = await runSessionKernel(host, session.id);
    expect(forkCalls).toBe(1);
    expect(turns).toBe(4);
    expect(out.status).toBe('idle');
    expect(out.metadata?.outcome).toMatchObject({ reason: 'end' });
    expect(out.metadata?.autoForkUsed).toBe(true);
  });
});
