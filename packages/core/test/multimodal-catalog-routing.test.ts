import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createAdapterFromProvider,
  mergeScannedModels,
  publicProvider,
  readModelCatalog,
  resolveModelMediaDescriptor,
  resolveModelMediaDescriptorForRef,
  resolveSessionModelAdapter,
  upsertProvider,
  type CatalogModel,
  type ModelProvider,
  type ModelProvidersStore,
} from '../dist/model/provider-catalog.js';
import { resolveModelRoute, resolveRouteCandidates } from '../dist/model/registry-router.js';
import { planModelFallback, writeModelFallbackSettings } from '../dist/model/fallback-chain.js';
import { listRemoteModels } from '../dist/model/list-models.js';
import { GeminiNativeAdapter } from '../dist/model/model-adapters.js';
import { withImageCompatibility } from '../dist/model/image-compatibility.js';
import type { MessagePart, ModelTurnInput, SessionRecord } from '../dist/types.js';

function memoryStore(): ModelProvidersStore {
  const settings = new Map<string, unknown>();
  return {
    getDaemonControl: <T>(key: string) => settings.get(key) as T | undefined,
    setDaemonControl: (key, value) => settings.set(key, value),
  };
}

function addProvider(store: ModelProvidersStore, fields: Partial<ModelProvider> = {}): ModelProvider {
  return upsertProvider(store, {
    id: 'provider',
    name: 'Provider',
    kind: 'openai-compatible',
    baseUrl: 'https://example.invalid/v1',
    apiKey: 'test-key',
    models: [{ id: 'primary', enabled: true }],
    ...fields,
  });
}

const audio: MessagePart = {
  type: 'audio', assetId: 'voice', mimeType: 'audio/wav', source: { type: 'base64', data: 'AQID' },
};
const image: MessagePart = {
  type: 'image', assetId: 'photo', mimeType: 'image/png', source: { type: 'base64', data: 'AQID' },
};
const video: MessagePart = {
  type: 'video', assetId: 'clip', mimeType: 'video/mp4', source: { type: 'base64', data: 'AQID' },
};

function turn(...turns: MessagePart[][]): ModelTurnInput {
  return {
    agent: { id: 'agent', name: 'Agent', role: 'test', instructions: '', capabilities: [] },
    systemPrompt: 'Answer briefly',
    messages: turns.map((parts, index) => ({ id: `u${index}`, sessionId: 's', role: 'user', parts, createdAt: '' })),
    tools: [],
  };
}

function chatReply(): Response {
  return Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
}

test('remote model scan preserves saved routing and capacity settings [AC:multimodal-chat-flow#AC-2]', () => {
  const existing: CatalogModel = {
    id: 'configured', ownedBy: 'old', enabled: false, capabilities: ['vision', 'tools'],
    inputModalities: ['text', 'image', 'audio'], mediaProfile: 'qwen-omni', contextWindow: 96_000,
  };
  const manual = { id: 'manual', enabled: true };
  const models = mergeScannedModels([existing, manual], [
    { id: ' configured ', ownedBy: 'new' }, { id: 'fresh' }, { id: 'configured' },
  ]);
  assert.deepEqual(models, [{ ...existing, ownedBy: 'new' }, { id: 'fresh', enabled: true }, manual]);
  const store = memoryStore();
  const provider = addProvider(store, { mediaProfile: 'qwen-omni', models });
  const persisted = readModelCatalog(store).providers.find((record) => record.id === provider.id)!;
  assert.equal(persisted.mediaProfile, 'qwen-omni');
  const [configured] = publicProvider(persisted, 'ui').models;
  assert.deepEqual(configured, { ...existing, ownedBy: 'new' });
});

