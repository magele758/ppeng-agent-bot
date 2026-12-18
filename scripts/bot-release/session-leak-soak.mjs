#!/usr/bin/env node
/**
 * Session-leak soak.
 * Requires `node --expose-gc`. Each iteration boots a production RawAgentRuntime
 * in its own temp directory, writes one fixed message, runs one heuristic turn,
 * then destroys the runtime. Checkpoints force GC and record heap, RSS, FDs
 * and SQLite close state as JSONL. --out must not be a git-tracked directory.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, opendirSync, readFileSync, readlinkSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const openedHandles = new WeakSet();
const closedHandles = new WeakSet();
const sqliteCounts = { opened: 0, closed: 0, trackedClosed: 0 };
let sqlitePatched = false;

function trackOpen(db) {
  if (!db || typeof db !== 'object' || openedHandles.has(db)) return;
  openedHandles.add(db);
  sqliteCounts.opened += 1;
}

function trackClose(db) {
  if (!db || typeof db !== 'object' || closedHandles.has(db)) return;
  closedHandles.add(db);
  sqliteCounts.closed += 1;
  if (openedHandles.has(db)) sqliteCounts.trackedClosed += 1;
}

/** WeakSets only. Counters are numbers, so closed databases are not retained. */
export function patchSqliteTracking() {
  if (sqlitePatched) return;
  sqlitePatched = true;
  const proto = DatabaseSync.prototype;
  const originalExec = proto.exec;
  const originalPrepare = proto.prepare;
  const originalOpen = proto.open;
  const originalClose = proto.close;
  proto.exec = function patchedExec(...args) {
    trackOpen(this);
    return originalExec.apply(this, args);
  };
  proto.prepare = function patchedPrepare(...args) {
    trackOpen(this);
    return originalPrepare.apply(this, args);
  };
  if (typeof originalOpen === 'function') {
    proto.open = function patchedOpen(...args) {
      const result = originalOpen.apply(this, args);
      trackOpen(this);
      return result;
    };
  }
  proto.close = function patchedClose(...args) {
    const result = originalClose.apply(this, args);
    trackClose(this);
    return result;
  };
}

export function readSqliteTracking() {
  return { opened: sqliteCounts.opened, closed: sqliteCounts.closed, trackedClosed: sqliteCounts.trackedClosed };
}

export function sqliteHandleState(db) {
  return { opened: openedHandles.has(db), closed: closedHandles.has(db) };
}

export function fdDirectorySelfName(fd) {
  return typeof fd === 'number' ? String(fd) : null;
}

export function combineSqliteUnclosed(scanned, opened, closed) {
  return Math.max(scanned, Math.max(0, opened - closed));
}

function fail(message, code = 1) {
  console.error(message);
  process.exit(code);
}

function option(argv, name, fallback) {
  const index = argv.indexOf(name);
  if (index < 0) return fallback;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) fail(`session-leak-soak: missing value for ${name}`);
  return value;
}

function positiveInt(name, raw, { zero = false } = {}) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < (zero ? 0 : 1)) {
    fail(`session-leak-soak: ${name} must be a ${zero ? 'non-negative ' : 'positive '}integer`);
  }
  return value;
}

function finiteNumber(name, raw) {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) fail(`session-leak-soak: ${name} must be a finite number > 0`);
  return value;
}

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: sanitizeSpawnEnv()
  });
}

let sanitizeSpawnEnv = () => ({ ...process.env });

function assertExternalOut(dir) {
  const abs = resolve(dir);
  let top = '';
  const probe = existsDir(abs) ? abs : existsDir(dirname(abs)) ? dirname(abs) : process.cwd();
  try {
    top = git(['rev-parse', '--show-toplevel'], probe).trim();
  } catch {
    mkdirSync(abs, { recursive: true });
    return abs;
  }
  const rel = relative(top, abs);
  if (rel.startsWith('..') || rel === '') {
    if (rel === '') fail(`session-leak-soak: --out must not write into a git-tracked directory: ${abs}`);
    mkdirSync(abs, { recursive: true });
    return abs;
  }
  let ignored = false;
  try {
    git(['check-ignore', '-q', abs], top);
    ignored = true;
  } catch {
    ignored = false;
  }
  if (!ignored) fail(`session-leak-soak: --out must not write into a git-tracked directory: ${abs}`);
  mkdirSync(abs, { recursive: true });
  return abs;
}

function existsDir(dir) {
  try {
    return readdirSync(dir) && true;
  } catch {
    return false;
  }
}

function fdDir() {
  return process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd';
}

function countListedHandles(handle, dir) {
  const self = fdDirectorySelfName(handle.fd);
  let fdCount = 0;
  let scanned = 0;
  let entry = handle.readSync();
  while (entry !== null) {
    if (entry.name !== '.' && entry.name !== '..' && (self === null || entry.name !== self)) {
      fdCount += 1;
      scanned += sqlitePathScore(dir, entry.name);
    }
    entry = handle.readSync();
  }
  return { fdCount, scanned };
}

