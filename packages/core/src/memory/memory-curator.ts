/**
 * MemoryCurator — consume task-end observations, gate, then accept/merge/drop.
 * Modes: inline (async, fail-soft) | observe_only | off.
 */

import { createLogger } from '../logger.js';
import { MemorySuppressedError } from './deletion-suppression.js';
import { stripTemporarySentences } from './memory-dialogue-extract.js';
import { evaluateMemoryWrite, isTrivialChitchat, meetsTaskExperienceDepth } from './memory-gate.js';
import { resolveMemorySettings, type MemoryCuratorMode, type MemorySteeringMode } from './memory-settings.js';
import type { AgentMemoryStore } from './store.js';
import type { MemoryObservation } from './types.js';

const log = createLogger('memory-curator');

export type TurnMemoryOutcome = NonNullable<MemoryObservation['outcome']> | 'aborted';
type TaskEndObservation = Omit<MemoryObservation, 'outcome'> & { outcome?: TurnMemoryOutcome };

export interface TaskEndObservationInput {
  sessionId: string;
  taskContent: string;
  outcome: TurnMemoryOutcome;
  toolsUsed?: string[];
  userId?: string;
  agentId?: string;
  tenantId?: string;
  rawSummary?: string;
}

export interface TaskEndObservationResult {
  obs: TaskEndObservation | null;
  tailPromise: Promise<void> | null;
}

export function publishTaskEndObservation(
  store: AgentMemoryStore,
  input: TaskEndObservationInput,
  opts?: {
    settingsStore?: { getDaemonControl?(key: string): unknown };
    steeringMode?: MemorySteeringMode;
    afterAccept?: (obs: MemoryObservation) => void | Promise<void>;
    /** Bot namespace for accepted episodic memory. Omit for shared user.memory. */
    memoryAgentId?: string;
  }
): TaskEndObservationResult {
  const settings = resolveMemorySettings(opts?.settingsStore);
  const mode: MemoryCuratorMode = settings.curatorMode;
  if (mode === 'off') return { obs: null, tailPromise: null };

  // The SQLite outcome column accepts aborted. Widen the legacy store type at this boundary.
  const obs = store.insertObservation({
    kind: 'task_end',
    sessionId: input.sessionId,
    userId: input.userId,
    agentId: input.agentId,
    tenantId: input.tenantId,
    taskContent: input.taskContent,
    outcome: input.outcome as MemoryObservation['outcome'],
    toolsUsed: input.toolsUsed ?? [],
    rawSummary: input.rawSummary,
    gate: input.outcome === 'aborted' ? 'skipped' : 'pending',
    gateReason: input.outcome === 'aborted' ? 'aborted' : undefined
  });

  if (input.outcome === 'aborted') return { obs, tailPromise: null };
  if (mode === 'observe_only') {
    store.updateObservation(obs.id, { gate: 'skipped', gateReason: 'observe_only' });
    return { obs: { ...obs, gate: 'skipped', gateReason: 'observe_only' }, tailPromise: null };
  }

  const tailPromise = curateTaskEnd(store, obs, {
    minTaskTools: settings.minTaskTools,
    steeringMode: opts?.steeringMode ?? settings.steeringMode,
    afterAccept: opts?.afterAccept,
    memoryAgentId: opts?.memoryAgentId
  }).then(
    () => undefined,
    (e) => {
      log.warn(`curateTaskEnd failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  );
  return { obs, tailPromise };
}

function prefixOutcomeMarker(content: string, outcome: 'failure' | 'partial'): string {
  const marker = `[outcome:${outcome}]`;
  if (content.includes(marker)) return content;
  return `${marker} ${content}`.trim();
}

/** Failed episodes stay visibly failed in recall. Success text is unchanged. */
function episodicOutcomeValue(content: string, outcome: MemoryObservation['outcome']): string {
  if (outcome !== 'failure' && outcome !== 'partial') return content.slice(0, 400);
  return prefixOutcomeMarker(content, outcome).slice(0, 400);
}

export async function curateTaskEnd(
  store: AgentMemoryStore,
  obs: MemoryObservation,
  opts?: {
    minTaskTools?: number;
    steeringMode?: MemorySteeringMode;
    afterAccept?: (obs: MemoryObservation) => void | Promise<void>;
    /** Bot namespace for the written episodic row. Omit for shared user.memory. */
    memoryAgentId?: string;
  }
): Promise<string> {
  const reject = (reason: string) => {
    store.updateObservation(obs.id, { gate: 'rejected', gateReason: reason });
    return '';
  };

  const rawTask = (obs.taskContent || '').trim();
  const rawSummary = (obs.rawSummary || '').trim();
  if (!rawTask && !rawSummary) return reject('empty_task');
  const durableTask = rawTask ? stripTemporarySentences(rawTask) : '';
  if (rawTask && !durableTask) return reject('gate_temporary_instruction');
  const durableSummary = rawSummary ? stripTemporarySentences(rawSummary) : '';
  if (rawSummary && !durableSummary && durableTask === rawTask) return reject('gate_temporary_instruction');
  const task = durableTask;
  const content = (durableSummary || durableTask).trim();
  if (isTrivialChitchat(task)) return reject('gate_trivial_chitchat');
  if (
    !meetsTaskExperienceDepth({
      toolsUsed: obs.toolsUsed,
      minTaskTools: opts?.minTaskTools,
      steeringMode: opts?.steeringMode,
      content
    })
  ) {
    return reject('gate_shallow_execution');
  }

  const gate = evaluateMemoryWrite({
    value: content,
    taskContent: task,
    kind: 'task',
    toolsUsed: obs.toolsUsed,
    minTaskTools: opts?.minTaskTools,
    steeringMode: opts?.steeringMode,
    outcome: obs.outcome
  });
  if (!gate.allow) return reject(gate.reason);

  const userId = (obs.userId || '').trim();
  if (!userId) return reject('missing_user');

  const agentId = opts?.memoryAgentId?.trim() || undefined;
  const value = episodicOutcomeValue(content, obs.outcome);
  try {
    store.assertNotSuppressed(
      { scope: 'user.memory', userId, tenantId: obs.tenantId, sessionId: obs.sessionId, agentId, value },
      { matchSubstrings: true }
    );
  } catch (error) {
    if (error instanceof MemorySuppressedError) return reject(error.reason);
    throw error;
  }

  const entry = store.set({
    scope: 'user.memory',
    namespace: 'episodic',
    key: `task:${obs.sessionId ?? 'na'}:${Date.now().toString(36)}`,
    value,
    userId,
    tenantId: obs.tenantId,
    sessionId: obs.sessionId,
    agentId,
    importance: obs.outcome === 'success' ? 0.6 : 0.45,
    source: 'curator',
    confidence: 'medium'
  });

  const gateStatus = 'accepted' as const;
  store.updateObservation(obs.id, {
    gate: gateStatus,
    gateReason: 'curated_inline',
    writtenMemoryId: entry.id
  });

  if (opts?.afterAccept) {
    void Promise.resolve(opts.afterAccept({ ...obs, gate: gateStatus, writtenMemoryId: entry.id })).catch((e) => {
      log.warn(`afterAccept failed: ${e instanceof Error ? e.message : String(e)}`);
    });
  }
  return entry.id;
}
