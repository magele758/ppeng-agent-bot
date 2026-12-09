import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertProxyFakeIpMode,
  assertSearchUrlTemplate,
  defaultWebSettings,
  hasPersistedWebSettings,
  readWebSettings,
  resolveProxyFakeIpMode,
  resolveWebSearchTemplate,
  WEB_SEARCH_NOT_CONFIGURED,
  writeWebSettings
} from '../dist/tools/web-settings.js';
import { ValidationError } from '../dist/errors.js';
import { filterToolsForSession } from '../dist/turn/resolve-turn-tools.js';
import { webSearchFromEnv } from '../dist/tools/web-fetch.js';

function memoryStore(initial = {}) {
  const kv = { ...initial };
  return {
    getDaemonControl(key) {
      return kv[key];
    },
    setDaemonControl(key, value) {
      kv[key] = value;
    }
  };
}

test('unconfigured webSearchFromEnv points at Lab, not only env', async () => {
  const r = await webSearchFromEnv({}, { query: 'test' });
  assert.equal(r.ok, false);
  assert.match(r.content, /not configured/);
  assert.match(r.content, /Lab/);
  assert.equal(r.content, WEB_SEARCH_NOT_CONFIGURED);
});

test('search URL template must be absolute http(s) with {query}', () => {
  assert.doesNotThrow(() => assertSearchUrlTemplate(''));
  assert.doesNotThrow(() => assertSearchUrlTemplate('https://html.duckduckgo.com/html/?q={query}'));
  assert.throws(() => assertSearchUrlTemplate('https://example.com/search'), ValidationError);
  assert.throws(() => assertSearchUrlTemplate('/search?q={query}'), ValidationError);
});

test('persisted empty template hides web_search even if env is set', () => {
  const store = memoryStore();
  writeWebSettings(store, { searchUrl: '' });
  assert.equal(hasPersistedWebSettings(store), true);
  assert.equal(
    resolveWebSearchTemplate(store, { RAW_AGENT_WEB_SEARCH_URL: 'https://example.com/?q={query}' }),
    undefined
  );
});

test('env fallback only when Lab never saved', () => {
  const store = memoryStore();
  assert.equal(readWebSettings(store).searchUrl, defaultWebSettings().searchUrl);
  assert.equal(
    resolveWebSearchTemplate(store, { RAW_AGENT_WEB_SEARCH_URL: 'https://example.com/?q={query}' }),
    'https://example.com/?q={query}'
  );
  writeWebSettings(store, { searchUrl: 'https://searx.example/?q={query}' });
  assert.equal(resolveWebSearchTemplate(store, { RAW_AGENT_WEB_SEARCH_URL: 'https://example.com/?q={query}' }), 'https://searx.example/?q={query}');
});

test('filterToolsForSession drops web_search when no template', () => {
  const tools = [
    { name: 'web_fetch' },
    { name: 'web_search' },
    { name: 'read_file' }
  ];
  const session = { id: 's', metadata: {} };
  const agent = { id: 'general', name: 'g' };
  const hidden = filterToolsForSession({
    env: {},
    tools,
    agent,
    session,
    settingsStore: memoryStore()
  });
  assert.deepEqual(
    hidden.tools.map((t) => t.name),
    ['web_fetch', 'read_file']
  );
  const shown = filterToolsForSession({
    env: { RAW_AGENT_WEB_SEARCH_URL: 'https://example.com/?q={query}' },
    tools,
    agent,
    session,
    settingsStore: memoryStore()
  });
  assert.ok(shown.tools.some((t) => t.name === 'web_search'));
});

test('proxyFakeIpMode defaults to auto', () => {
  const store = memoryStore();
  assert.equal(defaultWebSettings().proxyFakeIpMode, 'auto');
  assert.equal(readWebSettings(store).proxyFakeIpMode, 'auto');
  assert.equal(resolveProxyFakeIpMode(store, {}), 'auto');
  assert.equal(resolveProxyFakeIpMode(undefined, {}), 'auto');
});

test('proxyFakeIpMode persists without clobbering searchUrl', () => {
  const store = memoryStore();
  writeWebSettings(store, { searchUrl: 'https://example.com/?q={query}' });
  assert.equal(readWebSettings(store).searchUrl, 'https://example.com/?q={query}');
  assert.equal(readWebSettings(store).proxyFakeIpMode, 'auto');
  writeWebSettings(store, { proxyFakeIpMode: 'deny' });
  assert.equal(readWebSettings(store).searchUrl, 'https://example.com/?q={query}');
  assert.equal(readWebSettings(store).proxyFakeIpMode, 'deny');
  writeWebSettings(store, { searchUrl: 'https://searx.example/?q={query}' });
  assert.equal(readWebSettings(store).proxyFakeIpMode, 'deny');
  assert.equal(readWebSettings(store).searchUrl, 'https://searx.example/?q={query}');
  assert.equal(resolveProxyFakeIpMode(store, {}), 'deny');
});

test('proxyFakeIpMode rejects invalid values and keeps the saved settings', () => {
  const store = memoryStore();
  writeWebSettings(store, { searchUrl: 'https://example.com/?q={query}', proxyFakeIpMode: 'allow' });
  assert.throws(() => assertProxyFakeIpMode('yes'), ValidationError);
  assert.throws(() => writeWebSettings(store, { proxyFakeIpMode: 'yes' }), ValidationError);
  assert.throws(() => writeWebSettings(store, { proxyFakeIpMode: '' }), ValidationError);
  assert.equal(readWebSettings(store).proxyFakeIpMode, 'allow');
  assert.equal(readWebSettings(store).searchUrl, 'https://example.com/?q={query}');
});

