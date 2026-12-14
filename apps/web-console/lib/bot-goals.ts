export type GoalStatus = 'queued' | 'running' | 'waiting' | 'blocked' | 'paused' | 'pending_review' | 'completed' | 'failed' | 'cancelled';
export type GoalStrategy = 'auto' | 'direct' | 'subagent' | 'bot_delegate' | 'ptc' | 'team_dag' | 'swarm' | 'browser' | 'computer' | 'deep_research';
export interface BotGoalView {
  id: string; seq?: number; title: string; status: GoalStatus; progress: string; nextStep?: string;
  blockedReason?: string; wait?: { description?: string; source: string; correlationId: string };
  strategy?: GoalStrategy; strategyReason?: string; evidence: string[]; priority: number;
  deliveryPlan?: { estimatedUsd?: number };
  budgetUsd: number; extraAttempts?: number; costUsd: number; attempts: number; draining?: boolean;
  objective?: string; completionCriteria?: string[]; revision?: number; desiredTaskMode?: string;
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

export const LIVE_GOAL_STRATEGIES = ['subagent', 'bot_delegate', 'ptc', 'team_dag', 'swarm', 'orchestrator', 'self_heal', 'factory'] as const;
export const LIVE_TASK_MODES = ['auto', 'fast', 'planner', 'deep_research', 'browser', 'computer', 'teams', 'dynamic_workflow'] as const;

const LIVE_GOAL_STATUSES = new Set<GoalStatus>(['queued', 'running', 'waiting', 'paused', 'blocked']);

function isListedLiveGoal(goal: BotGoalView): boolean {
  return LIVE_GOAL_STATUSES.has(goal.status);
}

function liveSeqKey(goal: BotGoalView): number {
  return typeof goal.seq === 'number' ? goal.seq : Number.MAX_SAFE_INTEGER;
}

function compareLiveGoal(a: BotGoalView, b: BotGoalView): number {
  const bySeq = liveSeqKey(a) - liveSeqKey(b);
  return bySeq === 0 ? a.priority - b.priority : bySeq;
}

/** Active child goals, stable by seq then priority. */
export function liveGoalItems(goals: readonly BotGoalView[]): BotGoalView[] {
  return goals.filter(isListedLiveGoal).slice().sort(compareLiveGoal);
}

export interface LiveStripSummary {
  key: 'goals.liveStripActive' | 'goals.liveStripMixed' | 'goals.liveStripBlocked' | 'goals.liveStripOpen';
  vars: { count: number; active: number; blocked: number };
}

function isRunningStripGoal(goal: BotGoalView): boolean {
  return goal.status === 'running' || goal.status === 'queued' || goal.status === 'waiting';
}

function isBlockedStripGoal(goal: BotGoalView): boolean {
  return goal.status === 'blocked';
}

function liveStripSummaryKey(active: number, blocked: number): LiveStripSummary['key'] {
  if (active > 0) return blocked > 0 ? 'goals.liveStripMixed' : 'goals.liveStripActive';
  return blocked > 0 ? 'goals.liveStripBlocked' : 'goals.liveStripOpen';
}

/** Honest summary counts for the debug live-goal strip (never mislabels blocked goals as running). */
export function liveGoalStripSummary(goals: readonly BotGoalView[]): LiveStripSummary {
  const active = goals.filter(isRunningStripGoal).length;
  const blocked = goals.filter(isBlockedStripGoal).length;
  return {
    key: liveStripSummaryKey(active, blocked),
    vars: { count: goals.length, active, blocked },
  };
}

export function cancelGoalBody(sessionId: string): { sessionId: string; action: 'cancel' } {
  return { sessionId: trimmed(sessionId), action: 'cancel' };
}

export interface RetargetGoalInput {
  sessionId: string;
  expectedRevision?: number;
  desiredTaskMode?: string;
  strategy?: string;
  criteriaText?: string;
  steer?: string;
}

export interface RetargetGoalBody {
  sessionId: string;
  action: 'retarget';
  expectedRevision?: number;
  desiredTaskMode?: string;
  strategy?: string;
  completionCriteria?: string[];
  steer?: string;
}

function trimmed(value: string | undefined): string {
  return (value ?? '').trim();
}

function presentText(value: string | undefined): string | undefined {
  const text = trimmed(value);
  return text.length > 0 ? text : undefined;
}

function completionCriteriaFromText(text: string | undefined): string[] | undefined {
  const lines = trimmed(text).split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
  return lines.length > 0 ? lines : undefined;
}

function assignText(patch: RetargetGoalBody, key: 'desiredTaskMode' | 'strategy' | 'steer', value: string | undefined): void {
  const text = presentText(value);
  if (!text) return;
  patch[key] = text;
}

function assignCriteria(patch: RetargetGoalBody, text: string | undefined): void {
  const lines = completionCriteriaFromText(text);
  if (!lines) return;
  patch.completionCriteria = lines;
}

function hasRetargetPatch(patch: RetargetGoalBody): boolean {
  return patch.desiredTaskMode != null || patch.strategy != null || patch.completionCriteria != null || patch.steer != null;
}

function withRevision(body: RetargetGoalBody, revision: number | undefined): RetargetGoalBody {
  if (revision == null) return body;
  return { ...body, expectedRevision: revision };
}

/** Blank fields are omitted. No mode, strategy, criteria, or steer means no request. */
export function retargetGoalBody(input: RetargetGoalInput): RetargetGoalBody | null {
  const patch: RetargetGoalBody = { sessionId: trimmed(input.sessionId), action: 'retarget' };
  assignText(patch, 'desiredTaskMode', input.desiredTaskMode);
  assignText(patch, 'strategy', input.strategy);
  assignCriteria(patch, input.criteriaText);
  assignText(patch, 'steer', input.steer);
  if (!hasRetargetPatch(patch)) return null;
  return withRevision(patch, input.expectedRevision);
}

/** Background child work must not put the idle main-chat face into thinking. */
export function shouldShowParentThinkingMood(hasLiveStream: boolean, _workMood: string): boolean {
  return hasLiveStream;
}

/** Keep the optimistic user bubble until history actually contains it. */
export function shouldKeepOptimisticUserOnClear(hasPendingSteer: boolean, userLanded: boolean): boolean {
  return hasPendingSteer || !userLanded;
}

export {
  BOT_GOALS_CHANGED_EVENT,
  botGoalsChangeTargetsSession,
  readEventSessionId,
} from './goal-message-display.ts';
