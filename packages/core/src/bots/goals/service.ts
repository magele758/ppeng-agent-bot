import { randomUUID } from 'node:crypto';
import type { BotGoal, GoalExecution, GoalIntent, GoalReport, GoalRetargetPatch, GoalRetargetResult, GoalSettings, GoalSnapshot, GoalStore, GoalWait, GoalWakeEvent } from './types.js';
import { goalAlias, parseGoalAliasSeq } from './types.js';
import { mutateGoalSnapshot, readGoalSnapshot } from './store.js';
import { readGoalSettings, writeGoalSettings } from './settings.js';
import { parseTaskMode } from '../../runtime/run-profile.js';
import type { TaskMode } from '../../runtime/run-profile.js';
const terminal = new Set(['completed', 'cancelled', 'failed']);
const CORE_STRATEGIES = new Set(['subagent', 'bot_delegate', 'ptc', 'team_dag', 'swarm', 'orchestrator', 'self_heal', 'evolution', 'factory']);
const RETARGET_DRAIN_REASON = 'Goal retargeted; waiting for previous execution to settle at safe boundary';

function acceptedTaskMode(mode: TaskMode | undefined): TaskMode | undefined {
  if (mode === undefined) return undefined;
  const parsed = parseTaskMode(mode);
  if (!parsed) throw new Error('Invalid desiredTaskMode');
  return parsed;
}
function requiredTaskMode(mode: TaskMode): TaskMode {
  const parsed = acceptedTaskMode(mode);
  if (!parsed) throw new Error('Invalid desiredTaskMode');
  return parsed;
}
function canonicalStrategy(strategy: string): string {
  const value = strategy.trim();
  if (!CORE_STRATEGIES.has(value)) throw new Error('Invalid strategy');
  return value;
}
function acceptedStrategy(strategy: string | undefined): string | undefined {
  if (strategy === undefined) return undefined;
  return canonicalStrategy(strategy);
}
function acceptedCriteria(criteria: string[]): string[] {
  const cleaned = criteria.map(item => typeof item === 'string' ? item.trim() : '');
  if (!cleaned.length || cleaned.some(item => !item)) throw new Error('Invalid completionCriteria');
  return cleaned;
}
function stampCreateOptions(goal: BotGoal, mode: TaskMode | undefined, strategy: string | undefined): void {
  if (mode) goal.desiredTaskMode = mode;
  else delete goal.desiredTaskMode;
  if (strategy) {
    goal.strategy = strategy;
    goal.desiredStrategy = strategy;
  } else {
    delete goal.strategy;
    delete goal.desiredStrategy;
  }
}
function patchSteer(patch: GoalRetargetPatch): string | undefined {
  const text = patch.steer?.trim();
  return text ? text : undefined;
}
function meaningfulConstraints(extra: string[] | undefined): boolean {
  return !!extra?.some(item => typeof item === 'string' && !!item.trim());
}
function structuralPatchKeys(patch: GoalRetargetPatch): string[] {
  const keys: string[] = [];
  if (patch.objective !== undefined) keys.push('objective');
  if (patch.completionCriteria !== undefined) keys.push('completionCriteria');
  if (patch.strategy !== undefined) keys.push('strategy');
  if (patch.desiredTaskMode !== undefined) keys.push('desiredTaskMode');
  if (meaningfulConstraints(patch.constraintsAppend)) keys.push('constraintsAppend');
  return keys;
}
function assertPatchValues(patch: GoalRetargetPatch): void {
  if (patch.strategy !== undefined) canonicalStrategy(patch.strategy);
  if (patch.desiredTaskMode !== undefined) requiredTaskMode(patch.desiredTaskMode);
}
function assertRetargetShape(goal: BotGoal, patch: GoalRetargetPatch, keys: string[]): void {
  if (!keys.length && !patchSteer(patch)) throw new Error('Empty retarget patch');
  if (terminal.has(goal.status)) throw new Error('Cannot retarget terminal goal');
  if (keys.length && goal.status === 'pending_review') throw new Error('Completion is pending verification');
}
function assertRetargetAllowed(goal: BotGoal, patch: GoalRetargetPatch, keys: string[]): void {
  assertPatchValues(patch);
  assertRetargetShape(goal, patch, keys);
}
function retargetKey(goal: BotGoal, sourceMessageId: string): string {
  return `retarget:${goal.sessionId}:${goal.id}:${sourceMessageId}`;
}
function revisionConflict(goal: BotGoal, expected: number | undefined): GoalRetargetResult | undefined {
  if (expected === undefined || goal.revision === expected) return undefined;
  return { goal, applied: 'rejected', revision: goal.revision, cancelSessionIds: [], reason: 'revision_conflict' };
}
function duplicateRetarget(state: GoalSnapshot, goal: BotGoal, sourceMessageId?: string): GoalRetargetResult | undefined {
  if (!sourceMessageId || !state.processed.includes(retargetKey(goal, sourceMessageId))) return undefined;
  return { goal, applied: 'duplicate', revision: goal.revision, cancelSessionIds: [] };
}
function rememberRetarget(state: GoalSnapshot, goal: BotGoal, sourceMessageId?: string): void {
  if (!sourceMessageId) return;
  state.processed.push(retargetKey(goal, sourceMessageId));
}
function executionFor(state: GoalSnapshot, goal: BotGoal): GoalExecution | undefined {
  return state.executions.find(item => item.id === goal.activeExecutionId);
}
function childSessionOf(goal: BotGoal, execution: GoalExecution | undefined): string | undefined {
  if (!execution) return undefined;
  const ref = execution.runRef?.startsWith('session:') ? execution.runRef.slice('session:'.length) : undefined;
  if (ref && ref !== goal.sessionId) return ref;
  return execution.sessionId;
}
function liveRunning(execution: GoalExecution | undefined, goal: BotGoal, now: number): boolean {
  return !!execution && execution.status === 'running' && execution.goalRevision === goal.revision && execution.leaseUntil > now;
}
function staleActive(execution: GoalExecution | undefined, goal: BotGoal, now: number): boolean {
  if (!execution || execution.status !== 'running') return false;
  if (execution.leaseUntil <= now) return true;
  return !goal.draining && execution.goalRevision !== goal.revision;
}
function steerIdle(goal: BotGoal): boolean {
  return goal.status === 'queued' || goal.status === 'paused' || goal.status === 'blocked' || goal.status === 'waiting' || goal.draining === true;
}
function writeObjective(goal: BotGoal, objective: string | undefined): void {
  if (objective === undefined) return;
  const text = objective.trim();
  if (!text) throw new Error('Goal objective required');
  goal.objective = text;
  goal.title = text.slice(0, 120);
}
function writeCriteria(goal: BotGoal, criteria: string[] | undefined): void {
  if (criteria === undefined) return;
  goal.completionCriteria = acceptedCriteria(criteria);
}
function appendConstraints(goal: BotGoal, extra: string[] | undefined): void {
  if (!extra) return;
  for (const item of extra) {
    if (typeof item !== 'string') continue;
    const text = item.trim();
    if (text) goal.constraints.push(text);
  }
}
function writeStructural(goal: BotGoal, patch: GoalRetargetPatch): void {
  writeObjective(goal, patch.objective);
  writeCriteria(goal, patch.completionCriteria);
  appendConstraints(goal, patch.constraintsAppend);
  if (patch.strategy !== undefined) {
    const nextStrategy = canonicalStrategy(patch.strategy);
    goal.strategy = nextStrategy;
    goal.desiredStrategy = nextStrategy;
  }
  if (patch.desiredTaskMode !== undefined) goal.desiredTaskMode = requiredTaskMode(patch.desiredTaskMode);
}
function queueStructural(goal: BotGoal): GoalRetargetResult {
  if (goal.status !== 'paused') {
    goal.status = 'queued';
    goal.resumeRequested = true;
    goal.blockedReason = undefined;
  }
  return { goal, applied: 'queued', revision: goal.revision, cancelSessionIds: [] };
}
function addForeign(ids: Set<string>, id: string | undefined, parent: string): void {
  if (id && id !== parent) ids.add(id);
}
function cancelIdsFor(goal: BotGoal, execution: GoalExecution | undefined): string[] {
  const ids = new Set<string>();
  addForeign(ids, childSessionOf(goal, execution), goal.sessionId);
  const waited = goal.wait?.source === 'session' ? goal.wait.correlationId : undefined;
  addForeign(ids, waited, goal.sessionId);
  return [...ids];
}
function retargetWrites(result: GoalRetargetResult): boolean {
  return result.applied === 'queued' || result.applied === 'running-fence';
}
type StoredGoal = BotGoal & { replacementRevision?: number; replacementResources?: string[] };
type StoredExecution = GoalExecution & { commanderDetached?: true };
type StackIntent = GoalIntent & { resources?: string[] };

