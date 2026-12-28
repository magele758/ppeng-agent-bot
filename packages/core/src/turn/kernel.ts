import { usesDurableBotGoals } from '../bots/goals/runtime-host.js';
import { runWithMemoryReadTurn } from '../tools/memory-read-turn.js';
/**
 * L3 turn kernel: one session run (prepare → model → recovery → tools).
 * Behavior-preserving move of RawAgentRuntime._runSessionInner.
 */

import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { NotFoundError } from '../errors.js';
import { resolveSessionMaxTurns } from '../runtime/session-max-turns.js';
import { envBool, envInt } from '../env.js';
import { createId } from '../id.js';
import { STABLE_SYSTEM_VERSION, type PromptContext } from '../model/prompt-builder.js';
import { isExternalAiAllowedForSession } from '../tools/external-ai-settings.js';
import { foldGoalJudgeSnapshot } from './goal-snapshot.js';
import {
  lifecycleBlocks,
  runLifecycleHook
} from '../hooks/lifecycle-hooks.js';
import {
  resolveTurnCap,
  isRepetitionAbort,
  loadReasoningSpinWatchdogConfig,
  ReasoningSpinWatchdog,
  reasoningSpinWatchdogEnabled
} from '@ppeng/agent-loop';
import {
  AdvisoryGrace,
  AdvisoryQueue,
  advisoryGraceBudget,
  advisoryGraceEnabled
} from '@ppeng/agent-loop';
import {
  applyRepeatGuard,
  formatRiskAdvisory,
  loopGuardStopReason,
  modelIdentity,
  recoveryPolicyEnabled,
  RiskEngine,
  riskEngineConfigFromEnv,
  riskEngineEnabled,
  SessionLoopGuard
} from '@ppeng/agent-loop';
import { applyJevRoute, applyJevToolSelect, applyJevPreTurn, applyJevRecoveryChoice, selectGoalJudge } from '../jev/apply.js';
import {
  createGoalGateFromMetadata,
  ensureGoalEntityFromMetadata,
  markGoalWaitingUser,
  persistGoalAfterEval,
  readGoalSettings,
  resolveGoalCondition,
  runGoalVerify,
  tryGoalStore,
  type GoalGate
} from '../goal/index.js';
import { redactToolContent } from '../sandbox/result-redaction.js';
import {
  attachGoalText,
  repetitionTraceFields,
  turnTraceFields
} from '../stores/trace-visible.js';
import { estimateUsageCostUsd, llmPromptDebugEnabled, mergeCostUsd, mergeUsage, splitCumulativePromptTokens } from '@ppeng/agent-loop';
import { workingLogAppendixOptions } from '../session/context-compiler.js';
import { readWorkingLogAppendix } from '../session/working-log.js';
import { applyClaimedInbox, prepareTurnInput } from './prepare-turn-input.js';
import {
  createTurnRecoveryState,
  decideTurnRecovery,
  discardedAssistant,
  noteCriticalHit,
  toolCallParts
} from './turn-recovery.js';
import { resolveModelStopReason } from '@ppeng/agent-loop';
import { capSessionMap } from './prepare-view.js';
import { resolveTurnTools } from './resolve-turn-tools.js';
import {
  hydrateTurnDynTools,
  mergeDynToolsUsed,
  queryForDynHydrate,
  readDynToolsUsed,
  tryCreateDynToolStore
} from '../dyn-tools/index.js';
import { filterToolsForSession } from './resolve-turn-tools.js';
import { toolsForCellExecution } from '../runtime/tool-loop.js';
import type { SqliteStateStore } from '../storage.js';
import { isContextOverflowError } from '../session/auto-compact.js';
import type { AgentLoopLatch, AgentStepEvent } from '../runtime/agent-loop.js';
import {
  createWaitingApprovalInterrupt,
  decideInterruptResume,
  mergeInterruptMetadata,
  unmatchedToolCallsFromFold,
  selectExecutableToolCalls,
  type RunInterruptState
} from '../session/interrupt.js';
import {
  mergeOutcomeMetadata,
  runOutcomeFromEnd,
  type RunOutcome,
  type RunOutcomeRewind
} from '../session/run-outcome.js';
import {
  latestCheckpoint,
  rewindUncommittedTail,
  saveStepCheckpoint
} from '../session/checkpoint.js';
import {
  beginEventLogRun,
  commitEventLogStep,
  endEventLogRun,
  retractEventLogUncommitted
} from '../session/event-log-saga.js';
import { decideAutoFork, isAutoForkUsed, AUTO_FORK_USED_KEY } from '../session/auto-fork.js';
import { waitSteeringChildrenIdle } from '../session/steering-subagent.js';
import { closeOpenToolWave, TOOL_WAVE_SKIPPED_STEER_CONTENT } from '../session/tool-wave-close.js';
import {
  drainSteerAtToolLaunch,
  resolveSteerDrainPolicy,
  type SteerDrainPolicy
} from '../session/steer-drain.js';
import type {
  AgentSpec,
  MessagePart,
  ModelStreamChunk,
  ModelTurnInput,
  ModelTurnResult,
  RunContext,
  SessionRecord,
  TokenUsage
} from '../types.js';
import type { ToolCallPart, TurnKernelHost } from './host.js';
import { FileRejectionLedger } from '../guard/rejection-ledger.js';
import { buildSkillProposeReminder } from '../skill-proposals/reminder.js';
import { skillRejectionLedgerPath } from '../skill-proposals/store.js';
import {
  bindTurnMessages,
  memoryFieldsForKernelReason,
  scheduleKernelTerminalMemory,
  type SessionCompleteHost,
  type TurnCompletionFields
} from '../runtime/session-complete.js';
import {
  defaultWorkspaceRoots,
  resolveEffectiveWorkspace,
  workspaceBindingFromMetadata,
  type WorkspaceStoreHost
} from '../workspace/index.js';

function kernelCompleteHost(host: TurnKernelHost): SessionCompleteHost {
  return {
    store: host.store as unknown as SessionCompleteHost['store'],
    stateDir: host.stateDir,
    emitTrace: (sessionId, event) => host.emitTrace(sessionId, event),
    mergeSessionMetadata: (sessionId, patch) => host.mergeSessionMetadata(sessionId, patch)
  };
}

function kernelPromptHost(store: TurnKernelHost['store'], session: SessionRecord): string {
  const botId = typeof session.metadata?.botId === 'string' ? session.metadata.botId.trim() : '';
  const reader = store as { getDaemonControl?<T>(key: string): T | undefined };
  if (botId && reader.getDaemonControl) {
    const row = reader.getDaemonControl<{ profile?: { host?: string } }>(`bot_coaching:${botId}`);
    const profileHost = row?.profile?.host;
    if (typeof profileHost === 'string' && profileHost.trim()) return profileHost.trim();
  }
  const metaHost = session.metadata?.host;
  if (typeof metaHost === 'string' && metaHost.trim()) return metaHost.trim();
  try {
    const name = hostname();
    if (name.trim()) return name.trim();
  } catch {
    /* fall through */
  }
  return 'local';
}

function kernelVisibleTools(host: TurnKernelHost, session: SessionRecord, agent: AgentSpec): string[] {
  try {
    return filterToolsForSession({
      env: process.env,
      tools: host.tools,
      agent,
      session,
      settingsStore: host.store as unknown as SqliteStateStore
    }).tools.map((tool) => tool.name);
  } catch {
    return host.tools.map((tool) => tool.name);
  }
}

function kernelRecentRejections(stateDir: string, session: SessionRecord) {
  try {
    const botId = typeof session.metadata?.botId === 'string' ? session.metadata.botId.trim() : '';
    return new FileRejectionLedger(skillRejectionLedgerPath(stateDir), 12).list(`skill:${botId || 'global'}`, 12);
  } catch {
    return [];
  }
}

function modelTraceField(modelName: string | undefined): { model?: string } {
  if (!modelName) return {};
  return { model: modelName };
}

function redactForTrace(text: string): string {
  return redactToolContent(text, process.env);
}

const KERNEL_STARTUP_PHASES = [
  'writer_claim',
  'ensure_mcp',
  'resolve_file_policy',
  'ingest_mailbox',
  'auto_claim_task',
  'claim_next_run',
  'ensure_workspace',
  'resolve_workspace',
  'pack_turn',
  'build_system_prompt',
  'before_turn_hook',
  'pick_turn_tools',
  'before_model'
] as const;

interface KernelStartupTrace {
  startedAt: number;
  phases: Record<string, number>;
  ready: boolean;
  turn?: number;
}

function emitKernelStartupPhase(
  host: TurnKernelHost,
  sessionId: string,
  payload: {
    phase: string;
    durationMs: number;
    turn?: number;
    slowest?: string;
    slowestMs?: number;
    phases?: Record<string, number>;
  }
): void {
  try {
    host.emitTrace(sessionId, {
      kind: 'startup_phase',
      payload: { scope: 'kernel', ...payload }
    });
  } catch {
    /* tracing must not fail the turn */
  }
}

function noteKernelPhase(
  host: TurnKernelHost,
  sessionId: string,
  trace: KernelStartupTrace,
  phase: string,
  durationMs: number
): void {
  if (trace.ready || trace.phases[phase] !== undefined) return;
  trace.phases[phase] = durationMs;
  emitKernelStartupPhase(host, sessionId, {
    phase,
    durationMs,
    ...(trace.turn !== undefined ? { turn: trace.turn } : {})
  });
}

async function timeKernelPhase<T>(
  host: TurnKernelHost,
  sessionId: string,
  trace: KernelStartupTrace,
  phase: string,
  run: () => Promise<T> | T
): Promise<T> {
  if (trace.ready || trace.phases[phase] !== undefined) return await run();
  const started = Date.now();
  try {
    return await run();
  } finally {
    noteKernelPhase(host, sessionId, trace, phase, Date.now() - started);
  }
}

function fillMissingKernelPhases(
  host: TurnKernelHost,
  sessionId: string,
  trace: KernelStartupTrace
): Record<string, number> {
  const phases: Record<string, number> = {};
  for (const name of KERNEL_STARTUP_PHASES) {
    const known = trace.phases[name];
    if (known === undefined) {
      phases[name] = 0;
      trace.phases[name] = 0;
      emitKernelStartupPhase(host, sessionId, {
        phase: name,
        durationMs: 0,
        ...(trace.turn !== undefined ? { turn: trace.turn } : {})
      });
    } else {
      phases[name] = known;
    }
  }
  return phases;
}

function slowestPhaseName(phases: Record<string, number>): { slowest: string; slowestMs: number } {
  let slowest = '';
  let slowestMs = -1;
  for (const [name, ms] of Object.entries(phases)) {
    if (ms > slowestMs) {
      slowest = name;
      slowestMs = ms;
    }
  }
  if (!slowest) slowest = KERNEL_STARTUP_PHASES[0] ?? '';
  return { slowest, slowestMs };
}

