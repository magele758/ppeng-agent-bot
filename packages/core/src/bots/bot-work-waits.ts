import type {SqliteStateStore} from '../storage.js';
import type {SessionRecord} from '../types.js';
import type {DurableWait,WaitOwner} from '../waits/types.js';

type ResumeHost = {store:SqliteStateStore;runSession(id:string):Promise<unknown>;isSessionRunning?(id:string):boolean};

/** One processing task message for this chat. Revision is that task attempt. */
export function botWorkWaitOwner(store:SqliteStateStore,session:SessionRecord):WaitOwner|undefined {
 const taskId=session.metadata.botWorkTaskId;
 if(typeof taskId!=='string'||!taskId)return undefined;
 let rows:{id:string}[];
 try{rows=store.db.prepare("SELECT id FROM bot_work_messages WHERE session_id=? AND task_id=? AND kind='task' AND status='processing'").all(session.id,taskId) as {id:string}[];}
 catch{return undefined;}
 if(rows.length!==1)return undefined;
 const task=store.db.prepare('SELECT attempt FROM bot_work_tasks WHERE id=?').get(taskId) as {attempt?:unknown}|undefined;
 if(!task||typeof task.attempt!=='number')return undefined;
 const noted=session.metadata.botWorkTaskAttempt;
 if(typeof noted==='number'&&noted!==task.attempt)return undefined;
 const botId=session.metadata.botId;
 return {kind:'bot_work',id:taskId,revision:task.attempt,sessionId:session.id,scopeSessionId:session.id,...(typeof botId==='string'?{botId}:{})};
}

/** Missing or unfinished wait is not a completed task. */
export function botWorkDurableWaitHolding(store:SqliteStateStore,session:SessionRecord):boolean {
 const flag=session.metadata.botWorkDurableWait;
 if(typeof flag!=='string'||!flag)return false;
 try{
  const row=store.db.prepare('SELECT payload FROM agent_waits WHERE id=?').get(flag) as {payload?:string}|undefined;
  if(!row?.payload)return true;
  const status=JSON.parse(String(row.payload))?.status;
  return status!=='consumed'&&status!=='expired'&&status!=='cancelled';
 }catch{return true;}
}

const waitStatusIndexed=new WeakSet<object>();

type WaitChecker={
 check(id:string):DurableWait;
 consume(id:string,action:(wait:DurableWait)=>void):boolean;
};

/** Idempotent status index. A read-only or not-yet-created table must not fail the tick. */
function ensureAgentWaitStatusIndex(db:SqliteStateStore['db']):void {
 if(waitStatusIndexed.has(db))return;
 try{
  db.exec('CREATE INDEX IF NOT EXISTS idx_agent_wait_status ON agent_waits(status)');
  waitStatusIndexed.add(db);
 }catch{/* read-only database, or agent_waits is not created yet */}
}

function activeWaitPayloads(db:SqliteStateStore['db']):{payload?:unknown}[] {
 ensureAgentWaitStatusIndex(db);
 try{return db.prepare("SELECT payload FROM agent_waits WHERE status IN ('waiting', 'ready', 'blocked')").all() as {payload?:unknown}[];}
 catch{return [];}
}

function botWorkOwnerSessionId(payload:unknown):string|undefined {
 try{
  const owner=JSON.parse(String(payload))?.owner;
  if(owner?.kind==='bot_work'&&typeof owner.sessionId==='string'&&owner.sessionId)return owner.sessionId;
 }catch{return undefined;}
 return undefined;
}

/** Sessions that own a non-terminal bot_work wait. One indexed read; no sessions scan. */
function parkedBotWorkSessionIds(db:SqliteStateStore['db']):string[] {
 const ids=new Set<string>();
 for(const row of activeWaitPayloads(db)){
  const sessionId=botWorkOwnerSessionId(row.payload);
  if(sessionId)ids.add(sessionId);
 }
 return [...ids];
}

