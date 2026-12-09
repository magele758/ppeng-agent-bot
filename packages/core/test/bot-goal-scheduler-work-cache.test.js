import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStateStore } from '../dist/storage.js';
import { BotGoalService } from '../dist/bots/goals/service.js';
import { goalNoticeVersion } from '../dist/bots/goals/runtime-host.js';
import { goalSchedulerWork } from '../dist/bots/goals/scheduler-work.js';

const STAMP_SQL = `SELECT COUNT(*) AS cnt, MAX(updated_at) AS maxAt, COALESCE(SUM(length(value_json)), 0) AS bytes
 FROM daemon_control WHERE key GLOB 'bot_goals:*' OR key GLOB 'bot.goal-notice:*'`;

function openStore(t) {
 const dir = mkdtempSync(join(tmpdir(), 'goal-work-cache-'));
 const path = join(dir, 'state.sqlite');
 const store = new SqliteStateStore(path);
 const peers = [];
 t.after(() => {
  for (const peer of peers) closeStore(peer);
  closeStore(store);
  rmSync(dir, { recursive: true, force: true });
 });
 return { path, store, peer() { const next = new SqliteStateStore(path); peers.push(next); return next; } };
}

function closeStore(store) {
 if (store.db.isOpen) store.db.close();
}

function snap(work) {
 return work.map(scope => ({
  botId: scope.botId,
  sessionId: scope.sessionId,
  active: scope.active,
  goalIds: [...scope.goalIds],
  runningOrDraining: [...scope.runningOrDraining],
 }));
}

function seedGoals(store) {
 const service = new BotGoalService(store, Date.now);
 const queued = service.create({ botId: 'b', sessionId: 's1', title: 'Queue', objective: 'Queue the work' });
 const running = service.create({ botId: 'b', sessionId: 's1', title: 'Run', objective: 'Run the work' });
 const claimed = service.claim('b', running.id, { strategy: 'direct' });
 const done = service.create({ botId: 'b', sessionId: 's2', title: 'Done', objective: 'Finish the work' });
 const paused = service.create({ botId: 'b', sessionId: 's3', title: 'Pause', objective: 'Pause the work' });
 service.control('b', paused.id, 'pause');
 const other = service.create({ botId: 'c', sessionId: 's1', title: 'Other', objective: 'Other work' });
 const state = store.getDaemonControl('bot_goals:b');
 const finished = state.goals.find(goal => goal.id === done.id);
 finished.status = 'completed';
 store.setDaemonControl('bot_goals:b', state);
 return { queued, running, claimed, done, paused, other };
}

function setGoalUpdatedAt(store, iso) {
 store.db.prepare(`UPDATE daemon_control SET updated_at = ? WHERE key GLOB 'bot_goals:*' OR key GLOB 'bot.goal-notice:*'`).run(iso);
}

function controlStamp(store) {
 return store.db.prepare(STAMP_SQL).get();
}

function countSql(store, fn) {
 const prepare = store.db.prepare.bind(store.db);
 const counts = { heavy: 0, stamp: 0 };
 store.db.prepare = (sql) => {
  const text = String(sql);
  if (text.includes('json_each')) counts.heavy += 1;
  if (text.includes('SUM(length(value_json))')) counts.stamp += 1;
  return prepare(sql);
 };
 try {
  return { value: fn(), counts };
 } finally {
  delete store.db.prepare;
 }
}

function mutateReturned(work) {
 work[0].goalIds.add('extra-goal');
 work[0].runningOrDraining.add('extra-running');
 work[0].active = false;
 work.push({ botId: 'z', sessionId: 'z', runningOrDraining: new Set(), goalIds: new Set(), active: true });
}

function putQueued(store, id) {
 store.setDaemonControl('bot_goals:b', {
  goals: [{
   id, botId: 'b', sessionId: 's1', title: 'Fix', objective: 'Fix',
   constraints: [], completionCriteria: ['Fix'], resources: [], priority: 0,
   revision: 1, status: 'queued', progress: '', evidence: [], budgetUsd: 1,
   costUsd: 0, attempts: 0, noProgress: 0,
   createdAt: '2020-01-01T00:00:00.000Z', updatedAt: '2020-01-01T00:00:00.000Z',
  }],
  executions: [], events: [], processed: [], fence: 1,
 });
}

function replaceStatus(store, from, to) {
 store.db.prepare(`UPDATE daemon_control SET value_json = replace(value_json, ?, ?) WHERE key GLOB 'bot_goals:*'`).run(`"status":"${from}"`, `"status":"${to}"`);
}

function pauseStoredGoal(store, botId, goalId) {
 const state = store.getDaemonControl(`bot_goals:${botId}`);
 const goal = state.goals.find(item => item.id === goalId);
 goal.status = 'paused';
 store.setDaemonControl(`bot_goals:${botId}`, state);
}

