/**
 * Turn-end evolving coach + task completion, extracted from RawAgentRuntime.
 */

import {
  applyEvolvingPositiveFeedback,
  buildEvolvingCoachAdvisory,
  evolvingMasterEnabled,
  evolvingReviewerEnabled,
  scheduleBackgroundCaseReview,
  type EvolvingFeedbackContext
} from '../evolving/index.js';
import { evolvingQueryText, evolvingQueryTextFromMessages } from '../evolving/query-text.js';
import {
  appendWorkingLogEntry,
  workingLogEnabled,
  workingLogPath
} from '../session/working-log.js';
import type { SqliteStateStore } from '../storage.js';
import type { TraceEvent } from '../stores/trace.js';
import type { SessionMessage, SessionRecord, TaskRecord } from '../types.js';
import { textPart } from './session-facade.js';
import { unblockDependentTasks } from './scheduler-host.js';
import { sharedMessageVisible } from '../bots/shared-context-isolation.js';
import {
  lastAssistantTextFromMessages,
  lastUserTextFromMessages,
  resolveMemoryTurnOutcome,
  scheduleMemoryTurnEnd,
  type ScheduleMemoryTurnEndParams
} from '../memory/memory-turn-end.js';

export interface TurnCompletionFields extends ScheduleMemoryTurnEndParams {
  messagesSnapshot?: SessionMessage[];
  signals?: Record<string, unknown>;
}

type TurnMessageStore = Pick<SqliteStateStore, 'foldMessages'>;
type ReadTurnMessages = () => SessionMessage[];

const activeTurnMessages = new WeakMap<AbortController, { sessionId: string; read: ReadTurnMessages }>();

/** The initial user message is appended before the kernel claims its writer. */
export function bindTurnMessages(store: TurnMessageStore, sessionId: string, controller?: AbortController): ReadTurnMessages {
  const initial = store.foldMessages(sessionId);
  const userIndex = initial.findLastIndex((message) => message.role === 'user');
  const prior = initial.slice(0, userIndex < 0 ? initial.length : userIndex);
  const priorSeq = prior.at(-1)?.seq;
  const priorIds = new Set(prior.map((message) => message.id));
  const read = () => store.foldMessages(sessionId).filter((message) =>
    priorSeq === undefined || message.seq === undefined ? !priorIds.has(message.id) : message.seq > priorSeq
  );
  if (controller) activeTurnMessages.set(controller, { sessionId, read });
  return read;
}

export function cancelledTurnMessages(store: TurnMessageStore, sessionId: string, controller?: AbortController): SessionMessage[] {
  const turn = controller && activeTurnMessages.get(controller);
  return turn?.sessionId === sessionId ? turn.read() : bindTurnMessages(store, sessionId)();
}

export function memoryFieldsForKernelReason(reason: string): TurnCompletionFields {
  if (reason === 'end') return { outcome: 'success', stopReason: 'end', endedWithAnswer: true };
  if (reason === 'max_turns') return { stopReason: 'max_turns', endedWithAnswer: false };
  if (reason === 'abort') return { outcome: 'aborted', stopReason: 'aborted' };
  return { outcome: 'failure', stopReason: reason };
}

export interface KernelTurnOutcome {
  outcome: 'success' | 'failure' | 'partial';
  signals?: Record<string, unknown>;
  turnRunId?: string;
  messagesSnapshot?: SessionMessage[];
  /** A terminal memory notification for a stop that does not need a separate case review. */
  memoryOnly?: boolean;
}

export function memoryFieldsFromSessionOutcome(input: KernelTurnOutcome): TurnCompletionFields {
  const signals = input.signals ?? {};
  const trigger = typeof signals.trigger === 'string' ? signals.trigger : undefined;
  const reason = typeof signals.reason === 'string' ? signals.reason : undefined;
  const stopReason = reason === 'max_turns_exhausted' ? 'max_turns' : reason ?? trigger;
  const endedWithAnswer = typeof signals.answered === 'boolean' ? signals.answered : undefined;
  const goalMet = typeof signals.goalMet === 'boolean' ? signals.goalMet : undefined;
  const outcome = resolveMemoryTurnOutcome({ outcome: input.outcome, stopReason, endedWithAnswer, goalMet });
  return { outcome, stopReason, endedWithAnswer, goalMet, signals, turnRunId: input.turnRunId, messagesSnapshot: input.messagesSnapshot };
}

type TurnMemoryHost = {
  store: SqliteStateStore;
  stateDir?: string;
  completeText?: (session: SessionRecord, input: { system: string; user: string }) => Promise<string> | undefined;
};

export interface SessionCompleteHost extends TurnMemoryHost {
  stateDir: string;
  emitTrace(sessionId: string, event: Omit<TraceEvent, 'ts' | 'sessionId'>): void;
  mergeSessionMetadata(sessionId: string, patch: Record<string, unknown>): SessionRecord;
}