function idleParkedSession(host:ResumeHost,sessionId:string):SessionRecord|undefined {
 const session=host.store.getSession(sessionId);
 if(!session||host.isSessionRunning?.(session.id))return undefined;
 if(session.status==='running'&&host.store.isSessionWriterLive(session.id))return undefined;
 return session;
}

function metadataWaitId(session:SessionRecord):string|undefined {
 const waitId=session.metadata.botWorkDurableWait;
 if(typeof waitId!=='string'||!waitId)return undefined;
 return waitId;
}

function readyBotWorkWait(waits:WaitChecker,waitId:string,sessionId:string):DurableWait|undefined {
 try{
  const wait=waits.check(waitId);
  if(wait.status!=='ready')return undefined;
  if(wait.owner.kind!=='bot_work'||wait.owner.sessionId!==sessionId)return undefined;
  return wait;
 }catch{return undefined;}
}

function matchingTaskId(session:SessionRecord,wait:DurableWait):string|undefined {
 const taskId=session.metadata.botWorkTaskId;
 if(typeof taskId!=='string'||taskId!==wait.owner.id)return undefined;
 return taskId;
}

function taskStillRunning(host:ResumeHost,taskId:string,revision:number):boolean {
 const task=host.store.db.prepare('SELECT attempt,status FROM bot_work_tasks WHERE id=?').get(taskId) as {attempt?:unknown;status?:unknown}|undefined;
 if(!task||task.status!=='running')return false;
 return task.attempt===revision;
}

function processingTaskMessage(host:ResumeHost,sessionId:string,taskId:string):boolean {
 return Boolean(host.store.db.prepare("SELECT 1 FROM bot_work_messages WHERE session_id=? AND task_id=? AND kind='task' AND status='processing' LIMIT 1").get(sessionId,taskId));
}

function consumeParkedBotWork(host:ResumeHost,waits:WaitChecker,sessionId:string,waitId:string):boolean {
 return waits.consume(waitId,current=>{
  host.store.appendMessage(sessionId,'user',[{type:'text',text:'[wait resumed] '+JSON.stringify({source:current.spec.source,ref:current.spec.ref,observation:current.observation})}]);
  const fresh=host.store.getSession(sessionId);
  if(!fresh)return;
  const metadata={...fresh.metadata};
  delete metadata.botWorkDurableWait;
  delete metadata.agentWaitId;
  host.store.updateSession(sessionId,{status:'idle',metadata});
 });
}

function claimReadyBotWork(host:ResumeHost,waits:WaitChecker,session:SessionRecord,waitId:string):boolean {
 const wait=readyBotWorkWait(waits,waitId,session.id);
 if(!wait)return false;
 const taskId=matchingTaskId(session,wait);
 if(!taskId||!taskStillRunning(host,taskId,wait.owner.revision))return false;
 if(!processingTaskMessage(host,session.id,taskId))return false;
 return consumeParkedBotWork(host,waits,session.id,waitId);
}

async function resumeOneParkedBotWork(host:ResumeHost,waits:WaitChecker,sessionId:string):Promise<void> {
 const session=idleParkedSession(host,sessionId);
 if(!session)return;
 const waitId=metadataWaitId(session);
 if(!waitId)return;
 if(claimReadyBotWork(host,waits,session,waitId))await host.runSession(session.id);
}

async function resumeBotWorkSessions(host:ResumeHost,sessionIds:string[]):Promise<void> {
 const {DurableWaitStore}=await import('../waits/store.js');
 const waits=new DurableWaitStore(host.store);
 for(const id of sessionIds)await resumeOneParkedBotWork(host,waits,id);
}

export async function resumeParkedBotWork(host:ResumeHost):Promise<void> {
 const sessionIds=parkedBotWorkSessionIds(host.store.db);
 if(sessionIds.length===0)return;
 await resumeBotWorkSessions(host,sessionIds);
}
