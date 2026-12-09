import test from 'node:test';
import assert from 'node:assert/strict';
import {
  describeToolCatalogStatus,
  detectLocalProxyFakeIpInterfaces,
  resolveProxyFakeIpMode,
  writeAppControlSettings,
  writeBrowserSettings,
  writeSkillProposalSettings,
  writeWebSettings,
  type ToolCatalogEntry
} from '@ppeng/agent-core';
import { attachmentRoutes } from '../dist/routes/attachments.js';
import { miscRoutes } from '../dist/routes/misc.js';

const CATALOG_NAMES = [
  'web_search',
  'web_fetch',
  'lcu_js',
  'browser_navigate',
  'browser_custom',
  'app_activate',
  'skill_propose',
  'tailscale_list_devices',
  'cron_create',
  'schedule_social_post',
  'a2ui_render',
  'bash'
] as const;

const ISOLATED_ENV = [
  'RAW_AGENT_WEB_SEARCH_URL',
  'RAW_AGENT_BROWSER_TOOLS',
  'RAW_AGENT_DISCOVERY',
  'RAW_AGENT_TAILSCALE_DISCOVERY',
  'RAW_AGENT_A2UI_ENABLED'
] as const;

const SEARCH_TEMPLATE = 'https://example.com/?q={query}';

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

type MemoryStore = ReturnType<typeof memoryStore>;

function rows(store: MemoryStore | undefined, env: NodeJS.ProcessEnv, names: readonly string[] = CATALOG_NAMES) {
  return describeToolCatalogStatus({
    tools: names.map((name) => ({ name })),
    settingsStore: store,
    env
  });
}

function pick(entries: readonly ToolCatalogEntry[], name: string): ToolCatalogEntry {
  const found = entries.find((entry) => entry.name === name);
  assert.ok(found, name);
  return found;
}

function assertAvailable(entry: ToolCatalogEntry, group: string) {
  assert.equal(entry.availability, 'available');
  assert.equal(entry.group, group);
  assert.equal(Object.hasOwn(entry, 'unavailableReason'), false);
}

function assertDisabled(entry: ToolCatalogEntry, reason: ToolCatalogEntry['unavailableReason'], group: string) {
  assert.equal(entry.availability, 'disabled');
  assert.equal(entry.unavailableReason, reason);
  assert.equal(entry.group, group);
}

function captureEnv(keys: readonly string[]) {
  return new Map(keys.map((key) => [key, process.env[key]]));
}

function clearEnv(keys: readonly string[]) {
  for (const key of keys) delete process.env[key];
}

