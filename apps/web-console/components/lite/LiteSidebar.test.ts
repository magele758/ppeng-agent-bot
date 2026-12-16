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
import type { BotInfo, SessionSummary } from '../../lib/types.ts';
import {
  isNewChatShortcut,
  liteBackdropClass,
  liteBannerClass,
  liteEventInsidePrefs,
  liteSidebarClass,
  liteStatusTone,
} from './lite-chrome.ts';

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

function loadComponent(fileName: string, exportName: string): LiteComponent {
  const exported = loadFile(join(here, fileName))[exportName];
  if (typeof exported !== 'function') throw new Error(`missing export ${exportName} from ${fileName}`);
  return exported as LiteComponent;
}

const LiteSidebar = loadComponent('LiteSidebar.tsx', 'LiteSidebar');
const LiteSessionRow = loadComponent('LiteSidebar.tsx', 'LiteSessionRow');
const LiteHeader = loadComponent('LiteHeader.tsx', 'LiteHeader');
const LitePrefsPopover = loadComponent('LitePrefsPopover.tsx', 'LitePrefsPopover');

function markup(Component: LiteComponent, props: Record<string, unknown>): string {
  return renderToStaticMarkup(React.createElement(Component, props));
}

function session(id: string, fields: Partial<SessionSummary> = {}): SessionSummary {
  return { id, title: id, agentId: 'general', mode: 'chat', status: 'idle', ...fields };
}

function daysAgo(days: number): string {
  const date = new Date();
  date.setHours(12, 0, 0, 0);
  date.setDate(date.getDate() - days);
  return date.toISOString();
}

function bot(id: string, fields: Partial<BotInfo> = {}): BotInfo {
  return {
    id,
    name: id,
    title: '',
    description: '',
    agentId: id,
    canonicalSessionId: `${id}-session`,
    hidden: false,
    createdAt: daysAgo(3),
    updatedAt: daysAgo(1),
    ...fields,
  };
}

const headerProps = {
  title: '发布计划',
  sidebarCollapsed: false,
  mobileOpen: false,
  themePref: 'system' as const,
  locale: 'zh' as const,
  banner: null,
  bannerTone: null,
  onToggleSidebar: () => undefined,
  onThemePref: () => undefined,
  onLocale: () => undefined,
  onDismissBanner: () => undefined,
};

function sidebarProps(extra: Record<string, unknown> = {}) {
  return {
    bots: [bot('writer', { name: 'Writer', updatedAt: daysAgo(0) })],
    sessions: [
      session('plan', { title: '发布计划', updatedAt: daysAgo(0), status: 'running' }),
      session('notes', { title: '周记', updatedAt: daysAgo(3), status: 'waiting_approval' }),
      session('old', { title: '归档', updatedAt: daysAgo(40), status: 'failed' }),
      session('writer-session', { title: 'Writer 会话', updatedAt: daysAgo(0) }),
      session('fork', { title: '子任务', mode: 'subagent', updatedAt: daysAgo(0) }),
    ],
    selectedSessionId: 'plan',
    activeBotId: null,
    searchQuery: '',
    collapsed: false,
    mobileOpen: false,
    onSearchChange: () => undefined,
    onClose: () => undefined,
    onNewChat: () => undefined,
    onSelectSession: () => undefined,
    onOpenBot: () => undefined,
    onDeleteSession: () => undefined,
    ...extra,
  };
}

test('Lite header comparison switch opens the full console route [AC:lite-minimal-console#AC-7]', () => {
  const header = markup(LiteHeader, headerProps);
  const sidebar = markup(LiteSidebar, sidebarProps());
  assert.match(header, /data-testid="switch-to-full"/);
  assert.match(header, /href="\/full"/);
  assert.match(header, /title="一键切换到旧版完整控制台对比体验或调整高级配置"/);
  assert.match(header, />完整版</);
  assert.match(sidebar, /href="\/full#\/settings"/);
  assert.match(sidebar, /href="\/full"/);
  assert.match(sidebar, />完整版</);
});

