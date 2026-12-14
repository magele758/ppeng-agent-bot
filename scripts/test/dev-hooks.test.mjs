import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installHooks } from '../ci/install-hooks.mjs';
import { runPreCommitCheck } from '../ci/pre-commit-check.mjs';
import { runPrePushCheck } from '../ci/pre-push-check.mjs';
import { createTempDir } from './helpers/create-temp-dir.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const PRE_COMMIT = join(REPO_ROOT, 'scripts/ci/pre-commit-check.mjs');
const HOOK_COMMIT = join(REPO_ROOT, '.githooks/pre-commit');
const HOOK_PUSH = join(REPO_ROOT, '.githooks/pre-push');
const STRIP = 'apps/web-console/components/bot-work/BotGoalLiveStrip.tsx';
const RAW_SYNC = ['mkdtemp', 'Sync'].join('');
const RAW_DIR = ['tmp', 'dir'].join('');
const GATES = ['pairing', 'lifecycle', 'restart', 'concurrency'];
const ORIGINAL_HOOKS = gitAllow(REPO_ROOT, ['config', '--get', 'core.hooksPath']).stdout.trim();

function gitEnv(overrides = {}) {
  const env = { ...process.env };
  for (const key of [
    'CI',
    'GITHUB_ACTIONS',
    'GITHUB_EVENT_NAME',
    'CI_PUSH_BEFORE',
    'CI_PR_BASE_SHA',
    'CHANGED_COMPLEXITY_BASE',
    'TEMP_DIR_GUARD_BASE',
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_PREFIX',
    'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY',
    'NODE_TEST_CONTEXT',
  ]) {
    delete env[key];
  }
  return { ...env, ...overrides };
}

function gitAllow(cwd, args) {
  return spawnSync('git', args, { cwd, env: gitEnv(), encoding: 'utf8' });
}

function git(cwd, args) {
  const result = gitAllow(cwd, args);
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}\n${result.stderr}`);
  return result.stdout.trim();
}

function assertRealRepoUntouched() {
  assert.equal(gitAllow(REPO_ROOT, ['config', '--get', 'core.hooksPath']).stdout.trim(), ORIGINAL_HOOKS);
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
  writeFileSync(full, content);
}

function commitAll(root, message) {
  git(root, ['add', '-A']);
  git(root, ['commit', '-m', message]);
}

function stage(root, relPath) {
  git(root, ['add', '--', relPath]);
}

function setOriginMain(root) {
  git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
}

function placeHooks(root) {
  mkdirSync(join(root, '.githooks'), { recursive: true });
  copyFileSync(HOOK_COMMIT, join(root, '.githooks/pre-commit'));
  copyFileSync(HOOK_PUSH, join(root, '.githooks/pre-push'));
}

function fnFile(name, decisions, suffix = '') {
  const lines = [];
  for (let i = 0; i < decisions; i += 1) lines.push(`  if (x === ${i}) return ${i};`);
  return `export function ${name}(x: number) {\n${lines.join('\n')}\n  return 0;${suffix}\n}\n`;
}

function stripFile(decisions, suffix = '') {
  return `${fnFile('goalsFromPayload', decisions, suffix)}export function BotGoalLiveStrip(x: number) {\n  return goalsFromPayload(x);\n}\n`;
}

function rawTempSource() {
  return [
    `import { ${RAW_SYNC} } from 'node:fs';`,
    `import { ${RAW_DIR} } from 'node:os';`,
    `${RAW_SYNC}(${RAW_DIR}());`,
    '',
  ].join('\n');
}

function cleanTempSource() {
  return [
    "import test from 'node:test';",
    "test('keeps temp dirs', (t) => {",
    "  const dir = createTempDir(t, 'x-');",
    '  return dir;',
    '});',
    '',
  ].join('\n');
}

function checkCommit(root, env = gitEnv()) {
  return runPreCommitCheck({ cwd: root, env, silent: true });
}

function joined(result) {
  return result.failures.join('\n');
}

function listFiles(root, dir = root, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) listFiles(root, abs, acc);
    else acc.push(abs.slice(root.length + 1));
  }
  return acc.sort();
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function reviewManifest(hash) {
  return `${JSON.stringify({
    schema: 1,
    reviewedAt: '2026-12-14',
    reviewNote: 'fixture',
    mapping: [{ step: 'touch the file', files: ['src/a.ts'] }],
    sha256: { 'src/a.ts': hash },
    notes: '',
  }, null, 2)}\n`;
}

function writeReviews(root, hash) {
  const body = reviewManifest(hash);
  for (const gate of GATES) writeRepoFile(root, `specs/formal/${gate}-review.json`, body);
}

function hookNames(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name === 'pre-commit' || name === 'pre-push');
}

test('[AC:dev-time-ci-guardrails#AC-1] CI=true install does not call git', (t) => {
  const root = createTempDir(t, 'hooks-ci-');
  const bin = join(root, 'bin');
  const log = join(root, 'git-calls.txt');
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "$@" >> '${log}'\nexit 0\n`);
  chmodSync(join(bin, 'git'), 0o755);
  const lines = [];
  const code = installHooks({
    cwd: root,
    env: gitEnv({ CI: 'true', PATH: `${bin}:${process.env.PATH ?? ''}` }),
    log: (line) => lines.push(line),
  });
  assert.equal(code, 0);
  assert.match(lines.join('\n'), /skip install in CI/);
  assert.equal(existsSync(log), false);
  assertRealRepoUntouched();
});

