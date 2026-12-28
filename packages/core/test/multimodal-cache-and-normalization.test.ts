import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { detectImageIntegrityError, ingestImageAsset } from '../dist/image-assets.js';
import { readModelCatalog, setCatalogDefaultRef, upsertProvider, writeModelCatalog } from '../dist/model/provider-catalog.js';
import { SqliteStateStore } from '../dist/storage.js';
import { ensureMediaDerivationSchema } from '../dist/stores/media-derivation-store.js';
import {
  AudioSttNotConfiguredError,
  GEMINI_MULTIPART_FALLBACK_MAX_BYTES,
  ImageIntegrityRejectedError,
  MAX_STT_RESPONSE_BYTES,
  MAX_STT_UPLOAD_BYTES,
  VIDEO_AUDIO_EXTRACT_MAX_BYTES,
  VIDEO_DERIVATION_SESSION_BUDGET_BYTES,
  VideoContainerRejectedError,
  VideoProcessorUnavailableError,
  assertVideoContainerAllowed,
  audioSttVariantKey,
  audioTranscriptionUrl,
  clearMediaToolProbeCache,
  defaultMediaSettings,
  execMediaBinary,
  geminiFileStatusUrl,
  geminiFileVariantKey,
  geminiUploadUrl,
  hasVideoContainerMagic,
  imageNormalizeVariantKey,
  isSttConfigured,
  normalizeImageForModel,
  probeMediaTools,
  processVideoForFallback,
  readMediaSettings,
  redactMediaSettings,
  resolveAudioSttEndpoint,
  resolveDefaultSttFallbackEndpoint,
  sttCacheFingerprint,
  transcribeAudioFile,
  uploadOrReuseGeminiFile,
  validateImageIntegrity,
  videoBundleVariantKey,
  writeMediaSettings,
  type MediaDerivationRecord,
  type MediaExecBinary
} from '../dist/media/index.js';

const MINIMAL_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c626000000002000198e195280000000049454e44ae426082',
  'hex'
);

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    let c = (crc ^ byte) & 0xff;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** 4x4 PNG: structurally valid, but under the 8px / 512px send floor. */
function tinyPng(): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(4, 0);
  ihdr.writeUInt32BE(4, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.concat([
    Buffer.from([0]),
    Buffer.from([10, 20, 30, 10, 20, 30, 10, 20, 30, 10, 20, 30])
  ]);
  const raw = Buffer.concat([row, row, row, row]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function fakeIsoBmff(box: 'ftyp' | 'moov' | 'mdat' = 'ftyp'): Buffer {
  const buf = Buffer.alloc(16);
  buf.writeUInt32BE(16, 0);
  buf.write(box, 4);
  buf.write('isom', 8);
  return buf;
}

function assertFileProtocolOnly(args: string[]): void {
  const index = args.indexOf('-protocol_whitelist');
  assert.ok(index >= 0, args.join(' '));
  assert.equal(args[index + 1], 'file');
  const formatAt = args.indexOf('-f');
  assert.ok(formatAt >= 0 && formatAt < args.indexOf(args[args.length - 1] ?? ''), args.join(' '));
  assert.equal(args[formatAt + 1], 'mov,mp4,m4a,3gp,3g2,mj2');
  assert.equal(args.includes('http'), false);
  assert.equal(args.includes('https'), false);
  assert.equal(args.includes('concat'), false);
  assert.equal(args.includes('subfile'), false);
  assert.equal(args.includes('crypto'), false);
}

function openStore(t: test.TestContext) {
  const stateDir = createTempDir(t, 'multimodal-cache-');
  const store = new SqliteStateStore(join(stateDir, 'state.sqlite'));
  t.after(() => {
    try { store.db.close(); } catch { /* already closed */ }
  });
  const session = store.createSession({ title: 'media', mode: 'chat', agentId: 'general' });
  return { stateDir, store, session };
}

function seedDerivation(
  store: SqliteStateStore,
  stateDir: string,
  sessionId: string,
  sha: string,
  rel: string,
  sizeBytes: number,
  expiresAt?: string
): MediaDerivationRecord {
  const abs = join(stateDir, rel);
  mkdirSync(dirname(abs), { recursive: true });
  if (!existsSync(abs)) writeFileSync(abs, Buffer.from(`bytes:${sha}`));
  return store.upsertMediaDerivation({
    id: '',
    sessionId,
    sha256: sha,
    kind: 'image_normalized',
    variantKey: `v-${sha.slice(0, 12)}`,
    payloadJson: '{}',
    localRelPath: rel,
    sizeBytes,
    createdAt: new Date().toISOString(),
    lastAccessedAt: new Date().toISOString(),
    expiresAt
  });
}

test('毒图与截断图片在发送前被拦截，完整小图仍可入库 [AC:multimodal-chat-flow#AC-1]', async (t) => {
  const { stateDir, store, session } = openStore(t);
  const samples: Array<{ mime: string; buffer: Buffer; code: string }> = [
    { mime: 'image/png', buffer: Buffer.alloc(0), code: 'empty' },
    { mime: 'image/png', buffer: Buffer.from('not-an-image'), code: 'bad_magic' },
    { mime: 'image/png', buffer: Buffer.concat([MINIMAL_PNG.subarray(0, 20), Buffer.from([1, 2, 3])]), code: 'truncated' },
    { mime: 'image/jpeg', buffer: Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x11]), code: 'truncated' },
    { mime: 'image/png', buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), code: 'mime_mismatch' },
    {
      mime: 'image/webp',
      buffer: (() => {
        const webp = Buffer.alloc(12);
        webp.write('RIFF', 0);
        webp.writeUInt32LE(100, 4);
        webp.write('WEBP', 8);
        return webp;
      })(),
      code: 'truncated'
    },
    { mime: 'image/gif', buffer: Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(20)]), code: 'truncated' }
  ];
  for (const sample of samples) {
    const found = detectImageIntegrityError(sample.buffer, sample.mime);
    assert.equal(found?.code, sample.code);
    assert.equal(validateImageIntegrity(sample.buffer, sample.mime)?.code, sample.code);
    await assert.rejects(
      () => ingestImageAsset(store, stateDir, {
        sessionId: session.id,
        buffer: sample.buffer,
        mimeType: sample.mime,
        sourceType: 'upload'
      }),
      (error: unknown) => error instanceof Error && error.message === found?.message
    );
  }
  assert.equal(store.listImageAssetsForSession(session.id).length, 0);
  const legacyJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
  assert.equal(validateImageIntegrity(legacyJpeg, 'image/jpeg')?.code, 'truncated');
  const legacy = await ingestImageAsset(store, stateDir, {
    sessionId: session.id,
    buffer: legacyJpeg,
    mimeType: 'image/jpeg; charset=utf-8',
    sourceType: 'url'
  });
  assert.equal(legacy.mimeType, 'image/jpeg');
  assert.equal(detectImageIntegrityError(MINIMAL_PNG, 'image/png'), null);
  const stored = await ingestImageAsset(store, stateDir, {
    sessionId: session.id,
    buffer: MINIMAL_PNG,
    mimeType: 'image/png',
    sourceType: 'upload'
  });
  assert.equal(stored.mimeType, 'image/png');
  assert.equal(stored.sizeBytes, MINIMAL_PNG.length);

  const tiny = tinyPng();
  assert.equal(validateImageIntegrity(tiny, 'image/png'), null);
  const tinyAsset = await ingestImageAsset(store, stateDir, {
    sessionId: session.id,
    buffer: tiny,
    mimeType: 'image/png',
    sourceType: 'upload'
  });
  assert.ok(tinyAsset.id);
  await assert.rejects(
    () => normalizeImageForModel({
      store,
      stateDir,
      sessionId: session.id,
      buffer: tiny,
      mimeType: 'image/png',
      sha256: sha256(tiny),
      maxDim: 2048,
      maxBytes: 1_500_000
    }),
    (error: unknown) => error instanceof ImageIntegrityRejectedError && error.integrity.code === 'too_small'
  );
});

test('超尺寸图片按上限规范化并在再次发送时命中派生缓存 [AC:multimodal-chat-flow#AC-1] [AC:multimodal-chat-flow#AC-5]', async (t) => {
  const sharpMod = await import('sharp');
  const sharp = sharpMod.default;
  assert.equal(typeof sharp, 'function');
  const { stateDir, store, session } = openStore(t);
  const big = await sharp({
    create: { width: 1800, height: 1200, channels: 3, background: { r: 12, g: 40, b: 90 } }
  }).png().toBuffer();
  const digest = sha256(big);
  const maxDim = 640;
  const maxBytes = 1_500_000;
  const first = await normalizeImageForModel({
    store,
    stateDir,
    sessionId: session.id,
    buffer: big,
    mimeType: 'image/png',
    sha256: digest,
    maxDim,
    maxBytes
  });
  assert.equal(first.fromCache, false);
  assert.equal(first.resized, true);
  assert.match(first.mimeType, /^image\/(png|jpeg)$/);
  assert.ok(first.dataUrl.startsWith(`data:${first.mimeType};base64,`));
  const meta = await sharp(first.buffer).metadata();
  assert.ok((meta.width ?? 0) <= maxDim);
  assert.ok((meta.height ?? 0) <= maxDim);
  assert.ok((meta.width ?? 0) >= 8 && (meta.height ?? 0) >= 8);
  const rows = store.listMediaDerivationsForSession(session.id).filter((row) => row.kind === 'image_normalized');
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.variantKey, imageNormalizeVariantKey(maxDim, maxBytes));
  assert.equal(existsSync(join(stateDir, rows[0]!.localRelPath!)), true);

  const second = await normalizeImageForModel({
    store,
    stateDir,
    sessionId: session.id,
    buffer: big,
    mimeType: 'image/png',
    sha256: digest,
    maxDim,
    maxBytes
  });
  assert.equal(second.fromCache, true);
  assert.equal(second.resized, true);
  assert.ok(second.buffer.equals(first.buffer));
  assert.equal(store.listMediaDerivationsForSession(session.id).filter((row) => row.kind === 'image_normalized').length, 1);
});

