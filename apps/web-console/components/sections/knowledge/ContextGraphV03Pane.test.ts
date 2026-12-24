import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { translate } from '../../../lib/i18n/t.ts';
import type { Messages } from '../../../lib/i18n/messages/types.ts';
import { en } from '../../../lib/i18n/messages/en/index.ts';
import { zh } from '../../../lib/i18n/messages/zh/index.ts';
import {
  filterActiveConflictEdges,
  listConflictedNodes,
  normalizeConflictEdges,
} from '../../../lib/stage-a-bridge.ts';
import type {
  ContextGraphAddNodeInput,
  ContextGraphAddNodeResult,
  ContextGraphConflictEdge,
  ContextGraphForkResult,
  ContextGraphKnowledgeBundle,
  ContextGraphMergeResult,
  ContextGraphNode,
  ContextGraphNodesResult,
  ContextGraphResolveConflictResult,
  ContextGraphTimelineQueryInput,
  ContextGraphTimelineResult,
  EakbDistillResult,
  ImChannelRecord,
} from '../../../lib/stage-a-bridge-types.ts';

const localRequire = createRequire(import.meta.url);
const compiledCache = new Map<string, string>();

function compileSibling(fileName: string): string {
  const cached = compiledCache.get(fileName);
  if (cached) return cached;
  const source = readFileSync(new URL(`./${fileName}`, import.meta.url), 'utf8');
  const outputText = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
    fileName,
  }).outputText;
  compiledCache.set(fileName, outputText);
  return outputText;
}

const CSS_CLASSES = new Set(
  Array.from(
    readFileSync(new URL('./stage-a-bridge.module.css', import.meta.url), 'utf8').matchAll(
      /\.([A-Za-z_][A-Za-z0-9_-]*)/g,
    ),
    (m) => m[1]!,
  ),
);

const CSS_PROXY: Record<string, string> = new Proxy(
  {},
  {
    get(_target, prop) {
      if (typeof prop === 'symbol') return undefined;
      const name = String(prop);
      if (name === '__esModule' || name === 'default') return undefined;
      if (!CSS_CLASSES.has(name)) {
        throw new Error(`Unknown stage-a-bridge.module.css class: "${name}"`);
      }
      return name;
    },
  },
);

const CSS_MODULE = { __esModule: true, default: CSS_PROXY };

type TranslateFn = (key: string, vars?: Record<string, string | number>) => string;

function makeT(messages: Messages): TranslateFn {
  return (key: string, vars?: Record<string, string | number>) => translate(messages, key, vars);
}

interface HostProps {
  children?: React.ReactNode;
  disabled?: boolean;
  value?: string;
  placeholder?: string;
  role?: string;
  className?: string;
  'aria-pressed'?: boolean;
  onClick?: (event: { preventDefault: () => void; stopPropagation: () => void }) => unknown;
  onChange?: (event: {
    target: { value: string };
    currentTarget: { value: string };
    preventDefault: () => void;
  }) => unknown;
  onSubmit?: (event: { preventDefault: () => void; stopPropagation: () => void }) => unknown;
  [attr: string]: unknown;
}

function hostProps(node: React.ReactElement): HostProps {
  if (!node.props || typeof node.props !== 'object') return {};
  return node.props as HostProps;
}

function textOf(node: React.ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (React.isValidElement(node)) return textOf(hostProps(node).children);
  return '';
}

function walk(node: React.ReactNode, visit: (el: React.ReactElement) => void): void {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  if (!React.isValidElement(node)) return;
  visit(node);
  walk(hostProps(node).children, visit);
}

function findAllByAttr(
  tree: React.ReactNode,
  attrName: string,
  attrValue?: string,
): React.ReactElement[] {
  const matches: React.ReactElement[] = [];
  walk(tree, (el) => {
    const val = hostProps(el)[attrName];
    if (val === undefined) return;
    if (attrValue === undefined || String(val) === attrValue) {
      matches.push(el);
    }
  });
  return matches;
}

function findByAttr(
  tree: React.ReactNode,
  attrName: string,
  attrValue?: string,
): React.ReactElement | undefined {
  return findAllByAttr(tree, attrName, attrValue)[0];
}

function requireByAttr(
  tree: React.ReactNode,
  attrName: string,
  attrValue?: string,
): React.ReactElement {
  const found = findByAttr(tree, attrName, attrValue);
  if (!found) {
    throw new Error(`Expected element with ${attrName}${attrValue !== undefined ? `="${attrValue}"` : ''}`);
  }
  return found;
}

function htmlOf(tree: React.ReactNode): string {
  return renderToStaticMarkup(tree as React.ReactElement);
}

async function flush(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  await promise;
}

interface EffectRecord {
  deps?: unknown[];
  cleanup?: () => void;
  path: string;
}

interface PendingEffect {
  slotKey: string;
  path: string;
  fn: () => void | (() => void);
  deps?: unknown[];
}

function depsEqual(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return false;
  }
  return true;
}

interface BridgeCallLog {
  fetchNodes: string[];
  addNode: Array<{ graphId: string; input: ContextGraphAddNodeInput }>;
  queryTimeline: Array<{ graphId: string; input: ContextGraphTimelineQueryInput }>;
  resolveConflict: Array<{ graphId: string; winnerNodeId: string; loserNodeId: string }>;
  fork: Array<{ graphId: string; name?: string }>;
  merge: Array<{ targetGraphId: string; sourceGraphId: string }>;
  exportBundle: string[];
  distill: Array<{
    bundle: ContextGraphKnowledgeBundle;
    corpusId?: string;
    title?: string;
    targetDocId?: string;
    channelId?: string;
  }>;
}

interface BridgeHandlers {
  fetchContextGraphNodes?: (graphId: string) => Promise<ContextGraphNodesResult>;
  addContextGraphNodeApi?: (
    graphId: string,
    input: ContextGraphAddNodeInput,
  ) => Promise<ContextGraphAddNodeResult>;
  queryContextGraphTimelineApi?: (
    graphId: string,
    input: ContextGraphTimelineQueryInput,
  ) => Promise<ContextGraphTimelineResult>;
  resolveContextGraphConflictApi?: (
    graphId: string,
    winnerNodeId: string,
    loserNodeId: string,
  ) => Promise<ContextGraphResolveConflictResult>;
  forkContextGraphApi?: (graphId: string, name?: string) => Promise<ContextGraphForkResult>;
  mergeContextGraphApi?: (targetGraphId: string, sourceGraphId: string) => Promise<ContextGraphMergeResult>;
  exportContextGraphBundleApi?: (graphId: string) => Promise<ContextGraphKnowledgeBundle>;
  distillBundleToEakbApi?: (input: {
    bundle: ContextGraphKnowledgeBundle;
    corpusId?: string;
    title?: string;
    targetDocId?: string;
    channelId?: string;
  }) => Promise<EakbDistillResult>;
  listConflictedNodes?: (
    nodes: readonly ContextGraphNode[],
    conflicts?: readonly ContextGraphConflictEdge[],
  ) => ContextGraphNode[];
  filterActiveConflictEdges?: (
    edges: readonly ContextGraphConflictEdge[],
    nodes: readonly ContextGraphNode[],
  ) => ContextGraphConflictEdge[];
  normalizeConflictEdges?: (raw: unknown) => ContextGraphConflictEdge[];
}

interface NodeListExports {
  CONTEXT_GRAPH_NODE_KINDS: readonly string[];
  formatNodeKindLabel: (kind: string, t: TranslateFn) => string;
  formatNodeStatusLabel: (status: string, t: TranslateFn) => string;
  nodeStatusBadgeClass: (status: string) => string;
  summarizeNodePreview: (node: ContextGraphNode) => string;
  selectConflictedNodes: (
    nodes: readonly ContextGraphNode[],
    conflictEdges?: readonly ContextGraphConflictEdge[],
  ) => ContextGraphNode[];
  ContextGraphNodeList: React.ComponentType<Record<string, unknown>>;
}

interface OpsBarExports {
  buildAddNodePayload: (
    kind: string,
    content: string,
    resourceKey: string,
  ) => ContextGraphAddNodeInput | null;
  buildTimelineQueryPayload: (
    asOfValidTime: string,
    asOfRecordedTime?: string,
    resourceKey?: string,
  ) => ContextGraphTimelineQueryInput;
  canResolveConflict: (winnerNodeId: string, loserNodeId: string, busy: boolean) => boolean;
  formatDistillOutcome: (
    result: EakbDistillResult,
    t: TranslateFn,
  ) => { text: string; isError: boolean };
  ContextGraphOpsBar: React.ComponentType<Record<string, unknown>>;
}

interface PaneProps {
  channel?: ImChannelRecord | null;
  graphId?: string | null;
  channelId?: string | null;
  onDistilled?: (result: EakbDistillResult) => void;
  onGraphForked?: (childGraphId: string) => void;
}

interface PaneExports {
  resolveActiveGraphId: (graphId?: string | null, channel?: ImChannelRecord | null) => string;
  resolveActiveChannelId: (
    channelId?: string | null,
    channel?: ImChannelRecord | null,
  ) => string | undefined;
  isEmptyGraphFallback: (reason?: string) => boolean;
  applyConflictResolution: (
    nodes: readonly ContextGraphNode[],
    winner?: ContextGraphNode,
    loser?: ContextGraphNode,
  ) => ContextGraphNode[];
  upsertGraphNode: (
    nodes: readonly ContextGraphNode[],
    node?: ContextGraphNode,
  ) => ContextGraphNode[];
  reconcileLoadedConflicts: (
    prev: readonly ContextGraphConflictEdge[],
    incoming: readonly ContextGraphConflictEdge[] | undefined,
    nodes: readonly ContextGraphNode[],
  ) => ContextGraphConflictEdge[];
  appendMergeConflicts: (
    prev: readonly ContextGraphConflictEdge[],
    incoming: readonly ContextGraphConflictEdge[] | undefined,
    nodes: readonly ContextGraphNode[],
  ) => ContextGraphConflictEdge[];
  pruneResolvedConflicts: (
    prev: readonly ContextGraphConflictEdge[],
    loserId: string,
  ) => ContextGraphConflictEdge[];
  ContextGraphV03Pane: React.ComponentType<PaneProps>;
}

