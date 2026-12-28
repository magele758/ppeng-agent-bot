#!/usr/bin/env node
/**
 * Mutation gate for critical core modules (see doc/MUTATION_TESTING.md).
 *
 *   pnpm run test:mutation                           all modules in scripts/mutation/mutation.config.json
 *   pnpm run test:mutation --module a,b           only these modules
 *   pnpm run test:mutation --update-baseline      ratchet mutation-baseline.json up to this run's scores
 *   pnpm run test:mutation --update-baseline --allow-decrease   also accept lower scores
 *   pnpm run test:mutation --list                 print the mutants, run nothing
 *   pnpm run test:mutation --shard 2/4 --no-gate --out <dir>   one interleaved quarter (CI matrix)
 *   pnpm run test:mutation --merge <dir>          gate on every mutation-report.json under <dir>;
 *                                                 a missing or duplicate module / shard is an error
 *
 * Other flags: --concurrency <n> (default: CPU count), --operators a,b, --max-mutants <n> (even
 * sample per file, for quick local loops), --no-gate (always exit 0 after reporting), --out <dir>,
 * --classic (force one child process per mutant instead of warm Mutant Schemata workers),
 * --expected-shards <n> (with --merge: exact number of module reports the CI matrix produces).
 *
 * Mutants are generated on the compiled dist JS and served in memory by mutant-loader.mjs, so
 * nothing on disk is ever modified. Needs a current build (`node scripts/build-workspace.mjs`).
 *
 * Exit codes: 0 pass, 1 gate failed, 2 could not run (stale/missing dist, clean test run failed,
 * target not loaded by its tests, incomplete shard set in --merge).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { SourceMap } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { paintV8Functions } from '../crap/crap-lib.mjs';
import {
  DEFAULT_FLOOR,
  DEFAULT_TOLERANCE,
  OPERATORS,
  applyMutant,
  classifyRun,
  evaluateGate,
  functionRanges,
  generateMutants,
  isCovered,
  isSyntaxValid,
  mergeModuleReports,
  mutantTimeoutMs,
  parseShard,
  renderMarkdown,
  sampleEvenly,
  scoreResults,
  shardMutants,
  summarizeModule,
  updateBaseline,
  validateMergedShards,
} from './mutation-lib.mjs';
import { buildSchemataBatches, coveringTestIndices } from './schemata-lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CONFIG_PATH = path.join(ROOT, 'scripts/mutation/mutation.config.json');
const BASELINE_PATH = path.join(ROOT, 'scripts/mutation/mutation-baseline.json');
const LOADER = path.join(ROOT, 'scripts/mutation/mutant-loader.mjs');
const BAIL_REPORTER = path.join(ROOT, 'scripts/mutation/bail-reporter.mjs');
const SCHEMATA_WORKER = path.join(ROOT, 'scripts/mutation/schemata-worker.mjs');
const CLEAN_RUN_TIMEOUT_MS = 10 * 60 * 1000;
const MIN_HELP_QUEUE = 12;
const MAX_CONSECUTIVE_WORKER_CRASHES = 3;
// One poisoned warm result is always rechecked in a classic process. Two consecutive
// poisons, or five in one batch, mean the worker is persistently dirty. A successful
// warm result clears the consecutive counter, so isolated 4-vCPU spikes do not dump
// the rest of a 1500-mutant batch into classic mode.
export const MAX_CONSECUTIVE_POISONS = 2;
export const MAX_POISON_TOTAL = 5;
export const VERIFY_RETRY_DELAY_MS = 100;

const active = new Set();
let tmpRoot;

class FatalError extends Error {}

function parseArgs(argv) {
  const args = {
    concurrency: os.availableParallelism(),
    operators: OPERATORS,
    maxMutants: 0,
    gate: true,
    update: false,
    allowDecrease: false,
    list: false,
    classic: false,
    out: path.join(ROOT, 'coverage/mutation'),
  };
  const value = (i) => {
    if (argv[i + 1] === undefined) throw new Error(`${argv[i]} needs a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--module') args.modules = value(i++).split(',').filter(Boolean);
    else if (a === '--concurrency') args.concurrency = Number(value(i++));
    else if (a === '--operators') args.operators = value(i++).split(',').filter(Boolean);
    else if (a === '--max-mutants') args.maxMutants = Number(value(i++));
    else if (a === '--shard') args.shard = parseShard(value(i++));
    else if (a === '--merge') args.merge = path.resolve(value(i++));
    else if (a === '--expected-shards') args.expectedShards = Number(value(i++));
    else if (a === '--out') args.out = path.resolve(value(i++));
    else if (a === '--no-gate') args.gate = false;
    else if (a === '--update-baseline') args.update = true;
    else if (a === '--allow-decrease') args.allowDecrease = true;
    else if (a === '--list') args.list = true;
    else if (a === '--classic') args.classic = true;
    else if (a === '--help' || a === '-h') {
      console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0]);
      process.exit(0);
    } else throw new Error(`unknown argument: ${a}`);
  }
  validateArgs(args);
  return args;
}

function validateArgs(args) {
  if (!Number.isInteger(args.concurrency) || args.concurrency < 1) throw new Error('--concurrency must be a positive integer');
  if (args.expectedShards !== undefined) {
    if (!args.merge) throw new Error('--expected-shards only applies to --merge');
    if (!Number.isInteger(args.expectedShards) || args.expectedShards < 1) throw new Error('--expected-shards must be a positive integer');
  }
  const unknownOps = args.operators.filter((o) => !OPERATORS.includes(o));
  if (unknownOps.length) throw new Error(`unknown operators: ${unknownOps.join(', ')} (known: ${OPERATORS.join(', ')})`);
  const partial = args.shard?.count > 1 || args.maxMutants > 0 || args.operators.length !== OPERATORS.length;
  if (args.update && partial) throw new Error('--update-baseline needs a full run (no --shard / --max-mutants / --operators)');
}

function readJson(file, fallback) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback;
}

function rel(file) {
  return path.relative(ROOT, file).split(path.sep).join('/');
}

function loadSourceMap(distFile) {
  const mapFile = `${distFile}.map`;
  if (!fs.existsSync(mapFile)) return undefined;
  const payload = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
  const base = path.resolve(path.dirname(mapFile), payload.sourceRoot ?? '');
  return { map: new SourceMap(payload), sources: payload.sources.map((s) => path.resolve(base, s)) };
}

function assertFresh(distFile, sm) {
  const distTime = fs.statSync(distFile).mtimeMs;
  for (const src of sm?.sources ?? []) {
    if (fs.existsSync(src) && fs.statSync(src).mtimeMs > distTime + 1000) {
      throw new FatalError(`${rel(src)} is newer than ${rel(distFile)}; run node scripts/build-workspace.mjs first`);
    }
  }
}

function sourceLocation(sm, distRel, m) {
  const entry = sm?.map.findEntry(m.line - 1, m.column - 1);
  if (!entry?.originalSource) return `${distRel}:${m.line}`;
  const src = entry.originalSource.startsWith('file:')
    ? fileURLToPath(entry.originalSource)
    : path.resolve(path.dirname(path.join(ROOT, distRel)), entry.originalSource);
  return `${rel(src)}:${entry.originalLine + 1}`;
}

function resolveTargets(mod, args) {
  return mod.mutate.map((entry) => {
    const file = path.join(ROOT, typeof entry === 'string' ? entry : entry.file);
    if (!fs.existsSync(file)) throw new FatalError(`${rel(file)} missing; run node scripts/build-workspace.mjs first`);
    const text = fs.readFileSync(file, 'utf8');
    const sm = loadSourceMap(file);
    assertFresh(file, sm);
    const ranges = typeof entry === 'string' ? undefined : functionRanges(rel(file), text, entry.functions);
    const all = generateMutants(rel(file), text, { ranges, operators: args.operators });
    const mutants = shardMutants(sampleEvenly(all, args.maxMutants), args.shard);
    return { file, rel: rel(file), text, sm, mutants };
  });
}

function killGroup(child) {
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // already gone
  }
}

function tail(text, max = 4000) {
  return text.length > max ? text.slice(-max) : text;
}

function failureExcerpt(res) {
  const highlights = res.highlights?.trim();
  return highlights ? `${highlights}\n---\n${res.output}` : res.output;
}

function runChild(nodeArgs, env, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    let output = '';
    let highlights = '';
    let timedOut = false;
    const child = spawn(process.execPath, ['--import', LOADER, ...nodeArgs], {
      cwd: ROOT,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    active.add(child);
    const collect = (chunk) => {
      const text = String(chunk);
      output = tail(output + text);
      for (const line of text.split('\n')) {
        if (/not ok |AssertionError|ERR_TEST|took \d+(\.\d+)?ms/.test(line)) highlights = tail(highlights + line + '\n', 2000);
      }
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child);
    }, timeoutMs);
    const done = (result) => {
      clearTimeout(timer);
      active.delete(child);
      resolve({ ...result, timedOut, ms: Date.now() - started, output, highlights });
    };
    child.on('error', (err) => done({ spawnError: err.message }));
    child.on('close', (code, signal) => done({ code, signal }));
  });
}

/**
 * Runs the module's test files in order; the first non-passing file decides.
 * TMPDIR is left alone: the bash tool's bwrap sandbox mounts a fresh /tmp, and tests that run
 * commands in a temp dir rely on it being the default one.
 */