test('语音转写命中内容缓存，未配置时明确报错，否则回退备用端点 [AC:multimodal-chat-flow#AC-3] [AC:multimodal-chat-flow#AC-5]', async (t) => {
  const { stateDir, store, session } = openStore(t);
  const audioPath = join(stateDir, 'note.wav');
  const audio = Buffer.from('RIFFfake-wav');
  writeFileSync(audioPath, audio);
  const digest = sha256(audio);
  let calls = 0;
  const fetchImpl: typeof fetch = async (url, init) => {
    calls += 1;
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('authorization'), 'Bearer sk-test');
    assert.equal(String(url), 'http://stt.test/v1/audio/transcriptions');
    assert.ok(init?.body instanceof FormData);
    const form = init.body as FormData;
    assert.equal(form.get('model'), 'whisper-1');
    assert.equal(form.get('response_format'), 'verbose_json');
    assert.equal(form.get('language'), null);
    return new Response(JSON.stringify({
      text: 'hello world',
      duration: 1.5,
      language: 'en',
      segments: [{ start: 0, end: 1.5, text: 'hello world' }]
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const settings = { ...defaultMediaSettings(), sttBaseUrl: 'http://stt.test/v1', sttApiKey: 'sk-test', sttLanguage: '' };
  const first = await transcribeAudioFile({
    store,
    filePath: audioPath,
    mimeType: 'audio/wav',
    fileName: 'note.wav',
    sha256: digest,
    settings,
    fetchImpl,
    sessionId: session.id
  });
  assert.equal(first.fromCache, false);
  assert.equal(first.derivation.text, 'hello world');
  assert.equal(first.derivation.durationMs, 1500);
  assert.deepEqual(first.derivation.segments, [{ startSec: 0, endSec: 1.5, text: 'hello world' }]);
  assert.equal(first.derivation.provider, 'stt.test');
  const second = await transcribeAudioFile({
    store,
    filePath: audioPath,
    mimeType: 'audio/wav',
    fileName: 'note.wav',
    sha256: digest,
    settings,
    fetchImpl,
    sessionId: session.id
  });
  assert.equal(second.fromCache, true);
  assert.equal(second.derivation.text, 'hello world');
  assert.equal(calls, 1);
  assert.equal(second.record.id, first.record.id);

  await assert.rejects(
    () => transcribeAudioFile({
      store,
      filePath: audioPath,
      mimeType: 'audio/wav',
      fileName: 'note.wav',
      sha256: 'b'.repeat(64),
      settings: defaultMediaSettings(),
      fetchImpl
    }),
    (error: unknown) =>
      error instanceof AudioSttNotConfiguredError &&
      /Lab/.test(error.message) &&
      /语音转写/.test(error.message)
  );
  assert.equal(calls, 1);

  let fallbackCalls = 0;
  const fallbackFetch: typeof fetch = async (url, init) => {
    fallbackCalls += 1;
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fb-key');
    assert.equal(String(url), 'http://fallback.test/v1/audio/transcriptions');
    return new Response(JSON.stringify({ text: 'via fallback', duration: 1, segments: [{ start: 0, end: 1, text: 'via fallback' }] }), { status: 200 });
  };
  const viaFallback = await transcribeAudioFile({
    store,
    filePath: audioPath,
    mimeType: 'audio/wav',
    fileName: 'note.wav',
    sha256: 'c'.repeat(64),
    settings: defaultMediaSettings(),
    fallbackEndpoint: { baseUrl: 'http://fallback.test/v1', apiKey: 'fb-key' },
    fetchImpl: fallbackFetch,
    sessionId: session.id
  });
  assert.equal(fallbackCalls, 1);
  assert.equal(viaFallback.fromCache, false);
  assert.equal(viaFallback.derivation.text, 'via fallback');
  assert.equal(viaFallback.derivation.provider, 'fallback.test');
});

test('ffmpeg 抽帧与音轨转写可缓存，缺少本机工具时明确失败 [AC:multimodal-chat-flow#AC-4] [AC:multimodal-chat-flow#AC-5]', async (t) => {
  const videoSrc = readFileSync(fileURLToPath(new URL('../src/media/video-processor.ts', import.meta.url)), 'utf8');
  assert.match(videoSrc, /env:\s*sanitizeSpawnEnv\(\)/);
  const { stateDir, store, session } = openStore(t);
  const clip = fakeIsoBmff();
  const clipPath = join(stateDir, 'clip.mp4');
  writeFileSync(clipPath, clip);
  const digest = sha256(clip);
  let evicts = 0;
  const originalEvict = store.evictMediaDerivationsForSession.bind(store);
  store.evictMediaDerivationsForSession = (sessionId, maxBytes, dir) => {
    evicts += 1;
    assert.equal(maxBytes, VIDEO_DERIVATION_SESSION_BUDGET_BYTES);
    return originalEvict(sessionId, maxBytes, dir);
  };
  let execCalls = 0;
  let sttCalls = 0;
  const execBinary: MediaExecBinary = async (command, args) => {
    execCalls += 1;
    if (args[0] === '-version') return { code: 0, stdout: `${command} version test\n`, stderr: '' };
    assertFileProtocolOnly(args);
    if (command === 'ffmpeg' && args.includes('-vn')) {
      assert.equal(args[args.indexOf('-fs') + 1], String(VIDEO_AUDIO_EXTRACT_MAX_BYTES));
      assert.equal(args.includes('libmp3lame'), true);
      assert.equal(args[args.indexOf('-t') + 1], '3600');
      assert.equal(args.includes('pcm_s16le'), false);
    }
    if (command === 'ffprobe') {
      return {
        code: 0,
        stdout: JSON.stringify({
          format: { duration: '12.5' },
          streams: [
            { codec_type: 'video', codec_name: 'h264', width: 320, height: 240 },
            { codec_type: 'audio', codec_name: 'aac' }
          ]
        }),
        stderr: ''
      };
    }
    const out = args[args.length - 1] ?? '';
    if (out.endsWith('.wav')) writeFileSync(out, Buffer.from('RIFFwav'));
    else writeFileSync(out, MINIMAL_PNG);
    return { code: 0, stdout: '', stderr: '' };
  };
  const fetchImpl: typeof fetch = async () => {
    sttCalls += 1;
    return new Response(JSON.stringify({
      text: 'hello from video',
      duration: 1.25,
      segments: [{ start: 0, end: 1.25, text: 'hello from video' }]
    }), { status: 200 });
  };
  const settings = {
    ...defaultMediaSettings(),
    sttBaseUrl: 'http://stt.test/v1',
    sttApiKey: 'sk-test',
    videoMaxKeyframes: 3,
    videoExtractAudio: true
  };
  const first = await processVideoForFallback({
    store,
    stateDir,
    sessionId: session.id,
    filePath: clipPath,
    fileName: 'clip.mp4',
    sha256: digest,
    settings,
    fetchImpl,
    execBinary
  });
  assert.equal(first.fromCache, false);
  assert.equal(first.derivation.durationMs, 12500);
  assert.equal(first.derivation.width, 320);
  assert.equal(first.derivation.height, 240);
  assert.equal(first.derivation.codec, 'h264');
  assert.equal(first.derivation.hasAudio, true);
  assert.equal(first.derivation.keyframes.length, 3);
  assert.ok(first.derivation.posterImageAssetId);
  assert.ok(first.derivation.keyframes.every((frame, index) => index === 0 || frame.tSec > (first.derivation.keyframes[index - 1]?.tSec ?? 0)));
  assert.equal(first.derivation.transcript?.text, 'hello from video');
  assert.equal(first.derivation.transcript?.durationMs, 1250);
  assert.equal(first.derivation.notice, undefined);
  assert.equal(sttCalls, 1);
  assert.equal(execCalls, 8);
  assert.equal(store.getMediaDerivation(digest, 'video_bundle', videoBundleVariantKey(settings, session.id))?.id, first.record.id);
  assert.equal(first.record.sizeBytes, MINIMAL_PNG.length * (1 + first.derivation.keyframes.length));
  assert.notEqual(first.record.sizeBytes, clip.length);
  const cachedCalls = execCalls;
  const second = await processVideoForFallback({
    store,
    stateDir,
    sessionId: session.id,
    filePath: clipPath,
    fileName: 'clip.mp4',
    sha256: digest,
    settings,
    fetchImpl,
    execBinary
  });
  assert.equal(second.fromCache, true);
  assert.equal(second.derivation.transcript?.text, 'hello from video');
  assert.equal(second.record.id, first.record.id);
  assert.equal(execCalls, cachedCalls);
  assert.equal(sttCalls, 1);
  assert.equal(evicts, 1);

  let missingCalls = 0;
  const missing: MediaExecBinary = async () => {
    missingCalls += 1;
    return { code: 127, stdout: '', stderr: 'not found' };
  };
  await assert.rejects(
    () => processVideoForFallback({
      store,
      stateDir,
      sessionId: session.id,
      filePath: clipPath,
      fileName: 'clip.mp4',
      sha256: 'e'.repeat(64),
      settings,
      fetchImpl,
      execBinary: missing
    }),
    (error: unknown) =>
      error instanceof VideoProcessorUnavailableError &&
      /ffmpeg=no/.test(error.message) &&
      /ffprobe=no/.test(error.message) &&
      /不会假定已经看过该视频/.test(error.message)
  );
  assert.equal(missingCalls, 2);
  assert.equal(sttCalls, 1);
  assert.equal(evicts, 1);

  const bare = { ...defaultMediaSettings(), videoMaxKeyframes: 2, videoExtractAudio: true, sttBaseUrl: '', sttApiKey: '' };
  const quietFetch: typeof fetch = async () => {
    throw new Error('STT must not be called when it is not configured');
  };
  const unconfigured = await processVideoForFallback({
    store,
    stateDir,
    sessionId: session.id,
    filePath: clipPath,
    fileName: 'clip.mp4',
    sha256: 'd'.repeat(64),
    settings: bare,
    fetchImpl: quietFetch,
    execBinary
  });
  assert.equal(unconfigured.fromCache, false);
  assert.equal(unconfigured.derivation.keyframes.length, 2);
  assert.equal(unconfigured.derivation.transcript, undefined);
  assert.match(unconfigured.derivation.notice ?? '', /语音转写/);
  const afterBare = execCalls;
  const unconfiguredAgain = await processVideoForFallback({
    store,
    stateDir,
    sessionId: session.id,
    filePath: clipPath,
    fileName: 'clip.mp4',
    sha256: 'd'.repeat(64),
    settings: bare,
    fetchImpl: quietFetch,
    execBinary
  });
  assert.equal(unconfiguredAgain.fromCache, true);
  assert.match(unconfiguredAgain.derivation.notice ?? '', /语音转写/);
  assert.equal(execCalls, afterBare);
  assert.equal(evicts, 2);
  const leftovers = readdirSync(join(stateDir, 'media-cache')).filter((name) => name.startsWith('work-'));
  assert.deepEqual(leftovers, []);
});

test('Gemini Files API 48 小时内复用，临近过期重新上传 [AC:multimodal-chat-flow#AC-5]', async (t) => {
  const { stateDir, store, session } = openStore(t);
  const bytes = Buffer.from('gemini-media-bytes');
  const filePath = join(stateDir, 'clip.mp4');
  writeFileSync(filePath, bytes);
  const digest = sha256(bytes);
  const apiKey = 'gemini-test-key';
  let uploads = 0;
  const fetchImpl: typeof fetch = async (url, init) => {
    uploads += 1;
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('x-goog-api-key'), apiKey);
    assert.equal(String(url), 'https://generativelanguage.googleapis.com/upload/v1beta/files');
    const name = uploads === 1 ? 'files/abc' : 'files/reup';
    return new Response(JSON.stringify({
      file: {
        name,
        uri: `https://generativelanguage.googleapis.com/v1beta/${name}`,
        mimeType: 'video/mp4',
        sizeBytes: String(bytes.length),
        expirationTime: new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString()
      }
    }), { status: 200 });
  };
  const first = await uploadOrReuseGeminiFile({
    store,
    filePath,
    mimeType: 'video/mp4',
    sha256: digest,
    apiKey,
    fetchImpl,
    sessionId: session.id
  });
  assert.equal(first.fromCache, false);
  assert.equal(first.derivation.fileUri, 'https://generativelanguage.googleapis.com/v1beta/files/abc');
  const ttl = Date.parse(first.derivation.expiresAt) - Date.now();
  assert.ok(ttl > 47 * 60 * 60 * 1000 && ttl <= 48 * 60 * 60 * 1000);
  const second = await uploadOrReuseGeminiFile({
    store,
    filePath,
    mimeType: 'video/mp4',
    sha256: digest,
    apiKey,
    fetchImpl,
    sessionId: session.id
  });
  assert.equal(second.fromCache, true);
  assert.equal(second.derivation.fileUri, first.derivation.fileUri);
  assert.equal(second.record.id, first.record.id);
  assert.equal(uploads, 1);

  const variant = geminiFileVariantKey(apiKey);
  const cached = store.getMediaDerivation(digest, 'gemini_file', variant);
  assert.ok(cached);
  const soon = new Date(Date.now() + 60_000).toISOString();
  const parsed = JSON.parse(cached!.payloadJson) as { expiresAt: string };
  store.upsertMediaDerivation({
    ...cached!,
    expiresAt: soon,
    payloadJson: JSON.stringify({ ...parsed, expiresAt: soon })
  });
  const third = await uploadOrReuseGeminiFile({
    store,
    filePath,
    mimeType: 'video/mp4',
    sha256: digest,
    apiKey,
    fetchImpl,
    sessionId: session.id
  });
  assert.equal(third.fromCache, false);
  assert.equal(third.derivation.fileUri, 'https://generativelanguage.googleapis.com/v1beta/files/reup');
  assert.equal(third.record.id, first.record.id);
  assert.equal(uploads, 2);
  assert.equal(store.listMediaDerivationsForSession(session.id).filter((row) => row.kind === 'gemini_file').length, 1);
});

test('派生缓存按 LRU 淘汰并保护共享磁盘引用 [AC:multimodal-chat-flow#AC-5]', async (t) => {
  const { stateDir, store, session } = openStore(t);
  ensureMediaDerivationSchema(store.db);
  ensureMediaDerivationSchema(store.db);
  const columns = store.db.prepare('PRAGMA table_info(media_derivations)').all() as Array<{ name: string }>;
  assert.deepEqual(columns.map((column) => column.name), [
    'id',
    'session_id',
    'sha256',
    'kind',
    'variant_key',
    'payload_json',
    'local_rel_path',
    'size_bytes',
    'created_at',
    'last_accessed_at',
    'expires_at'
  ]);
  const indexes = store.db.prepare('PRAGMA index_list(media_derivations)').all() as Array<{ unique: number }>;
  assert.ok(indexes.some((index) => index.unique === 1));
  assert.equal(store.mediaDerivationRevisionForSession(session.id), '0');

  const older = seedDerivation(store, stateDir, session.id, 'a'.repeat(64), 'media-cache/lru/a.bin', 1000);
  const newer = seedDerivation(store, stateDir, session.id, 'b'.repeat(64), 'media-cache/lru/b.bin', 1000);
  const revision = store.mediaDerivationRevisionForSession(session.id);
  assert.notEqual(revision, '0');
  const touched = store.getMediaDerivation(older.sha256, older.kind, older.variantKey);
  assert.ok(touched);
  assert.notEqual(touched!.lastAccessedAt, older.lastAccessedAt);
  assert.equal(store.mediaDerivationRevisionForSession(session.id), revision);
  const evicted = store.evictMediaDerivationsForSession(session.id, 1000, stateDir);
  assert.equal(evicted.removed, 1);
  assert.equal(evicted.freedBytes, 1000);
  assert.equal(store.getMediaDerivation(older.sha256, older.kind, older.variantKey)?.id, older.id);
  assert.equal(store.getMediaDerivation(newer.sha256, newer.kind, newer.variantKey), undefined);
  assert.equal(existsSync(join(stateDir, 'media-cache/lru/a.bin')), true);
  assert.equal(existsSync(join(stateDir, 'media-cache/lru/b.bin')), false);

  const sharedRel = 'media-cache/shared/blob.bin';
  const sharedOlder = seedDerivation(store, stateDir, session.id, 'c'.repeat(64), sharedRel, 1000);
  const sharedNewer = seedDerivation(store, stateDir, session.id, 'd'.repeat(64), sharedRel, 1000);
  store.evictMediaDerivationsForSession(session.id, 1000, stateDir);
  assert.equal(existsSync(join(stateDir, sharedRel)), true);
  assert.equal(store.getMediaDerivation(sharedNewer.sha256, sharedNewer.kind, sharedNewer.variantKey)?.id, sharedNewer.id);
  assert.equal(store.getMediaDerivation(sharedOlder.sha256, sharedOlder.kind, sharedOlder.variantKey), undefined);
  store.evictMediaDerivationsForSession(session.id, 0, stateDir);
  assert.equal(existsSync(join(stateDir, sharedRel)), false);

  const other = store.createSession({ title: 'other', mode: 'chat', agentId: 'general' });
  const crossRel = 'media-cache/cross/blob.bin';
  seedDerivation(store, stateDir, session.id, 'e'.repeat(64), crossRel, 1000);
  const foreign = seedDerivation(store, stateDir, other.id, 'f'.repeat(64), crossRel, 1000);
  store.evictMediaDerivationsForSession(session.id, 0, stateDir);
  assert.equal(existsSync(join(stateDir, crossRel)), true);
  assert.equal(store.getMediaDerivation(foreign.sha256, foreign.kind, foreign.variantKey)?.id, foreign.id);
  store.evictMediaDerivationsForSession(other.id, 0, stateDir);
  assert.equal(existsSync(join(stateDir, crossRel)), false);

  const expiredRel = 'media-cache/expired/blob.bin';
  const expired = seedDerivation(store, stateDir, session.id, '9'.repeat(64), expiredRel, 40, new Date(Date.now() - 60_000).toISOString());
  assert.equal(store.getMediaDerivation(expired.sha256, expired.kind, expired.variantKey), undefined);
  assert.equal(existsSync(join(stateDir, expiredRel)), true);
  const keptRel = 'media-cache/expired/kept.bin';
  writeFileSync(join(stateDir, keptRel), Buffer.from('kept'));
  const kept = store.upsertMediaDerivation({
    ...expired,
    id: 'mdrv_new_identity_ignored',
    sha256: '8'.repeat(64),
    variantKey: 'kept',
    localRelPath: keptRel,
    expiresAt: undefined,
    payloadJson: '{"n":1}',
    sizeBytes: 4
  });
  const rewritten = store.upsertMediaDerivation({
    ...kept,
    id: 'mdrv_should_not_replace',
    payloadJson: '{"n":2}',
    sizeBytes: 4
  });
  assert.equal(rewritten.id, kept.id);
  assert.equal(rewritten.payloadJson, '{"n":2}');
  const pruned = store.pruneExpiredMediaDerivations(stateDir);
  assert.equal(pruned.removed, 1);
  assert.equal(existsSync(join(stateDir, expiredRel)), false);
  assert.equal(existsSync(join(stateDir, keptRel)), true);
  assert.equal(store.listMediaDerivationsForSession(session.id).some((row) => row.sha256 === expired.sha256), false);
});

test('STT 错误正文不回显密钥，超限音频不读入内存，只填 key 不算已配置 [AC:multimodal-chat-flow#AC-3]', async (t) => {
  const { stateDir, store, session } = openStore(t);
  const secret = 'sk-super-secret-transcription-key';
  const audioPath = join(stateDir, 'note.wav');
  writeFileSync(audioPath, Buffer.from('RIFFtiny'));
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    return new Response(`unauthorized Authorization: Bearer ${secret} key=${secret}`, { status: 401 });
  };
  const settings = { ...defaultMediaSettings(), sttBaseUrl: 'https://stt.example/v1', sttApiKey: secret };
  await assert.rejects(
    () => transcribeAudioFile({
      store,
      filePath: audioPath,
      mimeType: 'audio/wav',
      fileName: 'note.wav',
      sha256: 'a'.repeat(64),
      settings,
      fetchImpl,
      sessionId: session.id
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'Audio transcription failed (HTTP 401)');
      assert.equal(error.message.includes(secret), false);
      assert.equal(error.message.includes('unauthorized'), false);
      return true;
    }
  );
  assert.equal(calls, 1);

  const bigPath = join(stateDir, 'big.wav');
  const fd = openSync(bigPath, 'w');
  ftruncateSync(fd, MAX_STT_UPLOAD_BYTES + 1);
  closeSync(fd);
  let bigCalls = 0;
  const bigFetch: typeof fetch = async () => {
    bigCalls += 1;
    return new Response(JSON.stringify({ text: 'should not run' }), { status: 200 });
  };
  await assert.rejects(
    () => transcribeAudioFile({
      store,
      filePath: bigPath,
      mimeType: 'audio/wav',
      fileName: 'big.wav',
      sha256: 'b'.repeat(64),
      settings,
      fetchImpl: bigFetch,
      sessionId: session.id
    }),
    (error: unknown) => error instanceof Error && error.message.includes(`${MAX_STT_UPLOAD_BYTES + 1}`) && error.message.includes(`${MAX_STT_UPLOAD_BYTES}`)
  );
  assert.equal(bigCalls, 0);

  assert.equal(isSttConfigured({ ...defaultMediaSettings(), sttApiKey: secret, sttBaseUrl: '' }), false);
  assert.equal(isSttConfigured({ ...defaultMediaSettings(), sttBaseUrl: 'https://stt.example/v1', sttApiKey: '' }), false);
  assert.equal(isSttConfigured({ ...defaultMediaSettings(), sttBaseUrl: 'not a url', sttApiKey: secret }), false);
  assert.equal(isSttConfigured({ ...defaultMediaSettings(), sttBaseUrl: 'ftp://stt.example/v1', sttApiKey: secret }), false);
  assert.equal(isSttConfigured(settings), true);
  assert.equal(isSttConfigured(defaultMediaSettings(), { baseUrl: 'https://fallback.example/v1', apiKey: 'fb-key' }), true);
  assert.equal(isSttConfigured(defaultMediaSettings(), { baseUrl: 'https://fallback.example/v1' }), false);
});

test('伪装成 mp4 的播放列表在调用 ffmpeg 前被拒绝，容器魔数与 file 协议白名单放行 [AC:multimodal-chat-flow#AC-4]', async (t) => {
  const { stateDir, store, session } = openStore(t);
  const settings = { ...defaultMediaSettings(), videoMaxKeyframes: 1, videoExtractAudio: false };
  const disguised = [
    Buffer.from('#EXTM3U\n#EXTINF:-1,secret\nfile:///etc/passwd\n'),
    Buffer.from('ffconcat version 1.0\nfile /etc/passwd\n'),
    Buffer.from('<?xml version="1.0"?><MPD></MPD>'),
    Buffer.from('not-a-real-mp4-playlist'),
    Buffer.from('short'),
    Buffer.from([0x47, 0x11])
  ];
  for (const body of disguised) {
    const filePath = join(stateDir, `bad-${sha256(body).slice(0, 8)}.mp4`);
    writeFileSync(filePath, body);
    let execs = 0;
    const execBinary: MediaExecBinary = async () => {
      execs += 1;
      return { code: 0, stdout: '', stderr: '' };
    };
    await assert.rejects(
      () => processVideoForFallback({
        store,
        stateDir,
        sessionId: session.id,
        filePath,
        fileName: 'clip.mp4',
        sha256: sha256(body),
        settings,
        execBinary
      }),
      (error: unknown) => error instanceof VideoContainerRejectedError
    );
    assert.equal(execs, 0);
  }

  assert.equal(hasVideoContainerMagic(fakeIsoBmff('ftyp')), true);
  assert.equal(hasVideoContainerMagic(fakeIsoBmff('moov')), false);
  assert.equal(hasVideoContainerMagic(fakeIsoBmff('mdat')), false);
  const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00]);
  assert.equal(hasVideoContainerMagic(webm), true);
  const avi = Buffer.alloc(12);
  avi.write('RIFF', 0);
  avi.write('AVI ', 8);
  assert.equal(hasVideoContainerMagic(avi), true);
  assert.equal(hasVideoContainerMagic(Buffer.from([0x00, 0x00, 0x01, 0xba, 0x21])), true);
  assert.equal(hasVideoContainerMagic(Buffer.from([0x00, 0x00, 0x01, 0xb3])), false);
  const shortTs = Buffer.alloc(16, 0);
  shortTs[0] = 0x47;
  assert.equal(hasVideoContainerMagic(shortTs), false);
  assert.equal(hasVideoContainerMagic(Buffer.from([0x47, 0x11])), false);
  const ts = Buffer.alloc(189, 0);
  ts[0] = 0x47;
  ts[188] = 0x47;
  assert.equal(hasVideoContainerMagic(ts), true);
  const m2ts = Buffer.alloc(197, 0);
  m2ts[4] = 0x47;
  m2ts[196] = 0x47;
  assert.equal(hasVideoContainerMagic(m2ts), true);
  assert.equal(hasVideoContainerMagic(Buffer.from('OggS')), true);
  assert.equal(hasVideoContainerMagic(Buffer.from('FLV\x01')), true);
  assert.equal(hasVideoContainerMagic(Buffer.from('#EXTM3U\n')), false);
  assert.equal(hasVideoContainerMagic(Buffer.from('short')), false);
  assert.equal(hasVideoContainerMagic(Buffer.from('ffconcat version 1.0\n')), false);

  const clip = fakeIsoBmff();
  const clipPath = join(stateDir, 'fixture.mp4');
  writeFileSync(clipPath, clip);
  let fixtureExecs = 0;
  const execBinary: MediaExecBinary = async (command, args) => {
    fixtureExecs += 1;
    if (args[0] === '-version') return { code: 0, stdout: `${command} ok`, stderr: '' };
    assertFileProtocolOnly(args);
    if (command === 'ffprobe') {
      return {
        code: 0,
        stdout: JSON.stringify({ format: { duration: '1' }, streams: [{ codec_type: 'video', codec_name: 'h264', width: 8, height: 8 }] }),
        stderr: ''
      };
    }
    writeFileSync(args[args.length - 1] ?? '', MINIMAL_PNG);
    return { code: 0, stdout: '', stderr: '' };
  };
  const processed = await processVideoForFallback({
    store,
    stateDir,
    sessionId: session.id,
    filePath: clipPath,
    fileName: 'fixture.mp4',
    sha256: sha256(clip),
    settings,
    execBinary
  });
  assert.equal(processed.fromCache, false);
  assert.ok(fixtureExecs > 0);
  assert.equal(processed.record.sizeBytes, MINIMAL_PNG.length * (1 + processed.derivation.keyframes.length));
});

