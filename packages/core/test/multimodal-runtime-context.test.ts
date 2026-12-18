import assert from 'node:assert/strict';
import test from 'node:test';
import { truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { AttachmentIngestService } from '../dist/ingestion/attachment-ingest-service.js';
import { createLogger } from '../dist/logger.js';
import {
  audioSttVariantKey, AudioSttNotConfiguredError, isSttConfigured, resolveDefaultSttFallbackEndpoint
} from '../dist/media/audio-stt.js';
import { newMediaDerivationRecord } from '../dist/media/cache-port.js';
import { readMediaSettings, writeMediaSettings } from '../dist/media/settings.js';
import { videoBundleVariantKey, VideoProcessorUnavailableError, type MediaExecBinary } from '../dist/media/video-processor.js';
import { writeModelFallbackSettings } from '../dist/model/fallback-chain.js';
import { PromptBuilder } from '../dist/model/prompt-builder.js';
import { publicProvider, setCatalogDefaultRef, upsertProvider } from '../dist/model/provider-catalog.js';
import { resolveModelRoute } from '../dist/model/registry-router.js';
import { resolveBotPrincipal } from '../dist/bots/bot-identity.js';
import { forkOpeningParts } from '../dist/bots/fork-inheritance.js';
import { createExtensionRegistry } from '../dist/extensions/extension-registry.js';
import { embedReplyQuotes } from '../dist/reply-quote.js';
import { RawAgentRuntime } from '../dist/runtime.js';
import { autoCompactSession } from '../dist/runtime/compact-host.js';
import { buildPreparedViewCacheTag, resolveStoredMediaDataUrl } from '../dist/runtime/l5-bindings.js';
import { mediaPartsForAttachmentRefs } from '../dist/runtime/session-facade.js';
import { previewSessionContextStack } from '../dist/session/context-stack.js';
import { SqliteStateStore } from '../dist/storage.js';
import { createBuiltinTools } from '../dist/tools/builtin-tools.js';
import { projectMediaForModel } from '../dist/turn/media-projection.js';
import { prepareMessagesForModel, type PrepareViewHost } from '../dist/turn/prepare-view.js';
import type { ModelAdapter, SessionMessage, SessionRecord } from '../dist/types.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const MP4_HEADER = Buffer.from('000000186674797069736f6d0000020069736f6d6d703432', 'hex');

function openStore(t: test.TestContext, prefix: string) {
  const dir = createTempDir(t, prefix);
  const store = new SqliteStateStore(join(dir, 'state.db'));
  t.after(() => store.db.close());
  return { dir, store };
}

function hostFor(
  store: SqliteStateStore,
  dir: string,
  extra: Partial<PrepareViewHost> = {}
): PrepareViewHost {
  return {
    store,
    stateDir: dir,
    emitTrace() {},
    turnShapeBySession: new Map(),
    promptBuilder: { lastCognitivePhaseBySession: new Map() },
    ...extra
  };
}

function message(sessionId: string, id: string, role: SessionMessage['role'], parts: SessionMessage['parts'], replyTo?: SessionMessage['replyTo']): SessionMessage {
  return {
    id,
    sessionId,
    role,
    parts,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...(replyTo ? { replyTo } : {})
  };
}

function useGemini(store: SqliteStateStore, session: SessionRecord): SessionRecord {
  const provider = upsertProvider(store, {
    name: 'Gemini',
    kind: 'gemini-native',
    baseUrl: 'https://generativelanguage.googleapis.com',
    apiKey: 'test-key',
    models: [{ id: 'gemini-test', enabled: true }]
  });
  return store.updateSession(session.id, {
    metadata: { ...session.metadata, modelRef: { providerId: provider.id, modelId: 'gemini-test' } }
  });
}

async function ingestMedia(dir: string, store: SqliteStateStore, sessionId: string, kind: 'audio' | 'video') {
  const svc = new AttachmentIngestService({ store, stateDir: dir, log: createLogger('multimodal-rt') });
  const fileName = kind === 'audio' ? 'note.wav' : 'clip.mp4';
  const mimeType = kind === 'audio' ? 'audio/wav' : 'video/mp4';
  const body = kind === 'audio' ? Buffer.from('RIFFxxxxWAVE') : MP4_HEADER;
  const saved = await svc.ingestBase64(sessionId, { dataBase64: body.toString('base64'), mimeType, fileName });
  return saved.attachment;
}

function storedParts(store: SqliteStateStore, sessionId: string): string {
  return JSON.stringify(store.foldMessages(sessionId).map((row) => row.parts));
}

async function appendAudioVideo(dir: string, store: SqliteStateStore, sessionId: string) {
  const audio = await ingestMedia(dir, store, sessionId, 'audio');
  const video = await ingestMedia(dir, store, sessionId, 'video');
  const parts = [{
    type: 'audio' as const, assetId: audio.id, mimeType: audio.mimeType!
  }, {
    type: 'video' as const, assetId: video.id, mimeType: video.mimeType!
  }];
  store.appendMessage(sessionId, 'user', [{ type: 'text', text: 'Review my recording.' }, ...parts]);
  return { audio, video, parts };
}

test('[AC:multimodal-chat-flow#AC-5] public provider URL drops credentials and URL parameters', (t) => {
  const { store } = openStore(t, 'multimodal-provider-');
  const provider = upsertProvider(store, {
    name: 'Provider', kind: 'openai-compatible',
    baseUrl: 'https://operator:credential@example.test:8443/v1?key=query-secret#fragment-secret',
    apiKey: 'server-key',
    models: [{ id: 'model', enabled: true }]
  });
  assert.equal(publicProvider(provider, 'ui').baseUrl, 'https://example.test:8443/v1');
  assert.doesNotMatch(publicProvider({ ...provider, baseUrl: 'operator:credential@example.test/v1?key=query-secret' }, 'ui').baseUrl, /credential|query-secret/);
  assert.match(provider.baseUrl, /query-secret/);
});

test('[AC:multimodal-chat-flow#AC-5] ordinary forks can resolve their own audio and video', async (t) => {
  const dir = createTempDir(t, 'multimodal-fork-');
  const runtime = new RawAgentRuntime({ stateDir: dir, repoRoot: dir });
  t.after(() => runtime.destroy());
  const parent = runtime.createChatSession({ title: 'media parent' });
  const { parts } = await appendAudioVideo(dir, runtime.store, parent.id);
  runtime.store.appendMessage(parent.id, 'assistant', [{ type: 'text', text: 'closed' }]);
  const child = runtime.forkSession(parent.id).session;
  const bound = runtime.store.foldMessages(child.id).flatMap(row => row.parts)
    .filter(part => part.type === 'audio' || part.type === 'video');
  assert.deepEqual(bound.map(part => part.type), ['audio', 'video']);
  const host = { store: runtime.store, stateDir: dir };
  for (const [i, original] of parts.entries()) {
    const copy = bound[i]!;
    assert.notEqual(copy.assetId, original.assetId);
    const originalUrl = await resolveStoredMediaDataUrl(host, original, parent.id);
    assert.ok(originalUrl?.startsWith(`data:${original.type}/`));
    assert.equal(await resolveStoredMediaDataUrl(host, copy, child.id), originalUrl);
    assert.equal(await resolveStoredMediaDataUrl(host, original, child.id), undefined);
  }
});

test('[AC:multimodal-chat-flow#AC-5] a context-stack preview reads existing media without running processors or changing the cache', async (t) => {
  const { dir, store } = openStore(t, 'multimodal-preview-');
  store.upsertAgent({ id: 'general', name: 'General', role: 'assistant', instructions: 'Be brief.', capabilities: [] });
  const session = store.createSession({ title: 'preview', mode: 'chat', agentId: 'general' });
  const settings = writeMediaSettings(store, { sttBaseUrl: 'https://stt.test/v1', sttApiKey: 'test-key' });
  const { audio, video } = await appendAudioVideo(dir, store, session.id);
  const mediaFetch = t.mock.fn<typeof fetch>(async () => { throw new Error('preview tried to fetch'); });
  const mediaExecBinary = t.mock.fn<MediaExecBinary>(async () => { throw new Error('preview tried a media binary'); });
  const query = store.db.prepare('SELECT * FROM media_derivations ORDER BY id');
  const preview = () => previewSessionContextStack({
    store, repoRoot: dir, stateDir: dir, tools: [], mediaFetch, mediaExecBinary,
    promptBuilder: new PromptBuilder({ store, repoRoot: dir, stateDir: dir }),
    modelAdapter: { name: 'heuristic' } as ModelAdapter,
    env: {}
  }, session.id);
  await preview();
  assert.deepEqual(query.all(), []);

  store.upsertMediaDerivation(newMediaDerivationRecord({
    sessionId: session.id, sha256: audio.sha256!, kind: 'audio_stt',
    variantKey: audioSttVariantKey(settings, settings.sttBaseUrl), sizeBytes: 0,
    payloadJson: JSON.stringify({ text: 'cached audio transcript', segments: [] })
  }));
  store.upsertMediaDerivation(newMediaDerivationRecord({
    sessionId: session.id, sha256: video.sha256!, kind: 'video_bundle',
    variantKey: videoBundleVariantKey(settings, session.id), sizeBytes: 0,
    payloadJson: JSON.stringify({
      durationMs: 100, keyframes: [], hasAudio: true,
      transcript: { text: 'cached video transcript', segments: [] }
    })
  }));
  const before = query.all();
  const cached = await preview();
  assert.match(cached.blocks.map(block => block.text).join('\n'), /cached audio transcript/);
  assert.match(cached.blocks.map(block => block.text).join('\n'), /cached video transcript/);
  assert.equal(mediaFetch.mock.calls.length, 0);
  assert.equal(mediaExecBinary.mock.calls.length, 0);
  assert.deepEqual(query.all(), before);
});

test('[AC:multimodal-chat-flow#AC-5] L3 view cache identity tracks HTTP protocol and VL input modalities for the same model', (t) => {
  const { store } = openStore(t, 'multimodal-l3-');
  const session = store.createSession({ title: 'L3 route', mode: 'chat', agentId: 'general' });
  const provider = {
    id: 'l3-route', name: 'L3 route', kind: 'openai-compatible' as const, baseUrl: 'https://l3.test/v1', apiKey: 'test-key',
    models: [{ id: 'main', enabled: true, inputModalities: ['text', 'audio'] }]
  };
  upsertProvider(store, { ...provider, httpKind: 'chat_completions' });
  const routed = store.updateSession(session.id, { metadata: { modelRef: { providerId: provider.id, modelId: 'main' } } });
  const chat = buildPreparedViewCacheTag(store, routed, [], {});
  upsertProvider(store, { ...provider, httpKind: 'responses' });
  assert.notEqual(buildPreparedViewCacheTag(store, routed, [], {}), chat);
  upsertProvider(store, {
    ...provider, httpKind: 'chat_completions',
    models: [...provider.models, { id: 'vl-model', enabled: true, inputModalities: ['text', 'image', 'audio'] }]
  });
  assert.equal(buildPreparedViewCacheTag(store, routed, [], {}), chat);
  assert.notEqual(buildPreparedViewCacheTag(store, routed, [], { RAW_AGENT_VL_MODEL_NAME: 'vl-model' }), chat);
});

test('[AC:multimodal-chat-flow#AC-3] native AAC depends on the selected VL wire profile', async (t) => {
  const { dir, store } = openStore(t, 'multimodal-vl-wire-');
  const provider = {
    id: 'vl-wire', name: 'Hybrid', kind: 'openai-compatible' as const, baseUrl: 'https://vl.test/v1', apiKey: 'test-key'
  };
  const modalities = ['text', 'audio'];
  const setVlProfile = (mediaProfile: 'openai' | 'qwen-omni') => upsertProvider(store, {
    ...provider, models: [
      { id: 'main', enabled: true, inputModalities: modalities, mediaProfile: 'qwen-omni' },
      { id: 'vl', enabled: true, inputModalities: modalities, mediaProfile }
    ]
  });
  setVlProfile('openai');
  const session = store.createSession({ title: 'AAC', mode: 'chat', agentId: 'general',
    metadata: { modelRef: { providerId: provider.id, modelId: 'main' } } });
  writeMediaSettings(store, { sttBaseUrl: 'https://stt.test/v1', sttApiKey: 'test-key' });
  const svc = new AttachmentIngestService({ store, stateDir: dir, log: createLogger('multimodal-rt') });
  const { attachment } = await svc.ingestBase64(session.id, {
    dataBase64: Buffer.from('aac payload').toString('base64'), mimeType: 'audio/aac', fileName: 'sample.aac'
  });
  store.appendMessage(session.id, 'user', [{ type: 'audio', assetId: attachment.id, mimeType: 'audio/aac' }]);
  const env = { RAW_AGENT_VL_MODEL_NAME: 'vl' };
  const mediaFetch = t.mock.fn<typeof fetch>(async () => Response.json({ text: 'transcribed AAC' }));
  const messages = store.foldMessages(session.id);
  const project = () => prepareMessagesForModel(hostFor(store, dir, { mediaFetch }), session, messages, { env });
  const fallback = await project();
  assert.match(JSON.stringify(fallback), /transcribed AAC/);
  assert.equal(fallback.flatMap(row => row.parts).some(part => part.type === 'audio'), false);
  const tag = buildPreparedViewCacheTag(store, session, messages, env);
  setVlProfile('qwen-omni');
  assert.notEqual(buildPreparedViewCacheTag(store, session, messages, env), tag);
  assert.ok((await project()).flatMap(row => row.parts).some(part => part.type === 'audio' && part.assetId === attachment.id));
  assert.equal(mediaFetch.mock.calls.length, 1);
});

test('[AC:multimodal-chat-flow#AC-3] an archived image does not block a native audio candidate', async (t) => {
  const { dir, store } = openStore(t, 'multimodal-native-audio-');
  const text = upsertProvider(store, {
    name: 'Text default', kind: 'openai-compatible', baseUrl: 'https://text.test/v1', apiKey: 'test-key',
    models: [{ id: 'text', enabled: true, inputModalities: ['text'] }]
  });
  upsertProvider(store, {
    name: 'Audio candidate', kind: 'openai-compatible', baseUrl: 'https://native.test/v1', apiKey: 'test-key',
    models: [{ id: 'audio', enabled: true, inputModalities: ['text', 'audio'] }]
  });
  const session = store.createSession({ title: 'native audio', mode: 'chat', agentId: 'general',
    metadata: { modelRef: { providerId: text.id, modelId: 'text' } } });
  const audio = await ingestMedia(dir, store, session.id, 'audio');
  store.appendMessage(session.id, 'assistant', [{ type: 'image', assetId: 'archived', mimeType: 'image/png' }]);
  store.appendMessage(session.id, 'user', [{ type: 'audio', assetId: audio.id, mimeType: 'audio/wav' }]);
  const mediaFetch = t.mock.fn<typeof fetch>(async () => { throw new Error('unexpected STT request'); });
  const view = await prepareMessagesForModel(hostFor(store, dir, { mediaFetch }), session, store.foldMessages(session.id), { env: {} });
  assert.match(JSON.stringify(view), /\[archived image archived\]/);
  assert.ok(view.flatMap(row => row.parts).some(part => part.type === 'audio' && part.assetId === audio.id));
  assert.equal(mediaFetch.mock.calls.length, 0);
});

function mockGeminiReply(text: string, streamed: boolean) {
  const answer = { candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }] };
  if (!streamed) return Response.json(answer);
  return new Response(`data: ${JSON.stringify(answer)}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
}

function mockChatReply(content: string, streamed: boolean) {
  if (!streamed) {
    return Response.json({ id: 'chat-1', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] });
  }
  const chunk = { id: 'chat-1', choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }] };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
}

test('[AC:multimodal-chat-flow#AC-4] text preference routes intact audio and video to native Gemini without STT', async (t) => {
  for (const globalChain of [false, true]) {
    await t.test(globalChain ? 'configured chain' : 'catalog fallback', async (t) => {
      const stateDir = createTempDir(t, 'multimodal-native-backup-');
      const runtime = new RawAgentRuntime({ stateDir, repoRoot: stateDir });
      t.after(() => runtime.destroy());
      const { store } = runtime;
      const textProvider = upsertProvider(store, {
        name: 'Text preferred', kind: 'openai-compatible', baseUrl: 'https://text.test/v1', apiKey: 'test-key',
        models: [{ id: 'text-first', enabled: true, inputModalities: ['text'] }]
      });
      const gemini = upsertProvider(store, {
        name: 'Gemini backup', kind: 'gemini-native', baseUrl: 'https://gemini-backup.test', apiKey: 'test-key',
        models: [{ id: 'gemini-backup', enabled: true, ...(globalChain ? { capabilities: ['thinking'] } : {}) }]
      });
      // The preferred session model is independent of the default provider used by STT.
      const geminiRef = { providerId: gemini.id, modelId: 'gemini-backup' };
      setCatalogDefaultRef(store, geminiRef);
      if (globalChain) writeModelFallbackSettings(store, { chain: [geminiRef] });
      assert.equal(isSttConfigured(readMediaSettings(store), resolveDefaultSttFallbackEndpoint(store)), false);
      const created = runtime.createChatSession({ title: 'text first without STT' });
      const session = store.updateSession(created.id, {
        metadata: {
          ...created.metadata, modelRef: { providerId: textProvider.id, modelId: 'text-first' },
          ...(globalChain ? { thinkingMode: 'off' } : {})
        }
      });
      if (globalChain) assert.deepEqual(resolveModelRoute({ store, session, env: {}, requiredModalities: ['audio', 'video'] }).candidates, []);
      const earlier = globalChain ? await ingestMedia(stateDir, store, session.id, 'audio') : undefined;
      if (earlier) store.appendMessage(session.id, 'assistant', [{ type: 'audio', assetId: earlier.id, mimeType: 'audio/wav' }]);
      await appendAudioVideo(stateDir, store, session.id);
      const storedMedia = () => store.foldMessages(session.id).flatMap(row => row.parts)
        .filter(part => part.type === 'audio' || part.type === 'video');
      const before = storedMedia();
      const nativeInputs: unknown[] = [];
      const otherRequests: { url: URL; prompt: string }[] = [];
      t.mock.method(globalThis, 'fetch', async (target: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(target));
        const input = JSON.parse(String(init?.body));
        if (url.hostname !== 'gemini-backup.test') {
          otherRequests.push({ url, prompt: input.messages?.[0]?.content ?? '' });
          return new Response(null, { status: 400 });
        }
        nativeInputs.push(input);
        assert.match(url.pathname, /\/models\/gemini-backup:/);
        if (earlier) assert.ok(String(init?.body).includes(`[archived audio ${earlier.id}]`));
        const inline = input.contents.flatMap((content: { parts: { inline_data?: unknown }[] }) =>
          content.parts.flatMap(part => part.inline_data ? [part.inline_data] : []));
        assert.deepEqual(inline, [
          { mime_type: 'audio/wav', data: Buffer.from('RIFFxxxxWAVE').toString('base64') },
          { mime_type: 'video/mp4', data: MP4_HEADER.toString('base64') }
        ]);
        return mockGeminiReply('Both recordings arrived intact.', url.pathname.endsWith(':streamGenerateContent'));
      });
      await runtime.runSession(session.id);
      assert.equal(nativeInputs.length, 1);
      if (!earlier) assert.deepEqual(otherRequests, []);
      for (const { url, prompt } of otherRequests) {
        assert.equal(url.hostname, 'text.test');
        assert.equal(url.pathname, '/v1/chat/completions');
        assert.match(prompt, /^Summarize the conversation state/);
      }
      assert.match(storedParts(store, session.id), /Both recordings arrived intact/);
      assert.deepEqual(storedMedia(), before);
      assert.deepEqual(store.listMediaDerivationsForSession(session.id), []);
    });
  }
});

test('[AC:multimodal-chat-flow#AC-4] native media is reprojected for text candidates in both fallback paths', async (t) => {
  for (const globalChain of [false, true]) {
    await t.test(globalChain ? 'configured chain' : 'catalog fallback', async (t) => {
      const stateDir = createTempDir(t, 'multimodal-route-');
      const runtime = new RawAgentRuntime({ stateDir, repoRoot: stateDir });
      t.after(() => runtime.destroy());
      const { store } = runtime;
      const preferred = useGemini(store, runtime.createChatSession({ title: 'native first' }));
      const backup = upsertProvider(store, {
        name: 'Text backup', kind: 'openai-compatible',
        baseUrl: 'https://backup.test/v1', apiKey: 'test-key',
        models: [{ id: 'text-backup', enabled: true, inputModalities: ['text'] }]
      });
      if (globalChain) writeModelFallbackSettings(store, { chain: [{ providerId: backup.id, modelId: 'text-backup' }] });
      const settings = writeMediaSettings(store, { sttBaseUrl: 'https://stt.test/v1', sttApiKey: 'test-key', videoExtractAudio: false });
      const { video } = await appendAudioVideo(stateDir, store, preferred.id);
      store.upsertMediaDerivation(newMediaDerivationRecord({
        sessionId: preferred.id, sha256: video.sha256!, kind: 'video_bundle',
        variantKey: videoBundleVariantKey(settings, preferred.id), sizeBytes: 0,
        payloadJson: JSON.stringify({ durationMs: 100, keyframes: [], hasAudio: true, transcript: { text: 'derived movie' } })
      }));
      const primaryBodies: string[] = [];
      const backupBodies: string[] = [];
      const hosts: string[] = [];
      t.mock.method(globalThis, 'fetch', async (target: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(target));
        hosts.push(url.hostname);
        if (url.hostname === 'stt.test') return Response.json({ text: 'derived recording' });
        if (url.hostname === 'generativelanguage.googleapis.com') {
          primaryBodies.push(String(init?.body));
          return Response.json({ error: { message: 'Service Unavailable' } }, { status: 503, headers: { 'retry-after': '121' } });
        }
        assert.equal(url.hostname, 'backup.test');
        backupBodies.push(String(init?.body));
        return mockChatReply('backup answer', JSON.parse(String(init?.body)).stream);
      });
      await runtime.runSession(preferred.id);
      assert.deepEqual([...new Set(hosts)], ['generativelanguage.googleapis.com', 'stt.test', 'backup.test']);
      assert.match(primaryBodies.join('\n'), /audio\/wav/);
      assert.match(primaryBodies.join('\n'), /video\/mp4/);
      assert.match(backupBodies.join('\n'), /derived recording/);
      assert.match(backupBodies.join('\n'), /derived movie/);
      assert.doesNotMatch(backupBodies.join('\n'), /audio\/wav|video\/mp4|input_audio|video_url/);
      assert.match(storedParts(store, preferred.id), /backup answer/);
      assert.equal(store.foldMessages(preferred.id).flatMap(row => row.parts).filter(part => part.type === 'audio' || part.type === 'video').length, 2);
    });
  }
});

test('[AC:multimodal-chat-flow#AC-3] text-only routing transcribes through the default OpenAI provider without custom STT settings', async (t) => {
  const stateDir = createTempDir(t, 'multimodal-stt-default-');
  const runtime = new RawAgentRuntime({ stateDir, repoRoot: stateDir });
  t.after(() => runtime.destroy());
  const { store } = runtime;
  const provider = upsertProvider(store, {
    name: 'Default OpenAI', kind: 'openai-compatible', baseUrl: 'https://default-openai.test/v1', apiKey: 'default-key',
    models: [
      { id: 'text', enabled: true, inputModalities: ['text'] },
      { id: 'another-text-model', enabled: true, inputModalities: ['text'] }
    ]
  });
  writeModelFallbackSettings(store, { chain: [{ providerId: provider.id, modelId: 'another-text-model' }] });
  const settings = readMediaSettings(store);
  assert.equal(settings.sttBaseUrl, '');
  assert.equal(settings.sttApiKey, '');
  assert.equal(isSttConfigured(settings, resolveDefaultSttFallbackEndpoint(store)), true);
  const session = runtime.createChatSession({ title: 'inherited transcription' });
  const audio = await ingestMedia(stateDir, store, session.id, 'audio');
  store.appendMessage(session.id, 'user', [{ type: 'audio', assetId: audio.id, mimeType: audio.mimeType! }]);
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (target: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(target));
    assert.equal(url.origin, 'https://default-openai.test');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer default-key');
    requests.push(url.pathname);
    if (url.pathname === '/v1/audio/transcriptions') {
      assert.ok(init?.body instanceof FormData);
      assert.equal(init.body.get('model'), 'whisper-1');
      return Response.json({ text: 'transcript from the default provider' });
    }
    assert.equal(url.pathname, '/v1/chat/completions');
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, 'text');
    assert.match(JSON.stringify(body.messages), /transcript from the default provider/);
    assert.doesNotMatch(JSON.stringify(body.messages), /input_audio|audio\/wav/);
    return mockChatReply('text model received the transcript', body.stream);
  });
  await runtime.runSession(session.id);
  assert.deepEqual(requests, ['/v1/audio/transcriptions', '/v1/chat/completions']);
  assert.match(storedParts(store, session.id), /text model received the transcript/);
  assert.equal(store.foldMessages(session.id)[0]?.parts[0]?.type, 'audio');
});

test('[AC:bot-rooms#AC-3] an active Room Bot receives and resolves the bound audio and video', async (t) => {
  const stateDir = createTempDir(t, 'multimodal-room-');
  const runtime = new RawAgentRuntime({ stateDir, repoRoot: stateDir });
  t.after(() => runtime.destroy());
  const { store, rooms } = runtime;
  const provider = upsertProvider(store, {
    name: 'Room model', kind: 'gemini-native', baseUrl: 'https://room-model.test', apiKey: 'test-key',
    models: [{ id: 'room-gemini', enabled: true }]
  });
  setCatalogDefaultRef(store, { providerId: provider.id, modelId: 'room-gemini' });
  const bot = runtime.createBot({ name: 'Recordings reviewer' });
  const peer = runtime.createBot({ name: 'Room peer' });
  const principal = resolveBotPrincipal(store);
  const room = rooms.create(principal, { title: 'Room with recordings', botIds: [bot.id, peer.id] });
  const audio = await ingestMedia(stateDir, store, bot.canonicalSessionId, 'audio');
  const video = await ingestMedia(stateDir, store, bot.canonicalSessionId, 'video');
  const outbound: string[] = [];
  t.mock.method(globalThis, 'fetch', async (target: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(target));
    assert.equal(url.hostname, 'room-model.test');
    outbound.push(String(init?.body));
    return mockGeminiReply('I received your recordings.', url.pathname.endsWith(':streamGenerateContent'));
  });
  rooms.send(principal, room.id, {
    text: 'Please review the attached recordings.', mentions: [bot.id], attachmentIds: [audio.id, video.id]
  });
  await rooms.tick();
  assert.equal(rooms.turns(principal, room.id)[0]?.status, 'completed');
  const member = store.listSessions().find(session => session.metadata?.roomId === room.id && session.metadata?.botId === bot.id);
  assert.ok(member && member.id !== bot.canonicalSessionId);
  const media = store.foldMessages(member.id).flatMap(row => row.parts).filter(part => part.type === 'audio' || part.type === 'video');
  assert.deepEqual(media.map(part => part.type), ['audio', 'video']);
  const host = { store, stateDir };
  for (const [index, part] of media.entries()) {
    const originalId = [audio.id, video.id][index]!;
    assert.notEqual(part.assetId, originalId);
    const data = await resolveStoredMediaDataUrl(host, part, member.id);
    assert.ok(data?.startsWith(`data:${part.mimeType};base64,`));
    assert.ok(outbound.some(body => body.includes(data!.split(',')[1]!)));
    assert.equal(await resolveStoredMediaDataUrl(host, { ...part, assetId: originalId }, member.id), undefined);
  }
});

test(`[AC:multimodal-chat-flow#AC-3] native audio stays on the request copy and STT fallback is cached without rewriting the transcript`, async (t) => {
  const native = openStore(t, 'multimodal-rt-');
  const nativeSession = useGemini(native.store, native.store.createSession({ title: 'native', mode: 'chat', agentId: 'general' }));
  const nativeAudio = await ingestMedia(native.dir, native.store, nativeSession.id, 'audio');
  const nativeRow = native.store.appendMessage(nativeSession.id, 'user', [{
    type: 'audio', assetId: nativeAudio.id, mimeType: 'audio/wav', fileName: nativeAudio.fileName, sizeBytes: nativeAudio.sizeBytes
  }]);
  const beforeNative = storedParts(native.store, nativeSession.id);
  const nativeView = await prepareMessagesForModel(hostFor(native.store, native.dir), nativeSession, native.store.foldMessages(nativeSession.id));
  const nativePart = nativeView.find((row) => row.id === nativeRow.id)?.parts.find((part) => part.type === 'audio');
  assert.equal(nativePart?.type, 'audio');
  assert.equal(nativePart && 'assetId' in nativePart ? nativePart.assetId : '', nativeAudio.id);
  assert.equal(storedParts(native.store, nativeSession.id), beforeNative);

  const fallback = openStore(t, 'multimodal-rt-');
  const session = fallback.store.createSession({ title: 'stt', mode: 'chat', agentId: 'general' });
  writeMediaSettings(fallback.store, { sttBaseUrl: 'https://stt.test/v1', sttApiKey: 'k', sttModel: 'whisper-1' });
  const audio = await ingestMedia(fallback.dir, fallback.store, session.id, 'audio');
  fallback.store.appendMessage(session.id, 'user', [{
    type: 'audio', assetId: audio.id, mimeType: 'audio/wav', fileName: audio.fileName, sizeBytes: 32
  }]);
  let fetches = 0;
  const mediaFetch: typeof fetch = async () => {
    fetches += 1;
    return new Response(JSON.stringify({
      text: 'hello from audio',
      segments: [{ start: 0, end: 1.25, text: 'hello from audio' }]
    }), { status: 200 });
  };
  const before = storedParts(fallback.store, session.id);
  const tagBefore = buildPreparedViewCacheTag(fallback.store, session, fallback.store.foldMessages(session.id));
  const first = await prepareMessagesForModel(
    hostFor(fallback.store, fallback.dir, { mediaFetch }),
    session,
    fallback.store.foldMessages(session.id)
  );
  const text = first.flatMap((row) => row.parts).filter((part) => part.type === 'text').map((part) => part.text).join('\n');
  assert.match(text, new RegExp(`assetId=${audio.id}`));
  assert.match(text, /00:00\.000-00:01\.250/);
  assert.match(text, /hello from audio/);
  assert.equal(fetches, 1);
  const second = await prepareMessagesForModel(
    hostFor(fallback.store, fallback.dir, { mediaFetch }),
    fallback.store.getSession(session.id)!,
    fallback.store.foldMessages(session.id)
  );
  assert.equal(fetches, 1);
  assert.match(second.flatMap((row) => row.parts).map((part) => part.type === 'text' ? part.text : '').join('\n'), /hello from audio/);
  assert.equal(storedParts(fallback.store, session.id), before);
  const tagAfter = buildPreparedViewCacheTag(fallback.store, fallback.store.getSession(session.id)!, fallback.store.foldMessages(session.id));
  assert.notEqual(tagAfter, tagBefore);

  const missing = openStore(t, 'multimodal-rt-');
  const quiet = missing.store.createSession({ title: 'no-stt', mode: 'chat', agentId: 'general' });
  const quietAudio = await ingestMedia(missing.dir, missing.store, quiet.id, 'audio');
  missing.store.appendMessage(quiet.id, 'user', [{
    type: 'audio', assetId: quietAudio.id, mimeType: 'audio/wav', fileName: quietAudio.fileName, sizeBytes: quietAudio.sizeBytes
  }]);
  await assert.rejects(
    () => prepareMessagesForModel(hostFor(missing.store, missing.dir), quiet, missing.store.foldMessages(quiet.id)),
    (error: unknown) => error instanceof AudioSttNotConfiguredError
  );
});

