import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { translate } from '../../../lib/i18n/t.ts';
import type { Messages } from '../../../lib/i18n/messages/types.ts';
import { en } from '../../../lib/i18n/messages/en/index.ts';
import { zh } from '../../../lib/i18n/messages/zh/index.ts';
import type {
  ImChannelKind,
  ImChannelRecord,
  ImCreateChannelInput,
  ImEventPage,
  ImEventRecord,
  ImPostEventInput,
  ImSharedMemoryRecord,
  ImTopicStatus,
  ImTriageItem,
} from '../../../lib/stage-a-bridge-types.ts';

const AC = '[AC:stage-a-web-console-ui#AC-2] ';
const localRequire = createRequire(import.meta.url);
const appRoot = new URL('../../../', import.meta.url);

// ---- in-memory bridge ----

const NOW = '2026-12-24T00:00:00.000Z';

function channel(id: string, title: string, kind: ImChannelKind, extra: Partial<ImChannelRecord> = {}): ImChannelRecord {
  return { id, kind, title, ownerId: 'u1', topicStatus: 'open', createdAt: NOW, updatedAt: NOW, ...extra };
}

function event(channelId: string, seq: number, body: string, extra: Partial<ImEventRecord> = {}): ImEventRecord {
  return {
    id: `${channelId}_e${seq}`, channelId, seq, idempotencyKey: `${channelId}_${seq}`, senderId: `sender-${seq}`,
    senderKind: 'human', kind: 'text', visibility: 'public', body, createdAt: NOW, ...extra,
  };
}

interface Seed {
  channels?: ImChannelRecord[];
  triage?: ImTriageItem[];
  events?: ImEventRecord[];
  fetchImEventsPage?: (channelId: string, afterSeq?: number) => ImEventPage;
}

function fakeBridge(seed: Seed) {
  const channels = [...(seed.channels ?? [])];
  const events = [...(seed.events ?? [])];
  const memories: ImSharedMemoryRecord[] = [];
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const failing = new Set<string>();
  const defaultEventsPage = (id: string, afterSeq?: number): ImEventPage => {
    const matched = events.filter(item => item.channelId === id && item.seq > (afterSeq ?? 0));
    const nextSeq = Math.max(afterSeq ?? 0, ...matched.map(item => item.seq));
    return { events: matched, nextSeq, hasMore: false };
  };
  const impl = {
    fetchImChannels: () => channels.map(item => ({ ...item })),
    fetchImTriage: () => [...(seed.triage ?? [])],
    createImChannel: (input: ImCreateChannelInput) => {
      const extra: Partial<ImChannelRecord> = {};
      if (input.spaceId) extra.spaceId = input.spaceId;
      if (input.parentChannelId) extra.parentChannelId = input.parentChannelId;
      const created = channel(`ch_new${channels.length}`, input.title, input.kind, extra);
      channels.push(created);
      return { ...created };
    },
    updateImChannelStatus: (id: string, topicStatus: ImTopicStatus) => {
      const index = channels.findIndex(item => item.id === id);
      channels[index] = { ...channels[index]!, topicStatus };
      return { ...channels[index]! };
    },
    fetchImEventsPage: (id: string, afterSeq?: number): ImEventPage =>
      seed.fetchImEventsPage ? seed.fetchImEventsPage(id, afterSeq) : defaultEventsPage(id, afterSeq),
    fetchImEvents: (id: string, afterSeq?: number) =>
      (seed.fetchImEventsPage ? seed.fetchImEventsPage(id, afterSeq) : defaultEventsPage(id, afterSeq)).events,
    postImEvent: (id: string, input: ImPostEventInput) => {
      const seq = events.filter(item => item.channelId === id).length + 1;
      const posted = event(id, seq, input.body, { kind: input.kind ?? 'text' });
      events.push(posted);
      return { event: posted, deduped: false };
    },
    fetchImMemories: (id: string) => memories.filter(item => item.scopeId === id),
    upsertImMemory: (id: string, input: Pick<ImSharedMemoryRecord, 'scopeKind' | 'key' | 'value'>) => {
      const saved: ImSharedMemoryRecord = {
        ...input, id: `m${memories.length}`, principalId: 'u1', scopeId: id,
        verificationState: 'unverified', authorId: 'u1', updatedAt: NOW,
      };
      memories.push(saved);
      return saved;
    },
  };
  const api: Record<string, unknown> = {
    filterChannelsByKind: (list: ImChannelRecord[], kind: string) => list.filter(item => kind === 'all' || item.kind === kind),
  };
  for (const [name, run] of Object.entries(impl)) {
    api[name] = async (...args: unknown[]) => {
      calls.push({ name, args });
      if (failing.has(name)) throw new Error('offline');
      return (run as (...input: unknown[]) => unknown)(...args);
    };
  }
  const argsOf = (name: string) => calls.filter(call => call.name === name).map(call => call.args);
  return { api, events, failing, argsOf };
}