test('catalog constructs a Gemini native adapter and scans its native model endpoint [AC:multimodal-chat-flow#AC-2]', async (t) => {
  const baseUrl = 'https://gemini.example.invalid/v1beta';
  const store = memoryStore();
  const provider = addProvider(store, { baseUrl, kind: 'gemini-native', models: [{ id: 'gemini-test', enabled: true }] });
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push(`${init.method} ${url}`);
    const headers = new Headers(init.headers);
    assert.equal(headers.get('x-goog-api-key'), 'test-key');
    assert.equal(headers.has('authorization'), false);
    if (init.method === 'GET') {
      return Response.json({ models: [{ name: 'models/gemini-test' }, { name: 'models/gemini-test' }, { id: 'ignored' }] });
    }
    const body = JSON.parse(String(init.body));
    assert.deepEqual(body.contents[0].parts, [
      { inline_data: { mime_type: 'audio/wav', data: 'AQID' } },
      { inline_data: { mime_type: 'video/mp4', data: 'AQID' } },
    ]);
    return Response.json({ candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] });
  });
  const scan = await listRemoteModels({ kind: provider.kind, baseUrl: `${baseUrl}/`, apiKey: provider.apiKey });
  assert.deepEqual(scan.models.map((model) => model.id), ['gemini-test']);
  const adapter = createAdapterFromProvider(provider, scan.models[0]!.id);
  assert.ok(adapter instanceof GeminiNativeAdapter);
  await adapter.runTurn(turn([audio, video]));
  assert.deepEqual(requests, [`GET ${baseUrl}/models`, `POST ${baseUrl}/models/gemini-test:generateContent`]);
  const descriptor = resolveModelMediaDescriptor(store, undefined, {});
  assert.equal(descriptor.providerKind, 'gemini-native');
  assert.deepEqual(descriptor.inputModalities, ['text', 'image', 'audio', 'video']);
});

test('model media profile overrides the provider profile in the real wire format [AC:multimodal-chat-flow#AC-2]', async (t) => {
  const store = memoryStore();
  const provider = addProvider(store, {
    mediaProfile: 'qwen-omni',
    models: [{ id: 'inherits', enabled: true }, { id: 'override', enabled: true, mediaProfile: 'openai', inputModalities: ['text', 'audio'] }],
  });
  const blocks: unknown[][] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    blocks.push(JSON.parse(String(init.body)).messages.at(-1).content);
    return chatReply();
  });
  await createAdapterFromProvider(provider, 'inherits').runTurn(turn([audio, video]));
  await createAdapterFromProvider(provider, 'override').runTurn(turn([audio]));
  assert.deepEqual(blocks, [
    [
      { type: 'input_audio', input_audio: { data: 'data:audio/wav;base64,AQID', format: 'wav' } },
      { type: 'video_url', video_url: { url: 'data:video/mp4;base64,AQID' } },
    ],
    [{ type: 'input_audio', input_audio: { data: 'AQID', format: 'wav' } }],
  ]);
  assert.deepEqual(resolveModelMediaDescriptor(store, undefined, {}).inputModalities, ['text', 'image', 'audio', 'video']);
  const session = { metadata: { modelRef: { providerId: provider.id, modelId: 'override' } } } as SessionRecord;
  const descriptor = resolveModelMediaDescriptor(store, session, {});
  assert.equal(descriptor.providerId, provider.id);
  assert.equal(descriptor.modelId, 'override');
  assert.equal(descriptor.mediaProfile, 'openai');
  assert.equal(descriptor.httpKind, 'chat_completions');
  assert.deepEqual(descriptor.inputModalities, ['text', 'audio']);
  assert.equal(descriptor.apiKey, provider.apiKey);
  assert.equal(descriptor.baseUrl, provider.baseUrl);
});