test(`[AC:multimodal-chat-flow#AC-4] native video stays inline, ffmpeg fallback is cached, and a missing processor is not a watched video`, async (t) => {
  const native = openStore(t, 'multimodal-rt-');
  const nativeSession = useGemini(native.store, native.store.createSession({ title: 'video-native', mode: 'chat', agentId: 'general' }));
  const clip = await ingestMedia(native.dir, native.store, nativeSession.id, 'video');
  native.store.appendMessage(nativeSession.id, 'user', [{
    type: 'video', assetId: clip.id, mimeType: 'video/mp4', fileName: clip.fileName, sizeBytes: clip.sizeBytes
  }]);
  let nativeExecs = 0;
  const countingExec: MediaExecBinary = async () => {
    nativeExecs += 1;
    return { code: 0, stdout: '', stderr: '' };
  };
  const nativeView = await prepareMessagesForModel(
    hostFor(native.store, native.dir, { mediaExecBinary: countingExec }),
    nativeSession,
    native.store.foldMessages(nativeSession.id)
  );
  assert.equal(nativeExecs, 0);
  assert.equal(nativeView.flatMap((row) => row.parts).some((part) => part.type === 'video' && part.assetId === clip.id), true);

  const fallback = openStore(t, 'multimodal-rt-');
  const session = fallback.store.createSession({ title: 'video-fallback', mode: 'chat', agentId: 'general' });
  writeMediaSettings(fallback.store, { videoMaxKeyframes: 1, videoExtractAudio: false });
  const video = await ingestMedia(fallback.dir, fallback.store, session.id, 'video');
  fallback.store.appendMessage(session.id, 'user', [{
    type: 'video', assetId: video.id, mimeType: 'video/mp4', fileName: video.fileName, sizeBytes: video.sizeBytes
  }]);
  let execs = 0;
  const mediaExecBinary: MediaExecBinary = async (command, args) => {
    execs += 1;
    if (args[0] === '-version') return { code: 0, stdout: `${command} test`, stderr: '' };
    if (command === 'ffprobe') {
      return {
        code: 0,
        stdout: JSON.stringify({ format: { duration: '2' }, streams: [{ codec_type: 'video', codec_name: 'h264', width: 16, height: 16 }] }),
        stderr: ''
      };
    }
    await writeFile(args[args.length - 1]!, TINY_PNG);
    return { code: 0, stdout: '', stderr: '' };
  };
  const before = storedParts(fallback.store, session.id);
  const first = await prepareMessagesForModel(
    hostFor(fallback.store, fallback.dir, { mediaExecBinary }),
    session,
    fallback.store.foldMessages(session.id)
  );
  const body = first.flatMap((row) => row.parts);
  assert.match(body.filter((part) => part.type === 'text').map((part) => part.text).join('\n'), new RegExp(`assetId=${video.id}`));
  assert.match(body.filter((part) => part.type === 'text').map((part) => part.text).join('\n'), /timeline:/);
  assert.equal(body.some((part) => part.type === 'image'), true);
  const afterFirst = execs;
  assert.ok(afterFirst > 0);
  await prepareMessagesForModel(
    hostFor(fallback.store, fallback.dir, { mediaExecBinary }),
    session,
    fallback.store.foldMessages(session.id)
  );
  assert.equal(execs, afterFirst);
  assert.equal(storedParts(fallback.store, session.id), before);

  const missing: MediaExecBinary = async () => {
    throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
  };
  const uncached = openStore(t, 'multimodal-rt-');
  const plain = uncached.store.createSession({ title: 'no-ffmpeg', mode: 'chat', agentId: 'general' });
  const other = await ingestMedia(uncached.dir, uncached.store, plain.id, 'video');
  uncached.store.appendMessage(plain.id, 'user', [{ type: 'video', assetId: other.id, mimeType: 'video/mp4', fileName: other.fileName, sizeBytes: 8 }]);
  await assert.rejects(
    () => prepareMessagesForModel(hostFor(uncached.store, uncached.dir, { mediaExecBinary: missing }), plain, uncached.store.foldMessages(plain.id)),
    (error: unknown) => error instanceof VideoProcessorUnavailableError
  );
});

