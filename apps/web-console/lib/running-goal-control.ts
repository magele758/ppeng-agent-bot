export type GoalControlOutcome = 'applied' | 'queued' | 'refused' | 'clarify' | 'status';

export interface GoalControlIntentView {
  kind: string;
  goalId?: string;
  alias?: string;
  outcome: GoalControlOutcome;
  reason?: string;
}

export interface GoalControlReceiptView {
  receiptId: string;
  requestId?: string;
  duplicate: boolean;
  usedExplicitTarget: boolean;
  intents: GoalControlIntentView[];
  residualSteer: boolean;
}

export interface SteerReceiptPayload {
  status?: string;
  reason?: string;
  route?: string;
  goalControl?: GoalControlReceiptView;
  item?: { id: string; text?: string };
}

export type GoalControlStatusKey =
  | 'play.status.goalControlApplied'
  | 'play.status.goalControlQueued'
  | 'play.status.goalControlClarify'
  | 'play.status.goalControlRefused'
  | 'play.status.goalControlStatus';

type SteerStatusKey =
  | GoalControlStatusKey
  | 'play.status.steered'
  | 'play.status.queuedSubagent'
  | 'play.status.queuedEnd'
  | 'play.status.queuedNext';

const GOAL_CONTROL_STATUS_KEYS: Record<GoalControlOutcome, GoalControlStatusKey> = {
  applied: 'play.status.goalControlApplied',
  queued: 'play.status.goalControlQueued',
  clarify: 'play.status.goalControlClarify',
  refused: 'play.status.goalControlRefused',
  status: 'play.status.goalControlStatus',
};

/** Blockers outrank a successful sibling so one status line does not hide them. */
const OUTCOME_RANK: readonly GoalControlOutcome[] = ['clarify', 'refused', 'queued', 'applied', 'status'];

export function newClientRequestId(): string {
  const generated = globalThis.crypto?.randomUUID?.();
  if (generated) return generated;
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function goalControlReceipt(data: SteerReceiptPayload | null | undefined): GoalControlReceiptView | undefined {
  if (data?.route !== 'goal_control') return undefined;
  return data.goalControl;
}

export function goalControlStatusKey(receipt: GoalControlReceiptView): GoalControlStatusKey {
  const seen = new Set(receipt.intents.map((intent) => intent.outcome));
  const winner = OUTCOME_RANK.find((outcome) => seen.has(outcome)) ?? 'status';
  return GOAL_CONTROL_STATUS_KEYS[winner];
}

export function steerSuccessStatus(
  t: (key: SteerStatusKey) => string,
  data: SteerReceiptPayload,
  ctx: { immediate: boolean; execMode: string; interruptPolicy: string },
): string {
  const receipt = goalControlReceipt(data);
  return receipt ? t(goalControlStatusKey(receipt)) : plainSteerStatus(t, data, ctx);
}

function plainSteerStatus(
  t: (key: SteerStatusKey) => string,
  data: SteerReceiptPayload,
  ctx: { immediate: boolean; execMode: string; interruptPolicy: string },
): string {
  if (ctx.immediate) return t('play.status.steered');
  if (ctx.execMode === 'subagent') return t('play.status.queuedSubagent');
  if (data.status !== 'queued') return t('play.status.steered');
  return ctx.interruptPolicy === 'queue' ? t('play.status.queuedEnd') : t('play.status.queuedNext');
}

export function selectionAfterSend(data: SteerReceiptPayload | null | undefined, current: string | null): string | null {
  if (goalControlReceipt(data)?.usedExplicitTarget === true) return null;
  return current;
}

/** Mid-run goal control refreshes the goals panel. A pure control leaves no foreground ghost bubble. */
export function goalControlUiEffect(data: SteerReceiptPayload | null | undefined): {
  refreshGoals: boolean;
  clearOptimistic: boolean;
} {
  if (data?.route !== 'goal_control') return { refreshGoals: false, clearOptimistic: false };
  return { refreshGoals: true, clearOptimistic: data.goalControl?.residualSteer !== true };
}

/**
 * An idle Bot send that used 「下一条消息关联的目标」 consumes that pick once.
 * A send that throws before acceptance keeps the selection.
 */
export function nextStickyGoalId(input: {
  surface: string;
  selectedGoalId: string | null;
  accepted: boolean;
}): string | null {
  if (input.surface === 'bot' && Boolean(input.selectedGoalId) && input.accepted) return null;
  return input.selectedGoalId;
}
