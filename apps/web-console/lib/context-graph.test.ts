import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CONTEXT_GRAPH_RECALL_CHAR_CHOICES,
  CONTEXT_GRAPH_TIMEOUT_CHOICES,
  DEFAULT_CONTEXT_GRAPH_SETTINGS,
  contextGraphConnectionFromHealth,
  contextGraphConnectionOf,
  contextGraphConnectionState,
  contextGraphHealthState,
  contextGraphHealthVars,
  contextGraphRecallCharOptions,
  contextGraphTimeoutOptions,
  type ContextGraphHealthStatus,
} from './context-graph.ts';
import { zh } from './i18n/messages/zh/index.ts';
import { en } from './i18n/messages/en/index.ts';

function collectKeys(obj: unknown, prefix = ''): string[] {
  if (!obj || typeof obj !== 'object') return [prefix];
  return Object.entries(obj as Record<string, unknown>).flatMap(([k, v]) =>
    collectKeys(v, prefix ? `${prefix}.${k}` : k)
  );
}

function values(options: Array<{ value: string; label: string }>): string[] {
  return options.map((o) => o.value);
}

const HEALTH: ContextGraphHealthStatus = {
  configured: true,
  reachable: true,
  endpointHost: 'graph.local:8080',
  service: 'context-graph',
  version: '1.0.0',
  latencyMs: 42,
};

test('Lab defaults mirror the daemon context_graph_settings defaults [AC:bot-context-graph#AC-7]', () => {
  assert.deepEqual(DEFAULT_CONTEXT_GRAPH_SETTINGS, {
    enabled: true,
    botPruneIngest: true,
    botTurnRecall: true,
    botRoomSync: true,
    botForkSync: true,
    turnRecallMaxChars: 600,
    timeoutMs: 1500,
  });
});

test('recall char options list the offered values in order [AC:bot-context-graph#AC-7]', () => {
  assert.deepEqual(CONTEXT_GRAPH_RECALL_CHAR_CHOICES, [300, 600, 900, 1200, 1600]);
  assert.deepEqual(values(contextGraphRecallCharOptions(600)), ['300', '600', '900', '1200', '1600']);
  assert.deepEqual(contextGraphRecallCharOptions(300)[0], { value: '300', label: '300' });
});

test('recall char options keep a custom saved value in sorted position [AC:bot-context-graph#AC-7]', () => {
  assert.deepEqual(values(contextGraphRecallCharOptions(750)), ['300', '600', '750', '900', '1200', '1600']);
  assert.deepEqual(values(contextGraphRecallCharOptions(4000)), ['300', '600', '900', '1200', '1600', '4000']);
  assert.deepEqual(values(contextGraphRecallCharOptions(100)), ['100', '300', '600', '900', '1200', '1600']);
});

test('timeout options list the offered values and preserve a custom value [AC:bot-context-graph#AC-7]', () => {
  assert.deepEqual(CONTEXT_GRAPH_TIMEOUT_CHOICES, [500, 1000, 1500, 3000, 5000]);
  assert.deepEqual(values(contextGraphTimeoutOptions(1500)), ['500', '1000', '1500', '3000', '5000']);
  assert.deepEqual(values(contextGraphTimeoutOptions(2000)), ['500', '1000', '1500', '2000', '3000', '5000']);
  assert.deepEqual(values(contextGraphTimeoutOptions(250)), ['250', '500', '1000', '1500', '3000', '5000']);
});

test('connection state reads the token-free connection info [AC:bot-context-graph#AC-7]', () => {
  assert.equal(contextGraphConnectionOf(null), null);
  assert.equal(contextGraphConnectionOf({}), null);
  assert.equal(contextGraphConnectionState(null), 'unknown');
  assert.equal(contextGraphConnectionState({ configured: false, endpointHost: null }), 'notConfigured');
  assert.equal(contextGraphConnectionState({ configured: true, endpointHost: null }), 'configured');
  const connection = contextGraphConnectionOf({ connection: { configured: true, endpointHost: 'graph.local' } });
  assert.equal(contextGraphConnectionState(connection), 'configuredWithHost');
  assert.deepEqual(contextGraphConnectionFromHealth(HEALTH), { configured: true, endpointHost: 'graph.local:8080' });
});

test('health probe result maps to a message state and vars [AC:bot-context-graph#AC-7]', () => {
  assert.equal(contextGraphHealthState(HEALTH), 'reachable');
  assert.equal(contextGraphHealthState({ ...HEALTH, reachable: false, error: 'timeout' }), 'unreachable');
  assert.equal(contextGraphHealthState({ ...HEALTH, configured: false, reachable: false }), 'notConfigured');
  assert.deepEqual(contextGraphHealthVars(HEALTH), { latency: '42', error: '-' });
  assert.deepEqual(contextGraphHealthVars({ ...HEALTH, latencyMs: null, error: 'boom' }), { latency: '-', error: 'boom' });
});

test('contextGraph copy has identical zh/en keys for every field and state [AC:bot-context-graph#AC-7]', () => {
  const zhKeys = collectKeys(zh.settingsEntries.contextGraph).sort();
  const enKeys = collectKeys(en.settingsEntries.contextGraph).sort();
  assert.deepEqual(enKeys, zhKeys);
  for (const field of ['enabled', 'botPruneIngest', 'botTurnRecall', 'botRoomSync', 'botForkSync', 'turnRecallMaxChars', 'timeoutMs']) {
    assert.ok(zhKeys.includes(`fields.${field}.label`), field);
    assert.ok(zhKeys.includes(`fields.${field}.hint`), field);
  }
  for (const state of ['unknown', 'notConfigured', 'configured', 'configuredWithHost']) {
    assert.ok(zhKeys.includes(`connection.${state}`), state);
  }
  for (const state of ['check', 'reachable', 'unreachable', 'notConfigured']) {
    assert.ok(zhKeys.includes(`health.${state}`), state);
  }
});