async function runTests(testFiles, extraEnv, { timeoutMs, bail }) {
  const env = { ...process.env, NODE_V8_COVERAGE: '', ...extraEnv };
  delete env.NODE_TEST_CONTEXT;
  const reporter = bail ? [`--test-reporter=${pathToFileURL(BAIL_REPORTER).href}`] : [];
  let last;
  let ms = 0;
  for (const testFile of testFiles) {
    last = await runChild([...reporter, testFile], env, timeoutMs);
    ms += last.ms;
    if (classifyRun(last) !== 'survived') break;
  }
  return { ...last, ms };
}

async function pool(items, size, worker) {
  let next = 0;
  const lanes = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      await worker(items[i], i);
    }
  });
  await Promise.all(lanes);
}

function readPaint(covDir, target) {
  const url = pathToFileURL(target.file).href;
  let merged;
  for (const name of fs.existsSync(covDir) ? fs.readdirSync(covDir) : []) {
    const data = JSON.parse(fs.readFileSync(path.join(covDir, name), 'utf8'));
    for (const script of data.result ?? []) {
      if (script.url !== url) continue;
      // Paint each process separately and OR them: one process's zero counts must not hide another's hits.
      const paint = paintV8Functions(script.functions, target.text.length);
      if (!merged) merged = paint;
      else for (let i = 0; i < paint.length; i++) merged[i] |= paint[i];
    }
  }
  return merged;
}

