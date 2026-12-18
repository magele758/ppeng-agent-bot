import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { AttachmentIngestService } from '../dist/ingestion/attachment-ingest-service.js';
import { preClassifyKind, isAudioFileName, isVideoFileName } from '../dist/ingestion/classify.js';
import { withAttachmentContent } from '../dist/ingestion/message-attachments.js';
import { buildAttachmentCard } from '../dist/ingestion/attachment-card.js';
import { writeIngestionSettings } from '../dist/ingestion/settings.js';
import { writeMediaSettings } from '../dist/media/settings.js';
import { createLogger } from '../dist/logger.js';
import { SqliteStateStore } from '../dist/storage.js';
import { PayloadTooLargeError } from '../dist/errors.js';


function openSvc(t) {
  const dir = createTempDir(t, 'multimodal-ingest-');
  const store = new SqliteStateStore(join(dir, 'state.db'));
  const svc = new AttachmentIngestService({ store, stateDir: dir, log: createLogger('multimodal-ingest') });
  const session = store.createSession({ title: 'mm', mode: 'chat', agentId: 'general' });
  t.after(() => { store.db.close(); });
  return { dir, store, svc, session };
}

// A rejected media upload is stored as original.mp3 / original.mp4, not under the caller's file name.
function partials(dir) {
  const hits = [];
  const walk = (current) => {
    if (!existsSync(current)) return;
    for (const name of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, name.name);
      if (name.isDirectory()) walk(path);
      else if (name.name.endsWith('.partial') || name.name.includes('big') || name.name.includes('original.mp')) hits.push(path);
    }
  };
  walk(dir);
  return hits;
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function classified(fileName, mimeType) {
  return preClassifyKind({
    fileName,
    ...(mimeType ? { mimeType } : {}),
    source: 'upload',
    index: 0,
    spec: { via: 'none' }
  });
}

function isPayloadTooLarge(err) {
  if (err instanceof PayloadTooLargeError) return true;
  return typeof err === 'object' && err !== null && err.statusCode === 413;
}

async function assertNoUpload(dir, store, sessionId, run) {
  await assert.rejects(run, (err) => isPayloadTooLarge(err));
  assert.deepEqual(partials(dir), []);
  assert.deepEqual(store.listAttachmentsForSession(sessionId), []);
}

function assertReadyMedia(dir, attachment, expected) {
  assert.equal(attachment.status, 'ready');
  assert.equal(attachment.kind, expected.kind);
  assert.notEqual(attachment.statusReason, 'binary_text_unsupported');
  assert.equal(attachment.mimeType, expected.mimeType);
  assert.equal(attachment.sizeBytes, expected.buf.length);
  assert.equal(attachment.sha256, sha256(expected.buf));
  assert.ok(attachment.localRelPath);
  const abs = join(dir, attachment.localRelPath);
  assert.equal(existsSync(abs), true);
  assert.equal(sha256(readFileSync(abs)), attachment.sha256);
}

test(`[AC:multimodal-chat-flow#AC-3] [AC:multimodal-chat-flow#AC-4] preClassifyKind maps audio, video, and source text without regressing other kinds`, () => {
  const cases = [
    ['song.mp3', undefined, 'audio'],
    ['song.wav', undefined, 'audio'],
    ['song.ogg', undefined, 'audio'],
    ['talk.webm', 'audio/webm', 'audio'],
    ['talk.webm', undefined, 'video'],
    ['talk.webm', 'video/webm', 'video'],
    ['clip.mp4', undefined, 'video'],
    ['clip.mov', undefined, 'video'],
    ['note.ts', 'video/mp2t', 'rawtext'],
    ['note.mts', 'video/mp2t', 'rawtext'],
    ['note.cts', 'video/mp2t', 'rawtext'],
    ['readme.md', undefined, 'rawtext'],
    ['spec.pdf', undefined, 'workspace'],
    ['shot.png', undefined, 'image']
  ];
  for (const [fileName, mimeType, kind] of cases) {
    assert.equal(classified(fileName, mimeType), kind, fileName);
  }
  assert.equal(isAudioFileName('song.mp3'), true);
  assert.equal(isAudioFileName('song.wav'), true);
  assert.equal(isAudioFileName('song.ogg'), true);
  assert.equal(isAudioFileName('talk.webm', 'audio/webm'), true);
  assert.equal(isAudioFileName('talk.webm'), false);
  assert.equal(isAudioFileName('talk.webm', 'video/webm'), false);
  assert.equal(isAudioFileName('note.ts', 'video/mp2t'), false);
  assert.equal(isVideoFileName('talk.webm'), true);
  assert.equal(isVideoFileName('talk.webm', 'video/webm'), true);
  assert.equal(isVideoFileName('talk.webm', 'audio/webm'), false);
  assert.equal(isVideoFileName('clip.mp4'), true);
  assert.equal(isVideoFileName('clip.mov'), true);
  assert.equal(isVideoFileName('note.ts', 'video/mp2t'), false);
  assert.equal(isVideoFileName('note.mts', 'video/mp2t'), false);
  assert.equal(isVideoFileName('note.cts', 'video/mp2t'), false);
});