function emitKernelReady(host: TurnKernelHost, sessionId: string, trace: KernelStartupTrace): void {
  if (trace.ready) return;
  trace.ready = true;
  fillMissingKernelPhases(host, sessionId, trace);
  const { slowest, slowestMs } = slowestPhaseName(trace.phases);
  emitKernelStartupPhase(host, sessionId, {
    phase: 'ready',
    durationMs: Date.now() - trace.startedAt,
    slowest,
    slowestMs,
    phases: { ...trace.phases },
    ...(trace.turn !== undefined ? { turn: trace.turn } : {})
  });
}

function hasWorkspaceStores(store: unknown): store is WorkspaceStoreHost {
  return (
    !!store &&
    typeof (store as WorkspaceStoreHost).projects === 'function' &&
    typeof (store as WorkspaceStoreHost).cloudFolders === 'function'
  );
}

function textPart(text: string): MessagePart {
  return { type: 'text', text };
}

async function hydrateResolveTurnTools(
  host: TurnKernelHost,
  session: SessionRecord,
  agent: AgentSpec,
  sid: string,
  query: string,
  systemPromptChars: number
): Promise<{
  dynHydrated: ReturnType<typeof hydrateTurnDynTools>;
  selectedTools: ReturnType<typeof resolveTurnTools>;
}> {
  host.syncConnectorTools?.();
  const dynHydrated = hydrateTurnDynTools({
    store: host.store,
    session,
    query,
    materializeDeps: {
      getAuthorizedTools: (ctx) => {
        const store = host.store as { setDaemonControl?: unknown };
        return toolsForCellExecution({
          tools: host.tools,
          store: host.store as unknown as Parameters<typeof toolsForCellExecution>[0]['store'],
          modelAdapter: host.modelAdapter,
          stateDir: host.stateDir,
          emitTrace: (sessionId, event) => {
            void host.emitTrace(sessionId, event as Parameters<typeof host.emitTrace>[1]);
          },
          sessionAbortControllers: host.sessionAbortControllers,
          governanceStore: typeof store.setDaemonControl === 'function' ? host.store as unknown as SqliteStateStore : undefined
        }, filterToolsForSession({
          env: process.env,
          tools: host.tools,
          agent: ctx.agent,
          session: ctx.session,
          settingsStore: host.store
        }).tools);
      },
      previewAuthorizedTools: filterToolsForSession({
        env: process.env,
        tools: host.tools,
        agent,
        session,
        settingsStore: host.store
      }).tools,
      emitTrace: (sessionId, event) => {
        void host.emitTrace(sessionId, event as Parameters<typeof host.emitTrace>[1]);
      }
    }
  });
  const selectedTools = resolveTurnTools({
    env: process.env,
    tools: host.tools,
    agent,
    session,
    sessionId: sid,
    systemPromptChars,
    settingsStore: host.store,
    dynTools: dynHydrated.tools
  });
  const names = await applyJevToolSelect(
    host.store,
    query,
    selectedTools.turnTools.map((t) => ({ name: t.name, description: t.description })),
    { preserveExposure: true }
  );
  if (names) {
    const keep = new Set(names);
    return {
      dynHydrated,
      selectedTools: {
        ...selectedTools,
        turnTools: selectedTools.turnTools.filter((t) => keep.has(t.name)),
        turnShape: {
          ...selectedTools.turnShape,
          toolCount: selectedTools.turnTools.filter((t) => keep.has(t.name)).length
        }
      }
    };
  }
  return { dynHydrated, selectedTools };
}

function recordDynToolUses(
  host: TurnKernelHost,
  sid: string,
  turn: number,
  results: Array<{ ok: boolean; name: string }>,
  dynNames: string[]
): void {
  const dynUsedNow = results.filter((r) => r.ok && dynNames.includes(r.name)).map((r) => r.name);
  if (dynUsedNow.length === 0) return;
  const current = host.store.getSession(sid);
  const prev = readDynToolsUsed(current ?? { metadata: {} });
  host.mergeSessionMetadata(sid, { dynToolsUsed: mergeDynToolsUsed(prev, dynUsedNow) });
  const dynStore = tryCreateDynToolStore(host.store as Parameters<typeof tryCreateDynToolStore>[0]);
  for (const name of dynUsedNow) {
    dynStore?.recordUse(name, sid, turn);
  }
}

function emitDynHydrateTrace(
  host: TurnKernelHost,
  sid: string,
  dynHydrated: ReturnType<typeof hydrateTurnDynTools>
): void {
  if (dynHydrated.names.length === 0 && dynHydrated.skipped.length === 0) return;
  void host.emitTrace(sid, {
    kind: 'dyn_tool_hydrate',
    payload: {
      names: dynHydrated.names,
      suggestRetired: dynHydrated.suggestRetired,
      ...(dynHydrated.skipped.length > 0 ? { skipped: dynHydrated.skipped } : {})
    }
  });
}

/** Put a yielded session back into waiting_approval when a decision had cleared it. */
export function sessionParkedForApproval<T extends { id: string; status: string }>(
  store: { updateSession(id: string, patch: { status: 'waiting_approval' }): T },
  session: T
): T {
  if (session.status === 'waiting_approval') return session;
  return store.updateSession(session.id, { status: 'waiting_approval' });
}

function goalCheckpointTerminalReason(
  results: readonly { name?: string; metadata?: { retry?: unknown; endReason?: unknown } }[]
): string | undefined {
  for (const row of results) {
    if (row.name !== 'goal_checkpoint' || row.metadata?.retry !== false) continue;
    const endReason = row.metadata.endReason;
    if (typeof endReason === 'string' && endReason.trim() !== '') return endReason;
    return 'goal_checkpoint_unassigned';
  }
  return undefined;
}

async function endResumedGoalCheckpoint(
  host: TurnKernelHost,
  sessionId: string,
  results: readonly { name?: string; metadata?: { retry?: unknown; endReason?: unknown } }[],
  finish?: (record: SessionRecord, reason: string) => Promise<SessionRecord>
): Promise<SessionRecord | undefined> {
  const reason = goalCheckpointTerminalReason(results);
  if (!reason) return undefined;
  const current = host.store.getSession(sessionId);
  const idle = host.store.updateSession(sessionId, {
    status: 'idle',
    metadata: mergeInterruptMetadata(current?.metadata ?? {}, null)
  });
  if (finish) return finish(idle, reason);
  const outcome = runOutcomeFromEnd({ reason, sessionStatus: 'idle' });
  return host.store.updateSession(sessionId, {
    metadata: mergeOutcomeMetadata(idle.metadata ?? {}, outcome)
  });
}

/**
 * Re-check approvals for a resumed tool wave. Returns the parked session when
 * the wave is still waiting; otherwise executes whatever the gate left open.
 */
export async function continueResumedToolWave(input: {
  host: TurnKernelHost;
  agent: AgentSpec;
  sessionId: string;
  turn: number;
  remaining: ToolCallPart[];
  context: RunContext;
  filePolicy: Awaited<ReturnType<TurnKernelHost['mergedFilePolicy']>>;
  allowExternalAiTools: boolean;
  interrupt: RunInterruptState;
  writerRunId: string;
  session: SessionRecord;
  onModelStreamChunk?: (chunk: ModelStreamChunk) => void;
  emitStep: (ev: AgentStepEvent) => Promise<void>;
  finish?: (record: SessionRecord, reason: string) => Promise<SessionRecord>;
}): Promise<SessionRecord | undefined> {
  const { dynHydrated, selectedTools } = await hydrateResolveTurnTools(
    input.host,
    input.context.session,
    input.agent,
    input.sessionId,
    queryForDynHydrate(input.host.store.foldMessages(input.sessionId)),
    0
  );
  emitDynHydrateTrace(input.host, input.sessionId, dynHydrated);
  const closedByGate = { reported: false, ids: [] as string[] };
  const gate = await input.host.checkToolApprovals(
    input.remaining,
    input.context,
    input.filePolicy,
    input.context.session,
    selectedTools.turnTools,
    closedByGate,
    input.interrupt.approvalIds
  );
  if (gate === 'waiting') {
    const approvalIds = input.host.store
      .listApprovals({ status: 'pending' })
      .filter((approval) => approval.sessionId === input.sessionId)
      .map((approval) => approval.id);
    const nextInterrupt = createWaitingApprovalInterrupt({
      toolCallIds: input.remaining.map((call) => call.toolCallId),
      approvalIds,
      writerRunId: input.writerRunId,
      executedToolCallIds: input.interrupt.executedToolCallIds
    });
    const current = input.host.store.getSession(input.sessionId) as SessionRecord;
    return input.host.store.updateSession(input.sessionId, {
      status: 'waiting_approval',
      metadata: mergeInterruptMetadata(current.metadata ?? {}, nextInterrupt)
    });
  }
  if (gate === 'skip') return undefined;
  const allowIds = input.interrupt.toolCallIds.filter(
    (id) => !input.interrupt.executedToolCallIds.includes(id)
  );
  const executable = selectExecutableToolCalls(input.remaining, closedByGate, () =>
    unmatchedToolCallsFromFold(input.host.store.foldMessages(input.sessionId), allowIds)
  );
  if (executable.length === 0) return undefined;
  const results = await input.host.executeToolCalls(
    executable,
    input.context,
    input.allowExternalAiTools,
    input.sessionId,
    selectedTools.turnTools
  );
  input.host.processToolResults(
    results,
    executable,
    input.session,
    input.context.task,
    input.sessionId,
    input.onModelStreamChunk
  );
  recordDynToolUses(input.host, input.sessionId, input.turn, results, dynHydrated.names);
  await input.emitStep({
    type: 'tools_done',
    results: results.map((result) => ({ ok: result.ok, content: result.content, name: result.name }))
  });
  return endResumedGoalCheckpoint(input.host, input.sessionId, results, input.finish);
}

function resolvedGuardModelName(
  adapter: { modelName?: string },
  loopConfig: { modelName?: string } | undefined
): string | undefined {
  const named = adapter.modelName?.trim();
  if (named) return named;
  return loopConfig?.modelName;
}

function repeatGuardMode(
  loopConfig: { repeatGuard?: 'weak' | 'all' | 'off' } | undefined
): 'weak' | 'all' | 'off' | undefined {
  return loopConfig?.repeatGuard;
}

interface KernelRunOptions {
  onModelStreamChunk?: (chunk: ModelStreamChunk) => void;
  latch?: AgentLoopLatch;
  steerDrainPolicy?: SteerDrainPolicy;
}