function visibleTurnMessages(host: TurnMemoryHost, sessionId: string, messages: SessionMessage[]): SessionMessage[] {
  return messages.filter((message) => sharedMessageVisible(host.store, sessionId, message));
}

function earlierDreamMessages(store: TurnMessageStore, sessionId: string, first: SessionMessage | undefined): SessionMessage[] {
  if (!first) return [];
  const folded = store.foldMessages(sessionId);
  const startSeq = first.seq;
  if (startSeq !== undefined) return folded.filter((message) => message.seq !== undefined && message.seq < startSeq);
  const start = folded.findIndex((message) => message.id === first.id);
  return start < 0 ? [] : folded.slice(0, start);
}

function writeTurnMemory(
  host: TurnMemoryHost,
  session: SessionRecord,
  agentId: string,
  fields: TurnCompletionFields,
  messages: SessionMessage[]
): void {
  scheduleMemoryTurnEnd({
    ...fields,
    store: host.store.agentMemory(),
    settingsStore: host.store,
    session,
    messages,
    readEarlierDreamMessages: () => earlierDreamMessages(host.store, session.id, fields.messagesSnapshot?.[0] ?? messages[0]),
    agentId,
    botLookup: host.store,
    assistantText: lastAssistantTextFromMessages(messages),
    stateDir: host.stateDir,
    completeText: host.completeText?.bind(host, session)
  });
}

function feedbackContext(session: SessionRecord, fields: TurnCompletionFields, messages: SessionMessage[]): EvolvingFeedbackContext {
  const trigger = fields.signals?.trigger ?? session.metadata.evolvingPendingTrigger;
  return {
    outcome: resolveMemoryTurnOutcome(fields),
    userText: lastUserTextFromMessages(messages),
    turnContext: evolvingQueryTextFromMessages(messages),
    trigger: typeof trigger === 'string' ? trigger : undefined
  };
}

function applyTurnFeedback(
  host: TurnMemoryHost,
  session: SessionRecord,
  fields: TurnCompletionFields,
  messages: SessionMessage[]
): void {
  if (evolvingMasterEnabled(process.env)) {
    applyEvolvingPositiveFeedback(process.env, host.store, session.id, undefined, feedbackContext(session, fields, messages));
  }
}

/** Called with the terminal writer's snapshot, including when cancelling from the control plane. */
export function scheduleKernelTerminalMemory(
  host: TurnMemoryHost,
  session: SessionRecord,
  agentId: string,
  fields: TurnCompletionFields
): void {
  try {
    const messages = visibleTurnMessages(host, session.id, fields.messagesSnapshot ?? []);
    writeTurnMemory(host, session, agentId, fields, messages);
    applyTurnFeedback(host, session, fields, messages);
  } catch {
    /* Preserve the terminal outcome even if optional learning fails. */
  }
}

export async function handleTurnCompletion(
  host: SessionCompleteHost,
  session: SessionRecord,
  agent: { id: string },
  task?: TaskRecord,
  fields?: TurnCompletionFields
): Promise<SessionRecord> {
  host.store.assertCurrentWriter(session.id);
  const turn = fields ?? memoryFieldsForKernelReason('end');
  const turnRunId = turn.turnRunId ?? session.activeWriterRunId;
  const messagesSnapshot = turn.messagesSnapshot ?? bindTurnMessages(host.store, session.id)();
  const messages = visibleTurnMessages(host, session.id, messagesSnapshot);
  const latestText = lastAssistantTextFromMessages(messages);
  const outcome = resolveMemoryTurnOutcome(turn);
  const nextStatus = session.mode === 'task' ? 'completed' : 'idle';
  const updated = host.store.transaction(() => {
    const live = host.store.getSession(session.id) ?? session;
    applyTurnFeedback(host, live, turn, messages);
    return host.store.updateSession(session.id, { status: nextStatus });
  });
  if (workingLogEnabled(process.env) && latestText) {
    appendWorkingLogEntry(workingLogPath(host.stateDir, session.id), {
      kind: 'step_outcome',
      content: latestText.slice(0, 2_000)
    });
  }
  if (evolvingReviewerEnabled(process.env) && outcome !== 'aborted') {
    scheduleBackgroundCaseReview(host.store, process.env, {
      stateDir: host.stateDir,
      sessionId: session.id,
      agentId: agent.id,
      outcome,
      signals: turn.signals,
      turnRunId,
      messagesSnapshot: messages
    });
  }
  writeTurnMemory(host, updated, agent.id, { ...turn, turnRunId, messagesSnapshot }, messages);
  if (task && updated.status === 'completed') {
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
    host.mergeSessionMetadata(session.id, { evolvingPendingCaseIds: advisory.caseIds, evolvingPendingTrigger: trigger });
  }
  void host.emitTrace(session.id, {
    kind: 'evolving_coach',
    payload: { caseIds: advisory.caseIds, trigger }
  });
}