test('同字节视频按会话隔离关键帧，配置 STT 后视频缓存键失效并补齐转写 [AC:multimodal-chat-flow#AC-4] [AC:multimodal-chat-flow#AC-5]', async (t) => {
  const { stateDir, store, session } = openStore(t);
  const other = store.createSession({ title: 'other-video', mode: 'chat', agentId: 'general' });
  const clip = fakeIsoBmff();
  const clipPath = join(stateDir, 'shared.mp4');
  writeFileSync(clipPath, clip);
  const digest = sha256(clip);
  const execBinary: MediaExecBinary = async (command, args) => {
    if (args[0] === '-version') return { code: 0, stdout: 'ok', stderr: '' };
    assertFileProtocolOnly(args);
    if (command === 'ffprobe') {
      return {
        code: 0,
        stdout: JSON.stringify({
          format: { duration: '2' },
          streams: [
            { codec_type: 'video', codec_name: 'h264', width: 8, height: 8 },
            { codec_type: 'audio', codec_name: 'aac' }
          ]
        }),
        stderr: ''
      };
    }
    const out = args[args.length - 1] ?? '';
    writeFileSync(out, out.endsWith('.png') ? MINIMAL_PNG : Buffer.from('audio-bytes'));
    return { code: 0, stdout: '', stderr: '' };
  };
  const bare = { ...defaultMediaSettings(), videoMaxKeyframes: 1, videoExtractAudio: true, sttBaseUrl: '', sttApiKey: '' };
  const quiet: typeof fetch = async () => {
    throw new Error('STT must not be called before it is configured');
  };
  const first = await processVideoForFallback({
    store,
    stateDir,
    sessionId: session.id,
    filePath: clipPath,
    fileName: 'shared.mp4',
    sha256: digest,
    settings: bare,
    fetchImpl: quiet,
    execBinary
  });
  const second = await processVideoForFallback({
    store,
    stateDir,
    sessionId: other.id,
    filePath: clipPath,
    fileName: 'shared.mp4',
    sha256: digest,
    settings: bare,
    fetchImpl: quiet,
    execBinary
  });
  assert.equal(first.fromCache, false);
  assert.equal(second.fromCache, false);
  assert.notEqual(first.derivation.posterImageAssetId, second.derivation.posterImageAssetId);
  assert.notEqual(first.derivation.keyframes[0]?.imageAssetId, second.derivation.keyframes[0]?.imageAssetId);
  assert.notEqual(first.record.variantKey, second.record.variantKey);
  assert.equal(first.record.variantKey, videoBundleVariantKey(bare, session.id));
  assert.equal(second.record.variantKey, videoBundleVariantKey(bare, other.id));
  assert.match(first.record.variantKey, /stt=0/);
  assert.equal(first.derivation.transcript, undefined);

  let sttCalls = 0;
  const fetchImpl: typeof fetch = async () => {
    sttCalls += 1;
    return new Response(JSON.stringify({ text: 'now transcribed', duration: 1, segments: [{ start: 0, end: 1, text: 'now transcribed' }] }), { status: 200 });
  };
  const configured = { ...bare, sttBaseUrl: 'https://stt.example/v1', sttApiKey: 'sk-live', sttModel: 'whisper-1', sttLanguage: 'zh' };
  const refreshed = await processVideoForFallback({
    store,
    stateDir,
    sessionId: session.id,
    filePath: clipPath,
    fileName: 'shared.mp4',
    sha256: digest,
    settings: configured,
    fetchImpl,
    execBinary
  });
  assert.equal(refreshed.fromCache, false);
  assert.equal(refreshed.derivation.transcript?.text, 'now transcribed');
  assert.equal(sttCalls, 1);
  assert.notEqual(refreshed.record.variantKey, first.record.variantKey);
  assert.match(refreshed.record.variantKey, /stt=1:https:\/\/stt\.example\/v1:whisper-1:zh:[0-9a-f]{12}/);
  assert.equal(refreshed.record.variantKey.includes('sk-live'), false);
  const again = await processVideoForFallback({
    store,
    stateDir,
    sessionId: session.id,
    filePath: clipPath,
    fileName: 'shared.mp4',
    sha256: digest,
    settings: configured,
    fetchImpl,
    execBinary
  });
  assert.equal(again.fromCache, true);
  assert.equal(again.derivation.transcript?.text, 'now transcribed');
  assert.equal(sttCalls, 1);
  assert.equal(store.getMediaDerivation(digest, 'video_bundle', first.record.variantKey)?.id, first.record.id);
});

