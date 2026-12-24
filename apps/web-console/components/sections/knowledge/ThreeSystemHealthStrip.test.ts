import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { translate } from '../../../lib/i18n/t.ts';
import type { Messages } from '../../../lib/i18n/messages/types.ts';
import { en } from '../../../lib/i18n/messages/en/index.ts';
import { zh } from '../../../lib/i18n/messages/zh/index.ts';
import type { SystemBadgeLevel, ThreeSystemHealthSummary } from '../../../lib/stage-a-bridge-types.ts';

const localRequire = createRequire(import.meta.url);
const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8');
const source = read('./ThreeSystemHealthStrip.tsx');
const compiled = ts.transpileModule(source, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    jsx: ts.JsxEmit.ReactJSX,
    esModuleInterop: true,
  },
  fileName: 'ThreeSystemHealthStrip.tsx',
}).outputText;

interface HostProps {
  children?: React.ReactNode;
  className?: string;
  disabled?: boolean;
  onClick?: () => void;
  'aria-busy'?: boolean;
  'data-level'?: string;
  'data-testid'?: string;
}

interface StripProps {
  summary: ThreeSystemHealthSummary;
  busy?: boolean;
  onRefresh: () => void;
  onOpenSettings?: () => void;
}

const hostProps = (node: React.ReactElement) => (node.props ?? {}) as HostProps;

function expand(node: React.ReactNode): React.ReactNode {
  if (!React.isValidElement(node)) return node;
  if (typeof node.type === 'function') return expand((node.type as (props: unknown) => React.ReactNode)(node.props));
  const { children } = hostProps(node);
  const kids = Array.isArray(children) ? children : [children];
  return React.cloneElement(node, undefined, ...kids.map(expand));
}

function findAll(node: React.ReactNode, match: (props: HostProps) => boolean): React.ReactElement[] {
  if (Array.isArray(node)) return node.flatMap(child => findAll(child, match));
  if (!React.isValidElement(node)) return [];
  const props = hostProps(node);
  return [...(match(props) ? [node] : []), ...findAll(props.children, match)];
}

const byId = (tree: React.ReactNode, id: string) => findAll(tree, props => props['data-testid'] === id);

function only(tree: React.ReactNode, id: string): React.ReactElement {
  const found = byId(tree, id);
  assert.equal(found.length, 1, `${id} should appear exactly once`);
  return found[0]!;
}

function view(messages: Messages, summary: ThreeSystemHealthSummary, props: Partial<StripProps> = {}) {
  const css = new Proxy({}, { get: (_target, key) => String(key) });
  const mod = { exports: {} as { ThreeSystemHealthStrip?: React.FC<StripProps> } };
  const req = (id: string) => {
    if (id === '@/lib/i18n') return { useI18n: () => ({ t: (key: string, vars?: Record<string, string | number>) => translate(messages, key, vars) }) };
    if (id === './stage-a-bridge.module.css') return { __esModule: true, default: css };
    return localRequire(id);
  };
  new Function('require', 'module', 'exports', compiled)(req, mod, mod.exports);
  const Strip = mod.exports.ThreeSystemHealthStrip;
  if (!Strip) throw new Error('ThreeSystemHealthStrip export missing');
  return expand(React.createElement(Strip, { summary, onRefresh: () => {}, ...props }));
}

const htmlOf = (tree: React.ReactNode) => renderToStaticMarkup(tree as React.ReactElement);

/** Reads one card from its own subtree, so copy that leaked into a neighbouring card cannot match. */
function card(tree: React.ReactNode, id: string) {
  const el = only(tree, `health-card-${id}`);
  const html = htmlOf(el);
  const [, dot] = html.match(/<span class="([^"]*)" aria-hidden="true">/) ?? [];
  const [, titleTip, title] = html.match(/<span class="healthTitle" title="([^"]*)">([^<]*)<\/span>/) ?? [];
  const [, detailTip, detail] = html.match(/<p class="healthMeta" title="([^"]*)">([^<]*)<\/p>/) ?? [];
  assert.deepEqual([titleTip, detailTip], [title, detail], 'tooltips repeat the visible text');
  return { level: hostProps(el)['data-level'], dot, title, detail };
}

