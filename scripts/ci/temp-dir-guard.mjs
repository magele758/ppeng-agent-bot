// Fail the quick gate when a diff adds raw mkdtemp/mkdtempSync(..., tmpdir())
// calls in test files instead of using createTempDir(t, prefix).
// Untouched legacy lines and deleted lines are ignored so adoption is ratchet-safe.
import { pathToFileURL } from 'node:url';
import {
  collectGuardDiff,
  parseCliBase as parseSharedCliBase,
  resolveDiffTarget as resolveSharedDiffTarget,
} from './diff-target.mjs';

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

const VIOLATION_REASON =
  'Avoid raw mkdtemp/mkdtempSync with tmpdir() in tests; use createTempDir(t, prefix) from scripts/test/helpers/create-temp-dir.mjs instead.';

const REMEDIATION_FOOTER =
  'Use createTempDir(t, prefix) from scripts/test/helpers/create-temp-dir.mjs. node:test t.after is FIFO — close SQLite before the temp dir is removed.';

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

/**
 * Resolve the comparison base and diff target for a repository.
 * Thin wrapper around the shared helper so the exported signature stays
 * `(root, env = process.env, explicitBase = null)`.
 */
export function resolveDiffTarget(root, env = process.env, explicitBase = null) {
  return resolveSharedDiffTarget(root, env, explicitBase);
}

/** Collect unified diff text (3 lines of context) plus untracked guarded test files. */
export function collectDiff(root = process.cwd(), env = process.env, explicitBase = null) {
  return collectGuardDiff(root, env, explicitBase);
}

/** Run the diff guard against a repository directory. */
export function checkRepoTempDirGuard(root = process.cwd(), env = process.env, explicitBase = null) {
  return checkAddedRawMkdtemp(collectDiff(root, env, explicitBase));
}

function parseCliBase(argv) {
  return parseSharedCliBase(argv);
}

function reportCliError(err) {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`[temp-dir-guard] ${message}`);
  process.exitCode = 1;
}

function reportViolations(violations) {
  for (const v of violations) {
    console.error(`[temp-dir-guard] ${v.file}:${v.line}: ${v.reason}`);
    console.error(`  ${v.snippet}`);
  }
  console.error(`[temp-dir-guard] ${violations.length} violation(s) found. ${REMEDIATION_FOOTER}`);
  process.exitCode = 1;
}

function main(argv = process.argv.slice(2)) {
  try {
    const explicitBase = parseCliBase(argv);
    const violations = checkRepoTempDirGuard(process.cwd(), process.env, explicitBase);
    if (!violations.length) {
      console.log('[temp-dir-guard] no added raw mkdtemp/mkdtempSync(tmpdir()) calls in guarded test files');
      return;
    }
    reportViolations(violations);
  } catch (err) {
    reportCliError(err);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
