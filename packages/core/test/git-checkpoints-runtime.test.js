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
  // createTempDir registers rmSync on t.after (FIFO). Destroy must finish in the
  // test body before those hooks run, otherwise SQLite/workspace files disappear
  // while destroy() is still closing the store.
  try {
    runtime.store.setDaemonControl('tool_exposure_settings', { mode: 'full', pinnedGroups: {} });
    const session = runtime.createChatSession({ title: 'git-cp-rt', message: 'edit the workspace file' });
    runtime.mergeSessionMetadata(session.id, { permissionMode: 'bypass' });
    await bindGitWorkspace(runtime, workDir, session.id);
    return { runtime, session };
  } catch (error) {
    await runtime.destroy();
    throw error;
  }
}

async function waitForCheckpointCount(workDir, sessionId, expected, timeoutMs = 15_000) {
  const started = Date.now();
  const deadline = started + timeoutMs;
  let list = await listGitCheckpoints(workDir, sessionId);
  while (list.length !== expected && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 40));
    list = await listGitCheckpoints(workDir, sessionId);
  }
  if (list.length !== expected) {
    throw new Error(
      `timed out waiting for ${expected} git checkpoint(s); saw ${list.length} after ${Date.now() - started}ms`,
    );
  }
  return list;
}

async function assertNoCheckpointsSettled(workDir, sessionId, settleMs = 5_000) {
  const deadline = Date.now() + settleMs;
  while (Date.now() < deadline) {
    const list = await listGitCheckpoints(workDir, sessionId);
    assert.equal(list.length, 0, 'disabled runtime must not create git checkpoints');
    assert.deepEqual(checkpointRefs(workDir), []);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

async function assertCheckpointCountStable(workDir, sessionId, expected, settleMs = 5_000) {
  const deadline = Date.now() + settleMs;
  let list = await listGitCheckpoints(workDir, sessionId);
  while (Date.now() < deadline) {
    list = await listGitCheckpoints(workDir, sessionId);
    if (list.length !== expected) {
      throw new Error(`checkpoint count changed to ${list.length}, expected stable ${expected}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return list;
}

test('default-off runtime turns create no hidden Git checkpoint refs [AC:tool-step-git-checkpoints#AC-1]', async (t) => {
  const workDir = seedRepo(t);
  const before = realGitState(workDir);
  const { runtime, session } = await startRuntime(t, workDir, [
    toolTurn('write-1', 'write_file', { path: 'app.txt', content: 'runtime edit\n' }),
    endTurn('wrote file'),
  ]);

  try {
    await runtime.runSession(session.id);
    // runSession can return before fire-and-forget kernel hooks finish. Keep
    // watching the client-side refs so a late capture fails the test instead of
    // racing t.after cleanup.
    await assertNoCheckpointsSettled(workDir, session.id);
    assert.equal(readFileSync(join(workDir, 'app.txt'), 'utf8'), 'runtime edit\n');
    assert.deepEqual(realGitState(workDir), before);
  } finally {
    await runtime.destroy();
  }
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
  try {
    writeGitCheckpointSettings(runtime.store, { enabled: true });
    await runtime.runSession(session.id);
    // mergeKernelHookRegistries does not await child onEvent, so the checkpoint
    // ref is the client-side settlement signal — not runSession() resolving.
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
    // Count is already 1 before this turn, so waiting for length===1 is a
    // pre-true predicate. Hold a settle window and require the count to stay 1.
    const afterRead = await assertCheckpointCountStable(workDir, session.id, 1);
    assert.deepEqual(afterRead, first);
    assert.deepEqual(checkpointRefs(workDir), [checkpoint.ref]);
    assert.equal(git(workDir, 'rev-parse', 'HEAD'), before.head);
    assert.deepEqual(readFileSync(join(workDir, '.git', 'index')), before.index);
  } finally {
    await runtime.destroy();
  }
});
