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
import type { EakbConnectionInfo, EakbMeta, EakbSettings } from '../lib/stage-a-bridge-types.ts';

const localRequire = createRequire(import.meta.url);
const webRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const cardFile = path.join(webRoot, 'components/EakbSettingsCard.tsx');
const SAMPLE_SECRET = 'eakb-secret-must-never-show';
const CJK_RE = /[\u4e00-\u9fff]/;
const FIELD_IDS = [
  'field-eakb-enabled',
  'field-eakb-baseUrl',
  'field-eakb-defaultCorpusId',
  'field-eakb-defaultAuthorityTier',
  'field-eakb-timeoutMs',
  'field-eakb-autoDistillOnResolve'
] as const;

const savedSettings: EakbSettings & { apiKey?: string } = {
  enabled: true,
  baseUrl: 'http://127.0.0.1:8080',
  defaultCorpusId: 'corp-main',
  defaultAuthorityTier: 'l1_verified_agent',
  timeoutMs: 3000,
  autoDistillOnResolve: true,
  apiKey: SAMPLE_SECRET
};

const savedDraft = {
  enabled: true,
  baseUrl: 'http://127.0.0.1:8080',
  defaultCorpusId: 'corp-main',
  defaultAuthorityTier: 'l1_verified_agent' as const,
  timeoutMs: '3000',
  autoDistillOnResolve: true
};

interface SaveCall {
  path: string;
  patch: Record<string, unknown>;
}

interface ApiCall {
  path: string;
  method: string;
}

interface DraftState {
  draft: typeof savedDraft;
  errors: Partial<Record<keyof typeof savedDraft, string>>;
}

interface Harness {
  html: string;
  saves: SaveCall[];
  apiCalls: ApiCall[];
  draftState: DraftState;
  changes: Record<string, (value: string | boolean) => void>;
  save?: () => void;
  probe?: () => void;
  module: Record<string, unknown>;
}

