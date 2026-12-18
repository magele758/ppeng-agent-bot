import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { zh } from '../../lib/i18n/messages/zh/index.ts';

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

const settings = {
  maxConcurrent: 2,
  defaultBudgetUsd: 10,
  maxAttempts: 8,
  maxNoProgress: 3,
  leaseMs: 60000,
  preferredStrategy: 'auto',
};

function goal(id: string, title: string, status: string) {
  return {
    id,
    title,
    status,
    progress: '',
    evidence: [],
    priority: 0,
    budgetUsd: 10,
    costUsd: 0,
    attempts: 0,
  };
}

function translate(key: string, vars?: Record<string, string>) {
  let text = copy[key] ?? key;
  for (const [name, value] of Object.entries(vars ?? {})) text = text.replaceAll(`{${name}}`, value);
  return text;
}

const posted: Array<{ path: string; body: Record<string, unknown> }> = [];

function loadPanel() {
  const source = readFileSync(new URL('./BotGoals.tsx', import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} as { BotGoals?: React.ComponentType<Record<string, unknown>> } };
  const requireComponent = (id: string) => {
    if (id.endsWith('.css')) return {};
    if (id === 'react') return new Proxy(React, { get: (target, key) => (React as unknown as Record<PropertyKey, unknown>)[key] ?? (target as unknown as Record<PropertyKey, unknown>)[key] });
    if (id === '@/lib/i18n') return { useI18n: () => ({ t: translate }) };
    if (id === '@/lib/api') return { api: async (path: string, init?: { method?: string; body?: string }) => {
      if (init?.method === 'POST') posted.push({ path, body: JSON.parse(init.body ?? '{}') as Record<string, unknown> });
      return {};
    } };
    if (id === '@/lib/bot-goals') return localRequire('../../lib/bot-goals.ts');
    if (id === './BotGoalStackControls' || id === './BotGoalStackControls.tsx') {
      const controls = ts.transpileModule(readFileSync(new URL('./BotGoalStackControls.tsx', import.meta.url), 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
      }).outputText;
      const module = { exports: {} as { BotGoalStackControls?: React.ComponentType<Record<string, unknown>>; GoalAlias?: React.ComponentType<Record<string, unknown>> } };
      new Function('require', 'module', 'exports', controls)(requireComponent, module, module.exports);
      return module.exports;
    }
    return localRequire(id);
  };
  new Function('require', 'module', 'exports', compiled)(requireComponent, mod, mod.exports);
  return mod.exports.BotGoals!;
}

let BotGoals = loadPanel();

function render(goals: ReturnType<typeof goal>[]) {
  return renderToStaticMarkup(React.createElement(BotGoals, {
    botId: 'bot-a',
    sessionId: 'sess-current',
    initialSnapshot: { goals, settings },
  }));
}

test('two running goals render the progress panel', () => {
  const html = render([
    goal('g-1', 'Fix login', 'running'),
    goal('g-2', 'Watch deployment', 'waiting'),
  ]);
  assert.match(html, /目标与进展 \(2\)/);
  assert.match(html, /Fix login/);
  assert.match(html, /Watch deployment/);
});

test('completed goals stay out of the list and the count [AC:bot-goals-panel-rules#AC-4]', () => {
  const html = render([
    goal('g-1', 'Fix login', 'running'),
    goal('g-2', 'Watch deployment', 'waiting'),
    goal('g-3', 'Ship notes', 'completed'),
  ]);
  assert.match(html, /目标与进展 \(2\)/);
  assert.match(html, /Fix login/);
  assert.match(html, /Watch deployment/);
  assert.equal(html.includes('Ship notes'), false);
  assert.equal(html.includes('已完成'), false);
});

test('fewer than two in-progress goals hide the panel even when old goals remain [AC:bot-goals-panel-rules#AC-5]', () => {
  const one = render([
    goal('g-1', 'Fix login', 'running'),
    goal('g-2', 'Ship notes', 'completed'),
    goal('g-3', 'Restore backup', 'failed'),
    goal('g-4', 'Retire job', 'cancelled'),
  ]);
  assert.equal(one, '');
  const none = render([
    goal('g-2', 'Ship notes', 'completed'),
    goal('g-3', 'Restore backup', 'failed'),
    goal('g-4', 'Retire job', 'cancelled'),
  ]);
  assert.equal(none, '');
  assert.equal(render([]), '');
});

