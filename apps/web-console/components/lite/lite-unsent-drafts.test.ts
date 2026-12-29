import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { LitePendingTextFile } from '../../lib/lite-media-draft.ts';
import type { LiteModelCatalogState, LitePendingImage } from '../../lib/lite/types.ts';
import type { BotInfo } from '../../lib/types.ts';
import { createTsxModuleLoader } from '../../test-utils/tsx-module-loader.ts';

const AC1 = '[AC:composer-draft-per-session#AC-1]';
const AC2 = '[AC:composer-draft-per-session#AC-2]';
const AC3 = '[AC:composer-draft-per-session#AC-3]';
const AC4 = '[AC:composer-draft-per-session#AC-4]';
const AC6 = '[AC:composer-draft-per-session#AC-6]';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '../..');
const loader = createTsxModuleLoader({ webRoot });

interface LiteUnsentDraft {
  text: string;
  images: LitePendingImage[];
  textFiles: LitePendingTextFile[];
}

interface LiteDraftStore {
  read(key: string): LiteUnsentDraft;
  write(key: string, draft: LiteUnsentDraft): void;
  clear(key: string, revoke?: boolean): void;
  migrate(fromKey: string, toKey: string): void;
  hasBlobUrl(url: string | undefined): boolean;
  releaseAll(): void;
}

function loadDraftModule() {
  return loader.load(join(here, 'lite-unsent-drafts.ts')) as {
    liteDraftKey: (sessionId: string | null, botId: string | null, bots: readonly Pick<BotInfo, 'id' | 'canonicalSessionId'>[]) => string;
    createLiteDraftStore: () => LiteDraftStore;
    shouldAdoptLiteDraft: (prevKey: string, nextKey: string) => boolean;
    releaseUnstashedLiteDrafts: (images: readonly { dataUrl?: string }[], store?: LiteDraftStore) => void;
    readLiteDraft: (store: LiteDraftStore | undefined, key: string) => LiteUnsentDraft;
    writeLiteDraft: (store: LiteDraftStore | undefined, key: string, draft: LiteUnsentDraft) => void;
  };
}

function image(id: string, blobUrl: string): LitePendingImage {
  return {
    id,
    name: `${id}.png`,
    mimeType: 'image/png',
    dataUrl: blobUrl,
    dataBase64: '',
    sizeBytes: 12,
    kind: 'image',
  };
}

function textFile(id: string): LitePendingTextFile {
  return { id, name: `${id}.log`, content: 'error line', sizeBytes: 10 };
}

test(`Lite draft key unifies a Bot and its canonical session while isolating new chats ${AC1} ${AC6}`, () => {
  const { liteDraftKey } = loadDraftModule();
  const bots = [
    { id: 'bot-a', canonicalSessionId: 'sess-a' },
    { id: 'bot-fresh', canonicalSessionId: '' },
  ];
  assert.equal(liteDraftKey('sess-a', 'bot-a', bots), 'session:sess-a');
  assert.equal(liteDraftKey('sess-a', null, bots), 'session:sess-a');
  assert.equal(liteDraftKey(null, 'bot-a', bots), 'session:sess-a');
  assert.equal(liteDraftKey(null, 'bot-fresh', bots), 'bot:bot-fresh');
  assert.equal(liteDraftKey(null, null, bots), 'session:new');
});

test(`Lite draft store isolates text, images and text files across bots and sending in B keeps A intact ${AC1} ${AC2} ${AC3} ${AC6}`, () => {
  const { createLiteDraftStore } = loadDraftModule();
  const store = createLiteDraftStore();
  const imgA = image('img-a', 'blob:lite-a');
  const txtA = textFile('log-a');

  store.write('session:bot-a', { text: '草稿-A-测试', images: [imgA], textFiles: [txtA] });
  assert.deepEqual(store.read('session:bot-b'), { text: '', images: [], textFiles: [] });

  store.write('session:bot-b', { text: '你好', images: [], textFiles: [] });
  assert.equal(store.read('session:bot-b').text, '你好');

  // Sending in B clears only B's draft without revoking or disturbing A.
  store.write('session:bot-b', { text: '', images: [], textFiles: [] });
  assert.deepEqual(store.read('session:bot-b'), { text: '', images: [], textFiles: [] });

  const restoredA = store.read('session:bot-a');
  assert.equal(restoredA.text, '草稿-A-测试');
  assert.deepEqual(restoredA.images.map((item) => item.id), ['img-a']);
  assert.deepEqual(restoredA.textFiles.map((item) => item.id), ['log-a']);
});