function geminiActiveFile(name: string, state?: string) {
  return {
    file: {
      name,
      uri: `https://generativelanguage.googleapis.com/v1beta/${name}`,
      mimeType: 'video/mp4',
      sizeBytes: '4',
      state,
      expirationTime: new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString()
    }
  };
}

test('Gemini 上传 URL 去掉版本与查询参数，轮询到 ACTIVE 才缓存，FAILED 与超时不落库 [AC:multimodal-chat-flow#AC-5]', async (t) => {
  assert.equal(geminiUploadUrl('https://generativelanguage.googleapis.com/v1beta'), 'https://generativelanguage.googleapis.com/upload/v1beta/files');
  assert.equal(geminiUploadUrl('https://generativelanguage.googleapis.com/v1beta?key=super-secret'), 'https://generativelanguage.googleapis.com/upload/v1beta/files');
  assert.equal(geminiUploadUrl('https://user:pass@generativelanguage.googleapis.com/v1beta#frag'), 'https://generativelanguage.googleapis.com/upload/v1beta/files');
  assert.equal(geminiUploadUrl('https://proxy.example/gemini/v1'), 'https://proxy.example/gemini/upload/v1beta/files');
  assert.equal(geminiUploadUrl('https://proxy.example/gemini/v1?key=abc'), 'https://proxy.example/gemini/upload/v1beta/files');
  assert.equal(geminiUploadUrl().includes('/v1beta/upload/v1beta'), false);
  assert.equal(
    geminiFileStatusUrl('https://generativelanguage.googleapis.com/v1beta?key=super-secret', 'files/vid'),
    'https://generativelanguage.googleapis.com/v1beta/files/vid'
  );

  const { stateDir, store, session } = openStore(t);
  const bytes = Buffer.from('poll');
  const filePath = join(stateDir, 'clip.mp4');
  writeFileSync(filePath, bytes);
  const digest = sha256(bytes);
  const apiKey = 'gemini-poll-key';
  const baseUrl = 'https://generativelanguage.googleapis.com/v1beta?key=super-secret';
  let polls = 0;
  const fetchImpl: typeof fetch = async (url, init) => {
    const href = String(url);
    assert.equal(href.includes('super-secret'), false);
    assert.equal(href.includes('/v1beta/upload/v1beta'), false);
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('x-goog-api-key'), apiKey);
    if (href.includes('/upload/')) {
      assert.equal(href, geminiUploadUrl(baseUrl));
      return new Response(JSON.stringify(geminiActiveFile('files/vid', 'PROCESSING')), { status: 200 });
    }
    polls += 1;
    assert.equal(href, geminiFileStatusUrl(baseUrl, 'files/vid'));
    assert.equal(init?.method, 'GET');
    const state = polls < 2 ? 'PROCESSING' : 'ACTIVE';
    return new Response(JSON.stringify(geminiActiveFile('files/vid', state).file), { status: 200 });
  };
  const uploaded = await uploadOrReuseGeminiFile({
    store,
    filePath,
    mimeType: 'video/mp4',
    sha256: digest,
    apiKey,
    baseUrl,
    fetchImpl,
    pollIntervalMs: 1,
    maxPollMs: 5_000,
    sessionId: session.id
  });
  assert.equal(uploaded.fromCache, false);
  assert.equal(uploaded.derivation.fileUri, 'https://generativelanguage.googleapis.com/v1beta/files/vid');
  assert.equal(polls, 2);
  assert.equal(uploaded.record.payloadJson.includes('PROCESSING'), false);
  assert.equal(uploaded.record.payloadJson.includes('ACTIVE'), false);
  const callsAfterCache = polls;
  const cached = await uploadOrReuseGeminiFile({
    store,
    filePath,
    mimeType: 'video/mp4',
    sha256: digest,
    apiKey,
    baseUrl,
    fetchImpl,
    pollIntervalMs: 1,
    maxPollMs: 5_000,
    sessionId: session.id
  });
  assert.equal(cached.fromCache, true);
  assert.equal(polls, callsAfterCache);

  const failedPath = join(stateDir, 'failed.mp4');
  writeFileSync(failedPath, Buffer.from('fail'));
  const failedFetch: typeof fetch = async () => new Response(JSON.stringify(geminiActiveFile('files/bad', 'FAILED')), { status: 200 });
  await assert.rejects(
    () => uploadOrReuseGeminiFile({
      store,
      filePath: failedPath,
      mimeType: 'video/mp4',
      sha256: sha256(Buffer.from('fail')),
      apiKey,
      baseUrl,
      fetchImpl: failedFetch,
      pollIntervalMs: 1,
      maxPollMs: 5_000,
      sessionId: session.id
    }),
    (error: unknown) => error instanceof Error && error.message === 'Gemini file processing failed'
  );
  assert.equal(store.listMediaDerivationsForSession(session.id).some((row) => row.sha256 === sha256(Buffer.from('fail'))), false);

  const stuckPath = join(stateDir, 'stuck.mp4');
  writeFileSync(stuckPath, Buffer.from('stuck'));
  let stuckGets = 0;
  const stuckFetch: typeof fetch = async (url) => {
    if (String(url).includes('/upload/')) return new Response(JSON.stringify(geminiActiveFile('files/stuck', 'PROCESSING')), { status: 200 });
    stuckGets += 1;
    return new Response(JSON.stringify(geminiActiveFile('files/stuck', 'PROCESSING').file), { status: 200 });
  };
  await assert.rejects(
    () => uploadOrReuseGeminiFile({
      store,
      filePath: stuckPath,
      mimeType: 'video/mp4',
      sha256: sha256(Buffer.from('stuck')),
      apiKey,
      baseUrl,
      fetchImpl: stuckFetch,
      pollIntervalMs: 1,
      maxPollMs: 0,
      sessionId: session.id
    }),
    (error: unknown) => error instanceof Error && error.message === 'Gemini file processing timed out'
  );
  assert.equal(stuckGets, 0);
  assert.equal(store.listMediaDerivationsForSession(session.id).some((row) => row.sha256 === sha256(Buffer.from('stuck'))), false);
});