function sqlitePathScore(dir, name) {
  try {
    const target = readlinkSync(join(dir, name));
    return /sqlite|\.sqlite-wal|\.sqlite-shm|\.db$/i.test(target) ? 1 : 0;
  } catch {
    /* The fd closed between readdir and readlink, or this platform rejects readlink. */
    return 0;
  }
}

function sampleHandles() {
  const tracked = readSqliteTracking();
  const dir = fdDir();
  const handle = opendirSync(dir);
  try {
    const listed = countListedHandles(handle, dir);
    return {
      fdCount: listed.fdCount,
      sqliteUnclosed: combineSqliteUnclosed(listed.scanned, tracked.opened, tracked.trackedClosed)
    };
  } finally {
    handle.closeSync();
  }
}

function linuxTreeRssBytes() {
  const info = new Map();
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const text = readFileSync(join('/proc', name, 'status'), 'utf8');
      const ppid = text.match(/^PPid:\s+(\d+)/m)?.[1] ?? '';
      const kb = Number(text.match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0);
      info.set(name, { ppid, kb });
    } catch {
      /* Process exited while we walked /proc. */
    }
  }
  const include = new Set([String(process.pid)]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [pid, row] of info) {
      if (!include.has(pid) && include.has(row.ppid)) {
        include.add(pid);
        grew = true;
      }
    }
  }
  let kb = 0;
  for (const pid of include) kb += info.get(pid)?.kb ?? 0;
  return kb > 0 ? kb * 1024 : process.memoryUsage().rss;
}

function sampleRss() {
  if (process.platform === 'linux') return { rssBytes: linuxTreeRssBytes(), rssScope: 'tree' };
  return { rssBytes: process.memoryUsage().rss, rssScope: 'self' };
}

function leastSquaresSlope(points) {
  const n = points.length;
  if (n < 2) return 0;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;
  for (const point of points) {
    sumX += point.x;
    sumY += point.y;
    sumXY += point.x * point.y;
    sumXX += point.x * point.x;
  }
  const denom = n * sumXX - sumX * sumX;
  if (denom === 0) return 0;
  return (n * sumXY - sumX * sumY) / denom;
}

function closeCountFault(sessions, sqliteCloseCount) {
  if (typeof sessions !== 'number' || typeof sqliteCloseCount !== 'number') return null;
  if (sqliteCloseCount < sessions) return `sqlite close count ${sqliteCloseCount} is below sessions ${sessions}`;
  return null;
}

export function judge(samples, warmup, maxBytesPerSession, maxRssRatio, { enforceHeapSlope = true, sessions, sqliteCloseCount } = {}) {
  const judged = samples.filter((sample) => sample.index >= warmup);
  const failures = [];
  const closeFault = closeCountFault(sessions, sqliteCloseCount);
  if (closeFault) failures.push(closeFault);
  if (judged.length === 0) {
    failures.push('no checkpoint at or after warmup');
    return { failures, heapSlopeBytesPerSession: null, rssRatio: null, fdNet: null, sqliteUnclosedNet: null };
  }
  const baseline = judged[0];
  let prevFd = baseline.fdCount;
  let prevDb = baseline.sqliteUnclosed;
  let fdRises = 0;
  let dbRises = 0;
  for (const sample of judged.slice(1)) {
    const fdDelta = sample.fdCount - prevFd;
    const dbDelta = sample.sqliteUnclosed - prevDb;
    fdRises = fdDelta > 0 ? fdRises + 1 : 0;
    dbRises = dbDelta > 0 ? dbRises + 1 : 0;
    if (fdDelta > 1) failures.push(`fd jump ${fdDelta} at session ${sample.index}`);
    if (dbDelta > 1) failures.push(`unclosed db jump ${dbDelta} at session ${sample.index}`);
    if (fdRises >= 2) failures.push(`fd rose on two consecutive checkpoints by session ${sample.index}`);
    if (dbRises >= 2) failures.push(`unclosed db rose on two consecutive checkpoints by session ${sample.index}`);
    prevFd = sample.fdCount;
    prevDb = sample.sqliteUnclosed;
  }
  const last = judged[judged.length - 1];
  const fdNet = last.fdCount - baseline.fdCount;
  const sqliteUnclosedNet = last.sqliteUnclosed - baseline.sqliteUnclosed;
  if (Math.abs(fdNet) > 1) failures.push(`fd net growth ${fdNet}`);
  if (Math.abs(sqliteUnclosedNet) > 1) failures.push(`unclosed db net growth ${sqliteUnclosedNet}`);
  if (last.sqliteUnclosed > 0) failures.push(`unclosed db remains open (${last.sqliteUnclosed})`);
  const rssRatio = baseline.rssBytes > 0 ? last.rssBytes / baseline.rssBytes : 1;
  if (rssRatio > maxRssRatio) failures.push(`rss ratio ${rssRatio} exceeds ${maxRssRatio}`);
  const slope = leastSquaresSlope(judged.map((sample) => ({ x: sample.index - warmup, y: sample.heapUsed })));
  if (enforceHeapSlope && slope > maxBytesPerSession) {
    failures.push(`heap slope ${slope} exceeds ${maxBytesPerSession} bytes/session`);
  }
  return { failures, heapSlopeBytesPerSession: slope, rssRatio, fdNet, sqliteUnclosedNet };
}

