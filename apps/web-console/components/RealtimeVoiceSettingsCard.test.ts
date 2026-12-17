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
import { matchesQuery } from '../lib/settings-search.ts';
import {
  DEFAULT_REALTIME_VOICE_SETTINGS,
  type RealtimeVoiceHealthResult,
  type RealtimeVoiceSettings,
} from '../lib/realtime-voice.ts';
import type { Messages } from '../lib/i18n/messages/types.ts';
import type { SettingsStatus } from './sections/settings/categories/kit/settings-store.ts';

const localRequire = createRequire(import.meta.url);
const webRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const cardFile = path.join(webRoot, 'components/RealtimeVoiceSettingsCard.tsx');
const modelsFile = path.join(webRoot, 'components/sections/settings/categories/models.tsx');

const savedSettings: RealtimeVoiceSettings = { ...DEFAULT_REALTIME_VOICE_SETTINGS };

interface Harness {
  html: string;
  saves: Record<string, unknown>[];
  probes: Array<string | undefined>;
  statuses: SettingsStatus[];
  errors: Partial<Record<keyof RealtimeVoiceSettings, string | undefined>>;
  save?: () => Promise<void> | void;
  probe?: () => Promise<void> | void;
  retry?: () => void;
}

function installWindow() {
  const previous = globalThis.window;
  const events: Event[] = [];
  const fake = {
    dispatchEvent(event: Event) {
      events.push(event);
      return true;
    },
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
    events,
    restore() {
      globalThis.window = previous;
    },
  };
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

function resolveModule(fromFile: string, id: string): string | null {
  if (!id.startsWith('.') && !id.startsWith('@/')) return null;
  const base = id.startsWith('@/') ? path.join(webRoot, id.slice(2)) : path.resolve(path.dirname(fromFile), id);
  const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.css`, path.join(base, 'index.ts'), path.join(base, 'index.tsx')];
  return candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile()) ?? null;
}

function loadCard(options: {
  messages: Messages;
  settings: RealtimeVoiceSettings | null;
  draft?: RealtimeVoiceSettings;
  dirty?: boolean;
  loadError?: string | null;
  busy?: boolean;
  status?: SettingsStatus;
  probe?: (endpointUrl?: string) => Promise<RealtimeVoiceHealthResult>;
}): Harness {
  const saves: Record<string, unknown>[] = [];
  const probes: Array<string | undefined> = [];
  const statuses: SettingsStatus[] = [];
  const errors: Harness['errors'] = {};
  const captured: Harness = { html: '', saves, probes, statuses, errors };
  const jsxRuntime = localRequire('react/jsx-runtime') as {
    jsx: (type: unknown, props: Record<string, unknown> | null, key?: unknown) => unknown;
    jsxs: (type: unknown, props: Record<string, unknown> | null, key?: unknown) => unknown;
  };
  const watch = (orig: typeof jsxRuntime.jsx) => (type: unknown, props: Record<string, unknown> | null, key?: unknown) => {
    if (props?.['data-testid'] === 'realtime-voice-save' && typeof props.onClick === 'function') {
      captured.save = props.onClick as () => Promise<void> | void;
    }
    if (props?.['data-testid'] === 'realtime-voice-probe' && typeof props.onClick === 'function') {
      captured.probe = props.onClick as () => Promise<void> | void;
    }
    if (typeof props?.onRetry === 'function' && props.ready === false) {
      captured.retry = props.onRetry as () => void;
    }
    return orig(type, props, key);
  };
  const wrappedJsx = { ...jsxRuntime, jsx: watch(jsxRuntime.jsx), jsxs: watch(jsxRuntime.jsxs) };
  const cache = new Map<string, Record<string, unknown>>();
  const draft = options.draft ?? options.settings ?? savedSettings;

  const reqFrom = (fromFile: string) => (id: string) => {
    if (id === 'react' || id === 'react-dom' || id === 'react-dom/server') return localRequire(id);
    if (id === 'react/jsx-runtime' || id === 'react/jsx-dev-runtime') return wrappedJsx;
    if (id.endsWith('.css')) return {};
    if (id === '@/lib/i18n') {
      return {
        useI18n: () => ({
          t: (key: string, vars?: Record<string, string | number>) => translate(options.messages, key, vars),
        }),
      };
    }
    if (id === '@/lib/realtime-voice') {
      return {
        DEFAULT_REALTIME_VOICE_SETTINGS,
        probeRealtimeVoiceEndpoint: async (endpointUrl?: string) => {
          probes.push(endpointUrl);
          if (!options.probe) throw new Error('probe-not-stubbed');
          return options.probe(endpointUrl);
        },
      };
    }
    if (id.includes('settings-store')) {
      return {
        useSettingsResource: () => ({
          settings: options.settings,
          effective: null,
          loadError: options.loadError ?? null,
          busy: options.busy ?? false,
          status: options.status ?? null,
          reload: async () => {},
          save: async (patch: Record<string, unknown>) => {
            saves.push(patch);
            return true;
          },
          setStatus(status: SettingsStatus) { statuses.push(status); },
          run: async () => undefined,
        }),
      };
    }
    if (id.includes('useDraftForm')) {
      return {
        useDraftForm: () => ({
          draft,
          set() {},
          reset() {},
          dirty: options.dirty ?? false,
          errors,
          setErrors(next: Harness['errors']) { Object.assign(errors, next); },
          setError(key: keyof RealtimeVoiceSettings, message: string | undefined) { errors[key] = message; },
        }),
      };
    }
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

  const card = loadFile(cardFile).RealtimeVoiceSettingsCard as () => React.ReactElement;
  const browser = installWindow();
  try {
    captured.html = renderToStaticMarkup(React.createElement(card));
  } finally {
    browser.restore();
  }
  return captured;
}

test('设置页注册实时语音卡片，中英文文案都来自 i18n [AC:realtime-voice#AC-7]', () => {
  const models = readFileSync(modelsFile, 'utf8');
  assert.match(models, /id:\s*'realtimeVoice'/);
  assert.match(models, /category:\s*'models'/);
  assert.match(models, /tier:\s*'standard'/);
  assert.match(models, /titleKey:\s*'settingsEntries\.realtimeVoice\.title'/);
  assert.match(models, /keywordsKey:\s*'settingsEntries\.realtimeVoice\.keywords'/);
  assert.match(models, /RealtimeVoiceSettingsCard/);
  const zhHay = [zh.settingsEntries.realtimeVoice.title, zh.settingsEntries.realtimeVoice.keywords].join(' ');
  const enHay = [en.settingsEntries.realtimeVoice.title, en.settingsEntries.realtimeVoice.keywords].join(' ');
  assert.equal(matchesQuery(zhHay, '实时语音'), true);
  assert.equal(matchesQuery(enHay, 'realtime voice'), true);

  const zhCard = loadCard({ messages: zh, settings: savedSettings });
  assert.match(zhCard.html, /id="card-realtime-voice"/);
  assert.match(zhCard.html, /实时语音/);
  assert.match(zhCard.html, /全双工语音通话/);
  assert.match(zhCard.html, /启用实时语音/);
  assert.match(zhCard.html, /Realtime 端点/);
  assert.match(zhCard.html, /音色/);
  assert.match(zhCard.html, /音频格式/);
  assert.match(zhCard.html, /PCM 24 kHz/);
  assert.match(zhCard.html, /G\.711 μ-law 8 kHz/);
  assert.match(zhCard.html, /启用只读工具/);
  assert.match(zhCard.html, /保存通话转录/);
  assert.match(zhCard.html, /自定义指令/);
  assert.match(zhCard.html, /保存设置/);
  assert.match(zhCard.html, /探测服务/);
  assert.match(inputTag(zhCard.html, 'field-realtimeVoice-enabled'), /type="checkbox"/);
  assert.doesNotMatch(inputTag(zhCard.html, 'field-realtimeVoice-enabled'), /checked/);
  assert.match(inputTag(zhCard.html, 'field-realtimeVoice-enableTools'), /checked/);
  assert.match(inputTag(zhCard.html, 'field-realtimeVoice-persistTranscript'), /checked/);
  assert.match(inputTag(zhCard.html, 'field-realtimeVoice-voice'), /value="Lydia \(audio-book \/ Koto\)"/);
  assert.match(buttonTag(zhCard.html, 'realtime-voice-save'), /disabled/);
  assert.doesNotMatch(buttonTag(zhCard.html, 'realtime-voice-probe'), /disabled/);

  const enCard = loadCard({ messages: en, settings: { ...savedSettings, enabled: true, voiceLabel: 'Nova' } });
  assert.match(enCard.html, /Realtime voice/);
  assert.match(enCard.html, /Enable realtime voice/);
  assert.match(enCard.html, /Probe service/);
  assert.match(enCard.html, /Save settings/);
  assert.match(enCard.html, /Audio format/);
  assert.match(inputTag(enCard.html, 'field-realtimeVoice-enabled'), /checked/);
  assert.match(inputTag(enCard.html, 'field-realtimeVoice-voice'), /value="Nova"/);
  assert.doesNotMatch(enCard.html, /实时语音/);
  assert.doesNotMatch(enCard.html, /保存设置/);

  const failed = loadCard({ messages: zh, settings: null, loadError: 'offline' });
  assert.match(failed.html, /设置加载失败：offline/);
  assert.match(failed.html, /重试/);
  assert.doesNotMatch(failed.html, /field-realtimeVoice-endpoint/);
});

test('保存实时语音配置并通知通话入口，非法地址不会提交 [AC:realtime-voice#AC-1]', async () => {
  const draft: RealtimeVoiceSettings = {
    enabled: true,
    endpointUrl: 'ws://relay.example.test:8795/v1/realtime',
    instructions: 'Be brief',
    audioFormat: 'g711_ulaw_8khz',
    enableTools: false,
    persistTranscript: false,
    voiceLabel: 'Nova',
  };
  const card = loadCard({ messages: zh, settings: savedSettings, draft, dirty: true });
  const browser = installWindow();
  try {
    assert.equal(card.save !== undefined, true);
    await card.save?.();
    assert.deepEqual(card.saves, [{
      enabled: true,
      endpointUrl: 'ws://relay.example.test:8795/v1/realtime',
      instructions: 'Be brief',
      audioFormat: 'g711_ulaw_8khz',
      enableTools: false,
      persistTranscript: false,
      voiceLabel: 'Nova',
    }]);
    assert.equal(browser.events.length, 1);
    const event = browser.events[0] as CustomEvent<{ settings: RealtimeVoiceSettings }>;
    assert.equal(event.type, 'ppeng-realtime-voice-settings-updated');
    assert.equal(event.detail.settings.enabled, true);
    assert.equal(event.detail.settings.voiceLabel, 'Nova');
    assert.equal(event.detail.settings.audioFormat, 'g711_ulaw_8khz');
  } finally {
    browser.restore();
  }

  const invalid = loadCard({
    messages: zh,
    settings: savedSettings,
    draft: { ...draft, endpointUrl: 'http://voice.example/v1/realtime' },
    dirty: true,
  });
  await invalid.save?.();
  assert.deepEqual(invalid.saves, []);
  assert.equal(invalid.errors.endpointUrl, translate(zh, 'realtimeVoice.settings.invalidUrl'));

  const garbage = loadCard({
    messages: en,
    settings: savedSettings,
    draft: { ...draft, endpointUrl: 'not a url' },
    dirty: true,
  });
  await garbage.save?.();
  assert.deepEqual(garbage.saves, []);
  assert.equal(garbage.errors.endpointUrl, translate(en, 'realtimeVoice.settings.invalidUrl'));

  const credentialed = loadCard({
    messages: en,
    settings: savedSettings,
    draft: { ...savedSettings, enabled: true, endpointUrl: 'ws://user:pass@relay.example.test:8795/v1/realtime' },
    dirty: true,
  });
  assert.doesNotMatch(credentialed.html, /realtime-voice-health-url/);
  await credentialed.save?.();
  assert.deepEqual(credentialed.saves, []);
  assert.equal(credentialed.errors.endpointUrl, translate(en, 'realtimeVoice.settings.invalidUrl'));
});

test('健康检查地址由端点推导，探测返回会话、容量、延迟或离线错误 [AC:realtime-voice#AC-2]', async () => {
  const online: RealtimeVoiceHealthResult = {
    ok: true,
    healthUrl: 'http://relay.example.test:8795/health',
    sessions: 2,
    capacity: 8,
    latencyMs: 15,
  };
  const wsCard = loadCard({
    messages: zh,
    settings: savedSettings,
    draft: { ...savedSettings, endpointUrl: 'ws://relay.example.test:8795/v1/realtime' },
    probe: async () => online,
  });
  assert.match(wsCard.html, /健康检查地址/);
  assert.match(wsCard.html, /http:\/\/relay\.example\.test:8795\/health/);
  await wsCard.probe?.();
  assert.deepEqual(wsCard.probes, ['ws://relay.example.test:8795/v1/realtime']);
  assert.deepEqual(wsCard.statuses.at(-1), {
    kind: 'ok',
    text: translate(zh, 'realtimeVoice.settings.probeOnline', { sessions: 2, capacity: 8, latencyMs: 15 }),
  });

  const wssCard = loadCard({
    messages: en,
    settings: savedSettings,
    draft: { ...savedSettings, endpointUrl: 'wss://voice.example/v1/realtime' },
  });
  assert.match(wssCard.html, /Health check URL/);
  assert.match(wssCard.html, /https:\/\/voice\.example\/health/);
  assert.doesNotMatch(wssCard.html, /健康检查地址/);

  const offline: RealtimeVoiceHealthResult = {
    ok: false,
    healthUrl: 'https://voice.example/health',
    latencyMs: 40,
    error: 'connect refused',
  };
  const offlineCard = loadCard({
    messages: en,
    settings: savedSettings,
    draft: { ...savedSettings, endpointUrl: 'wss://voice.example/v1/realtime' },
    probe: async () => offline,
  });
  await offlineCard.probe?.();
  assert.deepEqual(offlineCard.statuses.at(-1), {
    kind: 'err',
    text: translate(en, 'realtimeVoice.settings.probeOffline', { error: 'connect refused' }),
  });

  const thrown = loadCard({
    messages: zh,
    settings: savedSettings,
    draft: { ...savedSettings, endpointUrl: 'ws://down.example/v1/realtime' },
    probe: async () => { throw new Error('unreachable'); },
  });
  await thrown.probe?.();
  assert.equal(thrown.statuses.at(-1)?.kind, 'err');
  assert.match(thrown.statuses.at(-1)?.text ?? '', /unreachable/);
  assert.match(thrown.statuses.at(-1)?.text ?? '', /服务离线/);

  const badProbe = loadCard({
    messages: zh,
    settings: savedSettings,
    draft: { ...savedSettings, endpointUrl: 'https://voice.example/v1/realtime' },
    probe: async () => online,
  });
  await badProbe.probe?.();
  assert.deepEqual(badProbe.probes, []);
  assert.equal(badProbe.errors.endpointUrl, translate(zh, 'realtimeVoice.settings.invalidUrl'));
});
