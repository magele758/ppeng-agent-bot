import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { AttachmentIngestService } from '../dist/ingestion/attachment-ingest-service.js';
import { createLogger } from '../dist/logger.js';
import { audioSttVariantKey, AudioSttNotConfiguredError } from '../dist/media/audio-stt.js';
import { newMediaDerivationRecord } from '../dist/media/cache-port.js';
import { writeMediaSettings } from '../dist/media/settings.js';
import { videoBundleVariantKey, VideoProcessorUnavailableError, type MediaExecBinary } from '../dist/media/video-processor.js';
import { writeModelFallbackSettings } from '../dist/model/fallback-chain.js';
import { PromptBuilder } from '../dist/model/prompt-builder.js';
import { publicProvider, setCatalogDefaultRef, upsertProvider } from '../dist/model/provider-catalog.js';
import { resolveBotPrincipal } from '../dist/bots/bot-identity.js';
import { forkOpeningParts } from '../dist/bots/fork-inheritance.js';
import { embedReplyQuotes } from '../dist/reply-quote.js';
import { RawAgentRuntime } from '../dist/runtime.js';
import { buildPreparedViewCacheTag, resolveStoredMediaDataUrl } from '../dist/runtime/l5-bindings.js';
import { mediaPartsForAttachmentRefs } from '../dist/runtime/session-facade.js';
import { previewSessionContextStack } from '../dist/session/context-stack.js';
import { SqliteStateStore } from '../dist/storage.js';
import { createBuiltinTools } from '../dist/tools/builtin-tools.js';
import { prepareMessagesForModel, type PrepareViewHost } from '../dist/turn/prepare-view.js';
import type { ModelAdapter, SessionMessage, SessionRecord } from '../dist/types.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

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
  const body = Buffer.from(kind === 'audio' ? 'RIFFxxxxWAVE' : 'video-bytes');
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

function mockGeminiReply(text: string, streamed: boolean) {
  const answer = { candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }] };
  if (!streamed) return Response.json(answer);
  return new Response(`data: ${JSON.stringify(answer)}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
}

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
      t.mock.method(globalThis, 'fetch', async (target: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(target));
        if (url.hostname === 'stt.test') return Response.json({ text: 'derived recording' });
        if (url.hostname === 'generativelanguage.googleapis.com') {
          primaryBodies.push(String(init?.body));
          return Response.json({ error: { message: 'Service Unavailable' } }, { status: 503, headers: { 'retry-after': '121' } });
        }
        assert.equal(url.hostname, 'backup.test');
        backupBodies.push(String(init?.body));
        if (JSON.parse(String(init?.body)).stream) {
          const chunk = { id: 'chat-1', choices: [{ index: 0, delta: { content: 'backup answer' }, finish_reason: 'stop' }] };
          return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
            headers: { 'content-type': 'text/event-stream' }
          });
        }
        return Response.json({
          id: 'chat-1', choices: [{ index: 0, message: { role: 'assistant', content: 'backup answer' }, finish_reason: 'stop' }]
        });
      });
      await runtime.runSession(preferred.id);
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