test('cached scheduler work matches a cold scan and ignores caller Set edits', (t) => {
 const { store } = openStore(t);
 const seeded = seedGoals(store);
 setGoalUpdatedAt(store, '2020-01-01T00:00:00.000Z');
 const first = goalSchedulerWork(store);
 const expected = [
  { botId: 'b', sessionId: 's1', active: true, goalIds: [seeded.queued.id, seeded.running.id], runningOrDraining: [seeded.running.id] },
  { botId: 'b', sessionId: 's2', active: false, goalIds: [seeded.done.id], runningOrDraining: [] },
  { botId: 'c', sessionId: 's1', active: true, goalIds: [seeded.other.id], runningOrDraining: [] },
 ];
 assert.equal(seeded.claimed.status, 'running');
 assert.deepEqual(snap(first), expected);
 mutateReturned(first);
 const watched = countSql(store, () => goalSchedulerWork(store));
 assert.deepEqual(snap(watched.value), expected);
 assert.equal(watched.counts.heavy, 0);
 assert.equal(watched.counts.stamp, 0);
 assert.equal(watched.value[0].goalIds.has('extra-goal'), false);
 assert.equal(watched.value[0].runningOrDraining.has('extra-running'), false);
 assert.equal(watched.value[0].active, true);
 assert.notEqual(first[0].goalIds, watched.value[0].goalIds);
 assert.notEqual(first[0].runningOrDraining, watched.value[0].runningOrDraining);
});

test('unrelated session and daemon_control writes reuse the cached projection', (t) => {
 const { store } = openStore(t);
 seedGoals(store);
 setGoalUpdatedAt(store, '2020-01-01T00:00:00.000Z');
 const before = snap(goalSchedulerWork(store));
 store.createSession({ title: 'noise', mode: 'chat', agentId: 'general' });
 store.setDaemonControl('lab.unrelated-setting', { enabled: false, n: 1 });
 const watched = countSql(store, () => goalSchedulerWork(store));
 assert.equal(watched.counts.heavy, 0);
 assert.equal(watched.counts.stamp, 1);
 assert.deepEqual(snap(watched.value), before);
});

test('bot_goals and goal-notice writes invalidate immediately', (t) => {
 const { store } = openStore(t);
 const seeded = seedGoals(store);
 setGoalUpdatedAt(store, '2020-01-01T00:00:00.000Z');
 const before = snap(goalSchedulerWork(store));
 const service = new BotGoalService(store, Date.now);
 service.control('b', seeded.queued.id, 'pause');
 const paused = snap(goalSchedulerWork(store));
 assert.deepEqual(paused[0].goalIds, [seeded.running.id]);
 assert.equal(paused.some(scope => scope.sessionId === 's3'), false);
 const done = store.getDaemonControl('bot_goals:b').goals.find(goal => goal.id === seeded.done.id);
 store.setDaemonControl(`bot.goal-notice:${seeded.done.id}`, goalNoticeVersion(done));
 const noticed = snap(goalSchedulerWork(store));
 assert.equal(noticed.some(scope => scope.goalIds.includes(seeded.done.id)), false);
 assert.deepEqual(before[1].goalIds, [seeded.done.id]);
});

test('same-millisecond same-length status flips do not reuse a fresh stamp', (t) => {
 const { store } = openStore(t);
 putQueued(store, 'g-same-ms');
 const fresh = new Date(Date.now() + 60_000).toISOString();
 setGoalUpdatedAt(store, fresh);
 const before = snap(goalSchedulerWork(store));
 const stampBefore = controlStamp(store);
 replaceStatus(store, 'queued', 'paused');
 const stampAfter = controlStamp(store);
 const watched = countSql(store, () => goalSchedulerWork(store));
 assert.deepEqual(stampAfter, stampBefore);
 assert.equal(watched.counts.heavy, 1);
 assert.deepEqual(before, [{ botId: 'b', sessionId: 's1', active: true, goalIds: ['g-same-ms'], runningOrDraining: [] }]);
 assert.deepEqual(snap(watched.value), []);
});

test('another connection invalidates through PRAGMA data_version', (t) => {
 const opened = openStore(t);
 const { store } = opened;
 const peer = opened.peer();
 const seeded = seedGoals(store);
 setGoalUpdatedAt(store, '2020-01-01T00:00:00.000Z');
 const before = snap(goalSchedulerWork(store));
 peer.createSession({ title: 'peer-noise', mode: 'chat', agentId: 'general' });
 peer.setDaemonControl('lab.peer-unrelated', { n: 2 });
 const reused = countSql(store, () => goalSchedulerWork(store));
 assert.equal(reused.counts.heavy, 0);
 assert.equal(reused.counts.stamp, 1);
 assert.deepEqual(snap(reused.value), before);
 pauseStoredGoal(peer, 'b', seeded.queued.id);
 const watched = countSql(store, () => goalSchedulerWork(store));
 assert.equal(watched.counts.heavy, 1);
 assert.equal(snap(watched.value)[0].goalIds.includes(seeded.queued.id), false);
 assert.equal(snap(watched.value)[0].goalIds.includes(seeded.running.id), true);
});
