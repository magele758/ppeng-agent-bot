import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { devNull } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import {
  GIT_CHECKPOINT_SETTINGS_KEY,
  captureGitCheckpoint,
  clearGitCheckpoints,
  createSessionGitCheckpointHooks,
  diffGitCheckpoint,
  listGitCheckpoints,
  readGitCheckpointSettings,
  rewindGitCheckpoint,
  writeGitCheckpointSettings,
} from '../dist/git-checkpoints/index.js';
import { sanitizeSpawnEnv } from '../dist/sandbox/env-sanitizer.js';

const SESSION = 'sess_1';
const GIT_CONTEXT_VARS = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX',
];

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: sanitizeSpawnEnv({
      extraDenylist: GIT_CONTEXT_VARS,
      overrides: {
        GIT_CONFIG_GLOBAL: devNull,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_OPTIONAL_LOCKS: '0',
      },
    }),
  }).trimEnd();
}

function write(workDir, path, content) {
  const file = join(workDir, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function read(workDir, path) {
  return readFileSync(join(workDir, path), 'utf8');
}

function initRepo(t) {
  const workDir = createTempDir(t, 'git-checkpoints-');
  git(workDir, 'init', '-q', '-b', 'main', '--template=');
  return workDir;
}

function seedRepo(t, extraFiles = {}) {
  const workDir = initRepo(t);
  const files = {
    '.gitignore': 'ignored/\n',
    'app.txt': 'base app\n',
    'deleted.txt': 'restore me\n',
    'src/secret-vault.ts': 'export const version = 1;\n',
    ...extraFiles,
  };
  for (const [path, content] of Object.entries(files)) write(workDir, path, content);
  git(workDir, 'update-index', '--add', '--', ...Object.keys(files));
  const tree = git(workDir, 'write-tree');
  const head = git(workDir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@local',
    'commit-tree', tree, '-m', 'Initial fixture');
  git(workDir, 'update-ref', 'refs/heads/main', head);
  return workDir;
}

function settingsStore(initial) {
  const controls = new Map();
  if (initial) controls.set(GIT_CHECKPOINT_SETTINGS_KEY, initial);
  return {
    getDaemonControl: (key) => controls.get(key),
    setDaemonControl: (key, value) => controls.set(key, value),
  };
}

function realGitState(workDir) {
  return {
    head: git(workDir, 'rev-parse', 'HEAD'),
    branches: git(workDir, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'),
    index: readFileSync(join(workDir, '.git', 'index')),
  };
}

async function capture(workDir, options = {}) {
  const result = await captureGitCheckpoint({ workDir, sessionId: SESSION, ...options });
  assert.equal(result.captured, true, JSON.stringify(result));
  assert.ok(result.checkpoint);
  return result;
}

function toolResults(...names) {
  return { type: 'tools_done', results: names.map((name) => ({ name, ok: true, content: '' })) };
}

test('settings default to disabled and leave the workdir unresolved [AC:tool-step-git-checkpoints#AC-1]', () => {
  const store = settingsStore();
  assert.deepEqual(readGitCheckpointSettings(store), {
    enabled: false,
    maxCheckpointsPerSession: 30,
    capturePreRewindSnapshot: true,
  });
  assert.equal(createSessionGitCheckpointHooks({
    sessionId: SESSION,
    store,
    resolveWorkDir: () => assert.fail('A disabled hook must not resolve the workdir'),
  }), undefined);
});

test('partial settings retain defaults and reject invalid patches before persisting [AC:tool-step-git-checkpoints#AC-1]', () => {
  const store = settingsStore({ maxCheckpointsPerSession: 4 });
  const expected = { enabled: true, maxCheckpointsPerSession: 4, capturePreRewindSnapshot: true };
  assert.deepEqual(writeGitCheckpointSettings(store, { enabled: true }), expected);
  for (const [patch, error] of [
    [{ unknown: true }, /Unknown setting unknown/],
    [{ enabled: 'false' }, /enabled/],
    [{ capturePreRewindSnapshot: 1 }, /capturePreRewindSnapshot/],
    [{ maxCheckpointsPerSession: 0 }, /maxCheckpointsPerSession/],
    [{ maxCheckpointsPerSession: 201 }, /maxCheckpointsPerSession/],
    [{ maxCheckpointsPerSession: 1.5 }, /maxCheckpointsPerSession/],
    [{ maxCheckpointsPerSession: '30' }, /maxCheckpointsPerSession/],
  ]) {
    assert.throws(() => writeGitCheckpointSettings(store, patch), error);
    assert.deepEqual(readGitCheckpointSettings(store), expected);
  }
  assert.equal(writeGitCheckpointSettings(store, { maxCheckpointsPerSession: 1 }).maxCheckpointsPerSession, 1);
  const updated = writeGitCheckpointSettings(store, { maxCheckpointsPerSession: 200, capturePreRewindSnapshot: false });
  assert.deepEqual(updated, { enabled: true, maxCheckpointsPerSession: 200, capturePreRewindSnapshot: false });
  assert.deepEqual(store.getDaemonControl(GIT_CHECKPOINT_SETTINGS_KEY), updated);
});

test('a tools_done hook snapshots mutations, ignores duplicate trees, and honors the hot toggle [AC:tool-step-git-checkpoints#AC-2]', async (t) => {
  const workDir = seedRepo(t);
  const store = settingsStore({ enabled: true });
  const traces = [];
  let resolutions = 0;
  const hooks = createSessionGitCheckpointHooks({
    sessionId: SESSION,
    store,
    resolveWorkDir: () => {
      resolutions++;
      return workDir;
    },
    emitTrace: (sessionId, event) => traces.push({ sessionId, ...event }),
  });
  assert.ok(hooks);
  write(workDir, 'app.txt', 'staged app\n');
  git(workDir, 'update-index', '--add', '--', 'app.txt');
  const before = realGitState(workDir);
  write(workDir, 'app.txt', 'working app\n');
  await hooks.onEvent({ type: 'model_done', stopReason: 'end' });
  assert.equal(resolutions, 0);
  await hooks.onEvent(toolResults('write_file', 'read_file', 'write_file', undefined));
  const list = await listGitCheckpoints(workDir, SESSION);
  assert.equal(list.length, 1);
  const [checkpoint] = list;
  assert.equal(checkpoint.ref, 'refs/agent-checkpoints/sess_1/000001');
  assert.equal(checkpoint.parentSha, before.head);
  assert.equal(checkpoint.reason, 'tools_done');
  assert.deepEqual(checkpoint.toolNames, ['write_file', 'read_file']);
  assert.equal(git(workDir, 'rev-parse', checkpoint.ref), checkpoint.commitSha);
  assert.equal(git(workDir, 'show', `${checkpoint.ref}:app.txt`), 'working app');
  assert.equal(git(workDir, 'show', ':app.txt'), 'staged app');
  assert.ok(traces.some((event) => event.sessionId === SESSION && event.kind === 'git_checkpoint'));

  await hooks.onEvent(toolResults('read_file'));
  assert.deepEqual(await listGitCheckpoints(workDir, SESSION), list);
  assert.deepEqual(await captureGitCheckpoint({ workDir, sessionId: SESSION }), {
    captured: false,
    skippedReason: 'unchanged',
  });

  writeGitCheckpointSettings(store, { enabled: false });
  write(workDir, 'app.txt', 'next change\n');
  await hooks.onEvent(toolResults('write_file'));
  assert.equal(resolutions, 2);
  assert.deepEqual(await listGitCheckpoints(workDir, SESSION), list);
  assert.deepEqual(realGitState(workDir), before);
});

test('snapshots exclude secret files and retain legitimate source names [AC:tool-step-git-checkpoints#AC-2]', async (t) => {
  const workDir = seedRepo(t, { '.env.local': 'historically tracked\n' });
  const ignored = 'ignored/build.pem';
  const secretPaths = ['.env', '.env.local', 'key.pem', 'nested/.ENV.stage', 'nested/secret.KEY',
    'nested/id_rsa', 'nested/id_ed25519'];
  for (const path of secretPaths) write(workDir, path, 'fixture secret\n');
  const secretBlob = git(workDir, 'hash-object', '--', '.env');
  write(workDir, ignored, 'ignored artifact\n');
  write(workDir, 'src/secret-vault.ts', 'export const version = 2;\n');
  write(workDir, 'src/credentials-help.txt', 'public documentation\n');
  const { checkpoint } = await capture(workDir, { reason: 'manual' });
  const paths = git(workDir, 'ls-tree', '-r', '--name-only', checkpoint.commitSha).split('\n');
  for (const path of [...secretPaths, ignored]) assert.ok(!paths.includes(path), path);
  assert.ok(paths.includes('src/secret-vault.ts'));
  assert.ok(paths.includes('src/credentials-help.txt'));
  assert.equal(read(workDir, '.env.local'), 'fixture secret\n');
  const objects = git(workDir, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)');
  assert.ok(!objects.split('\n').includes(secretBlob), 'Secret content must not be written to the object database');
  const parent = await diffGitCheckpoint(workDir, SESSION, checkpoint.seq);
  assert.doesNotMatch(parent.patch, /historically tracked|fixture secret/);
});

test('capture ignores an inherited Git context and operates on the requested repository [AC:tool-step-git-checkpoints#AC-2]', { concurrency: false }, async (t) => {
  const workDir = seedRepo(t);
  const unrelated = seedRepo(t);
  const unrelatedState = realGitState(unrelated);
  const oldValues = Object.fromEntries(GIT_CONTEXT_VARS.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(oldValues)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, {
    GIT_DIR: join(unrelated, '.git'),
    GIT_WORK_TREE: unrelated,
    GIT_INDEX_FILE: join(unrelated, '.git', 'index'),
    GIT_COMMON_DIR: join(unrelated, '.git'),
    GIT_PREFIX: 'wrong/',
  });

  write(workDir, 'app.txt', 'requested workspace\n');
  const { checkpoint } = await capture(workDir);
  assert.equal(git(workDir, 'show', `${checkpoint.ref}:app.txt`), 'requested workspace');
  assert.deepEqual(await listGitCheckpoints(unrelated, SESSION), []);
  assert.deepEqual(realGitState(unrelated), unrelatedState);
});

test('non-repository and unborn HEAD captures fail open [AC:tool-step-git-checkpoints#AC-2]', async (t) => {
  const nonRepo = createTempDir(t, 'git-checkpoints-');
  const unborn = initRepo(t);
  assert.deepEqual(await captureGitCheckpoint({ workDir: nonRepo, sessionId: SESSION }), {
    captured: false,
    skippedReason: 'not_git_repo',
  });
  assert.deepEqual(await captureGitCheckpoint({ workDir: unborn, sessionId: SESSION }), {
    captured: false,
    skippedReason: 'no_head',
  });
  assert.deepEqual(await listGitCheckpoints(nonRepo, SESSION), []);
});

test('concurrent captures preserve refs and skip a ref with missing metadata [AC:tool-step-git-checkpoints#AC-2]', async (t) => {
  const workDir = seedRepo(t);
  const reserved = 'refs/agent-checkpoints/sess_1/000001';
  const head = git(workDir, 'rev-parse', 'HEAD');
  git(workDir, 'update-ref', reserved, head);
  git(workDir, 'config', 'trailer.separators', '=');
  assert.deepEqual(await listGitCheckpoints(workDir, SESSION), []);

  write(workDir, 'app.txt', 'working edit\n');
  const results = await Promise.all([
    capture(workDir, { force: true, summary: 'first' }),
    capture(workDir, { force: true, summary: 'second' }),
  ]);
  const records = await listGitCheckpoints(workDir, SESSION);
  assert.deepEqual(records.map(({ seq }) => seq), [2, 3]);
  assert.deepEqual(records.map(({ commitSha }) => commitSha).sort(),
    results.map(({ checkpoint }) => checkpoint.commitSha).sort());
  assert.equal(records[1].parentSha, records[0].commitSha);
  assert.equal(git(workDir, 'rev-parse', reserved), head);
  assert.equal((await clearGitCheckpoints(workDir, SESSION)).deletedCount, 3);
});

test('listed snapshots preserve ordered metadata and compare against parents and the working tree [AC:tool-step-git-checkpoints#AC-3]', async (t) => {
  const workDir = seedRepo(t);
  const before = realGitState(workDir);
  write(workDir, 'app.txt', 'checkpoint one\n');
  const { checkpoint: first } = await capture(workDir, { reason: 'manual', summary: 'First edit' });
  write(workDir, 'app.txt', 'checkpoint two\n');
  write(workDir, 'new.txt', 'new content\n');
  const { checkpoint: second } = await capture(workDir, {
    reason: 'tools_done',
    toolNames: ['write_file'],
    summary: 'Second edit',
  });
  assert.deepEqual(await listGitCheckpoints(workDir, SESSION), [first, second]);
  assert.equal(first.parentSha, before.head);
  assert.equal(second.parentSha, first.commitSha);
  assert.equal(second.changedFilesCount, 2);
  assert.ok(Number.isFinite(Date.parse(second.createdAt)));
  const lines = git(workDir, 'show', '-s', '--format=%B', second.commitSha).split('\n');
  assert.equal(lines.length, 3);
  assert.deepEqual(lines.slice(0, 2), ['Second edit', '']);
  const prefix = 'X-Git-Checkpoint-Meta: ';
  assert.ok(lines[2].startsWith(prefix));
  assert.deepEqual(JSON.parse(lines[2].slice(prefix.length)), {
    seq: 2,
    reason: 'tools_done',
    toolNames: ['write_file'],
    changedFilesCount: 2,
    summary: 'Second edit',
    createdAt: second.createdAt,
  });

  const parent = await diffGitCheckpoint(workDir, SESSION, 2);
  assert.equal(parent.vs, 'parent');
  assert.equal(parent.truncated, false);
  assert.match(parent.stat, /app\.txt/);
  assert.match(parent.patch, /^-checkpoint one$/m);
  assert.match(parent.patch, /^\+checkpoint two$/m);

  write(workDir, 'new.txt', 'working version\n');
  write(workDir, 'untracked.txt', `${'界'.repeat(150)}\n`);
  write(workDir, '.env', 'never show this fixture secret\n');
  write(workDir, 'ignored/output.txt', 'ignored artifact\n');
  const working = await diffGitCheckpoint(workDir, SESSION, 2, { vs: 'working' });
  assert.equal(working.vs, 'working');
  assert.equal(working.truncated, false);
  assert.match(working.stat, /untracked\.txt/);
  assert.match(working.patch, /^\+working version$/m);
  assert.match(working.patch, /^\+界+$/m);
  assert.doesNotMatch(working.patch, /fixture secret|ignored artifact/);

  const firstMultibyte = Buffer.byteLength(working.patch.slice(0, working.patch.indexOf('界')));
  const budget = firstMultibyte + 1;
  const truncated = await diffGitCheckpoint(workDir, SESSION, 2, { vs: 'working', maxBytes: budget });
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.stat, working.stat);
  assert.match(truncated.patch, /^diff --git /);
  assert.ok(Buffer.byteLength(truncated.patch) <= budget);
  assert.ok(working.patch.startsWith(truncated.patch));
  assert.doesNotMatch(truncated.patch, /\uFFFD/u);
  assert.deepEqual(realGitState(workDir), before);

  await assert.rejects(diffGitCheckpoint(workDir, SESSION, 99), /checkpoint.*99|99.*checkpoint/i);
  await assert.rejects(rewindGitCheckpoint(workDir, SESSION, 99), /checkpoint.*99|99.*checkpoint/i);
});

test('rewind creates a safety snapshot, restores files, and preserves ignored and sensitive files [AC:tool-step-git-checkpoints#AC-3]', async (t) => {
  const workDir = seedRepo(t);
  const before = realGitState(workDir);
  const laterFile = ':(literal)later.txt';
  write(workDir, 'app.txt', 'checkpoint version\n');
  const { checkpoint: target } = await capture(workDir);
  write(workDir, 'app.txt', 'pre-rewind version\n');
  unlinkSync(join(workDir, 'deleted.txt'));
  write(workDir, laterFile, 'added after checkpoint\n');
  write(workDir, 'ignored/output.txt', 'ignored artifact\n');
  write(workDir, '.env', 'fixture secret\n');
  write(workDir, 'nested/key.pem', 'fixture key\n');

  const result = await rewindGitCheckpoint(workDir, SESSION, target.seq);
  assert.equal(result.rewoundToSeq, target.seq);
  assert.equal(result.rewoundToRef, target.ref);
  assert.equal(result.rewoundToCommitSha, target.commitSha);
  assert.ok(result.safetyCheckpoint);
  assert.equal(result.safetyCheckpoint.reason, 'pre_rewind');
  assert.equal(result.safetyCheckpoint.summary, 'Pre-rewind safety snapshot');
  assert.equal(result.safetyCheckpoint.parentSha, target.commitSha);
  assert.equal(result.restoredFilesCount, 4);
  assert.equal(result.removedFilesCount, 1);
  assert.equal(read(workDir, 'app.txt'), 'checkpoint version\n');
  assert.equal(read(workDir, 'deleted.txt'), 'restore me\n');
  assert.equal(existsSync(join(workDir, laterFile)), false);
  assert.equal(read(workDir, '.env'), 'fixture secret\n');
  assert.equal(read(workDir, 'nested/key.pem'), 'fixture key\n');
  assert.equal(read(workDir, 'ignored/output.txt'), 'ignored artifact\n');
  assert.equal(git(workDir, 'show', `${result.safetyCheckpoint.ref}:app.txt`), 'pre-rewind version');
  assert.equal(git(workDir, 'show', `${result.safetyCheckpoint.ref}:${laterFile}`), 'added after checkpoint');
  assert.deepEqual(await listGitCheckpoints(workDir, SESSION), [target, result.safetyCheckpoint]);
  assert.deepEqual(realGitState(workDir), before);

  const withoutSafety = await rewindGitCheckpoint(workDir, SESSION, target.seq, { capturePreRewindSnapshot: false });
  assert.equal(withoutSafety.safetyCheckpoint, null);
  assert.deepEqual(await listGitCheckpoints(workDir, SESSION), [target, result.safetyCheckpoint]);
});

test('rewind rejects a file restore that would delete an ignored directory entry [AC:tool-step-git-checkpoints#AC-3]', async (t) => {
  const workDir = seedRepo(t, { '.gitignore': 'victim/*.cache\n', victim: 'tracked file\n' });
  const before = realGitState(workDir);
  write(workDir, 'app.txt', 'checkpoint version\n');
  const { checkpoint: target } = await capture(workDir);
  unlinkSync(join(workDir, 'victim'));
  write(workDir, 'victim/keep.cache', 'ignored artifact\n');
  write(workDir, 'app.txt', 'working version\n');
  write(workDir, 'remove-only-on-success.txt', 'later content\n');

  await assert.rejects(rewindGitCheckpoint(workDir, SESSION, target.seq, { capturePreRewindSnapshot: false }), /victim/i);
  assert.equal(read(workDir, 'victim/keep.cache'), 'ignored artifact\n');
  assert.equal(read(workDir, 'app.txt'), 'working version\n');
  assert.equal(read(workDir, 'remove-only-on-success.txt'), 'later content\n');
  assert.deepEqual(realGitState(workDir), before);
});

test('rewind restores a directory currently obstructed by a symlink [AC:tool-step-git-checkpoints#AC-3]', async (t) => {
  const workDir = seedRepo(t, { 'nested/item.txt': 'base\n' });
  const outside = createTempDir(t, 'git-checkpoints-');
  write(outside, 'item.txt', 'leave outside alone\n');
  write(workDir, 'nested/item.txt', 'checkpoint\n');
  const { checkpoint } = await capture(workDir);
  unlinkSync(join(workDir, 'nested/item.txt'));
  rmdirSync(join(workDir, 'nested'));
  symlinkSync(outside, join(workDir, 'nested'), 'dir');

  const rewind = await rewindGitCheckpoint(workDir, SESSION, checkpoint.seq);
  assert.equal(rewind.removedFilesCount, 1);
  assert.equal(read(workDir, 'nested/item.txt'), 'checkpoint\n');
  assert.equal(read(outside, 'item.txt'), 'leave outside alone\n');
});

test('rewind force-captures a clean safety snapshot even when retention prunes the target ref [AC:tool-step-git-checkpoints#AC-3]', async (t) => {
  const workDir = seedRepo(t);
  const before = realGitState(workDir);
  write(workDir, 'app.txt', 'checkpoint version\n');
  const options = { maxCheckpointsPerSession: 1 };
  const { checkpoint: target } = await capture(workDir, options);

  const { safetyCheckpoint } = await rewindGitCheckpoint(workDir, SESSION, target.seq, options);
  assert.ok(safetyCheckpoint);
  assert.equal(safetyCheckpoint.seq, target.seq + 1);
  assert.equal(safetyCheckpoint.treeSha, target.treeSha);
  assert.equal(safetyCheckpoint.reason, 'pre_rewind');
  assert.deepEqual(await listGitCheckpoints(workDir, SESSION), [safetyCheckpoint]);
  assert.equal(git(workDir, 'for-each-ref', '--format=%(refname)', target.ref), '');
  assert.equal(read(workDir, 'app.txt'), 'checkpoint version\n');
  assert.deepEqual(realGitState(workDir), before);
});

test('retention prunes oldest refs and clear applies only to the requested session [AC:tool-step-git-checkpoints#AC-3]', async (t) => {
  const workDir = seedRepo(t);
  const options = { maxCheckpointsPerSession: 2 };
  write(workDir, 'app.txt', 'snapshot one\n');
  const { checkpoint: first } = await capture(workDir, options);
  const otherSession = 'sess_10';
  const { checkpoint: other } = await capture(workDir, { sessionId: otherSession });
  write(workDir, 'app.txt', 'snapshot two\n');
  const { checkpoint: second } = await capture(workDir, options);
  write(workDir, 'app.txt', 'snapshot three\n');
  const { checkpoint: third, prunedRefs } = await capture(workDir, options);

  assert.deepEqual(prunedRefs, [first.ref]);
  assert.deepEqual(await listGitCheckpoints(workDir, SESSION), [second, third]);
  assert.equal(git(workDir, 'for-each-ref', '--format=%(refname)', first.ref), '');
  assert.deepEqual(await clearGitCheckpoints(workDir, SESSION), {
    deletedCount: 2,
    deletedRefs: [second.ref, third.ref],
  });
  assert.deepEqual(await listGitCheckpoints(workDir, SESSION), []);
  assert.deepEqual(await listGitCheckpoints(workDir, otherSession), [other]);
  assert.equal(git(workDir, 'for-each-ref', '--format=%(refname)', 'refs/agent-checkpoints'), other.ref);
  assert.deepEqual(await clearGitCheckpoints(workDir, SESSION), { deletedCount: 0, deletedRefs: [] });
});
