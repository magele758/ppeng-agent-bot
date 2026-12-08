/**
 * Turn-end evolving coach + task completion, extracted from RawAgentRuntime.
 */

import { randomUUID } from 'node:crypto';
import {
  applyEvolvingPositiveFeedback,
  backgroundCaseReviewAlreadyScheduled,
  buildEvolvingCoachAdvisory,
  caseReviewTurnKey,
  evolvingMasterEnabled,
  evolvingReviewerEnabled,
  scheduleBackgroundCaseReview,
  type EvolvingFeedbackContext
} from '../evolving/index.js';
import { evolvingQueryText } from '../evolving/query-text.js';
import {
  appendWorkingLogEntry,
  workingLogEnabled,
  workingLogPath
} from '../session/working-log.js';
import type { SqliteStateStore } from '../storage.js';
import type { TraceEvent } from '../stores/trace.js';
import type { SessionMessage, SessionRecord, TaskRecord } from '../types.js';
import { getLatestAssistantText, textPart } from './session-facade.js';
import { unblockDependentTasks } from './scheduler-host.js';
import { sharedMessageVisible } from '../bots/shared-context-isolation.js';
import {
  lastAssistantTextFromMessages,
  scheduleMemoryTurnEnd,
  type ScheduleMemoryTurnEndParams
} from '../memory/memory-turn-end.js';

export interface TurnCompletionFields extends ScheduleMemoryTurnEndParams {}

interface OpenTurn extends TurnCompletionFields {
  turnRunId: string;
  closed: boolean;
  memoryScheduled: boolean;
}

const openTurns = new Map<string, OpenTurn>();
const MAX_OPEN_TURNS = 1024;

function rememberOpenTurn(sessionId: string, turn: OpenTurn): void {
  if (openTurns.has(sessionId)) openTurns.delete(sessionId);
  openTurns.set(sessionId, turn);
  while (openTurns.size > MAX_OPEN_TURNS) {
    const oldest = openTurns.keys().next().value;
    if (typeof oldest !== 'string') break;
    openTurns.delete(oldest);
  }
}

function assignDefined(target: OpenTurn, patch: TurnCompletionFields | undefined): void {
  if (!patch) return;
  if (patch.outcome !== undefined) target.outcome = patch.outcome;
  if (patch.stopReason !== undefined) target.stopReason = patch.stopReason;
  if (patch.endedWithAnswer !== undefined) target.endedWithAnswer = patch.endedWithAnswer;
  if (patch.goalMet !== undefined) target.goalMet = patch.goalMet;
  if (patch.turnRunId !== undefined) target.turnRunId = patch.turnRunId;
}

/** One id for onSessionOutcome and handleTurnCompletion. A closed run starts the next id. */
export function beginImmutableTurnRun(sessionId: string, patch?: TurnCompletionFields): string {
  const current = openTurns.get(sessionId);
  if (current && !current.closed) {
    assignDefined(current, patch);
    return current.turnRunId;
  }
  const turnRunId = patch?.turnRunId?.trim() || randomUUID();
  rememberOpenTurn(sessionId, {
    turnRunId,
    closed: false,
    memoryScheduled: false,
    outcome: patch?.outcome,
    stopReason: patch?.stopReason,
    endedWithAnswer: patch?.endedWithAnswer,
    goalMet: patch?.goalMet
  });
  return turnRunId;
}

export function memoryFieldsForKernelReason(reason: string): TurnCompletionFields {
  if (reason === 'end') return { outcome: 'success', stopReason: 'end', endedWithAnswer: true };
  if (reason === 'max_turns') return { stopReason: 'max_turns', endedWithAnswer: false };
  if (reason === 'abort') return { outcome: 'failure', stopReason: 'aborted' };
  return { outcome: 'failure', stopReason: reason };
}

export function memoryFieldsFromSessionOutcome(input: {
  outcome: 'success' | 'failure' | 'partial';
  signals?: Record<string, unknown>;
}): TurnCompletionFields {
  const signals = input.signals ?? {};
  const trigger = typeof signals.trigger === 'string' ? signals.trigger : '';
  const reason = typeof signals.reason === 'string' ? signals.reason : '';
  let stopReason: string | undefined;
  if (reason === 'max_turns_exhausted') stopReason = 'max_turns';
  else if (trigger === 'repetition' || reason === 'repetition') stopReason = 'repetition';
  else if (trigger === 'tools' || reason === 'tool_loop') stopReason = 'tool_loop';
  else if (trigger === 'turn_recovery' || reason === 'turn_recovery') stopReason = 'turn_recovery';
  else if (reason === 'abort' || reason === 'aborted' || trigger === 'abort') stopReason = 'aborted';
  else if (reason === 'model_error' || trigger === 'model_error') stopReason = 'model_error';
  else if (reason === 'timeout' || trigger === 'timeout') stopReason = 'timeout';
  else if (reason === 'error' || trigger === 'error') stopReason = 'error';
  else if (reason) stopReason = reason;
  else if (trigger) stopReason = trigger;
  const endedWithAnswer = signals.answered === true ? true : signals.answered === false ? false : undefined;
  const goalMet = typeof signals.goalMet === 'boolean' ? signals.goalMet : undefined;
  return { outcome: input.outcome, stopReason, endedWithAnswer, goalMet };
}