const cards = (tree: React.ReactNode) => ['im', 'cg', 'eakb'].map(id => card(tree, id));
const expected = (level: SystemBadgeLevel, dot: string, title: string, detail: string) => ({ level, dot: `healthDot ${dot}`, title, detail });

const online: ThreeSystemHealthSummary = {
  im: { level: 'ok', channelCount: 12, triageCount: 57 },
  contextGraph: { level: 'ok', host: 'cg.example.test', latencyMs: 41 },
  eakb: { level: 'ok', host: 'kb.example.test', latencyMs: 87 },
};

function allAt(level: SystemBadgeLevel): ThreeSystemHealthSummary {
  return {
    im: { ...online.im, level },
    contextGraph: { ...online.contextGraph, level },
    eakb: { ...online.eakb, level },
  };
}

const unconfigured: ThreeSystemHealthSummary = {
  im: { level: 'warn', channelCount: 0, triageCount: 0 },
  contextGraph: { level: 'warn', host: null, latencyMs: null },
  eakb: { level: 'warn', host: null, latencyMs: null, error: undefined },
};

const disabledEakb: ThreeSystemHealthSummary = {
  ...online,
  eakb: { level: 'warn', host: 'kb.example.test', latencyMs: 87, disabled: true },
};

const locales = [
  {
    messages: zh,
    titles: ['IM 通道', '上下文图 v0.3', '企业知识库'],
    online: ['12 个频道 · 57 条待办', '已连通 · cg.example.test（41 ms）', '已连通 · kb.example.test（87 ms）'],
    noHost: '已连通（41 ms）',
    noLatency: '已连通 · kb.example.test（- ms）',
    zeroLatency: '已连通 · cg.example.test（0 ms）',
    bare: '已连通（- ms）',
    unconfigured: ['0 个频道 · 0 条待办', '未配置地址', '未配置地址'],
    disabled: '已在设置中关闭',
    unreachable: '不可达：',
    loading: '探测中…',
    refresh: '刷新状态',
    openSettings: '配置集成',
  },
  {
    messages: en,
    titles: ['IM Fabric', 'Context Graph v0.3', 'Enterprise KB (EAKB)'],
    online: ['12 channels · 57 triage items', 'Reachable · cg.example.test (41 ms)', 'Reachable · kb.example.test (87 ms)'],
    noHost: 'Reachable (41 ms)',
    noLatency: 'Reachable · kb.example.test (- ms)',
    zeroLatency: 'Reachable · cg.example.test (0 ms)',
    bare: 'Reachable (- ms)',
    unconfigured: ['0 channels · 0 triage items', 'Endpoint not configured', 'Endpoint not configured'],
    disabled: 'Disabled in settings',
    unreachable: 'Unreachable: ',
    loading: 'Probing…',
    refresh: 'Refresh health',
    openSettings: 'Configure integrations',
  },
];

test('全部在线时三张卡片各自显示自己的名称、主机与延迟 [AC:stage-a-web-console-ui#AC-2] [AC:stage-a-web-console-ui#AC-5]', () => {
  for (const { messages, titles, ...copy } of locales) {
    assert.deepEqual(cards(view(messages, online)), titles.map((title, i) => expected('ok', 'dotOk', title, copy.online[i]!)));
    const partial = view(messages, {
      ...online,
      contextGraph: { ...online.contextGraph, host: null },
      eakb: { ...online.eakb, latencyMs: null },
    });
    assert.deepEqual([card(partial, 'cg').detail, card(partial, 'eakb').detail], [copy.noHost, copy.noLatency]);
    const edge = view(messages, {
      ...online,
      contextGraph: { ...online.contextGraph, latencyMs: 0 },
      eakb: { level: 'ok', host: null, latencyMs: null },
    });
    assert.deepEqual([card(edge, 'cg').detail, card(edge, 'eakb').detail], [copy.zeroLatency, copy.bare]);
  }
});

