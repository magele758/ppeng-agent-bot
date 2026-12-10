import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveEffectiveConfig } from '../dist/config/effective-config.js';
import {
  WEB_SETTINGS_KEY,
  hasPersistedWebSettings,
  readWebSettings
} from '../dist/tools/web-settings.js';

function kvStore(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getDaemonControl: (key) => map.get(key),
    setDaemonControl: (key, value) => void map.set(key, value)
  };
}

function webSearchLabFromStore(store) {
  const settings = readWebSettings(store);
  return {
    persisted: hasPersistedWebSettings(store),
    template: settings.searchUrl,
    proxyFakeIpMode: settings.proxyFakeIpMode
  };
}

function webSearchItem(input) {
  const cfg = resolveEffectiveConfig(input);
  const item = cfg.items.find((entry) => entry.id === 'capability.webSearch');
  assert.ok(item, 'capability.webSearch missing');
  return { cfg, item };
}

test('effective-config: defaults proxyFakeIpMode to auto with no extra hints or warnings', () => {
  const { cfg, item } = webSearchItem({ env: {} });
  assert.equal(item.enabled, false);
  assert.equal(item.source, 'local-fallback');
  assert.equal(item.params?.proxyFakeIpMode, 'auto');
  assert.deepEqual(item.hints, []);
  assert.deepEqual(item.warnings, []);
  assert.deepEqual(cfg.warnings, []);
});

test('effective-config: reflects proxyFakeIpMode from persisted web_settings (allow and deny)', () => {
  const allowStore = kvStore({
    [WEB_SETTINGS_KEY]: {
      searchUrl: 'https://search.example/?q={query}',
      proxyFakeIpMode: 'allow'
    }
  });
  const allowed = webSearchItem({
    env: {},
    lab: { webSearch: webSearchLabFromStore(allowStore) }
  });
  assert.equal(allowed.item.enabled, true);
  assert.equal(allowed.item.source, 'lab');
  assert.equal(allowed.item.params?.proxyFakeIpMode, 'allow');
  assert.deepEqual(allowed.item.warnings, []);
  assert.equal(allowed.item.hints.length, 1);
  assert.equal(allowed.item.hints[0].code, 'proxy_fake_ip_mode');
  assert.deepEqual(allowed.item.hints[0].params, { mode: 'allow', source: 'web_settings' });

  const denyStore = kvStore({
    [WEB_SETTINGS_KEY]: {
      searchUrl: '',
      proxyFakeIpMode: 'deny'
    }
  });
  const denied = webSearchItem({
    env: {},
    lab: { webSearch: webSearchLabFromStore(denyStore) }
  });
  assert.equal(denied.item.enabled, false);
  assert.equal(denied.item.reasonCode, 'lab_cleared');
  assert.equal(denied.item.params?.proxyFakeIpMode, 'deny');
  assert.equal(denied.item.hints.length, 1);
  assert.deepEqual(denied.item.hints[0].params, { mode: 'deny', source: 'web_settings' });
});

test('effective-config: ignores unpersisted lab webSearch proxyFakeIpMode and handles legacy records', () => {
  const unpersisted = webSearchItem({
    env: {},
    lab: { webSearch: { persisted: false, template: '', proxyFakeIpMode: 'allow' } }
  });
  assert.equal(unpersisted.item.params?.proxyFakeIpMode, 'auto');
  assert.deepEqual(unpersisted.item.hints, []);

  const legacy = webSearchItem({
    env: {},
    lab: { webSearch: { persisted: true, template: 'https://lab.example/?q={query}' } }
  });
  assert.equal(legacy.item.enabled, true);
  assert.equal(legacy.item.params?.proxyFakeIpMode, 'auto');
  assert.deepEqual(legacy.item.hints, []);
});

test('effective-config: RAW_AGENT_WEB_FETCH_ALLOW_FAKE_IP overrides web_settings for allow and deny', () => {
  for (const raw of ['1', 'true', 'YES', ' allow ']) {
    const { cfg, item } = webSearchItem({
      env: { RAW_AGENT_WEB_FETCH_ALLOW_FAKE_IP: raw },
      lab: { webSearch: { persisted: true, template: '', proxyFakeIpMode: 'deny' } }
    });
    assert.equal(item.params?.proxyFakeIpMode, 'allow', raw);
    assert.deepEqual(item.hints[0]?.params, {
      mode: 'allow',
      source: 'RAW_AGENT_WEB_FETCH_ALLOW_FAKE_IP'
    });
    assert.deepEqual(cfg.warnings, []);
  }

  for (const raw of ['0', 'false', 'NO', ' deny ']) {
    const { item } = webSearchItem({
      env: { RAW_AGENT_WEB_FETCH_ALLOW_FAKE_IP: raw },
      lab: { webSearch: { persisted: true, template: '', proxyFakeIpMode: 'allow' } }
    });
    assert.equal(item.params?.proxyFakeIpMode, 'deny', raw);
    assert.deepEqual(item.hints[0]?.params, {
      mode: 'deny',
      source: 'RAW_AGENT_WEB_FETCH_ALLOW_FAKE_IP'
    });
  }
});

test('effective-config: unrecognized RAW_AGENT_WEB_FETCH_ALLOW_FAKE_IP falls back to web_settings', () => {
  const { item } = webSearchItem({
    env: { RAW_AGENT_WEB_FETCH_ALLOW_FAKE_IP: 'auto' },
    lab: { webSearch: { persisted: true, template: '', proxyFakeIpMode: 'allow' } }
  });
  assert.equal(item.params?.proxyFakeIpMode, 'allow');
  assert.deepEqual(item.hints[0]?.params, { mode: 'allow', source: 'web_settings' });
});

test('effective-config: preserves web_search_missing_query warnings alongside proxyFakeIpMode', () => {
  const fromEnv = webSearchItem({
    env: {
      RAW_AGENT_WEB_SEARCH_URL: 'https://search.example/no-placeholder',
      RAW_AGENT_WEB_FETCH_ALLOW_FAKE_IP: '1'
    }
  });
  assert.equal(fromEnv.item.enabled, true);
  assert.equal(fromEnv.item.source, 'auto-detected');
  assert.equal(fromEnv.item.params?.proxyFakeIpMode, 'allow');
  assert.deepEqual(
    fromEnv.item.warnings.map((w) => w.code),
    ['web_search_missing_query']
  );
  assert.deepEqual(
    fromEnv.item.hints.map((h) => h.code),
    ['proxy_fake_ip_mode']
  );
  assert.deepEqual(
    fromEnv.cfg.warnings.map((w) => `${w.itemId}:${w.code}`),
    ['capability.webSearch:web_search_missing_query']
  );

  const fromLab = webSearchItem({
    env: {},
    lab: {
      webSearch: {
        persisted: true,
        template: 'https://lab.example/no-placeholder',
        proxyFakeIpMode: 'deny'
      }
    }
  });
  assert.equal(fromLab.item.params?.proxyFakeIpMode, 'deny');
  assert.deepEqual(
    fromLab.item.warnings.map((w) => w.code),
    ['web_search_missing_query']
  );
  assert.deepEqual(
    fromLab.item.hints.map((h) => h.code),
    ['proxy_fake_ip_mode']
  );
});
