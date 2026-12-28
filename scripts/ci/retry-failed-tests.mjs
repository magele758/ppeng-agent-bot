#!/usr/bin/env node
/**
 * Run a `node --test` npm script; when it fails, re-run each failing test FILE once in its own
 * process. Files that pass on retry are flaky: unlisted failures fail the step, which emits ::warning
 * annotations, a step-summary section and a JSON report. A file that fails twice fails the step.
 *
 * Usage: node scripts/ci/retry-failed-tests.mjs [--script test:unit] [--label unit] [--report <file.json>]
 *        [--junit <file.xml>] [--max-retry-files 10] [--cwd <dir with package.json>]
 *        [--lane unit|formal] [--shard k/N (unit or formal)] [--concurrency N]
 *
 * --junit writes JUnit for the first pass to <file.xml> and for each retry to <file>.retry-N.xml.
 */
import { spawnSync } from 'node:child_process';
import { discoverTests } from './test-partition.mjs';
import { defaultTestConcurrency, orderLongestFirst, parseShardSpec, shardLaneFiles } from './lpt-shard.mjs';
import { shellQuote } from './flaky-retry-lib.mjs';
import { sanitizeScriptEnv } from '../spawn-utils.mjs';
import { attachIsolatedTmp } from './test-tmpdir.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DEFAULT_MAX_RETRY_FILES,
  buildReport,
  buildRetryArgs,
  buildShellCommand,
  classifyRetry,
  groupFailuresByFile,
  parseFailureLines,
  renderAnnotations,
  renderSummary,
  retryPlan,
  splitNodeTestCommand
} from './flaky-retry-lib.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const UNIT_TEST_TIMEOUT_MS = 120_000;
export const FORMAL_TEST_TIMEOUT_MS = 600_000;

function laneTimeoutMs(lane) {
  if (lane === 'formal') return FORMAL_TEST_TIMEOUT_MS;
  if (lane === 'unit') return UNIT_TEST_TIMEOUT_MS;
  return null;
}

/** Insert `--test-timeout` after `--test` unless the command already carries one. */
export function ensureTestTimeout(flags, timeoutMs) {
  if (flags.some((flag) => flag === '--test-timeout' || flag.startsWith('--test-timeout='))) return flags;
  const next = [...flags];
  const at = next.indexOf('--test');
  if (at === -1) throw new Error('expected --test in node flags');
  next.splice(at + 1, 0, `--test-timeout=${timeoutMs}`);
  return next;
}
const REPORTER = fileURLToPath(new URL('./failed-tests-reporter.mjs', import.meta.url));
const ORDERED_RUNNER = fileURLToPath(new URL('./run-ordered-tests.mjs', import.meta.url));

function parseArgs(argv) {
  const args = { script: 'test:unit', label: 'unit', report: null, junit: null, maxRetryFiles: DEFAULT_MAX_RETRY_FILES, cwd: REPO_ROOT };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--script') args.script = argv[++i];
    else if (a === '--lane') args.lane = argv[++i];
    else if (a === '--junit') args.junit = path.resolve(argv[++i]);
    else if (a === '--label') args.label = argv[++i];
    else if (a === '--report') args.report = argv[++i];
    else if (a === '--max-retry-files') args.maxRetryFiles = Number(argv[++i]);
    else if (a === '--cwd') args.cwd = path.resolve(argv[++i]);
    else if (a === '--shard') args.shard = parseShardSpec(argv[++i]);
    else if (a === '--concurrency') {
      const raw = argv[++i];
      if (!/^[1-9]\d*$/.test(String(raw))) throw new Error(`Invalid --concurrency "${raw}": expected a positive integer`);
      args.concurrency = Number(raw);
    }
    else throw new Error(`unknown argument: ${a}`);
  }
  return args;
}

