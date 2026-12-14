import {SourceLedger} from '../learning/sources.js';
/**
 * Scheduler / cron / mailbox-wake host extracted from RawAgentRuntime.
 */

import { stampSessionWake, wakeFromSchedulerReason, expireDueUnattendedApprovals } from '../approval/unattended-approval.js';
import { isLabModuleActive, type ResolvedEditionProfile } from '../config/edition-profile.js';
import { RoutineRunStore, drainRoutineRuns, materializeRoutineOccurrences, repairRoutineOwnerSession } from '../cron/routine-runtime.js';
import { CronJobStore } from '../cron/cron-store.js';
import {
  DEFAULT_DAYDREAM_DAILY_AT,
  DEFAULT_DAYDREAM_TIMEZONE,
  daydreamLocalDate,
  daydreamLocalTime
} from '../daydream/settings.js';
import type { Logger } from '../logger.js';
import type { AutonomousScheduler } from '../services/autonomous-scheduler.js';
import type { SqliteStateStore } from '../storage.js';
import type { SessionRecord } from '../types.js';
import { idleTeammateAbortReason } from '../teams/executor.js';
import { tickDurableRecovery } from '../durable/recovery.js';
import { textPart } from './session-facade.js';

export interface SchedulerTickHost {
  store: SqliteStateStore;
  stateDir: string;
  repoRoot?: string;
  tools?: readonly import('../types.js').ToolContract<any>[];
  workspaceTx?: import('../durable/workspace-tx-manager.js').CompositeWorkspaceTxManager;
  log: Logger;
  cronStore: CronJobStore | undefined;
  setCronStore(store: CronJobStore): void;
  selfHeal: { processRuns(): Promise<void> };
  swarmExecutor: { tick(): Promise<unknown> };
  teamDagExecutor?: { tick(): Promise<unknown> };
  orchestrationEngine: { tick(): Promise<unknown> };
  autonomousScheduler: AutonomousScheduler;
  loadRoutineSkill?(name:string,sessionId:string):Promise<{content?:string;error?:string}>;
  runSession(sessionId: string): Promise<SessionRecord>;
  cancelSession?(sessionId: string): unknown;
  isSessionRunning?(sessionId: string): boolean;
  hasUnconfirmedEffects?(sessionId: string, startedAt: string): boolean;
}

export interface SchedulerTickOptions {
  /** Timer callers can release the tick while self-heal and recovery finish. */
  background?: boolean;
  /** The runtime's resolved profile for this tick. */
  edition?: ResolvedEditionProfile;
}

function hasSavedDaydreamWork(db: SqliteStateStore['db'], enabledBots: string[]): boolean {
  const tables = db.prepare(`
    SELECT name FROM sqlite_schema WHERE type = 'table'
    AND name IN ('bot_daydream_runs', 'bot_daydream_poll_outputs', 'daydream_knowledge_records')
  `).all().map((row) => row.name);
  const ids = JSON.stringify(enabledBots);
  if (tables.includes('bot_daydream_runs') && db.prepare(`
    SELECT 1 FROM bot_daydream_runs
    WHERE bot_id IN (SELECT value FROM json_each(?))
    AND json_extract(body, '$.status') IN ('queued', 'running', 'partial', 'failed')
    LIMIT 1
  `).get(ids)) return true;
  if (tables.includes('bot_daydream_poll_outputs') && db.prepare(`
    SELECT 1 FROM bot_daydream_poll_outputs
    WHERE status = 'pending' AND bot_id IN (SELECT value FROM json_each(?)) LIMIT 1
  `).get(ids)) return true;
  return tables.includes('daydream_knowledge_records') && Boolean(db.prepare(`
    SELECT 1 FROM daydream_knowledge_records
    WHERE bucket = 'policy' AND json_extract(value, '$.superBotId') IN (SELECT value FROM json_each(?))
    LIMIT 1
  `).get(ids));
}

/** Cold scheduler probe. Read existing rows without loading Daydream or installing its schema. */
export function shouldStartDaydream(store: SqliteStateStore, now = Date.now()): boolean {
  const bots = store.db.prepare(`
    SELECT bots.id,
      coalesce(json_extract(settings.value_json, '$.timezone'), json_extract(instance.value_json, '$'), ?) AS timezone,
      coalesce(json_extract(settings.value_json, '$.dailyAt'), ?) AS dailyAt,
      coalesce(json_extract(settings.value_json, '$.effectiveFrom'), bots.created_at) AS effectiveFrom
    FROM bots JOIN sessions ON sessions.id = bots.canonical_session_id
    LEFT JOIN daemon_control AS settings ON settings.key = 'bot_daydream:' || bots.id
    LEFT JOIN daemon_control AS instance ON instance.key = 'daydream.instanceTimezone'
    LEFT JOIN daemon_control AS legacy ON legacy.key = 'memory_settings'
    WHERE CASE WHEN settings.key IS NULL
      THEN coalesce(json_extract(legacy.value_json, '$.dreamerEnabled'), 1)
      ELSE json_extract(settings.value_json, '$.enabled') END = 1
  `).all(DEFAULT_DAYDREAM_TIMEZONE, DEFAULT_DAYDREAM_DAILY_AT) as {
    id: string; timezone: string; dailyAt: string; effectiveFrom: string;
  }[];
  if (!bots.length) return false;
  for (const { dailyAt, timezone, effectiveFrom } of bots) {
    if (daydreamLocalTime(now, timezone) >= dailyAt
      && daydreamLocalDate(Date.parse(effectiveFrom), timezone) < daydreamLocalDate(now, timezone)) return true;
  }
  return hasSavedDaydreamWork(store.db, bots.map(({ id }) => id));
}

