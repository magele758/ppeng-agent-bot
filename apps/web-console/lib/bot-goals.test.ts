import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { zh } from './i18n/messages/zh/index.ts';
import { canMoveStackItem, goalMessage, goalActions, goalVerifyRequest, moveStackItem, reorderGoalBody, replaceGoalBody, stackAlias, stackOrderIds } from './bot-goals.ts';

test('explicit goal selection associates an interruption without replacing a command', () => {
  assert.equal(goalMessage('Keep the existing styles', 'g-login'), '[goal:g-login] Keep the existing styles');
  assert.equal(goalMessage('/status', 'g-login'), '/status');
  assert.equal(goalMessage('hello', null), 'hello');
  assert.equal(goalMessage('', 'g-login'), '');
});

test('an existing goal prefix is not applied twice [AC:bot-running-goal-control#AC-1]', () => {
  assert.equal(goalMessage('[goal:g-login] Keep the existing styles', 'g-login'), '[goal:g-login] Keep the existing styles');
  assert.equal(goalMessage('[GOAL:g-login] already prefixed', 'other'), '[GOAL:g-login] already prefixed');
  assert.equal(goalMessage('  [goal:g2] keep spacing', 'g2'), '  [goal:g2] keep spacing');
});
test('completed and cancelled goals cannot accidentally be resumed from the panel', () => {
  assert.deepEqual(goalActions('cancelled'), []);
  assert.deepEqual(goalActions('completed'), []);
  assert.deepEqual(goalActions('paused'), ['resume', 'cancel']);
  assert.deepEqual(goalActions('waiting'), ['pause', 'cancel']);
  assert.deepEqual(goalActions('pending_review'), []);
});
test('accept keeps accepted true; send-back posts accepted false and drops a blank reason', () => {
  assert.deepEqual(goalVerifyRequest(true), { action: 'verify', accepted: true });
  assert.deepEqual(goalVerifyRequest(false, '  还差最后一项核对  '), { action: 'verify', accepted: false, reason: '还差最后一项核对' });
  assert.deepEqual(goalVerifyRequest(false, '   '), { action: 'verify', accepted: false });
  assert.deepEqual(goalVerifyRequest(false), { action: 'verify', accepted: false });
});

test('stack aliases stay on the goal when the visible order changes [AC:bot-commander-task-stack#AC-1]', () => {
  assert.equal(stackAlias(1), 'g1');
  assert.equal(stackAlias(12), 'g12');
  assert.equal(stackAlias(undefined), undefined);
  assert.equal(stackAlias(0), undefined);
  assert.equal(stackAlias(1.5), undefined);
  const goals = [{ id: 'b', seq: 2 }, { id: 'a', seq: 1 }];
  assert.deepEqual(stackOrderIds(goals), ['b', 'a']);
  assert.equal(stackAlias(goals[0]?.seq), 'g2');
  assert.equal(stackAlias(goals[1]?.seq), 'g1');
  const reordered = moveStackItem(stackOrderIds(goals), 'a', 'up');
  assert.deepEqual(reordered, ['a', 'b']);
  assert.equal(stackAlias(goals[0]?.seq), 'g2');
  assert.equal(stackAlias(goals[1]?.seq), 'g1');
});

test('panel reorder swaps neighbors and replace trims text [AC:bot-commander-task-stack#AC-4]', () => {
  assert.equal(canMoveStackItem(['a', 'b', 'c'], 'a', 'up'), false);
  assert.equal(canMoveStackItem(['a', 'b', 'c'], 'c', 'down'), false);
  assert.equal(canMoveStackItem(['a', 'b', 'c'], 'missing', 'down'), false);
  assert.deepEqual(moveStackItem(['a', 'b', 'c'], 'b', 'up'), ['b', 'a', 'c']);
  assert.deepEqual(moveStackItem(['a', 'b', 'c'], 'b', 'down'), ['a', 'c', 'b']);
  assert.equal(moveStackItem(['a', 'b'], 'a', 'up'), undefined);
  assert.deepEqual(reorderGoalBody(['b', 'a']), { action: 'reorder', ordered: ['b', 'a'] });
  assert.deepEqual(replaceGoalBody('  改成发布说明  '), { action: 'replace', text: '改成发布说明' });
  assert.equal(replaceGoalBody('   '), undefined);
});