test('[AC:dev-time-ci-guardrails#AC-1] install outside a work tree exits 0', (t) => {
  const root = createTempDir(t, 'hooks-nowork-');
  const code = installHooks({ cwd: root, env: gitEnv(), log: () => {} });
  assert.equal(code, 0);
  assertRealRepoUntouched();
});

test('[AC:dev-time-ci-guardrails#AC-1] missing hook scripts exit 1 without setting hooksPath', (t) => {
  const root = initRepo(t, 'hooks-missing-');
  const code = installHooks({ cwd: root, env: gitEnv(), log: () => {}, error: () => {} });
  assert.equal(code, 1);
  assert.notEqual(gitAllow(root, ['config', '--get', 'core.hooksPath']).status, 0);
  assertRealRepoUntouched();
});

test('[AC:dev-time-ci-guardrails#AC-1] linked worktree .git file only sets core.hooksPath', (t) => {
  const main = initRepo(t, 'hooks-main-');
  writeRepoFile(main, 'README.md', 'main\n');
  commitAll(main, 'init');
  const linked = join(createTempDir(t, 'hooks-link-'), 'linked');
  git(main, ['worktree', 'add', '-b', 'linked-hooks', linked]);
  assert.equal(statSync(join(linked, '.git')).isFile(), true);
  placeHooks(linked);
  const gitDir = resolve(linked, git(linked, ['rev-parse', '--absolute-git-dir']));
  const commonDir = resolve(linked, git(linked, ['rev-parse', '--git-common-dir']));
  const before = [hookNames(join(gitDir, 'hooks')), hookNames(join(commonDir, 'hooks'))];
  const code = installHooks({ cwd: linked, env: gitEnv(), log: () => {} });
  assert.equal(code, 0);
  assert.equal(git(linked, ['config', '--get', 'core.hooksPath']), '.githooks');
  const after = [hookNames(join(gitDir, 'hooks')), hookNames(join(commonDir, 'hooks'))];
  assert.deepEqual(after, before);
  assert.equal(resolve(linked, git(linked, ['rev-parse', '--git-path', 'hooks'])), resolve(linked, '.githooks'));
  assert.equal(statSync(join(linked, '.githooks/pre-commit')).mode & 0o111, 0o111);
  assertRealRepoUntouched();
});

test('[AC:dev-time-ci-guardrails#AC-1] custom core.hooksPath is preserved', (t) => {
  const root = initRepo(t, 'hooks-custom-');
  placeHooks(root);
  const custom = join(root, 'other-hooks');
  git(root, ['config', 'core.hooksPath', custom]);
  const lines = [];
  const code = installHooks({
    cwd: root,
    env: gitEnv(),
    log: (line) => lines.push(line),
  });
  assert.equal(code, 0);
  assert.equal(git(root, ['config', '--get', 'core.hooksPath']), custom);
  assert.match(lines.join('\n'), /leaving it unchanged/);
  assert.match(lines.join('\n'), /git config core\.hooksPath \.githooks/);
  assertRealRepoUntouched();
});

test('[AC:dev-time-ci-guardrails#AC-1] install is idempotent when hooksPath is unset', (t) => {
  const root = initRepo(t, 'hooks-idem-');
  placeHooks(root);
  assert.equal(installHooks({ cwd: root, env: gitEnv(), log: () => {} }), 0);
  assert.equal(installHooks({ cwd: root, env: gitEnv(), log: () => {} }), 0);
  assert.equal(git(root, ['config', '--get', 'core.hooksPath']), '.githooks');
  assertRealRepoUntouched();
});

