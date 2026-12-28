import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { translate } from '../../../lib/i18n/t.ts';
import { zh } from '../../../lib/i18n/messages/zh/index.ts';
import { idleLabListState } from '../../../lib/list-load.ts';
import { createTsxModuleLoader } from '../../../test-utils/tsx-module-loader.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const loader = createTsxModuleLoader({
  webRoot: path.resolve(here, '../../..'),
  stub: (id) => {
    if (id.endsWith('.css')) return new Proxy({}, { get: (_t, prop) => String(prop) });
    if (id === '@/lib/i18n') {
      return {
        useI18n: () => ({
          locale: 'zh',
          t: (key: string, vars?: Record<string, string>) => translate(zh, key, vars)
        })
      };
    }
    return undefined;
  }
});

function loadLocal(specifier: string): Record<string, unknown> {
  return loader.load(path.join(here, specifier));
}

const helpers = loadLocal('./task-queue-ui-helpers') as {
  scopeVisibility: (scope: 'all' | 'tasks' | 'jobs') => { tasks: boolean; jobs: boolean };
  groupIndexedTasks: (items: Array<{ key: string; index: number; task: { id: string; title: string; status: string } }>) => Record<string, unknown[]>;
  buildVisibleQueueItems: (
    scope: 'all' | 'tasks' | 'jobs',
    groupedTasks: Record<string, unknown[]>,
    jobs: Array<{ key: string; index: number; job: { id?: string; command?: string; status?: string } }>
  ) => Array<{ kind: string; key: string }>;
};

const { TaskQueueListPane } = loadLocal('./TaskQueueListPane') as {
  TaskQueueListPane: React.ComponentType<Record<string, unknown>>;
};

test('scopeVisibility and buildVisibleQueueItems cover tasks and jobs without retired schedules', () => {
  const allVis = helpers.scopeVisibility('all');
  assert.deepEqual(allVis, { tasks: true, jobs: true });
  assert.equal('schedules' in allVis, false);
  assert.deepEqual(helpers.scopeVisibility('tasks'), { tasks: true, jobs: false });
  assert.deepEqual(helpers.scopeVisibility('jobs'), { tasks: false, jobs: true });

  const grouped = helpers.groupIndexedTasks([
    { key: 'task:t1', index: 0, task: { id: 't1', title: 'Build app', status: 'in_progress' } }
  ]);
  const jobs = [{ key: 'job:j1', index: 0, job: { id: 'j1', command: 'pnpm test', status: 'running' } }];

  assert.deepEqual(
    helpers.buildVisibleQueueItems('all', grouped, jobs).map((item) => `${item.kind}:${item.key}`),
    ['task:task:t1', 'job:job:j1']
  );
  assert.deepEqual(
    helpers.buildVisibleQueueItems('tasks', grouped, jobs).map((item) => item.kind),
    ['task']
  );
  assert.deepEqual(
    helpers.buildVisibleQueueItems('jobs', grouped, jobs).map((item) => item.kind),
    ['job']
  );
  assert.equal('scheduleRowKey' in helpers, false);
  assert.equal('matchesScheduleQuery' in helpers, false);
  assert.equal('SCHEDULE_ACTION_META' in helpers, false);
});

test('TaskQueueListPane renders only All, Tasks, and Jobs scope tabs with no Schedules UI', () => {
  const grouped = helpers.groupIndexedTasks([
    { key: 'task:t1', index: 0, task: { id: 't1', title: 'Ship release', status: 'pending' } }
  ]);
  const jobs = [{ key: 'job:j1', index: 0, job: { id: 'j1', command: 'echo ok', status: 'completed' } }];
  const html = renderToStaticMarkup(
    React.createElement(TaskQueueListPane, {
      scope: 'all',
      onScopeChange: () => undefined,
      query: '',
      onQueryChange: () => undefined,
      status: 'all',
      onStatusChange: () => undefined,
      statusCounts: { all: 1, pending: 1, in_progress: 0, completed: 0, failed: 0, cancelled: 0 },
      totalCounts: { tasks: 1, jobs: 1 },
      visibleTaskCount: 1,
      groupedTasks: grouped,
      jobs,
      bots: [],
      listState: idleLabListState(),
      selectedKey: 'task:t1',
      onSelect: () => undefined,
      onClearFilters: () => undefined
    })
  );

  assert.match(html, /data-testid="queue-scope-all"/);
  assert.match(html, /data-testid="queue-scope-tasks"/);
  assert.match(html, /data-testid="queue-scope-jobs"/);
  assert.doesNotMatch(html, /data-testid="queue-scope-schedules"/);
  assert.doesNotMatch(html, /id="listSchedules"/);
  assert.match(html, /data-testid="queue-scope-all"[^>]*><span>[^<]+<\/span><span[^>]*>2<\/span>/);
});
