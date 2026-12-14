/**
 * Phase 1 Durable Control Plane verification suite.
 * Covers single-tool Intent-First persistence, double-checked replay policy,
 * restartLimit circuit breaker, KernelCheckpointState restoration,
 * reused toolCallId across turns, waveRollbackPolicy default, and Prompt Cache zero degradation.
 */

import { describe, expect, it, onTestFinished } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error workspace JS test helper outside package rootDir
import { createTempDir } from '../../../../scripts/test/helpers/create-temp-dir.mjs';
import { createAssembledLoop } from '../assembly/create-assembled-loop.js';
import { createDefaultMemoryStore } from '../assembly/store-adapter.js';
import {
  INTERRUPTED_UNSAFE_RESULT,
  MemoryDurableJournal,
  canReplayUnknownStep,
  canonicalStableString,
  defaultDurableSettings,
  normalizeDurableSettings,
  openStandaloneSqliteDurableJournal,
  readDurableSettings,
  shouldTriggerWaveCompensation,
  writeDurableSettings,
} from '../index.js';
import { normalizeLoopGuardSnapshot } from './step-helpers.js';
import { restoreDurableKernelGuards, startOrResumeDurableRun } from './kernel-bridge.js';
import { SessionLoopGuard } from '../recovery/session-loop-guard.js';
import { AdvisoryGrace } from '../recovery/advisory-grace.js';
import { AdvisoryQueue } from '../recovery/advisory-queue.js';
import type { ModelAdapter, ModelTurnInput, ModelTurnResult, ToolContract } from '../types.js';

function createSeededMemoryStore(userPrompt: string) {
  const { surface, store } = createDefaultMemoryStore();
  const session = surface.createSession({ agentId: 'general', title: 'durable-test', mode: 'chat' });
  store.appendMessage(session.id, 'user', [{ type: 'text', text: userPrompt }]);
  return { surface, store, session };
}

type CapturedTurnInput = {
  systemPrompt: string;
  tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
  messages: Array<{ role: string; parts: unknown[] }>;
};

function createScriptedModel(
  turns: Array<(input: ModelTurnInput) => ModelTurnResult | Promise<ModelTurnResult>>
): { adapter: ModelAdapter; inputs: CapturedTurnInput[] } {
  const inputs: CapturedTurnInput[] = [];
  let idx = 0;
  const adapter: ModelAdapter = {
    name: 'scripted-durable-test',
    async runTurn(input) {
      inputs.push({
        systemPrompt: input.systemPrompt,
        tools: input.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
        messages: input.messages.map((m) => ({ role: m.role, parts: structuredClone(m.parts) })),
      });
      const fn = turns[idx] ?? turns[turns.length - 1]!;
      idx += 1;
      return fn(input);
    },
    async summarizeMessages() {
      return 'summary';
    },
  };
  return { adapter, inputs };
}

function makeTool(
  name: string,
  opts: Partial<ToolContract<Record<string, unknown>>> & {
    onExecute: (args: Record<string, unknown>, ctx: Parameters<ToolContract['execute']>[0]) => Promise<{ ok: boolean; content: string }>;
  }
): ToolContract<Record<string, unknown>> {
  return {
    name,
    description: `test tool ${name}`,
    inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
    approvalMode: 'never',
    sideEffectLevel: opts.sideEffectLevel ?? 'workspace',
    effectClass: opts.effectClass,
    replay: opts.replay,
    execute: (ctx, args) => opts.onExecute(args, ctx),
  };
}

