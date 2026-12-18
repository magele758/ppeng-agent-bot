import assert from 'node:assert/strict';
import test from 'node:test';
import { parseLiteMessages } from '../../lib/lite/message-parts.ts';
import type { ChatMessage } from '../../lib/types.ts';
import { lastRetrySourceId, lastRetryText, liteRetrySubmit } from './lite-transcript.ts';

test('retry binds the persisted message id when display text would not match', () => {
  const messages = [{
    id: 'u-odd',
    role: 'user',
    parts: [
      { type: 'text', text: 'watch [tag]\n\n\nclip' },
      { type: 'video', assetId: 'vid-odd', mimeType: 'video/mp4', fileName: 'clip.mp4' },
    ],
  }, {
    id: 'a-odd',
    role: 'assistant',
    parts: [{ type: 'text', text: 'ok' }],
  }] as ChatMessage[];
  const views = parseLiteMessages(messages);
  const requested = lastRetryText(views);
  const sourceId = lastRetrySourceId(views);
  assert.equal(sourceId, 'u-odd');
  assert.equal(liteRetrySubmit(messages, requested).attachmentIds, undefined);
  assert.deepEqual(liteRetrySubmit(messages, requested, sourceId).attachmentIds, ['vid-odd']);
});