function createBridgeMock(handlers: BridgeHandlers) {
  const calls: BridgeCallLog = {
    fetchNodes: [],
    addNode: [],
    queryTimeline: [],
    resolveConflict: [],
    fork: [],
    merge: [],
    exportBundle: [],
    distill: [],
  };

  const api = {
    listConflictedNodes(
      nodes: readonly ContextGraphNode[],
      conflicts: readonly ContextGraphConflictEdge[] = [],
    ) {
      return handlers.listConflictedNodes
        ? handlers.listConflictedNodes(nodes, conflicts)
        : listConflictedNodes(nodes, conflicts);
    },
    filterActiveConflictEdges(
      edges: readonly ContextGraphConflictEdge[],
      nodes: readonly ContextGraphNode[],
    ) {
      return handlers.filterActiveConflictEdges
        ? handlers.filterActiveConflictEdges(edges, nodes)
        : filterActiveConflictEdges(edges, nodes);
    },
    normalizeConflictEdges(raw: unknown) {
      return handlers.normalizeConflictEdges
        ? handlers.normalizeConflictEdges(raw)
        : normalizeConflictEdges(raw);
    },
    async fetchContextGraphNodes(graphId: string): Promise<ContextGraphNodesResult> {
      calls.fetchNodes.push(graphId);
      if (handlers.fetchContextGraphNodes) return handlers.fetchContextGraphNodes(graphId);
      return { applied: true, graphId, nodes: [] };
    },
    async addContextGraphNodeApi(
      graphId: string,
      input: ContextGraphAddNodeInput,
    ): Promise<ContextGraphAddNodeResult> {
      calls.addNode.push({ graphId, input });
      if (handlers.addContextGraphNodeApi) return handlers.addContextGraphNodeApi(graphId, input);
      return { applied: false, graphId, fallbackReason: 'unmocked' };
    },
    async queryContextGraphTimelineApi(
      graphId: string,
      input: ContextGraphTimelineQueryInput,
    ): Promise<ContextGraphTimelineResult> {
      calls.queryTimeline.push({ graphId, input });
      if (handlers.queryContextGraphTimelineApi) {
        return handlers.queryContextGraphTimelineApi(graphId, input);
      }
      return { applied: true, graphId, entries: [] };
    },
    async resolveContextGraphConflictApi(
      graphId: string,
      winnerNodeId: string,
      loserNodeId: string,
    ): Promise<ContextGraphResolveConflictResult> {
      calls.resolveConflict.push({ graphId, winnerNodeId, loserNodeId });
      if (handlers.resolveContextGraphConflictApi) {
        return handlers.resolveContextGraphConflictApi(graphId, winnerNodeId, loserNodeId);
      }
      return { applied: false, graphId, fallbackReason: 'unmocked' };
    },
    async forkContextGraphApi(graphId: string, name?: string): Promise<ContextGraphForkResult> {
      calls.fork.push({ graphId, name });
      if (handlers.forkContextGraphApi) return handlers.forkContextGraphApi(graphId, name);
      return { applied: false, parentGraphId: graphId, fallbackReason: 'unmocked' };
    },
    async mergeContextGraphApi(
      targetGraphId: string,
      sourceGraphId: string,
    ): Promise<ContextGraphMergeResult> {
      calls.merge.push({ targetGraphId, sourceGraphId });
      if (handlers.mergeContextGraphApi) {
        return handlers.mergeContextGraphApi(targetGraphId, sourceGraphId);
      }
      return { applied: false, targetGraphId, sourceGraphId, fallbackReason: 'unmocked' };
    },
    async exportContextGraphBundleApi(graphId: string): Promise<ContextGraphKnowledgeBundle> {
      calls.exportBundle.push(graphId);
      if (handlers.exportContextGraphBundleApi) {
        return handlers.exportContextGraphBundleApi(graphId);
      }
      return { applied: false, graphId, items: [], markdown: '', fallbackReason: 'unmocked' };
    },
    async distillBundleToEakbApi(input: {
      bundle: ContextGraphKnowledgeBundle;
      corpusId?: string;
      title?: string;
      targetDocId?: string;
      channelId?: string;
    }): Promise<EakbDistillResult> {
      calls.distill.push(input);
      if (handlers.distillBundleToEakbApi) return handlers.distillBundleToEakbApi(input);
      return { applied: false, fallbackReason: 'unmocked' };
    },
  };

  return { api, calls };
}

function loadContextGraphModules(
  messages: Messages,
  fakeReact: Record<string | symbol, unknown>,
  bridgeApi: Record<string, unknown>,
) {
  const t = makeT(messages);
  const locale = messages === zh ? 'zh' : 'en';
  const moduleCache = new Map<string, Record<string, unknown>>();

  const evalSibling = (fileName: string): Record<string, unknown> => {
    const existing = moduleCache.get(fileName);
    if (existing) return existing;
    const mod = { exports: {} as Record<string, unknown> };
    moduleCache.set(fileName, mod.exports);
    const code = compileSibling(fileName);
    new Function('require', 'module', 'exports', code)(req, mod, mod.exports);
    moduleCache.set(fileName, mod.exports);
    return mod.exports;
  };

  const req = (id: string): unknown => {
    if (id === 'react') return fakeReact;
    if (id === 'react/jsx-runtime' || id === 'react/jsx-dev-runtime') return localRequire(id);
    if (id === '@/lib/i18n' || id.endsWith('/lib/i18n')) {
      return { useI18n: () => ({ t, locale }) };
    }
    if (id === '@/lib/stage-a-bridge' || id === '@/lib/stage-a-bridge.ts') {
      return bridgeApi;
    }
    if (id === '@/lib/stage-a-bridge-types' || id === '@/lib/stage-a-bridge-types.ts') {
      return {};
    }
    if (id.endsWith('.module.css') || id.endsWith('.css')) {
      return CSS_MODULE;
    }
    if (id === './ContextGraphNodeList' || id === './ContextGraphNodeList.tsx') {
      return evalSibling('ContextGraphNodeList.tsx');
    }
    if (id === './ContextGraphOpsBar' || id === './ContextGraphOpsBar.tsx') {
      return evalSibling('ContextGraphOpsBar.tsx');
    }
    if (id === './ContextGraphV03Pane' || id === './ContextGraphV03Pane.tsx') {
      return evalSibling('ContextGraphV03Pane.tsx');
    }
    return localRequire(id);
  };

  const nodeList = evalSibling('ContextGraphNodeList.tsx') as unknown as NodeListExports;
  const opsBar = evalSibling('ContextGraphOpsBar.tsx') as unknown as OpsBarExports;
  const pane = evalSibling('ContextGraphV03Pane.tsx') as unknown as PaneExports;

  return { nodeList, opsBar, pane };
}

