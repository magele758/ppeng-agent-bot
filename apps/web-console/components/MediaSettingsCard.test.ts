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
import { filterSettingsEntries, matchesQuery } from '../lib/settings-search.ts';
import type {
  MediaRuntimeFlags,
  MediaSettings,
  MediaSettingsPatch,
  MediaSettingsResponse,
} from '../lib/types.ts';
import type { SettingsStatus } from './sections/settings/categories/kit/settings-store.ts';
import type { DraftForm } from './sections/settings/categories/kit/useDraftForm.ts';

const KB = 1024;
const MB = 1024 * 1024;
const CJK_RE = /[\u4e00-\u9fff]/;

const localRequire = createRequire(import.meta.url);
const webRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const cardFile = path.join(webRoot, 'components/MediaSettingsCard.tsx');
const modelsFile = path.join(webRoot, 'components/sections/settings/categories/models.tsx');

type MediaDraft = {
  sttBaseUrl: string;
  sttApiKey: string;
  sttModel: string;
  sttLanguage: string;
  audioMaxMb: string;
  videoMaxMb: string;
  videoMaxKeyframes: string;
  videoExtractAudio: boolean;
  imageNormalizeMaxDim: string;
  imageNormalizeMaxKb: string;
  contextHighWaterMb: string;
  contextLowWaterMb: string;
  hotAudioTurns: string;
  hotVideoTurns: string;
  geminiInlineMaxMb: string;
};

type MediaDraftErrors = Partial<Record<keyof MediaDraft, string>>;
type Translate = (key: string, vars?: Record<string, string | number>) => string;

interface SaveMediaDraftArgs {
  form: DraftForm<MediaDraft>;
  baseline: MediaDraft;
  t: Translate;
  patchSettings: (patch: MediaSettingsPatch) => Promise<MediaSettingsResponse>;
  onSaved: (response: MediaSettingsResponse) => void;
  setBusy: (busy: boolean) => void;
  setStatus: (status: SettingsStatus) => void;
}

interface MediaSettingsFormProps {
  form: DraftForm<MediaDraft>;
  effective: MediaRuntimeFlags;
  sttApiKeySet: boolean;
  busy: boolean;
  onSave: () => void;
  onReset: () => void;
}

interface MediaCardModule {
  DEFAULT_MEDIA_SETTINGS: MediaSettings;
  mediaSettingsToDraft: (settings?: Partial<MediaSettings> | null) => MediaDraft;
  validateMediaDraft: (draft: MediaDraft, t: Translate) => MediaDraftErrors;
  buildMediaSettingsPatch: (draft: MediaDraft, baseline: MediaDraft) => MediaSettingsPatch;
  saveMediaSettingsDraft: (args: SaveMediaDraftArgs) => Promise<boolean>;
  MediaCapabilitiesBadges: (props: { effective: MediaRuntimeFlags }) => React.ReactElement;
  MediaSettingsForm: (props: MediaSettingsFormProps) => React.ReactElement;
  MediaSettingsCard: (props?: { initialData?: MediaSettingsResponse }) => React.ReactElement;
}

interface CapturedHandlers {
  getCalls: number;
  patches: MediaSettingsPatch[];
  save?: () => Promise<boolean> | boolean | void;
  reset?: () => void;
  retry?: () => void;
}

interface LoaderOptions {
  messages: Messages;
  draftForm?: DraftForm<MediaDraft>;
  getMediaSettings?: () => Promise<MediaSettingsResponse>;
  patchMediaSettings?: (patch: MediaSettingsPatch) => Promise<MediaSettingsResponse>;
}

interface MockFormState {
  form: DraftForm<MediaDraft>;
  resetCalls: number;
  setCalls: Array<[keyof MediaDraft, string | boolean]>;
  setErrorsCalls: MediaDraftErrors[];
}

function makeTranslator(messages: Messages): Translate {
  return (key, vars) => translate(messages, key, vars);
}

