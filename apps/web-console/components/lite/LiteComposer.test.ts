import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { decideComposerEnter, IME_COMPOSITION_KEY_CODE } from '../../lib/composer-enter.ts';
import { translate } from '../../lib/i18n/t.ts';
import { zh } from '../../lib/i18n/messages/zh/index.ts';
import { LITE_FULL_CONSOLE_LINKS, type LiteModelCatalogState, type LitePendingImage } from '../../lib/lite/types.ts';
import { LITE_MAX_IMAGE_BYTES } from '../../lib/lite/session-list.ts';
import type { ModelPickerOption } from '../../lib/model-providers.ts';
import type { ApprovalItem } from '../../lib/types.ts';
import {
  applyLiteEnter,
  composerEnterShouldSend,
  composerPayload,
  imageFileName,
  imageProblemKey,
  liteApprovalFace,
  liteComposerApprovals,
  liteEnterState,
  liteModelLocked,
  modelOptionClass,
  modelSetupLabelKey,
  pastedImageFiles,
  pendingImageFromDataUrl,
  runLiteDecision,
  submitLiteDraft,
  visibleLiteModels,
  withoutImage,
} from './lite-composer-state.ts';

const AC3 = '[AC:lite-minimal-console#AC-3]';
const AC4 = '[AC:lite-minimal-console#AC-4]';
const AC5 = '[AC:lite-minimal-console#AC-5]';
const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '../..');
const nodeRequire = createRequire(import.meta.url);

const i18nStub = {
  useI18n: () => ({
    locale: 'zh' as const,
    setLocale: () => undefined,
    messages: zh,
    t: (key: string, vars?: Record<string, string | number>) => translate(zh, key, vars, zh),
  }),
};

const moduleCache = new Map<string, Record<string, unknown>>();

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

function loadComponent(fileName: string, exportName: string): React.ComponentType<Record<string, unknown>> {
  const exported = loadFile(join(here, fileName))[exportName];
  if (typeof exported !== 'function') throw new Error(`missing export ${exportName} from ${fileName}`);
  return exported as React.ComponentType<Record<string, unknown>>;
}

const LiteComposer = loadComponent('LiteComposer.tsx', 'LiteComposer');
const LiteAttachmentList = loadComponent('LiteComposer.tsx', 'LiteAttachmentList');
const LiteApprovalCard = loadComponent('LiteApprovalCard.tsx', 'LiteApprovalCard');
const LiteModelMenu = loadComponent('LiteModelPicker.tsx', 'LiteModelMenu');

const labModel: ModelPickerOption = {
  providerId: 'lab',
  providerName: 'Lab',
  modelId: 'grok-4.7',
  kind: 'openai-compatible',
  source: 'ui',
};
const envModel: ModelPickerOption = {
  providerId: '__env__',
  providerName: 'Env',
  modelId: 'hidden-env',
  kind: 'openai-compatible',
  source: 'env',
};

const modelState: LiteModelCatalogState = {
  loaded: true,
  needsSetup: false,
  options: [labModel, envModel],
  effectiveRef: { providerId: labModel.providerId, modelId: labModel.modelId },
  selectedRef: { providerId: labModel.providerId, modelId: labModel.modelId },
  raw: null,
};

const setupState: LiteModelCatalogState = {
  ...modelState,
  needsSetup: true,
  options: [],
  selectedRef: null,
  effectiveRef: null,
};

function approval(extra: Partial<ApprovalItem> = {}): ApprovalItem {
  return {
    id: 'apr-1',
    toolName: 'bash',
    sessionId: 'sess-1',
    status: 'pending',
    reason: 'Needs confirmation before running',
    args: { command: 'ls', apiKey: 'secret-value' },
    createdAt: '2026-12-16T00:00:00.000Z',
    ...extra,
  };
}

function enterState(extra: Partial<ReturnType<typeof idleEnter>> = {}) {
  return { ...idleEnter(), ...extra };
}

function idleEnter() {
  return {
    key: 'Enter',
    shiftKey: false,
    isComposing: false,
    keyCode: 13,
    compositionActive: false,
    compositionJustEnded: false,
  };
}

function renderComposer(extra: Record<string, unknown> = {}): string {
  return renderToStaticMarkup(React.createElement(LiteComposer, {
    busy: false,
    modelState,
    approvals: [],
    onSubmit: () => undefined,
    onStop: () => undefined,
    onSelectModel: () => undefined,
    onDecide: () => undefined,
    ...extra,
  }));
}

