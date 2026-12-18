import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MEDIA_FILE_ACCEPT,
  buildAttachmentMediaUrl,
  classifyFileMediaKind,
  formatDurationMs,
  formatMediaBytes,
  isAcceptedMediaFile,
} from './media-utils.ts';
import { getMediaSettings, patchMediaSettings, roomAttachmentUrl, sessionAttachmentUrl } from './api.ts';


test(`classify and accept image audio video files [AC:multimodal-chat-flow#AC-1] [AC:multimodal-chat-flow#AC-3] [AC:multimodal-chat-flow#AC-8]`, () => {
  assert.equal(classifyFileMediaKind({ type: 'image/png', name: 'a.txt' }), 'image');
  assert.equal(classifyFileMediaKind({ type: 'audio/webm', name: 'note.webm' }), 'audio');
  assert.equal(classifyFileMediaKind({ type: 'video/mp4', name: 'clip.mp4' }), 'video');
  assert.equal(classifyFileMediaKind({ type: '', name: 'photo.JPG' }), 'image');
  assert.equal(classifyFileMediaKind({ type: 'application/octet-stream', name: 'clip.mp4' }), 'video');
  assert.equal(classifyFileMediaKind({ type: '', name: 'notes.txt' }), 'other');
  assert.equal(isAcceptedMediaFile({ type: 'audio/mpeg', name: 'a.mp3' }), true);
  assert.equal(isAcceptedMediaFile({ name: 'notes.txt' }), false);
  assert.match(MEDIA_FILE_ACCEPT, /audio\/\*/);
  assert.match(MEDIA_FILE_ACCEPT, /video\/\*/);
});

test(`format duration and bytes [AC:multimodal-chat-flow#AC-1] [AC:multimodal-chat-flow#AC-3] [AC:multimodal-chat-flow#AC-8]`, () => {
  assert.equal(formatDurationMs(0), '0:00');
  assert.equal(formatDurationMs(999), '0:00');
  assert.equal(formatDurationMs(65_000), '1:05');
  assert.equal(formatDurationMs(Number.NaN), '0:00');
  assert.equal(formatDurationMs(-5), '0:00');
  assert.equal(formatMediaBytes(0), '0 B');
  assert.equal(formatMediaBytes(1024), '1 KB');
  assert.equal(formatMediaBytes(1536), '1.5 KB');
  assert.equal(formatMediaBytes(1024 * 1024), '1 MB');
  assert.equal(formatMediaBytes(-1), '0 B');
});

test(`attachment urls follow session and room routes [AC:multimodal-chat-flow#AC-1] [AC:multimodal-chat-flow#AC-3] [AC:multimodal-chat-flow#AC-8]`, () => {
  const session = buildAttachmentMediaUrl('a b', 'id/1', 'poster');
  assert.equal(session, '/api/sessions/a%20b/attachments/id%2F1?variant=poster');
  assert.equal(sessionAttachmentUrl('a b', 'id/1'), '/api/sessions/a%20b/attachments/id%2F1');
  assert.equal(roomAttachmentUrl('room 1', 'att/2'), '/api/bot-rooms/room%201/attachments/att%2F2');
});

test(`media settings client reads settings and effective flags [AC:multimodal-chat-flow#AC-1] [AC:multimodal-chat-flow#AC-3] [AC:multimodal-chat-flow#AC-8]`, async (t) => {
  const calls: Array<{ path: string; method: string; body?: string }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    calls.push({ path, method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? init.body : undefined });
    const payload = init?.method === 'PATCH'
      ? { sttModel: 'whisper-1', sttApiKey: '', sttApiKeySet: true, effective: { ffmpegAvailable: false, ffprobeAvailable: true, sharpAvailable: false, sttConfigured: true } }
      : { settings: { sttModel: 'whisper-1', sttApiKey: '', sttApiKeySet: false }, effective: { ffmpegAvailable: true, ffprobeAvailable: false, sharpAvailable: true, sttConfigured: false } };
    return new Response(JSON.stringify(payload), { status: 200 });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = original; });

  const loaded = await getMediaSettings();
  assert.equal(loaded.settings.sttModel, 'whisper-1');
  assert.equal(loaded.settings.sttApiKeySet, false);
  assert.equal(loaded.effective.ffmpegAvailable, true);
  assert.equal(loaded.effective.sharpAvailable, true);
  assert.equal(loaded.effective.sttConfigured, false);

  const saved = await patchMediaSettings({ sttModel: 'whisper-1', videoExtractAudio: true });
  assert.equal(saved.effective.ffprobeAvailable, true);
  assert.equal(saved.effective.sttConfigured, true);
  assert.equal(saved.settings.sttApiKeySet, true);
  assert.equal(calls[0]?.path, '/api/media/settings');
  assert.equal(calls[1]?.method, 'PATCH');
  assert.equal(JSON.parse(calls[1]?.body ?? '{}').videoExtractAudio, true);
});
