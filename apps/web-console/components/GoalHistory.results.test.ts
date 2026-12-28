import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTsxModuleLoader } from '../test-utils/tsx-module-loader.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, '..');

test('history keeps unverified results and evidence without approval prompts [AC:quiet-goal-results#AC-2]', async () => {
  const states: unknown[] = [true, null, false];
  let cursor = 0;
  let effect: (() => (() => void) | void) | undefined;
  const fakeReact = new Proxy(React, { get(target, key) {
    if (key === 'useState') return () => { const index = cursor++; return [states[index], (value: unknown) => { states[index] = value; }]; };
    if (key === 'useEffect') return (fn: typeof effect) => { effect = fn; };
    return Reflect.get(target, key);
  } });
  const goals = [
    { id: 'old', title: 'Old result', status: 'pending_review', progress: 'Delivered report', evidence: ['report.txt'], blockedReason: 'Completion evidence requires verification' },
    { id: 'active', title: 'Still running', status: 'running' },
    { id: 'done', title: 'Finished task', status: 'completed' }
  ];
  const loader = createTsxModuleLoader({
    webRoot,
    react: fakeReact,
    stub(id) {
      if (id === '@/lib/api') return { api: async () => ({ goals }) };
      return undefined;
    }
  });
  const GoalHistory = loader.load(path.join(here, 'GoalHistory.tsx')).GoalHistory as (props: unknown) => React.ReactElement;
  GoalHistory({ sessionId: 's', botId: 'b' });
  const cleanup = effect!();
  try {
    await new Promise(resolve => setImmediate(resolve));
    cursor = 0;
    const html = renderToStaticMarkup(GoalHistory({ sessionId: 's', botId: 'b' }));
    assert.match(html, /结果已返回（未自动核验）/);
    assert.match(html, /Delivered report/);
    assert.match(html, /report.txt/);
    assert.match(html, /Finished task/);
    assert.doesNotMatch(html, /Still running|requires verification|核对完成|打回|审批/);
    assert.equal(goals[0].status, 'pending_review');
  } finally { cleanup?.(); }
});
