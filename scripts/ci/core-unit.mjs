// Product unit tests for a PR. No coverage, browser, soak, mutation, or formal
// process lane. Those stay on the full validation that runs after main updates.
// Node tests and the agent-loop Vitest suite are independent, so they run in parallel.
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { sanitizeScriptEnv } from '../spawn-utils.mjs';
import { attachIsolatedTmp } from './test-tmpdir.mjs';
import { ROOT, discoverTests } from './test-partition.mjs';
import { defaultTestConcurrency, orderLongestFirst } from './lpt-shard.mjs';

const PREFIXES = ['packages/core/test/', 'apps/web-console/lib/', 'apps/web-console/components/'];

export function coreUnitFiles(plan = discoverTests()) {
  return orderLongestFirst(plan.unit.filter((file) => PREFIXES.some((prefix) => file.startsWith(prefix))));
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

export async function main({ files = coreUnitFiles(), concurrency = defaultTestConcurrency(), exec = process.execPath, cli } = {}) {
  if (!files.length) throw new Error('Core unit scope is empty');
  const { env, cleanup } = attachIsolatedTmp(sanitizeScriptEnv());
  try {
    cli ??= vitestCli();
    console.log(`[core-unit] ${files.length} node tests (concurrency ${concurrency}) + agent-loop vitest in parallel`);
    const results = await Promise.all([
      runNode('node tests', ['--experimental-strip-types', '--test', `--test-concurrency=${concurrency}`, ...files], ROOT, env, exec),
      runNode('agent-loop vitest', [cli, 'run'], join(ROOT, 'packages/agent-loop'), env, exec)
    ]);
    const failed = results.filter((r) => !r.ok);
    if (failed.length) throw new Error(failed.map((r) => `${r.label}: ${r.detail}`).join('; '));
  } finally {
    cleanup();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`[core-unit] ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  });
}
