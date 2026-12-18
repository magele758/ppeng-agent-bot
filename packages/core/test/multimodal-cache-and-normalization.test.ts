import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { detectImageIntegrityError, ingestImageAsset } from '../dist/image-assets.js';
import { SqliteStateStore } from '../dist/storage.js';
import { ensureMediaDerivationSchema } from '../dist/stores/media-derivation-store.js';
import {
  AudioSttNotConfiguredError,
  ImageIntegrityRejectedError,
  VIDEO_DERIVATION_SESSION_BUDGET_BYTES,
  VideoProcessorUnavailableError,
  defaultMediaSettings,
  geminiFileVariantKey,
  imageNormalizeVariantKey,
  normalizeImageForModel,
  processVideoForFallback,
  transcribeAudioFile,
  uploadOrReuseGeminiFile,
  validateImageIntegrity,
  videoBundleVariantKey,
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
  const clip = Buffer.from('not-a-real-mp4');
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
  assert.equal(store.getMediaDerivation(digest, 'video_bundle', videoBundleVariantKey(settings))?.id, first.record.id);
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
