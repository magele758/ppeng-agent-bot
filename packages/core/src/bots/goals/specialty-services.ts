import type { SqliteStateStore } from '../../storage.js';
import type { SessionRecord, ToolContract, SelfHealTestPreset } from '../../types.js';
import type { SelfHealScheduler } from '../../self-heal/self-heal-scheduler.js';
import { inheritBotIdentityMetadata } from '../../memory/bot-memory-scope.js';
import { inheritBotAllowlists, inheritModelOverride, childPermissionMode } from '../../runtime/spawn-policy.js';
import { goalScope } from './runtime-host.js';
import type { BotGoal } from './types.js';

export interface SpecialtyServices {
  store: SqliteStateStore;
  selfHeal: SelfHealScheduler;
  cancelSession(id: string): void;
  isRunning(id: string): boolean;
}
export function selfHealPresetForTask(task:string):SelfHealTestPreset {
  if (/\be2e\b|playwright|端到端/i.test(task)) return 'e2e';
  if (/\bregression\b|回归/i.test(task)) return 'regression';
  if (/\bremote\b|远程测试/i.test(task)) return 'remote';
  if (/\bci\b|持续集成/i.test(task)) return 'ci';
  if (/\bbuild\b|编译|构建/i.test(task)) return 'build';
  return 'unit';
}
function recordStart(store:SqliteStateStore,session:SessionRecord,goalId:string,executionId:string,source:string,reference:string,work?:{revision:number;fence:number}):void {
  const live=store.getSession(session.id)!;
  const waits=Array.isArray(live.metadata.botGoalAuthorizedWaits)?live.metadata.botGoalAuthorizedWaits:[];
  store.updateSession(live.id,{metadata:{...live.metadata,
    botGoalAuthorizedWaits:[...waits.filter(wait=>wait.executionId!==executionId),{goalId,executionId,source,correlationId:reference,...(work?{revision:work.revision,fence:work.fence}:{})}],
    botGoalCheckpoint:{kind:'waiting',summary:`${source} ${reference} started; verify the result before completing`,wait:{source,correlationId:reference}}
  }});
  const scope=goalScope(store,live)!;
  scope.service.updateExecution(scope.botId,executionId,{runRef:`${source}:${reference}`,safeToRetry:false});
}
export function createGoalSelfHealTool(host: Pick<SpecialtyServices, 'store' | 'selfHeal'>): ToolContract {
  return {
    name: 'goal_self_heal_start',
    description: 'Start the existing test/fix worktree lifecycle for the assigned Bot goal. Selects the requested test preset automatically (unit by default); retains the Bot permissions and specialist constraints. Does not merge, push, restart or grant external CLI access.',
    inputSchema: {type:'object',properties:{},additionalProperties:false},
    approvalMode: 'always', sideEffectLevel: 'system',
    async execute(context) {
      const session = host.store.getSession(context.session.id);
      const scope = session && goalScope(host.store, session);
      const goal = scope && scope.service.get(scope.botId, String(session!.metadata.botGoalId));
      const execution = goal && scope!.service.executions(scope!.botId, goal.id).find(e => e.id === goal.activeExecutionId);
      if (!session || !scope || !goal || goal.status !== 'running' || !execution || execution.sessionId !== session.id || execution.goalRevision !== goal.revision || execution.leaseUntil <= Date.now()) return {ok:false,content:'No current authorized goal execution'};
      const key = `bot.goal-self-heal:${execution.id}`;
      const existing = host.store.getDaemonControl<string>(key);
      if (existing) return {ok:true,content:JSON.stringify(host.selfHeal.getRun(existing))};
      const run = host.store.transaction(() => {
        const run = host.selfHeal.startRun({testPreset:selfHealPresetForTask(goal.objective),maxFixIterations:5,autoMerge:false,autoRestartDaemon:false,allowExternalAiTools:false,agentId:'self-healer'});
        host.store.setDaemonControl(key,run.id);
        host.store.setDaemonControl(`bot.goal-self-heal-owner:${run.id}`, {
          parentSessionId:session.id, objective:goal.objective, constraints:goal.constraints,
          metadata:{...inheritBotAllowlists(session.metadata),...inheritModelOverride(session.metadata),...inheritBotIdentityMetadata(session,host.store),
            permissionMode:childPermissionMode(session.metadata),botId:scope.botId,botGoalId:goal.id,botGoalScopeSessionId:scope.sessionId,
            botGoalWorker:true,botGoalWorkerRevision:goal.revision,botGoalWorkerExecutionId:execution.id,botGoalWorkerFence:execution.fence}
        });
        recordStart(host.store,session,goal.id,execution.id,'self_heal',run.id,{revision:goal.revision,fence:execution.fence});
        return run;
      });
      return {ok:true,content:JSON.stringify(run)};
    }
  };
}

/** Called only for references already authenticated against the dispatch ledger. */
export function specialtyStatus(host: SpecialtyServices, parent: SessionRecord, goal: BotGoal): {status:string;evidence:string[];draining?:boolean} {
  const wait=goal.wait!;
  if (wait.source === 'self_heal') {
    const owner=host.store.getDaemonControl<{metadata:Record<string,unknown>}>(`bot.goal-self-heal-owner:${wait.correlationId}`);
    if (owner?.metadata.botGoalId !== goal.id || owner.metadata.botGoalScopeSessionId !== parent.id) return {status:'unauthorized',evidence:[]};
    const run=host.selfHeal.getRun(wait.correlationId);
    if (!run) return {status:'unknown',evidence:[]};
    return {status:run.stopped?'cancelled':run.status,evidence:[JSON.stringify(run)],draining:host.selfHeal.isRunInFlight(run.id)||Boolean(run.sessionId && host.isRunning(run.sessionId))};
  }
  return {status:'unsupported',evidence:[]};
}
export async function cancelSpecialty(host: SpecialtyServices, parent: SessionRecord, goal: BotGoal): Promise<boolean> {
  const state=specialtyStatus(host,parent,goal);
  if (state.status==='unauthorized'||state.status==='unsupported') return false;
  if (goal.wait!.source==='self_heal') {
    const run=host.selfHeal.getRun(goal.wait!.correlationId);
    if (!run) return false;
    if (!['completed','failed','stopped'].includes(run.status)) host.selfHeal.stopRun(run.id);
    if (run.sessionId) host.cancelSession(run.sessionId);
    return !host.selfHeal.isRunInFlight(run.id) && (!run.sessionId || !host.isRunning(run.sessionId));
  }
  return false;
}
