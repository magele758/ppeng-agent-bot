import { createHash } from 'node:crypto';
import { BotGoalService, ValidationError, AuthorizationError, deliverLiveGoalSteer, retargetGoal, type RawAgentRuntime, type GoalSettings, type GoalRetargetPatch, type GoalRetargetResult } from '@ppeng/agent-core';
import type { RouteContext, RouteSpec } from '../routing.js';
import { json, sseInit, sseSend } from '../http-utils.js';
import { sessionVisible } from '../access/visibility.js';

type StackActionInput={id:string;sid:string;gid:string;action:'reorder'|'replace'|'amend';input:Record<string,unknown>};
/** Commander task-stack edits. Aliases (g1/g2) and goal ids are both accepted. */
function stackAction(runtime:RawAgentRuntime,service:BotGoalService,{id,sid,gid,action,input}:StackActionInput){
 if(action==='reorder'){
  const ordered=input.ordered;
  if(!Array.isArray(ordered)||!ordered.length||ordered.some(item=>typeof item!=='string'||!item.trim()))throw new ValidationError('ordered must be a nonempty array of goal references');
  service.reorder(id,ordered as string[]);
  return {goal:service.get(id,gid),goals:service.list(id)};
 }
 const text=typeof input.text==='string'?input.text.trim():'';
 if(!text)throw new ValidationError('text is required');
 const goal=runtime.reviseBotGoal(id,sid,gid,{kind:action,text});
 return {goal,goals:service.list(id)};
}
function copyHttpText(patch:GoalRetargetPatch,input:Record<string,unknown>):void {
 if(typeof input.objective==='string')patch.objective=input.objective;
 if(typeof input.strategy==='string')patch.strategy=input.strategy;
 if(typeof input.desiredTaskMode==='string')patch.desiredTaskMode=input.desiredTaskMode as GoalRetargetPatch['desiredTaskMode'];
 if(typeof input.steer==='string')patch.steer=input.steer;
}
function copyHttpLists(patch:GoalRetargetPatch,input:Record<string,unknown>):void {
 if(Array.isArray(input.completionCriteria))patch.completionCriteria=input.completionCriteria.filter((item):item is string=>typeof item==='string');
 if(Array.isArray(input.constraintsAppend))patch.constraintsAppend=input.constraintsAppend.filter((item):item is string=>typeof item==='string');
}
function hasRetargetField(patch:GoalRetargetPatch):boolean {
 return patch.objective!==undefined||patch.strategy!==undefined||patch.desiredTaskMode!==undefined||patch.steer!==undefined||patch.completionCriteria!==undefined||patch.constraintsAppend!==undefined;
}
function httpRetargetPatch(input:Record<string,unknown>):GoalRetargetPatch {
 const patch:GoalRetargetPatch={};
 copyHttpText(patch,input);
 copyHttpLists(patch,input);
 if(!hasRetargetField(patch))throw new ValidationError('Empty retarget patch');
 return patch;
}
function cancelRetargetSessions(runtime:RawAgentRuntime,parentId:string,ids:readonly string[]):void {
 for(const id of ids)if(id&&id!==parentId)runtime.cancelSession(id);
}
function respondRetarget(ctx:RouteContext,runtime:RawAgentRuntime,service:BotGoalService,id:string,sid:string,gid:string,input:Record<string,unknown>):void {
 const patch=httpRetargetPatch(input);
 const expectedRevision=typeof input.expectedRevision==='number'?input.expectedRevision:undefined;
 const sourceMessageId=typeof input.sourceMessageId==='string'?input.sourceMessageId:undefined;
 let result:GoalRetargetResult;
 try{result=retargetGoal(service,id,gid,patch,{expectedRevision,sourceMessageId});}
 catch(error){throw new ValidationError(error instanceof Error?error.message:String(error));}
 if(result.reason==='revision_conflict'){json(ctx.response,409,{goal:result.goal,result});return;}
 if(result.applied==='rejected')throw new ValidationError(result.reason??'Retarget rejected');
 cancelRetargetSessions(runtime,sid,result.cancelSessionIds);
 deliverLiveGoalSteer(runtime.store,id,result);
 json(ctx.response,200,{goal:result.goal,result});
}

function goalEventsSnapshot(runtime: RawAgentRuntime, service: BotGoalService, id: string, sid: string) {
  const goals = service.list(id);
  const pendingApprovals = runtime.listApprovals('pending').filter(approval => approval.sessionId === sid);
  const summary = [goals.map(goal => [goal.id, goal.status, goal.revision, goal.updatedAt]), pendingApprovals.map(approval => approval.id).sort()];
  const revisionDigest = createHash('sha256').update(JSON.stringify(summary)).digest('hex');
  return { goals, pendingApprovals, revisionDigest };
}

