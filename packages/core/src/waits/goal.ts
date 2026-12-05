import { backgroundWaitStillRunning } from './background-source.js';
import { getBotTask } from '../bots/bot-work.js';
import { principalFromSession, sameBotPrincipal } from '../bots/bot-identity.js';
import type { GoalRuntimeHost } from '../bots/goals/runtime-host.js';
import type { BotGoal, GoalExecution, GoalWait } from '../bots/goals/types.js';
import type { BotGoalService } from '../bots/goals/service.js';
import type { SessionRecord } from '../types.js';
import { DurableWaitStore } from './store.js';
import type { DurableWait } from './types.js';

const completionSources = new Set(['session', 'bot_task', 'routine_run']);

function ownedByGoal(wait: DurableWait | undefined, goal: BotGoal): wait is DurableWait {
  if (!wait || wait.owner.kind !== 'goal') return false;
  const { id, botId, scopeSessionId } = wait.owner;
  return id === goal.id && botId === goal.botId && scopeSessionId === goal.sessionId;
}

/** Resolve a session dependency for approval checks, including a host-registered wait. */
export function waitedSessionId(host: GoalRuntimeHost, goal: BotGoal): string | undefined {
  const wait = goal.wait;
  if (wait?.source === 'session') return wait.correlationId;
  if (wait?.source !== 'durable_wait') return undefined;
  const record = new DurableWaitStore(host.store).get(wait.correlationId);
  return ownedByGoal(record, goal) && record.spec.source === 'session' ? record.spec.ref : undefined;
}

function inSessionTree(host: GoalRuntimeHost, session: SessionRecord, rootId: string): boolean {
  const seen = new Set<string>();
  let current: SessionRecord | undefined = session;
  while (current && !seen.has(current.id)) {
    if (current.id === rootId) return true;
    seen.add(current.id);
    current = current.parentSessionId ? host.store.getSession(current.parentSessionId) : undefined;
  }
  return false;
}

function approvalOwnedByGoal(host: GoalRuntimeHost, parent: SessionRecord, goal: BotGoal, session: SessionRecord): boolean {
  if (goal.wait?.source === 'durable_wait') {
    return session.metadata.botId === goal.botId
      && sameBotPrincipal(principalFromSession(host.store, parent), principalFromSession(host.store, session));
  }
  return session.metadata.botGoalId === goal.id && session.metadata.botGoalScopeSessionId === parent.id;
}

export function pendingSessionApproval(
  host: GoalRuntimeHost, parent: SessionRecord, goal: BotGoal, rootId: string
): string | undefined {
  return host.store.listApprovals({ status: 'pending' }).find(approval => {
    const session = host.store.getSession(approval.sessionId);
    return session?.status === 'waiting_approval'
      && approvalOwnedByGoal(host, parent, goal, session)
      && inSessionTree(host, session, rootId);
  })?.toolName;
}

export function noteSessionApprovalWait(
  host: GoalRuntimeHost, service: BotGoalService, parent: SessionRecord, goal: BotGoal, sessionId: string
): boolean {
  const toolName = pendingSessionApproval(host, parent, goal, sessionId);
  if (!toolName) return false;
  service.noteApprovalWait(goal.botId, goal.id, `Waiting for approval of ${toolName} in this chat. The goal continues after that decision.`);
  return true;
}

function preAttemptMetadata(workerAttempt: unknown, attempt: number): boolean {
  return attempt <= 1 && workerAttempt === undefined;
}

function workerMatchesTask(session: SessionRecord, taskId: string, attempt: number, includeCoordinator: boolean): boolean {
  if (session.metadata.botWorkTaskId !== taskId) return false;
  if (!includeCoordinator && session.metadata.canonicalBotChat === true) return false;
  const workerAttempt = session.metadata.botWorkTaskAttempt;
  return workerAttempt === attempt || preAttemptMetadata(workerAttempt, attempt);
}

export function delegatedWorkers(
  host: GoalRuntimeHost, parent: SessionRecord, taskId: string, includeCoordinator = false
): SessionRecord[] {
  const principal = principalFromSession(host.store, parent);
  const task = getBotTask(host.store, principal, taskId);
  if (!task) return [];
  return host.store.listSessions().filter(session =>
    workerMatchesTask(session, taskId, task.attempt, includeCoordinator)
    && sameBotPrincipal(principalFromSession(host.store, session), principal));
}

function taskWaitEvidence(host: GoalRuntimeHost, parent: SessionRecord, taskId: string): string[] {
  const task = getBotTask(host.store, principalFromSession(host.store, parent), taskId);
  const evidence: string[] = [];
  if (task?.result) evidence.push(task.result.slice(-12000));
  if (task?.failureReason) evidence.push(task.failureReason.slice(-2000));
  return evidence;
}

function workerCost(worker: SessionRecord, accountedSessions: ReadonlySet<string>): number {
  if (worker.metadata.canonicalBotChat === true || accountedSessions.has(worker.id)) return 0;
  const cost = Number(worker.metadata.usageCostUsd ?? 0);
  return Number.isFinite(cost) ? Math.max(0, cost) : 0;
}

function workerOutput(host: GoalRuntimeHost, worker: SessionRecord): string {
  return host.store.foldMessages(worker.id).filter(message => message.role === 'assistant')
    .flatMap(message => message.parts.filter(part => part.type === 'text').map(part => part.text))
    .join('\n').slice(-8000);
}