const FIXED_MESSAGE = '你好';

async function oneSession(runtimeCtor, HeuristicModelAdapter) {
  const dir = mkdtempSync(join(tmpdir(), 'ppeng-soak-'));
  const repoRoot = join(dir, 'repo');
  const stateDir = join(dir, 'state');
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const runtime = new runtimeCtor({
    repoRoot,
    stateDir,
    modelAdapter: new HeuristicModelAdapter()
  });
  try {
    const session = runtime.createChatSession({ title: 'soak', message: FIXED_MESSAGE });
    await runtime.runHumanSession(session.id);
  } finally {
    await runtime.destroy();
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 20 });
  }
}

function invokedAsCli() {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(resolve(entry)).href;
}

export async function runSessionLeakSoak(argv = process.argv.slice(2)) {
  if (typeof globalThis.gc !== 'function') {
    fail('session-leak-soak: global.gc is missing. Restart this process with node --expose-gc', 2);
  }
  const sessions = positiveInt('--sessions', option(argv, '--sessions', '200'));
  const warmup = positiveInt('--warmup', option(argv, '--warmup', '20'), { zero: true });
  const sampleEvery = positiveInt('--sample-every', option(argv, '--sample-every', '20'));
  const maxBytesPerSession = finiteNumber('--max-bytes-per-session', option(argv, '--max-bytes-per-session', '8192'));
  const maxRssRatio = finiteNumber('--max-rss-ratio', option(argv, '--max-rss-ratio', '1.2'));
  const recordHeapOnly = argv.includes('--record-heap-only');
  ({ sanitizeSpawnEnv } = await import('../../packages/core/dist/sandbox/env-sanitizer.js'));
  const outDir = assertExternalOut(option(argv, '--out', join(tmpdir(), `session-leak-soak-${process.pid}`)));
  if (warmup > sessions) fail('session-leak-soak: --warmup cannot exceed --sessions');
  const jsonlPath = join(outDir, 'session-leak-soak.jsonl');

  patchSqliteTracking();
  const { RawAgentRuntime } = await import('../../packages/core/dist/runtime.js');
  const { HeuristicModelAdapter } = await import('../../packages/core/dist/model/model-adapters.js');

  const samples = [];
  const writeSample = (sample) => {
    samples.push(sample);
    appendFileSync(jsonlPath, `${JSON.stringify(sample)}\n`);
  };

  for (let index = 1; index <= sessions; index += 1) {
    await oneSession(RawAgentRuntime, HeuristicModelAdapter);
    if (index !== warmup && index !== sessions && index % sampleEvery !== 0) continue;
    globalThis.gc();
    globalThis.gc();
    const memory = process.memoryUsage();
    const rss = sampleRss();
    const handles = sampleHandles();
    writeSample({
      kind: 'sample',
      index,
      phase: index <= warmup ? 'warmup' : 'measure',
      heapUsed: memory.heapUsed,
      rssBytes: rss.rssBytes,
      rssScope: rss.rssScope,
      fdCount: handles.fdCount,
      sqliteCloseCount: sqliteCounts.closed,
      sqliteUnclosed: handles.sqliteUnclosed
    });
    console.error(JSON.stringify({ phase: 'checkpoint', index, fdCount: handles.fdCount, sqliteUnclosed: handles.sqliteUnclosed, rssScope: rss.rssScope }));
  }

  const verdict = judge(samples, warmup, maxBytesPerSession, maxRssRatio, {
    enforceHeapSlope: !recordHeapOnly,
    sessions,
    sqliteCloseCount: sqliteCounts.closed
  });
  const summary = {
    kind: 'summary',
    ok: verdict.failures.length === 0,
    sessions,
    warmup,
    sampleEvery,
    maxBytesPerSession,
    maxRssRatio,
    heapSlopeBytesPerSession: verdict.heapSlopeBytesPerSession,
    rssRatio: verdict.rssRatio,
    rssScope: samples.at(-1)?.rssScope ?? (process.platform === 'linux' ? 'tree' : 'self'),
    fdNet: verdict.fdNet,
    sqliteUnclosedNet: verdict.sqliteUnclosedNet,
    sqliteCloseCount: sqliteCounts.closed,
    failures: verdict.failures,
    out: jsonlPath
  };
  appendFileSync(jsonlPath, `${JSON.stringify(summary)}\n`);
  console.log(JSON.stringify(summary));
  if (!summary.ok) process.exitCode = 1;
  return summary;
}

if (invokedAsCli()) {
  await runSessionLeakSoak();
}
