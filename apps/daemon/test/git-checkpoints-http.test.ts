import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { devNull } from 'node:os';
import { join } from 'node:path';
import { captureGitCheckpoint, DEFAULT_GIT_CHECKPOINT_SETTINGS, RawAgentRuntime } from '@ppeng/agent-core';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { buildRoutePolicy } from '../dist/access/policy.js';
import { enforceRouteAccess } from '../dist/access/enforce.js';
import { gitCheckpointRoutes } from '../dist/routes/git-checkpoints.js';
import { Router } from '../dist/routing.js';

const GIT_CONTEXT_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX'];
const SESSION_ROUTES = [
  'GET /api/sessions/:id/git-checkpoints',
  'GET /api/sessions/:id/git-checkpoints/:seq/diff',
  'POST /api/sessions/:id/git-checkpoints/:seq/rewind',
  'DELETE /api/sessions/:id/git-checkpoints'
];

interface JsonBody {
  error?: string;
  settings?: typeof DEFAULT_GIT_CHECKPOINT_SETTINGS;
  defaults?: typeof DEFAULT_GIT_CHECKPOINT_SETTINGS;
  sessionId?: string;
  workDir?: string;
  checkpoints?: Array<{ seq: number; reason: string }>;
  diff?: { vs: string; patch: string; stat: string };
  result?: {
    rewoundToSeq: number;
    safetyCheckpoint: { seq: number; reason: string } | null;
  };
  deletedCount?: number;
}

function modelAdapter() {
  return {
    name: 'git-checkpoints-http',
    async runTurn() {
      return { stopReason: 'end' as const, assistantParts: [] };
    },
    async summarizeMessages() {
      return '';
    }
  };
}

function listen(runtime: RawAgentRuntime): Server {
  const router = new Router({
    policy: buildRoutePolicy({ runtime, owners: runtime.store.resourceOwners() }),
    readBody: async (request) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString();
      return text ? JSON.parse(text) : {};
    }
  }).addAll(gitCheckpointRoutes(runtime));
  return createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    void router.dispatch(request, response, url).then((found) => {
      if (!found) {
        response.statusCode = 404;
        response.end();
      }
    }).catch((error: unknown) => {
      const status = error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number'
        ? error.statusCode
        : 500;
      const message = error instanceof Error ? error.message : String(error);
      response.statusCode = status;
      response.setHeader('content-type', 'application/json; charset=utf-8');
      response.end(JSON.stringify({ error: message }));
    });
  });
}

async function baseUrl(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function requestInit(method: string, body: unknown): RequestInit {
  if (body === undefined) return { method };
  return {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  };
}

async function call(url: string, method = 'GET', body?: unknown): Promise<{ status: number; data: JsonBody }> {
  const response = await fetch(url, requestInit(method, body));
  const text = await response.text();
  const data = text ? JSON.parse(text) as JsonBody : {};
  return { status: response.status, data };
}

function openRuntime(repoRoot: string, stateDir: string): RawAgentRuntime {
  return new RawAgentRuntime({ repoRoot, stateDir, modelAdapter: modelAdapter() });
}

function gitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of GIT_CONTEXT_VARS) delete env[key];
  env.GIT_CONFIG_GLOBAL = devNull;
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_OPTIONAL_LOCKS = '0';
  return env;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv() }).trimEnd();
}

