import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { translate } from '../../lib/i18n/t.ts';
import { zh } from '../../lib/i18n/messages/zh/index.ts';
import { chatImageSrc } from '../../lib/chat-images.ts';
import { roomAttachmentUrl } from '../../lib/api.ts';
import type { ChatMessage } from '../../lib/types.ts';
import type { LiteMessageView, LitePendingImage, LiteSubmitPayload } from '../../lib/lite/types.ts';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '../..');
const nodeRequire = createRequire(import.meta.url);
const moduleCache = new Map<string, Record<string, unknown>>();

const i18nStub = {
  useI18n: () => ({
    locale: 'zh' as const,
    setLocale: () => undefined,
    messages: zh,
    t: (key: string, vars?: Record<string, string | number>) => translate(zh, key, vars, zh),
  }),
};

function isFile(path: string): boolean {
  if (!existsSync(path)) return false;
  return statSync(path).isFile();
}

function resolveSpec(spec: string, fromFile: string): string | null {
  if (!spec.startsWith('.') && !spec.startsWith('@/')) return null;
  const base = spec.startsWith('@/') ? join(webRoot, spec.slice(2)) : resolve(dirname(fromFile), spec);
  const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, join(base, 'index.ts'), join(base, 'index.tsx')];
  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate;
  }
  return null;
}

function requireFrom(spec: string, fromFile: string): unknown {
  if (spec === 'react') return React;
  if (spec === 'react/jsx-runtime' || spec === 'react/jsx-dev-runtime') return nodeRequire(spec);
  if (spec === '@/lib/i18n') return i18nStub;
  if (spec.endsWith('.css')) return {};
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
  new Function('require', 'module', 'exports', compiled)((id: string) => requireFrom(id, file), mod, exportsObj);
  moduleCache.set(file, mod.exports);
  return mod.exports;
}

function exportOf<T>(file: string, name: string): T {
  const value = loadFile(file)[name];
  if (typeof value !== 'function') throw new Error(`missing ${name} from ${file}`);
  return value as T;
}

const stageComposerFile = exportOf<(file: File, id: string, slots: number) => LitePendingImage | string>(
  join(here, 'lite-media-draft.ts'),
  'stageComposerFile',
);
const mediaFilesFromTransfer = exportOf<(event: { preventDefault(): void; dataTransfer?: { files: ArrayLike<File> } | null }) => File[]>(
  join(here, 'lite-media-draft.ts'),
  'mediaFilesFromTransfer',
);
const pastedMediaFiles = exportOf<(data: { files?: File[] } | null) => File[]>(
  join(here, 'lite-media-draft.ts'),
  'pastedMediaFiles',
);
const nextDraftToken = exportOf<(prev: { nonce: number } | null, payload: LiteSubmitPayload, targetKey?: string) => { nonce: number; targetKey: string; payload: LiteSubmitPayload }>(
  join(here, 'lite-media-draft.ts'),
  'nextDraftToken',
);
const acceptFailedDraft = exportOf<(
  prev: { nonce: number; targetKey: string; payload: LiteSubmitPayload } | null,
  payload: LiteSubmitPayload,
  activeKey: string,
) => { nonce: number; targetKey: string; payload: LiteSubmitPayload } | null>(
  join(here, 'lite-media-draft.ts'),
  'acceptFailedDraft',
);
const applyRestoredDraft = exportOf<(
  token: { nonce: number; targetKey: string; payload: LiteSubmitPayload } | null,
  activeTargetKey: string,
  seen: { current: number },
  setText: (value: string) => void,
  applyImages: (images: LitePendingImage[]) => void,
  versionRef: { current: number },
) => void>(join(here, 'lite-media-draft.ts'), 'applyRestoredDraft');
const uploadLiteTurnImages = exportOf<
  (sessionId: string, images: readonly LitePendingImage[]) => Promise<{ imageAssetIds: string[]; attachmentIds: string[] }>