test('Gemini 大文件走 resumable 流式上传，缺少 upload URL 时小文件才回退 multipart [AC:multimodal-chat-flow#AC-5]', async (t) => {
  const { stateDir, store, session } = openStore(t);
  const bytes = Buffer.from('stream-me-gemini');
  const filePath = join(stateDir, 'stream.mp4');
  writeFileSync(filePath, bytes);
  const apiKey = 'gemini-stream-key';
  let calls = 0;
  const fetchImpl: typeof fetch = async (url, init) => {
    calls += 1;
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('x-goog-api-key'), apiKey);
    if (calls === 1) {
      assert.equal(String(url), geminiUploadUrl());
      assert.equal(headers.get('x-goog-upload-protocol'), 'resumable');
      assert.equal(headers.get('x-goog-upload-command'), 'start');
      assert.equal(headers.get('x-goog-upload-header-content-length'), String(bytes.length));
      assert.equal(headers.get('x-goog-upload-header-content-type'), 'video/mp4');
      return new Response('', {
        status: 200,
        headers: { 'x-goog-upload-url': 'https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=up1&key=super-secret' }
      });
    }
    assert.equal(String(url).includes('key='), false);
    assert.equal(String(url).includes('upload_id=up1'), true);
    assert.equal(headers.get('x-goog-upload-command'), 'upload, finalize');
    assert.equal(headers.get('x-goog-upload-offset'), '0');
    assert.equal(headers.get('content-length'), String(bytes.length));
    const stream = init?.body as ReadableStream<Uint8Array> | undefined;
    assert.equal(typeof stream?.getReader, 'function');
    assert.equal(Buffer.isBuffer(init?.body), false);
    const reader = stream!.getReader();
    const chunks: Uint8Array[] = [];
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(next.value);
    }
    assert.ok(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).equals(bytes));
    return new Response(JSON.stringify(geminiActiveFile('files/streamed', 'ACTIVE')), { status: 200 });
  };
  const streamed = await uploadOrReuseGeminiFile({
    store,
    filePath,
    mimeType: 'video/mp4',
    sha256: sha256(bytes),
    apiKey,
    fetchImpl,
    sessionId: session.id
  });
  assert.equal(calls, 2);
  assert.equal(streamed.derivation.fileName, 'files/streamed');
  assert.equal(streamed.record.payloadJson.includes('PROCESSING'), false);

  const smallPath = join(stateDir, 'small.mp4');
  const small = Buffer.from('small-multipart');
  writeFileSync(smallPath, small);
  let multipartCalls = 0;
  const multipartFetch: typeof fetch = async (_url, init) => {
    multipartCalls += 1;
    const headers = new Headers(init?.headers);
    if (multipartCalls === 1) {
      assert.equal(headers.get('x-goog-upload-protocol'), 'resumable');
      return new Response('{}', { status: 200 });
    }
    assert.equal(headers.get('x-goog-upload-protocol'), 'multipart');
    assert.match(headers.get('content-type') ?? '', /multipart\/related/);
    assert.ok(init?.body instanceof Uint8Array);
    assert.ok((init.body as Uint8Array).byteLength <= GEMINI_MULTIPART_FALLBACK_MAX_BYTES + 512);
    return new Response(JSON.stringify(geminiActiveFile('files/multi', 'ACTIVE')), { status: 200 });
  };
  const multi = await uploadOrReuseGeminiFile({
    store,
    filePath: smallPath,
    mimeType: 'video/mp4',
    sha256: sha256(small),
    apiKey,
    fetchImpl: multipartFetch,
    sessionId: session.id
  });
  assert.equal(multipartCalls, 2);
  assert.equal(multi.derivation.fileName, 'files/multi');

  const hugePath = join(stateDir, 'huge.mp4');
  const hugeFd = openSync(hugePath, 'w');
  ftruncateSync(hugeFd, GEMINI_MULTIPART_FALLBACK_MAX_BYTES + 1);
  closeSync(hugeFd);
  let hugeCalls = 0;
  const hugeFetch: typeof fetch = async () => {
    hugeCalls += 1;
    return new Response('{}', { status: 200 });
  };
  await assert.rejects(
    () => uploadOrReuseGeminiFile({
      store,
      filePath: hugePath,
      mimeType: 'video/mp4',
      sha256: 'e'.repeat(64),
      apiKey,
      fetchImpl: hugeFetch,
      sessionId: session.id
    }),
    (error: unknown) => error instanceof Error && error.message.includes(`${GEMINI_MULTIPART_FALLBACK_MAX_BYTES}`) && error.message.includes('multipart fallback cap')
  );
  assert.equal(hugeCalls, 1);

  const leakPath = join(stateDir, 'leak.mp4');
  writeFileSync(leakPath, Buffer.from('leak'));
  const leakFetch: typeof fetch = async () => new Response(`denied key=${apiKey} Authorization: Bearer ${apiKey}`, { status: 500 });
  await assert.rejects(
    () => uploadOrReuseGeminiFile({
      store,
      filePath: leakPath,
      mimeType: 'video/mp4',
      sha256: sha256(Buffer.from('leak')),
      apiKey,
      fetchImpl: leakFetch,
      sessionId: session.id
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'Gemini Files API upload failed (HTTP 500)');
      assert.equal(error.message.includes(apiKey), false);
      assert.equal(error.message.includes('denied'), false);
      return true;
    }
  );
});

