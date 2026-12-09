import type { BotGoalService } from './service.js';
import type { GoalInspectView, GoalRetargetPatch, GoalRetargetResult } from './types.js';

export function inspectGoal(
  service: BotGoalService,
  botId: string,
  goalId: string
): GoalInspectView | undefined {
  const goal = service.get(botId, goalId);
  if (!goal) return undefined;
  return { goal };
}

export function retargetGoal(
  service: BotGoalService,
  botId: string,
  goalId: string,
  _patch: GoalRetargetPatch,
  _opts?: { expectedRevision?: number; sourceMessageId?: string }
): GoalRetargetResult {
  const goal = service.get(botId, goalId);
  if (!goal) throw new Error(`Goal ${goalId} not found`);
  return { goal, applied: 'rejected', revision: goal.revision, cancelSessionIds: [], reason: 'not_implemented' };
}
