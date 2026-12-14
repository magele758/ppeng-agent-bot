import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  EXEMPT_FILES,
  checkAddedRawMkdtemp,
  checkRepoTempDirGuard,
  isTestFile,
} from '../ci/temp-dir-guard.mjs';
import { createTempDir } from './helpers/create-temp-dir.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const GUARD_CLI = join(REPO_ROOT, 'scripts', 'ci', 'temp-dir-guard.mjs');

// Build call tokens dynamically so temp-dir-guard's own static diff check never
// mistakes synthetic fixture strings in this test file for real raw calls.
const MKDTEMP_SYNC = ['mkdtemp', 'Sync('].join('');
const MKDTEMP_ASYNC = ['mkdtemp', '('].join('');
const TMPDIR_CALL = ['tmp', 'dir('].join('');

function makeDiff(file, hunkHeader, bodyLines) {
  return [
    `diff --git a/${file} b/${file}`,
    'index 1111111..2222222 100644',
    `--- a/${file}`,
    `+++ b/${file}`,
    hunkHeader,
    ...bodyLines,
    '',
  ].join('\n');
}

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

function initRepo(t, prefix) {
  const root = createTempDir(t, prefix);
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 'ci@example.com']);
  git(root, ['config', 'user.name', 'CI']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  return root;
}

