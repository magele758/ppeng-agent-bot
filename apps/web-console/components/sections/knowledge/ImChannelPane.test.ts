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
  ImBotOption,
  ImChannelKind,
  ImChannelRecord,
  ImCreateChannelInput,
  ImEventPage,
  ImEventRecord,
  ImKbPrReceiptPayload,
  ImPostEventInput,
  ImSharedMemoryRecord,
  ImStreamNotification,
  ImTopicStatus,
  ImTriageItem,
} from '../../../lib/stage-a-bridge-types.ts';
import type { ImEventStreamOptions, StageASseMessage } from '../../../lib/stage-a-sse.ts';

const AC = '[AC:stage-a-web-console-ui#AC-2] ';
const localRequire = createRequire(import.meta.url);
const appRoot = new URL('../../../', import.meta.url);
const transpiledSourceCache = new Map<string, string>();

function transpileTsxCached(file: URL): string {
  const cached = transpiledSourceCache.get(file.href);
  if (cached !== undefined) return cached;
  const output = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
    fileName: fileURLToPath(file),
  }).outputText;
  transpiledSourceCache.set(file.href, output);
  return output;
}

// ---- in-memory bridge ----

const NOW = '2026-12-24T00:00:00.000Z';

type TestImEventRecord = ImEventRecord & { structuredData?: Record<string, unknown> };

function channel(id: string, title: string, kind: ImChannelKind, extra: Partial<ImChannelRecord> = {}): ImChannelRecord {
  return { id, kind, title, ownerId: 'u1', topicStatus: 'open', createdAt: NOW, updatedAt: NOW, ...extra };
}

function event(
  channelId: string,
  seq: number,
  body: string,
  extra: Partial<TestImEventRecord> = {},
): TestImEventRecord {
  return {
    id: `${channelId}_e${seq}`, channelId, seq, idempotencyKey: `${channelId}_${seq}`, senderId: `sender-${seq}`,
    senderKind: 'human', kind: 'text', visibility: 'public', body, createdAt: NOW, ...extra,
  };
}

function memoryRecord(
  scopeId: string,
  id: string,
  key: string,
  value: string,
  extra: Partial<ImSharedMemoryRecord> = {},
): ImSharedMemoryRecord {
  return {
    id, principalId: 'u1', scopeKind: 'channel', scopeId, key, value,
    verificationState: 'unverified', authorId: 'u1', updatedAt: NOW, ...extra,
  };
}

interface Seed {
  channels?: ImChannelRecord[];
  triage?: ImTriageItem[];
  events?: TestImEventRecord[];
  memories?: ImSharedMemoryRecord[];
  bots?: ImBotOption[];
  fetchImBots?: () => unknown;
  fetchImEventsPage?: (channelId: string, afterSeq?: number) => ImEventPage | Promise<ImEventPage>;
  fetchImMemories?: (channelId: string) => ImSharedMemoryRecord[] | Promise<ImSharedMemoryRecord[]>;
}

function fakeBridge(seed: Seed) {
  const channels = [...(seed.channels ?? [])];
  const events = [...(seed.events ?? [])];
  const memories: ImSharedMemoryRecord[] = [...(seed.memories ?? [])];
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
    fetchImBots: () => (seed.fetchImBots ? seed.fetchImBots() : (seed.bots ?? []).map(bot => ({ ...bot }))),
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
    fetchImEventsPage: (id: string, afterSeq?: number) =>
      seed.fetchImEventsPage ? seed.fetchImEventsPage(id, afterSeq) : defaultEventsPage(id, afterSeq),
    fetchImEvents: async (id: string, afterSeq?: number) => {
      const page = seed.fetchImEventsPage ? await seed.fetchImEventsPage(id, afterSeq) : defaultEventsPage(id, afterSeq);
      return page.events;
    },
    postImEvent: (id: string, input: ImPostEventInput) => {
      const seq = events.filter(item => item.channelId === id).length + 1;
      const posted = event(id, seq, input.body, { kind: input.kind ?? 'text' });
      events.push(posted);
      return { event: posted, deduped: false };
    },
    fetchImMemories: (id: string) =>
      seed.fetchImMemories ? seed.fetchImMemories(id) : memories.filter(item => item.scopeId === id),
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
  onOpenKnowledgePr?: (proposalId?: string) => void;
  onKnowledgePrSubmitted?: (receipt: ImKbPrReceiptPayload) => void;
}

interface FakeSseSubscription {
  channelId: string;
  onNotification: (notification: ImStreamNotification, message: StageASseMessage) => void;
  options: ImEventStreamOptions;
  closed: boolean;
  close: () => void;
}

function sseFrame(notification: ImStreamNotification): StageASseMessage {
  return { event: notification.type, data: JSON.stringify(notification), id: '' };
}