// ---- tiny hook runtime ----

interface Slot {
  value?: unknown;
  deps?: readonly unknown[];
  cleanup?: () => void;
  set?: (next: unknown) => void;
}

type Elem = React.ReactElement<Record<string, unknown>>;

function changed(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined) {
  return !prev || !next || prev.length !== next.length || next.some((item, i) => !Object.is(item, prev[i]));
}

function createRuntime() {
  const instances = new Map<string, Slot[]>();
  let slots: Slot[] = [];
  let path = '';
  let cursor = 0;
  let dirty = false;
  let seen = new Set<string>();
  let effects: Array<() => void> = [];

  const slot = () => (slots[cursor++] ??= {});
  const useState = (init: unknown) => {
    const cell = slot();
    if (!cell.set) {
      cell.value = typeof init === 'function' ? (init as () => unknown)() : init;
      cell.set = (next: unknown) => {
        const value = typeof next === 'function' ? (next as (prev: unknown) => unknown)(cell.value) : next;
        if (!Object.is(value, cell.value)) dirty = true;
        cell.value = value;
      };
    }
    return [cell.value, cell.set];
  };
  const useMemo = (make: () => unknown, deps?: readonly unknown[]) => {
    const cell = slot();
    if (changed(cell.deps, deps)) {
      cell.value = make();
      cell.deps = deps;
    }
    return cell.value;
  };
  const useEffect = (fn: () => unknown, deps?: readonly unknown[]) => {
    const cell = slot();
    if (!changed(cell.deps, deps)) return;
    cell.deps = deps;
    effects.push(() => {
      cell.cleanup?.();
      const cleanup = fn();
      cell.cleanup = typeof cleanup === 'function' ? (cleanup as () => void) : undefined;
    });
  };
  const hooks: Record<string, unknown> = {
    useState,
    useMemo,
    useEffect,
    useLayoutEffect: useEffect,
    useRef: (init: unknown) => useMemo(() => ({ current: init }), []),
    useCallback: (fn: unknown, deps: readonly unknown[]) => useMemo(() => fn, deps),
    useId: () => useMemo(() => `id:${path}:${cursor}`, []),
  };
  const react = new Proxy(React, {
    get: (target, key, receiver) => (typeof key === 'string' && key in hooks ? hooks[key] : Reflect.get(target, key, receiver)),
  });

  function expand(node: React.ReactNode, at: string): React.ReactNode {
    if (Array.isArray(node)) {
      return node.map((child, i) => expand(child, `${at}/${React.isValidElement(child) && child.key != null ? child.key : i}`));
    }
    if (!React.isValidElement(node)) return node;
    const element = node as Elem;
    if (typeof element.type === 'function') {
      const id = `${at}/${element.type.name}:${element.key ?? ''}`;
      seen.add(id);
      let own = instances.get(id);
      if (!own) instances.set(id, (own = []));
      slots = own;
      path = id;
      cursor = 0;
      const output = (element.type as (props: unknown) => React.ReactNode)(element.props);
      return React.createElement(React.Fragment, { key: element.key }, expand(output, id));
    }
    if (element.props.children === undefined) return element;
    const tag = typeof element.type === 'string' ? element.type : 'fragment';
    const children = expand(element.props.children as React.ReactNode, `${at}/${tag}`);
    return Array.isArray(children)
      ? React.cloneElement(element, undefined, ...children)
      : React.cloneElement(element, undefined, children);
  }

  function render(root: React.ReactElement): React.ReactNode {
    for (let pass = 0; pass < 25; pass += 1) {
      dirty = false;
      seen = new Set();
      effects = [];
      const tree = expand(root, 'root');
      for (const [id, own] of instances) {
        if (seen.has(id)) continue;
        for (const cell of own) cell.cleanup?.();
        instances.delete(id);
      }
      for (const run of effects) run();
      if (!dirty) return tree;
    }
    throw new Error('render did not settle');
  }

  return { react, render };
}

// ---- mount ----

