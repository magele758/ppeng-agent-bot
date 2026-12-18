import assert from 'node:assert/strict';
import test from 'node:test';
import { uploadFailureMessage } from '../../lib/lite/upload-result.ts';
import { bubbleMediaViews, roomMessageParts, withoutFailedUpload } from './group-media.ts';

test('HTTP 201 status failed is not a sendable attachment', () => {
  assert.equal(uploadFailureMessage({ status: 'failed', error: 'corrupt image' }), 'corrupt image');
  assert.equal(
    uploadFailureMessage({ attachment: { id: 'bad', status: 'failed', error: 'corrupt image' } }),
    'corrupt image',
  );
  assert.equal(uploadFailureMessage({ attachment: { status: 'failed', error: 'corrupt image' } }), 'corrupt image');
  assert.equal(uploadFailureMessage({ attachment: { id: 'ok', status: 'ready' } }), '');
});

test('a failed group upload revokes the preview url and leaves the queue', () => {
  const revoked: string[] = [];
  const original = URL.revokeObjectURL;
  URL.revokeObjectURL = (url: string) => { revoked.push(String(url)); };
  try {
    const left = withoutFailedUpload(
      [{ id: 'keep' }, { id: 'bad' }],
      'bad',
      'blob:bad',
    );
    assert.deepEqual(left.map((item) => item.id), ['keep']);
    assert.deepEqual(revoked, ['blob:bad']);
  } finally {
    URL.revokeObjectURL = original;
  }
});

test('refreshed mediaParts render audio and video from another session', () => {
  const fromDaemon = roomMessageParts({
    parts: [
      { type: 'audio', assetId: 'aud-x', mimeType: 'audio/webm', fileName: 'note.webm' },
      { type: 'video', assetId: 'vid-x', mimeType: 'video/mp4', fileName: 'clip.mp4' },
    ],
  });
  const views = bubbleMediaViews('room-9', 'host-session', ['aud-x', 'vid-x'], fromDaemon, new Map());
  assert.equal(views[0]?.kind, 'audio');
  assert.equal(views[0]?.src, '/api/bot-rooms/room-9/attachments/aud-x');
  assert.equal(views[1]?.kind, 'video');
  assert.equal(views[1]?.src, '/api/bot-rooms/room-9/attachments/vid-x');
  const preferred = roomMessageParts({
    mediaParts: [{ type: 'audio', assetId: 'aud-y', mimeType: 'audio/mpeg' }],
    parts: [{ type: 'video', assetId: 'vid-y', mimeType: 'video/mp4' }],
  });
  assert.equal(preferred?.[0]?.assetId, 'aud-y');
});
