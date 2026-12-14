/**
 * Bounded, scrubbed, deduplicated Rejection Ledger (GUARD L_g primitive).
 * Stores refused skill/coaching edits with read-back cap (default 12) so proposers
 * do not repeat previously rejected edits verbatim while allowing refined `[iff]` scopes.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmSync,
  unlinkSync, writeFileSync, type Stats,
} from 'node:fs';
import { dirname } from 'node:path';

export const DEFAULT_REJECTION_LEDGER_CAP = 12;
export const MAX_REJECTION_EXCERPT_CHARS = 400;
export const MAX_REJECTION_DETAIL_CHARS = 240;

export interface RejectionLedgerEntry {
  at: string;
  scope: string;
  ruleHash: string;
  excerpt: string;
  reason: string;
  details?: string;
  signature?: string;
}

export interface RecordRejectionInput {
  scope: string;
  text: string;
  reason: string;
  details?: string;
  signature?: string;
  at?: string;
}

const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/gi,
  // Start at the scheme boundary to avoid rescanning its suffix at each punctuation mark.
  /(?<![a-z0-9+.-])[a-z0-9+.-]+:\/\/[^\s:@/]*:[^\s@/]+@[^\s/]+/gi,
  /(?:\b[A-Za-z0-9_-]{1,96}[_-])?(?:api[_-]?key|token|secret|password|passwd|webhook)(?:_key)?["']?\s*[:=]\s*["']?[A-Za-z0-9/+_.=:@#%^&!~-]{8,}["']?/gi,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\b(?:github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{30,}|(?:npm|hf)_[A-Za-z0-9]{20,})/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|xox[abp]|AKIA|ASIA)[A-Za-z0-9_-]{12,}/g,
];

export function scrubRejectionText(raw: string, maxChars = MAX_REJECTION_EXCERPT_CHARS): string {
  let text = String(raw ?? '');
  for (const re of SECRET_PATTERNS) {
    text = text.replace(re, '[REDACTED]');
  }
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length > maxChars) {
    text = `${text.slice(0, Math.max(0, maxChars - 1))}…`;
  }
  return text;
}

export function computeRuleHash(scope: string, text: string): string {
  const normalized = scrubRejectionText(text, 4000).toLowerCase();
  return createHash('sha256').update(`${scope.trim().toLowerCase()}\0${normalized}`).digest('hex');
}

function scrubLedgerFields(
  excerpt: string, reason: string, details?: string, signature?: string,
): Pick<RejectionLedgerEntry, 'excerpt' | 'reason' | 'details' | 'signature'> {
  const scrubbedDetails = details ? scrubRejectionText(details, MAX_REJECTION_DETAIL_CHARS) : undefined;
  const scrubbedSignature = signature ? scrubRejectionText(signature, 300) : undefined;
  return {
    excerpt: scrubRejectionText(excerpt, MAX_REJECTION_EXCERPT_CHARS),
    reason: scrubRejectionText(reason || 'rejected', 80),
    ...(scrubbedDetails ? { details: scrubbedDetails } : {}),
    ...(scrubbedSignature ? { signature: scrubbedSignature } : {}),
  };
}

function scrubStoredEntry({ excerpt, reason, details, signature, ...identity }: RejectionLedgerEntry): RejectionLedgerEntry {
  return { ...identity, ...scrubLedgerFields(excerpt, reason, details, signature) };
}

export function buildRejectionEntry(input: RecordRejectionInput): RejectionLedgerEntry {
  const scope = String(input.scope || 'global').trim();
  return {
    at: input.at || new Date().toISOString(),
    scope,
    ruleHash: computeRuleHash(scope, input.text),
    ...scrubLedgerFields(input.text, input.reason, input.details, input.signature),
  };
}

export function dedupeAndCapEntries(
  entries: RejectionLedgerEntry[],
  cap = DEFAULT_REJECTION_LEDGER_CAP,
): RejectionLedgerEntry[] {
  const byHash = new Map<string, RejectionLedgerEntry>();
  for (const entry of entries) {
    if (!entry || !entry.ruleHash) continue;
    // Re-insert so the most recent timestamp/order stays at the end.
    byHash.delete(entry.ruleHash);
    byHash.set(entry.ruleHash, entry);
  }
  const ordered = [...byHash.values()];
  return cap > 0 && ordered.length > cap ? ordered.slice(ordered.length - cap) : ordered;
}

export function formatRejectionLedgerForPrompt(
  entries: RejectionLedgerEntry[],
  maxEntries = DEFAULT_REJECTION_LEDGER_CAP,
): string {
  const active = dedupeAndCapEntries(entries, maxEntries);
  if (active.length === 0) return '';
  const lines = [
    'Previously rejected edits (do NOT repeat verbatim; refine with narrower [iff <condition>] scope if retrying):',
  ];
  for (const e of active) {
    const detail = e.details ? ` (${e.details})` : '';
    lines.push(`- [${e.reason}] ${e.excerpt}${detail}`);
  }
  return lines.join('\n');
}

export interface DaemonControlKV {
  getDaemonControl?<T>(key: string): T | undefined;
  setDaemonControl(key: string, value: unknown): void;
}

export class DaemonControlRejectionLedger {
  private readonly store: DaemonControlKV;
  private readonly cap: number;

  constructor(store: DaemonControlKV, cap = DEFAULT_REJECTION_LEDGER_CAP) {
    this.store = store;
    this.cap = cap;
  }

  private storageKey(namespace: string): string {
    return `guard_rejection_ledger:${namespace}`;
  }

  list(namespace: string, limit = this.cap): RejectionLedgerEntry[] {
    const raw = this.store.getDaemonControl?.<RejectionLedgerEntry[]>(this.storageKey(namespace));
    if (!Array.isArray(raw)) return [];
    return dedupeAndCapEntries(raw, limit).map(scrubStoredEntry);
  }

  record(namespace: string, input: RecordRejectionInput): RejectionLedgerEntry {
    const entry = buildRejectionEntry(input);
    const next = dedupeAndCapEntries([...this.list(namespace, this.cap * 2), entry], this.cap);
    this.store.setDaemonControl(this.storageKey(namespace), next);
    return entry;
  }

  hasMatch(namespace: string, scope: string, text: string): RejectionLedgerEntry | undefined {
    const hash = computeRuleHash(scope, text);
    return this.list(namespace, this.cap).find((e) => e.ruleHash === hash);
  }
}

const MAX_LEDGER_BYTES = 512 * 1024;
export const DEFAULT_REJECTION_LOCK_STALE_MS = 15_000;
export const DEFAULT_REJECTION_LOCK_WAIT_MS = 5_000;
const LOCK_RETRY_INITIAL_MS = 2;
const LOCK_RETRY_MAX_MS = 25;

export interface FileRejectionLedgerOptions {
  lockWaitMs?: number;
  lockStaleMs?: number;
}

interface LedgerLockWait {
  backoffMs: number;
  lastLockKey?: string;
  sleeper?: Int32Array;
}

interface LedgerTail {
  entries: RejectionLedgerEntry[];
  lineCount: number;
  fileSize: number;
  needsCompaction: boolean;
}

function parseLedgerTail(raw: string, fileSize: number, truncated: boolean): LedgerTail {
  // The first line of a tail read can start partway through an entry.
  const lines = raw.split('\n');
  if (truncated) lines.shift();
  if (lines.at(-1) === '') lines.pop();
  const entries: RejectionLedgerEntry[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) continue;
    try {
      const row = JSON.parse(trimmed) as RejectionLedgerEntry;
      if (row && typeof row.ruleHash === 'string' && typeof row.scope === 'string') entries.push(row);
    } catch {
      // A partial or damaged line must not hide valid entries.
    }
  }
  return {
    entries,
    lineCount: lines.length,
    fileSize,
    needsCompaction: truncated || (raw.length > 0 && !raw.endsWith('\n')),
  };
}

function readLedgerTail(filePath: string): LedgerTail {
  let fd: number;
  try {
    fd = openSync(filePath, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { entries: [], lineCount: 0, fileSize: 0, needsCompaction: false };
  }
  try {
    const { size } = fstatSync(fd);
    const start = Math.max(0, size - MAX_LEDGER_BYTES);
    const buffer = Buffer.allocUnsafe(size - start);
    let offset = 0;
    while (offset < buffer.length) {
      const bytes = readSync(fd, buffer, offset, buffer.length - offset, start + offset);
      if (bytes === 0) break;
      offset += bytes;
    }
    return parseLedgerTail(buffer.toString('utf8', 0, offset), size, start > 0);
  } finally {
    closeSync(fd);
  }
}

function normalizeLockMs(value: number | undefined, fallback: number, min: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min ? value : fallback;
}

/** ino+dev alone misses inode reuse after a stale unlink; mtimeMs closes that ABA window. */
function lockFileKeyMatches(current: Stats, expected: Stats): boolean {
  return current.ino === expected.ino && current.dev === expected.dev && current.mtimeMs === expected.mtimeMs;
}