test('小 PNG 直通前会解码像素，伪造完整头的损坏压缩流被拒绝', async (t) => {
  const sharpMod = await import('sharp');
  const sharp = sharpMod.default;
  assert.equal(typeof sharp, 'function');
  const { stateDir, store, session } = openStore(t);
  const good = await sharp({
    create: { width: 32, height: 32, channels: 3, background: { r: 8, g: 16, b: 32 } }
  }).png().toBuffer();
  const passed = await normalizeImageForModel({
    store,
    stateDir,
    sessionId: session.id,
    buffer: good,
    mimeType: 'image/png',
    sha256: sha256(good),
    maxDim: 2048,
    maxBytes: 1_500_000
  });
  assert.equal(passed.resized, false);
  assert.ok(passed.buffer.equals(good));

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(32, 0);
  ihdr.writeUInt32BE(32, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const corrupt = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', Buffer.from('this-is-not-a-deflate-stream')),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
  assert.equal(validateImageIntegrity(corrupt, 'image/png'), null);
  await assert.rejects(
    () => normalizeImageForModel({
      store,
      stateDir,
      sessionId: session.id,
      buffer: corrupt,
      mimeType: 'image/png',
      sha256: sha256(corrupt),
      maxDim: 2048,
      maxBytes: 1_500_000
    }),
    (error: unknown) => error instanceof ImageIntegrityRejectedError && error.integrity.code === 'truncated'
  );
});

test('损坏 PNG 反复解码时每次都被拒绝，直通与转码都不会偶发放行空白像素 [AC:multimodal-chat-flow#AC-1]', async (t) => {
  const { stateDir, store, session } = openStore(t);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(64, 0);
  ihdr.writeUInt32BE(64, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const corrupt = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', Buffer.from('this-is-not-a-deflate-stream')),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
  // maxDim 2048 takes the passthrough decode, 32 forces the resize + re-encode path.
  const accepted = { passthrough: 0, transcode: 0 };
  for (let i = 0; i < 200; i += 1) {
    for (const [path, maxDim] of [['passthrough', 2048], ['transcode', 32]] as const) {
      await normalizeImageForModel({
        store,
        stateDir,
        sessionId: session.id,
        buffer: Buffer.from(corrupt),
        mimeType: 'image/png',
        sha256: sha256(Buffer.from(`${path}-${i}`)),
        maxDim,
        maxBytes: 1_500_000
      }).then(
        () => { accepted[path] += 1; },
        (error: unknown) => {
          assert.ok(error instanceof ImageIntegrityRejectedError);
          assert.equal(error.integrity.code, 'truncated');
        }
      );
    }
  }
  assert.deepEqual(accepted, { passthrough: 0, transcode: 0 });
});

test('STT 自定义地址不借用默认密钥，指纹含路径和凭据哈希且不明文存 key', async (t) => {
  const { stateDir, store, session } = openStore(t);
  const audioPath = join(stateDir, 'note.wav');
  writeFileSync(audioPath, Buffer.from('RIFFtiny'));
  let calls = 0;
  const fetchImpl: typeof fetch = async (url, init) => {
    calls += 1;
    assert.equal(String(url), 'https://custom.example/v1/audio/transcriptions');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer custom-key');
    return new Response(JSON.stringify({ text: 'custom', duration: 1 }), { status: 200 });
  };
  const settings = {
    ...defaultMediaSettings(),
    sttBaseUrl: 'https://custom.example/v1',
    sttApiKey: 'custom-key'
  };
  const done = await transcribeAudioFile({
    store,
    filePath: audioPath,
    mimeType: 'audio/wav',
    fileName: 'note.wav',
    sha256: sha256(Buffer.from('RIFFtiny')),
    settings,
    fallbackEndpoint: { baseUrl: 'https://openai.example/v1', apiKey: 'provider-secret' },
    fetchImpl,
    sessionId: session.id
  });
  assert.equal(calls, 1);
  assert.equal(done.derivation.text, 'custom');
  assert.equal(done.record.variantKey.includes('provider-secret'), false);
  assert.equal(done.record.variantKey.includes('custom-key'), false);
  assert.match(done.record.variantKey, /^stt:https:\/\/custom\.example\/v1:whisper-1:auto:[0-9a-f]{12}$/);

  let borrowed = 0;
  const borrowFetch: typeof fetch = async () => {
    borrowed += 1;
    return new Response(JSON.stringify({ text: 'nope' }), { status: 200 });
  };
  await assert.rejects(
    () => transcribeAudioFile({
      store,
      filePath: audioPath,
      mimeType: 'audio/wav',
      fileName: 'note.wav',
      sha256: 'd'.repeat(64),
      settings: { ...defaultMediaSettings(), sttBaseUrl: 'https://custom.example/v1', sttApiKey: '' },
      fallbackEndpoint: { baseUrl: 'https://openai.example/v1', apiKey: 'provider-secret' },
      fetchImpl: borrowFetch,
      sessionId: session.id
    }),
    (error: unknown) => error instanceof AudioSttNotConfiguredError
  );
  assert.equal(borrowed, 0);
  assert.equal(isSttConfigured(
    { ...defaultMediaSettings(), sttBaseUrl: 'https://custom.example/v1', sttApiKey: '' },
    { baseUrl: 'https://openai.example/v1', apiKey: 'provider-secret' }
  ), false);
  assert.deepEqual(
    resolveAudioSttEndpoint(
      { ...defaultMediaSettings(), sttApiKey: 'settings-key' },
      { baseUrl: 'https://fallback.example/v1' }
    ),
    { baseUrl: 'https://fallback.example/v1', apiKey: 'settings-key' }
  );

  const finger = sttCacheFingerprint(settings);
  const otherPath = sttCacheFingerprint({ ...settings, sttBaseUrl: 'https://custom.example/whisper' });
  const otherKey = sttCacheFingerprint({ ...settings, sttApiKey: 'other-key' });
  const withQueryV1 = sttCacheFingerprint({
    ...settings,
    sttBaseUrl: 'https://custom.example/v1?api-version=2024-06&token=secret#frag'
  });
  const withQueryV2 = sttCacheFingerprint({
    ...settings,
    sttBaseUrl: 'https://custom.example/v1?api-version=2025-01&token=secret#frag'
  });
  const withCreds = sttCacheFingerprint({
    ...settings,
    sttBaseUrl: 'https://user:pass@custom.example/v1?token=secret#frag'
  });
  assert.notEqual(finger, otherPath);
  assert.notEqual(finger, otherKey);
  assert.notEqual(finger, withQueryV1);
  assert.notEqual(withQueryV1, withQueryV2);
  assert.equal(withQueryV1.includes('secret'), false);
  assert.equal(withQueryV2.includes('secret'), false);
  assert.equal(withCreds, 'stt=0');
  assert.equal(isSttConfigured({ ...settings, sttBaseUrl: 'https://user:pass@custom.example/v1' }), false);
  assert.equal(isSttConfigured({ ...settings, sttBaseUrl: 'https:user:pass@custom.example/v1' }), false);
  assert.equal(isSttConfigured({ ...settings, sttApiKey: 'sk-line1\nsk-line2' }), false);
  assert.equal(isSttConfigured({ ...settings, sttApiKey: 'sk-line1\rsk-line2' }), false);
  assert.equal(isSttConfigured({ ...settings, sttApiKey: 'sk-trailing\n' }), false);
  assert.equal(isSttConfigured({ ...settings, sttApiKey: '\rsk-leading' }), false);
  assert.equal(isSttConfigured({ ...settings, sttApiKey: '\u00a0sk-nbsp' }), false);
  assert.equal(isSttConfigured({ ...settings, sttApiKey: 'sk-\u0085c1' }), false);
  assert.equal(isSttConfigured({ ...settings, sttApiKey: 'sk-has space' }), false);
  assert.equal(
    audioTranscriptionUrl('https://custom.example/v1?api-version=2024-06#frag'),
    'https://custom.example/v1/audio/transcriptions?api-version=2024-06'
  );
  assert.equal(finger.includes('custom-key'), false);
  assert.equal(finger.includes('secret'), false);
  assert.match(finger, /^stt=1:https:\/\/custom\.example\/v1:whisper-1:auto:[0-9a-f]{12}$/);
  assert.equal(audioSttVariantKey(settings, settings.sttBaseUrl).includes('custom-key'), false);
  assert.notEqual(
    audioSttVariantKey(settings, 'https://custom.example/v1?api-version=2024-06'),
    audioSttVariantKey(settings, 'https://custom.example/v1?api-version=2025-01')
  );

  const huge = 'x'.repeat(MAX_STT_RESPONSE_BYTES + 1);
  const hugeFetch: typeof fetch = async () => new Response(huge, { status: 200 });
  await assert.rejects(
    () => transcribeAudioFile({
      store,
      filePath: audioPath,
      mimeType: 'audio/wav',
      fileName: 'note.wav',
      sha256: 'e'.repeat(64),
      settings,
      fetchImpl: hugeFetch,
      sessionId: session.id
    }),
    (error: unknown) => error instanceof Error && error.message === `Audio transcription response exceeds ${MAX_STT_RESPONSE_BYTES} bytes`
  );
});

test('redactMediaSettings 去掉 sttBaseUrl 凭据和查询，读取仍保留原值', async (t) => {
  const { store } = openStore(t);
  const raw = 'https://user:pass@stt.example/v1/audio?api_key=secret#frag';
  const saved = writeMediaSettings(store, { sttBaseUrl: raw, sttApiKey: 'live-key' });
  assert.equal(saved.sttBaseUrl, raw);
  assert.equal(readMediaSettings(store).sttBaseUrl, raw);
  assert.equal(readMediaSettings(store).sttApiKey, 'live-key');
  const redacted = redactMediaSettings(readMediaSettings(store));
  assert.equal(redacted.sttBaseUrl, 'https://stt.example/v1/audio');
  assert.equal(redacted.sttApiKey, '***');
  assert.equal(redacted.sttApiKeySet, true);
  assert.equal(redacted.sttBaseUrl.includes('secret'), false);
  assert.equal(redacted.sttBaseUrl.includes('pass'), false);
  assert.equal(redactMediaSettings({ ...defaultMediaSettings(), sttBaseUrl: 'not a url?key=secret' }).sttBaseUrl, '');
  assert.equal(redactMediaSettings({ ...defaultMediaSettings(), sttBaseUrl: 'user:pass@host/path?x=1' }).sttBaseUrl, '');
  assert.equal(redactMediaSettings({ ...defaultMediaSettings(), sttBaseUrl: 'https:user:pass@stt.example/v1?k=1' }).sttBaseUrl, 'https://stt.example/v1');
  assert.equal(redactMediaSettings({ ...defaultMediaSettings(), sttBaseUrl: 'https:/user:pass@stt.example/v1?k=1' }).sttBaseUrl, 'https://stt.example/v1');
  assert.equal(redactMediaSettings({ ...defaultMediaSettings(), sttBaseUrl: 'ftp:/\\user:pass@stt.example/v1?k=1' }).sttBaseUrl, '');
  assert.equal(redactMediaSettings({ ...defaultMediaSettings(), sttBaseUrl: '//user:pass@stt.example/v1?k=1' }).sttBaseUrl, '');
  assert.equal(redactMediaSettings({ ...defaultMediaSettings(), sttBaseUrl: 'u:p@extra@host/path?x=1' }).sttBaseUrl, '');
  const overlongCred = `https://user:${'p'.repeat(600)}@stt.example/v1`;
  const overlongSaved = writeMediaSettings(store, { sttBaseUrl: overlongCred, sttApiKey: 'live-key' });
  assert.equal(overlongSaved.sttBaseUrl, '');
  assert.equal(redactMediaSettings(overlongSaved).sttBaseUrl, '');
  // 原始长度超过 512（含空格填充）也必须在裁剪前置空
  const paddedOverlongUrl = `${' '.repeat(500)}https://stt.example/v1`;
  const paddedOverlongKey = `${' '.repeat(505)}sk-padded-key`;
  assert.equal(writeMediaSettings(store, { sttBaseUrl: paddedOverlongUrl, sttApiKey: paddedOverlongKey }).sttBaseUrl, '');
  assert.equal(writeMediaSettings(store, { sttBaseUrl: 'https://stt.example/v1', sttApiKey: paddedOverlongKey }).sttApiKey, '');
});

test('resolveDefaultSttFallbackEndpoint 只接受默认 openai-compatible 的 http(s) 与非空 key', async (t) => {
  const { store } = openStore(t);
  assert.equal(resolveDefaultSttFallbackEndpoint(store), undefined);
  const gemini = upsertProvider(store, {
    name: 'Gemini',
    kind: 'gemini-native',
    baseUrl: 'https://generativelanguage.googleapis.com',
    apiKey: 'gemini-key',
    models: [{ id: 'gemini-test', enabled: true }]
  });
  assert.equal(resolveDefaultSttFallbackEndpoint(store), undefined);
  const openai = upsertProvider(store, {
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://llm.example/v1',
    apiKey: 'provider-key',
    models: [{ id: 'whisper-1', enabled: true }]
  });
  assert.equal(resolveDefaultSttFallbackEndpoint(store), undefined);
  setCatalogDefaultRef(store, { providerId: openai.id, modelId: 'whisper-1' });
  assert.deepEqual(resolveDefaultSttFallbackEndpoint(store), {
    baseUrl: 'https://llm.example/v1',
    apiKey: 'provider-key'
  });
  setCatalogDefaultRef(store, { providerId: gemini.id, modelId: 'gemini-test' });
  assert.equal(resolveDefaultSttFallbackEndpoint(store), undefined);
  const catalog = readModelCatalog(store);
  const provider = catalog.providers.find((item) => item.id === openai.id);
  assert.ok(provider);
  provider.baseUrl = 'ftp://files.example/v1';
  provider.apiKey = '   ';
  writeModelCatalog(store, { ...catalog, defaultRef: { providerId: openai.id, modelId: 'whisper-1' } });
  assert.equal(resolveDefaultSttFallbackEndpoint(store), undefined);
  const httpsBlank = readModelCatalog(store);
  const again = httpsBlank.providers.find((item) => item.id === openai.id);
  assert.ok(again);
  again.baseUrl = 'https://llm.example/v1';
  again.apiKey = '';
  writeModelCatalog(store, httpsBlank);
  assert.equal(resolveDefaultSttFallbackEndpoint(store), undefined);
});

test('尾帧 ffmpeg 成功但不写文件时回退或跳过，不让整条视频失败', async (t) => {
  const { stateDir, store, session } = openStore(t);
  const clip = fakeIsoBmff();
  const clipPath = join(stateDir, 'tail.mp4');
  writeFileSync(clipPath, clip);
  const settings = { ...defaultMediaSettings(), videoMaxKeyframes: 2, videoExtractAudio: false };
  const seen: string[] = [];
  const execBinary: MediaExecBinary = async (command, args) => {
    if (args[0] === '-version') return { code: 0, stdout: `${command} ok`, stderr: '' };
    assertFileProtocolOnly(args);
    if (command === 'ffprobe') {
      return {
        code: 0,
        stdout: JSON.stringify({ format: { duration: '1.0' }, streams: [{ codec_type: 'video', codec_name: 'h264', width: 16, height: 16 }] }),
        stderr: ''
      };
    }
    const ss = args[args.indexOf('-ss') + 1] ?? '';
    seen.push(ss);
    if (ss === '0.750') return { code: 0, stdout: '', stderr: '' };
    writeFileSync(args[args.length - 1] ?? '', MINIMAL_PNG);
    return { code: 0, stdout: '', stderr: '' };
  };
  const processed = await processVideoForFallback({
    store,
    stateDir,
    sessionId: session.id,
    filePath: clipPath,
    fileName: 'tail.mp4',
    sha256: sha256(clip),
    settings,
    execBinary
  });
  assert.ok(processed.derivation.keyframes.length + (processed.derivation.posterImageAssetId ? 1 : 0) >= 1);
  assert.ok(seen.includes('0.750'));
  assert.ok(seen.some((ss) => ss !== '0.750' && ss !== '0'));
  assert.equal(processed.record.payloadJson.includes('derivedFrameRelPaths'), true);
});

test('本机 ffmpeg 可用时 1 秒 10fps 视频抽帧不会因片尾空文件失败', async (t) => {
  const tools = await probeMediaTools();
  if (!tools.ffmpegAvailable || !tools.ffprobeAvailable) {
    t.skip('ffmpeg/ffprobe not installed');
    return;
  }
  const { stateDir, store, session } = openStore(t);
  const clipPath = join(stateDir, 'generated.mp4');
  const generated = await execMediaBinary('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=10',
    '-t', '1', '-pix_fmt', 'yuv420p', clipPath
  ]);
  if (generated.code !== 0 || !existsSync(clipPath)) {
    t.skip('ffmpeg could not synthesize a 1s mp4');
    return;
  }
  const bytes = readFileSync(clipPath);
  const processed = await processVideoForFallback({
    store,
    stateDir,
    sessionId: session.id,
    filePath: clipPath,
    fileName: 'generated.mp4',
    sha256: sha256(bytes),
    settings: { ...defaultMediaSettings(), videoMaxKeyframes: 4, videoExtractAudio: false }
  });
  assert.ok((processed.derivation.posterImageAssetId ? 1 : 0) + processed.derivation.keyframes.length >= 1);
  assert.equal(processed.derivation.keyframes.length >= 1, true);
});

test('淘汰 video_bundle 时清理未被其他派生引用的帧文件', async (t) => {
  const { stateDir, store, session } = openStore(t);
  const asset = await ingestImageAsset(store, stateDir, {
    sessionId: session.id,
    buffer: MINIMAL_PNG,
    mimeType: 'image/png',
    sourceType: 'derived'
  });
  const rel = asset.localRelPath;
  const abs = join(stateDir, rel);
  assert.equal(existsSync(abs), true);
  const payload = JSON.stringify({
    hasAudio: false,
    keyframes: [{ tSec: 0, imageAssetId: asset.id }],
    posterImageAssetId: asset.id,
    derivedFrameRelPaths: [rel]
  });
  const older = store.upsertMediaDerivation({
    id: '',
    sessionId: session.id,
    sha256: '1'.repeat(64),
    kind: 'video_bundle',
    variantKey: 'bundle-a',
    payloadJson: payload,
    sizeBytes: 1000,
    createdAt: new Date().toISOString(),
    lastAccessedAt: new Date().toISOString()
  });
  const newer = store.upsertMediaDerivation({
    id: '',
    sessionId: session.id,
    sha256: '2'.repeat(64),
    kind: 'video_bundle',
    variantKey: 'bundle-b',
    payloadJson: payload,
    sizeBytes: 1000,
    createdAt: new Date().toISOString(),
    lastAccessedAt: new Date().toISOString()
  });
  store.getMediaDerivation(newer.sha256, newer.kind, newer.variantKey);
  store.evictMediaDerivationsForSession(session.id, 1000, stateDir);
  assert.equal(store.getMediaDerivation(older.sha256, older.kind, older.variantKey), undefined);
  assert.equal(store.getMediaDerivation(newer.sha256, newer.kind, newer.variantKey)?.id, newer.id);
  assert.equal(existsSync(abs), true);
  store.evictMediaDerivationsForSession(session.id, 0, stateDir);
  assert.equal(existsSync(abs), false);
});

test('Gemini 慢在途 GET 超过 deadline 不写缓存，PROCESSING 后缺 state 不是 ACTIVE', async (t) => {
  const { stateDir, store, session } = openStore(t);
  const bytes = Buffer.from('slow-poll');
  const filePath = join(stateDir, 'slow.mp4');
  writeFileSync(filePath, bytes);
  const digest = sha256(bytes);
  const apiKey = 'gemini-slow-key';
  const slowFetch: typeof fetch = async (url, init) => {
    if (String(url).includes('/upload/')) {
      return new Response(JSON.stringify(geminiActiveFile('files/slow', 'PROCESSING')), { status: 200 });
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 250);
      const onAbort = () => {
        clearTimeout(timer);
        reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
      };
      const signal = init?.signal;
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    });
    return new Response(JSON.stringify(geminiActiveFile('files/slow', 'ACTIVE').file), { status: 200 });
  };
  await assert.rejects(
    () => uploadOrReuseGeminiFile({
      store,
      filePath,
      mimeType: 'video/mp4',
      sha256: digest,
      apiKey,
      fetchImpl: slowFetch,
      pollIntervalMs: 0,
      maxPollMs: 30,
      sessionId: session.id
    }),
    (error: unknown) => error instanceof Error && error.message === 'Gemini file processing timed out'
  );
  assert.equal(store.getMediaDerivation(digest, 'gemini_file', geminiFileVariantKey(apiKey)), undefined);

  const missingPath = join(stateDir, 'missing-state.mp4');
  const missingBytes = Buffer.from('missing-state');
  writeFileSync(missingPath, missingBytes);
  const missingDigest = sha256(missingBytes);
  let polls = 0;
  const missingFetch: typeof fetch = async (url) => {
    if (String(url).includes('/upload/')) {
      return new Response(JSON.stringify(geminiActiveFile('files/nostate', 'PROCESSING')), { status: 200 });
    }
    polls += 1;
    const file = { ...geminiActiveFile('files/nostate', 'ACTIVE').file };
    delete (file as { state?: string }).state;
    return new Response(JSON.stringify(file), { status: 200 });
  };
  await assert.rejects(
    () => uploadOrReuseGeminiFile({
      store,
      filePath: missingPath,
      mimeType: 'video/mp4',
      sha256: missingDigest,
      apiKey,
      fetchImpl: missingFetch,
      pollIntervalMs: 1,
      maxPollMs: 25,
      sessionId: session.id
    }),
    (error: unknown) => error instanceof Error && error.message === 'Gemini file processing timed out'
  );
  assert.ok(polls >= 1);
  assert.equal(store.getMediaDerivation(missingDigest, 'gemini_file', geminiFileVariantKey(apiKey)), undefined);
});