function resolveModule(fromFile: string, id: string): string | null {
  if (!id.startsWith('.') && !id.startsWith('@/')) return null;
  const base = id.startsWith('@/') ? path.join(webRoot, id.slice(2)) : path.resolve(path.dirname(fromFile), id);
  const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.css`, path.join(base, 'index.ts'), path.join(base, 'index.tsx')];
  return candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile()) ?? null;
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/gm, '$1');
}

function fieldMarkup(html: string, id: string): string {
  const pattern = new RegExp(`<(input|select|textarea)\\b[^>]*\\bid="${id}"[^>]*>`);
  const match = html.match(pattern);
  assert.ok(match, `missing field ${id}`);
  return match?.[0] ?? '';
}

function connectionMeta(host: string | null, configured = true): EakbMeta {
  const connection: EakbConnectionInfo = { configured, endpointHost: host };
  return { connection };
}

function loadCard(options: {
  messages: Messages;
  settings?: (EakbSettings & { apiKey?: string }) | null;
  effective?: EakbMeta | null;
  draft?: typeof savedDraft;
  errors?: DraftState['errors'];
  dirty?: boolean;
}): Harness {
  const saves: SaveCall[] = [];
  const apiCalls: ApiCall[] = [];
  const draftState: DraftState = {
    draft: { ...(options.draft ?? savedDraft) },
    errors: { ...(options.errors ?? {}) }
  };
  const captured: Harness = {
    html: '',
    saves,
    apiCalls,
    draftState,
    changes: {},
    module: {}
  };
  const probeLabel = translate(options.messages, 'settingsEntries.eakb.health.check');
  const saveLabel = translate(options.messages, 'settingsEntries.common.save');
  const jsxRuntime = localRequire('react/jsx-runtime') as {
    jsx: (type: unknown, props: Record<string, unknown> | null, key?: unknown) => unknown;
    jsxs: (type: unknown, props: Record<string, unknown> | null, key?: unknown) => unknown;
  };
  const watch = (orig: typeof jsxRuntime.jsx) => (type: unknown, props: Record<string, unknown> | null, key?: unknown) => {
    if (
      typeof props?.id === 'string' &&
      props.id.startsWith('field-eakb-') &&
      typeof props.onChange === 'function' &&
      typeof props.label === 'string'
    ) {
      captured.changes[props.id] = props.onChange as (value: string | boolean) => void;
    }
    if (typeof props?.onSave === 'function' && typeof props.onReset === 'function') {
      captured.save = props.onSave as () => void;
    }
    const childText = typeof props?.children === 'string' ? props.children : '';
    if (typeof props?.onClick === 'function' && childText === probeLabel) {
      captured.probe = props.onClick as () => void;
    }
    if (typeof props?.onClick === 'function' && childText === saveLabel && !captured.save) {
      captured.save = props.onClick as () => void;
    }
    return orig(type, props, key);
  };
  const wrappedJsx = { ...jsxRuntime, jsx: watch(jsxRuntime.jsx), jsxs: watch(jsxRuntime.jsxs) };
  const cache = new Map<string, Record<string, unknown>>();
  const settings = options.settings === undefined ? savedSettings : options.settings;
  const effective = options.effective === undefined ? connectionMeta('127.0.0.1:8080') : options.effective;

  const reqFrom = (fromFile: string) => (id: string) => {
    if (id === 'react' || id === 'react-dom' || id === 'react-dom/server') return localRequire(id);
    if (id === 'react/jsx-runtime' || id === 'react/jsx-dev-runtime') return wrappedJsx;
    if (id.endsWith('.css')) return {};
    if (id === '@/lib/i18n') {
      return {
        useI18n: () => ({
          t: (key: string, vars?: Record<string, string | number>) => translate(options.messages, key, vars)
        })
      };
    }
    if (id === '@/lib/api') {
      return {
        api: async (apiPath: string, init?: RequestInit) => {
          apiCalls.push({ path: apiPath, method: (init?.method ?? 'GET').toUpperCase() });
          if (apiPath.includes('/api/eakb/health')) {
            return {
              configured: true,
              enabled: true,
              reachable: true,
              endpointHost: '127.0.0.1:8080',
              status: 'ok',
              latencyMs: 12
            };
          }
          return { settings, effective };
        }
      };
    }
    if (id.includes('settings-store')) {
      return {
        useSettingsResource: (resourcePath: string) => ({
          settings,
          effective,
          loadError: null,
          busy: false,
          status: null,
          reload: async () => undefined,
          save: async (patch: Record<string, unknown>) => {
            saves.push({ path: resourcePath, patch });
            return true;
          },
          setStatus() {},
          run: async <T>(action: () => Promise<T>) => action()
        })
      };
    }
    if (options.draft && id.includes('useDraftForm')) {
      return {
        useDraftForm: () => ({
          draft: draftState.draft,
          set(key: keyof typeof savedDraft, value: string | boolean) {
            draftState.draft = { ...draftState.draft, [key]: value };
          },
          reset() {
            draftState.draft = { ...savedDraft };
            draftState.errors = {};
          },
          dirty: options.dirty ?? true,
          errors: draftState.errors,
          setErrors(next: DraftState['errors']) {
            draftState.errors = { ...next };
          },
          setError(key: keyof typeof savedDraft, message: string | undefined) {
            draftState.errors = { ...draftState.errors, [key]: message };
          }
        })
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
        esModuleInterop: true
      },
      fileName: file
    }).outputText;
    const mod = { exports: {} as Record<string, unknown> };
    cache.set(file, mod.exports);
    const runner = new Function('require', 'module', 'exports', compiled) as (
      require: (id: string) => unknown,
      module: { exports: Record<string, unknown> },
      exports: Record<string, unknown>
    ) => void;
    runner(reqFrom(file), mod, mod.exports);
    return mod.exports;
  }

  captured.module = loadFile(cardFile);
  const card = captured.module.EakbSettingsCard as () => React.ReactElement;
  captured.html = renderToStaticMarkup(React.createElement(card));
  return captured;
}

function renderForm(messages: Messages, errors: DraftState['errors']): string | null {
  const card = loadCard({ messages, draft: savedDraft, errors, dirty: true });
  const Form = card.module.EakbSettingsForm;
  if (typeof Form !== 'function') return null;
  const props = {
    draft: savedDraft,
    errors,
    savedDraft,
    connection: connectionMeta('127.0.0.1:8080').connection ?? null,
    health: null,
    busy: false,
    status: null,
    t: (key: string, vars?: Record<string, string | number>) => translate(messages, key, vars),
    onDraftChange() {},
    onSave() {},
    onReset() {},
    onProbe() {}
  };
  return renderToStaticMarkup(React.createElement(Form as (props: typeof props) => React.ReactElement, props));
}

test('中文企业知识库卡片展示标题、六个字段、保存探测和连接行且不回显密钥 [AC:stage-a-web-console-ui#AC-1]', () => {
  const card = loadCard({ messages: zh });
  assert.match(card.html, /id="card-eakb"/);
  assert.match(card.html, /企业知识库（EAKB）/);
  for (const id of FIELD_IDS) fieldMarkup(card.html, id);
  assert.match(card.html, new RegExp(zh.settingsEntries.eakb.fields.autoDistillOnResolve.label));
  assert.match(card.html, /保存/);
  assert.match(card.html, new RegExp(zh.settingsEntries.eakb.health.check));
  assert.match(card.html, /data-testid="eakb-connection"/);
  assert.doesNotMatch(card.html, /type="password"/);
  assert.doesNotMatch(card.html, /field-eakb-apiKey/);
  assert.doesNotMatch(card.html, new RegExp(SAMPLE_SECRET));
});

test('英文企业知识库卡片展示英文标题和探测按钮且不含中文标题 [AC:stage-a-web-console-ui#AC-5]', () => {
  const card = loadCard({ messages: en });
  assert.match(card.html, /Enterprise KB \(EAKB\)/);
  assert.match(card.html, new RegExp(en.settingsEntries.eakb.health.check));
  assert.match(card.html, new RegExp(en.settingsEntries.eakb.fields.autoDistillOnResolve.label));
  assert.doesNotMatch(card.html, /企业知识库（EAKB）/);
  assert.doesNotMatch(card.html, CJK_RE);
});

test('表单在非法服务地址时展示校验文案 [AC:stage-a-web-console-ui#AC-1]', () => {
  const message = zh.settingsEntries.eakb.validation.invalidBaseUrl;
  const formHtml = renderForm(zh, { baseUrl: message });
  if (formHtml !== null) {
    assert.match(formHtml, new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    return;
  }
  const card = loadCard({ messages: zh, draft: savedDraft, errors: { baseUrl: message }, dirty: true });
  assert.match(card.html, new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('关闭自动蒸馏开关后保存 PATCH autoDistillOnResolve false [AC:stage-a-p0-flywheel#AC-3] [AC:stage-a-p0-flywheel#AC-5]', async () => {
  const card = loadCard({
    messages: zh,
    draft: { ...savedDraft, autoDistillOnResolve: false },
    dirty: true
  });
  assert.equal(typeof card.save, 'function');
  card.save?.();
  await Promise.resolve();
  assert.equal(card.saves.length, 1);
  assert.equal(card.saves[0]?.path, '/api/eakb/settings');
  assert.equal(card.saves[0]?.patch.autoDistillOnResolve, false);
  assert.match(card.html, /id="field-eakb-autoDistillOnResolve"/);
});

test('合法草稿保存走 /api/eakb/settings，非法地址在 PATCH 前拦截 [AC:stage-a-web-console-ui#AC-1]', async () => {
  const validDraft = { ...savedDraft, baseUrl: 'http://kb.example.test:8443' };
  const valid = loadCard({ messages: zh, draft: validDraft, dirty: true });
  valid.changes['field-eakb-baseUrl']?.('http://kb.example.test:8443');
  assert.equal(typeof valid.save, 'function');
  valid.save?.();
  await Promise.resolve();
  const source = readFileSync(cardFile, 'utf8');
  assert.equal(valid.saves.length, 1);
  assert.equal(valid.saves[0]?.path, '/api/eakb/settings');
  assert.equal(valid.saves[0]?.patch.baseUrl, 'http://kb.example.test:8443');
  assert.doesNotMatch(source, /type=["']password["']/);
  assert.doesNotMatch(source, /field-eakb-apiKey/);
  assert.doesNotMatch(source, /id=["'][^"']*apiKey/i);

  const invalid = loadCard({
    messages: zh,
    draft: { ...savedDraft, baseUrl: 'not-a-valid-url' },
    dirty: true
  });
  assert.equal(typeof invalid.save, 'function');
  invalid.save?.();
  await Promise.resolve();
  assert.deepEqual(invalid.saves, []);
  assert.equal(invalid.draftState.errors.baseUrl, zh.settingsEntries.eakb.validation.invalidBaseUrl);

  valid.probe?.();
  await Promise.resolve();
  assert.equal(valid.apiCalls.some((call) => call.path === '/api/eakb/health' && call.method === 'GET'), true);
});

test('卡片源码只用 i18n，不含硬编码中英文用户文案 [AC:stage-a-web-console-ui#AC-5]', () => {
  const source = readFileSync(cardFile, 'utf8');
  const stripped = stripComments(source);
  assert.match(source, /useI18n/);
  assert.doesNotMatch(stripped, CJK_RE);
  assert.doesNotMatch(stripped, /企业知识库（EAKB）/);
  assert.doesNotMatch(stripped, /Enterprise KB \(EAKB\)/);
  assert.doesNotMatch(stripped, /Probe service/);
  assert.doesNotMatch(stripped, /探测服务/);
  const card = loadCard({ messages: zh });
  assert.match(card.html, /企业知识库（EAKB）/);
});

test('已配置连接主机时连接行展示 endpointHost [AC:stage-a-web-console-ui#AC-1]', () => {
  const host = 'kb.example.test:8443';
  const card = loadCard({ messages: zh, effective: connectionMeta(host) });
  assert.match(card.html, /data-testid="eakb-connection"/);
  assert.match(card.html, new RegExp(host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('健康探测可达与不可达文案在中英词典中都存在 [AC:stage-a-web-console-ui#AC-5]', () => {
  assert.equal(typeof zh.settingsEntries.eakb.health.reachable, 'string');
  assert.equal(typeof zh.settingsEntries.eakb.health.unreachable, 'string');
  assert.equal(typeof en.settingsEntries.eakb.health.reachable, 'string');
  assert.equal(typeof en.settingsEntries.eakb.health.unreachable, 'string');
  assert.ok(zh.settingsEntries.eakb.health.reachable.length > 0);
  assert.ok(zh.settingsEntries.eakb.health.unreachable.length > 0);
  assert.ok(en.settingsEntries.eakb.health.reachable.length > 0);
  assert.ok(en.settingsEntries.eakb.health.unreachable.length > 0);
  assert.match(zh.settingsEntries.eakb.health.reachable, /\{latency\}/);
  assert.match(en.settingsEntries.eakb.health.unreachable, /\{error\}/);
});