function attachCoverageEnv(env, needCoverage, copyIndex, covDir) {
  if (needCoverage && copyIndex === 0) env.NODE_V8_COVERAGE = covDir;
}

function readPaintIfNeeded(needCoverage, covDir, target) {
  return needCoverage ? readPaint(covDir, target) : null;
}

/**
 * Clean run of the module's tests with the loader serving the unmodified target, `concurrency`
 * copies at once: proves the tests pass, tolerate running in parallel and really load the target.
 * Copy 0 also records V8 block coverage when `needCoverage` is true.
 */
async function cleanRun(id, mod, target, concurrency, { needCoverage = true } = {}) {
  const dir = fs.mkdtempSync(path.join(tmpRoot, `${id}-clean-`));
  const sourceFile = path.join(dir, 'source.js');
  const covDir = path.join(dir, 'v8');
  fs.writeFileSync(sourceFile, target.text);
  let slowest = 0;
  await pool(Array.from({ length: concurrency }, (_, i) => i), concurrency, async (i) => {
    const hit = path.join(dir, `hit-${i}`);
    const env = { MUTATION_TARGET: target.file, MUTATION_SOURCE: sourceFile, MUTATION_HIT: hit };
    attachCoverageEnv(env, needCoverage, i, covDir);
    const res = await runTests(mod.testFiles, env, { timeoutMs: CLEAN_RUN_TIMEOUT_MS, bail: false });
    if (classifyRun(res) !== 'survived') {
      throw new FatalError(`[${id}] clean test run failed (copy ${i + 1}/${concurrency}):\n${failureExcerpt(res)}`);
    }
    if (!fs.existsSync(hit)) throw new FatalError(`[${id}] ${mod.testFiles.join(', ')} never import ${target.rel}`);
    slowest = Math.max(slowest, res.ms);
  });
  return { cleanMs: slowest, paint: readPaintIfNeeded(needCoverage, covDir, target) };
}

async function runMutant(mod, target, m, dir, timeoutMs, paint) {
  const mutated = applyMutant(target.text, m);
  if (!isSyntaxValid(target.rel, mutated)) return { status: 'error', ms: 0 };
  if (!isCovered(paint, m)) return { status: 'no-coverage', ms: 0 };
  const sourceFile = path.join(dir, `m${m.id}.js`);
  fs.writeFileSync(sourceFile, mutated);
  const env = { MUTATION_TARGET: target.file, MUTATION_SOURCE: sourceFile };
  const res = await runTests(mod.testFiles, env, { timeoutMs, bail: true });
  fs.rmSync(sourceFile, { force: true });
  return { status: classifyRun(res), ms: res.ms };
}

function formatResult(target, m, status, ms) {
  return {
    id: m.id,
    file: target.rel,
    where: sourceLocation(target.sm, target.rel, m),
    distLine: m.line,
    operator: m.operator,
    original: m.original,
    replacement: m.replacement,
    status,
    ms,
  };
}

function paintFromProbe(length, importRanges, tests) {
  const paint = new Uint8Array(length);
  for (const [s, e] of importRanges ?? []) paint.fill(1, Math.min(s, length), Math.min(e, length));
  for (const t of tests ?? []) {
    for (const [s, e] of t.coveredRanges ?? []) paint.fill(1, Math.min(s, length), Math.min(e, length));
  }
  return paint;
}