function restoreEnv(saved: Map<string, string | undefined>) {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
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

test('describeToolCatalogStatus returns an empty list for no tools', () => {
  assert.deepEqual(describeToolCatalogStatus({ tools: [], env: {} }), []);
});

test('web_search stays unconfigured until a search URL template is saved', () => {
  const store = memoryStore();
  const before = pick(rows(store, {}, ['web_search', 'web_fetch']), 'web_search');
  assert.equal(before.availability, 'unconfigured');
  assert.equal(before.unavailableReason, 'web_search_not_configured');
  assert.equal(before.group, 'network');
  assertAvailable(pick(rows(store, {}, ['web_fetch']), 'web_fetch'), 'network');
  writeWebSettings(store, { searchUrl: SEARCH_TEMPLATE });
  assertAvailable(pick(rows(store, {}, ['web_search']), 'web_search'), 'network');
});

test('empty persisted searchUrl unconfigures web_search even when env is set', () => {
  const store = memoryStore();
  const env = { RAW_AGENT_WEB_SEARCH_URL: SEARCH_TEMPLATE };
  assertAvailable(pick(rows(store, env, ['web_search']), 'web_search'), 'network');
  writeWebSettings(store, { searchUrl: '' });
  const hidden = pick(rows(store, env, ['web_search']), 'web_search');
  assert.equal(hidden.availability, 'unconfigured');
  assert.equal(hidden.unavailableReason, 'web_search_not_configured');
});

test('global gates report disabled tools until daemon_control enables them', () => {
  const listed = rows(memoryStore(), {});
  assertAvailable(pick(listed, 'web_fetch'), 'network');
  assertAvailable(pick(listed, 'bash'), 'execution');
  assertAvailable(pick(listed, 'cron_create'), 'schedule');
  assertAvailable(pick(listed, 'schedule_social_post'), 'schedule');
  assertAvailable(pick(listed, 'browser_custom'), 'extensions');
  assertDisabled(pick(listed, 'lcu_js'), 'computer_use_disabled', 'computer');
  assertDisabled(pick(listed, 'browser_navigate'), 'browser_tools_disabled', 'browser');
  assertDisabled(pick(listed, 'app_activate'), 'app_control_disabled', 'app');
  assertDisabled(pick(listed, 'skill_propose'), 'skill_proposal_disabled', 'dynamic');
  assertDisabled(pick(listed, 'tailscale_list_devices'), 'tailscale_discovery_disabled', 'external');
  assertDisabled(pick(listed, 'a2ui_render'), 'runtime_capability_disabled', 'extensions');
});

test('daemon_control switches make gated tools available', () => {
  const store = memoryStore();
  writeWebSettings(store, { searchUrl: SEARCH_TEMPLATE });
  store.setDaemonControl('computer_use_settings', { enabled: true });
  writeAppControlSettings(store, { enabled: true });
  writeBrowserSettings(store, { enabled: true });
  store.setDaemonControl('discovery_settings', { enabled: true, tailscaleEnabled: true });
  writeSkillProposalSettings(store, { enabled: true });
  store.setDaemonControl('runtime_capabilities', { a2uiEnabled: true, domains: [] });
  const listed = rows(store, {});
  assertAvailable(pick(listed, 'web_search'), 'network');
  assertAvailable(pick(listed, 'lcu_js'), 'computer');
  assertAvailable(pick(listed, 'browser_navigate'), 'browser');
  assertAvailable(pick(listed, 'app_activate'), 'app');
  assertAvailable(pick(listed, 'skill_propose'), 'dynamic');
  assertAvailable(pick(listed, 'tailscale_list_devices'), 'external');
  assertAvailable(pick(listed, 'cron_create'), 'schedule');
  assertAvailable(pick(listed, 'a2ui_render'), 'extensions');
});

test('routine dialogToolsEnabled false disables only cron_ tools', () => {
  const store = memoryStore();
  store.setDaemonControl('routine.settings', { dialogToolsEnabled: false });
  const listed = rows(store, {});
  assertDisabled(pick(listed, 'cron_create'), 'routine_dialog_disabled', 'schedule');
  assertAvailable(pick(listed, 'schedule_social_post'), 'schedule');
});

test('browser and tailscale persisted settings win over env', () => {
  const store = memoryStore();
  const env = {
    RAW_AGENT_BROWSER_TOOLS: '1',
    RAW_AGENT_DISCOVERY: '1',
    RAW_AGENT_TAILSCALE_DISCOVERY: '1'
  };
  const open = rows(store, env);
  assertAvailable(pick(open, 'browser_navigate'), 'browser');
  assertAvailable(pick(open, 'tailscale_list_devices'), 'external');
  store.setDaemonControl('browser_settings', { enabled: false });
  store.setDaemonControl('discovery_settings', { enabled: true, tailscaleEnabled: false });
  const closed = rows(store, env);
  assertDisabled(pick(closed, 'browser_navigate'), 'browser_tools_disabled', 'browser');
  assertDisabled(pick(closed, 'tailscale_list_devices'), 'tailscale_discovery_disabled', 'external');
});

test('GET /api/tools and web settings expose availability and fake-ip mode', async () => {
  const saved = captureEnv(ISOLATED_ENV);
  clearEnv(ISOLATED_ENV);
  try {
    const store = memoryStore();
    const tools = CATALOG_NAMES.map((name) => ({ name }));
    const runtime = { store, availableTools: () => tools };
    const toolRoutes = miscRoutes(runtime as never, { pkgName: 'test', pkgVersion: '0' }) as JsonRoute[];
    const webRoutes = attachmentRoutes(runtime as never) as JsonRoute[];
    const list = await callRoute<{ tools: ToolCatalogEntry[] }>(findRoute(toolRoutes, 'GET', '/api/tools'));
    assert.deepEqual(list.tools.map((tool) => tool.name), [...CATALOG_NAMES]);
    for (const tool of list.tools) {
      assert.equal(typeof tool.name, 'string');
      assert.equal(typeof tool.group, 'string');
      assert.ok(tool.availability === 'available' || tool.availability === 'disabled' || tool.availability === 'unconfigured');
    }
    assert.equal(pick(list.tools, 'web_search').unavailableReason, 'web_search_not_configured');
    assertAvailable(pick(list.tools, 'web_fetch'), 'network');

    const before = await callRoute<WebSettingsBody>(findRoute(webRoutes, 'GET', '/api/web/settings'));
    assert.equal(before.effective.searchUrl, '');
    assert.equal(before.effective.configured, false);
    assert.equal(before.effective.source, 'default');
    assert.equal(before.effective.proxyFakeIpMode, resolveProxyFakeIpMode(store, process.env));
    assert.equal(before.effective.fakeIpInterfaceDetected, detectLocalProxyFakeIpInterfaces().size > 0);

    const patched = await callRoute<WebSettingsBody>(findRoute(webRoutes, 'PATCH', '/api/web/settings'), {
      searchUrl: SEARCH_TEMPLATE
    });
    assert.equal(patched.settings.searchUrl, SEARCH_TEMPLATE);
    assert.equal(patched.effective.searchUrl, SEARCH_TEMPLATE);
    assert.equal(patched.effective.configured, true);
    assert.equal(patched.effective.source, 'ui');
    assert.equal(patched.effective.proxyFakeIpMode, resolveProxyFakeIpMode(store, process.env));
    assert.equal(patched.effective.fakeIpInterfaceDetected, detectLocalProxyFakeIpInterfaces().size > 0);

    const after = await callRoute<{ tools: ToolCatalogEntry[] }>(findRoute(toolRoutes, 'GET', '/api/tools'));
    assertAvailable(pick(after.tools, 'web_search'), 'network');
  } finally {
    restoreEnv(saved);
  }
});

interface WebSettingsBody {
  settings: { searchUrl: string };
  effective: {
    searchUrl: string;
    configured: boolean;
    source: string;
    proxyFakeIpMode: string;
    fakeIpInterfaceDetected: boolean;
  };
}