>(join(here, 'lite-turn-request.ts'), 'uploadLiteTurnImages');
const parseLiteMessages = exportOf<(messages: readonly ChatMessage[]) => LiteMessageView[]>(
  join(webRoot, 'lib/lite/message-parts.ts'),
  'parseLiteMessages',
);
const takeRoomMediaFiles = exportOf<(current: number, files: readonly File[]) => { accepted: File[]; overflow: boolean }>(
  join(here, '../play-group/group-media.ts'),
  'takeRoomMediaFiles',
);
const roomMediaViews = exportOf<
  (roomId: string, sessionId: string, ids: readonly string[], catalog: ReadonlyMap<string, { id: string }>) => Array<{ id: string; kind: string; src: string }>
>(join(here, '../play-group/group-media.ts'), 'roomMediaViews');
const bubbleMediaViews = exportOf<
  (
    roomId: string,
    sessionId: string,
    ids: readonly string[] | undefined,
    parts: readonly { type: string; assetId: string; mimeType?: string; fileName?: string }[] | undefined,
    catalog: ReadonlyMap<string, { id: string }>,
  ) => Array<{ id: string; kind: string; src: string }>
>(join(here, '../play-group/group-media.ts'), 'bubbleMediaViews');
const catalogFromList = exportOf<(rows: readonly { id: string }[]) => Map<string, { id: string }>>(
  join(here, '../play-group/group-media.ts'),
  'catalogFromList',
);
const LiteTurnItem = exportOf<React.ComponentType<Record<string, unknown>>>(join(here, 'LiteTurnItem.tsx'), 'LiteTurnItem');
const GroupBubbleMedia = exportOf<React.ComponentType<Record<string, unknown>>>(
  join(here, '../play-group/GroupBubbleMedia.tsx'),
  'GroupBubbleMedia',
);
const lastRetryText = exportOf<(messages: readonly LiteMessageView[]) => string>(
  join(here, 'lite-transcript.ts'),
  'lastRetryText',
);
const liteRetrySubmit = exportOf<(messages: readonly ChatMessage[], requested: string, sourceMessageId?: string) => LiteSubmitPayload>(
  join(here, 'lite-transcript.ts'),
  'liteRetrySubmit',
);
const lastRetrySourceId = exportOf<(messages: readonly LiteMessageView[]) => string>(
  join(here, 'lite-transcript.ts'),
  'lastRetrySourceId',
);
const isRetryTarget = exportOf<(view: LiteMessageView, index: number, total: number, retryText: string) => boolean>(
  join(here, 'lite-transcript.ts'),
  'isRetryTarget',
);
const groupComposerSendDisabled = exportOf<
  (room: { status: string } | null, busy: boolean, text: string, contextCount: number, items: readonly { attachmentId?: string }[], uploading: boolean) => boolean
>(join(here, '../play-group/group-media.ts'), 'groupComposerSendDisabled');
const releaseLiteDrafts = exportOf<(images: readonly { dataUrl?: string }[]) => void>(
  join(here, 'lite-media-draft.ts'),
  'releaseLiteDrafts',
);
const releaseMediaPreviews = exportOf<(items: readonly { previewUrl?: string }[]) => void>(
  join(here, '../play-group/group-media.ts'),
  'releaseMediaPreviews',
);
const droppedUploadSettlement = exportOf<
  (dropped: ReadonlyMap<string, string | undefined>, localId: string) => { accept: boolean; releaseUrl?: string }
>(join(here, '../useChatAttachments.ts'), 'droppedUploadSettlement');

function png(name: string, bytes: number): File {
  return new File([new Uint8Array(bytes)], name, { type: 'image/png' });
}