function spawnSchemataWorker() {
  // Explicitly set NODE_V8_COVERAGE='' because Node.js re-injects the parent's coverage dir when omitted.
  const env = { ...process.env, NODE_V8_COVERAGE: '' };
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, [SCHEMATA_WORKER], {
    cwd: ROOT,
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  active.add(child);
  const state = { child, output: '', exited: false, code: null, signal: null };
  const collect = (chunk) => {
    state.output = tail(state.output + String(chunk));
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  child.once('exit', (code, signal) => {
    state.exited = true;
    state.code = code;
    state.signal = signal;
    active.delete(child);
  });
  return state;
}

function sendAndWait(worker, payload, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    if (worker.exited || !worker.child.connected) {
      resolve({ ok: false, crashed: true, timedOut: false, ms: 0, output: worker.output });
      return;
    }
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.child.off('message', onMessage);
      worker.child.off('exit', onExit);
      worker.child.off('error', onError);
      worker.child.off('disconnect', onDisconnect);
      resolve({ ...res, ms: Date.now() - started });
    };
    const onMessage = (msg) => {
      if (!msg || msg.type !== payload.type) return;
      if (payload.type === 'run' && msg.id !== payload.id) return;
      finish({ ok: true, timedOut: false, crashed: false, msg });
    };
    const onExit = (code, signal) =>
      finish({ ok: false, timedOut: false, crashed: true, code, signal, output: worker.output });
    const onError = (err) =>
      finish({ ok: false, timedOut: false, crashed: true, error: err.message, output: worker.output });
    const onDisconnect = () =>
      finish({ ok: false, timedOut: false, crashed: true, output: worker.output });
    const timer = setTimeout(() => {
      killGroup(worker.child);
      active.delete(worker.child);
      finish({ ok: false, timedOut: true, crashed: false, output: worker.output });
    }, timeoutMs);

    worker.child.on('message', onMessage);
    worker.child.once('exit', onExit);
    worker.child.once('error', onError);
    worker.child.once('disconnect', onDisconnect);
    try {
      worker.child.send(payload);
    } catch (err) {
      onError(err);
    }
  });
}

async function closeWorker(worker, forceKill = false) {
  if (!worker) return;
  if (forceKill || worker.exited || !worker.child.connected) {
    killGroup(worker.child);
    active.delete(worker.child);
    return;
  }
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      worker.child.off('exit', finish);
      active.delete(worker.child);
      resolve();
    };
    const timer = setTimeout(() => {
      killGroup(worker.child);
      finish();
    }, 300);
    worker.child.once('exit', finish);
    try {
      worker.child.send({ type: 'close' });
    } catch {
      killGroup(worker.child);
      finish();
    }
  });
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function firstLineReason(res, labels) {
  if (res?.timedOut) return labels.timeout;
  const reason = res?.msg?.reason || res?.output || labels.fallback;
  const line = String(reason).split('\n')[0].trim();
  return line || labels.fallback;
}

function isWarmHit(runRes, mutantId) {
  return Boolean(
    runRes.ok && runRes.msg?.type === 'run' && runRes.msg.id === mutantId && runRes.msg.status !== 'poisoned',
  );
}

function poisonTripReason(batch) {
  batch.consecutiveCrashes = 0;
  batch.poisonCount += 1;
  batch.consecutivePoisons += 1;
  if (batch.consecutivePoisons >= MAX_CONSECUTIVE_POISONS) return 'consecutive-poison';
  if (batch.poisonCount >= MAX_POISON_TOTAL) return 'poison-budget';
  return '';
}

function warmMissReason(batch, runRes) {
  if (runRes.msg?.status === 'poisoned') return poisonTripReason(batch);
  if (runRes.timedOut) {
    batch.consecutiveCrashes = 0;
    return '';
  }
  batch.consecutiveCrashes += 1;
  if (batch.consecutiveCrashes >= MAX_CONSECUTIVE_WORKER_CRASHES) return 'worker-crash';
  return '';
}

function noteWarmOutcome(batch, runRes, mutantId) {
  if (isWarmHit(runRes, mutantId)) {
    batch.consecutiveCrashes = 0;
    batch.consecutivePoisons = 0;
    return { action: 'record', status: runRes.msg.status, ms: runRes.msg.ms, dumped: 0, reason: '' };
  }
  const reason = warmMissReason(batch, runRes);
  return { action: reason ? 'abandon' : 'recheck', reason, dumped: 0 };
}

export function routeWarmMiss(batch, runRes, mutant, classicFallbacks) {
  const outcome = noteWarmOutcome(batch, runRes, mutant.id);
  if (outcome.action === 'record') return outcome;
  classicFallbacks.push(mutant);
  if (outcome.action !== 'abandon') return outcome;
  const dumped = batch.queue.length;
  batch.failed = true;
  classicFallbacks.push(...batch.queue.splice(0));
  return { ...outcome, dumped };
}

export function formatSchemataSummary(moduleId, counts) {
  return `[mutation] ${moduleId}: schemata summary (warm=${counts.warm}, isolated=${counts.isolated}, classicFallback=${counts.classic}, noCov=${counts.noCov}, batchesFailed=${counts.batchesFailed})`;
}

function dumpVerifyFailure(moduleId, batch, initRes, classicFallbacks) {
  const count = batch.queue.length;
  batch.failed = true;
  classicFallbacks.push(...batch.queue.splice(0));
  const reason = firstLineReason(initRes, { timeout: 'timed out', fallback: 'verify failed' });
  console.log(
    `[mutation] ${moduleId}: schemata batch ${batch.bIdx} verify failed (${reason}); falling back ${count} mutant(s) to classic`,
  );
}