test(`[AC:multimodal-chat-flow#AC-4] hysteresis leaves the prefix under the low water mark and folds the oldest media above it without editing stored rows`, async (t) => {
  const { dir, store } = openStore(t, 'multimodal-rt-');
  let session = useGemini(store, store.createSession({ title: 'budget', mode: 'chat', agentId: 'general' }));
  const mb = 1024 * 1024;
  writeMediaSettings(store, { contextMediaLowWaterBytes: 4 * mb, contextMediaHighWaterBytes: 8 * mb, hotAudioTurns: 2, hotVideoTurns: 1 });
  const older = store.appendMessage(session.id, 'user', [{ type: 'audio', assetId: 'old-audio', mimeType: 'audio/wav', sizeBytes: 3 * mb, fileName: 'old.wav' }]);
  const newer = store.appendMessage(session.id, 'user', [{ type: 'audio', assetId: 'new-audio', mimeType: 'audio/wav', sizeBytes: mb, fileName: 'new.wav' }]);
  const before = storedParts(store, session.id);
  const calm = await prepareMessagesForModel(hostFor(store, dir), session, store.foldMessages(session.id));
  assert.equal(calm.find((row) => row.id === older.id)?.parts[0]?.type, 'audio');
  assert.equal(calm.find((row) => row.id === newer.id)?.parts[0]?.type, 'audio');
  writeMediaSettings(store, { contextMediaLowWaterBytes: mb, contextMediaHighWaterBytes: 2 * mb, hotAudioTurns: 1, hotVideoTurns: 1 });
  session = store.getSession(session.id)!;
  const folded = await prepareMessagesForModel(hostFor(store, dir), session, store.foldMessages(session.id));
  const oldText = folded.find((row) => row.id === older.id)?.parts.map((part) => part.type === 'text' ? part.text : '').join('\n') ?? '';
  assert.match(oldText, /old-audio/);
  assert.match(oldText, /不要假装听过/);
  assert.equal(folded.find((row) => row.id === newer.id)?.parts[0]?.type, 'audio');
  assert.equal(storedParts(store, session.id), before);
});

