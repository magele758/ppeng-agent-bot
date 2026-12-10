import test from 'node:test';
import assert from 'node:assert/strict';
import { writeWebSettings } from '@ppeng/agent-core';
import { attachmentRoutes } from '../dist/routes/attachments.js';
import { buildEffectiveConfigInput, configRoutes } from '../dist/routes/config.js';

function memoryStore() {
  const values = new Map<string, unknown>();
  return {
    getDaemonControl<T>(key: string): T | undefined {
      return values.get(key) as T | undefined;
    },
    setDaemonControl(key: string, value: unknown) {
      values.set(key, value);
    }
  };
}

function runtimeFor(store: ReturnType<typeof memoryStore>) {
  return {
    store,
    stateDir: '/tmp/fake-ip-effective',
    mcpHttpConnectedCount: () => 0
  };
}

function depsFor(env: NodeJS.ProcessEnv) {
  return {
    env,
    repoRoot: '/tmp/fake-ip-effective',
    storageCtx: { fallbacks: {} },
    domainsMounted: [] as string[]
  };
}

interface JsonRoute {
  method: string;
  pattern: string;
  handler: (ctx: never) => unknown;
}

function findRoute(routes: readonly JsonRoute[], method: string, pattern: string) {
  const route = routes.find((item) => item.method === method && item.pattern === pattern);
  assert.ok(route, `${method} ${pattern}`);
  return route;
}

async function callRoute<T>(route: JsonRoute, body?: unknown): Promise<T> {
  const response = {
    statusCode: 0,
    body: undefined as T | undefined,
    setHeader() {},
    end(raw?: string) {
      response.body = raw ? JSON.parse(raw) as T : undefined;
    }
  };
  await route.handler({ response, readBody: async () => body } as never);
  assert.equal(response.statusCode, 200);
  assert.ok(response.body);
  return response.body;
}

interface EffectiveBody {
  items: Array<{
    id: string;
    params?: { proxyFakeIpMode?: string };
    hints: Array<{ code: string; params?: { mode?: string; source?: string } }>;
  }>;
}

function webSearchItem(body: EffectiveBody) {
  const item = body.items.find((entry) => entry.id === 'capability.webSearch');
  assert.ok(item);
  return item;
}

async function effectiveConfig(store: ReturnType<typeof memoryStore>, env: NodeJS.ProcessEnv) {
  const runtime = runtimeFor(store);
  const deps = depsFor(env);
  const input = buildEffectiveConfigInput(runtime as never, deps as never);
  const routes = configRoutes(runtime as never, deps as never) as JsonRoute[];
  const body = await callRoute<EffectiveBody>(findRoute(routes, 'GET', '/api/config/effective'));
  return { input, body };
}

test('GET /api/config/effective reports a persisted Fake-IP mode [AC:fake-ip-settings-wiring#AC-1]', async () => {
  const store = memoryStore();
  writeWebSettings(store, { proxyFakeIpMode: 'deny' }, {});
  const { input, body } = await effectiveConfig(store, {});
  assert.equal(input.lab?.webSearch?.persisted, true);
  assert.equal(input.lab?.webSearch?.proxyFakeIpMode, 'deny');
  const item = webSearchItem(body);
  assert.equal(item.params?.proxyFakeIpMode, 'deny');
  const hint = item.hints.find((entry) => entry.code === 'proxy_fake_ip_mode');
  assert.ok(hint);
  assert.equal(hint.params?.mode, 'deny');
  assert.equal(hint.params?.source, 'web_settings');
});

test('GET /api/config/effective stays on auto until Fake-IP is saved [AC:fake-ip-settings-wiring#AC-1]', async () => {
  const { input, body } = await effectiveConfig(memoryStore(), {});
  assert.equal(input.lab?.webSearch?.persisted, false);
  assert.equal(input.lab?.webSearch?.proxyFakeIpMode, 'auto');
  const item = webSearchItem(body);
  assert.equal(item.params?.proxyFakeIpMode, 'auto');
  assert.deepEqual(item.hints, []);
});

test('GET /api/config/effective lets the Fake-IP env override a saved mode [AC:fake-ip-settings-wiring#AC-1]', async () => {
  const store = memoryStore();
  writeWebSettings(store, { proxyFakeIpMode: 'deny' }, {});
  const { body } = await effectiveConfig(store, { RAW_AGENT_WEB_FETCH_ALLOW_FAKE_IP: 'allow' });
  const item = webSearchItem(body);
  assert.equal(item.params?.proxyFakeIpMode, 'allow');
  const hint = item.hints.find((entry) => entry.code === 'proxy_fake_ip_mode');
  assert.equal(hint?.params?.source, 'RAW_AGENT_WEB_FETCH_ALLOW_FAKE_IP');
});

interface WebBody {
  settings: { searchUrl: string; proxyFakeIpMode: string };
  effective: { searchUrl: string; configured: boolean; proxyFakeIpMode: string };
}

function captureEnv(keys: readonly string[]) {
  return new Map(keys.map((key) => [key, process.env[key]]));
}

function restoreEnv(saved: Map<string, string | undefined>) {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

test('PATCH /api/web/settings keeps an env search template when only Fake-IP changes [AC:fake-ip-settings-wiring#AC-2]', async () => {
  const keys = ['RAW_AGENT_WEB_SEARCH_URL', 'RAW_AGENT_WEB_FETCH_ALLOW_FAKE_IP'] as const;
  const saved = captureEnv(keys);
  delete process.env.RAW_AGENT_WEB_FETCH_ALLOW_FAKE_IP;
  process.env.RAW_AGENT_WEB_SEARCH_URL = 'https://example.com/?q={query}';
  try {
    const store = memoryStore();
    const routes = attachmentRoutes({ store } as never) as JsonRoute[];
    const patched = await callRoute<WebBody>(findRoute(routes, 'PATCH', '/api/web/settings'), {
      proxyFakeIpMode: 'allow'
    });
    assert.equal(patched.settings.searchUrl, 'https://example.com/?q={query}');
    assert.equal(patched.settings.proxyFakeIpMode, 'allow');
    assert.equal(patched.effective.searchUrl, 'https://example.com/?q={query}');
    assert.equal(patched.effective.configured, true);
    const after = await callRoute<WebBody>(findRoute(routes, 'GET', '/api/web/settings'));
    assert.equal(after.effective.configured, true);
    assert.equal(after.effective.searchUrl, 'https://example.com/?q={query}');
  } finally {
    restoreEnv(saved);
  }
});

test('GET /api/web/settings shows the env Fake-IP mode beside the saved one [AC:fake-ip-settings-wiring#AC-4]', async () => {
  const keys = ['RAW_AGENT_WEB_FETCH_ALLOW_FAKE_IP'] as const;
  const saved = captureEnv(keys);
  process.env.RAW_AGENT_WEB_FETCH_ALLOW_FAKE_IP = 'allow';
  try {
    const store = memoryStore();
    writeWebSettings(store, { proxyFakeIpMode: 'deny' }, {});
    const routes = attachmentRoutes({ store } as never) as JsonRoute[];
    const body = await callRoute<WebBody>(findRoute(routes, 'GET', '/api/web/settings'));
    assert.equal(body.settings.proxyFakeIpMode, 'deny');
    assert.equal(body.effective.proxyFakeIpMode, 'allow');
  } finally {
    restoreEnv(saved);
  }
});