test('at least two in-progress goals are listed alone and the count matches [AC:bot-goals-panel-rules#AC-6]', () => {
  const html = render([
    goal('g-q', 'Queue the rollout', 'queued'),
    goal('g-r', 'Fix login', 'running'),
    goal('g-w', 'Watch deployment', 'waiting'),
    goal('g-b', 'Need a decision', 'blocked'),
    goal('g-p', 'Hold the migration', 'paused'),
    goal('g-c', 'Ship notes', 'completed'),
    goal('g-f', 'Restore backup', 'failed'),
    goal('g-x', 'Retire job', 'cancelled'),
  ]);
  assert.match(html, /目标与进展 \(5\)/);
  for (const title of ['Queue the rollout', 'Fix login', 'Watch deployment', 'Need a decision', 'Hold the migration']) {
    assert.match(html, new RegExp(title));
  }
  for (const title of ['Ship notes', 'Restore backup', 'Retire job']) {
    assert.equal(html.includes(title), false, title);
  }
  assert.match(html, /已阻塞/);
  assert.match(html, /已暂停/);
  assert.equal(html.includes('已完成'), false);
  assert.equal(html.includes('失败'), false);
  assert.equal(html.includes('已取消'), false);
});

test('the panel follows the in-progress count without a reload [AC:bot-goals-panel-rules#AC-7]', () => {
  const running = goal('g-r', 'Fix login', 'running');
  const queued = goal('g-q', 'Queue the rollout', 'queued');
  const done = goal('g-c', 'Ship notes', 'completed');
  assert.equal(render([running, done]), '');
  const shown = render([running, queued, done]);
  assert.match(shown, /目标与进展 \(2\)/);
  assert.match(shown, /Fix login/);
  assert.match(shown, /Queue the rollout/);
  assert.equal(shown.includes('Ship notes'), false);
  assert.equal(render([done, queued]), '');
  assert.match(render([running, queued]), /目标与进展 \(2\)/);
  assert.equal(render([running]), '');
});

test('only blocked goals need an independent actionable card [AC:bot-goal-lifecycle-boundaries#AC-3]', () => {
 const html=render([goal('review','Review result','pending_review')]);
 assert.equal(html, '');
 assert.doesNotMatch(html,/data-testid="bot-goals"/);
 assert.match(render([goal('blocked','Budget stop','blocked')]),/bot-goal-extend-blocked/);
 assert.doesNotMatch(render([goal('running','Work','running')]),/bot-goal-attention/);
});

test('unverified results do not ask for manual review [AC:quiet-goal-results#AC-1]', () => {
  assert.equal(render([goal('old', 'Old result', 'pending_review')]), '');
  const html = render([goal('old', 'Old result', 'pending_review'), goal('a', 'Active A', 'running'), goal('b', 'Active B', 'waiting')]);
  assert.match(html, /目标与进展 \(2\)/);
  assert.doesNotMatch(html, /Old result|核对完成|打回/);
});

test('actual blockers retain their reason and controls [AC:quiet-goal-results#AC-4]', () => {
  const html = render([{...goal('limit', 'Task', 'blocked'), blockedReason: 'Goal budget exhausted'}]);
  assert.match(html, /Goal budget exhausted/);
  assert.match(html, /bot-goal-extend-limit/);
  assert.match(html, /恢复/);
});

type HookHarness = {
  begin(): void;
  useState<T>(init: T | (() => T)): [T, (value: T | ((prev: T) => T)) => void];
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
  useRef<T>(value: T): { current: T };
  flushEffects(): void;
  unmount(): void;
};

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  return prev.some((value, idx) => !Object.is(value, next[idx]));
}

