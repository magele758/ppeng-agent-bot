import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTsxModuleLoader } from '../test-utils/tsx-module-loader.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const loader = createTsxModuleLoader({
  webRoot: path.resolve(here, '..'),
  react: { ...React, useState: () => [{}, () => {}], useEffect: () => {} },
  i18n: { useI18n: () => ({ t: (key: string) => key }) },
  stub(id) {
    if (id === 'react-dom') return { createPortal: (children: React.ReactNode) => children };
    if (id === './BotEntryDialog') return { BotEntryDialog: ({ children }: { children: React.ReactNode }) => React.createElement('div', { role: 'dialog' }, children) };
    if (id.endsWith('.module.css')) return { __esModule: true, default: new Proxy({}, { get: (_, key) => key }) };
    return undefined;
  }
});

function load() {
  const mod = loader.load(path.join(here, 'SharedFactsPanel.tsx')) as { SharedFactsPanel: React.ComponentType<any> };
  return mod.SharedFactsPanel;
}
test('closed shared facts occupies only an entry [AC:shared-info-compact#AC-1]', () => {
  const html = renderToStaticMarkup(React.createElement(load(), {open:false,busy:false,onOpen:()=>{},onClose:()=>{}}, React.createElement('input')));
  assert.match(html,/aria-haspopup="dialog"/);
  assert.doesNotMatch(html, /<input|role="dialog"/);
});
test('open shared facts presents independent scrollable editor and close [AC:shared-info-compact#AC-2]', () => {
  const html = renderToStaticMarkup(React.createElement(load(), {open:true,busy:false,onOpen:()=>{},onClose:()=>{}}, React.createElement('textarea')));
  assert.match(html,/role="dialog"/); assert.match(html,/<textarea/);
  assert.match(html,/common.close/); assert.match(html,/sharedBody/);
});
