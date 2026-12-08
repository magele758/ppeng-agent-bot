// Fail the quick gate when a diff adds raw mkdtemp/mkdtempSync(..., tmpdir())
// calls in test files instead of using createTempDir(t, prefix).
// Untouched legacy lines and deleted lines are ignored so adoption is ratchet-safe.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { sanitizeScriptEnv } from '../spawn-utils.mjs';
import { git } from './base-revision.mjs';

export const EXEMPT_FILES = new Set([
  'scripts/test/helpers/create-temp-dir.mjs',
  'scripts/ci/test-tmpdir.mjs',
]);

const TEST_FILE_RE = /(?:^|\/)[^/]+\.(?:test|spec)\.[^/]+$/;
const TEST_HELPER_PREFIX = 'scripts/test/helpers/';
const MKDTEMP_RE = /\bmkdtemp(?:Sync)?\s*\(/;
const TMPDIR_RE = /\btmpdir\s*\(/;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const LOOKAHEAD_LINES = 3;
const MAX_DIFF_BUFFER = 64 * 1024 * 1024;

const VIOLATION_REASON =
  'Avoid raw mkdtemp/mkdtempSync with tmpdir() in tests; use createTempDir(t, prefix) from scripts/test/helpers/create-temp-dir.mjs instead.';

/** True when a repo-relative path is a guarded test file or test helper. */
export function isTestFile(file) {
  if (!file) return false;
  return TEST_FILE_RE.test(file) || file.startsWith(TEST_HELPER_PREFIX);
}

function parseDiffPath(raw) {
  let value = raw.split('\t')[0].trim();
  if (value.startsWith('"') && value.endsWith('"')) {
    value = value.slice(1, -1).replace(/\\(.)/g, '$1');
  }
  if (value === '/dev/null') return null;
  if (value.startsWith('b/')) value = value.slice(2);
  if (value.startsWith('./')) value = value.slice(2);
  return value.replace(/\\/g, '/');
}

function isFileHeaderLine(rawLine, inHunk, remOld, remNew) {
  // An added fixture line can be "++ b/..." (raw "+++ b/..."). That must stay
  // inside the hunk until the declared old/new counts are consumed.
  if (inHunk && (remOld > 0 || remNew > 0)) return false;
  if (!inHunk) return true;
  if (remOld <= 0 && remNew <= 0 && (rawLine.startsWith('--- ') || rawLine.startsWith('+++ '))) {
    return true;
  }
  return (
    rawLine === '--- /dev/null' ||
    rawLine.startsWith('--- a/') ||
    rawLine === '+++ /dev/null' ||
    rawLine.startsWith('+++ b/')
  );
}

function windowReferencesTmpdir(entries, startIndex) {
  const end = Math.min(entries.length, startIndex + LOOKAHEAD_LINES + 1);
  for (let j = startIndex; j < end; j += 1) {
    if (TMPDIR_RE.test(entries[j].text)) return true;
  }
  return false;
}

function scanHunk(file, entries, violations) {
  if (!file || EXEMPT_FILES.has(file) || !isTestFile(file)) return;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry.kind !== 'added' || !MKDTEMP_RE.test(entry.text)) continue;
    if (!windowReferencesTmpdir(entries, i)) continue;
    violations.push({
      file,
      line: entry.line,
      snippet: entry.text.trim(),
      reason: VIOLATION_REASON,
    });
  }
}

function flushHunkState(state, violations) {
  if (!state.hunkEntries.length) return;
  scanHunk(state.currentFile, state.hunkEntries, violations);
  state.hunkEntries = [];
}

function applyHunkBodyLine(rawLine, state, violations) {
  if (rawLine.startsWith('\\')) return;
  if (rawLine.startsWith('+')) {
    state.hunkEntries.push({ kind: 'added', line: state.nextLine, text: rawLine.slice(1) });
    state.nextLine += 1;
    state.remNew -= 1;
    return;
  }
  if (rawLine.startsWith('-')) {
    state.remOld -= 1;
    return;
  }
  if (rawLine.startsWith(' ') || (rawLine === '' && state.remOld > 0 && state.remNew > 0)) {
    state.hunkEntries.push({ kind: 'context', line: state.nextLine, text: rawLine.slice(1) });
    state.nextLine += 1;
    state.remOld -= 1;
    state.remNew -= 1;
    return;
  }
  flushHunkState(state, violations);
  state.inHunk = false;
}

/**
 * Inspect unified git diff text and report added lines in guarded test files
 * that call mkdtemp/mkdtempSync with tmpdir() on the same line or next 3
 * added/context lines.
 */
