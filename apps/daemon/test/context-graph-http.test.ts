import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_CONTEXT_GRAPH_SETTINGS,
  PARENT_CONTEXT_GRAPH_ID_KEY,
  RawAgentRuntime,
  markSessionContextGraphSynced,
  sessionContextGraphId,
  type ContextGraphConnectionInfo,
  type ContextGraphHealthStatus,
  type ContextGraphPreview,
  type ContextGraphSettings
} from '@ppeng/agent-core';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { buildRoutePolicy } from '../dist/access/policy.js';
import { enforceRouteAccess } from '../dist/access/enforce.js';
import { contextGraphRoutes } from '../dist/routes/context-graph.js';
import { Router } from '../dist/routing.js';

const SECRET_TOKEN = 'cg_test_secret_token_never_leak_987654';
const pendingByServer = new WeakMap<Server, Set<Promise<void>>>();

interface SettingsResponseBody {
  error?: string;
  settings?: ContextGraphSettings;
  defaults?: ContextGraphSettings;
  connection?: ContextGraphConnectionInfo;
  effective?: { connection?: ContextGraphConnectionInfo };
}

type SessionGraphResponseBody = Partial<ContextGraphPreview> & {
  error?: string;
  sessionId?: string;
  synced?: boolean;
};

type HealthResponseBody = Partial<ContextGraphHealthStatus> & {
  error?: string;
};

function modelAdapter() {
  return {
    name: 'context-graph-http',
    async runTurn() {
      return { stopReason: 'end' as const, assistantParts: [] };
    },
    async summarizeMessages() {
      return '';
    }
  };
}

function listenDaemon(runtime: RawAgentRuntime, env: NodeJS.ProcessEnv): Server {
  const router = new Router({
    policy: buildRoutePolicy({ runtime, owners: runtime.store.resourceOwners() }),
    readBody: async (request) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString();
      return text ? JSON.parse(text) : {};
    }
  }).addAll(contextGraphRoutes(runtime, env));
  const pending = new Set<Promise<void>>();
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const task = (async () => {
      try {
        const found = await router.dispatch(request, response, url);
        if (!found) {
          response.statusCode = 404;
          response.end();
        }
      } catch (error: unknown) {
        const status = error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number'
          ? error.statusCode
          : 500;
        const message = error instanceof Error ? error.message : String(error);
        if (!response.headersSent) {
          response.statusCode = status;
          response.setHeader('content-type', 'application/json; charset=utf-8');
        }
        if (!response.writableEnded) response.end(JSON.stringify({ error: message }));
      }
    })();
    pending.add(task);
    void task.finally(() => pending.delete(task));
  });
  pendingByServer.set(server, pending);
  return server;
}

async function startServer(server: Server): Promise<{ url: string; host: string }> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const host = `127.0.0.1:${address.port}`;
  return { url: `http://${host}`, host };
}