function mountPane(
  messages: Messages,
  initialProps: PaneProps,
  initialHandlers: BridgeHandlers = {},
) {
  const handlers: BridgeHandlers = { ...initialHandlers };
  const { api: bridgeApi, calls } = createBridgeMock(handlers);

  const stateStore = new Map<string, unknown>();
  const refStore = new Map<string, { current: unknown }>();
  const memoStore = new Map<string, { deps?: unknown[]; value: unknown }>();
  const effectStore = new Map<string, EffectRecord>();

  let currentPath = 'root';
  let currentHookIdx = 0;
  let stateDirty = false;
  let activePaths = new Set<string>();
  let pendingEffects: PendingEffect[] = [];

  const fakeReact: Record<string | symbol, unknown> = {
    ...React,
    __esModule: true,
    useState(init: unknown) {
      const slotKey = `${currentPath}#${currentHookIdx++}`;
      if (!stateStore.has(slotKey)) {
        stateStore.set(slotKey, typeof init === 'function' ? (init as () => unknown)() : init);
      }
      const setState = (next: unknown) => {
        const prev = stateStore.get(slotKey);
        const resolved =
          typeof next === 'function' ? (next as (p: unknown) => unknown)(prev) : next;
        if (!Object.is(prev, resolved)) {
          stateStore.set(slotKey, resolved);
          stateDirty = true;
        }
      };
      return [stateStore.get(slotKey), setState];
    },
    useReducer(
      reducer: (state: unknown, action: unknown) => unknown,
      initArg: unknown,
      initFn?: (arg: unknown) => unknown,
    ) {
      const slotKey = `${currentPath}#${currentHookIdx++}`;
      if (!stateStore.has(slotKey)) {
        stateStore.set(slotKey, initFn ? initFn(initArg) : initArg);
      }
      const dispatch = (action: unknown) => {
        const prev = stateStore.get(slotKey);
        const next = reducer(prev, action);
        if (!Object.is(prev, next)) {
          stateStore.set(slotKey, next);
          stateDirty = true;
        }
      };
      return [stateStore.get(slotKey), dispatch];
    },
    useRef(initial: unknown) {
      const slotKey = `${currentPath}#${currentHookIdx++}`;
      if (!refStore.has(slotKey)) {
        refStore.set(slotKey, { current: initial });
      }
      return refStore.get(slotKey);
    },
    useMemo(factory: () => unknown, deps?: unknown[]) {
      const slotKey = `${currentPath}#${currentHookIdx++}`;
      const prev = memoStore.get(slotKey);
      if (prev && deps !== undefined && depsEqual(prev.deps, deps)) {
        return prev.value;
      }
      const value = factory();
      memoStore.set(slotKey, { deps, value });
      return value;
    },
    useCallback(fn: unknown, deps?: unknown[]) {
      const slotKey = `${currentPath}#${currentHookIdx++}`;
      const prev = memoStore.get(slotKey);
      if (prev && deps !== undefined && depsEqual(prev.deps, deps)) {
        return prev.value;
      }
      memoStore.set(slotKey, { deps, value: fn });
      return fn;
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const slotKey = `${currentPath}#${currentHookIdx++}`;
      pendingEffects.push({ slotKey, path: currentPath, fn, deps });
    },
    useLayoutEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const slotKey = `${currentPath}#${currentHookIdx++}`;
      pendingEffects.push({ slotKey, path: currentPath, fn, deps });
    },
    useId() {
      const slotKey = `${currentPath}#${currentHookIdx++}`;
      return slotKey;
    },
  };
  fakeReact.default = fakeReact;

  const modules = loadContextGraphModules(messages, fakeReact, bridgeApi);
  const Pane = modules.pane.ContextGraphV03Pane;
  if (!Pane) throw new Error('ContextGraphV03Pane export missing');

  let currentProps: PaneProps = { ...initialProps };
  let lastTree: React.ReactNode = null;

  function expand(node: React.ReactNode, path: string): React.ReactNode {
    if (Array.isArray(node)) {
      return node.map((child, idx) => {
        const keyPart =
          React.isValidElement(child) && child.key != null ? `k(${String(child.key)})` : String(idx);
        return expand(child, `${path}[${keyPart}]`);
      });
    }
    if (!React.isValidElement(node)) return node;

    let renderFn: ((props: unknown) => React.ReactNode) | null = null;
    if (typeof node.type === 'function') {
      renderFn = node.type as (props: unknown) => React.ReactNode;
    } else if (
      typeof node.type === 'object' &&
      node.type !== null &&
      'type' in node.type &&
      typeof (node.type as { type: unknown }).type === 'function'
    ) {
      renderFn = (node.type as { type: (props: unknown) => React.ReactNode }).type;
    }

    if (renderFn) {
      const compPath = `${path}/${renderFn.name || 'Comp'}`;
      const prevPath = currentPath;
      const prevIdx = currentHookIdx;
      currentPath = compPath;
      currentHookIdx = 0;
      activePaths.add(compPath);
      let rendered: React.ReactNode;
      try {
        rendered = renderFn(node.props);
      } finally {
        currentPath = prevPath;
        currentHookIdx = prevIdx;
      }
      return expand(rendered, compPath);
    }

    const props = hostProps(node);
    if (props.children === undefined) return node;
    const tag = typeof node.type === 'string' ? node.type : 'frag';
    const expanded = expand(props.children, `${path}.${tag}`);
    if (Array.isArray(expanded)) {
      return React.cloneElement(node, undefined, ...expanded);
    }
    return React.cloneElement(node, undefined, expanded);
  }

  function cleanupUnmounted(mounted: Set<string>): void {
    for (const [slotKey, record] of [...effectStore.entries()]) {
      if (!mounted.has(record.path)) {
        record.cleanup?.();
        effectStore.delete(slotKey);
      }
    }
    const prune = (map: Map<string, unknown>) => {
      for (const slotKey of [...map.keys()]) {
        const sep = slotKey.lastIndexOf('#');
        const ownerPath = sep >= 0 ? slotKey.slice(0, sep) : slotKey;
        if (!mounted.has(ownerPath)) map.delete(slotKey);
      }
    };
    prune(stateStore);
    prune(refStore);
    prune(memoStore);
  }

  function runEffects(effects: PendingEffect[]): void {
    for (const eff of effects) {
      const prev = effectStore.get(eff.slotKey);
      const shouldRun = !prev || eff.deps === undefined || !depsEqual(prev.deps, eff.deps);
      if (!shouldRun) continue;
      prev?.cleanup?.();
      const cleanup = eff.fn();
      effectStore.set(eff.slotKey, {
        deps: eff.deps,
        cleanup: typeof cleanup === 'function' ? cleanup : undefined,
        path: eff.path,
      });
    }
  }

  function render(): React.ReactNode {
    for (let pass = 0; pass < 10; pass += 1) {
      stateDirty = false;
      activePaths = new Set<string>();
      pendingEffects = [];
      lastTree = expand(React.createElement(Pane, currentProps), 'root');
      cleanupUnmounted(activePaths);
      runEffects(pendingEffects);
      if (!stateDirty) break;
    }
    return lastTree;
  }

  async function settle(): Promise<React.ReactNode> {
    await flush();
    render();
    await flush();
    return render();
  }

  function setInput(inputName: string, value: string): React.ReactNode {
    const el = requireByAttr(lastTree, 'data-cg-input', inputName);
    hostProps(el).onChange?.({
      target: { value },
      currentTarget: { value },
      preventDefault() {},
    });
    return render();
  }

  async function clickAttr(attrName: string, attrValue: string): Promise<React.ReactNode> {
    const el = requireByAttr(lastTree, attrName, attrValue);
    assert.notEqual(
      hostProps(el).disabled,
      true,
      `Expected ${attrName}="${attrValue}" to be enabled before click`,
    );
    await Promise.resolve(
      hostProps(el).onClick?.({ preventDefault() {}, stopPropagation() {} }),
    );
    return settle();
  }

  async function submitForm(formName: string): Promise<React.ReactNode> {
    const el = requireByAttr(lastTree, 'data-cg-form', formName);
    let prevented = false;
    await Promise.resolve(
      hostProps(el).onSubmit?.({
        preventDefault() {
          prevented = true;
        },
        stopPropagation() {},
      }),
    );
    assert.equal(prevented, true, `Expected form "${formName}" submit to call preventDefault()`);
    return settle();
  }

  function rerender(nextProps: PaneProps): React.ReactNode {
    currentProps = { ...nextProps };
    return render();
  }

  function unmount(): void {
    cleanupUnmounted(new Set<string>());
  }

  render();

  return {
    modules,
    calls,
    handlers,
    get tree() {
      return lastTree;
    },
    html: () => htmlOf(lastTree),
    text: () => textOf(lastTree),
    render,
    settle,
    setInput,
    clickAttr,
    submitForm,
    rerender,
    unmount,
  };
}

function sampleChannel(overrides: Partial<ImChannelRecord> = {}): ImChannelRecord {
  return {
    id: 'ch-release-42',
    kind: 'bbs_topic',
    title: 'Release architecture review',
    ownerId: 'user-lead',
    topicStatus: 'open',
    contextGraphId: 'ch_graph_release_42',
    createdAt: '2026-12-24T01:00:00Z',
    updatedAt: '2026-12-24T02:00:00Z',
    ...overrides,
  };
}

function sampleNode(overrides: Partial<ContextGraphNode> = {}): ContextGraphNode {
  return {
    id: 'node-1',
    kind: 'fact',
    content: 'Production deploys require green CI checks.',
    status: 'active',
    version: 1,
    resourceKey: 'policy:deploy',
    validFrom: '2026-12-24T01:00:00Z',
    recordedAt: '2026-12-24T01:05:00Z',
    ...overrides,
  };
}

function sampleConflictEdge(
  sourceId: string,
  targetId: string,
  overrides: Partial<ContextGraphConflictEdge> = {},
): ContextGraphConflictEdge {
  return {
    id: `edge-${sourceId}-${targetId}`,
    graphId: 'ch_graph_release_42',
    sourceId,
    targetId,
    kind: 'conflicts_with',
    weight: 1,
    metadata: { resourceKey: 'policy:deploy' },
    createdAt: '2026-12-24T02:00:00Z',
    ...overrides,
  };
}

function sampleBundle(graphId = 'ch_graph_release_42'): ContextGraphKnowledgeBundle {
  return {
    applied: true,
    graphId,
    generatedAt: '2026-12-24T05:00:00Z',
    items: [
      {
        nodeId: 'n-1',
        kind: 'decision',
        summary: 'Use blue-green rollout',
        content: 'All production deploys use blue-green rollout with 10m bake.',
      },
      {
        nodeId: 'n-2',
        kind: 'fact',
        summary: 'Zero-downtime health check',
        content: 'Readiness probe validates DB migration state before traffic shift.',
      },
    ],
    markdown: '# Active Knowledge Bundle\n\n- Use blue-green rollout\n- Zero-downtime health check',
  };
}