test(`[AC:multimodal-chat-flow#AC-3] [AC:multimodal-chat-flow#AC-4] streaming ingest stores a small mp3 and mp4 as ready media and keeps note.ts as rawtext`, async (t) => {
  const { dir, svc, session } = openSvc(t);
  const mp3 = Buffer.from('ID3-small-audio-bytes');
  const mp3Saved = await svc.ingestStream(session.id, Readable.from([mp3]), {
    fileName: 'clip.mp3',
    mimeType: 'audio/mpeg'
  });
  assertReadyMedia(dir, mp3Saved.attachment, { kind: 'audio', mimeType: 'audio/mpeg', buf: mp3 });

  const mp4 = Buffer.from('ftyp-small-video-bytes');
  const mp4Saved = await svc.ingestStream(session.id, Readable.from([mp4]), { fileName: 'clip.mp4' });
  assertReadyMedia(dir, mp4Saved.attachment, { kind: 'video', mimeType: 'video/mp4', buf: mp4 });

  const note = Buffer.from('export const n = 1\n');
  const noteSaved = await svc.ingestStream(session.id, Readable.from([note]), {
    fileName: 'note.ts',
    mimeType: 'video/mp2t'
  });
  assert.equal(noteSaved.attachment.kind, 'rawtext');
  assert.notEqual(noteSaved.attachment.kind, 'video');
});

test(`[AC:multimodal-chat-flow#AC-6] audio above audioMaxBytes is rejected and leaves no partial or original.mp3`, async (t) => {
  const { dir, store, svc, session } = openSvc(t);
  writeMediaSettings(store, { audioMaxBytes: 256 * 1024 });
  const buf = Buffer.alloc(256 * 1024 + 64, 7);
  await assertNoUpload(dir, store, session.id, () => svc.ingestStream(session.id, Readable.from([buf]), {
    fileName: 'big.mp3',
    mimeType: 'audio/mpeg'
  }));
});

test(`[AC:multimodal-chat-flow#AC-6] video above videoMaxBytes is rejected and leaves no partial or original.mp4`, async (t) => {
  const { dir, store, svc, session } = openSvc(t);
  writeMediaSettings(store, { videoMaxBytes: 1024 * 1024 });
  const buf = Buffer.alloc(1024 * 1024 + 64, 7);
  await assertNoUpload(dir, store, session.id, () => svc.ingestStream(session.id, Readable.from([buf]), {
    fileName: 'big.mp4',
    mimeType: 'video/mp4'
  }));
});

test(`[AC:multimodal-chat-flow#AC-6] base64 audio above the ingestion maxBytes cap is rejected and leaves no file`, async (t) => {
  const { dir, store, svc, session } = openSvc(t);
  writeMediaSettings(store, { audioMaxBytes: 50 * 1024 * 1024 });
  writeIngestionSettings(store, { maxBytes: 300 * 1024 });
  const buf = Buffer.alloc(300 * 1024 + 32, 3);
  await assertNoUpload(dir, store, session.id, () => svc.ingestBase64(session.id, {
    dataBase64: buf.toString('base64'),
    fileName: 'big.mp3',
    mimeType: 'audio/mpeg'
  }));
});