test(`Lite streams images over 2MB and restores a failed draft [AC:multimodal-chat-flow#AC-1]`, async () => {
  const staged = stageComposerFile(png('big.png', 2_000_001), 'big', 1);
  assert.equal(typeof staged, 'object');
  assert.equal(stageComposerFile(png('huge.png', 12_000_001), 'huge', 1), 'too-large');
  const seen: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    seen.push(url);
    const headers = init?.headers as Record<string, string>;
    assert.equal(headers['Content-Type'], 'application/octet-stream');
    assert.notEqual(typeof init?.body, 'string');
    return new Response(JSON.stringify({
      attachment: { id: 'att-big', fileName: 'big.png', kind: 'image', status: 'ready', imageAssetId: 'img-big' },
      imageAsset: { id: 'img-big' },
    }), { status: 201 });
  };
  try {
    const uploaded = await uploadLiteTurnImages('sess', [staged as LitePendingImage]);
    assert.deepEqual(uploaded, { imageAssetIds: ['img-big'], attachmentIds: ['att-big'] });
    assert.match(seen[0] ?? '', /\/api\/sessions\/sess\/attachments\/stream$/);
    assert.equal(seen.some((url) => url.includes('ingest-base64')), false);
  } finally {
    globalThis.fetch = original;
  }

  const image = staged as LitePendingImage;
  const targetKey = 'session:sess';
  const token = nextDraftToken(null, { text: 'keep me', images: [image] }, targetKey);
  const seenNonce = { current: 0 };
  const version = { current: 3 };
  let text = '';
  let images: LitePendingImage[] = [];
  applyRestoredDraft(token, targetKey, seenNonce, (value) => { text = value; }, (next) => { images = next; }, version);
  assert.equal(text, 'keep me');
  assert.equal(images[0]?.id, 'big');
  assert.equal(version.current, 4);
  applyRestoredDraft(token, targetKey, seenNonce, () => { text = 'again'; }, () => { images = []; }, version);
  assert.equal(text, 'keep me');
  assert.equal(images[0]?.id, 'big');
});

test(`Lite accepts dropped and pasted audio and video [AC:multimodal-chat-flow#AC-1] [AC:multimodal-chat-flow#AC-3] [AC:multimodal-chat-flow#AC-4]`, () => {
  const audio = new File(['a'], 'note.mp3', { type: 'audio/mpeg' });
  const video = new File(['v'], 'clip.mp4', { type: 'video/mp4' });
  const text = new File(['t'], 'notes.txt', { type: 'text/plain' });
  let prevented = false;
  const dropped = mediaFilesFromTransfer({
    preventDefault() { prevented = true; },
    dataTransfer: { files: [audio, video, text] },
  });
  assert.equal(prevented, true);
  assert.deepEqual(dropped.map((file) => file.name), ['note.mp3', 'clip.mp4']);
  const stagedAudio = stageComposerFile(audio, 'aud', 2);
  const stagedVideo = stageComposerFile(video, 'vid', 2);
  assert.equal(typeof stagedAudio, 'object');
  assert.equal(typeof stagedVideo, 'object');
  assert.equal((stagedAudio as LitePendingImage).kind, 'audio');
  assert.equal((stagedVideo as LitePendingImage).kind, 'video');
  assert.equal(stageComposerFile(text, 'txt', 2), 'unsupported-type');
  assert.deepEqual(pastedMediaFiles({ files: [audio, text, video] }).map((file) => file.name), ['note.mp3', 'clip.mp4']);
});

test(`assistant bubbles render images, audio, and video [AC:multimodal-chat-flow#AC-1] [AC:multimodal-chat-flow#AC-3] [AC:multimodal-chat-flow#AC-4]`, () => {
  const [view] = parseLiteMessages([{
    id: 'asst-1',
    role: 'assistant',
    parts: [
      { type: 'text', text: 'see this' },
      { type: 'image', assetId: 'img-1', alt: 'shot' },
      { type: 'audio', assetId: 'aud-1', mimeType: 'audio/webm', fileName: 'note.webm' },
      { type: 'video', assetId: 'vid-1', mimeType: 'video/mp4', fileName: 'clip.mp4' },
    ],
  } as ChatMessage]);
  assert.equal(view?.images.length, 1);
  assert.equal(view?.audio[0]?.assetId, 'aud-1');
  assert.equal(view?.video[0]?.assetId, 'vid-1');
  const html = renderToStaticMarkup(React.createElement(LiteTurnItem, {
    kind: 'assistant',
    sessionId: 'sess-a',
    view,
  }));
  assert.match(html, /data-testid="chat-image-thumb"/);
  assert.match(html, /class="chat-image-lightbox"/);
  assert.match(html, /data-testid="media-part-audio"/);
  assert.match(html, /<audio [^>]*controls/);
  assert.match(html, /data-testid="media-part-video"/);
  assert.match(html, /<video [^>]*controls/);
});