test('[AC:dev-time-ci-guardrails#AC-2] staged web-console C=5 passes', (t) => {
  const root = initRepo(t, 'hooks-c5-');
  writeRepoFile(root, 'README.md', 'base\n');
  commitAll(root, 'init');
  writeRepoFile(root, STRIP, stripFile(4));
  stage(root, STRIP);
  const result = checkCommit(root);
  assert.equal(result.ok, true, joined(result));
});

test('[AC:dev-time-ci-guardrails#AC-2] staged web-console C=6 names BotGoalLiveStrip', (t) => {
  const root = initRepo(t, 'hooks-c6-');
  writeRepoFile(root, 'README.md', 'base\n');
  commitAll(root, 'init');
  writeRepoFile(root, STRIP, stripFile(5));
  stage(root, STRIP);
  const result = checkCommit(root);
  const text = joined(result);
  assert.equal(result.ok, false);
  assert.match(text, /BotGoalLiveStrip\.tsx/);
  assert.match(text, /goalsFromPayload/);
  assert.match(text, /complexity 6 crap@0%=42/);
  assert.match(text, /Split the new decision into a new function with complexity <= 5/);
});

test('[AC:dev-time-ci-guardrails#AC-2] over-baseline growth fails and same complexity passes', (t) => {
  const root = initRepo(t, 'hooks-grew-');
  writeRepoFile(root, 'README.md', 'base\n');
  commitAll(root, 'init');
  writeRepoFile(root, STRIP, stripFile(5));
  commitAll(root, 'over');
  writeRepoFile(root, STRIP, stripFile(6));
  stage(root, STRIP);
  const grew = checkCommit(root);
  assert.equal(grew.ok, false);
  assert.match(joined(grew), /grew from complexity 6/);
  git(root, ['checkout', 'HEAD', '--', STRIP]);
  writeRepoFile(root, STRIP, stripFile(5, ' // keep'));
  stage(root, STRIP);
  const same = checkCommit(root);
  assert.equal(same.ok, true, joined(same));
});

test('[AC:dev-time-ci-guardrails#AC-2] staged raw temp call fails and createTempDir passes', (t) => {
  const root = initRepo(t, 'hooks-temp-fail-');
  writeRepoFile(root, 'README.md', 'base\n');
  commitAll(root, 'init');
  writeRepoFile(root, 'scripts/test/raw-temp.test.mjs', rawTempSource());
  stage(root, 'scripts/test/raw-temp.test.mjs');
  const bad = checkCommit(root);
  assert.equal(bad.ok, false);
  assert.match(joined(bad), /temp-dir scripts\/test\/raw-temp\.test\.mjs/);
  assert.match(joined(bad), /createTempDir\(t, prefix\)/);
  assert.match(joined(bad), /t\.after is FIFO/);

  const clean = initRepo(t, 'hooks-temp-ok-');
  writeRepoFile(clean, 'README.md', 'base\n');
  commitAll(clean, 'init');
  writeRepoFile(clean, 'scripts/test/clean-temp.test.mjs', cleanTempSource());
  stage(clean, 'scripts/test/clean-temp.test.mjs');
  const good = checkCommit(clean);
  assert.equal(good.ok, true, joined(good));
});

test('[AC:dev-time-ci-guardrails#AC-2] unstaged temp violation does not fail a clean index', (t) => {
  const root = initRepo(t, 'hooks-temp-dirty-');
  writeRepoFile(root, 'README.md', 'base\n');
  commitAll(root, 'init');
  writeRepoFile(root, 'scripts/test/clean-temp.test.mjs', cleanTempSource());
  stage(root, 'scripts/test/clean-temp.test.mjs');
  writeRepoFile(root, 'scripts/test/raw-temp.test.mjs', rawTempSource());
  const dirtyOnly = checkCommit(root);
  assert.equal(dirtyOnly.ok, true, joined(dirtyOnly));

  git(root, ['add', '--', 'scripts/test/clean-temp.test.mjs']);
  writeRepoFile(root, 'scripts/test/clean-temp.test.mjs', rawTempSource());
  const stagedClean = checkCommit(root);
  assert.equal(stagedClean.ok, true, joined(stagedClean));
});