/**
 * After a user prompt is already on an idle session, wake it the same way cron does:
 * background sessions join the scheduler queue; foreground sessions start `runSession`.
 * A non-idle session is left alone (no parallel run).
 */
export function startIdleSessionRun(
  host: {
    store: Pick<SqliteStateStore, 'enqueueSchedulerWake'> & {
      getSession?: SqliteStateStore['getSession'];
      updateSession?: SqliteStateStore['updateSession'];
    };
    log: Logger;
    runSession(sessionId: string): Promise<unknown>;
  },
  session: SessionRecord,
  reason: string
): boolean {
  if (session.status !== 'idle') return false;
  stampSessionWake(host.store, session.id, wakeFromSchedulerReason(reason));
  if (session.background) {
    host.store.enqueueSchedulerWake(session.id, reason);
    return true;
  }
  const fail = (err: unknown) => {
    const label =
      reason.startsWith('cron:') || reason.startsWith('routine:')
        ? 'cron session run failed'
        : 'idle session run failed';
    host.log.warn(label, {
      sessionId: session.id,
      reason,
      error: err instanceof Error ? err.message : String(err)
    });
  };
  try {
    void Promise.resolve(host.runSession(session.id)).catch(fail);
  } catch (err) {
    fail(err);
  }
  return true;
}

/** Tick due cron jobs: append prompt to owning session and enqueue a run. */
export async function tickCronJobs(host: SchedulerTickHost): Promise<number> {
  let cronStore = host.cronStore;
  if (!cronStore) {
    cronStore = new CronJobStore(host.stateDir);
    host.setCronStore(cronStore);
  }
  const due = cronStore.dueJobs();
  let n = 0;
  for (const job of due) {
    const session = host.store.getSession(job.sessionId) ?? repairRoutineOwnerSession(host,job);
    if (!session) {
      cronStore.update(job.id, { enabled: false });
      new RoutineRunStore(host.store).enqueue(job, job.nextRunAt ?? new Date().toISOString(), {status:'failed',error:'Owning conversation is missing'});
      continue;
    }
    const occurrences = materializeRoutineOccurrences(host, cronStore, job);
    n += occurrences.length;
  }
  await drainRoutineRuns(host);
  return n;
}

function schedulerStepError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function warnSchedulerStep(host: SchedulerTickHost, name: string, error: unknown): void {
  const log = host.log;
  if (!log) return;
  log.warn(`${name} tick failed`, { error: schedulerStepError(error) });
}

async function runSchedulerStep(host: SchedulerTickHost, name: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (error) {
    warnSchedulerStep(host, name, error);
  }
}

const selfHealInFlight = new WeakMap<SqliteStateStore, Promise<void>>();

function shouldTickSelfHeal(store: SqliteStateStore, edition?: ResolvedEditionProfile): boolean {
  if (!edition || isLabModuleActive(edition, 'self-heal')) return true;
  const autoStart = process.env.RAW_AGENT_SELF_HEAL_AUTO_START?.trim().toLowerCase();
  if (autoStart === '1' || autoStart === 'true' || autoStart === 'yes') return true;
  return Boolean(store.db.prepare(`
    SELECT 1 FROM self_heal_runs WHERE stopped = 0
    AND status IN ('pending', 'running_tests', 'fixing', 'tests_passed', 'merging', 'restart_pending')
    LIMIT 1
  `).get());
}

function tickSelfHeal(host: SchedulerTickHost, edition?: ResolvedEditionProfile): Promise<void> | undefined {
  const running = selfHealInFlight.get(host.store);
  if (running) return running;
  if (!shouldTickSelfHeal(host.store, edition)) return undefined;
  const work = runSchedulerStep(host, 'self-heal', () => host.selfHeal.processRuns())
    .finally(() => selfHealInFlight.delete(host.store));
  selfHealInFlight.set(host.store, work);
  return work;
}