test(`group chat keeps the room limit and renders bubble media [AC:multimodal-chat-flow#AC-7]`, () => {
  const files = [png('one.png', 8), png('two.png', 8)];
  const pick = takeRoomMediaFiles(19, files);
  assert.equal(pick.accepted.length, 1);
  assert.equal(pick.accepted[0]?.name, 'one.png');
  assert.equal(pick.overflow, true);
  const catalog = catalogFromList([
    { id: 'img-1', kind: 'image', fileName: 'one.png', mimeType: 'image/png', imageAssetId: 'asset-1' },
    { id: 'aud-1', kind: 'audio', fileName: 'note.webm', mimeType: 'audio/webm' },
    { id: 'vid-1', kind: 'video', fileName: 'clip.mp4', mimeType: 'video/mp4' },
  ]);
  const views = roomMediaViews('room-1', 'sess-host', ['img-1', 'aud-1', 'vid-1'], catalog);
  assert.equal(views[0]?.src, chatImageSrc('sess-host', 'asset-1'));
  assert.equal(views[1]?.src, roomAttachmentUrl('room-1', 'aud-1'));
  assert.equal(views[2]?.kind, 'video');
  const html = renderToStaticMarkup(React.createElement(GroupBubbleMedia, {
    roomId: 'room-1',
    sessionId: 'sess-host',
    attachmentIds: ['img-1', 'aud-1', 'vid-1'],
    catalog,
  }));
  assert.match(html, /data-testid="group-media-bubble"/);
  assert.match(html, /data-testid="chat-image-thumb"/);
  assert.match(html, /data-testid="media-part-audio"/);
  assert.match(html, /src="\/api\/bot-rooms\/room-1\/attachments\/aud-1"/);
  assert.match(html, /data-testid="media-part-video"/);
  assert.match(html, /src="\/api\/bot-rooms\/room-1\/attachments\/vid-1"/);
  const refreshed = bubbleMediaViews('room-1', 'other-host', ['aud-foreign', 'vid-foreign'], [
    { type: 'audio', assetId: 'aud-foreign', mimeType: 'audio/webm', fileName: 'note.webm' },
    { type: 'video', assetId: 'vid-foreign', mimeType: 'video/mp4', fileName: 'clip.mp4' },
  ], new Map());
  assert.equal(refreshed[0]?.kind, 'audio');
  assert.equal(refreshed[0]?.src, '/api/bot-rooms/room-1/attachments/aud-foreign');
  assert.equal(refreshed[1]?.kind, 'video');
  assert.equal(refreshed[1]?.src, '/api/bot-rooms/room-1/attachments/vid-foreign');
  const refreshedHtml = renderToStaticMarkup(React.createElement(GroupBubbleMedia, {
    roomId: 'room-1',
    sessionId: 'other-host',
    attachmentIds: ['aud-foreign', 'vid-foreign'],
    mediaParts: refreshed.map((view) => ({
      type: view.kind,
      assetId: view.id,
      mimeType: view.kind === 'audio' ? 'audio/webm' : 'video/mp4',
      fileName: view.id,
    })),
    catalog: new Map(),
  }));
  assert.match(refreshedHtml, /data-testid="media-part-audio"/);
  assert.match(refreshedHtml, /src="\/api\/bot-rooms\/room-1\/attachments\/aud-foreign"/);
  assert.match(refreshedHtml, /data-testid="media-part-video"/);
  assert.match(refreshedHtml, /src="\/api\/bot-rooms\/room-1\/attachments\/vid-foreign"/);
  assert.doesNotMatch(refreshedHtml, /class="group-media-file"/);
});