test('pure helpers cover graph IDs, node formatting, real conflict edges, and bi-temporal payloads [AC:stage-a-web-console-ui#AC-3]', () => {
  const { api: bridgeApi } = createBridgeMock({});
  const { nodeList, opsBar, pane } = loadContextGraphModules(en, { ...React, __esModule: true, default: React }, bridgeApi);
  const tEn = makeT(en);
  const tZh = makeT(zh);
  const ch = sampleChannel();

  // ContextGraphV03Pane helpers
  assert.equal(pane.resolveActiveGraphId('  explicit_g  ', ch), 'explicit_g');
  assert.equal(pane.resolveActiveGraphId('   ', ch), 'ch_graph_release_42');
  assert.equal(pane.resolveActiveGraphId(null, sampleChannel({ contextGraphId: undefined })), '');
  assert.equal(pane.resolveActiveGraphId(undefined, null), '');

  assert.equal(pane.resolveActiveChannelId('  explicit_ch  ', ch), 'explicit_ch');
  assert.equal(pane.resolveActiveChannelId('', ch), 'ch-release-42');
  assert.equal(pane.resolveActiveChannelId(null, null), undefined);

  assert.equal(pane.isEmptyGraphFallback('graph_not_found'), true);
  assert.equal(pane.isEmptyGraphFallback('not_found'), true);
  assert.equal(pane.isEmptyGraphFallback('http_404'), true);
  assert.equal(pane.isEmptyGraphFallback('timeout'), false);
  assert.equal(pane.isEmptyGraphFallback(undefined), false);

  const n1 = sampleNode({ id: 'n-1', status: 'active', version: 2 });
  const n2 = sampleNode({ id: 'n-2', status: 'active', version: 2 });
  const n3 = sampleNode({ id: 'n-3', status: 'active', version: 1 });
  const resolvedWin = { ...n1, status: 'active', version: 3 };
  const resolvedLose = { ...n2, status: 'superseded', supersededBy: 'n-1', version: 3 };
  const afterConflict = pane.applyConflictResolution([n1, n2, n3], resolvedWin, resolvedLose);
  assert.equal(afterConflict.length, 3);
  assert.equal(afterConflict[0]?.status, 'active');
  assert.equal(afterConflict[1]?.status, 'superseded');
  assert.equal(afterConflict[1]?.supersededBy, 'n-1');
  assert.equal(afterConflict[2]?.id, 'n-3');
  assert.equal(n2.status, 'active'); // immutable

  const extraWin = sampleNode({ id: 'n-extra', status: 'active' });
  assert.equal(pane.applyConflictResolution([n3], extraWin, undefined).length, 2);

  // Conflict edge reconciliation, merge append, and resolution pruning
  const edge12 = sampleConflictEdge('n-1', 'n-2');
  const edge13 = sampleConflictEdge('n-1', 'n-3');
  assert.deepEqual(pane.reconcileLoadedConflicts([], [edge12], [n1, n2, n3]), [edge12]);
  assert.deepEqual(pane.reconcileLoadedConflicts([edge12], undefined, [n1, n2, n3]), [edge12]);
  assert.deepEqual(pane.reconcileLoadedConflicts([edge12], undefined, afterConflict), []);
  assert.deepEqual(pane.reconcileLoadedConflicts([edge12], [], [n1, n2, n3]), []);

  const appended = pane.appendMergeConflicts(
    [edge12],
    [sampleConflictEdge('n-2', 'n-1', { id: 'edge-dup' }), edge13],
    [n1, n2, n3],
  );
  assert.deepEqual(appended.map((e) => `${e.sourceId}::${e.targetId}`), ['n-1::n-2', 'n-1::n-3']);
  assert.deepEqual(
    pane.pruneResolvedConflicts(appended, 'n-2').map((e) => `${e.sourceId}::${e.targetId}`),
    ['n-1::n-3'],
  );

  const inserted = pane.upsertGraphNode([n1], n3);
  assert.deepEqual(inserted.map((n) => n.id), ['n-1', 'n-3']);
  const updated = pane.upsertGraphNode(inserted, { ...n1, version: 9 });
  assert.equal(updated.length, 2);
  assert.equal(updated[0]?.version, 9);
  assert.deepEqual(pane.upsertGraphNode([n1], undefined).map((n) => n.id), ['n-1']);

  // ContextGraphNodeList helpers
  assert.deepEqual([...nodeList.CONTEXT_GRAPH_NODE_KINDS], [
    'fact',
    'decision',
    'hypothesis',
    'artifact',
    'constraint',
    'task',
    'summary',
  ]);
  assert.equal(nodeList.formatNodeKindLabel('decision', tEn), 'Decision');
  assert.equal(nodeList.formatNodeKindLabel('decision', tZh), '决策');
  assert.equal(nodeList.formatNodeKindLabel('custom_kind', tEn), 'custom_kind');

  assert.equal(nodeList.formatNodeStatusLabel('active', tEn), 'Active');
  assert.equal(nodeList.formatNodeStatusLabel('superseded', tEn), 'Superseded');
  assert.equal(nodeList.formatNodeStatusLabel('retracted', tEn), 'Retracted');
  assert.equal(nodeList.formatNodeStatusLabel('retracted', tZh), '已撤回');
  assert.equal(nodeList.formatNodeStatusLabel('conflicted', tEn), 'conflicted');
  assert.equal(nodeList.formatNodeStatusLabel('archived', tEn), 'archived');
  assert.equal(nodeList.formatNodeStatusLabel('pending_custom', tEn), 'pending_custom');

  assert.equal(nodeList.nodeStatusBadgeClass('active'), 'badge badgeAccent');
  assert.equal(nodeList.nodeStatusBadgeClass('superseded'), 'badge');
  assert.equal(nodeList.nodeStatusBadgeClass('retracted'), 'badge');
  assert.equal(nodeList.nodeStatusBadgeClass('unknown_status'), 'badge');

  assert.equal(
    nodeList.summarizeNodePreview(sampleNode({ summary: '  Concise summary  ', content: 'Longer content' })),
    'Concise summary',
  );
  assert.equal(
    nodeList.summarizeNodePreview(sampleNode({ summary: '   ', content: 'Fallback content' })),
    'Fallback content',
  );
  assert.equal(
    nodeList.summarizeNodePreview(sampleNode({ summary: undefined, content: 'Direct content' })),
    'Direct content',
  );

  // Conflict detection is driven strictly by active nodes + conflicts_with edges (never phantom status)
  const mixedNodes = [
    sampleNode({ id: 'a', status: 'active' }),
    sampleNode({ id: 'b', status: 'active' }),
    sampleNode({ id: 's', status: 'superseded' }),
    sampleNode({ id: 'r', status: 'retracted' }),
  ];
  assert.deepEqual(nodeList.selectConflictedNodes(mixedNodes), []);
  assert.deepEqual(
    nodeList.selectConflictedNodes(mixedNodes, [
      sampleConflictEdge('a', 'b'),
      sampleConflictEdge('a', 's'),
      sampleConflictEdge('b', 'r'),
    ]).map((n) => n.id),
    ['a', 'b'],
  );
  assert.deepEqual(
    nodeList.selectConflictedNodes([sampleNode({ id: 'phantom', status: 'conflicted' })], []),
    [],
  );

  // ContextGraphOpsBar helpers
  assert.equal(opsBar.buildAddNodePayload('fact', '   ', 'policy:a'), null);
  assert.deepEqual(opsBar.buildAddNodePayload('decision', '  Ship v2  ', '  '), {
    kind: 'decision',
    content: 'Ship v2',
  });
  assert.deepEqual(opsBar.buildAddNodePayload('constraint', '  Freeze Friday ', ' policy:freeze '), {
    kind: 'constraint',
    content: 'Freeze Friday',
    resourceKey: 'policy:freeze',
  });

  assert.deepEqual(opsBar.buildTimelineQueryPayload('  ', '  ', ''), {});
  assert.deepEqual(
    opsBar.buildTimelineQueryPayload(
      ' 2026-12-24T04:00:00Z ',
      ' 2026-12-24T05:00:00Z ',
      ' policy:deploy ',
    ),
    {
      asOfValidTime: '2026-12-24T04:00:00Z',
      asOfRecordedTime: '2026-12-24T05:00:00Z',
      resourceKey: 'policy:deploy',
    },
  );
  assert.deepEqual(
    opsBar.buildTimelineQueryPayload('', ' 2026-12-24T05:00:00Z ', ''),
    { asOfRecordedTime: '2026-12-24T05:00:00Z' },
  );

  assert.equal(opsBar.canResolveConflict('n-1', 'n-2', false), true);
  assert.equal(opsBar.canResolveConflict('n-1', 'n-2', true), false);
  assert.equal(opsBar.canResolveConflict(' n-1 ', 'n-1', false), false);
  assert.equal(opsBar.canResolveConflict('', 'n-2', false), false);
  assert.equal(opsBar.canResolveConflict('n-1', '   ', false), false);

  const freshOutcome = opsBar.formatDistillOutcome(
    {
      applied: true,
      proposal: {
        proposal_id: 'pr-101',
        corpus_id: 'corp-main',
        title: 'Deploy policy',
        authority_tier: 'l1_verified_agent',
        content: '# Policy',
        status: 'pending',
      },
    },
    tEn,
  );
  assert.equal(freshOutcome.isError, false);
  assert.equal(freshOutcome.text, 'Submitted Knowledge PR pr-101 (status: pending).');

  const dedupedOutcome = opsBar.formatDistillOutcome(
    {
      applied: true,
      deduped: true,
      proposal: {
        proposal_id: 'pr-101',
        corpus_id: 'corp-main',
        title: 'Deploy policy',
        authority_tier: 'l1_verified_agent',
        content: '# Policy',
        status: 'pending',
      },
    },
    tZh,
  );
  assert.equal(dedupedOutcome.isError, false);
  assert.equal(dedupedOutcome.text, '命中幂等去重，复用既有提案 pr-101。');

  const failedOutcome = opsBar.formatDistillOutcome(
    { applied: false, fallbackReason: 'eakb_disabled' },
    tEn,
  );
  assert.equal(failedOutcome.isError, true);
  assert.equal(failedOutcome.text, 'Distillation did not apply: eakb_disabled');
});

test('no-channel empty state renders localized guidance in zh and en without leaked keys [AC:stage-a-web-console-ui#AC-3] [AC:stage-a-web-console-ui#AC-5]', () => {
  for (const messages of [zh, en] as const) {
    const t = makeT(messages);
    const harness = mountPane(messages, { channel: null });
    const html = harness.html();
    const text = harness.text();

    assert.ok(findByAttr(harness.tree, 'data-cg-pane', 'true'));
    assert.ok(findByAttr(harness.tree, 'data-cg-empty', 'true'));
    assert.equal(harness.calls.fetchNodes.length, 0);
    assert.equal(text.includes(t('stageABridge.cg.noChannel')), true);
    assert.equal(text.includes(t('stageABridge.cg.title')), true);
    assert.equal(text.includes(t('stageABridge.cg.desc')), true);
    assert.equal(html.includes('stageABridge.'), false);
  }
});