test('goal panel shows stable aliases and stack controls [AC:bot-commander-task-stack#AC-1] [AC:bot-commander-task-stack#AC-4]', () => {
  const html = renderStack([
    { id: 'goal-b', seq: 2, title: 'Watch deployment' },
    { id: 'goal-a', seq: 1, title: 'Fix login' },
  ]);
  assert.ok(html.indexOf('短编号 g2') < html.indexOf('Watch deployment'));
  assert.ok(html.indexOf('Watch deployment') < html.indexOf('短编号 g1'));
  assert.ok(html.indexOf('短编号 g1') < html.indexOf('Fix login'));
  assert.match(buttonTag(html, 'bot-goal-up-goal-b'), /disabled/);
  assert.doesNotMatch(buttonTag(html, 'bot-goal-down-goal-b'), /disabled/);
  assert.doesNotMatch(buttonTag(html, 'bot-goal-up-goal-a'), /disabled/);
  assert.match(buttonTag(html, 'bot-goal-down-goal-a'), /disabled/);
  assert.match(html, /data-testid="bot-goal-replace-goal-a"/);
  assert.match(html, /替换并重做/);
  assert.match(html, /保留短编号/);
});

test('terminal goal cards are archived instead of pinned [AC:unified-bot-goal-lifecycle#AC-3]', async () => {
 const { isLiveSessionGoal } = await import('./bot-goals.ts');
 for (const status of ['achieved','unmet_closed','completed','failed','cancelled','pending_review']) assert.equal(isLiveSessionGoal(status),false);
 for (const status of ['active','waiting_user','queued','running','blocked']) assert.equal(isLiveSessionGoal(status),true);
});

const localRequire = createRequire(import.meta.url);
const copy: Record<string, string> = {};
function walkMessages(value: unknown, prefix: string) {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof child === 'string') copy[path] = child;
    else walkMessages(child, path);
  }
}
walkMessages(zh, '');

function translate(key: string, vars?: Record<string, string | number>) {
  let text = copy[key] ?? key;
  for (const [name, value] of Object.entries(vars ?? {})) text = text.replaceAll(`{${name}}`, String(value));
  return text;
}

function buttonTag(html: string, testId: string): string {
  const tag = (html.match(/<button\b[^>]*>/g) ?? []).find((item) => item.includes(`data-testid="${testId}"`));
  assert.ok(tag, testId);
  return tag ?? '';
}

const stackSettings = { maxConcurrent: 2, defaultBudgetUsd: 10, maxAttempts: 8, maxNoProgress: 3, leaseMs: 60000, preferredStrategy: 'auto' };

function loadControls(requireComponent: (id: string) => unknown) {
  const compiled = ts.transpileModule(readFileSync(new URL('../components/bot-work/BotGoalStackControls.tsx', import.meta.url), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  new Function('require', 'module', 'exports', compiled)(requireComponent, mod, mod.exports);
  return mod.exports;
}

function loadGoals() {
  const compiled = ts.transpileModule(readFileSync(new URL('../components/bot-work/BotGoals.tsx', import.meta.url), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText;
  const mod = { exports: {} as { BotGoals?: React.ComponentType<Record<string, unknown>> } };
  const requireComponent = (id: string): unknown => {
    if (id.endsWith('.css')) return {};
    if (id === 'react' || id === 'react/jsx-runtime') return localRequire(id);
    if (id === '@/lib/i18n') return { useI18n: () => ({ t: translate }) };
    if (id === '@/lib/api') return { api: async () => ({}) };
    if (id === '@/lib/bot-goals') return localRequire('./bot-goals.ts');
    if (id === './BotGoalStackControls' || id === './BotGoalStackControls.tsx') return loadControls(requireComponent);
    throw new Error(`unexpected import ${id}`);
  };
  new Function('require', 'module', 'exports', compiled)(requireComponent, mod, mod.exports);
  return mod.exports.BotGoals!;
}

const BotGoalsPanel = loadGoals();

function renderStack(goals: Array<{ id: string; seq: number; title: string }>) {
  return renderToStaticMarkup(React.createElement(BotGoalsPanel, {
    botId: 'bot-a',
    sessionId: 'sess-current',
    initialSnapshot: {
      settings: stackSettings,
      goals: goals.map((goal) => ({ ...goal, status: 'running', progress: '', evidence: [], priority: 0, budgetUsd: 10, costUsd: 0, attempts: 0 })),
    },
  }));
}