test('[AC:multimodal-chat-flow#AC-4] a native history fold uses the current STT variants even when stale variants were touched later', async (t) => {
  const { dir, store } = openStore(t, 'multimodal-fold-variant-');
  const session = useGemini(store, store.createSession({ title: 'variant fold', mode: 'chat', agentId: 'general' }));
  const mb = 1024 * 1024;
  const settings = writeMediaSettings(store, {
    sttBaseUrl: 'https://stt.test/v1', sttApiKey: 'current-key', sttLanguage: 'en',
    contextMediaLowWaterBytes: mb, contextMediaHighWaterBytes: 2 * mb
  });
  const { audio, video, parts } = await appendAudioVideo(dir, store, session.id);
  store.db.prepare(`UPDATE attachments SET size_bytes = ? WHERE id IN (?, ?)`).run(2 * mb, audio.id, video.id);
  store.appendMessage(session.id, 'user', [{ type: 'text', text: 'Continue from the media history.' }]);
  for (const [key, label] of [['current-key', 'current'], ['old-key', 'stale']]) {
    const variantSettings = { ...settings, sttApiKey: key };
    store.upsertMediaDerivation(newMediaDerivationRecord({
      sessionId: session.id, sha256: audio.sha256!, kind: 'audio_stt',
      variantKey: audioSttVariantKey(variantSettings, variantSettings.sttBaseUrl, key),
      sizeBytes: 0, payloadJson: JSON.stringify({ text: `${label} audio transcript` })
    }));
    store.upsertMediaDerivation(newMediaDerivationRecord({
      sessionId: session.id, sha256: video.sha256!, kind: 'video_bundle',
      variantKey: videoBundleVariantKey(variantSettings, session.id), sizeBytes: 0,
      payloadJson: JSON.stringify({ durationMs: 100, keyframes: [], hasAudio: true, transcript: { text: `${label} video summary` } })
    }));
  }
  const messages = store.foldMessages(session.id);
  const host = hostFor(store, dir);
  const snapshot = store.listMediaDerivationsForSession(session.id);
  for (const readOnly of [true, false]) {
    const view = await prepareMessagesForModel(host, session, messages, { readOnly, env: {} });
    const text = view.flatMap(row => row.parts).flatMap(part => part.type === 'text' ? [part.text] : []).join('\n');
    assert.match(text, /current audio transcript/);
    assert.match(text, /current video summary/);
    assert.doesNotMatch(text, /stale/);
    if (readOnly) assert.deepEqual(store.listMediaDerivationsForSession(session.id), snapshot);
  }
  assert.deepEqual(store.foldMessages(session.id)[0]?.parts.slice(1), parts);
});

