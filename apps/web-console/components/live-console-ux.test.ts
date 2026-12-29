import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { LiteModelCatalogState } from '../lib/lite/types.ts';
import { createTsxModuleLoader } from '../test-utils/tsx-module-loader.ts';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '..');
const loader = createTsxModuleLoader({ webRoot });

test('Lite bootstrap reads /api/sessions?view=summary instead of the full unstripped session list [AC:live-console-perf-and-ux#AC-1]', async (t) => {
  const seen: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    seen.push(String(url));
    if (String(url).startsWith('/api/sessions')) return Response.json({ sessions: [] });
    if (String(url).startsWith('/api/bots')) return Response.json({ bots: [] });
    if (String(url).startsWith('/api/approvals')) return Response.json({ approvals: [] });
    return Response.json({ catalog: { providers: [], defaultRef: null, updatedAt: '' }, options: [], effective: { defaultRef: null, source: 'none' }, persisted: false });
  });
  const { fetchLiteBootstrap } = loader.load(join(webRoot, 'lib/lite/api.ts')) as {
    fetchLiteBootstrap: (usePoll?: boolean) => Promise<unknown>;
  };
  await fetchLiteBootstrap(false);
  assert.ok(seen.includes('/api/sessions?view=summary'), `expected /api/sessions?view=summary, got ${seen.join(', ')}`);
  assert.equal(seen.includes('/api/sessions'), false);
});

test('Lite hides setup warning while model catalog is still loading and shows it once loaded empty [AC:live-console-perf-and-ux#AC-4]', () => {
  const { LiteModelPicker } = loader.load(join(here, 'lite/LiteModelPicker.tsx')) as {
    LiteModelPicker: React.ComponentType<Record<string, unknown>>;
  };
  const { liteShowsSetupWarning } = loader.load(join(here, 'lite/LiteWorkspace.tsx')) as {
    liteShowsSetupWarning: (state: Pick<LiteModelCatalogState, 'loaded' | 'needsSetup'>) => boolean;
  };
  const loadingState: LiteModelCatalogState = {
    loaded: false,
    needsSetup: true,
    options: [],
    effectiveRef: null,
    selectedRef: null,
    raw: null,
  };
  const unconfiguredState: LiteModelCatalogState = {
    ...loadingState,
    loaded: true,
  };
  assert.equal(liteShowsSetupWarning(loadingState), false);
  assert.equal(liteShowsSetupWarning(unconfiguredState), true);

  const loadingHtml = renderToStaticMarkup(React.createElement(LiteModelPicker, {
    modelState: loadingState,
    locked: false,
    onSelect: () => undefined,
  }));
  assert.doesNotMatch(loadingHtml, /未配置模型/);

  const unconfiguredHtml = renderToStaticMarkup(React.createElement(LiteModelPicker, {
    modelState: unconfiguredState,
    locked: false,
    onSelect: () => undefined,
  }));
  assert.match(unconfiguredHtml, /未配置模型/);
});

test('PlayTranscript and PlayBotGroupChat suppress empty-state flash while history is loading [AC:live-console-perf-and-ux#AC-5]', () => {
  const { transcriptIsLoading } = loader.load(join(webRoot, 'lib/live-turn-session.ts')) as {
    transcriptIsLoading: (chat: { transcriptReady?: boolean; loadedTranscriptSessionId?: string }, selectedSessionId: string | null) => boolean;
  };
  const { showGroupEmptyHint } = loader.load(join(here, 'play-group/room-console.ts')) as {
    showGroupEmptyHint: (loadError: boolean, loadedRoomId: string | null, roomId: string, messageCount: number) => boolean;
  };

  assert.equal(transcriptIsLoading({ transcriptReady: false, loadedTranscriptSessionId: 'sess-a' }, 'sess-b'), true);
  assert.equal(transcriptIsLoading({ transcriptReady: true, loadedTranscriptSessionId: '' }, 'sess-gtm'), true);
  assert.equal(transcriptIsLoading({ transcriptReady: true, loadedTranscriptSessionId: 'sess-gtm' }, 'sess-gtm'), false);
  assert.equal(transcriptIsLoading({ transcriptReady: true, loadedTranscriptSessionId: '' }, null), false);
  assert.equal(transcriptIsLoading({ transcriptReady: true }, 'sess-gtm'), false);

  assert.equal(showGroupEmptyHint(false, null, 'room-1', 0), false);
  assert.equal(showGroupEmptyHint(false, 'room-old', 'room-1', 0), false);
  assert.equal(showGroupEmptyHint(false, 'room-1', 'room-1', 0), true);
  assert.equal(showGroupEmptyHint(false, 'room-1', 'room-1', 2), false);
  assert.equal(showGroupEmptyHint(true, 'room-1', 'room-1', 0), false);

  const playTranscriptSrc = readFileSync(join(here, 'PlayTranscript.tsx'), 'utf8');
  assert.match(playTranscriptSrc, /if \(transcriptIsLoading\(chat, selectedSessionId\)\) return false;/);
  const groupChatSrc = readFileSync(join(here, 'play-group/PlayBotGroupChat.tsx'), 'utf8');
  assert.match(groupChatSrc, /showGroupEmptyHint\(loadError, loadedRoomId, roomId, messages\.length\)/);
});

test('Bot detail tabs stay single-row, info rail avoids clipping, model menu truncates long names, and Feishu zh labels are localized [AC:live-console-perf-and-ux#AC-6]', () => {
  const detailCss = readFileSync(join(here, 'BotDetailMenu.module.css'), 'utf8');
  assert.match(detailCss, /\.panel :global\(\.bot-settings-tabs\)[\s\S]*flex-wrap:\s*nowrap/);
  const globalsCss = readFileSync(join(webRoot, 'app/globals.css'), 'utf8');
  assert.match(globalsCss, /\.play-rail__tabs[\s\S]*overflow-x:\s*auto/);
  const liteCss = readFileSync(join(webRoot, 'styles/lite.css'), 'utf8');
  assert.match(liteCss, /\.lite-model-option__name[\s\S]*text-overflow:\s*ellipsis/);
  const zhSettings = readFileSync(join(webRoot, 'lib/i18n/messages/zh/settings.ts'), 'utf8');
  assert.match(zhSettings, /verificationToken:\s*'飞书校验令牌（Verification Token）'/);
  assert.match(zhSettings, /encryptKey:\s*'飞书加密密钥（Encrypt Key）'/);
});