test('loads node list with real conflict edges, bi-temporal labels, retracted status, and upstream error recovery [AC:stage-a-web-console-ui#AC-3]', async () => {
  const ch = sampleChannel();
  const initialNodes: ContextGraphNode[] = [
    sampleNode({
      id: 'n-act',
      kind: 'decision',
      status: 'active',
      version: 3,
      resourceKey: 'policy:rollout',
      summary: 'Canary first',
      validFrom: '2026-12-24T01:00:00Z',
      recordedAt: '2026-12-24T01:10:00Z',
    }),
    sampleNode({
      id: 'n-conf-a',
      kind: 'fact',
      status: 'active',
      version: 2,
      resourceKey: 'policy:window',
    }),
    sampleNode({
      id: 'n-conf-b',
      kind: 'fact',
      status: 'active',
      version: 2,
      resourceKey: 'policy:window',
    }),
    sampleNode({ id: 'n-sup', kind: 'hypothesis', status: 'superseded', version: 1, supersededBy: 'n-act' }),
    sampleNode({ id: 'n-ret', kind: 'artifact', status: 'retracted', version: 4 }),
  ];
  const initialConflicts: ContextGraphConflictEdge[] = [
    sampleConflictEdge('n-conf-a', 'n-conf-b', { metadata: { resourceKey: 'policy:window' } }),
  ];

  const harness = mountPane(en, { channel: ch }, {
    fetchContextGraphNodes: async (graphId) => ({
      applied: true,
      graphId,
      nodes: initialNodes,
      conflicts: initialConflicts,
    }),
  });
  await harness.settle();

  const html = harness.html();
  assert.deepEqual(harness.calls.fetchNodes, ['ch_graph_release_42']);
  assert.ok(findByAttr(harness.tree, 'data-cg-pane', 'true'));
  assert.ok(findByAttr(harness.tree, 'data-cg-graph-id', 'ch_graph_release_42'));
  assert.ok(findByAttr(harness.tree, 'data-cg-node-list', 'true'));
  assert.equal(findByAttr(harness.tree, 'data-cg-alert', 'true'), undefined);
  assert.equal(html.includes('Active graph: ch_graph_release_42'), true);
  assert.equal(html.includes('Canary first'), true);
  assert.equal(html.includes('policy:rollout'), true);
  assert.equal(html.includes('v3'), true);
  assert.equal(html.includes('Active'), true);
  assert.equal(html.includes('Conflicted'), true);
  assert.equal(html.includes('Superseded'), true);
  assert.equal(html.includes('Retracted'), true);
  assert.equal(html.includes('badgeAccent'), true);
  assert.equal(html.includes('badgeDanger'), true);

  // Active node without conflict edge is NOT marked conflicted; both bi-temporal axes are labeled
  const cleanNodeEl = requireByAttr(harness.tree, 'data-cg-node-id', 'n-act');
  assert.equal(findByAttr(cleanNodeEl, 'data-cg-node-conflicted'), undefined);
  assert.equal(
    textOf(requireByAttr(cleanNodeEl, 'data-cg-valid-from', '2026-12-24T01:00:00Z')),
    'Valid: 2026-12-24T01:00:00Z',
  );
  assert.equal(
    textOf(requireByAttr(cleanNodeEl, 'data-cg-recorded-at', '2026-12-24T01:10:00Z')),
    'Recorded: 2026-12-24T01:10:00Z',
  );

  // Participating active nodes show BOTH real Active status AND danger conflict indicator
  for (const id of ['n-conf-a', 'n-conf-b']) {
    const nodeEl = requireByAttr(harness.tree, 'data-cg-node-id', id);
    assert.equal(hostProps(nodeEl)['data-cg-node-status'], 'active');
    const conflictBadge = requireByAttr(nodeEl, 'data-cg-node-conflicted', 'true');
    assert.equal(textOf(conflictBadge), 'Conflicted');
    assert.equal(String(hostProps(conflictBadge).className).includes('badgeDanger'), true);
    assert.equal(textOf(nodeEl).includes('Active'), true);
  }
  assert.ok(findByAttr(harness.tree, 'data-cg-node-status', 'retracted'));
  assert.ok(findByAttr(harness.tree, 'data-cg-conflicted-count', '1'));
  assert.ok(findByAttr(harness.tree, 'data-cg-conflict-pair', 'n-conf-a::n-conf-b'));
  assert.equal(html.includes('Unresolved conflict pairs (1)'), true);
  assert.equal(html.includes('n-conf-a ↔ n-conf-b'), true);

  // Selecting a node marks aria-pressed
  await harness.clickAttr('data-cg-node-select', 'n-act');
  assert.equal(hostProps(requireByAttr(harness.tree, 'data-cg-node-select', 'n-act'))['aria-pressed'], true);

  // graph_not_found renders empty state without alert and shows no active conflicts
  const emptyHarness = mountPane(en, { channel: ch }, {
    fetchContextGraphNodes: async (graphId) => ({
      applied: false,
      graphId,
      nodes: [],
      fallbackReason: 'graph_not_found',
    }),
  });
  await emptyHarness.settle();
  const emptyHtml = emptyHarness.html();
  assert.equal(findByAttr(emptyHarness.tree, 'data-cg-alert', 'true'), undefined);
  assert.equal(emptyHtml.includes('role="alert"'), false);
  assert.equal(emptyHtml.includes(en.stageABridge.cg.emptyNodes), true);
  assert.equal(emptyHtml.includes(en.stageABridge.cg.noActiveConflicts), true);

  // Upstream failure renders role="alert" with errorPrefix and recovers on manual refresh
  let shouldFail = true;
  const errHarness = mountPane(en, { channel: ch }, {
    fetchContextGraphNodes: async (graphId) =>
      shouldFail
        ? { applied: false, graphId, nodes: [], fallbackReason: 'timeout' }
        : { applied: true, graphId, nodes: [initialNodes[0]!] },
  });
  await errHarness.settle();
  const errHtml = errHarness.html();
  assert.ok(findByAttr(errHarness.tree, 'data-cg-alert', 'true'));
  assert.equal(errHtml.includes('role="alert"'), true);
  assert.equal(errHtml.includes('Action failed: timeout'), true);

  shouldFail = false;
  await errHarness.clickAttr('data-cg-btn', 'refresh-nodes');
  assert.equal(findByAttr(errHarness.tree, 'data-cg-alert', 'true'), undefined);
  assert.ok(findByAttr(errHarness.tree, 'data-cg-node-id', 'n-act'));
});

test('adds a new node and surfaces CAS conflict with automatic refresh [AC:stage-a-web-console-ui#AC-3]', async () => {
  const ch = sampleChannel();
  let serverNodes: ContextGraphNode[] = [sampleNode({ id: 'n-init', content: 'Initial fact' })];
  let failCas = false;

  const harness = mountPane(en, { channel: ch }, {
    fetchContextGraphNodes: async (graphId) => ({ applied: true, graphId, nodes: [...serverNodes] }),
    addContextGraphNodeApi: async (graphId, input) => {
      if (failCas) {
        return { applied: false, graphId, conflict: true, fallbackReason: 'cas_conflict' };
      }
      const created: ContextGraphNode = {
        id: 'n-created',
        kind: input.kind,
        content: input.content,
        resourceKey: input.resourceKey,
        status: 'active',
        version: 1,
      };
      serverNodes = [...serverNodes, created];
      return { applied: true, graphId, node: created };
    },
  });
  await harness.settle();

  harness.setInput('node-kind', 'decision');
  harness.setInput('node-content', 'Adopt staged rollout for daemon');
  harness.setInput('node-resource-key', 'policy:rollout');
  await harness.submitForm('add-node');

  assert.equal(harness.calls.addNode.length, 1);
  assert.deepEqual(harness.calls.addNode[0], {
    graphId: 'ch_graph_release_42',
    input: {
      kind: 'decision',
      content: 'Adopt staged rollout for daemon',
      resourceKey: 'policy:rollout',
    },
  });
  assert.ok(findByAttr(harness.tree, 'data-cg-node-id', 'n-created'));
  assert.equal(harness.html().includes('Adopt staged rollout for daemon'), true);
  // Inputs clear after successful add
  assert.equal(hostProps(requireByAttr(harness.tree, 'data-cg-input', 'node-content')).value, '');
  assert.equal(hostProps(requireByAttr(harness.tree, 'data-cg-input', 'node-resource-key')).value, '');

  // CAS conflict path: surfaces alert and refreshes node list
  failCas = true;
  const fetchCountBeforeCas = harness.calls.fetchNodes.length;
  harness.setInput('node-content', 'Conflicting rollout policy');
  harness.setInput('node-resource-key', 'policy:rollout');
  await harness.submitForm('add-node');

  assert.ok(findByAttr(harness.tree, 'data-cg-alert', 'true'));
  assert.equal(harness.html().includes('Action failed: cas_conflict'), true);
  assert.equal(harness.calls.fetchNodes.length, fetchCountBeforeCas + 1);
});

