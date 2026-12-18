import assert from 'node:assert/strict';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { encodePcm16ToWav, transcribeAudioBuffer } from '../dist/media/audio-stt.js';
import { readModelCatalog, setCatalogDefaultRef, upsertProvider, writeModelCatalog } from '../dist/model/provider-catalog.js';
import { buildVoiceMediaSummary } from '../dist/realtime-voice/media-context.js';
import { runWithSecretRefs } from '../dist/secrets/secret-vault.js';
import { SqliteStateStore } from '../dist/storage.js';
import { resolveProjectionSttFallback } from '../dist/turn/media-projection.js';

const fallbackProvider = { baseUrl: 'https://voice.example.test/v1/', apiKey: 'voice-test-key', model: 'voice-stt' };
const fixtureDate = '2026-12-18T00:00:00.000Z';

function openStore(t: TestContext): SqliteStateStore {
  const store = new SqliteStateStore(join(createTempDir(t, 'voice-media-'), 'runtime.sqlite'));
  t.after(() => store.db.close());
  return store;
}

test('writes a mono PCM16 RIFF/WAV header and preserves the samples [AC:realtime-agent-v2#AC-1]', () => {
  const pcm = Buffer.from([0x00, 0x80, 0xff, 0x7f, 0x01, 0x00]);
  const wav = encodePcm16ToWav(pcm);
  assert.equal(wav.length, 44 + pcm.length);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.readUInt32LE(4), wav.length - 8);
  assert.equal(wav.toString('ascii', 8, 16), 'WAVEfmt ');
  assert.equal(wav.readUInt32LE(16), 16);
  assert.equal(wav.readUInt16LE(20), 1);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 24_000);
  assert.equal(wav.readUInt32LE(28), 48_000);
  assert.equal(wav.readUInt16LE(32), 2);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.toString('ascii', 36, 40), 'data');
  assert.equal(wav.readUInt32LE(40), pcm.length);
  assert.deepEqual(wav.subarray(44), pcm);
});

test('downsamples 24 kHz PCM before writing a 16 kHz WAV [AC:realtime-agent-v2#AC-1]', () => {
  const pcm = Buffer.alloc(480);
  for (let offset = 0; offset < pcm.length; offset += 2) pcm.writeInt16LE(-1200, offset);
  const wav = encodePcm16ToWav(pcm, 16_000);
  assert.equal(wav.readUInt32LE(24), 16_000);
  assert.equal(wav.readUInt32LE(28), 32_000);
  assert.equal(wav.readUInt32LE(40), 320);
  assert.equal(wav.length, 44 + 320);
  for (let offset = 44; offset < wav.length; offset += 2) assert.equal(wav.readInt16LE(offset), -1200);
});

test('sends microphone audio as an in-memory multipart STT request [AC:realtime-agent-v2#AC-1]', async () => {
  const wav = encodePcm16ToWav(Buffer.from([0x01, 0x00]));
  const fetchFn: typeof fetch = async (url, request) => {
    assert.equal(String(url), 'https://voice.example.test/v1/audio/transcriptions');
    assert.equal(request?.method, 'POST');
    assert.equal(new Headers(request?.headers).get('authorization'), 'Bearer voice-test-key');
    assert.ok(request?.body instanceof FormData);
    assert.equal(request.body.get('model'), 'voice-stt');
    assert.equal(request.body.get('response_format'), 'json');
    const file = request.body.get('file');
    assert.ok(file instanceof File);
    assert.equal(file.type, 'audio/wav');
    assert.equal(file.name, 'call-segment.wav');
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), wav);
    return Response.json({ text: '  请记录会议重点。  ' });
  };
  assert.deepEqual(await transcribeAudioBuffer(wav, { fallbackProvider, filename: 'call-segment.wav', fetchFn }), {
    ok: true, text: '请记录会议重点。'
  });
});

test('returns an empty transcript on missing configuration or network failure [AC:realtime-agent-v2#AC-1]', async () => {
  const pcm = Buffer.alloc(2);
  let calls = 0;
  const fetchFn: typeof fetch = async () => {
    calls++;
    throw new Error(`network failure with ${fallbackProvider.apiKey}`);
  };
  for (const options of [
    {},
    { fallbackProvider: { baseUrl: 'https://voice.example.test/v1' } },
    { fallbackProvider, settings: { sttBaseUrl: 'https://custom.example.test/v1' } }
  ]) {
    const result = await transcribeAudioBuffer(pcm, { ...options, fetchFn });
    assert.equal(result.ok, false);
    assert.equal(result.text, '');
    assert.ok(result.error);
  }
  assert.equal(calls, 0);
  const failed = await transcribeAudioBuffer(pcm, { fallbackProvider, fetchFn });
  assert.equal(calls, 1);
  assert.equal(failed.ok, false);
  assert.equal(failed.text, '');
  assert.ok(failed.error);
  assert.ok(!failed.error.includes(fallbackProvider.apiKey));
});

