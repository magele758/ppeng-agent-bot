import { appendFile, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import type { Dirent, Stats } from 'node:fs';
import { join } from 'node:path';
import type { EventBufferRepository } from '../storage/interfaces.js';

/** Rotate `events.jsonl` once it reaches this size. `0` disables rotation. */
export const DEFAULT_TRACE_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_TRACE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

export type TraceEventKind =
  | 'bypass_approval_error'
  | 'bypass_approval_released'
  /** A person approved or rejected a pending tool approval */
  | 'approval_decision'
  /** Command hardline refused a tool call before it ran */
  | 'command_hardline_denied'
  | 'turn_start'
  | 'request_prefix'
  | 'turn_end'
  /** Model output cut off by a token cap (finish_reason length / max_tokens); content is incomplete */
  | 'turn_truncated'
  | 'tool_start'
  | 'tool_end'
  /** Parent session recorded a child session another trajectory can be opened for */
  | 'child_session'
  | 'model_error'
  /** Global fallback chain switched this turn to the next configured model */
  | 'model_fallback'
  /** Fallback chain ran out of models; the first error is rethrown */
  | 'model_fallback_exhausted'
  | 'compact'
  | 'compact_skipped'
  | 'cancel'
  | 'stale_writer_rejected'
  /** load_skill 是否在当轮 routing shortlist 内（用于观测漏召回 / 误选） */
  | 'skill_load'
  /** search_skills ranked the catalog */
  | 'skill_search'
  | 'otel_proxy'
  /** refusal-preservation guard fired: prior refusal + redirect detected */
  | 'refusal_preservation'
  /** Session loop guard: repetition, tool failures, or same tool-call content streak */
  | 'recovery_abort'
  /** Loop guard would abort but AdvisoryGrace consumed a budget slot */
  | 'recovery_advisory'
  /** RiskEngine enqueued a multi-signal advisory */
  | 'risk_advisory'
  /** Goal completion verdict at soft-complete: session goal gate or Bot goal judge (see payload.source) */
  | 'goal_eval'
  /** How a Bot chat message was classified, and why it was not turned into goal work */
  | 'goal_intake'
  /** Soft-stop check of a Bot turn that no goal owns */
  | 'finish_check'
  /** A wake registered for a promise to report later fired or was dropped */
  | 'finish_wake'
  /** Evolving: background reviewer persisted a case */
  | 'evolving_case'
  /** Evolving: shadow coach injected advisory */
  | 'evolving_coach'
  /** Prompt-cache toolset fingerprint drifted mid-session */
  | 'prompt_cache_bust'
  /** Intra-turn stream watchdog: output degenerated into repetition */
  | 'repetition_abort'
  /** Consecutive reasoning-only / empty turns (no tool call, no text) */
  | 'reasoning_spin_abort'
  /** Per-turn micro-compact shrank older tool results in place */
  | 'micro_compact'
  /** Provider reported cumulative prompt tokens; normalized to this turn's share */
  | 'usage_cumulative_split'
  /** Working log entry appended (compact anchor / step outcome) */
  | 'working_log_append'
  /** Optional post-fold history budget dropped seqs (never silent) */
  | 'fold_budget_drop'
  /** Timed bot-startup slice. Payload is phase, scope, durationMs, and counts only — never message text. `ready` adds slowest and a phase map. */
  | 'startup_phase'
  /** Ordinary-session request still exceeds 20% of the context window */
  | 'request_over_budget'
  /** Capability Registry: card registered / upserted */
  | 'capability_register'
  /** Capability Registry: trust or binding state change */
  | 'capability_state_change'
  /** Tailscale inventory probe produced candidate cards */
  | 'capability_tailscale_inventory'
  /** Tool Search / load_capability_tool disclosure */
  | 'capability_tool_search'
  /** CBOM schema pin mismatch blocked execution */
  | 'capability_pin_fail'
  /** Programmatic Tool Composition cell lifecycle */
  | 'ptc_cell'
  /** Read-only tool invoked from inside a PTC cell */
  | 'ptc_hook'
  /** Harvested a PTC cell / explicit code as a named dyn-tool */
  | 'dyn_tool_save'
  /** propose_tool fixture run (active or draft) */
  | 'dyn_tool_propose'
  /** skill_propose queued a proposal for human review */
  | 'skill_propose'
  /** Turn-tail user note nudging the model to consider skill_propose */
  | 'skill_propose_reminder'
  /** resolveTurnTools unioned hydrated dyn-tools this turn */
  | 'dyn_tool_hydrate'
  /** Dynamic tool marked retired */
  | 'dyn_tool_retire'
  /** Dynamic tool scope promotion */
  | 'dyn_tool_promote'
  /** One Jev HTTP decision call (noul / choice) */
  | 'jev_call'
  /** Context Graph v0.2.4 artifact compaction call outcome */
  | 'cg_compaction';

export interface TraceEvent {
  ts: string;
  sessionId: string;
  kind: TraceEventKind;
  payload?: Record<string, unknown>;
}

export type AppendTraceCloudOptions = {
  eventBuffer: EventBufferRepository;
  tenantId: string;
  userId: string;
};

export async function appendTraceEvent(
  stateDir: string,
  sessionId: string,
  event: Omit<TraceEvent, 'ts' | 'sessionId'>,
  cloud?: AppendTraceCloudOptions
): Promise<void> {
  const dir = join(stateDir, 'traces', sessionId);
  await mkdir(dir, { recursive: true });
  const line: TraceEvent = {
    ts: new Date().toISOString(),
    sessionId,
    ...event
  };
  const file = join(dir, 'events.jsonl');
  await rotateTraceIfFull(file, resolveTraceMaxBytes());
  await appendFile(file, `${JSON.stringify(line)}\n`, 'utf8');

  if (cloud?.eventBuffer) {
    void cloud.eventBuffer
      .appendEvent({
        tenantId: cloud.tenantId,
        userId: cloud.userId,
        sessionId,
        eventType: `trace:${event.kind}`,
        payload: { ...(event.payload ?? {}), kind: event.kind },
      })
      .catch(() => {});
  }
}

export async function pruneOldTraces(
  stateDir: string,
  options?: { maxAgeMs?: number; maxTotalBytes?: number; nowMs?: number }
): Promise<{ removedDirs: number; reclaimedBytes: number }> {
  const sessions = await listTraceSessions(join(stateDir, 'traces'));
  const usage = await Promise.all(sessions.map((dir) => measureTraceSession(dir)));
  const nowMs = options?.nowMs ?? Date.now();
  const maxAgeMs = options?.maxAgeMs ?? DEFAULT_TRACE_MAX_AGE_MS;
  const expired = usage.filter((dir) => isTraceExpired(dir, nowMs, maxAgeMs));
  const fresh = usage.filter((dir) => !isTraceExpired(dir, nowMs, maxAgeMs));
  const aged = await removeTraceDirs(expired);
  const capped = await trimTraceBytes(fresh, options?.maxTotalBytes);
  return {
    removedDirs: aged.removedDirs + capped.removedDirs,
    reclaimedBytes: aged.reclaimedBytes + capped.reclaimedBytes,
  };
}

function resolveTraceMaxBytes(): number {
  const raw = process.env['RAW_AGENT_TRACE_MAX_BYTES'];
  if (raw === undefined) return DEFAULT_TRACE_MAX_BYTES;
  return traceMaxFromRaw(raw);
}

function traceMaxFromRaw(raw: string): number {
  if (raw.trim() === '') return DEFAULT_TRACE_MAX_BYTES;
  const n = Number(raw);
  if (!isAcceptedTraceMax(n)) return DEFAULT_TRACE_MAX_BYTES;
  return n;
}

function isAcceptedTraceMax(n: number): boolean {
  if (!Number.isFinite(n)) return false;
  if (!Number.isInteger(n)) return false;
  if (n === 0) return true;
  return n >= 1024;
}

async function rotateTraceIfFull(file: string, maxBytes: number): Promise<void> {
  if (maxBytes <= 0) return;
  const size = await traceFileSize(file);
  if (size === undefined || size < maxBytes) return;
  await renameTraceFile(file);
}

async function traceFileSize(file: string): Promise<number | undefined> {
  try {
    return (await stat(file)).size;
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return undefined;
    throw err;
  }
}

async function renameTraceFile(file: string): Promise<void> {
  try {
    await rename(file, `${file}.1`);
  } catch (err) {
    if (errnoCode(err) !== 'ENOENT') throw err;
  }
}

function errnoCode(err: unknown): string | undefined {
  if (!isErrnoCarrier(err)) return undefined;
  return typeof err.code === 'string' ? err.code : undefined;
}

function isErrnoCarrier(err: unknown): err is { code?: unknown } {
  return Boolean(err) && typeof err === 'object';
}

interface TraceSessionUsage {
  path: string;
  newestMs: number;
  bytes: number;
}

async function listTraceSessions(tracesDir: string): Promise<string[]> {
  try {
    const entries = await readdir(tracesDir, { withFileTypes: true });
    return entries.filter(isTraceSessionDir).map((entry) => join(tracesDir, entry.name));
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return [];
    throw err;
  }
}

function isTraceSessionDir(entry: Dirent): boolean {
  return entry.isDirectory();
}

async function measureTraceSession(dir: string): Promise<TraceSessionUsage> {
  const acc: TraceSessionUsage = { path: dir, newestMs: 0, bytes: 0 };
  await walkTraceTree(dir, acc);
  return acc;
}

async function walkTraceTree(dir: string, acc: TraceSessionUsage): Promise<void> {
  const st = await statQuiet(dir);
  if (!st) return;
  if (st.mtimeMs > acc.newestMs) acc.newestMs = st.mtimeMs;
  if (!st.isDirectory()) {
    addFileBytes(acc, st);
    return;
  }
  await walkTraceChildren(dir, acc);
}

async function walkTraceChildren(dir: string, acc: TraceSessionUsage): Promise<void> {
  for (const name of await readDirNames(dir)) await walkTraceTree(join(dir, name), acc);
}

function addFileBytes(acc: TraceSessionUsage, st: Stats): void {
  if (st.isFile()) acc.bytes += st.size;
}

async function statQuiet(path: string): Promise<Stats | undefined> {
  try {
    return await stat(path);
  } catch {
    return undefined;
  }
}

async function readDirNames(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

function isTraceExpired(usage: TraceSessionUsage, nowMs: number, maxAgeMs: number): boolean {
  return nowMs - usage.newestMs > maxAgeMs;
}

async function removeTraceDirs(dirs: TraceSessionUsage[]): Promise<{ removedDirs: number; reclaimedBytes: number }> {
  let reclaimedBytes = 0;
  for (const dir of dirs) reclaimedBytes += await removeTraceDir(dir);
  return { removedDirs: dirs.length, reclaimedBytes };
}

async function removeTraceDir(usage: TraceSessionUsage): Promise<number> {
  await rm(usage.path, { recursive: true, force: true });
  return usage.bytes;
}

async function trimTraceBytes(
  fresh: TraceSessionUsage[],
  maxTotalBytes: number | undefined
): Promise<{ removedDirs: number; reclaimedBytes: number }> {
  const cap = traceByteCap(maxTotalBytes);
  if (cap === undefined) return { removedDirs: 0, reclaimedBytes: 0 };
  return dropOldestUntil([...fresh].sort(olderTraceFirst), cap);
}

function traceByteCap(maxTotalBytes: number | undefined): number | undefined {
  if (typeof maxTotalBytes !== 'number') return undefined;
  if (!Number.isFinite(maxTotalBytes)) return undefined;
  if (maxTotalBytes < 0) return undefined;
  return maxTotalBytes;
}

function olderTraceFirst(a: TraceSessionUsage, b: TraceSessionUsage): number {
  if (a.newestMs !== b.newestMs) return a.newestMs - b.newestMs;
  if (a.path === b.path) return 0;
  return a.path < b.path ? -1 : 1;
}

async function dropOldestUntil(
  ordered: TraceSessionUsage[],
  cap: number
): Promise<{ removedDirs: number; reclaimedBytes: number }> {
  let total = sumTraceBytes(ordered);
  let removedDirs = 0;
  let reclaimedBytes = 0;
  for (const dir of ordered) {
    if (total <= cap) break;
    reclaimedBytes += await removeTraceDir(dir);
    total -= dir.bytes;
    removedDirs += 1;
  }
  return { removedDirs, reclaimedBytes };
}

function sumTraceBytes(dirs: TraceSessionUsage[]): number {
  let total = 0;
  for (const dir of dirs) total += dir.bytes;
  return total;
}