interface KernelExecution {
  session: SessionRecord;
  agent: AgentSpec;
  controller: AbortController;
  writerRunId: string;
  resumeFromInterrupt?: RunInterruptState;
}

// Keep admission and scope ownership separate from the existing turn implementation.
// The public import remains runSessionKernel; hosts do not construct KernelExecution.
export { runSessionKernelWithWriterScope as runSessionKernel };

async function runSessionKernelWithWriterScope(
  host: TurnKernelHost,
  sessionId: string,
  options?: KernelRunOptions
): Promise<SessionRecord> {
  const startup: KernelStartupTrace = { startedAt: Date.now(), phases: {}, ready: false };
  try {
    const session: SessionRecord = host.store.getSession(sessionId)!;
    if (!session) {
      throw new NotFoundError('Session', sessionId);
    }

    const pendingApprovalIds = host.store
      .listApprovals({ status: 'pending' })
      .filter((a) => a.sessionId === sessionId)
      .map((a) => a.id);
    const resumeDecision = decideInterruptResume({ session, pendingApprovalIds });

    const existingController = host.sessionAbortControllers.get(sessionId);
    const controller = existingController ?? new AbortController();
    host.sessionAbortControllers.set(sessionId, controller);
    const sid = session.id;
    const writerRunId = createId('run');
    try {
      await timeKernelPhase(host, sessionId, startup, 'writer_claim', () => {
        host.store.claimWriter(sessionId, writerRunId);
      });
    } catch (error) {
      if (!existingController && host.sessionAbortControllers?.get(sessionId) === controller) host.sessionAbortControllers.delete(sessionId);
      throw error;
    }
    const settle = async (): Promise<SessionRecord> => {
      try {
        // Admission may follow another executor completing or replacing this pause.
        // Recompute from persisted state while writes are bound to our new claim.
        const admittedSession = host.store.getSession(sid);
        if (!admittedSession) throw new NotFoundError('Session', sid);
        const decision = decideInterruptResume({
          session: admittedSession,
          pendingApprovalIds: host.store.listApprovals({ status: 'pending' }).filter(a => a.sessionId === sid).map(a => a.id)
        });
        if (decision.action === 'yield_waiting') {
          const parked = sessionParkedForApproval(host.store, admittedSession);
          await options?.latch?.emit({ type: 'waiting_approval', approvalIds: decision.interrupt.approvalIds, interrupt: decision.interrupt });
          return parked;
        }
        if (resumeDecision.action !== 'none' && decision.action === 'none') return admittedSession;
        const agent = host.store.getAgent(admittedSession.agentId);
        if (!agent) throw new NotFoundError('Agent', admittedSession.agentId);
        const resumeFromInterrupt = decision.action === 'resume_tools' ? decision.interrupt : undefined;
        return await runWithMemoryReadTurn(() => runSessionKernel(host, sessionId, { session: admittedSession, agent, controller, writerRunId, resumeFromInterrupt }, options, startup));
      }
      finally {
        if (host.sessionAbortControllers?.get(sid) === controller) host.sessionAbortControllers.delete(sid);
        host.store.releaseWriter(sid, writerRunId);
      }
    };
    return await (host.store.runWithWriter ? host.store.runWithWriter(sid, writerRunId, settle) : settle());
  } finally {
    emitKernelReady(host, sessionId, startup);
  }
}


const KERNEL_TURN: unique symbol = Symbol('kernel-turn');
const KERNEL_TURN_STOPS = new Set<string>(['continue', 'break', 'return']);
type KernelTurnFlow = { [KERNEL_TURN]: 'continue' | 'break' | 'return'; value?: unknown };

function kernelTurnSignal(stop: 'continue' | 'break' | 'return', value?: unknown): KernelTurnFlow {
  return { [KERNEL_TURN]: stop, value };
}

function kernelTurnStop(flow: unknown): 'continue' | 'break' | 'return' | undefined {
  const stop = typeof flow === 'object' && flow ? (flow as KernelTurnFlow)[KERNEL_TURN] : undefined;
  return typeof stop === 'string' && KERNEL_TURN_STOPS.has(stop) ? stop as 'continue' | 'break' | 'return' : undefined;
}

