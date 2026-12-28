import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTsxModuleLoader } from '../test-utils/tsx-module-loader.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const loader = createTsxModuleLoader({ webRoot: path.resolve(here, '..') });

const ui = loader.load(path.join(here, 'ChatTurns.tsx')) as {
  ChatTurnIfVisible: React.ComponentType<Record<string, unknown>>;
};

function renderTurn(role: string, text: string, key?: string): string {
  return renderToStaticMarkup(
    React.createElement(ui.ChatTurnIfVisible, {
      m: { id: 'msg-routine', role, parts: [{ type: 'text', text }], ...(key ? { key } : {}) },
      sessionId: 'sess-routine'
    })
  );
}

test('已写入主对话的无结论定时回执不再显示 [AC:routine-quiet-chat#AC-2]', () => {
  const narration = '定时任务醒了。我只核对 omp 这两分钟有没有新结论。';
  for (const body of [`${narration}\n[NO_UPDATE]`, `${narration} [NO_UPDATE]`]) {
    const html = renderTurn(
      'assistant',
      `[routine:盯流式重复修复] completed\n${body}\nRun: run_1 · /api/sessions/child`,
      'routine-result:run_1'
    );
    assert.equal(html.includes('routine-result-card'), false);
    assert.equal(html.includes('定时任务醒了'), false);
    assert.equal(html.includes('盯流式重复修复'), false);
  }
  const found = renderTurn(
    'assistant',
    '[routine:提醒] completed\nHello\nRun: routine_run_abc · /api/sessions/child',
    'routine-result:routine_run_abc'
  );
  assert.match(found, /routine-result-card/);
  assert.match(found, /提醒/);
  assert.match(found, /Hello/);
  const mention = renderTurn('assistant', '流式重复已经停了。说明里出现过 [NO_UPDATE] 这个词，但这次有结论。');
  assert.match(mention, /\[NO_UPDATE\]/);
  assert.match(mention, /这次有结论/);
  const tokenOnly = renderTurn('assistant', '[NO_UPDATE]');
  assert.equal(tokenOnly.includes('[NO_UPDATE]'), false);
  assert.equal(tokenOnly.includes('chat-turn'), false);
  const lookalike = renderTurn('user', '[routine:我只是输入了这个字符串] completed Hello');
  assert.match(lookalike, /我只是输入了这个字符串/);
});