test('queries bi-temporal timeline with valid and recorded timestamps and renders both axes [AC:stage-a-web-console-ui#AC-3]', async () => {
  const ch = sampleChannel();
  let timelineEntries: ContextGraphNode[] = [
    sampleNode({
      id: 'n-hist-1',
      kind: 'decision',
      content: 'Use nightly window at 02:00 UTC',
      resourceKey: 'policy:window',
      validFrom: '2026-12-20T00:00:00Z',
      recordedAt: '2026-12-20T01:30:00Z',
    }),
  ];

  const harness = mountPane(en, { channel: ch }, {
    fetchContextGraphNodes: async (graphId) => ({ applied: true, graphId, nodes: [] }),
    queryContextGraphTimelineApi: async (graphId) => ({
      applied: true,
      graphId,
      entries: timelineEntries,
    }),
  });
  await harness.settle();

  harness.setInput('timeline-valid', '2026-12-21T00:00:00Z');
  harness.setInput('timeline-recorded', '2026-12-22T00:00:00Z');
  harness.setInput('timeline-resource-key', 'policy:window');
  await harness.submitForm('timeline');

  assert.equal(harness.calls.queryTimeline.length, 1);
  assert.deepEqual(harness.calls.queryTimeline[0], {
    graphId: 'ch_graph_release_42',
    input: {
      asOfValidTime: '2026-12-21T00:00:00Z',
      asOfRecordedTime: '2026-12-22T00:00:00Z',
      resourceKey: 'policy:window',
    },
  });

  const timelineSection = requireByAttr(harness.tree, 'data-cg-section', 'timeline');
  const histEntry = requireByAttr(timelineSection, 'data-cg-node-id', 'n-hist-1');
  assert.equal(htmlOf(timelineSection).includes('Use nightly window at 02:00 UTC'), true);
  assert.equal(
    textOf(requireByAttr(histEntry, 'data-cg-valid-from', '2026-12-20T00:00:00Z')),
    'Valid: 2026-12-20T00:00:00Z',
  );
  assert.equal(
    textOf(requireByAttr(histEntry, 'data-cg-recorded-at', '2026-12-20T01:30:00Z')),
    'Recorded: 2026-12-20T01:30:00Z',
  );

  // Empty timeline query
  timelineEntries = [];
  harness.setInput('timeline-valid', '2020-01-01T00:00:00Z');
  harness.setInput('timeline-recorded', '');
  await harness.submitForm('timeline');

  const emptyTimelineSection = requireByAttr(harness.tree, 'data-cg-section', 'timeline');
  assert.equal(htmlOf(emptyTimelineSection).includes(en.stageABridge.cg.timelineEmpty), true);
  assert.equal(findByAttr(emptyTimelineSection, 'data-cg-node-id', 'n-hist-1'), undefined);
});

test('resolves Winner/Loser conflict via conflict pair one-click prefill and clears active conflict badges [AC:stage-a-web-console-ui#AC-3]', async () => {
  const ch = sampleChannel();
  let serverNodes: ContextGraphNode[] = [
    sampleNode({ id: 'n-win', content: 'Deploy Tuesday 10:00', status: 'active', version: 2 }),
    sampleNode({ id: 'n-lose', content: 'Deploy Friday 18:00', status: 'active', version: 2 }),
    sampleNode({ id: 'n-clean', content: 'Keep runbooks updated', status: 'active', version: 1 }),
  ];
  let serverConflicts: ContextGraphConflictEdge[] = [sampleConflictEdge('n-win', 'n-lose')];

  const harness = mountPane(en, { channel: ch }, {
    fetchContextGraphNodes: async (graphId) => ({
      applied: true,
      graphId,
      nodes: [...serverNodes],
      conflicts: [...serverConflicts],
    }),
    resolveContextGraphConflictApi: async (graphId, winnerNodeId, loserNodeId) => {
      const winner: ContextGraphNode = {
        ...serverNodes[0]!,
        id: winnerNodeId,
        status: 'active',
        version: 3,
      };
      const loser: ContextGraphNode = {
        ...serverNodes[1]!,
        id: loserNodeId,
        status: 'superseded',
        supersededBy: winnerNodeId,
        version: 3,
      };
      serverNodes = [winner, loser, serverNodes[2]!];
      serverConflicts = [];
      return { applied: true, graphId, winner, loser };
    },
  });
  await harness.settle();

  // Conflict pair surfaces in ConflictSection; only participating active nodes are highlighted
  const pairEl = requireByAttr(harness.tree, 'data-cg-conflict-pair', 'n-win::n-lose');
  assert.equal(textOf(pairEl).includes('n-win ↔ n-lose'), true);
  assert.ok(findByAttr(requireByAttr(harness.tree, 'data-cg-node-id', 'n-win'), 'data-cg-node-conflicted', 'true'));
  assert.ok(findByAttr(requireByAttr(harness.tree, 'data-cg-node-id', 'n-lose'), 'data-cg-node-conflicted', 'true'));
  assert.equal(findByAttr(requireByAttr(harness.tree, 'data-cg-node-id', 'n-clean'), 'data-cg-node-conflicted'), undefined);

  // One-click prefill from ConflictPairList: target first, then source
  await harness.clickAttr('data-cg-pick-conflict', 'target');
  assert.equal(hostProps(requireByAttr(harness.tree, 'data-cg-input', 'conflict-winner')).value, 'n-lose');
  assert.equal(hostProps(requireByAttr(harness.tree, 'data-cg-input', 'conflict-loser')).value, 'n-win');

  await harness.clickAttr('data-cg-pick-conflict', 'source');
  assert.equal(hostProps(requireByAttr(harness.tree, 'data-cg-input', 'conflict-winner')).value, 'n-win');
  assert.equal(hostProps(requireByAttr(harness.tree, 'data-cg-input', 'conflict-loser')).value, 'n-lose');
  assert.equal(hostProps(requireByAttr(harness.tree, 'data-cg-btn', 'conflict-resolve')).disabled, false);

  await harness.submitForm('conflict');

  assert.deepEqual(harness.calls.resolveConflict, [
    { graphId: 'ch_graph_release_42', winnerNodeId: 'n-win', loserNodeId: 'n-lose' },
  ]);
  assert.equal(hostProps(requireByAttr(harness.tree, 'data-cg-node-id', 'n-win'))['data-cg-node-status'], 'active');
  assert.equal(hostProps(requireByAttr(harness.tree, 'data-cg-node-id', 'n-lose'))['data-cg-node-status'], 'superseded');
  assert.equal(findByAttr(harness.tree, 'data-cg-node-conflicted', 'true'), undefined);
  assert.equal(findByAttr(harness.tree, 'data-cg-conflicted-count'), undefined);
  assert.equal(findByAttr(harness.tree, 'data-cg-conflict-pair'), undefined);
  assert.ok(findByAttr(harness.tree, 'data-cg-conflicts-empty', 'true'));
  const conflictMsg = requireByAttr(harness.tree, 'data-cg-msg', 'conflict');
  assert.equal(htmlOf(conflictMsg).includes('Resolved conflict: kept n-win, superseded n-lose.'), true);
});

test('forks subgraph, merges real conflict edges into ConflictSection and node badges, then resolves them [AC:stage-a-web-console-ui#AC-3]', async () => {
  const ch = sampleChannel();
  const forkedIds: string[] = [];
  let serverNodes: ContextGraphNode[] = [sampleNode({ id: 'n-base', content: 'Base rule' })];
  const mergedNode = sampleNode({ id: 'n-merged', kind: 'decision', content: 'Canary rollout verified' });
  const mergeConflict = sampleConflictEdge('n-base', 'n-merged', {
    id: 'edge-merge-canary',
    metadata: { resourceKey: 'policy:canary' },
  });

  const harness = mountPane(
    en,
    {
      channel: ch,
      onGraphForked: (childGraphId) => forkedIds.push(childGraphId),
    },
    {
      // Deliberately omit `conflicts` on refresh to verify merge conflict edges survive quiet refresh until resolved.
      fetchContextGraphNodes: async (graphId) => ({ applied: true, graphId, nodes: [...serverNodes] }),
      forkContextGraphApi: async (parentGraphId) => ({
        applied: true,
        parentGraphId,
        childGraphId: 'ch_fork_canary_9',
        copiedNodeIds: ['n-base'],
      }),
      mergeContextGraphApi: async (targetGraphId, sourceGraphId) => {
        serverNodes = [...serverNodes, mergedNode];
        return {
          applied: true,
          targetGraphId,
          sourceGraphId,
          addedNodes: [mergedNode],
          conflicts: [mergeConflict],
        };
      },
      resolveContextGraphConflictApi: async (graphId, winnerNodeId, loserNodeId) => {
        const winner = { ...serverNodes[0]!, id: winnerNodeId, status: 'active', version: 2 };
        const loser = {
          ...mergedNode,
          id: loserNodeId,
          status: 'superseded',
          supersededBy: winnerNodeId,
          version: 2,
        };
        serverNodes = [winner, loser];
        return { applied: true, graphId, winner, loser };
      },
    },
  );
  await harness.settle();

  harness.setInput('fork-name', 'canary-spike');
  await harness.submitForm('fork');

  assert.deepEqual(harness.calls.fork, [{ graphId: 'ch_graph_release_42', name: 'canary-spike' }]);
  assert.deepEqual(forkedIds, ['ch_fork_canary_9']);
  assert.equal(
    htmlOf(requireByAttr(harness.tree, 'data-cg-msg', 'fork')).includes('Fork created: ch_fork_canary_9'),
    true,
  );
  assert.equal(
    hostProps(requireByAttr(harness.tree, 'data-cg-input', 'merge-source')).value,
    'ch_fork_canary_9',
  );

  const fetchesBeforeMerge = harness.calls.fetchNodes.length;
  await harness.submitForm('merge');

  assert.deepEqual(harness.calls.merge, [
    { targetGraphId: 'ch_graph_release_42', sourceGraphId: 'ch_fork_canary_9' },
  ]);
  assert.equal(
    htmlOf(requireByAttr(harness.tree, 'data-cg-msg', 'merge')).includes('Merged: 1 nodes added, 1 conflicts.'),
    true,
  );
  assert.equal(harness.calls.fetchNodes.length, fetchesBeforeMerge + 1);
  assert.ok(findByAttr(harness.tree, 'data-cg-node-id', 'n-merged'));

  // Merge conflict edge surfaces in ConflictSection and highlights both participating active nodes
  assert.ok(findByAttr(harness.tree, 'data-cg-conflicted-count', '1'));
  assert.ok(findByAttr(harness.tree, 'data-cg-conflict-pair', 'n-base::n-merged'));
  assert.ok(findByAttr(requireByAttr(harness.tree, 'data-cg-node-id', 'n-base'), 'data-cg-node-conflicted', 'true'));
  assert.ok(findByAttr(requireByAttr(harness.tree, 'data-cg-node-id', 'n-merged'), 'data-cg-node-conflicted', 'true'));

  // One-click resolve clears the merge conflict pair and node badges
  await harness.clickAttr('data-cg-pick-conflict', 'source');
  await harness.submitForm('conflict');
  assert.equal(findByAttr(harness.tree, 'data-cg-conflict-pair'), undefined);
  assert.equal(findByAttr(harness.tree, 'data-cg-node-conflicted', 'true'), undefined);
  assert.ok(findByAttr(harness.tree, 'data-cg-conflicts-empty', 'true'));
});