test(`composer clears the draft after handing the payload to the parent ${AC4}`, () => {
  const events: string[] = [];
  let text = '  hello  ';
  let images: LitePendingImage[] = [{
    id: 'img-1',
    name: 'shot.png',
    mimeType: 'image/png',
    dataUrl: 'data:image/png;base64,aaaa',
    dataBase64: 'aaaa',
    sizeBytes: 4,
  }];
  const payload = submitLiteDraft({
    text,
    images,
    onSubmit: (next) => {
      events.push('submit');
      assert.equal(next.text, 'hello');
      assert.equal(next.images.length, 1);
    },
    setText: (value) => {
      text = value;
      events.push('clear-text');
    },
    setImages: (value) => {
      images = value;
      events.push('clear-images');
    },
    setImageError: () => events.push('clear-error'),
  });
  assert.equal(payload?.text, 'hello');
  assert.equal(text, '');
  assert.deepEqual(images, []);
  assert.deepEqual(events, ['submit', 'clear-text', 'clear-images', 'clear-error']);
  assert.equal(composerPayload('   ', []), null);
});

test(`Enter sends, Shift+Enter and IME do not ${AC4}`, () => {
  const payload = { text: 'hi', images: [] };
  const flags = { compositionActive: false, compositionJustEnded: false };
  assert.equal(composerEnterShouldSend(enterState(), payload), true);
  assert.equal(composerEnterShouldSend(enterState({ shiftKey: true }), payload), false);
  assert.equal(composerEnterShouldSend(enterState(), null), false);
  const ime = liteEnterState(
    { key: 'Enter', shiftKey: false, isComposing: false, keyCode: IME_COMPOSITION_KEY_CODE },
    13,
    flags,
  );
  assert.equal(decideComposerEnter(ime).send, false);
  let sent = false;
  applyLiteEnter(decideComposerEnter(enterState({ shiftKey: true })), () => undefined, () => {
    sent = true;
  });
  assert.equal(sent, false);
});

test(`image paste keeps pictures, rejects oversized files, and strips the data URL ${AC4}`, () => {
  const files = pastedImageFiles({
    files: [
      { name: 'shot.png', type: 'image/png', size: 8 },
      { name: 'notes.txt', type: 'text/plain', size: 4 },
    ] as unknown as File[],
  });
  assert.equal(files.length, 1);
  assert.deepEqual(pastedImageFiles({ files: [] as unknown as FileList, items: [] }), []);
  const image = pendingImageFromDataUrl({
    id: 'img-2',
    name: '  ',
    mimeType: 'image/png',
    dataUrl: 'data:image/png;base64,aaaa',
    sizeBytes: 4,
  });
  assert.notEqual(image, 'too-large');
  if (image === 'too-large') return;
  assert.equal(image.name, '');
  assert.equal(image.dataBase64, 'aaaa');
  assert.equal(imageFileName(' diagram.png '), 'diagram.png');
  assert.equal(pendingImageFromDataUrl({
    id: 'big',
    name: 'big.png',
    mimeType: 'image/png',
    dataUrl: 'data:image/png;base64,aaaa',
    sizeBytes: LITE_MAX_IMAGE_BYTES + 1,
  }), 'too-large');
  assert.equal(imageProblemKey({ tooLarge: true, readFailed: true }), 'lite.imageTooLarge');
  assert.equal(withoutImage([image], 'img-2').length, 0);
});

test(`flat composer shows send, attach, and steer/stop while a reply is running ${AC4}`, () => {
  const idle = renderComposer();
  assert.match(idle, /class="lite-composer"/);
  assert.match(idle, /data-send-mode="send"/);
  assert.match(idle, /lite-composer__textarea/);
  assert.match(idle, /accept="image\/\*"/);
  assert.match(idle, /aria-label="添加图片"/);
  assert.match(idle, />发送</);
  assert.doesNotMatch(idle, /aria-label="停止"/);
  const busy = renderComposer({ busy: true });
  assert.match(busy, /data-send-mode="steer"/);
  assert.match(busy, /data-busy="true"/);
  assert.match(busy, /正在回复中/);
  assert.match(busy, />补充</);
  assert.match(busy, /aria-label="停止"/);
  const chip = renderToStaticMarkup(React.createElement(LiteAttachmentList, {
    images: [{
      id: 'img-3',
      name: 'shot.png',
      mimeType: 'image/png',
      dataUrl: 'data:image/png;base64,aaaa',
      dataBase64: 'aaaa',
      sizeBytes: 4,
    }, {
      id: 'img-4',
      name: '',
      mimeType: 'image/png',
      dataUrl: 'data:image/png;base64,bbbb',
      dataBase64: 'bbbb',
      sizeBytes: 4,
    }],
    removeLabel: '移除图片',
    onRemove: () => undefined,
  }));
  assert.match(chip, /lite-attachment-chip/);
  assert.match(chip, /lite-attachment-chip__thumb/);
  assert.match(chip, /shot\.png/);
  assert.match(chip, /对话图片/);
  assert.match(chip, /aria-label="移除图片"/);
});