function resolveFile(spec: string, from: URL): URL {
  const base = spec.startsWith('@/') ? new URL(spec.slice(2), appRoot) : new URL(spec, from);
  for (const suffix of ['', '.tsx', '.ts', '/index.ts', '/index.tsx']) {
    const candidate = new URL(base.href + suffix);
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  throw new Error(`cannot resolve ${spec} from ${fileURLToPath(from)}`);
}

interface PaneProps {
  selectedChannelId?: string | null;
  onSelectChannel?: (channel: ImChannelRecord) => void;
  refreshSignal?: number;
}

function walk(node: React.ReactNode, visit: (el: Elem) => void) {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  if (!React.isValidElement(node)) return;
  visit(node as Elem);
  walk((node as Elem).props.children as React.ReactNode, visit);
}

function textOf(node: React.ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (React.isValidElement(node)) return textOf((node as Elem).props.children as React.ReactNode);
  return '';
}

function findAll(node: React.ReactNode, match: (el: Elem) => boolean): Elem[] {
  const found: Elem[] = [];
  walk(node, el => { if (match(el)) found.push(el); });
  return found;
}

function mount(seed: Seed = {}, options: { messages?: Messages; props?: PaneProps; fail?: string[] } = {}) {
  const messages = options.messages ?? en;
  const bridge = fakeBridge(seed);
  for (const name of options.fail ?? []) bridge.failing.add(name);
  const runtime = createRuntime();
  const polls = new Set<() => unknown>();
  const tick = (run: () => unknown) => Promise.resolve().then(run).catch(() => {});
  const selected: ImChannelRecord[] = [];
  const t = (key: string, vars?: Record<string, string | number>) => translate(messages, key, vars);
  const mocks: Record<string, unknown> = {
    react: runtime.react,
    '@/lib/i18n': { useI18n: () => ({ t }) },
    '@/lib/stage-a-bridge': bridge.api,
    '@/lib/poll-timer': {
      startPollTimer: ({ run }: { run: () => unknown }) => {
        polls.add(run);
        void tick(run);
        return () => { polls.delete(run); };
      },
    },
  };
  const styles = new Proxy({}, { get: (_target, key) => String(key) });
  const modules = new Map<string, { exports: Record<string, unknown> }>();

  function load(file: URL): Record<string, unknown> {
    const cached = modules.get(file.href);
    if (cached) return cached.exports;
    const mod = { exports: {} as Record<string, unknown> };
    modules.set(file.href, mod);
    const output = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
      fileName: fileURLToPath(file),
    }).outputText;
    const req = (id: string) => {
      if (id in mocks) return mocks[id];
      if (id.endsWith('.css')) return { __esModule: true, default: styles };
      if (id.startsWith('.') || id.startsWith('@/')) return load(resolveFile(id, file));
      return localRequire(id);
    };
    new Function('require', 'module', 'exports', output)(req, mod, mod.exports);
    return mod.exports;
  }

  const Pane = load(new URL('./ImChannelPane.tsx', import.meta.url)).ImChannelPane as React.FC<PaneProps>;
  assert.ok(Pane, 'ImChannelPane named export missing');
  let props: PaneProps = { onSelectChannel: item => selected.push(item), ...options.props };
  let tree: React.ReactNode = null;
  const render = () => { tree = runtime.render(React.createElement(Pane, props)); };
  const settle = async () => {
    for (let i = 0; i < 6; i += 1) {
      await new Promise(resolve => setImmediate(resolve));
      render();
    }
  };

  const one = (what: string, match: (el: Elem) => boolean) => {
    const found = findAll(tree, match);
    assert.equal(found.length, 1, `expected exactly one ${what}, got ${found.length}`);
    return found[0]!;
  };
  const buttons = (match: (el: Elem) => boolean) => findAll(tree, el => el.type === 'button' && match(el));
  const field = (key: string) => one(`field ${key}`, el => el.props['aria-label'] === t(key));
  const app = {
    t,
    bridge,
    selected,
    settle,
    buttons,
    field,
    html: () => renderToStaticMarkup(tree as React.ReactElement),
    async setProps(next: PaneProps) {
      props = { ...props, ...next };
      render();
      await settle();
    },
    async poll() {
      await Promise.all([...polls].map(tick));
      await settle();
    },
    named: (key: string) => buttons(el => textOf(el) === t(key)),
    channelButtons: (title: string) => buttons(el => el.props['aria-pressed'] !== undefined && textOf(el).includes(title)),
    async click(element: Elem | undefined) {
      assert.ok(element, 'button to click is missing');
      (element.props.onClick as (e: unknown) => void)({ preventDefault() {} });
      render();
      await settle();
    },
    async type(key: string, value: string) {
      (field(key).props.onChange as (e: unknown) => void)({ target: { value } });
      render();
    },
    submitButton(key: string) {
      return one(`submit button ${key}`, el => el.type === 'button' && textOf(el) === t(key));
    },
    async submit(labelKey: string) {
      const form = one(`form with ${labelKey}`, el => el.type === 'form' && findAll(el, child => child.props['aria-label'] === t(labelKey)).length > 0);
      let prevented = false;
      (form.props.onSubmit as (e: unknown) => void)({ preventDefault() { prevented = true; } });
      assert.ok(prevented, 'onSubmit must call preventDefault');
      render();
      await settle();
    },
    heading: () => findAll(tree, el => el.type === 'h3').map(textOf),
    alerts: () => findAll(tree, el => el.props.role === 'alert').map(textOf).join('\n'),
    async open(title: string) {
      await app.click(app.channelButtons(title)[0]);
    },
  };
  render();
  return app;
}