test('image-only VL ignores current audio even when older turns contain images [AC:multimodal-chat-flow#AC-2]', async (t) => {
  const store = memoryStore();
  addProvider(store, { models: [{ id: 'primary', enabled: true, inputModalities: ['text', 'image', 'audio'] }] });
  const env = { RAW_AGENT_VL_MODEL_NAME: 'visual' };
  const models: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    models.push(JSON.parse(String(init.body)).model);
    return chatReply();
  });
  const adapter = resolveSessionModelAdapter(store, undefined, env);
  await adapter.runTurn(turn([audio]));
  await adapter.runTurn(turn([image], [audio]));
  await adapter.runTurn(turn([image]));
  assert.deepEqual(models, ['primary', 'primary', 'visual']);
  assert.ok(!resolveModelMediaDescriptor(store, undefined, env).vlInputModalities.includes('audio'));
});

test('VL explicitly configured for audio receives audio turns [AC:multimodal-chat-flow#AC-2]', async (t) => {
  const store = memoryStore();
  addProvider(store, { models: [
    { id: 'primary', enabled: true, inputModalities: ['text', 'audio'] },
    { id: 'visual', enabled: true, inputModalities: ['text', 'audio'] },
  ] });
  const env = { RAW_AGENT_VL_MODEL_NAME: 'visual' };
  const models: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    models.push(JSON.parse(String(init.body)).model);
    return chatReply();
  });
  await resolveModelRoute({ store, env, requiredModalities: ['audio'] }).primary.runTurn(turn([audio]));
  assert.deepEqual(models, ['visual']);
});

test('registry can use a VL leg that alone accepts the full media request [AC:multimodal-chat-flow#AC-2]', async (t) => {
  const store = memoryStore();
  const provider = addProvider(store, { models: [{ id: 'primary', enabled: true, inputModalities: ['text', 'audio'] }] });
  const env = { RAW_AGENT_VL_MODEL_NAME: 'visual' };
  const models: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    models.push(JSON.parse(String(init.body)).model);
    return chatReply();
  });
  const route = resolveModelRoute({ store, env, requiredModalities: ['text', 'image'] });
  assert.deepEqual(route.primaryRef, { providerId: provider.id, modelId: 'primary' });
  assert.ok(route.primaryRef);
  const descriptor = resolveModelMediaDescriptorForRef(store, route.primaryRef, env);
  assert.ok(descriptor?.vlInputModalities.includes('image'));
  await route.primary.runTurn(turn([image]));
  assert.deepEqual(models, ['visual']);
  assert.deepEqual(resolveModelRoute({ store, env, requiredModalities: ['image', 'audio'] }).candidates, []);
});

test('registry requires every requested modality when selecting preferred and fallback models [AC:multimodal-chat-flow#AC-2]', () => {
  const store = memoryStore();
  const provider = upsertProvider(store, {
    id: 'media-provider',
    name: 'Media',
    kind: 'openai-compatible',
    baseUrl: 'https://example.invalid/v1',
    apiKey: 'test-key',
    models: [
      { id: 'legacy', enabled: true },
      { id: 'photo', enabled: true, inputModalities: ['text', 'image'] },
      { id: 'voice', enabled: true, inputModalities: ['text', 'audio'] },
      { id: 'full-disabled', enabled: false, inputModalities: ['text', 'image', 'audio'] },
      { id: 'full', enabled: true, inputModalities: ['text', 'image', 'audio'] },
    ],
  });
  const ref = (modelId: string) => ({ providerId: provider.id, modelId });
  const options = { env: {}, requiredModalities: ['image', 'audio'] as const };
  const catalog = { ...readModelCatalog(store), defaultRef: ref('legacy'), fallbackRefs: [ref('photo'), ref('voice'), ref('full-disabled')] };
  assert.deepEqual(resolveRouteCandidates({ ...options, catalog }).refs, [ref('full')]);
  const route = resolveModelRoute({ ...options, store });
  assert.deepEqual(route.primaryRef, ref('full'));
  assert.deepEqual(route.candidates.map((adapter) => adapter.modelName), ['full']);
});

test('registry fails clearly when no route supports the required modality [AC:multimodal-chat-flow#AC-2]', async () => {
  const store = memoryStore();
  const route = resolveModelRoute({ store, env: {}, requiredModalities: ['video'] });
  assert.deepEqual(route.candidates, []);
  await assert.rejects(route.primary.runTurn({} as Parameters<typeof route.primary.runTurn>[0]), /video/i);
});

