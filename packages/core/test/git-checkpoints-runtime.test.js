import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { devNull } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { RawAgentRuntime } from '../dist/runtime.js';
import {
  listGitCheckpoints,
  writeGitCheckpointSettings,
} from '../dist/git-checkpoints/index.js';
import { sanitizeSpawnEnv } from '../dist/sandbox/env-sanitizer.js';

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

function seedRepo(t) {
  const workDir = createTempDir(t, 'git-cp-rt-');
  git(workDir, 'init', '-q', '-b', 'main', '--template=');
  write(workDir, 'app.txt', 'base app\n');
  git(workDir, 'update-index', '--add', '--', 'app.txt');
  const tree = git(workDir, 'write-tree');
  const head = git(workDir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@local',
    'commit-tree', tree, '-m', 'Initial fixture');
  git(workDir, 'update-ref', 'refs/heads/main', head);
  return workDir;
}

function realGitState(workDir) {
  return {
    head: git(workDir, 'rev-parse', 'HEAD'),
    branches: git(workDir, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'),
    index: readFileSync(join(workDir, '.git', 'index')),
  };
}

function checkpointRefs(workDir) {
  return git(workDir, 'for-each-ref', '--format=%(refname)', 'refs/agent-checkpoints')
    .split('\n')
    .filter(Boolean);
}

function scriptedAdapter(script) {
  let turn = 0;
  return {
    name: 'git-cp-rt',
    async runTurn() {
      const step = script[turn++] ?? {
        stopReason: 'end',
        assistantParts: [{ type: 'text', text: 'done' }],
      };
      return step;
    },
    async summarizeMessages() {
      return 'summary';
    },
    async completeText() {
      return '{"intents":[]}';
    },
  };
}

function toolTurn(toolCallId, name, input) {
  return {
    stopReason: 'tool_use',
    assistantParts: [{ type: 'tool_call', toolCallId, name, input }],
  };
}

function endTurn(text = 'done') {
  return { stopReason: 'end', assistantParts: [{ type: 'text', text }] };
}

async function bindGitWorkspace(runtime, workDir, sessionId) {
  const workspace = await runtime.workspaceManager.createForTask(sessionId, 'git-cp-rt', {
    mode: 'directory-copy',
    rootPath: workDir,
  });
  runtime.store.createWorkspace(workspace);
  runtime.store.updateSession(sessionId, { workspaceId: workspace.id });
}

async function startRuntime(t, workDir, script) {
  const stateDir = createTempDir(t, 'git-cp-rt-');
  const runtime = new RawAgentRuntime({
    repoRoot: workDir,
    stateDir,
    modelAdapter: scriptedAdapter(script),
  });
  t.after(() => runtime.destroy());
  runtime.store.setDaemonControl('tool_exposure_settings', { mode: 'full', pinnedGroups: {} });
  const session = runtime.createChatSession({ title: 'git-cp-rt', message: 'edit the workspace file' });
  runtime.mergeSessionMetadata(session.id, { permissionMode: 'bypass' });
  await bindGitWorkspace(runtime, workDir, session.id);
  return { runtime, session };
}

async function waitForCheckpointCount(workDir, sessionId, expected, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  let list = await listGitCheckpoints(workDir, sessionId);
  while (list.length !== expected && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 40));
    list = await listGitCheckpoints(workDir, sessionId);
  }
  return list;
}

async function settleCheckpoints(workDir, sessionId, timeoutMs = 400) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const list = await listGitCheckpoints(workDir, sessionId);
    if (list.length > 0) return list;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return listGitCheckpoints(workDir, sessionId);
}

test('default-off runtime turns create no hidden Git checkpoint refs [AC:tool-step-git-checkpoints#AC-1]', async (t) => {
  const workDir = seedRepo(t);
  const before = realGitState(workDir);
  const { runtime, session } = await startRuntime(t, workDir, [
    toolTurn('write-1', 'write_file', { path: 'app.txt', content: 'runtime edit\n' }),
    endTurn('wrote file'),
  ]);

  await runtime.runSession(session.id);
  const checkpoints = await settleCheckpoints(workDir, session.id);
  assert.equal(checkpoints.length, 0);
  assert.deepEqual(checkpointRefs(workDir), []);
  assert.equal(readFileSync(join(workDir, 'app.txt'), 'utf8'), 'runtime edit\n');
  assert.deepEqual(realGitState(workDir), before);
});

test('enabled runtime snapshots mutating tool steps and skips unchanged read-only turns [AC:tool-step-git-checkpoints#AC-2]', async (t) => {
  const workDir = seedRepo(t);
  const before = realGitState(workDir);
  const { runtime, session } = await startRuntime(t, workDir, [
    toolTurn('write-1', 'write_file', { path: 'app.txt', content: 'checkpointed edit\n' }),
    endTurn('wrote file'),
    toolTurn('read-1', 'read_file', { path: 'app.txt' }),
    endTurn('read file'),
  ]);
  writeGitCheckpointSettings(runtime.store, { enabled: true });

  await runtime.runSession(session.id);
  const first = await waitForCheckpointCount(workDir, session.id, 1);
  assert.equal(first.length, 1);
  const [checkpoint] = first;
  assert.match(checkpoint.ref, /^refs\/agent-checkpoints\/.+\/\d{6}$/);
  assert.equal(checkpoint.reason, 'tools_done');
  assert.ok(checkpoint.toolNames.includes('write_file'));
  assert.equal(git(workDir, 'rev-parse', checkpoint.ref), checkpoint.commitSha);
  assert.equal(git(workDir, 'show', `${checkpoint.ref}:app.txt`), 'checkpointed edit');
  assert.equal(git(workDir, 'rev-parse', 'HEAD'), before.head);
  assert.deepEqual(git(workDir, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'), before.branches);
  assert.deepEqual(readFileSync(join(workDir, '.git', 'index')), before.index);
  assert.equal(readFileSync(join(workDir, 'app.txt'), 'utf8'), 'checkpointed edit\n');

  runtime.sendUserMessage(session.id, 'read the file without changing it');
  await runtime.runSession(session.id);
  const afterRead = await waitForCheckpointCount(workDir, session.id, 1);
  assert.deepEqual(afterRead, first);
  assert.deepEqual(checkpointRefs(workDir), [checkpoint.ref]);
  assert.equal(git(workDir, 'rev-parse', 'HEAD'), before.head);
  assert.deepEqual(readFileSync(join(workDir, '.git', 'index')), before.index);
});