async function initVerifyWorker(batch, ctx) {
  const worker = spawnSchemataWorker();
  const initRes = await sendAndWait(
    worker,
    {
      type: 'init',
      targetUrl: ctx.targetUrl,
      schemaFile: batch.file,
      testFiles: ctx.testFiles,
      mode: 'verify',
      verifyTestIndices: batch.verifyTestIndices,
    },
    CLEAN_RUN_TIMEOUT_MS,
  );
  if (initRes.ok && initRes.msg?.ok) return { worker, initRes };
  await closeWorker(worker, true);
  return { worker: null, initRes };
}

export async function openVerifiedBatch(moduleId, batch, ctx, initWorker = initVerifyWorker) {
  batch.started = true;
  let resolveVerify = () => {};
  batch.verifyingPromise = new Promise((resolve) => {
    resolveVerify = resolve;
  });
  let lastRes = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) await sleep(VERIFY_RETRY_DELAY_MS);
    const opened = await initWorker(batch, ctx);
    if (opened?.worker) {
      batch.verified = true;
      resolveVerify();
      return opened.worker;
    }
    lastRes = opened?.initRes ?? null;
  }
  dumpVerifyFailure(moduleId, batch, lastRes, ctx.classicFallbacks);
  resolveVerify();
  return null;
}

async function runTargetClassic(id, mod, target, args, onResult) {
  const { cleanMs, paint } = await cleanRun(id, mod, target, args.concurrency);
  const timeoutMs = mutantTimeoutMs(cleanMs);
  const dir = fs.mkdtempSync(path.join(tmpRoot, `${id}-`));
  await pool(target.mutants, args.concurrency, async (m) => {
    const { status, ms } = await runMutant(mod, target, m, dir, timeoutMs, paint);
    onResult(formatResult(target, m, status, ms));
  });
}

async function runSchemataProbe(targetUrl, origSourceFile, resolvedTestFiles) {
  const profileWorker = spawnSchemataWorker();
  const profileRes = await sendAndWait(
    profileWorker,
    { type: 'init', targetUrl, schemaFile: origSourceFile, testFiles: resolvedTestFiles, mode: 'profile' },
    CLEAN_RUN_TIMEOUT_MS,
  );
  await closeWorker(profileWorker, !profileRes.ok);
  if (!profileRes.ok || !profileRes.msg?.ok) return profileRes;

  // Run unprofiled Pass 2 in a fresh V8 isolate that has never attached V8 Profiler,
  // avoiding persistent coverage/deopt overhead on tight latency-budget tests.
  const fastestOrder = [...profileRes.msg.tests]
    .sort((a, b) => a.ms - b.ms || a.idx - b.idx)
    .map((t) => t.idx);
  const verifyWorker = spawnSchemataWorker();
  const verifyRes = await sendAndWait(
    verifyWorker,
    {
      type: 'init',
      targetUrl,
      schemaFile: origSourceFile,
      testFiles: resolvedTestFiles,
      mode: 'verify',
      verifyTestIndices: fastestOrder,
    },
    CLEAN_RUN_TIMEOUT_MS,
  );
  await closeWorker(verifyWorker, !verifyRes.ok);
  if (!verifyRes.ok || !verifyRes.msg?.ok) return verifyRes;

  const unprofiledTimings = verifyRes.msg.timings ?? {};
  const tests = profileRes.msg.tests.map((t) => ({ ...t, ms: unprofiledTimings[t.idx] ?? t.ms }));
  return {
    ok: true,
    msg: {
      ok: true,
      tests,
      importRanges: profileRes.msg.importRanges,
      pass1Ms: profileRes.msg.pass1Ms,
      pass2Ms: verifyRes.msg.cleanMs,
      cleanMs: verifyRes.msg.cleanMs,
    },
  };
}