function installWindow() {
  const previous = globalThis.window;
  const fake = {
    dispatchEvent() { return true; },
    addEventListener() {},
    removeEventListener() {},
    localStorage: {
      getItem() { return null; },
      setItem() {},
      removeItem() {},
      key() { return null; },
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
  const base = id.startsWith('@/')
    ? path.join(webRoot, id.slice(2))
    : path.resolve(path.dirname(fromFile), id);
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

function transpileAndExecute(
  file: string,
  cache: Map<string, Record<string, unknown>>,
  reqFor: (fromFile: string) => (id: string) => unknown,
): Record<string, unknown> {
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
  runner(reqFor(file), mod, mod.exports);
  return mod.exports;
}

function recordJsxProps(props: Record<string, unknown> | null, captured: CapturedHandlers): void {
  if (!props) return;
  const testId = props['data-testid'];
  const onClick = typeof props.onClick === 'function' ? props.onClick : null;
  if (onClick && testId === 'media-settings-save') {
    captured.save = onClick as CapturedHandlers['save'];
  } else if (onClick && testId === 'media-settings-reset') {
    captured.reset = onClick as CapturedHandlers['reset'];
  }
  if (props.ready === false && typeof props.onRetry === 'function') {
    captured.retry = props.onRetry as CapturedHandlers['retry'];
  }
}

function createWatchedJsxRuntime(captured: CapturedHandlers) {
  const jsxRuntime = localRequire('react/jsx-runtime') as {
    jsx: (type: unknown, props: Record<string, unknown> | null, key?: unknown) => unknown;
    jsxs: (type: unknown, props: Record<string, unknown> | null, key?: unknown) => unknown;
  };
  const wrap = (orig: typeof jsxRuntime.jsx) => (
    type: unknown,
    props: Record<string, unknown> | null,
    key?: unknown,
  ) => {
    recordJsxProps(props, captured);
    return orig(type, props, key);
  };
  return { ...jsxRuntime, jsx: wrap(jsxRuntime.jsx), jsxs: wrap(jsxRuntime.jsxs) };
}

function createApiStub(options: LoaderOptions, captured: CapturedHandlers) {
  return {
    getMediaSettings: async () => {
      captured.getCalls += 1;
      if (options.getMediaSettings) return options.getMediaSettings();
      return makeResponse();
    },
    patchMediaSettings: async (patch: MediaSettingsPatch) => {
      captured.patches.push(patch);
      if (options.patchMediaSettings) return options.patchMediaSettings(patch);
      return makeResponse();
    },
  };
}

function buildStaticStubMap(
  options: LoaderOptions,
  wrappedJsx: Record<string, unknown>,
  apiStub: Record<string, unknown>,
): Record<string, unknown> {
  return {
    react: localRequire('react'),
    'react-dom': localRequire('react-dom'),
    'react-dom/server': localRequire('react-dom/server'),
    'react/jsx-runtime': wrappedJsx,
    'react/jsx-dev-runtime': wrappedJsx,
    '@/lib/i18n': { useI18n: () => ({ t: makeTranslator(options.messages) }) },
    '@/lib/api': apiStub,
  };
}

function resolveBuiltInStub(
  id: string,
  staticStubs: Record<string, unknown>,
  draftForm?: DraftForm<MediaDraft>,
): { hit: boolean; value: unknown } {
  if (id in staticStubs) return { hit: true, value: staticStubs[id] };
  if (id.endsWith('.css')) return { hit: true, value: {} };
  if (draftForm && id.includes('useDraftForm')) {
    return { hit: true, value: { useDraftForm: () => draftForm } };
  }
  return { hit: false, value: undefined };
}

function loadMediaModule(options: LoaderOptions): { mod: MediaCardModule; captured: CapturedHandlers } {
  const captured: CapturedHandlers = { getCalls: 0, patches: [] };
  const wrappedJsx = createWatchedJsxRuntime(captured);
  const apiStub = createApiStub(options, captured);
  const staticStubs = buildStaticStubMap(options, wrappedJsx, apiStub);
  const cache = new Map<string, Record<string, unknown>>();

  const reqFor = (fromFile: string) => (id: string) => {
    const stub = resolveBuiltInStub(id, staticStubs, options.draftForm);
    if (stub.hit) return stub.value;
    const resolved = resolveModule(fromFile, id);
    if (!resolved) return localRequire(id);
    if (resolved.endsWith('.css')) return {};
    return transpileAndExecute(resolved, cache, reqFor);
  };

  const mod = transpileAndExecute(cardFile, cache, reqFor) as unknown as MediaCardModule;
  return { mod, captured };
}

function renderElement(element: React.ReactElement): string {
  const browser = installWindow();
  try {
    return renderToStaticMarkup(element);
  } finally {
    browser.restore();
  }
}

function renderCard(
  options: LoaderOptions,
  initialData?: MediaSettingsResponse,
): { html: string; captured: CapturedHandlers; mod: MediaCardModule } {
  const { mod, captured } = loadMediaModule(options);
  const html = renderElement(React.createElement(mod.MediaSettingsCard, { initialData }));
  return { html, captured, mod };
}

const baseMediaModule = loadMediaModule({ messages: zh }).mod;

function makeResponse(overrides?: {
  settings?: Partial<MediaSettings & { sttApiKeySet: boolean }>;
  effective?: Partial<MediaRuntimeFlags>;
}): MediaSettingsResponse {
  return {
    settings: {
      ...baseMediaModule.DEFAULT_MEDIA_SETTINGS,
      sttApiKeySet: false,
      ...(overrides?.settings ?? {}),
    },
    effective: {
      ffmpegAvailable: true,
      ffprobeAvailable: true,
      sharpAvailable: true,
      sttConfigured: false,
      ...(overrides?.effective ?? {}),
    },
  };
}

function createMockForm(initial: MediaDraft, options?: { dirty?: boolean; baseline?: MediaDraft }): MockFormState {
  const baseline = options?.baseline ?? { ...initial };
  const state: MockFormState = {
    resetCalls: 0,
    setCalls: [],
    setErrorsCalls: [],
    form: {
      draft: { ...initial },
      dirty: options?.dirty ?? true,
      errors: {},
      set(key, value) {
        state.setCalls.push([key, value]);
        state.form.draft = { ...state.form.draft, [key]: value };
      },
      reset() {
        state.resetCalls += 1;
        state.form.draft = { ...baseline };
        state.form.errors = {};
      },
      setErrors(next) {
        state.setErrorsCalls.push(next);
        state.form.errors = next;
      },
      setError(key, message) {
        state.form.errors = { ...state.form.errors, [key]: message };
      },
    },
  };
  return state;
}

function inputTag(html: string, id: string): string {
  const tag = (html.match(/<input\b[^>]*>/g) ?? []).find((item) => item.includes(`id="${id}"`));
  assert.ok(tag, `missing input ${id}`);
  return tag ?? '';
}

function buttonTag(html: string, testId: string): string {
  const tag = (html.match(/<button\b[^>]*>/g) ?? []).find((item) => item.includes(`data-testid="${testId}"`));
  assert.ok(tag, `missing button ${testId}`);
  return tag ?? '';
}

function badgeMatch(html: string, id: string): { tag: string; text: string } {
  const re = new RegExp(`<span\\b([^>]*data-testid="media-cap-${id}"[^>]*)>([^<]*)</span>`);
  const match = html.match(re);
  assert.ok(match, `missing capability badge media-cap-${id}`);
  return { tag: match?.[1] ?? '', text: match?.[2] ?? '' };
}

function assertBadge(html: string, id: string, ready: boolean, expectedText: string): void {
  const badge = badgeMatch(html, id);
  assert.match(badge.tag, new RegExp(`data-ready="${String(ready)}"`));
  const expectedClass = ready ? 'status-pill--ok' : 'status-pill--unchecked';
  const forbiddenClass = ready ? 'status-pill--unchecked' : 'status-pill--ok';
  assert.match(badge.tag, new RegExp(expectedClass));
  assert.doesNotMatch(badge.tag, new RegExp(forbiddenClass));
  assert.equal(badge.text, expectedText);
}

function assertFieldRowText(html: string, id: string, expectedLabel: string, expectedUnit?: string): void {
  assert.match(html, new RegExp(`id="row-${id}"`));
  assert.match(html, new RegExp(`for="${id}"[^>]*>${expectedLabel}</label>`));
  if (expectedUnit) {
    assert.match(html, new RegExp(`<span class="muted small">${expectedUnit}</span>`));
  }
}

function loadModelsEntries() {
  const stubs: Record<string, unknown> = {
    '../../../ModelProvidersCard': { ModelProvidersCard: function ModelProvidersCard() { return null; } },
    '../../../JevSettingsCard': { JevSettingsCard: function JevSettingsCard() { return null; } },
    '../../../MediaSettingsCard': { MediaSettingsCard: function MediaSettingsCard() { return null; } },
    '../../../RealtimeVoiceSettingsCard': { RealtimeVoiceSettingsCard: function RealtimeVoiceSettingsCard() { return null; } },
  };
  const cache = new Map<string, Record<string, unknown>>();
  const reqFor = () => (id: string) => {
    if (id in stubs) return stubs[id];
    return localRequire(id);
  };
  const mod = transpileAndExecute(modelsFile, cache, reqFor);
  const entries = mod.modelsEntries as Array<{
    id: string;
    category: string;
    tier: 'standard' | 'lab';
    titleKey: string;
    keywordsKey?: string;
    render: (ctx: Record<string, unknown>) => React.ReactElement;
  }>;
  return { entries, MediaSettingsCard: (stubs['../../../MediaSettingsCard'] as { MediaSettingsCard: unknown }).MediaSettingsCard };
}

test('models 设置分类在模型供应商与实时语音之间注册媒体设置卡片并支持中英文检索 [AC:multimodal-chat-flow#AC-8]', () => {
  const source = readFileSync(modelsFile, 'utf8');
  assert.match(source, /id:\s*'mediaSettings'/);
  assert.match(source, /category:\s*'models'/);
  assert.match(source, /tier:\s*'standard'/);
  assert.match(source, /titleKey:\s*'media\.mediaSettings\.title'/);
  assert.match(source, /<MediaSettingsCard\s*\/>/);

  const { entries, MediaSettingsCard } = loadModelsEntries();
  const ids = entries.map((entry) => entry.id);
  const providerIdx = ids.indexOf('modelProviders');
  const mediaIdx = ids.indexOf('mediaSettings');
  const realtimeIdx = ids.indexOf('realtimeVoice');
  assert.equal(mediaIdx, providerIdx + 1);
  assert.equal(realtimeIdx, mediaIdx + 1);

  const mediaEntry = entries[mediaIdx];
  assert.equal(mediaEntry.category, 'models');
  assert.equal(mediaEntry.tier, 'standard');
  assert.equal(mediaEntry.titleKey, 'media.mediaSettings.title');
  assert.equal(mediaEntry.keywordsKey, 'media.mediaSettings.subtitle');
  assert.equal(mediaEntry.render({}).type, MediaSettingsCard);

  const zhHaystack = `${translate(zh, mediaEntry.titleKey)} ${translate(zh, mediaEntry.keywordsKey ?? mediaEntry.titleKey)}`;
  const enHaystack = `${translate(en, mediaEntry.titleKey)} ${translate(en, mediaEntry.keywordsKey ?? mediaEntry.titleKey)}`;
  assert.equal(matchesQuery(zhHaystack, '媒体'), true);
  assert.equal(matchesQuery(zhHaystack, '缓存'), true);
  assert.equal(matchesQuery(zhHaystack, '语音转写'), true);
  assert.equal(matchesQuery(zhHaystack, '媒体 缓存'), true);
  assert.equal(matchesQuery(enHaystack, 'media'), true);
  assert.equal(matchesQuery(enHaystack, 'cache'), true);
  assert.equal(matchesQuery(enHaystack, 'speech-to-text'), true);
  assert.equal(matchesQuery(enHaystack, 'media cache'), true);

  const zhSearchable = entries.map((e) => ({
    id: e.id,
    tier: e.tier,
    title: translate(zh, e.titleKey),
    haystack: translate(zh, e.titleKey),
  }));
  const enSearchable = entries.map((e) => ({
    id: e.id,
    tier: e.tier,
    title: translate(en, e.titleKey),
    haystack: translate(en, e.titleKey),
  }));
  assert.equal(filterSettingsEntries(zhSearchable, '媒体', false, 'standard').some((e) => e.id === 'mediaSettings'), true);
  assert.equal(filterSettingsEntries(zhSearchable, '缓存', false, 'lab').some((e) => e.id === 'mediaSettings'), true);
  assert.equal(filterSettingsEntries(enSearchable, 'media', false, 'standard').some((e) => e.id === 'mediaSettings'), true);
  assert.equal(filterSettingsEntries(enSearchable, 'cache', false, 'lab').some((e) => e.id === 'mediaSettings'), true);
});

test('如实渲染 ffmpeg/ffprobe/sharp/stt 工具就绪徽章且英文界面零中文泄漏 [AC:multimodal-chat-flow#AC-8]', () => {
  const mixedA: MediaRuntimeFlags = {
    ffmpegAvailable: true,
    ffprobeAvailable: false,
    sharpAvailable: true,
    sttConfigured: false,
  };
  const mixedB: MediaRuntimeFlags = {
    ffmpegAvailable: false,
    ffprobeAvailable: true,
    sharpAvailable: false,
    sttConfigured: true,
  };

  const zhA = renderCard({ messages: zh }, makeResponse({ effective: mixedA })).html;
  assert.match(zhA, /id="card-media-settings"/);
  assert.match(zhA, /data-testid="media-capabilities"/);
  assertBadge(zhA, 'ffmpeg', true, zh.media.mediaSettings.ffmpegReady);
  assertBadge(zhA, 'ffprobe', false, zh.media.mediaSettings.ffprobeMissing);
  assertBadge(zhA, 'sharp', true, zh.media.mediaSettings.sharpReady);
  assertBadge(zhA, 'stt', false, zh.media.mediaSettings.sttMissing);

  const enA = renderCard({ messages: en }, makeResponse({ effective: mixedA })).html;
  assertBadge(enA, 'ffmpeg', true, en.media.mediaSettings.ffmpegReady);
  assertBadge(enA, 'ffprobe', false, en.media.mediaSettings.ffprobeMissing);
  assertBadge(enA, 'sharp', true, en.media.mediaSettings.sharpReady);
  assertBadge(enA, 'stt', false, en.media.mediaSettings.sttMissing);
  assert.doesNotMatch(enA, CJK_RE);

  const zhB = renderCard({ messages: zh }, makeResponse({ effective: mixedB })).html;
  assertBadge(zhB, 'ffmpeg', false, zh.media.mediaSettings.ffmpegMissing);
  assertBadge(zhB, 'ffprobe', true, zh.media.mediaSettings.ffprobeReady);
  assertBadge(zhB, 'sharp', false, zh.media.mediaSettings.sharpMissing);
  assertBadge(zhB, 'stt', true, zh.media.mediaSettings.sttReady);

  const enB = renderCard({ messages: en }, makeResponse({ effective: mixedB })).html;
  assertBadge(enB, 'ffmpeg', false, en.media.mediaSettings.ffmpegMissing);
  assertBadge(enB, 'ffprobe', true, en.media.mediaSettings.ffprobeReady);
  assertBadge(enB, 'sharp', false, en.media.mediaSettings.sharpMissing);
  assertBadge(enB, 'stt', true, en.media.mediaSettings.sttReady);
  assert.doesNotMatch(enB, CJK_RE);
});

test('完整渲染全部媒体与缓存配置字段、默认值、单位与密钥占位且不回显已保存密钥 [AC:multimodal-chat-flow#AC-8]', () => {
  const withSecret = makeResponse({
    settings: {
      sttBaseUrl: 'https://stt.internal.test/v1',
      sttApiKey: '***',
      sttApiKeySet: true,
      sttModel: 'whisper-1',
      sttLanguage: 'zh',
      videoExtractAudio: true,
    },
  });

  const zhHtml = renderCard({ messages: zh }, withSecret).html;
  assert.match(zhHtml, new RegExp(zh.media.mediaSettings.title));
  assert.match(zhHtml, new RegExp(zh.media.mediaSettings.subtitle));
  assert.doesNotMatch(zhHtml, /\*\*\*/);

  assertFieldRowText(zhHtml, 'field-media-sttBaseUrl', zh.media.mediaSettings.sttBaseUrl);
  assert.match(inputTag(zhHtml, 'field-media-sttBaseUrl'), /type="url"/);
  assert.match(inputTag(zhHtml, 'field-media-sttBaseUrl'), /value="https:\/\/stt\.internal\.test\/v1"/);

  assertFieldRowText(zhHtml, 'field-media-sttApiKey', zh.media.mediaSettings.sttApiKey);
  const zhSecretInput = inputTag(zhHtml, 'field-media-sttApiKey');
  assert.match(zhSecretInput, /type="password"/);
  assert.match(zhSecretInput, /value=""/);
  assert.match(zhSecretInput, new RegExp(`placeholder="${zh.settingsEntries.common.keepSecret}"`));

  assertFieldRowText(zhHtml, 'field-media-sttModel', zh.media.mediaSettings.sttModel);
  assert.match(inputTag(zhHtml, 'field-media-sttModel'), /value="whisper-1"/);

  assertFieldRowText(zhHtml, 'field-media-sttLanguage', zh.media.mediaSettings.sttLanguage);
  assert.match(inputTag(zhHtml, 'field-media-sttLanguage'), /value="zh"/);

  assertFieldRowText(zhHtml, 'field-media-audioMaxBytes', zh.media.mediaSettings.audioMaxBytes, zh.media.mediaSettings.unitMb);
  assert.match(inputTag(zhHtml, 'field-media-audioMaxBytes'), /type="number"/);
  assert.match(inputTag(zhHtml, 'field-media-audioMaxBytes'), /value="50"/);

  assertFieldRowText(zhHtml, 'field-media-videoMaxBytes', zh.media.mediaSettings.videoMaxBytes, zh.media.mediaSettings.unitMb);
  assert.match(inputTag(zhHtml, 'field-media-videoMaxBytes'), /value="200"/);

  assertFieldRowText(zhHtml, 'field-media-videoMaxKeyframes', zh.media.mediaSettings.videoMaxKeyframes);
  assert.match(inputTag(zhHtml, 'field-media-videoMaxKeyframes'), /value="8"/);

  assertFieldRowText(zhHtml, 'field-media-videoExtractAudio', zh.media.mediaSettings.videoExtractAudio);
  const zhToggle = inputTag(zhHtml, 'field-media-videoExtractAudio');
  assert.match(zhToggle, /type="checkbox"/);
  assert.match(zhToggle, /role="switch"/);
  assert.match(zhToggle, /checked/);

  assertFieldRowText(zhHtml, 'field-media-imageNormalizeMaxDim', zh.media.mediaSettings.imageNormalizeMaxDim, zh.media.mediaSettings.unitPx);
  assert.match(inputTag(zhHtml, 'field-media-imageNormalizeMaxDim'), /value="2048"/);

  assertFieldRowText(zhHtml, 'field-media-imageNormalizeMaxBytes', zh.media.mediaSettings.imageNormalizeMaxBytes, zh.media.mediaSettings.unitKb);
  assert.match(inputTag(zhHtml, 'field-media-imageNormalizeMaxBytes'), /value="1465"/);

  assertFieldRowText(zhHtml, 'field-media-contextHighWater', zh.media.mediaSettings.contextHighWater, zh.media.mediaSettings.unitMb);
  assert.match(inputTag(zhHtml, 'field-media-contextHighWater'), /value="16"/);

  assertFieldRowText(zhHtml, 'field-media-contextLowWater', zh.media.mediaSettings.contextLowWater, zh.media.mediaSettings.unitMb);
  assert.match(inputTag(zhHtml, 'field-media-contextLowWater'), /value="8"/);

  assertFieldRowText(zhHtml, 'field-media-hotAudioTurns', zh.media.mediaSettings.hotAudioTurns, zh.media.mediaSettings.unitTurns);
  assert.match(inputTag(zhHtml, 'field-media-hotAudioTurns'), /value="2"/);

  assertFieldRowText(zhHtml, 'field-media-hotVideoTurns', zh.media.mediaSettings.hotVideoTurns, zh.media.mediaSettings.unitTurns);
  assert.match(inputTag(zhHtml, 'field-media-hotVideoTurns'), /value="1"/);

  assertFieldRowText(zhHtml, 'field-media-geminiInlineThreshold', zh.media.mediaSettings.geminiInlineThreshold, zh.media.mediaSettings.unitMb);
  assert.match(inputTag(zhHtml, 'field-media-geminiInlineThreshold'), /value="12"/);

  assert.match(buttonTag(zhHtml, 'media-settings-save'), /disabled/);
  assert.match(buttonTag(zhHtml, 'media-settings-reset'), /disabled/);

  const enWithSecretHtml = renderCard({ messages: en }, withSecret).html;
  assert.match(enWithSecretHtml, new RegExp(en.media.mediaSettings.title));
  assert.match(enWithSecretHtml, new RegExp(en.media.mediaSettings.subtitle));
  assertFieldRowText(enWithSecretHtml, 'field-media-sttBaseUrl', en.media.mediaSettings.sttBaseUrl);
  assertFieldRowText(enWithSecretHtml, 'field-media-sttApiKey', en.media.mediaSettings.sttApiKey);
  assertFieldRowText(enWithSecretHtml, 'field-media-sttModel', en.media.mediaSettings.sttModel);
  assertFieldRowText(enWithSecretHtml, 'field-media-sttLanguage', en.media.mediaSettings.sttLanguage);
  assertFieldRowText(enWithSecretHtml, 'field-media-audioMaxBytes', en.media.mediaSettings.audioMaxBytes, en.media.mediaSettings.unitMb);
  assertFieldRowText(enWithSecretHtml, 'field-media-videoMaxBytes', en.media.mediaSettings.videoMaxBytes, en.media.mediaSettings.unitMb);
  assertFieldRowText(enWithSecretHtml, 'field-media-videoMaxKeyframes', en.media.mediaSettings.videoMaxKeyframes);
  assertFieldRowText(enWithSecretHtml, 'field-media-videoExtractAudio', en.media.mediaSettings.videoExtractAudio);
  assertFieldRowText(enWithSecretHtml, 'field-media-imageNormalizeMaxDim', en.media.mediaSettings.imageNormalizeMaxDim, en.media.mediaSettings.unitPx);
  assertFieldRowText(enWithSecretHtml, 'field-media-imageNormalizeMaxBytes', en.media.mediaSettings.imageNormalizeMaxBytes, en.media.mediaSettings.unitKb);
  assertFieldRowText(enWithSecretHtml, 'field-media-contextHighWater', en.media.mediaSettings.contextHighWater, en.media.mediaSettings.unitMb);
  assertFieldRowText(enWithSecretHtml, 'field-media-contextLowWater', en.media.mediaSettings.contextLowWater, en.media.mediaSettings.unitMb);
  assertFieldRowText(enWithSecretHtml, 'field-media-hotAudioTurns', en.media.mediaSettings.hotAudioTurns, en.media.mediaSettings.unitTurns);
  assertFieldRowText(enWithSecretHtml, 'field-media-hotVideoTurns', en.media.mediaSettings.hotVideoTurns, en.media.mediaSettings.unitTurns);
  assertFieldRowText(enWithSecretHtml, 'field-media-geminiInlineThreshold', en.media.mediaSettings.geminiInlineThreshold, en.media.mediaSettings.unitMb);
  assert.match(inputTag(enWithSecretHtml, 'field-media-sttApiKey'), /value=""/);
  assert.match(
    inputTag(enWithSecretHtml, 'field-media-sttApiKey'),
    new RegExp(`placeholder="${en.settingsEntries.common.keepSecret}"`),
  );
  assert.doesNotMatch(enWithSecretHtml, /\*\*\*/);
  assert.doesNotMatch(enWithSecretHtml, CJK_RE);

  const enNoSecretHtml = renderCard(
    { messages: en },
    makeResponse({ settings: { sttApiKeySet: false, videoExtractAudio: false } }),
  ).html;
  assert.doesNotMatch(inputTag(enNoSecretHtml, 'field-media-sttApiKey'), /placeholder=/);
  assert.doesNotMatch(inputTag(enNoSecretHtml, 'field-media-videoExtractAudio'), /checked/);
  assert.doesNotMatch(enNoSecretHtml, CJK_RE);
});

test('mediaSettingsToDraft 与 buildMediaSettingsPatch 准确换算字节单位、仅发送变更字段并保留已保存密钥 [AC:multimodal-chat-flow#AC-8]', () => {
  const { mediaSettingsToDraft, buildMediaSettingsPatch, DEFAULT_MEDIA_SETTINGS } = baseMediaModule;

  const defaultDraft = mediaSettingsToDraft(DEFAULT_MEDIA_SETTINGS);
  assert.deepEqual(mediaSettingsToDraft(undefined), defaultDraft);
  assert.deepEqual(mediaSettingsToDraft(null), defaultDraft);
  assert.deepEqual(defaultDraft, {
    sttBaseUrl: '',
    sttApiKey: '',
    sttModel: 'whisper-1',
    sttLanguage: '',
    audioMaxMb: '50',
    videoMaxMb: '200',
    videoMaxKeyframes: '8',
    videoExtractAudio: true,
    imageNormalizeMaxDim: '2048',
    imageNormalizeMaxKb: '1465',
    contextHighWaterMb: '16',
    contextLowWaterMb: '8',
    hotAudioTurns: '2',
    hotVideoTurns: '1',
    geminiInlineMaxMb: '12',
  });

  const customDraft = mediaSettingsToDraft({
    sttBaseUrl: 'https://stt.custom/v1',
    sttApiKey: '***',
    audioMaxBytes: Math.round(1.5 * MB),
    videoMaxBytes: 120 * MB,
    imageNormalizeMaxBytes: 512 * KB,
    contextMediaHighWaterBytes: Math.round(24.5 * MB),
    contextMediaLowWaterBytes: Math.round(10.25 * MB),
    geminiInlineMaxBytes: Math.round(2.75 * MB),
  });
  assert.equal(customDraft.sttApiKey, '');
  assert.equal(customDraft.audioMaxMb, '1.5');
  assert.equal(customDraft.videoMaxMb, '120');
  assert.equal(customDraft.imageNormalizeMaxKb, '512');
  assert.equal(customDraft.contextHighWaterMb, '24.5');
  assert.equal(customDraft.contextLowWaterMb, '10.25');
  assert.equal(customDraft.geminiInlineMaxMb, '2.75');

  assert.deepEqual(buildMediaSettingsPatch(defaultDraft, defaultDraft), {});

  const blankSecretPatch = buildMediaSettingsPatch(
    { ...defaultDraft, sttApiKey: '   ', sttModel: '  whisper-1  ' },
    defaultDraft,
  );
  assert.deepEqual(blankSecretPatch, {});
  assert.equal('sttApiKey' in blankSecretPatch, false);

  const singleFieldPatch = buildMediaSettingsPatch(
    { ...defaultDraft, videoMaxKeyframes: '12' },
    defaultDraft,
  );
  assert.deepEqual(singleFieldPatch, { videoMaxKeyframes: 12 });

  const fullPatch = buildMediaSettingsPatch(
    {
      sttBaseUrl: '  https://stt.example/v1  ',
      sttApiKey: '  sk-fresh-secret  ',
      sttModel: '  gpt-4o-mini-transcribe  ',
      sttLanguage: '  ja  ',
      audioMaxMb: '12.5',
      videoMaxMb: '150',
      videoMaxKeyframes: '12',
      videoExtractAudio: false,
      imageNormalizeMaxDim: '1600',
      imageNormalizeMaxKb: '1024',
      contextHighWaterMb: '24.5',
      contextLowWaterMb: '10.25',
      hotAudioTurns: '4',
      hotVideoTurns: '3',
      geminiInlineMaxMb: '4.5',
    },
    defaultDraft,
  );
  assert.deepEqual(fullPatch, {
    sttBaseUrl: 'https://stt.example/v1',
    sttApiKey: 'sk-fresh-secret',
    sttModel: 'gpt-4o-mini-transcribe',
    sttLanguage: 'ja',
    audioMaxBytes: Math.round(12.5 * MB),
    videoMaxBytes: 150 * MB,
    videoMaxKeyframes: 12,
    videoExtractAudio: false,
    imageNormalizeMaxDim: 1600,
    imageNormalizeMaxBytes: 1024 * KB,
    contextMediaHighWaterBytes: Math.round(24.5 * MB),
    contextMediaLowWaterBytes: Math.round(10.25 * MB),
    hotAudioTurns: 4,
    hotVideoTurns: 3,
    geminiInlineMaxBytes: Math.round(4.5 * MB),
  });
});

test('validateMediaDraft 校验数值范围、整数约束及上下文高低水位滞回不变量 [AC:multimodal-chat-flow#AC-8]', () => {
  const { mediaSettingsToDraft, validateMediaDraft, DEFAULT_MEDIA_SETTINGS } = baseMediaModule;
  const tZh = makeTranslator(zh);
  const tEn = makeTranslator(en);
  const base = mediaSettingsToDraft(DEFAULT_MEDIA_SETTINGS);

  assert.deepEqual(validateMediaDraft(base, tZh), {});
  assert.deepEqual(
    validateMediaDraft(
      {
        ...base,
        audioMaxMb: '1.5',
        videoMaxMb: '12.5',
        contextHighWaterMb: '16.5',
        contextLowWaterMb: '8.5',
        geminiInlineMaxMb: '2.5',
      },
      tEn,
    ),
    {},
  );

  const outOfRange = validateMediaDraft(
    {
      ...base,
      audioMaxMb: '0.1',
      videoMaxMb: '3000',
      videoMaxKeyframes: '0',
      imageNormalizeMaxDim: '100',
      imageNormalizeMaxKb: '20000',
      hotAudioTurns: '21',
      hotVideoTurns: '0',
      geminiInlineMaxMb: '25',
    },
    tZh,
  );
  assert.equal(outOfRange.audioMaxMb, tZh('settingsEntries.common.invalidRange', { min: 0.25, max: 512 }));
  assert.equal(outOfRange.videoMaxMb, tZh('settingsEntries.common.invalidRange', { min: 1, max: 2048 }));
  assert.equal(outOfRange.videoMaxKeyframes, tZh('settingsEntries.common.invalidRange', { min: 1, max: 32 }));
  assert.equal(outOfRange.imageNormalizeMaxDim, tZh('settingsEntries.common.invalidRange', { min: 256, max: 6000 }));
  assert.equal(outOfRange.imageNormalizeMaxKb, tZh('settingsEntries.common.invalidRange', { min: 128, max: 12288 }));
  assert.equal(outOfRange.hotAudioTurns, tZh('settingsEntries.common.invalidRange', { min: 1, max: 20 }));
  assert.equal(outOfRange.hotVideoTurns, tZh('settingsEntries.common.invalidRange', { min: 1, max: 10 }));
  assert.equal(outOfRange.geminiInlineMaxMb, tZh('settingsEntries.common.invalidRange', { min: 0.5, max: 20 }));

  const nonIntErrors = validateMediaDraft(
    {
      ...base,
      videoMaxKeyframes: '2.5',
      imageNormalizeMaxDim: '1024.5',
      imageNormalizeMaxKb: '512.5',
      hotAudioTurns: '1.5',
      hotVideoTurns: 'abc',
    },
    tEn,
  );
  assert.equal(nonIntErrors.videoMaxKeyframes, tEn('settingsEntries.common.invalidRange', { min: 1, max: 32 }));
  assert.equal(nonIntErrors.imageNormalizeMaxDim, tEn('settingsEntries.common.invalidRange', { min: 256, max: 6000 }));
  assert.equal(nonIntErrors.imageNormalizeMaxKb, tEn('settingsEntries.common.invalidRange', { min: 128, max: 12288 }));
  assert.equal(nonIntErrors.hotAudioTurns, tEn('settingsEntries.common.invalidRange', { min: 1, max: 20 }));
  assert.equal(nonIntErrors.hotVideoTurns, tEn('settingsEntries.common.invalidRange', { min: 1, max: 10 }));

  const equalWater = validateMediaDraft(
    { ...base, contextHighWaterMb: '16', contextLowWaterMb: '16' },
    tZh,
  );
  assert.deepEqual(equalWater, {
    contextLowWaterMb: tZh('settingsEntries.common.invalidRange', { min: 1, max: 15.5 }),
  });

  const tooCloseWater = validateMediaDraft(
    { ...base, contextHighWaterMb: '2.5', contextLowWaterMb: '2.2' },
    tEn,
  );
  assert.deepEqual(tooCloseWater, {
    contextLowWaterMb: tEn('settingsEntries.common.invalidRange', { min: 1, max: 2 }),
  });

  const invertedWater = validateMediaDraft(
    { ...base, contextHighWaterMb: '10', contextLowWaterMb: '12' },
    tEn,
  );
  assert.deepEqual(invertedWater, {
    contextLowWaterMb: tEn('settingsEntries.common.invalidRange', { min: 1, max: 9.5 }),
  });
});

test('saveMediaSettingsDraft 与保存按钮交互正确调用 PATCH、更新状态、清空密钥输入并处理校验与错误 [AC:multimodal-chat-flow#AC-8]', async () => {
  const { mediaSettingsToDraft, saveMediaSettingsDraft, DEFAULT_MEDIA_SETTINGS } = baseMediaModule;
  const tZh = makeTranslator(zh);
  const baseline = mediaSettingsToDraft(DEFAULT_MEDIA_SETTINGS);

  const okForm = createMockForm(
    { ...baseline, audioMaxMb: '64', videoExtractAudio: false, sttApiKey: '  sk-saved-1  ' },
    { baseline },
  );
  const receivedPatches: MediaSettingsPatch[] = [];
  const savedResponses: MediaSettingsResponse[] = [];
  const busyTrace: boolean[] = [];
  const statusTrace: SettingsStatus[] = [];

  const serverReply = makeResponse({
    settings: {
      audioMaxBytes: 64 * MB,
      videoExtractAudio: false,
      sttApiKey: '***',
      sttApiKeySet: true,
    },
    effective: {
      ffmpegAvailable: true,
      ffprobeAvailable: true,
      sharpAvailable: true,
      sttConfigured: true,
    },
  });

  const ok = await saveMediaSettingsDraft({
    form: okForm.form,
    baseline,
    t: tZh,
    patchSettings: async (patch) => {
      receivedPatches.push(patch);
      return serverReply;
    },
    onSaved: (res) => savedResponses.push(res),
    setBusy: (busy) => busyTrace.push(busy),
    setStatus: (status) => statusTrace.push(status),
  });
  assert.equal(ok, true);
  assert.deepEqual(receivedPatches, [{
    sttApiKey: 'sk-saved-1',
    audioMaxBytes: 64 * MB,
    videoExtractAudio: false,
  }]);
  assert.equal(okForm.form.draft.sttApiKey, '');
  assert.equal(savedResponses.length, 1);
  assert.equal(savedResponses[0].effective.sttConfigured, true);
  assert.deepEqual(busyTrace, [true, false]);
  assert.deepEqual(statusTrace, [null, { kind: 'ok', text: zh.media.mediaSettings.saved }]);

  const invalidForm = createMockForm(
    { ...baseline, videoMaxKeyframes: '99', contextHighWaterMb: '16', contextLowWaterMb: '20' },
    { baseline },
  );
  let invalidPatched = false;
  const invalidOk = await saveMediaSettingsDraft({
    form: invalidForm.form,
    baseline,
    t: tZh,
    patchSettings: async () => {
      invalidPatched = true;
      return serverReply;
    },
    onSaved: () => {},
    setBusy: () => {},
    setStatus: () => {},
  });
  assert.equal(invalidOk, false);
  assert.equal(invalidPatched, false);
  assert.ok(invalidForm.form.errors.videoMaxKeyframes);
  assert.ok(invalidForm.form.errors.contextLowWaterMb);

  const noopForm = createMockForm({ ...baseline, sttApiKey: '   ' }, { baseline });
  let noopPatched = false;
  const noopOk = await saveMediaSettingsDraft({
    form: noopForm.form,
    baseline,
    t: tZh,
    patchSettings: async () => {
      noopPatched = true;
      return serverReply;
    },
    onSaved: () => {},
    setBusy: () => {},
    setStatus: () => {},
  });
  assert.equal(noopOk, false);
  assert.equal(noopPatched, false);
  assert.equal(noopForm.resetCalls, 1);

  const errForm = createMockForm({ ...baseline, hotVideoTurns: '3' }, { baseline });
  const errStatuses: SettingsStatus[] = [];
  const errBusy: boolean[] = [];
  let errSaved = false;
  const errOk = await saveMediaSettingsDraft({
    form: errForm.form,
    baseline,
    t: tZh,
    patchSettings: async () => {
      throw new Error('media settings write failed');
    },
    onSaved: () => { errSaved = true; },
    setBusy: (busy) => errBusy.push(busy),
    setStatus: (status) => errStatuses.push(status),
  });
  assert.equal(errOk, false);
  assert.equal(errSaved, false);
  assert.deepEqual(errBusy, [true, false]);
  assert.deepEqual(errStatuses, [null, { kind: 'err', text: 'media settings write failed' }]);

  const cardForm = createMockForm(
    { ...baseline, audioMaxMb: '32', sttApiKey: 'sk-click-save' },
    { baseline, dirty: true },
  );
  const rendered = renderCard(
    {
      messages: zh,
      draftForm: cardForm.form,
      patchMediaSettings: async (patch) => makeResponse({
        settings: { ...patch, sttApiKey: '***', sttApiKeySet: true },
        effective: { sttConfigured: true },
      }),
    },
    makeResponse(),
  );
  assert.doesNotMatch(buttonTag(rendered.html, 'media-settings-save'), /disabled/);
  assert.doesNotMatch(buttonTag(rendered.html, 'media-settings-reset'), /disabled/);
  assert.equal(typeof rendered.captured.save, 'function');
  const saveResult = await rendered.captured.save?.();
  assert.equal(saveResult, true);
  assert.deepEqual(rendered.captured.patches, [{ sttApiKey: 'sk-click-save', audioMaxBytes: 32 * MB }]);
  assert.equal(cardForm.form.draft.sttApiKey, '');

  rendered.captured.reset?.();
  assert.equal(cardForm.resetCalls, 1);

  const invalidCardForm = createMockForm({ ...baseline, hotVideoTurns: '0' }, { baseline, dirty: true });
  const invalidRendered = renderCard(
    { messages: en, draftForm: invalidCardForm.form },
    makeResponse(),
  );
  assert.equal(await invalidRendered.captured.save?.(), false);
  assert.deepEqual(invalidRendered.captured.patches, []);
  assert.equal(
    invalidCardForm.form.errors.hotVideoTurns,
    translate(en, 'settingsEntries.common.invalidRange', { min: 1, max: 10 }),
  );

  const failingCardForm = createMockForm({ ...baseline, hotVideoTurns: '4' }, { baseline, dirty: true });
  const failingRendered = renderCard(
    {
      messages: en,
      draftForm: failingCardForm.form,
      patchMediaSettings: async () => {
        throw new Error('503 unavailable');
      },
    },
    makeResponse(),
  );
  assert.equal(await failingRendered.captured.save?.(), false);
  assert.deepEqual(failingRendered.captured.patches, [{ hotVideoTurns: 4 }]);

  const busyHtml = renderElement(
    React.createElement(rendered.mod.MediaSettingsForm, {
      form: cardForm.form,
      effective: makeResponse().effective,
      sttApiKeySet: true,
      busy: true,
      onSave: () => {},
      onReset: () => {},
    }),
  );
  assert.match(buttonTag(busyHtml, 'media-settings-save'), /disabled/);
  assert.match(busyHtml, new RegExp(zh.media.mediaSettings.saving));

  const erroredForm = createMockForm({ ...baseline, videoMaxKeyframes: '99' }, { baseline, dirty: true });
  erroredForm.form.errors = { videoMaxKeyframes: tZh('settingsEntries.common.invalidRange', { min: 1, max: 32 }) };
  const erroredHtml = renderElement(
    React.createElement(rendered.mod.MediaSettingsForm, {
      form: erroredForm.form,
      effective: makeResponse().effective,
      sttApiKeySet: false,
      busy: false,
      onSave: () => {},
      onReset: () => {},
    }),
  );
  assert.match(inputTag(erroredHtml, 'field-media-videoMaxKeyframes'), /aria-invalid="true"/);
  assert.match(erroredHtml, /role="alert"/);
});

test('未提供初始数据时 LoadGate 展示加载中并在重试时调用 getMediaSettings [AC:multimodal-chat-flow#AC-8]', async () => {
  const zhLoading = renderCard({
    messages: zh,
    getMediaSettings: async () => makeResponse(),
  });
  assert.match(zhLoading.html, /id="card-media-settings"/);
  assert.match(zhLoading.html, new RegExp(zh.settingsEntries.common.loading));
  assert.doesNotMatch(zhLoading.html, /field-media-sttBaseUrl/);
  assert.doesNotMatch(zhLoading.html, /media-capabilities/);
  assert.equal(typeof zhLoading.captured.retry, 'function');

  zhLoading.captured.retry?.();
  await Promise.resolve();
  assert.equal(zhLoading.captured.getCalls, 1);

  const enLoading = renderCard({
    messages: en,
    getMediaSettings: async () => makeResponse(),
  });
  assert.match(enLoading.html, new RegExp(en.settingsEntries.common.loading));
  assert.doesNotMatch(enLoading.html, /field-media-sttBaseUrl/);
  assert.doesNotMatch(enLoading.html, CJK_RE);
});
