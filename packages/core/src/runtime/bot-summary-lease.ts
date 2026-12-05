import { randomUUID } from 'node:crypto';
import type { SqliteStateStore } from '../storage.js';

const key = (id: string) => `bot.summaryLease:${id}`;

export const SUMMARY_LEASE_TTL_MS = 75_000;

/** SQLite arbitration also covers two runtimes connected to the same state. */
export function claimSummaryLease(store: SqliteStateStore, id: string): string | undefined {
  const owner = randomUUID();
  const now = Date.now();
  const value = JSON.stringify({ owner, until: now + SUMMARY_LEASE_TTL_MS });
  const result = store.db.prepare(`INSERT INTO daemon_control(key,value_json,updated_at) VALUES(?,?,?)
    ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at
    WHERE json_extract(daemon_control.value_json,'$.until') <= ?`)
    .run(key(id), value, new Date(now).toISOString(), now);
  return result.changes ? owner : undefined;
}

/** Extend an active, un-expired summary lease owned by `owner` (never steals an expired/foreign lease). */
export function renewSummaryLease(
  store: SqliteStateStore,
  id: string,
  owner: string,
  ttlMs = SUMMARY_LEASE_TTL_MS
): boolean {
  const now = Date.now();
  const value = JSON.stringify({ owner, until: now + ttlMs });
  const result = store.db.prepare(
    `UPDATE daemon_control SET value_json=?, updated_at=?
     WHERE key=? AND json_extract(value_json,'$.owner')=? AND json_extract(value_json,'$.until') > ?`
  ).run(value, new Date(now).toISOString(), key(id), owner, now);
  return result.changes > 0;
}

/**
 * Explicitly take over the summary lease for a user-initiated `/new` compaction.
 * Any other runtime holding an older background lease observes `summaryLeaseCurrent() === false`
 * and aborts before publishing its stale summary into WAL.
 */
export function preemptSummaryLease(
  store: SqliteStateStore,
  id: string,
  ttlMs = SUMMARY_LEASE_TTL_MS
): string {
  const owner = randomUUID();
  const now = Date.now();
  const value = JSON.stringify({ owner, until: now + ttlMs });
  store.db.prepare(
    `INSERT INTO daemon_control(key,value_json,updated_at) VALUES(?,?,?)
     ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at`
  ).run(key(id), value, new Date(now).toISOString());
  return owner;
}

export function summaryLeaseCurrent(store: SqliteStateStore, id: string, owner: string): boolean {
  const lease = store.getDaemonControl<{ owner: string; until: number }>(key(id));
  return lease?.owner === owner && lease.until > Date.now();
}

export function releaseSummaryLease(store: SqliteStateStore, id: string, owner: string): void {
  store.db.prepare("DELETE FROM daemon_control WHERE key=? AND json_extract(value_json,'$.owner')=?").run(key(id), owner);
}