async function runSessionKernel(
  host: TurnKernelHost,
  sessionId: string,
  execution: KernelExecution,
  options: KernelRunOptions | undefined,
  startup: KernelStartupTrace
): Promise<SessionRecord> {
  let { session, resumeFromInterrupt } = execution;
  const { agent, controller, writerRunId } = execution;
  const signal = controller.signal;
  const sid = session.id;
  const readTurnMessages = bindTurnMessages(host.store, sid, controller);
  const captureTurn = (reason: string): TurnCompletionFields => ({
    ...memoryFieldsForKernelReason(reason),
    turnRunId: writerRunId,
    messagesSnapshot: readTurnMessages()
  });
  const complete: (...args: [...Parameters<TurnKernelHost['handleTurnCompletion']>, TurnCompletionFields?]) =>
    ReturnType<TurnKernelHost['handleTurnCompletion']> = host.handleTurnCompletion.bind(host);
  const completeTurn = (task: Parameters<TurnKernelHost['handleTurnCompletion']>[2]) =>
    complete(session, agent, task, captureTurn('end'));
  const reviewTurn = (input: Parameters<TurnKernelHost['scheduleBackgroundCaseReview']>[0]) => {
    host.scheduleBackgroundCaseReview({ ...captureTurn(input.outcome), ...input });
  };
  try {
    beginEventLogRun(host.store, sid, writerRunId);
  } catch {
    /* fail-soft */
  }
  const emitStep = async (ev: AgentStepEvent) => {
    if (options?.latch) await options.latch.emit(ev);
  };
  const persistOutcome = (
    record: SessionRecord,
    reason: string,
    rewind?: RunOutcomeRewind
  ): { record: SessionRecord; outcome: RunOutcome } => {
    const outcome = runOutcomeFromEnd({ reason, sessionStatus: record.status, rewind });
    const next = host.store.updateSession(record.id, {
      metadata: mergeOutcomeMetadata(record.metadata ?? {}, outcome)
    });
    return { record: next, outcome };
  };
  const rewindTail = (reason: string): RunOutcomeRewind | undefined => {
    try {
      retractEventLogUncommitted(host.store, sid, reason);
    } catch {
      /* EventLog retract is independent of WAL hide */
    }
    try {
      const result = rewindUncommittedTail(host.store, sid, { reason });
      if (!result.rewound) return undefined;
      return { toSeq: result.toSeq, shadowedCount: result.shadowedCount, reason: result.reason };
    } catch {
      return undefined;
    }
  };
  const finishFailed = async (record: SessionRecord, reason: string) => {
    const turn = captureTurn(reason);
    const rewind = rewindTail(reason);
    const current = host.store.getSession(sid) ?? record;
    const { record: next, outcome } = persistOutcome(current, reason, rewind);
    void host.emitTrace(next.id, {
      kind: 'turn_end',
      payload: { terminal: true, reason, outcome }
    });
    scheduleKernelTerminalMemory(kernelCompleteHost(host), next, agent.id, turn);
    await emitStep({ type: 'ended', reason, outcome });
    return next;
  };
  const saveClosedStep = (turn: number, label: string) => {
    try {
      saveStepCheckpoint(host.store, sid, { turn, label });
    } catch {
      /* fail-soft */
    }
    try {
      commitEventLogStep(host.store, sid, { turn, label });
    } catch {
      /* fail-soft */
    }
  };
  const saveRetainedAssistant = (turn: number, parts: MessagePart[]) => {
    const message = host.store.appendMessage(sid, 'assistant', parts);
    const checkpoint = saveStepCheckpoint(host.store, sid, { turn, label: 'retained-assistant' });
    if (!checkpoint.ok) throw new Error(`Cannot commit retained assistant reply: ${checkpoint.reason.kind}`);
    commitEventLogStep(host.store, sid, { turn, label: 'retained-assistant' });
    options?.onModelStreamChunk?.({ type: 'assistant_saved', messageId: message.id });
    return message;
  };
  const tryAutoFork = (trigger: 'repetition-aborted' | 'deadloop-exhausted'): boolean => {
    try {
      const current = host.store.getSession(sid);
      const nodes = host.store.listSurfaceNodes(sid);
      const decision = decideAutoFork({
        trigger,
        alreadyUsed: isAutoForkUsed(current?.metadata),
        checkpoint: latestCheckpoint(current?.metadata),
        currentSeq: nodes[nodes.length - 1]?.seq ?? 0
      });
      if (!decision.shouldFork || !decision.guidance) return false;
      rewindUncommittedTail(host.store, sid, { reason: trigger });
      host.mergeSessionMetadata(sid, { [AUTO_FORK_USED_KEY]: true });
      host.store.appendMessage(sid, 'system', [textPart(decision.guidance)]);
      return true;
    } catch {
      return false;
    }
  };
  const finishEnded = async (record: SessionRecord, reason: string) => {
    const turn = reason === 'end' ? undefined : captureTurn(reason);
    try {
      endEventLogRun(host.store, sid, { runId: writerRunId, reason });
    } catch {
      /* fail-soft */
    }
    const { record: next, outcome } = persistOutcome(record, reason);
    void host.emitTrace(next.id, {
      kind: 'turn_end',
      payload: { terminal: true, reason, outcome }
    });
    if (turn) scheduleKernelTerminalMemory(kernelCompleteHost(host), next, agent.id, turn);
    await emitStep({ type: 'ended', reason, outcome });
    return next;
  };
  const closeWaveIfOpen = () => {
    try {
      closeOpenToolWave(host.store, sid, 'interrupted');
    } catch {
      /* best-effort */
    }
  };
  const loopGuard = recoveryPolicyEnabled(process.env) ? new SessionLoopGuard(process.env, host.loopConfig?.unchangedLookupTools) : null;
  const progressGuard = loopGuard ?? new SessionLoopGuard(process.env);
  const advisoryGrace =
    loopGuard && advisoryGraceEnabled(process.env)
      ? new AdvisoryGrace(advisoryGraceBudget(process.env))
      : null;
  const advisoryQueue = new AdvisoryQueue();
  const riskEngine = riskEngineEnabled(process.env)
    ? new RiskEngine(riskEngineConfigFromEnv(process.env))
    : null;
  const adapterOf = (sess: SessionRecord) =>
    host.resolveModelAdapter?.(sess) ?? host.modelAdapter;
  const goalGate: GoalGate | null = usesDurableBotGoals(host.store, session) ? null : createGoalGateFromMetadata(session.metadata, process.env);
  const goalStore = tryGoalStore(host.store);
  if (goalGate?.isActive() && goalStore) {
    try {
      ensureGoalEntityFromMetadata(goalStore, sid, session.metadata, {
        getDaemonControl: <T>(key: string) => host.store.getDaemonControl?.(key) as T | undefined
      });
    } catch {
      /* fail-soft */
    }
  }
  const spinWatchdog = reasoningSpinWatchdogEnabled(process.env)
    ? new ReasoningSpinWatchdog(loadReasoningSpinWatchdogConfig(process.env))
    : null;
  const recoveryState = createTurnRecoveryState();
  try {
    host.runCaseGovernance();
  } catch {
    /* fail-soft */
  }
  riskEngine?.noteUserIntervention(0);

  const maxTurnsPerRun = resolveTurnCap(resolveSessionMaxTurns(session.metadata, host.maxTurnsPerRun));

  try {
    await timeKernelPhase(host, sid, startup, 'ensure_mcp', () => host.mcpManager.ensureLoaded(sid));
    const filePolicy = await timeKernelPhase(host, sid, startup, 'resolve_file_policy', () => host.mergedFilePolicy());
    session = host.store.updateSession(session.id, { status: 'running' });
    await timeKernelPhase(host, sid, startup, 'ingest_mailbox', () => host.ingestMailbox(session));
    await timeKernelPhase(host, sid, startup, 'auto_claim_task', () => host.autoClaimTask(session));
    const nextRunItems = await timeKernelPhase(host, sid, startup, 'claim_next_run', () => host.store.claimInbox(sid, 'next-run'));
    if (nextRunItems.length > 0) {
      applyClaimedInbox(host.store, sid, nextRunItems);
    }

    {
const kernelFinished = await (async () => {
for (let turn = 0; turn < maxTurnsPerRun; turn += 1) {
let refreshedSession: any;
let task: any;
let workspaceRoot: any;
let workspaceRoots: any;
let context: any;
let packed: any;
let visibleMessages: any;
let rawVisible: any;
let promptCtx: any;
let drainedAdvisory: any;
let systemPrompt: any;
let cacheStablePrefix: string | undefined;
let sessionPhase: ModelTurnInput['sessionPhase'];
let stablePrefixHash: any;
let routing: any;
let resolveImageDataUrl: any;
let resolveMediaDataUrl: any;
let dynHydrated: any;
let selectedTools: any;
let allowExternalAiTools: any;
let turnTools: any;
let beforeTurn: any;
let turnInput: any;
let hasGoal: any;
let pre: any;
let turnResult: any;
let turnModelName: string | undefined;
let turnCostUsd: any;
let turnCostModel: any;
let recovery: any;
let spinReason: any;
let pendingRecoveryAdvisory: any;
let assistantMessage: any;
let toolCalls: any;
let validToolCalls: any;
let closedByGate: any;
let approvalResult: any;
let drainPolicy: any;
let drain: any;
let executable: any;
let results: any;
let progressDecision: any;
const kernelTurnFlow = await (async () => {
const kernelSteps: Array<() => Promise<unknown>> = [
async () => {
async function __gate68() {
let claimed: any;
let interrupt: any;
let sessionOptIn: any;
let remaining: any;
let allowExt: any;
let after: any;
async function __gate66() {
interrupt = resumeFromInterrupt;
resumeFromInterrupt = undefined;
claimed = host.store.claimInbox(sid, 'next-step');
if (claimed.length > 0) {
          applyClaimedInbox(host.store, sid, claimed);
        }
remaining = unmatchedToolCallsFromFold(
          host.store.foldMessages(sid),
          interrupt.toolCallIds.filter((id: string) => !interrupt.executedToolCallIds.includes(id))
        );
allowExt = isExternalAiAllowedForSession(host.store, process.env, context.session);
if (remaining.length > 0) {
          const parked = await continueResumedToolWave({
            host,
            agent,
            sessionId: sid,
            turn,
            remaining,
            context,
            filePolicy,
            allowExternalAiTools: allowExt,
            interrupt,
            writerRunId,
            session,
            onModelStreamChunk: options?.onModelStreamChunk,
            emitStep,
            finish: finishEnded
          });
          if (parked) return kernelTurnSignal('return', parked);
        }
after = host.store.getSession(sid);
return undefined;
}
function __gate67() {
host.store.updateSession(sid, {
          metadata: mergeInterruptMetadata(after?.metadata ?? {}, null)
        });
return kernelTurnSignal('continue');
return undefined;
}
const __gateSignal = await (await __gate66() ?? __gate67());
if (__gateSignal) return __gateSignal;
return undefined;
return undefined;
}
async function __gate69() {
if (!startup.ready) startup.turn = turn;
if (signal.aborted) {
        closeWaveIfOpen();
        return kernelTurnSignal('return', await finishFailed(host.store.updateSession(session.id, { status: 'failed' }), 'abort'));
      }
refreshedSession = host.store.getSession(session.id) as SessionRecord;
task = refreshedSession.taskId ? host.store.getTask(refreshedSession.taskId) : undefined;
workspaceRoot = await timeKernelPhase(host, sid, startup, 'ensure_workspace', () =>
        host.ensureWorkspaceRoot(refreshedSession, task)
      );
workspaceRoots = defaultWorkspaceRoots(workspaceRoot, host.repoRoot);
return undefined;
}
async function __gate70() {
if (hasWorkspaceStores(host.store)) {
        const workspaceStore = host.store;
        const binding = workspaceBindingFromMetadata(refreshedSession.metadata);
        if (binding.kind !== 'default') {
          const effective = await timeKernelPhase(host, sid, startup, 'resolve_workspace', () =>
            resolveEffectiveWorkspace({
              store: workspaceStore,
              session: refreshedSession,
              repoRoot: host.repoRoot,
              stateDir: host.stateDir,
              isolatedWorkspaceRoot: workspaceRoot
            })
          );
          workspaceRoots = effective.workspaceRoots;
        } else {
          noteKernelPhase(host, sid, startup, 'resolve_workspace', 0);
        }
      } else {
        noteKernelPhase(host, sid, startup, 'resolve_workspace', 0);
      }
context = {
        repoRoot: host.repoRoot,
        stateDir: host.stateDir,
        session: host.store.getSession(session.id) as SessionRecord,
        agent,
        workspaceRoot,
        workspaceRoots,
        task,
        abortSignal: signal,
        visibleTools: kernelVisibleTools(host, host.store.getSession(session.id) as SessionRecord, agent),
        host: kernelPromptHost(host.store, host.store.getSession(session.id) as SessionRecord)
      };
if (resumeFromInterrupt) {
const __gateSignal = await __gate68();
if (__gateSignal) return __gateSignal;
}
return undefined;
}
async function __gateSessionStart() {
await timeKernelPhase(host, sid, startup, 'session_start_hook', async () => {
        const startHook = await runLifecycleHook(process.env, {
          phase: 'session_start',
          sessionId: sid,
          context: { agentId: agent.id, mode: context.session.mode }
        });
        if (startHook.systemMessage || startHook.message) {
          host.store.appendMessage(sid, 'system', [
            textPart(startHook.systemMessage ?? startHook.message ?? '')
          ]);
        }
        const startExt = await host.extensionRegistry.run('session_start', {
          sessionId: sid,
          agentId: agent.id,
          meta: { mode: context.session.mode }
        });
        if (startExt.systemMessage || startExt.message) {
          host.store.appendMessage(sid, 'system', [
            textPart(startExt.systemMessage ?? startExt.message ?? '')
          ]);
        }
      });
}
async function __gatePrePack() {
drainedAdvisory = advisoryQueue.drainCombined();
if (drainedAdvisory) {
        host.store.appendMessage(sid, 'system', [textPart(drainedAdvisory)]);
      }
if (turn === 0) {
        await __gateSessionStart();
      }
beforeTurn = await timeKernelPhase(host, sid, startup, 'before_turn_hook', () =>
        host.extensionRegistry.run('before_turn', {
          sessionId: sid,
          agentId: agent.id,
          meta: { turn }
        })
      );
if (beforeTurn.block) {
        host.store.appendMessage(sid, 'system', [
          textPart(beforeTurn.message ?? beforeTurn.systemMessage ?? 'blocked by before_turn extension')
        ]);
        return kernelTurnSignal('return', await finishFailed(host.store.updateSession(session.id, { status: 'failed' }), 'before_turn_blocked'));
      }
if (beforeTurn.systemMessage) {
        host.store.appendMessage(sid, 'system', [textPart(beforeTurn.systemMessage)]);
      }
return undefined;
}
async function __gatePack() {
packed = await timeKernelPhase(host, sid, startup, 'pack_turn', () => prepareTurnInput(sid, {
        store: host.store,
        autoCompact: async () => {
          await host.autoCompact(context);
        },
        claimNextStep: () => host.store.claimInbox(sid, 'next-step'),
        prepareView: (sess, msgs) => host.prepareMessagesForModel(sess, msgs),
        buildAppendix: async (sess, pack) => {
          const promptCtxInner: PromptContext = { ...context, session: sess };
          const query = pack?.query ?? '';
          const skipMemory = host.resolveRunProfile?.(sess)?.persistentMemory === 'off';
          const compiled = await host.promptBuilder.buildMemoryAppendix(promptCtxInner, {
            query,
            stateDir: host.stateDir,
            ...(skipMemory ? { skipMemory: true } : {})
          });
          const reminder = buildSkillProposeReminder({
            settingsStore: host.store,
            turn,
            agent,
            session: sess,
            recentRejections: kernelRecentRejections(host.stateDir, sess)
          });
          if (reminder) {
            void host.emitTrace(sid, { kind: 'skill_propose_reminder', payload: { turn } });
          }
          const withReminder = (text: string) =>
            reminder ? [text.trim(), reminder].filter(Boolean).join('\n\n') : text;
          if (compiled.trim()) return withReminder(compiled);
          if (skipMemory) return withReminder('');
          return withReminder(
            readWorkingLogAppendix(host.stateDir, sid, process.env, workingLogAppendixOptions(host.store, sess))
          );
        },
        applyFoldBudget: (sess, foldedMsgs) => host.applyOptionalFoldBudget(sess, foldedMsgs),
        appendixCacheTag: host.promptBuilder.appendixCacheTag?.bind(host.promptBuilder),
        viewCacheTag: host.prepareViewCacheTag,
        emitTrace: (sessionId, event) => {
          try {
            void host.emitTrace(sessionId, event as Parameters<typeof host.emitTrace>[1]);
          } catch {
            /* tracing must not fail the turn */
          }
        }
      }));
context = { ...context, session: packed.session };
visibleMessages = packed.messages;
rawVisible = packed.viewMessages;
await emitStep({
        type: 'turn_prepared',
        messages: visibleMessages,
        foldSeqs: packed.foldSeqs
      });
promptCtx = context;
return undefined;
}
async function __gate71() {
systemPrompt = await timeKernelPhase(host, sid, startup, 'build_system_prompt', async () => {
        if (host.promptBuilder.buildSystemPromptParts) {
          const parts = await host.promptBuilder.buildSystemPromptParts(promptCtx, rawVisible);
          cacheStablePrefix = parts.stable;
          sessionPhase = parts.sessionPhase;
          return parts.text;
        }
        cacheStablePrefix = undefined;
        sessionPhase = undefined;
        return host.promptBuilder.buildSystemPrompt(promptCtx, rawVisible);
      });
stablePrefixHash = createHash('sha256')
        .update(cacheStablePrefix ?? host.promptBuilder.buildStablePrefix(promptCtx))
        .digest('hex')
        .slice(0, 16);
routing = host.promptBuilder.getRouting(sid);
const startedAdapter = adapterOf(host.store.getSession(sid) ?? session);
turnModelName = startedAdapter.modelName;
void host.emitTrace(sid, {
        kind: 'turn_start',
        payload: {
          turn,
          adapter: startedAdapter.name,
          ...modelTraceField(startedAdapter.modelName),
          stablePrefixHash,
          routing: routing ? {
            mode: routing.mode,
            confidence: routing.confidence.level,
            shortlistCount: routing.shortlistNames.length,
            topSkill: routing.routed[0]?.skill.name
          } : undefined,
          ...turnTraceFields({ messages: rawVisible, redact: redactForTrace })
        }
      });
resolveImageDataUrl = async (assetId: string, _sig?: AbortSignal) => {
        return host.resolveImageDataUrl(assetId, context.session.id);
      };
resolveMediaDataUrl = host.resolveMediaDataUrl
        ? async (part: Parameters<NonNullable<TurnKernelHost['resolveMediaDataUrl']>>[0], sig?: AbortSignal) =>
          host.resolveMediaDataUrl!(part, context.session.id, sig)
        : undefined;
({ dynHydrated, selectedTools } = await timeKernelPhase(host, sid, startup, 'pick_turn_tools', () =>
        hydrateResolveTurnTools(
          host,
          context.session,
          agent,
          sid,
          queryForDynHydrate(visibleMessages),
          systemPrompt.length
        )
      ));
emitDynHydrateTrace(host, sid, dynHydrated);
allowExternalAiTools = selectedTools.allowExternalAiTools;
turnTools = selectedTools.turnTools;
host.turnShapeBySession.set(sid, selectedTools.turnShape);
if (Object.keys(selectedTools.metadataPatch).length > 0) {
        host.mergeSessionMetadata(sid, selectedTools.metadataPatch);
        context = {
          ...context,
          session: host.store.getSession(sid) as SessionRecord
        };
      }
return undefined;
}
async function __gate72() {
if (selectedTools.drifted) {
        void host.emitTrace(sid, {
          kind: 'prompt_cache_bust',
          payload: { fingerprint: selectedTools.fingerprint, reason: 'toolset_drift' }
        });
      }
return undefined;
}
async function __gate74() {
turnInput = {
        agent,
        systemPrompt,
        messages: visibleMessages,
        tools: turnTools,
        signal,
        sessionId: sid,
        resolveImageDataUrl,
        ...(resolveMediaDataUrl ? { resolveMediaDataUrl } : {}),
        promptCacheKey: selectedTools.promptCacheKey,
        ...(cacheStablePrefix ? { cacheStablePrefix } : {}),
        sessionPhase,
        ...(llmPromptDebugEnabled(process.env)
          ? { debugLlmContext: { stateDir: host.stateDir, sessionId: sid } }
          : {})
      };
hasGoal = Boolean(goalGate?.isActive());
pre = await timeKernelPhase(host, sid, startup, 'before_model', () =>
        applyJevPreTurn(host.store, queryForDynHydrate(visibleMessages), hasGoal)
      );
emitKernelReady(host, sid, startup);
if (pre === 'skip_done' && hasGoal) {
        host.store.appendMessage(sid, 'system', [
          textPart('[jev-pre-turn] Goal assumed met; skipping deep model turn.')
        ]);
        if (host.waitSteeringChildrenIdle) {
          await host.waitSteeringChildrenIdle(sid);
        } else {
          await waitSteeringChildrenIdle(sid);
        }
        return kernelTurnSignal('return', await completeTurn(task).then((completed) =>
          finishEnded(completed, 'end')
        ));
      }
return undefined;
}
async function __gateGrp75() {
const __gateSignal = await (await __gate69() ?? await __gate70() ?? await __gatePrePack() ?? await __gatePack());
if (__gateSignal) return __gateSignal;
return undefined;
}
async function __gateGrp76() {
const __gateSignal = await (await __gate71() ?? await __gate72() ?? await __gate74());
if (__gateSignal) return __gateSignal;
return undefined;
}
const __gateSignal = await (await __gateGrp75() ?? await __gateGrp76());
if (__gateSignal) return __gateSignal;
return undefined;
},
async () => {
async function __gate50() {

turnResult = await host.runTurnWithRetries(turnInput, options?.onModelStreamChunk);
return undefined;
}
async function __gate55(error: any) {
async function __gate51() {
let repChoice: any;
void host.emitTrace(sid, {
            kind: 'repetition_abort',
            payload: { reason: error.reason, retry: true, ...repetitionTraceFields(error.sample, redactForTrace) }
          });
repChoice = await applyJevRecoveryChoice(
            host.store,
            `repetition_abort:${error.reason}`,
            [
              { id: 'retry', label: 'Retry the model turn once with a clean stream' },
              { id: 'stop', label: 'Stop the run after repetition' }
            ]
          );
if (repChoice === 'stop') {
            host.store.appendMessage(sid, 'system', [
              textPart(`[recovery] Stopped: model output degenerated into repetition (${error.reason})`)
            ]);
            return kernelTurnSignal('return', await finishFailed(host.store.updateSession(session.id, { status: 'idle' }), 'repetition'));
          }
try {
            turnResult = await host.runTurnWithRetries(turnInput, options?.onModelStreamChunk);
          } catch (retryError) {
            const reason = isRepetitionAbort(retryError) ? retryError.reason : error.reason;
            const sample = isRepetitionAbort(retryError) ? retryError.sample : error.sample;
            void host.emitTrace(sid, {
              kind: 'repetition_abort',
              payload: { reason, retry: false, ...repetitionTraceFields(sample, redactForTrace) }
            });
            host.store.appendMessage(sid, 'system', [
              textPart(`[recovery] Stopped: model output degenerated into repetition (${reason})`)
            ]);
            return kernelTurnSignal('return', await finishFailed(host.store.updateSession(session.id, { status: 'idle' }), 'repetition'));
          }
return undefined;
}
async function __gate54() {
async function __gate52() {
let compacted: any;
let packedRetry: any;
void host.emitTrace(sid, {
            kind: 'model_error',
            payload: { message: error instanceof Error ? error.message : String(error), overflow: true }
          });
compacted = await host.autoCompact(context, { force: true });
if (compacted.replaced) {
            await emitStep({ type: 'compacted', replaced: compacted.replaced });
          }
packedRetry = await prepareTurnInput(sid, {
            store: host.store,
            autoCompact: async () => {},
            claimNextStep: () => host.store.claimInbox(sid, 'next-step'),
            prepareView: (sess, msgs) => host.prepareMessagesForModel(sess, msgs),
            buildAppendix: () => '',
            applyFoldBudget: (sess, foldedMsgs) => host.applyOptionalFoldBudget(sess, foldedMsgs),
            viewCacheTag: host.prepareViewCacheTag,
            emitTrace: (sessionId, event) => {
              try {
                void host.emitTrace(sessionId, event as Parameters<typeof host.emitTrace>[1]);
              } catch {
                /* tracing must not fail the turn */
              }
            }
          });
turnInput = { ...turnInput, messages: packedRetry.messages };
turnResult = await host.runTurnWithRetries(turnInput, options?.onModelStreamChunk);
return undefined;
}
async function __gate53() {

if (signal.aborted) {
          closeWaveIfOpen();
          return kernelTurnSignal('return', await finishFailed(host.store.updateSession(session.id, { status: 'failed' }), 'abort'));
        } else {
          void host.emitTrace(sid, {
            kind: 'model_error',
            payload: { message: error instanceof Error ? error.message : String(error) }
          });
          throw error;
        }
return undefined;
}
if (isContextOverflowError(error)) {
const __gateSignal = await __gate52();
if (__gateSignal) return __gateSignal;
} else {
const __gateSignal = await __gate53();
if (__gateSignal) return __gateSignal;
}
return undefined;
}
if (isRepetitionAbort(error)) {
const __gateSignal = await __gate51();
if (__gateSignal) return __gateSignal;
} else {
const __gateSignal = await __gate54();
if (__gateSignal) return __gateSignal;
}
return undefined;
}
async function __gate58() {
let prev: any;
let split: any;
function __gate56() {
prev = host.cumulativeInputTokensBySession.get(sid);
split = splitCumulativePromptTokens(
          turnResult.usage.inputTokens,
          prev?.cumulative,
          prev?.sticky ?? false
        );
host.cumulativeInputTokensBySession.set(sid, {
          cumulative: split.cumulativeInputTokens,
          // Once classified cumulative the session stays that way; see usage.ts.
          sticky: (prev?.sticky ?? false) || split.treatedAsCumulative
        });
return undefined;
}
function __gate57() {
if (split.treatedAsCumulative) {
          const cached = Math.min(turnResult.usage.cachedInputTokens ?? 0, split.turnInputTokens);
          turnResult = {
            ...turnResult,
            usage: {
              ...turnResult.usage,
              inputTokens: split.turnInputTokens,
              totalTokens: split.turnInputTokens + turnResult.usage.outputTokens,
              ...(cached > 0 ? { cachedInputTokens: cached } : {})
            }
          };
          void host.emitTrace(sid, {
            kind: 'usage_cumulative_split',
            payload: {
              reportedInputTokens: split.cumulativeInputTokens,
              turnInputTokens: split.turnInputTokens
            }
          });
        }
return undefined;
}
const __gateSignal = await (__gate56() ?? __gate57());
if (__gateSignal) return __gateSignal;
return undefined;
return undefined;
}
function __gateExpr59() { return (turnCostUsd !== undefined ? { costUsd: turnCostUsd, costModel: turnCostModel } : {}); }
function __gateExpr60() { return {
          stopReason: turnResult.stopReason,
          ...(turnResult.finishReason ? { finishReason: turnResult.finishReason } : {}),
          ...(turnResult.usage ? { usage: turnResult.usage } : {}),
          ...(turnResult.truncated ? { truncated: true } : {}),
          ...(turnResult.requestId ? { requestId: turnResult.requestId } : {}),
          ...__gateExpr59(),
          stableSystemVersion: STABLE_SYSTEM_VERSION,
          ...turnTraceFields({
            messages: rawVisible,
            assistantParts: turnResult.assistantParts,
            redact: redactForTrace
          })
        }; }
function __gateExpr61() { return {
        kind: 'turn_end' as const,
        payload: __gateExpr60()
      }; }
function __gateExpr62() { return host.emitTrace(sid, __gateExpr61()); }
async function __gate63() {
try {
const __gateSignal = await __gate50();
if (__gateSignal) return __gateSignal;
} catch (error) {
const __gateSignal = await __gate55(error);
if (__gateSignal) return __gateSignal;
}
return undefined;
}
function __gate64() {
{
        const parsedCalls = toolCallParts(turnResult.assistantParts).length;
        const corrected = resolveModelStopReason(turnResult.finishReason, parsedCalls);
        if (corrected === 'tool_use' && turnResult.stopReason !== 'tool_use' && parsedCalls > 0) {
          void host.emitTrace(sid, {
            kind: 'recovery_advisory',
            payload: {
              reason: 'wrong_stop_signal',
              trigger: 'wrong_stop_signal',
              finishReason: turnResult.finishReason,
              stopReason: turnResult.stopReason
            }
          });
          turnResult = { ...turnResult, stopReason: 'tool_use' };
        }
      }
return undefined;
}
async function __gate65() {
if (turnResult.usage) {
const __gateSignal = await __gate58();
if (__gateSignal) return __gateSignal;
}
if (turnResult.usage) {
        try {
          const cost = estimateUsageCostUsd(
            turnResult.usage,
            turnModelName ?? process.env.RAW_AGENT_MODEL_NAME,
            process.env
          );
          turnCostUsd = cost.usd;
          turnCostModel = cost.model;
        } catch {
          /* ignore */
        }
      }
void __gateExpr62();
return undefined;
}
const __gateSignal = await (await __gate63() ?? __gate64() ?? await __gate65());
if (__gateSignal) return __gateSignal;
return undefined;
},
async () => {
async function __gate35() {
async function __gate33() {
let current: any;
let prevTotals: any;
let prevCostUsd: any;
let merged: any;
let usageCostUsd: any;
function __gate31() {
current = host.store.getSession(session.id);
prevTotals = (current?.metadata?.usageTotals ?? undefined) as
            | TokenUsage
            | undefined;
merged = mergeUsage(prevTotals, turnResult.usage);
prevCostUsd = typeof current?.metadata?.usageCostUsd === 'number'
              ? (current.metadata.usageCostUsd as number)
              : undefined;
usageCostUsd = mergeCostUsd(prevCostUsd, turnCostUsd);
return undefined;
}
function __gate32() {
if (merged) {
            host.store.updateSession(session.id, {
              metadata: {
                ...(current?.metadata ?? {}),
                usageTotals: merged,
                ...(usageCostUsd !== undefined ? { usageCostUsd } : {})
              }
            });
          }
return undefined;
}
const __gateSignal = await (__gate31() ?? __gate32());
if (__gateSignal) return __gateSignal;
return undefined;
return undefined;
}
function __gate34(err: any) {

void err;
return undefined;
}
try {
const __gateSignal = await __gate33();
if (__gateSignal) return __gateSignal;
} catch (err) {
const __gateSignal = __gate34(err);
if (__gateSignal) return __gateSignal;
}
return undefined;
}
async function __gate45() {
let recoveryOpts: any;
let chosen: any;
function __gate42() {
function __gate36() {

recovery = { action: 'continue' };
return undefined;
}
function __gate41() {
function __gate37() {

recovery = { action: 'end' };
return undefined;
}
function __gate40() {
function __gate38() {

recovery = { action: 'retry-same-input' };
return undefined;
}
function __gate39() {

if (chosen === 'retry-after-nudge') {
            recovery = {
              action: 'retry-after-nudge',
              nudge:
                recovery.action === 'retry-after-nudge'
                  ? recovery.nudge
                  : '[recovery] Retry after Jev recovery choice.'
            };
          } else if (chosen === 'abort') {
            recovery = {
              action: 'abort',
              reason: recovery.action === 'abort' ? recovery.reason : 'jev_recovery_choice'
            };
          }
return undefined;
}
if (chosen === 'retry-same-input') {
const __gateSignal = __gate38();
if (__gateSignal) return __gateSignal;
} else {
const __gateSignal = __gate39();
if (__gateSignal) return __gateSignal;
}
return undefined;
}
if (chosen === 'end') {
const __gateSignal = __gate37();
if (__gateSignal) return __gateSignal;
} else {
const __gateSignal = __gate40();
if (__gateSignal) return __gateSignal;
}
return undefined;
}
if (chosen === 'continue') {
const __gateSignal = __gate36();
if (__gateSignal) return __gateSignal;
} else {
const __gateSignal = __gate41();
if (__gateSignal) return __gateSignal;
}
return undefined;
}
function __gate43() {
recoveryOpts = [
          { id: recovery.action, label: `Default: ${recovery.action}` }
        ];
if (recovery.action === 'retry-same-input' || recovery.action === 'retry-after-nudge') {
          recoveryOpts.push({ id: 'abort', label: 'Stop instead of retrying' });
          recoveryOpts.push({ id: 'end', label: 'End the turn without retry' });
        } else if (recovery.action === 'abort') {
          recoveryOpts.push({ id: 'retry-after-nudge', label: 'Nudge and retry once more' });
          recoveryOpts.push({ id: 'end', label: 'End cleanly without abort label' });
        } else if (recovery.action === 'end') {
          recoveryOpts.push({ id: 'continue', label: 'Continue the loop' });
        }
return undefined;
}
async function __gate44() {
chosen = await applyJevRecoveryChoice(
          host.store,
          `turn_recovery:${turnResult.stopReason}:${turnResult.finishReason ?? ''}`,
          recoveryOpts
        );
if (chosen && chosen !== recovery.action) {
const __gateSignal = __gate42();
if (__gateSignal) return __gateSignal;
}
return undefined;
}
const __gateSignal = await (__gate43() ?? await __gate44());
if (__gateSignal) return __gateSignal;
return undefined;
return undefined;
}
function __gate46() {
if (turnResult.truncated) {
        void host.emitTrace(sid, {
          kind: 'turn_truncated',
          payload: {
            finishReason: turnResult.finishReason ?? 'length',
            ...(turnResult.usage ? { outputTokens: turnResult.usage.outputTokens } : {}),
            ...turnTraceFields({
              messages: rawVisible,
              assistantParts: turnResult.assistantParts,
              includeReasoning: true,
              redact: redactForTrace
            })
          }
        });
      }
return undefined;
}
async function __gate47() {
if (turnResult.usage) {
const __gateSignal = await __gate35();
if (__gateSignal) return __gateSignal;
}
recovery = decideTurnRecovery({
        stopReason: turnResult.stopReason,
        finishReason: turnResult.finishReason,
        truncated: turnResult.truncated,
        assistantParts: turnResult.assistantParts,
        state: recoveryState,
        userAborted: signal.aborted
      });
return undefined;
}
async function __gate48() {
if (recovery.action !== 'continue' || turnResult.truncated || turnResult.assistantParts.length === 0) {
const __gateSignal = await __gate45();
if (__gateSignal) return __gateSignal;
}
return undefined;
}
function __gate49() {
if (discardedAssistant(recovery)) {
        void host.emitTrace(sid, {
          kind: 'recovery_advisory',
          payload: {
            reason: 'leaked_tool_call',
            trigger: 'leaked_tool_call',
            exhausted: recovery.action === 'abort',
            emptyRetries: recoveryState.emptyRetries,
            stopReason: turnResult.stopReason,
            ...(turnResult.finishReason ? { finishReason: turnResult.finishReason } : {})
          }
        });
      }
return undefined;
}
const __gateSignal = await (__gate46() ?? await __gate47() ?? await __gate48() ?? __gate49());
if (__gateSignal) return __gateSignal;
return undefined;
},
async () => {
async function __gate26() {
let repSession: any;
let repAdapter: any;
let rawRep: any;
let rep: any;
let graceOut: any;
async function __gate22() {
let strike: any;
strike = noteCriticalHit(recoveryState);
if (strike.action === 'abort') {
            saveRetainedAssistant(turn, turnResult.assistantParts);
            host.store.appendMessage(session.id, 'system', [
              textPart(`[recovery] Stopped: ${graceOut.reason} (critical strike)`)
            ]);
            if (tryAutoFork('repetition-aborted')) return kernelTurnSignal('continue');
            return kernelTurnSignal('return', await finishFailed(host.store.updateSession(session.id, { status: 'idle' }), 'repetition'));
          }
pendingRecoveryAdvisory = graceOut.advisory;
void host.emitTrace(sid, {
            kind: 'recovery_advisory',
            payload: { reason: graceOut.reason, trigger: 'repetition' }
          });
return undefined;
}
async function __gate23() {

if (graceOut.action === 'abort') {
          saveRetainedAssistant(turn, turnResult.assistantParts);
          await host.injectEvolvingCoachBeforeRecovery(session, agent, 'repetition', graceOut.reason);
          host.store.appendMessage(session.id, 'system', [textPart(`[recovery] Stopped: ${graceOut.reason}`)]);
          void host.emitTrace(sid, {
            kind: 'recovery_abort',
            payload: { reason: graceOut.reason, trigger: 'repetition' }
          });
          reviewTurn({
            sessionId: session.id,
            agentId: agent.id,
            outcome: 'failure',
            signals: { trigger: 'repetition', reason: graceOut.reason }
          });
          if (tryAutoFork('repetition-aborted')) return kernelTurnSignal('continue');
          return kernelTurnSignal('return', await finishFailed(host.store.updateSession(session.id, { status: 'idle' }), 'repetition'));
        }
return undefined;
}
function __gate24() {
rawRep = loopGuard!.checkAssistantRepetition(turnResult.assistantParts);
repSession = host.store.getSession(session.id) ?? session;
repAdapter = adapterOf(repSession);
rep = applyRepeatGuard({
          store: host.store,
          identity: modelIdentity({
            modelName: resolvedGuardModelName(repAdapter, host.loopConfig),
            adapterName: repAdapter.name,
            metadata: repSession.metadata,
          }),
          decision: rawRep,
          overrideMode: repeatGuardMode(host.loopConfig),
        });
graceOut = advisoryGrace ? advisoryGrace.apply(rep.abort ? { abort: true, reason: rep.reason } : { abort: false }) : rep.abort
          ? { action: 'abort' as const, reason: rep.reason }
          : { action: 'continue' as const };
return undefined;
}
async function __gate25() {
if (graceOut.action === 'advise') {
const __gateSignal = await __gate22();
if (__gateSignal) return __gateSignal;
} else {
const __gateSignal = await __gate23();
if (__gateSignal) return __gateSignal;
}
return undefined;
}
const __gateSignal = await (__gate24() ?? await __gate25());
if (__gateSignal) return __gateSignal;
return undefined;
return undefined;
}
async function __gate27() {
if (recovery.action === 'abort' && recovery.reason === 'user_abort') {
        closeWaveIfOpen();
        return kernelTurnSignal('return', await finishFailed(host.store.updateSession(session.id, { status: 'failed' }), 'abort'));
      }
if (recovery.action === 'retry-same-input') {
        host.store.appendMessage(sid, 'system', [
          textPart('[recovery] Truncated/incomplete tool_call discarded; retrying the same input.')
        ]);
        return kernelTurnSignal('continue');
      }
return undefined;
}
function __gate28() {
if (recovery.action === 'retry-after-nudge') {
        if (!recovery.discardAssistant && turnResult.assistantParts.length > 0) {
          saveRetainedAssistant(turn, turnResult.assistantParts);
        }
        host.store.appendMessage(sid, 'system', [textPart(recovery.nudge)]);
        return kernelTurnSignal('continue');
      }
return undefined;
}
async function __gate29() {
if (recovery.action === 'abort') {
        const reason = recovery.reason;
        host.store.appendMessage(sid, 'system', [
          textPart(
            reason === 'empty_assistant'
              ? '[recovery] Stopped: model returned no assistant content after retries.'
              : `[recovery] Stopped: ${reason}`
          )
        ]);
        void host.emitTrace(sid, {
          kind: 'recovery_abort',
          payload: { reason, trigger: 'turn_recovery' }
        });
        return kernelTurnSignal('return', await finishEnded(host.store.updateSession(session.id, { status: 'idle' }), reason));
      }
if (turnResult.assistantParts.length === 0) {
        host.store.appendMessage(sid, 'system', [
          textPart('[recovery] Stopped: model returned no assistant content after retries.')
        ]);
        return kernelTurnSignal('return', await finishEnded(host.store.updateSession(session.id, { status: 'idle' }), 'empty_assistant'));
      }
spinReason = spinWatchdog?.noteParts(turnResult.assistantParts);
if (spinReason) {
        saveRetainedAssistant(turn, turnResult.assistantParts);
        host.store.appendMessage(sid, 'system', [textPart(`[recovery] Stopped: ${spinReason}`)]);
        void host.emitTrace(sid, {
          kind: 'reasoning_spin_abort',
          payload: {
            reason: spinReason,
            streak: spinWatchdog!.streak,
            ...turnTraceFields({
              messages: rawVisible,
              assistantParts: turnResult.assistantParts,
              includeReasoning: true,
              redact: redactForTrace
            })
          }
        });
        return kernelTurnSignal('return', await finishFailed(host.store.updateSession(session.id, { status: 'idle' }), 'reasoning_spin'));
      }
return undefined;
}
async function __gate30() {
if (loopGuard) {
const __gateSignal = await __gate26();
if (__gateSignal) return __gateSignal;
}
assistantMessage = host.store.appendMessage(session.id, 'assistant', turnResult.assistantParts);
options?.onModelStreamChunk?.({ type: 'assistant_saved', messageId: assistantMessage.id });
if (pendingRecoveryAdvisory) {
        host.store.appendMessage(session.id, 'system', [textPart(pendingRecoveryAdvisory)]);
      }
await emitStep({
        type: 'model_done',
        stopReason: turnResult.stopReason,
        finishReason: turnResult.finishReason,
        truncated: turnResult.truncated,
        assistant: { parts: turnResult.assistantParts }
      });
return undefined;
}
const __gateSignal = await (await __gate27() ?? __gate28() ?? await __gate29() ?? await __gate30());
if (__gateSignal) return __gateSignal;
return undefined;
},
async () => {
async function __gate21() {
let stopPhase: any;
let stopHook: any;
let stopExt: any;
let softSnapshot: any;
let route: any;
let steeredNow: any;
async function __gate16() {
function __gate11() {
let achievedGoal: any;
host.store.appendMessage(sid, 'system', [
              textPart(`[jev-route] Achieved: ${route.reason}`)
            ]);
achievedGoal = goalStore?.findLatestBySession(sid);
void host.emitTrace(sid, {
              kind: 'goal_eval',
              payload: attachGoalText({
                met: true,
                reason: route.reason,
                source: 'jev-route',
                decision: 'achieved',
                turnsUsed: goalGate!.getTurnsUsed()
              }, {
                goal: resolveGoalCondition((host.store.getSession(sid) ?? session).metadata) ?? achievedGoal?.condition,
                title: achievedGoal?.spec.goal
              })
            });
return undefined;
}
async function __gate15() {
let gateAdapter: any;
let fallbackJudge: any;
let rec: any;
let snapshot: any;
let judge: any;
let verifySpec: any;
let evalResult: any;
let decision: any;
let judgedSession: any;
async function __gate12() {
snapshot = softSnapshot;
gateAdapter = adapterOf(host.store.getSession(sid) ?? session);
fallbackJudge = typeof gateAdapter.completeText === 'function'
                ? (input: { system: string; user: string; signal?: AbortSignal }) =>
                    gateAdapter.completeText!({ ...input, jsonMode: true })
                : async () =>
                    JSON.stringify({ met: true, reason: 'no completeText; fail-open' });
judge = selectGoalJudge(host.store, fallbackJudge);
rec = goalStore?.findLatestBySession(sid);
verifySpec = rec?.spec.verify;
({ evalResult, decision } = await goalGate!.evaluate({
              snapshot,
              judge,
              signal,
              verify: verifySpec
                ? () =>
                    runGoalVerify(verifySpec, {
                      workspaceRoot: workspaceRoot ?? host.repoRoot,
                      settings: readGoalSettings({
                        getDaemonControl: <T>(key: string) =>
                          host.store.getDaemonControl?.(key) as T | undefined
                      }),
                      signal
                    })
                : undefined
            }));
host.mergeSessionMetadata(sid, goalGate!.metadataPatch());
return undefined;
}
function __gate13() {
if (goalStore) {
              persistGoalAfterEval({
                store: goalStore,
                sessionId: sid,
                metadata: host.store.getSession(sid)?.metadata ?? session.metadata,
                evalResult,
                decision,
                gate: goalGate!
              });
            }
judgedSession = host.store.getSession(sid) ?? session;
void host.emitTrace(sid, {
              kind: 'goal_eval',
              payload: attachGoalText({
                met: evalResult.met,
                reason: evalResult.reason,
                source: evalResult.source,
                decision: decision.kind,
                turnsUsed: goalGate!.getTurnsUsed()
              }, {
                goal: resolveGoalCondition(judgedSession.metadata) ?? rec?.condition,
                title: rec?.spec.goal
              })
            });
return undefined;
}
function __gate14() {
if (decision.kind === 'continue') {
              const reason =
                decision.unattendedInstruction ??
                `[goal] Condition not met yet: ${evalResult.reason}. Continue working toward the goal.`;
              host.store.appendMessage(sid, 'system', [textPart(reason)]);
              return kernelTurnSignal('continue');
            }
if (decision.kind === 'close') {
              host.store.appendMessage(sid, 'system', [
                textPart(`[goal] Closed (${decision.event}): ${decision.reason}`)
              ]);
            } else if (decision.kind === 'achieved') {
              host.store.appendMessage(sid, 'system', [
                textPart(`[goal] Achieved: ${evalResult.reason}`)
              ]);
            }
return undefined;
}
const __gateSignal = await (await __gate12() ?? __gate13() ?? __gate14());
if (__gateSignal) return __gateSignal;
return undefined;
return undefined;
}
if (route.kind === 'done') {
const __gateSignal = __gate11();
if (__gateSignal) return __gateSignal;
} else {
const __gateSignal = await __gate15();
if (__gateSignal) return __gateSignal;
}
return undefined;
}
async function __gate17() {
stopPhase = context.session.mode === 'subagent' ? 'subagent_stop' : 'stop';
stopHook = await runLifecycleHook(process.env, {
          phase: stopPhase,
          sessionId: sid,
          context: { stopReason: turnResult.stopReason, agentId: agent.id }
        });
if (lifecycleBlocks(stopHook)) {
          host.store.appendMessage(sid, 'system', [
            textPart(
              `[stop-hook] ${stopHook.message ?? stopHook.systemMessage ?? 'stop blocked; continuing verification loop'}`
            )
          ]);
          return kernelTurnSignal('continue');
        }
return undefined;
}
async function __gate18() {
if (stopHook.systemMessage) {
          host.store.appendMessage(sid, 'system', [textPart(stopHook.systemMessage)]);
        }
stopExt = await host.extensionRegistry.run('stop', {
          sessionId: sid,
          agentId: agent.id,
          meta: { stopReason: turnResult.stopReason, mode: context.session.mode }
        });
if (stopExt.block) {
          host.store.appendMessage(sid, 'system', [
            textPart(
              `[stop-extension] ${stopExt.message ?? stopExt.systemMessage ?? 'stop blocked; continuing'}`
            )
          ]);
          return kernelTurnSignal('continue');
        }
return undefined;
}
async function __gate19() {
if (stopExt.systemMessage) {
          host.store.appendMessage(sid, 'system', [textPart(stopExt.systemMessage)]);
        }
softSnapshot = foldGoalJudgeSnapshot(host.store, sid);
route = await applyJevRoute(host.store, { state: softSnapshot, signal });
if (route.kind === 'continue') {
          host.store.appendMessage(sid, 'system', [
            textPart(`[jev-route] ${route.reason}. Continue working.`)
          ]);
          return kernelTurnSignal('continue');
        }
if (goalGate?.isActive()) {
const __gateSignal = await __gate16();
if (__gateSignal) return __gateSignal;
}
saveClosedStep(turn, 'turn-end');
return undefined;
}
async function __gate20() {
if (host.waitSteeringChildrenIdle) {
          await host.waitSteeringChildrenIdle(sid);
        } else {
          await waitSteeringChildrenIdle(sid);
        }
steeredNow = host.store.claimInbox(sid, 'next-step');
if (steeredNow.length > 0) {
          applyClaimedInbox(host.store, sid, steeredNow);
          return kernelTurnSignal('continue');
        }
return kernelTurnSignal('return', await completeTurn(task).then((completed) =>
          finishEnded(completed, 'end')
        ));
return undefined;
}
const __gateSignal = await (await __gate17() ?? await __gate18() ?? await __gate19() ?? await __gate20());
if (__gateSignal) return __gateSignal;
return undefined;
return undefined;
}
if (recovery.action !== 'continue') {
const __gateSignal = await __gate21();
if (__gateSignal) return __gateSignal;
}
if (!assistantMessage) {
        return kernelTurnSignal('return', await finishFailed(host.store.updateSession(session.id, { status: 'failed' }), 'missing_assistant'));
      }
type ToolCallPart = Extract<MessagePart, { type: 'tool_call' }>;
toolCalls = assistantMessage.parts.filter(
        (part: MessagePart): part is ToolCallPart => part.type === 'tool_call'
      );
validToolCalls = host.filterValidToolCalls(
        toolCalls,
        allowExternalAiTools,
        session.id,
        turnTools
      );
closedByGate = { reported: false, ids: [] as string[] };
approvalResult = await host.checkToolApprovals(
        validToolCalls,
        context,
        filePolicy,
        session,
        turnTools,
        closedByGate
      );
},
async () => {
function __gate3() {
let usageTotals: any;
let budgetTokens: any;
let tick: any;
for (const r of results) {
          riskEngine!.observeTool({
            toolName: r.name,
            success: r.ok,
            errorMessage: r.ok ? undefined : r.content
          });
        }
usageTotals = host.store.getSession(sid)?.metadata?.usageTotals as
          | TokenUsage
          | undefined;
budgetTokens = envInt(process.env, 'RAW_AGENT_TOKEN_BUDGET', 0);
tick = riskEngine!.tick({
          iteration: turn,
          iterationLimit: maxTurnsPerRun,
          usedTokens: usageTotals?.totalTokens,
          budgetTokens: budgetTokens > 0 ? budgetTokens : undefined,
          sameToolStreak: progressGuard.sameToolStreak,
          sameToolThreshold: progressGuard.sameToolThreshold
        });
if (tick.shouldAdvise) {
          const draft = advisoryQueue.enqueue(formatRiskAdvisory(tick.signals), 'risk');
          void host.emitTrace(sid, {
            kind: 'risk_advisory',
            payload: { reason: tick.reason, signals: tick.signals, advisoryId: draft.id }
          });
        }
return undefined;
}
async function __gate7() {
let live: any;
let adapter: any;
let ar: any;
let guarded: any;
let graceOut: any;
function __gate4() {
ar = progressDecision;
live = host.store.getSession(session.id) ?? session;
adapter = adapterOf(live);
guarded = applyRepeatGuard({
          store: host.store,
          identity: modelIdentity({
            modelName: resolvedGuardModelName(adapter, host.loopConfig),
            adapterName: adapter.name,
            metadata: live.metadata,
          }),
          decision: ar,
          overrideMode: repeatGuardMode(host.loopConfig),
        });
graceOut = advisoryGrace ? advisoryGrace.apply(guarded) : guarded.abort
          ? { action: 'abort' as const, reason: guarded.reason }
          : { action: 'continue' as const };
return undefined;
}
async function __gate5() {
if (graceOut.action === 'advise') {
          const strike = noteCriticalHit(recoveryState);
          if (strike.action === 'abort') {
            host.store.appendMessage(session.id, 'system', [
              textPart(`[recovery] Stopped: ${graceOut.reason} (critical strike)`)
            ]);
            if (tryAutoFork('deadloop-exhausted')) return kernelTurnSignal('continue');
            return kernelTurnSignal('return', await finishFailed(
              host.store.updateSession(session.id, { status: 'idle' }),
              loopGuardStopReason(graceOut.reason)
            ));
          }
          host.store.appendMessage(session.id, 'system', [textPart(graceOut.advisory)]);
          void host.emitTrace(sid, {
            kind: 'recovery_advisory',
            payload: { reason: graceOut.reason, trigger: 'tools' }
          });
          return kernelTurnSignal('continue');
        }
return undefined;
}
async function __gate6() {
if (graceOut.action === 'abort') {
          const fresh = host.store.getSession(session.id) as SessionRecord;
          await host.injectEvolvingCoachBeforeRecovery(fresh, agent, 'tools', graceOut.reason);
          host.store.appendMessage(session.id, 'system', [textPart(`[recovery] Stopped: ${graceOut.reason}`)]);
          void host.emitTrace(sid, {
            kind: 'recovery_abort',
            payload: { reason: graceOut.reason, trigger: 'tools' }
          });
          reviewTurn({
            sessionId: session.id,
            agentId: agent.id,
            outcome: 'failure',
            signals: { trigger: 'tools', reason: graceOut.reason }
          });
          if (tryAutoFork('deadloop-exhausted')) return kernelTurnSignal('continue');
          return kernelTurnSignal('return', await finishFailed(
            host.store.updateSession(session.id, { status: 'idle' }),
            loopGuardStopReason(graceOut.reason)
          ));
        }
return undefined;
}
const __gateSignal = await (__gate4() ?? await __gate5() ?? await __gate6());
if (__gateSignal) return __gateSignal;
return undefined;
return undefined;
}
async function __gate8() {
if (approvalResult === 'waiting') {
        if (validToolCalls.some((c: ToolCallPart) => c.name === 'ask_user')) {
          markGoalWaitingUser(goalStore, sid);
        }
        const approvalIds = host.store
          .listApprovals({ status: 'pending' })
          .filter((a) => a.sessionId === sid)
          .map((a) => a.id);
        const interrupt = createWaitingApprovalInterrupt({
          toolCallIds: validToolCalls.map((c: ToolCallPart) => c.toolCallId),
          approvalIds,
          writerRunId
        });
        const current = host.store.getSession(sid) as SessionRecord;
        const outcome = runOutcomeFromEnd({
          reason: 'waiting_approval',
          sessionStatus: 'waiting_approval'
        });
        const updated = host.store.updateSession(sid, {
          status: 'waiting_approval',
          metadata: mergeInterruptMetadata(
            mergeOutcomeMetadata(current.metadata ?? {}, outcome),
            interrupt
          )
        });
        await emitStep({ type: 'waiting_approval', approvalIds, interrupt });
        return kernelTurnSignal('return', updated);
      }
if (approvalResult === 'skip') {
        return kernelTurnSignal('continue');
      }
drainPolicy = resolveSteerDrainPolicy({
        option: options?.steerDrainPolicy,
        sessionMetadata: host.store.getSession(sid)?.metadata,
        store: host.store
      });
drain = drainSteerAtToolLaunch({
        store: host.store,
        sessionId: sid,
        toolCallIds: validToolCalls.map((c: ToolCallPart) => c.toolCallId),
        policy: drainPolicy
      });
return undefined;
}
async function __gate9() {
if (drain.drained) {
        await emitStep({
          type: 'tools_done',
          results: drain.skippedIds.map((id: string) => ({
            ok: false,
            content: TOOL_WAVE_SKIPPED_STEER_CONTENT,
            name: validToolCalls.find((c: ToolCallPart) => c.toolCallId === id)?.name
          }))
        });
        return kernelTurnSignal('continue');
      }
executable = selectExecutableToolCalls(validToolCalls, closedByGate, () =>
        unmatchedToolCallsFromFold(
          host.store.foldMessages(sid),
          validToolCalls.map((call: ToolCallPart) => call.toolCallId)
        )
      );
if (executable.length === 0) {
        return kernelTurnSignal('continue');
      }
results = await host.executeToolCalls(
        executable,
        context,
        allowExternalAiTools,
        sid,
        turnTools
      );
host.processToolResults(results, executable, session, task, sid, options?.onModelStreamChunk);
recordDynToolUses(host, sid, turn, results, dynHydrated.names);
await emitStep({
        type: 'tools_done',
        results: results.map((r: { ok: boolean; content: string; name: string }) => ({ ok: r.ok, content: r.content, name: r.name }))
      });
saveClosedStep(turn, 'step-end');
progressDecision = progressGuard.afterToolRound(
        executable,
        results
      );
if (riskEngine) {
const __gateSignal = __gate3();
if (__gateSignal) return __gateSignal;
}
return stopUnassignedGoalCheckpoint();
}
async function stopUnassignedGoalCheckpoint() {
const reason = goalCheckpointTerminalReason(results);
if (!reason) return undefined;
return kernelTurnSignal('return', await finishEnded(host.store.updateSession(session.id, { status: 'idle' }), reason));
}
async function __gate10() {
if (loopGuard) {
const __gateSignal = await __gate7();
if (__gateSignal) return __gateSignal;
}
return undefined;
}
const __gateSignal = await (await __gate8() ?? await __gate9() ?? await __gate10());
if (__gateSignal) return __gateSignal;
return undefined;
}
];
for (const kernelStep of kernelSteps) {
const kernelFlow = await kernelStep();
if (kernelTurnStop(kernelFlow)) return kernelFlow;
}
return undefined;
})();
const kernelStop = kernelTurnStop(kernelTurnFlow);
if (kernelStop === 'continue') continue;
if (kernelStop === 'break') break;
if (kernelStop === 'return') return (kernelTurnFlow as KernelTurnFlow).value as SessionRecord;
}
return undefined;
})();
if (kernelFinished !== undefined) return kernelFinished as SessionRecord;
}

    reviewTurn({
      sessionId: session.id,
      agentId: agent.id,
      outcome: 'partial',
      signals: { reason: 'max_turns_exhausted', maxTurns: maxTurnsPerRun }
    });
    return await finishEnded(host.store.updateSession(session.id, { status: 'idle' }), 'max_turns');
  } catch (err) {
    if (host.store.isWriterCurrent && !host.store.isWriterCurrent(sid, writerRunId)) {
      host.emitTrace(sid, { kind: 'stale_writer_rejected', payload: { writerRunId } });
      return host.store.getSession(sid) ?? session;
    }
    const aborted = signal.aborted || (err instanceof Error && /session aborted/i.test(err.message));
    const reason = aborted ? 'abort' : err instanceof Error ? err.message : String(err);
    const turn = captureTurn(aborted ? 'abort' : 'model_error');
    const rewind = rewindTail(reason);
    const current = host.store.getSession(sid);
    if (current) {
      const saved = persistOutcome(
        host.store.updateSession(sid, { status: 'failed' }),
        aborted ? 'abort' : 'model_error',
        rewind
      );
      scheduleKernelTerminalMemory(
        kernelCompleteHost(host),
        saved.record,
        agent.id,
        turn
      );
    }
    throw err;
  } finally {

    // Both per-session maps must outlive a single run (turn shape seeds the next
    // run's budget, cumulative tokens span turns), so they are pruned by size
    // rather than cleared here — a long-lived daemon would otherwise leak a
    // slot per session forever.
    capSessionMap(host.turnShapeBySession);
    capSessionMap(host.cumulativeInputTokensBySession);
  }
}