/** Replace (or add) the `--test-concurrency=` flag; every other flag is kept as is. */
function withConcurrency(flags, concurrency) {
  const next = flags.filter((f) => !f.startsWith('--test-concurrency='));
  const at = next.indexOf('--test');
  next.splice(at + 1, 0, `--test-concurrency=${concurrency}`);
  return next;
}

function resolveRunTarget(args, root) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  let command = pkg.scripts?.[args.script];
  if (args.shard && args.lane !== 'unit' && args.lane !== 'formal') throw new Error('--shard is only valid with --lane unit or formal');
  if (args.lane) {
    if (!['unit', 'formal'].includes(args.lane) || args.script !== 'test:unit') throw new Error('Invalid test partition');
    const plan = discoverTests({ root, command });
    const selected = args.shard ? shardLaneFiles(args.lane, plan[args.lane], args.shard) : plan[args.lane];
    if (!selected.length) throw new Error(`Empty ${args.lane} selection${args.shard ? ` for shard ${args.shard.index}/${args.shard.count}` : ''}`);
    // Formal tests already parallelize internally and reuse per-run evidence sequentially across files.
    const concurrency = args.concurrency ?? (args.lane === 'unit' ? defaultTestConcurrency() : undefined);
    const flags = concurrency ? withConcurrency(plan.flags, concurrency) : plan.flags;
    const timeoutMs = laneTimeoutMs(args.lane);
    const timed = timeoutMs ? ensureTestTimeout(flags, timeoutMs) : flags;
    const orderedFiles = orderLongestFirst(selected);
    command = ['node', ...timed, ...orderedFiles.map(shellQuote)].join(' ');
    return { command, orderedFiles };
  }
  if (args.concurrency && command) {
    const { flags, patterns } = splitNodeTestCommand(command);
    command = ['node', ...withConcurrency(flags, args.concurrency), ...patterns].join(' ');
  }
  if (!command) throw new Error(`package.json has no script "${args.script}"`);
  return { command, orderedFiles: null };
}

export function resolveCommand(args, root) {
  return resolveRunTarget(args, root).command;
}

export function buildOrderedLaneArgs(flags, orderedFiles, { failuresFile, junit } = {}) {
  const runtimeFlags = [];
  let concurrencyFlag = null;
  let timeoutFlag = null;
  for (let i = 0; i < flags.length; i += 1) {
    const flag = flags[i];
    if (flag === '--test') continue;
    if (flag.startsWith('--test-concurrency=')) {
      concurrencyFlag = flag;
      continue;
    }
    if (flag === '--test-concurrency' && i + 1 < flags.length) {
      concurrencyFlag = `--test-concurrency=${flags[++i]}`;
      continue;
    }
    if (flag.startsWith('--test-timeout=')) {
      timeoutFlag = flag;
      continue;
    }
    if (flag === '--test-timeout' && i + 1 < flags.length) {
      timeoutFlag = `--test-timeout=${flags[++i]}`;
      continue;
    }
    runtimeFlags.push(flag);
  }
  const runnerFlags = [];
  if (concurrencyFlag) runnerFlags.push(concurrencyFlag);
  if (timeoutFlag) runnerFlags.push(timeoutFlag);
  if (failuresFile) runnerFlags.push(`--failures=${failuresFile}`);
  if (junit) runnerFlags.push(`--junit=${junit}`);
  return [...runtimeFlags, ORDERED_RUNNER, ...runnerFlags, '--', ...orderedFiles];
}

