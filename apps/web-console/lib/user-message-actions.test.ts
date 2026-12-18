import test from 'node:test';
import assert from 'node:assert/strict';
import { retryMessageBody, runMessageRetry } from './user-message-actions.ts';

test('retry keeps audio and video asset ids [AC:multimodal-chat-flow#AC-1] [AC:multimodal-chat-flow#AC-3] [AC:multimodal-chat-flow#AC-8]', () => {
  const message = {
    role: 'user' as const,
    parts: [
      { type: 'text' as const, text: 'listen', attachmentRefs: [{ id: 'att-old', name: 'a.txt' }, { id: 'aud-1', name: 'dup' }] },
      { type: 'image' as const, assetId: 'img-1', mimeType: 'image/png' },
      { type: 'audio' as const, assetId: 'aud-1', mimeType: 'audio/webm', durationMs: 1200, fileName: 'voice.webm', sizeBytes: 10 },
      { type: 'video' as const, assetId: 'vid-1', mimeType: 'video/mp4', durationMs: 3000, width: 640, height: 360, posterAssetId: 'poster-1', fileName: 'clip.mp4', sizeBytes: 20 },
      { type: 'audio' as const, assetId: '  ', mimeType: 'audio/webm' },
      { type: 'video' as const, assetId: 'vid-1', mimeType: 'video/mp4' }
    ],
    replyTo: { messageId: 'm0', botId: 'bot', excerpt: 'quote' }
  };
  assert.deepEqual(retryMessageBody(message), {
    message: 'listen',
    imageAssetIds: ['img-1'],
    attachmentIds: ['att-old', 'aud-1', 'vid-1'],
    replyTo: message.replyTo
  });
});

test('retry preserves selected text images and quote [AC:user-message-actions#AC-3]', () => {
 const message = { role: 'user' as const, parts: [{ type: 'text' as const, text: 'original', attachmentRefs: [{id:'att-old', name:'config.ts'}] }, { type: 'image' as const, assetId: 'img-1', mimeType: 'image/png' }], replyTo: { messageId: 'm0', botId: 'bot', excerpt: 'quote' } };
 assert.deepEqual(retryMessageBody(message), { message: 'original', imageAssetIds: ['img-1'], attachmentIds: ['att-old'], replyTo: message.replyTo });
});
test('retry lock rejects duplicates and stale sessions and releases after failure [AC:user-message-actions#AC-4]', async () => {
 const lock = { current: false }; let selected = 's1'; let count = 0; let release!: () => void;
 const ports = { lock, selected: () => selected, busy: () => false, run: async () => { count++; await new Promise<void>(r => { release = r; }); throw Error('offline'); } };
 const first = runMessageRetry(ports, 's1', { role: 'user', parts: [] });
 await runMessageRetry(ports, 's1', { role: 'user', parts: [] });
 assert.equal(count, 1); release(); await assert.rejects(first, /offline/); assert.equal(lock.current, false);
 selected = 's2'; await runMessageRetry(ports, 's1', { role: 'user', parts: [] }); assert.equal(count, 1);
 await runMessageRetry({ ...ports, busy: () => true }, 's2', { role: 'user', parts: [] }); assert.equal(count, 1);
});