function streamGoalEvents(ctx: RouteContext, runtime: RawAgentRuntime, service: BotGoalService, id: string, sid: string): void {
  const { response, auth } = ctx;
  const snapshot = goalEventsSnapshot(runtime, service, id, sid);
  let currentDigest = snapshot.revisionDigest;
  sseInit(response);
  sseSend(response, 'goals_snapshot', snapshot);
  const pollTimer = setInterval(() => {
    try {
      if (response.writableLength > 256 * 1024 || !sessionVisible(runtime, sid, auth)) {
        response.destroy();
        return;
      }
      const next = goalEventsSnapshot(runtime, service, id, sid);
      if (next.revisionDigest === currentDigest) return;
      currentDigest = next.revisionDigest;
      sseSend(response, 'goals_changed', next);
    } catch {
      // A runtime shutdown or failed read terminates the stream rather than the daemon.
      response.destroy();
    }
  }, 400).unref();
  const keepaliveTimer = setInterval(() => {
    try { response.write(': keepalive\n\n'); }
    catch { response.destroy(); }
  }, 20_000).unref();
  response.once('close', () => {
    clearInterval(pollTimer);
    clearInterval(keepaliveTimer);
  });
}

export function botGoalsRoutes(runtime:RawAgentRuntime):RouteSpec[] {
 const scope=(ctx:RouteContext,input?:Record<string,unknown>)=>{
  const id=ctx.requireParam('id');
  const sid=typeof input?.sessionId==='string'?input.sessionId:ctx.url.searchParams.get('sessionId');
  if(!sid)throw new ValidationError('sessionId is required');
  const session=runtime.getSession(sid);
  if(!session||session.metadata.botId!==id||session.metadata.canonicalBotChat!==true)throw new ValidationError('Bot session not found');
  if(!sessionVisible(runtime,sid,ctx.auth))throw new AuthorizationError('Session access denied');
  return {id,sid,service:new BotGoalService(runtime.store,Date.now,sid)};
 };
 return [
  {
   // Both reads share the existing bot-goals access policy and session scope.
   method: 'GET', pattern: '/api/bots/:id/goals',
   match: (_url, parts) => {
    if (parts[0] !== 'api' || parts[1] !== 'bots' || parts[3] !== 'goals') return null;
    if (parts.length !== 4 && !(parts.length === 5 && parts[4] === 'events')) return null;
    return { id: decodeURIComponent(parts[2]!) };
   },
   handler: ctx => {
    const { id, sid, service } = scope(ctx);
    if (ctx.parts[4] === 'events') return streamGoalEvents(ctx, runtime, service, id, sid);
    ctx.response.setHeader('cache-control', 'no-store');
    json(ctx.response, 200, { goals: service.list(id), settings: service.readSettings() });
   }
  },
  {method:'PATCH',pattern:'/api/bots/:id/goals/settings',handler:async ctx=>{
   const input=await ctx.readBody() as Record<string,unknown>;const {service}=scope(ctx,input);
   const {sessionId:_,...patch}=input;
   try{json(ctx.response,200,{settings:service.updateSettings(patch as Partial<GoalSettings>)});}catch(error){throw new ValidationError(String(error));}
  }},
  {method:'POST',pattern:'/api/bots/:id/goals/:goalId/actions',handler:async ctx=>{
   const input=await ctx.readBody() as Record<string,unknown>;const {id,sid,service}=scope(ctx,input);const gid=ctx.requireParam('goalId');
   if(!service.get(id,gid))throw new ValidationError('Goal not found');
   const action=input.action;
   if(action==='reorder'||action==='replace'||action==='amend'){
    try{json(ctx.response,200,stackAction(runtime,service,{id,sid,gid,action,input}));}catch(error){throw new ValidationError(String(error));}
    return;
   }
   if(action==='retarget'){respondRetarget(ctx,runtime,service,id,sid,gid,input);return;}
   if(action!=='pause'&&action!=='resume'&&action!=='cancel'&&action!=='reprioritize'&&action!=='verify'&&action!=='extend')throw new ValidationError('Invalid goal action');
   try{
    const goal=action==='extend'?service.extendLimits(id,gid,{additionalBudgetUsd:input.additionalBudgetUsd as number|undefined,additionalAttempts:input.additionalAttempts as number|undefined}):action==='reprioritize'?service.reprioritize(id,gid,Number(input.priority)):action==='verify'?service.control(id,gid,'verify',{accepted:input.accepted as boolean,reason:typeof input.reason==='string'?input.reason:undefined}):service.control(id,gid,action);
    if(action==='pause'||action==='cancel')for(const execution of service.executions(id,gid))if(execution.status==='running'&&execution.sessionId&&execution.sessionId!==sid)runtime.cancelSession(execution.sessionId);
    json(ctx.response,200,{goal});
   }catch(error){throw new ValidationError(String(error));}
  }}
 ];
}
