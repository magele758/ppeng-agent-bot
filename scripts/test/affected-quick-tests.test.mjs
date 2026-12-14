import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTempDir } from './helpers/create-temp-dir.mjs';
import {
  MAX_AFFECTED_QUICK_TESTS,
  affectedQuickTestArgs,
  buildCssReverseIndex,
  cssRefsFromSource,
  runAffectedQuickTests,
  selectAffectedQuickTests,
} from '../ci/affected-quick-tests.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = join(REPO_ROOT, 'scripts', 'ci', 'affected-quick-tests.mjs');
const DENSITY_TEST = 'apps/web-console/components/mobile-chat-density.test.ts';
const I18N_TEST = 'apps/web-console/lib/i18n/messages.test.ts';
const CLEANUP_TEST = 'scripts/test/dev-lab-process-cleanup.test.mjs';
const PORT_RETRY_TEST = 'scripts/test/dev-lab-port-retry.test.mjs';

function writeRel(root, rel, text) {
  const abs = join(root, ...rel.split('/'));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}

const GIT_ENV_KEYS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY'];

function cleanGitEnv(base = process.env) {
  const env = { ...base };
  for (const key of GIT_ENV_KEYS) delete env[key];
  return env;
}

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, env: cleanGitEnv(), encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function initRepo(root) {
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 'ci@example.com']);
  git(root, ['config', 'user.name', 'ci']);
}

function cliEnv(extra = {}) {
  const env = { ...cleanGitEnv(), ...extra };
  if (!Object.hasOwn(extra, 'GITHUB_EVENT_NAME')) delete env.GITHUB_EVENT_NAME;
  if (!Object.hasOwn(extra, 'CI_PUSH_BEFORE')) delete env.CI_PUSH_BEFORE;
  if (!Object.hasOwn(extra, 'CI_PR_BASE_SHA')) delete env.CI_PR_BASE_SHA;
  return env;
}

function spawnCli(root, args, extraEnv = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: cliEnv(extraEnv),
  });
}

function seedConsoleFixture(root) {
  writeRel(
    root,
    DENSITY_TEST,
    "import { readFileSync } from 'node:fs';\nreadFileSync(new URL('../styles/mobile.css', import.meta.url), 'utf8');\n",
  );
  writeRel(
    root,
    'apps/web-console/components/stub-loader.test.ts',
    "export function load(id) { if (id.endsWith('.css')) return {}; }\n",
  );
  writeRel(
    root,
    'apps/web-console/styles/glass.test.ts',
    "import { readFileSync } from 'node:fs';\nreadFileSync('glass.css', 'utf8');\n",
  );
  writeRel(root, I18N_TEST, "import test from 'node:test';\ntest('ok', () => {});\n");
  writeRel(root, CLEANUP_TEST, "import test from 'node:test';\ntest('ok', () => {});\n");
  writeRel(root, PORT_RETRY_TEST, "import test from 'node:test';\ntest('ok', () => {});\n");
}

test('css reverse index matches basename tokens and ignores generic .css stubs', (t) => {
  const root = createTempDir(t, 'aqt-css-');
  seedConsoleFixture(root);
  const refs = cssRefsFromSource("if (id.endsWith('.css')) return {};\nread('../styles/mobile.css');\n");
  assert.deepEqual(refs, ['../styles/mobile.css']);
  assert.deepEqual(cssRefsFromSource("if (id.endsWith('.module.css')) return {};"), []);

  const index = buildCssReverseIndex(root);
  assert.equal(index.get('mobile.css')?.has(DENSITY_TEST), true);
  assert.equal(index.get('mobile.css')?.has('apps/web-console/components/stub-loader.test.ts'), false);
  assert.equal(index.get('glass.css')?.has('apps/web-console/styles/glass.test.ts'), true);

  const selected = selectAffectedQuickTests(root, ['apps/web-console/styles/mobile.css']);
  assert.deepEqual(selected, [DENSITY_TEST]);
  assert.deepEqual(selectAffectedQuickTests(root, ['apps/web-console/styles/glass.css']), [
    'apps/web-console/styles/glass.test.ts',
  ]);
});

test('i18n and dev-lab mappings skip missing files', (t) => {
  const root = createTempDir(t, 'aqt-map-');
  seedConsoleFixture(root);
  assert.deepEqual(
    selectAffectedQuickTests(root, ['apps/web-console/lib/i18n/messages/zh/play.ts']),
    [I18N_TEST],
  );
  const labTests = [CLEANUP_TEST, PORT_RETRY_TEST].sort();
  assert.deepEqual(selectAffectedQuickTests(root, ['scripts/dev-lab.mjs']), labTests);
  assert.deepEqual(selectAffectedQuickTests(root, ['scripts/dev-lab-processes.mjs']), labTests);
  assert.deepEqual(selectAffectedQuickTests(root, ['scripts/port-utils.mjs']), labTests);

  const missing = createTempDir(t, 'aqt-miss-');
  writeRel(missing, 'apps/web-console/lib/i18n/t.ts', 'export const t = 1;\n');
  assert.deepEqual(selectAffectedQuickTests(missing, ['apps/web-console/lib/i18n/t.ts']), []);
  assert.deepEqual(selectAffectedQuickTests(missing, ['scripts/dev-lab.mjs']), []);
});