test('[AC:dev-time-ci-guardrails#AC-2] formal drift prints WHY and HOW; refreshed hashes pass', (t) => {
  const root = initRepo(t, 'hooks-formal-');
  const v1 = 'export const value = 1;\n';
  writeRepoFile(root, 'src/a.ts', v1);
  writeReviews(root, sha256(v1));
  commitAll(root, 'reviewed');
  const v2 = 'export const value = 2;\n';
  writeRepoFile(root, 'src/a.ts', v2);
  stage(root, 'src/a.ts');
  const drifted = checkCommit(root);
  const text = joined(drifted);
  assert.equal(drifted.ok, false);
  assert.match(text, /formal fingerprint needs-review/);
  for (const gate of GATES) assert.match(text, new RegExp(`${gate}: src/a.ts`));
  assert.match(text, /WHY:/);
  assert.match(text, /Do not bulk-refresh/);
  assert.match(text, /reviewed-verification-inputs\.mjs/);

  writeReviews(root, sha256(v2));
  // Unstaged manifest updates on disk must NOT hide formal drift in the staged index.
  const unstagedManifest = checkCommit(root);
  assert.equal(unstagedManifest.ok, false, 'unstaged manifest refresh must not pass pre-commit');
  for (const gate of GATES) stage(root, `specs/formal/${gate}-review.json`);
  const refreshed = checkCommit(root);
  assert.equal(refreshed.ok, true, joined(refreshed));
});

test('[AC:dev-time-ci-guardrails#AC-2] stale PRD --check fails with zero disk writes', (t) => {
  const root = initRepo(t, 'hooks-prd-');
  writeRepoFile(root, 'README.md', 'base\n');
  writeRepoFile(root, 'skills/demo/SKILL.md', '---\nname: demo\ndescription: fixture skill\n---\n\n# demo\n');
  writeRepoFile(root, 'doc/prd/core-cases.yaml', 'cases: []\n');
  commitAll(root, 'init');
  writeRepoFile(root, 'acceptance/foo.yaml', [
    'id: foo',
    'title: Foo',
    'status: draft',
    'requirement: show a stale catalog',
    'criteria:',
    '  - id: AC-1',
    '    given: a staged acceptance file',
    '    when: the catalog check runs',
    '    then: it fails without writing',
    '',
  ].join('\n'));
  stage(root, 'acceptance/foo.yaml');
  const before = listFiles(root);
  const catalog = join(REPO_ROOT, 'doc/prd/catalog.json');
  const beforeStat = statSync(catalog);
  const result = checkCommit(root);
  assert.equal(result.ok, false);
  assert.match(joined(result), /doc\/prd generated files are stale/);
  assert.match(joined(result), /node scripts\/prd\/build-catalog\.mjs/);
  assert.deepEqual(listFiles(root), before);
  const afterStat = statSync(catalog);
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
  assert.equal(afterStat.size, beforeStat.size);
});

test('[AC:dev-time-ci-guardrails#AC-2] i18n divergence fails the staged i18n check', (t) => {
  const root = initRepo(t, 'hooks-i18n-');
  writeRepoFile(root, 'README.md', 'base\n');
  commitAll(root, 'init');
  writeRepoFile(root, 'apps/web-console/lib/i18n/messages/zh/extra.ts', 'export const extra = { onlyZh: "x" };\n');
  stage(root, 'apps/web-console/lib/i18n/messages/zh/extra.ts');
  const result = checkCommit(root);
  assert.equal(result.ok, false);
  assert.match(joined(result), /zh\/en leaf keys diverged/);
  assert.match(joined(result), /No RAW_AGENT_LANG/);
});

test('[AC:dev-time-ci-guardrails#AC-2] agent-loop export change requires the staged skill', (t) => {
  const root = initRepo(t, 'hooks-loop-export-');
  writeRepoFile(root, 'README.md', 'base\n');
  writeRepoFile(root, 'packages/agent-loop/src/index.ts', 'export function oldOne() {\n  return 1;\n}\n');
  commitAll(root, 'init');
  writeRepoFile(root, 'packages/agent-loop/src/index.ts', 'export function oldOne() {\n  return 1;\n}\nexport function newOne() {\n  return 2;\n}\n');
  stage(root, 'packages/agent-loop/src/index.ts');
  const result = checkCommit(root);
  const text = joined(result);
  assert.equal(result.ok, false);
  assert.match(text, /skills\/agent-loop\/SKILL\.md is not staged/);
  assert.match(text, /node packages\/agent-loop\/scripts\/sync-skill\.mjs/);
});