test('[AC:multimodal-chat-flow#AC-3] oversized native Qwen audio takes STT and cannot be read as inline data', async (t) => {
  const { dir, store } = openStore(t, 'multimodal-inline-limit-');
  upsertProvider(store, {
    name: 'Omni', kind: 'openai-compatible', baseUrl: 'https://omni.test/v1', apiKey: 'test-key',
    mediaProfile: 'qwen-omni', models: [{ id: 'omni', enabled: true }]
  });
  const session = store.createSession({ title: 'oversized omni audio', mode: 'chat', agentId: 'general' });
  const cap = 512 * 1024;
  writeMediaSettings(store, { geminiInlineMaxBytes: cap });
  const audio = await ingestMedia(dir, store, session.id, 'audio');
  const part = { type: 'audio' as const, assetId: audio.id, mimeType: 'audio/wav', sizeBytes: audio.sizeBytes };
  store.db.prepare('UPDATE attachments SET size_bytes = ? WHERE id = ?').run(cap + 1, audio.id);
  store.appendMessage(session.id, 'user', [part]);
  const mediaFetch = t.mock.fn<typeof fetch>(async () => Response.json({ text: 'oversized audio was transcribed' }));
  const view = await prepareMessagesForModel(hostFor(store, dir, { mediaFetch }), session, store.foldMessages(session.id), { env: {} });
  assert.match(JSON.stringify(view), /oversized audio was transcribed/);
  assert.equal(view.flatMap(row => row.parts).some(item => item.type === 'audio'), false);
  assert.equal(mediaFetch.mock.calls.length, 1);
  await assert.rejects(resolveStoredMediaDataUrl({ store, stateDir: dir }, part, session.id), /inline|内联/i);
  store.db.prepare('UPDATE attachments SET size_bytes = ? WHERE id = ?').run(audio.sizeBytes, audio.id);
  await truncate(join(dir, audio.localRelPath!), cap + 1);
  await assert.rejects(resolveStoredMediaDataUrl({ store, stateDir: dir }, part, session.id), /inline|内联/i);
});

