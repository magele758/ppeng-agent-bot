import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { zh } from '../lib/i18n/messages/zh/index.ts';
import * as favoriteLib from '../lib/session-favorite.ts';
import { createTsxModuleLoader } from '../test-utils/tsx-module-loader.ts';

const here = path.dirname(fileURLToPath(import.meta.url));

function t(key: string): string {
  const table: Record<string, string> = {
    'play.favorite.save': zh.play.favorite.save,
    'play.favorite.saved': zh.play.favorite.saved,
    'play.sidebar.favoritesOnly': zh.play.sidebar.favoritesOnly
  };
  return table[key] ?? key;
}

const loader = createTsxModuleLoader({
  webRoot: path.resolve(here, '..'),
  i18n: { useI18n: () => ({ t }) },
  stub(id) {
    if (id === '@/lib/api') return { api: async () => ({}) };
    if (id === '@/lib/session-favorite') return favoriteLib;
    return undefined;
  }
});

const favorite = loader.load(path.join(here, 'SessionFavorite.tsx')) as {
  SessionFavoriteButton: React.ComponentType<{ session: { id: string; metadata?: Record<string, unknown> } | null }>;
  SessionFavoriteMark: React.ComponentType<{ session: { id: string; metadata?: Record<string, unknown> } }>;
  SessionFavoriteFilter: React.ComponentType<{ pressed: boolean; onChange?: (next: boolean) => void }>;
};

test('当前会话的收藏按钮和列表标记一起出现 [AC:session-favorite#AC-1]', () => {
  const plain = renderToStaticMarkup(React.createElement(favorite.SessionFavoriteButton, { session: { id: 's1', metadata: {} } }));
  assert.match(plain, /data-testid="session-favorite"/);
  assert.match(plain, /aria-pressed="false"/);
  assert.match(plain, /收藏/);
  const row = renderToStaticMarkup(React.createElement(favorite.SessionFavoriteMark, { session: { id: 's1', metadata: {} } }));
  assert.equal(row, '');
  const saved = renderToStaticMarkup(React.createElement(favorite.SessionFavoriteMark, {
    session: { id: 's1', metadata: { favorited: true } }
  }));
  assert.match(saved, /data-testid="session-favorite-mark"/);
  assert.match(saved, /已收藏/);
});

test('已收藏后再看按钮是取消，只看收藏开关能按下 [AC:session-favorite#AC-2] [AC:session-favorite#AC-3]', () => {
  const button = renderToStaticMarkup(React.createElement(favorite.SessionFavoriteButton, {
    session: { id: 's1', metadata: { favorited: true } }
  }));
  assert.match(button, /aria-pressed="true"/);
  assert.match(button, /已收藏/);
  const filter = renderToStaticMarkup(React.createElement(favorite.SessionFavoriteFilter, { pressed: true, onChange: () => undefined }));
  assert.match(filter, /data-testid="session-favorite-filter"/);
  assert.match(filter, /aria-pressed="true"/);
  assert.match(filter, /只看收藏/);
  assert.equal(renderToStaticMarkup(React.createElement(favorite.SessionFavoriteButton, { session: null })), '');
});
