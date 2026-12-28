import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTsxModuleLoader } from '../test-utils/tsx-module-loader.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, '..');
test('debug gate does not mount hidden diagnostics and restores them when enabled [AC:global-debug-visibility#AC-1]', () => {
  let enabled = false;
  let mounts = 0;
  const loader = createTsxModuleLoader({
    webRoot,
    react: { ...React, useSyncExternalStore: (_subscribe: unknown, snapshot: () => boolean) => snapshot() },
    i18n: {},
    stub(id) {
      if (id === '@/lib/debug-display') return { readDebugDisplay: () => enabled, subscribeDebugDisplay: () => () => {} };
      if (id === '@/lib/api' || id === './ui') return {};
      return undefined;
    }
  });
  const mod = loader.load(path.join(here, 'DebugDisplay.tsx')) as { DebugOnly: React.ComponentType<React.PropsWithChildren> };
  const Child = () => { mounts++; return React.createElement('span', null, 'diagnostic'); };
  const render = () => renderToStaticMarkup(React.createElement(mod.DebugOnly, null, React.createElement(Child)));
  assert.equal(render(), '');
  assert.equal(mounts, 0);
  enabled = true;
  assert.match(render(), /diagnostic/);
  assert.equal(mounts, 1);
  enabled = false;
  assert.equal(render(), '');
  assert.equal(mounts, 1);
});