export function checkAddedRawMkdtemp(diffText) {
  if (!diffText || typeof diffText !== 'string') return [];
  const violations = [];
  const state = {
    currentFile: null,
    inHunk: false,
    nextLine: 0,
    remOld: 0,
    remNew: 0,
    hunkEntries: [],
  };

  for (const rawLine of diffText.split(/\r?\n/)) {
    if (rawLine.startsWith('diff --git ')) {
      flushHunkState(state, violations);
      state.currentFile = null;
      state.inHunk = false;
      continue;
    }
    const hunk = HUNK_HEADER_RE.exec(rawLine);
    if (hunk) {
      flushHunkState(state, violations);
      state.remOld = hunk[2] === undefined ? 1 : Number(hunk[2]);
      state.nextLine = Number(hunk[3]);
      state.remNew = hunk[4] === undefined ? 1 : Number(hunk[4]);
      state.inHunk = true;
      continue;
    }
    if (isFileHeaderLine(rawLine, state.inHunk, state.remOld, state.remNew)) {
      if (state.inHunk) {
        flushHunkState(state, violations);
        state.inHunk = false;
      }
      if (rawLine.startsWith('+++ ')) {
        state.currentFile = parseDiffPath(rawLine.slice(4));
      }
      continue;
    }
    applyHunkBodyLine(rawLine, state, violations);
  }
  flushHunkState(state, violations);
  return violations;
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
  if (!ref || /^0+$/.test(ref)) return null;
  return tryGit(root, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
}

function hasWorkingTreeChanges(root) {
  const status = tryGit(root, ['status', '--porcelain']);
  return Boolean(status && status.trim().length > 0);
}

function resolveCiEventTarget(root, env, parents) {
  if (env.GITHUB_EVENT_NAME === 'pull_request') {
    // On PR merge refs (refs/pull/N/merge), HEAD^1 is the actual merged base.
    if (parents.length >= 2) return { base: parents[0], target: 'HEAD' };
    const prBase = verifyCommit(root, env.CI_PR_BASE_SHA);
    return prBase ? { base: prBase, target: 'HEAD' } : null;
  }
  if (env.GITHUB_EVENT_NAME === 'push') {
    const pushBase = verifyCommit(root, env.CI_PUSH_BEFORE);
    return pushBase ? { base: pushBase, target: 'HEAD' } : null;
  }
  return null;
}

/**
 * Resolve the comparison base and diff target for a repository, modeled on
 * changed-complexity.mjs / base-revision.mjs while also supporting local
 * staged + unstaged working tree checks when no CI event base is set.
 */
export function resolveDiffTarget(root, env = process.env, explicitBase = null) {
  if (tryGit(root, ['rev-parse', '--show-toplevel']) === null) return null;

  const override = explicitBase || env.TEMP_DIR_GUARD_BASE || null;
  if (override) {
    const rev = git(root, ['rev-parse', '--verify', '--end-of-options', `${override}^{commit}`]);
    return { base: rev, target: hasWorkingTreeChanges(root) ? null : 'HEAD' };
  }

  const parents = mergeParents(root);
  const ciTarget = resolveCiEventTarget(root, env, parents);
  if (ciTarget) return ciTarget;

  const head = tryGit(root, ['rev-parse', 'HEAD']);
  if (!head) return { base: null, target: 'INDEX' };

  const dirty = hasWorkingTreeChanges(root);
  const diffTarget = dirty ? null : 'HEAD';
  const mergeBase = tryGit(root, ['merge-base', 'HEAD', 'origin/main']);
  if (mergeBase) {
    if (mergeBase !== head) return { base: mergeBase, target: diffTarget };
    // Sitting directly on origin/main with uncommitted local edits: check working tree against HEAD.
    if (dirty) return { base: 'HEAD', target: null };
  }

  if (parents.length >= 2) return { base: parents[0], target: diffTarget };
  const parent = tryGit(root, ['rev-parse', 'HEAD^']);
  return parent ? { base: parent, target: diffTarget } : { base: 'HEAD', target: null };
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

/** Collect unified diff text (3 lines of context) for the resolved base/target. */
export function collectDiff(root = process.cwd(), env = process.env, explicitBase = null) {
  const spec = resolveDiffTarget(root, env, explicitBase);
  if (!spec) return '';
  const args = ['diff', '--unified=3', '--no-color', '--no-ext-diff'];
  if (spec.target === 'INDEX') {
    args.push('--cached');
  } else if (spec.target === 'HEAD') {
    args.push(spec.base, 'HEAD');
  } else {
    args.push(spec.base);
  }
  return runGitDiff(root, args);
}

/** Run the diff guard against a repository directory. */
export function checkRepoTempDirGuard(root = process.cwd(), env = process.env, explicitBase = null) {
  return checkAddedRawMkdtemp(collectDiff(root, env, explicitBase));
}

function parseCliBase(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--base' && argv[i + 1]) return argv[i + 1];
    if (arg.startsWith('--base=')) return arg.slice('--base='.length);
  }
  return null;
}

function main(argv = process.argv.slice(2)) {
  const explicitBase = parseCliBase(argv);
  const violations = checkRepoTempDirGuard(process.cwd(), process.env, explicitBase);
  if (!violations.length) {
    console.log('[temp-dir-guard] no added raw mkdtemp/mkdtempSync(tmpdir()) calls in guarded test files');
    return;
  }
  for (const v of violations) {
    console.error(`[temp-dir-guard] ${v.file}:${v.line}: ${v.reason}`);
    console.error(`  ${v.snippet}`);
  }
  console.error(
    `[temp-dir-guard] ${violations.length} violation(s) found. Use createTempDir(t, prefix) from scripts/test/helpers/create-temp-dir.mjs.`,
  );
  process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
