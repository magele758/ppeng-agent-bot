import { SourceLedger } from '../../learning/sources.js';
import { ValidationError } from '../../errors.js';
import type { SteerAck } from '../../session/steer-ack.js';
import type { EnqueueSteerOptions } from '../../session/step-inbox.js';
import type { SqliteStateStore } from '../../storage.js';
import type { SessionRecord } from '../../types.js';
import {
  classifyCommanderGoalIntents, classifyGoalMessage, fallbackIntents, splitRunningGoalClauses, stripGoalTarget,
  type CommanderGoalIntent, type GoalIntakeContext
} from './intake.js';
import { retargetGoal } from './retarget.js';
import {
  acknowledgeQueuedGoal, acknowledgeStackChange, announceClarification, announceGoalControlRefusal, announceQuery,
  applyGoalStackIntent, foregroundGoal, goalScope, stopSupersededGoalWorkers, workspaceResources, type GoalRuntimeHost
} from './runtime-host.js';
import { withSqliteBusyWait, GOAL_INTAKE_BUSY_WAIT_MS } from './store.js';
import { goalAlias, type BotGoal, type GoalRetargetResult } from './types.js';

export const GOAL_CONTROL_KEY_PREFIX = 'goal-control:';
export type RunningGoalControlOutcome = 'applied' | 'queued' | 'refused' | 'clarify' | 'status';
export interface RunningGoalControlIntentResult {
  kind: string;
  goalId?: string;
  alias?: string;
  outcome: RunningGoalControlOutcome;
  reason?: string;
}
export interface RunningGoalControlReceipt {
  receiptId: string;
  requestId?: string;
  duplicate: boolean;
  usedExplicitTarget: boolean;
  intents: RunningGoalControlIntentResult[];
  residualSteer: boolean;
}
export interface AdmitHumanSteerOptions extends EnqueueSteerOptions {
  clientRequestId?: string;
}
export type HumanSteerAdmission =
  | { route: 'steer'; ack: SteerAck }
  | { route: 'goal_control'; receipt: RunningGoalControlReceipt; residualAck?: SteerAck };

function acceptsHumanPrompt(opts?: AdmitHumanSteerOptions): boolean {
  return (!opts?.role || opts.role === 'user') && opts?.steerMode !== 'subagent';
}

export function sessionAcceptsGoalControl(session: SessionRecord | undefined, opts?: AdmitHumanSteerOptions): session is SessionRecord {
  return session?.mode === 'chat' && session.metadata.canonicalBotChat === true
    && !session.metadata.botGoalWorker && !session.metadata.botWorkTaskId && acceptsHumanPrompt(opts);
}

