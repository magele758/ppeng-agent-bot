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

const settings = {
  maxConcurrent: 2,
  defaultBudgetUsd: 10,
  maxAttempts: 8,
  maxNoProgress: 3,
  leaseMs: 60000,
  preferredStrategy: 'auto' as const,
};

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

function loadUnified() {
  const requireComponent = (id: string): unknown => {
    if (id.endsWith('.css')) return {};
    if (id === 'react') return React;
    if (id === '@/lib/i18n') return { useI18n: () => ({ t: translate }) };
    if (id === '@/lib/api') return { api: async () => ({}) };
    if (id === '@/lib/bot-goals') return localRequire('../../lib/bot-goals.ts');
    if (id === './BotGoalStackControls' || id === './BotGoalStackControls.tsx') {
      return compileModule('./BotGoalStackControls.tsx', requireComponent);
    }
    return localRequire(id);
  };
  const stackMod = compileModule('./BotGoalStackControls.tsx', requireComponent);
  const goalsMod = compileModule('./BotGoals.tsx', requireComponent);
  return {
    BotGoals: goalsMod.BotGoals as React.ComponentType<Record<string, unknown>>,
    GoalSteerForm: stackMod.GoalSteerForm as React.ComponentType<Record<string, unknown>>,
    submitGoalSteer: stackMod.submitGoalSteer as (input: {
      botId: string;
      goalId: string;
      sessionId: string;
      expectedRevision?: number;
      steer: string;
      fetcher?: typeof fetch;
    }) => Promise<{ ok: boolean; conflict: boolean; error: string }>,
  };
}

test('unified BotGoals panel merges live summary, strategy badge, blocker callout, and steer without mode/strategy dropdowns [AC:bot-goal-live-strip-cleanup#AC-1] [AC:bot-goal-live-strip-cleanup#AC-2]', () => {
  const { BotGoals, GoalSteerForm } = loadUnified();
  const html = renderToStaticMarkup(React.createElement(BotGoals, {
    botId: 'herdr',
    sessionId: 'sess-1',
    onSelectGoal: () => undefined,
    initialSnapshot: {
      settings,
      goals: [
        goal({ id: 'g-1', seq: 3, title: '整理最近三天信息', status: 'waiting', strategy: 'subagent', progress: '等评估回复' }),
        goal({ id: 'g-2', seq: 14, title: '定义研究方法', status: 'blocked', strategy: 'direct', blockedReason: 'Execution interrupted: failed' }),
      ],
    },
  }));
  assert.match(html, /1 个目标进行中，1 个已阻塞/);
  assert.doesNotMatch(html, /后台子任务进行中/);
  assert.match(html, /class="bot-goals__strategy"/);
  assert.match(html, /class="bot-goals__blocker"[\s\S]*Execution interrupted: failed/);
  assert.match(html, /data-testid="bot-goal-steer-toggle-g-1"/);
  assert.match(html, /取消/);
  assert.doesNotMatch(html, /data-testid="bot-goal-directive-mode"/);
  assert.doesNotMatch(html, /data-testid="bot-goal-directive-strategy"/);
  assert.doesNotMatch(html, /data-testid="bot-goal-directive-criteria"/);

  const steerHtml = renderToStaticMarkup(React.createElement(GoalSteerForm, {
    botId: 'herdr',
    sessionId: 'sess-1',
    goal: goal({ id: 'g-1', seq: 3, title: '整理最近三天信息', status: 'running', revision: 2 }),
    onUpdated: () => undefined,
    onClose: () => undefined,
  }));
  assert.match(steerHtml, /data-testid="bot-goal-steer-input-g-1"/);
  assert.doesNotMatch(steerHtml, /<select\b/);
  assert.doesNotMatch(steerHtml, /<textarea\b/);
});

test('submitGoalSteer sends pure retarget steer and reports conflict and failure cleanly [AC:bot-goal-live-strip-cleanup#AC-2]', async () => {
  const { submitGoalSteer } = loadUnified();
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const ok = await submitGoalSteer({
    botId: 'herdr',
    goalId: 'goal_3',
    sessionId: 'sess-1',
    expectedRevision: 4,
    steer: '  先看阻塞日志  ',
    fetcher: (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
      return new Response(JSON.stringify({ goal: { id: 'goal_3', revision: 4 }, result: { applied: 'running-fence' } }), { status: 200 });
    }) as typeof fetch,
  });
  assert.deepEqual(ok, { ok: true, conflict: false, error: '' });
  assert.deepEqual(calls, [{
    url: '/api/bots/herdr/goals/goal_3/actions',
    body: { sessionId: 'sess-1', action: 'retarget', expectedRevision: 4, steer: '先看阻塞日志' },
  }]);

  const conflict = await submitGoalSteer({
    botId: 'herdr',
    goalId: 'goal_3',
    sessionId: 'sess-1',
    expectedRevision: 4,
    steer: '先看延迟',
    fetcher: (async () => new Response(JSON.stringify({ error: 'revision_conflict' }), { status: 409 })) as typeof fetch,
  });
  assert.deepEqual(conflict, { ok: false, conflict: true, error: 'revision_conflict' });

  const failed = await submitGoalSteer({
    botId: 'herdr',
    goalId: 'goal_3',
    sessionId: 'sess-1',
    steer: '先看延迟',
    fetcher: (async () => new Response(JSON.stringify({ error: 'Cannot steer goal' }), { status: 400 })) as typeof fetch,
  });
  assert.deepEqual(failed, { ok: false, conflict: false, error: 'Cannot steer goal' });
});
