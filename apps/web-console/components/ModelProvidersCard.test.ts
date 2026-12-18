import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { translate } from '../lib/i18n/t.ts';
import { en } from '../lib/i18n/messages/en/index.ts';
import { zh } from '../lib/i18n/messages/zh/index.ts';
import type { Messages } from '../lib/i18n/messages/types.ts';
import type { ModelProvidersResponse } from '../lib/model-providers.ts';
import type { MediaProfile, ModelInputModality, ModelProviderKind } from '../lib/types.ts';
import type {
  CreateProviderDraft,
  ExtendedCatalogModel,
  ExtendedModelProvider,
  ModelInputModalitiesEditorProps,
  ModelProvidersCardProps,
  MultimodalProviderCreateFormProps,
  ProviderEditDraft,
  ProviderEditPanelProps,
  ProviderKindSelectProps,
  ProviderMediaProfileFieldProps,
  ProviderProtocolMetaProps,
} from './ModelProvidersCard.tsx';

const localRequire = createRequire(import.meta.url);
const webRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const cardFile = path.join(webRoot, 'components/ModelProvidersCard.tsx');

interface ApiCall {
  url: string;
  init?: RequestInit;
}

interface CapturedHandlers {
  onChange?: (event: { target: { value?: string; checked?: boolean } }) => void;
  onClick?: () => Promise<void> | void;
}

interface StateStore {
  slots: unknown[];
  cursor: number;
}

interface ModelProvidersCardExports {
  DEFAULT_BASE_URL_BY_KIND: Record<ModelProviderKind, string>;
  normalizeProviderKind: (value: unknown) => ModelProviderKind;
  normalizeMediaProfile: (value: unknown) => MediaProfile;
  effectiveInputModalities: (modalities?: readonly ModelInputModality[]) => ModelInputModality[];
  toggleInputModality: (
    current: readonly ModelInputModality[] | undefined,
    modality: ModelInputModality,
    checked: boolean,
  ) => ModelInputModality[];
  buildModelsWithModalities: (
    models: readonly ExtendedCatalogModel[],
    modelId: string,
    inputModalities: ModelInputModality[],
  ) => ExtendedCatalogModel[];
  nextBaseUrlForKindSwitch: (
    currentUrl: string,
    prevKind: ModelProviderKind,
    nextKind: ModelProviderKind,
  ) => string;
  showEditBaseUrl: (
    advanced: boolean,
    editKind: ModelProviderKind,
    currentKind: ModelProviderKind,
  ) => boolean;
  buildProviderEditPatch: (
    draft: ProviderEditDraft,
    current: ExtendedModelProvider,
  ) => Record<string, unknown>;
  buildCreateProviderPayload: (draft: CreateProviderDraft) => Record<string, unknown>;
  canSubmitCreateProvider: (
    kind: ModelProviderKind,
    baseUrl: string,
    apiKey: string,
    saving: boolean,
  ) => boolean;
  ProviderKindSelect: React.ComponentType<ProviderKindSelectProps>;
  ProviderMediaProfileField: React.ComponentType<ProviderMediaProfileFieldProps>;
  ProviderProtocolMeta: React.ComponentType<ProviderProtocolMetaProps>;
  ProviderEditPanel: React.ComponentType<ProviderEditPanelProps>;
  ModelInputModalitiesEditor: React.ComponentType<ModelInputModalitiesEditorProps>;
  MultimodalProviderCreateForm: React.ComponentType<MultimodalProviderCreateFormProps>;
  ModelProvidersCard: React.ComponentType<ModelProvidersCardProps>;
}