test('exports active bundle and handles fresh, deduped, and failed EAKB distillation [AC:stage-a-web-console-ui#AC-3]', async () => {
  const ch = sampleChannel();
  const bundle = sampleBundle(ch.contextGraphId);
  const distilledResults: EakbDistillResult[] = [];
  let nextDistillResult: EakbDistillResult = {
    applied: true,
    proposal: {
      proposal_id: 'kb-pr-77',
      corpus_id: 'corp-eng',
      title: 'Release rollout standards',
      target_doc_id: 'doc-l0-deploy',
      authority_tier: 'l1_verified_agent',
      content: bundle.markdown,
      status: 'pending',
    },
  };

  const harness = mountPane(
    en,
    {
      channel: ch,
      onDistilled: (result) => distilledResults.push(result),
    },
    {
      fetchContextGraphNodes: async (graphId) => ({ applied: true, graphId, nodes: [sampleNode()] }),
      exportContextGraphBundleApi: async () => bundle,
      distillBundleToEakbApi: async () => nextDistillResult,
    },
  );
  await harness.settle();

  assert.equal(findByAttr(harness.tree, 'data-cg-form', 'distill'), undefined);
  assert.equal(harness.html().includes(en.stageABridge.cg.bundleEmpty), true);

  await harness.clickAttr('data-cg-btn', 'export-bundle');

  assert.deepEqual(harness.calls.exportBundle, ['ch_graph_release_42']);
  assert.equal(hostProps(requireByAttr(harness.tree, 'data-cg-bundle-count'))['data-cg-bundle-count'], 2);
  assert.equal(
    htmlOf(requireByAttr(harness.tree, 'data-cg-bundle-preview', 'true')).includes('Use blue-green rollout'),
    true,
  );
  assert.ok(findByAttr(harness.tree, 'data-cg-form', 'distill'));

  // 1) Fresh proposal
  harness.setInput('distill-corpus', 'corp-eng');
  harness.setInput('distill-title', 'Release rollout standards');
  harness.setInput('distill-target-doc', 'doc-l0-deploy');
  await harness.submitForm('distill');

  assert.equal(harness.calls.distill.length, 1);
  assert.deepEqual(harness.calls.distill[0], {
    bundle,
    corpusId: 'corp-eng',
    title: 'Release rollout standards',
    targetDocId: 'doc-l0-deploy',
    channelId: 'ch-release-42',
  });
  const freshMsg = requireByAttr(harness.tree, 'data-cg-msg', 'distill');
  assert.equal(hostProps(freshMsg).role, 'status');
  assert.equal(htmlOf(freshMsg).includes('Submitted Knowledge PR kb-pr-77 (status: pending).'), true);
  assert.equal(distilledResults.length, 1);

  // 2) Idempotent replay (deduped: true)
  nextDistillResult = { ...nextDistillResult, deduped: true };
  await harness.submitForm('distill');
  const dedupedMsg = requireByAttr(harness.tree, 'data-cg-msg', 'distill');
  assert.equal(hostProps(dedupedMsg).role, 'status');
  assert.equal(
    htmlOf(dedupedMsg).includes('Idempotent replay matched existing Knowledge PR kb-pr-77.'),
    true,
  );
  assert.equal(distilledResults.length, 2);

  // 3) Non-applied (failed) distillation renders as alert and does not invoke onDistilled
  nextDistillResult = { applied: false, fallbackReason: 'disabled' };
  await harness.submitForm('distill');
  const failedMsg = requireByAttr(harness.tree, 'data-cg-msg', 'distill');
  assert.equal(hostProps(failedMsg).role, 'alert');
  assert.equal(htmlOf(failedMsg).includes('Distillation did not apply: disabled'), true);
  assert.equal(distilledResults.length, 2);
});

test('renders full populated pane in zh and en without leaked i18n keys or hardcoded color/Chinese literals [AC:stage-a-web-console-ui#AC-5]', async () => {
  const ch = sampleChannel();
  const bundle = sampleBundle(ch.contextGraphId);
  const nodes: ContextGraphNode[] = [
    sampleNode({
      id: 'n-a',
      kind: 'decision',
      status: 'active',
      version: 2,
      validFrom: '2026-12-24T01:00:00Z',
      recordedAt: '2026-12-24T01:05:00Z',
    }),
    sampleNode({ id: 'n-b', kind: 'constraint', status: 'active', version: 1 }),
    sampleNode({ id: 'n-c', kind: 'fact', status: 'retracted', version: 1 }),
  ];
  const conflicts: ContextGraphConflictEdge[] = [sampleConflictEdge('n-a', 'n-b')];

  for (const messages of [zh, en] as const) {
    const t = makeT(messages);
    const harness = mountPane(messages, { channel: ch }, {
      fetchContextGraphNodes: async (graphId) => ({ applied: true, graphId, nodes, conflicts }),
      queryContextGraphTimelineApi: async (graphId) => ({ applied: true, graphId, entries: [nodes[0]!] }),
      exportContextGraphBundleApi: async () => bundle,
    });
    await harness.settle();
    await harness.submitForm('timeline');
    await harness.clickAttr('data-cg-btn', 'export-bundle');

    const html = harness.html();
    const text = harness.text();
    assert.equal(text.includes(t('stageABridge.cg.title')), true);
    assert.equal(text.includes(t('stageABridge.cg.forkMergeTitle')), true);
    assert.equal(text.includes(t('stageABridge.cg.bundleTitle')), true);
    assert.equal(text.includes(t('stageABridge.cg.refreshNodes')), true);
    assert.equal(text.includes(t('stageABridge.cg.addNodeButton')), true);
    assert.equal(text.includes(t('stageABridge.cg.timelineQueryButton')), true);
    assert.equal(text.includes(t('stageABridge.cg.resolveConflictButton')), true);
    assert.equal(text.includes(t('stageABridge.cg.forkButton')), true);
    assert.equal(text.includes(t('stageABridge.cg.mergeButton')), true);
    assert.equal(text.includes(t('stageABridge.cg.exportBundleButton')), true);
    assert.equal(text.includes(t('stageABridge.cg.distillButton')), true);
    assert.equal(text.includes(t('stageABridge.cg.nodeKinds.decision')), true);
    assert.equal(text.includes(t('stageABridge.cg.nodeKinds.constraint')), true);
    assert.equal(text.includes(t('stageABridge.cg.statusActive')), true);
    assert.equal(text.includes(t('stageABridge.cg.statusConflicted')), true);
    assert.equal(text.includes(t('stageABridge.cg.statusRetracted')), true);
    assert.equal(text.includes(t('stageABridge.cg.activeConflictsTitle', { count: 1 })), true);
    assert.equal(text.includes(t('stageABridge.cg.conflictPairLabel', { source: 'n-a', target: 'n-b' })), true);
    assert.equal(text.includes(t('stageABridge.cg.keepNodeButton', { id: 'n-a' })), true);
    assert.equal(text.includes(t('stageABridge.cg.validTimeLabel', { time: '2026-12-24T01:00:00Z' })), true);
    assert.equal(text.includes(t('stageABridge.cg.recordedTimeLabel', { time: '2026-12-24T01:05:00Z' })), true);
    assert.equal(
      hostProps(requireByAttr(harness.tree, 'data-cg-input', 'timeline-recorded')).placeholder,
      t('stageABridge.cg.timelineRecordedPlaceholder'),
    );
    assert.equal(html.includes('stageABridge.'), false);
  }

  for (const fileName of [
    'ContextGraphNodeList.tsx',
    'ContextGraphOpsBar.tsx',
    'ContextGraphV03Pane.tsx',
  ]) {
    const src = readFileSync(new URL(`./${fileName}`, import.meta.url), 'utf8');
    assert.equal(
      /#[0-9a-fA-F]{3,8}\b/.test(src),
      false,
      `${fileName} must not contain hardcoded hex color literals`,
    );
    assert.equal(
      /[\u4e00-\u9fff]/.test(src),
      false,
      `${fileName} must not contain hardcoded Chinese string literals`,
    );
  }
});