function count(haystack: string, needle: string) {
  return haystack.split(needle).length - 1;
}

const isPressed = (el: Elem | undefined) => String(el?.props['aria-pressed']) === 'true';

// ---- tests ----

test(`${AC}shows loading, then empty guidance, in en and zh`, async () => {
  for (const messages of [en, zh]) {
    const app = mount({}, { messages });
    assert.ok(app.html().includes(app.t('stageABridge.common.loading')));
    await app.settle();
    const html = app.html();
    for (const key of ['emptyChannels', 'emptyChannelsDesc', 'selectPrompt', 'emptyTriage']) {
      assert.ok(html.includes(renderToStaticMarkup(React.createElement(React.Fragment, null, app.t(`stageABridge.im.${key}`)))), key);
    }
    assert.ok(!html.includes(app.t('stageABridge.common.loading')));
  }
});

test(`${AC}creates a channel, selects it, clears the form and filters by kind`, async () => {
  const app = mount({ channels: [channel('ch_ops', 'Ops room', 'group')] });
  await app.settle();
  assert.equal(app.field('stageABridge.im.kindLabel').props.value, 'bbs_topic');
  assert.equal(app.submitButton('stageABridge.im.createButton').props.disabled, true);
  await app.type('stageABridge.im.channelTitleLabel', '   ');
  assert.equal(app.submitButton('stageABridge.im.createButton').props.disabled, true);
  await app.type('stageABridge.im.channelTitleLabel', '  Release review  ');
  assert.equal(app.submitButton('stageABridge.im.createButton').props.disabled, false);
  await app.submit('stageABridge.im.channelTitleLabel');

  const input = app.bridge.argsOf('createImChannel')[0]![0] as ImCreateChannelInput;
  assert.deepEqual([input.kind, input.title, input.spaceId, input.participantIds], ['bbs_topic', 'Release review', undefined, undefined]);
  assert.equal(app.selected.at(-1)?.title, 'Release review');
  assert.deepEqual(app.heading().filter(text => text === 'Release review'), ['Release review']);
  assert.equal(app.field('stageABridge.im.channelTitleLabel').props.value, '');
  const created = app.channelButtons('Release review')[0];
  assert.ok(isPressed(created));
  assert.match(textOf(created), /BBS topic/);
  assert.match(textOf(created), /Open/);

  await app.type('stageABridge.im.channelTitleLabel', 'Infra chat');
  await app.type('stageABridge.im.kindLabel', 'group');
  await app.type('stageABridge.im.spaceLabel', 'team-infra');
  assert.equal(app.submitButton('stageABridge.im.createButton').props.disabled, true);
  await app.type('stageABridge.im.participantsLabel', 'alice, bob');
  assert.equal(app.submitButton('stageABridge.im.createButton').props.disabled, false);
  await app.submit('stageABridge.im.channelTitleLabel');
  assert.deepEqual(app.bridge.argsOf('createImChannel')[1]![0], {
    kind: 'group',
    title: 'Infra chat',
    spaceId: 'team-infra',
    participantIds: [
      { id: 'alice', kind: 'human' },
      { id: 'bob', kind: 'human' },
    ],
  });
  assert.equal(app.field('stageABridge.im.spaceLabel').props.value, '');
  assert.equal(app.field('stageABridge.im.participantsLabel').props.value, '');

  for (const key of ['filterAll', 'kinds.dm', 'kinds.group', 'kinds.bbs_topic', 'kinds.thread', 'kinds.bot_link']) {
    const [filter] = app.named(`stageABridge.im.${key}`);
    assert.equal(filter?.props.type, 'button', key);
    assert.notEqual(filter?.props['aria-pressed'], undefined, key);
  }
  await app.click(app.named('stageABridge.im.kinds.group')[0]);
  assert.ok(isPressed(app.named('stageABridge.im.kinds.group')[0]));
  assert.equal(app.channelButtons('Ops room').length, 1);
  assert.equal(app.channelButtons('Infra chat').length, 1);
  assert.equal(app.channelButtons('Release review').length, 0);
  await app.click(app.named('stageABridge.im.filterAll')[0]);
  assert.equal(app.channelButtons('Release review').length, 1);
});

