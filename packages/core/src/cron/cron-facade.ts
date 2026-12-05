import {resolveRoutineWorkLink} from './routine-work-link.js';
import { parseRoutineDeliveryPolicy } from './routine-delivery-policy.js';
import { getBotTask, type BotDeliverySource } from '../bots/bot-work.js';
import { createId } from '../id.js';
import { routineExpired } from './routine-deadline.js';
import { RoutineRunStore, drainRoutineRuns, type RoutineRuntimeHost, type RoutineRun } from './routine-runtime.js';
import { normalizeExpiresAt } from './routine-deadline.js';
import { AuthorizationError, NotFoundError, ValidationError } from '../errors.js';
import { resolveBotPrincipal, principalFromSession } from '../bots/bot-identity.js';
import { assertBotRoomTarget } from '../rooms/index.js';
import { openBot } from '../bots/bot-facade.js';
import type { SessionFacadeHost } from '../runtime/session-facade.js';
import type { CronJobRecord } from './cron-store.js';
import { CronJobStore } from './cron-store.js';
import { nextZonedCronRunAt, normalizeRoutineTimezone, parseCron5 } from './cron-next.js';
import { weekdayDaytimeSchedule } from './routine-default-schedule.js';
import { normalizeCiConclusions, parseEventScheduleValue } from './event-routine.js';
import type { RoutinePrecheck } from './routine-precheck.js';
import { assertCredentialEnvName } from '../secrets/credential-env.js';

export interface CreateCronJobInput {
  workLink?: unknown;
  deliveryPolicy?: unknown;
  sourceDelivery?: BotDeliverySource;
  name: string;
  prompt: string;
  onceAt?: string;
  expiresAt?: string | null;
  intervalMs?: number;
  timezone?: string;
  missedPolicy?: 'coalesce' | 'skip' | 'catch_up';
  userId?: string;
  tenantId?: string;
  /** 5-field cron. Omit when `event` is set. */
  cron?: string;
  /**
   * Event schedule, for example `github/push`, `slack/message`, `email/received`.
   * Event routines are not time-polled.
   */
  event?: string;
  /** Lab Secret Vault credential name, with legacy environment fallback. Never the secret itself. */
  secretEnv?: string;
  /** Empty array accepts every completed CI conclusion. */
  conclusions?: string[];
  sessionId?: string;
  botId?: string;
  /** Group that receives a non-empty completed result. The owning bot must be a member. */
  roomId?: string;
  enabled?: boolean;
  /** Script or predicate run before the model. Persisted on the routine. */
  precheck?: unknown;
}

export interface UpdateCronJobInput {
  workLink?: unknown;
  deliveryPolicy?: unknown;
  name?: string;
  prompt?: string;
  onceAt?: string;
  expiresAt?: string | null;
  intervalMs?: number;
  event?: string;
  secretEnv?: string;
  /** Empty array accepts every completed CI conclusion. */
  conclusions?: string[];
  timezone?: string;
  missedPolicy?: 'coalesce' | 'skip' | 'catch_up';
  cron?: string;
  enabled?: boolean;
  /** `null` clears the target room. */
  roomId?: string | null;
  /** `null` clears a saved precheck. */
  precheck?: unknown;
}

export interface ListCronJobsFilter {
  sessionId?: string;
  botId?: string;
  enabled?: boolean;
}

export interface CronFacadeHost extends SessionFacadeHost {
  stateDir: string;
  cronStore: CronJobStore | undefined;
  setCronStore(store: CronJobStore): void;
}

function normalizeName(raw: string): string {
  const name = raw.trim();
  if (!name) throw new ValidationError('name is required');
  if (name.length > 80) throw new ValidationError('name must be ≤ 80 characters');
  return name;
}

function normalizePrompt(raw: string): string {
  const prompt = raw.trim();
  if (!prompt) throw new ValidationError('prompt is required');
  if (prompt.length > 8000) throw new ValidationError('prompt must be ≤ 8000 characters');
  return prompt;
}

function normalizeCron(raw: string): string {
  const cron = raw.trim();
  parseCron5(cron);
  return cron;
}

function normalizeSecretEnv(raw: string): string {
  const name = raw.trim();
  assertCredentialEnvName(name);
  return name;
}

const MAX_PRECHECK_SOURCE = 4000;

export function parseRoutinePrecheck(raw: unknown): RoutinePrecheck {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ValidationError('precheck must be an object');
  }
  const kind = (raw as { kind?: unknown }).kind;
  const source = (raw as { source?: unknown }).source;
  if (kind !== 'script' && kind !== 'predicate') {
    throw new ValidationError('precheck.kind must be script or predicate');
  }
  if (typeof source !== 'string' || !source.trim()) {
    throw new ValidationError('precheck.source is required');
  }
  if (source.length > MAX_PRECHECK_SOURCE) {
    throw new ValidationError('precheck.source must be ≤ 4000 characters');
  }
  const mode = (raw as {mode?:unknown}).mode;
  if(mode !== undefined && mode !== 'strict' && mode !== 'compat') throw new ValidationError('Invalid precheck mode');
  return { kind, source: source.trim(), ...(mode ? {mode} : {}) };
}