test('honors dedicated STT settings and handles invalid upstream replies [AC:realtime-agent-v2#AC-1]', async () => {
  const settings = {
    sttBaseUrl: 'https://custom.example.test/v1', sttApiKey: 'dedicated-key', sttModel: 'whisper-1', sttLanguage: 'zh'
  };
  const fetchFn: typeof fetch = async (url, request) => {
    assert.equal(String(url), 'https://custom.example.test/v1/audio/transcriptions');
    assert.equal(new Headers(request?.headers).get('authorization'), 'Bearer dedicated-key');
    assert.ok(request?.body instanceof FormData);
    assert.equal(request.body.get('model'), 'whisper-1');
    assert.equal(request.body.get('language'), 'zh');
    return new Response('not a JSON transcript');
  };
  const result = await transcribeAudioBuffer(Buffer.alloc(2), { settings, fallbackProvider, fetchFn });
  assert.equal(result.ok, false);
  assert.equal(result.text, '');
  assert.match(result.error ?? '', /not JSON/i);
});

test('shadow STT times out during body reads and forwards caller aborts [AC:realtime-agent-v2#AC-1]', { timeout: 2000 }, async (t) => {
  const pcm = Buffer.alloc(2);
  const keepAlive = setInterval(() => {}, 200);
  t.after(() => clearInterval(keepAlive));
  const fetchFn: typeof fetch = async () => new Response(new ReadableStream({ start() {} }));
  const timeout = await transcribeAudioBuffer(pcm, { fallbackProvider, timeoutMs: 25, fetchFn });
  assert.equal(timeout.ok, false);
  assert.equal(timeout.text, '');
  assert.match(timeout.error ?? '', /tim(e|ed)\s*out|timeout/i);

  const controller = new AbortController();
  let requestSignal: AbortSignal | null | undefined;
  const started = Promise.withResolvers<void>();
  const aborted = transcribeAudioBuffer(pcm, {
    fallbackProvider,
    signal: controller.signal,
    fetchFn: async (_url, request) => {
      requestSignal = request?.signal;
      started.resolve();
      await delay(100, null, { signal: requestSignal ?? undefined });
      return Response.json({ text: 'too late' });
    }
  });
  await started.promise;
  controller.abort();
  assert.ok(requestSignal?.aborted);
  const result = await aborted;
  assert.equal(result.ok, false);
  assert.equal(result.text, '');
  assert.ok(result.error);
});

test('inherits only the usable default OpenAI-compatible provider for turn STT [AC:realtime-agent-v2#AC-2]', (t) => {
  const store = openStore(t);
  assert.equal(resolveProjectionSttFallback(store, ''), undefined);
  const openai = upsertProvider(store, {
    kind: 'openai-compatible', name: 'Default Chat', baseUrl: 'https://llm.example.test/v1', apiKey: 'test-key',
    models: [{ id: 'chat', enabled: true }]
  });
  const other = upsertProvider(store, {
    kind: 'anthropic-compatible', name: 'Other', baseUrl: 'https://llm.other.test/v1', apiKey: 'other-key',
    models: [{ id: 'chat', enabled: true }]
  });
  setCatalogDefaultRef(store, { providerId: other.id, modelId: 'chat' });
  assert.equal(resolveProjectionSttFallback(store, ''), undefined);
  setCatalogDefaultRef(store, { providerId: openai.id, modelId: 'chat' });
  assert.deepEqual(resolveProjectionSttFallback(store, '  '), {
    baseUrl: 'https://llm.example.test/v1', apiKey: 'test-key'
  });
  assert.equal(resolveProjectionSttFallback(store, 'https://explicit.example.test/v1'), undefined);
  const catalog = readModelCatalog(store);
  writeModelCatalog(store, { ...catalog, providers: [{ ...openai, apiKey: '  ' }] });
  assert.equal(resolveProjectionSttFallback(store, ''), undefined);
});

