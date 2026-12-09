/**
 * Persistent warm Mutant Schemata worker spawned by scripts/mutation/run-mutation.mjs.
 *
 * Uses `module.registerHooks` before dynamically importing the module's test files to:
 *   1. Serve the target ES module's compiled schema source from memory/temp file (zero disk writes).
 *   2. Intercept `node:test` with a faithful lightweight collector supporting `test`, `describe`,
 *      `it`, `suite`, `before`, `after`, `beforeEach`, `afterEach`, `mock`, `t.after`, `t.mock`,
 *      `t.test` subtests, `t.skip`, `t.todo`, and `describe` nesting.
 *
 * IPC messages:
 *   - `{ type: 'init', targetUrl, schemaFile, testFiles, mode? }`
 *       `mode`:
 *         - `'full'` (default): collects tests, runs Pass 1 with V8 `Profiler.startPreciseCoverage`
 *           to capture per-test `(idx, fileIdx, name, ms, coveredRanges)` and `importRanges`, then
 *           runs Pass 2 cleanly in fastest-first order to prove repeatability & order independence.
 *         - `'verify'`: collects tests and runs one clean pass at `__PPENG_MUT__ = 0` (no profiler).
 *         - `'fast'`: collects tests only (used by extra parallel workers on an already-verified batch).
 *       Replies `{ type: 'init', ok: true, tests, importRanges, pass1Ms, pass2Ms, cleanMs }`
 *       or `{ type: 'init', ok: false, reason }`.
 *   - `{ type: 'run', id, testIndices }`
 *       Sets `globalThis.__PPENG_MUT__ = id`, executes only `testIndices` in the provided order,
 *       stops immediately on the first failing test, cleans up `t.after` + hooks + mocks + resets
 *       `globalThis.__PPENG_MUT__ = 0` in `finally`, and replies `{ type: 'run', id, status, ms }`.
 *       A kill is re-run once with `__PPENG_MUT__ = 0`. One extra clean pass covers a single
 *       4-vCPU timing spike; if both clean passes fail the reply status is `poisoned`.
 *   - `{ type: 'close' }`
 *       Exits cleanly.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import { Session } from 'node:inspector/promises';
import { registerHooks } from 'node:module';
import { performance } from 'node:perf_hooks';
import { mock as realMock } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Inlined to avoid loading TypeScript (10MB) on every warm worker startup. */
function paintV8Functions(functions, length) {
  const ranges = functions.flatMap((fn) => fn.ranges);
  ranges.sort((a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset);
  const paint = new Uint8Array(length);
  for (const r of ranges) {
    paint.fill(r.count > 0 ? 1 : 0, Math.min(r.startOffset, length), Math.min(r.endOffset, length));
  }
  return paint;
}

function paintToCoveredRanges(paint) {
  const ranges = [];
  let start = -1;
  for (let i = 0; i < paint.length; i += 1) {
    if (paint[i]) {
      if (start === -1) start = i;
    } else if (start !== -1) {
      ranges.push([start, i]);
      start = -1;
    }
  }
  if (start !== -1) ranges.push([start, paint.length]);
  return ranges;
}

const HARNESS_URL =
  'data:text/javascript,' +
  encodeURIComponent(
    [
      'const h = globalThis.__PPENG_TEST_HARNESS__;',
      'export const test = h.test;',
      'export const describe = h.describe;',
      'export const it = h.it;',
      'export const suite = h.suite;',
      'export const before = h.before;',
      'export const after = h.after;',
      'export const beforeEach = h.beforeEach;',
      'export const afterEach = h.afterEach;',
      'export const mock = h.mock;',
      'export default test;',
    ].join('\n'),
  );

const MockTrackerCtor = realMock.constructor;
const collectedTests = [];
const pendingRegistrations = [];

let hooksInstalled = false;
let currentFileIdx = 0;
let currentFilePath = '';
let currentSuite = null;
let targetUrlNorm = '';
let targetUrlSet = new Set();
let schemaSource = '';
let targetLoaded = false;

function normalizeArgs(a, b, c) {
  let name = '';
  let options = {};
  let fn = null;
  if (typeof a === 'function') {
    fn = a;
    name = a.name || '<anonymous>';
  } else if (typeof a === 'object' && a !== null) {
    options = a;
    if (typeof b === 'function') {
      fn = b;
      name = b.name || '<anonymous>';
    }
  } else {
    name = a == null ? '' : String(a);
    if (typeof b === 'function') {
      fn = b;
    } else if (typeof b === 'object' && b !== null) {
      options = b;
      if (typeof c === 'function') fn = c;
    }
  }
  return { name, options, fn };
}

function createSuite(name, parent, fileIdx, filePath, skip) {
  return {
    name,
    parent,
    fileIdx,
    filePath,
    skip: Boolean(skip),
    beforeHooks: [],
    afterHooks: [],
    beforeEachHooks: [],
    afterEachHooks: [],
  };
}

function fullSuiteName(suite, leafName) {
  const parts = [];
  for (let s = suite; s; s = s.parent) {
    if (s.name) parts.unshift(s.name);
  }
  if (leafName) parts.push(leafName);
  return parts.join(' > ');
}

function registerTest(a, b, c, forceSkip = false) {
  const { name, options, fn } = normalizeArgs(a, b, c);
  const suite = currentSuite;
  const skip = Boolean(forceSkip || suite?.skip || options.skip || options.todo || !fn);
  const entry = {
    idx: collectedTests.length,
    fileIdx: currentFileIdx,
    filePath: currentFilePath,
    name: fullSuiteName(suite, name),
    shortName: name,
    options,
    fn,
    suite,
    skip,
  };
  collectedTests.push(entry);
  return Promise.resolve();
}

function registerSuite(a, b, c, forceSkip = false) {
  const { name, options, fn } = normalizeArgs(a, b, c);
  const parent = currentSuite;
  const skip = Boolean(forceSkip || parent?.skip || options.skip || options.todo);
  const suite = createSuite(name, parent, currentFileIdx, currentFilePath, skip);
  if (typeof fn === 'function') {
    const prevSuite = currentSuite;
    currentSuite = suite;
    try {
      const res = fn();
      if (res && typeof res.then === 'function') {
        pendingRegistrations.push(res);
      }
    } finally {
      currentSuite = prevSuite;
    }
  }
  return Promise.resolve();
}

function registerHook(bucket, fn) {
  if (typeof fn !== 'function') return;
  if (currentSuite) currentSuite[bucket].push(fn);
}

function makeCallable(baseFn, skipFn) {
  const wrapped = (...args) => baseFn(...args);
  wrapped.skip = (...args) => skipFn(...args);
  wrapped.todo = (...args) => skipFn(...args);
  wrapped.only = (...args) => baseFn(...args);
  return wrapped;
}

const testFn = makeCallable(
  (a, b, c) => registerTest(a, b, c, false),
  (a, b, c) => registerTest(a, b, c, true),
);
const describeFn = makeCallable(
  (a, b, c) => registerSuite(a, b, c, false),
  (a, b, c) => registerSuite(a, b, c, true),
);

globalThis.__PPENG_TEST_HARNESS__ = {
  test: testFn,
  it: testFn,
  describe: describeFn,
  suite: describeFn,
  before: (fn) => registerHook('beforeHooks', fn),
  after: (fn) => registerHook('afterHooks', fn),
  beforeEach: (fn) => registerHook('beforeEachHooks', fn),
  afterEach: (fn) => registerHook('afterEachHooks', fn),
  mock: realMock,
};

function installHooks() {
  if (hooksInstalled) return;
  hooksInstalled = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'node:test') {
        return { url: HARNESS_URL, format: 'module', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (targetUrlSet.has(url.split(/[?#]/)[0])) {
        targetLoaded = true;
        return { format: 'module', source: schemaSource, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

function ancestorSuites(suite) {
  const chain = [];
  for (let s = suite; s; s = s.parent) chain.unshift(s);
  return chain;
}

async function invokeFnWithContext(fn, ctx) {
  if (fn.length >= 2) {
    await new Promise((resolve, reject) => {
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };
      try {
        const ret = fn(ctx, done);
        if (ret && typeof ret.then === 'function') {
          ret.then(() => done(), done);
        }
      } catch (err) {
        done(err);
      }
    });
    return;
  }
  await fn(ctx);
}

async function executeCallableTest({ name, fullName, filePath, fn, skip }) {
  if (skip || typeof fn !== 'function') return;
  const afterCallbacks = [];
  const beforeEachSub = [];
  const afterEachSub = [];
  const pendingSubtests = [];
  const ac = new AbortController();
  const tracker = new MockTrackerCtor();
  let testErr = null;

  const ctx = {
    name,
    fullName,
    filePath,
    signal: ac.signal,
    mock: tracker,
    assert,
    after(cb) {
      if (typeof cb === 'function') afterCallbacks.push(cb);
    },
    before(cb) {
      if (typeof cb === 'function') beforeEachSub.push(cb);
    },
    beforeEach(cb) {
      if (typeof cb === 'function') beforeEachSub.push(cb);
    },
    afterEach(cb) {
      if (typeof cb === 'function') afterEachSub.push(cb);
    },
    skip() {},
    todo() {},
    diagnostic() {},
    plan() {},
    runOnly() {},
    test(a, b, c) {
      const sub = normalizeArgs(a, b, c);
      const subSkip = Boolean(sub.options.skip || sub.options.todo || !sub.fn);
      const p = (async () => {
        if (subSkip) return;
        for (const h of beforeEachSub) await h(ctx);
        let subErr = null;
        try {
          await executeCallableTest({
            name: sub.name,
            fullName: fullName ? `${fullName} > ${sub.name}` : sub.name,
            filePath,
            fn: sub.fn,
            skip: false,
          });
        } catch (err) {
          subErr = err;
        }
        for (const h of afterEachSub) {
          try {
            await h(ctx);
          } catch (err) {
            if (!subErr) subErr = err;
          }
        }
        if (subErr) throw subErr;
      })();
      pendingSubtests.push(p);
      return p;
    },
  };

  try {
    await invokeFnWithContext(fn, ctx);
    if (pendingSubtests.length) {
      const settled = await Promise.allSettled(pendingSubtests);
      const rejected = settled.find((r) => r.status === 'rejected');
      if (rejected) throw rejected.reason;
    }
  } catch (err) {
    testErr = err;
  } finally {
    // Run every t.after in FIFO order (matching node:test) even if one throws.
    for (const cb of afterCallbacks) {
      try {
        await cb();
      } catch (err) {
        if (!testErr) testErr = err;
      }
    }
    try {
      tracker.restoreAll();
    } catch {
      // ignore restore errors
    }
    try {
      realMock.restoreAll();
    } catch {
      // ignore restore errors
    }
  }
  if (testErr) throw testErr;
}

async function runSingleCollectedTest(entry, enteredSuites) {
  if (entry.skip) return;
  const chain = ancestorSuites(entry.suite);
  for (const s of chain) {
    if (!enteredSuites.has(s)) {
      enteredSuites.add(s);
      for (const h of s.beforeHooks) await h();
    }
  }

  const prevExitCode = process.exitCode;
  process.exitCode = 0;
  let failure = null;
  try {
    for (const s of chain) {
      for (const h of s.beforeEachHooks) await h();
    }
    await executeCallableTest({
      name: entry.shortName,
      fullName: entry.name,
      filePath: entry.filePath,
      fn: entry.fn,
      skip: entry.skip,
    });
    if (process.exitCode && process.exitCode !== 0) {
      failure = new Error(`test set non-zero process.exitCode=${process.exitCode}`);
    }
  } catch (err) {
    failure = err;
  } finally {
    process.exitCode = prevExitCode;
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      for (const h of chain[i].afterEachHooks) {
        try {
          await h();
        } catch (err) {
          if (!failure) failure = err;
        }
      }
    }
  }
  if (failure) throw failure;
}

async function runSuiteAfterHooks(enteredSuites) {
  let firstErr = null;
  const list = [...enteredSuites].reverse();
  for (const s of list) {
    for (const h of s.afterHooks) {
      try {
        await h();
      } catch (err) {
        if (!firstErr) firstErr = err;
      }
    }
  }
  return firstErr;
}

async function takeTargetRanges(session) {
  const { result } = await session.post('Profiler.takePreciseCoverage');
  let merged = null;
  for (const script of result ?? []) {
    if (!targetUrlSet.has(script.url.split(/[?#]/)[0])) continue;
    const paint = paintV8Functions(script.functions, schemaSource.length);
    if (!merged) merged = paint;
    else for (let i = 0; i < paint.length; i += 1) merged[i] |= paint[i];
  }
  return merged ? paintToCoveredRanges(merged) : [];
}

async function runCleanPass(indices, session = null) {
  globalThis.__PPENG_MUT__ = 0;
  const enteredSuites = new Set();
  const recorded = [];
  const timings = new Map();
  const profiledFailures = [];
  const started = performance.now();
  try {
    for (const idx of indices) {
      const entry = collectedTests[idx];
      const t0 = performance.now();
      try {
        await runSingleCollectedTest(entry, enteredSuites);
      } catch (err) {
        // Pass 1 runs with V8 precise coverage enabled (2-3x slower on tight loops), which can
        // trip timing-budget assertions. Capture coverage anyway and enforce strict pass in
        // unprofiled Pass 2 (and a clean re-check).
        if (!session) throw err;
        profiledFailures.push(entry.idx);
      }
      const ms = Math.round((performance.now() - t0) * 1000) / 1000;
      timings.set(entry.idx, ms);
      if (session) {
        const coveredRanges = await takeTargetRanges(session);
        recorded.push({
          idx: entry.idx,
          fileIdx: entry.fileIdx,
          name: entry.name,
          ms,
          coveredRanges,
        });
      }
    }
  } finally {
    globalThis.__PPENG_MUT__ = 0;
    const afterErr = await runSuiteAfterHooks(enteredSuites);
    if (afterErr) throw afterErr;
  }
  return { recorded, timings, profiledFailures, durationMs: Math.round(performance.now() - started) };
}

function initFailureReason(err) {
  const raw = err?.stack || String(err ?? 'init failed');
  const line = String(raw).split('\n')[0].trim();
  return line || 'init failed';
}

async function runUnprofiledPass(indices) {
  try {
    return await runCleanPass(indices, null);
  } catch {
    // One full unprofiled re-run. A broken baseline fails again and still rejects init.
    return runCleanPass(indices, null);
  }
}

function needsProfiler(mode) {
  return mode === 'full' || mode === 'profile';
}

async function finishProfilePass(session, allIndices) {
  const importRanges = await takeTargetRanges(session);
  const pass1 = await runCleanPass(allIndices, session);
  await session.post('Profiler.stopPreciseCoverage');
  await session.post('Profiler.disable');
  session.disconnect();
  return { importRanges, pass1 };
}

async function handleInit({ targetUrl, schemaFile, testFiles, mode = 'full', verifyTestIndices }) {
  let session = null;
  try {
    globalThis.__PPENG_MUT__ = 0;
    targetUrlNorm = String(targetUrl).split(/[?#]/)[0];
    targetUrlSet = new Set([targetUrlNorm]);
    if (targetUrlNorm.startsWith('file:')) {
      try {
        targetUrlSet.add(pathToFileURL(fs.realpathSync(fileURLToPath(targetUrlNorm))).href);
      } catch {
        // target path may be virtual or non-existent on disk
      }
    }
    schemaSource = fs.readFileSync(schemaFile, 'utf8');
    targetLoaded = false;
    collectedTests.length = 0;
    pendingRegistrations.length = 0;

    installHooks();

    if (needsProfiler(mode)) {
      session = new Session();
      session.connect();
      await session.post('Profiler.enable');
      await session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
    }

    for (let fileIdx = 0; fileIdx < testFiles.length; fileIdx += 1) {
      currentFileIdx = fileIdx;
      currentFilePath = testFiles[fileIdx];
      currentSuite = createSuite('', null, fileIdx, currentFilePath, false);
      await import(pathToFileURL(testFiles[fileIdx]).href);
      if (pendingRegistrations.length) {
        await Promise.all(pendingRegistrations.splice(0));
      }
    }
    currentSuite = null;

    if (!targetLoaded) {
      return { type: 'init', ok: false, reason: `target not loaded: ${targetUrlNorm}` };
    }
    if (!collectedTests.length) {
      return { type: 'init', ok: false, reason: 'no tests collected' };
    }

    if (mode === 'fast') {
      return { type: 'init', ok: true, testsCount: collectedTests.length };
    }

    const allIndices = collectedTests.map((t) => t.idx);
    if (mode === 'verify') {
      const indices =
        Array.isArray(verifyTestIndices) && verifyTestIndices.length ? verifyTestIndices : allIndices;
      const pass = await runUnprofiledPass(indices);
      return {
        type: 'init',
        ok: true,
        testsCount: collectedTests.length,
        cleanMs: pass.durationMs,
        timings: Object.fromEntries(pass.timings),
      };
    }

    // mode === 'profile' or 'full': flush import-time coverage and run Pass 1 with per-test V8 coverage.
    const { importRanges, pass1 } = await finishProfilePass(session, allIndices);
    session = null;
    if (mode === 'profile') {
      return {
        type: 'init',
        ok: true,
        tests: pass1.recorded,
        importRanges,
        pass1Ms: pass1.durationMs,
        profiledFailures: pass1.profiledFailures,
      };
    }

    const fastestOrder = [...pass1.recorded]
      .sort((a, b) => a.ms - b.ms || a.idx - b.idx)
      .map((t) => t.idx);
    const pass2 = await runUnprofiledPass(fastestOrder);
    if (pass1.profiledFailures.length) {
      await runCleanPass(pass1.profiledFailures, null);
    }

    // Replace Pass 1 (profiler-inflated) per-test durations with true unprofiled Pass 2 durations.
    const tests = pass1.recorded.map((t) => ({
      ...t,
      ms: pass2.timings.get(t.idx) ?? t.ms,
    }));

    return {
      type: 'init',
      ok: true,
      tests,
      importRanges,
      pass1Ms: pass1.durationMs,
      pass2Ms: pass2.durationMs,
      cleanMs: pass2.durationMs,
    };
  } catch (err) {
    return { type: 'init', ok: false, reason: initFailureReason(err) };
  } finally {
    globalThis.__PPENG_MUT__ = 0;
    if (session) {
      try {
        await session.post('Profiler.stopPreciseCoverage');
      } catch {
        // ignore
      }
      try {
        await session.post('Profiler.disable');
      } catch {
        // ignore
      }
      try {
        session.disconnect();
      } catch {
        // ignore
      }
    }
  }
}

async function confirmCleanAfterKill(entry) {
  if (await verifyCleanTest(entry)) return true;
  // A scheduling spike can miss a timing budget once. Real poison fails both passes.
  return verifyCleanTest(entry);
}

async function verifyCleanTest(entry) {
  const cleanSuites = new Set();
  let ok = true;
  globalThis.__PPENG_MUT__ = 0;
  try {
    await runSingleCollectedTest(entry, cleanSuites);
  } catch {
    ok = false;
  } finally {
    const cleanAfterErr = await runSuiteAfterHooks(cleanSuites);
    if (cleanAfterErr) ok = false;
    try {
      realMock.restoreAll();
    } catch {
      // ignore
    }
    globalThis.__PPENG_MUT__ = 0;
  }
  return ok;
}

async function handleRun({ id, testIndices }) {
  const started = performance.now();
  const enteredSuites = new Set();
  let status = 'survived';
  let failedIdx = null;
  let afterErr = null;
  globalThis.__PPENG_MUT__ = id;
  try {
    for (const idx of testIndices) {
      const entry = collectedTests[idx];
      if (!entry) continue;
      try {
        await runSingleCollectedTest(entry, enteredSuites);
      } catch {
        status = 'killed';
        failedIdx = idx;
        break;
      }
    }
  } finally {
    afterErr = await runSuiteAfterHooks(enteredSuites);
    try {
      realMock.restoreAll();
    } catch {
      // ignore
    }
    globalThis.__PPENG_MUT__ = 0;
  }
  if (afterErr) {
    return { type: 'run', id, status: 'poisoned', ms: Math.round(performance.now() - started) };
  }
  if (status === 'killed' && id !== 0 && failedIdx !== null) {
    const cleanOk = await confirmCleanAfterKill(collectedTests[failedIdx]);
    if (!cleanOk) {
      return { type: 'run', id, status: 'poisoned', ms: Math.round(performance.now() - started) };
    }
  }
  return { type: 'run', id, status, ms: Math.round(performance.now() - started) };
}

function sendReply(msg) {
  if (typeof process.send === 'function' && process.connected) {
    process.send(msg);
  }
}

process.on('disconnect', () => process.exit(0));

process.on('message', async (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'init') {
    const reply = await handleInit(msg);
    sendReply(reply);
  } else if (msg.type === 'run') {
    const reply = await handleRun(msg);
    sendReply(reply);
  } else if (msg.type === 'close') {
    sendReply({ type: 'close', ok: true });
    process.exit(0);
  }
});