function seedRepo(workDir: string): void {
  mkdirSync(workDir, { recursive: true });
  git(workDir, ['init', '-q', '-b', 'main', '--template=']);
  writeFileSync(join(workDir, 'app.txt'), 'base app\n');
  git(workDir, ['update-index', '--add', '--', 'app.txt']);
  const tree = git(workDir, ['write-tree']);
  const head = git(workDir, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@local', 'commit-tree', tree, '-m', 'Initial fixture']);
  git(workDir, ['update-ref', 'refs/heads/main', head]);
}

function statusCode(error: unknown): number | undefined {
  if (error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number') return error.statusCode;
  return undefined;
}

test('git checkpoint settings round-trip and RBAC [AC:tool-step-git-checkpoints#AC-4]', async (t) => {
  const dir = createTempDir(t, 'git-cp-http-');
  const runtime = openRuntime(dir, join(dir, 'state'));
  const server = listen(runtime);
  try {
    const root = await baseUrl(server);
    const initial = await call(`${root}/api/git-checkpoints/settings`);
    assert.equal(initial.status, 200);
    assert.deepEqual(initial.data.settings, DEFAULT_GIT_CHECKPOINT_SETTINGS);
    assert.deepEqual(initial.data.defaults, DEFAULT_GIT_CHECKPOINT_SETTINGS);

    const saved = await call(`${root}/api/git-checkpoints/settings`, 'PATCH', {
      enabled: true,
      maxCheckpointsPerSession: 12
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.settings?.enabled, true);
    assert.equal(saved.data.settings?.maxCheckpointsPerSession, 12);
    assert.equal(saved.data.settings?.capturePreRewindSnapshot, true);

    const again = await call(`${root}/api/git-checkpoints/settings`);
    assert.deepEqual(again.data.settings, saved.data.settings);

    const invalid = await call(`${root}/api/git-checkpoints/settings`, 'PATCH', { enabled: 'false' });
    assert.equal(invalid.status, 400);
    assert.match(invalid.data.error ?? '', /enabled/);
    const unknown = await call(`${root}/api/git-checkpoints/settings`, 'PATCH', { extra: true });
    assert.equal(unknown.status, 400);
    assert.match(unknown.data.error ?? '', /Unknown setting/);
    const kept = await call(`${root}/api/git-checkpoints/settings`);
    assert.deepEqual(kept.data.settings, saved.data.settings);

    const policy = buildRoutePolicy({ runtime, owners: runtime.store.resourceOwners() });
    assert.equal(policy.get('GET /api/git-checkpoints/settings')?.kind, 'authenticated');
    assert.equal(policy.get('PATCH /api/git-checkpoints/settings')?.kind, 'admin');
    const member = { isolate: true, admin: false, user: { id: 'user_b' } };
    const patchAccess = policy.get('PATCH /api/git-checkpoints/settings');
    assert.ok(patchAccess);
    await assert.rejects(
      () => enforceRouteAccess(patchAccess, { auth: member } as never),
      (error: unknown) => statusCode(error) === 403
    );

    const session = runtime.store.createSession({
      title: 'owned',
      mode: 'chat',
      agentId: 'general',
      metadata: { userId: 'user_a' }
    });
    const ownerCtx = { auth: member, requireParam: () => session.id };
    const allowedCtx = { auth: { isolate: true, admin: false, user: { id: 'user_a' } }, requireParam: () => session.id };
    for (const key of SESSION_ROUTES) {
      const access = policy.get(key);
      assert.equal(access?.kind, 'owner', key);
      assert.equal(access?.resource, 'session', key);
      assert.ok(access);
      await assert.rejects(
        () => enforceRouteAccess(access, ownerCtx as never),
        (error: unknown) => statusCode(error) === 404
      );
      await enforceRouteAccess(access, allowedCtx as never);
    }

    const appSource = readFileSync(new URL('../src/app.ts', import.meta.url), 'utf8');
    assert.match(appSource, /gitCheckpointRoutes\(runtime\)/);
  } finally {
    await close(server);
    await runtime.destroy();
  }
});

test('session git checkpoints list, diff, rewind, and clear [AC:tool-step-git-checkpoints#AC-3]', async (t) => {
  const dir = createTempDir(t, 'git-cp-http-');
  const workDir = join(dir, 'repo');
  const runtime = openRuntime(dir, join(dir, 'state'));
  seedRepo(workDir);
  runtime.store.createWorkspace({
    id: 'ws-git-cp',
    taskId: 'task-git-cp',
    name: 'git-cp',
    mode: 'directory-copy',
    sourcePath: workDir,
    rootPath: workDir,
    status: 'active',
    createdAt: new Date().toISOString()
  });
  const session = runtime.store.createSession({
    title: 'checkpoints',
    mode: 'chat',
    agentId: 'general',
    workspaceId: 'ws-git-cp'
  });
  writeFileSync(join(workDir, 'app.txt'), 'checkpoint one\n');
  const captured = await captureGitCheckpoint({ workDir, sessionId: session.id, summary: 'checkpoint one' });
  assert.equal(captured.captured, true);
  writeFileSync(join(workDir, 'app.txt'), 'working two\n');
  writeFileSync(join(workDir, 'extra.txt'), 'added later\n');
  const headBefore = git(workDir, ['rev-parse', 'HEAD']);
  const server = listen(runtime);
  try {
    const root = await baseUrl(server);
    const bare = runtime.store.createSession({ title: 'bare', mode: 'chat', agentId: 'general' });
    const bareList = await call(`${root}/api/sessions/${bare.id}/git-checkpoints`);
    assert.equal(bareList.status, 200);
    assert.equal(bareList.data.workDir, dir);
    assert.deepEqual(bareList.data.checkpoints, []);

    const missing = await call(`${root}/api/sessions/missing-session/git-checkpoints`);
    assert.equal(missing.status, 404);

    const listed = await call(`${root}/api/sessions/${session.id}/git-checkpoints`);
    assert.equal(listed.status, 200);
    assert.equal(listed.data.workDir, workDir);
    assert.equal(listed.data.checkpoints?.length, 1);
    assert.equal(listed.data.checkpoints?.[0]?.seq, 1);

    const parent = await call(`${root}/api/sessions/${session.id}/git-checkpoints/1/diff?vs=parent`);
    assert.equal(parent.status, 200);
    assert.equal(parent.data.diff?.vs, 'parent');
    assert.match(parent.data.diff?.patch ?? '', /\+checkpoint one/);
    const working = await call(`${root}/api/sessions/${session.id}/git-checkpoints/1/diff?vs=working&maxBytes=10`);
    assert.equal(working.status, 200);
    assert.equal(working.data.diff?.vs, 'working');
    assert.match(working.data.diff?.patch ?? '', /working two|added later/);
    const badVs = await call(`${root}/api/sessions/${session.id}/git-checkpoints/1/diff?vs=index`);
    assert.equal(badVs.status, 400);
    const badSeq = await call(`${root}/api/sessions/${session.id}/git-checkpoints/0/diff`);
    assert.equal(badSeq.status, 400);
    const absent = await call(`${root}/api/sessions/${session.id}/git-checkpoints/99/diff?vs=parent`);
    assert.equal(absent.status, 404);

    const rewound = await call(`${root}/api/sessions/${session.id}/git-checkpoints/1/rewind`, 'POST');
    assert.equal(rewound.status, 200);
    assert.equal(rewound.data.result?.rewoundToSeq, 1);
    assert.equal(rewound.data.result?.safetyCheckpoint?.reason, 'pre_rewind');
    assert.equal(readFileSync(join(workDir, 'app.txt'), 'utf8'), 'checkpoint one\n');
    assert.equal(git(workDir, ['rev-parse', 'HEAD']), headBefore);
    const after = await call(`${root}/api/sessions/${session.id}/git-checkpoints`);
    assert.equal(after.data.checkpoints?.some((row) => row.reason === 'pre_rewind'), true);

    const cleared = await call(`${root}/api/sessions/${session.id}/git-checkpoints`, 'DELETE');
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.deletedCount, 2);
    const empty = await call(`${root}/api/sessions/${session.id}/git-checkpoints`);
    assert.deepEqual(empty.data.checkpoints, []);
  } finally {
    await close(server);
    await runtime.destroy();
  }
});
