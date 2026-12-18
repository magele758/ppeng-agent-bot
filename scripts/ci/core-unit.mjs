// Product unit tests for a PR. No coverage, browser, soak, mutation, or formal
// process lane. Those stay on the full validation that runs after main updates.
// Node tests and the agent-loop Vitest suite are independent, so they run in parallel.
// --shard k/N selects one closed LPT slice of the node tests. Vitest is one suite,
// so only an unsharded run and shard 1 execute it.
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { sanitizeScriptEnv } from '../spawn-utils.mjs';
import { attachIsolatedTmp } from './test-tmpdir.mjs';
import { ROOT, discoverTests } from './test-partition.mjs';
import { defaultTestConcurrency, orderLongestFirst, parseShardSpec, shardFilesLpt } from './lpt-shard.mjs';

const PREFIXES = ['packages/core/test/', 'apps/web-console/lib/', 'apps/web-console/components/', 'apps/web-console/styles/'];
// Shard 1 also runs agent-loop Vitest (~38s wall across 4 workers), so seed its LPT bucket
// to shift node tests to shard 2 and balance total wall time across both shards.
const VITEST_HEADSTART_MS = 140_000;

export function coreUnitFiles(plan = discoverTests()) {
  return orderLongestFirst(plan.unit.filter((file) => PREFIXES.some((prefix) => file.startsWith(prefix))));
}

/** One closed LPT slice. No shard returns the full longest-first list unchanged. */
export function selectCoreUnitFiles(files, shard) {
  const list = files ?? coreUnitFiles();
  if (!shard) return list;
  const initialTotals =
    shard.count >= 2 && list.length > shard.count
      ? [VITEST_HEADSTART_MS, ...Array(shard.count - 1).fill(0)]
      : undefined;
  return shardFilesLpt(list, shard, undefined, initialTotals);
}

/** Agent-loop Vitest is not file-sharded. Shard k>1 must not run it again. */
export function coreUnitIncludesVitest(shard) {
  return !shard || shard.index === 1;
}

export const DEFAULT_TEST_TIMEOUT_MS = 120_000;

function parseTimeoutMs(raw) {
  if (!/^[1-9]\d*$/.test(String(raw ?? ''))) throw new Error(`Invalid --test-timeout "${raw ?? ''}"`);
  return Number(raw);
}

/** Node test argv. `--test-timeout` defaults to 120s and can be overridden. */
export function coreUnitNodeArgs(concurrency, files, testTimeoutMs = DEFAULT_TEST_TIMEOUT_MS) {
  return ['--experimental-strip-types', '--test', `--test-timeout=${testTimeoutMs}`, `--test-concurrency=${concurrency}`, ...files];
}

/**
 * Full CLI parse. `parseCoreUnitArgs` stays `{ shard }` so existing callers keep their shape.
 * `--test-timeout=<ms>` and `--test-timeout <ms>` override the 120s default.
 */
export function parseCoreUnitOptions(argv) {
  let shard;
  let testTimeoutMs = DEFAULT_TEST_TIMEOUT_MS;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--test-timeout' || arg.startsWith('--test-timeout=')) {
      const raw = arg.startsWith('--test-timeout=') ? arg.slice('--test-timeout='.length) : argv[i + 1];
      if (!arg.startsWith('--test-timeout=')) i += 1;
      testTimeoutMs = parseTimeoutMs(raw);
      continue;
    }
    if (arg !== '--shard') throw new Error(`Unknown argument ${arg}`);
    if (shard) throw new Error('Duplicate --shard');
    shard = parseShardSpec(argv[i + 1]);
    i += 1;
  }
  return { shard, testTimeoutMs };
}

export function parseCoreUnitArgs(argv) {
  return { shard: parseCoreUnitOptions(argv).shard };
}

/** Run `node <args>` asynchronously, resolving `{ label, ok, detail }` instead of throwing. */
export function runNode(label, args, cwd = ROOT, env = sanitizeScriptEnv(), exec = process.execPath) {
  return new Promise((resolve) => {
    const child = spawn(exec, args, { cwd, env, stdio: 'inherit' });
    child.once('error', (error) => resolve({ label, ok: false, detail: error.message }));
    child.once('close', (code, signal) => {
      resolve(code === 0 ? { label, ok: true } : { label, ok: false, detail: `exit ${code ?? signal}` });
    });
  });
}

function vitestCli() {
  const require = createRequire(join(ROOT, 'packages/agent-loop/package.json'));
  return join(dirname(require.resolve('vitest/package.json')), 'vitest.mjs');
}

function logCoreUnitPlan(selected, shard, withVitest, concurrency) {
  if (!shard) {
    console.log(`[core-unit] ${selected.length} node tests (concurrency ${concurrency}) + agent-loop vitest in parallel`);
    return;
  }
  const vitest = withVitest ? ' + agent-loop vitest' : '';
  console.log(`[core-unit] shard ${shard.index}/${shard.count}: ${selected.length} node tests (concurrency ${concurrency})${vitest}`);
}

export async function main({ files, shard, concurrency = defaultTestConcurrency(), exec = process.execPath, cli, testTimeoutMs = DEFAULT_TEST_TIMEOUT_MS } = {}) {
  const selected = selectCoreUnitFiles(files, shard);
  const withVitest = coreUnitIncludesVitest(shard);
  if (!selected.length && (!withVitest || !shard)) throw new Error('Core unit scope is empty');
  const { env, cleanup } = attachIsolatedTmp(sanitizeScriptEnv());
  try {
    if (withVitest) cli ??= vitestCli();
    logCoreUnitPlan(selected, shard, withVitest, concurrency);
    const jobs = [];
    if (selected.length) {
      jobs.push(runNode('node tests', coreUnitNodeArgs(concurrency, selected, testTimeoutMs), ROOT, env, exec));
    }
    if (withVitest) {
      jobs.push(runNode('agent-loop vitest', [cli, 'run'], join(ROOT, 'packages/agent-loop'), env, exec));
    }
    if (!jobs.length) throw new Error('Core unit scope is empty');
    const results = await Promise.all(jobs);
    const failed = results.filter((r) => !r.ok);
    if (failed.length) throw new Error(failed.map((r) => `${r.label}: ${r.detail}`).join('; '));
  } finally {
    cleanup();
  }
}

function reportFailure(error) {
  console.error(`[core-unit] ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { shard, testTimeoutMs } = parseCoreUnitOptions(process.argv.slice(2));
    main({ shard, testTimeoutMs }).catch(reportFailure);
  } catch (error) {
    reportFailure(error);
  }
}