test('[AC:dev-time-ci-guardrails#AC-2] agent-loop test-only edits skip the skill sync failure', (t) => {
  const root = initRepo(t, 'hooks-loop-test-');
  writeRepoFile(root, 'README.md', 'base\n');
  commitAll(root, 'init');
  writeRepoFile(root, 'packages/agent-loop/src/foo.test.ts', 'export function helper() {\n  return 1;\n}\n');
  stage(root, 'packages/agent-loop/src/foo.test.ts');
  const testsOnly = checkCommit(root);
  assert.equal(testsOnly.ok, true, joined(testsOnly));

  writeRepoFile(root, 'packages/agent-loop/src/index.ts', 'export function oldOne() {\n  return 1;\n}\n');
  commitAll(root, 'export');
  writeRepoFile(root, 'packages/agent-loop/src/index.ts', 'export function oldOne() {\n  return 1 + 0;\n}\n');
  stage(root, 'packages/agent-loop/src/index.ts');
  const internal = checkCommit(root);
  assert.equal(internal.ok, true, joined(internal));
  assert.match(internal.notes.join('\n'), /without an export-line change/);
});

test('[AC:dev-time-ci-guardrails#AC-2] staged agent-loop skill must match the package copy', (t) => {
  const mismatch = initRepo(t, 'hooks-loop-copy-');
  writeRepoFile(mismatch, 'README.md', 'base\n');
  commitAll(mismatch, 'init');
  writeRepoFile(mismatch, 'skills/agent-loop/SKILL.md', '# one\n');
  writeRepoFile(mismatch, 'packages/agent-loop/SKILL.md', '# two\n');
  stage(mismatch, 'skills/agent-loop/SKILL.md');
  const bad = checkCommit(mismatch);
  assert.equal(bad.ok, false);
  assert.match(joined(bad), /does not match/);
  assert.match(joined(bad), /sync-skill\.mjs/);

  const match = initRepo(t, 'hooks-loop-same-');
  writeRepoFile(match, 'README.md', 'base\n');
  commitAll(match, 'init');
  writeRepoFile(match, 'skills/agent-loop/SKILL.md', '# same\n');
  writeRepoFile(match, 'packages/agent-loop/SKILL.md', '# same\n');
  stage(match, 'skills/agent-loop/SKILL.md');
  stage(match, 'packages/agent-loop/SKILL.md');
  const good = runPreCommitCheck({
    cwd: match,
    silent: true,
    spawnSync: () => ({ status: 0, stdout: '', stderr: '' }),
  });
  assert.equal(good.ok, true, joined(good));
});

