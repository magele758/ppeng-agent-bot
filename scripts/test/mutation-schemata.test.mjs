import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createTempDir } from './helpers/create-temp-dir.mjs';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { parse as parseYaml } from 'yaml';
import { generateMutants, isSyntaxValid, OPERATORS } from '../mutation/mutation-lib.mjs';
import {
  buildSchemataBatches,
  coveringTestIndices,
  paintToCoveredRanges,
  rangesCoverSpan,
} from '../mutation/schemata-lib.mjs';
import {
  MAX_CONSECUTIVE_POISONS,
  MAX_POISON_TOTAL,
  VERIFY_RETRY_DELAY_MS,
  formatSchemataSummary,
  openVerifiedBatch,
  routeWarmMiss,
} from '../mutation/run-mutation.mjs';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const RUN_MUTATION = path.join(ROOT, 'scripts/mutation/run-mutation.mjs');
const SCHEMATA_WORKER = path.join(ROOT, 'scripts/mutation/schemata-worker.mjs');
const CORE_DIST_FOR_DIFF = [
  'packages/core/dist/bots/bot-policy.js',
  'packages/core/dist/skill-proposals/validate.js',
  'packages/core/dist/model/fallback-chain.js',
];

function borrowedCheckoutRoot() {
  const link = path.join(ROOT, 'node_modules');
  if (!fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
  const main = path.dirname(fs.realpathSync(link));
  return main === ROOT ? null : main;
}

function linkBorrowedPackageModules() {
  const main = borrowedCheckoutRoot();
  if (!main) return;
  for (const pkg of ['packages/core', 'packages/agent-loop', 'packages/capability-gateway']) {
    const src = path.join(main, pkg, 'node_modules');
    const dest = path.join(ROOT, pkg, 'node_modules');
    if (!fs.existsSync(src) || fs.existsSync(dest)) continue;
    fs.symlinkSync(src, dest, 'dir');
  }
}

function cleanChildEnv(extra = {}) {
  // Explicitly set NODE_V8_COVERAGE='' because Node.js re-injects the parent's coverage dir when omitted.
  const env = { ...process.env, NODE_V8_COVERAGE: '' };
  delete env.NODE_TEST_CONTEXT;
  return { ...env, ...extra };
}

async function ensureCoreDistForDifferential() {
  linkBorrowedPackageModules();
  if (CORE_DIST_FOR_DIFF.every((relPath) => fs.existsSync(path.join(ROOT, relPath)))) return;
  const tsc = path.join(ROOT, 'node_modules/typescript/lib/tsc.js');
  await execFileAsync(process.execPath, [tsc, '-b', 'packages/core', '--noCheck', '--force', '--pretty', 'false'], {
    cwd: ROOT,
    env: cleanChildEnv(),
    maxBuffer: 16 * 1024 * 1024,
  });
}

function evalModuleExports(code) {
  const transformed = code.replace(/\bexport\s+/g, '');
  const fn = new Function(
    `${transformed}\nreturn { checkLogic, bracelessElse, classify };`,
  );
  return fn();
}

test('buildSchemataBatches packs all 10 operators with zero dropped mutants, valid syntax, and top-level/edge fallbacks [AC:ci-gate-10x-speedup#AC-4]', () => {
  const src = [
    "const TOP_SET = new Set(['rm', 'dd']);",
    'const TOP_RE = /^foo$/i;',
    'let moduleFlag = false;',
    'class Base { constructor(v) { this.v = v; } }',
    'class Derived extends Base {',
    '  constructor(x) { super(x === 1 ? true : false); }',
    '  static { const z = true; void z; }',
    '}',
    'function withDefault(flag = true) { return flag; }',
    'function checkLogic(a, b, c) { return a && b && c; }',
    'function bracelessElse(x) {',
    '  if (x > 0) return 1;',
    '  else return 2;',
    '}',
    'function touchFlag() {',
    '  if (!moduleFlag) { moduleFlag = true; return 1; }',
    '  return 0;',
    '}',
    'export function classify(a, list) {',
    '  if (!a || a.length > 3) return null;',
    "  for (let i = 0; i < list.length; i++) { if (list[i] === a) continue; list.push(a); }",
    "  const ok = /^x$/.test(a) && list.includes('y') ? true : false;",
    '  while (ok) { break; }',
    '  return ok;',
    '}',
  ].join('\n');

  const mutants = generateMutants('sample.js', src);
  assert.deepEqual(new Set(mutants.map((m) => m.operator)), new Set(OPERATORS));

  const { batches, fallbackMutants } = buildSchemataBatches('sample.js', src, mutants);
  assert.ok(batches.length > 0, 'expected at least one schemata batch');

  // Invariant 1: Every input mutant appears in EXACTLY ONE of batches or fallbackMutants.
  const seenIds = new Set();
  let batchedCount = 0;
  for (const batch of batches) {
    assert.ok(isSyntaxValid('sample.js', batch.source), 'every batch must parse cleanly');
    assert.equal(batch.mutants.length, batch.spans.length);
    assert.equal(batch.mutants.length, batch.origSpans.length);
    // Invariant 2: Non-overlapping spans in each batch, exact original slice alignment.
    let prevEnd = -1;
    for (let i = 0; i < batch.mutants.length; i += 1) {
      const m = batch.mutants[i];
      const span = batch.spans[i];
      const origSpan = batch.origSpans[i];
      assert.equal(seenIds.has(m.id), false, `duplicate mutant id ${m.id}`);
      seenIds.add(m.id);
      batchedCount += 1;
      assert.ok(origSpan.start >= prevEnd, `overlapping origSpans in batch for mutant ${m.id}`);
      prevEnd = origSpan.end;
      assert.equal(batch.source.slice(span.start, span.end), m.original);
    }
  }
  for (const m of fallbackMutants) {
    assert.equal(seenIds.has(m.id), false, `mutant ${m.id} in both batches and fallback`);
    seenIds.add(m.id);
  }
  assert.equal(seenIds.size, mutants.length, 'zero dropped mutants');
  assert.equal(batchedCount + fallbackMutants.length, mutants.length);

  // Invariant 3: Top-level, default-param, super(), static block, and module-mutable-state mutants route to fallback.
  const fallbackIds = new Set(fallbackMutants.map((m) => m.id));
  const byLine = (line) => mutants.filter((m) => m.line === line);
  for (const line of [1, 2, 6, 7, 9, 16]) {
    const lineMutants = byLine(line);
    assert.ok(lineMutants.length > 0, `expected mutants on line ${line}`);
    for (const m of lineMutants) {
      assert.ok(fallbackIds.has(m.id), `line ${line} mutant (${m.operator} ${m.original}) must be in fallbackMutants`);
    }
  }

  // Invariant 4: Logical precedence preservation (A && B && C mutating first && -> || must parse as A || (B && C)).
  const firstLogical = byLine(10).find((m) => m.operator === 'logical' && m.start === src.indexOf('&&'));
  assert.ok(firstLogical, 'expected first logical mutant on line 10');
  const logicBatch = batches.find((b) => b.mutants.some((m) => m.id === firstLogical.id));
  assert.ok(logicBatch, 'logical mutant should be batched');
  const { checkLogic } = evalModuleExports(logicBatch.source);
  try {
    globalThis.__PPENG_MUT__ = 0;
    assert.equal(checkLogic(true, true, false), false, 'clean: true && true && false === false');
    globalThis.__PPENG_MUT__ = firstLogical.id;
    assert.equal(
      checkLogic(true, true, false),
      true,
      'mutated: true || (true && false) === true (not (true || true) && false)',
    );
  } finally {
    globalThis.__PPENG_MUT__ = 0;
  }

  // Invariant 5: Braceless `if (x > 0) return 1; else return 2;` has zero dangling-else ambiguity.
  const guardMutant = byLine(12).find((m) => m.operator === 'remove-guard');
  assert.ok(guardMutant, 'expected remove-guard mutant on line 12');
  const guardBatch = batches.find((b) => b.mutants.some((m) => m.id === guardMutant.id));
  assert.ok(guardBatch, 'braceless if guard mutant should be batched');
  const { bracelessElse } = evalModuleExports(guardBatch.source);
  try {
    globalThis.__PPENG_MUT__ = 0;
    assert.equal(bracelessElse(5), 1);
    assert.equal(bracelessElse(-1), 2, 'else branch must remain attached to outer if');
    globalThis.__PPENG_MUT__ = guardMutant.id;
    assert.equal(bracelessElse(5), undefined, 'guard removed falls through without running else');
    assert.equal(bracelessElse(-1), 2);
  } finally {
    globalThis.__PPENG_MUT__ = 0;
  }
});

test('paintToCoveredRanges, rangesCoverSpan and coveringTestIndices sort covering tests fastest-first [AC:ci-gate-10x-speedup#AC-4]', () => {
  const paint = Uint8Array.from([0, 1, 1, 0, 0, 1, 1, 1, 0]);
  const ranges = paintToCoveredRanges(paint);
  assert.deepEqual(ranges, [[1, 3], [5, 8]]);
  assert.equal(rangesCoverSpan(ranges, 0, 1), false);
  assert.equal(rangesCoverSpan(ranges, 2, 4), true);
  assert.equal(rangesCoverSpan(ranges, 3, 5), false);
  assert.equal(rangesCoverSpan(ranges, 7, 8), true);
  assert.equal(rangesCoverSpan(ranges, 8, 9), false);

  const tests = [
    { idx: 0, ms: 50, coveredRanges: [[0, 10]] },
    { idx: 1, ms: 2, coveredRanges: [[4, 8]] },
    { idx: 2, ms: 15, coveredRanges: [[10, 20]] },
    { idx: 3, ms: 8, coveredRanges: [[5, 6]] },
  ];
  assert.deepEqual(coveringTestIndices(tests, 5, 7), [1, 3, 0]);
  assert.deepEqual(coveringTestIndices(tests, 12, 14), [2]);
  assert.deepEqual(coveringTestIndices(tests, 25, 30), []);
});

test('schemata-worker collects tests, records per-test V8 coverage, isolates runs, and falls back when pass 2 fails [AC:ci-gate-10x-speedup#AC-4]', async (t) => {
  const dir = createTempDir(t, 'schemata-worker-unit-');

  const targetFile = path.join(dir, 'math.mjs');
  const origSource = [
    'export function add(a, b) { return a + b; }',
    'export function isPos(x) { return x > 0; }',
  ].join('\n');
  fs.writeFileSync(targetFile, origSource);

  const testFile = path.join(dir, 'math.test.mjs');
  fs.writeFileSync(
    testFile,
    [
      "import assert from 'node:assert/strict';",
      "import { describe, it, beforeEach, afterEach } from 'node:test';",
      "import { add, isPos } from './math.mjs';",
      'let hookCount = 0;',
      "describe('math', () => {",
      '  beforeEach(() => { hookCount += 1; });',
      '  afterEach(() => { hookCount -= 1; });',
      "  it('checks add with mock and after', async (t) => {",
      '    let cleaned = false;',
      '    t.after(() => { cleaned = true; });',
      "    const fn = t.mock.fn(() => 42);",
      '    assert.equal(fn(), 42);',
      '    assert.equal(hookCount, 1);',
      '    assert.equal(add(2, 3), 5);',
      "    await t.test('subtest', () => { assert.equal(add(1, 1), 2); });",
      '    assert.equal(cleaned, false);',
      '  });',
      "  it('checks isPos', () => {",
      '    assert.equal(hookCount, 1);',
      '    assert.equal(isPos(1), true);',
      '    assert.equal(isPos(0), false);',
      '  });',
      '});',
    ].join('\n'),
  );

  const mutants = generateMutants('math.mjs', origSource);
  const boundaryM = mutants.find((m) => m.operator === 'boundary');
  assert.ok(boundaryM);
  const { batches } = buildSchemataBatches('math.mjs', origSource, mutants);
  const schemaFile = path.join(dir, 'schema.mjs');
  fs.writeFileSync(schemaFile, batches[0].source);

  const runWorkerIpc = async (initPayload, runs = []) => {
    const child = spawn(process.execPath, [SCHEMATA_WORKER], {
      cwd: dir,
      env: cleanChildEnv(),
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const send = (msg) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error(`worker timeout on ${msg.type}`));
        }, 15000);
        child.once('message', (reply) => {
          clearTimeout(timer);
          resolve(reply);
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`worker exited ${code}`));
        });
        child.send(msg);
      });
    try {
      const initReply = await send(initPayload);
      const runReplies = [];
      for (const r of runs) runReplies.push(await send(r));
      return { initReply, runReplies };
    } finally {
      try {
        if (child.connected) child.send({ type: 'close' });
      } catch {
        // ignore
      }
      child.kill('SIGKILL');
    }
  };

  // Probe on original source + verify per-test coverage separates `add` test from `isPos` test.
  const probe = await runWorkerIpc({
    type: 'init',
    targetUrl: pathToFileURL(targetFile).href,
    schemaFile: targetFile,
    testFiles: [testFile],
    mode: 'full',
  });
  assert.equal(probe.initReply.ok, true, probe.initReply.reason);
  assert.equal(probe.initReply.tests.length, 2);
  const coveringBoundary = coveringTestIndices(probe.initReply.tests, boundaryM.start, boundaryM.end);
  assert.deepEqual(coveringBoundary, [1], 'only test #1 (isPos) covers the > boundary mutant');

  // Execute mutant on schema batch: killed when running covering test [1], survived when running [0].
  const exec = await runWorkerIpc(
    {
      type: 'init',
      targetUrl: pathToFileURL(targetFile).href,
      schemaFile,
      testFiles: [testFile],
      mode: 'verify',
    },
    [
      { type: 'run', id: boundaryM.id, testIndices: [0] },
      { type: 'run', id: boundaryM.id, testIndices: [1] },
    ],
  );
  assert.equal(exec.initReply.ok, true);
  assert.equal(exec.runReplies[0].status, 'survived');
  assert.equal(exec.runReplies[1].status, 'killed');

  // Singleton-mutating test suite: passes pass 1, fails pass 2 -> worker replies ok: false for safe fallback.
  const statefulTestFile = path.join(dir, 'stateful.test.mjs');
  fs.writeFileSync(
    statefulTestFile,
    [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { add } from './math.mjs';",
      'let once = false;',
      "test('only passes once', () => { assert.equal(once, false); once = true; assert.equal(add(1, 2), 3); });",
    ].join('\n'),
  );
  const statefulProbe = await runWorkerIpc({
    type: 'init',
    targetUrl: pathToFileURL(targetFile).href,
    schemaFile: targetFile,
    testFiles: [statefulTestFile],
    mode: 'full',
  });
  assert.equal(statefulProbe.initReply.ok, false, 'pass 2 failure must force fallback to classic mode');

  // Poisoned-state detection: if a mutant leaves persistent state that causes clean code to fail,
  // handleRun MUST return status: 'poisoned' instead of falsely claiming 'killed'.
  const poisonTarget = path.join(dir, 'poison.mjs');
  const poisonSrc = [
    'const cache = new Map();',
    'export function check(k) {',
    '  if (cache.has(k)) return false;',
    '  if (k > 0) return true;',
    '  return false;',
    '}',
  ].join('\n');
  fs.writeFileSync(poisonTarget, poisonSrc);
  const poisonSchema = path.join(dir, 'poison-schema.mjs');
  fs.writeFileSync(
    poisonSchema,
    [
      'const cache = new Map();',
      'export function check(k) {',
      '  if (globalThis.__PPENG_MUT__ === 1) { cache.set(k, true); return false; }',
      '  if (cache.has(k)) return false;',
      '  if (k > 0) return true;',
      '  return false;',
      '}',
    ].join('\n'),
  );
  const poisonTest = path.join(dir, 'poison.test.mjs');
  fs.writeFileSync(
    poisonTest,
    [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { check } from './poison.mjs';",
      "test('positive returns true', () => { assert.equal(check(1), true); });",
    ].join('\n'),
  );
  const poisoned = await runWorkerIpc(
    {
      type: 'init',
      targetUrl: pathToFileURL(poisonTarget).href,
      schemaFile: poisonSchema,
      testFiles: [poisonTest],
      mode: 'verify',
    },
    [{ type: 'run', id: 1, testIndices: [0] }],
  );
  assert.equal(poisoned.initReply.ok, true);
  assert.equal(poisoned.runReplies[0].status, 'poisoned', 'clean re-check must catch poisoned worker state');
});

