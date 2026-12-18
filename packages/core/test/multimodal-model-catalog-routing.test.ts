import assert from 'node:assert/strict';
import test from 'node:test';
import { listRemoteModels } from '../dist/model/list-models.js';
import {
  MODEL_PROVIDERS_KEY, publicCatalogPayload, readModelCatalog, upsertProvider, type ModelProvidersStore
} from '../dist/model/provider-catalog.js';
import { resolveModelRoute } from '../dist/model/registry-router.js';

function memoryStore(): ModelProvidersStore {
  const settings = new Map<string, unknown>();
  return {
    getDaemonControl: <T>(key: string) => settings.get(key) as T | undefined,
    setDaemonControl: (key, value) => settings.set(key, value)
  };
}

test('[AC:multimodal-chat-flow#AC-2] catalog routes native audio and video past the text default', () => {
  const store = memoryStore();
  const text = upsertProvider(store, {
    id: 'text', name: 'Text preferred', kind: 'openai-compatible', baseUrl: 'https://text.test/v1', apiKey: 'test-key',
    models: [{ id: 'text', enabled: true, inputModalities: ['text'] }]
  });
  const gemini = upsertProvider(store, {
    id: 'native', name: 'Gemini backup', kind: 'gemini-native', baseUrl: 'https://gemini.test/v1beta', apiKey: 'test-key',
    models: [{ id: 'gemini', enabled: true }]
  });
  const plain = resolveModelRoute({ store, env: {} });
  const native = resolveModelRoute({ store, env: {}, requiredModalities: ['audio', 'video'] });
  assert.deepEqual(plain.primaryRef, { providerId: text.id, modelId: 'text' });
  assert.deepEqual(native.primaryRef, { providerId: gemini.id, modelId: 'gemini' });
  assert.deepEqual(native.candidates.map(adapter => adapter.name), ['gemini-native']);
});

const SECRET_ENDPOINT = 'https://operator:user-password@scan.test/v1?key=query-secret#fragment-secret';
const SCAN_SECRETS = /operator|user-password|query-secret|fragment-secret|request-secret|upstream-secret/;

test('[AC:multimodal-chat-flow#AC-2] HTTP scan errors expose the status without reading or copying upstream text', async (t) => {
  const response = new Response('upstream-secret', { status: 401 });
  const readBody = t.mock.method(response, 'text');
  await assert.rejects(listRemoteModels({
    kind: 'gemini-native', baseUrl: SECRET_ENDPOINT, apiKey: 'request-secret',
    fetchImpl: async () => response
  }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /HTTP 401/);
    assert.doesNotMatch(error.message, SCAN_SECRETS);
    return true;
  });
  assert.equal(readBody.mock.calls.length, 0);
});

test('[AC:multimodal-chat-flow#AC-2] scan network failures use a safe summary of the fetch error', async () => {
  await assert.rejects(listRemoteModels({
    kind: 'gemini-native', baseUrl: SECRET_ENDPOINT, apiKey: 'request-secret',
    fetchImpl: async () => {
      throw new TypeError(`fetch failed on ${SECRET_ENDPOINT} with Bearer request-secret`, {
        cause: Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' })
      });
    }
  }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.ok(error.message.length > 0);
    assert.doesNotMatch(error.message, SCAN_SECRETS);
    return true;
  });
});

test('[AC:multimodal-chat-flow#AC-2] public catalog reads keep secrets from legacy scan diagnostics private', () => {
  const store = memoryStore();
  const provider = upsertProvider(store, {
    name: 'Legacy scan', kind: 'openai-compatible', baseUrl: 'https://scan.test/v1', apiKey: 'test-key',
    models: [{ id: 'text', enabled: true }]
  });
  const catalog = readModelCatalog(store);
  const scanError = `HTTP 401: upstream-secret. Authorization: Bearer request-secret (${SECRET_ENDPOINT}, status 401)`;
  store.setDaemonControl(MODEL_PROVIDERS_KEY, { ...catalog, providers: [{ ...provider, scanError }] });
  const visible = publicCatalogPayload(store, {}).catalog.providers.find(item => item.id === provider.id);
  assert.match(visible?.scanError ?? '', /HTTP 401/);
  assert.doesNotMatch(visible?.scanError ?? '', SCAN_SECRETS);
  assert.equal(readModelCatalog(store).providers[0]?.scanError, visible?.scanError);
  assert.equal(store.getDaemonControl<typeof catalog>(MODEL_PROVIDERS_KEY)?.providers[0]?.scanError, scanError);
});
