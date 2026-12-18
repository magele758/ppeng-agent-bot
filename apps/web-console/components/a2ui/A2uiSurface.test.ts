import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTsxModuleLoader } from '../../test-utils/tsx-module-loader.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, '../..');
const loader = createTsxModuleLoader({ webRoot });
const goldenPath = path.resolve(here, '../../../../packages/core/test/fixtures/wire-golden/a2ui-envelope-stream.json');

type SurfaceState = { deleted?: boolean; catalogId: string; surfaceId: string };
type Folded = Map<string, SurfaceState>;

const fold = loader.load(path.join(here, 'fold.ts')) as {
  foldA2uiMessages: (messages: unknown[]) => Folded;
};
const surfaceMod = loader.load(path.join(here, 'A2uiSurface.tsx')) as {
  A2uiSurface: React.ComponentType<{ state: SurfaceState; sessionId: string }>;
};
const registry = loader.load(path.join(here, 'registry.tsx')) as {
  listRegisteredCatalogs: () => string[];
};

function readGolden(): { catalogId: string; messages: unknown[] } {
  return JSON.parse(readFileSync(goldenPath, 'utf8')) as { catalogId: string; messages: unknown[] };
}

function renderMessages(messages: unknown[]): string {
  const state = fold.foldA2uiMessages(messages).get('wire-golden');
  if (!state) return '';
  return renderToStaticMarkup(React.createElement(surfaceMod.A2uiSurface, {
    state,
    sessionId: 'wire-session',
  }));
}

test('the golden card shows its catalog text and disappears after delete [AC:web-console-component-coverage#AC-3]', () => {
  const golden = readGolden();
  const live = renderMessages(golden.messages.slice(0, 2));
  assert.equal(live.includes('data-surface-id="wire-golden"'), true);
  assert.equal(live.includes(`data-catalog-id="${golden.catalogId}"`), true);
  assert.equal(live.includes('wire golden'), true);
  assert.equal(live.includes('a2ui-text'), true);
  assert.ok(registry.listRegisteredCatalogs().includes(golden.catalogId));
  assert.equal(renderMessages(golden.messages), '');
});
