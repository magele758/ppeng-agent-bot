// Shared git comparison target for quick-gate guards.
// Local dirty trees include staged, unstaged, and untracked paths.
// CI push events fail closed when CI_PUSH_BEFORE is missing, all-zero, or unresolvable.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sanitizeScriptEnv } from '../spawn-utils.mjs';
import { git } from './base-revision.mjs';

const MAX_DIFF_BUFFER = 64 * 1024 * 1024;
const BASE_ENV_KEYS = ['CHANGED_COMPLEXITY_BASE', 'TEMP_DIR_GUARD_BASE'];

export class DiffTargetError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DiffTargetError';
    this.code = 'DIFF_TARGET';
  }
}

function cliBaseFromArg(arg, next) {
  if (arg === '--base' && next) return next;
  if (typeof arg === 'string' && arg.startsWith('--base=')) return arg.slice('--base='.length);
  return null;
}

export function parseCliBase(argv = []) {
  for (let i = 0; i < argv.length; i += 1) {
    const found = cliBaseFromArg(argv[i], argv[i + 1]);
    if (found) return found;
  }
  return null;
}

export function isZeroSha(ref) {
  return typeof ref === 'string' && /^0+$/.test(ref);
}

export function normalizeRelPath(file) {
  return String(file ?? '').replaceAll('\\', '/').replace(/^\.\//, '');
}

function tryGit(root, args) {
  try {
    return git(root, args);
  } catch {
    return null;
  }
}

function mergeParents(root) {
  const line = tryGit(root, ['rev-list', '--parents', '-n', '1', 'HEAD']);
  return line ? line.split(/\s+/).slice(1) : [];
}

function verifyCommit(root, ref) {
  if (!ref || isZeroSha(ref)) return null;
  return tryGit(root, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
}

export function hasWorkingTreeChanges(root) {
  const status = tryGit(root, ['status', '--porcelain', '--untracked-files=all']);
  return Boolean(status && status.trim().length > 0);
}

function envOverride(env) {
  for (const key of BASE_ENV_KEYS) {
    if (env?.[key]) return env[key];
  }
  return null;
}

function resolveOverride(root, override) {
  const rev = verifyCommit(root, override);
  if (!rev) throw new DiffTargetError(`unresolvable diff base: ${override}`);
  return { base: rev, target: hasWorkingTreeChanges(root) ? null : 'HEAD' };
}

function resolvePushTarget(root, env) {
  const before = env.CI_PUSH_BEFORE;
  if (!before || isZeroSha(before)) {
    throw new DiffTargetError('CI push event is missing a resolvable CI_PUSH_BEFORE; refusing to shrink the diff to HEAD^');
  }
  const pushBase = verifyCommit(root, before);
  if (!pushBase) {
    throw new DiffTargetError(`CI push event CI_PUSH_BEFORE is unresolvable: ${before}`);
  }
  return { base: pushBase, target: 'HEAD' };
}

function resolvePrTarget(root, env, parents) {
  if (parents.length >= 2) return { base: parents[0], target: 'HEAD' };
  const prBase = verifyCommit(root, env.CI_PR_BASE_SHA);
  return prBase ? { base: prBase, target: 'HEAD' } : null;
}

function resolveCiEventTarget(root, env, parents) {
  if (env.GITHUB_EVENT_NAME === 'pull_request') return resolvePrTarget(root, env, parents);
  if (env.GITHUB_EVENT_NAME === 'push') return resolvePushTarget(root, env);
  return null;
}

function dirtyTarget(root) {
  return hasWorkingTreeChanges(root) ? null : 'HEAD';
}

function originMainSpec(root, head, dirty) {
  const mergeBase = tryGit(root, ['merge-base', 'HEAD', 'origin/main']);
  if (!mergeBase) return null;
  if (mergeBase !== head) return { base: mergeBase, target: dirtyTarget(root) };
  if (dirty) return { base: 'HEAD', target: null };
  return null;
}

function fallbackLocalSpec(root, parents) {
  const diffTarget = dirtyTarget(root);
  if (parents.length >= 2) return { base: parents[0], target: diffTarget };
  const parent = tryGit(root, ['rev-parse', 'HEAD^']);
  return parent ? { base: parent, target: diffTarget } : { base: 'HEAD', target: null };
}

function resolveLocalTarget(root, parents) {
  const head = tryGit(root, ['rev-parse', 'HEAD']);
  if (!head) return { base: null, target: 'INDEX' };
  return originMainSpec(root, head, hasWorkingTreeChanges(root)) ?? fallbackLocalSpec(root, parents);
}

/**
 * Resolve the comparison base and diff target.
 * `target: 'HEAD'` means committed `base..HEAD`.
 * `target: null` means working tree vs `base` (staged + unstaged).
 * `target: 'INDEX'` means a repository with no commits yet.
 */
export function resolveDiffTarget(root, env = process.env, explicitBase = null) {
  if (tryGit(root, ['rev-parse', '--show-toplevel']) === null) return null;
  const override = explicitBase || envOverride(env);
  if (override) return resolveOverride(root, override);
  const parents = mergeParents(root);
  const ciTarget = resolveCiEventTarget(root, env, parents);
  if (ciTarget) return ciTarget;
  return resolveLocalTarget(root, parents);
}

function runGitDiff(root, args) {
  const result = spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    env: sanitizeScriptEnv(),
    maxBuffer: MAX_DIFF_BUFFER,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr.trim()}`);
  return result.stdout;
}

function diffArgs(spec, unified, nameOnly) {
  const args = nameOnly
    ? ['diff', '--name-only', '--diff-filter=ACMR']
    : ['diff', `--unified=${unified}`, '--no-color', '--no-ext-diff'];
  if (spec.target === 'INDEX') args.push('--cached');
  else if (spec.target === 'HEAD') args.push(spec.base, 'HEAD');
  else if (spec.base) args.push(spec.base);
  else args.push('--cached');
  return args;
}

/** Collect unified diff text for the resolved base/target. */
export function collectDiff(root = process.cwd(), env = process.env, explicitBase = null, options = {}) {
  const spec = resolveDiffTarget(root, env, explicitBase);
  if (!spec) return '';
  return runGitDiff(root, diffArgs(spec, options.unified ?? 3, false));
}

function unquoteGitPath(name) {
  if (name.startsWith('"') && name.endsWith('"')) {
    try { return JSON.parse(name); } catch { return name.slice(1, -1); }
  }
  return name;
}

function porcelainUntracked(text) {
  const paths = [];
  for (const raw of String(text ?? '').replace(/\r/g, '').split('\n')) {
    if (!raw.startsWith('?? ')) continue;
    const name = normalizeRelPath(unquoteGitPath(raw.slice(3)));
    if (name) paths.push(name);
  }
  return paths;
}

/** Untracked files, including those nested under untracked directories. */
export function listUntrackedFiles(root) {
  const text = tryGit(root, ['status', '--porcelain', '--untracked-files=all']);
  return text ? porcelainUntracked(text) : [];
}

function namesFromDiff(root, spec) {
  if (!spec) return [];
  try {
    return runGitDiff(root, diffArgs(spec, 0, true)).split('\n').map(normalizeRelPath).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Changed paths versus the resolved target, plus untracked files.
 * Deleted paths are omitted.
 */
export function listChangedFiles(root = process.cwd(), env = process.env, explicitBase = null) {
  const spec = resolveDiffTarget(root, env, explicitBase);
  const names = new Set(namesFromDiff(root, spec));
  for (const file of listUntrackedFiles(root)) names.add(file);
  return [...names];
}

export function readWorkingTreeFile(root, file) {
  try {
    return readFileSync(join(root, file), 'utf8');
  } catch {
    return null;
  }
}

/** Unified diff that treats every line of a new file as added. */
export function syntheticAddedDiff(file, text) {
  const rel = normalizeRelPath(file);
  const lines = String(text ?? '').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const body = lines.map((line) => `+${line}`);
  return [
    `diff --git a/${rel} b/${rel}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${rel}`,
    `@@ -0,0 +1,${Math.max(lines.length, 1)} @@`,
    ...body,
    '',
  ].join('\n');
}

export function isGuardedTestPath(file) {
  const rel = normalizeRelPath(file);
  return /(?:^|\/)[^/]+\.(?:test|spec)\.[^/]+$/.test(rel) || rel.startsWith('scripts/test/helpers/');
}

function untrackedTestDiff(root, file) {
  if (!isGuardedTestPath(file)) return null;
  const text = readWorkingTreeFile(root, file);
  return text == null ? null : syntheticAddedDiff(file, text);
}

function joinDiffChunks(tracked, extras) {
  if (!extras.length) return tracked;
  const prefix = tracked && !tracked.endsWith('\n') ? `${tracked}\n` : tracked;
  return `${prefix}${extras.join('\n')}`;
}

/** Tracked unified diff plus synthetic all-added diffs for untracked test files. */
export function collectGuardDiff(root = process.cwd(), env = process.env, explicitBase = null) {
  const tracked = collectDiff(root, env, explicitBase, { unified: 3 });
  const extras = [];
  for (const file of listUntrackedFiles(root)) {
    const chunk = untrackedTestDiff(root, file);
    if (chunk) extras.push(chunk);
  }
  return joinDiffChunks(tracked, extras);
}

function applySpecRange(args, spec) {
  if (spec.target === 'INDEX') args.push('--cached');
  else if (spec.target === 'HEAD') args.push(spec.base, 'HEAD');
  else if (spec.base) args.push(spec.base);
}

function tryGitDiff(root, args) {
  try {
    return runGitDiff(root, args);
  } catch {
    return '';
  }
}

export function fileUnifiedDiff(root, spec, file, unified = 0) {
  if (!spec) return '';
  const args = ['diff', `--unified=${unified}`, '--no-color', '--no-ext-diff'];
  applySpecRange(args, spec);
  args.push('--', file);
  return tryGitDiff(root, args);
}

export function readBaseFileText(root, base, file) {
  if (!base) return null;
  return tryGit(root, ['show', `${base}:${file}`]);
}
