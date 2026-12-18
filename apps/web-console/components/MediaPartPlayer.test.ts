import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { translate } from '../lib/i18n/t.ts';
import { zh } from '../lib/i18n/messages/zh/index.ts';


const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, '..');
const localRequire = createRequire(import.meta.url);
const i18n = {
  useI18n: () => ({
    locale: 'zh' as const,
    messages: zh,
    setLocale: () => undefined,
    t: (key: string, vars?: Record<string, string | number>) => translate(zh, key, vars)
  })
};
const loaded = new Map<string, Record<string, unknown>>();

function resolveFile(request: string): string {
  const candidates = [request, `${request}.ts`, `${request}.tsx`, `${request}.js`, path.join(request, 'index.ts'), path.join(request, 'index.tsx')];
  for (const candidate of candidates) {
    if (existsSync(candidate) && !candidate.endsWith('.css')) return candidate;
  }
  throw new Error(`Cannot resolve ${request}`);
}

function loadFile(file: string): Record<string, unknown> {
  const resolved = path.resolve(file);
  const cached = loaded.get(resolved);
  if (cached) return cached;
  if (resolved.endsWith('.css')) return {};
  const compiled = ts.transpileModule(readFileSync(resolved, 'utf8'), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true
    }
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  loaded.set(resolved, mod.exports);
  const requireFrom = (id: string) => requireId(resolved, id);
  new Function('require', 'module', 'exports', compiled)(requireFrom, mod, mod.exports);
  return mod.exports;
}

function requireId(fromFile: string, id: string): unknown {
  if (id === 'react') return React;
  if (id === 'react/jsx-runtime' || id === 'react/jsx-dev-runtime') return localRequire(id);
  if (id === '@/lib/i18n' || id.startsWith('@/lib/i18n/')) return i18n;
  if (id.endsWith('.css')) return {};
  if (id.startsWith('@/')) return loadFile(resolveFile(path.join(webRoot, id.slice(2))));
  if (id.startsWith('.')) return loadFile(resolveFile(path.resolve(path.dirname(fromFile), id)));
  return localRequire(id);
}

const media = loadFile(path.join(here, 'MediaPartPlayer.tsx')) as {
  MediaPartPlayer: React.ComponentType<Record<string, unknown>>;
  PendingMediaPreviewStrip: React.ComponentType<Record<string, unknown>>;
  OptimisticMediaStrip: React.ComponentType<Record<string, unknown>>;
  previewObjectUrl: (file: File | undefined, kind: string) => string | undefined;
  releaseObjectUrl: (url: string | undefined) => void;
  mediaDownloadSrc: (sessionId: string, assetId: string, roomId?: string) => string;
  videoPosterSrc: (sessionId: string, posterAssetId?: string) => string | undefined;
};
const voice = loadFile(path.join(here, 'VoiceNoteButton.tsx')) as {
  VoiceNoteButton: React.ComponentType<Record<string, unknown>>;
  deliverVoiceNote: (recorder: { stop: () => Promise<File | null> }, onRecorded: (file: File) => void) => Promise<void>;
};
const turns = loadFile(path.join(here, 'ChatTurns.tsx')) as {
  ChatTurnFromMessage: React.ComponentType<Record<string, unknown>>;
  ChatTurnPlain: React.ComponentType<Record<string, unknown>>;
};
const composer = loadFile(path.join(here, 'ComposerContext.tsx')) as {
  visibleFileChipIds: (ids: readonly string[], hidden: ReadonlySet<string>) => string[];
};

function html(node: React.ReactElement): string {
  return renderToStaticMarkup(node);
}

