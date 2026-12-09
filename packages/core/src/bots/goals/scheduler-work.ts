import type { SqliteStateStore } from '../../storage.js';
import { goalNoticeVersion } from './runtime-host.js';
import type { BotGoal } from './types.js';

type GoalRow = Pick<BotGoal, 'id' | 'sessionId' | 'status' | 'revision'> & {
 botId: string;
 blockedReason: string | null;
 receipt: string | null;
 running: number;
 drainingWait: number;
};

export interface GoalSchedulerWork {
 botId: string;
 sessionId: string;
 runningOrDraining: Set<string>;
 goalIds: Set<string>;
 active: boolean;
}

type GoalDb = SqliteStateStore['db'];
type DbRevision = { tc: number; dv: number };
type GoalStamp = { cnt: number; maxAt: string | null; bytes: number };
type CachedGoalWork = { tc: number; dv: number; stamp: GoalStamp; work: GoalSchedulerWork[] };

/** Per connection. Closed databases drop out of the map with their cache entry. */
const goalWorkCache = new WeakMap<object, CachedGoalWork>();
/** Same-millisecond same-length writes can share a stamp; never trust it inside this window. */
const STAMP_WINDOW_MS = 50;

const GOAL_WORK_SQL = `
 WITH active_executions AS MATERIALIZED (
  SELECT DISTINCT s.key AS snapshot, e.value ->> '$.goalId' AS goal_id,
         CASE WHEN e.value ->> '$.status' = 'interrupted' THEN e.value ->> '$.id' END AS detached_id
  FROM daemon_control AS s, json_each(s.value_json, '$.executions') AS e
  WHERE s.key GLOB 'bot_goals:*' AND (e.value ->> '$.status' = 'running'
     OR (e.value ->> '$.status' = 'interrupted' AND e.value ->> '$.commanderDetached' = 1))
 )
 SELECT substr(s.key, 11) AS botId, g.value ->> '$.sessionId' AS sessionId, g.value ->> '$.id' AS id,
        g.value ->> '$.status' AS status, g.value ->> '$.revision' AS revision, g.value ->> '$.blockedReason' AS blockedReason,
        json_extract(n.value_json, '$') AS receipt, r.goal_id IS NOT NULL AS running,
        (g.value ->> '$.draining' = 1 AND g.value ->> '$.wait' IS NOT NULL) AS drainingWait
 FROM daemon_control AS s, json_each(s.value_json, '$.goals') AS g
 LEFT JOIN active_executions AS r ON r.snapshot = s.key AND r.goal_id = g.value ->> '$.id'
  AND (r.detached_id IS NULL OR r.detached_id = g.value ->> '$.activeExecutionId')
 LEFT JOIN daemon_control AS n ON n.key = 'bot.goal-notice:' || (g.value ->> '$.id')
 WHERE s.key GLOB 'bot_goals:*'
`;

const GOAL_STAMP_SQL = `
 SELECT COUNT(*) AS cnt, MAX(updated_at) AS maxAt, COALESCE(SUM(length(value_json)), 0) AS bytes
 FROM daemon_control WHERE key GLOB 'bot_goals:*' OR key GLOB 'bot.goal-notice:*'
`;

function readDbRevision(db: GoalDb): DbRevision {
 const tc = db.prepare(`SELECT total_changes() AS tc`).get() as { tc: number };
 const dv = db.prepare(`PRAGMA data_version`).get() as { data_version: number };
 return { tc: tc.tc, dv: dv.data_version };
}

function readGoalControlStamp(db: GoalDb): GoalStamp {
 const row = db.prepare(GOAL_STAMP_SQL).get() as { cnt: number; maxAt: string | null; bytes: number };
 return { cnt: row.cnt, maxAt: row.maxAt, bytes: row.bytes };
}

function isRecentTimestamp(maxAt: string | null, now: number, windowMs: number): boolean {
 if (maxAt == null) return false;
 const at = Date.parse(maxAt);
 if (!Number.isFinite(at)) return true;
 return now - at <= windowMs;
}