async function closeServer(server: Server): Promise<void> {
  const pending = pendingByServer.get(server);
  if (pending && pending.size > 0) await Promise.allSettled([...pending]);
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function readText(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function writeJson(response: ServerResponse, status: number, body: unknown): void {
  response.statusCode = status;
  response.setHeader('content-type', 'application/json; charset=utf-8');
  response.end(JSON.stringify(body));
}

function requestInit(method: string, body: unknown): RequestInit {
  if (body === undefined) return { method };
  return {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  };
}

async function callJson<T>(url: string, method = 'GET', body?: unknown): Promise<{ status: number; data: T; rawText: string }> {
  const response = await fetch(url, requestInit(method, body));
  const rawText = await response.text();
  const data = (rawText ? JSON.parse(rawText) : {}) as T;
  return { status: response.status, data, rawText };
}

function openRuntime(repoRoot: string, stateDir: string): RawAgentRuntime {
  return new RawAgentRuntime({ repoRoot, stateDir, modelAdapter: modelAdapter() });
}

function statusCode(error: unknown): number | undefined {
  if (error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number') return error.statusCode;
  return undefined;
}

test('context graph settings GET/PATCH round-trip, validation, and zero token leak [AC:bot-context-graph#AC-7]', async (t) => {
  const dir = createTempDir(t, 'cg-settings-http-');
  const runtime = openRuntime(dir, join(dir, 'state'));
  const configuredEnv: NodeJS.ProcessEnv = {
    CONTEXT_GRAPH_URL: 'http://127.0.0.1:43210/nested/path',
    CONTEXT_GRAPH_TOKEN: SECRET_TOKEN
  };
  const server = listenDaemon(runtime, configuredEnv);
  const unconfiguredServer = listenDaemon(runtime, {});
  try {
    const { url: root } = await startServer(server);
    const { url: unconfiguredRoot } = await startServer(unconfiguredServer);

    const initial = await callJson<SettingsResponseBody>(`${root}/api/context-graph/settings`);
    assert.equal(initial.status, 200);
    assert.deepEqual(initial.data.settings, DEFAULT_CONTEXT_GRAPH_SETTINGS);
    assert.deepEqual(initial.data.defaults, DEFAULT_CONTEXT_GRAPH_SETTINGS);
    assert.deepEqual(initial.data.connection, { configured: true, endpointHost: '127.0.0.1:43210' });
    assert.deepEqual(initial.data.effective, { connection: { configured: true, endpointHost: '127.0.0.1:43210' } });
    assert.equal(initial.rawText.includes(SECRET_TOKEN), false);
    assert.equal(initial.rawText.includes('/nested/path'), false);

    const unconfigured = await callJson<SettingsResponseBody>(`${unconfiguredRoot}/api/context-graph/settings`);
    assert.equal(unconfigured.status, 200);
    assert.deepEqual(unconfigured.data.connection, { configured: false, endpointHost: null });
    assert.deepEqual(unconfigured.data.effective, { connection: { configured: false, endpointHost: null } });

    const saved = await callJson<SettingsResponseBody>(`${root}/api/context-graph/settings`, 'PATCH', {
      enabled: false,
      botRoomSync: false,
      turnRecallMaxChars: 900,
      timeoutMs: 2500
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.settings?.enabled, false);
    assert.equal(saved.data.settings?.botRoomSync, false);
    assert.equal(saved.data.settings?.botPruneIngest, true);
    assert.equal(saved.data.settings?.botTurnRecall, true);
    assert.equal(saved.data.settings?.botForkSync, true);
    assert.equal(saved.data.settings?.turnRecallMaxChars, 900);
    assert.equal(saved.data.settings?.timeoutMs, 2500);
    assert.deepEqual(saved.data.effective, { connection: { configured: true, endpointHost: '127.0.0.1:43210' } });
    assert.equal(saved.rawText.includes(SECRET_TOKEN), false);

    const clamped = await callJson<SettingsResponseBody>(`${root}/api/context-graph/settings`, 'PATCH', {
      turnRecallMaxChars: 99_999,
      timeoutMs: 50
    });
    assert.equal(clamped.status, 200);
    assert.equal(clamped.data.settings?.turnRecallMaxChars, 1600);
    assert.equal(clamped.data.settings?.timeoutMs, 200);

    const nullBody = await callJson<SettingsResponseBody>(`${root}/api/context-graph/settings`, 'PATCH', null);
    assert.equal(nullBody.status, 200);
    assert.deepEqual(nullBody.data.settings, clamped.data.settings);

    for (const badBody of [['not-an-object'], 'bad-string', 42, true]) {
      const rejected = await callJson<SettingsResponseBody>(`${root}/api/context-graph/settings`, 'PATCH', badBody);
      assert.equal(rejected.status, 400);
      assert.match(rejected.data.error ?? '', /Invalid context graph settings/);
      assert.equal(rejected.rawText.includes(SECRET_TOKEN), false);
    }

    const reloaded = await callJson<SettingsResponseBody>(`${root}/api/context-graph/settings`);
    assert.deepEqual(reloaded.data.settings, clamped.data.settings);

    const appSource = readFileSync(new URL('../src/app.ts', import.meta.url), 'utf8');
    assert.match(appSource, /contextGraphRoutes\(runtime,\s*env\)/);
  } finally {
    await closeServer(server);
    await closeServer(unconfiguredServer);
    await runtime.destroy();
  }
});

test('context graph health endpoint handles reachable, leaking, failing, unreachable, and unconfigured states [AC:bot-context-graph#AC-7]', async (t) => {
  const dir = createTempDir(t, 'cg-health-http-');
  const runtime = openRuntime(dir, join(dir, 'state'));

  let mode: 'ok' | 'token_echo' | 'http_503' = 'ok';
  let seenAuthHeader: string | undefined;
  const mockCg = createServer((req, res) => {
    seenAuthHeader = req.headers.authorization;
    if (req.url === '/health') {
      if (mode === 'ok') {
        writeJson(res, 200, { ok: true, service: 'context-graph', version: '0.2.4' });
        return;
      }
      if (mode === 'token_echo') {
        writeJson(res, 200, { ok: true, service: `svc-${SECRET_TOKEN}`, version: SECRET_TOKEN });
        return;
      }
      writeJson(res, 503, { ok: false, error: `upstream fail ${SECRET_TOKEN}` });
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  const { url: cgUrl, host: cgHost } = await startServer(mockCg);
  const env: NodeJS.ProcessEnv = {
    CONTEXT_GRAPH_URL: cgUrl,
    CONTEXT_GRAPH_TOKEN: SECRET_TOKEN
  };
  const daemon = listenDaemon(runtime, env);
  const unconfiguredDaemon = listenDaemon(runtime, {});

  try {
    const { url: root } = await startServer(daemon);
    const { url: unconfiguredRoot } = await startServer(unconfiguredDaemon);

    const healthy = await callJson<HealthResponseBody>(`${root}/api/context-graph/health`);
    assert.equal(healthy.status, 200);
    assert.equal(seenAuthHeader, `Bearer ${SECRET_TOKEN}`);
    assert.equal(healthy.data.configured, true);
    assert.equal(healthy.data.reachable, true);
    assert.equal(healthy.data.endpointHost, cgHost);
    assert.equal(healthy.data.service, 'context-graph');
    assert.equal(healthy.data.version, '0.2.4');
    assert.equal(typeof healthy.data.latencyMs, 'number');
    assert.equal(healthy.rawText.includes(SECRET_TOKEN), false);

    mode = 'token_echo';
    const sanitized = await callJson<HealthResponseBody>(`${root}/api/context-graph/health`);
    assert.equal(sanitized.status, 200);
    assert.equal(sanitized.data.reachable, true);
    assert.equal(sanitized.data.service, null);
    assert.equal(sanitized.data.version, null);
    assert.equal(sanitized.rawText.includes(SECRET_TOKEN), false);

    mode = 'http_503';
    const failing = await callJson<HealthResponseBody>(`${root}/api/context-graph/health`);
    assert.equal(failing.status, 200);
    assert.equal(failing.data.configured, true);
    assert.equal(failing.data.reachable, false);
    assert.equal(failing.data.error, 'http_503');
    assert.equal(failing.rawText.includes(SECRET_TOKEN), false);

    // Keep-alive sockets to a closed mock can stall until the upstream timeout.
    // Clamp to the legal floor so fail-open still settles quickly on slow CI.
    const clampedTimeout = await callJson<SettingsResponseBody>(`${root}/api/context-graph/settings`, 'PATCH', {
      timeoutMs: 200
    });
    assert.equal(clampedTimeout.status, 200);
    assert.equal(clampedTimeout.data.settings?.timeoutMs, 200);

    await closeServer(mockCg);
    const unreachable = await callJson<HealthResponseBody>(`${root}/api/context-graph/health`);
    assert.equal(unreachable.status, 200);
    assert.equal(unreachable.data.configured, true);
    assert.equal(unreachable.data.reachable, false);
    assert.equal(unreachable.data.endpointHost, cgHost);
    assert.ok(typeof unreachable.data.error === 'string' && unreachable.data.error.length > 0);
    assert.equal(unreachable.rawText.includes(SECRET_TOKEN), false);

    const unconfigured = await callJson<HealthResponseBody>(`${unconfiguredRoot}/api/context-graph/health`);
    assert.equal(unconfigured.status, 200);
    assert.deepEqual(unconfigured.data, {
      configured: false,
      reachable: false,
      endpointHost: null,
      service: null,
      version: null,
      latencyMs: null
    });
  } finally {
    await closeServer(daemon);
    await closeServer(unconfiguredDaemon);
    if (mockCg.listening) await closeServer(mockCg);
    await runtime.destroy();
  }
});

test('session context graph preview returns counts, mermaid, compiledPreview, query clamping, and 404 for unknown session [AC:bot-context-graph#AC-7]', async (t) => {
  const dir = createTempDir(t, 'cg-preview-http-');
  const runtime = openRuntime(dir, join(dir, 'state'));

  const syncedSession = runtime.store.createSession({
    title: 'synced-bot',
    mode: 'chat',
    agentId: 'general'
  });
  markSessionContextGraphSynced(runtime.store, syncedSession.id);
  const syncedGraphId = sessionContextGraphId(syncedSession.id);

  const forkChild = runtime.store.createSession({
    title: 'fork-child',
    mode: 'chat',
    agentId: 'general',
    metadata: { [PARENT_CONTEXT_GRAPH_ID_KEY]: syncedGraphId }
  });
  const coldSession = runtime.store.createSession({
    title: 'cold-session',
    mode: 'chat',
    agentId: 'general'
  });

  const seenPaths: string[] = [];
  const seenCompileMaxChars: Array<number | undefined> = [];
  const mockCg = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    seenPaths.push(`${req.method} ${url.pathname}`);
    const graphPrefix = `/v1/graphs/${encodeURIComponent(syncedGraphId)}`;

    if (req.method === 'GET' && url.pathname === graphPrefix) {
      writeJson(res, 200, {
        ok: true,
        nodes: [{ id: 'n1' }, { id: 'n2' }, { id: 'n3' }],
        edges: [{ from: 'n1', to: 'n2' }, { from: 'n2', to: 'n3' }]
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === `${graphPrefix}/mermaid`) {
      res.statusCode = 200;
      res.setHeader('content-type', 'text/plain; charset=utf-8');
      res.end(`graph TD\n  A[Plan] --> B[Verify]\n  %% ${SECRET_TOKEN}`);
      return;
    }
    if (req.method === 'POST' && url.pathname === `${graphPrefix}/compile`) {
      const parsed = JSON.parse(await readText(req)) as { maxOutputChars?: number };
      seenCompileMaxChars.push(parsed.maxOutputChars);
      writeJson(res, 200, {
        ok: true,
        promptText: `Active files: routes/context-graph.ts (${SECRET_TOKEN})`
      });
      return;
    }
    writeJson(res, 404, { ok: false, error: 'not_found' });
  });

  const { url: cgUrl } = await startServer(mockCg);
  const daemon = listenDaemon(runtime, {
    CONTEXT_GRAPH_URL: cgUrl,
    CONTEXT_GRAPH_TOKEN: SECRET_TOKEN
  });

  try {
    const { url: root } = await startServer(daemon);

    const preview = await callJson<SessionGraphResponseBody>(`${root}/api/sessions/${syncedSession.id}/context-graph`);
    assert.equal(preview.status, 200);
    assert.equal(preview.data.sessionId, syncedSession.id);
    assert.equal(preview.data.synced, true);
    assert.equal(preview.data.configured, true);
    assert.equal(preview.data.graphId, syncedGraphId);
    assert.equal(preview.data.exists, true);
    assert.equal(preview.data.nodeCount, 3);
    assert.equal(preview.data.edgeCount, 2);
    assert.match(preview.data.mermaid ?? '', /graph TD/);
    assert.match(preview.data.mermaid ?? '', /\[REDACTED\]/);
    assert.match(preview.data.compiledPreview ?? '', /Active files: routes\/context-graph\.ts/);
    assert.match(preview.data.compiledPreview ?? '', /\[REDACTED\]/);
    assert.equal(preview.rawText.includes(SECRET_TOKEN), false);

    seenPaths.length = 0;
    const minimal = await callJson<SessionGraphResponseBody>(
      `${root}/api/sessions/${syncedSession.id}/context-graph?includeMermaid=0&includeCompiled=false`
    );
    assert.equal(minimal.status, 200);
    assert.equal(minimal.data.exists, true);
    assert.equal(minimal.data.nodeCount, 3);
    assert.equal(minimal.data.edgeCount, 2);
    assert.equal(minimal.data.mermaid, null);
    assert.equal(minimal.data.compiledPreview, null);
    assert.deepEqual(seenPaths, [`GET /v1/graphs/${encodeURIComponent(syncedGraphId)}`]);

    seenCompileMaxChars.length = 0;
    const clampedLow = await callJson<SessionGraphResponseBody>(
      `${root}/api/sessions/${syncedSession.id}/context-graph?includeMermaid=false&maxOutputChars=50`
    );
    assert.equal(clampedLow.status, 200);
    const clampedHigh = await callJson<SessionGraphResponseBody>(
      `${root}/api/sessions/${syncedSession.id}/context-graph?includeMermaid=false&maxOutputChars=5000`
    );
    assert.equal(clampedHigh.status, 200);
    assert.deepEqual(seenCompileMaxChars, [200, 2000]);

    for (const badMax of ['0', '-10', 'abc', '12.5']) {
      const bad = await callJson<SessionGraphResponseBody>(
        `${root}/api/sessions/${syncedSession.id}/context-graph?maxOutputChars=${encodeURIComponent(badMax)}`
      );
      assert.equal(bad.status, 400);
      assert.match(bad.data.error ?? '', /maxOutputChars/);
    }

    const inherited = await callJson<SessionGraphResponseBody>(`${root}/api/sessions/${forkChild.id}/context-graph?includeMermaid=0&includeCompiled=0`);
    assert.equal(inherited.status, 200);
    assert.equal(inherited.data.sessionId, forkChild.id);
    assert.equal(inherited.data.synced, false);
    assert.equal(inherited.data.graphId, syncedGraphId);
    assert.equal(inherited.data.exists, true);

    const cold = await callJson<SessionGraphResponseBody>(`${root}/api/sessions/${coldSession.id}/context-graph`);
    assert.equal(cold.status, 200);
    assert.equal(cold.data.sessionId, coldSession.id);
    assert.equal(cold.data.synced, false);
    assert.equal(cold.data.configured, true);
    assert.equal(cold.data.graphId, sessionContextGraphId(coldSession.id));
    assert.equal(cold.data.exists, false);
    assert.equal(cold.data.nodeCount, 0);
    assert.equal(cold.data.edgeCount, 0);
    assert.equal(cold.data.mermaid, null);
    assert.equal(cold.data.compiledPreview, null);

    const missing = await callJson<SessionGraphResponseBody>(`${root}/api/sessions/missing-session/context-graph`);
    assert.equal(missing.status, 404);
  } finally {
    await closeServer(daemon);
    await closeServer(mockCg);
    await runtime.destroy();
  }
});

test('context graph RBAC policy enforces authenticated, admin, and session owner rules [AC:bot-context-graph#AC-7]', async (t) => {
  const dir = createTempDir(t, 'cg-rbac-');
  const runtime = openRuntime(dir, join(dir, 'state'));
  try {
    const policy = buildRoutePolicy({ runtime, owners: runtime.store.resourceOwners() });
    const getSettings = policy.get('GET /api/context-graph/settings');
    const patchSettings = policy.get('PATCH /api/context-graph/settings');
    const getHealth = policy.get('GET /api/context-graph/health');
    const getSessionGraph = policy.get('GET /api/sessions/:id/context-graph');

    assert.equal(getSettings?.kind, 'authenticated');
    assert.equal(patchSettings?.kind, 'admin');
    assert.equal(getHealth?.kind, 'authenticated');
    assert.equal(getSessionGraph?.kind, 'owner');
    assert.equal(getSessionGraph?.resource, 'session');
    assert.ok(getSettings && patchSettings && getHealth && getSessionGraph);

    const member = { isolate: true, admin: false, user: { id: 'user_b' } };
    const owner = { isolate: true, admin: false, user: { id: 'user_a' } };
    const admin = { isolate: true, admin: true, user: { id: 'user_admin' } };
    const anon = { isolate: true, admin: false, user: undefined };

    await enforceRouteAccess(getSettings, { auth: member } as never);
    await enforceRouteAccess(getHealth, { auth: member } as never);
    await assert.rejects(
      () => enforceRouteAccess(patchSettings, { auth: member } as never),
      (error: unknown) => statusCode(error) === 403
    );
    await enforceRouteAccess(patchSettings, { auth: admin } as never);

    const session = runtime.store.createSession({
      title: 'owned-session',
      mode: 'chat',
      agentId: 'general',
      metadata: { userId: 'user_a' }
    });
    const ownerCtx = { auth: owner, requireParam: () => session.id };
    const nonOwnerCtx = { auth: member, requireParam: () => session.id };
    await enforceRouteAccess(getSessionGraph, ownerCtx as never);
    await assert.rejects(
      () => enforceRouteAccess(getSessionGraph, nonOwnerCtx as never),
      (error: unknown) => statusCode(error) === 404
    );

    for (const access of [getSettings, patchSettings, getHealth, getSessionGraph]) {
      await assert.rejects(
        () => enforceRouteAccess(access, { auth: anon, requireParam: () => session.id } as never),
        (error: unknown) => statusCode(error) === 401
      );
    }
  } finally {
    await runtime.destroy();
  }
});