function multiAgentSteps(store: SqliteStateStore, edition?: ResolvedEditionProfile): {
  swarm: number; teamDag: number; orchestration: number;
} {
  if (!edition || isLabModuleActive(edition, 'multi-agent')) {
    return { swarm: 1, teamDag: 1, orchestration: 1 };
  }
  return store.db.prepare(`
    SELECT EXISTS(SELECT 1 FROM swarm_runs WHERE status IN ('planning', 'running', 'reviewing')) AS swarm,
           EXISTS(SELECT 1 FROM team_plans WHERE status = 'running') AS teamDag,
           EXISTS(SELECT 1 FROM orchestration_runs WHERE status IN ('pending', 'running')) AS orchestration
  `).get() as { swarm: number; teamDag: number; orchestration: number };
}

export async function runScheduler(host: SchedulerTickHost, options: SchedulerTickOptions = {}): Promise<void> {
  expireDueUnattendedApprovals(host.store);
  const selfHeal = tickSelfHeal(host, options.edition);
  const { swarm, teamDag, orchestration } = multiAgentSteps(host.store, options.edition);
  if (swarm) await runSchedulerStep(host, 'swarm', () => host.swarmExecutor.tick());
  const teamDagExecutor = host.teamDagExecutor;
  if (teamDag && teamDagExecutor) {
    await runSchedulerStep(host, 'team-dag', () => teamDagExecutor.tick());
  }
  if (orchestration) await runSchedulerStep(host, 'orchestration', () => host.orchestrationEngine.tick());
  await runSchedulerStep(host, 'cron', () => tickCronJobs(host));
  const recovery = tickDurableRecovery(host);
  if (!options.background) await recovery;
  await runSchedulerStep(host, 'autonomous', () => host.autonomousScheduler.tick());
  if (!options.background) await selfHeal;
}

export async function ingestMailbox(store: SqliteStateStore, session: SessionRecord): Promise<void> {
  const pending = store.listMailbox(session.agentId, true);
  if (pending.length === 0) {
    return;
  }

  const delivered = pending.map((mail) => store.markMailRead(mail.id));
  const text = delivered
    .map((mail) => `[${mail.type}] from ${mail.fromAgentId}${mail.correlationId ? ` (${mail.correlationId})` : ''}: ${mail.content}`)
    .join('\n');

  const message=store.appendMessage(session.id, 'user', [textPart(`Inbox:\n${text}`)]);
  new SourceLedger(store).record(session.id,{kind:'event',ref:delivered.map(m=>m.id).join(','),messageId:message.id,label:'agent mailbox'});
}

export async function autoClaimTask(store: SqliteStateStore, session: SessionRecord): Promise<void> {
  if (session.mode !== 'teammate') {
    return;
  }

  const available = store
    .listTasks({ status: 'pending' })
    .find((task) => !task.ownerAgentId && task.blockedBy.length === 0);

  if (!available) {
    return;
  }

  store.updateTask(available.id, {
    ownerAgentId: session.agentId,
    status: 'in_progress',
    sessionId: session.id
  });
  store.appendMessage(
    session.id,
    'user',
    [textPart(`You auto-claimed task ${available.id}: ${available.title}\n${available.description}`)]
  );
}

export async function unblockDependentTasks(
  store: SqliteStateStore,
  completedTaskId: string
): Promise<void> {
  const tasks = store.listTasks();
  for (const task of tasks) {
    if (!task.blockedBy.includes(completedTaskId)) {
      continue;
    }

    const nextBlockedBy = task.blockedBy.filter((candidate) => candidate !== completedTaskId);
    const nextStatus = task.status === 'pending' ? 'pending' : nextBlockedBy.length === 0 ? 'pending' : task.status;
    store.updateTask(task.id, {
      blockedBy: nextBlockedBy,
      status: nextStatus
    });
  }
}

function lastSystemText(store: SqliteStateStore, sessionId: string): string {
  const messages = store.listMessages(sessionId);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== 'system') continue;
    return (message.parts ?? [])
      .map((part) => (part.type === 'text' ? part.text : ''))
      .filter((text) => text.length > 0)
      .join('\n');
  }
  return '';
}

function rememberIdleAbort(store: SqliteStateStore, session: SessionRecord): void {
  const reason = idleTeammateAbortReason(session, lastSystemText(store, session.id));
  if (!reason) return;
  if (idleTeammateAbortReason(session)) return;
  const metadata = session.metadata ?? {};
  store.updateSession(session.id, {
    metadata: {
      ...metadata,
      outcome: { kind: 'idle', reason },
      lastRunOutcome: { kind: 'idle', reason }
    }
  });
}

/** Swarm teammate is done when completed, or idle after at least one assistant/tool WAL turn. */
export function sessionTeammateFinished(store: SqliteStateStore, sessionId: string): boolean {
  const session = store.getSession(sessionId);
  if (!session) return false;
  if (session.status === 'completed') return true;
  if (session.status !== 'idle') return false;
  rememberIdleAbort(store, session);
  return store.hasAssistantOrToolMessage(sessionId);
}
