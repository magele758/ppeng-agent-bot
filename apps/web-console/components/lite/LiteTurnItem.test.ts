import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { TOOL_OBSERVATION_CAPTION } from '../../lib/chat-images.ts';
import { UNBOUND_LIVE_TURN } from '../../lib/live-turn-session.ts';
import { translate } from '../../lib/i18n/t.ts';
import { zh } from '../../lib/i18n/messages/zh/index.ts';
import { parseLiteMessages } from '../../lib/lite/message-parts.ts';
import {
  applyLiteSseEvent,
  beginLiteStream,
  createIdleStreamState,
} from '../../lib/lite/stream-reducer.ts';
import type { ChatMessage } from '../../lib/types.ts';
import type { LiteLiveStreamState, LiteMessageView, LiteOptimisticUser, LiteSsePayload } from '../../lib/lite/types.ts';
import { persistedTurnImages } from './lite-turn-images.ts';
import {
  isRetryTarget,
  lastRetryText,
  liteShowsWelcome,
  liteStreamForFeed,
  liteToolFailed,
  visibleMessages,
} from './lite-transcript.ts';

const AC4 = '[AC:lite-minimal-console#AC-4]';
const AC6 = '[AC:lite-minimal-console#AC-6]';
const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '../..');
const nodeRequire = createRequire(import.meta.url);

type LiteComponent = React.ComponentType<Record<string, unknown>>;

const i18nStub = {
  useI18n: () => ({
    locale: 'zh' as const,
    setLocale: () => undefined,
    messages: zh,
    t: (key: string, vars?: Record<string, string | number>) => translate(zh, key, vars, zh),
  }),
};

function StubSurface(props: { state: { surfaceId: string; catalogId: string }; sessionId: string }) {
  return React.createElement('div', {
    className: 'a2ui-surface',
    'data-session-id': props.sessionId,
    'data-surface-id': props.state.surfaceId,
    'data-catalog-id': props.state.catalogId,
  });
}

const moduleCache = new Map<string, Record<string, unknown>>();

function isFile(path: string): boolean {
  if (!existsSync(path)) return false;
  return statSync(path).isFile();
}

function resolveSpec(spec: string, fromFile: string): string | null {
  if (!spec.startsWith('.') && !spec.startsWith('@/')) return null;
  const base = spec.startsWith('@/') ? join(webRoot, spec.slice(2)) : resolve(dirname(fromFile), spec);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    join(base, 'index.ts'),
    join(base, 'index.tsx'),
  ];
  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate;
  }
  return null;
}

function requireFrom(spec: string, fromFile: string): unknown {
  if (spec === 'react') return React;
  if (spec === 'react/jsx-runtime' || spec === 'react/jsx-dev-runtime') return nodeRequire(spec);
  if (spec === '@/lib/i18n') return i18nStub;
  if (spec === '@/components/a2ui/A2uiSurface') return { A2uiSurface: StubSurface };
  const resolved = resolveSpec(spec, fromFile);
  if (resolved) return loadFile(resolved);
  return nodeRequire(spec);
}

