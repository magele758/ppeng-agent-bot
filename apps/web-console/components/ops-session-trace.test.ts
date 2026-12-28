import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTsxModuleLoader } from '../test-utils/tsx-module-loader.ts';
import { groupTraceEvents } from '../lib/trace-groups.ts';
import type { SessionSummary } from '../lib/types.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const loader = createTsxModuleLoader({
  webRoot: path.resolve(here, '..'),
  stub(id: string) {
    if (id === './ui') {
      return {
        EmptyState: (props: { title?: string; description?: string; action?: React.ReactNode }) =>
          React.createElement('div', null, props.title, props.description, props.action)
      };
    }
    if (id === './TrajectoryPanel') return { TrajectoryPanel: () => null };
    return undefined;
  }
});

const { OpsPanel } = loader.load(path.join(here, 'OpsPanel.tsx')) as {
  OpsPanel: React.ComponentType<Record<string, unknown>>;
};
const { TraceTurnList } = loader.load(path.join(here, 'TraceTurnList.tsx')) as {
  TraceTurnList: React.ComponentType<Record<string, unknown>>;
};

const session = {
  id: 's1',
  title: 'long',
  agentId: 'general',
  status: 'idle',
  createdAt: '2026-10-22T00:00:00.000Z',
  updatedAt: '2026-10-22T00:00:00.000Z'
} as SessionSummary;

test('[AC:ops-session-trace-repair#AC-5] ops page says earlier records are hidden', () => {
  const html = renderToStaticMarkup(
    React.createElement(OpsPanel, {
      active: true,
      sessions: [session],
      selectedSessionId: 's1',
      onSelectSession: () => {},
      traceRows: [{ kind: 'turn_start', ts: '2026-10-22T00:00:00.000Z', payload: { userText: '开头还在' } }],
      omittedEarlier: 12,
      traceError: false,
      traceLoaded: true
    })
  );
  assert.match(html, /还有 12 条更早的记录没有显示/);
  assert.match(html, /开头还在/);
});

test('[AC:ops-session-trace-repair#AC-6] an unmet goal is visible in the error row', () => {
  const groups = groupTraceEvents([
    { kind: 'turn_start', ts: '2026-10-22T00:00:00.000Z' },
    {
      kind: 'goal_eval',
      ts: '2026-10-22T00:00:01.000Z',
      payload: { met: false, reason: 'goal not met', goal: '把登录修到能打开' }
    },
    { kind: 'turn_end', ts: '2026-10-22T00:00:02.000Z' }
  ]);
  const html = renderToStaticMarkup(
    React.createElement(TraceTurnList, { groups, bulk: { version: 0, open: false } })
  );
  assert.match(html, /目标还没达成/);
  assert.match(html, /把登录修到能打开/);
  assert.match(html, /goal not met/);
});