test('Lite sidebar and sticky header form the dual-column console and link to the full console [AC:lite-minimal-console#AC-1]', () => {
  const sidebar = markup(LiteSidebar, sidebarProps());
  const header = markup(LiteHeader, headerProps);
  const css = readFileSync(join(webRoot, 'styles/lite.css'), 'utf8');
  const headerRule = css.slice(css.indexOf('.lite-root .lite-header {'), css.indexOf('.lite-root .lite-header__left'));

  assert.match(sidebar, /<aside id="lite-sidebar" class="lite-sidebar"/);
  assert.match(sidebar, /class="lite-brand__title"/);
  assert.match(sidebar, />Agent</);
  assert.match(sidebar, /class="lite-brand__badge"/);
  assert.match(sidebar, />极简</);
  assert.match(sidebar, /class="lite-new-chat"/);
  assert.match(sidebar, />新对话</);
  assert.match(sidebar, /class="lite-kbd"/);
  assert.match(sidebar, />⌘K</);
  assert.match(sidebar, /发布计划/);
  assert.match(sidebar, /href="\/full#\/settings"/);
  assert.match(sidebar, /href="\/full"/);
  assert.match(header, /<header class="lite-header"/);
  assert.match(header, /class="lite-header__title"/);
  assert.match(header, />发布计划</);
  assert.match(header, /data-testid="switch-to-full"/);
  assert.match(header, /class="lite-console-switch" href="\/full"/);
  assert.match(header, />完整版</);
  assert.match(header, /aria-label="切换侧边栏"/);
  assert.match(header, /aria-expanded="true"/);
  assert.match(headerRule, /position:\s*sticky/);
  assert.doesNotMatch(header, /class="lite-popover"/);
});

test('Lite sidebar collapses on desktop and opens as a mobile drawer [AC:lite-minimal-console#AC-1]', () => {
  const collapsed = markup(LiteSidebar, sidebarProps({ collapsed: true }));
  const drawer = markup(LiteSidebar, sidebarProps({ collapsed: true, mobileOpen: true }));
  const asideCollapsed = collapsed.match(/<aside[^>]*>/)?.[0] ?? '';
  const asideOpen = drawer.match(/<aside[^>]*>/)?.[0] ?? '';

  assert.equal(liteSidebarClass(true, false), 'lite-sidebar lite-sidebar--collapsed');
  assert.equal(liteSidebarClass(true, true), 'lite-sidebar lite-sidebar--open');
  assert.equal(liteBackdropClass(false), 'lite-backdrop');
  assert.equal(liteBackdropClass(true), 'lite-backdrop lite-backdrop--open');
  assert.match(asideCollapsed, /class="lite-sidebar lite-sidebar--collapsed"/);
  assert.match(asideCollapsed, /data-collapsed="true"/);
  assert.match(asideCollapsed, /aria-hidden="true"/);
  assert.match(asideCollapsed, /\sinert=""/);
  assert.doesNotMatch(asideCollapsed, /role="dialog"/);
  assert.match(collapsed, /class="lite-backdrop"/);
  assert.doesNotMatch(collapsed, /lite-backdrop--open/);
  assert.match(asideOpen, /class="lite-sidebar lite-sidebar--open"/);
  assert.match(asideOpen, /data-open="true"/);
  assert.match(asideOpen, /role="dialog"/);
  assert.match(asideOpen, /aria-modal="true"/);
  assert.doesNotMatch(asideOpen, /lite-sidebar--collapsed/);
  assert.doesNotMatch(asideOpen, /aria-hidden/);
  assert.doesNotMatch(asideOpen, /\sinert/);
  assert.match(drawer, /class="lite-backdrop lite-backdrop--open"/);
  assert.match(drawer, /aria-label="关闭侧边栏"/);
});

test('Lite sidebar lists shared bots and filters the same session history [AC:lite-minimal-console#AC-3]', () => {
  const listed = markup(LiteSidebar, sidebarProps({
    bots: [
      bot('writer', { name: 'Writer' }),
      bot('hidden', { name: 'Hidden Bot', hidden: true }),
      bot('blank', { name: '  ', title: '标题 Bot' }),
    ],
    activeBotId: 'writer',
  }));
  const searched = markup(LiteSidebar, sidebarProps({ searchQuery: '周记' }));
  const missed = markup(LiteSidebar, sidebarProps({ searchQuery: '不存在' }));
  const empty = markup(LiteSidebar, sidebarProps({ bots: [], sessions: [], searchQuery: '' }));
  const untitled = markup(LiteSessionRow, {
    session: session('bare', { title: '   ' }),
    active: false,
    confirming: false,
    onSelect: () => undefined,
    onAskDelete: () => undefined,
    onCancelDelete: () => undefined,
    onConfirmDelete: () => undefined,
  });

  assert.match(listed, /data-bot-id="writer"/);
  assert.match(listed, /class="lite-bot-item is-active"/);
  assert.match(listed, />Writer</);
  assert.match(listed, /data-bot-id="blank"/);
  assert.match(listed, />标题 Bot</);
  assert.doesNotMatch(listed, /Hidden Bot/);
  assert.doesNotMatch(listed, /Writer 会话/);
  assert.doesNotMatch(listed, /子任务/);
  assert.match(listed, /href="\/full#\/agents\/bots"/);
  assert.match(listed, />今天</);
  assert.match(listed, />近 7 天</);
  assert.match(listed, />更早</);
  assert.match(listed, /data-status="running"/);
  assert.match(listed, /lite-status-dot--running/);
  assert.match(listed, /data-status="waiting"/);
  assert.match(listed, /data-status="failed"/);
  assert.match(listed, /data-session-id="plan"[^>]*class="lite-session-item is-active"|class="lite-session-item is-active"[^>]*data-session-id="plan"/);
  assert.match(searched, /周记/);
  assert.match(searched, /aria-label="清除搜索"/);
  assert.doesNotMatch(searched, /发布计划/);
  assert.match(missed, />没有匹配的对话</);
  assert.match(empty, />暂无可用 Bot</);
  assert.match(empty, />还没有对话记录</);
  assert.match(untitled, />未命名对话</);
});