function isSameLockFile(current: Stats | undefined, expected: Stats): boolean {
  return Boolean(current && lockFileKeyMatches(current, expected));
}

const LEDGER_EVICT_SUFFIX = '.evict';

function unlinkQuietly(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function unlinkLedgerLock(lockPath: string, expected: Stats): void {
  const current = lstatSync(lockPath, { throwIfNoEntry: false });
  if (!isSameLockFile(current, expected)) return;
  unlinkQuietly(lockPath);
}

function tryOpenLedgerLock(lockPath: string): number | undefined {
  try {
    return openSync(lockPath, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return undefined;
    throw error;
  }
}

function tryAcquireLedgerEvict(evictPath: string, lockStaleMs: number): number | undefined {
  const fd = tryOpenLedgerLock(evictPath);
  if (fd !== undefined) return fd;
  const stale = lstatSync(evictPath, { throwIfNoEntry: false });
  if (!stale || Date.now() - stale.mtimeMs <= lockStaleMs) return undefined;
  unlinkLedgerLock(evictPath, stale);
  return tryOpenLedgerLock(evictPath);
}

function releaseEvictFd(evictPath: string, fd: number): void {
  try {
    unlinkLedgerLock(evictPath, fstatSync(fd));
  } finally {
    closeSync(fd);
  }
}

function evictStaleLedgerLock(lockPath: string, expected: Stats, lockStaleMs: number): number | undefined {
  const evictPath = `${lockPath}${LEDGER_EVICT_SUFFIX}`;
  const evictFd = tryAcquireLedgerEvict(evictPath, lockStaleMs);
  if (evictFd === undefined) return undefined;
  try {
    const current = lstatSync(lockPath, { throwIfNoEntry: false });
    if (!isSameLockFile(current, expected)) return undefined;
    unlinkQuietly(lockPath);
    return tryOpenLedgerLock(lockPath);
  } finally {
    releaseEvictFd(evictPath, evictFd);
  }
}

function nextLockSleepMs(backoffMs: number, remainingMs: number): number {
  const jittered = Math.ceil(backoffMs * (0.5 + Math.random() * 0.5));
  return Math.max(1, Math.min(jittered, Math.ceil(remainingMs)));
}

function resetLockBackoff(state: LedgerLockWait): void {
  state.lastLockKey = undefined;
  state.backoffMs = LOCK_RETRY_INITIAL_MS;
}

function trackLockWaitKey(lock: Stats, state: LedgerLockWait): undefined {
  const lockKey = `${lock.dev}:${lock.ino}:${lock.mtimeMs}`;
  if (lockKey !== state.lastLockKey) {
    state.lastLockKey = lockKey;
    state.backoffMs = LOCK_RETRY_INITIAL_MS;
  }
  return undefined;
}

function advanceLockWait(lockPath: string, lockStaleMs: number, state: LedgerLockWait): number | undefined {
  const lock = lstatSync(lockPath, { throwIfNoEntry: false });
  if (!lock) {
    resetLockBackoff(state);
    return tryOpenLedgerLock(lockPath);
  }
  if (Date.now() - lock.mtimeMs > lockStaleMs) {
    const acquired = evictStaleLedgerLock(lockPath, lock, lockStaleMs);
    if (acquired !== undefined) resetLockBackoff(state);
    return acquired;
  }
  return trackLockWaitKey(lock, state);
}

function probeLedgerLock(lockPath: string, lockStaleMs: number, state: LedgerLockWait): number | undefined {
  return tryOpenLedgerLock(lockPath) ?? advanceLockWait(lockPath, lockStaleMs, state);
}

function ledgerSleeper(state: LedgerLockWait): Int32Array {
  const existing = state.sleeper;
  if (existing) return existing;
  const created = new Int32Array(new SharedArrayBuffer(4));
  state.sleeper = created;
  return created;
}

function sleepLockWait(state: LedgerLockWait, remainingMs: number): void {
  Atomics.wait(ledgerSleeper(state), 0, 0, nextLockSleepMs(state.backoffMs, remainingMs));
  state.backoffMs = Math.min(LOCK_RETRY_MAX_MS, state.backoffMs * 2);
}

function waitForLedgerLock(state: LedgerLockWait, deadline: number): boolean {
  const remaining = deadline - performance.now();
  if (remaining <= 0) return false;
  sleepLockWait(state, remaining);
  return true;
}

function acquireLedgerLock(
  lockPath: string,
  lockWaitMs = DEFAULT_REJECTION_LOCK_WAIT_MS,
  lockStaleMs = DEFAULT_REJECTION_LOCK_STALE_MS,
): number {
  const deadline = performance.now() + lockWaitMs;
  const state: LedgerLockWait = { backoffMs: LOCK_RETRY_INITIAL_MS };
  for (;;) {
    const fd = probeLedgerLock(lockPath, lockStaleMs, state);
    if (fd !== undefined) return fd;
    if (!waitForLedgerLock(state, deadline)) break;
  }
  throw new Error('Timed out acquiring rejection ledger lock');
}

function rewriteLedger(filePath: string, entries: RejectionLedgerEntry[]): void {
  const lines: string[] = [];
  let bytes = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const line = `${JSON.stringify(scrubStoredEntry(entries[i]!))}\n`;
    bytes += Buffer.byteLength(line);
    if (bytes > MAX_LEDGER_BYTES) break;
    lines.push(line);
  }
  const tmpPath = `${filePath}.tmp.${randomUUID()}`;
  let renamed = false;
  try {
    writeFileSync(tmpPath, lines.reverse().join(''), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    renameSync(tmpPath, filePath);
    renamed = true;
  } finally {
    if (!renamed) rmSync(tmpPath, { force: true });
  }
}

function assertLedgerLockStillHeld(lockPath: string, expected: Stats): void {
  const current = lstatSync(lockPath, { throwIfNoEntry: false });
  if (!isSameLockFile(current, expected)) {
    throw new Error('Rejection ledger lock lost before write');
  }
}

function writeLedgerLocked(
  filePath: string,
  lockPath: string,
  lock: Stats,
  entries: RejectionLedgerEntry[],
  line: string,
  compact: boolean,
): void {
  assertLedgerLockStillHeld(lockPath, lock);
  if (compact) {
    rewriteLedger(filePath, entries);
  } else {
    appendFileSync(filePath, line, { encoding: 'utf8', mode: 0o600 });
  }
}

export class FileRejectionLedger {
  private readonly filePath: string;
  private readonly cap: number;
  private readonly lockWaitMs: number;
  private readonly lockStaleMs: number;

  constructor(filePath: string, cap = DEFAULT_REJECTION_LEDGER_CAP, options?: FileRejectionLedgerOptions) {
    this.filePath = filePath;
    this.cap = cap;
    this.lockWaitMs = normalizeLockMs(options?.lockWaitMs, DEFAULT_REJECTION_LOCK_WAIT_MS, 0);
    this.lockStaleMs = normalizeLockMs(options?.lockStaleMs, DEFAULT_REJECTION_LOCK_STALE_MS, 0);
  }

  list(scopeFilter?: string, limit = this.cap): RejectionLedgerEntry[] {
    try {
      const { entries } = readLedgerTail(this.filePath);
      const matching = scopeFilter ? entries.filter((entry) =>
        entry.scope === scopeFilter || entry.scope.startsWith(`${scopeFilter}:`),
      ) : entries;
      return dedupeAndCapEntries(matching, limit).map(scrubStoredEntry);
    } catch {
      return [];
    }
  }

  record(input: RecordRejectionInput): RejectionLedgerEntry {
    const entry = buildRejectionEntry(input);
    const line = `${JSON.stringify(entry)}\n`;
    const bytes = Buffer.byteLength(line);
    if (bytes > MAX_LEDGER_BYTES) throw new Error('Rejection ledger entry is too large');
    mkdirSync(dirname(this.filePath), { recursive: true });
    const lockPath = `${this.filePath}.lock`;
    const fd = acquireLedgerLock(lockPath, this.lockWaitMs, this.lockStaleMs);
    try {
      const lock = fstatSync(fd);
      try {
        return this.recordLocked(entry, line, bytes, lockPath, lock);
      } finally {
        unlinkLedgerLock(lockPath, lock);
      }
    } finally {
      closeSync(fd);
    }
  }

  private recordLocked(
    entry: RejectionLedgerEntry,
    line: string,
    bytes: number,
    lockPath: string,
    lock: Stats,
  ): RejectionLedgerEntry {
    const tail = readLedgerTail(this.filePath);
    const maxLines = this.cap * 2;
    const last = tail.entries.at(-1);
    const duplicate = last?.ruleHash === entry.ruleHash && last.reason === entry.reason &&
      last.details === entry.details && last.signature === entry.signature && last.excerpt === entry.excerpt;
    const mustCompact = tail.needsCompaction || tail.lineCount > maxLines;
    if (duplicate && !mustCompact) return last;

    const existing = tail.entries.some((row) => row.ruleHash === entry.ruleHash);
    const retained = duplicate ? last : entry;
    const compact = mustCompact || existing || tail.lineCount >= maxLines || tail.fileSize + bytes > MAX_LEDGER_BYTES;
    const nextEntries = compact ? dedupeAndCapEntries([...tail.entries, retained], maxLines) : [];
    writeLedgerLocked(this.filePath, lockPath, lock, nextEntries, line, compact);
    return retained;
  }

  hasMatch(scope: string, text: string): RejectionLedgerEntry | undefined {
    const hash = computeRuleHash(scope, text);
    return this.list(scope, this.cap).find((e) => e.ruleHash === hash);
  }
}