function writeRepoFile(root, relPath, content) {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

function runGuardCli(cwd, args = [], envOverrides = {}) {
  const env = { ...process.env };
  delete env.GITHUB_EVENT_NAME;
  delete env.CI_PUSH_BEFORE;
  delete env.CI_PR_BASE_SHA;
  delete env.TEMP_DIR_GUARD_BASE;
  delete env.CHANGED_COMPLEXITY_BASE;
  Object.assign(env, envOverrides);
  return spawnSync(process.execPath, [GUARD_CLI, ...args], {
    cwd,
    encoding: 'utf8',
    env,
  });
}

test('EXEMPT_FILES contains exactly create-temp-dir.mjs and test-tmpdir.mjs', () => {
  assert.ok(EXEMPT_FILES instanceof Set);
  assert.deepEqual(
    [...EXEMPT_FILES].sort(),
    ['scripts/ci/test-tmpdir.mjs', 'scripts/test/helpers/create-temp-dir.mjs'],
  );
  assert.equal(isTestFile('scripts/test/foo.test.mjs'), true);
  assert.equal(isTestFile('packages/core/test/foo.test.js'), true);
  assert.equal(isTestFile('apps/web-console/components/X.spec.tsx'), true);
  assert.equal(isTestFile('scripts/test/helpers/bot-http-fixture.mjs'), true);
  assert.equal(isTestFile('packages/core/src/storage.ts'), false);
  assert.equal(isTestFile('scripts/ci/temp-dir-guard.mjs'), false);
});

test('clean diff passes without violations', () => {
  assert.deepEqual(checkAddedRawMkdtemp(''), []);
  assert.deepEqual(checkAddedRawMkdtemp(null), []);

  const cleanDiff = makeDiff('scripts/test/sample.test.mjs', '@@ -1,2 +1,5 @@', [
    " import test from 'node:test';",
    "+import { createTempDir } from './helpers/create-temp-dir.mjs';",
    "+test('uses helper', (t) => {",
    "+  const dir = createTempDir(t, 'sample-');",
    '+  const sub = ' + MKDTEMP_SYNC + "join(customRoot, 'child-'));",
    '+});',
  ]);
  assert.deepEqual(checkAddedRawMkdtemp(cleanDiff), []);
});

test('added raw mkdtempSync and mkdtemp with tmpdir fail with exact file, line, snippet, and guidance', () => {
  const syncCall = `const dir = ${MKDTEMP_SYNC}join(${TMPDIR_CALL}), 'foo-'));`;
  const asyncCall = `const dir2 = await fsp.${MKDTEMP_ASYNC}path.join(os.${TMPDIR_CALL}), 'bar-'));`;
  const diff = [
    makeDiff('scripts/test/sample.test.mjs', '@@ -10,2 +10,5 @@', [
      ' function makeFixture() {',
      `+  ${syncCall}`,
      '+  return dir;',
      '+}',
    ]),
    makeDiff('apps/web-console/lib/view.spec.ts', '@@ -20,1 +20,3 @@', [
      ' async function setup() {',
      `+  ${asyncCall}`,
      ' }',
    ]),
    makeDiff('scripts/test/helpers/custom-fixture.mjs', '@@ -1,0 +1,2 @@', [
      "+import { join } from 'node:path';",
      `+export const dir = ${MKDTEMP_SYNC}join(${TMPDIR_CALL}), 'helper-'));`,
    ]),
  ].join('\n');

  const violations = checkAddedRawMkdtemp(diff);
  assert.equal(violations.length, 3);

  assert.equal(violations[0].file, 'scripts/test/sample.test.mjs');
  assert.equal(violations[0].line, 11);
  assert.equal(violations[0].snippet, syncCall);
  assert.match(violations[0].reason, /createTempDir\(t, prefix\)/);
  assert.match(violations[0].reason, /scripts\/test\/helpers\/create-temp-dir\.mjs/);

  assert.equal(violations[1].file, 'apps/web-console/lib/view.spec.ts');
  assert.equal(violations[1].line, 21);
  assert.equal(violations[1].snippet, asyncCall);

  assert.equal(violations[2].file, 'scripts/test/helpers/custom-fixture.mjs');
  assert.equal(violations[2].line, 2);
});

test('deleted lines and untouched context lines never fail and do not shift new-file line numbers', () => {
  const oldCall = `const dir = ${MKDTEMP_SYNC}join(${TMPDIR_CALL}), 'legacy-'));`;
  const newCall = `const bad = ${MKDTEMP_SYNC}join(${TMPDIR_CALL}), 'added-'));`;

  const deleteOnlyDiff = makeDiff('scripts/test/cleanup.test.mjs', '@@ -5,4 +5,3 @@', [
    ' test("migrated", (t) => {',
    `-  ${oldCall}`,
    "+  const dir = createTempDir(t, 'migrated-');",
    '   assert.ok(dir);',
    ' });',
  ]);
  assert.deepEqual(checkAddedRawMkdtemp(deleteOnlyDiff), []);

  const contextOnlyDiff = makeDiff('scripts/test/untouched.test.mjs', '@@ -1,4 +1,5 @@', [
    `   ${oldCall}`,
    '+  // unrelated comment added near legacy code',
    '   assert.ok(dir);',
  ]);
  assert.deepEqual(checkAddedRawMkdtemp(contextOnlyDiff), []);

  const deletedBeforeAddedDiff = makeDiff('scripts/test/shifted.test.mjs', '@@ -10,4 +10,3 @@', [
    '-  const a = 1;',
    '-  const b = 2;',
    `+  ${newCall}`,
    '   return bad;',
  ]);
  const violations = checkAddedRawMkdtemp(deletedBeforeAddedDiff);
  assert.equal(violations.length, 1);
  assert.equal(violations[0].line, 10);
});

test('exempt files pass even when adding raw mkdtempSync with tmpdir', () => {
  const rawLine = `  const dir = ${MKDTEMP_SYNC}join(${TMPDIR_CALL}), 'exempt-'));`;
  const diff = [
    makeDiff('scripts/test/helpers/create-temp-dir.mjs', '@@ -1,0 +1,3 @@', [
      "+import { join } from 'node:path';",
      `+${rawLine}`,
      '+  return dir;',
    ]),
    makeDiff('scripts/ci/test-tmpdir.mjs', '@@ -1,0 +1,3 @@', [
      "+import { join } from 'node:path';",
      `+${rawLine}`,
      '+  return dir;',
    ]),
  ].join('\n');

  assert.deepEqual(checkAddedRawMkdtemp(diff), []);
});

test('multiline mkdtempSync and mkdtemp referencing tmpdir within next 3 added/context lines are caught', () => {
  // 1 line after (added)
  const multilineAdded = makeDiff('packages/core/test/multi.test.js', '@@ -30,1 +30,5 @@', [
    ' function makeDir() {',
    `+  return ${MKDTEMP_SYNC}`,
    `+    join(${TMPDIR_CALL}), 'multi-'),`,
    '+  );',
    ' }',
  ]);
  const v1 = checkAddedRawMkdtemp(multilineAdded);
  assert.equal(v1.length, 1);
  assert.equal(v1[0].file, 'packages/core/test/multi.test.js');
  assert.equal(v1[0].line, 31);

  // 3 lines after (including a deleted line in between that must not consume the window)
  const multilineWithDeleted = makeDiff('packages/core/test/multi3.test.js', '@@ -1,2 +1,6 @@', [
    `+const dir = ${MKDTEMP_ASYNC}`,
    '-  oldDeletedLine,',
    '+  join(',
    '+    // prefix root',
    `+    ${TMPDIR_CALL}),`,
    "+    'deep-',",
    '+  ),',
    '+);',
  ]);
  const v2 = checkAddedRawMkdtemp(multilineWithDeleted);
  assert.equal(v2.length, 1);
  assert.equal(v2[0].line, 1);

  // Context line within next 3 lines references tmpdir
  const multilineContext = makeDiff('packages/core/test/ctx.test.js', '@@ -10,4 +10,4 @@', [
    `-const dir = await ${MKDTEMP_ASYNC}`,
    `+const dir = ${MKDTEMP_SYNC}`,
    `   join(${TMPDIR_CALL}), 'ctx-'),`,
    ' );',
  ]);
  const v3 = checkAddedRawMkdtemp(multilineContext);
  assert.equal(v3.length, 1);
  assert.equal(v3[0].line, 10);

  // 4 lines after (outside the 3-line lookahead window) is NOT flagged
  const outsideWindow = makeDiff('packages/core/test/far.test.js', '@@ -1,0 +1,6 @@', [
    `+const dir = ${MKDTEMP_SYNC}join(managedRoot, 'ok-'));`,
    '+const a = 1;',
    '+const b = 2;',
    '+const c = 3;',
    `+const unrelated = ${TMPDIR_CALL});`,
  ]);
  assert.deepEqual(checkAddedRawMkdtemp(outsideWindow), []);

  // Lookahead must never cross hunk boundaries
  const separateHunks = [
    'diff --git a/packages/core/test/hunks.test.js b/packages/core/test/hunks.test.js',
    '--- a/packages/core/test/hunks.test.js',
    '+++ b/packages/core/test/hunks.test.js',
    '@@ -1,1 +1,2 @@',
    `+const dir = ${MKDTEMP_SYNC}join(managedRoot, 'ok-'));`,
    '@@ -50,1 +51,2 @@',
    `+const other = ${TMPDIR_CALL});`,
    '',
  ].join('\n');
  assert.deepEqual(checkAddedRawMkdtemp(separateHunks), []);
});

test('added fixture lines that look like +++ b/ do not end a hunk early', () => {
  const leak = `const dir = ${MKDTEMP_SYNC}join(${TMPDIR_CALL}), 'hdr-'));`;
  const diff = [
    'diff --git a/scripts/test/header-lookalike.test.mjs b/scripts/test/header-lookalike.test.mjs',
    '--- a/scripts/test/header-lookalike.test.mjs',
    '+++ b/scripts/test/header-lookalike.test.mjs',
    '@@ -1,1 +1,4 @@',
    ' keep',
    '+++ b/not-a-file-header',
    `+${leak}`,
    '+tail',
    '--- a/scripts/test/next-after-counts.test.mjs',
    '+++ b/scripts/test/next-after-counts.test.mjs',
    '@@ -1,0 +1,1 @@',
    `+${leak}`,
    '',
  ].join('\n');
  const violations = checkAddedRawMkdtemp(diff);
  assert.equal(violations.length, 2);
  assert.equal(violations[0].file, 'scripts/test/header-lookalike.test.mjs');
  assert.equal(violations[0].line, 3);
  assert.equal(violations[0].snippet, leak);
  assert.equal(violations[1].file, 'scripts/test/next-after-counts.test.mjs');
  assert.equal(violations[1].line, 1);
  assert.equal(violations[1].snippet, leak);
});

test('non-test production source files are ignored', () => {
  const rawLine = `  const dir = ${MKDTEMP_SYNC}join(${TMPDIR_CALL}), 'prod-'));`;
  const diff = [
    makeDiff('packages/core/src/runtime.ts', '@@ -1,0 +1,2 @@', [
      "+import { join } from 'node:path';",
      `+${rawLine}`,
    ]),
    makeDiff('apps/daemon/src/server.ts', '@@ -1,0 +1,2 @@', [
      "+import { join } from 'node:path';",
      `+${rawLine}`,
    ]),
    makeDiff('scripts/regression-test.mjs', '@@ -1,0 +1,2 @@', [
      "+import { join } from 'node:path';",
      `+${rawLine}`,
    ]),
  ].join('\n');

  assert.deepEqual(checkAddedRawMkdtemp(diff), []);
});

test('this test file itself produces zero violations when added in a fresh diff', () => {
  const selfPath = fileURLToPath(import.meta.url);
  const lines = readFileSync(selfPath, 'utf8').split('\n');
  const syntheticSelfDiff = [
    'diff --git a/scripts/test/temp-dir-guard.test.mjs b/scripts/test/temp-dir-guard.test.mjs',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/scripts/test/temp-dir-guard.test.mjs',
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((line) => `+${line}`),
    '',
  ].join('\n');

  assert.deepEqual(checkAddedRawMkdtemp(syntheticSelfDiff), []);
});

test('CLI exits 0 on clean branch commit and 1 with file:line on raw mkdtemp violation', (t) => {
  const root = initRepo(t, 'temp-dir-guard-cli-');
  writeRepoFile(root, 'scripts/test/base.test.mjs', "export const ok = true;\n");
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'base']);
  const baseSha = git(root, ['rev-parse', 'HEAD']);
  git(root, ['update-ref', 'refs/remotes/origin/main', baseSha]);

  git(root, ['checkout', '-b', 'feat/clean']);
  writeRepoFile(root, 'scripts/test/clean.test.mjs', "export const dir = createTempDir(t, 'ok-');\n");
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'clean change']);

  const cleanRes = runGuardCli(root);
  assert.equal(cleanRes.status, 0, cleanRes.stderr);
  assert.match(cleanRes.stdout, /\[temp-dir-guard\]/);

  // Add a violation commit on the branch
  writeRepoFile(
    root,
    'scripts/test/leaky.test.mjs',
    [
      "import { join } from 'node:path';",
      `export const dir = ${MKDTEMP_SYNC}join(${TMPDIR_CALL}), 'leak-'));`,
      '',
    ].join('\n'),
  );
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'add leaky test']);

  const failRes = runGuardCli(root);
  assert.equal(failRes.status, 1);
  assert.match(failRes.stderr, /scripts\/test\/leaky\.test\.mjs:2:/);
  assert.match(failRes.stderr, /createTempDir\(t, prefix\)/);
  assert.match(failRes.stderr, /FIFO/);
  assert.match(failRes.stderr, /t\.after/);
});