function createFakeSse(sync: () => Promise<void>) {
  const subscriptions: FakeSseSubscription[] = [];
  const active = () => subscriptions.filter(sub => !sub.closed);

  function subscribeImEvents(
    channelId: string,
    onNotification: (notification: ImStreamNotification, message: StageASseMessage) => void,
    options: ImEventStreamOptions = {},
  ) {
    let resolveClosed!: () => void;
    const closedPromise = new Promise<void>(resolve => { resolveClosed = resolve; });
    const onAbort = () => sub.close();
    const sub: FakeSseSubscription = {
      channelId,
      onNotification,
      options,
      closed: false,
      close() {
        if (sub.closed) return;
        sub.closed = true;
        options.signal?.removeEventListener('abort', onAbort);
        resolveClosed();
      },
    };
    if (options.signal?.aborted) sub.close();
    else options.signal?.addEventListener('abort', onAbort, { once: true });
    subscriptions.push(sub);
    return { close: sub.close, closed: closedPromise };
  }

  async function emit(notification: ImStreamNotification) {
    const live = active();
    const matched = live.filter(sub => sub.channelId === notification.channelId);
    const recipients = matched.length > 0 ? matched : live;
    const frame = sseFrame(notification);
    for (const sub of recipients) sub.onNotification(notification, frame);
    await sync();
  }

  async function fail(error: Error | string, channelId?: string) {
    const err = error instanceof Error ? error : new Error(error);
    const live = active();
    const recipients = channelId ? live.filter(sub => sub.channelId === channelId) : live;
    for (const sub of recipients) sub.options.onError?.(err);
    await sync();
  }

  return {
    module: { subscribeImEvents },
    controller: { subscriptions, active, emit, fail },
  };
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
  const openedPrs: Array<string | undefined> = [];
  const submittedReceipts: ImKbPrReceiptPayload[] = [];
  const t = (key: string, vars?: Record<string, string | number>) => translate(messages, key, vars);
  let tree: React.ReactNode = null;
  let render = () => {};
  const settle = async () => {
    for (let i = 0; i < 6; i += 1) {
      await new Promise(resolve => setImmediate(resolve));
      render();
    }
  };
  const sse = createFakeSse(async () => {
    render();
    await settle();
  });
  const mocks: Record<string, unknown> = {
    react: runtime.react,
    '@/lib/i18n': { useI18n: () => ({ t }) },
    '@/lib/stage-a-bridge': bridge.api,
    '@/lib/stage-a-sse': sse.module,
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
    const output = transpileTsxCached(file);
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
  let props: PaneProps = {
    onSelectChannel: item => selected.push(item),
    onOpenKnowledgePr: proposalId => openedPrs.push(proposalId),
    onKnowledgePrSubmitted: receipt => submittedReceipts.push(receipt),
    ...options.props,
  };
  render = () => { tree = runtime.render(React.createElement(Pane, props)); };

  const one = (what: string, match: (el: Elem) => boolean) => {
    const found = findAll(tree, match);
    assert.equal(found.length, 1, `expected exactly one ${what}, got ${found.length}`);
    return found[0]!;
  };
  const buttons = (match: (el: Elem) => boolean) => findAll(tree, el => el.type === 'button' && match(el));
  const field = (key: string) => one(`field ${key}`, el => el.props['aria-label'] === t(key));
  const allByTestId = (id: string) => findAll(tree, el => el.props['data-testid'] === id);
  const byTestId = (id: string) => allByTestId(id)[0];
  const app = {
    t,
    bridge,
    selected,
    openedPrs,
    submittedReceipts,
    sse: sse.controller,
    settle,
    buttons,
    field,
    byTestId,
    allByTestId,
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

// ---- P0 real-time flywheel helpers & tests ----

type MountedApp = ReturnType<typeof mount>;

function assertStreamBadge(app: MountedApp, state: 'connecting' | 'live' | 'offline', labelKey: string) {
  const badge = app.byTestId('im-stream-status');
  assert.ok(badge, `expected im-stream-status badge for ${state}`);
  assert.equal(badge.props['data-stream-state'], state);
  assert.ok(textOf(badge).includes(app.t(`stageABridge.im.${labelKey}`)), labelKey);
}

async function assertLiveStreamFlow(messages: Messages) {
  const app = mount(
    {
      channels: [
        channel('ch_a', 'Release review', 'bbs_topic'),
        channel('ch_b', 'Ops room', 'group'),
      ],
      events: [event('ch_a', 1, 'initial msg')],
      memories: [memoryRecord('ch_a', 'mem_1', 'release_window', 'friday')],
    },
    { messages },
  );
  await app.settle();
  await app.open('Release review');

  assertStreamBadge(app, 'connecting', 'streamConnecting');
  assert.equal(app.sse.active().length, 1);
  assert.equal(app.sse.active()[0]!.channelId, 'ch_a');

  const eventFetchesBefore = app.bridge.argsOf('fetchImEventsPage').length;
  const memFetchesBefore = app.bridge.argsOf('fetchImMemories').length;

  await app.sse.emit({
    type: 'im_event',
    channelId: 'ch_a',
    event: event('ch_a', 2, 'live pushed event'),
  });
  assertStreamBadge(app, 'live', 'streamLive');
  assert.equal(count(app.html(), 'live pushed event'), 1);
  assert.equal(app.bridge.argsOf('fetchImEventsPage').length, eventFetchesBefore);

  const resolvedChannel = channel('ch_a', 'Release review (done)', 'bbs_topic', { topicStatus: 'resolved' });
  await app.sse.emit({ type: 'im_channel_updated', channelId: 'ch_a', channel: resolvedChannel });
  assert.deepEqual(app.heading().filter(text => text === 'Release review (done)'), ['Release review (done)']);
  assert.equal(app.named('stageABridge.im.reopenTopic').length, 1);
  assert.equal(app.named('stageABridge.im.resolveTopic').length, 0);
  const updatedBtn = app.channelButtons('Release review (done)')[0];
  assert.ok(updatedBtn);
  assert.ok(textOf(updatedBtn).includes(app.t('stageABridge.im.statuses.resolved')));
  assert.equal(app.selected.at(-1)?.title, 'Release review (done)');
  assert.equal(app.selected.at(-1)?.topicStatus, 'resolved');

  await app.sse.emit({
    type: 'im_memory_updated',
    channelId: 'ch_a',
    memory: memoryRecord('ch_a', 'mem_2', 'oncall', 'alice'),
  });
  assert.ok(app.html().includes('oncall'));
  assert.ok(app.html().includes('alice'));

  await app.sse.emit({
    type: 'im_memory_updated',
    channelId: 'ch_a',
    memory: memoryRecord('ch_a', 'mem_1', 'release_window', 'saturday'),
  });
  assert.ok(app.html().includes('saturday'));
  assert.ok(!app.html().includes('friday'));
  assert.equal(count(app.html(), 'release_window'), 1);

  await app.sse.emit({
    type: 'im_memory_updated',
    channelId: 'ch_a',
    memory: memoryRecord('ch_a', 'mem_1_v2', 'release_window', 'sunday'),
  });
  assert.ok(app.html().includes('sunday'));
  assert.ok(!app.html().includes('saturday'));
  assert.equal(count(app.html(), 'release_window'), 1);
  assert.equal(app.bridge.argsOf('fetchImMemories').length, memFetchesBefore);

  await app.sse.fail(new Error('stream dropped'));
  assertStreamBadge(app, 'offline', 'streamOffline');

  await app.sse.emit({
    type: 'im_event',
    channelId: 'ch_a',
    event: event('ch_a', 3, 'recovered event'),
  });
  assertStreamBadge(app, 'live', 'streamLive');
  assert.equal(count(app.html(), 'recovered event'), 1);

  app.bridge.events.push(
    event('ch_a', 2, 'live pushed event'),
    event('ch_a', 3, 'recovered event'),
    event('ch_a', 4, 'polled after stream'),
  );
  await app.poll();
  assert.deepEqual(app.bridge.argsOf('fetchImEventsPage').at(-1), ['ch_a', 3]);
  for (const body of ['initial msg', 'live pushed event', 'recovered event', 'polled after stream']) {
    assert.equal(count(app.html(), body), 1, body);
  }

  await app.sse.emit({
    type: 'im_event',
    channelId: 'ch_other',
    event: event('ch_other', 99, 'foreign event'),
  });
  await app.sse.emit({
    type: 'im_channel_updated',
    channelId: 'ch_other',
    channel: channel('ch_other', 'Foreign title', 'group'),
  });
  await app.sse.emit({
    type: 'im_memory_updated',
    channelId: 'ch_other',
    memory: memoryRecord('ch_other', 'mem_foreign', 'foreign_key', 'foreign_val'),
  });
  for (const ignored of ['foreign event', 'Foreign title', 'foreign_key', 'foreign_val']) {
    assert.ok(!app.html().includes(ignored), ignored);
  }
  assert.equal(app.selected.at(-1)?.id, 'ch_a');
  await app.poll();
  assert.deepEqual(app.bridge.argsOf('fetchImEventsPage').at(-1), ['ch_a', 4]);

  const priorSub = app.sse.active()[0]!;
  assert.equal(priorSub.channelId, 'ch_a');
  assert.equal(priorSub.closed, false);

  await app.open('Ops room');
  assert.equal(priorSub.closed, true);
  assert.equal(app.sse.active().length, 1);
  assert.equal(app.sse.active()[0]!.channelId, 'ch_b');
  assertStreamBadge(app, 'connecting', 'streamConnecting');

  const lateEvent: ImStreamNotification = {
    type: 'im_event',
    channelId: 'ch_a',
    event: event('ch_a', 5, 'late stale event'),
  };
  const lateChannel: ImStreamNotification = {
    type: 'im_channel_updated',
    channelId: 'ch_a',
    channel: channel('ch_a', 'Stale overwrite', 'bbs_topic', { topicStatus: 'archived' }),
  };
  priorSub.onNotification(lateEvent, sseFrame(lateEvent));
  priorSub.onNotification(lateChannel, sseFrame(lateChannel));
  priorSub.options.onError?.(new Error('late stale error'));
  await app.settle();

  assert.ok(!app.html().includes('late stale event'));
  assert.ok(!app.html().includes('Stale overwrite'));
  assertStreamBadge(app, 'connecting', 'streamConnecting');
  assert.equal(app.selected.at(-1)?.id, 'ch_b');
}

async function assertBotStatusFlow(messages: Messages) {
  const app = mount({ channels: [channel('ch_a', 'Ops room', 'group')] }, { messages });
  await app.settle();
  await app.open('Ops room');
  assert.equal(app.byTestId('im-bot-status-banner'), undefined);

  await app.sse.emit({
    type: 'im_bot_status',
    channelId: 'ch_a',
    bot: { channelId: 'ch_a', botId: 'bot-ops', botName: 'Ops Bot', status: 'thinking', ts: NOW },
  });
  assert.ok(app.byTestId('im-bot-status-banner'));
  const opsThinking = app.byTestId('im-bot-thinking-bot-ops');
  assert.ok(opsThinking);
  assert.ok(textOf(opsThinking).includes(app.t('stageABridge.im.botThinking', { bot: 'Ops Bot' })));

  await app.sse.emit({
    type: 'im_bot_status',
    channelId: 'ch_a',
    bot: { channelId: 'ch_a', botId: 'bot-qa', status: 'thinking', ts: NOW },
  });
  const qaThinking = app.byTestId('im-bot-thinking-bot-qa');
  assert.ok(qaThinking);
  assert.ok(textOf(qaThinking).includes(app.t('stageABridge.im.botThinking', { bot: 'bot-qa' })));

  await app.sse.emit({
    type: 'im_bot_status',
    channelId: 'ch_a',
    bot: { channelId: 'ch_a', botId: 'bot-qa', status: 'skipped', ts: NOW },
  });
  assert.equal(app.byTestId('im-bot-thinking-bot-qa'), undefined);
  assert.ok(app.byTestId('im-bot-thinking-bot-ops'));

  await app.sse.emit({
    type: 'im_event',
    channelId: 'ch_a',
    event: event('ch_a', 1, 'Bot reply ready', { senderId: 'bot-ops', senderKind: 'bot' }),
  });
  assert.equal(app.byTestId('im-bot-thinking-bot-ops'), undefined);
  assert.equal(app.byTestId('im-bot-status-banner'), undefined);
  assert.ok(app.html().includes('Bot reply ready'));

  await app.sse.emit({
    type: 'im_bot_status',
    channelId: 'ch_a',
    bot: { channelId: 'ch_a', botId: 'bot-ops', botName: 'Ops Bot', status: 'error', reason: 'rate limit', ts: NOW },
  });
  const opsErr = app.byTestId('im-bot-error-bot-ops');
  assert.ok(opsErr);
  assert.equal(opsErr.props.role, 'alert');
  assert.ok(textOf(opsErr).includes(app.t('stageABridge.im.botError', { bot: 'Ops Bot', reason: 'rate limit' })));

  await app.sse.emit({
    type: 'im_bot_status',
    channelId: 'ch_a',
    bot: { channelId: 'ch_a', botId: 'bot-sec', status: 'error', ts: NOW },
  });
  const secErr = app.byTestId('im-bot-error-bot-sec');
  assert.ok(secErr);
  assert.equal(secErr.props.role, 'alert');
  assert.ok(textOf(secErr).includes(app.t('stageABridge.im.botError', { bot: 'bot-sec', reason: app.t('common.error') })));

  await app.sse.emit({
    type: 'im_bot_status',
    channelId: 'ch_a',
    bot: { channelId: 'ch_a', botId: 'bot-ops', status: 'replied', ts: NOW },
  });
  assert.equal(app.byTestId('im-bot-error-bot-ops'), undefined);
  assert.ok(app.byTestId('im-bot-error-bot-sec'));

  await app.sse.emit({
    type: 'im_bot_status',
    channelId: 'ch_a',
    bot: { channelId: 'ch_a', botId: 'bot-sec', status: 'skipped', ts: NOW },
  });
  assert.equal(app.byTestId('im-bot-error-bot-sec'), undefined);
  assert.equal(app.byTestId('im-bot-status-banner'), undefined);

  await app.sse.emit({
    type: 'im_bot_status',
    channelId: 'ch_other',
    bot: { channelId: 'ch_other', botId: 'bot-foreign', status: 'thinking', ts: NOW },
  });
  assert.equal(app.byTestId('im-bot-status-banner'), undefined);
}

async function assertKbReceiptFlow(messages: Messages) {
  const app = mount(
    {
      channels: [channel('ch_a', 'Architecture topic', 'bbs_topic')],
      events: [
        event('ch_a', 1, 'PR camel receipt', { kind: 'kb_pr_submitted', structuredData: { proposalId: 'pr_camel' } }),
        event('ch_a', 2, 'PR snake receipt', { kind: 'kb_pr_submitted', structuredData: { proposal_id: 'pr_snake' } }),
        event('ch_a', 3, 'PR missing data receipt', { kind: 'kb_pr_submitted' }),
        event('ch_a', 4, 'regular discussion', { kind: 'text' }),
      ],
    },
    { messages },
  );
  await app.settle();
  await app.open('Architecture topic');

  assert.equal(app.byTestId('im-auto-distill-notice'), undefined);
  assert.equal(count(app.html(), app.t('stageABridge.im.eventKinds.kb_pr_submitted')), 3);
  const receiptButtons = app.allByTestId('im-receipt-view-pr');
  assert.equal(receiptButtons.length, 3);
  for (const btn of receiptButtons) {
    assert.equal(textOf(btn), app.t('stageABridge.im.viewKnowledgePr'));
  }
  await app.click(receiptButtons[0]);
  await app.click(app.allByTestId('im-receipt-view-pr')[1]);
  await app.click(app.allByTestId('im-receipt-view-pr')[2]);
  assert.deepEqual(app.openedPrs, ['pr_camel', 'pr_snake', undefined]);

  const pendingReceipt: ImKbPrReceiptPayload = {
    channelId: 'ch_a',
    proposalId: 'pr_auto_1',
    corpusId: 'corp-main',
    title: 'Architecture decision',
    status: 'pending',
    deduped: false,
    ts: NOW,
  };
  await app.sse.emit({ type: 'im_kb_pr_submitted', channelId: 'ch_a', receipt: pendingReceipt });
  assert.deepEqual(app.submittedReceipts, [pendingReceipt]);
  const notice = app.byTestId('im-auto-distill-notice');
  assert.ok(notice);
  assert.ok(
    textOf(notice).includes(
      app.t('stageABridge.im.autoDistillNotice', {
        id: 'pr_auto_1',
        status: app.t('stageABridge.eakb.statuses.pending'),
      }),
    ),
  );
  const bannerBtn = app.byTestId('im-auto-distill-view-pr');
  assert.ok(bannerBtn);
  assert.equal(textOf(bannerBtn), app.t('stageABridge.im.viewKnowledgePr'));
  await app.click(bannerBtn);
  assert.equal(app.openedPrs.at(-1), 'pr_auto_1');

  await app.sse.emit({
    type: 'im_kb_pr_submitted',
    channelId: 'ch_a',
    receipt: { ...pendingReceipt, proposalId: 'pr_auto_2', status: 'merged' },
  });
  assert.ok(
    textOf(app.byTestId('im-auto-distill-notice')).includes(
      app.t('stageABridge.im.autoDistillNotice', {
        id: 'pr_auto_2',
        status: app.t('stageABridge.eakb.statuses.merged'),
      }),
    ),
  );

  await app.sse.emit({
    type: 'im_kb_pr_submitted',
    channelId: 'ch_a',
    receipt: { ...pendingReceipt, proposalId: 'pr_auto_3', status: 'queued' },
  });
  assert.ok(
    textOf(app.byTestId('im-auto-distill-notice')).includes(
      app.t('stageABridge.im.autoDistillNotice', { id: 'pr_auto_3', status: 'queued' }),
    ),
  );

  await app.sse.emit({
    type: 'im_event',
    channelId: 'ch_a',
    event: event('ch_a', 5, 'streamed PR receipt', {
      kind: 'kb_pr_submitted',
      structuredData: { proposalId: 'pr_streamed' },
    }),
  });
  const afterStreamButtons = app.allByTestId('im-receipt-view-pr');
  assert.equal(afterStreamButtons.length, 4);
  await app.click(afterStreamButtons[3]);
  assert.equal(app.openedPrs.at(-1), 'pr_streamed');

  const readOnlyApp = mount(
    {
      channels: [channel('ch_ro', 'Read-only topic', 'bbs_topic')],
      events: [event('ch_ro', 1, 'PR receipt', { kind: 'kb_pr_submitted', structuredData: { proposalId: 'pr_ro' } })],
    },
    { messages, props: { onOpenKnowledgePr: undefined } },
  );
  await readOnlyApp.settle();
  await readOnlyApp.open('Read-only topic');
  assert.equal(readOnlyApp.allByTestId('im-receipt-view-pr').length, 0);
  await readOnlyApp.sse.emit({
    type: 'im_kb_pr_submitted',
    channelId: 'ch_ro',
    receipt: { ...pendingReceipt, channelId: 'ch_ro', proposalId: 'pr_ro_2' },
  });
  assert.ok(readOnlyApp.byTestId('im-auto-distill-notice'));
  assert.equal(readOnlyApp.byTestId('im-auto-distill-view-pr'), undefined);
  assert.equal(readOnlyApp.submittedReceipts.length, 1);
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

function okStreamResponse(): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

async function assertBotPickerFlow(messages: Messages) {
  const emptyApp = mount({ channels: [channel('ch_empty', 'Quiet room', 'group')], bots: [] }, { messages });
  await emptyApp.settle();
  await emptyApp.open('Quiet room');
  const emptyPicker = emptyApp.byTestId('im-mention-bot-picker');
  assert.ok(emptyPicker);
  assert.equal(emptyPicker.props['aria-label'], emptyApp.t('stageABridge.im.mentionBotLabel'));
  assert.equal(emptyPicker.props.disabled, true);
  assert.equal(emptyPicker.props.value, '');
  const emptyOptions = findAll(emptyPicker, el => el.type === 'option');
  assert.equal(emptyOptions.length, 1);
  assert.equal(emptyOptions[0]!.props.value, '');
  assert.equal(textOf(emptyOptions[0]), emptyApp.t('stageABridge.im.mentionBotPlaceholder'));

  const app = mount(
    {
      channels: [channel('ch_a', 'Deploy room', 'group')],
      bots: [
        { id: 'bot-ops', name: 'Ops Bot' },
        { id: 'bot-qa', name: 'bot-qa' },
        { id: 'bot-raw', name: '' },
      ],
    },
    { messages },
  );
  await app.settle();
  await app.open('Deploy room');
  assert.ok(app.bridge.argsOf('fetchImBots').length >= 1);
  const picker = app.byTestId('im-mention-bot-picker');
  assert.ok(picker);
  assert.equal(picker.props['aria-label'], app.t('stageABridge.im.mentionBotLabel'));
  assert.equal(picker.props.disabled, false);
  assert.equal(picker.props.value, '');
  const options = findAll(picker, el => el.type === 'option');
  assert.deepEqual(
    options.map(opt => ({ value: opt.props.value, label: textOf(opt) })),
    [
      { value: '', label: app.t('stageABridge.im.mentionBotPlaceholder') },
      { value: 'bot-ops', label: 'Ops Bot (@bot-ops)' },
      { value: 'bot-qa', label: '@bot-qa' },
      { value: 'bot-raw', label: '@bot-raw' },
    ],
  );

  await app.type('stageABridge.im.mentionBotLabel', 'bot-ops');
  assert.equal(app.field('stageABridge.im.postPlaceholder').props.value, '@bot-ops ');
  assert.equal(app.byTestId('im-mention-bot-picker')?.props.value, '');

  await app.type('stageABridge.im.mentionBotLabel', 'bot-qa');
  assert.equal(app.field('stageABridge.im.postPlaceholder').props.value, '@bot-ops @bot-qa ');

  await app.type('stageABridge.im.postPlaceholder', 'please check logs');
  await app.type('stageABridge.im.mentionBotLabel', 'bot-raw');
  assert.equal(app.field('stageABridge.im.postPlaceholder').props.value, 'please check logs @bot-raw ');

  await app.type('stageABridge.im.mentionBotLabel', '');
  assert.equal(app.field('stageABridge.im.postPlaceholder').props.value, 'please check logs @bot-raw ');

  await app.submit('stageABridge.im.postPlaceholder');
  assert.deepEqual(app.bridge.argsOf('postImEvent')[0], ['ch_a', { body: 'please check logs @bot-raw', kind: 'text' }]);

  const failApp = mount(
    { channels: [channel('ch_fail', 'Resilient room', 'group')], bots: [{ id: 'bot-ops', name: 'Ops Bot' }] },
    { messages, fail: ['fetchImBots'] },
  );
  await failApp.settle();
  await failApp.open('Resilient room');
  assert.equal(failApp.byTestId('im-mention-bot-picker')?.props.disabled, true);
  assert.equal(failApp.alerts(), '');
  await failApp.type('stageABridge.im.postPlaceholder', 'normal message');
  await failApp.submit('stageABridge.im.postPlaceholder');
  assert.deepEqual(failApp.bridge.argsOf('postImEvent')[0], ['ch_fail', { body: 'normal message', kind: 'text' }]);
  assert.ok(failApp.html().includes('normal message'));
}

async function assertConcurrentMemoryLoadPreservesSse() {
  const initialLoad = createDeferred<ImSharedMemoryRecord[]>();
  let memoryCalls = 0;
  const app = mount({
    channels: [channel('ch_a', 'Alpha', 'group')],
    fetchImMemories: () => {
      memoryCalls += 1;
      if (memoryCalls === 1) return initialLoad.promise;
      return [memoryRecord('ch_a', 'mem_1', 'release_window', 'sunday')];
    },
  });
  await app.settle();
  await app.open('Alpha');
  assert.equal(memoryCalls, 1);

  await app.sse.emit({
    type: 'im_memory_updated',
    channelId: 'ch_a',
    memory: memoryRecord('ch_a', 'mem_1', 'release_window', 'saturday', {
      updatedAt: '2026-12-24T00:01:00.000Z',
    }),
  });
  await app.sse.emit({
    type: 'im_memory_updated',
    channelId: 'ch_a',
    memory: memoryRecord('ch_a', 'mem_live', 'hotfix_owner', 'bob', {
      updatedAt: '2026-12-24T00:01:00.000Z',
    }),
  });

  initialLoad.resolve([
    memoryRecord('ch_a', 'mem_0', 'baseline_env', 'prod'),
    memoryRecord('ch_a', 'mem_1', 'release_window', 'friday'),
  ]);
  await app.settle();

  const html = app.html();
  assert.ok(html.includes('baseline_env'));
  assert.ok(html.includes('prod'));
  assert.ok(html.includes('saturday'));
  assert.ok(!html.includes('friday'));
  assert.ok(html.includes('hotfix_owner'));
  assert.ok(html.includes('bob'));
  assert.equal(count(html, 'release_window'), 1);

  await app.poll();
  assert.ok(app.html().includes('sunday'));
  assert.ok(!app.html().includes('saturday'));
}

async function assertPreDrainSsePreservesHistoryCursor() {
  const page1 = createDeferred<ImEventPage>();
  const deferredApp = mount({
    channels: [channel('ch_a', 'Alpha', 'group')],
    fetchImEventsPage: (_channelId, afterSeq = 0) => {
      if (afterSeq === 0) return page1.promise;
      if (afterSeq === 10) return { events: [event('ch_a', 15, 'history page 2')], nextSeq: 20, hasMore: false };
      if (afterSeq === 20) {
        return {
          events: [event('ch_a', 35, 'history gap 35'), event('ch_a', 50, 'live seq 50')],
          nextSeq: 50,
          hasMore: false,
        };
      }
      return { events: [], nextSeq: afterSeq, hasMore: false };
    },
  });
  await deferredApp.settle();
  await deferredApp.open('Alpha');

  await deferredApp.sse.emit({
    type: 'im_event',
    channelId: 'ch_a',
    event: event('ch_a', 50, 'live seq 50'),
  });
  assert.equal(count(deferredApp.html(), 'live seq 50'), 1);

  page1.resolve({ events: [event('ch_a', 1, 'history page 1')], nextSeq: 10, hasMore: true });
  await deferredApp.settle();
  assert.ok(deferredApp.html().includes('history page 1'));
  assert.ok(deferredApp.html().includes('history page 2'));
  assert.equal(count(deferredApp.html(), 'live seq 50'), 1);

  await deferredApp.poll();
  assert.deepEqual(deferredApp.bridge.argsOf('fetchImEventsPage'), [
    ['ch_a', 0],
    ['ch_a', 10],
    ['ch_a', 20],
  ]);
  assert.ok(deferredApp.html().includes('history gap 35'));
  assert.equal(count(deferredApp.html(), 'live seq 50'), 1);

  const pagedApp = mount({
    channels: [channel('ch_b', 'Beta', 'group')],
    fetchImEventsPage: (_channelId, afterSeq = 0) => {
      if (afterSeq < 100) {
        return { events: [event('ch_b', afterSeq + 1, `page-${afterSeq}`)], nextSeq: afterSeq + 10, hasMore: true };
      }
      if (afterSeq === 100) return { events: [event('ch_b', 105, 'tail page 105')], nextSeq: 110, hasMore: false };
      return { events: [], nextSeq: afterSeq, hasMore: false };
    },
  });
  await pagedApp.settle();
  await pagedApp.open('Beta');
  assert.deepEqual(pagedApp.bridge.argsOf('fetchImEventsPage').at(-1), ['ch_b', 90]);

  await pagedApp.sse.emit({
    type: 'im_event',
    channelId: 'ch_b',
    event: event('ch_b', 500, 'live seq 500'),
  });
  assert.equal(count(pagedApp.html(), 'live seq 500'), 1);

  await pagedApp.poll();
  assert.deepEqual(pagedApp.bridge.argsOf('fetchImEventsPage').at(-1), ['ch_b', 100]);
  assert.ok(pagedApp.html().includes('tail page 105'));
  assert.equal(count(pagedApp.html(), 'live seq 500'), 1);
}

async function assertSanitizedBotCatalog() {
  const app = mount({
    channels: [channel('ch_a', 'Ops room', 'group')],
    fetchImBots: () => [
      null,
      { id: '   ', name: 'Blank' },
      { id: 'bot-a', name: undefined },
      { id: 'bot-a', name: 'Dup' },
      { id: 'bot-b', name: 'Beta' },
    ],
  });
  await app.settle();
  await app.open('Ops room');

  const picker = app.byTestId('im-mention-bot-picker');
  assert.ok(picker);
  assert.equal(picker.props.disabled, false);
  assert.equal(app.alerts(), '');
  const options = findAll(picker, el => el.type === 'option');
  assert.deepEqual(
    options.map(opt => ({ value: opt.props.value, label: textOf(opt) })),
    [
      { value: '', label: app.t('stageABridge.im.mentionBotPlaceholder') },
      { value: 'bot-a', label: '@bot-a' },
      { value: 'bot-b', label: 'Beta (@bot-b)' },
    ],
  );
  await app.type('stageABridge.im.mentionBotLabel', 'bot-a');
  await app.type('stageABridge.im.mentionBotLabel', 'bot-b');
  assert.equal(app.field('stageABridge.im.postPlaceholder').props.value, '@bot-a @bot-b ');
}

test('[AC:stage-a-p0-flywheel#AC-4] streams live events, channel updates, memories, and status badges in en and zh without manual refresh', async () => {
  for (const messages of [en, zh]) await assertLiveStreamFlow(messages);
});

test('[AC:stage-a-p0-flywheel#AC-4] [AC:stage-a-p0-flywheel#AC-5] displays bot thinking and error banners and clears them on reply or skip', async () => {
  for (const messages of [en, zh]) await assertBotStatusFlow(messages);
});

test('[AC:stage-a-p0-flywheel#AC-5] loads bots for the quick @Bot mention picker, inserts mentions cleanly, and fails open on bot fetch errors', async () => {
  for (const messages of [en, zh]) await assertBotPickerFlow(messages);
});

test('[AC:stage-a-p0-flywheel#AC-4] [AC:stage-a-p0-flywheel#AC-5] renders auto-distill receipt banner and kb_pr_submitted event jump buttons in en and zh', async () => {
  for (const messages of [en, zh]) await assertKbReceiptFlow(messages);
});

test('[AC:stage-a-p0-flywheel#AC-4] transitions stream badge to live on 200 OK response before any event and guards closed streams', async () => {
  const originalFetch = globalThis.fetch;
  let nextResponse: () => Promise<Response> = async () => okStreamResponse();
  globalThis.fetch = (async () => nextResponse()) as typeof fetch;
  try {
    const app = mount({
      channels: [channel('ch_a', 'Alpha', 'group'), channel('ch_b', 'Beta', 'group')],
    });
    await app.settle();
    await app.open('Alpha');
    assertStreamBadge(app, 'connecting', 'streamConnecting');

    const subA = app.sse.active()[0];
    assert.ok(subA);
    assert.equal(typeof subA.options.fetch, 'function');
    const trackedFetchA = subA.options.fetch!;

    nextResponse = async () => new Response('unavailable', { status: 503 });
    const res503 = await trackedFetchA('/api/im/channels/ch_a/events/stream');
    await app.settle();
    assert.equal(res503.status, 503);
    assertStreamBadge(app, 'connecting', 'streamConnecting');

    nextResponse = async () => new Response(null, { status: 200 });
    const resNoBody = await trackedFetchA('/api/im/channels/ch_a/events/stream');
    await app.settle();
    assert.equal(resNoBody.status, 200);
    assert.equal(resNoBody.body, null);
    assertStreamBadge(app, 'connecting', 'streamConnecting');

    nextResponse = async () => okStreamResponse();
    const resOk = await trackedFetchA('/api/im/channels/ch_a/events/stream');
    await app.settle();
    assert.equal(resOk.status, 200);
    assert.ok(resOk.body);
    assertStreamBadge(app, 'live', 'streamLive');

    await app.sse.fail(new Error('stream dropped'));
    assertStreamBadge(app, 'offline', 'streamOffline');

    nextResponse = async () => okStreamResponse();
    await trackedFetchA('/api/im/channels/ch_a/events/stream');
    await app.settle();
    assertStreamBadge(app, 'live', 'streamLive');

    const lateResponse = createDeferred<Response>();
    nextResponse = () => lateResponse.promise;
    const inFlight = trackedFetchA('/api/im/channels/ch_a/events/stream');

    await app.open('Beta');
    assert.equal(subA.closed, true);
    assert.equal(app.sse.active().length, 1);
    assert.equal(app.sse.active()[0]!.channelId, 'ch_b');
    assertStreamBadge(app, 'connecting', 'streamConnecting');

    lateResponse.resolve(okStreamResponse());
    await inFlight;
    await app.settle();
    assertStreamBadge(app, 'connecting', 'streamConnecting');

    nextResponse = async () => okStreamResponse();
    await trackedFetchA('/api/im/channels/ch_a/events/stream');
    await app.settle();
    assertStreamBadge(app, 'connecting', 'streamConnecting');

    const subB = app.sse.active()[0]!;
    assert.equal(typeof subB.options.fetch, 'function');
    await subB.options.fetch!('/api/im/channels/ch_b/events/stream');
    await app.settle();
    assertStreamBadge(app, 'live', 'streamLive');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('[AC:stage-a-p0-flywheel#AC-4] [AC:stage-a-p0-flywheel#AC-5] preserves live SSE memories across concurrent loads, keeps pre-drain afterSeq accurate, and sanitizes bot catalog', async () => {
  await assertConcurrentMemoryLoadPreservesSse();
  await assertPreDrainSsePreservesHistoryCursor();
  await assertSanitizedBotCatalog();
});