function createHookHarness(): HookHarness {
  const slots: unknown[] = [];
  const effectDeps = new Map<number, readonly unknown[] | undefined>();
  const effectCleanups = new Map<number, () => void>();
  const pendingEffects: Array<{ index: number; effect: () => void | (() => void) }> = [];
  let cursor = 0;
  return {
    begin() {
      cursor = 0;
    },
    useState(init) {
      const index = cursor++;
      if (!Object.hasOwn(slots, index)) {
        slots[index] = typeof init === 'function' ? (init as () => unknown)() : init;
      }
      return [
        slots[index] as never,
        (value) => {
          slots[index] = typeof value === 'function' ? (value as (prev: unknown) => unknown)(slots[index]) : value;
        },
      ];
    },
    useEffect(effect, deps) {
      const index = cursor++;
      if (!effectDeps.has(index) || depsChanged(effectDeps.get(index), deps)) {
        effectDeps.set(index, deps);
        pendingEffects.push({ index, effect });
      }
    },
    useRef(value) {
      const index = cursor++;
      if (!Object.hasOwn(slots, index)) slots[index] = { current: value };
      return slots[index] as { current: typeof value };
    },
    flushEffects() {
      for (const item of pendingEffects.splice(0)) {
        effectCleanups.get(item.index)?.();
        effectCleanups.delete(item.index);
        const cleanup = item.effect();
        if (typeof cleanup === 'function') effectCleanups.set(item.index, cleanup);
      }
    },
    unmount() {
      for (const cleanup of effectCleanups.values()) cleanup();
      effectCleanups.clear();
    },
  };
}

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readonly url: string;
  readonly listeners = new Map<string, Set<(event: Event) => void>>();
  closed = false;

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: (event: Event) => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: Event) => void) {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, payload: unknown) {
    const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const event = { type, data } as unknown as Event;
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }

  close() {
    this.closed = true;
  }
}

function createFakeWindow() {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  return {
    listeners,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener(type: string, listener: (event: Event) => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: (event: Event) => void) {
      listeners.get(type)?.delete(listener);
    },
    dispatchEvent(event: { type: string; detail?: unknown }) {
      for (const listener of [...(listeners.get(event.type) ?? [])]) {
        listener(event as unknown as Event);
      }
    },
  };
}

type GoalsExports = {
  BotGoals: (props: Record<string, unknown>) => React.ReactElement | null;
  BotGoalsCompactBar: (props: Record<string, unknown>) => React.ReactElement | null;
  botGoalsEventsUrl: (botId: string, sessionId?: string) => string;
};