function assignGoalSequences(goals: BotGoal[]): number {
 let last = goals.reduce((max, goal) => Math.max(max, goalAlias(goal.seq) ? goal.seq! : 0), 0);
 // Snapshots append in creation order and retain terminal goals.
 for (const goal of goals) if (!goalAlias(goal.seq)) goal.seq = ++last;
 return last;
}

function goalMatches(goal: BotGoal, target: string): boolean {
 return goal.id === target || (goal.seq !== undefined && goal.seq === parseGoalAliasSeq(target));
}

function goalOrder(a: BotGoal, b: BotGoal): number {
 return b.priority - a.priority || a.createdAt.localeCompare(b.createdAt);
}

function beforeReplacement(goal: StoredGoal, execution: GoalExecution): boolean {
 return execution.goalRevision < (goal.replacementRevision ?? 0);
}
export function isDetachedCommanderExecution(execution: StoredExecution): boolean {
 return execution.status === 'interrupted' && execution.commanderDetached === true;
}

const DETACHED_WAIT_SOURCES = new Set(['session', 'bot_task', 'team_dag', 'swarm', 'self_heal', 'factory', 'evolution']);
/** A detached commander execution that already launched work names it in runRef; that work must drain before a successor starts. */
function detachedRunWait(execution: GoalExecution, goal: BotGoal): GoalWait | undefined {
  const separator = execution.runRef?.indexOf(':') ?? -1;
  if (!execution.runRef || separator <= 0) return undefined;
  const source = execution.runRef.slice(0, separator);
  const correlationId = execution.runRef.slice(separator + 1);
  if (!DETACHED_WAIT_SOURCES.has(source) || !correlationId) return undefined;
  if (source === 'session' && correlationId === goal.sessionId) return undefined;
  return { source, correlationId };
}

export function isActiveStackGoal(goal: BotGoal): boolean {
 return !terminal.has(goal.status);
}

