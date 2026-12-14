import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { zh } from '../../lib/i18n/messages/zh/index.ts';
import type { BotGoalView } from '../../lib/bot-goals.ts';

const localRequire = createRequire(import.meta.url);
const copy: Record<string, string> = {};
function walk(value: unknown, prefix: string) {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof child === 'string') copy[path] = child;
    else walk(child, path);
  }
}
walk(zh, '');

function translate(key: string, vars?: Record<string, string | number>) {
  let text = copy[key] ?? key;
  for (const [name, value] of Object.entries(vars ?? {})) text = text.replaceAll(`{${name}}`, String(value));
  return text;
}

function goal(partial: Partial<BotGoalView> & Pick<BotGoalView, 'id' | 'title' | 'status'>): BotGoalView {
  return {
    progress: '',
    evidence: [],
    priority: 0,
    budgetUsd: 10,
    costUsd: 0,
    attempts: 0,
    ...partial,
  };
}

function compileModule(relPath: string, requireFn: (id: string) => unknown) {
  const source = readFileSync(new URL(relPath, import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  new Function('require', 'module', 'exports', compiled)(requireFn, mod, mod.exports);
  return mod.exports;
}

function loadComponents() {
  const requireComponent = (id: string): unknown => {
    if (id.endsWith('.css')) return {};
    if (id === 'react') return React;
    if (id === '@/lib/i18n') return { useI18n: () => ({ t: translate }) };
    if (id === '@/lib/api') return { api: async () => ({ goals: [] }) };
    if (id === '@/lib/bot-goals') return localRequire('../../lib/bot-goals.ts');
    if (id === './BotGoalDirectiveForm' || id === './BotGoalDirectiveForm.tsx') {
      return compileModule('./BotGoalDirectiveForm.tsx', requireComponent);
    }
    return localRequire(id);
  };
  const formMod = compileModule('./BotGoalDirectiveForm.tsx', requireComponent);
  const stripMod = compileModule('./BotGoalLiveStrip.tsx', requireComponent);
  return {
    BotGoalDirectiveForm: formMod.BotGoalDirectiveForm as React.ComponentType<Record<string, unknown>>,
    BotGoalLiveStrip: stripMod.BotGoalLiveStrip as React.ComponentType<Record<string, unknown>>,
    cancelLiveGoal: stripMod.cancelLiveGoal as (input: {
      botId: string;
      goalId: string;
      sessionId: string;
      fetcher?: typeof fetch;
    }) => Promise<{ ok: boolean; error: string }>,
  };
}

test('directive form only exposes mid-flight steer without mode, strategy, or criteria controls [AC:bot-goal-live-strip-cleanup#AC-1]', () => {
  const { BotGoalDirectiveForm } = loadComponents();
  const html = renderToStaticMarkup(React.createElement(BotGoalDirectiveForm, {
    botId: 'herdr',
    sessionId: 'sess-1',
    goal: goal({ id: 'g-1', seq: 1, title: '检查队列', status: 'running', strategy: 'subagent' }),
    onUpdated: () => undefined,
    onClose: () => undefined,
  }));
  assert.match(html, /data-testid="bot-goal-directive-steer"/);
  assert.doesNotMatch(html, /data-testid="bot-goal-directive-mode"/);
  assert.doesNotMatch(html, /data-testid="bot-goal-directive-strategy"/);
  assert.doesNotMatch(html, /data-testid="bot-goal-directive-criteria"/);
  assert.doesNotMatch(html, /<select\b/);
  assert.doesNotMatch(html, /<textarea\b/);
});

test('live strip reports blocked and active counts accurately, shows blocker reason, and exposes cancel buttons [AC:bot-goal-live-strip-cleanup#AC-2]', () => {
  const { BotGoalLiveStrip } = loadComponents();
  const blockedOnlyHtml = renderToStaticMarkup(React.createElement(BotGoalLiveStrip, {
    botId: 'herdr',
    sessionId: 'sess-1',
    initialGoals: [
      goal({ id: 'g-1', seq: 1, title: '旧目标一', status: 'blocked', strategy: 'subagent', blockedReason: 'Execution interrupted: failed' }),
      goal({ id: 'g-2', seq: 2, title: '旧目标二', status: 'blocked', strategy: 'direct', blockedReason: 'No progress limit reached' }),
    ],
  }));
  assert.doesNotMatch(blockedOnlyHtml, /后台子任务进行中/);
  assert.match(blockedOnlyHtml, /2 个未结束目标（2 个已阻塞）/);
  assert.match(blockedOnlyHtml, /Execution interrupted: failed/);
  assert.match(blockedOnlyHtml, /data-testid="bot-goal-pill-cancel"/);

  const mixedHtml = renderToStaticMarkup(React.createElement(BotGoalLiveStrip, {
    botId: 'herdr',
    sessionId: 'sess-1',
    initialGoals: [
      goal({ id: 'g-1', seq: 1, title: '阻塞项', status: 'blocked', strategy: 'subagent', blockedReason: 'Need approval' }),
      goal({ id: 'g-2', seq: 2, title: '执行项', status: 'running', strategy: 'direct' }),
    ],
  }));
  assert.match(mixedHtml, /1 个目标进行中，1 个已阻塞/);
  assert.match(mixedHtml, /Need approval/);
  assert.match(mixedHtml, /data-testid="bot-goal-pill-cancel"/);
});

test('cancelLiveGoal posts cancel action, broadcasts change event, and surfaces failures [AC:bot-goal-live-strip-cleanup#AC-2]', async () => {
  const { cancelLiveGoal } = loadComponents();
  const requests: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
  const dispatched: Array<{ type: string; sessionId?: string }> = [];
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const originalCustomEvent = Object.getOwnPropertyDescriptor(globalThis, 'CustomEvent');
  Object.defineProperty(globalThis, 'CustomEvent', {
    configurable: true,
    value: class FakeCustomEvent {
      type: string;
      detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      dispatchEvent(event: { type: string; detail?: { sessionId?: string } }) {
        dispatched.push({ type: event.type, sessionId: event.detail?.sessionId });
        return true;
      },
    },
  });
  try {
    const okResult = await cancelLiveGoal({
      botId: 'herdr',
      goalId: 'goal_1',
      sessionId: 'sess-42',
      fetcher: (async (url: string | URL | Request, init?: RequestInit) => {
        requests.push({
          url: String(url),
          method: init?.method ?? 'GET',
          body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        });
        return new Response(JSON.stringify({ goal: { id: 'goal_1', status: 'cancelled' } }), { status: 200 });
      }) as typeof fetch,
    });
    assert.deepEqual(okResult, { ok: true, error: '' });
    assert.deepEqual(requests, [{
      url: '/api/bots/herdr/goals/goal_1/actions',
      method: 'POST',
      body: { sessionId: 'sess-42', action: 'cancel' },
    }]);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0]?.sessionId, 'sess-42');

    const failedResult = await cancelLiveGoal({
      botId: 'herdr',
      goalId: 'goal_2',
      sessionId: 'sess-42',
      fetcher: (async () => new Response(JSON.stringify({ error: 'Goal not found' }), { status: 400 })) as typeof fetch,
    });
    assert.deepEqual(failedResult, { ok: false, error: 'Goal not found' });
    assert.equal(dispatched.length, 1);
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
    if (originalCustomEvent) Object.defineProperty(globalThis, 'CustomEvent', originalCustomEvent);
    else Reflect.deleteProperty(globalThis, 'CustomEvent');
  }
});