test('未配置时显示未配置文案与警示点，不露出空值 [AC:stage-a-web-console-ui#AC-2] [AC:stage-a-web-console-ui#AC-5]', () => {
  for (const { messages, titles, ...copy } of locales) {
    const tree = view(messages, unconfigured);
    assert.deepEqual(cards(tree), titles.map((title, i) => expected('warn', 'dotWarn', title, copy.unconfigured[i]!)));
    assert.doesNotMatch(htmlOf(tree), /undefined|null/);
  }
});

test('EAKB 在设置中关闭时显示关闭文案与警示点，不显示在线或未配置 [AC:stage-a-web-console-ui#AC-2] [AC:stage-a-web-console-ui#AC-5]', () => {
  for (const { messages, titles, disabled, ...copy } of locales) {
    const tree = view(messages, disabledEakb);
    assert.deepEqual(cards(tree), [
      expected('ok', 'dotOk', titles[0]!, copy.online[0]!),
      expected('ok', 'dotOk', titles[1]!, copy.online[1]!),
      expected('warn', 'dotWarn', titles[2]!, disabled),
    ]);
    const eakbHtml = htmlOf(only(tree, 'health-card-eakb'));
    assert.ok(eakbHtml.includes(disabled));
    assert.ok(!eakbHtml.includes(copy.unconfigured[2]!));
    assert.ok(!eakbHtml.includes('kb.example.test'));
    assert.doesNotMatch(eakbHtml, /Reachable|已连通|87|undefined|null/);
  }
});

test('离线时显示错误原因并转义，且不影响另外两张卡片 [AC:stage-a-web-console-ui#AC-2] [AC:stage-a-web-console-ui#AC-5]', () => {
  for (const { messages, titles, unreachable, ...copy } of locales) {
    const err = (index: number, detail: string) => expected('err', 'dotErr', titles[index]!, unreachable + detail);
    const ok = (index: number) => expected('ok', 'dotOk', titles[index]!, copy.online[index]!);
    const offline = (error?: string) => ({ level: 'err' as const, host: 'down.example.test', latencyMs: null, error });
    assert.deepEqual(cards(view(messages, { ...online, im: { ...online.im, level: 'err' } })), [err(0, '-'), ok(1), ok(2)]);
    for (const [error, shown] of [
      ['ECONNREFUSED', 'ECONNREFUSED'],
      ['', '-'],
      [undefined, '-'],
      ['<script>alert(1)</script>', '&lt;script&gt;alert(1)&lt;/script&gt;'],
    ] as const) {
      const cgDown = view(messages, { ...online, contextGraph: offline(error) });
      const eakbDown = view(messages, { ...online, eakb: offline(error) });
      assert.deepEqual(cards(cgDown), [ok(0), err(1, shown), ok(2)]);
      assert.deepEqual(cards(eakbDown), [ok(0), ok(1), err(2, shown)]);
      assert.doesNotMatch(htmlOf(cgDown) + htmlOf(eakbDown), /<script|undefined|null/);
    }
  }
});

test('探测中三张卡片都显示加载文案，不显示计数与主机 [AC:stage-a-web-console-ui#AC-2] [AC:stage-a-web-console-ui#AC-5]', () => {
  for (const { messages, titles, loading } of locales) {
    const tree = view(messages, allAt('loading'));
    assert.deepEqual(cards(tree), titles.map(title => expected('loading', 'dotLoading', title, loading)));
    assert.doesNotMatch(htmlOf(tree), /12|57|41|87|example\.test/);
  }
});