test('registry and Lab fallback skip model profiles whose HTTP protocol rejects the media [AC:multimodal-chat-flow#AC-2]', () => {
  const store = memoryStore();
  const responses = addProvider(store, { id: 'responses', httpKind: 'responses', mediaProfile: 'qwen-omni' });
  const plain = addProvider(store, { id: 'plain', models: [{ id: 'primary', enabled: true, inputModalities: ['text', 'video'] }] });
  const qwen = addProvider(store, { id: 'omni', mediaProfile: 'qwen-omni' });
  const gemini = addProvider(store, { id: 'gemini', kind: 'gemini-native', baseUrl: 'https://gemini.example.invalid/v1beta' });
  const refFor = (provider: ModelProvider) => ({ providerId: provider.id, modelId: 'primary' });
  const options = { store, env: {}, requiredModalities: ['video'] as const };
  const route = resolveModelRoute(options);
  assert.deepEqual(route.primaryRef, refFor(qwen));
  assert.deepEqual(route.candidates.map((adapter) => adapter.name), ['openai-compatible', 'gemini-native']);
  writeModelFallbackSettings(store, { chain: [responses, plain, gemini].map(refFor) }, {});
  const plan = planModelFallback({ ...options, primary: route.primary, primaryRef: route.primaryRef });
  assert.deepEqual(plan?.candidates.map((candidate) => candidate.ref), [refFor(qwen), refFor(gemini)]);
});

test('audio compatibility retries exactly once with a host-provided transcript [AC:multimodal-chat-flow#AC-2]', async () => {
  const input = turn([audio]);
  const rejection = Object.assign(new Error('Unsupported field input_audio'), { status: 400 });
  const attempts: ModelTurnInput[] = [];
  const adapter = withImageCompatibility({
    name: 'test-audio',
    summarizeMessages: async () => '',
    runTurn: async (attempt) => {
      attempts.push(attempt);
      throw rejection;
    },
  }, {
    onAudioRejected: async (failed, error) => {
      assert.equal(failed, input);
      assert.equal(error, rejection);
      return turn([{ type: 'text', text: '[Audio transcript] hello' }]);
    },
  });
  await assert.rejects(adapter.runTurn(input), (error) => error === rejection);
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1]?.messages[0]?.parts, [{ type: 'text', text: '[Audio transcript] hello' }]);
  assert.deepEqual(input.messages[0]?.parts, [audio]);
});

test('audio compatibility only replays a stream before model output [AC:multimodal-chat-flow#AC-2]', async () => {
  const input = turn([audio]);
  const rejection = Object.assign(new Error('Unsupported field input_audio'), { status: 400 });
  for (const hasOutput of [false, true]) {
    let requests = 0;
    let transcriptions = 0;
    const adapter = withImageCompatibility({
      name: 'test-stream',
      summarizeMessages: async () => '',
      runTurn: async () => { throw new Error('Expected streaming adapter'); },
      runTurnStream: async (_attempt, emit) => {
        if (++requests === 1) {
          if (hasOutput) emit({ type: 'text_delta', text: 'partial' });
          else emit({ type: 'stream_reset', reason: 'retry' });
          throw rejection;
        }
        emit({ type: 'done', stopReason: 'end' });
        return { stopReason: 'end', assistantParts: [] };
      },
    }, {
      onAudioRejected: () => {
        transcriptions++;
        return turn([{ type: 'text', text: 'hello' }]);
      },
    });
    const result = adapter.runTurnStream!(input, () => {});
    if (hasOutput) await assert.rejects(result, (error) => error === rejection);
    else assert.equal((await result).stopReason, 'end');
    assert.equal(requests, hasOutput ? 1 : 2);
    assert.equal(transcriptions, hasOutput ? 0 : 1);
  }
});
