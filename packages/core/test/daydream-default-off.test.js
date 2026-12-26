import test from 'node:test';
import assert from 'node:assert/strict';
import { readDaydreamSettings } from '../dist/daydream/settings.js';
import {
  defaultMemorySettings,
  readMemorySettings,
  writeMemorySettings
} from '../dist/memory/memory-settings.js';
import { shouldStartDaydream } from '../dist/runtime/scheduler-host.js';
import { SqliteStateStore } from '../dist/storage.js';

function stateStore(t) {
  const store = new SqliteStateStore(':memory:');
  t.after(() => store.db.close());
  return store;
}

function seedBot(store) {
  const session = store.createSession({ title: 'Daydream', agentId: 'bot', mode: 'chat' });
  const createdAt = '2026-12-10T00:00:00Z';
  store.createBot({
    id: 'bot',
    name: 'Bot',
    title: 'Bot',
    description: '',
    agentId: 'bot',
    canonicalSessionId: session.id,
    hidden: false,
    faceShape: null,
    faceColor: null,
    faceStyle: null,
    faceExpression: null,
    avatar: null,
    createdAt,
    updatedAt: createdAt
  });
  store.setDaemonControl('daydream.instanceTimezone', 'UTC');
}

const AFTER_WINDOW = Date.parse('2026-12-11T03:00:00Z');

test('unset settings default dreamer and daydream off', (t) => {
  assert.equal(defaultMemorySettings().dreamerEnabled, false);
  const store = stateStore(t);
  assert.equal(readMemorySettings(store).dreamerEnabled, false);
  assert.equal(readDaydreamSettings({ settingsStore: store }, 'bot').enabled, false);
  seedBot(store);
  assert.equal(shouldStartDaydream(store, AFTER_WINDOW), false);
});

test('explicit dreamerEnabled true still enables legacy daydream', (t) => {
  const store = stateStore(t);
  seedBot(store);
  writeMemorySettings(store, { dreamerEnabled: true });
  assert.equal(readMemorySettings(store).dreamerEnabled, true);
  assert.equal(readDaydreamSettings({ settingsStore: store }, 'bot').enabled, true);
  assert.equal(shouldStartDaydream(store, AFTER_WINDOW), true);
});

test('explicit bot_daydream enabled true still starts daydream', (t) => {
  const store = stateStore(t);
  seedBot(store);
  store.setDaemonControl('bot_daydream:bot', {
    enabled: true,
    timezone: 'UTC',
    dailyAt: '03:00',
    memoryPolicy: 'auto',
    skillPolicy: 'propose',
    collaborationEnabled: true,
    effectiveFrom: '2026-12-10T00:00:00Z'
  });
  assert.equal(readDaydreamSettings({ settingsStore: store }, 'bot').enabled, true);
  assert.equal(shouldStartDaydream(store, AFTER_WINDOW), true);
});