export function waitWorkerEvidence(
  host: GoalRuntimeHost, parent: SessionRecord, wait: GoalWait, workers: SessionRecord[], executions: GoalExecution[]
): { evidence: string[]; costUsd: number } {
  const evidence = wait.source === 'bot_task' ? taskWaitEvidence(host, parent, wait.correlationId) : [];
  const accountedSessions = new Set(executions.flatMap(execution => execution.sessionId ? [execution.sessionId] : []));
  let costUsd = 0;
  for (const worker of workers) {
    const output = workerOutput(host, worker);
    if (output) evidence.push(`Session ${worker.id}: ${output}`);
    costUsd += workerCost(worker, accountedSessions);
  }
  return { evidence, costUsd };
}

function durableWaitWorkers(host: GoalRuntimeHost, parent: SessionRecord, wait: GoalWait): SessionRecord[] {
  if (wait.source === 'bot_task') return delegatedWorkers(host, parent, wait.correlationId);
  if (wait.source !== 'session') return [];
  const session = host.store.getSession(wait.correlationId);
  return session ? [session] : [];
}

function durableWaitEvidence(
  host: GoalRuntimeHost, record: DurableWait, executions: GoalExecution[]
): { evidence: string[]; costUsd: number } {
  const observation = JSON.stringify({ source: record.spec.source, ref: record.spec.ref, observation: record.observation });
  const parent = host.store.getSession(record.owner.scopeSessionId);
  if (!parent) return { evidence: [observation], costUsd: 0 };
  const wait = { source: record.spec.source, correlationId: record.spec.ref };
  const workers = durableWaitWorkers(host, parent, wait);
  const { evidence, costUsd } = waitWorkerEvidence(host, parent, wait, workers, executions);
  return { evidence: [observation, ...evidence], costUsd };
}

function wakeDurableGoal(
  host: GoalRuntimeHost, service: BotGoalService, goal: BotGoal, record: DurableWait
): void {
  const observedStatus = record.observation?.availability === 'available' ? String(record.observation.facts.status ?? '') : '';
  const executions = service.executions(goal.botId, goal.id);
  const execution = executions.find(item => item.id === record.owner.executionId);
  service.wake(goal.botId, {
    goalId: goal.id,
    executionId: record.owner.executionId,
    revision: record.owner.revision,
    fence: execution?.fence,
    completionCandidate: completionSources.has(record.spec.source) && observedStatus === 'completed',
    eventId: record.id,
    source: 'durable_wait',
    correlationId: record.id,
    summary: `Wait condition satisfied for ${record.spec.source}:${record.spec.ref}; inspect evidence before continuing`,
    ...durableWaitEvidence(host, record, executions),
  });
}

function stopWaiting(service: BotGoalService, goal: BotGoal, reason: string): void {
  service.block(goal.botId, goal.id, reason);
  service.setDraining(goal.botId, goal.id, false, reason);
}

function noteDurableApproval(
  host: GoalRuntimeHost, service: BotGoalService, goal: BotGoal, record: DurableWait
): void {
  const parent = host.store.getSession(goal.sessionId);
  if (parent && record.spec.source === 'session' && noteSessionApprovalWait(host, service, parent, goal, record.spec.ref)) return;
  if (record.reason) service.noteApprovalWait(goal.botId, goal.id, record.reason);
}

function handleObservedWait(
  host: GoalRuntimeHost, service: BotGoalService, goal: BotGoal, waits: DurableWaitStore, observed: DurableWait
): void {
  if (observed.status === 'ready') {
    waits.consume(observed.id, record => wakeDurableGoal(host, service, goal, record));
  } else if (observed.status === 'expired' || observed.status === 'cancelled') {
    stopWaiting(service, goal, observed.reason ?? 'Wait stopped');
  } else {
    noteDurableApproval(host, service, goal, observed);
  }
}

export function tickDurableGoalWait(host: GoalRuntimeHost, service: BotGoalService, goal: BotGoal): boolean {
  if (goal.wait?.source !== 'durable_wait') return false;
  const waits = new DurableWaitStore(host.store);
  const id = goal.wait.correlationId;
  const wait = waits.get(id);
  if (!ownedByGoal(wait, goal) || wait.owner.revision !== goal.revision) {
    if (ownedByGoal(wait, goal)) waits.cancel(id);
    stopWaiting(service, goal, 'Wait owner or revision is no longer valid');
    return true;
  }
  handleObservedWait(host, service, goal, waits, waits.check(id));
  return true;
}

function drainOwnedDurableWait(
  host: GoalRuntimeHost, service: BotGoalService, goal: BotGoal, wait: DurableWait
): 'handled' | GoalWait | undefined {
  const { source, ref } = wait.spec;
  if (source === 'session' || source === 'bot_task') return { source, correlationId: ref };
  if (source === 'background_job' && backgroundWaitStillRunning(host.store, wait)) {
    service.setDraining(goal.botId, goal.id, true, 'Background execution is still running or unverified; reconcile it before continuing');
    return 'handled';
  }
  return undefined;
}

export function drainDurableGoalWait(
  host: GoalRuntimeHost, service: BotGoalService, goal: BotGoal
): 'handled' | GoalWait | undefined {
  if (goal.wait?.source !== 'durable_wait') return undefined;
  const waits = new DurableWaitStore(host.store);
  const wait = waits.get(goal.wait.correlationId);
  waits.cancel(goal.wait.correlationId);
  if (ownedByGoal(wait, goal)) {
    const result = drainOwnedDurableWait(host, service, goal, wait);
    if (result) return result;
  }
  service.setDraining(goal.botId, goal.id, false, goal.status === 'blocked' ? goal.blockedReason : undefined);
  return 'handled';
}