test('[AC:multimodal-chat-flow#AC-3] cancelling audio projection aborts the STT request without saving a derivation', async (t) => {
  const { dir, store } = openStore(t, 'multimodal-projection-abort-');
  const session = store.createSession({ title: 'abort audio', mode: 'chat', agentId: 'general' });
  const audio = await ingestMedia(dir, store, session.id, 'audio');
  store.appendMessage(session.id, 'user', [{ type: 'audio', assetId: audio.id, mimeType: audio.mimeType! }]);
  writeMediaSettings(store, { sttBaseUrl: 'https://stt.test/v1', sttApiKey: 'test-key' });
  const controller = new AbortController();
  const cancelled = new Error('cancel the media projection');
  const mediaFetch = t.mock.fn<typeof fetch>(async (_url, init) => {
    assert.equal(init?.signal, controller.signal);
    controller.abort(cancelled);
    return Response.json({ text: 'must never be cached' });
  });
  await assert.rejects(projectMediaForModel(
    hostFor(store, dir, { mediaFetch }), session, store.foldMessages(session.id), {}, { signal: controller.signal }
  ), cancelled);
  assert.equal(mediaFetch.mock.calls.length, 1);
  assert.deepEqual(store.listMediaDerivationsForSession(session.id), []);
});

test('[AC:multimodal-chat-flow#AC-4] cancelling a text fallback aborts its in-flight candidate STT request', async (t) => {
  const stateDir = createTempDir(t, 'multimodal-fallback-abort-');
  const runtime = new RawAgentRuntime({ stateDir, repoRoot: stateDir });
  t.after(() => runtime.destroy());
  const { store } = runtime;
  const session = useGemini(store, runtime.createChatSession({ title: 'abort candidate transcription' }));
  upsertProvider(store, {
    name: 'Text backup', kind: 'openai-compatible', baseUrl: 'https://backup.test/v1', apiKey: 'test-key',
    models: [{ id: 'text-backup', enabled: true, inputModalities: ['text'] }]
  });
  writeMediaSettings(store, { sttBaseUrl: 'https://stt.test/v1', sttApiKey: 'test-key' });
  const audio = await ingestMedia(stateDir, store, session.id, 'audio');
  store.appendMessage(session.id, 'user', [{ type: 'audio', assetId: audio.id, mimeType: audio.mimeType! }]);
  const controller = new AbortController();
  const hosts: string[] = [];
  let sttAborted = false;
  t.mock.method(globalThis, 'fetch', async (target: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(target));
    hosts.push(url.hostname);
    if (url.hostname === 'generativelanguage.googleapis.com') {
      return Response.json({ error: { message: 'Service Unavailable' } }, { status: 503, headers: { 'retry-after': '121' } });
    }
    assert.equal(url.hostname, 'stt.test');
    controller.abort();
    sttAborted = init?.signal?.aborted === true;
    return Response.json({ text: 'must never be cached or sent' });
  });
  await runtime.runSession(session.id, { signal: controller.signal });
  assert.deepEqual([...new Set(hosts)], ['generativelanguage.googleapis.com', 'stt.test']);
  assert.equal(sttAborted, true);
  assert.deepEqual(store.listMediaDerivationsForSession(session.id), []);
});

