export type GoalStatus = 'queued' | 'running' | 'waiting' | 'blocked' | 'paused' | 'pending_review' | 'completed' | 'failed' | 'cancelled';
export type GoalStrategy = 'auto' | 'direct' | 'subagent' | 'bot_delegate' | 'ptc' | 'team_dag' | 'swarm' | 'browser' | 'computer' | 'deep_research';
export interface BotGoalView {
  id: string; seq?: number; title: string; status: GoalStatus; progress: string; nextStep?: string;
  blockedReason?: string; wait?: { description?: string; source: string; correlationId: string };
  strategy?: GoalStrategy; strategyReason?: string; evidence: string[]; priority: number;
  deliveryPlan?: { estimatedUsd?: number };
  budgetUsd: number; extraAttempts?: number; costUsd: number; attempts: number; draining?: boolean;
}
export interface BotGoalSettings {
  maxConcurrent: number; defaultBudgetUsd: number; maxAttempts: number;
  maxNoProgress: number; leaseMs: number; preferredStrategy: GoalStrategy;
}
export interface BotGoalsSnapshot { goals: BotGoalView[]; settings: BotGoalSettings }
/** Lab number field. Higher than this is still accepted by the API. */
export const GOAL_CONCURRENCY_FIELD_MAX = 256;
export function goalSettingFieldMax(key: keyof BotGoalSettings): number | undefined {
  return key === 'maxConcurrent' ? GOAL_CONCURRENCY_FIELD_MAX : undefined;
}
export function goalMessage(text: string, goalId: string | null): string {
  const trimmed = text.trim();
  return goalId && trimmed && !trimmed.startsWith('/') && !/^\[goal:/i.test(trimmed) ? `[goal:${goalId}] ${text}` : text;
}
const IN_PROGRESS_GOAL_STATUSES = new Set<GoalStatus>(['queued', 'running', 'waiting', 'blocked', 'paused']);

export function goalsPanelState<T extends { status: string; deliveryPlan?: unknown }>(goals: readonly T[]): { show: boolean; count: number; items: T[] } {
  const items = goals.filter(goal => IN_PROGRESS_GOAL_STATUSES.has(goal.status as GoalStatus));
  return { show: items.length >= 2 || items.some(goal => Boolean(goal.deliveryPlan)), count: items.length, items };
}

export function goalVerifyRequest(accepted: boolean, reason?: string): { action: 'verify'; accepted: boolean; reason?: string } {
  const trimmed = reason?.trim();
  return { action: 'verify', accepted, ...(trimmed ? { reason: trimmed } : {}) };
}

export function goalActions(status: GoalStatus): Array<'pause' | 'resume' | 'cancel'> {
  if (['completed', 'failed', 'cancelled', 'pending_review'].includes(status)) return [];
  return [status === 'paused' || status === 'blocked' ? 'resume' : 'pause', 'cancel'];
}

export function isLiveSessionGoal(status: string): boolean {
  return !['achieved', 'unmet_closed', 'completed', 'failed', 'cancelled', 'pending_review'].includes(status);
}

/** Stable stack alias. Missing or non-positive seq stays unlabeled instead of renumbering. */
export function stackAlias(seq: number | undefined): string | undefined {
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq <= 0) return undefined;
  return `g${seq}`;
}

export function stackOrderIds(goals: readonly { id: string }[]): string[] {
  return goals.map((goal) => goal.id);
}

export function canMoveStackItem(ids: readonly string[], id: string, direction: 'up' | 'down'): boolean {
  const index = ids.indexOf(id);
  if (index < 0) return false;
  if (direction === 'up') return index > 0;
  return index < ids.length - 1;
}

export function moveStackItem(ids: readonly string[], id: string, direction: 'up' | 'down'): string[] | undefined {
  if (!canMoveStackItem(ids, id, direction)) return undefined;
  const index = ids.indexOf(id);
  const next = direction === 'up' ? index - 1 : index + 1;
  const copy = [...ids];
  const neighbor = copy[next] ?? '';
  copy[next] = copy[index] ?? '';
  copy[index] = neighbor;
  return copy;
}

/** POST `/api/bots/:id/goals/:goalId/actions`. Index 0 is scheduled first. */
export function reorderGoalBody(ordered: readonly string[]): { action: 'reorder'; ordered: string[] } {
  return { action: 'reorder', ordered: [...ordered] };
}

export function replaceGoalBody(text: string): { action: 'replace'; text: string } | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  return { action: 'replace', text: trimmed };
}

export {
  BOT_GOALS_CHANGED_EVENT,
  botGoalsChangeTargetsSession,
  readEventSessionId,
} from './goal-message-display.ts';