test('mutable top-level const containers route enclosing functions to fallback while read-only lookup Sets stay batched [AC:ci-gate-10x-speedup#AC-4]', () => {
  const src = [
    "const READONLY = new Set(['a', 'b']);",
    'const seenCache = new Set();',
    'const lookupMap = new Map();',
    'const mutatedArr = [1, 2];',
    'export function pureCheck(x) { return READONLY.has(x) && x.length > 0; }',
    'export function statefulSet(x) { const s = seenCache; if (x > 0) { s.add(x); return true; } return false; }',
    'export function statefulMap(k, v) { if (k) { lookupMap.set(k, v); return true; } return false; }',
    'export function statefulArr(v) { if (v > 0) { mutatedArr.push(v); return true; } return false; }',
  ].join('\n');
  const mutants = generateMutants('containers.js', src);
  const { batches, fallbackMutants } = buildSchemataBatches('containers.js', src, mutants);
  const batchedIds = new Set(batches.flatMap((b) => b.mutants.map((m) => m.id)));
  const fallbackIds = new Set(fallbackMutants.map((m) => m.id));
  const byLine = (line) => mutants.filter((m) => m.line === line);

  assert.ok(byLine(5).length > 0 && byLine(5).every((m) => batchedIds.has(m.id)), 'pureCheck using read-only Set stays batched');
  for (const line of [6, 7, 8]) {
    assert.ok(byLine(line).length > 0, `expected mutants on line ${line}`);
    for (const m of byLine(line)) {
      assert.ok(fallbackIds.has(m.id), `line ${line} mutant in stateful function must route to fallbackMutants`);
    }
  }

  // Verify run-mutation.mjs never marks warm-worker timeouts as detected directly.
  const runnerSrc = fs.readFileSync(RUN_MUTATION, 'utf8');
  assert.doesNotMatch(runnerSrc, /formatResult\(target,\s*m,\s*['"]timeout['"]/);
  assert.match(runnerSrc, /status\s*!==\s*['"]poisoned['"]/);
});

async function assertSchemataMatchesClassic(dir, env, modName, extraArgs) {
  const outSchemata = path.join(dir, `${modName}-schemata`);
  const outClassic = path.join(dir, `${modName}-classic`);
  const runMutation = (outDir, classic) =>
    execFileAsync(
      process.execPath,
      [RUN_MUTATION, '--module', modName, ...extraArgs, ...(classic ? ['--classic'] : []), '--no-gate', '--out', outDir],
      { cwd: ROOT, env, maxBuffer: 10 * 1024 * 1024 },
    );
  // Same module, disjoint out dirs. Run schemata then --classic sequentially per module
  // inside a 2-lane x --concurrency 2 pool (max 4 active workers, saturating 4-vCPU runners
  // without single-worker tail drag or outer NODE_V8_COVERAGE overhead).
  const schemataRun = await runMutation(outSchemata, false);
  await runMutation(outClassic, true);
  assert.match(
    schemataRun.stdout,
    /schemata summary \(warm=\d+, isolated=\d+, classicFallback=\d+, noCov=\d+, batchesFailed=\d+\)/,
    `${modName}: schemata mode must log a routing summary`,
  );

  const schemataReport = JSON.parse(fs.readFileSync(path.join(outSchemata, 'mutation-report.json'), 'utf8'));
  const classicReport = JSON.parse(fs.readFileSync(path.join(outClassic, 'mutation-report.json'), 'utf8'));
  const sm = schemataReport.modules.find((m) => m.id === modName);
  const cm = classicReport.modules.find((m) => m.id === modName);

  assert.ok(sm && cm, `missing module report for ${modName}`);
  assert.deepEqual(
    {
      total: sm.total,
      killed: sm.killed,
      timeout: sm.timeout,
      survived: sm.survived,
      noCoverage: sm.noCoverage,
      error: sm.error,
      score: sm.score,
    },
    {
      total: cm.total,
      killed: cm.killed,
      timeout: cm.timeout,
      survived: cm.survived,
      noCoverage: cm.noCoverage,
      error: cm.error,
      score: cm.score,
    },
    `${modName}: schemata and --classic must be 100% equivalent`,
  );
  assert.deepEqual(
    sm.survivors.map((s) => [s.file, s.distLine, s.id, s.status]),
    cm.survivors.map((s) => [s.file, s.distLine, s.id, s.status]),
    `${modName}: undetected mutant sets must match identically`,
  );
}

test('differential equivalence: bot-policy, skill-proposal-validate, and stateful model-fallback-chain match --classic identically [AC:ci-gate-10x-speedup#AC-4] [AC:ci-gate-formal-sharding#AC-4] [AC:ci-gate-tier2-10x#AC-5]', async (t) => {
  await ensureCoreDistForDifferential();
  const dir = createTempDir(t, 'mutation-diff-');

  const env = cleanChildEnv();

  // Longest-first queue over 2 lanes x --concurrency 2 keeps peak active workers <= 4
  // and eliminates the single-worker tail on bot-policy / model-fallback-chain.
  const queue = [
    { modName: 'bot-policy', extraArgs: ['--max-mutants', '24', '--concurrency', '2'] },
    // Sample evenly across pure + stateful (warnedGlobal/servedBySession) functions to stay well inside CI shard budget.
    { modName: 'model-fallback-chain', extraArgs: ['--max-mutants', '16', '--concurrency', '2'] },
    { modName: 'skill-proposal-validate', extraArgs: ['--max-mutants', '16', '--concurrency', '2'] },
  ];

  // Three modules use disjoint mutant targets and report directories.
  const errors = [];
  const runLane = async () => {
    while (queue.length) {
      const next = queue.shift();
      if (!next) return;
      try {
        await assertSchemataMatchesClassic(dir, env, next.modName, next.extraArgs);
      } catch (err) {
        errors.push(err);
      }
    }
  };
  await Promise.all([runLane(), runLane()]);
  if (errors.length) {
    throw new AggregateError(errors, `${errors.length} differential module(s) failed`);
  }
});

test('mutation workflow bounds concurrent slots via max-parallel <= 6 while keeping every module independently retryable and gate intact [AC:ci-gate-10x-speedup#AC-4] [AC:ci-gate-tier2-10x#AC-3]', () => {
  const workflow = parseYaml(fs.readFileSync(path.join(ROOT, '.github/workflows/mutation.yml'), 'utf8'));
  const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/mutation/mutation.config.json'), 'utf8'));
  const entries = workflow.jobs.mutate.strategy.matrix.include;
  const maxParallel = workflow.jobs.mutate.strategy['max-parallel'];

  assert.ok(Number.isInteger(maxParallel) && maxParallel >= 1 && maxParallel <= 6, `expected max-parallel in 1..6, got ${maxParallel}`);
  assert.equal(workflow.jobs.mutate.strategy['fail-fast'], false);

  const coveredModules = new Set();
  const shardsByModule = new Map();
  for (const entry of entries) {
    const modMatch = entry.args.match(/--module\s+(\S+)/);
    assert.ok(modMatch, `matrix entry ${entry.name} missing --module`);
    assert.equal(modMatch[1].includes(','), false, `matrix entry ${entry.name} must stay single-module for independent retry`);
    const mod = modMatch[1];
    const shardMatch = entry.args.match(/--shard\s+(\d+)\/(\d+)/);
    coveredModules.add(mod);
    if (shardMatch) {
      const list = shardsByModule.get(mod) ?? [];
      list.push([Number(shardMatch[1]), Number(shardMatch[2])]);
      shardsByModule.set(mod, list);
    }
  }
  assert.deepEqual([...coveredModules].sort(), Object.keys(config.modules).sort());
  for (const [mod, shards] of shardsByModule) {
    const counts = new Set(shards.map(([, total]) => total));
    assert.equal(counts.size, 1, `${mod} shard totals must agree`);
    const total = [...counts][0];
    const indices = shards.map(([idx]) => idx).sort((a, b) => a - b);
    assert.deepEqual(
      indices,
      Array.from({ length: total }, (_, i) => i + 1),
      `${mod} must cover every shard 1..${total}`,
    );
  }

  // Gate contract remains unchanged (including the parallel schemata job).
  const gate = workflow.jobs.gate;
  assert.equal(gate.name, 'Mutation gate');
  assert.deepEqual(gate.needs, ['mutate', 'schemata']);
  assert.equal(gate.if, '${{ !cancelled() }}');
  assert.ok(gate.steps.some((step) => step.run === 'test "$SHARDS" = success'));
  assert.ok(gate.steps.some((step) => step.run === 'test "$SCHEMATA" = success'));
  assert.ok(
    gate.steps.some(
      (step) => step.run?.includes('--merge coverage/mutation-shards') && !step.run.includes('--no-gate'),
    ),
  );
  assert.ok(gate.steps.some((step) => step.with?.name === 'mutation-report'));
});

const MUTANT_LOADER = path.join(ROOT, 'scripts/mutation/mutant-loader.mjs');

function freshBatch(ids) {
  return {
    bIdx: 3,
    queue: ids.map((id) => ({ id })),
    consecutivePoisons: 0,
    poisonCount: 0,
    consecutiveCrashes: 0,
    failed: false,
    started: false,
    verified: false,
  };
}

function warmMsg(id, status, extra = {}) {
  return { ok: true, timedOut: false, msg: { type: 'run', id, status }, ...extra };
}

function spawnSchemataSession() {
  const child = spawn(process.execPath, [SCHEMATA_WORKER], {
    env: cleanChildEnv(),
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const send = (msg) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`worker timeout on ${msg.type}`));
      }, 15000);
      child.once('message', (reply) => {
        clearTimeout(timer);
        resolve(reply);
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`worker exited ${code}`));
      });
      child.send(msg);
    });
  return { child, send };
}