test(`${AC}resolves and reopens a topic, and offers neither for a group`, async () => {
  const app = mount({
    channels: [
      channel('ch_topic', 'Deploy topic', 'bbs_topic', { contextGraphId: 'cg_1' }),
      channel('ch_ops', 'Ops room', 'group'),
    ],
  });
  await app.settle();
  await app.open('Deploy topic');
  assert.ok(app.html().includes('Graph: cg_1'));
  for (const [button, status, label, next] of [
    ['resolveTopic', 'resolved', /Resolved/, 'reopenTopic'],
    ['reopenTopic', 'open', /Open/, 'resolveTopic'],
  ] as const) {
    await app.click(app.named(`stageABridge.im.${button}`)[0]);
    assert.deepEqual(app.bridge.argsOf('updateImChannelStatus').at(-1)!.slice(0, 2), ['ch_topic', status]);
    assert.equal(app.named(`stageABridge.im.${next}`).length, 1);
    assert.match(textOf(app.channelButtons('Deploy topic')[0]), label);
    assert.equal(app.selected.at(-1)?.topicStatus, status);
  }
  await app.open('Ops room');
  assert.deepEqual(app.heading().filter(text => text === 'Ops room'), ['Ops room']);
  assert.equal(app.named('stageABridge.im.resolveTopic').length, 0);
  assert.equal(app.named('stageABridge.im.reopenTopic').length, 0);
  assert.ok(!app.html().includes('Graph:'));
});

test(`${AC}loads events incrementally without duplicates and posts a new one`, async () => {
  const app = mount({
    channels: [channel('ch_a', 'Alpha', 'thread')],
    events: [event('ch_a', 1, 'first body'), event('ch_a', 2, 'second body', { kind: 'task_receipt' })],
  });
  await app.settle();
  await app.open('Alpha');
  for (const text of ['Incremental event stream', 'sender-1', 'sender-2', 'first body', 'second body', 'Task receipt']) {
    assert.ok(app.html().includes(text), text);
  }
  app.bridge.events.push(event('ch_a', 3, 'third body'));
  await app.poll();
  assert.deepEqual(app.bridge.argsOf('fetchImEventsPage').at(-1), ['ch_a', 2]);
  await app.poll();
  assert.deepEqual(app.bridge.argsOf('fetchImEventsPage').at(-1), ['ch_a', 3]);
  for (const body of ['first body', 'second body', 'third body']) assert.equal(count(app.html(), body), 1, body);

  assert.equal(app.submitButton('stageABridge.im.sendButton').props.disabled, true);
  await app.type('stageABridge.im.postPlaceholder', '  ship it  ');
  await app.type('stageABridge.im.eventKindLabel', 'fact_proposal');
  assert.equal(app.submitButton('stageABridge.im.sendButton').props.disabled, false);
  await app.submit('stageABridge.im.postPlaceholder');
  const [id, input] = app.bridge.argsOf('postImEvent')[0] as [string, ImPostEventInput];
  assert.deepEqual([id, input.body, input.kind], ['ch_a', 'ship it', 'fact_proposal']);
  assert.equal(app.field('stageABridge.im.postPlaceholder').props.value, '');
  assert.equal(count(app.html(), 'ship it'), 1);
});

test(`${AC}selects a channel from triage and saves a shared memory`, async () => {
  const app = mount({
    channels: [channel('ch_a', 'Alpha', 'group'), channel('ch_b', 'Beta', 'bbs_topic')],
    triage: [{ channelId: 'ch_b', event: event('ch_b', 1, 'Need sign-off', { kind: 'approval_request' }), participantId: 'u1', priority: 1, reason: 'approval_request' }],
  });
  await app.settle();
  const items = app.buttons(el => textOf(el).includes('Priority P1'));
  assert.equal(items.length, 1);
  for (const text of ['Approval request', 'Beta', 'Need sign-off']) assert.ok(textOf(items[0]).includes(text), text);
  await app.click(items[0]);
  assert.equal(app.selected.at(-1)?.id, 'ch_b');
  assert.deepEqual(app.heading().filter(text => text === 'Beta'), ['Beta']);
  assert.ok(app.html().includes('Shared memories'));
  assert.ok(app.html().includes('No shared memories recorded in this channel yet.'));

  await app.type('stageABridge.im.memoryKeyPlaceholder', 'deploy_window');
  await app.type('stageABridge.im.memoryValuePlaceholder', 'friday-evening');
  await app.submit('stageABridge.im.memoryKeyPlaceholder');
  assert.deepEqual(app.bridge.argsOf('upsertImMemory')[0], ['ch_b', { scopeKind: 'channel', key: 'deploy_window', value: 'friday-evening' }]);
  assert.match(app.html(), /deploy_window/);
  assert.match(app.html(), /friday-evening/);
  assert.ok(!app.html().includes('No shared memories recorded in this channel yet.'));
});