test('[AC:dev-time-ci-guardrails#AC-2] merge takes an incoming over-complex blob without rescoring it', (t) => {
  const root = initRepo(t, 'hooks-merge-ok-');
  writeRepoFile(root, 'README.md', 'base\n');
  commitAll(root, 'init');
  writeRepoFile(root, STRIP, stripFile(2));
  commitAll(root, 'strip');
  git(root, ['checkout', '-b', 'other']);
  writeRepoFile(root, STRIP, stripFile(5));
  commitAll(root, 'bump');
  git(root, ['checkout', 'main']);
  git(root, ['merge', '--no-commit', '--no-ff', 'other']);
  assert.ok(git(root, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']));
  const result = checkCommit(root);
  assert.equal(result.ok, true, joined(result));
});

test('[AC:dev-time-ci-guardrails#AC-2] merge conflict resolution is scored against HEAD', (t) => {
  const root = initRepo(t, 'hooks-merge-bad-');
  writeRepoFile(root, 'README.md', 'base\n');
  commitAll(root, 'init');
  writeRepoFile(root, STRIP, stripFile(4));
  commitAll(root, 'strip');
  git(root, ['checkout', '-b', 'other']);
  writeRepoFile(root, STRIP, stripFile(4).replace('return 0;', 'return 2;'));
  commitAll(root, 'other');
  git(root, ['checkout', 'main']);
  writeRepoFile(root, STRIP, stripFile(4).replace('return 0;', 'return 1;'));
  commitAll(root, 'main-edit');
  const merge = gitAllow(root, ['merge', '--no-commit', '--no-ff', 'other']);
  assert.notEqual(merge.status, 0);
  writeRepoFile(root, STRIP, stripFile(5));
  stage(root, STRIP);
  const result = checkCommit(root);
  assert.equal(result.ok, false);
  assert.match(joined(result), /BotGoalLiveStrip\.tsx/);
  assert.match(joined(result), /complexity 6/);
});

test('[AC:dev-time-ci-guardrails#AC-3] SKIP_PRE_PUSH=1 does not bypass pre-commit', (t) => {
  const root = initRepo(t, 'hooks-skip-');
  writeRepoFile(root, 'README.md', 'base\n');
  commitAll(root, 'init');
  writeRepoFile(root, STRIP, stripFile(5));
  stage(root, STRIP);
  const skipped = checkCommit(root, gitEnv({ SKIP_PRE_PUSH: '1' }));
  assert.equal(skipped.ok, false);
  assert.match(joined(skipped), /complexity 6/);
  const ci = checkCommit(root, gitEnv({ CI: 'true' }));
  assert.equal(ci.ok, true, joined(ci));
});

test('[AC:dev-time-ci-guardrails#AC-3] shell hooks skip CI and only pre-push honors SKIP_PRE_PUSH', () => {
  const commitHook = readFileSync(HOOK_COMMIT, 'utf8');
  const pushHook = readFileSync(HOOK_PUSH, 'utf8');
  assert.equal(commitHook.includes('SKIP_PRE_PUSH'), false);
  assert.equal(commitHook.includes('SKIP_PRE_COMMIT'), false);
  assert.match(pushHook, /SKIP_PRE_PUSH=1 emergency hatch/);
  const commit = spawnSync('sh', [HOOK_COMMIT], { env: gitEnv({ CI: 'true' }), encoding: 'utf8' });
  assert.equal(commit.status, 0);
  const push = spawnSync('sh', [HOOK_PUSH], { env: gitEnv({ SKIP_PRE_PUSH: '1' }), encoding: 'utf8' });
  assert.equal(push.status, 0);
  assert.match(push.stderr, /emergency hatch/);
});

test('[AC:dev-time-ci-guardrails#AC-4] preflight checks committed blobs and ignores dirty WIP', (t) => {
  const dirty = initRepo(t, 'hooks-preflight-dirty-');
  writeRepoFile(dirty, 'README.md', 'base\n');
  commitAll(dirty, 'init');
  setOriginMain(dirty);
  writeRepoFile(dirty, STRIP, stripFile(4));
  commitAll(dirty, 'ok');
  writeRepoFile(dirty, STRIP, stripFile(5));
  const cleanPush = runPrePushCheck({ cwd: dirty, preflight: true, env: gitEnv() });
  assert.equal(cleanPush.ok, true, joined(cleanPush));

  const staged = initRepo(t, 'hooks-preflight-staged-');
  writeRepoFile(staged, 'README.md', 'base\n');
  commitAll(staged, 'init');
  setOriginMain(staged);
  writeRepoFile(staged, STRIP, stripFile(5));
  stage(staged, STRIP);
  const stagedPush = runPrePushCheck({ cwd: staged, preflight: true, env: gitEnv() });
  assert.equal(stagedPush.ok, false);
  assert.match(joined(stagedPush), /complexity 6/);

  const committed = initRepo(t, 'hooks-preflight-commit-');
  writeRepoFile(committed, 'README.md', 'base\n');
  commitAll(committed, 'init');
  setOriginMain(committed);
  writeRepoFile(committed, STRIP, stripFile(5));
  commitAll(committed, 'bad');
  const committedPush = runPrePushCheck({ cwd: committed, preflight: true, env: gitEnv() });
  assert.equal(committedPush.ok, false);
  assert.match(joined(committedPush), /\[pre-push\] complexity 6/);
});

test('[AC:dev-time-ci-guardrails#AC-4] branch delete is skipped and a new branch is checked', (t) => {
  const root = initRepo(t, 'hooks-push-refs-');
  writeRepoFile(root, 'README.md', 'base\n');
  commitAll(root, 'init');
  setOriginMain(root);
  writeRepoFile(root, STRIP, stripFile(5));
  commitAll(root, 'bad');
  const head = git(root, ['rev-parse', 'HEAD']);
  const zero = '0'.repeat(40);
  const deleted = runPrePushCheck({
    cwd: root,
    env: gitEnv(),
    stdin: `refs/heads/topic ${zero} refs/heads/topic ${head}\n`,
  });
  assert.equal(deleted.ok, true, joined(deleted));
  const empty = runPrePushCheck({ cwd: root, env: gitEnv(), stdin: '' });
  assert.equal(empty.ok, true, joined(empty));
  const created = runPrePushCheck({
    cwd: root,
    env: gitEnv(),
    stdin: `refs/heads/topic ${head} refs/heads/topic ${zero}\n`,
  });
  assert.equal(created.ok, false);
  assert.match(joined(created), /\[pre-push\] complexity 6/);
});

test('[AC:dev-time-ci-guardrails#AC-4] preflight does not spawn forbidden full gates', (t) => {
  const root = initRepo(t, 'hooks-spawn-');
  writeRepoFile(root, 'README.md', 'base\n');
  commitAll(root, 'init');
  setOriginMain(root);
  writeRepoFile(root, 'acceptance/foo.yaml', 'id: foo\ntitle: Foo\nstatus: draft\nrequirement: x\ncriteria:\n  - id: AC-1\n    given: g\n    when: w\n    then: t\n');
  writeRepoFile(root, 'scripts/test/sample.test.mjs', "test('[AC:dev-time-ci-guardrails#AC-1] sample', () => {});\n");
  writeRepoFile(root, 'apps/web-console/lib/i18n/messages.test.ts', 'test("i18n", () => {});\n');
  writeRepoFile(root, 'apps/web-console/lib/i18n/messages/en/added.ts', 'export const added = { key: "v" };\n');
  writeRepoFile(root, 'apps/web-console/tsconfig.json', '{}\n');
  writeRepoFile(root, 'node_modules/typescript/lib/tsc.js', 'process.exit(0);\n');
  commitAll(root, 'range');
  const calls = [];
  const result = runPrePushCheck({
    cwd: root,
    preflight: true,
    env: gitEnv(),
    spawnSync: (cmd, args) => {
      calls.push([cmd, args]);
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(result.ok, true, joined(result));
  const flat = calls.map(([cmd, args]) => [cmd, ...(args ?? [])].join(' ')).join('\n');
  for (const banned of ['build:web-console', 'crap-gate', 'run-formal-regression', 'quick-gate.mjs', 'test:crap', 'test:formal', 'test:e2e']) {
    assert.equal(flat.includes(banned), false, banned);
  }
  assert.match(flat, /acceptance-gate\.mjs/);
  assert.match(flat, /changed-tests-flake-guard\.mjs/);
  assert.match(flat, /--repeats 1 --budget-ms 12000 --max-files 8/);
  assert.match(flat, /messages\.test\.ts/);
  assert.match(flat, /tsc\.js/);
});

test('[AC:dev-time-ci-guardrails#AC-4] pre-commit on one tsx stays under 2s', (t) => {
  const root = initRepo(t, 'hooks-time-');
  writeRepoFile(root, 'README.md', 'base\n');
  commitAll(root, 'init');
  writeRepoFile(root, STRIP, stripFile(4));
  stage(root, STRIP);
  const started = Date.now();
  const result = spawnSync(process.execPath, [PRE_COMMIT], { cwd: root, env: gitEnv(), encoding: 'utf8' });
  const elapsed = Date.now() - started;
  assert.equal(result.status, 0, result.stderr);
  assert.ok(elapsed < 2000, `pre-commit wall-clock ${elapsed}ms`);
  console.log(`[dev-hooks] pre-commit wall-clock ${elapsed}ms`);
});

test('[AC:dev-time-ci-guardrails#AC-2] pre-commit honors GIT_INDEX_FILE and isolates dirty i18n edits', (t) => {
  const root = initRepo(t, 'hooks-index-iso-');
  writeRepoFile(root, 'README.md', 'base\n');
  writeRepoFile(root, 'apps/web-console/lib/i18n/messages.test.ts', [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { readFileSync } from 'node:fs';",
    "test('parity', () => {",
    "  const zh = readFileSync('apps/web-console/lib/i18n/zh.txt', 'utf8');",
    "  const en = readFileSync('apps/web-console/lib/i18n/en.txt', 'utf8');",
    "  assert.equal(zh.trim(), en.trim());",
    '});',
    '',
  ].join('\n'));
  writeRepoFile(root, 'apps/web-console/lib/i18n/zh.txt', 'ok\n');
  writeRepoFile(root, 'apps/web-console/lib/i18n/en.txt', 'ok\n');
  commitAll(root, 'init');

  // Stage matching zh+en, then leave a dirty broken zh in the working tree: index must still pass.
  writeRepoFile(root, 'apps/web-console/lib/i18n/zh.txt', 'v2\n');
  writeRepoFile(root, 'apps/web-console/lib/i18n/en.txt', 'v2\n');
  stage(root, 'apps/web-console/lib/i18n/zh.txt');
  stage(root, 'apps/web-console/lib/i18n/en.txt');
  writeRepoFile(root, 'apps/web-console/lib/i18n/zh.txt', 'dirty-broken\n');
  const cleanIndex = checkCommit(root);
  assert.equal(cleanIndex.ok, true, joined(cleanIndex));

  // Reverse: stage broken zh!=en, then fix zh only in dirty working tree: index must STILL FAIL!
  writeRepoFile(root, 'apps/web-console/lib/i18n/zh.txt', 'staged-broken\n');
  stage(root, 'apps/web-console/lib/i18n/zh.txt');
  writeRepoFile(root, 'apps/web-console/lib/i18n/zh.txt', 'v2\n');
  const brokenIndex = checkCommit(root);
  assert.equal(brokenIndex.ok, false, 'staged i18n mismatch must fail even when working tree is fixed');
  assert.match(joined(brokenIndex), /zh\/en leaf keys diverged/);

  // Verify GIT_INDEX_FILE inside .git is preserved (e.g. git commit -o partial commit).
  const altIndex = join(root, '.git/alt-index');
  const envWithAlt = gitEnv({ GIT_INDEX_FILE: altIndex });
  const readTree = spawnSync('git', ['read-tree', 'HEAD'], { cwd: root, env: envWithAlt, encoding: 'utf8' });
  assert.equal(readTree.status, 0, readTree.stderr);
  writeRepoFile(root, STRIP, stripFile(5));
  const addAlt = spawnSync('git', ['add', '--', STRIP], { cwd: root, env: envWithAlt, encoding: 'utf8' });
  assert.equal(addAlt.status, 0, addAlt.stderr);
  const altResult = runPreCommitCheck({ cwd: root, env: envWithAlt, silent: true });
  assert.equal(altResult.ok, false);
  assert.match(joined(altResult), /complexity 6/);
});

test('[AC:dev-time-ci-guardrails#AC-4] pre-push isolates committed checks from dirty working-tree edits', (t) => {
  const root = initRepo(t, 'hooks-push-iso-');
  writeRepoFile(root, 'README.md', 'base\n');
  writeRepoFile(root, 'scripts/ci/test-tmpdir.mjs', 'export {};\n');
  writeRepoFile(root, 'apps/web-console/lib/i18n/messages.test.ts', [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { readFileSync } from 'node:fs';",
    "test('parity', () => {",
    "  const zh = readFileSync('apps/web-console/lib/i18n/zh.txt', 'utf8');",
    "  const en = readFileSync('apps/web-console/lib/i18n/en.txt', 'utf8');",
    "  assert.equal(zh.trim(), en.trim());",
    '});',
    '',
  ].join('\n'));
  writeRepoFile(root, 'apps/web-console/lib/i18n/zh.txt', 'v1\n');
  writeRepoFile(root, 'apps/web-console/lib/i18n/en.txt', 'v1\n');
  commitAll(root, 'init');
  setOriginMain(root);

  // Commit valid matching v2, then break zh only in dirty working tree: hook push must pass!
  writeRepoFile(root, 'apps/web-console/lib/i18n/zh.txt', 'v2\n');
  writeRepoFile(root, 'apps/web-console/lib/i18n/en.txt', 'v2\n');
  commitAll(root, 'v2');
  const goodHead = git(root, ['rev-parse', 'HEAD']);
  writeRepoFile(root, 'apps/web-console/lib/i18n/zh.txt', 'dirty-uncommitted-mismatch\n');
  const pushedGood = runPrePushCheck({
    cwd: root,
    env: gitEnv(),
    stdin: `refs/heads/topic ${goodHead} refs/heads/topic ${'0'.repeat(40)}\n`,
  });
  assert.equal(pushedGood.ok, true, joined(pushedGood));

  // Reverse: commit broken zh!=en, then fix zh only in dirty working tree: hook push must STILL FAIL!
  writeRepoFile(root, 'apps/web-console/lib/i18n/zh.txt', 'committed-broken\n');
  commitAll(root, 'broken');
  const brokenHead = git(root, ['rev-parse', 'HEAD']);
  writeRepoFile(root, 'apps/web-console/lib/i18n/zh.txt', 'v2\n');
  const pushedBad = runPrePushCheck({
    cwd: root,
    env: gitEnv(),
    stdin: `refs/heads/topic ${brokenHead} refs/heads/topic ${'0'.repeat(40)}\n`,
  });
  assert.equal(pushedBad.ok, false, 'broken committed i18n must fail pre-push even when working tree is fixed');

  // Verify outer GIT_DIR from real `git push` hook env is stripped before spawning child tests.
  let seenGitDir = 'unset';
  runPrePushCheck({
    cwd: root,
    env: gitEnv({ GIT_DIR: join(root, '.git') }),
    stdin: `refs/heads/topic ${goodHead} refs/heads/topic ${'0'.repeat(40)}\n`,
    spawnSync: (_cmd, _args, opts) => {
      seenGitDir = opts?.env?.GIT_DIR ?? '';
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(seenGitDir, '', 'pre-push must strip GIT_DIR before spawning child checks');
});