describe('Phase 1 Durable Control Plane', () => {
  it('commits each tool atomically and skips committed tools on crash resume [AC:durable-agent-control-plane#AC-1]', async () => {
    const journal = new MemoryDurableJournal();
    const { store, session } = createSeededMemoryStore('run step A and step B');

    let callsA = 0;
    let callsB = 0;

    const toolA = makeTool('tool_a', {
      effectClass: 'workspace_fs',
      replay: 'unsafe',
      onExecute: async () => {
        callsA += 1;
        return { ok: true, content: 'result-A' };
      },
    });
    const toolB = makeTool('tool_b', {
      effectClass: 'read',
      replay: 'safe',
      onExecute: async () => {
        callsB += 1;
        return { ok: true, content: 'result-B' };
      },
    });

    const run1Model = createScriptedModel([
      () => ({
        stopReason: 'tool_use',
        assistantParts: [
          { type: 'tool_call', toolCallId: 'call-a', name: 'tool_a', input: { value: '1' } },
          { type: 'tool_call', toolCallId: 'call-b', name: 'tool_b', input: { value: '2' } },
        ],
      }),
      () => ({
        stopReason: 'end',
        assistantParts: [{ type: 'text', text: 'all done' }],
      }),
    ]);

    const loop1 = await createAssembledLoop({
      preset: 'normal',
      io: {
        store,
        model: run1Model.adapter,
        tools: [toolA, toolB],
        maxParallelToolCalls: 1,
        durable: { journal, restartLimit: 5 },
      },
    });

    await loop1.run(session.id);
    expect(callsA).toBe(1);
    expect(callsB).toBe(1);
    const run1 = journal.getLatestRunForSession(session.id);
    expect(run1?.status).toBe('completed');
    expect(journal.listSteps(run1!.runId).map((s) => s.phase)).toEqual(['committed', 'committed']);

    // Simulate hard crash where call-a committed in epoch 1 and call-b was interrupted while dispatched (replay: 'safe')
    const journal2 = new MemoryDurableJournal();
    const mem2 = createSeededMemoryStore('resume partial wave');
    let countA2 = 0;
    let countB2 = 0;
    const tA2 = makeTool('tool_a', {
      effectClass: 'workspace_fs',
      replay: 'unsafe',
      onExecute: async () => {
        countA2 += 1;
        return { ok: true, content: 'A-committed-once' };
      },
    });
    const tB2 = makeTool('tool_b', {
      effectClass: 'read',
      replay: 'safe',
      onExecute: async () => {
        countB2 += 1;
        return { ok: true, content: 'B-replayed-safely' };
      },
    });

    const run = journal2.beginRun({ runId: 'drun_partial', sessionId: mem2.session.id });
    mem2.store.appendMessage(mem2.session.id, 'assistant', [
      { type: 'tool_call', toolCallId: 'call-a', name: 'tool_a', input: {} },
      { type: 'tool_call', toolCallId: 'call-b', name: 'tool_b', input: {} },
    ]);
    mem2.store.appendMessage(mem2.session.id, 'tool', [
      { type: 'tool_result', toolCallId: 'call-a', name: 'tool_a', ok: true, content: 'A-committed-once' },
    ]);
    const stepA = journal2.planStep({
      runId: run.runId,
      sessionId: mem2.session.id,
      turn: 0,
      waveIndex: 0,
      fencingEpoch: 1,
      kind: 'tool_call',
      toolCallId: 'call-a',
      toolName: 'tool_a',
      idempotencyKey: 'k-a',
      effectClass: 'workspace_fs',
      replayPolicy: 'unsafe',
    });
    journal2.markStepDispatched(stepA.stepId);
    journal2.commitStep(stepA.stepId);
    const stepB = journal2.planStep({
      runId: run.runId,
      sessionId: mem2.session.id,
      turn: 0,
      waveIndex: 0,
      fencingEpoch: 1,
      kind: 'tool_call',
      toolCallId: 'call-b',
      toolName: 'tool_b',
      idempotencyKey: 'k-b',
      effectClass: 'read',
      replayPolicy: 'safe',
    });
    journal2.markStepDispatched(stepB.stepId);
    journal2.markStepUnknown(stepB.stepId, 'process_interrupted');
    journal2.updateRun(run.runId, { status: 'resumable', restarts: 1 });

    const resumeModel = createScriptedModel([
      (inp) => {
        const results = inp.messages.flatMap((m) => m.parts).filter((p) => p.type === 'tool_result');
        expect(results).toHaveLength(2);
        return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'resumed cleanly' }] };
      },
    ]);

    const loop2 = await createAssembledLoop({
      preset: 'normal',
      io: {
        store: mem2.store,
        model: resumeModel.adapter,
        tools: [tA2, tB2],
        durable: { journal: journal2, restartLimit: 5 },
      },
    });
    const finalSession = await loop2.run(mem2.session.id);

    expect(finalSession.status).toBe('idle');
    expect(countA2).toBe(0); // Committed tool A was NEVER re-executed
    expect(countB2).toBe(1); // Safe unknown tool B executed once on resume
    expect(journal2.getRun(run.runId)?.status).toBe('completed');
    expect(journal2.getStepByToolCall(run.runId, 'call-b', 0)?.phase).toBe('committed');
  });

  it('enforces double-checked replay policy and never replays unsafe unknown tools [AC:durable-agent-control-plane#AC-2]', async () => {
    expect(
      canReplayUnknownStep({ storedReplay: 'unsafe', currentToolReplay: 'safe', restarts: 1, restartLimit: 5 })
    ).toBe(false);
    expect(
      canReplayUnknownStep({ storedReplay: 'safe', currentToolReplay: 'unsafe', restarts: 1, restartLimit: 5 })
    ).toBe(false);
    expect(
      canReplayUnknownStep({ storedReplay: 'safe', currentToolReplay: 'safe', restarts: 1, restartLimit: 5 })
    ).toBe(true);
    expect(
      canReplayUnknownStep({ storedReplay: 'safe', currentToolReplay: 'safe', restarts: 5, restartLimit: 5 })
    ).toBe(false);

    const journal = new MemoryDurableJournal();
    const { store, session } = createSeededMemoryStore('run unsafe write');
    let execCount = 0;
    const unsafeTool = makeTool('write_it', {
      effectClass: 'workspace_fs',
      replay: 'unsafe',
      onExecute: async () => {
        execCount += 1;
        return { ok: true, content: 'wrote' };
      },
    });

    const run = journal.beginRun({ runId: 'drun_unsafe', sessionId: session.id });
    store.appendMessage(session.id, 'assistant', [
      { type: 'tool_call', toolCallId: 'call-unsafe', name: 'write_it', input: { value: 'x' } },
    ]);
    const step = journal.planStep({
      runId: run.runId,
      sessionId: session.id,
      turn: 0,
      waveIndex: 0,
      fencingEpoch: 1,
      kind: 'tool_call',
      toolCallId: 'call-unsafe',
      toolName: 'write_it',
      idempotencyKey: 'k-u',
      effectClass: 'workspace_fs',
      replayPolicy: 'unsafe',
    });
    journal.markStepDispatched(step.stepId);
    journal.markStepUnknown(step.stepId, 'process_interrupted');
    journal.updateRun(run.runId, { status: 'resumable', restarts: 1 });

    const { adapter } = createScriptedModel([
      (inp) => {
        const tr = inp.messages.flatMap((m) => m.parts).find((p) => p.type === 'tool_result');
        expect(tr?.type === 'tool_result' && tr.ok).toBe(false);
        expect(tr?.type === 'tool_result' && tr.content).toBe(INTERRUPTED_UNSAFE_RESULT);
        return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'acknowledged interruption' }] };
      },
    ]);

    const loop = await createAssembledLoop({
      preset: 'normal',
      io: {
        store,
        model: adapter,
        tools: [unsafeTool],
        durable: { journal, restartLimit: 5 },
      },
    });
    await loop.run(session.id);

    expect(execCount).toBe(0);
    expect(journal.getStep(step.stepId)?.phase).toBe('failed');
  });

  it('trips restartLimit circuit breaker and blocks crash loops with zero model calls [AC:durable-agent-control-plane#AC-3]', async () => {
    const journal = new MemoryDurableJournal();
    const { store, session } = createSeededMemoryStore('crash loop');
    const run = journal.beginRun({ runId: 'drun_breaker', sessionId: session.id });
    journal.updateRun(run.runId, { status: 'resumable', restarts: 3 });

    let modelCalls = 0;
    const { adapter } = createScriptedModel([
      () => {
        modelCalls += 1;
        return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'should not run' }] };
      },
    ]);

    const loop = await createAssembledLoop({
      preset: 'normal',
      io: {
        store,
        model: adapter,
        durable: { journal, restartLimit: 3 },
      },
    });
    const out = await loop.run(session.id);
    expect(out.status).toBe('failed');
    expect(modelCalls).toBe(0);
    expect(journal.getRun(run.runId)?.status).toBe('failed');
    expect(journal.getRun(run.runId)?.errorText).toContain('restart_limit');
  });

  it('persists and restores KernelCheckpointState across SQLite reopen [AC:durable-agent-control-plane#AC-4]', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'durable-ckpt-'));
    const dbPath = join(dir, 'durable.db');
    try {
      const opened1 = await openStandaloneSqliteDurableJournal(dbPath);
      const run = opened1.journal.beginRun({ runId: 'drun_ckpt', sessionId: 'sess_1' });
      opened1.journal.updateRun(run.runId, {
        status: 'resumable',
        restarts: 1,
        kernelState: {
          turn: 4,
          stepCursor: 9,
          advisoryGraceUsed: 1,
          pendingAdvisories: ['[recovery-advisory] inspect error before retry'],
          spinNoProgressStreak: 2,
          cumulativeInputTokens: 42_000,
          sameToolStreak: 3,
          loopFailureCount: 2,
          riskScore: 0.75,
        },
      });
      opened1.close();

      // Reopen fresh SQLite connection to simulate process restart
      const opened2 = await openStandaloneSqliteDurableJournal(dbPath);
      const restored = opened2.journal.getRun(run.runId);
      expect(restored?.kernelState).toEqual({
        turn: 4,
        stepCursor: 9,
        advisoryGraceUsed: 1,
        pendingAdvisories: ['[recovery-advisory] inspect error before retry'],
        spinNoProgressStreak: 2,
        cumulativeInputTokens: 42_000,
        sameToolStreak: 3,
        loopFailureCount: 2,
        riskScore: 0.75,
      });

      // Resume a session from restored turn=2 and complete cleanly
      const { store, session } = createSeededMemoryStore('continue work');
      const runForSession = opened2.journal.beginRun({ runId: 'drun_sess_restore', sessionId: session.id });
      opened2.journal.updateRun(runForSession.runId, {
        status: 'resumable',
        restarts: 1,
        kernelState: {
          turn: 2,
          stepCursor: 3,
          advisoryGraceUsed: 1,
          pendingAdvisories: [],
          spinNoProgressStreak: 1,
          cumulativeInputTokens: 12_345,
          sameToolStreak: 0,
          loopFailureCount: 0,
          riskScore: 0,
        },
      });
      const { adapter } = createScriptedModel([
        () => ({ stopReason: 'end', assistantParts: [{ type: 'text', text: 'finished at turn 2' }] }),
      ]);
      const loop = await createAssembledLoop({
        preset: 'normal',
        io: {
          store,
          model: adapter,
          maxTurns: 6,
          durable: { journal: opened2.journal, restartLimit: 5 },
        },
      });
      const done = await loop.run(session.id);
      expect(done.status).toBe('idle');
      expect(opened2.journal.getRun(runForSession.runId)?.kernelState.turn).toBeGreaterThanOrEqual(2);
      expect(opened2.journal.getRun(runForSession.runId)?.status).toBe('completed');
      opened2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles reused toolCallId across separate turns without false replay cache hits', async () => {
    const journal = new MemoryDurableJournal();
    const { store, session } = createSeededMemoryStore('read two files with reused id');
    const seenValues: string[] = [];
    const readTool = makeTool('read_file', {
      sideEffectLevel: 'none',
      effectClass: 'read',
      replay: 'safe',
      onExecute: async (args) => {
        const val = String(args.value ?? '');
        seenValues.push(val);
        return { ok: true, content: `content:${val}` };
      },
    });
    const { adapter } = createScriptedModel([
      () => ({
        stopReason: 'tool_use',
        assistantParts: [{ type: 'tool_call', toolCallId: 'heuristic_read_dir', name: 'read_file', input: { value: 'a.txt' } }],
      }),
      () => ({
        stopReason: 'tool_use',
        assistantParts: [{ type: 'tool_call', toolCallId: 'heuristic_read_dir', name: 'read_file', input: { value: 'b.txt' } }],
      }),
      () => ({
        stopReason: 'end',
        assistantParts: [{ type: 'text', text: 'read both' }],
      }),
    ]);

    const loop = await createAssembledLoop({
      preset: 'normal',
      io: {
        store,
        model: adapter,
        tools: [readTool],
        durable: { journal, restartLimit: 5 },
      },
    });
    const done = await loop.run(session.id);
    expect(done.status).toBe('idle');
    expect(seenValues).toEqual(['a.txt', 'b.txt']);
  });

  it('does not degrade Prompt Cache: model wire input is byte-identical with durable on vs off [AC:durable-agent-control-plane#AC-6]', async () => {
    const runScenario = async (enableDurable: boolean) => {
      const { store, session } = createSeededMemoryStore('read hello.txt');
      const readTool = makeTool('read_file', {
        sideEffectLevel: 'none',
        effectClass: 'read',
        replay: 'safe',
        onExecute: async () => ({ ok: true, content: 'hello world' }),
      });
      const { adapter, inputs } = createScriptedModel([
        () => ({
          stopReason: 'tool_use',
          assistantParts: [{ type: 'tool_call', toolCallId: 'tc-1', name: 'read_file', input: { value: 'hello.txt' } }],
        }),
        () => ({
          stopReason: 'end',
          assistantParts: [{ type: 'text', text: 'The file says hello world.' }],
        }),
      ]);
      const loop = await createAssembledLoop({
        preset: 'normal',
        io: {
          store,
          model: adapter,
          tools: [readTool],
          durable: enableDurable ? { journal: new MemoryDurableJournal(), restartLimit: 5 } : undefined,
        },
      });
      await loop.run(session.id);
      return inputs.map((inp) => ({
        systemPrompt: inp.systemPrompt,
        tools: inp.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
        messages: inp.messages.map((m) => ({ role: m.role, parts: m.parts })),
      }));
    };

    const baseline = await runScenario(false);
    const durable = await runScenario(true);
    expect(durable).toEqual(baseline);
  });

  it('defaults waveRollbackPolicy to abort_or_tx_only so ordinary tool failure does not undo prior writes', () => {
    const defaults = defaultDurableSettings();
    expect(defaults.waveRollbackPolicy).toBe('abort_or_tx_only');
    expect(defaults.chatRestartPolicy).toBe('auto_resume');

    expect(
      shouldTriggerWaveCompensation({
        results: [{ ok: true }, { ok: false }],
        aborted: false,
        policy: 'abort_or_tx_only',
      })
    ).toBe(false);
    expect(
      shouldTriggerWaveCompensation({
        results: [{ ok: true }, { ok: false }],
        aborted: true,
        policy: 'abort_or_tx_only',
      })
    ).toBe(true);
    expect(
      shouldTriggerWaveCompensation({
        results: [{ ok: true }, { ok: false }],
        aborted: false,
        policy: 'on_tool_error',
      })
    ).toBe(true);

    const kv = new Map<string, unknown>();
    const kvStore = {
      getDaemonControl: <T>(k: string) => kv.get(k) as T | undefined,
      setDaemonControl: (k: string, v: unknown) => {
        kv.set(k, v);
      },
    };
    expect(readDurableSettings(kvStore).mode).toBe('atomic_workspace');
    writeDurableSettings(kvStore, { mode: 'off', restartLimit: 7 });
    expect(readDurableSettings(kvStore).mode).toBe('off');
    expect(readDurableSettings(kvStore).restartLimit).toBe(7);
    expect(normalizeDurableSettings({ restartLimit: -1 }).restartLimit).toBe(5);
  });

  it('persists and restores loopGuardSnapshot across SQLite reopen and live crash resume [AC:semantic-tool-repeat-guard#AC-4]', async () => {
    const dir = createTempDir({ after: onTestFinished }, 'durable-loop-snap-');
    const dbPath = join(dir, 'durable.db');
    try {
      const opened1 = await openStandaloneSqliteDurableJournal(dbPath);
      const { store, session } = createSeededMemoryStore('poll the same file repeatedly');
      let toolExecutions = 0;
      const readTool = makeTool('read_file', {
        sideEffectLevel: 'none',
        effectClass: 'read',
        replay: 'safe',
        onExecute: async () => {
          toolExecutions += 1;
          return { ok: true, content: 'identical content' };
        },
      });

      // Run 1 executes 2 identical rounds (streak reaches 2, threshold is 3), then crashes on turn 2 before answering
      let run1Shots = 0;
      const crashAdapter: ModelAdapter = {
        name: 'crash-adapter',
        async runTurn() {
          run1Shots += 1;
          if (run1Shots <= 2) {
            return {
              stopReason: 'tool_use',
              assistantParts: [
                { type: 'tool_call', toolCallId: `r1-${run1Shots}`, name: 'read_file', input: { path: 'same.txt' } },
              ],
            };
          }
          throw Object.assign(new Error('simulated_crash_before_turn_2'), { status: 400 });
        },
        async summarizeMessages() {
          return 'summary';
        },
      };

      const loop1 = await createAssembledLoop({
        preset: 'normal',
        io: {
          store,
          model: crashAdapter,
          tools: [readTool],
          env: {
            RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '3',
            RAW_AGENT_RECOVERY_ADVISORY_GRACE_BUDGET: '0',
            RAW_AGENT_RISK_ENGINE: '0',
          },
          loopConfig: {
            repeatGuard: 'all',
            forceAnswerOnLastTurn: false,
            compactEveryTurn: false,
            spinWatchdog: false,
          },
          durable: { journal: opened1.journal, restartLimit: 5 },
        },
      });

      await expect(loop1.run(session.id)).rejects.toThrow('simulated_crash_before_turn_2');
      expect(toolExecutions).toBe(2);

      const savedRun = opened1.journal.getLatestRunForSession(session.id)!;
      // afterToolRound updated progressGuard and checkpointDurable persisted the fresh snapshot (not 1 round stale!)
      expect(savedRun.kernelState.sameToolStreak).toBe(2);
      expect(savedRun.kernelState.loopGuardSnapshot?.sameCallStreak).toBe(2);
      expect(savedRun.kernelState.loopGuardSnapshot?.rounds.length).toBeGreaterThan(0);

      // Mark resumable and close/reopen SQLite to simulate a fresh process restart
      opened1.journal.updateRun(savedRun.runId, { status: 'resumable', restarts: 1 });
      opened1.close();

      const opened2 = await openStandaloneSqliteDurableJournal(dbPath);
      const reloadedRun = opened2.journal.getRun(savedRun.runId)!;
      expect(reloadedRun.kernelState.loopGuardSnapshot).toEqual(savedRun.kernelState.loopGuardSnapshot);

      // Run 2 starts with a fresh SessionLoopGuard; after restoring loopGuardSnapshot,
      // just 1 more identical tool round must immediately trip repeat_detection (2 + 1 = 3).
      let run2Shots = 0;
      const resumeAdapter: ModelAdapter = {
        name: 'resume-adapter',
        async runTurn() {
          run2Shots += 1;
          return {
            stopReason: 'tool_use',
            assistantParts: [
              { type: 'tool_call', toolCallId: `r2-${run2Shots}`, name: 'read_file', input: { path: 'same.txt' } },
            ],
          };
        },
        async summarizeMessages() {
          return 'summary';
        },
      };

      const loop2 = await createAssembledLoop({
        preset: 'normal',
        io: {
          store,
          model: resumeAdapter,
          tools: [readTool],
          env: {
            RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '3',
            RAW_AGENT_RECOVERY_ADVISORY_GRACE_BUDGET: '0',
            RAW_AGENT_RISK_ENGINE: '0',
          },
          loopConfig: {
            repeatGuard: 'all',
            forceAnswerOnLastTurn: false,
            compactEveryTurn: false,
            spinWatchdog: false,
          },
          durable: { journal: opened2.journal, restartLimit: 5 },
        },
      });

      const finished = await loop2.run(session.id);
      expect(run2Shots).toBe(1);
      expect(toolExecutions).toBe(3);
      expect(finished.metadata?.outcome).toMatchObject({ reason: 'repeat_detection' });

      // Legacy checkpoint without loopGuardSnapshot still restores cleanly via restoreCounters fallback
      const legacyMem = createSeededMemoryStore('legacy resume');
      const legacyRun = opened2.journal.beginRun({ runId: 'drun_legacy', sessionId: legacyMem.session.id });
      opened2.journal.updateRun(legacyRun.runId, {
        status: 'resumable',
        restarts: 1,
        kernelState: {
          turn: 1,
          stepCursor: 2,
          advisoryGraceUsed: 0,
          pendingAdvisories: [],
          spinNoProgressStreak: 0,
          cumulativeInputTokens: 0,
          sameToolStreak: 2,
          loopFailureCount: 0,
          riskScore: 0,
        },
      });
      const legacyModel = createScriptedModel([
        () => ({ stopReason: 'end', assistantParts: [{ type: 'text', text: 'legacy ok' }] }),
      ]);
      const legacyLoop = await createAssembledLoop({
        preset: 'normal',
        io: {
          store: legacyMem.store,
          model: legacyModel.adapter,
          durable: { journal: opened2.journal, restartLimit: 5 },
        },
      });
      const legacyDone = await legacyLoop.run(legacyMem.session.id);
      expect(legacyDone.status).toBe('idle');

      // Direct verification: legacy checkpoint without loopGuardSnapshot restores sameToolStreak via restoreCounters,
      // and malformed truthy loopGuardSnapshot from a custom journal is stripped safely instead of throwing.
      const legacySession = startOrResumeDurableRun({
        config: {
          journal: {
            ...opened2.journal,
            getLatestRunForSession: () => ({
              ...opened2.journal.getRun(legacyRun.runId)!,
              status: 'resumable',
              restarts: 1,
              kernelState: {
                turn: 1,
                stepCursor: 2,
                advisoryGraceUsed: 0,
                pendingAdvisories: [],
                spinNoProgressStreak: 0,
                cumulativeInputTokens: 0,
                sameToolStreak: 2,
                loopFailureCount: 0,
                riskScore: 0,
                loopGuardSnapshot: 'corrupt-non-object' as unknown as undefined,
              },
            }),
            updateRun: (_id, patch) => ({
              ...opened2.journal.getRun(legacyRun.runId)!,
              ...patch,
              kernelState: {
                turn: 1,
                stepCursor: 2,
                advisoryGraceUsed: 0,
                pendingAdvisories: [],
                spinNoProgressStreak: 0,
                cumulativeInputTokens: 0,
                sameToolStreak: 2,
                loopFailureCount: 0,
                riskScore: 0,
                loopGuardSnapshot: 'corrupt-non-object' as unknown as undefined,
              },
            }),
          },
          restartLimit: 5,
        },
        sessionId: legacyMem.session.id,
        writerRunId: 'w-corrupt',
      });
      expect(legacySession.restoredState.loopGuardSnapshot).toBeUndefined();
      const restoredGuard = new SessionLoopGuard({});
      restoreDurableKernelGuards(
        legacySession,
        {
          advisoryGrace: new AdvisoryGrace(1),
          advisoryQueue: new AdvisoryQueue(),
          spinWatchdog: null,
          progressGuard: restoredGuard,
        },
        new Map(),
        legacyMem.session.id
      );
      expect(restoredGuard.sameToolStreak).toBe(2);

      // Verify normalizeLoopGuardSnapshot clamps negative/fractional counters and SQLite preserves all 7 snapshot fields
      expect(normalizeLoopGuardSnapshot({ sameCallStreak: -5, epochs: [['fs', 2.9], ['bad', 'x']], rounds: [['fs:2|abc', -1, ['h1', 42]]], toolFailStreak: [['fs:k', 3.7]], contentHashes: ['c1', 99], lookups: [['k', 'ev', 2.4]], lookupTail: ['k', 123] })).toEqual({
        sameCallStreak: 0,
        epochs: [['fs', 2]],
        rounds: [['fs:2|abc', 0, ['h1']]],
        toolFailStreak: [['fs:k', 3]],
        contentHashes: ['c1'],
        lookups: [['k', 'ev', 2]],
        lookupTail: ['k'],
      });
      expect(normalizeLoopGuardSnapshot({ sameCallStreak: 2.9 })).toEqual({
        sameCallStreak: 2,
        epochs: [],
        rounds: [],
        toolFailStreak: [],
        contentHashes: [],
        lookups: [],
      });
      expect(normalizeLoopGuardSnapshot('bad')).toBeUndefined();
      expect(normalizeLoopGuardSnapshot([])).toBeUndefined();

      const fullSnap = {
        sameCallStreak: 2,
        epochs: [['fs', 1] as [string, number]],
        rounds: [['fs:1|fp', 2, ['ev1']] as [string, number, string[]]],
        toolFailStreak: [['fs:fp', 1] as [string, number]],
        contentHashes: ['h1', 'h2'],
        lookups: [['fs:1|fp', 'ev1', 2] as [string, string, number]],
        lookupTail: ['fs:1|fp'],
      };
      const fullRun = opened2.journal.beginRun({ runId: 'drun_full_snap', sessionId: 'sess_full_snap' });
      opened2.journal.updateRun(fullRun.runId, {
        kernelState: { ...fullRun.kernelState, loopGuardSnapshot: fullSnap },
      });
      opened2.close();

      const opened3 = await openStandaloneSqliteDurableJournal(dbPath);
      expect(opened3.journal.getRun(fullRun.runId)?.kernelState.loopGuardSnapshot).toEqual(fullSnap);
      opened3.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('canonicalStableString avoids deep stack overflow, invalid undefined JSON, and Date/RegExp/Map/Set collapse [AC:semantic-tool-repeat-guard#AC-4]', () => {
    let deep: unknown = 1;
    for (let i = 0; i < 6000; i += 1) deep = { child: deep };
    const deepStr = canonicalStableString(deep);
    expect(deepStr).toContain('[MaxDepth]');
    expect(() => JSON.parse(deepStr)).not.toThrow();

    const withUndef = canonicalStableString({ b: undefined, a: 1 });
    expect(withUndef).toBe('{"a":1}');
    expect(() => JSON.parse(withUndef)).not.toThrow();

    expect(canonicalStableString(new Date('2026-01-01T00:00:00.000Z'))).not.toBe(
      canonicalStableString(new Date('2026-01-02T00:00:00.000Z'))
    );
    expect(canonicalStableString(/alpha/i)).not.toBe(canonicalStableString(/beta/g));
    expect(canonicalStableString(new Map([['k', 1]]))).not.toBe(canonicalStableString(new Map([['k', 2]])));
    expect(canonicalStableString(new Set([1]))).not.toBe(canonicalStableString(new Set([2])));
  });

  it('checkpoints updated loopGuardSnapshot before advancing durable cursor on normal tool waves [AC:semantic-tool-repeat-guard#AC-4]', async () => {
    const baseJournal = new MemoryDurableJournal();
    const recordedStates: Array<{
      turn: number;
      sameToolStreak: number;
      snapshotStreak?: number;
      roundsCount: number;
    }> = [];
    const spyingJournal = Object.assign(Object.create(Object.getPrototypeOf(baseJournal)), baseJournal, {
      updateRun(runId: string, patch: Parameters<MemoryDurableJournal['updateRun']>[1]) {
        if (patch.kernelState) {
          recordedStates.push({
            turn: patch.kernelState.turn,
            sameToolStreak: patch.kernelState.sameToolStreak,
            snapshotStreak: patch.kernelState.loopGuardSnapshot?.sameCallStreak,
            roundsCount: patch.kernelState.loopGuardSnapshot?.rounds.length ?? 0,
          });
        }
        return baseJournal.updateRun(runId, patch);
      },
    }) as MemoryDurableJournal;

    const { store, session } = createSeededMemoryStore('normal wave checkpoint ordering');
    const readTool = makeTool('read_file', {
      effectClass: 'read',
      replay: 'safe',
      onExecute: async () => ({ ok: true, content: 'same-content' }),
    });
    const { adapter } = createScriptedModel([
      () => ({
        stopReason: 'tool_use',
        assistantParts: [
          { type: 'tool_call', toolCallId: 'ord-1', name: 'read_file', input: { path: 'a.txt' } },
        ],
      }),
      () => ({
        stopReason: 'end',
        assistantParts: [{ type: 'text', text: 'done' }],
      }),
    ]);

    const loop = await createAssembledLoop({
      preset: 'normal',
      io: {
        store,
        model: adapter,
        tools: [readTool],
        env: {
          RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '5',
          RAW_AGENT_RECOVERY_ADVISORY_GRACE_BUDGET: '0',
          RAW_AGENT_RISK_ENGINE: '0',
        },
        loopConfig: {
          repeatGuard: 'all',
          forceAnswerOnLastTurn: false,
          compactEveryTurn: false,
          spinWatchdog: false,
        },
        durable: { journal: spyingJournal, restartLimit: 5 },
      },
    });

    const out = await loop.run(session.id);
    expect(out.status).toBe('idle');

    // Every checkpoint that advances the durable cursor past turn 0 must ALREADY include wave 0's loopGuardSnapshot.
    const postWave = recordedStates.filter((s) => s.turn >= 1);
    expect(postWave.length).toBeGreaterThanOrEqual(1);
    expect(postWave[0]).toEqual({
      turn: 1,
      sameToolStreak: 1,
      snapshotStreak: 1,
      roundsCount: 1,
    });
    expect(postWave.every((s) => s.sameToolStreak >= 1 && (s.snapshotStreak ?? 0) >= 1)).toBe(true);
  });

  it('updates loopGuardSnapshot before checkpointing on durable open-wave resume [AC:semantic-tool-repeat-guard#AC-4]', async () => {
    const journal = new MemoryDurableJournal();
    const { store, session } = createSeededMemoryStore('open wave resume loop guard');

    let toolExecutions = 0;
    const readTool = makeTool('read_file', {
      effectClass: 'read',
      replay: 'safe',
      onExecute: async () => {
        toolExecutions += 1;
        return { ok: true, content: 'identical-file-body' };
      },
    });

    // Run 1 completes wave 0 (streak = 1), then crashes before wave 1's model finishes.
    let run1Shots = 0;
    const run1Adapter: ModelAdapter = {
      name: 'run1-open-wave',
      async runTurn() {
        run1Shots += 1;
        if (run1Shots === 1) {
          return {
            stopReason: 'tool_use',
            assistantParts: [
              { type: 'tool_call', toolCallId: 'ow-1', name: 'read_file', input: { path: 'same.txt' } },
            ],
          };
        }
        throw Object.assign(new Error('simulated_crash_after_wave_0'), { status: 400 });
      },
      async summarizeMessages() {
        return 'summary';
      },
    };

    const loop1 = await createAssembledLoop({
      preset: 'normal',
      io: {
        store,
        model: run1Adapter,
        tools: [readTool],
        env: {
          RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '3',
          RAW_AGENT_RECOVERY_ADVISORY_GRACE_BUDGET: '0',
          RAW_AGENT_RISK_ENGINE: '0',
        },
        loopConfig: {
          repeatGuard: 'all',
          forceAnswerOnLastTurn: false,
          compactEveryTurn: false,
          spinWatchdog: false,
        },
        durable: { journal, restartLimit: 5 },
      },
    });

    await expect(loop1.run(session.id)).rejects.toThrow('simulated_crash_after_wave_0');
    expect(toolExecutions).toBe(1);

    const saved = journal.getLatestRunForSession(session.id)!;
    expect(saved.kernelState.loopGuardSnapshot?.sameCallStreak).toBe(1);

    // Seed an open tool wave from turn 1 (as if Run 1 crashed right after model_done before executing ow-2).
    store.appendMessage(session.id, 'assistant', [
      { type: 'tool_call', toolCallId: 'ow-2', name: 'read_file', input: { path: 'same.txt' } },
    ]);
    journal.updateRun(saved.runId, { status: 'resumable', restarts: 1 });

    // Spy on every checkpoint written during Run 2.
    const run2Checkpoints: Array<{ turn: number; sameToolStreak: number; snapshotStreak?: number }> = [];
    const origUpdateRun = journal.updateRun.bind(journal);
    journal.updateRun = (runId, patch) => {
      if (patch.kernelState) {
        run2Checkpoints.push({
          turn: patch.kernelState.turn,
          sameToolStreak: patch.kernelState.sameToolStreak,
          snapshotStreak: patch.kernelState.loopGuardSnapshot?.sameCallStreak,
        });
      }
      return origUpdateRun(runId, patch);
    };

    // Run 2 resumes ow-2 (streak 1 -> 2), then emits a 3rd identical read_file which must immediately trip repeat_detection (2 -> 3).
    let run2Shots = 0;
    const run2Adapter: ModelAdapter = {
      name: 'run2-open-wave',
      async runTurn() {
        run2Shots += 1;
        return {
          stopReason: 'tool_use',
          assistantParts: [
            { type: 'tool_call', toolCallId: `ow-r2-${run2Shots}`, name: 'read_file', input: { path: 'same.txt' } },
          ],
        };
      },
      async summarizeMessages() {
        return 'summary';
      },
    };

    const loop2 = await createAssembledLoop({
      preset: 'normal',
      io: {
        store,
        model: run2Adapter,
        tools: [readTool],
        env: {
          RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '3',
          RAW_AGENT_RECOVERY_ADVISORY_GRACE_BUDGET: '0',
          RAW_AGENT_RISK_ENGINE: '0',
        },
        loopConfig: {
          repeatGuard: 'all',
          forceAnswerOnLastTurn: false,
          compactEveryTurn: false,
          spinWatchdog: false,
        },
        durable: { journal, restartLimit: 5 },
      },
    });

    const finished = await loop2.run(session.id);

    // First checkpoint on Run 2 comes from maybeResumeDurableOpenWave and MUST already reflect streak = 2.
    expect(run2Checkpoints.length).toBeGreaterThanOrEqual(1);
    expect(run2Checkpoints[0]).toMatchObject({
      sameToolStreak: 2,
      snapshotStreak: 2,
    });
    // Only 1 model shot on Run 2 is needed to reach streak = 3 and trip repeat_detection.
    expect(run2Shots).toBe(1);
    expect(toolExecutions).toBe(3);
    expect(finished.metadata?.outcome).toMatchObject({ reason: 'repeat_detection' });
  });
});