test(`retry resends the latest media-only user turn with its asset ids [AC:multimodal-chat-flow#AC-1] [AC:multimodal-chat-flow#AC-3]`, () => {
  const messages = [{
    id: 'u-text',
    role: 'user',
    parts: [{ type: 'text', text: 'earlier note' }],
  }, {
    id: 'a-text',
    role: 'assistant',
    parts: [{ type: 'text', text: 'ok' }],
  }, {
    id: 'u-media',
    role: 'user',
    parts: [
      { type: 'text', text: '   ', attachmentRefs: [{ id: 'ref-9', name: 'notes.txt' }] },
      { type: 'image', assetId: 'img-9', mimeType: 'image/png' },
      { type: 'audio', assetId: 'aud-9', mimeType: 'audio/webm', fileName: 'note.webm' },
      { type: 'video', assetId: 'vid-9', mimeType: 'video/mp4', fileName: 'clip.mp4' },
    ],
  }, {
    id: 'a-media',
    role: 'assistant',
    parts: [{ type: 'text', text: 'seen' }],
  }] as ChatMessage[];
  const views = parseLiteMessages(messages);
  const requested = lastRetryText(views);
  assert.notEqual(requested, 'earlier note');
  assert.notEqual(requested, '');
  assert.equal(isRetryTarget(views[views.length - 1]!, views.length - 1, views.length, requested), true);
  const payload = liteRetrySubmit(messages, requested);
  assert.equal(payload.text.trim(), '');
  assert.deepEqual(payload.images, []);
  assert.deepEqual(payload.imageAssetIds, ['img-9']);
  assert.deepEqual(payload.attachmentIds, ['ref-9', 'aud-9', 'vid-9']);
  assert.deepEqual(liteRetrySubmit([], 'hello starter'), { text: 'hello starter', images: [] });
});

test(`retry keeps attachment ids when the text has brackets and blank lines [AC:multimodal-chat-flow#AC-1] [AC:multimodal-chat-flow#AC-3]`, () => {
  const messages = [{
    id: 'u-odd',
    role: 'user',
    parts: [
      { type: 'text', text: 'watch [tag]\n\n\nclip' },
      { type: 'image', assetId: 'img-odd', mimeType: 'image/png' },
      { type: 'video', assetId: 'vid-odd', mimeType: 'video/mp4', fileName: 'clip.mp4' },
    ],
  }, {
    id: 'a-odd',
    role: 'assistant',
    parts: [{ type: 'text', text: 'ok' }],
  }] as ChatMessage[];
  const views = parseLiteMessages(messages);
  const requested = lastRetryText(views);
  const sourceId = lastRetrySourceId(views);
  assert.equal(sourceId, 'u-odd');
  assert.equal(views.find((view) => view.role === 'user')?.sourceMessageId, 'u-odd');
  const missed = liteRetrySubmit(messages, requested);
  assert.equal(missed.attachmentIds, undefined);
  assert.equal(missed.imageAssetIds, undefined);
  const payload = liteRetrySubmit(messages, requested, sourceId);
  assert.deepEqual(payload.imageAssetIds, ['img-odd']);
  assert.deepEqual(payload.attachmentIds, ['vid-odd']);
});