const EMPTY_CATALOG_RESPONSE: ModelProvidersResponse = {
  catalog: {
    providers: [],
    defaultRef: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  options: [],
  persisted: false,
  effective: {
    source: 'heuristic',
    defaultRef: { providerId: 'builtin', modelId: 'heuristic' },
  },
};

function installWindow() {
  const previous = globalThis.window;
  const fake = {
    dispatchEvent() {
      return true;
    },
    addEventListener() {},
    removeEventListener() {},
    localStorage: {
      getItem() {
        return null;
      },
      setItem() {},
      removeItem() {},
      key() {
        return null;
      },
      length: 0,
    },
  };
  globalThis.window = fake as unknown as Window & typeof globalThis;
  return {
    restore() {
      globalThis.window = previous;
    },
  };
}

function resolveModule(fromFile: string, id: string): string | null {
  if (!id.startsWith('.') && !id.startsWith('@/')) return null;
  const base = id.startsWith('@/') ? path.join(webRoot, id.slice(2)) : path.resolve(path.dirname(fromFile), id);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.css`,
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx'),
  ];
  return candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile()) ?? null;
}

function createStatefulReact(store: StateStore) {
  const realReact = localRequire('react') as typeof React;
  function useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
    const index = store.cursor++;
    if (!(index in store.slots)) {
      store.slots[index] = typeof initial === 'function' ? (initial as () => T)() : initial;
    }
    const setter = (next: T | ((prev: T) => T)) => {
      store.slots[index] = typeof next === 'function'
        ? (next as (prev: T) => T)(store.slots[index] as T)
        : next;
    };
    return [store.slots[index] as T, setter];
  }
  return { ...realReact, useState };
}

function recordElementHandlers(
  handlers: Map<string, CapturedHandlers>,
  props: Record<string, unknown> | null,
): void {
  const testId = typeof props?.['data-testid'] === 'string' ? props['data-testid'] : null;
  if (!testId) return;
  const entry: CapturedHandlers = {};
  if (typeof props?.onChange === 'function') entry.onChange = props.onChange as CapturedHandlers['onChange'];
  if (typeof props?.onClick === 'function') entry.onClick = props.onClick as CapturedHandlers['onClick'];
  if (entry.onChange || entry.onClick) handlers.set(testId, entry);
}

function createWrappedJsx(handlers: Map<string, CapturedHandlers>) {
  const jsxRuntime = localRequire('react/jsx-runtime') as {
    jsx: (type: unknown, props: Record<string, unknown> | null, key?: unknown) => unknown;
    jsxs: (type: unknown, props: Record<string, unknown> | null, key?: unknown) => unknown;
  };
  const wrap = (orig: typeof jsxRuntime.jsx) =>
    (type: unknown, props: Record<string, unknown> | null, key?: unknown) => {
      recordElementHandlers(handlers, props);
      return orig(type, props, key);
    };
  return { ...jsxRuntime, jsx: wrap(jsxRuntime.jsx), jsxs: wrap(jsxRuntime.jsxs) };
}

function resolveReactModule(id: string, stateStore: StateStore | undefined, wrappedJsx: unknown): unknown {
  if (id === 'react') return stateStore ? createStatefulReact(stateStore) : localRequire('react');
  if (id === 'react-dom' || id === 'react-dom/server') return localRequire(id);
  if (id === 'react/jsx-runtime' || id === 'react/jsx-dev-runtime') return wrappedJsx;
  return undefined;
}

function loadCardModule(options: {
  messages: Messages;
  apiImpl?: (url: string, init?: RequestInit) => Promise<unknown>;
  stateStore?: StateStore;
}) {
  const apiCalls: ApiCall[] = [];
  const handlers = new Map<string, CapturedHandlers>();
  const wrappedJsx = createWrappedJsx(handlers);
  const cache = new Map<string, Record<string, unknown>>();

  const stubbedApi = async (url: string, init?: RequestInit) => {
    apiCalls.push({ url, init });
    if (options.apiImpl) return options.apiImpl(url, init);
    return EMPTY_CATALOG_RESPONSE;
  };

  const stubbedI18n = {
    useI18n: () => ({
      t: (key: string, vars?: Record<string, string | number>) => translate(options.messages, key, vars),
    }),
  };

  const reqFrom = (fromFile: string) => (id: string): unknown => {
    const reactMod = resolveReactModule(id, options.stateStore, wrappedJsx);
    if (reactMod !== undefined) return reactMod;
    if (id.endsWith('.css')) return {};
    if (id === '@/lib/i18n') return stubbedI18n;
    if (id === '@/lib/api') return { api: stubbedApi };
    const resolved = resolveModule(fromFile, id);
    if (!resolved) return localRequire(id);
    if (resolved.endsWith('.css')) return {};
    return loadFile(resolved);
  };

  function loadFile(file: string): Record<string, unknown> {
    const hit = cache.get(file);
    if (hit) return hit;
    const compiled = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
      fileName: file,
    }).outputText;
    const mod = { exports: {} as Record<string, unknown> };
    cache.set(file, mod.exports);
    const runner = new Function('require', 'module', 'exports', compiled) as (
      require: (id: string) => unknown,
      module: { exports: Record<string, unknown> },
      exports: Record<string, unknown>,
    ) => void;
    runner(reqFrom(file), mod, mod.exports);
    return mod.exports;
  }

  return {
    mod: loadFile(cardFile) as unknown as ModelProvidersCardExports,
    apiCalls,
    handlers,
  };
}

function renderWithWindow(element: React.ReactElement, stateStore?: StateStore): string {
  if (stateStore) stateStore.cursor = 0;
  const browser = installWindow();
  try {
    return renderToStaticMarkup(element);
  } finally {
    browser.restore();
  }
}

async function flushAsync(): Promise<void> {
  await Promise.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function extractSelectOptions(html: string, testId: string): Array<{ value: string; label: string; selected: boolean }> {
  const selectMatch = html.match(new RegExp(`<select\\b[^>]*data-testid="${testId}"[^>]*>([\\s\\S]*?)<\\/select>`));
  assert.ok(selectMatch, `missing select with data-testid="${testId}"`);
  const options: Array<{ value: string; label: string; selected: boolean }> = [];
  for (const match of selectMatch[1].matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/g)) {
    const attrs = match[1];
    const valueMatch = attrs.match(/value="([^"]*)"/);
    options.push({
      value: valueMatch ? valueMatch[1] : '',
      label: match[2],
      selected: /\bselected\b/.test(attrs),
    });
  }
  return options;
}

function findTagByTestId(html: string, tagName: string, testId: string): string {
  const tags = html.match(new RegExp(`<${tagName}\\b[^>]*>`, 'g')) ?? [];
  const found = tags.find((tag) => tag.includes(`data-testid="${testId}"`));
  assert.ok(found, `missing <${tagName}> with data-testid="${testId}"`);
  return found;
}

function assertNoChinese(html: string, context: string): void {
  assert.doesNotMatch(html, /[\u4e00-\u9fff]/, `${context} should not contain Chinese characters`);
}

function makeProvider(overrides: Partial<ExtendedModelProvider> = {}): ExtendedModelProvider {
  return {
    id: 'prov-openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    mediaProfile: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    hasApiKey: true,
    apiKeyMasked: 'sk-***1234',
    useJsonMode: true,
    models: [
      { id: 'gpt-4o', enabled: true, contextWindow: 128000, ownedBy: 'openai', inputModalities: ['text', 'image'] },
      { id: 'gpt-4o-mini', enabled: true, contextWindow: 128000, ownedBy: 'openai' },
    ],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    source: 'ui',
    ...overrides,
  };
}

test('ProviderKindSelect 与 MultimodalProviderCreateForm 渲染全部 4 种协议并完成中英本地化 [AC:multimodal-chat-flow#AC-2]', () => {
  const zhEnv = loadCardModule({ messages: zh });
  const enEnv = loadCardModule({ messages: en });
  const changed: ModelProviderKind[] = [];

  const zhSelectHtml = renderWithWindow(
    React.createElement(zhEnv.mod.ProviderKindSelect, {
      value: 'gemini-native',
      onChange: (kind) => changed.push(kind),
      testId: 'kind-select',
    }),
  );
  const zhOpts = extractSelectOptions(zhSelectHtml, 'kind-select');
  assert.deepEqual(
    zhOpts.map((o) => [o.value, o.label]),
    [
      ['openai-compatible', 'OpenAI 兼容'],
      ['anthropic-compatible', 'Anthropic 兼容'],
      ['heuristic', '启发式'],
      ['gemini-native', 'Gemini 原生'],
    ],
  );
  assert.equal(zhOpts.find((o) => o.value === 'gemini-native')?.selected, true);

  zhEnv.handlers.get('kind-select')?.onChange?.({ target: { value: 'anthropic-compatible' } });
  zhEnv.handlers.get('kind-select')?.onChange?.({ target: { value: 'unknown-protocol' } });
  assert.deepEqual(changed, ['anthropic-compatible', 'openai-compatible']);

  const enSelectHtml = renderWithWindow(
    React.createElement(enEnv.mod.ProviderKindSelect, {
      value: 'openai-compatible',
      onChange: () => {},
      testId: 'kind-select',
    }),
  );
  const enOpts = extractSelectOptions(enSelectHtml, 'kind-select');
  assert.deepEqual(
    enOpts.map((o) => [o.value, o.label]),
    [
      ['openai-compatible', 'OpenAI compatible'],
      ['anthropic-compatible', 'Anthropic compatible'],
      ['heuristic', 'Heuristic'],
      ['gemini-native', 'Gemini native'],
    ],
  );
  assertNoChinese(enSelectHtml, 'ProviderKindSelect (en)');

  const zhFormHtml = renderWithWindow(
    React.createElement(zhEnv.mod.MultimodalProviderCreateForm, { onCreated: () => {} }),
  );
  assert.equal(extractSelectOptions(zhFormHtml, 'multimodal-create-kind').length, 4);
  assert.match(zhFormHtml, /data-testid="multimodal-create-profile"/);
  assert.match(zhFormHtml, /Gemini 原生/);
  assert.match(findTagByTestId(zhFormHtml, 'input', 'multimodal-create-url'), /value="https:\/\/api\.openai\.com\/v1"/);

  const enFormHtml = renderWithWindow(
    React.createElement(enEnv.mod.MultimodalProviderCreateForm, {
      onCreated: () => {},
      initialKind: 'gemini-native',
    }),
  );
  assert.equal(extractSelectOptions(enFormHtml, 'multimodal-create-kind').length, 4);
  assert.match(enFormHtml, /Gemini native/);
  assert.doesNotMatch(enFormHtml, /data-testid="multimodal-create-profile"/);
  assert.match(
    findTagByTestId(enFormHtml, 'input', 'multimodal-create-url'),
    /value="https:\/\/generativelanguage\.googleapis\.com\/v1beta"/,
  );
  assertNoChinese(enFormHtml, 'MultimodalProviderCreateForm (en)');
});

test('buildCreateProviderPayload 与 canSubmitCreateProvider 正确处理 4 种协议及 mediaProfile 规则 [AC:multimodal-chat-flow#AC-2]', () => {
  const { mod } = loadCardModule({ messages: en });

  const geminiPayload = mod.buildCreateProviderPayload({
    name: '  Google Gemini  ',
    kind: 'gemini-native',
    mediaProfile: 'qwen-omni',
    baseUrl: ' https://generativelanguage.googleapis.com/v1beta ',
    apiKey: ' AIza-key ',
    manualModel: ' gemini-2.5-pro ',
  });
  assert.deepEqual(geminiPayload, {
    name: 'Google Gemini',
    kind: 'gemini-native',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: 'AIza-key',
    useJsonMode: true,
    models: [{ id: 'gemini-2.5-pro', enabled: true }],
  });
  assert.equal('mediaProfile' in geminiPayload, false);

  const qwenPayload = mod.buildCreateProviderPayload({
    name: 'DashScope',
    kind: 'openai-compatible',
    mediaProfile: 'qwen-omni',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKey: 'sk-qwen',
  });
  assert.equal(qwenPayload.mediaProfile, 'qwen-omni');
  assert.equal('models' in qwenPayload, false);

  const openaiPayload = mod.buildCreateProviderPayload({
    name: 'OpenAI',
    kind: 'openai-compatible',
    mediaProfile: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-openai',
  });
  assert.equal(openaiPayload.mediaProfile, 'openai');

  const anthropicPayload = mod.buildCreateProviderPayload({
    name: 'Anthropic',
    kind: 'anthropic-compatible',
    mediaProfile: 'qwen-omni',
    baseUrl: 'https://api.anthropic.com/v1',
    apiKey: 'sk-ant',
  });
  assert.equal('mediaProfile' in anthropicPayload, false);

  const heuristicPayload = mod.buildCreateProviderPayload({
    name: 'Local',
    kind: 'heuristic',
    baseUrl: '',
    apiKey: '',
    manualModel: '   ',
  });
  assert.equal('mediaProfile' in heuristicPayload, false);
  assert.equal('models' in heuristicPayload, false);

  assert.equal(mod.canSubmitCreateProvider('heuristic', '', '', false), true);
  assert.equal(mod.canSubmitCreateProvider('heuristic', '', '', true), false);
  assert.equal(mod.canSubmitCreateProvider('gemini-native', 'https://example.test', '', false), false);
  assert.equal(mod.canSubmitCreateProvider('gemini-native', '', 'AIza-key', false), false);
  assert.equal(mod.canSubmitCreateProvider('gemini-native', 'https://example.test', 'AIza-key', false), true);
  assert.equal(mod.normalizeProviderKind('gemini-native'), 'gemini-native');
  assert.equal(mod.normalizeProviderKind('invalid'), 'openai-compatible');
  assert.equal(mod.normalizeMediaProfile('qwen-omni'), 'qwen-omni');
  assert.equal(mod.normalizeMediaProfile('invalid'), 'openai');
});

test('MultimodalProviderCreateForm 提交 POST /api/model-providers 发送精确载荷并支持切换协议与错误展示 [AC:multimodal-chat-flow#AC-2]', async () => {
  const geminiStore: StateStore = { slots: [], cursor: 0 };
  const createdResponses: ModelProvidersResponse[] = [];
  const geminiEnv = loadCardModule({
    messages: en,
    stateStore: geminiStore,
    apiImpl: async () => EMPTY_CATALOG_RESPONSE,
  });

  const renderGeminiForm = () =>
    renderWithWindow(
      React.createElement(geminiEnv.mod.MultimodalProviderCreateForm, {
        onCreated: (next) => createdResponses.push(next),
      }),
      geminiStore,
    );

  const initialHtml = renderGeminiForm();
  assert.match(findTagByTestId(initialHtml, 'button', 'multimodal-create-submit'), /\bdisabled\b/);

  geminiEnv.handlers.get('multimodal-create-name')?.onChange?.({ target: { value: 'Gemini Direct' } });
  geminiEnv.handlers.get('multimodal-create-kind')?.onChange?.({ target: { value: 'gemini-native' } });
  geminiEnv.handlers.get('multimodal-create-key')?.onChange?.({ target: { value: 'AIza-direct-key' } });
  geminiEnv.handlers.get('multimodal-create-model')?.onChange?.({ target: { value: 'gemini-2.5-flash' } });

  const readyHtml = renderGeminiForm();
  assert.doesNotMatch(readyHtml, /data-testid="multimodal-create-profile"/);
  assert.match(
    findTagByTestId(readyHtml, 'input', 'multimodal-create-url'),
    /value="https:\/\/generativelanguage\.googleapis\.com\/v1beta"/,
  );
  assert.doesNotMatch(findTagByTestId(readyHtml, 'button', 'multimodal-create-submit'), /\bdisabled\b/);

  geminiEnv.handlers.get('multimodal-create-submit')?.onClick?.();
  await flushAsync();

  assert.equal(geminiEnv.apiCalls.length, 1);
  assert.equal(geminiEnv.apiCalls[0].url, '/api/model-providers');
  assert.equal(geminiEnv.apiCalls[0].init?.method, 'POST');
  const geminiBody = JSON.parse(String(geminiEnv.apiCalls[0].init?.body)) as Record<string, unknown>;
  assert.deepEqual(geminiBody, {
    name: 'Gemini Direct',
    kind: 'gemini-native',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: 'AIza-direct-key',
    useJsonMode: true,
    models: [{ id: 'gemini-2.5-flash', enabled: true }],
  });
  assert.equal('mediaProfile' in geminiBody, false);
  assert.equal(createdResponses.length, 1);

  const savedHtml = renderGeminiForm();
  assert.match(savedHtml, /role="status"/);
  assert.match(savedHtml, /Saved/);
  assertNoChinese(savedHtml, 'MultimodalProviderCreateForm saved (en)');

  const qwenStore: StateStore = { slots: [], cursor: 0 };
  const qwenEnv = loadCardModule({
    messages: zh,
    stateStore: qwenStore,
    apiImpl: async () => EMPTY_CATALOG_RESPONSE,
  });
  const renderQwenForm = () =>
    renderWithWindow(
      React.createElement(qwenEnv.mod.MultimodalProviderCreateForm, { onCreated: () => {} }),
      qwenStore,
    );

  renderQwenForm();
  qwenEnv.handlers.get('multimodal-create-name')?.onChange?.({ target: { value: 'Qwen Omni' } });
  qwenEnv.handlers.get('multimodal-create-profile')?.onChange?.({ target: { value: 'qwen-omni' } });
  qwenEnv.handlers.get('multimodal-create-url')?.onChange?.({ target: { value: 'https://dashscope.aliyuncs.com/compatible-mode/v1' } });
  qwenEnv.handlers.get('multimodal-create-key')?.onChange?.({ target: { value: 'sk-qwen-secret' } });
  qwenEnv.handlers.get('multimodal-create-model')?.onChange?.({ target: { value: 'qwen2.5-omni-7b' } });

  renderQwenForm();
  qwenEnv.handlers.get('multimodal-create-submit')?.onClick?.();
  await flushAsync();

  assert.equal(qwenEnv.apiCalls.length, 1);
  const qwenBody = JSON.parse(String(qwenEnv.apiCalls[0].init?.body)) as Record<string, unknown>;
  assert.deepEqual(qwenBody, {
    name: 'Qwen Omni',
    kind: 'openai-compatible',
    mediaProfile: 'qwen-omni',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKey: 'sk-qwen-secret',
    useJsonMode: true,
    models: [{ id: 'qwen2.5-omni-7b', enabled: true }],
  });

  const errStore: StateStore = { slots: [], cursor: 0 };
  const errEnv = loadCardModule({
    messages: en,
    stateStore: errStore,
    apiImpl: async () => {
      throw new Error('upstream rejected');
    },
  });
  renderWithWindow(
    React.createElement(errEnv.mod.MultimodalProviderCreateForm, {
      onCreated: () => assert.fail('onCreated should not fire on error'),
      initialKind: 'heuristic',
    }),
    errStore,
  );
  errEnv.handlers.get('multimodal-create-submit')?.onClick?.();
  await flushAsync();

  const errHtml = renderWithWindow(
    React.createElement(errEnv.mod.MultimodalProviderCreateForm, {
      onCreated: () => {},
      initialKind: 'heuristic',
    }),
    errStore,
  );
  assert.match(errHtml, /role="alert"/);
  assert.match(errHtml, /upstream rejected/);
});

test('ProviderMediaProfileField 仅对 openai-compatible 显示，ProviderProtocolMeta 正确展示协议与档位徽章 [AC:multimodal-chat-flow#AC-2]', () => {
  const zhEnv = loadCardModule({ messages: zh });
  const enEnv = loadCardModule({ messages: en });
  const emittedProfiles: MediaProfile[] = [];

  const openaiZhHtml = renderWithWindow(
    React.createElement(zhEnv.mod.ProviderMediaProfileField, {
      kind: 'openai-compatible',
      value: 'qwen-omni',
      onChange: (profile) => emittedProfiles.push(profile),
      testId: 'profile-select',
    }),
  );
  assert.match(openaiZhHtml, /协议档位/);
  assert.deepEqual(
    extractSelectOptions(openaiZhHtml, 'profile-select').map((o) => [o.value, o.label, o.selected]),
    [
      ['openai', 'OpenAI', false],
      ['qwen-omni', 'Qwen Omni', true],
    ],
  );
  zhEnv.handlers.get('profile-select')?.onChange?.({ target: { value: 'openai' } });
  zhEnv.handlers.get('profile-select')?.onChange?.({ target: { value: 'qwen-omni' } });
  assert.deepEqual(emittedProfiles, ['openai', 'qwen-omni']);

  const openaiEnHtml = renderWithWindow(
    React.createElement(enEnv.mod.ProviderMediaProfileField, {
      kind: 'openai-compatible',
      value: 'openai',
      onChange: () => {},
      testId: 'profile-select',
    }),
  );
  assert.match(openaiEnHtml, /Protocol profile/);
  assertNoChinese(openaiEnHtml, 'ProviderMediaProfileField (en)');

  for (const hiddenKind of ['gemini-native', 'anthropic-compatible', 'heuristic'] as const) {
    const emptyHtml = renderWithWindow(
      React.createElement(enEnv.mod.ProviderMediaProfileField, {
        kind: hiddenKind,
        value: 'openai',
        onChange: () => {},
        testId: 'profile-select',
      }),
    );
    assert.equal(emptyHtml, '', `mediaProfile field must be hidden for ${hiddenKind}`);
  }

  const geminiZhMeta = renderWithWindow(
    React.createElement(zhEnv.mod.ProviderProtocolMeta, {
      provider: { id: 'g1', kind: 'gemini-native', mediaProfile: 'qwen-omni' },
    }),
  );
  assert.match(geminiZhMeta, /data-testid="provider-protocol-g1"/);
  assert.match(geminiZhMeta, /Gemini 原生/);
  assert.doesNotMatch(geminiZhMeta, /Qwen Omni/);

  const geminiEnMeta = renderWithWindow(
    React.createElement(enEnv.mod.ProviderProtocolMeta, {
      provider: { id: 'g1', kind: 'gemini-native' },
    }),
  );
  assert.match(geminiEnMeta, /Gemini native/);
  assertNoChinese(geminiEnMeta, 'ProviderProtocolMeta gemini (en)');

  const qwenZhMeta = renderWithWindow(
    React.createElement(zhEnv.mod.ProviderProtocolMeta, {
      provider: { id: 'q1', kind: 'openai-compatible', mediaProfile: 'qwen-omni' },
    }),
  );
  assert.match(qwenZhMeta, /OpenAI 兼容 · Qwen Omni/);

  const qwenEnMeta = renderWithWindow(
    React.createElement(enEnv.mod.ProviderProtocolMeta, {
      provider: { id: 'q1', kind: 'openai-compatible', mediaProfile: 'qwen-omni' },
    }),
  );
  assert.match(qwenEnMeta, /OpenAI compatible · Qwen Omni/);
  assertNoChinese(qwenEnMeta, 'ProviderProtocolMeta qwen-omni (en)');

  const openaiEnMeta = renderWithWindow(
    React.createElement(enEnv.mod.ProviderProtocolMeta, {
      provider: { id: 'o1', kind: 'openai-compatible', mediaProfile: 'openai' },
    }),
  );
  assert.match(openaiEnMeta, /OpenAI compatible/);
  assert.doesNotMatch(openaiEnMeta, /Qwen Omni/);
});

test('编辑供应商 buildProviderEditPatch、nextBaseUrlForKindSwitch 与 ProviderEditPanel 渲染回调准确 [AC:multimodal-chat-flow#AC-2]', () => {
  const zhEnv = loadCardModule({ messages: zh });
  const enEnv = loadCardModule({ messages: en });
  const { mod } = enEnv;

  const current = makeProvider({
    id: 'p-edit',
    kind: 'openai-compatible',
    mediaProfile: 'openai',
    baseUrl: 'https://api.openai.com/v1',
  });

  const switchedUrl = mod.nextBaseUrlForKindSwitch(current.baseUrl, 'openai-compatible', 'gemini-native');
  assert.equal(switchedUrl, 'https://generativelanguage.googleapis.com/v1beta');
  assert.equal(
    mod.nextBaseUrlForKindSwitch('https://proxy.custom.test/v1', 'openai-compatible', 'gemini-native'),
    'https://proxy.custom.test/v1',
  );
  assert.equal(mod.nextBaseUrlForKindSwitch('', 'openai-compatible', 'anthropic-compatible'), 'https://api.anthropic.com/v1');

  const kindSwitchPatch = mod.buildProviderEditPatch(
    { baseUrl: switchedUrl, apiKey: '   ', kind: 'gemini-native', mediaProfile: 'qwen-omni' },
    current,
  );
  assert.deepEqual(kindSwitchPatch, {
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    kind: 'gemini-native',
  });
  assert.equal('mediaProfile' in kindSwitchPatch, false);
  assert.equal('apiKey' in kindSwitchPatch, false);

  const profilePatch = mod.buildProviderEditPatch(
    { baseUrl: current.baseUrl, apiKey: '', kind: 'openai-compatible', mediaProfile: 'qwen-omni' },
    current,
  );
  assert.deepEqual(profilePatch, { mediaProfile: 'qwen-omni' });

  const heuristicPatch = mod.buildProviderEditPatch(
    { baseUrl: '', apiKey: '', kind: 'heuristic', mediaProfile: 'openai' },
    current,
  );
  assert.deepEqual(heuristicPatch, { baseUrl: '', kind: 'heuristic' });

  const unchangedPatch = mod.buildProviderEditPatch(
    { baseUrl: current.baseUrl, apiKey: '', kind: 'openai-compatible', mediaProfile: 'openai' },
    current,
  );
  assert.deepEqual(unchangedPatch, {});

  const geminiCurrent = makeProvider({
    id: 'p-gemini',
    kind: 'gemini-native',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  });
  const backToOpenaiPatch = mod.buildProviderEditPatch(
    { baseUrl: 'https://api.openai.com/v1', apiKey: ' sk-rotated ', kind: 'openai-compatible', mediaProfile: 'openai' },
    geminiCurrent,
  );
  assert.deepEqual(backToOpenaiPatch, {
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-rotated',
    kind: 'openai-compatible',
    mediaProfile: 'openai',
  });

  assert.equal(mod.showEditBaseUrl(false, 'openai-compatible', 'openai-compatible'), false);
  assert.equal(mod.showEditBaseUrl(true, 'openai-compatible', 'openai-compatible'), true);
  assert.equal(mod.showEditBaseUrl(false, 'gemini-native', 'openai-compatible'), true);

  const events: string[] = [];
  const openaiEditZh = renderWithWindow(
    React.createElement(zhEnv.mod.ProviderEditPanel, {
      provider: current,
      advanced: false,
      busy: false,
      editApiKey: '',
      editBaseUrl: current.baseUrl,
      editKind: 'openai-compatible',
      editMediaProfile: 'openai',
      onEditApiKey: (v) => events.push(`key:${v}`),
      onEditBaseUrl: (v) => events.push(`url:${v}`),
      onEditKind: (v) => events.push(`kind:${v}`),
      onEditMediaProfile: (v) => events.push(`profile:${v}`),
      onSave: () => events.push('save'),
    }),
  );
  assert.match(openaiEditZh, /data-testid="provider-edit-panel-p-edit"/);
  assert.equal(extractSelectOptions(openaiEditZh, 'provider-edit-kind-p-edit').length, 4);
  assert.match(openaiEditZh, /data-testid="provider-edit-profile-p-edit"/);
  const keyTagZh = findTagByTestId(openaiEditZh, 'input', 'provider-edit-key-p-edit');
  assert.match(keyTagZh, /type="password"/);
  assert.match(keyTagZh, /placeholder="留空则不改"/);
  assert.doesNotMatch(openaiEditZh, /data-testid="provider-edit-url-p-edit"/);

  zhEnv.handlers.get('provider-edit-key-p-edit')?.onChange?.({ target: { value: 'sk-new' } });
  zhEnv.handlers.get('provider-edit-kind-p-edit')?.onChange?.({ target: { value: 'gemini-native' } });
  zhEnv.handlers.get('provider-edit-profile-p-edit')?.onChange?.({ target: { value: 'qwen-omni' } });
  zhEnv.handlers.get('provider-edit-save-p-edit')?.onClick?.();
  assert.deepEqual(events, ['key:sk-new', 'kind:gemini-native', 'profile:qwen-omni', 'save']);

  const geminiEditEn = renderWithWindow(
    React.createElement(enEnv.mod.ProviderEditPanel, {
      provider: current,
      advanced: false,
      busy: false,
      editApiKey: '',
      editBaseUrl: switchedUrl,
      editKind: 'gemini-native',
      editMediaProfile: 'openai',
      onEditApiKey: () => {},
      onEditBaseUrl: (v) => events.push(`url:${v}`),
      onEditKind: () => {},
      onEditMediaProfile: () => {},
      onSave: () => {},
    }),
  );
  assert.doesNotMatch(geminiEditEn, /data-testid="provider-edit-profile-p-edit"/);
  assert.match(findTagByTestId(geminiEditEn, 'input', 'provider-edit-url-p-edit'), /generativelanguage\.googleapis\.com\/v1beta/);
  assert.match(findTagByTestId(geminiEditEn, 'input', 'provider-edit-key-p-edit'), /placeholder="Leave blank to keep"/);
  assertNoChinese(geminiEditEn, 'ProviderEditPanel (en)');

  enEnv.handlers.get('provider-edit-url-p-edit')?.onChange?.({ target: { value: 'https://gemini.proxy/v1beta' } });
  assert.equal(events.at(-1), 'url:https://gemini.proxy/v1beta');

  const busyEditHtml = renderWithWindow(
    React.createElement(enEnv.mod.ProviderEditPanel, {
      provider: current,
      advanced: true,
      busy: true,
      editApiKey: '',
      editBaseUrl: current.baseUrl,
      editKind: 'openai-compatible',
      editMediaProfile: 'openai',
      onEditApiKey: () => {},
      onEditBaseUrl: () => {},
      onEditKind: () => {},
      onEditMediaProfile: () => {},
      onSave: () => {},
    }),
  );
  assert.match(findTagByTestId(busyEditHtml, 'button', 'provider-edit-save-p-edit'), /\bdisabled\b/);
  assert.match(findTagByTestId(busyEditHtml, 'input', 'provider-edit-url-p-edit'), /api\.openai\.com\/v1/);
});

test('模型 inputModalities 辅助函数与 ModelInputModalitiesEditor 支持 4 种模态勾选并保持规范顺序 [AC:multimodal-chat-flow#AC-2]', () => {
  const zhEnv = loadCardModule({ messages: zh });
  const enEnv = loadCardModule({ messages: en });
  const { mod } = enEnv;

  assert.deepEqual(mod.effectiveInputModalities(undefined), ['text']);
  assert.deepEqual(mod.effectiveInputModalities([]), ['text']);
  assert.deepEqual(mod.effectiveInputModalities(['video', 'text']), ['text', 'video']);

  const step1 = mod.toggleInputModality(undefined, 'image', true);
  assert.deepEqual(step1, ['text', 'image']);
  const step2 = mod.toggleInputModality(step1, 'audio', true);
  assert.deepEqual(step2, ['text', 'image', 'audio']);
  const step3 = mod.toggleInputModality(step2, 'video', true);
  assert.deepEqual(step3, ['text', 'image', 'audio', 'video']);
  const step4 = mod.toggleInputModality(step3, 'image', false);
  assert.deepEqual(step4, ['text', 'audio', 'video']);
  // Preserves at least one modality when attempting to uncheck the sole active modality
  assert.deepEqual(mod.toggleInputModality(['text'], 'text', false), ['text']);
  assert.deepEqual(mod.toggleInputModality(undefined, 'text', false), ['text']);

  const originalModels: ExtendedCatalogModel[] = [
    { id: 'gemini-2.5-pro', enabled: true, contextWindow: 1000000, ownedBy: 'google', inputModalities: ['text', 'image'] },
    { id: 'qwen-omni', enabled: false, contextWindow: 32768, ownedBy: 'alibaba', inputModalities: ['text', 'audio'] },
  ];
  const updatedModels = mod.buildModelsWithModalities(originalModels, 'gemini-2.5-pro', ['text', 'image', 'audio', 'video']);
  assert.deepEqual(updatedModels[0], {
    id: 'gemini-2.5-pro',
    enabled: true,
    contextWindow: 1000000,
    ownedBy: 'google',
    inputModalities: ['text', 'image', 'audio', 'video'],
  });
  assert.deepEqual(updatedModels[1], originalModels[1]);
  assert.deepEqual(originalModels[0].inputModalities, ['text', 'image']);

  const emitted: ModelInputModality[][] = [];
  const zhHtml = renderWithWindow(
    React.createElement(zhEnv.mod.ModelInputModalitiesEditor, {
      modelId: 'gemini-2.5-pro',
      inputModalities: ['text', 'image'],
      busy: false,
      editable: true,
      onChange: (next) => emitted.push(next),
    }),
  );
  assert.match(zhHtml, /data-testid="model-modalities-gemini-2\.5-pro"/);
  assert.match(zhHtml, /输入模态/);
  assert.match(zhHtml, /文本/);
  assert.match(zhHtml, /图片/);
  assert.match(zhHtml, /音频/);
  assert.match(zhHtml, /视频/);
  assert.match(findTagByTestId(zhHtml, 'input', 'model-modality-gemini-2.5-pro-text'), /\bchecked\b/);
  assert.match(findTagByTestId(zhHtml, 'input', 'model-modality-gemini-2.5-pro-image'), /\bchecked\b/);
  assert.doesNotMatch(findTagByTestId(zhHtml, 'input', 'model-modality-gemini-2.5-pro-audio'), /\bchecked\b/);
  assert.doesNotMatch(findTagByTestId(zhHtml, 'input', 'model-modality-gemini-2.5-pro-video'), /\bchecked\b/);

  zhEnv.handlers.get('model-modality-gemini-2.5-pro-audio')?.onChange?.({ target: { checked: true } });
  zhEnv.handlers.get('model-modality-gemini-2.5-pro-image')?.onChange?.({ target: { checked: false } });
  assert.deepEqual(emitted, [
    ['text', 'image', 'audio'],
    ['text'],
  ]);

  const enHtml = renderWithWindow(
    React.createElement(enEnv.mod.ModelInputModalitiesEditor, {
      modelId: 'gpt-4o',
      inputModalities: undefined,
      busy: false,
      editable: true,
      onChange: () => {},
    }),
  );
  assert.match(enHtml, /Input modalities/);
  assert.match(enHtml, /Text/);
  assert.match(enHtml, /Image/);
  assert.match(enHtml, /Audio/);
  assert.match(enHtml, /Video/);
  assert.match(findTagByTestId(enHtml, 'input', 'model-modality-gpt-4o-text'), /\bchecked\b/);
  assert.doesNotMatch(findTagByTestId(enHtml, 'input', 'model-modality-gpt-4o-image'), /\bchecked\b/);
  assertNoChinese(enHtml, 'ModelInputModalitiesEditor (en)');

  const busyHtml = renderWithWindow(
    React.createElement(enEnv.mod.ModelInputModalitiesEditor, {
      modelId: 'gpt-4o',
      inputModalities: ['text'],
      busy: true,
      editable: true,
      onChange: () => {},
    }),
  );
  const readonlyHtml = renderWithWindow(
    React.createElement(enEnv.mod.ModelInputModalitiesEditor, {
      modelId: 'gpt-4o',
      inputModalities: ['text'],
      busy: false,
      editable: false,
      onChange: () => {},
    }),
  );
  for (const modality of ['text', 'image', 'audio', 'video'] as const) {
    assert.match(findTagByTestId(busyHtml, 'input', `model-modality-gpt-4o-${modality}`), /\bdisabled\b/);
    assert.match(findTagByTestId(readonlyHtml, 'input', `model-modality-gpt-4o-${modality}`), /\bdisabled\b/);
  }
});

test('ModelProvidersCard 中英文完整渲染且与编辑、模态持久化及创建表单连线一致 [AC:multimodal-chat-flow#AC-2]', () => {
  const zhEnv = loadCardModule({ messages: zh });
  const enEnv = loadCardModule({ messages: en });

  const zhCardHtml = renderWithWindow(React.createElement(zhEnv.mod.ModelProvidersCard, {}));
  assert.match(zhCardHtml, /id="card-model-providers"/);
  assert.match(zhCardHtml, /模型服务商/);
  assert.match(zhCardHtml, /新增服务商/);
  assert.match(zhCardHtml, /id="model-default-select"/);

  const enCardHtml = renderWithWindow(React.createElement(enEnv.mod.ModelProvidersCard, {}));
  assert.match(enCardHtml, /id="card-model-providers"/);
  assert.match(enCardHtml, /Model providers/);
  assert.match(enCardHtml, /Add provider/);
  assert.match(enCardHtml, /id="model-default-select"/);
  assertNoChinese(enCardHtml, 'ModelProvidersCard (en)');

  const source = readFileSync(cardFile, 'utf8');
  assert.match(source, /updateModelModalities[\s\S]*?buildModelsWithModalities\(provider\.models,\s*modelId,\s*inputModalities\)[\s\S]*?patchProvider\(provider\.id,\s*\{\s*models\s*\}\)/);
  assert.match(source, /<ModelInputModalitiesEditor[\s\S]*?onChange=\{\(next\)\s*=>\s*void updateModelModalities\(p,\s*m\.id,\s*next\)\}/);
  assert.match(source, /<ProviderEditPanel[\s\S]*?onEditKind=\{changeEditKind\}[\s\S]*?onSave=\{\(\)\s*=>\s*void saveEdit\(p\)\}/);
  assert.match(source, /saveEdit[\s\S]*?buildProviderEditPatch\([\s\S]*?patchProvider\(provider\.id,\s*patch\)/);
  assert.match(source, /function AddProviderPanel[\s\S]*?<ModelSetupForm[\s\S]*?<MultimodalProviderCreateForm onCreated=\{onSaved\}\s*\/>/);
});