export function occupiesGoalCapacity(goal: BotGoal): boolean {
 return Boolean(goal.activeExecutionId || goal.draining || goal.wait);
}
const PENDING_REVIEW = 'Completion evidence requires verification';
function finiteReportCost(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
}
function reportAdvanced(result: GoalReport, goal: BotGoal): boolean {
  return result.advanced === true || (result.advanced === undefined && !!result.summary && result.summary !== goal.progress);
}
function sameWakeIdentity(event: { goalId?: string; source: string; correlationId: string }, goal: BotGoal, wait: { source: string; correlationId: string }): boolean {
  return (!event.goalId || event.goalId === goal.id) && event.source === wait.source && event.correlationId === wait.correlationId;
}
function finishedExecutionForWake(executions: GoalExecution[], goalId: string, executionId: string | undefined): GoalExecution | undefined {
  const finished = executions.filter(item => item.goalId === goalId && item.status === 'finished');
  if (executionId) return finished.find(item => item.id === executionId);
  return finished[finished.length - 1];
}
function wakeNamesExecution(event: { fence?: number; executionId?: string }): boolean {
  return event.fence !== undefined || event.executionId !== undefined;
}
function namedExecutionMatches(event: { fence?: number; executionId?: string }, execution: GoalExecution): boolean {
  if (event.fence !== undefined && event.fence !== execution.fence) return false;
  return event.executionId === undefined || event.executionId === execution.id;
}
function wakeFenceMatches(event: { revision?: number; fence?: number; executionId?: string }, goal: BotGoal, execution: GoalExecution | undefined): boolean {
  if (event.revision !== undefined && event.revision !== goal.revision) return false;
  if (!execution) return !wakeNamesExecution(event);
  return namedExecutionMatches(event, execution);
}
function wakeSessionMatches(event: { sessionId?: string }, goal: BotGoal): boolean {
  return !event.sessionId || event.sessionId === goal.sessionId;
}
function waitingForWake(goal: BotGoal, event: Omit<GoalWakeEvent, 'sessionId' | 'consumedBy'>, execution: GoalExecution | undefined): boolean {
  return goal.status === 'waiting' && !!goal.wait && goal.wait.source === event.source && goal.wait.correlationId === event.correlationId && wakeFenceMatches(event, goal, execution);
}
function wakeMatches(event: GoalWakeEvent, goal: BotGoal, wait: { source: string; correlationId: string }, execution: GoalExecution | undefined): boolean {
  if (!sameWakeIdentity(event, goal, wait) || !wakeFenceMatches(event, goal, execution)) return false;
  return wakeSessionMatches(event, goal) && !event.consumedBy.includes(goal.id);
}
export class BotGoalService {
 constructor(private readonly store: GoalStore, private readonly clock: () => number = Date.now, private readonly scopeSessionId?: string) {}
 private date(): string { return new Date(this.clock()).toISOString(); }
 private visible(g: BotGoal): boolean { return !this.scopeSessionId || g.sessionId === this.scopeSessionId; }
 private find(state: GoalSnapshot, id: string): BotGoal {
  if (parseGoalAliasSeq(id) !== undefined) assignGoalSequences(state.goals);
  const goal = state.goals.find(g => this.visible(g) && goalMatches(g, id));
  if (!goal) throw new Error('Goal not found');
  return goal;
 }
 private event(s: GoalSnapshot, type: string, goal?: BotGoal, detail?: string): void { s.events.push({ id: randomUUID(), type, goalId: goal?.id, at: this.date(), detail }); if (goal) goal.updatedAt = this.date(); }
 extendLimits(botId:string,id:string,patch:{additionalBudgetUsd?:number;additionalAttempts?:number}):BotGoal {
  return mutateGoalSnapshot(this.store,botId,s=>{
   const g=this.find(s,id);
   if(terminal.has(g.status))throw new Error('Cannot extend terminal goal');
   const budget=patch.additionalBudgetUsd??0,attempts=patch.additionalAttempts??0;
   if(!Number.isFinite(budget)||budget<0||!Number.isSafeInteger(attempts)||attempts<0||!(budget>0||attempts>0))throw new Error('Positive additional budget or attempts required');
   if(!Number.isFinite(g.budgetUsd+budget)||!Number.isSafeInteger((g.extraAttempts??0)+attempts))throw new Error('Goal limit overflow');
   g.budgetUsd+=budget;g.extraAttempts=(g.extraAttempts??0)+attempts;
   this.event(s,'limits_extended',g,JSON.stringify({additionalBudgetUsd:budget,additionalAttempts:attempts}));return g;
  });
 }
 readSettings(): GoalSettings { return readGoalSettings(this.store, this.scopeSessionId); }
 updateSettings(patch: Partial<GoalSettings>): GoalSettings { return writeGoalSettings(this.store, patch, this.scopeSessionId); }
 list(botId: string): BotGoal[] {
  const goals = readGoalSnapshot(this.store, botId).goals.map(goal => ({ ...goal }));
  assignGoalSequences(goals);
  return goals.filter(goal => this.visible(goal)).sort(goalOrder);
 }
 get(botId: string, id: string): BotGoal | undefined { return this.list(botId).find(goal => goalMatches(goal, id)); }
 executions(botId: string, goalId: string): GoalExecution[] {
  const state = readGoalSnapshot(this.store, botId);
  if (parseGoalAliasSeq(goalId) !== undefined) assignGoalSequences(state.goals);
  const goal = state.goals.find(item => this.visible(item) && goalMatches(item, goalId));
  return goal ? state.executions.filter(execution => execution.goalId === goal.id) : [];
 }
 findBySource(botId: string, sourceMessageId: string): BotGoal | undefined { return this.list(botId).find(g => g.sourceMessageId === sourceMessageId); }
 create(input: { botId: string; sessionId: string; title: string; objective: string; sourceMessageId?: string; constraints?: string[]; completionCriteria?: string[]; resources?: string[]; priority?: number; parentGoalId?: string; resumeRequested?: boolean; desiredTaskMode?: TaskMode; strategy?: string }): BotGoal {
  if (this.scopeSessionId && input.sessionId !== this.scopeSessionId) throw new Error('Goal session mismatch');
  if (!input.objective.trim()) throw new Error('Goal objective required');
  const desiredTaskMode = acceptedTaskMode(input.desiredTaskMode);
  const strategy = acceptedStrategy(input.strategy);
  const completionCriteria = input.completionCriteria === undefined ? undefined : acceptedCriteria(input.completionCriteria);
  return mutateGoalSnapshot(this.store,input.botId,s => {
   const lastSeq = assignGoalSequences(s.goals);
   const existing = input.sourceMessageId && s.goals.find(g => g.sessionId === input.sessionId && g.sourceMessageId === input.sourceMessageId); if (existing) return existing;
   const parentGoalId = input.parentGoalId ? this.find(s, input.parentGoalId).id : undefined;
   if (!Number.isSafeInteger(lastSeq + 1)) throw new Error('Goal sequence exhausted');
   const g: BotGoal = { ...input, parentGoalId, id: `goal_${randomUUID()}`, seq: lastSeq + 1, constraints: input.constraints ?? [], completionCriteria: completionCriteria ?? [input.objective], resources: input.resources ?? [], priority: input.priority ?? 0, revision: 1, status: 'queued', progress: '', evidence: [], budgetUsd: this.readSettings().defaultBudgetUsd, costUsd: 0, attempts: 0, noProgress: 0, createdAt: this.date(), updatedAt: this.date() };
   stampCreateOptions(g, desiredTaskMode, strategy);
   s.goals.push(g);this.event(s,'created',g);return g;
  });
 }
 private duplicateIntent(s: GoalSnapshot, goal: BotGoal, intent: GoalIntent): { goal: BotGoal; duplicate: true } | undefined {
  const key = `intent:${goal.sessionId}:${goal.id}:${intent.kind}:${intent.sourceMessageId}`;
  if (intent.sourceMessageId && s.processed.includes(key)) return { goal, duplicate: true };
  return undefined;
 }
 private applyIntentControl(s: GoalSnapshot, goal: BotGoal, intent: GoalIntent): void {
  if (intent.kind === 'pause' || intent.kind === 'resume' || intent.kind === 'cancel') this.controlState(s, goal, intent.kind);
 }
 private applyIntentChange(s: GoalSnapshot, goal: BotGoal, intent: StackIntent): void {
  if (intent.kind === 'amend_goal') { this.amendState(s, goal, intent.text ?? ''); return; }
  if (intent.kind === 'replace_goal') { this.replaceState(s, goal, intent.text ?? '', intent.resources); return; }
  this.applyIntentControl(s, goal, intent);
 }
 private rememberIntent(s: GoalSnapshot, goal: BotGoal, intent: GoalIntent): void {
  if (!intent.sourceMessageId) return;
  s.processed.push(`intent:${goal.sessionId}:${goal.id}:${intent.kind}:${intent.sourceMessageId}`);
 }
 private commitIntent(s: GoalSnapshot, goal: BotGoal, intent: StackIntent): { goal: BotGoal; duplicate?: true } {
  const duplicate = this.duplicateIntent(s, goal, intent);
  if (duplicate) return duplicate;
  this.applyIntentChange(s, goal, intent);
  this.rememberIntent(s, goal, intent);
  return { goal };
 }
 applyIntent(botId: string, intent: StackIntent): { goal?: BotGoal; goals?: BotGoal[]; clarification?: boolean; duplicate?: boolean } {
  if (intent.kind === 'query') {
   const goals = this.list(botId);
   const selected = intent.goalId ? goals.filter(goal => goalMatches(goal, intent.goalId!)) : goals;
   return intent.goalId && !selected.length ? { clarification: true } : { goals: selected };
  }
  if (intent.kind === 'new_goal') return { goal: this.createIntentGoal(botId, intent) };
  return mutateGoalSnapshot(this.store, botId, state => {
   assignGoalSequences(state.goals);
   const candidates = state.goals.filter(goal => this.visible(goal) && (intent.goalId ? goalMatches(goal, intent.goalId) : isActiveStackGoal(goal)));
   if (candidates.length !== 1) return { clarification: true };
   return this.commitIntent(state, candidates[0]!, intent);
  }, { shouldWrite: result => 'goal' in result && !result.duplicate });
 }
 private createIntentGoal(botId: string, intent: GoalIntent): BotGoal {
  const text = intent.text ?? '';
  const sessionId = this.scopeSessionId ?? intent.sessionId ?? '';
  return this.create({ botId, sessionId, title: text, objective: text, sourceMessageId: intent.sourceMessageId });
 }
 private amendState(s: GoalSnapshot,g: BotGoal,constraint: string): void {
  if (!constraint.trim()) throw new Error('Constraint required');
  if (terminal.has(g.status)) throw new Error('Cannot amend terminal goal');
  delete g.criteriaReview;delete g.deliveryPlan;g.constraints.push(constraint);g.revision++;g.nextStep='Apply updated constraints; reconcile previous actions';
  const detached = this.detachCommanderExecution(s, g);
  if (g.activeExecutionId && !detached) {
   g.draining = true;
   g.blockedReason = 'Constraints changed; current execution must reconcile at a safe boundary';
  } else this.queueAmendedGoal(g);
  this.event(s, 'amended', g, constraint);
 }
 private queueAmendedGoal(goal: BotGoal): void {
  if (goal.status === 'paused') return;
  const wasPendingReview = goal.status === 'pending_review';
  goal.status = 'queued';
  if (wasPendingReview) goal.blockedReason = undefined;
  if (goal.wait) {
   goal.draining = true;
   if (!wasPendingReview) goal.blockedReason = 'Constraints changed; previous external execution must stop before applying the new revision';
  }
 }
 amend(botId:string,id:string,constraint:string): BotGoal { return mutateGoalSnapshot(this.store,botId,s=>{const g=this.find(s,id);this.amendState(s,g,constraint);return g;}); }
 replace(botId: string, id: string, objective: string, resources?: string[]): BotGoal {
  return mutateGoalSnapshot(this.store, botId, state => {
   const goal = this.find(state, id);
   this.replaceState(state, goal, objective, resources);
   return goal;
  });
 }
 retarget(botId: string, id: string, patch: GoalRetargetPatch, opts?: { expectedRevision?: number; sourceMessageId?: string }): GoalRetargetResult {
  return mutateGoalSnapshot(this.store, botId, state => this.retargetState(state, id, patch, opts), { shouldWrite: retargetWrites });
 }
 private retargetState(state: GoalSnapshot, id: string, patch: GoalRetargetPatch, opts?: { expectedRevision?: number; sourceMessageId?: string }): GoalRetargetResult {
  const goal = this.find(state, id);
  const keys = structuralPatchKeys(patch);
  assertRetargetAllowed(goal, patch, keys);
  const conflict = revisionConflict(goal, opts?.expectedRevision);
  if (conflict) return conflict;
  const duplicate = duplicateRetarget(state, goal, opts?.sourceMessageId);
  if (duplicate) return duplicate;
  if (!keys.length) return this.steerResult(state, goal, patchSteer(patch)!, opts?.sourceMessageId);
  return this.applyStructural(state, goal, patch, keys, opts?.sourceMessageId);
 }
 private steerResult(state: GoalSnapshot, goal: BotGoal, text: string, sourceMessageId?: string): GoalRetargetResult {
  const execution = executionFor(state, goal);
  if (staleActive(execution, goal, this.clock())) return { goal, applied: 'rejected', revision: goal.revision, cancelSessionIds: [], reason: 'stale_execution' };
  if (liveRunning(execution, goal, this.clock())) return this.steerLive(state, goal, execution!, text, sourceMessageId);
  if (steerIdle(goal)) return this.steerQueued(state, goal, text, sourceMessageId);
  throw new Error('Cannot steer goal');
 }
 private steerLive(state: GoalSnapshot, goal: BotGoal, execution: GoalExecution, text: string, sourceMessageId?: string): GoalRetargetResult {
  const childSessionId = childSessionOf(goal, execution);
  goal.pendingSteer = { text, fence: execution.fence, nonce: randomUUID(), createdAt: this.date() };
  this.event(state, 'steered', goal, JSON.stringify({ actor: 'commander', fence: execution.fence, childSessionId: childSessionId ?? null }));
  rememberRetarget(state, goal, sourceMessageId);
  return { goal, applied: 'running-fence', revision: goal.revision, fence: execution.fence, cancelSessionIds: [], ...(childSessionId ? { childSessionId } : {}) };
 }
 private steerQueued(state: GoalSnapshot, goal: BotGoal, text: string, sourceMessageId?: string): GoalRetargetResult {
  goal.pendingSteer = { text, nonce: randomUUID(), createdAt: this.date() };
  this.event(state, 'steered', goal, JSON.stringify({ actor: 'commander' }));
  rememberRetarget(state, goal, sourceMessageId);
  return { goal, applied: 'queued', revision: goal.revision, cancelSessionIds: [] };
 }
 private applyStructural(state: GoalSnapshot, goal: BotGoal, patch: GoalRetargetPatch, keys: string[], sourceMessageId?: string): GoalRetargetResult {
  const previousRevision = goal.revision;
  writeStructural(goal, patch);
  goal.revision += 1;
  delete goal.criteriaReview;
  delete goal.deliveryPlan;
  const steer = patchSteer(patch);
  if (steer) goal.pendingSteer = { text: steer, nonce: randomUUID(), createdAt: this.date() };
  this.event(state, 'retargeted', goal, JSON.stringify({ actor: 'commander', keys, previousRevision, nextRevision: goal.revision }));
  rememberRetarget(state, goal, sourceMessageId);
  return this.finishStructural(state, goal);
 }
 private finishStructural(state: GoalSnapshot, goal: BotGoal): GoalRetargetResult {
  if (!goal.activeExecutionId && !goal.draining && goal.status !== 'waiting') return queueStructural(goal);
  return this.fenceStructural(state, goal);
 }
 private fenceStructural(state: GoalSnapshot, goal: BotGoal): GoalRetargetResult {
  const execution = executionFor(state, goal);
  if (execution?.sessionId === goal.sessionId) this.detachCommanderExecution(state, goal);
  else { goal.draining = true; goal.blockedReason = RETARGET_DRAIN_REASON; }
  return { goal, applied: 'running-fence', revision: goal.revision, cancelSessionIds: cancelIdsFor(goal, execution) };
 }
 private replaceState(state: GoalSnapshot, goal: StoredGoal, text: string, resources?: string[]): void {
  const objective = text.trim();
  if (!objective) throw new Error('Goal objective required');
  if (!isActiveStackGoal(goal)) throw new Error('Cannot replace terminal goal');
  goal.revision++;
  goal.replacementRevision = goal.revision;
  this.detachCommanderExecution(state, goal);
  // Existing resource claims stay in place until the old work has drained.
  this.replaceResources(goal, resources);
  Object.assign(goal, {
   objective, title: objective.slice(0, 120), constraints: [], completionCriteria: [objective],
   progress: '', evidence: [], attempts: 0, noProgress: 0, status: 'queued',
   nextStep: undefined, criteriaReview: undefined, deliveryPlan: undefined,
   strategy: undefined, strategyReason: undefined, resumeRequested: true,
   draining: occupiesGoalCapacity(goal),
  });
  goal.blockedReason = goal.draining ? 'Previous execution must stop before the replacement starts' : undefined;
  this.event(state, 'replaced', goal);
 }
 private replaceResources(goal: StoredGoal, resources: string[] | undefined): void {
  if (!resources) return;
  if (occupiesGoalCapacity(goal)) {
   goal.replacementResources = resources;
   goal.resources = [...new Set([...goal.resources, ...resources])];
  } else {
   goal.resources = resources;
   delete goal.replacementResources;
  }
 }
 private detachCommanderExecution(state: GoalSnapshot, goal: BotGoal): boolean {
  const execution: StoredExecution | undefined = state.executions.find(item => item.id === goal.activeExecutionId);
  if (execution?.sessionId !== goal.sessionId) return false;
  // The canonical turn still owns its chat writer. End only its goal binding
  // and hold capacity until the old turn settles its cost and dispatch receipt.
  execution.status = 'interrupted';
  execution.endedAt = this.date();
  execution.commanderDetached = true;
  goal.draining = true;
  return true;
 }
 private detachedCheckpointWait(execution: GoalExecution, goal: BotGoal): GoalWait | undefined {
  const sessionId = execution.sessionId ?? goal.sessionId;
  const metadata = this.store.getSession?.(sessionId)?.metadata;
  const dispatch = metadata?.botGoalDispatch as { executionId?: string } | undefined;
  if (dispatch?.executionId !== execution.id) return undefined;
  const wait = (metadata?.botGoalCheckpoint as { wait?: { source?: string; correlationId?: string } } | undefined)?.wait;
  if (!wait?.source || !wait.correlationId) return undefined;
  if (wait.source === 'session' && wait.correlationId === sessionId) return undefined;
  return { source: wait.source, correlationId: wait.correlationId };
 }
 private detachedWaitFor(execution: GoalExecution, goal: BotGoal): GoalWait | undefined {
  return detachedRunWait(execution, goal) ?? this.detachedCheckpointWait(execution, goal);
 }
 private detachedExecutionExpired(execution: GoalExecution, goal: BotGoal): boolean {
  if (!isDetachedCommanderExecution(execution) || goal.activeExecutionId !== execution.id) return false;
  if (execution.leaseUntil > this.clock() || this.store.isSessionWriterLive?.(goal.sessionId)) return false;
  const wait = goal.wait ?? this.detachedWaitFor(execution, goal);
  return !(wait?.source === 'session' && this.store.isSessionWriterLive?.(wait.correlationId));
 }
 private resumeState(s:GoalSnapshot,g:BotGoal):void {
  if(g.status==='pending_review')throw new Error('Completion is pending verification');
  const execution: StoredExecution | undefined = s.executions.find(item=>item.id===g.activeExecutionId);
  if(execution&&this.detachedExecutionExpired(execution,g)) {
   if(!g.wait)g.wait=this.detachedWaitFor(execution,g);
   this.releaseActiveExecution(g, execution);
   g.draining=Boolean(g.wait);
  }
  if(g.activeExecutionId||g.draining)throw new Error('Execution still draining');
  if(g.status==='waiting')throw new Error('Goal is waiting for its existing execution');
  if(g.status!=='paused'&&g.status!=='blocked')throw new Error('Only paused or blocked goals can resume');
  if(g.wait)throw new Error('External wait requires reconciliation before resuming');
  g.status='queued';g.blockedReason=undefined;g.resumeRequested=true;
 }
 private controlState(s:GoalSnapshot,g:BotGoal,action:'pause'|'resume'|'cancel'): void {
  if (terminal.has(g.status)) throw new Error('Cannot control terminal goal');
  if(action==='resume')this.resumeState(s,g);
  else {
   g.status=action==='pause'?'paused':'cancelled';
   g.revision++;
   this.detachCommanderExecution(s, g);
   g.draining=Boolean(g.activeExecutionId||g.wait);
  }
  this.event(s,action,g);
 }
 control(botId:string,id:string,action:'pause'|'resume'|'cancel'|'verify',decision?:{accepted:boolean;reason?:string}):BotGoal{return mutateGoalSnapshot(this.store,botId,s=>{const g=this.find(s,id);if(action==='verify'){this.verifyState(s,g,decision);return g;}this.controlState(s,g,action);return g;});}
 private verifyState(s:GoalSnapshot,g:BotGoal,decision?:{accepted:boolean;reason?:string}):void {
  if(g.status!=='pending_review')throw new Error('Goal is not pending verification');
  if(decision?.accepted!==true&&decision?.accepted!==false)throw new Error('Verification decision required');
  if(decision.accepted){if(!g.evidence.length)throw new Error('Completion evidence required');g.status='completed';g.blockedReason=undefined;this.event(s,'verified',g,decision.reason);return;}
  g.status='queued';g.blockedReason=undefined;g.resumeRequested=true;g.nextStep=decision.reason?.trim()||'Recorded completion was rejected; continue the remaining work without repeating confirmed effects';this.event(s,'verification_rejected',g,decision.reason);
 }
 setDraining(botId:string,id:string,draining:boolean,reason?:string):BotGoal{return mutateGoalSnapshot(this.store,botId,s=>{const g=this.find(s,id);g.draining=draining;if(!draining)g.wait=undefined;g.blockedReason=reason;this.event(s,'draining',g,reason);return g;});}
 finishAmendDrain(botId:string,id:string,result:{summary:string;evidence:string[];costUsd:number}):void {
  mutateGoalSnapshot(this.store,botId,state=>{
   const goal=this.find(state,id);
   if(goal.status!=='queued'||!goal.wait)return;
   goal.draining=false;goal.wait=undefined;goal.blockedReason=undefined;
   const previous = state.executions.findLast(execution => execution.goalId === goal.id);
   if (previous && beforeReplacement(goal, previous)) this.addGoalCost(state, goal, result.costUsd);
   else {
    goal.nextStep='Reconcile partial previous actions against the updated constraints before continuing';
    this.applyWakeData(state,goal,result);
   }
   this.event(state,'revision_drained',goal);
  });
 }
 /** Move the listed active goals to the front, preserving the relative order of the rest. */
 reorder(botId: string, ordered: readonly string[]): BotGoal[] {
  if (!ordered.length) throw new Error('At least one goal is required');
  return mutateGoalSnapshot(this.store, botId, state => {
   assignGoalSequences(state.goals);
   const specified = ordered.map(target => this.find(state, target));
   const selected = new Set(specified.map(goal => goal.id));
   if (selected.size !== specified.length || specified.some(goal => !isActiveStackGoal(goal))) {
    throw new Error('Reorder requires distinct active goals');
   }
   const rest = state.goals.filter(goal => this.visible(goal) && isActiveStackGoal(goal) && !selected.has(goal.id));
   const goals = [...specified, ...rest.sort(goalOrder)];
   goals.forEach((goal, index) => {
    const priority = goals.length - index;
    if (goal.priority !== priority) {
     goal.priority = priority;
     this.event(state, 'reordered', goal);
    }
   });
   return goals;
  });
 }
 reprioritize(botId:string,id:string,priority:number):BotGoal{if(!Number.isSafeInteger(priority))throw new Error('Priority must be an integer');return mutateGoalSnapshot(this.store,botId,s=>{const g=this.find(s,id);g.priority=priority;this.event(s,'reprioritized',g);return g;});}
 block(botId:string,id:string,reason:string):BotGoal{return mutateGoalSnapshot(this.store,botId,s=>{const g=this.find(s,id);if(!terminal.has(g.status)&&g.status!=='paused'&&g.status!=='pending_review'){g.status='blocked';g.blockedReason=reason;this.event(s,'blocked',g,reason);}return g;});}
 claim(botId:string,id:string,options:{strategy:string;strategyReason?:string;owner?:string;leaseMs?:number;safeToRetry?:boolean}):GoalExecution|undefined {
  return mutateGoalSnapshot(this.store,botId,s=>{
   const g:StoredGoal=this.find(s,id);if(g.status!=='queued'||g.activeExecutionId||g.draining)return undefined;
   if(g.replacementResources){
    g.resources=g.replacementResources;
    delete g.replacementResources;
   }
   const settings=this.readSettings();if(this.limit(g,settings))return undefined;
   const active=s.goals.filter(other=>other.sessionId===g.sessionId&&occupiesGoalCapacity(other));
   if(active.length>=settings.maxConcurrent){g.blockedReason='Waiting for concurrency capacity';return undefined;}
   const conflicts=s.goals.find(other=>other.id!==g.id&&(other.activeExecutionId||(other.wait&&(other.status==='waiting'||other.draining)))&&other.resources.some(r=>g.resources.includes(r)));
   if(conflicts){g.blockedReason='Waiting for resource held by another active goal';return undefined;}
   const e:GoalExecution={id:`exec_${randomUUID()}`,goalId:g.id,goalRevision:g.revision,strategy:options.strategy,owner:options.owner??'runtime',fence:++s.fence,leaseUntil:this.clock()+(options.leaseMs??settings.leaseMs),safeToRetry:options.safeToRetry??false,status:'running',startedAt:this.date()};
   s.executions.push(e);g.activeExecutionId=e.id;g.status='running';g.resumeRequested=false;g.strategy=options.strategy;g.strategyReason=options.strategyReason;g.attempts++;g.blockedReason=undefined;this.event(s,'claimed',g);return e;
  });
 }
 updateExecution(botId:string,id:string,patch:{runRef?:string;sessionId?:string;safeToRetry?:boolean;leaseUntil?:number;messageStartSeq?:number;messageEndSeq?:number}):void {
  mutateGoalSnapshot(this.store,botId,s=>{
   const e: StoredExecution | undefined = s.executions.find(x=>x.id===id);
   if(!e)throw new Error('Execution not found');
   const goal=this.find(s,e.goalId);
   const detachedReceipt = isDetachedCommanderExecution(e) && goal.activeExecutionId === e.id && patch.leaseUntil === undefined && patch.sessionId === undefined;
   if(!detachedReceipt && (e.status!=='running'||e.leaseUntil<=this.clock()))throw new Error('Execution lease expired');
   Object.assign(e,patch);
  });
 }
 renewRunningLease(botId:string,id:string,leaseUntil:number):void {mutateGoalSnapshot(this.store,botId,s=>{const e=s.executions.find(x=>x.id===id);if(!e)throw new Error('Execution not found');const goal=this.find(s,e.goalId);if(e.status!=='running'||goal.status!=='running'||goal.activeExecutionId!==e.id)throw new Error('Execution lease expired');e.leaseUntil=leaseUntil;});}
 private limit(g:BotGoal,settings:GoalSettings,waiting=false):boolean {
  if(terminal.has(g.status)||g.status==='pending_review')return false;
  const reason=g.costUsd>=g.budgetUsd?'Goal budget exhausted':!waiting&&g.attempts>=settings.maxAttempts+(g.extraAttempts??0)?'Attempt limit reached':!waiting&&g.noProgress>=settings.maxNoProgress+(g.extraAttempts??0)?'No progress limit reached':undefined;
  if(reason){g.status='blocked';if(g.wait)g.draining=true;g.blockedReason=reason;g.nextStep='User review required';return true;}return false;
 }
 report(botId:string,id:string,result:GoalReport):BotGoal {
  return mutateGoalSnapshot(this.store,botId,s => this.applyReport(s,id,result));
 }
 private applyReport(s:GoalSnapshot,id:string,result:GoalReport):BotGoal {
  const opened=this.openReportedExecution(s,id,result);
  if(opened.stopped)return opened.goal;
  this.recordReportProgress(opened.goal,result);
  this.applyReportKind(s,opened.goal,result,this.requireExecution(s,id));
  if(!terminal.has(opened.goal.status)&&opened.goal.status!=='pending_review')this.limit(opened.goal,this.readSettings(),opened.goal.status==='waiting');
  this.event(s,'result',opened.goal,result.summary);
  return opened.goal;
 }
 private openReportedExecution(s:GoalSnapshot,id:string,result:GoalReport):{goal:BotGoal;stopped:boolean} {
  const execution=this.requireExecution(s,id);
  const goal=this.find(s,execution.goalId);
  this.assertReportFence(execution,result);
  if(isDetachedCommanderExecution(execution)){
   this.finishDetachedCommander(s,goal,execution,result);
   return {goal,stopped:true};
  }
  if(this.duplicateReport(s,id,result,execution))return {goal,stopped:true};
  const wasActive = this.acceptReport(s, id, execution, goal, result);
  if (wasActive) return this.settleReportGuards(s, execution, goal, result);
  this.event(s, 'superseded_result', goal, result.summary);
  return { goal, stopped: true };
 }
 private finishDetachedCommander(s: GoalSnapshot, goal: BotGoal, execution: StoredExecution, result: GoalReport): void {
  // A late checkpoint can name work launched just before the control arrived.
  // Preserve the drain receipt only while there is no successor execution.
  delete execution.commanderDetached;
  if (this.releaseActiveExecution(goal, execution)) goal.draining = Boolean(goal.wait);
  this.addGoalCost(s, goal, result.costUsd);
  const latest = s.executions.findLast(item => item.goalId === goal.id);
  if (result.wait && latest?.id === execution.id && !goal.wait) {
   goal.wait = result.wait;
   goal.draining = true;
  }
  this.event(s, 'commander_detached', goal, result.summary);
 }
 private requireExecution(s:GoalSnapshot,id:string):GoalExecution {
  const execution=s.executions.find(item=>item.id===id);
  if(!execution)throw new Error('Execution not found');
  return execution;
 }
 private assertReportFence(execution:GoalExecution,result:GoalReport):void {
  if((result.owner!==undefined&&result.owner!==execution.owner)||(result.fence!==undefined&&result.fence!==execution.fence))throw new Error('Execution fence mismatch');
 }
 private duplicateReport(s:GoalSnapshot,id:string,result:GoalReport,execution:GoalExecution):boolean {
  return s.processed.includes(`result:${id}:${result.eventId??'final'}`)||execution.status!=='running';
 }
 private acceptReport(s:GoalSnapshot,id:string,execution:GoalExecution,goal:BotGoal,result:GoalReport):boolean {
  s.processed.push(`result:${id}:${result.eventId??'final'}`);
  execution.status='finished';execution.summary=result.summary;execution.endedAt=this.date();
  const wasActive = this.releaseActiveExecution(goal, execution);
  this.addGoalCost(s, goal, result.costUsd);
  if (!beforeReplacement(goal, execution)) goal.evidence.push(...(result.evidence??[]));
  return wasActive;
 }
 private releaseActiveExecution(goal: BotGoal, execution: GoalExecution): boolean {
  if (goal.activeExecutionId !== execution.id) return false;
  goal.activeExecutionId = undefined;
  goal.draining = false;
  return true;
 }
 private addGoalCost(s: GoalSnapshot, goal: BotGoal, costUsd: number | undefined): void {
  const cost = finiteReportCost(costUsd);
  goal.costUsd += cost;
  this.chargeParent(s, goal.parentGoalId, cost);
 }
 private chargeParent(s: GoalSnapshot, parentGoalId: string | undefined, cost: number): void {
  if (!(cost > 0)) return;
  const visited = new Set<string>();
  while (parentGoalId && !visited.has(parentGoalId)) {
   visited.add(parentGoalId);
   const parent = this.find(s, parentGoalId);
   parent.costUsd += cost;
   this.limit(parent, this.readSettings(), true);
   parentGoalId = parent.parentGoalId;
  }
 }
 private settleReportGuards(s:GoalSnapshot,execution:GoalExecution,goal:BotGoal,result:GoalReport):{goal:BotGoal;stopped:boolean} {
  if(this.lateReport(s,goal,result))return {goal,stopped:true};
  if(beforeReplacement(goal,execution)) {
   if (result.wait) { goal.wait=result.wait;goal.draining=true; }
   else if (!goal.wait) { goal.blockedReason=undefined; }
   this.event(s,'replaced_result',goal,result.summary);
   return {goal,stopped:true};
  }
  if(this.expiredReport(s,execution,goal,result))return {goal,stopped:true};
  if(this.staleReport(s,execution,goal,result))return {goal,stopped:true};
  return {goal,stopped:false};
 }
 private lateReport(s:GoalSnapshot,goal:BotGoal,result:GoalReport):boolean {
  if(!terminal.has(goal.status)&&goal.status!=='paused')return false;
  if(result.wait){goal.wait=result.wait;goal.draining=true;}
  else if(goal.wait)goal.draining=true;
  this.event(s,'late_result',goal,result.summary);
  return true;
 }
 private expiredReport(s:GoalSnapshot,execution:GoalExecution,goal:BotGoal,result:GoalReport):boolean {
  if(execution.leaseUntil>this.clock())return false;
  goal.status='blocked';goal.blockedReason='Execution lease expired; reconcile result before retry';
  this.event(s,'expired_result',goal,result.summary);
  return true;
 }
 private staleReport(s:GoalSnapshot,execution:GoalExecution,goal:BotGoal,result:GoalReport):boolean {
  if(execution.goalRevision===goal.revision)return false;
  goal.status='queued';
  if(result.wait){goal.wait=result.wait;goal.draining=true;}
  goal.blockedReason='Previous result used outdated constraints; reconciliation required';
  this.event(s,'stale_result',goal,result.summary);
  return true;
 }
 private recordReportProgress(goal:BotGoal,result:GoalReport):void {
  goal.noProgress=result.kind==='candidate_completed'&&result.verified!==true?0:reportAdvanced(result,goal)?0:goal.noProgress+1;
  goal.criteriaReview=result.criteriaReview;
  goal.deliveryPlan=result.deliveryPlan;
  goal.progress=result.summary;goal.nextStep=result.nextStep;goal.blockedReason=undefined;
 }
 private applyReportKind(s:GoalSnapshot,goal:BotGoal,result:GoalReport,execution:GoalExecution):void {
  if(result.kind==='candidate_completed'||result.kind==='waiting'){this.applyCompletionOrWait(s,goal,result,execution);return;}
  this.applyTerminalReportKind(goal,result);
 }
 private applyCompletionOrWait(s:GoalSnapshot,goal:BotGoal,result:GoalReport,execution:GoalExecution|undefined):void {
  if(result.kind==='candidate_completed')this.markCandidateCompleted(goal,result);
  else this.markWaiting(s,goal,result,execution);
 }
 private markCandidateCompleted(goal:BotGoal,result:GoalReport):void {
  if(result.verified&&Boolean(result.evidence?.length)){goal.status='completed';goal.blockedReason=undefined;return;}
  goal.status='pending_review';
  goal.blockedReason=PENDING_REVIEW;
  goal.noProgress=0;
 }
 private markWaiting(s:GoalSnapshot,goal:BotGoal,result:GoalReport,execution:GoalExecution|undefined):void {
  if(!result.wait?.source||!result.wait.correlationId){goal.status='blocked';goal.blockedReason='Missing durable wait condition';return;}
  const wake=s.wakeEvents?.find(event=>wakeMatches(event,goal,result.wait!,event.executionId?finishedExecutionForWake(s.executions,goal.id,event.executionId):execution));
  if(wake)this.consumeWake(s,goal,wake);
  else {goal.status='waiting';goal.wait=result.wait;}
 }
 /** Waiting stays waiting. The visible next step says which approval is holding it. */
 noteApprovalWait(botId:string,goalId:string,nextStep:string):BotGoal|undefined {
  return mutateGoalSnapshot(this.store,botId,s=>{
   const goal=s.goals.find(item=>item.id===goalId&&this.visible(item));
   if(!goal||goal.status!=='waiting')return undefined;
   if(goal.nextStep===nextStep)return goal;
   goal.nextStep=nextStep;
   this.event(s,'approval_wait',goal,nextStep);
   return goal;
  });
 }
 private consumeWake(s:GoalSnapshot,goal:BotGoal,wake:{source:string;correlationId:string;consumedBy:string[];completionCandidate?:boolean;summary?:string;evidence?:string[];costUsd?:number}):void {
  wake.consumedBy.push(goal.id);
  goal.status='queued';
  goal.nextStep=`Inspect authorized ${wake.source} result ${wake.correlationId} before continuing`;
  goal.wait=undefined;
  this.applyWakeData(s,goal,wake);
 }
 private applyTerminalReportKind(goal:BotGoal,result:GoalReport):void {
  if(result.kind==='blocked'||result.kind==='failed')this.markBlockedReport(goal,result);
  else if(result.kind==='cancelled')goal.status='cancelled';
  else if(result.kind==='progress')goal.status='queued';
 }
 private markBlockedReport(goal:BotGoal,result:GoalReport):void {
  goal.status=result.kind==='failed'?'failed':'blocked';
  goal.blockedReason=result.summary||(result.kind==='failed'?'Execution failed':'Execution blocked');
  if(result.kind==='blocked'&&result.wait){goal.wait=result.wait;goal.draining=true;}
 }
 private applyWakeData(s: GoalSnapshot, goal: BotGoal, event: {summary?:string;evidence?:string[];costUsd?:number;completionCandidate?:boolean}): void {
  if (event.summary) goal.progress = event.summary;
  goal.evidence.push(...(event.evidence ?? []));
  this.addGoalCost(s, goal, event.costUsd);
  if (this.limit(goal, this.readSettings()) && event.completionCandidate) {
   goal.status = 'pending_review';
   goal.blockedReason = PENDING_REVIEW;
   goal.noProgress = 0;
  }
 }
 wake(botId:string,event:Omit<GoalWakeEvent,'sessionId'|'consumedBy'>):BotGoal[]{return mutateGoalSnapshot(this.store,botId,s=>{
  const key=`wake:${this.scopeSessionId??'*'}:${event.goalId??'*'}:${event.executionId??'*'}:${event.revision??'*'}:${event.fence??'*'}:${event.source}:${event.eventId}`;if(s.processed.includes(key))return [];s.processed.push(key);
  const wake:GoalWakeEvent={...event,sessionId:this.scopeSessionId,consumedBy:[]};(s.wakeEvents??=[]).push(wake);
  const goals=s.goals.filter(g=>this.visible(g)&&(!event.goalId||event.goalId===g.id)&&waitingForWake(g,event,finishedExecutionForWake(s.executions,g.id,event.executionId)));
  for(const g of goals){wake.consumedBy.push(g.id);g.status='queued';g.nextStep=`Inspect authorized ${event.source} result ${event.correlationId} before continuing`;g.wait=undefined;this.applyWakeData(s,g,event);this.event(s,'awakened',g);}return goals;
 });}
 recoverInterruptedExecution(botId: string, executionId: string): BotGoal | undefined {
  return mutateGoalSnapshot(this.store, botId, state => {
   const execution = state.executions.find(item => item.id === executionId && (
    item.status === 'running' || (isDetachedCommanderExecution(item) && state.goals.some(goal => goal.activeExecutionId === item.id))
   ));
   if (!execution) return undefined;
   return this.recoverExecution(state, execution);
  });
 }
 private recoverExecution(state: GoalSnapshot, execution: StoredExecution, carriedWait?: GoalWait): BotGoal | undefined {
  const goal = state.goals.find(item => item.id === execution.goalId && this.visible(item));
  if (!goal) return undefined;
  const replaced = beforeReplacement(goal, execution);
  // Losing the canonical writer must not forget child work the detached turn already launched.
  if (isDetachedCommanderExecution(execution) && !goal.wait) goal.wait = carriedWait ?? this.detachedWaitFor(execution, goal);
  const wasActive = this.interruptExecution(execution, goal);
  if (wasActive) {
   if (replaced) {
    this.releaseSupersededGoal(goal);
   } else {
    this.applyInterruptedStatus(goal, execution.safeToRetry);
    if (goal.wait) goal.draining = true;
   }
  }
  this.event(state, 'recovered', goal);
  return goal;
 }
 private releaseSupersededGoal(goal: BotGoal): void {
  if (terminal.has(goal.status) || goal.status === 'paused') {
   if (goal.wait) goal.draining = true;
   return;
  }
  goal.status = 'queued';
  goal.resumeRequested = true;
  goal.draining = Boolean(goal.wait);
  goal.blockedReason = goal.wait ? 'Previous external execution must stop before the replacement starts' : undefined;
 }
 private applyInterruptedStatus(goal: BotGoal, safeToRetry: boolean): void {
  if (terminal.has(goal.status) || goal.status === 'paused') return;
  goal.status = safeToRetry ? 'queued' : 'blocked';
  goal.blockedReason = safeToRetry ? undefined : 'Execution interrupted; verify external effects before retry';
 }
 resumeInterruptedCheckpoint(botId:string,executionId:string,nextStep:string):BotGoal|undefined{return mutateGoalSnapshot(this.store,botId,s=>{
  const execution=s.executions.find(item=>item.id===executionId&&item.status==='running');
  if(!execution)return undefined;
  return this.requeueCheckpoint(s,execution,nextStep);
 });}
 private requeueCheckpoint(s:GoalSnapshot,execution:GoalExecution,nextStep:string):BotGoal|undefined{
  const goal=s.goals.find(item=>item.id===execution.goalId&&this.visible(item));
  if(!goal)return undefined;
  const wasActive = this.interruptExecution(execution, goal);
  if (wasActive) this.queueCheckpointResume(goal, nextStep);
  this.event(s,'recovered',goal);
  return goal;
 }
 private interruptExecution(execution:GoalExecution,goal:BotGoal):boolean{
  execution.status='interrupted';execution.endedAt=this.date();
  return this.releaseActiveExecution(goal, execution);
 }
 private queueCheckpointResume(goal:BotGoal,nextStep:string):void{
  if(terminal.has(goal.status)||goal.status==='paused')return;
  goal.status='queued';goal.blockedReason=undefined;goal.resumeRequested=true;goal.nextStep=nextStep;
 }
 recover(botId: string, heldExecutionIds?: ReadonlySet<string>, carriedWaits?: ReadonlyMap<string, GoalWait>): BotGoal[] {
  const timedOut = (goal: BotGoal) => this.visible(goal) && goal.status === 'waiting'
   && goal.wait?.deadline !== undefined && goal.wait.deadline <= this.clock();
  const owner = (goals: BotGoal[], execution: GoalExecution) => goals.find(goal => goal.id === execution.goalId && this.visible(goal));
  const expired = (goals: BotGoal[], execution: GoalExecution) => {
   if (execution.leaseUntil > this.clock() || heldExecutionIds?.has(execution.id)) return false;
   const goal = owner(goals, execution);
   return !!goal && (execution.status === 'running' || this.detachedExecutionExpired(execution, goal));
  };

  const snapshot = readGoalSnapshot(this.store, botId);
  if (!snapshot.executions.some(execution => expired(snapshot.goals, execution)) && !snapshot.goals.some(timedOut)) return [];

  // A different connection can renew a lease after the read-only check. Decide again under the writer lock.
  return mutateGoalSnapshot(this.store, botId, state => {
   const changed: BotGoal[] = [];
   for (const execution of state.executions.filter(item => expired(state.goals, item))) {
    const goal = this.recoverExecution(state, execution, carriedWaits?.get(execution.id));
    if (goal) changed.push(goal);
   }
   for (const goal of state.goals.filter(timedOut)) {
    goal.status = 'blocked';
    goal.draining = true;
    goal.blockedReason = 'Wait deadline exceeded';
    this.event(state, 'wait_timeout', goal);
    changed.push(goal);
   }
   return changed;
  }, {shouldWrite: changed => changed.length > 0});
 }
}
