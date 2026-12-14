import { describe, expect, it } from 'vitest';
import { createMemorySurfaceStore } from '../session/surface-store.js';
import type { AgentSpec, MessagePart, ModelAdapter, ModelTurnResult, ToolContract } from '../types.js';
import type { TurnKernelHost, TurnKernelStore } from './host.js';
import { runSessionKernel } from './kernel.js';
import { resolveLoopConfig } from './config.js';
import type { RepeatGuardMode } from '../recovery/repeat-guard.js';

function agent(): AgentSpec {
  return {
    id: 'agent-1',
    name: 'Test',
    role: 'assistant',
    instructions: 'test',
    capabilities: [],
  };
}

function viewTool(name: string): ToolContract {
  return {
    name,
    description: name,
    inputSchema: {},
    approvalMode: 'never',
    sideEffectLevel: 'none',
    execute: async () => ({ ok: true, content: 'file contents' }),
  };
}

function createHarness() {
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
    claimInbox: () => [],
    hideByKey: (id, key) => surface.hideByKey(id, key),
    hideRange: (id, start, end, opts) => surface.hideRange(id, start, end, opts),
    getDaemonControl: () => undefined,
  };
  const calls = { execute: 0 };
  const host: TurnKernelHost = {
    store,
    repoRoot: '/tmp/repo',
    stateDir: '/tmp/state',
    modelAdapter: {
      name: 'heuristic',
      async runTurn() {
        return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'done' }] };
      },
      async summarizeMessages() {
        return '';
      },
    },
    promptBuilder: {
      buildSystemPrompt: async () => 'sys',
      buildMemoryAppendix: () => '',
    },
    tools: [viewTool('read_file'), viewTool('grep_files'), viewTool('bash')],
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
        content: 'file contents',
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
  };
  return { host, store, session, calls };
}

function systemText(store: TurnKernelStore, id: string): string {
  return store
    .foldMessages(id)
    .filter((message) => message.role === 'system')
    .flatMap((message) => message.parts)
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('\n');
}

function outcomeOf(store: TurnKernelStore, id: string): { reason: string; failureStage?: string } {
  const outcome = store.getSession(id)?.metadata?.outcome as
    | { reason?: string; failureStage?: string }
    | undefined;
  return { reason: outcome?.reason ?? '', failureStage: outcome?.failureStage };
}

async function runRepeated(opts: {
  adapterName: string;
  modelName?: string;
  repeatGuard?: 'weak' | 'all' | 'off';
  guardBag?: { repeatGuard?: 'weak' | 'all' | 'off' };
  maxTurns?: number;
  sameToolStreak?: string;
  failStreak?: string;
  fail?: boolean;
  prose?: boolean;
  onRound?: (round: number) => void;
}) {
  const { host, store, session, calls } = createHarness();
  const bag = opts.guardBag ?? {};
  if (opts.repeatGuard) bag.repeatGuard = opts.repeatGuard;
  store.getDaemonControl = (key: string) => (key === 'loop_settings' ? bag : undefined);
  host.env = {
    RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: opts.sameToolStreak ?? '2',
    RAW_AGENT_RECOVERY_ADVISORY_GRACE_BUDGET: '0',
    RAW_AGENT_RECOVERY_TOOL_FAIL_STREAK: opts.failStreak ?? '99',
    RAW_AGENT_RISK_ENGINE: '0',
  };
  host.loopConfig = {
    forceAnswerOnLastTurn: false,
    compactEveryTurn: false,
    spinWatchdog: false,
    hitlLatch: false,
  };
  if (opts.prose) {
    host.runLifecycleHook = async (input) => input.phase === 'stop' ? { block: true } : {};
  }
  host.maxTurnsPerRun = opts.maxTurns ?? 4;
  let shots = 0;
  const adapter: ModelAdapter = {
    name: opts.adapterName,
    ...(opts.modelName ? { modelName: opts.modelName } : {}),
    async runTurn(): Promise<ModelTurnResult> {
      shots += 1;
      opts.onRound?.(shots);
      if (opts.prose) {
        return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'same paragraph' }] };
      }
      const text = `${opts.fail ? 'fail' : 'looking'} ${shots}`;
      const parts: MessagePart[] = opts.fail
        ? [
            { type: 'text', text },
            { type: 'tool_call', toolCallId: `bash-${shots}`, name: 'bash', input: { command: 'ls' } },
          ]
        : [
            { type: 'text', text },
            {
              type: 'tool_call',
              toolCallId: `read-${shots}`,
              name: 'read_file',
              input: { path: 'src/app.ts' },
            },
            {
              type: 'tool_call',
              toolCallId: `grep-${shots}`,
              name: 'grep_files',
              input: { pattern: 'repeat' },
            },
          ];
      return { stopReason: 'tool_use', assistantParts: parts };
    },
    async summarizeMessages() {
      return '';
    },
  };
  host.modelAdapter = adapter;
  if (opts.fail) {
    host.executeToolCalls = async (toolCalls) => {
      calls.execute += 1;
      return toolCalls.map((c) => ({
        toolCallId: c.toolCallId,
        name: c.name,
        ok: false,
        content: 'boom',
      }));
    };
  }
  await runSessionKernel(host, session.id);
  return {
    waves: calls.execute,
    reason: outcomeOf(store, session.id).reason,
    failureStage: outcomeOf(store, session.id).failureStage,
    system: systemText(store, session.id),
  };
}