test('CLI checks staged and unstaged working tree changes without blaming pre-existing origin/main commits', (t) => {
  const root = initRepo(t, 'temp-dir-guard-wt-');
  writeRepoFile(root, 'scripts/test/legacy.test.mjs', "export const v = 1;\n");
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'initial']);

  // Pre-existing commit already merged to origin/main has raw mkdtempSync.
  writeRepoFile(
    root,
    'scripts/test/legacy.test.mjs',
    `export const dir = ${MKDTEMP_SYNC}join(${TMPDIR_CALL}), 'legacy-'));\n`,
  );
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'pre-existing main commit']);
  const mainHead = git(root, ['rev-parse', 'HEAD']);
  git(root, ['update-ref', 'refs/remotes/origin/main', mainHead]);

  // Clean uncommitted edit on top of origin/main passes.
  writeRepoFile(root, 'scripts/test/legacy.test.mjs', [
    `export const dir = ${MKDTEMP_SYNC}join(${TMPDIR_CALL}), 'legacy-'));`,
    'export const extra = 2;',
    '',
  ].join('\n'));
  assert.equal(runGuardCli(root).status, 0);

  // Unstaged raw mkdtempSync addition fails.
  writeRepoFile(root, 'scripts/test/legacy.test.mjs', [
    `export const dir = ${MKDTEMP_SYNC}join(${TMPDIR_CALL}), 'legacy-'));`,
    `export const dir2 = ${MKDTEMP_SYNC}join(${TMPDIR_CALL}), 'new-leak-'));`,
    '',
  ].join('\n'));
  const unstagedRes = runGuardCli(root);
  assert.equal(unstagedRes.status, 1);
  assert.match(unstagedRes.stderr, /scripts\/test\/legacy\.test\.mjs:2:/);
});

