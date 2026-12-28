import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTsxModuleLoader } from '../test-utils/tsx-module-loader.ts';

const STAMP = '[written 2026-10-27 17:29 Asia/Shanghai]';
const BODY = '文件结构和用户消息的位置对上了。我按会话抽出今天的标题和用户原话。';

const here = path.dirname(fileURLToPath(import.meta.url));
const loader = createTsxModuleLoader({ webRoot: path.resolve(here, '..') });

const ui = loader.load(path.join(here, 'ChatTurns.tsx')) as {
  ChatTurnFromMessage: React.ComponentType<Record<string, unknown>>;
};

function renderBubble(parts: unknown[]): string {
  return renderToStaticMarkup(
    React.createElement(ui.ChatTurnFromMessage, {
      m: { id: 'msg-written', role: 'assistant', parts },
      sessionId: 'sess-written'
    })
  );
}

test('气泡不展示 [written … Asia/Shanghai] 这种行，正文其余部分还在 [AC:chat-bubble-written-stamp#AC-1]', () => {
  const stored = `${STAMP}\n${BODY}\n`;
  const html = renderBubble([
    { type: 'text', text: stored },
    { type: 'tool_call', toolCallId: 'call-1', name: 'bash', input: { command: 'pwd' } }
  ]);
  assert.equal(stored.includes(STAMP), true);
  assert.equal(html.includes('[written'), false);
  assert.equal(html.includes('Asia/Shanghai'), false);
  assert.match(html, /chat-bubble__md/);
  assert.match(html, /文件结构和用户消息的位置对上了/);
  assert.match(html, /我按会话抽出今天的标题和用户原话/);
  assert.match(html, /纠错转评测/);
  assert.match(html, /chat-tool-fold/);
  assert.match(html, />bash</);
});

test('正文中间的写入时间和会话时钟行也不进气泡 [AC:chat-bubble-written-stamp#AC-2]', () => {
  const first = 'Grok 的用户原话被系统提示淹没了。我把标题补上。';
  const clock = '[conversation-clock] Current time: 2026-10-27 17:29 Tuesday (Asia/Shanghai). This is the only current date.';
  const html = renderBubble([
    { type: 'text', text: `${first}\n\n${STAMP}\n${first}\n${clock}\n收尾还在。` }
  ]);
  assert.equal(html.includes('[written'), false);
  assert.equal(html.includes('[conversation-clock]'), false);
  assert.equal(html.includes('Current time:'), false);
  assert.equal(html.split(first).length - 1, 2);
  assert.match(html, /收尾还在/);
});

test('提到时区或别的方括号标记时气泡仍显示原文 [AC:chat-bubble-written-stamp#AC-3]', () => {
  const prose = '今天的时区是 Asia/Shanghai，不是写入标记。\n[NO_UPDATE]\n句子里提到 [written note] 但不是时间戳。';
  const html = renderBubble([{ type: 'text', text: prose }]);
  assert.match(html, /Asia\/Shanghai/);
  assert.match(html, /\[NO_UPDATE\]/);
  assert.match(html, /\[written note\]/);
});