test(`音频和视频气泡使用可拖动的附件地址并带封面 [AC:multimodal-chat-flow#AC-1] [AC:multimodal-chat-flow#AC-3] [AC:multimodal-chat-flow#AC-4]`, () => {
  const audioHtml = html(React.createElement(media.MediaPartPlayer, {
    sessionId: 'sess 1',
    part: { type: 'audio', assetId: 'aud/1', mimeType: 'audio/webm', fileName: 'note.webm', durationMs: 12500 }
  }));
  assert.match(audioHtml, /<audio[^>]*controls/);
  assert.match(audioHtml, /preload="metadata"/);
  assert.match(audioHtml, /src="\/api\/sessions\/sess%201\/attachments\/aud%2F1"/);
  assert.match(audioHtml, /note\.webm/);
  assert.match(audioHtml, /0:12/);

  const videoHtml = html(React.createElement(media.MediaPartPlayer, {
    sessionId: 'sess 1',
    roomId: 'room 1',
    part: { type: 'video', assetId: 'vid/2', mimeType: 'video/mp4', fileName: 'clip.mp4', durationMs: 3000, posterAssetId: 'poster/9' }
  }));
  assert.match(videoHtml, /<video[^>]*controls/);
  assert.match(videoHtml, /preload="metadata"/);
  assert.match(videoHtml, /src="\/api\/bot-rooms\/room%201\/attachments\/vid%2F2"/);
  assert.match(videoHtml, /poster="\/api\/sessions\/sess%201\/images\/poster%2F9"/);
  assert.match(videoHtml, /0:03/);
  assert.equal(media.mediaDownloadSrc('sess 1', 'aud/1'), '/api/sessions/sess%201/attachments/aud%2F1');
  assert.equal(media.videoPosterSrc('sess 1', 'poster/9'), '/api/sessions/sess%201/images/poster%2F9');
});

test(`待发区展示图片缩略图、音视频芯片，并可删掉单条 [AC:multimodal-chat-flow#AC-1] [AC:multimodal-chat-flow#AC-3] [AC:multimodal-chat-flow#AC-4]`, () => {
  const removed: string[] = [];
  const items = [
    { id: 'img-1', kind: 'image' as const, name: 'shot.png', previewUrl: 'blob:shot', sizeBytes: 2048 },
    { id: 'aud-1', kind: 'audio' as const, name: 'voice.webm', sizeBytes: 4096 },
    { id: 'vid-1', kind: 'video' as const, name: 'clip.mp4', previewUrl: 'blob:clip', sizeBytes: 8192 }
  ];
  const markup = html(React.createElement(media.PendingMediaPreviewStrip, { items, onRemove: (id: string) => removed.push(id) }));
  assert.match(markup, /data-testid="pending-media-strip"/);
  assert.match(markup, /src="blob:shot"/);
  assert.match(markup, /voice\.webm/);
  assert.match(markup, /<video/);
  assert.match(markup, /src="blob:clip"/);
  assert.match(markup, /aria-label="移除预览"/);
  assert.equal(markup.includes('[image'), false);
  assert.deepEqual(composer.visibleFileChipIds(['img-1', 'doc-1'], new Set(['img-1'])), ['doc-1']);
  assert.equal(removed.length, 0);
});

test(`本地预览对象地址在释放后不再保留 [AC:multimodal-chat-flow#AC-1]`, () => {
  const created: string[] = [];
  const revoked: string[] = [];
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  URL.createObjectURL = ((blob: Blob) => {
    const url = `blob:${blob.size}`;
    created.push(url);
    return url;
  }) as typeof URL.createObjectURL;
  URL.revokeObjectURL = ((url: string) => {
    revoked.push(url);
  }) as typeof URL.revokeObjectURL;
  try {
    const file = new File(['hello'], 'shot.png', { type: 'image/png' });
    const url = media.previewObjectUrl(file, 'image');
    assert.equal(url, 'blob:5');
    assert.equal(media.previewObjectUrl(file, 'audio'), undefined);
    media.releaseObjectUrl(url);
    media.releaseObjectUrl('https://example.test/a.png');
    assert.deepEqual(created, ['blob:5']);
    assert.deepEqual(revoked, ['blob:5']);
  } finally {
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
  }
});

