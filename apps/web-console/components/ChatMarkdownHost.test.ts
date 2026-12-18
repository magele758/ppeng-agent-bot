import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTsxModuleLoader } from '../test-utils/tsx-module-loader.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const loader = createTsxModuleLoader({ webRoot: path.resolve(here, '..') });

function loadFile(file: string): Record<string, unknown> {
  return loader.load(file);
}

const host = loadFile(path.join(here, 'ChatMarkdownHost.tsx')) as {
  withCopyLabels: (html: string, copyLabel: string) => string;
  finishCodeCopy: (code: string, copiedLabel: string, write: (value: string) => boolean) => string;
  ChatMarkdownHost: React.ComponentType<{ html: string; className?: string; copyLabel: string; copiedLabel: string }>;
};

const FRAME = '<div class="chat-md-code"><div class="chat-md-code__bar"><span class="chat-md-code__lang">typescript</span><button type="button" class="chat-md-code__copy" data-md-copy></button></div><pre><code class="language-typescript">const n = 1;</code></pre></div>';

test('[AC:chat-reading#AC-3] [AC:web-console-component-coverage#AC-2] withCopyLabels puts 复制代码 inside the empty copy button and finishCodeCopy writes the code', () => {
  const labeled = host.withCopyLabels(FRAME, '复制代码');
  assert.match(labeled, /<button type="button" class="chat-md-code__copy" data-md-copy>复制代码<\/button>/);
  assert.equal(labeled.includes('data-md-copy></button>'), false);
  assert.equal(host.withCopyLabels(FRAME + FRAME, '复制代码').split('复制代码').length - 1, 2);
  assert.match(
    host.withCopyLabels(FRAME, 'a&b<c>'),
    /<button type="button" class="chat-md-code__copy" data-md-copy>a&amp;b&lt;c&gt;<\/button>/
  );

  let wrote = '';
  const copied = host.finishCodeCopy('const n = 1;\n', '已复制', (value) => {
    wrote = value;
    return true;
  });
  assert.equal(wrote, 'const n = 1;\n');
  assert.equal(copied, '已复制');

  let failed = '';
  const kept = host.finishCodeCopy('const n = 1;\n', '已复制', (value) => {
    failed = value;
    return false;
  });
  assert.equal(failed, 'const n = 1;\n');
  assert.equal(kept, '');

  const html = renderToStaticMarkup(React.createElement(host.ChatMarkdownHost, {
    html: FRAME,
    className: 'chat-bubble__md',
    copyLabel: '复制代码',
    copiedLabel: '已复制'
  }));
  assert.match(html, /class="chat-bubble__md"/);
  assert.match(html, /<button type="button" class="chat-md-code__copy" data-md-copy>复制代码<\/button>/);
  assert.equal(html.includes('已复制'), false);
  assert.ok(html.includes('const n = 1;'));
});