async function runTargetSchemata(id, mod, target, args, onResult) {
  const routed = { warm: 0, isolated: 0, classic: 0, noCov: 0, batchesFailed: 0 };
  const dir = fs.mkdtempSync(path.join(tmpRoot, `${id}-schemata-`));
  const targetUrl = pathToFileURL(target.file).href;
  const resolvedTestFiles = mod.testFiles.map((f) => path.resolve(ROOT, f));
  const origSourceFile = path.join(dir, 'orig.js');
  fs.writeFileSync(origSourceFile, target.text);

  const probeRes = await runSchemataProbe(targetUrl, origSourceFile, resolvedTestFiles);

  if (!probeRes.ok || !probeRes.msg?.ok) {
    const reason = firstLineReason(probeRes, { timeout: 'probe timed out', fallback: 'worker exited' });
    console.log(`[mutation] ${id}: schemata probe fallback (${reason}); using classic mode`);
    await runTargetClassic(id, mod, target, args, onResult);
    routed.classic = target.mutants.length;
    console.log(formatSchemataSummary(id, routed));
    return;
  }

  const { tests, importRanges, pass2Ms, pass1Ms } = probeRes.msg;
  const paint = paintFromProbe(target.text.length, importRanges, tests);
  const unprofiledCleanMs = pass2Ms ?? pass1Ms ?? 0;
  const warmTimeoutMs = mutantTimeoutMs(unprofiledCleanMs);
  let classicTimeoutPromise = null;
  const getClassicTimeoutMs = () => {
    if (!classicTimeoutPromise) {
      // Probe Pass 1 already captured `paint`, so skip V8 coverage here and only call
      // this after warm lanes finish so cleanMs is never inflated by double contention.
      classicTimeoutPromise = cleanRun(id, mod, target, args.concurrency, { needCoverage: false }).then(({ cleanMs }) =>
        mutantTimeoutMs(cleanMs),
      );
    }
    return classicTimeoutPromise;
  };
  const testMsByIdx = new Map(tests.map((t) => [t.idx, t.ms]));
  const timeoutForMutant = (testIndices) => {
    let expectedMs = 0;
    for (const idx of testIndices) expectedMs += testMsByIdx.get(idx) ?? 0;
    return Math.min(warmTimeoutMs, Math.max(2500, Math.ceil(expectedMs * 6) + 2000));
  };

  const coveredCandidates = [];
  for (const m of target.mutants) {
    if (!isCovered(paint, m)) {
      const status = isSyntaxValid(target.rel, applyMutant(target.text, m)) ? 'no-coverage' : 'error';
      if (status === 'no-coverage') routed.noCov += 1;
      onResult(formatResult(target, m, status, 0));
      continue;
    }
    coveredCandidates.push(m);
  }

  const { batches, fallbackMutants } = buildSchemataBatches(target.rel, target.text, coveredCandidates);
  const coveringById = new Map();
  const isolatedFallbacks = [...fallbackMutants];
  const activeBatches = [];
  for (const b of batches) {
    const queue = [];
    for (let i = 0; i < b.mutants.length; i += 1) {
      const m = b.mutants[i];
      // Use the full wrapped expression/statement span (`origSpans`) so short-circuited
      // logical operators (`&&`/`||`, where V8 attaches the operator token to the RHS block)
      // still include every test that evaluated the LHS and reached the operator!
      const span = b.origSpans?.[i] ?? m;
      const indices = coveringTestIndices(tests, span.start, span.end);
      if (!indices.length) {
        // Executed only during top-level module import (not during any individual test).
        isolatedFallbacks.push(m);
      } else {
        coveringById.set(m.id, indices);
        queue.push(m);
      }
    }
    if (queue.length) activeBatches.push({ source: b.source, mutants: queue });
  }

  const classicFallbacks = [];
  const allTestIndicesFastest = [...tests]
    .sort((a, b) => a.ms - b.ms || a.idx - b.idx)
    .map((t) => t.idx);
  const classicDir = fs.mkdtempSync(path.join(tmpRoot, `${id}-fallback-`));

  const runIsolatedFallback = async (m) => {
    const mutated = applyMutant(target.text, m);
    if (!isSyntaxValid(target.rel, mutated)) return { status: 'error', ms: 0 };
    if (!isCovered(paint, m)) return { status: 'no-coverage', ms: 0 };
    const sourceFile = path.join(classicDir, `iso-${m.id}.js`);
    fs.writeFileSync(sourceFile, mutated);
    const worker = spawnSchemataWorker();
    const started = Date.now();
    try {
      const initRes = await sendAndWait(
        worker,
        { type: 'init', targetUrl, schemaFile: sourceFile, testFiles: resolvedTestFiles, mode: 'fast' },
        warmTimeoutMs,
      );
      if (initRes.timedOut || !initRes.ok || !initRes.msg?.ok) {
        // Defer classic isolated verification until warm lanes exit so cleanRun runs without contention.
        classicFallbacks.push(m);
        return null;
      }
      const runRes = await sendAndWait(
        worker,
        { type: 'run', id: 0, testIndices: allTestIndicesFastest },
        warmTimeoutMs,
      );
      if (runRes.ok && runRes.msg?.type === 'run' && runRes.msg.status !== 'poisoned') {
        return { status: runRes.msg.status, ms: Date.now() - started };
      }
      classicFallbacks.push(m);
      return null;
    } finally {
      await closeWorker(worker, true);
      fs.rmSync(sourceFile, { force: true });
    }
  };

  const recordIsolatedResult = (fb, res) => {
    if (!res) return;
    routed.isolated += 1;
    onResult(formatResult(target, fb, res.status, res.ms));
  };

  if (activeBatches.length || isolatedFallbacks.length) {
    const batchStates = activeBatches
      .map((b, bIdx) => {
        const file = path.join(dir, `batch-${bIdx}.js`);
        fs.writeFileSync(file, b.source);
        const verifySet = new Set();
        for (const m of b.mutants) {
          for (const idx of coveringById.get(m.id) ?? []) verifySet.add(idx);
        }
        const verifyTestIndices = [...verifySet].sort(
          (a, c) => (testMsByIdx.get(a) ?? 0) - (testMsByIdx.get(c) ?? 0) || a - c,
        );
        return {
          bIdx,
          file,
          queue: [...b.mutants],
          verifyTestIndices,
          started: false,
          verified: false,
          verifyingPromise: null,
          failed: false,
          consecutiveCrashes: 0,
          consecutivePoisons: 0,
          poisonCount: 0,
        };
      })
      .sort((a, b) => b.queue.length - a.queue.length);

    const pickBatch = () => {
      const unstarted = batchStates.find((b) => !b.failed && !b.started && b.queue.length > 0);
      if (unstarted) return { batch: unstarted, mode: 'verify' };
      let bestHelp = null;
      for (const b of batchStates) {
        if (!b.failed && b.verified && b.queue.length >= MIN_HELP_QUEUE) {
          if (!bestHelp || b.queue.length > bestHelp.queue.length) bestHelp = b;
        }
      }
      if (bestHelp) return { batch: bestHelp, mode: 'fast' };
      let pendingVerify = null;
      for (const b of batchStates) {
        if (!b.failed && !b.verified && b.verifyingPromise && b.queue.length >= MIN_HELP_QUEUE) {
          if (!pendingVerify || b.queue.length > pendingVerify.queue.length) pendingVerify = b;
        }
      }
      if (pendingVerify) return { waitFor: pendingVerify.verifyingPromise };
      return null;
    };

    const totalWork = batchStates.reduce((n, b) => n + b.queue.length, 0) + isolatedFallbacks.length;
    const laneCount = Math.min(args.concurrency, totalWork);
    const runLane = async () => {
      while (true) {
        const pick = pickBatch();
        if (!pick) {
          const fb = isolatedFallbacks.shift();
          if (!fb) return;
          recordIsolatedResult(fb, await runIsolatedFallback(fb));
          continue;
        }
        if (pick.waitFor) {
          const fb = isolatedFallbacks.shift();
          if (fb) {
            recordIsolatedResult(fb, await runIsolatedFallback(fb));
          } else {
            await pick.waitFor;
          }
          continue;
        }
        const { batch, mode } = pick;
        let worker = null;

        if (mode === 'verify') {
          worker = await openVerifiedBatch(id, batch, {
            targetUrl,
            testFiles: resolvedTestFiles,
            classicFallbacks,
          });
          if (!worker) continue;
        } else {
          worker = spawnSchemataWorker();
          const initRes = await sendAndWait(
            worker,
            { type: 'init', targetUrl, schemaFile: batch.file, testFiles: resolvedTestFiles, mode: 'fast' },
            CLEAN_RUN_TIMEOUT_MS,
          );
          if (!initRes.ok || !initRes.msg?.ok) {
            await closeWorker(worker, true);
            worker = null;
            return;
          }
        }

        while (!batch.failed && batch.queue.length > 0) {
          const m = batch.queue.shift();
          if (!m) break;
          const testIndices = coveringById.get(m.id);
          const runTimeoutMs = timeoutForMutant(testIndices);
          const runRes = await sendAndWait(worker, { type: 'run', id: m.id, testIndices }, runTimeoutMs);
          const outcome = routeWarmMiss(batch, runRes, m, classicFallbacks);
          if (outcome.action === 'record') {
            routed.warm += 1;
            onResult(formatResult(target, m, outcome.status, outcome.ms));
            continue;
          }
          await closeWorker(worker, true);
          worker = null;
          // Poisoned, timed-out, and crashed warm results are never recorded directly.
          if (outcome.action === 'abandon') {
            console.log(
              `[mutation] ${id}: schemata batch ${batch.bIdx} abandoned (${outcome.reason}); falling back ${outcome.dumped} mutant(s) to classic`,
            );
            break;
          }
          if (!batch.failed && batch.queue.length > 0) {
            worker = spawnSchemataWorker();
            const reInit = await sendAndWait(
              worker,
              { type: 'init', targetUrl, schemaFile: batch.file, testFiles: resolvedTestFiles, mode: 'fast' },
              CLEAN_RUN_TIMEOUT_MS,
            );
            if (!reInit.ok || !reInit.msg?.ok) {
              await closeWorker(worker, true);
              worker = null;
              batch.failed = true;
              classicFallbacks.push(...batch.queue.splice(0));
              break;
            }
          }
        }
        await closeWorker(worker, false);
      }
    };

    await Promise.all(Array.from({ length: laneCount }, () => runLane()));
    routed.batchesFailed = batchStates.filter((b) => b.failed).length;
  }

  if (classicFallbacks.length) {
    const classicTimeoutMs = await getClassicTimeoutMs();
    const remaining = classicFallbacks.splice(0);
    await pool(remaining, args.concurrency, async (m) => {
      const { status, ms } = await runMutant(mod, target, m, classicDir, classicTimeoutMs, paint);
      routed.classic += 1;
      onResult(formatResult(target, m, status, ms));
    });
  }
  console.log(formatSchemataSummary(id, routed));
}

