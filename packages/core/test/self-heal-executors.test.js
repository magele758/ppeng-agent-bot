import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { devNull } from 'node:os';
import path from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import {
  enrichSpawnEnv,
  gitCommitWorktree,
  gitCountNewCommits,
  gitRevParseHead,
  gitWorktreeClean,
  resolveGitBin,
  resolveNpmBin,
  runSelfHealBuild,
} from '../dist/self-heal/self-heal-executors.js';
import { isPidAlive } from './helpers/process.js';
import { waitFor } from './helpers/settle.js';

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
}

function write(root, file, content, options) {
  const target = path.join(root, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content, options);
}

function seedRepo(t) {
  const repo = createTempDir(t, 'sh-git-');
  git(repo, 'init', '-q', '-b', 'main', '--template=');
  const hooks = path.join(repo, '.git', 'test-hooks');
  mkdirSync(hooks);
  for (const [key, value] of [
    ['user.name', 'Fixture'],
    ['user.email', 'fixture@local'],
    ['commit.gpgsign', 'false'],
    ['core.hooksPath', hooks],
  ]) git(repo, 'config', key, value);
  write(repo, '.gitignore', 'ignored/\n');
  write(repo, 'app.txt', 'base\n');
  write(repo, 'deleted.txt', 'remove me\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  return { repo, hooks };
}

function commitFile(repo, file) {
  write(repo, file, `${file}\n`);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', `add ${file}`);
}

/** An inherited hook context (GIT_DIR, GIT_INDEX_FILE, ...) would redirect git away from the fixtures. */
function isolateGitEnv() {
  const saved = {};
  const clear = () => {
    for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];
  };
  before(() => {
    for (const [key, value] of Object.entries(process.env)) if (key.startsWith('GIT_')) saved[key] = value;
    clear();
    Object.assign(process.env, { GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1' });
  });
  after(() => {
    clear();
    Object.assign(process.env, saved);
  });
}

describe('enrichSpawnEnv', () => {
  it('returns an object with PATH set', () => {
    const env = enrichSpawnEnv();
    assert.ok(env.PATH);
    assert.ok(typeof env.PATH === 'string');
  });

  it('prepends node bin dir to PATH', () => {
    const env = enrichSpawnEnv();
    const nodeDir = path.dirname(process.execPath);
    assert.ok(env.PATH.startsWith(nodeDir), `PATH should start with ${nodeDir}`);
  });

  it('includes homebrew and standard paths', () => {
    const env = enrichSpawnEnv();
    assert.ok(env.PATH.includes('/opt/homebrew/bin'));
    assert.ok(env.PATH.includes('/usr/local/bin'));
    assert.ok(env.PATH.includes('/usr/bin'));
  });

  it('preserves existing PATH entries', () => {
    const original = process.env.PATH;
    if (original) {
      const env = enrichSpawnEnv();
      // Original PATH should be at the end
      assert.ok(env.PATH.endsWith(original) || env.PATH.includes(original));
    }
  });

  it('merges override environment variables', () => {
    const env = enrichSpawnEnv({ MY_VAR: 'test123' });
    assert.equal(env.MY_VAR, 'test123');
  });

  it('overrides can replace existing env vars', () => {
    const env = enrichSpawnEnv({ HOME: '/custom/home' });
    assert.equal(env.HOME, '/custom/home');
  });

  it('handles empty overrides', () => {
    const env = enrichSpawnEnv({});
    assert.ok(env.PATH);
  });

  it('uses path.delimiter as separator', () => {
    const env = enrichSpawnEnv();
    const sep = path.delimiter;
    const parts = env.PATH.split(sep);
    assert.ok(parts.length >= 4, `Expected at least 4 PATH parts, got ${parts.length}`);
  });
});

describe('resolveNpmBin', () => {
  it('returns a non-empty string', () => {
    const bin = resolveNpmBin();
    assert.ok(bin.length > 0);
  });

  it('respects RAW_AGENT_NPM_BIN env var', () => {
    const saved = process.env.RAW_AGENT_NPM_BIN;
    try {
      process.env.RAW_AGENT_NPM_BIN = '/custom/npm';
      const bin = resolveNpmBin();
      assert.equal(bin, '/custom/npm');
    } finally {
      if (saved !== undefined) process.env.RAW_AGENT_NPM_BIN = saved;
      else delete process.env.RAW_AGENT_NPM_BIN;
    }
  });

  it('respects RAW_AGENT_NPM env var as fallback', () => {
    const savedBin = process.env.RAW_AGENT_NPM_BIN;
    const savedNpm = process.env.RAW_AGENT_NPM;
    try {
      delete process.env.RAW_AGENT_NPM_BIN;
      process.env.RAW_AGENT_NPM = '/alt/npm';
      const bin = resolveNpmBin();
      assert.equal(bin, '/alt/npm');
    } finally {
      if (savedBin !== undefined) process.env.RAW_AGENT_NPM_BIN = savedBin;
      else delete process.env.RAW_AGENT_NPM_BIN;
      if (savedNpm !== undefined) process.env.RAW_AGENT_NPM = savedNpm;
      else delete process.env.RAW_AGENT_NPM;
    }
  });

  it('trims whitespace from env var', () => {
    const saved = process.env.RAW_AGENT_NPM_BIN;
    try {
      process.env.RAW_AGENT_NPM_BIN = '  /some/path  ';
      const bin = resolveNpmBin();
      assert.equal(bin, '/some/path');
    } finally {
      if (saved !== undefined) process.env.RAW_AGENT_NPM_BIN = saved;
      else delete process.env.RAW_AGENT_NPM_BIN;
    }
  });

  it('falls back to npm when no explicit path and binary not found', () => {
    const savedBin = process.env.RAW_AGENT_NPM_BIN;
    const savedNpm = process.env.RAW_AGENT_NPM;
    try {
      delete process.env.RAW_AGENT_NPM_BIN;
      delete process.env.RAW_AGENT_NPM;
      const bin = resolveNpmBin();
      // Should either find a real path or fallback to 'npm'
      assert.ok(bin === 'npm' || bin.includes('npm'));
    } finally {
      if (savedBin !== undefined) process.env.RAW_AGENT_NPM_BIN = savedBin;
      else delete process.env.RAW_AGENT_NPM_BIN;
      if (savedNpm !== undefined) process.env.RAW_AGENT_NPM = savedNpm;
      else delete process.env.RAW_AGENT_NPM;
    }
  });
});

describe('resolveGitBin', () => {
  it('returns a non-empty string', () => {
    const bin = resolveGitBin();
    assert.ok(bin.length > 0);
  });

  it('respects RAW_AGENT_GIT_BIN env var', () => {
    const saved = process.env.RAW_AGENT_GIT_BIN;
    try {
      process.env.RAW_AGENT_GIT_BIN = '/custom/git';
      const bin = resolveGitBin();
      assert.equal(bin, '/custom/git');
    } finally {
      if (saved !== undefined) process.env.RAW_AGENT_GIT_BIN = saved;
      else delete process.env.RAW_AGENT_GIT_BIN;
    }
  });

  it('trims whitespace from env var', () => {
    const saved = process.env.RAW_AGENT_GIT_BIN;
    try {
      process.env.RAW_AGENT_GIT_BIN = '  /some/git  ';
      const bin = resolveGitBin();
      assert.equal(bin, '/some/git');
    } finally {
      if (saved !== undefined) process.env.RAW_AGENT_GIT_BIN = saved;
      else delete process.env.RAW_AGENT_GIT_BIN;
    }
  });

  it('finds git on standard Unix paths', () => {
    const saved = process.env.RAW_AGENT_GIT_BIN;
    try {
      delete process.env.RAW_AGENT_GIT_BIN;
      const bin = resolveGitBin();
      if (process.platform !== 'win32') {
        // On macOS/Linux, should find git in one of the standard locations
        assert.ok(
          bin === '/usr/bin/git' ||
          bin === '/opt/homebrew/bin/git' ||
          bin === '/usr/local/bin/git' ||
          bin === 'git',
          `Unexpected git bin: ${bin}`
        );
      }
    } finally {
      if (saved !== undefined) process.env.RAW_AGENT_GIT_BIN = saved;
      else delete process.env.RAW_AGENT_GIT_BIN;
    }
  });

  it('falls back to "git" when no explicit path and no known location', () => {
    // This test is inherently platform-dependent, but the fallback should be 'git'
    const saved = process.env.RAW_AGENT_GIT_BIN;
    try {
      process.env.RAW_AGENT_GIT_BIN = '';
      // Empty string should not be treated as explicit (trim → '')
      const bin = resolveGitBin();
      // With empty string, RAW_AGENT_GIT_BIN?.trim() returns '', which is falsy
      // so it falls through to candidate search
      assert.ok(bin.includes('git'));
    } finally {
      if (saved !== undefined) process.env.RAW_AGENT_GIT_BIN = saved;
      else delete process.env.RAW_AGENT_GIT_BIN;
    }
  });
});

describe('runSelfHealNpmTest process tree', { skip: process.platform === 'win32' }, () => {
  it('kills the grandchildren spawned by the npm script on timeout', async (t) => {
    const { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { runSelfHealNpmTest } = await import('../dist/self-heal/self-heal-executors.js');
    const dir = mkdtempSync(path.join(tmpdir(), 'sh-tree-'));
    const pidFile = path.join(dir, 'grandchild.pid');
    // npm → node (child) → node (grandchild that idles forever and records its pid)
    const grandchild = `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`;
    const child = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'inherit' }); setInterval(() => {}, 1000)`;
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'sh-tree', version: '0.0.0', scripts: { 'test:unit': `node -e ${JSON.stringify(child)}` } })
    );
    const realSetTimeout = globalThis.setTimeout;
    let fireDeadline;
    // Trigger the actual timeout callback only after the grandchild is ready.
    // A 1.5s wall-clock race with npm startup flakes under coverage/parallel load.
    t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
      if (delay === 1500) {
        fireDeadline = () => callback(...args);
        return realSetTimeout(callback, 30_000, ...args);
      }
      return realSetTimeout(callback, delay, ...args);
    });
    const controller = new AbortController();
    const started = Date.now();
    const running = runSelfHealNpmTest(dir, { testPreset: 'unit' }, { timeoutMs: 1500, signal: controller.signal });
    try {
      while (!existsSync(pidFile) && Date.now() - started < 15_000) {
        await new Promise(resolve => realSetTimeout(resolve, 25));
      }
      assert.ok(existsSync(pidFile), 'grandchild readiness handshake must complete');
      assert.equal(typeof fireDeadline, 'function');
      fireDeadline();
      const result = await running;
      assert.equal(result.ok, false);
      assert.ok(Date.now() - started < 30_000);
      const pid = Number(readFileSync(pidFile, 'utf8'));
      // Poll until the signal has landed (bounded) instead of a fixed sleep.
      const alive = !(await waitFor(() => !isPidAlive(pid), { timeoutMs: 15_000, intervalMs: 25 }));
      if (alive) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
      }
      assert.equal(alive, false, 'grandchild must be killed with the process group');
    } finally {
      controller.abort();
      await running.catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('gitWorktreeClean', () => {
  isolateGitEnv();

  it('is true for a clean repo [AC:rsibench-self-heal-inheritance#AC-1]', async (t) => {
    const { repo } = seedRepo(t);
    write(repo, 'ignored/build.txt', 'artifact\n');
    assert.equal(await gitWorktreeClean(repo), true);
  });

  it('is false with a modified tracked file [AC:rsibench-self-heal-inheritance#AC-1]', async (t) => {
    const { repo } = seedRepo(t);
    write(repo, 'app.txt', 'changed\n');
    assert.equal(await gitWorktreeClean(repo), false);
  });

  it('is false with an untracked file [AC:rsibench-self-heal-inheritance#AC-1]', async (t) => {
    const { repo } = seedRepo(t);
    write(repo, 'new.txt', 'new\n');
    assert.equal(await gitWorktreeClean(repo), false);
  });

  it('is false outside a git repo [AC:rsibench-self-heal-inheritance#AC-1]', async (t) => {
    assert.equal(await gitWorktreeClean(createTempDir(t, 'sh-plain-')), false);
  });
});

describe('gitCommitWorktree', () => {
  isolateGitEnv();

  it('leaves HEAD unchanged on a clean tree', async (t) => {
    const { repo } = seedRepo(t);
    const head = git(repo, 'rev-parse', 'HEAD');
    const result = await gitCommitWorktree(repo, 'nothing to do');
    assert.equal(result.ok, true);
    assert.equal(result.committed, false);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
  });

  it('commits modified, new and deleted files but not ignored ones [AC:rsibench-self-heal-inheritance#AC-2]', async (t) => {
    const { repo } = seedRepo(t);
    const head = git(repo, 'rev-parse', 'HEAD');
    write(repo, 'app.txt', 'changed\n');
    write(repo, 'src/new.txt', 'new\n');
    rmSync(path.join(repo, 'deleted.txt'));
    write(repo, 'ignored/build.txt', 'artifact\n');

    const result = await gitCommitWorktree(repo, 'self-heal: fix "quoted" $HOME');
    assert.equal(result.ok, true, result.output);
    assert.equal(result.committed, true);
    assert.equal(git(repo, 'rev-parse', 'HEAD^'), head);
    assert.equal(git(repo, 'show', '-s', '--format=%B', 'HEAD').trim(), 'self-heal: fix "quoted" $HOME');
    assert.deepEqual(git(repo, 'diff', '--name-status', '--no-renames', head, 'HEAD').split('\n').sort(), [
      'A\tsrc/new.txt',
      'D\tdeleted.txt',
      'M\tapp.txt',
    ]);
    assert.equal(git(repo, 'status', '--porcelain'), '');
    assert.equal(existsSync(path.join(repo, 'ignored/build.txt')), true);
  });

  it('commits on the branch of a linked worktree and leaves main alone', async (t) => {
    const { repo } = seedRepo(t);
    const head = git(repo, 'rev-parse', 'HEAD');
    const linked = path.join(createTempDir(t, 'sh-linked-'), 'wt');
    git(repo, 'worktree', 'add', '-q', '-b', 'self-heal/run', linked);
    write(linked, 'app.txt', 'fixed\n');

    const result = await gitCommitWorktree(linked, 'fix');
    assert.equal(result.ok, true, result.output);
    assert.equal(result.committed, true);
    assert.equal(git(repo, 'rev-parse', 'main'), head);
    assert.equal(git(repo, 'show', 'self-heal/run:app.txt'), 'fixed');
    assert.equal(git(repo, 'status', '--porcelain'), '');
  });

  it('reports the output of a failing pre-commit hook without bypassing it', { skip: process.platform === 'win32' && 'needs an executable POSIX hook' }, async (t) => {
    const { repo, hooks } = seedRepo(t);
    const head = git(repo, 'rev-parse', 'HEAD');
    write(hooks, 'pre-commit', '#!/bin/sh\necho "hook says no" >&2\nexit 1\n', { mode: 0o755 });
    write(repo, 'app.txt', 'changed\n');

    const result = await gitCommitWorktree(repo, 'blocked');
    assert.equal(result.ok, false);
    assert.equal(result.committed, false);
    assert.match(result.output, /hook says no/);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
  });

  it('fails outside a git repo', async (t) => {
    const dir = createTempDir(t, 'sh-plain-');
    write(dir, 'app.txt', 'changed\n');
    const result = await gitCommitWorktree(dir, 'nope');
    assert.equal(result.ok, false);
    assert.equal(result.committed, false);
    assert.equal(existsSync(path.join(dir, '.git')), false);
  });

  it('refuses a subdirectory of a repo without staging or committing anything', async (t) => {
    const { repo } = seedRepo(t);
    const head = git(repo, 'rev-parse', 'HEAD');
    write(repo, 'app.txt', 'user edit in the main repo\n');
    write(repo, 'workspaces/copy/app.txt', 'agent edit in the copy\n');
    const status = git(repo, 'status', '--porcelain');

    const result = await gitCommitWorktree(path.join(repo, 'workspaces', 'copy'), 'nope');
    assert.equal(result.ok, false);
    assert.equal(result.committed, false);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
    assert.equal(git(repo, 'status', '--porcelain'), status);
  });
});

describe('gitCountNewCommits', () => {
  isolateGitEnv();

  it('counts only the commits on branch that base cannot reach', async (t) => {
    const { repo } = seedRepo(t);
    git(repo, 'checkout', '-q', '-b', 'feature');
    commitFile(repo, 'one.txt');
    commitFile(repo, 'two.txt');
    git(repo, 'checkout', '-q', 'main');
    commitFile(repo, 'main-only.txt');
    assert.equal(await gitCountNewCommits(repo, 'main', 'feature'), 2);
    assert.equal(await gitCountNewCommits(repo, 'feature', 'main'), 1);
  });

  it('is 0 when branch has nothing new', async (t) => {
    const { repo } = seedRepo(t);
    git(repo, 'branch', 'feature');
    assert.equal(await gitCountNewCommits(repo, 'main', 'feature'), 0);
    commitFile(repo, 'main-only.txt');
    assert.equal(await gitCountNewCommits(repo, 'main', 'feature'), 0);
  });

  it('is undefined when either ref does not exist', async (t) => {
    const { repo } = seedRepo(t);
    assert.equal(await gitCountNewCommits(repo, 'main', 'missing'), undefined);
    assert.equal(await gitCountNewCommits(repo, 'missing', 'main'), undefined);
  });
});

describe('gitRevParseHead', () => {
  isolateGitEnv();

  it('returns the full sha of HEAD', async (t) => {
    const { repo } = seedRepo(t);
    const sha = await gitRevParseHead(repo);
    assert.match(sha, /^[0-9a-f]{40}$/);
    assert.equal(sha, git(repo, 'rev-parse', 'HEAD'));
  });

  it('is undefined outside a git repo', async (t) => {
    assert.equal(await gitRevParseHead(createTempDir(t, 'sh-plain-')), undefined);
  });
});

describe('runSelfHealBuild', () => {
  function fakeBuild(t, source) {
    const root = createTempDir(t, 'sh-build-');
    write(root, 'scripts/build-workspace.mjs', source);
    return root;
  }

  const IDLE_BUILD = "import { writeFileSync } from 'node:fs';\nwriteFileSync('started', '');\nsetInterval(() => {}, 1000);\n";

  it('runs the build script in repoRoot and reports success [AC:rsibench-self-heal-inheritance#AC-3]', async (t) => {
    const root = fakeBuild(t, "import { writeFileSync } from 'node:fs';\nwriteFileSync('built.txt', process.cwd());\nconsole.log('build finished');\n");
    const result = await runSelfHealBuild(root);
    assert.equal(result.ok, true, result.output);
    assert.equal(result.skipped, false);
    assert.match(result.output, /build finished/);
    assert.equal(realpathSync(readFileSync(path.join(root, 'built.txt'), 'utf8')), realpathSync(root));
  });

  it('reports a non-zero exit with the build output [AC:rsibench-self-heal-inheritance#AC-3]', async (t) => {
    const root = fakeBuild(t, "console.log('compiling core');\nconsole.error('error TS2322: boom');\nprocess.exitCode = 3;\n");
    const result = await runSelfHealBuild(root);
    assert.equal(result.ok, false);
    assert.equal(result.skipped, false);
    assert.match(result.output, /compiling core/);
    assert.match(result.output, /error TS2322: boom/);
  });

  it('skips a repo without a build script', async (t) => {
    const result = await runSelfHealBuild(createTempDir(t, 'sh-build-'));
    assert.equal(result.ok, true);
    assert.equal(result.skipped, true);
  });

  it('fails a build that exceeds timeoutMs', { timeout: 30_000 }, async (t) => {
    const result = await runSelfHealBuild(fakeBuild(t, IDLE_BUILD), { timeoutMs: 300 });
    assert.equal(result.ok, false);
    assert.equal(result.skipped, false);
  });

  it('fails a running build when the signal aborts', { timeout: 30_000 }, async (t) => {
    const root = fakeBuild(t, IDLE_BUILD);
    const controller = new AbortController();
    const running = runSelfHealBuild(root, { signal: controller.signal });
    const started = await waitFor(() => existsSync(path.join(root, 'started')));
    controller.abort();
    const result = await running;
    assert.equal(started, true);
    assert.equal(result.ok, false);
    assert.equal(result.skipped, false);
  });
});