export function ensureCronStore(host: CronFacadeHost): CronJobStore {
  if (!host.cronStore) {
    const store = new CronJobStore(host.stateDir);
    host.setCronStore(store);
    host.cronStore = store;
  }
  return host.cronStore;
}

export function listCronJobs(host: CronFacadeHost, filter?: ListCronJobsFilter): CronJobRecord[] {
  return ensureCronStore(host).list(filter);
}

export function getCronJob(host: CronFacadeHost, id: string): CronJobRecord {
  const job = ensureCronStore(host).get(id);
  if (!job) throw new NotFoundError('CronJob', id);
  return job;
}

function jobPrincipal(host:CronFacadeHost,job:CronJobRecord):ReturnType<typeof principalFromSession> {
 const session=host.store.getSession(job.sessionId);
 if(session)return principalFromSession(host.store,session);
 const raw=job.metadata.principal;
 if(raw&&typeof raw==='object'&&!Array.isArray(raw)&&typeof (raw as {userId?:unknown}).userId==='string'&&(raw as {userId:string}).userId.trim()){
  const tenant=(raw as {tenantId?:unknown}).tenantId;
  return {userId:(raw as {userId:string}).userId.trim(),...(typeof tenant==='string'&&tenant.trim()?{tenantId:tenant.trim()}:{})};
 }
 throw new AuthorizationError();
}
function resolveCronBinding(host:CronFacadeHost,input:CreateCronJobInput) {
 let sessionId=input.sessionId?.trim();let botId=input.botId?.trim();
 if(botId)sessionId=openBot(host,botId,resolveBotPrincipal(host.store,input)).sessionId;
 if(!sessionId)throw new ValidationError('sessionId or botId is required');
 const session=host.store.getSession(sessionId);if(!session)throw new NotFoundError('Session',sessionId);
 if(!botId&&typeof session.metadata.botId==='string')botId=session.metadata.botId;
 return {session,botId};
}
function normalizeMissedPolicy(value:string|undefined):NonNullable<CronJobRecord['missedPolicy']>{
 const policy=value??'coalesce';if(!['coalesce','skip','catch_up'].includes(policy))throw new ValidationError('invalid missedPolicy');return policy as NonNullable<CronJobRecord['missedPolicy']>;
}
function intervalSchedule(value:number):Pick<CronJobRecord,'scheduleKind'|'scheduleValue'|'nextRunAt'>{
 if(!Number.isInteger(value)||value<60000)throw new ValidationError('intervalMs must be >= 60000');
 return {scheduleKind:'every_ms',scheduleValue:String(value),nextRunAt:new Date(Date.now()+value).toISOString()};
}
function onceSchedule(value:string):Pick<CronJobRecord,'scheduleKind'|'scheduleValue'|'nextRunAt'>{
 const instant=Date.parse(value);if(!Number.isFinite(instant))throw new ValidationError('invalid onceAt');const at=new Date(instant).toISOString();return {scheduleKind:'once_at',scheduleValue:at,nextRunAt:at};
}
function eventSchedule(value:string):Pick<CronJobRecord,'scheduleKind'|'scheduleValue'|'nextRunAt'>{
 const event=parseEventScheduleValue(value);if(!event)throw new ValidationError('invalid event');return {scheduleKind:'event',scheduleValue:event,nextRunAt:undefined};
}
function isProvidedSchedule(value: unknown): boolean {
  return value !== undefined && value !== '';
}
function hasExplicitSchedule(input: Pick<CreateCronJobInput, 'cron' | 'event' | 'onceAt' | 'intervalMs'>): boolean {
  return [input.cron, input.event, input.onceAt, input.intervalMs].some(isProvidedSchedule);
}
function normalizeSchedule(input:Pick<CreateCronJobInput,'cron'|'event'|'onceAt'|'intervalMs'>,timezone:string):Pick<CronJobRecord,'scheduleKind'|'scheduleValue'|'nextRunAt'>{
 const selectors=[input.cron,input.event,input.onceAt,input.intervalMs].filter(isProvidedSchedule);
 if(selectors.length!==1)throw new ValidationError('choose exactly one schedule');
 if(input.onceAt!==undefined)return onceSchedule(input.onceAt);
 if(input.intervalMs!==undefined)return intervalSchedule(input.intervalMs);
 if(input.event!==undefined)return eventSchedule(input.event);
 const cron=normalizeCron(input.cron!);return {scheduleKind:'cron5',scheduleValue:cron,nextRunAt:nextZonedCronRunAt(cron,timezone).toISOString()};
}
function createScheduleOrDefault(input: Pick<CreateCronJobInput, 'cron' | 'event' | 'onceAt' | 'intervalMs'>, timezone: string): Pick<CronJobRecord, 'scheduleKind' | 'scheduleValue' | 'nextRunAt'> {
  if (hasExplicitSchedule(input)) return normalizeSchedule(input, timezone);
  return weekdayDaytimeSchedule(timezone);
}
export function createCronJob(host:CronFacadeHost,input:CreateCronJobInput):CronJobRecord {
 const name=normalizeName(input.name),prompt=normalizePrompt(input.prompt);
 const {session,botId}=resolveCronBinding(host,input);const timezone=normalizeRoutineTimezone(input.timezone);
 const schedule=createScheduleOrDefault(input,timezone);
 const principal=principalFromSession(host.store,session);
 const roomId=input.roomId?.trim();
 if(roomId)assertBotRoomTarget(host.store,roomId,botId,principal);
 const metadata:Record<string,unknown>={principal};
 if(input.workLink!=null)metadata.workLink=resolveRoutineWorkLink(host.store,session.id,input.workLink).link;
 if(input.deliveryPolicy!==undefined)metadata.deliveryPolicy=parseRoutineDeliveryPolicy(input.deliveryPolicy);
 if(input.sourceDelivery){
  if(typeof input.sourceDelivery.taskId!=='string'||!Number.isInteger(input.sourceDelivery.attempt))throw new ValidationError('Invalid source delivery');
  const source=getBotTask(host.store,principal,input.sourceDelivery.taskId);
  const version=source?.deliveryVersions?.find(v=>v.attempt===input.sourceDelivery!.attempt);
  if(!source||!version||version.executionStatus!=='completed'||source.targetBotId!==botId)throw new ValidationError('Completed source delivery for this bot not found');
  metadata.sourceDelivery={taskId:source.id,attempt:version.attempt};
  metadata.sourceReport=version.report;
 }

 if(botId)metadata.botId=botId;
 if(roomId)metadata.roomId=roomId;
 if(input.conclusions!==undefined)metadata.conclusions=normalizeCiConclusions(input.conclusions);
 if(input.precheck!=null){const {mode,...precheck}=parseRoutinePrecheck(input.precheck);metadata.precheck=precheck;metadata.precheckMode=mode??'strict';}
 if(schedule.scheduleKind==='event'){if(!input.secretEnv)throw new ValidationError('secretEnv required for event');metadata.secretEnv=normalizeSecretEnv(input.secretEnv);metadata.prompt=prompt;}
 return ensureCronStore(host).create({expiresAt:normalizeExpiresAt(input.expiresAt,schedule.scheduleKind),name,prompt,sessionId:session.id,agentId:session.agentId,timezone,missedPolicy:normalizeMissedPolicy(input.missedPolicy),ruleVersion:1,metadata,enabled:input.enabled!==false,...schedule});
}
function scheduleDeadlineIsStale(nextRunAt:string|undefined,now=Date.now()):boolean {
 const due=Date.parse(nextRunAt??'');
 return !Number.isFinite(due) || due<=now;
}
function refreshIntervalDeadline(current:CronJobRecord,patch:UpdateCronJobInput,next:Partial<CronJobRecord>):void {
 const now=Date.now();
 if(patch.enabled!==true || !scheduleDeadlineIsStale(current.nextRunAt,now))return;
 const ms=Number(current.scheduleValue);
 if(!Number.isFinite(ms) || ms<=0)return;
 next.nextRunAt=new Date(now+ms).toISOString();
 next.metadata={...current.metadata,...next.metadata,catchUpPlan:undefined};
}
function shouldRefreshCronDeadline(current:CronJobRecord,patch:UpdateCronJobInput):boolean {
 if(patch.timezone!==undefined)return true;
 return patch.enabled===true && scheduleDeadlineIsStale(current.nextRunAt);
}
function refreshExistingSchedule(current:CronJobRecord,patch:UpdateCronJobInput,next:Partial<CronJobRecord>,timezone:string):void {
 if(current.scheduleKind==='every_ms')refreshIntervalDeadline(current,patch,next);
 if(current.scheduleKind==='cron5' && shouldRefreshCronDeadline(current,patch)){
  next.nextRunAt=nextZonedCronRunAt(current.scheduleValue,timezone).toISOString();
 }
}
function bumpScheduleRule(current:CronJobRecord,patch:UpdateCronJobInput,next:Partial<CronJobRecord>):void {
 if(next.scheduleKind===undefined && patch.timezone===undefined)return;
 next.ruleVersion=(current.ruleVersion??1)+1;
 next.metadata={...current.metadata,catchUpPlan:undefined};
}
function replacementSchedule(patch:UpdateCronJobInput,timezone:string):Partial<CronJobRecord>{
 const selectors=[patch.cron,patch.onceAt,patch.intervalMs,patch.event].filter(value=>value!==undefined);
 if(selectors.length>1)throw new ValidationError('choose exactly one schedule');
 if(!selectors.length)return {};
 return normalizeSchedule(patch,timezone);
}
function schedulePatchChanges(current:CronJobRecord,patch:UpdateCronJobInput,next:Partial<CronJobRecord>):void {
 const timezone=next.timezone??current.timezone??'UTC';
 Object.assign(next,replacementSchedule(patch,timezone));
 bumpScheduleRule(current,patch,next);
 if(next.scheduleKind===undefined)refreshExistingSchedule(current,patch,next,timezone);
}
function schedulePatch(current:CronJobRecord,patch:UpdateCronJobInput):Partial<CronJobRecord>{
 const next:Partial<CronJobRecord>={};
 if(patch.timezone!==undefined)next.timezone=normalizeRoutineTimezone(patch.timezone);
 if(patch.missedPolicy!==undefined)next.missedPolicy=normalizeMissedPolicy(patch.missedPolicy);
 schedulePatchChanges(current,patch,next);
 return next;
}
function contentPatch(host:CronFacadeHost,current:CronJobRecord,patch:UpdateCronJobInput,next:Partial<CronJobRecord>):void {
 if(patch.name!==undefined)next.name=normalizeName(patch.name);
 if(patch.prompt!==undefined)next.prompt=normalizePrompt(patch.prompt);
 if(patch.enabled!==undefined)next.enabled=patch.enabled;
 const metadata={...(next.metadata??current.metadata)};
 if(patch.workLink!==undefined){delete metadata.workLinkStop;if(patch.workLink===null)delete metadata.workLink;else metadata.workLink=resolveRoutineWorkLink(host.store,current.sessionId,patch.workLink).link;}
 if(patch.deliveryPolicy!==undefined)metadata.deliveryPolicy=parseRoutineDeliveryPolicy(patch.deliveryPolicy);
 if(patch.conclusions!==undefined)metadata.conclusions=normalizeCiConclusions(patch.conclusions);
 if(patch.secretEnv!==undefined)metadata.secretEnv=normalizeSecretEnv(patch.secretEnv);
 if(patch.precheck!==undefined){if(patch.precheck===null){delete metadata.precheck;delete metadata.precheckMode;}else{const {mode,...precheck}=parseRoutinePrecheck(patch.precheck);metadata.precheck=precheck;if(mode)metadata.precheckMode=mode;}}
 if(patch.roomId!==undefined){
  if(patch.roomId===null)delete metadata.roomId;
  else {const roomId=patch.roomId.trim();if(!roomId)throw new ValidationError('roomId is required');const botId=typeof metadata.botId==='string'?metadata.botId:undefined;assertBotRoomTarget(host.store,roomId,botId,jobPrincipal(host,current));metadata.roomId=roomId;}
 }
 if((next.scheduleKind??current.scheduleKind)==='event'){
  if(typeof metadata.secretEnv!=='string')throw new ValidationError('secretEnv required for event');metadata.prompt=next.prompt??current.prompt;
 }
 next.metadata=metadata;
}
export function updateCronJob(host:CronFacadeHost,id:string,patch:UpdateCronJobInput):CronJobRecord {
 const current=getCronJob(host,id);const next=schedulePatch(current,patch);contentPatch(host,current,patch,next);
 if(patch.expiresAt!==undefined)next.expiresAt=normalizeExpiresAt(patch.expiresAt,next.scheduleKind??current.scheduleKind);
 else if(next.scheduleKind&&!['cron5','every_ms'].includes(next.scheduleKind))next.expiresAt=undefined;
 const updated=ensureCronStore(host).update(id,next);if(!updated)throw new NotFoundError('CronJob',id);return updated;
}

export function deleteCronJob(host: CronFacadeHost, id: string): void {
  getCronJob(host, id);
  ensureCronStore(host).remove(id);
}

/** Manual admission uses the normal serial worker and does not advance future triggers. */
export async function runCronJobNow(host: RoutineRuntimeHost, job: CronJobRecord): Promise<RoutineRun> {
  if (!job.enabled || routineExpired(job)) throw new ValidationError('Routine is paused or expired');
  const runs = new RoutineRunStore(host.store);
  const run = runs.enqueue(job, new Date().toISOString(), {key:createId('manual')});
  await drainRoutineRuns(host);
  return runs.get(run.id)!;
}
