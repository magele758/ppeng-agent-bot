import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { translate } from '../lib/i18n/t.ts';
import { zh } from '../lib/i18n/messages/zh/index.ts';
import { createTsxModuleLoader } from '../test-utils/tsx-module-loader.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, '..');
const i18n = {
  useI18n: () => ({
    locale: 'zh' as const,
    messages: zh,
    setLocale: () => undefined,
    t: (key: string, vars?: Record<string, string | number>) => translate(zh, key, vars)
  })
};
const loader = createTsxModuleLoader({ webRoot, i18n });

const view = loader.load(path.join(here, 'ReadableMessage.tsx')) as {
  ReadableMessage: React.ComponentType<{ text: string; role: string; messageKey?: string }>;
};

test('[AC:chat-reading#AC-5] a long message expands through MarkdownHtml, not a plain pre', () => {
  const tail = 'UNIQUE-TAIL-BEYOND-PREVIEW';
  const text = `${'x'.repeat(4100)}${tail}`;
  assert.ok(text.length > 4000);
  const html = renderToStaticMarkup(React.createElement(view.ReadableMessage, { text, role: 'assistant' }));
  assert.match(html, /chat-bubble__md/);
  assert.match(html, /<button type="button"/);
  assert.match(html, /展开全文/);
  assert.equal(html.includes('long-message__full'), false);
  assert.equal(html.includes(tail), false);

  const source = readFileSync(path.join(here, 'ReadableMessage.tsx'), 'utf8');
  assert.equal(source.includes('long-message__full'), false);
  assert.match(source, /<MarkdownHtml className="chat-bubble__body chat-bubble__md" text=\{expanded \? body : body\.slice\(0, 1600\) \+ '\\n…'\} \/>/);
});