test('[AC:bot-dual-compact#AC-2] Bot compaction serializes media metadata without inline sources', async (t) => {
  const { dir, store } = openStore(t, 'multimodal-summary-');
  const session = store.createSession({
    title: 'Bot media history', mode: 'chat', agentId: 'general',
    metadata: { canonicalBotChat: true, botId: 'summary-bot' }
  });
  const source = { type: 'base64' as const, data: 'cHJpdmF0ZS1wYXlsb2Fk' };
  const media = store.appendMessage(session.id, 'user', [
    { type: 'image', assetId: 'historic-image', mimeType: 'image/png', source },
    { type: 'audio', assetId: 'historic-audio', mimeType: 'audio/wav', durationMs: 125, source },
    { type: 'video', assetId: 'historic-video', mimeType: 'video/mp4', durationMs: 350, source }
  ]);
  store.appendMessage(session.id, 'assistant', [{ type: 'text', text: 'Earlier media discussion.' }]);
  store.appendMessage(session.id, 'user', [{ type: 'text', text: 'Latest question.' }]);
  store.appendMessage(session.id, 'assistant', [{ type: 'text', text: 'Latest response.' }]);
  const completeText = t.mock.fn<NonNullable<ModelAdapter['completeText']>>(async () => 'Media summary');
  const result = await autoCompactSession({
    store, stateDir: dir, extensionRegistry: createExtensionRegistry(), turnShapeBySession: new Map(),
    emitTrace() {}, prepareMessagesForModel: async (_session, rows) => rows,
    modelAdapter: {
      name: 'summary', runTurn: async () => { throw new Error('unexpected turn'); },
      summarizeMessages: async () => { throw new Error('unexpected adapter method'); }, completeText
    }
  }, {
    session, stateDir: dir, repoRoot: dir,
    agent: { id: 'general', name: 'General', role: 'assistant', instructions: '', capabilities: [] }
  }, { force: true, keepRecent: 1 });
  assert.ok(result.replaced);
  assert.equal(completeText.mock.calls.length, 1);
  const input = JSON.parse(completeText.mock.calls[0]!.arguments[0].user);
  const inputParts = input.history.find((row: SessionMessage) => row.id === media.id)?.parts;
  assert.deepEqual(inputParts, [
    { type: 'image', assetId: 'historic-image', mimeType: 'image/png' },
    { type: 'audio', assetId: 'historic-audio', mimeType: 'audio/wav', durationMs: 125 },
    { type: 'video', assetId: 'historic-video', mimeType: 'video/mp4', durationMs: 350 }
  ]);
  assert.deepEqual(store.readHistoryById(session.id, media.id)?.parts, media.parts);
});

