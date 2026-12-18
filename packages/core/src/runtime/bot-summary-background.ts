import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { BOT_COMPRESSION_TIMEOUT_MS } from '../session/compact-summary-deadline.js';
import { claimSummaryLease, renewSummaryLease, summaryLeaseCurrent, releaseSummaryLease } from './bot-summary-lease.js';
import { createHash } from 'node:crypto';
import {
  adapterForWindowBudget,
  consumeUndocumentedUpstreamOverflow,
  getObservedUpstreamContextLimit,
  resolveBotWindowBudget
} from '../session/history/window.js';
import {
  BOT_OVERFLOW_FIT_RATIO,
  BOT_UNDOC_OVERFLOW_FIT_RATIO,
  isCanonicalBotChat
} from '../session/bot-compact-policy.js';
import { estimateMessageTokens } from '../model/token-estimate.js';
import { isContextOverflowError } from '../session/auto-compact.js';
import { isCompactionHookNotice } from '../turn/prepare-view.js';
import type { RunContext, SessionRecord } from '../types.js';
import type { SqliteStateStore } from '../storage.js';
import type { TraceEvent } from '../stores/trace.js';
import { compactDeletionPrompt } from '../memory/memory-projection.js';
import { autoCompactSession, simulateTrailingToolPrune, type CompactHost } from './compact-host.js';

type Replaced = { startSeq: number; endSeq: number };

function conversationalFold(host: CompactHost, id: string) {
  return host.store.foldMessages(id).filter((m) => !isCompactionHookNotice(m));
}

function fingerprint(host: CompactHost, id: string): string {
  const session = host.store.getSession(id);
  const adapter = session ? host.resolveContextAdapter?.(session) ?? host.resolveModelAdapter?.(session) ?? host.modelAdapter : host.modelAdapter;
  const budget = resolveBotWindowBudget(host.store, adapterForWindowBudget(host.store, id, adapter), host.turnShapeBySession.get(id));
  return createHash('sha256').update(JSON.stringify([budget, conversationalFold(host, id).map(m => [m.id, m.parts])])).digest('hex');
}

function walAdapterFingerprint(host: CompactHost, id: string): string {
  const session = host.store.getSession(id);
  const adapter = session ? host.resolveContextAdapter?.(session) ?? host.resolveModelAdapter?.(session) ?? host.modelAdapter : host.modelAdapter;
  return createHash('sha256')
    .update(JSON.stringify([adapter.name, adapter.modelName ?? '', session?.summary ?? '', conversationalFold(host, id).map(m => [m.id, m.parts])]))
    .digest('hex');
}

type Job = {
  store: object;
  lease?: string;
  pending?: Promise<void>;
  retryAt: number;
  dirty?: boolean;
  fingerprint?: string;
  endFingerprint?: string;
  walFingerprint?: string;
  endWalFingerprint?: string;
  controller?: AbortController;
  cancelled?: boolean;
  /** Result of the last finished run, for a forced compaction that waited on it. */
  outcome?: { replaced?: Replaced; failed: boolean; hadFit?: boolean; aggressiveOverflow?: boolean; overflowFailed?: boolean };
};
const stopped = new WeakSet<object>();
const jobs = new WeakMap<object, Map<string, Job>>();
const jobsByDbPath = new Map<string, Map<string, Job>>();

function sharedDbKey(store: object): string | undefined {
  const dbPath = (store as { dbPath?: unknown }).dbPath;
  if (typeof dbPath !== 'string') return undefined;
  const trimmed = dbPath.trim();
  if (!trimmed || trimmed === ':memory:' || trimmed.startsWith('file::memory:')) return undefined;
  try {
    return realpathSync(trimmed);
  } catch {
    return resolve(trimmed);
  }
}

function fallbackStoreKey(store: object): object {
  const db = (store as { db?: unknown }).db;
  return db && typeof db === 'object' ? db : store;
}

function sessionsFor(store: object, create = true): Map<string, Job> | undefined {
  const dbKey = sharedDbKey(store);
  if (dbKey) {
    let map = jobsByDbPath.get(dbKey);
    if (!map && create) {
      map = new Map();
      jobsByDbPath.set(dbKey, map);
    }
    return map;
  }
  const key = fallbackStoreKey(store);
  let map = jobs.get(key);
  if (!map && create) {
    map = new Map();
    jobs.set(key, map);
  }
  return map;
}

function getSessionJob(store: object, id: string): Job | undefined {
  return sessionsFor(store, false)?.get(id);
}

