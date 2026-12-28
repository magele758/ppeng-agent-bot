import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { zh } from '../../lib/i18n/messages/zh/index.ts';
import { createTsxModuleLoader } from '../../test-utils/tsx-module-loader.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, '../..');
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

function translate(key: string, vars?: Record<string, string>) {
  let text = copy[key] ?? key;
  for (const [name, value] of Object.entries(vars ?? {})) text = text.replaceAll(`{${name}}`, value);
  return text;
}

function loadBotGoals() {
  const loader = createTsxModuleLoader({
    webRoot,
    i18n: { useI18n: () => ({ t: translate }) },
    stub: (id) => (id === '@/lib/api' ? { api: async () => ({}) } : undefined),
  });
  const mod = loader.load(path.join(here, 'BotGoals.tsx')) as { BotGoals?: React.ComponentType<Record<string, unknown>> };
  return mod.BotGoals!;
}

const botWorkCss = () => readFileSync(new URL('./bot-work.css', import.meta.url), 'utf8');
const botGoalsCss = () => readFileSync(new URL('./bot-goals.css', import.meta.url), 'utf8');
const stackControlsSrc = () => readFileSync(new URL('./BotGoalStackControls.tsx', import.meta.url), 'utf8');

test('bot-work.css excludes bot-goals and bot-goal-* from generic form grid hijack and bot-goals forms lay out inline [AC:bot-goals-panel-layout#AC-1]', () => {
  const workCss = botWorkCss();
  assert.match(workCss, /:not\(\[data-testid\^="bot-goal"\]\)/, 'bot-work.css generic form grid must exclude bot-goals and bot-goal-* containers');
  const css = botGoalsCss();
  assert.match(css, /\.bot-goals__priority-form\s*\{[^}]*display:\s*inline-flex/);
  assert.match(css, /\.bot-goals__replace-form\s*\{[^}]*display:\s*flex/);
  assert.doesNotMatch(stackControlsSrc(), /style=\{\{\s*width:\s*'min\(100%, 280px\)'\s*\}\}/);
});

test('goal card header renders non-wrapping alias badge, flexible title, and semantic status pill [AC:bot-goals-panel-layout#AC-2]', () => {
  const BotGoals = loadBotGoals();
  const html = renderToStaticMarkup(React.createElement(BotGoals, {
    botId: 'bot-a',
    sessionId: 'sess-1',
    onSelectGoal: () => {},
    initialSnapshot: {
      goals: [
        { id: 'goal-1', seq: 1, title: '调研并制定2026跨境独立站5个获客渠道规划方案（超长标题验证不挤压徽章）', status: 'running', progress: '', evidence: [], priority: 0, budgetUsd: 10, costUsd: 0, attempts: 1 },
        { id: 'goal-2', seq: 2, title: '建站平台选型对比方案', status: 'queued', progress: '', evidence: [], priority: 1, budgetUsd: 10, costUsd: 0, attempts: 0 },
      ],
      settings: { maxConcurrent: 2, defaultBudgetUsd: 10, maxAttempts: 8, maxNoProgress: 3, leaseMs: 60000, preferredStrategy: 'auto' },
    },
  }));
  assert.match(html, /class="bot-goals__alias"[^>]*data-testid="bot-goal-alias"|data-testid="bot-goal-alias"[^>]*class="bot-goals__alias"/);
  assert.match(html, /class="bot-goals__status"[^>]*data-status="running"/);
  assert.match(html, /class="bot-goals__status"[^>]*data-status="queued"/);
  assert.match(html, /class="bot-goals__priority-form"/);
  assert.match(html, /class="bot-goals__replace-form"/);

  const css = botGoalsCss();
  assert.match(css, /\.bot-goals__alias\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(css, /\.bot-goals__alias\s*\{[^}]*flex:\s*0 0 auto|flex-shrink:\s*0/);
  assert.match(css, /\.bot-goals__status\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(css, /\.bot-goals__list header\s*>\s*strong\s*\{[^}]*min-width:\s*0/);
});

test('bot-goals preserves glass tokens, dd 4.5em clamp, collapse rule, and clean target/settings layout [AC:bot-goals-panel-layout#AC-3]', () => {
  const css = botGoalsCss();
  assert.match(css, /\.bot-goals\s*\{[^}]*background:\s*var\(--glass-fill\)/);
  assert.match(css, /\.bot-goals\s*\{[^}]*backdrop-filter:\s*var\(--glass-filter\)/);
  assert.match(css, /\.bot-goals:not\(\[open\]\)\s*>\s*\.bot-goals__body\s*\{\s*display:\s*none;\s*\}/);
  assert.match(css, /\.bot-goals dd\s*\{[^}]*max-height:\s*4\.5em;[^}]*overflow:\s*auto/);
  assert.match(css, /\.bot-goals__target\s*\{[^}]*display:\s*flex/);
  assert.match(css, /\.bot-goals__settings\s*\{[^}]*display:\s*grid/);
});