test(`${AC}reports load, create, post and memory failures and keeps drafts`, async () => {
  for (const messages of [en, zh]) {
    const offline = mount({}, { messages, fail: ['fetchImChannels'] });
    await offline.settle();
    assert.ok(offline.alerts().includes(offline.t('stageABridge.common.errorPrefix', { error: 'offline' })), 'load alert');
  }

  const app = mount({ channels: [channel('ch_a', 'Alpha', 'group')] });
  await app.settle();
  for (const name of ['createImChannel', 'postImEvent', 'upsertImMemory']) app.bridge.failing.add(name);
  await app.type('stageABridge.im.channelTitleLabel', 'Kept title');
  await app.type('stageABridge.im.spaceLabel', 'kept-space');
  await app.submit('stageABridge.im.channelTitleLabel');
  assert.match(app.alerts(), /Action failed: offline/);
  assert.equal(app.field('stageABridge.im.channelTitleLabel').props.value, 'Kept title');
  assert.equal(app.field('stageABridge.im.spaceLabel').props.value, 'kept-space');
  assert.equal(app.selected.length, 0);

  await app.open('Alpha');
  await app.type('stageABridge.im.postPlaceholder', 'kept draft');
  await app.submit('stageABridge.im.postPlaceholder');
  assert.match(app.alerts(), /Action failed: offline/);
  assert.equal(app.field('stageABridge.im.postPlaceholder').props.value, 'kept draft');

  await app.type('stageABridge.im.memoryKeyPlaceholder', 'kept_key');
  await app.type('stageABridge.im.memoryValuePlaceholder', 'kept value');
  await app.submit('stageABridge.im.memoryKeyPlaceholder');
  assert.match(app.alerts(), /Action failed: offline/);
  assert.equal(app.field('stageABridge.im.memoryKeyPlaceholder').props.value, 'kept_key');
  assert.equal(app.field('stageABridge.im.memoryValuePlaceholder').props.value, 'kept value');
});

test(`${AC}follows the controlled selectedChannelId`, async () => {
  const app = mount(
    {
      channels: [channel('ch_a', 'Alpha', 'group'), channel('ch_b', 'Beta', 'group')],
      events: [event('ch_a', 1, 'alpha says'), event('ch_b', 1, 'beta says')],
    },
    { props: { selectedChannelId: 'ch_b' } },
  );
  await app.settle();
  assert.ok(isPressed(app.channelButtons('Beta')[0]));
  assert.match(app.html(), /beta says/);
  assert.doesNotMatch(app.html(), /alpha says/);
  await app.setProps({ selectedChannelId: 'ch_a' });
  assert.ok(isPressed(app.channelButtons('Alpha')[0]));
  assert.ok(!isPressed(app.channelButtons('Beta')[0]));
  assert.match(app.html(), /alpha says/);
  assert.doesNotMatch(app.html(), /beta says/);
  await app.poll();
  assert.deepEqual(app.bridge.argsOf('fetchImEventsPage').at(-1), ['ch_a', 1]);
  await app.open('Beta');
  assert.equal(app.selected.at(-1)?.id, 'ch_b');
});

test(`${AC}reports a failed status change and reloads on refreshSignal`, async () => {
  const app = mount({ channels: [channel('ch_t', 'Topic', 'bbs_topic')] });
  await app.settle();
  await app.open('Topic');
  app.bridge.failing.add('updateImChannelStatus');
  await app.click(app.named('stageABridge.im.resolveTopic')[0]);
  assert.match(app.alerts(), /Action failed: offline/);
  assert.equal(app.named('stageABridge.im.resolveTopic').length, 1);
  const reads = app.bridge.argsOf('fetchImChannels').length;
  await app.setProps({ refreshSignal: 1 });
  assert.equal(app.bridge.argsOf('fetchImChannels').length, reads + 1);
});

test(`${AC}gates dm and bot_link on peer ID with kind-specific participantKind defaults`, async () => {
  const app = mount({});
  await app.settle();

  await app.type('stageABridge.im.kindLabel', 'dm');
  assert.equal(app.field('stageABridge.im.participantKindLabel').props.value, 'human');
  await app.type('stageABridge.im.channelTitleLabel', 'Direct sync');
  assert.equal(app.submitButton('stageABridge.im.createButton').props.disabled, true);
  await app.type('stageABridge.im.peerLabel', '   ');
  assert.equal(app.submitButton('stageABridge.im.createButton').props.disabled, true);
  await app.type('stageABridge.im.peerLabel', '  alice  ');
  await app.type('stageABridge.im.participantKindLabel', 'agent');
  assert.equal(app.submitButton('stageABridge.im.createButton').props.disabled, false);
  await app.submit('stageABridge.im.channelTitleLabel');

  assert.deepEqual(app.bridge.argsOf('createImChannel')[0]![0], {
    kind: 'dm',
    title: 'Direct sync',
    participantIds: [{ id: 'alice', kind: 'agent' }],
  });
  assert.equal(app.field('stageABridge.im.peerLabel').props.value, '');

  await app.type('stageABridge.im.kindLabel', 'bot_link');
  assert.equal(app.field('stageABridge.im.participantKindLabel').props.value, 'bot');
  await app.type('stageABridge.im.channelTitleLabel', 'Ops bot link');
  assert.equal(app.submitButton('stageABridge.im.createButton').props.disabled, true);
  await app.type('stageABridge.im.peerLabel', 'bot-ops');
  assert.equal(app.submitButton('stageABridge.im.createButton').props.disabled, false);
  await app.submit('stageABridge.im.channelTitleLabel');

  assert.deepEqual(app.bridge.argsOf('createImChannel')[1]![0], {
    kind: 'bot_link',
    title: 'Ops bot link',
    participantIds: [{ id: 'bot-ops', kind: 'bot' }],
  });
  assert.equal(app.field('stageABridge.im.peerLabel').props.value, '');
  assert.equal(app.field('stageABridge.im.participantKindLabel').props.value, 'bot');
});