test('selection is stable-sorted and capped at 8', (t) => {
  const root = createTempDir(t, 'aqt-cap-');
  for (let i = 1; i <= 9; i += 1) {
    const name = `apps/web-console/lib/cap-${String(i).padStart(2, '0')}.test.ts`;
    writeRel(root, name, "readFileSync('cap.css');\n");
  }
  const warns = [];
  const selected = selectAffectedQuickTests(root, ['apps/web-console/styles/cap.css'], {
    warn: (line) => warns.push(String(line)),
  });
  assert.equal(MAX_AFFECTED_QUICK_TESTS, 8);
  assert.equal(selected.length, 8);
  assert.deepEqual(selected, [...selected].sort());
  assert.equal(selected[0], 'apps/web-console/lib/cap-01.test.ts');
  assert.equal(selected[7], 'apps/web-console/lib/cap-08.test.ts');
  assert.equal(selected.includes('apps/web-console/lib/cap-09.test.ts'), false);
  assert.match(warns.join('\n'), /keeping first 8/);
});

test('real repo maps mobile.css, i18n, and dev-lab scripts', () => {
  const mobile = selectAffectedQuickTests(REPO_ROOT, ['apps/web-console/styles/mobile.css']);
  assert.equal(mobile.includes(DENSITY_TEST), true);
  assert.equal(mobile.includes('apps/web-console/components/BotPinArea.test.ts'), false);

  const i18n = selectAffectedQuickTests(REPO_ROOT, ['apps/web-console/lib/i18n/messages/en/index.ts']);
  assert.deepEqual(i18n, [I18N_TEST]);

  const lab = selectAffectedQuickTests(REPO_ROOT, ['scripts/dev-lab.mjs']);
  assert.equal(lab.includes(CLEANUP_TEST), true);
  if (existsSync(join(REPO_ROOT, PORT_RETRY_TEST))) {
    assert.equal(lab.includes(PORT_RETRY_TEST), true);
  }
});

test('runAffectedQuickTests spawns selected tests once and supports dry-run', (t) => {
  const root = createTempDir(t, 'aqt-run-');
  seedConsoleFixture(root);
  const calls = [];
  const dry = runAffectedQuickTests({
    root,
    changedFiles: ['scripts/dev-lab.mjs'],
    dryRun: true,
    log() {},
    warn() {},
    spawnSync: (...args) => {
      calls.push(args);
      return { status: 0 };
    },
  });
  const labTests = [CLEANUP_TEST, PORT_RETRY_TEST].sort();
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.files, labTests);
  assert.equal(calls.length, 0);

  const ran = runAffectedQuickTests({
    root,
    changedFiles: ['scripts/dev-lab.mjs'],
    dryRun: false,
    log() {},
    warn() {},
    spawnSync: (...args) => {
      calls.push(args);
      return { status: 0 };
    },
  });
  assert.equal(ran.ok, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][1], affectedQuickTestArgs(labTests));
});

test('CLI dry-run on a no-affected fixture exits 0 quickly', (t) => {
  const root = createTempDir(t, 'aqt-skip-');
  writeRel(root, 'README.md', 'no contract tests\n');
  const started = Date.now();
  const result = spawnCli(root, ['--dry-run']);
  const elapsed = Date.now() - started;
  assert.equal(result.status, 0, result.stderr);
  assert.ok(elapsed < 3000, `CLI took ${elapsed}ms`);
  assert.match(result.stdout, /skip \(no affected contract tests\)/);
});

test('CLI dry-run discovers untracked css and prints selected tests', (t) => {
  const root = createTempDir(t, 'aqt-cli-');
  initRepo(root);
  seedConsoleFixture(root);
  writeRel(root, 'apps/web-console/styles/mobile.css', '/* fixture */\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'base']);
  writeRel(root, 'apps/web-console/styles/mobile.css', '/* changed untracked rewrite */\n');
  writeRel(root, 'notes-untracked.css', '/* untracked css outside console still listed */\n');

  const result = spawnCli(root, ['--dry-run']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /mobile-chat-density\.test\.ts/);
  assert.doesNotMatch(result.stdout, /stub-loader\.test\.ts/);
});

test('CLI --base selects tests from the requested comparison', (t) => {
  const root = createTempDir(t, 'aqt-base-');
  initRepo(root);
  seedConsoleFixture(root);
  writeRel(root, 'apps/web-console/lib/i18n/messages/zh/play.ts', 'export const play = {};\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'base']);
  const base = git(root, ['rev-parse', 'HEAD']);
  writeRel(root, 'apps/web-console/lib/i18n/messages/zh/play.ts', 'export const play = { ok: true };\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'i18n']);

  const result = spawnCli(root, ['--dry-run', '--base', base]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /messages\.test\.ts/);
});

test('CLI exits 1 when CI push is missing a resolvable before SHA', (t) => {
  const root = createTempDir(t, 'aqt-push-');
  initRepo(root);
  writeRel(root, 'README.md', 'push\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'base']);

  const missing = spawnCli(root, ['--dry-run'], { GITHUB_EVENT_NAME: 'push' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /CI_PUSH_BEFORE/);

  const zero = spawnCli(root, ['--dry-run'], {
    GITHUB_EVENT_NAME: 'push',
    CI_PUSH_BEFORE: '0'.repeat(40),
  });
  assert.equal(zero.status, 1);
  assert.match(zero.stderr, /CI_PUSH_BEFORE/);
});

test('CLI dry-run on the real repo finishes under 3s', () => {
  const started = Date.now();
  const result = spawnCli(REPO_ROOT, ['--dry-run']);
  const elapsed = Date.now() - started;
  assert.equal(result.status, 0, result.stderr);
  assert.ok(elapsed < 3000, `dry-run took ${elapsed}ms`);
});