function loadGoalsExports(options?: {
  apiImpl?: (path: string, init?: { method?: string; body?: string; signal?: AbortSignal }) => Promise<unknown>;
  hookSlot?: { current: HookHarness | null };
}): GoalsExports {
  const source = readFileSync(new URL('./BotGoals.tsx', import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText;
  const hookSlot = options?.hookSlot ?? { current: null };
  const reactMod = new Proxy(React, {
    get(target, key) {
      if (key === 'useState') {
        return (...args: unknown[]) =>
          hookSlot.current ? hookSlot.current.useState(args[0] as never) : React.useState(args[0] as never);
      }
      if (key === 'useEffect') {
        return (...args: unknown[]) =>
          hookSlot.current
            ? hookSlot.current.useEffect(args[0] as () => void | (() => void), args[1] as readonly unknown[] | undefined)
            : React.useEffect(args[0] as () => void | (() => void), args[1] as unknown[]);
      }
      if (key === 'useRef') {
        return (...args: unknown[]) =>
          hookSlot.current ? hookSlot.current.useRef(args[0]) : React.useRef(args[0]);
      }
      const value = (target as unknown as Record<PropertyKey, unknown>)[key];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const mod = { exports: {} as Partial<GoalsExports> };
  const requireComponent = (id: string) => {
    if (id.endsWith('.css')) return {};
    if (id === 'react') return reactMod;
    if (id === '@/lib/i18n') return { useI18n: () => ({ t: translate }) };
    if (id === '@/lib/api') {
      return { api: options?.apiImpl ?? (async () => ({})) };
    }
    if (id === '@/lib/bot-goals') return localRequire('../../lib/bot-goals.ts');
    if (id === './BotGoalStackControls' || id === './BotGoalStackControls.tsx') {
      const controls = ts.transpileModule(readFileSync(new URL('./BotGoalStackControls.tsx', import.meta.url), 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
      }).outputText;
      const ctrlMod = { exports: {} as Record<string, unknown> };
      new Function('require', 'module', 'exports', controls)(requireComponent, ctrlMod, ctrlMod.exports);
      return ctrlMod.exports;
    }
    return localRequire(id);
  };
  new Function('require', 'module', 'exports', compiled)(requireComponent, mod, mod.exports);
  return mod.exports as GoalsExports;
}

function mountWithHooks(
  hookSlot: { current: HookHarness | null },
  renderFn: () => React.ReactElement | null,
) {
  const hooks = createHookHarness();
  const view = {
    tree: null as React.ReactElement | null,
    html: '',
    redraw() {
      hooks.begin();
      hookSlot.current = hooks;
      try {
        this.tree = renderFn();
      } finally {
        hookSlot.current = null;
      }
      hooks.flushEffects();
      this.html = this.tree ? renderToStaticMarkup(this.tree) : '';
      return this.html;
    },
    unmount() {
      hooks.unmount();
    },
  };
  view.redraw();
  return view;
}

async function flushMicrotasks(turns = 8) {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

function findNode(node: unknown, match: (props: Record<string, unknown>) => boolean): Record<string, unknown> | null {
  if (!node || typeof node !== 'object') return null;
  const element = node as { props?: Record<string, unknown> };
  if (element.props && match(element.props)) return element.props;
  const children = element.props?.children;
  const list = Array.isArray(children) ? children : children == null ? [] : [children];
  for (const child of list) {
    const found = findNode(child, match);
    if (found) return found;
  }
  return null;
}

test('SSE goals_snapshot and goals_changed refresh BotGoals immediately and clean up on unmount [AC:realtime-agent-v2#AC-5]', async () => {
  const prevEventSource = (globalThis as Record<string, unknown>).EventSource;
  const prevWindow = (globalThis as Record<string, unknown>).window;
  FakeEventSource.instances = [];
  const fakeWindow = createFakeWindow();
  (globalThis as Record<string, unknown>).EventSource = FakeEventSource;
  (globalThis as Record<string, unknown>).window = fakeWindow;

  let resolveInitialFetch!: (value: unknown) => void;
  const initialFetch = new Promise((resolve) => {
    resolveInitialFetch = resolve;
  });

  const hookSlot: { current: HookHarness | null } = { current: null };
  const { BotGoals: LiveBotGoals, botGoalsEventsUrl } = loadGoalsExports({
    hookSlot,
    apiImpl: async () => initialFetch,
  });

  assert.equal(botGoalsEventsUrl('bot-a', 'sess-current'), '/api/bots/bot-a/goals/events?sessionId=sess-current');
  assert.equal(botGoalsEventsUrl('bot/1', 'sess a?b'), '/api/bots/bot%2F1/goals/events?sessionId=sess%20a%3Fb');
  assert.equal(botGoalsEventsUrl('bot-a', '   '), '/api/bots/bot-a/goals/events');
  assert.equal(botGoalsEventsUrl('bot-a'), '/api/bots/bot-a/goals/events');

  const view = mountWithHooks(hookSlot, () =>
    LiveBotGoals({ botId: 'bot-a', sessionId: 'sess-current', initialSnapshot: null }),
  );
  try {
    assert.equal(view.html, '');
    assert.equal(FakeEventSource.instances.length, 1);
    const source = FakeEventSource.instances[0]!;
    assert.equal(source.url, '/api/bots/bot-a/goals/events?sessionId=sess-current');
    assert.equal(source.listeners.get('goals_snapshot')?.size, 1);
    assert.equal(source.listeners.get('goals_changed')?.size, 1);

    // Emit goals_snapshot BEFORE initial HTTP fetch completes — updates immediately without waiting for 5s poll
    source.emit('goals_snapshot', {
      goals: [
        goal('g-1', 'Fix login', 'running'),
        goal('g-2', 'Watch deployment', 'waiting'),
      ],
    });
    const afterSnapshot = view.redraw();
    assert.match(afterSnapshot, /目标与进展 \(2\)/);
    assert.match(afterSnapshot, /Fix login/);
    assert.match(afterSnapshot, /Watch deployment/);

    // Late stale HTTP response must NOT overwrite newer SSE snapshot
    resolveInitialFetch({ goals: [], settings });
    await flushMicrotasks();
    const afterStaleHttp = view.redraw();
    assert.match(afterStaleHttp, /目标与进展 \(2\)/);

    // Emit goals_changed — g-1 completes, g-2 becomes blocked
    source.emit('goals_changed', {
      goals: [
        goal('g-1', 'Fix login', 'completed'),
        { ...goal('g-2', 'Watch deployment', 'blocked'), blockedReason: 'Waiting on approval' },
      ],
    });
    const afterChanged = view.redraw();
    assert.match(afterChanged, /data-testid="bot-goal-attention"/);
    assert.match(afterChanged, /Watch deployment/);
    assert.match(afterChanged, /Waiting on approval/);
    assert.equal(afterChanged.includes('Fix login'), false);

    // Malformed SSE payload is ignored cleanly without clearing current goals
    source.emit('goals_changed', 'not-valid-json');
    source.emit('goals_changed', { goals: 'not-an-array' });
    assert.match(view.redraw(), /Watch deployment/);

    view.unmount();
    assert.equal(source.closed, true);
    assert.equal(source.listeners.get('goals_snapshot')?.size ?? 0, 0);
    assert.equal(source.listeners.get('goals_changed')?.size ?? 0, 0);
  } finally {
    view.unmount();
    (globalThis as Record<string, unknown>).EventSource = prevEventSource;
    (globalThis as Record<string, unknown>).window = prevWindow;
  }
});

test('BotGoalsCompactBar receives live SSE updates and cleans up EventSource on unmount [AC:realtime-agent-v2#AC-5]', async () => {
  const prevEventSource = (globalThis as Record<string, unknown>).EventSource;
  const prevWindow = (globalThis as Record<string, unknown>).window;
  FakeEventSource.instances = [];
  const fakeWindow = createFakeWindow();
  (globalThis as Record<string, unknown>).EventSource = FakeEventSource;
  (globalThis as Record<string, unknown>).window = fakeWindow;

  const pendingFetch = new Promise(() => {});
  const hookSlot: { current: HookHarness | null } = { current: null };
  const { BotGoalsCompactBar } = loadGoalsExports({
    hookSlot,
    apiImpl: async () => pendingFetch,
  });

  const view = mountWithHooks(hookSlot, () =>
    BotGoalsCompactBar({ botId: 'bot-a', sessionId: 'sess-current', initialSnapshot: null }),
  );
  try {
    assert.equal(view.html, '');
    assert.equal(FakeEventSource.instances.length, 1);
    const source = FakeEventSource.instances[0]!;
    assert.equal(source.url, '/api/bots/bot-a/goals/events?sessionId=sess-current');

    source.emit('goals_snapshot', {
      goals: [goal('g-1', 'Sync repo', 'running')],
    });
    const oneRunning = view.redraw();
    assert.match(oneRunning, /data-testid="bot-goals-compact"/);
    assert.match(oneRunning, /目标与进展 \(1\)/);
    assert.match(oneRunning, /Sync repo/);
    assert.doesNotMatch(oneRunning, /<details[^>]*\bopen\b/);

    source.emit('goals_changed', {
      goals: [{ ...goal('g-1', 'Sync repo', 'blocked'), blockedReason: 'Needs confirmation' }],
    });
    const blockedHtml = view.redraw();
    assert.match(blockedHtml, /<details[^>]*\bopen(?:=""|(?=\s|>))/);
    assert.match(blockedHtml, /Needs confirmation/);
    assert.match(blockedHtml, /恢复/);

    source.emit('goals_changed', {
      goals: [goal('g-1', 'Sync repo', 'completed')],
    });
    assert.equal(view.redraw(), '');

    view.unmount();
    assert.equal(source.closed, true);
  } finally {
    view.unmount();
    (globalThis as Record<string, unknown>).EventSource = prevEventSource;
    (globalThis as Record<string, unknown>).window = prevWindow;
  }
});

test('falls back to HTTP poll and ppeng-bot-goals-changed when EventSource is unavailable or throws [AC:realtime-agent-v2#AC-5]', async () => {
  const prevEventSource = (globalThis as Record<string, unknown>).EventSource;
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const fakeWindow = createFakeWindow();
  (globalThis as Record<string, unknown>).EventSource = undefined;
  (globalThis as Record<string, unknown>).window = fakeWindow;

  let responseGoals = [goal('g-1', 'Initial task', 'running')];
  const fetchedUrls: string[] = [];
  const hookSlot: { current: HookHarness | null } = { current: null };
  const { BotGoalsCompactBar } = loadGoalsExports({
    hookSlot,
    apiImpl: async (path) => {
      fetchedUrls.push(path);
      return { goals: responseGoals, settings };
    },
  });

  const view = mountWithHooks(hookSlot, () =>
    BotGoalsCompactBar({ botId: 'bot-a', sessionId: 'sess-current', initialSnapshot: null }),
  );
  try {
    await flushMicrotasks();
    const initialHtml = view.redraw();
    assert.equal(fetchedUrls.length, 1);
    assert.equal(fetchedUrls[0], '/api/bots/bot-a/goals?sessionId=sess-current');
    assert.match(initialHtml, /目标与进展 \(1\)/);
    assert.match(initialHtml, /Initial task/);

    responseGoals = [
      goal('g-1', 'Initial task', 'running'),
      goal('g-2', 'Follow-up check', 'waiting'),
    ];
    fakeWindow.dispatchEvent({ type: 'ppeng-bot-goals-changed', detail: { sessionId: 'sess-current' } });
    await flushMicrotasks();
    const updatedHtml = view.redraw();
    assert.equal(fetchedUrls.length, 2);
    assert.match(updatedHtml, /目标与进展 \(2\)/);
    assert.match(updatedHtml, /Follow-up check/);

    view.unmount();
    assert.equal(fakeWindow.listeners.get('ppeng-bot-goals-changed')?.size ?? 0, 0);
  } finally {
    view.unmount();
  }

  // Also verify graceful fallback when EventSource constructor throws
  (globalThis as Record<string, unknown>).EventSource = class ThrowingEventSource {
    constructor() {
      throw new Error('SSE disabled');
    }
  };
  const hookSlot2: { current: HookHarness | null } = { current: null };
  const { BotGoalsCompactBar: CompactAfterThrow } = loadGoalsExports({
    hookSlot: hookSlot2,
    apiImpl: async () => ({ goals: [goal('g-9', 'Fallback task', 'waiting')], settings }),
  });
  const view2 = mountWithHooks(hookSlot2, () =>
    CompactAfterThrow({ botId: 'bot-a', sessionId: 'sess-current', initialSnapshot: null }),
  );
  try {
    await flushMicrotasks();
    const fallbackHtml = view2.redraw();
    assert.match(fallbackHtml, /目标与进展 \(1\)/);
    assert.match(fallbackHtml, /Fallback task/);
  } finally {
    view2.unmount();
    (globalThis as Record<string, unknown>).EventSource = prevEventSource;
    (globalThis as Record<string, unknown>).window = prevWindow;
  }
});

test('BotGoalsCompactBar default visibility, blocked auto-open, non-debug surface, and basic actions [AC:realtime-agent-v2#AC-5]', async () => {
  const actionsPosted: Array<{ path: string; method?: string; body: Record<string, unknown> }> = [];
  const hookSlot: { current: HookHarness | null } = { current: null };
  const { BotGoalsCompactBar } = loadGoalsExports({
    hookSlot,
    apiImpl: async (path, init) => {
      if (init?.method === 'POST') {
        actionsPosted.push({ path, method: init.method, body: JSON.parse(init.body ?? '{}') as Record<string, unknown> });
        return {};
      }
      return { goals: [goal('g-1', 'Single running', 'running')], settings };
    },
  });

  const renderCompact = (goals: ReturnType<typeof goal>[]) =>
    renderToStaticMarkup(React.createElement(BotGoalsCompactBar, {
      botId: 'bot-a',
      sessionId: 'sess-current',
      initialSnapshot: { goals, settings },
    }));

  // 0 in-progress goals or only terminal goals -> hidden
  assert.equal(renderCompact([]), '');
  assert.equal(
    renderCompact([
      goal('g-c', 'Done', 'completed'),
      goal('g-f', 'Failed', 'failed'),
      goal('g-x', 'Cancelled', 'cancelled'),
      goal('g-r', 'Review', 'pending_review'),
    ]),
    '',
  );

  // Even a SINGLE running or waiting goal is visible in compact bar (unlike debug BotGoals which hides < 2)
  for (const status of ['running', 'waiting'] as const) {
    const singleGoals = [goal('g-1', `Single ${status}`, status)];
    assert.equal(render(singleGoals), '');
    const html = renderCompact(singleGoals);
    assert.match(html, /data-testid="bot-goals-compact"/);
    assert.match(html, /class="bot-goals bot-goals--compact"/);
    assert.match(html, /目标与进展 \(1\)/);
    assert.match(html, new RegExp(`Single ${status}`));
    assert.doesNotMatch(html, /<details[^>]*\bopen\b/);
    // Must NOT include debug settings, budget/concurrency inputs, extend limits, or stack controls
    assert.doesNotMatch(html, /bot-goals__settings|目标设置|并发上限|bot-goal-extend-|bot-goal-stack-|bot-goal-replace-|bot-goal-steer-toggle-|bot-goals__usage/);
    assert.match(html, /暂停/);
    assert.match(html, /取消/);
  }

  // Opens automatically when an active goal is blocked or paused
  const blockedHtml = renderCompact([
    goal('g-1', 'Active work', 'running'),
    { ...goal('g-2', 'Blocked work', 'blocked'), blockedReason: 'Policy approval required' },
  ]);
  assert.match(blockedHtml, /<details[^>]*\bopen(?:=""|(?=\s|>))/);
  assert.match(blockedHtml, /目标与进展 \(2\)/);
  assert.match(blockedHtml, /Policy approval required/);
  assert.match(blockedHtml, /恢复/);
  assert.doesNotMatch(blockedHtml, /bot-goals__settings|bot-goal-extend-|bot-goal-stack-/);

  const pausedHtml = renderCompact([goal('g-p', 'Paused work', 'paused')]);
  assert.match(pausedHtml, /<details[^>]*\bopen(?:=""|(?=\s|>))/);
  assert.match(pausedHtml, /目标与进展 \(1\)/);

  // Basic action button invokes POST /actions through runGoalMutation
  const prevWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = createFakeWindow();
  const view = mountWithHooks(hookSlot, () =>
    BotGoalsCompactBar({
      botId: 'bot-a',
      sessionId: 'sess-current',
      initialSnapshot: { goals: [goal('g-1', 'Single running', 'running')], settings },
    }),
  );
  try {
    const cardProps = findNode(view.tree, (props) => (props.goal as { id?: string } | undefined)?.id === 'g-1');
    assert.ok(cardProps);
    (cardProps.onAction as (action: 'pause' | 'resume' | 'cancel') => void)('pause');
    await flushMicrotasks();
    assert.deepEqual(actionsPosted, [
      {
        path: '/api/bots/bot-a/goals/g-1/actions',
        method: 'POST',
        body: { sessionId: 'sess-current', action: 'pause' },
      },
    ]);
  } finally {
    view.unmount();
    (globalThis as Record<string, unknown>).window = prevWindow;
  }
});