function stampMatches(cached: GoalStamp, stamp: GoalStamp): boolean {
 return cached.cnt === stamp.cnt && cached.maxAt === stamp.maxAt && cached.bytes === stamp.bytes;
}

function cloneScope(scope: GoalSchedulerWork): GoalSchedulerWork {
 return {
  botId: scope.botId,
  sessionId: scope.sessionId,
  runningOrDraining: new Set(scope.runningOrDraining),
  goalIds: new Set(scope.goalIds),
  active: scope.active,
 };
}

function cloneWork(work: GoalSchedulerWork[]): GoalSchedulerWork[] {
 return work.map(cloneScope);
}

function revisionHit(cached: CachedGoalWork | undefined, rev: DbRevision): GoalSchedulerWork[] | undefined {
 if (!cached || cached.tc !== rev.tc || cached.dv !== rev.dv) return undefined;
 return cloneWork(cached.work);
}

function stampHit(cached: CachedGoalWork, stamp: GoalStamp, rev: DbRevision, now: number): GoalSchedulerWork[] | undefined {
 if (!stampMatches(cached.stamp, stamp) || isRecentTimestamp(stamp.maxAt, now, STAMP_WINDOW_MS)) return undefined;
 cached.tc = rev.tc;
 cached.dv = rev.dv;
 return cloneWork(cached.work);
}

function rowIsActive(row: GoalRow): boolean {
 return !!(row.running || row.drainingWait || row.status === 'waiting' || row.status === 'queued');
}

function needsNotice(row: GoalRow): boolean {
 const version = goalNoticeVersion(row);
 return version !== undefined && version !== row.receipt;
}

function rowCounts(row: GoalRow): boolean {
 return rowIsActive(row) || needsNotice(row);
}

function scopeFor(scopes: Map<string, GoalSchedulerWork>, row: GoalRow): GoalSchedulerWork {
 const key = JSON.stringify([row.botId, row.sessionId]);
 const existing = scopes.get(key);
 if (existing) return existing;
 const work: GoalSchedulerWork = {
  botId: row.botId, sessionId: row.sessionId, runningOrDraining: new Set(), goalIds: new Set(), active: false,
 };
 scopes.set(key, work);
 return work;
}

function absorbRow(work: GoalSchedulerWork, row: GoalRow): void {
 const active = rowIsActive(row);
 work.active ||= active;
 work.goalIds.add(row.id);
 if (row.running || row.drainingWait) work.runningOrDraining.add(row.id);
}

function foldGoalRows(rows: GoalRow[]): GoalSchedulerWork[] {
 const scopes = new Map<string, GoalSchedulerWork>();
 for (const row of rows) {
  if (!rowCounts(row)) continue;
  absorbRow(scopeFor(scopes, row), row);
 }
 return [...scopes.values()];
}

function scanGoalSchedulerWork(db: GoalDb): GoalSchedulerWork[] {
 return foldGoalRows(db.prepare(GOAL_WORK_SQL).all() as unknown as GoalRow[]);
}

function rememberGoalWork(db: GoalDb, rev: DbRevision, stamp: GoalStamp): GoalSchedulerWork[] {
 const work = scanGoalSchedulerWork(db);
 goalWorkCache.set(db, { tc: rev.tc, dv: rev.dv, stamp, work });
 return cloneWork(work);
}

/** Project only scheduling fields. Historical events, worker output and unrelated session metadata stay in SQLite. */
export function goalSchedulerWork(store: SqliteStateStore): GoalSchedulerWork[] {
 const db = store.db;
 const rev = readDbRevision(db);
 const cached = goalWorkCache.get(db);
 const hit = revisionHit(cached, rev);
 if (hit) return hit;
 const stamp = readGoalControlStamp(db);
 if (cached) {
  const stamped = stampHit(cached, stamp, rev, Date.now());
  if (stamped) return stamped;
 }
 return rememberGoalWork(db, rev, stamp);
}