test(`a failed draft does not follow a session or bot switch [AC:multimodal-chat-flow#AC-1]`, () => {
  const file: LitePendingImage = {
    id: 'clip',
    name: 'clip.mp4',
    mimeType: 'video/mp4',
    dataUrl: 'blob:secret',
    dataBase64: '',
    sizeBytes: 4,
    kind: 'video',
  };
  const payload: LiteSubmitPayload = { text: 'keep secret', images: [file], targetKey: 'session:a' };
  const token = acceptFailedDraft(null, payload, 'session:a');
  assert.equal(token?.targetKey, 'session:a');
  let text = '';
  let images: LitePendingImage[] = [];
  const seen = { current: 0 };
  const version = { current: 0 };
  const restore = (activeKey: string) => {
    text = '';
    images = [];
    applyRestoredDraft(token, activeKey, seen, (value) => { text = value; }, (next) => { images = next; }, version);
  };
  restore('session:b');
  assert.equal(text, '');
  assert.equal(images.length, 0);
  seen.current = 0;
  restore('bot:b');
  assert.equal(text, '');
  const botToken = acceptFailedDraft(null, { text: 'from bot', images: [], targetKey: 'bot:a' }, 'bot:a');
  applyRestoredDraft(botToken, 'bot:b', { current: 0 }, (value) => { text = value; }, () => {}, { current: 0 });
  assert.equal(text, '');
  seen.current = 0;
  restore('session:a');
  assert.equal(text, 'keep secret');
  assert.equal(images[0]?.dataUrl, 'blob:secret');
  const adopted = acceptFailedDraft(null, { text: 'fresh', images: [], targetKey: 'session:new' }, 'session:created');
  assert.equal(adopted?.targetKey, 'session:created');
  assert.equal(adopted?.payload.text, 'fresh');
  const revoked: string[] = [];
  const original = URL.revokeObjectURL;
  URL.revokeObjectURL = (url: string) => { revoked.push(String(url)); };
  try {
    const foreign = acceptFailedDraft(token, { ...payload, targetKey: 'session:a' }, 'session:b');
    assert.equal(foreign, null);
    assert.ok(revoked.includes('blob:secret'));
  } finally {
    URL.revokeObjectURL = original;
  }
});

test(`HTTP 201 with status failed does not submit the attachment [AC:multimodal-chat-flow#AC-1]`, async () => {
  const staged = stageComposerFile(png('bad.png', 32), 'bad', 1);
  assert.equal(typeof staged, 'object');
  const bodies = [
    { status: 'failed', error: 'corrupt image' },
    { attachment: { id: 'bad-att', status: 'failed', error: 'corrupt image' } },
    { attachment: { status: 'failed', error: 'corrupt image' } },
  ];
  const original = globalThis.fetch;
  try {
    for (const body of bodies) {
      globalThis.fetch = async () => new Response(JSON.stringify(body), { status: 201 });
      await assert.rejects(
        uploadLiteTurnImages('sess', [staged as LitePendingImage]),
        /corrupt image/,
      );
    }
  } finally {
    globalThis.fetch = original;
  }
});

test(`group Enter stays disabled while an attachment is uploading [AC:multimodal-chat-flow#AC-7]`, () => {
  const room = { status: 'active' };
  const pending = [{ id: 'local' }];
  const ready = [{ attachmentId: 'att-1' }];
  assert.equal(groupComposerSendDisabled(room, false, 'hello', 0, pending, true), true);
  assert.equal(groupComposerSendDisabled(room, false, 'hello', 0, pending, false), true);
  assert.equal(groupComposerSendDisabled(room, false, 'hello', 0, ready, false), false);
  assert.equal(groupComposerSendDisabled(room, false, '   ', 0, [], false), true);
});

test(`discarded drafts and a late upload release blob urls [AC:multimodal-chat-flow#AC-1]`, () => {
  const revoked: string[] = [];
  const original = URL.revokeObjectURL;
  URL.revokeObjectURL = (url: string) => { revoked.push(String(url)); };
  try {
    releaseLiteDrafts([{ dataUrl: 'blob:lite-draft' }, { dataUrl: 'https://cdn.example/a.png' }]);
    releaseMediaPreviews([{ previewUrl: 'blob:group-draft' }, { previewUrl: undefined }]);
    assert.deepEqual(revoked, ['blob:lite-draft', 'blob:group-draft']);
  } finally {
    URL.revokeObjectURL = original;
  }
  const dropped = new Map<string, string | undefined>([['local-1', 'blob:late']]);
  assert.deepEqual(droppedUploadSettlement(dropped, 'local-1'), { accept: false, releaseUrl: 'blob:late' });
  assert.deepEqual(droppedUploadSettlement(dropped, 'kept'), { accept: true });
});