test('channel switching resets pane state and form drafts, and guards against stale in-flight responses [AC:stage-a-web-console-ui#AC-3]', async () => {
  const ch1 = sampleChannel({ id: 'ch-1', contextGraphId: 'g-ch-1' });
  const ch2 = sampleChannel({ id: 'ch-2', contextGraphId: 'g-ch-2' });

  const deferredExport = Promise.withResolvers<ContextGraphKnowledgeBundle>();
  const deferredFork = Promise.withResolvers<ContextGraphForkResult>();

  const harness = mountPane(
    en,
    { channel: ch1 },
    {
      fetchContextGraphNodes: async (graphId) => ({
        applied: true,
        graphId,
        nodes:
          graphId === 'g-ch-1'
            ? [
                sampleNode({ id: `node-${graphId}`, content: `Node for ${graphId}` }),
                sampleNode({ id: `node-${graphId}-b`, content: `Second node for ${graphId}` }),
              ]
            : [sampleNode({ id: `node-${graphId}`, content: `Node for ${graphId}` })],
        conflicts:
          graphId === 'g-ch-1'
            ? [sampleConflictEdge(`node-${graphId}`, `node-${graphId}-b`, { graphId })]
            : [],
      }),
      exportContextGraphBundleApi: async () => deferredExport.promise,
      forkContextGraphApi: async () => deferredFork.promise,
    },
  );
  await harness.settle();

  assert.ok(findByAttr(harness.tree, 'data-cg-node-id', 'node-g-ch-1'));
  assert.ok(findByAttr(harness.tree, 'data-cg-conflict-pair', 'node-g-ch-1::node-g-ch-1-b'));

  // Type draft into AddNodeSection and start an in-flight bundle export on ch1
  harness.setInput('node-content', 'Unsent draft on ch1');
  harness.setInput('fork-name', 'ch1-branch');
  const exportBtn = requireByAttr(harness.tree, 'data-cg-btn', 'export-bundle');
  hostProps(exportBtn).onClick?.({ preventDefault() {}, stopPropagation() {} });
  harness.render();

  // Switch immediately to ch2 while ch1 export is still pending
  harness.rerender({ channel: ch2 });
  await harness.settle();

  assert.ok(findByAttr(harness.tree, 'data-cg-graph-id', 'g-ch-2'));
  assert.ok(findByAttr(harness.tree, 'data-cg-node-id', 'node-g-ch-2'));
  assert.equal(findByAttr(harness.tree, 'data-cg-node-id', 'node-g-ch-1'), undefined);
  assert.equal(findByAttr(harness.tree, 'data-cg-conflict-pair'), undefined);
  assert.ok(findByAttr(harness.tree, 'data-cg-conflicts-empty', 'true'));
  assert.equal(hostProps(requireByAttr(harness.tree, 'data-cg-input', 'node-content')).value, '');
  assert.equal(hostProps(requireByAttr(harness.tree, 'data-cg-input', 'fork-name')).value, '');

  // Resolve stale ch1 promises after switch: must NOT pollute ch2 state
  deferredExport.resolve(sampleBundle('g-ch-1'));
  deferredFork.resolve({ applied: true, parentGraphId: 'g-ch-1', childGraphId: 'g-stale-fork' });
  await harness.settle();

  assert.equal(findByAttr(harness.tree, 'data-cg-bundle-preview', 'true'), undefined);
  assert.equal(hostProps(requireByAttr(harness.tree, 'data-cg-input', 'merge-source')).value, '');
  assert.equal(findByAttr(harness.tree, 'data-cg-alert', 'true'), undefined);

  // Switch to null -> returns to no-channel empty state cleanly
  harness.rerender({ channel: null });
  await harness.settle();
  assert.ok(findByAttr(harness.tree, 'data-cg-empty', 'true'));
  harness.unmount();
});

test('supports explicit graphId/channelId overrides, thrown errors, timeline graph_not_found, and node preservation on transient refresh failure [AC:stage-a-web-console-ui#AC-3]', async () => {
  const bundle = sampleBundle('explicit-g');
  let refreshShouldFail = false;
  let distillThrow = false;
  const distilled: EakbDistillResult[] = [];

  const harness = mountPane(
    en,
    {
      channel: null,
      graphId: 'explicit-g',
      channelId: 'explicit-ch',
      onDistilled: (res) => distilled.push(res),
    },
    {
      fetchContextGraphNodes: async (graphId) => {
        if (refreshShouldFail) {
          return { applied: false, graphId, nodes: [], fallbackReason: 'timeout' };
        }
        return {
          applied: true,
          graphId,
          nodes: [sampleNode({ id: 'n-keep', content: 'Keep me on transient refresh error' })],
        };
      },
      addContextGraphNodeApi: async () => {
        throw new Error('');
      },
      queryContextGraphTimelineApi: async (graphId) => ({
        applied: false,
        graphId,
        entries: [],
        fallbackReason: 'graph_not_found',
      }),
      exportContextGraphBundleApi: async () => bundle,
      distillBundleToEakbApi: async () => {
        if (distillThrow) throw new Error('network_down');
        return {
          applied: true,
          proposal: {
            proposal_id: 'pr-ok',
            corpus_id: 'c1',
            title: 'T',
            authority_tier: 'l1_verified_agent',
            content: bundle.markdown,
            status: 'pending',
          },
        };
      },
    },
  );
  await harness.settle();

  assert.deepEqual(harness.calls.fetchNodes, ['explicit-g']);
  assert.ok(findByAttr(harness.tree, 'data-cg-node-id', 'n-keep'));

  // Transient refresh failure surfaces alert WITHOUT wiping already-loaded nodes
  refreshShouldFail = true;
  await harness.clickAttr('data-cg-btn', 'refresh-nodes');
  assert.ok(findByAttr(harness.tree, 'data-cg-alert', 'true'));
  assert.equal(harness.html().includes('Action failed: timeout'), true);
  assert.ok(findByAttr(harness.tree, 'data-cg-node-id', 'n-keep'));

  // Empty Error('') normalizes to 'unknown' (not swallowed) and does NOT clear content input or fire extra refresh
  const fetchCountBeforeFailAdd = harness.calls.fetchNodes.length;
  harness.setInput('node-content', 'Unsaved content on throw');
  await harness.submitForm('add-node');
  assert.equal(harness.html().includes('Action failed: unknown'), true);
  assert.equal(
    hostProps(requireByAttr(harness.tree, 'data-cg-input', 'node-content')).value,
    'Unsaved content on throw',
  );
  assert.equal(harness.calls.fetchNodes.length, fetchCountBeforeFailAdd);

  // Timeline graph_not_found renders timelineEmpty cleanly without alert
  await harness.submitForm('timeline');
  assert.equal(findByAttr(harness.tree, 'data-cg-alert', 'true'), undefined);
  assert.equal(
    htmlOf(requireByAttr(harness.tree, 'data-cg-section', 'timeline')).includes(
      en.stageABridge.cg.timelineEmpty,
    ),
    true,
  );

  // Distill succeeds with explicit channelId, then a second distill throw clears stale success message
  await harness.clickAttr('data-cg-btn', 'export-bundle');
  await harness.submitForm('distill');
  assert.equal(harness.calls.distill[0]?.channelId, 'explicit-ch');
  assert.ok(findByAttr(harness.tree, 'data-cg-msg', 'distill'));
  assert.equal(distilled.length, 1);

  distillThrow = true;
  await harness.submitForm('distill');
  assert.equal(findByAttr(harness.tree, 'data-cg-msg', 'distill'), undefined);
  assert.equal(harness.html().includes('Action failed: network_down'), true);
});

test('enforces form guards, conflict picker mutual exclusion, non-nested panelCards, and input a11y [AC:stage-a-web-console-ui#AC-3] [AC:stage-a-web-console-ui#AC-5]', async () => {
  const ch = sampleChannel();
  const nodes: ContextGraphNode[] = [
    sampleNode({ id: 'n-1', content: 'First node' }),
    sampleNode({ id: 'n-2', content: 'Second node' }),
  ];

  const harness = mountPane(
    en,
    { channel: ch },
    {
      fetchContextGraphNodes: async (graphId) => ({ applied: true, graphId, nodes }),
      queryContextGraphTimelineApi: async (graphId) => ({ applied: true, graphId, entries: [nodes[0]!] }),
      exportContextGraphBundleApi: async () => sampleBundle(ch.contextGraphId),
    },
  );
  await harness.settle();
  await harness.submitForm('timeline');
  await harness.clickAttr('data-cg-btn', 'export-bundle');

  // Invalid submissions issue zero API calls
  harness.setInput('node-content', '   ');
  await harness.submitForm('add-node');
  assert.equal(harness.calls.addNode.length, 0);

  harness.setInput('merge-source', '   ');
  await harness.submitForm('merge');
  assert.equal(harness.calls.merge.length, 0);

  // Picking the same node as loser clears winner so winner !== loser
  await harness.clickAttr('data-cg-pick-winner', 'n-1');
  assert.equal(hostProps(requireByAttr(harness.tree, 'data-cg-input', 'conflict-winner')).value, 'n-1');
  await harness.clickAttr('data-cg-pick-loser', 'n-1');
  assert.equal(hostProps(requireByAttr(harness.tree, 'data-cg-input', 'conflict-winner')).value, '');
  assert.equal(hostProps(requireByAttr(harness.tree, 'data-cg-input', 'conflict-loser')).value, 'n-1');
  await harness.submitForm('conflict');
  assert.equal(harness.calls.resolveConflict.length, 0);

  // Timeline entries do NOT render dead <button aria-pressed> controls
  const timelineSection = requireByAttr(harness.tree, 'data-cg-section', 'timeline');
  const timelineRow = requireByAttr(timelineSection, 'data-cg-node-select', 'n-1');
  assert.equal(timelineRow.type, 'div');
  assert.equal(hostProps(timelineRow)['aria-pressed'], undefined);

  // Active nodes without conflict edges are not marked conflicted and show empty conflicts hint
  assert.equal(findByAttr(harness.tree, 'data-cg-node-conflicted', 'true'), undefined);
  assert.ok(findByAttr(harness.tree, 'data-cg-conflicts-empty', 'true'));
  assert.equal(harness.html().includes(en.stageABridge.cg.noActiveConflicts), true);

  // Every input/textarea/select control has an accessible aria-label (including timeline-recorded)
  const allInputs = findAllByAttr(harness.tree, 'data-cg-input');
  assert.ok(allInputs.some((el) => hostProps(el)['data-cg-input'] === 'timeline-recorded'));
  for (const el of allInputs) {
    const ariaLabel = hostProps(el)['aria-label'];
    assert.equal(
      typeof ariaLabel === 'string' && ariaLabel.trim().length > 0,
      true,
      `Control ${String(hostProps(el)['data-cg-input'])} must have a non-empty aria-label`,
    );
  }

  // No .panelCard element may be nested inside another .panelCard element
  function assertNoNestedPanelCard(node: React.ReactNode, insideCard: boolean): void {
    if (Array.isArray(node)) {
      for (const child of node) assertNoNestedPanelCard(child, insideCard);
      return;
    }
    if (!React.isValidElement(node)) return;
    const cls = String(hostProps(node).className ?? '');
    const isCard = cls.split(/\s+/).includes('panelCard');
    assert.equal(insideCard && isCard, false, 'Found nested .panelCard inside another .panelCard');
    assertNoNestedPanelCard(hostProps(node).children, insideCard || isCard);
  }
  assertNoNestedPanelCard(harness.tree, false);
});