/** Failure, and partial runs that never reach handleTurnCompletion, must still record memory. */
export function sessionOutcomeSkipsCompletion(input: {
  outcome: 'success' | 'failure' | 'partial';
  signals?: Record<string, unknown>;
}): boolean {
  if (input.outcome === 'failure') return true;
  if (input.outcome === 'partial' && input.signals?.answered !== true) return true;
  return false;
}

function mergedTurnFields(sessionId: string, fields: TurnCompletionFields | undefined): TurnCompletionFields {
  const current = openTurns.get(sessionId);
  return {
    outcome: fields?.outcome ?? current?.outcome,
    stopReason: fields?.stopReason ?? current?.stopReason,
    endedWithAnswer: fields?.endedWithAnswer ?? current?.endedWithAnswer,
    goalMet: fields?.goalMet ?? current?.goalMet,
    turnRunId: fields?.turnRunId ?? current?.turnRunId
  };
}

function writeTurnMemory(
  host: SessionCompleteHost,
  session: SessionRecord,
  agentId: string,
  fields: TurnCompletionFields
): void {
  const visibleMessages = host.store
    .foldMessages(session.id)
    .filter((message) => sharedMessageVisible(host.store, session.id, message));
  scheduleMemoryTurnEnd({
    store: host.store.agentMemory(),
    settingsStore: host.store,
    session,
    messages: visibleMessages,
    agentId,
    botLookup: host.store,
    assistantText: lastAssistantTextFromMessages(visibleMessages),
    stateDir: host.stateDir,
    completeText: host.completeText?.bind(host, session),
    outcome: fields.outcome,
    stopReason: fields.stopReason,
    endedWithAnswer: fields.endedWithAnswer,
    goalMet: fields.goalMet,
    turnRunId: fields.turnRunId
  });
}

function sealTurnMemory(sessionId: string, fields: TurnCompletionFields | undefined): void {
  const current = openTurns.get(sessionId);
  if (current) {
    current.memoryScheduled = true;
    current.closed = true;
    return;
  }
  rememberOpenTurn(sessionId, {
    turnRunId: fields?.turnRunId?.trim() || `done:${sessionId}`,
    closed: true,
    memoryScheduled: true,
    outcome: fields?.outcome,
    stopReason: fields?.stopReason,
    endedWithAnswer: fields?.endedWithAnswer,
    goalMet: fields?.goalMet
  });
}

/** Records curator outcome once per turn run. A sealed run starts a new id on the next terminal event. */
export function scheduleKernelTerminalMemory(
  host: SessionCompleteHost,
  session: SessionRecord,
  agentId: string,
  fields: TurnCompletionFields
): void {
  const current = openTurns.get(session.id);
  if (current && !current.closed && current.memoryScheduled) {
    current.closed = true;
    return;
  }
  const turnRunId = beginImmutableTurnRun(session.id, fields);
  try {
    writeTurnMemory(host, session, agentId, { ...mergedTurnFields(session.id, fields), turnRunId });
  } catch {
    /* fail-soft */
  }
  sealTurnMemory(session.id, { ...fields, turnRunId });
}

/** True when this trace is the turn_end echo of a run whose memory row is already written. */
export function turnMemoryAlreadyScheduled(sessionId: string): boolean {
  return openTurns.get(sessionId)?.memoryScheduled === true;
}

export interface SessionCompleteHost {
  store: SqliteStateStore;
  stateDir: string;
  emitTrace(sessionId: string, event: Omit<TraceEvent, 'ts' | 'sessionId'>): void;
  mergeSessionMetadata(sessionId: string, patch: Record<string, unknown>): SessionRecord;
  completeText?: (session: SessionRecord, input: { system: string; user: string }) => Promise<string> | undefined;
}