async function runTarget(id, mod, target, args, onResult) {
  if (!target.mutants.length) return;
  if (args.classic) return runTargetClassic(id, mod, target, args, onResult);
  return runTargetSchemata(id, mod, target, args, onResult);
}

function progressLogger(id, total) {
  const results = [];
  let lastStep = -1;
  const onResult = (r) => {
    results.push(r);
    const step = Math.floor((results.length / total) * 10);
    if (step === lastStep) return;
    lastStep = step;
    const s = scoreResults(results);
    console.log(
      `[mutation] ${id}: ${results.length}/${total} (killed ${s.killed}, timeout ${s.timeout}, survived ${s.survived}, no cov ${s.noCoverage})`,
    );
  };
  return { results, onResult };
}

async function runModule(id, mod, args) {
  const started = Date.now();
  const targets = resolveTargets(mod, args);
  const total = targets.reduce((n, t) => n + t.mutants.length, 0);
  console.log(`[mutation] ${id}: ${total} mutant(s) in ${targets.map((t) => t.rel).join(', ')}`);
  const { results, onResult } = progressLogger(id, total);
  for (const target of targets) await runTarget(id, mod, target, args, onResult);
  return summarizeModule({ id, description: mod.description, results, durationMs: Date.now() - started });
}

function listMutants(config, ids, args) {
  for (const id of ids) {
    for (const t of resolveTargets(config.modules[id], args)) {
      console.log(`# ${id} ${t.rel}: ${t.mutants.length} mutant(s)`);
      for (const m of t.mutants) {
        const flat = (s) => s.replace(/\s+/g, ' ').slice(0, 60);
        console.log(`${sourceLocation(t.sm, t.rel, m)}\t${m.operator}\t${flat(m.original)} -> ${flat(m.replacement)}`);
      }
    }
  }
}