test('PR merge commit ignores raw mkdtemp introduced on the base branch', (t) => {
  const root = initRepo(t, 'temp-dir-guard-merge-');
  writeRepoFile(root, 'README.md', 'init\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'init']);
  const prBaseSha = git(root, ['rev-parse', 'HEAD']);

  git(root, ['checkout', '-b', 'pr']);
  writeRepoFile(root, 'scripts/test/pr.test.mjs', "export const ok = createTempDir(t, 'pr-');\n");
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'clean pr']);

  git(root, ['checkout', 'main']);
  writeRepoFile(
    root,
    'scripts/test/from-main.test.mjs',
    `export const d = ${MKDTEMP_SYNC}join(${TMPDIR_CALL}), 'main-'));\n`,
  );
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'main adds legacy test']);

  // Simulate GitHub PR merge commit: HEAD^1 is main, HEAD^2 is pr.
  git(root, ['merge', '--no-ff', 'pr', '-m', 'merge pr']);

  const violations = checkRepoTempDirGuard(root, {
    GITHUB_EVENT_NAME: 'pull_request',
    CI_PR_BASE_SHA: prBaseSha,
  });
  assert.deepEqual(violations, []);
});

test('CLI catches newly staged test file on a single-commit repo and supports --base / CI_PUSH_BEFORE', (t) => {
  const root = initRepo(t, 'temp-dir-guard-staged-');
  writeRepoFile(root, 'README.md', 'root\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'root commit']);
  const rootSha = git(root, ['rev-parse', 'HEAD']);

  // Single-commit repo (no HEAD^, no origin/main): staged file with raw mkdtempSync is caught.
  writeRepoFile(
    root,
    'scripts/test/staged.test.mjs',
    `export const d = ${MKDTEMP_SYNC}join(${TMPDIR_CALL}), 'staged-'));\n`,
  );
  git(root, ['add', 'scripts/test/staged.test.mjs']);

  const stagedRes = runGuardCli(root);
  assert.equal(stagedRes.status, 1);
  assert.match(stagedRes.stderr, /scripts\/test\/staged\.test\.mjs:1:/);

  // Commit the violation, then add a second clean commit on top.
  git(root, ['commit', '-m', 'commit violation']);
  writeRepoFile(root, 'README.md', 'root\nsecond\n');
  git(root, ['add', 'README.md']);
  git(root, ['commit', '-m', 'clean follow-up']);

  // Explicit --base catches violations anywhere in the range rootSha..HEAD.
  const baseRes = runGuardCli(root, ['--base', rootSha]);
  assert.equal(baseRes.status, 1);
  assert.match(baseRes.stderr, /scripts\/test\/staged\.test\.mjs:1:/);

  // CI push event with CI_PUSH_BEFORE=rootSha also catches the earlier commit in the push.
  const pushViolations = checkRepoTempDirGuard(root, {
    GITHUB_EVENT_NAME: 'push',
    CI_PUSH_BEFORE: rootSha,
  });
  assert.equal(pushViolations.length, 1);
  assert.equal(pushViolations[0].file, 'scripts/test/staged.test.mjs');
});

test('non-git directory exits 0 gracefully', (t) => {
  const nonGitDir = createTempDir(t, 'temp-dir-guard-nogit-');
  const res = runGuardCli(nonGitDir);
  assert.equal(res.status, 0, res.stderr);
});

test('CLI catches untracked brand-new test file with raw mkdtempSync before git add', (t) => {
  const root = initRepo(t, 'temp-dir-guard-untracked-');
  writeRepoFile(root, 'README.md', 'root\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'root']);
  const baseSha = git(root, ['rev-parse', 'HEAD']);
  git(root, ['update-ref', 'refs/remotes/origin/main', baseSha]);

  writeRepoFile(
    root,
    'scripts/test/untracked.test.mjs',
    `export const d = ${MKDTEMP_SYNC}join(${TMPDIR_CALL}), 'untracked-'));\n`,
  );

  const res = runGuardCli(root);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /scripts\/test\/untracked\.test\.mjs/);
  assert.match(res.stderr, /createTempDir\(t, prefix\)/);
  assert.match(res.stderr, /FIFO/);
  assert.match(res.stderr, /t\.after/);
});

test('CLI exits 1 when push event is missing or zero CI_PUSH_BEFORE', (t) => {
  const root = initRepo(t, 'temp-dir-guard-push-closed-');
  writeRepoFile(root, 'README.md', 'root\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'root']);

  const missing = runGuardCli(root, [], { GITHUB_EVENT_NAME: 'push' });
  assert.equal(missing.status, 1, missing.stderr);

  const zero = runGuardCli(root, [], {
    GITHUB_EVENT_NAME: 'push',
    CI_PUSH_BEFORE: '0000000000000000000000000000000000000000',
  });
  assert.equal(zero.status, 1, zero.stderr);

  const unresolved = runGuardCli(root, [], {
    GITHUB_EVENT_NAME: 'push',
    CI_PUSH_BEFORE: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
  });
  assert.equal(unresolved.status, 1, unresolved.stderr);
});