test(`Lite draft store migrates a new-chat draft to its newly created session without overwriting existing drafts ${AC4} ${AC6}`, () => {
  const { createLiteDraftStore, shouldAdoptLiteDraft } = loadDraftModule();
  const store = createLiteDraftStore();
  assert.equal(shouldAdoptLiteDraft('session:new', 'session:created-1'), true);
  assert.equal(shouldAdoptLiteDraft('session:a', 'session:b'), false);
  assert.equal(shouldAdoptLiteDraft('session:new', 'session:new'), false);
  assert.equal(shouldAdoptLiteDraft('session:new', 'bot:a'), false);

  store.write('session:new', { text: '新建对话里先打的字', images: [], textFiles: [] });
  store.migrate('session:new', 'session:created-1');
  assert.equal(store.read('session:new').text, '');
  assert.equal(store.read('session:created-1').text, '新建对话里先打的字');

  // Existing target draft takes precedence and is never overwritten.
  store.write('session:new', { text: '另一条新草稿', images: [], textFiles: [] });
  store.migrate('session:new', 'session:created-1');
  assert.equal(store.read('session:created-1').text, '新建对话里先打的字');
  assert.equal(store.read('session:new').text, '另一条新草稿');
});

test(`Lite draft store protects stashed preview blobs on composer unmount and revokes them on delete or workspace unmount ${AC2} ${AC6}`, () => {
  const { createLiteDraftStore, releaseUnstashedLiteDrafts } = loadDraftModule();
  const store = createLiteDraftStore();
  const imgA = image('img-a', 'blob:kept-a');
  const imgB = image('img-b', 'blob:kept-b');
  const transient = image('img-temp', 'blob:transient');
  store.write('session:a', { text: 'A', images: [imgA], textFiles: [] });
  store.write('session:b', { text: 'B', images: [imgB], textFiles: [] });

  const revoked: string[] = [];
  const original = URL.revokeObjectURL;
  URL.revokeObjectURL = (url: string) => { revoked.push(String(url)); };
  try {
    // Switching away unmounts composer: stashed blob stays alive, unstashed blob is released.
    releaseUnstashedLiteDrafts([imgA, transient], store);
    assert.deepEqual(revoked, ['blob:transient']);
    assert.equal(store.hasBlobUrl('blob:kept-a'), true);

    // Deleting session A revokes only A's blob.
    store.clear('session:a', true);
    assert.deepEqual(revoked, ['blob:transient', 'blob:kept-a']);
    assert.equal(store.read('session:a').text, '');
    assert.equal(store.hasBlobUrl('blob:kept-b'), true);

    // Unmounting workspace releases remaining stashed blobs.
    store.releaseAll();
    assert.deepEqual(revoked, ['blob:transient', 'blob:kept-a', 'blob:kept-b']);
    assert.equal(store.read('session:b').text, '');
  } finally {
    URL.revokeObjectURL = original;
  }
});

test(`LiteComposer mounts with the active conversation's stashed draft and hides other conversations' drafts ${AC1} ${AC2} ${AC6}`, () => {
  const { createLiteDraftStore } = loadDraftModule();
  const { LiteComposer } = loader.load(join(here, 'LiteComposer.tsx')) as {
    LiteComposer: React.ComponentType<Record<string, unknown>>;
  };
  const store = createLiteDraftStore();
  store.write('session:bot-a', {
    text: '草稿-A-测试',
    images: [image('img-a', 'blob:preview-a')],
    textFiles: [textFile('trace-a')],
  });
  const modelState: LiteModelCatalogState = {
    loaded: true,
    needsSetup: false,
    options: [],
    effectiveRef: null,
    selectedRef: null,
    raw: null,
  };
  const renderFor = (draftKey: string) => renderToStaticMarkup(React.createElement(LiteComposer, {
    busy: false,
    modelState,
    approvals: [],
    draftKey,
    draftStore: store,
    onSubmit: () => undefined,
    onStop: () => undefined,
    onSelectModel: () => undefined,
    onDecide: () => undefined,
  }));

  const htmlA = renderFor('session:bot-a');
  assert.match(htmlA, /草稿-A-测试/);
  assert.match(htmlA, /img-a\.png/);
  assert.match(htmlA, /trace-a\.log/);

  const htmlB = renderFor('session:bot-b');
  assert.doesNotMatch(htmlB, /草稿-A-测试/);
  assert.doesNotMatch(htmlB, /img-a\.png/);
  assert.doesNotMatch(htmlB, /trace-a\.log/);
});