test(`[AC:multimodal-chat-flow#AC-3] [AC:multimodal-chat-flow#AC-6] audio under the audio cap still becomes a ready attachment`, async (t) => {
  const { dir, store, svc, session } = openSvc(t);
  writeMediaSettings(store, { audioMaxBytes: 256 * 1024 });
  const buf = Buffer.from('ID3-under-cap');
  const saved = await svc.ingestStream(session.id, Readable.from([buf]), {
    fileName: 'ok.mp3',
    mimeType: 'audio/mpeg'
  });
  assertReadyMedia(dir, saved.attachment, { kind: 'audio', mimeType: 'audio/mpeg', buf });
});

test(`[AC:multimodal-chat-flow#AC-3] [AC:multimodal-chat-flow#AC-4] withAttachmentContent expands one audio part and one video part and does not duplicate them`, () => {
  const sessionId = 'sess-media';
  const audio = {
    id: 'att-audio',
    sessionId,
    fileName: 'voice.mp3',
    kind: 'audio',
    sizeBytes: 2048,
    status: 'ready',
    sourceType: 'upload',
    createdAt: '2026-01-01T00:00:00.000Z'
  };
  const video = {
    id: 'att-video',
    sessionId,
    fileName: 'clip.mov',
    kind: 'video',
    mimeType: 'video/quicktime',
    sizeBytes: 4096,
    status: 'ready',
    sourceType: 'upload',
    createdAt: '2026-01-01T00:00:00.000Z'
  };
  const rows = new Map([audio, video].map((row) => [row.id, row]));
  const lookup = {
    listSentAttachments() {
      return [audio, video].map((row) => ({ id: row.id }));
    },
    getAttachment(id) {
      return rows.get(id);
    }
  };
  const message = {
    id: 'm-1',
    sessionId,
    role: 'user',
    parts: [{ type: 'text', text: '请看附件', attachmentRefs: [{ id: audio.id }, { id: video.id }] }],
    createdAt: '2026-01-01T00:00:00.000Z'
  };

  const once = withAttachmentContent([message], sessionId, lookup, 100_000);
  assertMediaParts(once, audio, video);
  const twice = withAttachmentContent(once, sessionId, lookup, 100_000);
  assertMediaParts(twice, audio, video);

  const card = buildAttachmentCard({ store: lookup, sessionId });
  assert.ok(card);
  assert.match(card, /audio/);
  assert.match(card, /video/);
  assert.match(card, /2\.0KB/);
  assert.match(card, /4\.0KB/);
});

function partsNamed(messages, type) {
  const latest = messages[messages.length - 1];
  return latest.parts.filter((part) => part.type === type);
}

function assertMediaParts(messages, audio, video) {
  const latest = messages[messages.length - 1];
  const text = latest.parts.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
  assert.match(text, /请看附件/);
  assert.match(text, new RegExp(audio.id));
  assert.match(text, new RegExp(video.id));
  const audioParts = partsNamed(messages, 'audio');
  const videoParts = partsNamed(messages, 'video');
  assert.equal(audioParts.length, 1);
  assert.equal(videoParts.length, 1);
  assert.equal(audioParts[0].assetId, audio.id);
  assert.equal(audioParts[0].mimeType, 'audio/mpeg');
  assert.equal(audioParts[0].fileName, audio.fileName);
  assert.equal(audioParts[0].sizeBytes, audio.sizeBytes);
  assert.equal(videoParts[0].assetId, video.id);
  assert.equal(videoParts[0].mimeType, 'video/quicktime');
  assert.equal(videoParts[0].fileName, video.fileName);
  assert.equal(videoParts[0].sizeBytes, video.sizeBytes);
}

test(`[AC:multimodal-chat-flow#AC-3] listSentAttachments keeps mimeType and sizeBytes after a sent mp3`, async (t) => {
  const { svc, store, session } = openSvc(t);
  const buf = Buffer.from('ID3-sent-fields');
  const saved = await svc.ingestStream(session.id, Readable.from([buf]), {
    fileName: 'sent.mp3',
    mimeType: 'audio/mpeg'
  });
  assert.equal(saved.attachment.status, 'ready');
  assert.equal(saved.attachment.kind, 'audio');
  store.appendMessage(session.id, 'user', [{
    type: 'text',
    text: 'hi',
    attachmentRefs: [{ id: saved.attachment.id }]
  }]);
  const sent = store.listSentAttachments(session.id);
  const row = sent.find((item) => item.id === saved.attachment.id);
  assert.ok(row);
  assert.equal(row.mimeType, 'audio/mpeg');
  assert.equal(row.sizeBytes, buf.length);
});