test('RAW_AGENT_WEB_FETCH_ALLOW_FAKE_IP overrides persisted proxyFakeIpMode', () => {
  const store = memoryStore();
  writeWebSettings(store, { proxyFakeIpMode: 'deny' }, {});
  assert.equal(resolveProxyFakeIpMode(store, { RAW_AGENT_WEB_FETCH_ALLOW_FAKE_IP: 'allow' }), 'allow');
  assert.equal(resolveProxyFakeIpMode(store, { RAW_AGENT_WEB_FETCH_ALLOW_FAKE_IP: '1' }), 'allow');
  assert.equal(resolveProxyFakeIpMode(store, { RAW_AGENT_WEB_FETCH_ALLOW_FAKE_IP: 'true' }), 'allow');
  assert.equal(resolveProxyFakeIpMode(store, { RAW_AGENT_WEB_FETCH_ALLOW_FAKE_IP: 'yes' }), 'allow');
  assert.equal(resolveProxyFakeIpMode(store, { RAW_AGENT_WEB_FETCH_ALLOW_FAKE_IP: '0' }), 'deny');
  assert.equal(resolveProxyFakeIpMode(store, { RAW_AGENT_WEB_FETCH_ALLOW_FAKE_IP: 'false' }), 'deny');
  assert.equal(resolveProxyFakeIpMode(store, { RAW_AGENT_WEB_FETCH_ALLOW_FAKE_IP: 'no' }), 'deny');
  assert.equal(resolveProxyFakeIpMode(undefined, { RAW_AGENT_WEB_FETCH_ALLOW_FAKE_IP: 'allow' }), 'allow');
  assert.equal(resolveProxyFakeIpMode(store, {}), 'deny');
  assert.equal(resolveProxyFakeIpMode(store, { RAW_AGENT_WEB_FETCH_ALLOW_FAKE_IP: 'auto' }), 'deny');
});

test('fake-ip-only patch keeps an unpersisted env search template [AC:fake-ip-settings-wiring#AC-2]', () => {
  const store = memoryStore();
  const env = { RAW_AGENT_WEB_SEARCH_URL: 'https://example.com/?q={query}' };
  assert.equal(resolveWebSearchTemplate(store, env), 'https://example.com/?q={query}');
  const saved = writeWebSettings(store, { proxyFakeIpMode: 'allow' }, env);
  assert.equal(saved.searchUrl, 'https://example.com/?q={query}');
  assert.equal(saved.proxyFakeIpMode, 'allow');
  assert.equal(hasPersistedWebSettings(store), true);
  assert.equal(resolveWebSearchTemplate(store, env), 'https://example.com/?q={query}');
  assert.equal(resolveWebSearchTemplate(store, {}), 'https://example.com/?q={query}');
  assert.equal(
    resolveWebSearchTemplate(store, { RAW_AGENT_WEB_SEARCH_URL: 'https://other.example/?q={query}' }),
    'https://example.com/?q={query}'
  );
});

test('fake-ip-only patch reads RAW_AGENT_WEB_SEARCH_URL from process.env by default [AC:fake-ip-settings-wiring#AC-2]', () => {
  const store = memoryStore();
  const previous = process.env.RAW_AGENT_WEB_SEARCH_URL;
  process.env.RAW_AGENT_WEB_SEARCH_URL = 'https://example.com/?q={query}';
  try {
    const saved = writeWebSettings(store, { proxyFakeIpMode: 'deny' });
    assert.equal(saved.searchUrl, 'https://example.com/?q={query}');
    assert.equal(saved.proxyFakeIpMode, 'deny');
    assert.equal(resolveWebSearchTemplate(store, {}), 'https://example.com/?q={query}');
  } finally {
    if (previous === undefined) delete process.env.RAW_AGENT_WEB_SEARCH_URL;
    else process.env.RAW_AGENT_WEB_SEARCH_URL = previous;
  }
});

test('fake-ip-only patch does not restore env after the template was cleared [AC:fake-ip-settings-wiring#AC-2]', () => {
  const store = memoryStore();
  const env = { RAW_AGENT_WEB_SEARCH_URL: 'https://example.com/?q={query}' };
  writeWebSettings(store, { searchUrl: '' }, env);
  writeWebSettings(store, { proxyFakeIpMode: 'deny' }, env);
  assert.equal(readWebSettings(store).searchUrl, '');
  assert.equal(readWebSettings(store).proxyFakeIpMode, 'deny');
  assert.equal(resolveWebSearchTemplate(store, env), undefined);
});

test('fake-ip-only patch does not save an invalid env search template [AC:fake-ip-settings-wiring#AC-2]', () => {
  const store = memoryStore();
  const env = { RAW_AGENT_WEB_SEARCH_URL: 'https://example.com/search' };
  assert.throws(() => writeWebSettings(store, { proxyFakeIpMode: 'allow' }, env), ValidationError);
  assert.equal(hasPersistedWebSettings(store), false);
  assert.equal(resolveWebSearchTemplate(store, env), 'https://example.com/search');
});