describe('repeat guard in the agent loop', () => {
  it('stops a weak model and says it is repeat detection [AC:loop-guard-model-switch#AC-1]', async () => {
    const out = await runRepeated({ adapterName: 'heuristic' });
    expect(out.reason).toBe('repeat_detection');
    expect(out.failureStage).toBe('tool');
    expect(out.system).toMatch(/repeat detection/);
    expect(out.system).toMatch(/read_file/);
    expect(out.system).toMatch(/grep_files/);
    expect(out.waves).toBe(2);
  });

  it('stops a small model name under the default [AC:loop-guard-model-switch#AC-1]', async () => {
    const out = await runRepeated({ adapterName: 'openai-compatible', modelName: 'gpt-4o-mini' });
    expect(out.reason).toBe('repeat_detection');
    expect(out.system).toMatch(/repeat detection/);
    expect(out.waves).toBe(2);
  });

  it('does not stop a strong model that repeats file views [AC:loop-guard-model-switch#AC-2]', async () => {
    const out = await runRepeated({ adapterName: 'openai-compatible', modelName: 'gpt-4o' });
    expect(out.reason).not.toBe('repeat_detection');
    expect(out.system).not.toMatch(/repeat detection/);
    expect(out.waves).toBe(4);
  });

  it('does not stop an unknown model name under the default [AC:loop-guard-model-switch#AC-2]', async () => {
    const out = await runRepeated({ adapterName: 'openai-compatible', modelName: 'my-private-model' });
    expect(out.reason).not.toBe('repeat_detection');
    expect(out.waves).toBe(4);
  });

  it('stops a strong model on the next tool round after saving all [AC:loop-guard-model-switch#AC-3]', async () => {
    const bag: { repeatGuard?: 'weak' | 'all' | 'off' } = {};
    const out = await runRepeated({
      adapterName: 'openai-compatible',
      modelName: 'claude-sonnet-4',
      guardBag: bag,
      onRound: (round) => {
        if (round === 3) bag.repeatGuard = 'all';
      },
    });
    expect(bag.repeatGuard).toBe('all');
    expect(out.reason).toBe('repeat_detection');
    expect(out.system).toMatch(/repeat detection/);
    expect(out.waves).toBe(3);
  });

  it('does not stop a weak model after repeat detection is turned off [AC:loop-guard-model-switch#AC-4]', async () => {
    const out = await runRepeated({ adapterName: 'heuristic', repeatGuard: 'off' });
    expect(out.reason).not.toBe('repeat_detection');
    expect(out.system).not.toMatch(/repeat detection/);
    expect(out.waves).toBe(4);
  });

  it('still stops a weak model that keeps failing the same call when repeat detection is off [AC:tool-loop-same-call#AC-2]', async () => {
    const out = await runRepeated({
      adapterName: 'heuristic',
      repeatGuard: 'off',
      fail: true,
      failStreak: '2',
      sameToolStreak: '99',
    });
    expect(out.reason).toBe('tool_loop');
    expect(out.system).toMatch(/failed/);
    expect(out.system).not.toMatch(/repeat detection/);
    expect(out.waves).toBe(2);
  });

  it('does not stop repeated prose after repeat detection is turned off [AC:tool-loop-same-call#AC-3]', async () => {
    const out = await runRepeated({
      adapterName: 'heuristic',
      repeatGuard: 'off',
      prose: true,
      maxTurns: 4,
    });
    expect(out.reason).toBe('max_turns');
    expect(out.reason).not.toBe('repetition');
    expect(out.system).not.toMatch(/repeated model output/);
  });
});

