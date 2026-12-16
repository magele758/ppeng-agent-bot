import assert from 'node:assert/strict';
import test from 'node:test';
import { isToolObservationCaption, TOOL_OBSERVATION_CAPTION } from '../chat-images.ts';
import type { ChatMessage } from '../types.ts';
import { formatToolJsonPreview, parseLiteMessages, renderLiteMarkdown } from './message-parts.ts';

const AC4 = '[AC:lite-minimal-console#AC-4]';
const AC6 = '[AC:lite-minimal-console#AC-6]';

test(`persisted tool calls pick up tool rows and hide system and tool messages ${AC4}`, () => {
  const messages = [
    { role: 'system', parts: [{ type: 'text', text: 'hidden system' }] },
    {
      id: 'user-1',
      createdAt: '2026-12-16T00:00:00Z',
      role: 'user',
      parts: [
        { type: 'text', text: '  hello  ' },
        { type: 'text', text: '   ' },
        { type: 'image', assetId: 'img-1', mimeType: 'image/png', alt: 'shot' },
        { type: 'image', assetId: '   ', mimeType: 'image/png' },
      ],
    },
    {
      role: 'assistant',
      parts: [
        { type: 'reasoning', text: ' planning ' },
        { type: 'reasoning', text: '  ' },
        { type: 'tool_call', toolCallId: 'c1', name: 'bash', input: { cmd: 'ls' } },
        { type: 'tool_call', toolCallId: 'c2', name: 'read_file', input: { path: 'a.ts' } },
        { type: 'text', text: 'done' },
        {
          type: 'surface_update',
          surfaceId: 'card',
          catalogId: 'catalog-1',
          messages: [
            { version: 'v0.9', createSurface: { surfaceId: 'card', catalogId: 'catalog-1' } },
            { ignored: true },
            null,
          ],
        },
      ],
    },
    {
      role: 'tool',
      parts: [{ type: 'tool_result', toolCallId: 'c1', name: 'bash', content: 'file.txt', ok: true }],
    },
    {
      role: 'assistant',
      parts: [{ type: 'tool_result', toolCallId: 'c2', name: 'read_file', content: 'body', ok: false }],
    },
  ] as ChatMessage[];

  const views = parseLiteMessages(messages);
  assert.equal(views.length, 3);
  assert.deepEqual(views.map((view) => view.role), ['user', 'assistant', 'assistant']);

  const user = views[0];
  assert.equal(user?.id, 'user-1');
  assert.equal(user?.createdAt, '2026-12-16T00:00:00Z');
  assert.equal(user?.text, 'hello');
  assert.deepEqual(user?.images, [{ assetId: 'img-1', alt: 'shot', mimeType: 'image/png' }]);
  assert.equal(user?.hasVisibleContent, true);

  const assistant = views[1];
  assert.equal(assistant?.id, 'lite-msg-2');
  assert.deepEqual(assistant?.reasoning, ['planning']);
  assert.equal(assistant?.text, 'done');
  assert.equal(assistant?.tools.length, 2);
  assert.equal(assistant?.tools[0]?.pending, false);
  assert.equal(assistant?.tools[0]?.ok, true);
  assert.equal(assistant?.tools[0]?.resultContent, 'file.txt');
  assert.equal(assistant?.tools[1]?.pending, false);
  assert.equal(assistant?.tools[1]?.resultContent, 'body');
  assert.equal(assistant?.tools[1]?.ok, false);
  assert.equal(assistant?.a2uiEnvelopes.length, 1);
  assert.equal(assistant?.hasVisibleContent, true);
  assert.equal(views.some((view) => view.text.includes('hidden system')), false);
});

test(`an inline assistant tool result pairs onto its call and a caption stays a sentinel ${AC4}`, () => {
  const messages = [
    {
      role: 'user',
      parts: [{ type: 'text', text: `  ${TOOL_OBSERVATION_CAPTION}  ` }],
    },
    {
      role: 'assistant',
      parts: [
        { type: 'tool_call', toolCallId: 'c9', name: 'bash', input: { cmd: 'pwd' } },
        { type: 'tool_result', toolCallId: 'c9', name: 'bash', content: '/tmp', ok: true },
      ],
    },
    {
      role: 'assistant',
      parts: [{ type: 'text', text: '   ' }],
    },
  ] as ChatMessage[];

  const views = parseLiteMessages(messages);
  assert.equal(views[0]?.text, TOOL_OBSERVATION_CAPTION);
  assert.equal(isToolObservationCaption(views[0]?.text), true);
  assert.equal(views[1]?.tools[0]?.pending, false);
  assert.equal(views[1]?.tools[0]?.resultContent, '/tmp');
  assert.equal(views[1]?.tools[0]?.ok, true);
  assert.equal(views[2]?.hasVisibleContent, false);
  assert.equal(views[2]?.text, '');
});

test(`markdown strips clock marks and escapes raw html ${AC4}`, () => {
  const html = renderLiteMarkdown('[conversation-clock]\nHello <script>alert(1)</script>');
  assert.match(html, /Hello/);
  assert.equal(html.includes('conversation-clock'), false);
  assert.equal(html.includes('<script>'), false);
  assert.match(html, /&lt;script&gt;/);
  assert.equal(renderLiteMarkdown('   '), '');
});

test(`tool previews stringify objects and clip long text ${AC4}`, () => {
  assert.equal(formatToolJsonPreview({ cmd: 'ls' }, 80), '{\n  "cmd": "ls"\n}');
  assert.equal(formatToolJsonPreview('abcdef', 4), 'abc…');
  assert.equal(formatToolJsonPreview('  hi  ', 10), 'hi');
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  assert.equal(typeof formatToolJsonPreview(cycle), 'string');
});

test(`a later tool result does not leak into another session's parsed row ${AC6}`, () => {
  const botA = [
    { role: 'assistant', parts: [{ type: 'tool_call', toolCallId: 'a', name: 'bash', input: { cmd: 'a' } }] },
    { role: 'tool', parts: [{ type: 'tool_result', toolCallId: 'a', name: 'bash', content: 'from-a', ok: true }] },
  ] as ChatMessage[];
  const botB = [
    { role: 'assistant', parts: [{ type: 'tool_call', toolCallId: 'b', name: 'bash', input: { cmd: 'b' } }] },
    { role: 'system', parts: [{ type: 'text', text: 'from-a' }] },
  ] as ChatMessage[];

  const viewA = parseLiteMessages(botA);
  const viewB = parseLiteMessages(botB);
  assert.equal(viewA[0]?.tools[0]?.resultContent, 'from-a');
  assert.equal(viewA[0]?.tools[0]?.pending, false);
  assert.equal(viewB.length, 1);
  assert.equal(viewB[0]?.tools[0]?.pending, true);
  assert.equal(viewB[0]?.tools[0]?.resultContent, undefined);
  assert.equal(viewB.some((view) => view.text.includes('from-a')), false);
});