test('刷新与配置按钮各触发一次回调，忙碌时禁用刷新 [AC:stage-a-web-console-ui#AC-2]', () => {
  for (const { messages, refresh, openSettings } of locales) {
    const calls: string[] = [];
    const props = { onRefresh: () => { calls.push('refresh'); }, onOpenSettings: () => { calls.push('settings'); } };
    const idle = view(messages, online, props);
    const refreshButton = hostProps(only(idle, 'health-refresh'));
    const settingsButton = hostProps(only(idle, 'health-open-settings'));
    assert.deepEqual([refreshButton.children, settingsButton.children], [refresh, openSettings]);
    refreshButton.onClick?.();
    assert.deepEqual(calls, ['refresh']);
    settingsButton.onClick?.();
    assert.deepEqual(calls, ['refresh', 'settings']);
    assert.equal(byId(view(messages, online), 'health-open-settings').length, 0);
    for (const [tree, busy] of [[idle, false], [view(messages, online, { ...props, busy: true }), true]] as const) {
      assert.equal(hostProps(only(tree, 'health-refresh')).disabled, busy);
      assert.deepEqual(findAll(tree, p => p['aria-busy'] !== undefined).map(el => hostProps(el)['aria-busy']), [busy]);
    }
  }
});

test('组件没有写死的中英文文案 [AC:stage-a-web-console-ui#AC-5]', () => {
  const cjk = /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/;
  const english = Object.values(en.stageABridge.health)
    .flatMap(text => text.split(/\{\w+\}/))
    .map(text => text.trim())
    .filter(text => /[A-Za-z]{3}/.test(text));
  assert.ok(english.includes('Refresh health') && english.includes('Unreachable:') && english.includes('Disabled in settings'));
  assert.doesNotMatch(source, cjk);
  for (const summary of [...(['ok', 'warn', 'err', 'loading'] as const).map(allAt), unconfigured, disabledEakb]) {
    assert.doesNotMatch(htmlOf(view(en, summary, { onOpenSettings: () => {} })), cjk);
    const zhHtml = htmlOf(view(zh, summary, { onOpenSettings: () => {} }));
    assert.match(zhHtml, cjk);
    assert.deepEqual(english.filter(text => zhHtml.includes(text)), []);
  }
});

test('样式只用控制台主色板变量，组件与同级面板的类名都存在 [AC:stage-a-web-console-ui#AC-5]', () => {
  const css = read('./stage-a-bridge.module.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const tokens = new Set(Array.from(read('../../../styles/tokens.css').matchAll(/(--ui-[\w-]+)\s*:/g), m => m[1]!));
  assert.match(css, /var\(--ui-home-/);
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b/i);
  assert.doesNotMatch(css, /gradient\(|\b(?:rgb|hsl)a?\(/i);
  assert.doesNotMatch(css, /--ui-[\w-]+\s*:/);
  const used = Array.from(css.matchAll(/var\(\s*(--ui-[\w-]+)/g), m => m[1]!);
  assert.deepEqual(used.filter(name => !tokens.has(name)), []);
  const selectors = css.replace(/\{[^{}]*\}/g, '{}');
  const classes = new Set(Array.from(selectors.matchAll(/\.([A-Za-z_][\w-]*)/g), m => m[1]!));
  const shared = `workbench healthStrip healthCard healthHeader healthTitle healthMeta healthActions dotOk dotWarn dotErr
    paneTabs paneTab paneTabActive splitLayout panelCard panelHead panelTitle panelDesc filterRow pill pillActive
    itemList itemRow itemRowActive itemTitle itemMeta badge badgeAccent badgeDanger formStack formRow inputGrow
    textarea codeText preBlock alertBox statusNote sectionGrid checkboxRow`.split(/\s+/);
  assert.deepEqual(shared.filter(name => !classes.has(name)), []);
  const referenced = Array.from(source.matchAll(/styles\.(\w+)/g), m => m[1]!);
  assert.ok(referenced.length > 0);
  assert.deepEqual(referenced.filter(name => !classes.has(name)), []);
});