test('Wave 7 回归：拒绝 video-bytes、probeMediaTools 中止不污染缓存、视频 LRU 保护用户原图并清理衍生资产行、流取消挂起不阻超时', async (t) => {
  const { store, stateDir } = openStore(t);
  const session = store.createSession({ title: 'wave7-reg', mode: 'chat', agentId: 'general' });

  // 1) 生产容器白名单不再放行 literal `video-bytes`
  assert.throws(() => assertVideoContainerAllowed(Buffer.from('video-bytes')), VideoContainerRejectedError);

  // 2) 首次 probeMediaTools 被取消时抛 AbortError 且不写入全局不可用缓存；已取消信号不派生子进程
  const preAborted = new AbortController();
  preAborted.abort(new Error('pre-aborted'));
  await assert.rejects(() => execMediaBinary('echo', ['hi'], { signal: preAborted.signal }), /pre-aborted/);

  const abortDuringProbe = new AbortController();
  const abortingExec: MediaExecBinary = async (_cmd, _args, opts) => {
    abortDuringProbe.abort(new Error('turn-cancelled'));
    if (opts?.signal?.aborted) throw new Error('killed');
    return { code: 1, stdout: '', stderr: 'killed' };
  };
  await assert.rejects(
    () => probeMediaTools(abortingExec, abortDuringProbe.signal),
    (error: unknown) => error instanceof Error && error.name === 'AbortError' && /turn-cancelled/.test(error.message)
  );
  // 默认全局探针被预中止时也不污染全局 probeCache，随后真实默认探针正常执行并写入缓存
  clearMediaToolProbeCache();
  await assert.rejects(
    () => probeMediaTools(undefined, preAborted.signal),
    (error: unknown) => error instanceof Error && error.name === 'AbortError'
  );
  const directFfmpeg = await execMediaBinary('ffmpeg', ['-version']).then((r) => r.code === 0).catch(() => false);
  const directFfprobe = await execMediaBinary('ffprobe', ['-version']).then((r) => r.code === 0).catch(() => false);
  const globalProbe1 = await probeMediaTools();
  const globalProbe2 = await probeMediaTools();
  assert.deepEqual(globalProbe1, { ffmpegAvailable: directFfmpeg, ffprobeAvailable: directFfprobe });
  assert.equal(globalProbe1, globalProbe2);
  const cleanProbe = await probeMediaTools(async () => ({ code: 0, stdout: 'ffmpeg version 7.0', stderr: '' }));
  assert.deepEqual(cleanProbe, { ffmpegAvailable: true, ffprobeAvailable: true });

  // 3) 视频 LRU 淘汰绝不删除同会话同哈希的用户上传原图，同时彻底删除纯 derived 帧的 image_assets 行与文件
  const sharedPng = tinyPng();
  const derivedOnlyPng = MINIMAL_PNG;
  const userImg = await ingestImageAsset(store, stateDir, {
    sessionId: session.id,
    buffer: sharedPng,
    mimeType: 'image/png',
    sourceType: 'upload'
  });
  const userImgAbs = join(stateDir, userImg.localRelPath);
  assert.equal(existsSync(userImgAbs), true);

  const videoPath = join(stateDir, 'shared-frame.mp4');
  const videoBytes = Buffer.concat([fakeIsoBmff('ftyp'), Buffer.from('shared-frame-video')]);
  writeFileSync(videoPath, videoBytes);
  let frameIdx = 0;
  const videoExec: MediaExecBinary = async (cmd, args) => {
    if (args.includes('-version')) return { code: 0, stdout: `${cmd} 7.0`, stderr: '' };
    if (cmd === 'ffprobe') {
      return {
        code: 0,
        stdout: JSON.stringify({
          format: { duration: '2.0' },
          streams: [{ codec_type: 'video', width: 12, height: 12 }]
        }),
        stderr: ''
      };
    }
    const outPath = args[args.length - 1]!;
    frameIdx += 1;
    writeFileSync(outPath, frameIdx === 1 ? sharedPng : derivedOnlyPng);
    return { code: 0, stdout: '', stderr: '' };
  };
  const processed = await processVideoForFallback({
    store,
    stateDir,
    sessionId: session.id,
    filePath: videoPath,
    fileName: 'shared-frame.mp4',
    sha256: sha256(videoBytes),
    settings: { ...defaultMediaSettings(), videoMaxKeyframes: 1, videoExtractAudio: false },
    execBinary: videoExec
  });
  assert.equal(processed.derivation.posterImageAssetId, userImg.id);
  const derivedId = processed.derivation.keyframes[0]!.imageAssetId;
  assert.notEqual(derivedId, userImg.id);
  const derivedAsset = store.getImageAsset(derivedId);
  assert.ok(derivedAsset);
  const derivedAbs = join(stateDir, derivedAsset.localRelPath);
  assert.equal(existsSync(derivedAbs), true);

  store.evictMediaDerivationsForSession(session.id, 0, stateDir);
  // 用户上传的原图行和磁盘文件必须双双完好
  assert.equal(existsSync(userImgAbs), true);
  assert.ok(store.getImageAsset(userImg.id));
  // 纯 derived 帧的文件和 image_assets 行必须双双清理，重新处理不会复用失效资产 ID
  assert.equal(existsSync(derivedAbs), false);
  assert.equal(store.getImageAsset(derivedId), undefined);

  // 4) Gemini 轮询响应流 cancel() 永不 settle 时，超时仍立即返回
  const hungPath = join(stateDir, 'hung-cancel.mp4');
  const hungBytes = Buffer.from('hung-cancel-video');
  writeFileSync(hungPath, hungBytes);
  const hungStream = () => new ReadableStream<Uint8Array>({
    pull() {
      return new Promise(() => {});
    },
    cancel() {
      return new Promise(() => {});
    }
  });
  const hungFetch: typeof fetch = async (url) => {
    if (String(url).includes('/upload/')) {
      return new Response(JSON.stringify(geminiActiveFile('files/hung', 'PROCESSING')), { status: 200 });
    }
    return new Response(hungStream(), { status: 200 });
  };
  const started = Date.now();
  await assert.rejects(
    () => uploadOrReuseGeminiFile({
      store,
      filePath: hungPath,
      mimeType: 'video/mp4',
      sha256: sha256(hungBytes),
      apiKey: 'AIza-hung-key',
      fetchImpl: hungFetch,
      pollIntervalMs: 0,
      maxPollMs: 40,
      sessionId: session.id
    }),
    /timed out/
  );
  assert.ok(Date.now() - started < 1500, 'timeout must not wait on a hung reader.cancel()');

  // 5) 反向顺序：先抽视频帧再上传字节相同的原图，用户原图拥有独立非 derived 资产行，视频 LRU 绝不误删
  const revSession = store.createSession({ title: 'wave8-rev', mode: 'chat', agentId: 'general' });
  const revVideoPath = join(stateDir, 'rev-frame.mp4');
  const revVideoBytes = Buffer.concat([fakeIsoBmff('ftyp'), Buffer.from('rev-frame-video')]);
  writeFileSync(revVideoPath, revVideoBytes);
  const revPng = tinyPng();
  const revExec: MediaExecBinary = async (cmd, args) => {
    if (args.includes('-version')) return { code: 0, stdout: `${cmd} 7.0`, stderr: '' };
    if (cmd === 'ffprobe') {
      return { code: 0, stdout: JSON.stringify({ format: { duration: '1.0' }, streams: [{ codec_type: 'video' }] }), stderr: '' };
    }
    writeFileSync(args[args.length - 1]!, revPng);
    return { code: 0, stdout: '', stderr: '' };
  };
  const revProcessed = await processVideoForFallback({
    store,
    stateDir,
    sessionId: revSession.id,
    filePath: revVideoPath,
    fileName: 'rev-frame.mp4',
    sha256: sha256(revVideoBytes),
    settings: { ...defaultMediaSettings(), videoMaxKeyframes: 1, videoExtractAudio: false },
    execBinary: revExec
  });
  const frameId = revProcessed.derivation.posterImageAssetId!;
  const uploadedAfter = await ingestImageAsset(store, stateDir, {
    sessionId: revSession.id,
    buffer: revPng,
    mimeType: 'image/png',
    sourceType: 'upload'
  });
  assert.notEqual(uploadedAfter.id, frameId);
  assert.equal(uploadedAfter.sourceType, 'upload');
  const uploadedAbs = join(stateDir, uploadedAfter.localRelPath);
  assert.equal(existsSync(uploadedAbs), true);
  store.evictMediaDerivationsForSession(revSession.id, 0, stateDir);
  assert.equal(existsSync(uploadedAbs), true);
  assert.ok(store.getImageAsset(uploadedAfter.id));
  assert.equal(store.getImageAsset(frameId), undefined);

  // 6) STT query 变更（如 api-version）命中新请求，且 401 响应体 cancel() 挂起不卡返回，异常不回显 API key
  const sttAudioPath = join(stateDir, 'query-stt.wav');
  const sttAudioBytes = Buffer.from('RIFFquery-stt-audio');
  writeFileSync(sttAudioPath, sttAudioBytes);
  const sttCalls: string[] = [];
  const queryFetch: typeof fetch = async (url) => {
    sttCalls.push(String(url));
    return new Response(JSON.stringify({ text: `heard:${sttCalls.length}` }), { status: 200 });
  };
  const baseStt = { ...defaultMediaSettings(), sttApiKey: 'sk-query-secret' };
  const r1 = await transcribeAudioFile({
    store, filePath: sttAudioPath, mimeType: 'audio/wav', fileName: 'q.wav', sha256: sha256(sttAudioBytes),
    settings: { ...baseStt, sttBaseUrl: 'https://stt.example/v1?api-version=2024-06' },
    fetchImpl: queryFetch, sessionId: session.id
  });
  const r2 = await transcribeAudioFile({
    store, filePath: sttAudioPath, mimeType: 'audio/wav', fileName: 'q.wav', sha256: sha256(sttAudioBytes),
    settings: { ...baseStt, sttBaseUrl: 'https://stt.example/v1?api-version=2025-01' },
    fetchImpl: queryFetch, sessionId: session.id
  });
  assert.equal(sttCalls.length, 2);
  assert.equal(r1.derivation.text, 'heard:1');
  assert.equal(r2.derivation.text, 'heard:2');

  const sttStart = Date.now();
  await assert.rejects(
    () => transcribeAudioFile({
      store, filePath: sttAudioPath, mimeType: 'audio/wav', fileName: 'q.wav', sha256: sha256(Buffer.from('401-audio')),
      settings: { ...baseStt, sttBaseUrl: 'https://stt.example/v1?api-version=err' },
      fetchImpl: async () => new Response(hungStream(), { status: 401 }),
      sessionId: session.id
    }),
    /HTTP 401/
  );
  assert.ok(Date.now() - sttStart < 1500, 'STT 401 must not wait on hung response.body.cancel()');

  await assert.rejects(
    () => transcribeAudioFile({
      store, filePath: sttAudioPath, mimeType: 'audio/wav', fileName: 'q.wav', sha256: sha256(Buffer.from('leak-audio')),
      settings: { ...baseStt, sttBaseUrl: 'https://stt.example/v1?api-version=leak', sttApiKey: 'sk-abc' },
      fallbackEndpoint: { baseUrl: 'https://fallback.example/v1', apiKey: 'sk-abc-SECRET-TAIL' },
      fetchImpl: async () => { throw new TypeError('dial failed with sk-abc-SECRET-TAIL and sk-abc'); },
      sessionId: session.id
    }),
    (error: unknown) =>
      error instanceof Error
      && error.message.startsWith('Audio transcription request failed: ')
      && error.message.includes('[redacted]')
      && !error.message.includes('sk-abc')
      && !error.message.includes('SECRET-TAIL')
  );

  await assert.rejects(
    () => transcribeAudioFile({
      store, filePath: sttAudioPath, mimeType: 'audio/wav', fileName: 'q.wav', sha256: sha256(Buffer.from('leak-bearer')),
      settings: { ...baseStt, sttBaseUrl: 'https://stt.example/v1?api-version=bearer', sttApiKey: "sk-super'secret-xyz" },
      fetchImpl: async () => { throw new TypeError("Invalid header Authorization: Bearer sk-super'secret-xyz"); },
      sessionId: session.id
    }),
    (error: unknown) =>
      error instanceof Error
      && error.message.startsWith('Audio transcription request failed: ')
      && error.message.includes('[redacted]')
      && !error.message.includes('sk-super')
      && !error.message.includes('secret-xyz')
  );

  // 响应返回瞬间已中止且 body.cancel() 挂起时，调用 cancel() 且立即抛 AbortError 不阻塞
  const postAbort = new AbortController();
  let cancelCalled = 0;
  const trackedHungStream = new ReadableStream<Uint8Array>({
    pull() { return new Promise(() => {}); },
    cancel() {
      cancelCalled += 1;
      return new Promise(() => {});
    }
  });
  const abortStart = Date.now();
  await assert.rejects(
    () => transcribeAudioFile({
      store, filePath: sttAudioPath, mimeType: 'audio/wav', fileName: 'q.wav', sha256: sha256(Buffer.from('post-abort-audio')),
      settings: { ...baseStt, sttBaseUrl: 'https://stt.example/v1?api-version=postabort' },
      fetchImpl: async () => {
        postAbort.abort();
        return new Response(trackedHungStream, { status: 200 });
      },
      signal: postAbort.signal,
      sessionId: session.id
    }),
    (error: unknown) => error instanceof Error && error.name === 'AbortError'
  );
  assert.equal(cancelCalled, 1);
  assert.ok(Date.now() - abortStart < 1500, 'post-response abort must not wait on hung response.body.cancel()');
});
