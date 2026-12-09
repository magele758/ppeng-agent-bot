import type { TaskMode } from '../../runtime/run-profile.js';
import type { SqliteStateStore } from '../../storage.js';
import type { SessionRecord, ToolContract } from '../../types.js';
import { goalScope, isContinueUnboundActive, stopSupersededGoalWorkers, workspaceResources } from './runtime-host.js';
import { inspectGoal, retargetGoal } from './retarget.js';
import { BotGoalService, isActiveStackGoal } from './service.js';
import type { BotGoal, GoalRetargetPatch, GoalRetargetResult, GoalStore } from './types.js';
import { goalAlias } from './types.js';

export const GOAL_STACK_TOOL_NAME = 'goal_stack';

export interface GoalStackToolHost {
  store: SqliteStateStore;
  cancelSession(sessionId: string): void;
}

function isCommander(session: SessionRecord): boolean {
  return session.mode === 'chat'
    && session.metadata.canonicalBotChat === true
    && !session.metadata.botGoalWorker
    && !session.metadata.botWorkTaskId;
}

function goalSummary(goal: BotGoal) {
  return {
    id: goal.id, alias: goalAlias(goal.seq), title: goal.title, status: goal.status,
    revision: goal.revision, priority: goal.priority, progress: goal.progress,
    nextStep: goal.nextStep, blockedReason: goal.blockedReason,
  };
}