test('Lite session delete asks for confirmation before removing a row [AC:lite-minimal-console#AC-3]', () => {
  const html = markup(LiteSessionRow, {
    session: session('plan', { title: '发布计划' }),
    active: true,
    confirming: true,
    onSelect: () => undefined,
    onAskDelete: () => undefined,
    onCancelDelete: () => undefined,
    onConfirmDelete: () => undefined,
  });
  assert.match(html, /class="lite-confirm-inline"/);
  assert.match(html, />确认删除这条对话记录？</);
  assert.match(html, />取消</);
  assert.match(html, />确认</);
  assert.doesNotMatch(html, /lite-session-item__delete/);
});

test('Lite prefs popover keeps language and theme switches and links to full settings [AC:lite-minimal-console#AC-3]', () => {
  const closed = markup(LiteHeader, headerProps);
  const popover = markup(LitePrefsPopover, {
    open: true,
    themePref: 'dark',
    locale: 'zh',
    onThemePref: () => undefined,
    onLocale: () => undefined,
    onClose: () => undefined,
  });
  const danger = markup(LiteHeader, { ...headerProps, banner: '加载数据失败', bannerTone: 'danger' });
  const warn = markup(LiteHeader, { ...headerProps, title: '   ', banner: '请检查连接', bannerTone: 'warn' });

  assert.match(closed, /aria-label="界面偏好"/);
  assert.match(closed, /aria-expanded="false"/);
  assert.doesNotMatch(closed, /class="lite-popover"/);
  assert.match(popover, /role="dialog"/);
  assert.match(popover, /class="lite-popover__title"/);
  assert.match(popover, />界面偏好</);
  assert.match(popover, />主题与语言会自动同步到完整版控制台</);
  assert.match(popover, /aria-pressed="true"[^>]*>[\s\S]*中文/);
  assert.match(popover, /aria-pressed="false"[^>]*>[\s\S]*English/);
  assert.match(popover, /class="lite-segmented__btn is-active"[^>]*>[\s\S]*深色/);
  assert.match(popover, />浅色</);
  assert.match(popover, />跟随系统</);
  assert.match(popover, /href="\/full#\/settings\/models"/);
  assert.match(popover, />去配置模型</);
  assert.match(popover, /href="\/full#\/settings"/);
  assert.match(popover, />完整配置</);
  assert.match(danger, /class="lite-status-banner lite-status-banner--danger"/);
  assert.match(danger, />加载数据失败</);
  assert.match(danger, />关闭提示</);
  assert.match(warn, /class="lite-status-banner lite-status-banner--warn"/);
  assert.match(warn, /class="lite-header__title"[^>]*>新对话</);
  assert.equal(liteBannerClass('danger'), 'lite-status-banner lite-status-banner--danger');
  assert.equal(liteBannerClass('warn'), 'lite-status-banner lite-status-banner--warn');
  assert.equal(liteBannerClass(null), 'lite-status-banner');
});

test('Lite chrome helpers classify session status and the new-chat shortcut', () => {
  assert.equal(liteStatusTone('running'), 'running');
  assert.equal(liteStatusTone('waiting_approval'), 'waiting');
  assert.equal(liteStatusTone('failed'), 'failed');
  assert.equal(liteStatusTone('completed'), 'ok');
  assert.equal(liteStatusTone('idle'), 'idle');
  assert.equal(liteStatusTone(undefined), 'idle');
  assert.equal(isNewChatShortcut({ key: 'k', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }), true);
  assert.equal(isNewChatShortcut({ key: 'K', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false }), true);
  assert.equal(isNewChatShortcut({ key: 'k', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false }), false);
  assert.equal(isNewChatShortcut({ key: 'k', metaKey: true, ctrlKey: false, altKey: true, shiftKey: false }), false);
  assert.equal(isNewChatShortcut({ key: 'k', metaKey: true, ctrlKey: false, altKey: false, shiftKey: true }), false);
  assert.equal(liteEventInsidePrefs(null), false);
});