function findReports(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...findReports(p));
    else if (e.name === 'mutation-report.json') out.push(p);
  }
  return out;
}

function writeReports(gate, args, durationMs) {
  fs.mkdirSync(args.out, { recursive: true });
  const report = { generatedAt: new Date().toISOString(), durationMs, shard: args.shard ?? null, pass: gate.pass, modules: gate.modules };
  fs.writeFileSync(path.join(args.out, 'mutation-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  const scope = args.shard ? ` (shard ${args.shard.index}/${args.shard.count})` : '';
  const md = `${renderMarkdown(gate)}\nRuntime${scope}: ${Math.round(durationMs / 1000)}s.\n`;
  fs.writeFileSync(path.join(args.out, 'mutation-summary.md'), md);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
  console.log(`\n${md}`);
  console.log(`[mutation] report: ${rel(path.join(args.out, 'mutation-report.json'))}`);
}

async function collectModules(config, args) {
  if (args.merge) {
    const files = findReports(args.merge);
    if (!files.length) throw new FatalError(`no mutation-report.json under ${args.merge}`);
    const reports = files.map((f) => readJson(f));
    // Checked even with --no-gate: a score over part of the mutants means nothing.
    const problems = validateMergedShards(reports, args.modules ?? Object.keys(config.modules), args.expectedShards);
    if (problems.length) throw new FatalError(`incomplete shard set under ${args.merge}:\n  ${problems.join('\n  ')}`);
    return { modules: mergeModuleReports(reports), durationMs: Math.max(...reports.map((r) => r.durationMs ?? 0)) };
  }
  const started = Date.now();
  const ids = args.modules ?? Object.keys(config.modules);
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mutation-'));
  const modules = [];
  for (const id of ids) modules.push(await runModule(id, config.modules[id], args));
  return { modules, durationMs: Date.now() - started };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = readJson(CONFIG_PATH);
  const unknown = (args.modules ?? []).filter((id) => !config.modules[id]);
  if (unknown.length) throw new Error(`unknown modules: ${unknown.join(', ')} (known: ${Object.keys(config.modules).join(', ')})`);
  if (args.list) return listMutants(config, args.modules ?? Object.keys(config.modules), args);

  const { modules, durationMs } = await collectModules(config, args);
  const baseline = readJson(BASELINE_PATH, { version: 1, modules: {} });
  const opts = { floor: config.floor ?? DEFAULT_FLOOR, tolerance: config.tolerance ?? DEFAULT_TOLERANCE };
  const gate = evaluateGate(modules, baseline, opts);
  writeReports(gate, args, durationMs);

  if (args.update) {
    const { baseline: next, changes } = updateBaseline(baseline, modules, { allowDecrease: args.allowDecrease });
    fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(next, null, 2)}\n`);
    for (const c of changes) console.log(`[mutation] baseline ${c.id}: ${c.from ?? 'new'} -> ${c.to}`);
    if (!changes.length) console.log('[mutation] baseline unchanged');
    return;
  }
  if (!gate.pass && args.gate) process.exitCode = 1;
}

function cleanup() {
  for (const child of active) killGroup(child);
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
}

function isCliEntry() {
  const entry = process.argv[1];
  if (!entry) return false;
  return pathToFileURL(entry).href === import.meta.url || pathToFileURL(fs.realpathSync(entry)).href === import.meta.url;
}

if (isCliEntry()) {
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      cleanup();
      process.exit(130);
    });
  }

  main()
    .catch((err) => {
      console.error(`[mutation] ${err instanceof FatalError ? err.message : (err.stack ?? err)}`);
      process.exitCode = 2;
    })
    .finally(cleanup);
}
