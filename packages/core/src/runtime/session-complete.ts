/**
 * Turn-end evolving coach + task completion, extracted from RawAgentRuntime.
 */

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
import type { SessionRecord, TaskRecord } from '../types.js';
import { getLatestAssistantText, textPart } from './session-facade.js';
import { unblockDependentTasks } from './scheduler-host.js';
import { sharedMessageVisible } from '../bots/shared-context-isolation.js';
import { lastAssistantTextFromMessages, scheduleMemoryTurnEnd } from '../memory/memory-turn-end.js';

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

function scheduleSuccessCaseReview(host: SessionCompleteHost, sessionId: string, agentId: string): void {
  if (!evolvingReviewerEnabled(process.env)) return;
  const turnKey = caseReviewTurnKey(host.store, sessionId);
  if (backgroundCaseReviewAlreadyScheduled(sessionId, turnKey)) return;
  scheduleBackgroundCaseReview(host.store, process.env, {
    stateDir: host.stateDir,
    sessionId,
    agentId,
    outcome: 'success'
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
  task?: TaskRecord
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
  scheduleSuccessCaseReview(host, session.id, agent.id);
  try {
    const visibleMessages = host.store
      .foldMessages(session.id)
      .filter((message) => sharedMessageVisible(host.store, session.id, message));
    scheduleMemoryTurnEnd({
      store: host.store.agentMemory(),
      settingsStore: host.store,
      session: updated,
      messages: visibleMessages,
      agentId: agent.id,
      botLookup: host.store,
      assistantText: lastAssistantTextFromMessages(visibleMessages),
      stateDir: host.stateDir,
      completeText: host.completeText?.bind(host, updated)
    });
  } catch {
    /* fail-soft */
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
    host.mergeSessionMetadata(session.id, { evolvingPendingCaseIds: advisory.caseIds });
  }
  void host.emitTrace(session.id, {
    kind: 'evolving_coach',
    payload: { caseIds: advisory.caseIds, trigger }
  });
}