function feedbackContext(host: SessionCompleteHost, sessionId: string): EvolvingFeedbackContext | undefined {
  if (!evolvingMasterEnabled(process.env)) return undefined;
  try {
    const queryText = evolvingQueryText(host.store, sessionId).trim();
    return queryText ? { queryText } : undefined;
  } catch {
    return undefined;
  }
}

function applyTurnOutcome(host: SessionCompleteHost, session: SessionRecord, nextStatus: SessionRecord['status']): SessionRecord {
  host.store.assertCurrentWriter(session.id);
  applyEvolvingPositiveFeedback(process.env, host.store, session.id, undefined, feedbackContext(host, session.id));
  return host.store.updateSession(session.id, { status: nextStatus });
}

function scheduleSuccessCaseReview(
  host: SessionCompleteHost,
  sessionId: string,
  agentId: string,
  fields?: TurnCompletionFields
): void {
  if (!evolvingReviewerEnabled(process.env)) return;
  const turnRunId = fields?.turnRunId?.trim();
  if (!turnRunId) {
    const turnKey = caseReviewTurnKey(host.store, sessionId);
    if (backgroundCaseReviewAlreadyScheduled(sessionId, turnKey)) return;
  }
  let messagesSnapshot: SessionMessage[] | undefined;
  if (turnRunId) {
    try {
      messagesSnapshot = host.store.listMessages(sessionId).slice();
    } catch {
      messagesSnapshot = [];
    }
  }
  scheduleBackgroundCaseReview(host.store, process.env, {
    stateDir: host.stateDir,
    sessionId,
    agentId,
    outcome: fields?.outcome ?? 'success',
    ...(turnRunId ? { turnRunId, messagesSnapshot } : {})
  });
}

function commitTurnOutcome(host: SessionCompleteHost, session: SessionRecord): SessionRecord {
  const nextStatus = session.mode === 'task' ? 'completed' : 'idle';
  return host.store.transaction(() => applyTurnOutcome(host, session, nextStatus));
}

export async function handleTurnCompletion(
  host: SessionCompleteHost,
  session: SessionRecord,
  agent: { id: string },
  task?: TaskRecord,
  fields?: TurnCompletionFields
): Promise<SessionRecord> {
  host.store.assertCurrentWriter(session.id);
  const updated = commitTurnOutcome(host, session);
  if (workingLogEnabled(process.env)) {
    const outcomeText = getLatestAssistantText(host.store, session.id);
    if (outcomeText?.trim()) {
      appendWorkingLogEntry(workingLogPath(host.stateDir, session.id), {
        kind: 'step_outcome',
        content: outcomeText.trim().slice(0, 2_000)
      });
    }
  }
  if (task && updated.status === 'completed') {
    const latestText = getLatestAssistantText(host.store, session.id);
    host.store.updateTask(task.id, {
      status: 'completed',
      artifacts: latestText
        ? [...task.artifacts, { kind: 'summary', label: 'assistant', value: latestText }]
        : task.artifacts
    });
    host.store.appendEvent({
      taskId: task.id,
      kind: 'task.completed',
      actor: agent.id,
      payload: { sessionId: session.id }
    });
    await unblockDependentTasks(host.store, task.id);
  }
  const noted = openTurns.get(session.id);
  const turnFields = mergedTurnFields(session.id, fields);
  scheduleSuccessCaseReview(host, session.id, agent.id, {
    outcome: turnFields.outcome ?? 'success',
    turnRunId: turnFields.turnRunId
  });
  if (!noted?.memoryScheduled) {
    try {
      writeTurnMemory(host, updated, agent.id, turnFields);
    } catch {
      /* fail-soft */
    }
  }
  sealTurnMemory(session.id, turnFields);
  return updated;
}

export async function injectEvolvingCoachBeforeRecovery(
  host: SessionCompleteHost,
  session: SessionRecord,
  agent: { id: string },
  trigger: string,
  reason: string
): Promise<void> {
  const advisory = await buildEvolvingCoachAdvisory(process.env, host.store, {
    sessionId: session.id,
    agentId: agent.id,
    metadata: session.metadata ?? {},
    trigger,
    reason,
    queryText: evolvingQueryText(host.store, session.id)
  });
  if (!advisory?.text.trim()) return;
  host.store.appendMessage(session.id, 'system', [textPart(advisory.text)]);
  if (advisory.caseIds.length) {
    host.mergeSessionMetadata(session.id, { evolvingPendingCaseIds: advisory.caseIds });
  }
  void host.emitTrace(session.id, {
    kind: 'evolving_coach',
    payload: { caseIds: advisory.caseIds, trigger }
  });
}