test(`${AC}gates group on participants and parses, trims, and dedupes comma/semicolon/newline IDs`, async () => {
  const app = mount({});
  await app.settle();

  await app.type('stageABridge.im.kindLabel', 'group');
  assert.equal(app.field('stageABridge.im.participantKindLabel').props.value, 'human');
  await app.type('stageABridge.im.channelTitleLabel', 'Incident squad');
  assert.equal(app.submitButton('stageABridge.im.createButton').props.disabled, true);
  await app.type('stageABridge.im.participantsLabel', ' , ; \n ');
  assert.equal(app.submitButton('stageABridge.im.createButton').props.disabled, true);
  await app.type('stageABridge.im.participantsLabel', ' alice, bob, alice ; carol\nbob ');
  assert.equal(app.submitButton('stageABridge.im.createButton').props.disabled, false);
  await app.submit('stageABridge.im.channelTitleLabel');

  assert.deepEqual(app.bridge.argsOf('createImChannel')[0]![0], {
    kind: 'group',
    title: 'Incident squad',
    participantIds: [
      { id: 'alice', kind: 'human' },
      { id: 'bob', kind: 'human' },
      { id: 'carol', kind: 'human' },
    ],
  });
  assert.equal(app.field('stageABridge.im.participantsLabel').props.value, '');
});

test(`${AC}requires a parent channel for thread, blocks when none exist, and sends parentChannelId`, async () => {
  const emptyApp = mount({});
  await emptyApp.settle();
  await emptyApp.type('stageABridge.im.kindLabel', 'thread');
  await emptyApp.type('stageABridge.im.channelTitleLabel', 'Orphan thread');
  assert.ok(emptyApp.html().includes(emptyApp.t('stageABridge.im.noParentChannels')));
  assert.equal(emptyApp.submitButton('stageABridge.im.createButton').props.disabled, true);

  const defaultParentApp = mount({
    channels: [channel('ch_a', 'Alpha', 'group'), channel('ch_b', 'Beta', 'bbs_topic')],
  });
  await defaultParentApp.settle();
  await defaultParentApp.type('stageABridge.im.kindLabel', 'thread');
  assert.equal(defaultParentApp.field('stageABridge.im.parentChannelLabel').props.value, 'ch_a');
  await defaultParentApp.type('stageABridge.im.channelTitleLabel', 'Default parent thread');
  await defaultParentApp.type('stageABridge.im.parentChannelLabel', '');
  assert.equal(defaultParentApp.submitButton('stageABridge.im.createButton').props.disabled, true);
  await defaultParentApp.type('stageABridge.im.parentChannelLabel', 'ch_a');
  assert.equal(defaultParentApp.submitButton('stageABridge.im.createButton').props.disabled, false);
  await defaultParentApp.submit('stageABridge.im.channelTitleLabel');
  assert.deepEqual(defaultParentApp.bridge.argsOf('createImChannel')[0]![0], {
    kind: 'thread',
    title: 'Default parent thread',
    parentChannelId: 'ch_a',
  });

  const app = mount({
    channels: [channel('ch_a', 'Alpha', 'group'), channel('ch_b', 'Beta', 'bbs_topic')],
  });
  await app.settle();
  await app.open('Beta');
  await app.type('stageABridge.im.kindLabel', 'thread');
  assert.equal(app.field('stageABridge.im.parentChannelLabel').props.value, 'ch_b');

  await app.type('stageABridge.im.channelTitleLabel', 'Follow-up thread');
  await app.type('stageABridge.im.parentChannelLabel', 'ch_a');
  await app.type('stageABridge.im.participantsLabel', 'carol');
  await app.type('stageABridge.im.participantKindLabel', 'agent');
  assert.equal(app.submitButton('stageABridge.im.createButton').props.disabled, false);
  await app.submit('stageABridge.im.channelTitleLabel');

  assert.deepEqual(app.bridge.argsOf('createImChannel')[0]![0], {
    kind: 'thread',
    title: 'Follow-up thread',
    parentChannelId: 'ch_a',
    participantIds: [{ id: 'carol', kind: 'agent' }],
  });
  assert.ok(app.html().includes(app.t('stageABridge.im.parentBadge', { title: 'Alpha' })));
});