async function withWorker(fn) {
  const session = spawnSchemataSession();
  try {
    return await fn(session.send);
  } finally {
    try {
      if (session.child.connected) session.child.send({ type: 'close' });
    } catch {
      // ignore
    }
    session.child.kill('SIGKILL');
  }
}

async function runClassic(cwd, target, source, testFile) {
  const env = cleanChildEnv({ MUTATION_TARGET: fs.realpathSync(target), MUTATION_SOURCE: source });
  try {
    const res = await execFileAsync(process.execPath, ['--import', MUTANT_LOADER, '--test', testFile], { cwd, env });
    return { code: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

function writePoisonFixture(dir) {
  const target = path.join(dir, 'poison.mjs');
  const schema = path.join(dir, 'poison-schema.mjs');
  const classicMutant = path.join(dir, 'poison-mutant.mjs');
  const testFile = path.join(dir, 'poison.test.mjs');
  fs.writeFileSync(
    target,
    ['export function check(k) {', '  return k > 0;', '}'].join('\n'),
  );
  fs.writeFileSync(
    schema,
    [
      'const cache = new Map();',
      'export function check(k) {',
      '  if (globalThis.__PPENG_MUT__ === 1) { cache.set(k, true); return false; }',
      '  if (cache.has(k)) return false;',
      '  return k > 0;',
      '}',
    ].join('\n'),
  );
  fs.writeFileSync(
    classicMutant,
    ['export function check() {', '  return false;', '}'].join('\n'),
  );
  fs.writeFileSync(
    testFile,
    [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { check } from './poison.mjs';",
      "test('positive returns true', () => { assert.equal(check(1), true); });",
    ].join('\n'),
  );
  return { target, schema, classicMutant, testFile };
}

function writeJitterFixture(dir) {
  const target = path.join(dir, 'jitter.mjs');
  const testFile = path.join(dir, 'jitter.test.mjs');
  fs.writeFileSync(target, 'export function value() { return 1; }\n');
  fs.writeFileSync(
    testFile,
    [
      "import test from 'node:test';",
      "import { value } from './jitter.mjs';",
      'let cleanRuns = 0;',
      "test('budget', () => {",
      '  if (globalThis.__PPENG_MUT__ === 9 || globalThis.__PPENG_MUT__ === 8) throw new Error("mutant");',
      '  cleanRuns += 1;',
      '  if (cleanRuns === 2) throw new Error("cpu jitter");',
      '  if (value() !== 1) throw new Error("value");',
      '});',
    ].join('\n'),
  );
  return { target, testFile };
}

function writePass2Fixture(dir) {
  const target = path.join(dir, 'pass2.mjs');
  const testFile = path.join(dir, 'pass2.test.mjs');
  fs.writeFileSync(target, 'export function value() { return 1; }\n');
  fs.writeFileSync(
    testFile,
    [
      "import test from 'node:test';",
      "import { value } from './pass2.mjs';",
      'let runs = 0;',
      "test('pass2 jitter', () => {",
      '  runs += 1;',
      '  if (runs === 2) throw new Error("transient-pass2");',
      '  if (value() !== 1) throw new Error("value");',
      '});',
    ].join('\n'),
  );
  return { target, testFile };
}

function writeVerifyBoomFixture(dir) {
  const target = path.join(dir, 'boom.mjs');
  const testFile = path.join(dir, 'boom.test.mjs');
  fs.writeFileSync(target, 'export function value() { return 1; }\n');
  fs.writeFileSync(
    testFile,
    [
      "import test from 'node:test';",
      "import { value } from './boom.mjs';",
      "test('always fails', () => { if (value() !== 1) throw new Error('value'); throw new Error('boom-verify-line'); });",
    ].join('\n'),
  );
  return { target, testFile };
}

function assertIsolatedPoisonDoesNotDump() {
  const batch = freshBatch([1, 2, 3, 4]);
  const classic = [];
  const firstMutant = batch.queue.shift();
  const first = routeWarmMiss(batch, warmMsg(firstMutant.id, 'poisoned'), firstMutant, classic);
  assert.equal(first.action, 'recheck');
  assert.notEqual(first.action, 'record');
  assert.deepEqual(batch.queue.map((m) => m.id), [2, 3, 4]);
  const recordedMutant = batch.queue.shift();
  const recorded = routeWarmMiss(batch, warmMsg(recordedMutant.id, 'killed'), recordedMutant, classic);
  assert.equal(recorded.action, 'record');
  assert.equal(recorded.status, 'killed');
  assert.equal(batch.consecutivePoisons, 0);
  const laterMutant = batch.queue.shift();
  const later = routeWarmMiss(batch, warmMsg(laterMutant.id, 'poisoned'), laterMutant, classic);
  assert.equal(later.action, 'recheck');
  assert.equal(batch.failed, false);
  assert.deepEqual(batch.queue.map((m) => m.id), [4]);
  const timedOut = routeWarmMiss(batch, { ok: false, timedOut: true }, { id: 5 }, classic);
  assert.equal(timedOut.action, 'recheck');
  assert.equal(batch.failed, false);
  assert.deepEqual(batch.queue.map((m) => m.id), [4]);
}

function assertConsecutivePoisonAbandons() {
  const batch = freshBatch([3, 4]);
  const classic = [];
  routeWarmMiss(batch, warmMsg(1, 'poisoned'), { id: 1 }, classic);
  const second = routeWarmMiss(batch, warmMsg(2, 'poisoned'), { id: 2 }, classic);
  assert.equal(second.action, 'abandon');
  assert.equal(second.reason, 'consecutive-poison');
  assert.equal(batch.failed, true);
  assert.deepEqual(batch.queue, []);
  assert.deepEqual(classic.map((m) => m.id), [1, 2, 3, 4]);
}

function assertPoisonBudgetAbandons() {
  const batch = freshBatch([9]);
  const classic = [];
  for (let i = 1; i < MAX_POISON_TOTAL; i += 1) {
    const miss = routeWarmMiss(batch, warmMsg(i, 'poisoned'), { id: i }, classic);
    assert.equal(miss.action, 'recheck');
    const ok = routeWarmMiss(batch, warmMsg(100 + i, 'survived'), { id: 100 + i }, classic);
    assert.equal(ok.action, 'record');
  }
  const last = routeWarmMiss(batch, warmMsg(50, 'poisoned'), { id: 50 }, classic);
  assert.equal(last.action, 'abandon');
  assert.equal(last.reason, 'poison-budget');
  assert.equal(batch.failed, true);
  assert.deepEqual(batch.queue, []);
}

test('persistent poison stays poisoned and classic recheck kills the mutant [AC:ci-gate-formal-sharding#AC-4]', async (t) => {
  const dir = createTempDir(t, 'schemata-poison-guard-');
  const fixture = writePoisonFixture(dir);
  const poisoned = await withWorker((send) =>
    send({
      type: 'init',
      targetUrl: pathToFileURL(fixture.target).href,
      schemaFile: fixture.schema,
      testFiles: [fixture.testFile],
      mode: 'verify',
    }).then(async (initReply) => {
      const runReply = await send({ type: 'run', id: 1, testIndices: [0] });
      return { initReply, runReply };
    }),
  );
  assert.equal(poisoned.initReply.ok, true, poisoned.initReply.reason);
  assert.equal(poisoned.runReply.status, 'poisoned');
  assert.notEqual(poisoned.runReply.status, 'killed');

  const mutant = await runClassic(dir, fixture.target, fixture.classicMutant, fixture.testFile);
  const clean = await runClassic(dir, fixture.target, fixture.target, fixture.testFile);
  assert.notEqual(mutant.code, 0, `${mutant.stdout}\n${mutant.stderr}`);
  assert.equal(clean.code, 0, `${clean.stdout}\n${clean.stderr}`);

  const batch = freshBatch([2, 3]);
  const classic = [];
  const miss = routeWarmMiss(batch, warmMsg(1, 'poisoned'), { id: 1 }, classic);
  assert.equal(miss.action, 'recheck');
  assert.equal(batch.failed, false);
  assert.deepEqual(batch.queue.map((m) => m.id), [2, 3]);
  assert.deepEqual(classic.map((m) => m.id), [1]);

  const boomDir = createTempDir(t, 'schemata-verify-reason-');
  const boom = writeVerifyBoomFixture(boomDir);
  const failed = await withWorker((send) =>
    send({
      type: 'init',
      targetUrl: pathToFileURL(boom.target).href,
      schemaFile: boom.target,
      testFiles: [boom.testFile],
      mode: 'verify',
    }),
  );
  assert.equal(failed.ok, false);
  assert.match(failed.reason, /boom-verify-line/);
  assert.equal(failed.reason.includes('\n'), false);
});

test('one timing miss recovers without dumping later mutants [AC:ci-gate-formal-sharding#AC-4]', async (t) => {
  assert.equal(MAX_CONSECUTIVE_POISONS, 2);
  assert.equal(MAX_POISON_TOTAL, 5);
  assert.equal(VERIFY_RETRY_DELAY_MS, 100);

  const dir = createTempDir(t, 'schemata-jitter-');
  const fixture = writeJitterFixture(dir);
  const jitter = await withWorker((send) =>
    send({
      type: 'init',
      targetUrl: pathToFileURL(fixture.target).href,
      schemaFile: fixture.target,
      testFiles: [fixture.testFile],
      mode: 'verify',
    }).then(async (initReply) => {
      const first = await send({ type: 'run', id: 9, testIndices: [0] });
      const second = await send({ type: 'run', id: 8, testIndices: [0] });
      return { initReply, first, second };
    }),
  );
  assert.equal(jitter.initReply.ok, true, jitter.initReply.reason);
  assert.equal(jitter.first.status, 'killed');
  assert.equal(jitter.second.status, 'killed');
  assert.notEqual(jitter.first.status, 'poisoned');
  assert.notEqual(jitter.second.status, 'poisoned');

  const passDir = createTempDir(t, 'schemata-pass2-');
  const pass2 = writePass2Fixture(passDir);
  const recovered = await withWorker((send) =>
    send({
      type: 'init',
      targetUrl: pathToFileURL(pass2.target).href,
      schemaFile: pass2.target,
      testFiles: [pass2.testFile],
      mode: 'full',
    }),
  );
  assert.equal(recovered.ok, true, recovered.reason);

  assertIsolatedPoisonDoesNotDump();
  assertConsecutivePoisonAbandons();
  assertPoisonBudgetAbandons();

  let calls = 0;
  const batch = freshBatch([1, 2]);
  const classic = [];
  const worker = await openVerifiedBatch('mod', batch, { classicFallbacks: classic }, async () => {
    calls += 1;
    if (calls === 1) return { worker: null, initRes: { ok: false, timedOut: true } };
    return { worker: { id: 'warm' }, initRes: { ok: true, msg: { ok: true } } };
  });
  assert.equal(calls, 2);
  assert.equal(worker.id, 'warm');
  assert.equal(batch.verified, true);
  assert.equal(batch.failed, false);
  assert.equal(classic.length, 0);

  const doomed = freshBatch([7, 8]);
  const dumped = [];
  const lines = [];
  const orig = console.log;
  console.log = (...args) => {
    lines.push(args.join(' '));
  };
  try {
    const none = await openVerifiedBatch('mod', doomed, { classicFallbacks: dumped }, async () => ({
      worker: null,
      initRes: { ok: false, msg: { reason: 'budget exceeded\nstack' } },
    }));
    assert.equal(none, null);
  } finally {
    console.log = orig;
  }
  assert.equal(doomed.failed, true);
  assert.deepEqual(doomed.queue, []);
  assert.deepEqual(dumped.map((m) => m.id), [7, 8]);
  assert.equal(
    lines[0],
    '[mutation] mod: schemata batch 3 verify failed (budget exceeded); falling back 2 mutant(s) to classic',
  );
});

test('schemata summary names warm, isolated, and classic fallback counts [AC:ci-gate-formal-sharding#AC-4]', () => {
  const line = formatSchemataSummary('command-hardline', {
    warm: 1379,
    isolated: 20,
    classic: 153,
    noCov: 4,
    batchesFailed: 0,
  });
  assert.equal(
    line,
    '[mutation] command-hardline: schemata summary (warm=1379, isolated=20, classicFallback=153, noCov=4, batchesFailed=0)',
  );
  assert.match(fs.readFileSync(RUN_MUTATION, 'utf8'), /console\.log\(formatSchemataSummary\(/);
});

test('run-mutation strips inherited NODE_V8_COVERAGE from schemata and classic child workers', async (t) => {
  await ensureCoreDistForDifferential();
  const dir = createTempDir(t, 'mutation-v8-cov-isolation-');
  for (const mode of ['schemata', 'classic']) {
    const outerCov = path.join(dir, `outer-cov-${mode}`);
    fs.mkdirSync(outerCov, { recursive: true });
    const env = cleanChildEnv({ NODE_V8_COVERAGE: outerCov });
    const outDir = path.join(dir, mode);
    const args = [
      RUN_MUTATION,
      '--module', 'skill-proposal-validate',
      '--max-mutants', '2',
      '--concurrency', '1',
      ...(mode === 'classic' ? ['--classic'] : []),
      '--no-gate',
      '--out', outDir,
    ];
    await execFileAsync(process.execPath, args, { cwd: ROOT, env, maxBuffer: 10 * 1024 * 1024 });
    // Only the parent run-mutation.mjs process itself may emit a single V8 file; its mutant/schemata
    // child workers must never dump mutated coverage into the outer directory.
    const files = fs.readdirSync(outerCov).filter((f) => f.endsWith('.json'));
    assert.ok(files.length <= 1, `${mode} leaked child V8 coverage files: ${files.length}`);
  }
});