function setSessionJob(store: object, id: string, job: Job): void {
  sessionsFor(store, true)!.set(id, job);
}

function deleteSessionJob(store: object, id: string, expected?: Job): void {
  const dbKey = sharedDbKey(store);
  const map = dbKey ? jobsByDbPath.get(dbKey) : jobs.get(fallbackStoreKey(store));
  if (!map) return;
  if (expected && map.get(id) !== expected) return;
  map.delete(id);
  if (dbKey && map.size === 0) jobsByDbPath.delete(dbKey);
}

function latestCompactReplacement(store: SqliteStateStore, sessionId: string): Replaced | undefined {
  const row = store.db
    .prepare(
      `SELECT replaces_start AS startSeq, replaces_end AS endSeq
       FROM session_messages
       WHERE session_id = ? AND surface_op = 'replace' AND key = 'compact-summary'
       ORDER BY seq DESC LIMIT 1`
    )
    .get(sessionId) as { startSeq: number | null; endSeq: number | null } | undefined;
  if (typeof row?.startSeq === 'number' && typeof row?.endSeq === 'number') {
    return { startSeq: row.startSeq, endSeq: row.endSeq };
  }
  return undefined;
}

/**
 * Wait for `job.pending` to finish, OR abort and unblock immediately once `job`'s SQLite lease
 * expires (e.g. a background job hung inside `on_compact`/`pre_compact` under either real time
 * or a controlled clock). Returns `true` if the job settled cleanly, `false` on lease expiry.
 */