type ControlGoal = GoalIntakeContext & { seq?: number };
type ControlClassification = { route: 'goal_control'; usedExplicitTarget: boolean; intents: CommanderGoalIntent[]; residualSteerText?: string };
type RunningMessage = { route: 'steer'; text: string; usedExplicitTarget?: true } | ControlClassification;
const independentLead = /^(?:另外|顺便|also\b)/i;
const independentTask = /新建(?:一个|个)?(?:独立)?(?:任务|目标)|(?:独立|单独)的?(?:任务|目标|事)|另起(?:一个)?任务|\bnew (?:independent )?(?:task|goal)\b|并行(?:新)?任务/i;
const negatedNewTask = /^(?:请\s*)?(?:不要|别|无需|不必|禁止|不得)\s*(?:另起|新建|并行|单独)|^(?:please\s+)?(?:don't|do not|never)\s+(?:create|start|add|open|run)\b/i;
const simpleControl = new Set(['cancel', 'pause', 'resume', 'query', 'reprioritize']);
const separateClauseKinds = new Set([...simpleControl, 'chat']);

function independentTaskCue(text: string): boolean {
  const clean = text.trim();
  if (negatedNewTask.test(clean.replace(independentLead, '').trim())) return false;
  return independentLead.test(clean) || independentTask.test(clean);
}

function resolveGoal(goals: readonly ControlGoal[], ref: string): ControlGoal | undefined {
  return goals.find(goal => goal.id === ref || goalAlias(goal.seq) === ref.toLowerCase());
}

function uniqueResumableGoal(goals: readonly ControlGoal[]): ControlGoal | undefined {
  const resumable = goals.filter(goal => goal.status === 'paused' || goal.status === 'blocked');
  return resumable.length === 1 ? resumable[0] : undefined;
}

function goalReference(intent: CommanderGoalIntent): string | undefined {
  return 'goalId' in intent ? intent.goalId : undefined;
}

function soleMention(text: string, goals: readonly ControlGoal[]): ControlGoal | undefined {
  const refs = text.match(/(?<![a-z0-9_])(?:g[0-9]+|goal_[a-z0-9_-]+)(?![a-z0-9_-])/gi) ?? [];
  return refs.length === 1 ? resolveGoal(goals, refs[0]!) : undefined;
}

function resolvePriorityTarget(intent: Extract<CommanderGoalIntent, { kind: 'reprioritize' }>, goals: ControlGoal[]): CommanderGoalIntent {
  const ref = intent.goalId;
  const target = ref ? resolveGoal(goals, ref) : soleMention(intent.text, goals);
  if (!target || target.id === ref) return intent;
  return { ...intent, goalId: target.id, priority: intent.priority + (target.priority ?? 0) };
}

function resolveFallbackTarget(intent: CommanderGoalIntent, goals: ControlGoal[]): CommanderGoalIntent {
  if (intent.kind === 'reprioritize') return resolvePriorityTarget(intent, goals);
  if (intent.kind !== 'amend_goal') return intent;
  if (goalReference(intent)) return intent;
  const target = soleMention(intent.text, goals);
  return target ? { ...intent, goalId: target.id } : intent;
}

function clauseHasIndependentCue(raw: string, intentText: string): boolean {
  if (independentTaskCue(intentText)) return true;
  return raw.split(/[，,；;\n]|\s+and\s+/i).some(clause => clause.includes(intentText) && independentTaskCue(clause));
}

const untargetedControls = new Set(['cancel', 'pause']);
function isControlIntent(intent: CommanderGoalIntent, raw: string): boolean {
  if (untargetedControls.has(intent.kind)) return true;
  if (intent.kind === 'new_goal') return clauseHasIndependentCue(raw, intent.text);
  return Boolean(goalReference(intent)) && intent.kind !== 'chat';
}

function commaStartsSeparateClause(before: string, after: string, goals: ControlGoal[]): boolean {
  const commander = classifyCommanderGoalIntents(before, goals);
  const prior = commander ? commander.at(-1)?.kind : classifyGoalMessage(before).kind;
  if (!prior || !simpleControl.has(prior)) return false;
  return separateClauseKinds.has(classifyGoalMessage(after).kind) || independentTaskCue(after)
    || /^(?:请\s*)?(?:重点写|重点说)|^\s*(?:please\s+)?(?:reply|respond|answer)\b/i.test(after.trim());
}

function routeClause(raw: string, goals: ControlGoal[]): { controls: CommanderGoalIntent[]; residual: string[] } {
  const { goalRef } = stripGoalTarget(raw);
  const commander = classifyCommanderGoalIntents(raw, goals);
  const intents = commander ?? fallbackIntents(raw, goals).map(intent => applyExplicitFallbackTarget(intent, goalRef));
  const resolved = intents.map(intent => resolveIntentTarget(intent, goals));
  return splitControlAndSteer(raw, resolved, !!goalRef, !!commander);
}

function applyExplicitFallbackTarget(intent: CommanderGoalIntent, ref?: string): CommanderGoalIntent {
  if (!ref || intent.kind !== 'amend_goal') return intent;
  return { ...intent, goalId: ref, text: stripGoalTarget(intent.text).rest };
}

function splitControlAndSteer(raw: string, intents: CommanderGoalIntent[], explicit: boolean, commander: boolean): { controls: CommanderGoalIntent[]; residual: string[] } {
  const controls = intents.filter(intent => takesControl(intent, raw, explicit, commander));
  if (explicit && controls.length === 0) return { controls: [{ kind: 'clarify', text: raw }], residual: [] };
  const residual = controls.length === 0 ? [raw.trim()] : intents.filter(intent => !controls.includes(intent)).map(intent => intent.text);
  return { controls, residual };
}

function resolveIntentTarget(intent: CommanderGoalIntent, goals: ControlGoal[]): CommanderGoalIntent {
  if (intent.kind === 'resume' && !intent.goalId) {
    const target = uniqueResumableGoal(goals);
    return target ? { ...intent, goalId: target.id } : intent;
  }
  return resolveFallbackTarget(intent, goals);
}

function takesControl(intent: CommanderGoalIntent, raw: string, explicit: boolean, commander: boolean): boolean {
  if (intent.kind === 'chat') return false;
  if (explicit) return true;
  if (commander && intent.kind !== 'new_goal') return true;
  return isControlIntent(intent, raw);
}

export function classifyRunningHumanMessage(text: string, goals: ControlGoal[], foregroundGoalId?: string): RunningMessage {
  if (!text.trim()) return { route: 'steer', text };
  const { goalRef, rest } = stripGoalTarget(text);
  if (isForegroundChat(goals, foregroundGoalId, goalRef, rest)) {
    return { route: 'steer', text: rest, usedExplicitTarget: true };
  }
  const clauses = splitRunningGoalClauses(text, (before, after) => commaStartsSeparateClause(before, after, goals))
    .map(raw => routeClause(raw, goals));
  const intents = clauses.flatMap(clause => clause.controls);
  if (!intents.length) return { route: 'steer', text };
  return { route: 'goal_control', usedExplicitTarget: !!goalRef, intents, residualSteerText: clauses.flatMap(clause => clause.residual).filter(Boolean).join('\n') };
}

function isForegroundChat(goals: ControlGoal[], foregroundId: string | undefined, ref: string | undefined, text: string): boolean {
  return !!foregroundId && !!ref && resolveGoal(goals, ref)?.id === foregroundId && classifyGoalMessage(text).kind === 'chat';
}

type GoalScope = NonNullable<ReturnType<typeof goalScope>>;
type ReceiptLedger = Array<[string, RunningGoalControlReceipt]>;
type ControlInput = ControlClassification & { text: string; options?: AdmitHumanSteerOptions };
interface RunningControlHost extends GoalRuntimeHost {
  publishSessionView(id: string): void;
  scheduleHumanContinuations(): void;
  scheduleGoalTick(): void;
}

const ledgerKey = (sessionId: string) => `bot.goal-control:${sessionId}`;
const ledgerLimit = 200;

function readLedger(store: SqliteStateStore, sessionId: string): ReceiptLedger {
  return store.getDaemonControl<ReceiptLedger>(ledgerKey(sessionId)) ?? [];
}

function duplicateReceipt(ledger: ReceiptLedger, requestId?: string): RunningGoalControlReceipt | undefined {
  if (!requestId) return undefined;
  const saved = ledger.find(([id]) => id === requestId)?.[1];
  return saved && { ...saved, duplicate: true };
}

/** A successful retry still returns its control receipt if goal state now classifies the words differently. */
export function readRunningGoalControlReceipt(store: SqliteStateStore, sessionId: string, requestId?: string): RunningGoalControlReceipt | undefined {
  return requestId ? duplicateReceipt(readLedger(store, sessionId), requestId) : undefined;
}

function restoreForegroundTaskContext(store: SqliteStateStore, before: SessionRecord): void {
  const after = store.getSession(before.id);
  if (!after || JSON.stringify(before.metadata.taskContext) === JSON.stringify(after.metadata.taskContext)) return;
  // Normal user appends can update task facts. A control receipt is transcript-only.
  store.updateSession(before.id, { metadata: before.metadata, todo: before.todo });
}

function appendControlReceipt(store: SqliteStateStore, session: SessionRecord, input: ControlInput): string {
  const options = input.options;
  const requestId = options?.clientRequestId;
  const message = store.appendMessage(session.id, 'user', [{ type: 'text', text: input.text }, ...(options?.contextParts ?? [])], {
    key: GOAL_CONTROL_KEY_PREFIX + (requestId ?? ''), replyTo: options?.replyTo
  });
  // The surface append assigns the message ID. Finish the fallback key in this transaction.
  if (!requestId) store.db.prepare('UPDATE session_messages SET key = ? WHERE session_id = ? AND id = ?')
    .run(GOAL_CONTROL_KEY_PREFIX + message.id, session.id, message.id);
  restoreForegroundTaskContext(store, session);
  new SourceLedger(store).record(session.id, { kind: 'user', ref: message.id, messageId: message.id, label: 'direct user input' });
  return message.id;
}

interface IntentContext {
  host: RunningControlHost;
  session: SessionRecord;
  scope: GoalScope;
  workersToCancel: Set<string>;
}

function intentOutcome(intent: CommanderGoalIntent, outcome: RunningGoalControlOutcome, goal?: BotGoal): RunningGoalControlIntentResult {
  const goalId = goal?.id ?? goalReference(intent);
  const alias = goalAlias(goal?.seq);
  return { kind: intent.kind, outcome, ...(goalId ? { goalId } : {}), ...(alias ? { alias } : {}) };
}

function controlBeforeStack(ctx: IntentContext, intent: CommanderGoalIntent, sourceId: string, foreground?: BotGoal): RunningGoalControlIntentResult | undefined {
  if (intent.kind === 'new_goal') return queueGoal(ctx, intent, sourceId, foreground);
  if (intent.kind === 'retarget_goal') return applyRetargetControl(ctx, intent, sourceId, foreground);
  return undefined;
}
function retargetBits(intent: RetargetIntent, goal: BotGoal): string {
  const bits = [
    goal.desiredTaskMode ? `mode=${goal.desiredTaskMode}` : '',
    intent.retarget.strategy ? `strategy=${intent.retarget.strategy}` : '',
    intent.retarget.steer ? 'steer recorded' : '',
    intent.retarget.objective ? 'objective updated' : '',
  ];
  return bits.filter(Boolean).join(' ');
}
function retargetNotice(alias: string, result: GoalRetargetResult, foreground?: BotGoal): string {
  if (!foreground || foreground.id !== result.goal.id || result.revision === foreground.revision) return '';
  return ` Goal ${alias} (your current goal) was retargeted to revision ${result.revision}. Do not continue it in this turn; acknowledge briefly.`;
}
function retargetAckText(intent: RetargetIntent, result: GoalRetargetResult, foreground?: BotGoal): string {
  const alias = goalAlias(result.goal.seq) ?? result.goal.id;
  const bits = retargetBits(intent, result.goal);
  const detail = bits ? ` ${bits}` : '';
  return `[goal coordination] Retargeted ${alias} revision ${result.revision}${detail}. Acknowledge the change promptly. The scheduler owns further execution; do not repeat this stack operation.${retargetNotice(alias, result, foreground)}`;
}
function cancelRetargetedWorkers(ctx: IntentContext, result: GoalRetargetResult, previousRevision: number | undefined): void {
  const changed = previousRevision !== undefined && result.revision !== previousRevision;
  if (changed || result.cancelSessionIds.length > 0) {
    stopSupersededGoalWorkers(ctx.host.store, ctx.scope.service, result.goal, id => ctx.workersToCancel.add(id));
  }
  for (const id of result.cancelSessionIds) if (id !== ctx.session.id) ctx.workersToCancel.add(id);
}
function deliverRetargetSteer(ctx: IntentContext, result: GoalRetargetResult, intent: RetargetIntent): void {
  const text = intent.retarget.steer?.trim();
  const child = result.childSessionId;
  if (!text || result.fence === undefined || !child) return;
  const nonce = result.goal.pendingSteer?.nonce ?? 'live';
  ctx.host.store.enqueueSteer(child, text, { role: 'system', key: `goal-steer:${result.goal.id}:${result.fence}:${nonce}` });
}
function retargetRefusal(ctx: IntentContext, intent: RetargetIntent, sourceId: string, reason: string, goal?: BotGoal): RunningGoalControlIntentResult {
  announceGoalControlRefusal(ctx.host, ctx.session.id, sourceId, new Error(reason));
  return { ...intentOutcome(intent, 'refused', goal), reason };
}
function retargetFailure(ctx: IntentContext, intent: RetargetIntent, sourceId: string, error: unknown): RunningGoalControlIntentResult {
  if (!(error instanceof Error)) throw error;
  if (error.message === 'Goal not found') {
    announceClarification(ctx.host, ctx.session.id, sourceId, { clarification: true });
    return { ...intentOutcome(intent, 'clarify'), reason: 'Ambiguous or unknown goal reference' };
  }
  if (!domainRefusal.test(error.message)) throw error;
  return retargetRefusal(ctx, intent, sourceId, error.message);
}
function commitRetarget(ctx: IntentContext, intent: RetargetIntent, sourceId: string, foreground: BotGoal | undefined, before: BotGoal): RunningGoalControlIntentResult {
  const result = retargetGoal(ctx.scope.service, ctx.scope.botId, before.id, intent.retarget, { sourceMessageId: sourceId });
  if (result.applied === 'duplicate') return intentOutcome(intent, 'applied', result.goal);
  if (result.applied === 'rejected') return retargetRefusal(ctx, intent, sourceId, result.reason ?? 'Retarget rejected', result.goal);
  cancelRetargetedWorkers(ctx, result, before.revision);
  ctx.host.store.enqueueSteer(ctx.session.id, retargetAckText(intent, result, foreground), { role: 'system', key: `goal-retarget:${sourceId}` });
  deliverRetargetSteer(ctx, result, intent);
  return intentOutcome(intent, result.applied === 'queued' ? 'queued' : 'applied', result.goal);
}
function applyRetargetControl(ctx: IntentContext, intent: RetargetIntent, sourceId: string, foreground?: BotGoal): RunningGoalControlIntentResult {
  const before = ctx.scope.service.get(ctx.scope.botId, intent.goalId);
  if (!before) {
    announceClarification(ctx.host, ctx.session.id, sourceId, { clarification: true });
    return { ...intentOutcome(intent, 'clarify'), reason: 'Ambiguous or unknown goal reference' };
  }
  try {
    return commitRetarget(ctx, intent, sourceId, foreground, before);
  } catch (error) {
    return retargetFailure(ctx, intent, sourceId, error);
  }
}
function queueGoal(ctx: IntentContext, intent: CommanderGoalIntent, sourceId: string, foreground?: BotGoal): RunningGoalControlIntentResult {
  const { host, session, scope } = ctx;
  const goal = scope.service.create({
    botId: scope.botId, sessionId: session.id, title: intent.text.slice(0, 120), objective: intent.text,
    sourceMessageId: sourceId, resources: workspaceResources(session, intent.text), resumeRequested: true
  });
  acknowledgeQueuedGoal(host, session.id, sourceId, goal, foreground);
  return intentOutcome(intent, 'queued', goal);
}

// Domain refusals from BotGoalService leave the rest of a compound request applicable.
// Storage or runtime failures must escape so the outer transaction rolls back.
const domainRefusal = /^(?:Cannot (?:control|amend|replace|retarget) terminal goal|Completion is pending verification|Invalid desiredTaskMode|Invalid strategy|Empty retarget patch|Cannot steer goal|Invalid completionCriteria|Execution still draining|Goal is waiting for its existing execution|Only paused or blocked goals can resume|External wait requires reconciliation before resuming|Reorder requires distinct active goals|At least one goal is required|Priority must be an integer|Constraint required|Goal objective required)$/;
type RetargetIntent = Extract<CommanderGoalIntent, { kind: 'retarget_goal' }>;

function mutateStack(ctx: IntentContext, intent: CommanderGoalIntent, sourceId: string) {
  const { host, session, scope } = ctx;
  try {
    return applyGoalStackIntent(scope.service, session, scope.botId, intent, sourceId);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    if (error.message === 'Goal not found') return { clarification: true };
    if (!domainRefusal.test(error.message)) throw error;
    announceGoalControlRefusal(host, session.id, sourceId, error);
    return { refusal: error.message };
  }
}

function runControlIntent(ctx: IntentContext, intent: CommanderGoalIntent, sourceId: string): RunningGoalControlIntentResult {
  const { host, session } = ctx;
  const foreground = foregroundGoal(host.store, session);
  const early = controlBeforeStack(ctx, intent, sourceId, foreground);
  if (early) return early;
  const result = mutateStack(ctx, intent, sourceId);
  if ('refusal' in result) return refusedIntent(ctx.scope, intent, result.refusal);
  if (result.clarification) {
    announceClarification(host, session.id, sourceId, result);
    return { ...intentOutcome(intent, 'clarify'), reason: 'Ambiguous or unknown goal reference' };
  }
  if (intent.kind === 'query') {
    announceQuery(host, session, sourceId, result.goals);
    return intentOutcome(intent, 'status', goalReference(intent) ? result.goals?.[0] : undefined);
  }
  return acknowledgeApplied(ctx, intent, sourceId, result, foreground);
}

function refusedIntent(scope: GoalScope, intent: CommanderGoalIntent, reason: string | undefined): RunningGoalControlIntentResult {
  const ref = goalReference(intent);
  const goal = ref ? scope.service.get(scope.botId, ref) : undefined;
  return { ...intentOutcome(intent, 'refused', goal), reason };
}

function acknowledgeApplied(ctx: IntentContext, intent: CommanderGoalIntent, sourceId: string, result: {
  goal?: BotGoal; goals?: BotGoal[]; duplicate?: boolean;
}, foreground?: BotGoal): RunningGoalControlIntentResult {
  const { host, session, scope, workersToCancel } = ctx;
  if (result.duplicate) return intentOutcome(intent, 'applied', result.goal);
  if (result.goal && intent.kind !== 'resume') {
    stopSupersededGoalWorkers(host.store, scope.service, result.goal, id => workersToCancel.add(id));
  }
  acknowledgeStackChange(host, session.id, sourceId, intent.kind, result.goal ? [result.goal] : (result.goals ?? []), foreground);
  return intentOutcome(intent, 'applied', result.goal);
}

function commitControl(ctx: IntentContext, input: ControlInput): RunningGoalControlReceipt {
  const { host: { store }, session } = ctx;
  const requestId = input.options?.clientRequestId;
  const ledger = readLedger(store, session.id);
  const duplicate = duplicateReceipt(ledger, requestId);
  if (duplicate) return duplicate;
  const receiptId = appendControlReceipt(store, session, input);
  const sourceId = requestId ? 'ctl:' + requestId : receiptId;
  const intents = input.intents.map((intent, i) => runControlIntent(ctx, intent, i === 0 ? sourceId : `${sourceId}:${i}`));
  const receipt = { receiptId, requestId, duplicate: false, usedExplicitTarget: input.usedExplicitTarget, intents, residualSteer: !!input.residualSteerText };
  if (requestId) store.setDaemonControl(ledgerKey(session.id), [...ledger.slice(1 - ledgerLimit), [requestId, receipt]]);
  return receipt;
}

function needsGoalTick(intent: RunningGoalControlIntentResult): boolean {
  return intent.outcome === 'queued' || (intent.kind === 'resume' && intent.outcome === 'applied');
}

function transactControl(host: RunningControlHost, sessionId: string, input: ControlInput, workersToCancel: Set<string>): RunningGoalControlReceipt {
  const { store } = host;
  // The inbox supports older databases via lazy schema initialization. Keep it
  // outside the transaction so a rollback cannot invalidate its schema cache.
  store.listUnclaimedInbox(sessionId);
  return store.transaction(() => {
    const session = store.getSession(sessionId);
    if (!sessionAcceptsGoalControl(session, input.options)) throw new ValidationError('Session no longer accepts goal control');
    const scope = goalScope(store, session);
    if (!scope) throw new ValidationError('Session no longer has a goal scope');
    return commitControl({ host, session, scope, workersToCancel }, input);
  });
}

export function applyRunningGoalControl(host: RunningControlHost, session: SessionRecord, input: ControlInput): RunningGoalControlReceipt {
  const workersToCancel = new Set<string>();
  const receipt = withSqliteBusyWait(host.store.db, GOAL_INTAKE_BUSY_WAIT_MS, () => transactControl(host, session.id, input, workersToCancel));
  if (receipt.duplicate) return receipt;
  for (const id of workersToCancel) host.cancel(id);
  host.emitTrace?.(session.id, { kind: 'goal_intake', payload: { ...receipt, source: 'running_control' } });
  host.publishSessionView(session.id);
  host.scheduleHumanContinuations();
  if (receipt.intents.some(needsGoalTick)) host.scheduleGoalTick();
  return receipt;
}