describe('result-aware risk and recovery wiring', () => {
  async function observe(progress: boolean) {
    const { host, store, session, calls } = createHarness();
    const risks: unknown[] = [];
    store.getDaemonControl = key => key === 'loop_settings' ? { repeatGuard: 'all' } : undefined;
    host.env = { RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '3', RAW_AGENT_RECOVERY_ADVISORY_GRACE_BUDGET: '0' };
    host.loopConfig = { forceAnswerOnLastTurn: false, compactEveryTurn: false, spinWatchdog: false, hitlLatch: false };
    host.maxTurnsPerRun = 12;
    host.emitTrace = (_id, event) => { if (event.kind === 'risk_advisory') risks.push(event.data); };
    host.modelAdapter.runTurn = async () => calls.execute === 8
      ? { stopReason: 'end', assistantParts: [{ type: 'text', text: 'done' }] }
      : { stopReason: 'tool_use', assistantParts: [
          { type: 'text', text: 'Checking progress.' },
          { type: 'tool_call', toolCallId: `poll-${calls.execute}`, name: 'read_file', input: { path: 'job.json' } },
        ] };
    host.executeToolCalls = async toolCalls => {
      calls.execute++;
      return toolCalls.map(c => ({ name: c.name, toolCallId: c.toolCallId, ok: true,
        content: JSON.stringify({ completed: progress ? calls.execute : 0, timestamp: calls.execute }) }));
    };
    await runSessionKernel(host, session.id);
    return { waves: calls.execute, risks, reason: outcomeOf(store, session.id).reason };
  }
  it('keeps progressing identical requests running without duplicate risk warnings [AC:tool-progress-guard#AC-1]', async () => {
    const out = await observe(true);
    expect(out.waves).toBe(8);
    expect(out.risks).toEqual([]);
    expect(out.reason).not.toBe('repeat_detection');
  });
  it('shares no-progress detection between warnings and recovery [AC:tool-progress-guard#AC-2]', async () => {
    const out = await observe(false);
    expect(out.waves).toBe(3);
    expect(out.reason).toBe('repeat_detection');
    expect(JSON.stringify(out.risks)).toContain('tool_repeat');
  });
});

describe('consecutive lookup results', () => {
  async function runLookups(rounds: [string, string, string][], mode: 'off' | 'weak') {
    const { host, session, store, calls } = createHarness();
    host.env = {};
    host.maxTurnsPerRun = rounds.length + 1;
    host.loopConfig = { unchangedLookupTools: ['bot_get'], forceAnswerOnLastTurn: false };
    host.tools.push(viewTool('bot_get'));
    store.getDaemonControl = key => key === 'loop_settings' ? { repeatGuard: mode } : undefined;
    host.modelAdapter = {
      ...host.modelAdapter, name: 'strong-model',
      async runTurn() {
        const row = rounds[calls.execute];
        if (!row) return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'done' }] };
        return { stopReason: 'tool_use', assistantParts: [{ type: 'tool_call', toolCallId: String(calls.execute), name: row[0], input: { bot: row[1] } }] };
      },
    };
    host.executeToolCalls = async ([call]) => [{
      name: call!.name, toolCallId: call!.toolCallId, ok: true, content: rounds[calls.execute++]![2],
    }];
    await runSessionKernel(host, session.id);
    return { calls: calls.execute, reason: outcomeOf(store, session.id).reason, system: systemText(store, session.id) };
  }

  it('interrupts the unchanged Bot lookup after one recovery chance [AC:bot-delegation-lookup#AC-2]', async () => {
    for (const mode of ['off', 'weak'] as const) {
      const out = await runLookups(Array(8).fill(['bot_get', 'RSI', 'profile']), mode);
      expect(out.calls).toBe(4);
      expect(out.reason).toBe('repeat_detection');
      expect(out.system).toContain('bot_get');
    }
  });

  it('counts only consecutive identical observations of the same target [AC:bot-delegation-lookup#AC-3]', async () => {
    const out = await runLookups([
      ['bot_get','A','x'], ['bot_get','A','x'], ['bot_get','B','x'], ['bot_get','B','x'],
      ['bot_get','B','y'], ['bot_get','B','y'], ['read_file','B','y'], ['bot_get','B','y'], ['bot_get','B','y'],
    ], 'off');
    expect(out.calls).toBe(9);
    expect(out.system).not.toContain('recovery-advisory');
    expect(out.reason).toBe('end');
  });
});

it('streams the durable assistant identity after its step commits [AC:night-runtime-reliability#AC-2]',async()=>{
 const {host,store,session}=createHarness();
 const order:string[]=[];
 host.stepTx={commitStep:async()=>{order.push('commit');}};
 host.modelAdapter={name:'test',runTurn:async()=>({stopReason:'end',assistantParts:[{type:'text',text:'same'}]}),summarizeMessages:async()=>''};
 await runSessionKernel(host,session.id,{onModelStreamChunk:chunk=>{
  if(chunk.type!=='assistant_saved')return;
  const message=store.foldMessages(session.id).find(m=>m.id===chunk.messageId);
  expect(message?.role).toBe('assistant');
  expect(order.at(-1)).toBe('commit');
  order.push('saved');
 }});
 expect(order).toContain('saved');
});