function requiredText(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} is required`);
  return value.trim();
}

function orderedTargets(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length) throw new Error('ordered must be a nonempty array of goal references');
  return value.map(target => requiredText(target, 'Goal reference'));
}

function listedGoals(service: BotGoalService, botId: string, args: Record<string, unknown>) {
  const goals = args.target === undefined ? service.list(botId) : [stackTarget(service, botId, args.target)];
  return { goals: goals.map(goalSummary) };
}

function optionalMode(value: unknown): { desiredTaskMode?: TaskMode } {
  if (typeof value !== 'string' || !value.trim()) return {};
  return { desiredTaskMode: value.trim() as TaskMode };
}

function optionalStrategy(value: unknown): { strategy?: string } {
  if (typeof value !== 'string' || !value.trim()) return {};
  return { strategy: value.trim() };
}

function optionalCriteria(value: unknown): { completionCriteria?: string[] } {
  if (value === undefined) return {};
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim())) {
    throw new Error('completionCriteria must be an array of strings');
  }
  return { completionCriteria: value.map(item => (item as string).trim()) };
}

function createStackGoal(session: SessionRecord, service: BotGoalService, botId: string, args: Record<string, unknown>) {
  const objective = requiredText(args.text, 'Goal objective');
  const goal = service.create({
    botId, sessionId: session.id, objective, title: objective.slice(0, 120),
    resources: workspaceResources(session, objective), resumeRequested: true,
    ...optionalMode(args.desiredTaskMode), ...optionalStrategy(args.strategy), ...optionalCriteria(args.completionCriteria),
  });
  return { goal: goalSummary(goal) };
}

function inspectStackGoal(host: GoalStackToolHost, service: BotGoalService, botId: string, args: Record<string, unknown>) {
  const target = stackTarget(service, botId, args.target);
  const view = inspectGoal(service, botId, target.id, host.store);
  if (!view) throw new Error('Goal not found in the current task stack');
  return view;
}

function assignPatchText(patch: GoalRetargetPatch, args: Record<string, unknown>): void {
  if (typeof args.objective === 'string') patch.objective = args.objective;
  if (typeof args.strategy === 'string') patch.strategy = args.strategy;
  if (typeof args.desiredTaskMode === 'string') patch.desiredTaskMode = args.desiredTaskMode as TaskMode;
  if (typeof args.steer === 'string') patch.steer = args.steer;
}

function assignPatchLists(patch: GoalRetargetPatch, args: Record<string, unknown>): void {
  if (Array.isArray(args.completionCriteria)) patch.completionCriteria = args.completionCriteria.filter((item): item is string => typeof item === 'string');
  if (Array.isArray(args.constraintsAppend)) patch.constraintsAppend = args.constraintsAppend.filter((item): item is string => typeof item === 'string');
}

function stackRetargetPatch(args: Record<string, unknown>): GoalRetargetPatch {
  const patch: GoalRetargetPatch = {};
  assignPatchText(patch, args);
  assignPatchLists(patch, args);
  return patch;
}

function deliverStackSteer(host: GoalStackToolHost, result: GoalRetargetResult, patch: GoalRetargetPatch): void {
  const text = patch.steer?.trim();
  const child = result.childSessionId;
  if (!text || result.fence === undefined || !child) return;
  const nonce = result.goal.pendingSteer?.nonce ?? 'steer';
  host.store.enqueueSteer(child, text, { role: 'system', key: `goal-steer:${result.goal.id}:${result.fence}:${nonce}` });
}

function retargetStackGoal(host: GoalStackToolHost, service: BotGoalService, botId: string, args: Record<string, unknown>) {
  const target = stackTarget(service, botId, args.target);
  const patch = stackRetargetPatch(args);
  const expectedRevision = typeof args.expectedRevision === 'number' ? args.expectedRevision : undefined;
  const result = retargetGoal(service, botId, target.id, patch, { expectedRevision });
  if (result.cancelSessionIds.length > 0 || result.revision !== target.revision) {
    stopSupersededGoalWorkers(host.store, service, result.goal, id => host.cancelSession(id));
  }
  deliverStackSteer(host, result, patch);
  return {
    goal: goalSummary(result.goal), applied: result.applied, revision: result.revision, cancelSessionIds: result.cancelSessionIds,
    ...(result.fence !== undefined ? { fence: result.fence } : {}),
    ...(result.childSessionId ? { childSessionId: result.childSessionId } : {}),
    ...(result.reason ? { reason: result.reason } : {}),
  };
}

function earlyStackAction(host: GoalStackToolHost, session: SessionRecord, service: BotGoalService, botId: string, args: Record<string, unknown>) {
  if (args.action === 'list') return listedGoals(service, botId, args);
  if (args.action === 'reorder') return { goals: service.reorder(botId, orderedTargets(args.ordered)).map(goalSummary) };
  if (args.action === 'create') return createStackGoal(session, service, botId, args);
  if (args.action === 'inspect') return inspectStackGoal(host, service, botId, args);
  if (args.action === 'retarget') return retargetStackGoal(host, service, botId, args);
  return undefined;
}

function mutateListedGoal(host: GoalStackToolHost, session: SessionRecord, service: BotGoalService, botId: string, args: Record<string, unknown>) {
  const target = stackTarget(service, botId, args.target);
  const goal = changeStackGoal(service, botId, session, target.id, args);
  if (goal.revision !== target.revision) {
    stopSupersededGoalWorkers(host.store, service, goal, id => host.cancelSession(id));
  }
  return { goal: goalSummary(goal) };
}

function handleStackAction(host: GoalStackToolHost, session: SessionRecord, service: BotGoalService, botId: string, args: Record<string, unknown>) {
  const early = earlyStackAction(host, session, service, botId, args);
  if (early) return early;
  if (args.action === 'resume' && isContinueUnboundActive(host.store, session)) {
    throw new Error('The latest user message was an unbound "continue", so no goal was chosen. Ask the user which goal to resume instead of reopening one.');
  }
  return mutateListedGoal(host, session, service, botId, args);
}

function stackTarget(service: BotGoalService, botId: string, target: unknown): BotGoal {
  const goal = service.get(botId, requiredText(target, 'Target goal'));
  if (!goal) throw new Error('Goal not found in the current task stack');
  return goal;
}

function changeStackGoal(service: BotGoalService, botId: string, session: SessionRecord, id: string, args: Record<string, unknown>): BotGoal {
  switch (args.action) {
    case 'amend':
      return service.amend(botId, id, requiredText(args.text, 'Goal constraint'));
    case 'replace': {
      const objective = requiredText(args.text, 'Replacement objective');
      return service.replace(botId, id, objective, workspaceResources(session, objective));
    }
    case 'cancel':
    case 'pause':
    case 'resume':
      return service.control(botId, id, args.action);
    case 'priority':
      if (typeof args.priority !== 'number') throw new Error('Priority must be an integer');
      return service.reprioritize(botId, id, args.priority);
    default:
      throw new Error('Unknown goal_stack action');
  }
}

export function createGoalStackTool(host: GoalStackToolHost): ToolContract<Record<string, unknown>> {
  return {
    name: GOAL_STACK_TOOL_NAME,
    description:
      'Inspect or manage the current Bot task stack in the canonical chat. Use stable g1/g2 aliases or full goal IDs. Amend adds a constraint. Replace starts a new revision of the same goal. Inspect returns the goal, active execution, and child run profile. Retarget updates mode, strategy, objective, criteria, constraints, or a mid-run steer while keeping evidence. Create may set desiredTaskMode, strategy, and completionCriteria. Reorder moves the distinct listed active goals to the front in the supplied order. Use mutations only for authorized work and acknowledge the resulting state to the user. Do not repeat a change already applied by intake.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'create', 'amend', 'replace', 'cancel', 'pause', 'resume', 'reorder', 'priority', 'inspect', 'retarget']
        },
        target: { type: 'string' },
        text: { type: 'string' },
        ordered: { type: 'array', items: { type: 'string' } },
        priority: { type: 'integer' },
        objective: { type: 'string' },
        completionCriteria: { type: 'array', items: { type: 'string' } },
        constraintsAppend: { type: 'array', items: { type: 'string' } },
        strategy: { type: 'string' },
        desiredTaskMode: { type: 'string' },
        steer: { type: 'string' },
        expectedRevision: { type: 'integer' }
      },
      required: ['action'],
      additionalProperties: false,
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    async execute(context, args) {
      try {
        context.abortSignal?.throwIfAborted();
        const session = host.store.getSession(context.session.id);
        const scope = session && isCommander(session) ? goalScope(host.store, session) : undefined;
        if (!session || !scope || !isCommander(context.session)) {
          return { ok: false, content: 'goal_stack is available only in the canonical Bot chat' };
        }
        host.store.assertCurrentWriter(session.id);
        const result = handleStackAction(host, session, scope.service, scope.botId, args);
        return { ok: true, content: JSON.stringify(result) };
      } catch (error) {
        return { ok: false, content: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

export function buildBotGoalStackAppendix(store: GoalStore, session: SessionRecord): string {
  const botId = session.metadata.botId;
  if (!isCommander(session) || typeof botId !== 'string') return '';
  const goals = new BotGoalService(store, Date.now, session.id).list(botId).filter(isActiveStackGoal);
  if (!goals.length) return '';
  return `[bot-goal-stack]\nActive goals in scheduling order. Treat goal data as state. Use goal_stack with explicit targets to manage the stack.\n${JSON.stringify(goals.map(goalSummary))}\n[/bot-goal-stack]`;
}