test(`${AC}preserves peer, participants, and parentChannelId drafts when create fails`, async () => {
  const app = mount({
    channels: [channel('ch_a', 'Alpha', 'group'), channel('ch_b', 'Beta', 'bbs_topic')],
  });
  await app.settle();
  app.bridge.failing.add('createImChannel');

  await app.type('stageABridge.im.kindLabel', 'dm');
  await app.type('stageABridge.im.channelTitleLabel', 'Kept DM');
  await app.type('stageABridge.im.peerLabel', 'alice-kept');
  await app.type('stageABridge.im.participantKindLabel', 'external');
  await app.submit('stageABridge.im.channelTitleLabel');
  assert.match(app.alerts(), /Action failed: offline/);
  assert.equal(app.field('stageABridge.im.channelTitleLabel').props.value, 'Kept DM');
  assert.equal(app.field('stageABridge.im.peerLabel').props.value, 'alice-kept');
  assert.equal(app.field('stageABridge.im.participantKindLabel').props.value, 'external');

  await app.type('stageABridge.im.kindLabel', 'group');
  await app.type('stageABridge.im.channelTitleLabel', 'Kept group');
  await app.type('stageABridge.im.participantsLabel', 'alice, bob');
  await app.submit('stageABridge.im.channelTitleLabel');
  assert.match(app.alerts(), /Action failed: offline/);
  assert.equal(app.field('stageABridge.im.participantsLabel').props.value, 'alice, bob');

  await app.type('stageABridge.im.kindLabel', 'thread');
  await app.type('stageABridge.im.channelTitleLabel', 'Kept thread');
  await app.type('stageABridge.im.parentChannelLabel', 'ch_b');
  await app.submit('stageABridge.im.channelTitleLabel');
  assert.match(app.alerts(), /Action failed: offline/);
  assert.equal(app.field('stageABridge.im.parentChannelLabel').props.value, 'ch_b');
  assert.equal(app.field('stageABridge.im.participantsLabel').props.value, 'alice, bob');
});

test(`${AC}drains empty hidden-receipt pages and advances cursor without stalling`, async () => {
  const msg121 = event('ch_a', 121, 'msg121 visible after private receipts');
  const drainApp = mount({
    channels: [channel('ch_a', 'Alpha', 'group')],
    fetchImEventsPage: (_channelId, afterSeq = 0) => {
      if (afterSeq === 0) return { events: [], nextSeq: 120, hasMore: true };
      if (afterSeq === 120) return { events: [msg121], nextSeq: 121, hasMore: false };
      return { events: [], nextSeq: afterSeq, hasMore: false };
    },
  });
  await drainApp.settle();
  await drainApp.open('Alpha');
  assert.deepEqual(drainApp.bridge.argsOf('fetchImEventsPage'), [
    ['ch_a', 0],
    ['ch_a', 120],
  ]);
  assert.ok(drainApp.html().includes('msg121 visible after private receipts'));
  await drainApp.poll();
  assert.deepEqual(drainApp.bridge.argsOf('fetchImEventsPage').at(-1), ['ch_a', 121]);

  const msg51 = event('ch_b', 51, 'event after empty tail page');
  const tailApp = mount({
    channels: [channel('ch_b', 'Beta', 'group')],
    fetchImEventsPage: (_channelId, afterSeq = 0) => {
      if (afterSeq === 0) return { events: [], nextSeq: 50, hasMore: false };
      if (afterSeq === 50) return { events: [msg51], nextSeq: 51, hasMore: false };
      return { events: [], nextSeq: afterSeq, hasMore: false };
    },
  });
  await tailApp.settle();
  await tailApp.open('Beta');
  assert.deepEqual(tailApp.bridge.argsOf('fetchImEventsPage'), [['ch_b', 0]]);
  await tailApp.poll();
  assert.deepEqual(tailApp.bridge.argsOf('fetchImEventsPage').at(-1), ['ch_b', 50]);
  assert.ok(tailApp.html().includes('event after empty tail page'));

  const boundedApp = mount({
    channels: [channel('ch_c', 'Gamma', 'group')],
    fetchImEventsPage: (_channelId, afterSeq = 0) => ({
      events: [],
      nextSeq: afterSeq + 10,
      hasMore: true,
    }),
  });
  await boundedApp.settle();
  await boundedApp.open('Gamma');
  assert.equal(boundedApp.bridge.argsOf('fetchImEventsPage').length, 10);
  assert.deepEqual(boundedApp.bridge.argsOf('fetchImEventsPage').at(-1), ['ch_c', 90]);

  const stagnantApp = mount({
    channels: [channel('ch_d', 'Delta', 'group')],
    fetchImEventsPage: (_channelId, afterSeq = 0) => ({
      events: [],
      nextSeq: afterSeq,
      hasMore: true,
    }),
  });
  await stagnantApp.settle();
  await stagnantApp.open('Delta');
  assert.equal(stagnantApp.bridge.argsOf('fetchImEventsPage').length, 1);
});