function main(isolatedTmp, isolatedEnv) {
  const args = parseArgs(process.argv.slice(2));
  const root = args.cwd;
  const { command, orderedFiles } = resolveRunTarget(args, root);
  const { flags } = splitNodeTestCommand(command);

  const tmp = fs.mkdtempSync(path.join(isolatedTmp || os.tmpdir(), 'retry-failed-tests-'));
  try {
    const failuresFile = path.join(tmp, 'failures.jsonl');
    if (args.junit) fs.mkdirSync(path.dirname(args.junit), { recursive: true });
    const junitFlags = (file) => (file ? ['--test-reporter=junit', `--test-reporter-destination=${file}`] : []);

    console.log(`[retry-failed-tests] pnpm run ${args.script} (first pass)`);
    const first = orderedFiles
      ? spawnSync(
          process.execPath,
          buildOrderedLaneArgs(flags, orderedFiles, { failuresFile, junit: args.junit }),
          { cwd: root, stdio: 'inherit', env: isolatedEnv }
        )
      : spawnSync(
          'sh',
          [
            '-c',
            buildShellCommand(command, {
              nodeBin: process.execPath,
              extraFlags: [
                '--test-reporter=spec',
                '--test-reporter-destination=stdout',
                `--test-reporter=${REPORTER}`,
                `--test-reporter-destination=${failuresFile}`,
                ...junitFlags(args.junit)
              ]
            })
          ],
          { cwd: root, stdio: 'inherit', env: isolatedEnv }
        );
    const firstExitCode = first.status ?? 1;
    const failures = fs.existsSync(failuresFile) ? parseFailureLines(fs.readFileSync(failuresFile, 'utf8')) : [];
    const { files, unattributed } = groupFailuresByFile(failures, root);
    const plan = retryPlan({ exitCode: firstExitCode, files, unattributed, maxRetryFiles: args.maxRetryFiles });

    let flaky = [];
    let failed = plan.pass ? [] : files;
    if (plan.retry) {
      const retryExitCodes = {};
      for (const [i, group] of files.entries()) {
        console.log(`\n[retry-failed-tests] retrying in isolation: ${group.file}`);
        // The acceptance gate reads `<name>.retry-N.xml` as another run of `<name>.xml`.
        const retryJunit = args.junit ? args.junit.replace(/(\.xml)?$/, `.retry-${i + 1}.xml`) : null;
        const retryFlags = [
          ...flags,
          ...(retryJunit ? ['--test-reporter=spec', '--test-reporter-destination=stdout', ...junitFlags(retryJunit)] : [])
        ];
        const r = spawnSync(process.execPath, buildRetryArgs(retryFlags, group.file), { cwd: root, stdio: 'inherit', env: isolatedEnv });
        retryExitCodes[group.file] = r.status ?? 1;
      }
      ({ flaky, failed } = classifyRetry(files, retryExitCodes));
    } else if (!plan.pass) {
      console.log(`\n::error title=${args.script} failed::${plan.reason}; not retried`);
    }

    const report = buildReport({ label: args.label, script: args.script, firstExitCode, plan, flaky, failed });
    if (!report.pass && flaky.length) console.log('::error::Unlisted retry recovery is not a clean pass');
    for (const line of renderAnnotations({ flaky, failed: plan.retry ? failed : [] }, args.label)) console.log(line);
    const summary = renderSummary({ flaky, failed: plan.retry ? failed : [] }, args.label);
    if (summary && process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
    if (args.report) {
      fs.mkdirSync(path.dirname(path.resolve(args.report)), { recursive: true });
      fs.writeFileSync(args.report, `${JSON.stringify(report, null, 2)}\n`);
    }
    console.log(
      `\n[retry-failed-tests] ${report.pass ? 'PASS' : 'FAIL'}: first exit=${firstExitCode}, ` +
        `flaky=${flaky.length}, failed=${report.pass ? 0 : failed.length}`
    );
    return report.pass ? 0 : 1;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function invokedDirectly() {
  const entry = process.argv[1];
  return Boolean(entry) && import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

if (invokedDirectly()) {
  const { dir: isolatedTmp, env: isolatedEnv, cleanup } = attachIsolatedTmp(sanitizeScriptEnv());
  let exitCode = 2;
  try {
    exitCode = main(isolatedTmp, isolatedEnv);
  } catch (err) {
    console.error(`[retry-failed-tests] ${err instanceof Error ? err.stack : err}`);
    exitCode = 2;
  } finally {
    cleanup();
  }
  process.exit(exitCode);
}