function loadFile(file: string): Record<string, unknown> {
  const cached = moduleCache.get(file);
  if (cached) return cached;
  const exportsObj: Record<string, unknown> = {};
  const mod = { exports: exportsObj };
  moduleCache.set(file, exportsObj);
  const compiled = ts.transpileModule(readFileSync(file, 'utf8'), {
    fileName: file,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText;
  const localRequire = (id: string) => requireFrom(id, file);
  new Function('require', 'module', 'exports', compiled)(localRequire, mod, exportsObj);
  moduleCache.set(file, mod.exports);
  return mod.exports;
}

function loadComponent(fileName: string, exportName: string): LiteComponent {
  const exported = loadFile(join(here, fileName))[exportName];
  if (typeof exported !== 'function') throw new Error(`missing export ${exportName} from ${fileName}`);
  return exported as LiteComponent;
}

const LiteStage = loadComponent('LiteStage.tsx', 'LiteStage');
const LiteTurnItem = loadComponent('LiteTurnItem.tsx', 'LiteTurnItem');
const LiteToolBlock = loadComponent('LiteToolBlock.tsx', 'LiteToolBlock');
const LiteThinkingBlock = loadComponent('LiteThinkingBlock.tsx', 'LiteThinkingBlock');

function htmlOf(component: LiteComponent, props: Record<string, unknown>): string {
  return renderToStaticMarkup(React.createElement(component, props));
}

function stageProps(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sessionId: 'sess-a',
    messages: [],
    optimistic: null,
    liveStream: null,
    streamVisible: false,
    needsSetup: false,
    hasMore: false,
    loadingMore: false,
    loadingTranscript: false,
    onLoadOlder: () => undefined,
    onRetry: () => undefined,
    onStarter: () => undefined,
    ...overrides,
  };
}

function arm(owner: string | null = 'sess-a'): LiteLiveStreamState {
  return beginLiteStream(createIdleStreamState(), owner);
}

function feed(state: LiteLiveStreamState, event: string, payload: LiteSsePayload): LiteLiveStreamState {
  return applyLiteSseEvent(state, state.generation, event, payload);
}

function sampleMessages(): LiteMessageView[] {
  return parseLiteMessages([
    {
      id: 'user-1',
      role: 'user',
      parts: [
        { type: 'text', text: 'hello <script>' },
        { type: 'image', assetId: 'img/1', alt: 'shot' },
      ],
    },
    {
      id: 'assistant-1',
      role: 'assistant',
      parts: [
        { type: 'reasoning', text: 'planning quietly' },
        { type: 'tool_call', toolCallId: 'c1', name: 'bash', input: { cmd: 'ls' } },
        { type: 'tool_call', toolCallId: 'c2', name: 'read_file', input: { path: 'a.ts' } },
        { type: 'text', text: 'See **done**' },
        {
          type: 'surface_update',
          surfaceId: 'card',
          catalogId: 'catalog-1',
          messages: [{ version: 'v0.9', createSurface: { surfaceId: 'card', catalogId: 'catalog-1' } }],
        },
      ],
    },
    {
      role: 'tool',
      parts: [{ type: 'tool_result', toolCallId: 'c1', name: 'bash', content: 'file.txt', ok: true }],
    },
    {
      role: 'assistant',
      parts: [{ type: 'tool_result', toolCallId: 'c2', name: 'read_file', content: 'nope', ok: false }],
    },
  ] as ChatMessage[]);
}

test(`welcome screen shows the editorial prompt and starter cards ${AC4}`, () => {
  const html = htmlOf(LiteStage, stageProps());
  assert.match(html, /class="lite-welcome"/);
  assert.match(html, /lite-welcome__title/);
  assert.match(html, new RegExp(zh.lite.welcomeTitle));
  assert.match(html, new RegExp(zh.lite.welcomeSubtitle));
  assert.match(html, /data-starter-id="code"/);
  assert.match(html, /data-starter-id="write"/);
  assert.match(html, /data-starter-id="analyze"/);
  assert.match(html, new RegExp(zh.lite.starterCodeTitle));
  assert.match(html, new RegExp(zh.lite.starterAnalyzePrompt));
  assert.equal(html.includes('lite-setup-card'), false);
  assert.equal(html.includes('lite-feed'), false);
});

test(`unconfigured models link the welcome card into full model settings ${AC4}`, () => {
  const html = htmlOf(LiteStage, stageProps({ needsSetup: true }));
  assert.match(html, /class="lite-setup-card"/);
  assert.match(html, new RegExp(zh.lite.modelUnconfiguredTitle));
  assert.match(html, /href="\/full#\/settings\/models"/);
  assert.match(html, new RegExp(zh.lite.modelUnconfiguredAction));
});

test(`history keeps reasoning and tools collapsed and renders markdown, images, and cards ${AC4}`, () => {
  const messages = sampleMessages();
  const html = htmlOf(LiteStage, stageProps({ messages, hasMore: true }));
  assert.equal(html.includes('lite-welcome'), false);
  assert.match(html, /class="lite-feed"/);
  assert.match(html, /lite-turn--user/);
  assert.match(html, /hello &lt;script&gt;/);
  assert.match(html, /sess-a/);
  assert.match(html, /img%2F1/);
  assert.match(html, /alt="shot"/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, new RegExp(zh.lite.thinkingLabel));
  assert.equal(html.includes('planning quietly'), false);
  assert.match(html, /lite-tool--failed/);
  assert.match(html, /data-tool-name="bash"/);
  assert.match(html, /data-tool-name="read_file"/);
  assert.match(html, new RegExp(zh.lite.toolCallDone.replace('{name}', 'bash')));
  assert.match(html, new RegExp(zh.lite.toolCallFailed.replace('{name}', 'read_file')));
  assert.equal(html.includes('lite-tool__body'), false);
  assert.match(html, /class="lite-prose"/);
  assert.match(html, /<strong>done<\/strong>/);
  assert.match(html, /class="lite-a2ui"/);
  assert.match(html, /data-surface-id="card"/);
  assert.match(html, /data-catalog-id="catalog-1"/);
  assert.match(html, /class="a2ui-surface"/);
  assert.match(html, /data-session-id="sess-a"/);
  assert.match(html, new RegExp(zh.lite.loadOlder));
  assert.match(html, new RegExp(zh.lite.copy));
  assert.match(html, new RegExp(zh.lite.retry));
  assert.equal(html.includes(zh.lite.roleUser) > 0, true);
  assert.equal(html.includes(zh.lite.roleAssistant) > 0, true);
});

test(`a live turn expands reasoning, keeps tools closed, and shows the waiting mark ${AC4}`, () => {
  let state = arm();
  const waiting = htmlOf(LiteStage, stageProps({ liveStream: state, streamVisible: true }));
  assert.match(waiting, /lite-turn--streaming/);
  assert.match(waiting, /lite-waiting/);
  assert.equal(waiting.split('lite-waiting__dot').length - 1, 3);
  assert.equal(waiting.includes('lite-welcome'), false);

  state = feed(state, 'model', { type: 'reasoning_delta', text: 'thinking aloud' });
  state = feed(state, 'model', { type: 'tool_call_start', toolCallId: 'c9', name: 'bash' });
  state = feed(state, 'model', { type: 'tool_call_delta', toolCallId: 'c9', argumentsFragment: '{"cmd":"ls"}' });
  state = feed(state, 'model', { type: 'text_delta', text: 'partial **answer**' });
  const html = htmlOf(LiteStage, stageProps({ liveStream: state, streamVisible: true }));
  assert.match(html, /class="lite-thinking"/);
  assert.match(html, /data-open="true"/);
  assert.match(html, /thinking aloud/);
  assert.match(html, new RegExp(zh.lite.thinkingLive));
  assert.match(html, /aria-expanded="true"/);
  assert.match(html, new RegExp(zh.lite.toolCallRunning.replace('{name}', 'bash')));
  assert.equal(html.includes('lite-tool__body'), false);
  assert.match(html, /class="lite-prose"/);
  assert.match(html, /partial/);
  assert.equal(html.includes('lite-waiting'), false);
});

test(`optimistic user bubble appears immediately and a foreign stream stays off this feed ${AC4} ${AC6}`, () => {
  const optimistic: LiteOptimisticUser = {
    sessionId: 'sess-a',
    text: 'just sent',
    imagePreviews: [{ id: 'local-1', dataUrl: 'data:image/png;base64,aaaa', name: 'paste.png' }],
  };
  let foreign = arm('sess-b');
  foreign = feed(foreign, 'model', { type: 'text_delta', text: 'secret stream' });
  const html = htmlOf(LiteStage, stageProps({
    optimistic,
    liveStream: foreign,
    streamVisible: false,
  }));
  assert.match(html, /lite-turn--optimistic/);
  assert.match(html, /lite-turn--user/);
  assert.match(html, /just sent/);
  assert.match(html, /data:image\/png;base64,aaaa/);
  assert.match(html, /alt="paste.png"/);
  assert.equal(html.includes('lite-welcome'), false);
  assert.equal(html.includes('lite-turn--streaming'), false);
  assert.equal(html.includes('secret stream'), false);
});

test(`loading replaces the welcome screen and an idle foreign turn does not paint ${AC6}`, () => {
  const loading = htmlOf(LiteStage, stageProps({ loadingTranscript: true, liveStream: arm('sess-b'), streamVisible: true }));
  assert.match(loading, /lite-loading-state/);
  assert.match(loading, new RegExp(zh.lite.loadingSession));
  assert.equal(loading.includes('lite-welcome'), false);

  const idle = createIdleStreamState();
  const html = htmlOf(LiteStage, stageProps({ liveStream: idle, streamVisible: true }));
  assert.match(html, /lite-welcome/);
  assert.equal(html.includes('lite-turn--streaming'), false);
});

test(`stream errors render inline and a bare error code uses the shared copy ${AC4}`, () => {
  const named = { ...arm(), streaming: false, waiting: false, error: 'upstream down' };
  const namedHtml = htmlOf(LiteTurnItem, {
    kind: 'stream',
    id: 'lite-stream-1',
    segments: [],
    waiting: false,
    error: named.error,
    sessionId: 'sess-a',
  });
  assert.match(namedHtml, /lite-error-inline/);
  assert.match(namedHtml, /upstream down/);

  const bareHtml = htmlOf(LiteTurnItem, {
    kind: 'stream',
    id: 'lite-stream-2',
    segments: [],
    waiting: false,
    error: 'error',
    sessionId: 'sess-a',
  });
  assert.match(bareHtml, new RegExp(zh.lite.errorStreamInterrupted));
});

test(`tool screenshots use the shared caption and an open tool shows input and output ${AC4}`, () => {
  const captionHtml = htmlOf(LiteTurnItem, {
    kind: 'user',
    id: 'obs',
    text: TOOL_OBSERVATION_CAPTION,
    images: [],
    optimistic: false,
  });
  assert.match(captionHtml, new RegExp(zh.lite.toolObservationCaption));
  assert.equal(captionHtml.includes(TOOL_OBSERVATION_CAPTION), false);

  const openHtml = htmlOf(LiteToolBlock, {
    name: 'bash',
    pending: false,
    failed: true,
    inputText: '{\n  "cmd": "ls"\n}',
    outputText: 'file.txt',
    defaultOpen: true,
  });
  assert.match(openHtml, /lite-tool--failed/);
  assert.match(openHtml, /lite-tool__body/);
  assert.match(openHtml, new RegExp(zh.lite.toolInputLabel));
  assert.match(openHtml, new RegExp(zh.lite.toolOutputLabel));
  assert.match(openHtml, /file.txt/);
  assert.match(openHtml, /data-open="true"/);

  const blankHtml = htmlOf(LiteToolBlock, {
    name: '   ',
    pending: false,
    failed: false,
    inputText: '',
    outputText: '',
    defaultOpen: false,
  });
  const blankLabel = zh.lite.toolCallDone.replace('{name}', zh.lite.toolUnknown);
  assert.match(blankHtml, new RegExp(blankLabel));
  assert.match(blankHtml, new RegExp(`data-tool-name="${zh.lite.toolUnknown}"`));
  assert.equal(blankHtml.includes('data-tool-name="tool"'), false);
});

test(`closed thinking stays collapsed until the block is the live segment ${AC4}`, () => {
  const closed = htmlOf(LiteThinkingBlock, { text: 'hidden thought', defaultOpen: false, live: false });
  assert.match(closed, new RegExp(zh.lite.thinkingLabel));
  assert.match(closed, /aria-expanded="false"/);
  assert.equal(closed.includes('hidden thought'), false);

  const live = htmlOf(LiteThinkingBlock, { text: 'visible thought', defaultOpen: true, live: true });
  assert.match(live, new RegExp(zh.lite.thinkingLive));
  assert.match(live, /visible thought/);
  assert.match(live, /data-open="true"/);
});

test(`feed helpers keep welcome, retry, and image urls on the shared session ${AC4} ${AC6}`, () => {
  assert.equal(liteShowsWelcome({
    loadingTranscript: false,
    messageCount: 0,
    hasOptimistic: false,
    streamVisible: false,
  }), true);
  assert.equal(liteShowsWelcome({
    loadingTranscript: true,
    messageCount: 0,
    hasOptimistic: false,
    streamVisible: false,
  }), false);
  assert.equal(liteShowsWelcome({
    loadingTranscript: false,
    messageCount: 2,
    hasOptimistic: false,
    streamVisible: false,
  }), false);
  assert.equal(liteShowsWelcome({
    loadingTranscript: false,
    messageCount: 0,
    hasOptimistic: true,
    streamVisible: false,
  }), false);

  const owned = arm('sess-a');
  assert.equal(liteStreamForFeed(owned, false), null);
  assert.equal(liteStreamForFeed(createIdleStreamState(), true), null);
  assert.equal(liteStreamForFeed(owned, true)?.ownerSessionId, 'sess-a');
  const unbound = beginLiteStream(createIdleStreamState(), null);
  assert.equal(liteStreamForFeed(unbound, true)?.ownerSessionId, UNBOUND_LIVE_TURN);

  const images = persistedTurnImages('sess 1', [{ assetId: 'img 1', alt: '  ' }], zh.lite.imageAltFallback);
  assert.equal(images[0]?.src, '/api/sessions/sess%201/images/img%201');
  assert.equal(images[0]?.alt, zh.lite.imageAltFallback);

  const views = visibleMessages(sampleMessages());
  assert.equal(lastRetryText(views), 'hello <script>');
  assert.equal(isRetryTarget(views[0]!, 0, views.length, 'hello <script>'), false);
  assert.equal(isRetryTarget(views[1]!, 1, views.length, 'hello <script>'), true);
  assert.equal(liteToolFailed(false, false), true);
  assert.equal(liteToolFailed(false, true), false);
  assert.equal(liteToolFailed(true, false), false);
});