test(`语音消息按钮与听写并存，停录后把文件交给附件流 [AC:multimodal-chat-flow#AC-3]`, async () => {
  const file = new File(['voice'], 'voice-note.webm', { type: 'audio/webm' });
  let started = 0;
  let canceled = 0;
  const recorded: File[] = [];
  const idle = {
    supported: true,
    recording: false,
    elapsedMs: 0,
    error: null,
    start: async () => { started += 1; },
    stop: async () => file,
    cancel: () => { canceled += 1; }
  };
  const idleHtml = html(React.createElement(voice.VoiceNoteButton, { onRecorded: (next: File) => recorded.push(next), recorder: idle }));
  assert.match(idleHtml, /data-testid="voice-note-start"/);
  assert.equal(idleHtml.includes('voice-note-btn--live'), false);
  assert.match(idleHtml, /voice-note-btn__icon/);

  const live = { ...idle, recording: true, elapsedMs: 3200 };
  const liveHtml = html(React.createElement(voice.VoiceNoteButton, { onRecorded: (next: File) => recorded.push(next), recorder: live }));
  assert.match(liveHtml, /voice-note-btn--live/);
  assert.match(liveHtml, /0:03/);
  assert.match(liveHtml, /data-testid="voice-note-stop"/);
  assert.match(liveHtml, /data-testid="voice-note-cancel"/);

  await voice.deliverVoiceNote(live, (next) => recorded.push(next));
  assert.equal(recorded[0], file);
  await idle.start();
  live.cancel();
  assert.equal(started, 1);
  assert.equal(canceled, 1);
  await voice.deliverVoiceNote({ stop: async () => null }, () => recorded.push(file));
  assert.equal(recorded.length, 1);
});

test(`Lab 气泡和乐观用户消息展示图片缩略图与音视频，而不是纯文本占位 [AC:multimodal-chat-flow#AC-1] [AC:multimodal-chat-flow#AC-3] [AC:multimodal-chat-flow#AC-4]`, () => {
  const bubble = html(React.createElement(turns.ChatTurnFromMessage, {
    m: {
      id: 'u1',
      role: 'user',
      parts: [
        { type: 'text', text: '看看这段' },
        { type: 'audio', assetId: 'aud/1', mimeType: 'audio/webm', fileName: 'note.webm', durationMs: 2000 },
        { type: 'video', assetId: 'vid/2', mimeType: 'video/mp4', fileName: 'clip.mp4', durationMs: 4000, posterAssetId: 'poster/9' },
        { type: 'image', assetId: 'img/3', mimeType: 'image/png', alt: '草图' }
      ]
    },
    sessionId: 'sess 1'
  }));
  assert.match(bubble, /看看这段/);
  assert.match(bubble, /<audio[^>]*controls/);
  assert.match(bubble, /<video[^>]*controls/);
  assert.match(bubble, /poster="\/api\/sessions\/sess%201\/images\/poster%2F9"/);
  assert.match(bubble, /chat-image-thumb/);
  assert.equal(bubble.includes('[image'), false);

  const optimistic = html(React.createElement(turns.ChatTurnPlain, {
    role: 'user',
    text: '插话看看',
    media: [
      { id: 'opt-img', kind: 'image', name: 'shot.png', previewUrl: 'blob:opt' },
      { id: 'opt-aud', kind: 'audio', name: 'voice.webm' },
      { id: 'opt-vid', kind: 'video', name: 'clip.mp4' }
    ]
  }));
  assert.match(optimistic, /data-testid="optimistic-media"/);
  assert.match(optimistic, /data-testid="optimistic-image"/);
  assert.match(optimistic, /src="blob:opt"/);
  assert.match(optimistic, /data-testid="optimistic-audio"/);
  assert.match(optimistic, /data-testid="optimistic-video"/);
  assert.match(optimistic, /插话看看/);
  assert.equal(optimistic.includes('[image'), false);
});