describe('LoopConfig.repeatGuard and loopConfig.modelName overrides [AC:semantic-tool-repeat-guard#AC-3] [AC:semantic-tool-repeat-guard#AC-4]', () => {
  it('resolveLoopConfig skips undefined keys when merging sources [AC:semantic-tool-repeat-guard#AC-3] [AC:semantic-tool-repeat-guard#AC-4]', () => {
    const resolved = resolveLoopConfig(
      { modelName: 'gpt-4o-mini', repeatGuard: 'all', maxTurns: 6, budgetTokens: 1000, compactEveryTurn: false },
      undefined,
      { modelName: undefined, repeatGuard: undefined, maxTurns: undefined, budgetTokens: undefined, compactEveryTurn: undefined }
    );
    expect(resolved.modelName).toBe('gpt-4o-mini');
    expect(resolved.repeatGuard).toBe('all');
    expect(resolved.maxTurns).toBe(6);
    expect(resolved.budgetTokens).toBe(1000);
    expect(resolved.compactEveryTurn).toBe(false);

    const overridden = resolveLoopConfig(resolved, { repeatGuard: 'off', maxTurns: 0, budgetTokens: 0, compactEveryTurn: true });
    expect(overridden.repeatGuard).toBe('off');
    expect(overridden.maxTurns).toBe(0);
    expect(overridden.budgetTokens).toBeUndefined();
    expect(overridden.compactEveryTurn).toBe(true);
  });

  it('uses LoopConfig.repeatGuard override ahead of saved loop_settings and falls back to loopConfig.modelName when adapter.modelName is missing [AC:semantic-tool-repeat-guard#AC-3] [AC:semantic-tool-repeat-guard#AC-4]', async () => {
    async function runWithConfig(opts: {
      kvMode?: RepeatGuardMode;
      configRepeatGuard?: RepeatGuardMode;
      configModelName?: string;
      adapterModelName?: string;
      adapterName?: string;
    }) {
      const { host, store, session, calls } = createHarness();
      if (opts.kvMode) {
        store.getDaemonControl = (key: string) =>
          key === 'loop_settings' ? { repeatGuard: opts.kvMode } : undefined;
      }
      host.env = {
        RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '2',
        RAW_AGENT_RECOVERY_ADVISORY_GRACE_BUDGET: '0',
        RAW_AGENT_RECOVERY_TOOL_FAIL_STREAK: '99',
        RAW_AGENT_RISK_ENGINE: '0',
      };
      host.loopConfig = {
        forceAnswerOnLastTurn: false,
        compactEveryTurn: false,
        spinWatchdog: false,
        hitlLatch: false,
        modelName: opts.configModelName,
        repeatGuard: opts.configRepeatGuard,
      };
      host.maxTurnsPerRun = 4;
      let shot = 0;
      host.modelAdapter = {
        name: opts.adapterName ?? 'openai-compatible',
        ...(opts.adapterModelName ? { modelName: opts.adapterModelName } : {}),
        async runTurn(): Promise<ModelTurnResult> {
          shot += 1;
          return {
            stopReason: 'tool_use',
            assistantParts: [
              { type: 'tool_call', toolCallId: `r-${shot}`, name: 'read_file', input: { path: 'a.ts' } },
            ],
          };
        },
        async summarizeMessages() {
          return '';
        },
      };
      // Pass options.config with undefined repeatGuard/modelName to also prove no undefined-clobbering
      await runSessionKernel(host, session.id, {
        config: { repeatGuard: undefined, modelName: undefined },
      });
      return { waves: calls.execute, reason: outcomeOf(store, session.id).reason };
    }

    // Strong model with KV='off', but LoopConfig.repeatGuard='all' overrides KV and stops at wave 2
    const forcedAll = await runWithConfig({
      kvMode: 'off',
      configRepeatGuard: 'all',
      adapterModelName: 'claude-sonnet-4',
    });
    expect(forcedAll.reason).toBe('repeat_detection');
    expect(forcedAll.waves).toBe(2);

    // Weak model with KV='all', but LoopConfig.repeatGuard='off' overrides KV and does NOT stop
    const forcedOff = await runWithConfig({
      kvMode: 'all',
      configRepeatGuard: 'off',
      adapterName: 'heuristic',
    });
    expect(forcedOff.reason).not.toBe('repeat_detection');
    expect(forcedOff.waves).toBe(4);

    // adapter.modelName missing -> falls back to loopConfig.modelName ('gpt-4o-mini' => weak tier => stops)
    const fallbackWeak = await runWithConfig({
      configModelName: 'gpt-4o-mini',
    });
    expect(fallbackWeak.reason).toBe('repeat_detection');
    expect(fallbackWeak.waves).toBe(2);

    // adapter.modelName missing -> falls back to loopConfig.modelName ('gpt-4o' => strong tier => does not stop)
    const fallbackStrong = await runWithConfig({
      configModelName: 'gpt-4o',
    });
    expect(fallbackStrong.reason).not.toBe('repeat_detection');
    expect(fallbackStrong.waves).toBe(4);
  });
});