async function waitForJobOrLeaseExpiry(
  store: SqliteStateStore,
  id: string,
  job: Job
): Promise<boolean> {
  const pending = job.pending;
  if (!pending) return true;
  const leaseExpired = () =>
    Boolean(job.lease && !summaryLeaseCurrent(store, id, job.lease));
  if (leaseExpired()) {
    job.cancelled = true;
    job.controller?.abort(new Error('Summary lease expired'));
    return false;
  }
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const done = pending.then(
    () => { settled = true; return true; },
    () => { settled = true; return true; }
  );
  // The foreground caller is awaiting this poll even when the hung job has no active handles.
  const expiry = new Promise<boolean>((resolveExpiry) => {
    const check = () => {
      if (settled) return;
      if (leaseExpired()) {
        job.cancelled = true;
        job.controller?.abort(new Error('Summary lease expired'));
        resolveExpiry(false);
        return;
      }
      timer = setTimeout(check, 50);
    };
    timer = setTimeout(check, 50);
  });
  try {
    return await Promise.race([done, expiry]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function scheduleBotSummary(host: CompactHost, context: RunContext, force = false): void {
  if (stopped.has(host.store) || !isCanonicalBotChat(context.session)) return;
  const id = context.session.id;
  const key = 'bot.summaryAttempt:' + id;
  const inputFingerprint = fingerprint(host, id);
  const previous = host.store.getDaemonControl<{ fingerprint: string; retryAt: number }>(key);
  if (previous?.fingerprint === inputFingerprint && Date.now() < previous.retryAt && (!force || previous.retryAt !== Number.MAX_SAFE_INTEGER)) return;
  const existing = getSessionJob(host.store, id);
  const job: Job = existing ?? { store: host.store, retryAt: 0 };
  if (job.pending) { job.dirty ||= job.fingerprint !== inputFingerprint; return; }
  if (Date.now() < job.retryAt) return;
  const lease = claimSummaryLease(host.store, id);
  if (!lease) return;
  job.store = host.store;
  job.lease = lease;
  job.controller = new AbortController();
  job.cancelled = false;
  job.dirty = false;
  job.fingerprint = inputFingerprint;
  job.walFingerprint = walAdapterFingerprint(host, id);
  job.endWalFingerprint = undefined;
  setSessionJob(host.store, id, job);
  // Background work must not inherit a completed interactive writer lease.
  job.pending = host.store.runWithoutWriterScope(() => host.store.runWithoutMessageSource(() =>
    new Promise<void>(resolve => setImmediate(resolve)).then(async () => {
      if (job.controller!.signal.aborted) {
        job.pending = undefined;
        deleteSessionJob(host.store, id, job);
        releaseSummaryLease(host.store, id, lease);
        return;
      }
      let failed = false;
      let overflowFailed = false;
      let replaced: Replaced | undefined;
      const observed = { ...host, emitTrace(sessionId: string, event: Omit<TraceEvent, 'ts' | 'sessionId'>) {
        if (event.kind === 'compact_skipped' && ['summary_timeout', 'summary_failed', 'empty_summary'].includes(String(event.payload?.reason))) {
          failed = true;
          if (event.payload?.overflow === true || isContextOverflowError(String(event.payload?.message ?? ''))) {
            overflowFailed = true;
          }
        }
        host.emitTrace(sessionId, event);
      }};
      try {
        replaced = (await autoCompactSession(observed, context, {
          force,
          summaryTimeoutMs: BOT_COMPRESSION_TIMEOUT_MS,
          thresholdOnly: true,
          summarySignal: job.controller!.signal,
          summaryIsCurrent: () => !job.cancelled && !job.controller!.signal.aborted && summaryLeaseCurrent(host.store, id, lease),
          renewSummaryLease: () => !job.cancelled && !job.controller!.signal.aborted && renewSummaryLease(host.store, id, lease),
          onAfterWalCommit: () => {
            try {
              job.endFingerprint = fingerprint(host, id);
              job.endWalFingerprint = walAdapterFingerprint(host, id);
            } catch { /* Store may have closed. */ }
          }
        })).replaced;
      } catch (error) {
        failed = true;
        if (isContextOverflowError(error)) overflowFailed = true;
        host.emitTrace(id, { kind: 'compact_skipped', payload: { reason: 'background_failed', overflow: isContextOverflowError(error), message: String(error) } });
      } finally {
        job.pending = undefined;
        job.outcome = { replaced, failed, hadFit: false, overflowFailed };
        if (job.cancelled) deleteSessionJob(host.store, id, job);
        else if (failed) job.retryAt = Date.now() + 60_000;
        else deleteSessionJob(host.store, id, job);
        let leaseStillHeld = false;
        try {
          leaseStillHeld = summaryLeaseCurrent(host.store, id, lease);
          if (!job.cancelled && leaseStillHeld && (!job.dirty || failed)) {
            const committedFp = job.endFingerprint ?? job.fingerprint ?? fingerprint(host, id);
            host.store.setDaemonControl(key, { fingerprint: committedFp, retryAt: failed ? job.retryAt : Number.MAX_SAFE_INTEGER });
          }
        } catch { /* Store may have closed during shutdown. */ } finally {
          try { releaseSummaryLease(host.store, id, lease); } catch { /* Store may have closed. */ }
        }
        if (job.dirty && !failed && !job.cancelled && leaseStillHeld) scheduleBotSummary(host, context);
      }
    })
  ));
}

/** Same budget the send ceiling uses, so a forced compaction and the caller agree on what fits. */
function sendCeilingTokens(host: CompactHost, context: RunContext): number {
  const session = host.store.getSession(context.session.id) ?? context.session;
  const adapter = host.resolveContextAdapter?.(session) ?? host.resolveModelAdapter?.(session) ?? host.modelAdapter;
  return resolveBotWindowBudget(
    host.store,
    adapterForWindowBudget(host.store, session.id, adapter),
    host.turnShapeBySession.get(session.id)
  ).historyTokens;
}

async function viewFits(host: CompactHost, context: RunContext, fit: number | undefined): Promise<boolean> {
  if (fit === undefined) return true;
  const session = host.store.getSession(context.session.id) ?? context.session;
  const viewed = await host.prepareMessagesForModel(session, host.store.foldMessages(session.id));
  return estimateMessageTokens(viewed) <= fit;
}

async function computeEffectiveFit(
  host: CompactHost,
  session: SessionRecord,
  id: string,
  defaultFit: number,
  fitHistoryTokens: number | undefined,
  cap?: number
): Promise<number> {
  if (fitHistoryTokens !== undefined) return fitHistoryTokens;
  // Upstream overflow without a reported numeric limit can happen well below our declared window,
  // and oversized tool outputs can inflate `currentTokens`. Target both <= 50% of the rejected
  // view AND <= 75% of the post-prune view so a single retry clears tighter undocumented ceilings.
  const latestSession = host.store.getSession(id) ?? session;
  const folded = host.store.foldMessages(id);
  const currentTokens = estimateMessageTokens(await host.prepareMessagesForModel(latestSession, folded));
  const prunedCurrentTokens = estimateMessageTokens(
    await host.prepareMessagesForModel(latestSession, simulateTrailingToolPrune(folded))
  );
  const computed = Math.min(
    defaultFit,
    Math.max(1, Math.floor(currentTokens * BOT_UNDOC_OVERFLOW_FIT_RATIO)),
    Math.max(1, Math.floor(prunedCurrentTokens * BOT_OVERFLOW_FIT_RATIO))
  );
  return cap !== undefined ? Math.min(cap, computed) : computed;
}

function forcedSummaryMode(
  host: CompactHost,
  id: string,
  joined: Job | undefined,
  hadUndocumentedUpstreamOverflow: boolean,
  sawAggressiveOverflow: boolean
): 'summarize' | 'prune' | 'skip' {
  if (!joined) return 'summarize';
  const outcome = joined.outcome;
  const currentFp = fingerprint(host, id);
  const currentWalFp = walAdapterFingerprint(host, id);
  const sameState =
    joined.fingerprint === currentFp ||
    joined.endFingerprint === currentFp ||
    joined.walFingerprint === currentWalFp ||
    joined.endWalFingerprint === currentWalFp;
  if (!outcome?.failed || joined.cancelled || !sameState) return 'summarize';
  // A previous forced pass already tried summary and fit pruning on this state.
  if (outcome.hadFit && canReuseSummaryForOverflow(hadUndocumentedUpstreamOverflow, outcome, sawAggressiveOverflow)) {
    return 'skip';
  }
  // An unbounded background input overflow still allows bounded summarization and tight retry.
  return outcome.hadFit || !outcome.overflowFailed ? 'prune' : 'summarize';
}

function canReuseSummaryForOverflow(
  hadUndocumentedUpstreamOverflow: boolean,
  outcome: Job['outcome'],
  sawAggressiveOverflow: boolean
): boolean {
  return !hadUndocumentedUpstreamOverflow || Boolean(outcome?.aggressiveOverflow) || sawAggressiveOverflow;
}

function forcedSummaryBudget(
  host: CompactHost,
  context: RunContext,
  id: string,
  opts: { fitHistoryTokens?: number }
) {
  const session = host.store.getSession(id) ?? context.session;
  const actualAdapter =
    host.resolveContextAdapter?.(session) ?? host.resolveModelAdapter?.(session) ?? host.modelAdapter;
  const hadUndocumentedUpstreamOverflow = consumeUndocumentedUpstreamOverflow(host.store, id);
  const undocumentedOverflow =
    opts.fitHistoryTokens === undefined &&
    (hadUndocumentedUpstreamOverflow ||
      getObservedUpstreamContextLimit(host.store, id, actualAdapter) === undefined);
  const defaultFit = Math.floor(sendCeilingTokens(host, context) * BOT_OVERFLOW_FIT_RATIO);
  const computeFit = (cap?: number) => computeEffectiveFit(
    host, session, id, defaultFit, opts.fitHistoryTokens, cap
  );
  return { hadUndocumentedUpstreamOverflow, undocumentedOverflow, computeFit };
}

/**
 * Forced bot compaction (upstream overflow or a hard over-ceiling history).
 * Joins a running background/forced summary instead of racing it, acquires the
 * summary lease before compacting, and compacts in place so the caller sees `{ replaced }`.
 */
async function compactBotNow(
  host: CompactHost,
  context: RunContext,
  opts: { fitHistoryTokens?: number; keepRecent?: number }
): Promise<{ replaced?: Replaced }> {
  const id = context.session.id;
  const { hadUndocumentedUpstreamOverflow, undocumentedOverflow, computeFit } =
    forcedSummaryBudget(host, context, id, opts);
  // Capture any in-flight job synchronously before calculating the effective fit so a background
  // summary (in this runtime or another runtime sharing the same SQLite DB) that finishes, fails,
  // or spawns a `dirty` successor during that await still drains and participates in reuse/dedup.
  const initialRunning = getSessionJob(host.store, id);
  let initialPending = Boolean(initialRunning?.pending);
  let effectiveFit = await computeFit();
  const initialJob = initialPending ? initialRunning : undefined;
  let running = getSessionJob(host.store, id) ?? initialJob;
  let waitedReplaced: Replaced | undefined;
  let lastReplaced = initialJob?.outcome?.replaced;
  let sawAggressiveOverflow = Boolean(initialJob?.outcome?.aggressiveOverflow);
  let checkedReplaced: Replaced | undefined;
  let joinedAny = false;
  let rechecks = 0;
  const drainRunningJobs = async (): Promise<void> => {
    while (true) {
      const current = getSessionJob(host.store, id);
      if (!current) break;
      running = current;
      const wasPending = Boolean(current.pending);
      if (wasPending) {
        const settledCleanly = await waitForJobOrLeaseExpiry(host.store, id, current);
        if (!settledCleanly) {
          // Hung background job outlived its lease (e.g. stuck inside `on_compact`);
          // evict it so foreground can immediately claim the expired lease and recover.
          deleteSessionJob(host.store, id, current);
          if (running === current) running = undefined;
          break;
        }
      }
      if (current.outcome?.replaced) lastReplaced = current.outcome.replaced;
      if (current.outcome?.aggressiveOverflow) sawAggressiveOverflow = true;
      if (!wasPending) break;
    }
  };
  // Loop until NO in-process/shared-SQLite job is pending AND no concurrent WAL commit changed
  // history during `viewFits()`, with zero `await` gap right before `claimSummaryLease`.
  while (true) {
    if (running && (initialPending || running.pending)) {
      joinedAny = true;
      await drainRunningJobs();
      initialPending = false;
    }
    const outcome = running?.outcome;
    const settledReplaced = lastReplaced ?? outcome?.replaced;
    if (joinedAny && settledReplaced && settledReplaced !== checkedReplaced) {
      checkedReplaced = settledReplaced;
      const fpBeforeFit = fingerprint(host, id);
      // On an undocumented upstream overflow the true ceiling is unknown: a normal background
      // summary (without aggressiveOverflow) may drop below our guessed `effectiveFit` yet
      // still exceed the real upstream ceiling. Only short-circuit when the ceiling is known
      // or the awaited job already performed aggressive overflow compaction, AND neither new
      // history nor a late background job appeared while awaiting `viewFits()`.
      const fits =
        canReuseSummaryForOverflow(hadUndocumentedUpstreamOverflow, outcome, sawAggressiveOverflow) &&
        await viewFits(host, context, effectiveFit);
      const livePending = Boolean(getSessionJob(host.store, id)?.pending);
      const fpChanged = fingerprint(host, id) !== fpBeforeFit;
      if (fits && !livePending && !fpChanged) {
        return { replaced: settledReplaced };
      }
      if (livePending) {
        checkedReplaced = undefined;
        running = getSessionJob(host.store, id);
        continue;
      }
      if (fpChanged && rechecks < 4) {
        // Another background job may have already committed and removed itself from `sessions`
        // during `await viewFits()`; refresh `lastReplaced` from WAL and re-check live fit against
        // the SAME `effectiveFit` ceiling (do NOT halve `effectiveFit` using the newly compacted
        // view before testing whether it already satisfies the original target).
        rechecks += 1;
        checkedReplaced = undefined;
        const liveReplaced = latestCompactReplacement(host.store, id);
        if (liveReplaced) lastReplaced = liveReplaced;
        continue;
      }
      if (hadUndocumentedUpstreamOverflow && !outcome?.failed) {
        waitedReplaced = settledReplaced;
      }
      if (opts.fitHistoryTokens === undefined) {
        effectiveFit = await computeFit(effectiveFit);
      }
    }
    const lateRunning = getSessionJob(host.store, id);
    if (lateRunning?.pending) {
      running = lateRunning;
      continue;
    }
    break;
  }
  const mode = forcedSummaryMode(
    host, id, joinedAny ? running : undefined, hadUndocumentedUpstreamOverflow, sawAggressiveOverflow
  );
  if (mode === 'skip') return {};
  return runForcedSummary(host, context, id, {
    effectiveFit, keepRecent: opts.keepRecent, undocumentedOverflow, pruneOnly: mode === 'prune', waitedReplaced
  });
}

type ForcedSummaryOptions = {
  effectiveFit: number;
  keepRecent?: number;
  undocumentedOverflow: boolean;
  pruneOnly: boolean;
  waitedReplaced?: Replaced;
};

async function runForcedSummary(
  host: CompactHost,
  context: RunContext,
  id: string,
  options: ForcedSummaryOptions
): Promise<{ replaced?: Replaced }> {
  const { effectiveFit, undocumentedOverflow, pruneOnly, waitedReplaced } = options;
  const lease = claimSummaryLease(host.store, id);
  if (!lease) {
    host.emitTrace(id, { kind: 'compact_skipped', payload: { reason: 'lease_busy' } });
    return waitedReplaced ? { replaced: waitedReplaced } : {};
  }
  const job: Job = {
    store: host.store,
    lease,
    retryAt: 0,
    fingerprint: fingerprint(host, id),
    walFingerprint: walAdapterFingerprint(host, id),
    controller: new AbortController()
  };
  setSessionJob(host.store, id, job);
  let result: { replaced?: Replaced } = {};
  let failed = false;
  const observed: CompactHost = {
    ...host,
    emitTrace(sessionId, event) {
      if (
        event.kind === 'compact_skipped' &&
        ['summary_timeout', 'summary_failed', 'empty_summary'].includes(String(event.payload?.reason))
      ) {
        failed = true;
      }
      host.emitTrace(sessionId, event);
    }
  };
  const task = (async () => {
    try {
      result = await autoCompactSession(observed, context, {
        force: true,
        summaryTimeoutMs: BOT_COMPRESSION_TIMEOUT_MS,
        thresholdOnly: true,
        fitHistoryTokens: effectiveFit,
        keepRecent: options.keepRecent ?? (undocumentedOverflow ? 1 : undefined),
        compactPostUserWaves: undocumentedOverflow,
        pruneOnly,
        summarySignal: job.controller!.signal,
        summaryIsCurrent: () => !job.cancelled && !job.controller!.signal.aborted && summaryLeaseCurrent(host.store, id, lease),
        renewSummaryLease: () => !job.cancelled && !job.controller!.signal.aborted && renewSummaryLease(host.store, id, lease),
        onAfterWalCommit: () => {
          try {
            job.endFingerprint = fingerprint(host, id);
            job.endWalFingerprint = walAdapterFingerprint(host, id);
          } catch { /* Store may have closed. */ }
        }
      });
      if (result.replaced) {
        try {
          const committedFp = job.endFingerprint ?? fingerprint(host, id);
          host.store.setDaemonControl('bot.summaryAttempt:' + id, { fingerprint: committedFp, retryAt: Number.MAX_SAFE_INTEGER });
        } catch { /* WAL already updated; do not hide the successful compaction. */ }
      }
    } catch (error) {
      failed = true;
      host.emitTrace(id, { kind: 'compact_skipped', payload: { reason: 'summary_failed', message: String(error) } });
      result = {};
    } finally {
      job.pending = undefined;
      job.outcome = {
        replaced: result.replaced ?? waitedReplaced,
        failed,
        hadFit: true,
        aggressiveOverflow: undocumentedOverflow
      };
      deleteSessionJob(host.store, id, job);
      try { releaseSummaryLease(host.store, id, lease); } catch { /* Store may have closed. */ }
    }
  })();
  job.pending = task;
  await task;
  return result.replaced ? result : (waitedReplaced ? { replaced: waitedReplaced } : {});
}

export async function autoCompactForTurn(
  host: CompactHost,
  context: RunContext,
  opts?: { force?: boolean; fitHistoryTokens?: number; keepRecent?: number }
): Promise<{ replaced?: Replaced }> {
  const live = host.store.getSession(context.session.id) ?? context.session;
  const next = { ...context, session: live };
  const forced = compactDeletionPrompt(live.metadata).force ? { ...opts, force: true } : opts;
  if (!isCanonicalBotChat(live)) return autoCompactSession(host, next, forced);
  if (forced?.force !== true) {
    scheduleBotSummary(host, next);
    return {};
  }
  return compactBotNow(host, next, forced);
}

/** Stops a running background summary for this session and forgets its pending state. */
export async function cancelBotSummary(store: SqliteStateStore, sessionId: string): Promise<void> {
  const sessions = sessionsFor(store, false);
  const job = sessions?.get(sessionId);
  if (job) {
    job.cancelled = true;
    job.controller?.abort(new Error('Summary cancelled'));
    await job.pending;
    deleteSessionJob(store, sessionId, job);
  }
  try { store.deleteDaemonControl('bot.summaryAttempt:' + sessionId); } catch { /* Store may have closed. */ }
}

export function scheduleSummaryAfterTurn(host: CompactHost, context: RunContext, event: Omit<TraceEvent, 'ts' | 'sessionId'>): void {
  if (event.kind === 'turn_end') scheduleBotSummary(host, context);
}

export async function waitForBotSummary(store: object, sessionId: string): Promise<void> {
  let pending = sessionsFor(store, false)?.get(sessionId)?.pending;
  while (pending) {
    await pending;
    pending = sessionsFor(store, false)?.get(sessionId)?.pending;
  }
}

export async function stopBotSummaries(store: object): Promise<void> {
  stopped.add(store);
  const sessions = sessionsFor(store, false);
  const active = [...(sessions?.entries() ?? [])].filter(([, job]) => job.store === store);
  for (const [, job] of active) job.controller?.abort(new Error('Runtime shutting down'));
  await Promise.allSettled(active.map(([, job]) => job.pending));
  for (const [id, job] of active) deleteSessionJob(store, id, job);
}