function makeVoiceRuntime(store: SqliteStateStore) {
  return {
    store,
    getSession: store.getSession.bind(store),
    listSessionAttachments: store.listAttachmentsForSession.bind(store)
  };
}

test('projects visible image descriptions and cached audio and video without leaking secrets [AC:realtime-agent-v2#AC-2]', async (t) => {
  const store = openStore(t);
  const { id: sessionId } = store.createSession({ title: 'media', mode: 'chat', agentId: 'general' });
  const secret = 'shadow-test+secret/1234';
  store.updateSession(sessionId, { metadata: { imageVisualSummary: `架构图中的网关 ${secret}` } });
  const attachments = [
    { id: 'voice', fileName: 'interview.wav', kind: 'audio', mimeType: 'audio/wav' },
    { id: 'video', fileName: 'demo.mp4', kind: 'video', mimeType: 'video/mp4' },
    { id: 'draft', fileName: 'private-draft.wav', kind: 'audio', mimeType: 'audio/wav' }
  ];
  for (const row of attachments) {
    store.createAttachment({
      ...row, kind: row.kind as Parameters<SqliteStateStore['createAttachment']>[0]['kind'], sessionId,
      sourceType: 'upload', sizeBytes: 128, status: 'ready', sha256: row.id, createdAt: fixtureDate
    });
  }
  store.appendMessage(sessionId, 'user', [
    { type: 'text', text: '', attachmentRefs: attachments.slice(0, 2).map(({ id, fileName }) => ({ id, name: fileName })) },
    { type: 'image', assetId: 'diagram', mimeType: 'image/png', alt: 'image of the gateway' },
    { type: 'audio', assetId: 'voice', mimeType: 'audio/wav' },
    { type: 'video', assetId: 'video', mimeType: 'video/mp4' }
  ]);
  const cached = [
    { sha256: 'voice', kind: 'audio_stt', payload: { text: `Audio transcript ${secret}`, model: 'whisper-1' } },
    { sha256: 'video', kind: 'video_bundle', payload: {
      keyframes: [{ imageAssetId: 'frame-1', tSec: 1.5 }], durationMs: 3000, width: 640, height: 360, hasAudio: true,
      transcript: { text: `视频音轨说先打开设置 ${secret}`, model: 'whisper-1' }
    } },
    { sha256: 'draft', kind: 'audio_stt', payload: { text: 'private draft contents' } }
  ].map(({ payload, ...row }) => ({ ...row, sessionId, payloadJson: JSON.stringify(payload), lastAccessedAt: fixtureDate }));
  const runtime = makeVoiceRuntime(store);
  const listMediaDerivationsForSession = (id: string) => {
    assert.equal(id, sessionId);
    return cached;
  };
  Object.assign(runtime.store, { listMediaDerivationsForSession });
  const before = store.listMessages(sessionId);
  const summary = await runWithSecretRefs({ VOICE_TEST_SECRET: secret }, () => buildVoiceMediaSummary(runtime, sessionId));
  assert.match(summary, /架构图中的网关/);
  assert.match(summary, /image of the gateway/);
  assert.match(summary, /interview\.wav/);
  assert.match(summary, /Audio transcript/);
  assert.match(summary, /demo\.mp4/);
  assert.match(summary, /640\s*[×x]\s*360|1\.5s|00:01\.500/);
  assert.match(summary, /视频音轨说先打开设置/);
  assert.ok(!summary.includes(secret));
  assert.match(summary, /\[REDACTED:VOICE_TEST_SECRET\]/);
  assert.doesNotMatch(summary, /private-draft|private draft contents/);
  assert.ok(summary.length <= 1200);
  assert.ok(buildVoiceMediaSummary(runtime, sessionId, { maxChars: 65 }).length <= 65);
  assert.equal(buildVoiceMediaSummary(runtime, sessionId, { maxChars: 0 }), '');
  assert.deepEqual(store.listMessages(sessionId), before);
});

test('returns an empty media context for a text-only or unknown session [AC:realtime-agent-v2#AC-2]', (t) => {
  const store = openStore(t);
  const { id } = store.createSession({ title: 'no media', mode: 'chat', agentId: 'general' });
  store.appendMessage(id, 'user', [{ type: 'text', text: 'what is the weather?' }]);
  const runtime = makeVoiceRuntime(store);
  assert.equal(buildVoiceMediaSummary(runtime, id), '');
  assert.equal(buildVoiceMediaSummary(runtime, 'missing'), '');
});
