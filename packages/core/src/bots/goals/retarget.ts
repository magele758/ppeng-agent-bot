import { runProfileFromSession } from '../../runtime/run-profile.js';
import type { BotGoalService } from './service.js';
import { mutateGoalSnapshot } from './store.js';
import type { GoalExecution, GoalInspectView, GoalRetargetPatch, GoalRetargetResult, GoalStore } from './types.js';
import { goalAlias } from './types.js';

export function goalSteerKey(goalId: string, revision: number, nonce: string): string {
  return `goal-steer:${goalId}:${revision}:${nonce}`;
}

export function formatSupervisorSteer(text: string): string {
  return `[supervisor directive] ${text.trim()}`;
}

export function clearPendingGoalSteer(store: GoalStore, botId: string, goalId: string, nonce: string): boolean {
  return mutateGoalSnapshot(store, botId, state => {
    const goal = state.goals.find(item => item.id === goalId);
    if (!goal?.pendingSteer || goal.pendingSteer.nonce !== nonce) return false;
    goal.pendingSteer = undefined;
    return true;
  }, { shouldWrite: wrote => wrote });
}

type SteerEnqueueStore = GoalStore & {
  enqueueSteer(sessionId: string, text: string, opts?: { role?: 'system' | 'user'; key?: string }): unknown;
};

export function deliverLiveGoalSteer(
  store: SteerEnqueueStore,
  botId: string,
  result: GoalRetargetResult
): boolean {
  const steer = result.goal.pendingSteer;
  const child = result.childSessionId;
  if (result.applied !== 'running-fence' || result.fence === undefined || !child || !steer?.text.trim()) return false;
  store.enqueueSteer(child, formatSupervisorSteer(steer.text), {
    role: 'system',
    key: goalSteerKey(result.goal.id, result.revision, steer.nonce),
  });
  clearPendingGoalSteer(store, botId, result.goal.id, steer.nonce);
  return true;
}

function executionChildId(goalSessionId: string, execution: Pick<GoalExecution, 'runRef' | 'sessionId'>): string | undefined {
  const ref = execution.runRef?.startsWith('session:') ? execution.runRef.slice('session:'.length) : undefined;
  if (ref && ref !== goalSessionId) return ref;
  return execution.sessionId;
}

function activeExecutionSummary(service: BotGoalService, botId: string, goalId: string, activeExecutionId: string | undefined): GoalInspectView['activeExecution'] {
  if (!activeExecutionId) return undefined;
  const execution = service.executions(botId, goalId).find(item => item.id === activeExecutionId);
  if (!execution) return undefined;
  return {
    id: execution.id, fence: execution.fence, strategy: execution.strategy, sessionId: execution.sessionId,
    runRef: execution.runRef, leaseUntil: execution.leaseUntil, status: execution.status, goalRevision: execution.goalRevision,
  };
}

function childRunProfile(store: GoalStore | undefined, goalSessionId: string, execution: GoalInspectView['activeExecution']): GoalInspectView['childRunProfile'] {
  if (!store?.getSession || !execution) return undefined;
  const childId = executionChildId(goalSessionId, execution);
  if (!childId) return undefined;
  const session = store.getSession(childId);
  if (!session) return undefined;
  const profile = runProfileFromSession(session);
  return { mode: profile.mode, skillScope: profile.skillScope, orchestrationEngine: profile.orchestrationEngine };
}

export function inspectGoal(service: BotGoalService, botId: string, goalId: string, store?: GoalStore): GoalInspectView | undefined {
  const goal = service.get(botId, goalId);
  if (!goal) return undefined;
  const alias = goalAlias(goal.seq);
  const activeExecution = activeExecutionSummary(service, botId, goal.id, goal.activeExecutionId);
  const profile = childRunProfile(store, goal.sessionId, activeExecution);
  return {
    goal,
    ...(alias ? { alias } : {}),
    ...(activeExecution ? { activeExecution } : {}),
    ...(profile ? { childRunProfile: profile } : {}),
  };
}

function normalizeRetarget(result: GoalRetargetResult): GoalRetargetResult {
  return {
    goal: result.goal,
    applied: result.applied,
    revision: result.revision,
    cancelSessionIds: [...result.cancelSessionIds],
    ...(result.fence !== undefined ? { fence: result.fence } : {}),
    ...(result.childSessionId ? { childSessionId: result.childSessionId } : {}),
    ...(result.reason ? { reason: result.reason } : {}),
  };
}

export function retargetGoal(
  service: BotGoalService,
  botId: string,
  goalId: string,
  patch: GoalRetargetPatch,
  opts?: { expectedRevision?: number; sourceMessageId?: string }
): GoalRetargetResult {
  return normalizeRetarget(service.retarget(botId, goalId, patch, opts));
}