test(`[AC:multimodal-chat-flow#AC-5] view cache tag changes with the model, quotes and forks keep media refs, read_file guides binaries, and media URLs stay in-session`, async (t) => {
  const { dir, store } = openStore(t, 'multimodal-rt-');
  const session = store.createSession({ title: 'refs', mode: 'chat', agentId: 'general' });
  const beforeTag = buildPreparedViewCacheTag(store, session, []);
  const routed = useGemini(store, session);
  const afterTag = buildPreparedViewCacheTag(store, routed, []);
  assert.notEqual(afterTag, beforeTag);
  assert.match(afterTag, /gemini-native/);
  assert.match(afterTag, /gemini-test/);

  const quoted = message(routed.id, 'bot-1', 'assistant', [{
    type: 'audio',
    assetId: 'quoted-audio',
    mimeType: 'audio/wav',
    fileName: 'quote.wav',
    sizeBytes: 9,
    source: { type: 'base64', data: 'AQID' }
  }, {
    type: 'video',
    assetId: 'quoted-video',
    mimeType: 'video/mp4',
    fileName: 'quote.mp4',
    sizeBytes: 9,
    source: { type: 'base64', data: 'AQID' }
  }]);
  const ask = message(routed.id, 'user-1', 'user', [{ type: 'text', text: 'what was that?' }], { messageId: 'bot-1', excerpt: 'clip' });
  const embedded = embedReplyQuotes([quoted, ask]);
  const userParts = embedded[1]!.parts;
  const quotedAudio = userParts.find((part) => part.type === 'audio');
  const quotedVideo = userParts.find((part) => part.type === 'video');
  assert.equal(quotedAudio && 'assetId' in quotedAudio ? quotedAudio.assetId : '', 'quoted-audio');
  assert.equal(quotedVideo && 'assetId' in quotedVideo ? quotedVideo.assetId : '', 'quoted-video');
  assert.equal(quotedAudio && 'source' in quotedAudio ? quotedAudio.source : undefined, undefined);
  assert.equal(quotedVideo && 'source' in quotedVideo ? quotedVideo.source : undefined, undefined);
  const viewed = await prepareMessagesForModel(hostFor(store, dir), routed, [quoted, ask]);
  assert.equal(viewed.flatMap((row) => row.parts).some((part) => part.type === 'audio' && part.assetId === 'quoted-audio'), true);
  assert.equal(viewed.flatMap((row) => row.parts).some((part) => part.type === 'video' && part.assetId === 'quoted-video'), true);

  const opened = forkOpeningParts('continue', quoted.parts);
  const forkedAudio = opened.find((part) => part.type === 'audio');
  const forkedVideo = opened.find((part) => part.type === 'video');
  assert.equal(forkedAudio?.type === 'audio' ? forkedAudio.fileName : '', 'quote.wav');
  assert.equal(forkedAudio?.type === 'audio' ? forkedAudio.sizeBytes : 0, 9);
  assert.equal(forkedAudio && 'source' in forkedAudio ? forkedAudio.source : undefined, undefined);
  assert.equal(forkedVideo?.type === 'video' ? forkedVideo.fileName : '', 'quote.mp4');
  assert.equal(forkedVideo && 'source' in forkedVideo ? forkedVideo.source : undefined, undefined);

  const sheet = store.createImageAsset({
    id: 'sheet-rt',
    sessionId: routed.id,
    sha256: 'b'.repeat(64),
    mimeType: 'image/png',
    sourceType: 'contact_sheet',
    localRelPath: 'images/sheet-rt.png',
    sizeBytes: 128,
    derivedFromIds: [],
    retentionTier: 'warm',
    kind: 'contact_sheet',
    lastAccessAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z'
  });
  const summarized = store.updateSession(routed.id, {
    metadata: { ...store.getSession(routed.id)!.metadata, imageWarmContactAssetId: sheet.id, imageVisualSummary: 'sheet summary stays stable' }
  });
  const sheetView = await prepareMessagesForModel(hostFor(store, dir), summarized, [ask]);
  const sheetText = sheetView.flatMap((row) => row.parts).filter((part) => part.type === 'text').map((part) => part.text).join('\n');
  assert.match(sheetText, /sheet summary stays stable/);
  assert.equal(sheetText.split('sheet summary stays stable').length, 2);

  const audio = await ingestMedia(dir, store, routed.id, 'audio');
  const other = store.createSession({ title: 'other', mode: 'chat', agentId: 'general' });
  const part = { type: 'audio' as const, assetId: audio.id, mimeType: 'audio/wav' };
  const same = await resolveStoredMediaDataUrl({ store, stateDir: dir }, part, routed.id);
  assert.match(same ?? '', /^data:audio\/wav;base64,/);
  assert.equal(await resolveStoredMediaDataUrl({ store, stateDir: dir }, part, other.id), undefined);
  const refs = mediaPartsForAttachmentRefs(store, [{ id: audio.id }]);
  assert.equal(refs[0]?.type, 'audio');
  assert.equal(refs[0] && 'fileName' in refs[0] ? refs[0].fileName : '', audio.fileName);
  assert.equal(refs[0] && 'sizeBytes' in refs[0] ? refs[0].sizeBytes : 0, audio.sizeBytes);

  await writeFile(join(dir, 'shot.png'), TINY_PNG);
  await writeFile(join(dir, 'talk.wav'), Buffer.from('RIFFxxxxWAVE'));
  await writeFile(join(dir, 'clip.mp4'), Buffer.from('0000ftypisom'));
  const read = createBuiltinTools({}).find((tool) => tool.name === 'read_file');
  const context = { repoRoot: dir, stateDir: dir, workspaceRoot: dir, agent: { id: 'general' }, session: { id: routed.id } };
  const image = await read.execute(context, { path: 'shot.png' });
  const sound = await read.execute(context, { path: 'talk.wav' });
  const movie = await read.execute(context, { path: 'clip.mp4' });
  assert.match(image.content, /vision_analyze/);
  assert.match(image.content, /read_chat_attachment/);
  assert.equal(image.content.includes(TINY_PNG.toString('utf8')), false);
  assert.match(sound.content, /read_chat_attachment/);
  assert.match(movie.content, /vision_analyze/);
  assert.match(movie.content, /read_chat_attachment/);
});
