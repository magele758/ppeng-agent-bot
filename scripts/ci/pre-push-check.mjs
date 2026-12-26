#!/usr/bin/env node
// Bounded pre-push / preflight gate. Reads committed blobs, never dirty WIP.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runAffectedQuickTests } from './affected-quick-tests.mjs';
import { isEligibleUnitTestFile } from './changed-tests-flake-guard.mjs';
import {
  collectComplexityReport,
  collectFormalFailures,
  collectTempDirFailures,
  gitOutput,
  rangeChangedLines,
  rangeDiff,
  readGitBlob,
  runPreCommitCheck,
} from './pre-commit-check.mjs';

const SCRIPT_DIR = fileURLToPath(new URL('.', import.meta.url));
const ZERO_SHA = /^0+$/;
const TEXT_SOURCE = /\.(tsx|ts|mts|cts|jsx|js|mjs|cjs|md|yaml|yml)$/;
const ACCEPTANCE_NOTE = '[pre-push] Put the spec in acceptance/<id>.yaml, title the test with the literal tag [AC:<id>#AC-n], and set status to implemented only after it passes. Do not use retired to skip the gate.';

function isCi(env) {
  return env.CI === 'true' || env.CI === '1';
}

export function parsePushRefs(stdin) {
  const refs = [];
  for (const line of String(stdin ?? '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 4) continue;
    refs.push({ localRef: parts[0], localSha: parts[1], remoteRef: parts[2], remoteSha: parts[3] });
  }
  return refs;
}

function mergeBase(cwd, env, left, right) {
  const result = gitOutput(cwd, ['merge-base', left, right], env);
  if (result.status !== 0) return null;
  return result.stdout.trim() || null;
}

function parentSha(cwd, env, sha) {
  const result = gitOutput(cwd, ['rev-parse', `${sha}^`], env);
  if (result.status !== 0) return null;
  return result.stdout.trim() || null;
}

function rangeForRef(cwd, env, ref) {
  if (ZERO_SHA.test(ref.localSha)) return null;
  if (ZERO_SHA.test(ref.remoteSha)) {
    const base = mergeBase(cwd, env, 'origin/main', ref.localSha) ?? parentSha(cwd, env, ref.localSha);
    return { base, tip: ref.localSha };
  }
  return { base: ref.remoteSha, tip: ref.localSha };
}

function nulSplit(text) {
  return text.split('\0').map((item) => item.trim()).filter(Boolean);
}

function namesBetween(cwd, env, base, tip) {
  const args = base
    ? ['diff', '--name-only', '--diff-filter=ACMRD', '-z', base, tip]
    : ['diff-tree', '--root', '--no-commit-id', '--name-only', '--diff-filter=ACMRD', '-r', '-z', tip];
  const result = gitOutput(cwd, args, env);
  if (result.status !== 0) return { error: result.stderr.trim() || 'git diff failed', files: [] };
  return { error: '', files: nulSplit(result.stdout) };
}

function complexityForRange(cwd, env, range, files) {
  return collectComplexityReport({
    cwd,
    env,
    files,
    prefix: '[pre-push]',
    baselineRev: range.base,
    nextSpec: (file) => `${range.tip}:${file}`,
    priorSpec: (file) => (range.base ? `${range.base}:${file}` : `missing:${file}`),
    mergeAware: false,
    changedLinesFor: (file) => rangeChangedLines(cwd, range.base, range.tip, file, env),
  });
}

function formalForRange(cwd, env, range) {
  return collectFormalFailures({
    cwd,
    env,
    files: [],
    prefix: '[pre-push]',
    rev: range.tip,
    staged: new Set(),
  });
}

function affectedForRange(cwd, env, files, spawn) {
  try {
    const result = runAffectedQuickTests({ root: cwd, env, changedFiles: files, spawnSync: spawn });
    if (result.ok) return [];
    return [`[pre-push] affected quick tests failed (exit ${result.exitCode}).`];
  } catch (error) {
    return [`[pre-push] affected quick tests failed: ${error instanceof Error ? error.message : String(error)}`];
  }
}

function fileHasAcTag(cwd, env, tip, file) {
  if (!TEXT_SOURCE.test(file)) return false;
  const blob = readGitBlob(cwd, `${tip}:${file}`, env);
  if (!blob) return false;
  return blob.toString('utf8').includes('[AC:');
}

function acceptanceNeeded(cwd, env, range, files) {
  if (files.some((file) => file.startsWith('acceptance/'))) return true;
  return files.some((file) => fileHasAcTag(cwd, env, range.tip, file));
}

function commandDetail(result) {
  return `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim();
}

function acceptanceForRange(cwd, env, spawn) {
  const script = join(SCRIPT_DIR, '../acceptance/acceptance-gate.mjs');
  const result = spawn(process.execPath, [script, '--root', cwd], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 20000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if ((result.status ?? 1) === 0) return [];
  return [commandDetail(result), ACCEPTANCE_NOTE].filter(Boolean);
}

function flakeArgs(range, tests) {
  const script = join(SCRIPT_DIR, 'changed-tests-flake-guard.mjs');
  const args = [script, '--repeats', '1', '--budget-ms', '12000', '--max-files', '8'];
  if (range.base) args.push('--base', range.base);
  args.push('--files', tests.join(','));
  return args;
}

function flakeForRange(cwd, env, range, files, spawn) {
  const tests = files
    .filter((file) => isEligibleUnitTestFile(file) && existsSync(join(cwd, file)))
    .slice(0, 8);
  if (!tests.length) return [];
  const result = spawn(process.execPath, flakeArgs(range, tests), {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 20000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if ((result.status ?? 1) === 0) return [];
  return ['[pre-push] changed-tests flake guard failed', commandDetail(result)].filter(Boolean);
}

function tscProject(cwd) {
  if (existsSync(join(cwd, 'apps/web-console/tsconfig.json'))) return 'apps/web-console';
  if (existsSync(join(cwd, 'tsconfig.json'))) return '.';
  return '';
}

function tscBin(cwd) {
  const candidate = join(cwd, 'node_modules/typescript/lib/tsc.js');
  return existsSync(candidate) ? candidate : '';
}

function diagnosticsInRange(output, files, cwd) {
  const wanted = new Set(files);
  const prefix = cwd.replaceAll('\\', '/').replace(/\/$/, '');
  const lines = [];
  for (const line of output.split('\n')) {
    const match = /^(.+?)\(\d+,\d+\):/.exec(line.trim());
    if (!match) continue;
    const raw = match[1].replaceAll('\\', '/');
    const rel = raw.startsWith(`${prefix}/`) ? raw.slice(prefix.length + 1) : raw;
    if (wanted.has(rel) || wanted.has(raw)) lines.push(line.trim());
  }
  return lines;
}

function hasFileDiagnostic(output) {
  return output.split('\n').some((line) => /\(\d+,\d+\):/.test(line));
}

function tscOutcome(result, files, cwd, command) {
  if (result.error?.code === 'ETIMEDOUT') return [`[pre-push] tsc exceeded 12s. Run: ${command}`];
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const ranged = diagnosticsInRange(output, files, cwd);
  if (ranged.length) return ranged.map((line) => `[pre-push] tsc ${line}`);
  if ((result.status ?? 1) === 0) return [];
  if (hasFileDiagnostic(output)) return [];
  return [`[pre-push] tsc failed. Run: ${command}`, output.trim()].filter(Boolean);
}

function tscSources(files) {
  return files.filter((file) => /\.tsx?$/.test(file) && !file.endsWith('.d.ts'));
}

function tscForRange(cwd, env, files, spawn) {
  const sources = tscSources(files);
  if (!sources.length) return [];
  const project = tscProject(cwd);
  const bin = tscBin(cwd);
  if (!project || !bin) return [];
  const info = join(tmpdir(), `ppeng-pre-push-tsc-${process.pid}.tsbuildinfo`);
  const args = [bin, '-p', project, '--noEmit', '--pretty', 'false', '--incremental', '--tsBuildInfoFile', info];
  const result = spawn(process.execPath, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 12000,
    maxBuffer: 8 * 1024 * 1024,
  });
  const command = `${process.execPath} ${args.join(' ')}`;
  return tscOutcome(result, sources, cwd, command);
}

function headMatchesCleanTip(cwd, env, tip) {
  const head = gitOutput(cwd, ['rev-parse', 'HEAD'], env);
  if (head.status !== 0 || head.stdout.trim() !== tip) return false;
  const status = gitOutput(cwd, ['status', '--porcelain', '--untracked-files=normal'], env);
  return status.status === 0 && !status.stdout.trim();
}

function linkIfPresent(from, to) {
  if (!existsSync(from) || existsSync(to)) return;
  try {
    symlinkSync(from, to);
  } catch {
    // Best-effort symlink for build/deps inside ephemeral worktree.
  }
}

function linkWorkspaceSubdirs(cwd, snap, parentDir, leafDir) {
  const absParent = join(cwd, parentDir);
  if (!existsSync(absParent)) return;
  for (const entry of readdirSync(absParent, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    linkIfPresent(join(absParent, entry.name, leafDir), join(snap, parentDir, entry.name, leafDir));
  }
}

function distMatchesTip(cwd, env, tip) {
  const head = gitOutput(cwd, ['rev-parse', 'HEAD'], env);
  if (head.status !== 0 || head.stdout.trim() !== tip) return false;
  const dirtySrc = gitOutput(cwd, ['diff', '--name-only', '--', 'packages', 'apps'], env);
  return dirtySrc.status === 0 && !dirtySrc.stdout.trim();
}

function withTipWorktree(cwd, env, tip, body) {
  if (headMatchesCleanTip(cwd, env, tip)) return body(cwd);
  const snap = mkdtempSync(join(tmpdir(), 'ppeng-pre-push-wt-'));
  let added = false;
  try {
    const add = gitOutput(cwd, ['worktree', 'add', '--detach', snap, tip], env);
    if (add.status !== 0) {
      return [`[pre-push] failed to materialize detached snapshot for ${tip}: ${add.stderr.trim() || `exit ${add.status}`}`];
    }
    added = true;
    linkIfPresent(join(cwd, 'node_modules'), join(snap, 'node_modules'));
    linkWorkspaceSubdirs(cwd, snap, 'packages', 'node_modules');
    linkWorkspaceSubdirs(cwd, snap, 'apps', 'node_modules');
    if (distMatchesTip(cwd, env, tip)) {
      linkWorkspaceSubdirs(cwd, snap, 'packages', 'dist');
      linkWorkspaceSubdirs(cwd, snap, 'apps', 'dist');
    }
    return body(snap);
  } finally {
    if (added) gitOutput(cwd, ['worktree', 'remove', '--force', snap], env);
    rmSync(snap, { recursive: true, force: true });
  }
}

function needsWorktreeChecks(cwd, env, range, files) {
  if (acceptanceNeeded(cwd, env, range, files)) return true;
  if (files.some((file) => isEligibleUnitTestFile(file))) return true;
  if (tscSources(files).length > 0) return true;
  return files.some(
    (file) =>
      file.endsWith('.css') ||
      file.startsWith('apps/web-console/lib/i18n/') ||
      file === 'scripts/port-utils.mjs' ||
      /^scripts\/dev-lab/.test(file),
  );
}

const CHILD_GIT_ENV_KEYS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY'];

function cleanChildEnv(env) {
  const next = { ...env };
  for (const key of CHILD_GIT_ENV_KEYS) delete next[key];
  return next;
}

function runWorktreeChecks(targetCwd, env, range, files, wantAcceptance, spawn) {
  const childEnv = cleanChildEnv(env);
  const failures = [...affectedForRange(targetCwd, childEnv, files, spawn)];
  if (wantAcceptance) failures.push(...acceptanceForRange(targetCwd, childEnv, spawn));
  failures.push(...flakeForRange(targetCwd, childEnv, range, files, spawn));
  failures.push(...tscForRange(targetCwd, childEnv, files, spawn));
  return failures;
}

function checkRange(cwd, env, range, spawn) {
  const listed = namesBetween(cwd, env, range.base, range.tip);
  if (listed.error) return { failures: [`[pre-push] ${listed.error}`], notes: [] };
  const files = listed.files;
  const complexity = complexityForRange(cwd, env, range, files);
  const failures = [
    ...complexity.failures,
    ...collectTempDirFailures(rangeDiff(cwd, range.base, range.tip, env), '[pre-push]'),
    ...formalForRange(cwd, env, range),
  ];
  const wantAcceptance = acceptanceNeeded(cwd, env, range, files);
  if (needsWorktreeChecks(cwd, env, range, files)) {
    failures.push(...withTipWorktree(cwd, env, range.tip, (snap) => runWorktreeChecks(snap, env, range, files, wantAcceptance, spawn)));
  }
  return { failures, notes: complexity.notes };
}

function combineRanges(cwd, env, ranges, spawn) {
  const failures = [];
  const notes = [];
  for (const range of ranges) {
    const report = checkRange(cwd, env, range, spawn);
    failures.push(...report.failures);
    notes.push(...report.notes);
  }
  return { failures, notes };
}

function hookFailures(cwd, env, stdin, spawn) {
  const refs = parsePushRefs(stdin);
  if (!refs.length) return { failures: [], notes: [] };
  const ranges = [];
  for (const ref of refs) {
    const range = rangeForRef(cwd, env, ref);
    if (range) ranges.push(range);
  }
  if (!ranges.length) return { failures: [], notes: [] };
  return combineRanges(cwd, env, ranges, spawn);
}

function committedRange(cwd, env) {
  const head = gitOutput(cwd, ['rev-parse', 'HEAD'], env);
  if (head.status !== 0) return null;
  const tip = head.stdout.trim();
  if (!tip) return null;
  const base = mergeBase(cwd, env, 'origin/main', tip) ?? parentSha(cwd, env, tip);
  if (base === tip) return null;
  return { base, tip };
}

function preflightFailures(cwd, env, spawn) {
  const index = runPreCommitCheck({ cwd, env, spawnSync: spawn, silent: true });
  const range = committedRange(cwd, env);
  const committed = range ? checkRange(cwd, env, range, spawn) : { failures: [], notes: [] };
  return {
    failures: [...index.failures, ...committed.failures],
    notes: [...(index.notes ?? []), ...committed.notes],
  };
}

function readStdin() {
  if (process.stdin.isTTY) return '';
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function wantsPreflight(options) {
  if (options.preflight != null) return Boolean(options.preflight);
  const argv = options.argv ?? process.argv.slice(2);
  return argv.includes('--preflight');
}

function emitReport(report) {
  for (const line of report.notes) console.log(line);
  for (const line of report.failures) console.error(line);
}

export function runPrePushCheck(options = {}) {
  const env = options.env ?? process.env;
  if (isCi(env)) {
    console.log('[pre-push] skip in CI');
    return { ok: true, failures: [], notes: [] };
  }
  if (env.SKIP_PRE_PUSH === '1') {
    console.error('[pre-push] SKIP_PRE_PUSH=1 emergency hatch. Do not set this from an agent. CI will still run the quick gate.');
    return { ok: true, failures: [], notes: [], skipped: true };
  }
  const cwd = options.cwd ?? process.cwd();
  const spawn = options.spawnSync ?? spawnSync;
  const report = wantsPreflight(options)
    ? preflightFailures(cwd, env, spawn)
    : hookFailures(cwd, env, options.stdin ?? readStdin(), spawn);
  emitReport(report);
  return { ok: report.failures.length === 0, failures: report.failures, notes: report.notes };
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return pathToFileURL(entry).href === import.meta.url;
  }
}

if (isDirectRun()) {
  const result = runPrePushCheck();
  if (!result.ok) process.exit(1);
}