test(`shared model menu hides env fallback and links to full model settings ${AC3}`, () => {
  const options = visibleLiteModels(modelState.options);
  assert.deepEqual(options.map((option) => option.modelId), ['grok-4.7']);
  assert.equal(modelOptionClass(true), 'lite-model-option is-selected');
  assert.equal(modelSetupLabelKey(true), 'lite.modelUnconfiguredAction');
  assert.equal(liteModelLocked({ modelOverride: { providerId: 'lab', modelId: 'grok-4.7' } }), true);
  assert.equal(liteModelLocked({}), false);
  const menu = renderToStaticMarkup(React.createElement(LiteModelMenu, {
    options,
    selectedRef: modelState.selectedRef,
    menuLabel: '切换模型',
    setupHref: LITE_FULL_CONSOLE_LINKS.models,
    setupLabel: '完整配置',
    onSelect: () => undefined,
  }));
  assert.match(menu, /class="lite-model-menu"/);
  assert.match(menu, /class="lite-model-option is-selected"/);
  assert.match(menu, /grok-4\.7/);
  assert.doesNotMatch(menu, /hidden-env/);
  assert.match(menu, /href="\/full#\/settings\/models"/);
  assert.match(menu, /lite-model-setup-link/);
  const idle = renderComposer();
  assert.match(idle, /lite-model-trigger__label">grok-4\.7/);
  assert.doesNotMatch(idle, /lite-model-trigger[^>]*disabled/);
  const locked = renderComposer({
    sessionMetadata: { modelOverride: { providerId: 'lab', modelId: 'grok-4.7' } },
  });
  assert.match(locked, /lite-model-trigger[^>]*disabled/);
  const setup = renderToStaticMarkup(React.createElement(LiteModelMenu, {
    options: [],
    selectedRef: null,
    menuLabel: '切换模型',
    setupHref: LITE_FULL_CONSOLE_LINKS.models,
    setupLabel: '去配置模型',
    onSelect: () => undefined,
  }));
  assert.match(setup, /去配置模型/);
  assert.match(renderComposer({ modelState: setupState }), /未配置模型/);
});

test(`inline approval card shows tool, reason, redacted args, and forwards the decision ${AC5}`, async () => {
  const face = liteApprovalFace(approval());
  assert.equal(face.toolName, 'bash');
  assert.equal(face.reason, 'Needs confirmation before running');
  assert.match(face.argsText, /ls/);
  assert.match(face.argsText, /\[REDACTED\]/);
  assert.doesNotMatch(face.argsText, /secret-value/);
  const ask = liteApprovalFace(approval({
    toolName: 'ask_user',
    reason: '   ',
    args: { question: 'Which file?' },
  }));
  assert.equal(ask.reason, 'Which file?');
  const settled = approval({ id: 'done', status: 'approved' });
  assert.deepEqual(liteComposerApprovals([approval(), settled]).map((item) => item.id), ['apr-1']);
  const html = renderComposer({ approvals: [approval(), settled] });
  assert.match(html, /class="lite-approval"/);
  assert.match(html, /lite-approval__tool">工具：bash/);
  assert.match(html, /lite-approval__reason">Needs confirmation before running/);
  assert.match(html, /lite-approval__args/);
  assert.match(html, /批准执行/);
  assert.match(html, /拒绝/);
  assert.doesNotMatch(html, /secret-value/);
  assert.doesNotMatch(html, /data-approval-id="done"/);
  const failed = renderToStaticMarkup(React.createElement(LiteApprovalCard, {
    approval: approval(),
    submitting: true,
    failed: true,
    onDecide: () => undefined,
  }));
  assert.match(failed, /提交中…/);
  assert.match(failed, /lite-approval__error/);
  const calls: Array<[string, string]> = [];
  let deciding: string | null = 'stale';
  let error: string | null = 'stale';
  await runLiteDecision('apr-1', 'approve', async (id, decision) => {
    calls.push([id, decision]);
  }, (id) => {
    deciding = id;
  }, (id) => {
    error = id;
  });
  assert.deepEqual(calls, [['apr-1', 'approve']]);
  assert.equal(deciding, null);
  assert.equal(error, null);
  let failedId: string | null = null;
  await runLiteDecision('apr-1', 'reject', async () => {
    throw new Error('network');
  }, () => undefined, (id) => {
    failedId = id;
  });
  assert.equal(failedId, 'apr-1');
});
