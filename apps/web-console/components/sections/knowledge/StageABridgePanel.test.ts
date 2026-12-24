import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ContextGraphHealthStatus } from '../../../lib/context-graph.ts';
import { en } from '../../../lib/i18n/messages/en/index.ts';
import type { Messages } from '../../../lib/i18n/messages/types.ts';
import { zh } from '../../../lib/i18n/messages/zh/index.ts';
import { translate } from '../../../lib/i18n/t.ts';
import {
  buildThreeSystemHealthSummary,
  filterActiveConflictEdges,
  filterChannelsByKind,
  filterProposalsByStatus,
  isL0ConflictResponse,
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
  ContextGraphNodeStatus,
  ContextGraphNodesResult,
  ContextGraphResolveConflictResult,
  ContextGraphTimelineResult,
  EakbDistillResult,
  EakbHealthStatus,
  EakbKnowledgeProposal,
  EakbReviewResult,
  EakbSearchResponse,
  EakbSettings,
  EakbWritableAuthorityTier,
  ImBotOption,
  ImBotStatusPayload,
  ImChannelKind,
  ImChannelRecord,
  ImCreateChannelInput,
  ImCreateParticipantInput,
  ImEventPage,
  ImEventRecord,
  ImKbPrReceiptPayload,
  ImPostEventInput,
  ImSharedMemoryRecord,
  ImStreamNotification,
  ImTopicStatus,
  ImTriageItem,
  ThreeSystemHealthSummary,
} from '../../../lib/stage-a-bridge-types.ts';
import type {
  ImEventStream,
  ImEventStreamOptions,
  StageASseMessage,
} from '../../../lib/stage-a-sse.ts';
import { createTsxModuleLoader } from '../../../test-utils/tsx-module-loader.ts';

const KNOWLEDGE_DIR = import.meta.dirname;
const WEB_ROOT = path.resolve(KNOWLEDGE_DIR, '../../..');
const PANEL_PATH = path.join(KNOWLEDGE_DIR, 'StageABridgePanel.tsx');
const IM_PANE_PATH = path.join(KNOWLEDGE_DIR, 'ImChannelPane.tsx');
const IM_DETAIL_PATH = path.join(KNOWLEDGE_DIR, 'ImChannelDetail.tsx');
const CSS_PATH = path.join(KNOWLEDGE_DIR, 'stage-a-bridge.module.css');
const NOW = '2026-12-24T06:00:00.000Z';
const CJK_RE = /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/;
const UNINTERPOLATED_PLACEHOLDER_RE = /\{[A-Za-z_][A-Za-z0-9_]*\}/;

// ---- Contract types for StageABridgePanel.tsx ----

type StageABridgeTab = 'im' | 'context-graph' | 'eakb';

interface StageABridgePanelProps {
  initialTab?: StageABridgeTab;
  onOpenSettings?: () => void;
}

interface HealthProbeState {
  channels: ImChannelRecord[];
  triage: ImTriageItem[];
  cgHealth: ContextGraphHealthStatus | null;
  eakbHealth: EakbHealthStatus | null;
  imFailed: boolean;
  loaded: boolean;
  busy: boolean;
}

type HealthProbeResults = readonly [
  PromiseSettledResult<ImChannelRecord[]>,
  PromiseSettledResult<ImTriageItem[]>,
  PromiseSettledResult<ContextGraphHealthStatus>,
  PromiseSettledResult<EakbHealthStatus>,
];

interface StageABridgePanelModule {
  normalizeInitialTab: (tab?: StageABridgeTab) => StageABridgeTab;
  nextTabForKey: (current: StageABridgeTab, key: string) => StageABridgeTab | null;
  resolveHealthProbeSettlement: (
    results: HealthProbeResults,
  ) => Omit<HealthProbeState, 'loaded' | 'busy'>;
  summarizeHealthState: (state: HealthProbeState) => ThreeSystemHealthSummary;
  upsertChannelRecord: (
    channels: readonly ImChannelRecord[],
    channel: ImChannelRecord,
  ) => ImChannelRecord[];
  reconcileSelectedChannel: (
    current: ImChannelRecord | null,
    freshChannels: readonly ImChannelRecord[],
  ) => ImChannelRecord | null;
  StageABridgePanel: React.FC<StageABridgePanelProps>;
}

// ---- Strict CSS proxy backed by real stage-a-bridge.module.css ----

function extractCssClasses(cssText: string): Set<string> {
  const noComments = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
  const selectorsOnly = noComments.replace(/\{[^{}]*\}/g, '{}');
  return new Set(
    Array.from(selectorsOnly.matchAll(/\.([A-Za-z_][A-Za-z0-9_-]*)/g), (match) => match[1]!),
  );
}

const CSS_CLASSES = extractCssClasses(readFileSync(CSS_PATH, 'utf8'));

const STRICT_CSS_PROXY: Record<string, string> = new Proxy(
  {},
  {
    get(_target, prop) {
      if (typeof prop === 'symbol') return undefined;
      const name = String(prop);
      if (name === '__esModule' || name === 'default' || name === 'then') return undefined;
      if (!CSS_CLASSES.has(name)) {
        throw new Error(`Unknown CSS class "${name}" referenced from stage-a-bridge.module.css`);
      }
      return name;
    },
  },
);

const STRICT_CSS_MODULE = { __esModule: true, default: STRICT_CSS_PROXY };

// ---- Sample fixture factories ----

function sampleChannel(overrides: Partial<ImChannelRecord> = {}): ImChannelRecord {
  return {
    id: 'ch-release',
    kind: 'bbs_topic',
    title: 'Release v2 rollout',
    ownerId: 'user-lead',
    topicStatus: 'open',
    contextGraphId: 'cg_release_v2',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function sampleEvent(overrides: Partial<ImEventRecord> = {}): ImEventRecord {
  return {
    id: 'ev-1',
    channelId: 'ch-release',
    seq: 1,
    idempotencyKey: 'ch-release-1',
    senderId: 'alice',
    senderKind: 'human',
    kind: 'text',
    visibility: 'public',
    body: 'Agreed on 15m canary bake before full rollout.',
    createdAt: NOW,
    ...overrides,
  };
}

function sampleTriage(overrides: Partial<ImTriageItem> = {}): ImTriageItem {
  return {
    channelId: 'ch-release',
    event: sampleEvent({
      id: 'ev-triage-1',
      seq: 2,
      kind: 'approval_request',
      body: 'Approve canary rollback threshold.',
    }),
    participantId: 'user-lead',
    priority: 1,
    reason: 'approval_request',
    ...overrides,
  };
}

function sampleCgHealth(
  overrides: Partial<ContextGraphHealthStatus> = {},
): ContextGraphHealthStatus {
  return {
    configured: true,
    reachable: true,
    endpointHost: 'cg.internal.test',
    service: 'context-graph',
    version: '0.3.0',
    latencyMs: 19,
    ...overrides,
  };
}

function sampleEakbHealth(overrides: Partial<EakbHealthStatus> = {}): EakbHealthStatus {
  return {
    configured: true,
    enabled: true,
    reachable: true,
    endpointHost: 'eakb.internal.test',
    status: 'ok',
    latencyMs: 34,
    ...overrides,
  };
}

function sampleEakbSettings(overrides: Partial<EakbSettings> = {}): EakbSettings {
  return {
    enabled: true,
    defaultCorpusId: '',
    timeoutMs: 3000,
    defaultAuthorityTier: 'l1_verified_agent',
    ...overrides,
  };
}

function sampleNode(overrides: Partial<ContextGraphNode> = {}): ContextGraphNode {
  return {
    id: 'node-rollout-1',
    kind: 'decision',
    content: 'Always run 15m canary bake before full traffic shift.',
    status: 'active',
    version: 1,
    resourceKey: 'policy:rollout',
    validFrom: NOW,
    ...overrides,
  };
}

function sampleConflictEdge(
  overrides: Partial<ContextGraphConflictEdge> = {},
): ContextGraphConflictEdge {
  return {
    id: 'edge-conflict-1',
    graphId: 'cg_release_v2',
    sourceId: 'node-rollout-1',
    targetId: 'node-rollout-2',
    kind: 'conflicts_with',
    createdAt: NOW,
    ...overrides,
  };
}

function sampleBundle(graphId = 'cg_release_v2'): ContextGraphKnowledgeBundle {
  return {
    applied: true,
    graphId,
    generatedAt: NOW,
    items: [
      {
        nodeId: 'node-rollout-1',
        kind: 'decision',
        summary: 'Canary bake 15m',
        content: 'Always run 15m canary bake before full traffic shift.',
      },
    ],
    markdown: '# Rollout Knowledge Bundle\n\n- Canary bake 15m before traffic shift.',
  };
}

function sampleProposal(overrides: Partial<EakbKnowledgeProposal> = {}): EakbKnowledgeProposal {
  return {
    proposal_id: 'pr-existing-1',
    corpus_id: 'ops',
    target_doc_id: 'rollout-guide',
    title: 'Baseline rollout checklist',
    content: 'Verify database migrations before deploying application pods.',
    authority_tier: 'l2_agent_draft',
    status: 'pending',
    ...overrides,
  };
}

function sampleBot(overrides: Partial<ImBotOption> = {}): ImBotOption {
  return {
    id: 'bot-ops',
    name: 'Ops Bot',
    ...overrides,
  };
}

function sampleBotStatus(overrides: Partial<ImBotStatusPayload> = {}): ImBotStatusPayload {
  return {
    channelId: 'ch-release',
    botId: 'bot-ops',
    botName: 'Ops Bot',
    status: 'thinking',
    ts: NOW,
    ...overrides,
  };
}

function sampleKbPrReceipt(overrides: Partial<ImKbPrReceiptPayload> = {}): ImKbPrReceiptPayload {
  return {
    channelId: 'ch-release',
    proposalId: 'pr-auto-1',
    corpusId: 'ops',
    title: 'Auto-distilled rollout policy',
    status: 'pending',
    deduped: false,
    ts: NOW,
    ...overrides,
  };
}

function sampleMemory(overrides: Partial<ImSharedMemoryRecord> = {}): ImSharedMemoryRecord {
  return {
    id: 'mem-1',
    principalId: 'user-lead',
    scopeKind: 'channel',
    scopeId: 'ch-release',
    key: 'canary_window',
    value: '15m',
    verificationState: 'verified',
    authorId: 'bot-ops',
    updatedAt: NOW,
    ...overrides,
  };
}

// ---- Element tree inspection helpers ----

interface KeyboardEventStub {
  key: string;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  preventDefault: () => void;
  stopPropagation: () => void;
}

interface HostProps {
  id?: string;
  children?: React.ReactNode;
  className?: string;
  disabled?: boolean;
  role?: string;
  title?: string;
  type?: string;
  value?: string;
  tabIndex?: number;
  'aria-label'?: string;
  'aria-live'?: string;
  'aria-selected'?: boolean | 'true' | 'false';
  'aria-controls'?: string;
  'aria-labelledby'?: string;
  'aria-busy'?: boolean;
  'aria-pressed'?: boolean | 'true' | 'false';
  'data-testid'?: string;
  'data-level'?: string;
  'data-stream-state'?: string;
  onChange?: (event: { target: { value: string }; currentTarget: { value: string } }) => unknown;
  onClick?: (event?: { preventDefault: () => void; stopPropagation: () => void }) => unknown;
  onKeyDown?: (event: KeyboardEventStub) => unknown;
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

function findAll(
  tree: React.ReactNode,
  match: (el: React.ReactElement, props: HostProps) => boolean,
): React.ReactElement[] {
  const found: React.ReactElement[] = [];
  walk(tree, (el) => {
    if (match(el, hostProps(el))) found.push(el);
  });
  return found;
}

function findByTestId(tree: React.ReactNode, testId: string): React.ReactElement[] {
  return findAll(tree, (_el, props) => props['data-testid'] === testId);
}

function requireTestId(tree: React.ReactNode, testId: string): React.ReactElement {
  const matches = findByTestId(tree, testId);
  assert.equal(matches.length, 1, `Expected exactly 1 element with data-testid="${testId}", got ${matches.length}`);
  return matches[0]!;
}

function requireAttr(tree: React.ReactNode, attr: string, value: string): React.ReactElement {
  const matches = findAll(tree, (_el, props) => String(props[attr] ?? '') === value);
  assert.equal(matches.length, 1, `Expected exactly 1 element with ${attr}="${value}", got ${matches.length}`);
  return matches[0]!;
}

function htmlOf(tree: React.ReactNode): string {
  return renderToStaticMarkup(tree as React.ReactElement);
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function withMockDocument<T>(mockDocument: unknown, fn: () => T): T {
  const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {
    value: mockDocument,
    configurable: true,
    writable: true,
  });
  try {
    return fn();
  } finally {
    if (prevDescriptor) {
      Object.defineProperty(globalThis, 'document', prevDescriptor);
    } else {
      delete (globalThis as Record<string, unknown>).document;
    }
  }
}

// ---- Stateful React hook runtime with StrictMode, unmount cleanup & path isolation ----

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
  return next.every((item, index) => Object.is(item, prev[index]));
}

function resolveComponentFn(type: unknown): ((props: unknown) => React.ReactNode) | null {
  if (typeof type === 'function') return type as (props: unknown) => React.ReactNode;
  if (typeof type !== 'object' || type === null) return null;
  if ('type' in type && typeof (type as { type: unknown }).type === 'function') {
    return (type as { type: (props: unknown) => React.ReactNode }).type;
  }
  if ('render' in type && typeof (type as { render: unknown }).render === 'function') {
    const render = (type as { render: (props: unknown, ref: null) => React.ReactNode }).render;
    return (props: unknown) => render(props, null);
  }
  return null;
}

function ownerPathOf(slotKey: string): string {
  const sep = slotKey.lastIndexOf('#');
  return sep >= 0 ? slotKey.slice(0, sep) : slotKey;
}

function pruneMapByPath(map: Map<string, unknown>, activePaths: Set<string>): void {
  for (const slotKey of [...map.keys()]) {
    if (!activePaths.has(ownerPathOf(slotKey))) map.delete(slotKey);
  }
}

function createHookRuntime(options: { strictMode?: boolean } = {}) {
  const strictMode = Boolean(options.strictMode);
  const stateStore = new Map<string, unknown>();
  const refStore = new Map<string, { current: unknown }>();
  const memoStore = new Map<string, { deps?: unknown[]; value: unknown }>();
  const idStore = new Map<string, string>();
  const effectStore = new Map<string, EffectRecord>();

  let currentPath = 'root';
  let currentHookIdx = 0;
  let idSerial = 0;
  let stateDirty = false;
  let unmounted = false;
  let updatesAfterUnmount = 0;
  let activePaths = new Set<string>();
  let mountedPaths = new Set<string>();
  let pendingEffects: PendingEffect[] = [];

  const nextSlotKey = () => `${currentPath}#${currentHookIdx++}`;

  function recordStateChange(slotKey: string, prev: unknown, next: unknown): void {
    if (unmounted || !mountedPaths.has(ownerPathOf(slotKey))) {
      updatesAfterUnmount += 1;
      return;
    }
    if (!Object.is(prev, next)) {
      stateStore.set(slotKey, next);
      stateDirty = true;
    }
  }

  const fakeReact: Record<string | symbol, unknown> = {
    ...React,
    __esModule: true,
    useState(init: unknown) {
      const slotKey = nextSlotKey();
      if (!stateStore.has(slotKey)) {
        stateStore.set(slotKey, typeof init === 'function' ? (init as () => unknown)() : init);
      }
      const setState = (next: unknown) => {
        const prev = stateStore.get(slotKey);
        const resolved = typeof next === 'function' ? (next as (p: unknown) => unknown)(prev) : next;
        recordStateChange(slotKey, prev, resolved);
      };
      return [stateStore.get(slotKey), setState];
    },
    useReducer(
      reducer: (state: unknown, action: unknown) => unknown,
      initArg: unknown,
      initFn?: (arg: unknown) => unknown,
    ) {
      const slotKey = nextSlotKey();
      if (!stateStore.has(slotKey)) {
        stateStore.set(slotKey, initFn ? initFn(initArg) : initArg);
      }
      const dispatch = (action: unknown) => {
        const prev = stateStore.get(slotKey);
        recordStateChange(slotKey, prev, reducer(prev, action));
      };
      return [stateStore.get(slotKey), dispatch];
    },
    useRef(initial: unknown) {
      const slotKey = nextSlotKey();
      if (!refStore.has(slotKey)) refStore.set(slotKey, { current: initial });
      return refStore.get(slotKey);
    },
    useMemo(factory: () => unknown, deps?: unknown[]) {
      const slotKey = nextSlotKey();
      const prev = memoStore.get(slotKey);
      if (prev && deps !== undefined && depsEqual(prev.deps, deps)) return prev.value;
      const value = factory();
      memoStore.set(slotKey, { deps, value });
      return value;
    },
    useCallback(fn: unknown, deps?: unknown[]) {
      const slotKey = nextSlotKey();
      const prev = memoStore.get(slotKey);
      if (prev && deps !== undefined && depsEqual(prev.deps, deps)) return prev.value;
      memoStore.set(slotKey, { deps, value: fn });
      return fn;
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      pendingEffects.push({ slotKey: nextSlotKey(), path: currentPath, fn, deps });
    },
    useLayoutEffect(fn: () => void | (() => void), deps?: unknown[]) {
      pendingEffects.push({ slotKey: nextSlotKey(), path: currentPath, fn, deps });
    },
    useId() {
      const slotKey = nextSlotKey();
      if (!idStore.has(slotKey)) idStore.set(slotKey, `r${++idSerial}`);
      return idStore.get(slotKey)!;
    },
  };
  fakeReact.default = fakeReact;

  function expand(node: React.ReactNode, at: string): React.ReactNode {
    if (Array.isArray(node)) {
      return node.map((child, idx) => {
        const keyPart =
          React.isValidElement(child) && child.key != null ? `k(${String(child.key)})` : String(idx);
        return expand(child, `${at}[${keyPart}]`);
      });
    }
    if (!React.isValidElement(node)) return node;

    const renderFn = resolveComponentFn(node.type);
    if (renderFn) {
      const compPath = `${at}/${renderFn.name || 'Comp'}:${node.key ?? ''}`;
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
    const expanded = expand(props.children, `${at}.${tag}`);
    if (Array.isArray(expanded)) {
      return expanded.length > 0
        ? React.cloneElement(node, undefined, ...expanded)
        : React.cloneElement(node, { children: [] } as Record<string, unknown>);
    }
    return React.cloneElement(node, undefined, expanded);
  }

  function cleanupUnmounted(mounted: Set<string>): void {
    for (const [slotKey, record] of [...effectStore.entries()]) {
      if (mounted.has(record.path)) continue;
      record.cleanup?.();
      effectStore.delete(slotKey);
    }
    pruneMapByPath(stateStore, mounted);
    pruneMapByPath(refStore, mounted);
    pruneMapByPath(memoStore, mounted);
    pruneMapByPath(idStore, mounted);
  }

  function runEffects(effects: PendingEffect[]): void {
    for (const eff of effects) {
      const prev = effectStore.get(eff.slotKey);
      if (prev && eff.deps !== undefined && depsEqual(prev.deps, eff.deps)) continue;
      if (!prev && strictMode) {
        const c1 = eff.fn();
        if (typeof c1 === 'function') c1();
        const c2 = eff.fn();
        effectStore.set(eff.slotKey, {
          deps: eff.deps,
          cleanup: typeof c2 === 'function' ? c2 : undefined,
          path: eff.path,
        });
        continue;
      }
      prev?.cleanup?.();
      const cleanup = eff.fn();
      effectStore.set(eff.slotKey, {
        deps: eff.deps,
        cleanup: typeof cleanup === 'function' ? cleanup : undefined,
        path: eff.path,
      });
    }
  }

  function render(root: React.ReactElement): React.ReactNode {
    for (let pass = 0; pass < 20; pass += 1) {
      stateDirty = false;
      activePaths = new Set<string>();
      pendingEffects = [];
      const tree = expand(root, 'root');
      mountedPaths = activePaths;
      cleanupUnmounted(activePaths);
      runEffects(pendingEffects);
      if (!stateDirty) return tree;
    }
    throw new Error('Stateful React harness did not settle within 20 passes');
  }

  function unmount(): void {
    if (unmounted) return;
    unmounted = true;
    mountedPaths = new Set<string>();
    cleanupUnmounted(mountedPaths);
  }

  return {
    react: fakeReact,
    render,
    unmount,
    stateUpdatesAfterUnmount: () => updatesAfterUnmount,
  };
}

// ---- Bridge mock wired with REAL view-model helpers ----

const DAEMON_NODE_STATUSES = new Set<ContextGraphNodeStatus>(['active', 'superseded', 'retracted']);

function toDaemonNode(node: ContextGraphNode): ContextGraphNode {
  if (!DAEMON_NODE_STATUSES.has(node.status as ContextGraphNodeStatus)) {
    throw new Error(
      `Invalid daemon ContextGraphNode status "${node.status}"; expected active|superseded|retracted`,
    );
  }
  return { ...node };
}

function cloneGraphNodes(nodes?: readonly ContextGraphNode[]): ContextGraphNode[] {
  return (nodes ?? []).map(toDaemonNode);
}

function cloneGraphConflicts(
  edges: readonly ContextGraphConflictEdge[] | undefined,
  nodes: readonly ContextGraphNode[],
): ContextGraphConflictEdge[] {
  return filterActiveConflictEdges(normalizeConflictEdges(edges ?? []), nodes);
}

function normalizeFloorSeq(afterSeq?: number): number {
  if (typeof afterSeq !== 'number' || !Number.isFinite(afterSeq) || afterSeq <= 0) return 0;
  return Math.floor(afterSeq);
}

function pageFromEvents(matched: ImEventRecord[], afterSeq?: number): ImEventPage {
  const floor = normalizeFloorSeq(afterSeq);
  const nextSeq = Math.max(floor, ...matched.map((item) => item.seq));
  return { events: matched, nextSeq, hasMore: false };
}

function cloneParticipantEntry(
  entry: string | ImCreateParticipantInput,
): string | ImCreateParticipantInput {
  return typeof entry === 'string' ? entry : { ...entry };
}

function cloneParticipants(
  entries?: readonly (string | ImCreateParticipantInput)[],
): Array<string | ImCreateParticipantInput> | undefined {
  return entries ? entries.map(cloneParticipantEntry) : undefined;
}

function cloneCreateChannelInput(input: ImCreateChannelInput): ImCreateChannelInput {
  const copy: ImCreateChannelInput = { kind: input.kind, title: input.title };
  if (input.spaceId !== undefined) copy.spaceId = input.spaceId;
  if (input.parentChannelId !== undefined) copy.parentChannelId = input.parentChannelId;
  const participants = cloneParticipants(input.participantIds);
  if (participants !== undefined) copy.participantIds = participants;
  return copy;
}

function buildCreatedChannel(
  id: string,
  graphIndex: number,
  input: ImCreateChannelInput,
): ImChannelRecord {
  const participants = cloneParticipants(input.participantIds);
  const extra: Partial<ImChannelRecord> = {};
  if (input.spaceId) extra.spaceId = input.spaceId;
  if (input.parentChannelId) extra.parentChannelId = input.parentChannelId;
  if (participants && participants.length > 0) extra.metadata = { participantIds: participants };
  return sampleChannel({
    id,
    kind: input.kind as ImChannelKind,
    title: input.title,
    contextGraphId: `cg_${graphIndex}`,
    ...extra,
  });
}

interface BridgeOverrides {
  fetchImChannels?: () => Promise<ImChannelRecord[]>;
  fetchImBots?: () => Promise<ImBotOption[]>;
  fetchImTriage?: () => Promise<ImTriageItem[]>;
  createImChannel?: (input: ImCreateChannelInput) => Promise<ImChannelRecord>;
  fetchContextGraphHealth?: () => Promise<ContextGraphHealthStatus>;
  fetchEakbHealth?: () => Promise<EakbHealthStatus>;
  fetchEakbSettings?: () => Promise<EakbSettings>;
  fetchImEventsPage?: (channelId: string, afterSeq?: number) => Promise<ImEventPage>;
  fetchImEvents?: (channelId: string, afterSeq?: number) => Promise<ImEventRecord[]>;
  postImEvent?: (
    channelId: string,
    input: ImPostEventInput,
  ) => Promise<{ event: ImEventRecord; deduped: boolean }>;
  fetchImMemories?: (channelId: string) => Promise<ImSharedMemoryRecord[]>;
  fetchContextGraphNodes?: (graphId: string) => Promise<ContextGraphNodesResult>;
  mergeContextGraphApi?: (
    targetGraphId: string,
    sourceGraphId: string,
  ) => Promise<ContextGraphMergeResult>;
  exportContextGraphBundleApi?: (graphId: string) => Promise<ContextGraphKnowledgeBundle>;
  distillBundleToEakbApi?: (input: {
    bundle: ContextGraphKnowledgeBundle;
    corpusId?: string;
    title?: string;
    targetDocId?: string;
    channelId?: string;
  }) => Promise<EakbDistillResult>;
  fetchEakbProposals?: (status?: string) => Promise<EakbKnowledgeProposal[]>;
}

interface BridgeSeed {
  channels?: ImChannelRecord[];
  bots?: ImBotOption[];
  triage?: ImTriageItem[];
  cgHealth?: ContextGraphHealthStatus;
  eakbHealth?: EakbHealthStatus;
  eakbSettings?: Partial<EakbSettings>;
  events?: ImEventRecord[];
  memories?: ImSharedMemoryRecord[];
  nodesByGraph?: Record<string, ContextGraphNode[]>;
  conflictsByGraph?: Record<string, ContextGraphConflictEdge[]>;
  mergeByGraph?: Record<
    string,
    { addedNodes?: ContextGraphNode[]; conflicts?: ContextGraphConflictEdge[] }
  >;
  bundleByGraph?: Record<string, ContextGraphKnowledgeBundle>;
  proposals?: EakbKnowledgeProposal[];
}

function createBridgeMock(seed: BridgeSeed = {}, overrides: BridgeOverrides = {}) {
  const channels = [...(seed.channels ?? [])];
  const bots = [...(seed.bots ?? [])];
  const triage = [...(seed.triage ?? [])];
  const events = [...(seed.events ?? [])];
  const memories = [...(seed.memories ?? [])];
  const proposals = [...(seed.proposals ?? [])];
  const participantsByChannel = new Map<string, Array<string | ImCreateParticipantInput>>();
  const cgHealth = seed.cgHealth ?? sampleCgHealth();
  const eakbHealth = seed.eakbHealth ?? sampleEakbHealth();
  const eakbSettings = sampleEakbSettings(seed.eakbSettings);

  const calls: Record<string, unknown[][]> = {
    fetchImChannels: [],
    fetchImBots: [],
    fetchImTriage: [],
    createImChannel: [],
    fetchContextGraphHealth: [],
    fetchEakbHealth: [],
    fetchEakbSettings: [],
    fetchImEventsPage: [],
    fetchImEvents: [],
    postImEvent: [],
    fetchImMemories: [],
    fetchContextGraphNodes: [],
    mergeContextGraphApi: [],
    exportContextGraphBundleApi: [],
    distillBundleToEakbApi: [],
    fetchEakbProposals: [],
  };

  const record = (name: string, args: unknown[]) => {
    calls[name]!.push(args);
  };

  const api = {
    // Real view-model helpers from apps/web-console/lib/stage-a-bridge.ts
    buildThreeSystemHealthSummary,
    filterChannelsByKind,
    filterProposalsByStatus,
    filterActiveConflictEdges,
    normalizeConflictEdges,
    listConflictedNodes,
    isL0ConflictResponse,

    async fetchImChannels(): Promise<ImChannelRecord[]> {
      record('fetchImChannels', []);
      if (overrides.fetchImChannels) return overrides.fetchImChannels();
      return channels.map((item) => ({ ...item }));
    },
    async fetchImBots(): Promise<ImBotOption[]> {
      record('fetchImBots', []);
      if (overrides.fetchImBots) return overrides.fetchImBots();
      return bots.map((item) => ({ ...item }));
    },
    async fetchImTriage(): Promise<ImTriageItem[]> {
      record('fetchImTriage', []);
      if (overrides.fetchImTriage) return overrides.fetchImTriage();
      return [...triage];
    },
    async fetchContextGraphHealth(): Promise<ContextGraphHealthStatus> {
      record('fetchContextGraphHealth', []);
      if (overrides.fetchContextGraphHealth) return overrides.fetchContextGraphHealth();
      return { ...cgHealth };
    },
    async fetchEakbHealth(): Promise<EakbHealthStatus> {
      record('fetchEakbHealth', []);
      if (overrides.fetchEakbHealth) return overrides.fetchEakbHealth();
      return { ...eakbHealth };
    },
    async fetchEakbSettings(): Promise<EakbSettings> {
      record('fetchEakbSettings', []);
      if (overrides.fetchEakbSettings) return overrides.fetchEakbSettings();
      return { ...eakbSettings };
    },
    async createImChannel(input: ImCreateChannelInput): Promise<ImChannelRecord> {
      const recorded = cloneCreateChannelInput(input);
      record('createImChannel', [recorded]);
      if (overrides.createImChannel) return overrides.createImChannel(recorded);
      const nextNum = channels.length + 1;
      const created = buildCreatedChannel(`ch-${nextNum}`, nextNum, recorded);
      if (recorded.participantIds) participantsByChannel.set(created.id, recorded.participantIds);
      channels.push(created);
      return {
        ...created,
        ...(created.metadata ? { metadata: { ...created.metadata } } : {}),
      };
    },
    async updateImChannelStatus(id: string, topicStatus: ImTopicStatus): Promise<ImChannelRecord> {
      const idx = channels.findIndex((item) => item.id === id);
      const updated = { ...channels[idx]!, topicStatus };
      channels[idx] = updated;
      return updated;
    },
    async fetchImEventsPage(channelId: string, afterSeq?: number): Promise<ImEventPage> {
      record('fetchImEventsPage', [channelId, afterSeq]);
      if (overrides.fetchImEventsPage) return overrides.fetchImEventsPage(channelId, afterSeq);
      const floor = normalizeFloorSeq(afterSeq);
      const matched = overrides.fetchImEvents
        ? await overrides.fetchImEvents(channelId, afterSeq)
        : events.filter((item) => item.channelId === channelId && item.seq > floor);
      return pageFromEvents(matched, floor);
    },
    async fetchImEvents(channelId: string, afterSeq?: number): Promise<ImEventRecord[]> {
      record('fetchImEvents', [channelId, afterSeq]);
      if (overrides.fetchImEvents) return overrides.fetchImEvents(channelId, afterSeq);
      if (overrides.fetchImEventsPage) {
        return (await overrides.fetchImEventsPage(channelId, afterSeq)).events;
      }
      const floor = normalizeFloorSeq(afterSeq);
      return events.filter((item) => item.channelId === channelId && item.seq > floor);
    },
    async postImEvent(
      channelId: string,
      input: ImPostEventInput,
    ): Promise<{ event: ImEventRecord; deduped: boolean }> {
      const recorded: ImPostEventInput = { ...input };
      record('postImEvent', [channelId, recorded]);
      if (overrides.postImEvent) return overrides.postImEvent(channelId, recorded);
      const maxSeq = events
        .filter((item) => item.channelId === channelId)
        .reduce((acc, item) => Math.max(acc, item.seq), 0);
      const seq = maxSeq + 1;
      const posted = sampleEvent({
        id: `${channelId}-ev-${seq}`,
        channelId,
        seq,
        body: recorded.body,
        kind: recorded.kind ?? 'text',
      });
      events.push(posted);
      return { event: posted, deduped: false };
    },
    async fetchImMemories(channelId: string): Promise<ImSharedMemoryRecord[]> {
      record('fetchImMemories', [channelId]);
      if (overrides.fetchImMemories) return overrides.fetchImMemories(channelId);
      return memories.filter((item) => item.scopeId === channelId);
    },
    async upsertImMemory(
      channelId: string,
      input: Pick<ImSharedMemoryRecord, 'scopeKind' | 'key' | 'value'>,
    ): Promise<ImSharedMemoryRecord> {
      const saved: ImSharedMemoryRecord = {
        ...input,
        id: `mem-${memories.length + 1}`,
        principalId: 'user-lead',
        scopeId: channelId,
        verificationState: 'unverified',
        authorId: 'user-lead',
        updatedAt: NOW,
      };
      memories.push(saved);
      return saved;
    },
    async fetchContextGraphNodes(graphId: string): Promise<ContextGraphNodesResult> {
      record('fetchContextGraphNodes', [graphId]);
      if (overrides.fetchContextGraphNodes) return overrides.fetchContextGraphNodes(graphId);
      const nodes = cloneGraphNodes(seed.nodesByGraph?.[graphId]);
      const conflicts = cloneGraphConflicts(seed.conflictsByGraph?.[graphId], nodes);
      return { applied: true, graphId, nodes, conflicts };
    },
    async addContextGraphNodeApi(
      graphId: string,
      input: ContextGraphAddNodeInput,
    ): Promise<ContextGraphAddNodeResult> {
      const node = sampleNode({ id: `node-added`, kind: input.kind, content: input.content });
      return { applied: true, graphId, node };
    },
    async queryContextGraphTimelineApi(graphId: string): Promise<ContextGraphTimelineResult> {
      return { applied: true, graphId, entries: cloneGraphNodes(seed.nodesByGraph?.[graphId]) };
    },
    async resolveContextGraphConflictApi(
      graphId: string,
    ): Promise<ContextGraphResolveConflictResult> {
      return { applied: true, graphId };
    },
    async forkContextGraphApi(graphId: string): Promise<ContextGraphForkResult> {
      return { applied: true, parentGraphId: graphId, childGraphId: `${graphId}_fork` };
    },
    async mergeContextGraphApi(
      targetGraphId: string,
      sourceGraphId: string,
    ): Promise<ContextGraphMergeResult> {
      record('mergeContextGraphApi', [targetGraphId, sourceGraphId]);
      if (overrides.mergeContextGraphApi) {
        return overrides.mergeContextGraphApi(targetGraphId, sourceGraphId);
      }
      const seeded =
        seed.mergeByGraph?.[`${targetGraphId}<-${sourceGraphId}`] ??
        seed.mergeByGraph?.[sourceGraphId];
      const addedNodes = cloneGraphNodes(seeded?.addedNodes);
      const allNodes = [...cloneGraphNodes(seed.nodesByGraph?.[targetGraphId]), ...addedNodes];
      const conflicts = cloneGraphConflicts(seeded?.conflicts, allNodes);
      return { applied: true, targetGraphId, sourceGraphId, addedNodes, conflicts };
    },
    async exportContextGraphBundleApi(graphId: string): Promise<ContextGraphKnowledgeBundle> {
      record('exportContextGraphBundleApi', [graphId]);
      if (overrides.exportContextGraphBundleApi) {
        return overrides.exportContextGraphBundleApi(graphId);
      }
      return seed.bundleByGraph?.[graphId] ?? sampleBundle(graphId);
    },
    async distillBundleToEakbApi(input: {
      bundle: ContextGraphKnowledgeBundle;
      corpusId?: string;
      title?: string;
      targetDocId?: string;
      channelId?: string;
    }): Promise<EakbDistillResult> {
      record('distillBundleToEakbApi', [input]);
      if (overrides.distillBundleToEakbApi) return overrides.distillBundleToEakbApi(input);
      const distilled = sampleProposal({
        proposal_id: `pr-distill-${proposals.length + 1}`,
        corpus_id: input.corpusId ?? 'ops',
        title: input.title ?? 'Distilled rollout policy',
        target_doc_id: input.targetDocId,
        content: input.bundle.markdown,
        source_graph_id: input.bundle.graphId,
        source_channel_id: input.channelId,
        status: 'pending',
      });
      proposals.push(distilled);
      return { applied: true, proposal: distilled, deduped: false };
    },
    async fetchEakbProposals(status?: string): Promise<EakbKnowledgeProposal[]> {
      record('fetchEakbProposals', [status]);
      if (overrides.fetchEakbProposals) return overrides.fetchEakbProposals(status);
      return proposals.map((item) => ({ ...item }));
    },
    async createEakbProposalApi(input: {
      corpus_id: string;
      title: string;
      content: string;
      target_doc_id?: string;
      authority_tier?: EakbWritableAuthorityTier;
    }): Promise<{ proposal: EakbKnowledgeProposal; deduped: boolean }> {
      const created = sampleProposal({
        ...input,
        authority_tier: input.authority_tier ?? eakbSettings.defaultAuthorityTier,
        proposal_id: `pr-manual-${proposals.length + 1}`,
        status: 'pending',
      });
      proposals.push(created);
      return { proposal: created, deduped: false };
    },
    async reviewEakbProposalApi(): Promise<EakbReviewResult> {
      return { ok: true };
    },
    async searchEakbApi(): Promise<EakbSearchResponse> {
      return { status: 'ok', hits: [] };
    },
  };

  return { api, calls, overrides, proposals, participantsByChannel };
}

// ---- Spy child panes for isolated shell mode ----

interface SpyImProps {
  selectedChannelId?: string | null;
  onSelectChannel?: (channel: ImChannelRecord) => void;
  refreshSignal?: number;
  onOpenKnowledgePr?: (proposalId?: string) => void;
  onKnowledgePrSubmitted?: (receipt: ImKbPrReceiptPayload) => void;
}

interface SpyCgProps {
  channel?: ImChannelRecord | null;
  onDistilled?: (result: EakbDistillResult) => void;
}

interface SpyEakbProps {
  refreshKey?: number;
}

function createChildSpies() {
  const imProps: SpyImProps[] = [];
  const cgProps: SpyCgProps[] = [];
  const eakbProps: SpyEakbProps[] = [];

  function ImChannelPane(props: SpyImProps) {
    imProps.push(props);
    return React.createElement('div', {
      'data-testid': 'spy-im-pane',
      'data-selected-channel-id': props.selectedChannelId ?? '',
      'data-refresh-signal': String(props.refreshSignal ?? ''),
    });
  }

  function ContextGraphV03Pane(props: SpyCgProps) {
    cgProps.push(props);
    return React.createElement('div', {
      'data-testid': 'spy-cg-pane',
      'data-channel-id': props.channel?.id ?? '',
      'data-graph-id': props.channel?.contextGraphId ?? '',
    });
  }

  function EakbProposalsPane(props: SpyEakbProps) {
    eakbProps.push(props);
    return React.createElement('div', {
      'data-testid': 'spy-eakb-pane',
      'data-refresh-key': String(props.refreshKey ?? ''),
    });
  }

  return {
    imProps,
    cgProps,
    eakbProps,
    stubs: {
      ImChannelPane,
      ContextGraphV03Pane,
      EakbProposalsPane,
    },
  };
}

// ---- Panel loader & mount harness (isolated & integration modes) ----

interface MountOptions {
  mode: 'isolated' | 'integration';
  messages?: Messages;
  props?: StageABridgePanelProps;
  omitProps?: boolean;
  strictMode?: boolean;
  seed?: BridgeSeed;
  overrides?: BridgeOverrides;
}

interface MockStreamHandle {
  channelId: string;
  onNotification: (notification: ImStreamNotification, message: StageASseMessage) => void;
  options: ImEventStreamOptions;
  closed: boolean;
  close: () => void;
}

function streamMessageFor(notification: ImStreamNotification): StageASseMessage {
  const id = notification.type === 'im_event' ? String(notification.event.seq) : '';
  return { event: notification.type, data: JSON.stringify(notification), id };
}

function createNoopSseStub() {
  return {
    subscribeImEvents(): ImEventStream {
      const deferred = Promise.withResolvers<void>();
      return {
        close() {
          deferred.resolve();
        },
        closed: deferred.promise,
      };
    },
  };
}

function createSseStub() {
  const activeStreams = new Set<MockStreamHandle>();

  function subscribeImEvents(
    channelId: string,
    onNotification: (notification: ImStreamNotification, message: StageASseMessage) => void,
    options: ImEventStreamOptions = {},
  ): ImEventStream {
    const deferred = Promise.withResolvers<void>();
    const handle: MockStreamHandle = {
      channelId,
      onNotification,
      options,
      closed: false,
      close() {
        if (handle.closed) return;
        handle.closed = true;
        activeStreams.delete(handle);
        deferred.resolve();
      },
    };
    activeStreams.add(handle);
    if (options.signal?.aborted) {
      handle.close();
    } else {
      options.signal?.addEventListener('abort', handle.close, { once: true });
    }
    return { close: handle.close, closed: deferred.promise };
  }

  return { activeStreams, stub: { subscribeImEvents } };
}

function createPanelStubResolver(options: {
  mode: 'isolated' | 'integration';
  i18nStub: unknown;
  bridgeApi: unknown;
  pollTimerStub: unknown;
  sseStub: unknown;
  spies: ReturnType<typeof createChildSpies>;
}) {
  const { mode, i18nStub, bridgeApi, pollTimerStub, sseStub, spies } = options;
  const suffixStubs: ReadonlyArray<readonly [string, unknown]> = [
    ['stage-a-bridge.module.css', STRICT_CSS_MODULE],
    ['/i18n', i18nStub],
    ['/i18n.ts', i18nStub],
    ['/stage-a-bridge', bridgeApi],
    ['/stage-a-bridge.ts', bridgeApi],
    ['/stage-a-sse', sseStub],
    ['/stage-a-sse.ts', sseStub],
    ['/poll-timer', pollTimerStub],
    ['/poll-timer.ts', pollTimerStub],
  ];
  const isolatedStubs = new Map<string, unknown>([
    ['./ImChannelPane', { ImChannelPane: spies.stubs.ImChannelPane }],
    ['./ImChannelPane.tsx', { ImChannelPane: spies.stubs.ImChannelPane }],
    ['./ContextGraphV03Pane', { ContextGraphV03Pane: spies.stubs.ContextGraphV03Pane }],
    ['./ContextGraphV03Pane.tsx', { ContextGraphV03Pane: spies.stubs.ContextGraphV03Pane }],
    ['./EakbProposalsPane', { EakbProposalsPane: spies.stubs.EakbProposalsPane }],
    ['./EakbProposalsPane.tsx', { EakbProposalsPane: spies.stubs.EakbProposalsPane }],
  ]);

  return (id: string): unknown => {
    for (const [suffix, stub] of suffixStubs) {
      if (id.endsWith(suffix)) return stub;
    }
    return mode === 'isolated' ? isolatedStubs.get(id) : undefined;
  };
}

function loadPanelModule(messages: Messages = en): StageABridgePanelModule {
  const t = (key: string, vars?: Record<string, string | number>) => translate(messages, key, vars);
  const i18nStub = { useI18n: () => ({ locale: messages === zh ? 'zh' : 'en', t }) };
  const bridge = createBridgeMock();
  const spies = createChildSpies();
  const loader = createTsxModuleLoader({
    webRoot: WEB_ROOT,
    i18n: i18nStub,
    stub: createPanelStubResolver({
      mode: 'isolated',
      i18nStub,
      bridgeApi: bridge.api,
      pollTimerStub: { startPollTimer: () => () => {} },
      sseStub: createNoopSseStub(),
      spies,
    }),
  });
  return loader.load(PANEL_PATH) as unknown as StageABridgePanelModule;
}

function mountPanel(options: MountOptions) {
  const messages = options.messages ?? en;
  const locale = messages === zh ? 'zh' : 'en';
  const t = (key: string, vars?: Record<string, string | number>) => translate(messages, key, vars);
  const i18nStub = { useI18n: () => ({ locale, messages, setLocale: () => undefined, t }) };
  const bridge = createBridgeMock(options.seed, options.overrides);
  const spies = createChildSpies();
  const runtime = createHookRuntime({ strictMode: options.strictMode });
  const activePolls = new Set<symbol>();
  const sse = createSseStub();
  const pollTimerStub = {
    startPollTimer({ run }: { run: () => unknown }) {
      const token = Symbol('poll');
      let stopped = false;
      activePolls.add(token);
      void Promise.resolve()
        .then(() => {
          if (!stopped) return run();
          return undefined;
        })
        .catch(() => {});
      return () => {
        stopped = true;
        activePolls.delete(token);
      };
    },
  };

  const loader = createTsxModuleLoader({
    webRoot: WEB_ROOT,
    react: runtime.react,
    i18n: i18nStub,
    stub: createPanelStubResolver({
      mode: options.mode,
      i18nStub,
      bridgeApi: bridge.api,
      pollTimerStub,
      sseStub: sse.stub,
      spies,
    }),
  });

  const mod = loader.load(PANEL_PATH) as unknown as StageABridgePanelModule;
  assert.equal(typeof mod.StageABridgePanel, 'function', 'StageABridgePanel named export missing');
  const Panel = mod.StageABridgePanel;
  const invokeOmitted = () => (Panel as (props?: StageABridgePanelProps) => React.ReactElement)();
  let useOmittedProps = Boolean(options.omitProps);
  let currentProps: StageABridgePanelProps = options.props ? { ...options.props } : {};
  let tree: React.ReactNode = null;

  const render = () => {
    const element = useOmittedProps
      ? React.createElement(invokeOmitted)
      : React.createElement(Panel, currentProps);
    tree = runtime.render(element);
    return tree;
  };

  async function settle(rounds = 4): Promise<React.ReactNode> {
    for (let i = 0; i < rounds; i += 1) {
      await flush();
      render();
    }
    return tree;
  }

  function triggerClickTestId(testId: string, allowDisabled = false): React.ReactNode {
    const el = requireTestId(tree, testId);
    if (!allowDisabled) {
      assert.notEqual(hostProps(el).disabled, true, `${testId} should be enabled before click`);
    }
    const handler = hostProps(el).onClick;
    assert.equal(typeof handler, 'function', `${testId} must define an onClick handler`);
    void handler({ preventDefault() {}, stopPropagation() {} });
    return render();
  }

  async function clickTestId(testId: string, allowDisabled = false): Promise<React.ReactNode> {
    const el = requireTestId(tree, testId);
    if (!allowDisabled) {
      assert.notEqual(hostProps(el).disabled, true, `${testId} should be enabled before click`);
    }
    const handler = hostProps(el).onClick;
    assert.equal(typeof handler, 'function', `${testId} must define an onClick handler`);
    await Promise.resolve(handler({ preventDefault() {}, stopPropagation() {} }));
    render();
    return settle();
  }

  async function clickAttr(attr: string, value: string): Promise<React.ReactNode> {
    const el = requireAttr(tree, attr, value);
    assert.notEqual(hostProps(el).disabled, true, `${attr}="${value}" should be enabled`);
    const handler = hostProps(el).onClick;
    assert.equal(typeof handler, 'function', `${attr}="${value}" must define an onClick handler`);
    await Promise.resolve(handler({ preventDefault() {}, stopPropagation() {} }));
    render();
    return settle();
  }

  async function submitAttr(attr: string, value: string): Promise<React.ReactNode> {
    const el = requireAttr(tree, attr, value);
    const handler = hostProps(el).onSubmit;
    assert.equal(typeof handler, 'function', `${attr}="${value}" must define an onSubmit handler`);
    let prevented = false;
    await Promise.resolve(
      handler({
        preventDefault() {
          prevented = true;
        },
        stopPropagation() {},
      }),
    );
    assert.equal(prevented, true, `submit on ${attr}="${value}" must call preventDefault()`);
    render();
    return settle();
  }

  function pressKeyOnTab(
    tab: StageABridgeTab,
    key: string,
    modifiers: Partial<Record<'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey', boolean>> = {},
  ): { prevented: boolean } {
    const tabEl = requireTestId(tree, `stage-a-tab-${tab}`);
    const listEl = requireTestId(tree, 'stage-a-tabs');
    const handler = hostProps(tabEl).onKeyDown ?? hostProps(listEl).onKeyDown;
    assert.equal(typeof handler, 'function', 'Expected onKeyDown handler on tab button or tablist');
    let prevented = false;
    handler({
      key,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      ...modifiers,
      preventDefault() {
        prevented = true;
      },
      stopPropagation() {},
    });
    render();
    return { prevented };
  }

  function rerender(nextProps: StageABridgePanelProps): React.ReactNode {
    useOmittedProps = false;
    currentProps = { ...nextProps };
    return render();
  }

  async function emitStream(notification: ImStreamNotification): Promise<React.ReactNode> {
    const message = streamMessageFor(notification);
    for (const handle of [...sse.activeStreams]) {
      if (handle.closed || handle.channelId !== notification.channelId) continue;
      handle.onNotification(notification, message);
    }
    render();
    return settle();
  }

  async function failStream(error: Error, channelId?: string): Promise<React.ReactNode> {
    for (const handle of [...sse.activeStreams]) {
      if (handle.closed) continue;
      if (channelId !== undefined && handle.channelId !== channelId) continue;
      handle.options.onError?.(error);
    }
    render();
    return settle();
  }

  render();

  return {
    mod,
    t,
    bridge,
    spies,
    activePolls,
    activeStreams: sse.activeStreams,
    get tree() {
      return tree;
    },
    html: () => htmlOf(tree),
    text: () => textOf(tree),
    render,
    settle,
    rerender,
    emitStream,
    failStream,
    triggerClickTestId,
    clickTestId,
    clickAttr,
    submitAttr,
    pressKeyOnTab,
    unmount: () => runtime.unmount(),
    stateUpdatesAfterUnmount: () => runtime.stateUpdatesAfterUnmount(),
  };
}

function cardState(tree: React.ReactNode, id: 'im' | 'cg' | 'eakb') {
  const el = requireTestId(tree, `health-card-${id}`);
  return {
    level: hostProps(el)['data-level'],
    text: textOf(el),
    html: htmlOf(el),
  };
}

function healthStripBusy(tree: React.ReactNode): boolean | undefined {
  const bar = requireTestId(tree, 'three-system-health');
  const strip = requireAttr(bar, 'aria-live', 'polite');
  return hostProps(strip)['aria-busy'];
}

function selectedBadgeSpans(tree: React.ReactNode): React.ReactElement[] {
  const container = requireTestId(tree, 'stage-a-selected-channel');
  return findAll(container, (el) => el.type === 'span');
}

function assertTabAria(tree: React.ReactNode, active: StageABridgeTab): void {
  const tabs: StageABridgeTab[] = ['im', 'context-graph', 'eakb'];
  const section = requireTestId(tree, 'stage-a-bridge-panel');
  assert.equal(section.type, 'section');
  const sectionLabelledBy = hostProps(section)['aria-labelledby'];
  assert.ok(
    typeof sectionLabelledBy === 'string' && sectionLabelledBy.length > 0,
    'root section must have non-empty aria-labelledby',
  );
  const heading = requireAttr(section, 'id', sectionLabelledBy);
  assert.equal(heading.type, 'h2', 'root section aria-labelledby must point to <h2> heading');
  const headingText = textOf(heading).trim();
  assert.ok(headingText.length > 0, 'root heading text must be non-empty');

  const tablist = requireTestId(tree, 'stage-a-tabs');
  assert.equal(hostProps(tablist).role, 'tablist');
  assert.equal(
    hostProps(tablist)['aria-label'],
    headingText,
    'tablist aria-label must match workbench title',
  );

  const panel = requireTestId(tree, `stage-a-panel-${active}`);
  assert.equal(hostProps(panel).role, 'tabpanel');
  assert.equal(hostProps(panel).tabIndex, 0, 'tabpanel must have tabIndex=0');
  const panelId = hostProps(panel).id;
  const labelledBy = hostProps(panel)['aria-labelledby'];
  assert.ok(panelId && panelId.length > 0, 'tabpanel must have non-empty id');
  assert.ok(labelledBy && labelledBy.length > 0, 'tabpanel must have non-empty aria-labelledby');

  for (const tab of tabs) {
    const btn = requireTestId(tree, `stage-a-tab-${tab}`);
    const p = hostProps(btn);
    const isActive = tab === active;
    const classes = String(p.className ?? '')
      .split(/\s+/)
      .filter(Boolean);
    assert.equal(btn.type, 'button');
    assert.equal(p.role, 'tab');
    assert.equal(String(p['aria-selected']), String(isActive));
    assert.equal(p.tabIndex, isActive ? 0 : -1);
    assert.equal(p['aria-controls'], panelId, `tab "${tab}" aria-controls must match tabpanel id`);
    assert.ok(classes.includes('paneTab'), `tab "${tab}" must include paneTab class`);
    assert.equal(
      classes.includes('paneTabActive'),
      isActive,
      `tab "${tab}" paneTabActive class mismatch`,
    );
    if (isActive) {
      assert.equal(p.id, labelledBy, 'active tab id must match tabpanel aria-labelledby');
    } else {
      assert.equal(findByTestId(tree, `stage-a-panel-${tab}`).length, 0);
    }
  }
}

// ---- 1. Pure helper tests ----

test('normalizeInitialTab and nextTabForKey enforce valid tabs and roving keyboard navigation [AC:stage-a-web-console-ui#AC-2]', () => {
  const { normalizeInitialTab, nextTabForKey } = loadPanelModule(en);

  assert.equal(normalizeInitialTab(undefined), 'im');
  assert.equal(normalizeInitialTab('im'), 'im');
  assert.equal(normalizeInitialTab('context-graph'), 'context-graph');
  assert.equal(normalizeInitialTab('eakb'), 'eakb');
  assert.equal(normalizeInitialTab('unknown' as StageABridgeTab), 'im');

  // ArrowRight with wrap-around
  assert.equal(nextTabForKey('im', 'ArrowRight'), 'context-graph');
  assert.equal(nextTabForKey('context-graph', 'ArrowRight'), 'eakb');
  assert.equal(nextTabForKey('eakb', 'ArrowRight'), 'im');

  // ArrowLeft with wrap-around
  assert.equal(nextTabForKey('im', 'ArrowLeft'), 'eakb');
  assert.equal(nextTabForKey('context-graph', 'ArrowLeft'), 'im');
  assert.equal(nextTabForKey('eakb', 'ArrowLeft'), 'context-graph');

  // Home / End
  assert.equal(nextTabForKey('eakb', 'Home'), 'im');
  assert.equal(nextTabForKey('context-graph', 'Home'), 'im');
  assert.equal(nextTabForKey('im', 'Home'), 'im');
  assert.equal(nextTabForKey('im', 'End'), 'eakb');
  assert.equal(nextTabForKey('context-graph', 'End'), 'eakb');
  assert.equal(nextTabForKey('eakb', 'End'), 'eakb');

  // Out-of-range current tab falls back cleanly to index 0
  assert.equal(nextTabForKey('invalid' as StageABridgeTab, 'ArrowRight'), 'context-graph');

  // Unhandled keys return null
  for (const key of ['Enter', ' ', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'a']) {
    assert.equal(nextTabForKey('im', key), null, `key "${key}" should be ignored`);
  }
});

test('upsertChannelRecord and reconcileSelectedChannel preserve ordering and guard against stale snapshots [AC:stage-a-web-console-ui#AC-2] [AC:stage-a-web-console-ui#AC-3]', () => {
  const { upsertChannelRecord, reconcileSelectedChannel } = loadPanelModule(en);
  const ch1 = sampleChannel({ id: 'ch-1', title: 'Alpha', updatedAt: '2026-12-24T06:00:00.000Z' });
  const ch2 = sampleChannel({ id: 'ch-2', title: 'Beta', updatedAt: '2026-12-24T06:00:00.000Z' });
  const ch3 = sampleChannel({ id: 'ch-3', title: 'Gamma', updatedAt: '2026-12-24T06:00:00.000Z' });

  // Prepend new channel without mutating source list
  const initial = [ch1, ch2];
  const prepended = upsertChannelRecord(initial, ch3);
  assert.deepEqual(
    prepended.map((c) => c.id),
    ['ch-3', 'ch-1', 'ch-2'],
  );
  assert.deepEqual(initial, [ch1, ch2]);
  assert.deepEqual(upsertChannelRecord([], ch1), [ch1]);

  // Replace existing channel in-place without changing order or mutating input
  const ch2Updated = { ...ch2, title: 'Beta updated', contextGraphId: 'cg_beta_v2' };
  const replaced = upsertChannelRecord(prepended, ch2Updated);
  assert.deepEqual(
    replaced.map((c) => c.id),
    ['ch-3', 'ch-1', 'ch-2'],
  );
  assert.deepEqual(replaced[2], ch2Updated);
  assert.equal(prepended[2]!.title, 'Beta');

  // reconcileSelectedChannel: null current stays null
  assert.equal(reconcileSelectedChannel(null, [ch1, ch2]), null);

  // reconcileSelectedChannel: missing channel preserves current
  assert.equal(reconcileSelectedChannel(ch3, [ch1, ch2]), ch3);

  // reconcileSelectedChannel: older updatedAt ignored
  const staleCh1 = { ...ch1, title: 'Alpha stale', updatedAt: '2026-12-24T05:00:00.000Z' };
  assert.equal(reconcileSelectedChannel(ch1, [staleCh1, ch2]), ch1);

  // reconcileSelectedChannel: equal updatedAt applied
  const equalCh1 = {
    ...ch1,
    title: 'Alpha equal-ts update',
    contextGraphId: 'cg_alpha_eq',
    updatedAt: '2026-12-24T06:00:00.000Z',
  };
  assert.equal(reconcileSelectedChannel(ch1, [equalCh1, ch2]), equalCh1);

  // reconcileSelectedChannel: newer updatedAt applied
  const newerCh1 = {
    ...ch1,
    title: 'Alpha newer',
    contextGraphId: 'cg_alpha_v2',
    updatedAt: '2026-12-24T07:00:00.000Z',
  };
  assert.equal(reconcileSelectedChannel(ch1, [newerCh1, ch2]), newerCh1);
});

test('resolveHealthProbeSettlement isolates per-system failures cleanly [AC:stage-a-web-console-ui#AC-2]', () => {
  const { resolveHealthProbeSettlement } = loadPanelModule(en);
  const ch = sampleChannel();
  const tr = sampleTriage();
  const cg = sampleCgHealth();
  const eakb = sampleEakbHealth();

  const fulfilled = <T,>(value: T): PromiseFulfilledResult<T> => ({ status: 'fulfilled', value });
  const rejected = (reason: unknown): PromiseRejectedResult => ({ status: 'rejected', reason });

  const allOk = resolveHealthProbeSettlement([
    fulfilled([ch]),
    fulfilled([tr]),
    fulfilled(cg),
    fulfilled(eakb),
  ]);
  assert.equal(allOk.imFailed, false);
  assert.deepEqual(allOk.channels, [ch]);
  assert.deepEqual(allOk.triage, [tr]);
  assert.deepEqual(allOk.cgHealth, cg);
  assert.deepEqual(allOk.eakbHealth, eakb);

  // IM channels rejected only
  const chDown = resolveHealthProbeSettlement([
    rejected(new Error('im channels 503')),
    fulfilled([tr]),
    fulfilled(cg),
    fulfilled(eakb),
  ]);
  assert.equal(chDown.imFailed, true);
  assert.deepEqual(chDown.channels, []);
  assert.deepEqual(chDown.triage, [tr]);
  assert.deepEqual(chDown.cgHealth, cg);
  assert.deepEqual(chDown.eakbHealth, eakb);

  // IM triage rejected only
  const triageDown = resolveHealthProbeSettlement([
    fulfilled([ch]),
    rejected('triage timeout'),
    fulfilled(cg),
    fulfilled(eakb),
  ]);
  assert.equal(triageDown.imFailed, true);
  assert.deepEqual(triageDown.channels, [ch]);
  assert.deepEqual(triageDown.triage, []);

  // Context Graph rejected with non-empty and empty error
  const cgDown = resolveHealthProbeSettlement([
    fulfilled([ch]),
    fulfilled([]),
    rejected(new Error('ECONNREFUSED')),
    fulfilled(eakb),
  ]);
  assert.equal(cgDown.imFailed, false);
  assert.deepEqual(cgDown.cgHealth, {
    configured: true,
    reachable: false,
    endpointHost: null,
    service: null,
    version: null,
    latencyMs: null,
    error: 'ECONNREFUSED',
  });
  assert.deepEqual(cgDown.eakbHealth, eakb);

  const cgEmptyErr = resolveHealthProbeSettlement([
    fulfilled([]),
    fulfilled([]),
    rejected(new Error('')),
    fulfilled(eakb),
  ]);
  assert.deepEqual(cgEmptyErr.cgHealth, {
    configured: true,
    reachable: false,
    endpointHost: null,
    service: null,
    version: null,
    latencyMs: null,
    error: '',
  });

  // Nullish rejection reasons (undefined / null) normalize to empty string ''
  const nullishA = resolveHealthProbeSettlement([
    fulfilled([]),
    fulfilled([]),
    rejected(undefined),
    rejected(null),
  ]);
  assert.deepEqual(nullishA.cgHealth, {
    configured: true,
    reachable: false,
    endpointHost: null,
    service: null,
    version: null,
    latencyMs: null,
    error: '',
  });
  assert.deepEqual(nullishA.eakbHealth, {
    configured: true,
    enabled: true,
    reachable: false,
    endpointHost: null,
    status: null,
    latencyMs: null,
    error: '',
  });

  const nullishB = resolveHealthProbeSettlement([
    fulfilled([]),
    fulfilled([]),
    rejected(null),
    rejected(undefined),
  ]);
  assert.equal(nullishB.cgHealth?.error, '');
  assert.equal(nullishB.eakbHealth?.error, '');

  // EAKB rejected independently (Error and non-Error string reasons)
  const eakbDown = resolveHealthProbeSettlement([
    fulfilled([ch]),
    fulfilled([]),
    fulfilled(cg),
    rejected(new Error('EAKB 502')),
  ]);
  assert.equal(eakbDown.imFailed, false);
  assert.deepEqual(eakbDown.cgHealth, cg);
  assert.deepEqual(eakbDown.eakbHealth, {
    configured: true,
    enabled: true,
    reachable: false,
    endpointHost: null,
    status: null,
    latencyMs: null,
    error: 'EAKB 502',
  });

  const eakbStrErr = resolveHealthProbeSettlement([
    fulfilled([]),
    fulfilled([]),
    fulfilled(cg),
    rejected('  upstream reset  '),
  ]);
  assert.equal(eakbStrErr.eakbHealth?.configured, true);
  assert.equal(eakbStrErr.eakbHealth?.reachable, false);
  assert.equal(eakbStrErr.eakbHealth?.error, 'upstream reset');
});

test('summarizeHealthState maps loading, ok, warn, err and refresh-while-loaded states [AC:stage-a-web-console-ui#AC-2]', () => {
  const { summarizeHealthState } = loadPanelModule(en);
  const ch = sampleChannel();
  const tr = sampleTriage();
  const cgOk = sampleCgHealth();
  const eakbOk = sampleEakbHealth();

  // Initial loading overrides all three cards even if imFailed is true
  const initial = summarizeHealthState({
    channels: [],
    triage: [],
    cgHealth: null,
    eakbHealth: null,
    imFailed: true,
    loaded: false,
    busy: true,
  });
  assert.equal(initial.im.level, 'loading');
  assert.equal(initial.contextGraph.level, 'loading');
  assert.equal(initial.eakb.level, 'loading');

  // All online, no triage
  const okSummary = summarizeHealthState({
    channels: [ch],
    triage: [],
    cgHealth: cgOk,
    eakbHealth: eakbOk,
    imFailed: false,
    loaded: true,
    busy: false,
  });
  assert.deepEqual(okSummary.im, { level: 'ok', channelCount: 1, triageCount: 0 });
  assert.deepEqual(okSummary.contextGraph, { level: 'ok', host: 'cg.internal.test', latencyMs: 19 });
  assert.deepEqual(okSummary.eakb, { level: 'ok', host: 'eakb.internal.test', latencyMs: 34 });

  // Busy manual refresh after load preserves resolved levels (not reverted to loading)
  const refreshing = summarizeHealthState({
    channels: [ch],
    triage: [],
    cgHealth: cgOk,
    eakbHealth: eakbOk,
    imFailed: false,
    loaded: true,
    busy: true,
  });
  assert.equal(refreshing.im.level, 'ok');
  assert.equal(refreshing.contextGraph.level, 'ok');
  assert.equal(refreshing.eakb.level, 'ok');

  // Triage items -> IM warn
  const triageWarn = summarizeHealthState({
    channels: [ch],
    triage: [tr],
    cgHealth: cgOk,
    eakbHealth: eakbOk,
    imFailed: false,
    loaded: true,
    busy: false,
  });
  assert.equal(triageWarn.im.level, 'warn');
  assert.equal(triageWarn.im.triageCount, 1);

  // IM failed -> IM err while CG & EAKB remain ok
  const imErr = summarizeHealthState({
    channels: [],
    triage: [],
    cgHealth: cgOk,
    eakbHealth: eakbOk,
    imFailed: true,
    loaded: true,
    busy: false,
  });
  assert.equal(imErr.im.level, 'err');
  assert.equal(imErr.contextGraph.level, 'ok');
  assert.equal(imErr.eakb.level, 'ok');

  // IM failed with triage items overrides warn -> err while preserving counts
  const imErrWithTriage = summarizeHealthState({
    channels: [ch],
    triage: [tr],
    cgHealth: cgOk,
    eakbHealth: eakbOk,
    imFailed: true,
    loaded: true,
    busy: false,
  });
  assert.deepEqual(imErrWithTriage.im, { level: 'err', channelCount: 1, triageCount: 1 });
  assert.equal(imErrWithTriage.contextGraph.level, 'ok');
  assert.equal(imErrWithTriage.eakb.level, 'ok');

  // Unconfigured remote services -> warn
  const unconfigured = summarizeHealthState({
    channels: [],
    triage: [],
    cgHealth: sampleCgHealth({ configured: false, reachable: false, endpointHost: null, latencyMs: null }),
    eakbHealth: null,
    imFailed: false,
    loaded: true,
    busy: false,
  });
  assert.equal(unconfigured.contextGraph.level, 'warn');
  assert.equal(unconfigured.eakb.level, 'warn');
  assert.equal(unconfigured.eakb.disabled, undefined);

  // Disabled EAKB (even when configured & reachable) -> warn with disabled: true
  const disabledEakb = summarizeHealthState({
    channels: [ch],
    triage: [],
    cgHealth: cgOk,
    eakbHealth: sampleEakbHealth({ enabled: false, reachable: true }),
    imFailed: false,
    loaded: true,
    busy: false,
  });
  assert.deepEqual(disabledEakb.eakb, {
    level: 'warn',
    host: 'eakb.internal.test',
    latencyMs: 34,
    disabled: true,
  });
  assert.equal(disabledEakb.im.level, 'ok');
  assert.equal(disabledEakb.contextGraph.level, 'ok');

  // Offline remote service -> err with error text
  const offline = summarizeHealthState({
    channels: [],
    triage: [],
    cgHealth: sampleCgHealth({ reachable: false, latencyMs: null, error: 'gateway timeout' }),
    eakbHealth: eakbOk,
    imFailed: false,
    loaded: true,
    busy: false,
  });
  assert.equal(offline.contextGraph.level, 'err');
  assert.equal(offline.contextGraph.error, 'gateway timeout');
  assert.equal(offline.eakb.level, 'ok');
});

// ---- 2. Isolated shell mode tests (real ThreeSystemHealthStrip + spy child panes) ----

test('health strip transitions from loading to online, triage warn, unconfigured warn, and independent offline errors [AC:stage-a-web-console-ui#AC-2]', async (t) => {
  // Loading -> all online
  const dCh = Promise.withResolvers<ImChannelRecord[]>();
  const dTr = Promise.withResolvers<ImTriageItem[]>();
  const dCg = Promise.withResolvers<ContextGraphHealthStatus>();
  const dEakb = Promise.withResolvers<EakbHealthStatus>();

  const app = mountPanel({
    mode: 'isolated',
    overrides: {
      fetchImChannels: () => dCh.promise,
      fetchImTriage: () => dTr.promise,
      fetchContextGraphHealth: () => dCg.promise,
      fetchEakbHealth: () => dEakb.promise,
    },
  });
  t.after(() => app.unmount());

  const root = requireTestId(app.tree, 'stage-a-bridge-panel');
  assert.equal(root.type, 'section');
  assert.ok(requireTestId(app.tree, 'three-system-health'));

  // Loading state before probe settles
  for (const id of ['im', 'cg', 'eakb'] as const) {
    assert.equal(cardState(app.tree, id).level, 'loading');
    assert.ok(cardState(app.tree, id).text.includes(app.t('stageABridge.health.loading')));
  }
  assert.equal(hostProps(requireTestId(app.tree, 'health-refresh')).disabled, true);
  assert.equal(healthStripBusy(app.tree), true);

  dCh.resolve([sampleChannel()]);
  dTr.resolve([]);
  dCg.resolve(sampleCgHealth());
  dEakb.resolve(sampleEakbHealth());
  await app.settle();

  assert.equal(cardState(app.tree, 'im').level, 'ok');
  assert.ok(cardState(app.tree, 'im').text.includes('1 channels · 0 triage items'));
  assert.equal(cardState(app.tree, 'cg').level, 'ok');
  assert.ok(cardState(app.tree, 'cg').text.includes('cg.internal.test'));
  assert.ok(cardState(app.tree, 'cg').text.includes('19 ms'));
  assert.equal(cardState(app.tree, 'eakb').level, 'ok');
  assert.ok(cardState(app.tree, 'eakb').text.includes('eakb.internal.test'));
  assert.ok(cardState(app.tree, 'eakb').text.includes('34 ms'));
  assert.equal(hostProps(requireTestId(app.tree, 'health-refresh')).disabled, false);
  assert.equal(healthStripBusy(app.tree), false);

  // Triage warn + unconfigured CG & EAKB
  const warnApp = mountPanel({
    mode: 'isolated',
    seed: {
      channels: [sampleChannel()],
      triage: [sampleTriage()],
      cgHealth: sampleCgHealth({ configured: false, reachable: false, endpointHost: null, latencyMs: null }),
      eakbHealth: sampleEakbHealth({ configured: false, reachable: false, endpointHost: null, latencyMs: null }),
    },
  });
  t.after(() => warnApp.unmount());
  await warnApp.settle();
  assert.equal(cardState(warnApp.tree, 'im').level, 'warn');
  assert.equal(cardState(warnApp.tree, 'cg').level, 'warn');
  assert.ok(cardState(warnApp.tree, 'cg').text.includes(warnApp.t('stageABridge.health.unconfigured')));
  assert.equal(cardState(warnApp.tree, 'eakb').level, 'warn');

  // Disabled EAKB (enabled: false even if reachable: true) -> warn + disabled copy (NOT online/reachable)
  for (const messages of [en, zh] as const) {
    const disabledEakbApp = mountPanel({
      mode: 'isolated',
      messages,
      seed: {
        channels: [sampleChannel()],
        cgHealth: sampleCgHealth(),
        eakbHealth: sampleEakbHealth({ enabled: false, reachable: true }),
      },
    });
    t.after(() => disabledEakbApp.unmount());
    await disabledEakbApp.settle();

    assert.equal(cardState(disabledEakbApp.tree, 'im').level, 'ok');
    assert.equal(cardState(disabledEakbApp.tree, 'cg').level, 'ok');
    const eakbCard = cardState(disabledEakbApp.tree, 'eakb');
    assert.equal(eakbCard.level, 'warn');
    assert.ok(eakbCard.text.includes(disabledEakbApp.t('stageABridge.health.disabled')));
    assert.ok(!eakbCard.text.includes(disabledEakbApp.t('stageABridge.health.unconfigured')));
    assert.ok(!eakbCard.text.includes('eakb.internal.test'));
    assert.doesNotMatch(eakbCard.html, /Reachable|已连通|34 ms|undefined|null/);
    if (messages === en) {
      assert.doesNotMatch(eakbCard.html, CJK_RE);
    }
  }

  // Independent IM channels failure does not degrade CG or EAKB
  const imChannelsErrApp = mountPanel({
    mode: 'isolated',
    overrides: {
      fetchImChannels: () => Promise.reject(new Error('im down')),
    },
  });
  t.after(() => imChannelsErrApp.unmount());
  await imChannelsErrApp.settle();
  assert.equal(cardState(imChannelsErrApp.tree, 'im').level, 'err');
  assert.ok(cardState(imChannelsErrApp.tree, 'im').text.includes('Unreachable: -'));
  assert.equal(cardState(imChannelsErrApp.tree, 'cg').level, 'ok');
  assert.equal(cardState(imChannelsErrApp.tree, 'eakb').level, 'ok');

  // Independent IM triage failure (with fulfilled channels) marks IM err without degrading CG or EAKB
  const imTriageErrApp = mountPanel({
    mode: 'isolated',
    seed: { channels: [sampleChannel()] },
    overrides: {
      fetchImTriage: () => Promise.reject(new Error('triage down')),
    },
  });
  t.after(() => imTriageErrApp.unmount());
  await imTriageErrApp.settle();
  assert.equal(cardState(imTriageErrApp.tree, 'im').level, 'err');
  assert.ok(cardState(imTriageErrApp.tree, 'im').text.includes('Unreachable: -'));
  assert.equal(cardState(imTriageErrApp.tree, 'cg').level, 'ok');
  assert.equal(cardState(imTriageErrApp.tree, 'eakb').level, 'ok');

  // Independent CG offline with empty error fallback
  const cgEmptyErrApp = mountPanel({
    mode: 'isolated',
    seed: {
      cgHealth: sampleCgHealth({ reachable: false, latencyMs: null, error: '' }),
    },
  });
  t.after(() => cgEmptyErrApp.unmount());
  await cgEmptyErrApp.settle();
  assert.equal(cardState(cgEmptyErrApp.tree, 'im').level, 'ok');
  assert.equal(cardState(cgEmptyErrApp.tree, 'cg').level, 'err');
  assert.ok(cardState(cgEmptyErrApp.tree, 'cg').text.includes('Unreachable: -'));
  assert.equal(cardState(cgEmptyErrApp.tree, 'eakb').level, 'ok');

  // Independent CG rejection with undefined reason renders "Unreachable: -" with no leaked "undefined"
  const cgUndefErrApp = mountPanel({
    mode: 'isolated',
    overrides: {
      fetchContextGraphHealth: () => Promise.reject(undefined),
    },
  });
  t.after(() => cgUndefErrApp.unmount());
  await cgUndefErrApp.settle();
  assert.equal(cardState(cgUndefErrApp.tree, 'im').level, 'ok');
  assert.equal(cardState(cgUndefErrApp.tree, 'cg').level, 'err');
  assert.ok(cardState(cgUndefErrApp.tree, 'cg').text.includes('Unreachable: -'));
  assert.equal(cardState(cgUndefErrApp.tree, 'eakb').level, 'ok');
  assert.doesNotMatch(cgUndefErrApp.html(), /\bundefined\b|\bnull\b/);

  // Independent EAKB offline rejection with explicit error message
  const eakbErrApp = mountPanel({
    mode: 'isolated',
    overrides: {
      fetchEakbHealth: () => Promise.reject(new Error('ECONNREFUSED')),
    },
  });
  t.after(() => eakbErrApp.unmount());
  await eakbErrApp.settle();
  assert.equal(cardState(eakbErrApp.tree, 'im').level, 'ok');
  assert.equal(cardState(eakbErrApp.tree, 'cg').level, 'ok');
  assert.equal(cardState(eakbErrApp.tree, 'eakb').level, 'err');
  assert.ok(cardState(eakbErrApp.tree, 'eakb').text.includes('Unreachable: ECONNREFUSED'));
  assert.doesNotMatch(eakbErrApp.html(), /\bundefined\b|\bnull\b/);
});

test('single-instance multi-round health refresh recovers from partial failures without resetting cards to loading [AC:stage-a-web-console-ui#AC-2]', async (t) => {
  const r2Ch = Promise.withResolvers<ImChannelRecord[]>();
  const r2Tr = Promise.withResolvers<ImTriageItem[]>();
  const r2Cg = Promise.withResolvers<ContextGraphHealthStatus>();
  const r2Eakb = Promise.withResolvers<EakbHealthStatus>();

  let chRound = 0;
  let trRound = 0;
  let cgRound = 0;
  let eakbRound = 0;

  const app = mountPanel({
    mode: 'isolated',
    overrides: {
      fetchImChannels: () => {
        chRound += 1;
        if (chRound === 1) return Promise.resolve([sampleChannel({ id: 'ch-r1' })]);
        if (chRound === 2) return r2Ch.promise;
        return Promise.resolve([
          sampleChannel({ id: 'ch-r3-1' }),
          sampleChannel({ id: 'ch-r3-2' }),
          sampleChannel({ id: 'ch-r3-3' }),
        ]);
      },
      fetchImTriage: () => {
        trRound += 1;
        if (trRound === 1) return Promise.reject(new Error('im triage down'));
        if (trRound === 2) return r2Tr.promise;
        return Promise.resolve([]);
      },
      fetchContextGraphHealth: () => {
        cgRound += 1;
        if (cgRound === 1) return Promise.resolve(sampleCgHealth({ endpointHost: 'cg-r1.test', latencyMs: 15 }));
        if (cgRound === 2) return r2Cg.promise;
        return Promise.resolve(sampleCgHealth({ endpointHost: 'cg-r3.test', latencyMs: 9 }));
      },
      fetchEakbHealth: () => {
        eakbRound += 1;
        if (eakbRound === 1) return Promise.reject(new Error('eakb 503'));
        if (eakbRound === 2) return r2Eakb.promise;
        return Promise.resolve(sampleEakbHealth({ endpointHost: 'eakb-r3.test', latencyMs: 18 }));
      },
    },
  });
  t.after(() => app.unmount());

  // Round 1 settles: im=err, cg=ok, eakb=err
  await app.settle();
  assert.equal(cardState(app.tree, 'im').level, 'err');
  assert.ok(cardState(app.tree, 'im').text.includes('Unreachable: -'));
  assert.equal(cardState(app.tree, 'cg').level, 'ok');
  assert.ok(cardState(app.tree, 'cg').text.includes('cg-r1.test'));
  assert.equal(cardState(app.tree, 'eakb').level, 'err');
  assert.ok(cardState(app.tree, 'eakb').text.includes('Unreachable: eakb 503'));
  assert.equal(hostProps(requireTestId(app.tree, 'health-refresh')).disabled, false);
  assert.equal(healthStripBusy(app.tree), false);

  // Trigger Round 2 (deferred): busy flags set, cards retain err/ok/err instead of resetting to loading
  app.triggerClickTestId('health-refresh');
  assert.equal(hostProps(requireTestId(app.tree, 'health-refresh')).disabled, true);
  assert.equal(healthStripBusy(app.tree), true);
  assert.equal(cardState(app.tree, 'im').level, 'err');
  assert.equal(cardState(app.tree, 'cg').level, 'ok');
  assert.equal(cardState(app.tree, 'eakb').level, 'err');
  assert.ok(cardState(app.tree, 'eakb').text.includes('Unreachable: eakb 503'));

  // Round 2 settles: IM & EAKB recover (ok), CG rejects (err)
  r2Ch.resolve([sampleChannel({ id: 'ch-r2-1' }), sampleChannel({ id: 'ch-r2-2' })]);
  r2Tr.resolve([]);
  r2Cg.reject(new Error('cg timeout'));
  r2Eakb.resolve(sampleEakbHealth({ endpointHost: 'eakb-r2.test', latencyMs: 28 }));
  await app.settle();

  assert.equal(cardState(app.tree, 'im').level, 'ok');
  assert.ok(cardState(app.tree, 'im').text.includes('2 channels · 0 triage items'));
  assert.equal(cardState(app.tree, 'cg').level, 'err');
  assert.ok(cardState(app.tree, 'cg').text.includes('Unreachable: cg timeout'));
  assert.equal(cardState(app.tree, 'eakb').level, 'ok');
  assert.ok(cardState(app.tree, 'eakb').text.includes('eakb-r2.test'));
  assert.ok(cardState(app.tree, 'eakb').text.includes('28 ms'));
  assert.doesNotMatch(app.html(), /eakb 503/);
  assert.equal(hostProps(requireTestId(app.tree, 'health-refresh')).disabled, false);
  assert.equal(healthStripBusy(app.tree), false);

  // Round 3 settles: all 3 recover to ok with fresh counts, hosts, and latencies
  await app.clickTestId('health-refresh');
  assert.equal(cardState(app.tree, 'im').level, 'ok');
  assert.ok(cardState(app.tree, 'im').text.includes('3 channels · 0 triage items'));
  assert.equal(cardState(app.tree, 'cg').level, 'ok');
  assert.ok(cardState(app.tree, 'cg').text.includes('cg-r3.test'));
  assert.ok(cardState(app.tree, 'cg').text.includes('9 ms'));
  assert.equal(cardState(app.tree, 'eakb').level, 'ok');
  assert.ok(cardState(app.tree, 'eakb').text.includes('eakb-r3.test'));
  assert.ok(cardState(app.tree, 'eakb').text.includes('18 ms'));
  assert.doesNotMatch(app.html(), /cg timeout|eakb 503/);
  assert.equal(hostProps(requireTestId(app.tree, 'health-refresh')).disabled, false);
  assert.equal(healthStripBusy(app.tree), false);
});

test('manual refresh re-probes all 4 endpoints, bumps child refresh signals, and dynamically wires onOpenSettings [AC:stage-a-web-console-ui#AC-2] [AC:stage-a-web-console-ui#AC-4]', async (t) => {
  let settingsOpened = 0;
  let secondSettingsOpened = 0;
  const withoutSettings = mountPanel({ mode: 'isolated' });
  t.after(() => withoutSettings.unmount());
  await withoutSettings.settle();
  assert.equal(findByTestId(withoutSettings.tree, 'health-open-settings').length, 0);

  let probeRound = 0;
  const round2Cg = Promise.withResolvers<ContextGraphHealthStatus>();
  const app = mountPanel({
    mode: 'isolated',
    props: {
      onOpenSettings: () => {
        settingsOpened += 1;
      },
    },
    overrides: {
      fetchContextGraphHealth: () => {
        probeRound += 1;
        if (probeRound === 1) return Promise.resolve(sampleCgHealth({ latencyMs: 11 }));
        if (probeRound === 2) return round2Cg.promise;
        return Promise.resolve(sampleCgHealth({ endpointHost: 'cg-r3.test', latencyMs: 7 }));
      },
    },
  });
  t.after(() => app.unmount());
  await app.settle();

  // onOpenSettings button rendered and invokes callback
  await app.clickTestId('health-open-settings');
  assert.equal(settingsOpened, 1);

  assert.equal(app.bridge.calls.fetchImChannels!.length, 1);
  assert.equal(app.bridge.calls.fetchImTriage!.length, 1);
  assert.equal(app.bridge.calls.fetchContextGraphHealth!.length, 1);
  assert.equal(app.bridge.calls.fetchEakbHealth!.length, 1);
  assert.equal(app.spies.imProps.at(-1)!.refreshSignal, 0);

  // Click Refresh while round 2 CG health is deferred
  app.triggerClickTestId('health-refresh');
  assert.equal(hostProps(requireTestId(app.tree, 'health-refresh')).disabled, true);
  assert.equal(healthStripBusy(app.tree), true);
  // Existing resolved level stays visible during manual refresh (not flipped to loading)
  assert.equal(cardState(app.tree, 'cg').level, 'ok');
  assert.equal(app.spies.imProps.at(-1)!.refreshSignal, 1);

  round2Cg.resolve(sampleCgHealth({ endpointHost: 'cg-r2.test', latencyMs: 25 }));
  await app.settle();

  assert.equal(hostProps(requireTestId(app.tree, 'health-refresh')).disabled, false);
  assert.equal(healthStripBusy(app.tree), false);
  assert.ok(cardState(app.tree, 'cg').text.includes('cg-r2.test'));
  assert.equal(app.bridge.calls.fetchImChannels!.length, 2);
  assert.equal(app.bridge.calls.fetchImTriage!.length, 2);
  assert.equal(app.bridge.calls.fetchContextGraphHealth!.length, 2);
  assert.equal(app.bridge.calls.fetchEakbHealth!.length, 2);

  // Switch to EAKB and verify refreshKey reflects exact refresh count (1)
  await app.clickTestId('stage-a-tab-eakb');
  assert.equal(app.spies.eakbProps.at(-1)!.refreshKey, 1);

  // Trigger another refresh while on EAKB tab -> bumps both eakbRefreshKey and imRefreshSignal to 2
  await app.clickTestId('health-refresh');
  assert.equal(app.spies.eakbProps.at(-1)!.refreshKey, 2);
  assert.equal(app.bridge.calls.fetchEakbHealth!.length, 3);
  assert.ok(cardState(app.tree, 'cg').text.includes('cg-r3.test'));

  await app.clickTestId('stage-a-tab-im');
  assert.equal(app.spies.imProps.at(-1)!.refreshSignal, 2);

  // Dynamically toggle onOpenSettings off and back on via rerender
  app.rerender({});
  assert.equal(findByTestId(app.tree, 'health-open-settings').length, 0);
  app.rerender({
    onOpenSettings: () => {
      secondSettingsOpened += 1;
    },
  });
  await app.clickTestId('health-open-settings');
  assert.equal(settingsOpened, 1);
  assert.equal(secondSettingsOpened, 1);
});

test('monotonic sequence guard discards stale health probe responses across initial and post-load overlapping refreshes [AC:stage-a-web-console-ui#AC-2]', async (t) => {
  // Ordering A: probe #2 settles FIRST with fresh data, stale probe #1 settles LATE with offline data
  const p1Ch = Promise.withResolvers<ImChannelRecord[]>();
  const p1Tr = Promise.withResolvers<ImTriageItem[]>();
  const p1Cg = Promise.withResolvers<ContextGraphHealthStatus>();
  const p1Eakb = Promise.withResolvers<EakbHealthStatus>();

  const p2Ch = Promise.withResolvers<ImChannelRecord[]>();
  const p2Tr = Promise.withResolvers<ImTriageItem[]>();
  const p2Cg = Promise.withResolvers<ContextGraphHealthStatus>();
  const p2Eakb = Promise.withResolvers<EakbHealthStatus>();

  let chRound = 0;
  let trRound = 0;
  let cgRound = 0;
  let eakbRound = 0;
  const appA = mountPanel({
    mode: 'isolated',
    overrides: {
      fetchImChannels: () => (++chRound === 1 ? p1Ch.promise : p2Ch.promise),
      fetchImTriage: () => (++trRound === 1 ? p1Tr.promise : p2Tr.promise),
      fetchContextGraphHealth: () => (++cgRound === 1 ? p1Cg.promise : p2Cg.promise),
      fetchEakbHealth: () => (++eakbRound === 1 ? p1Eakb.promise : p2Eakb.promise),
    },
  });
  t.after(() => appA.unmount());

  assert.equal(appA.bridge.calls.fetchImChannels!.length, 1);
  // Start overlapping probe #2 before probe #1 resolves
  appA.triggerClickTestId('health-refresh', true);
  assert.equal(appA.bridge.calls.fetchImChannels!.length, 2);

  // Resolve probe #2 first
  p2Ch.resolve([sampleChannel({ id: 'ch-fresh' })]);
  p2Tr.resolve([]);
  p2Cg.resolve(sampleCgHealth({ endpointHost: 'fresh-cg.test', latencyMs: 12 }));
  p2Eakb.resolve(sampleEakbHealth({ endpointHost: 'fresh-eakb.test', latencyMs: 14 }));
  await appA.settle();

  assert.equal(cardState(appA.tree, 'cg').level, 'ok');
  assert.ok(cardState(appA.tree, 'cg').text.includes('fresh-cg.test'));
  assert.ok(cardState(appA.tree, 'eakb').text.includes('fresh-eakb.test'));
  assert.equal(hostProps(requireTestId(appA.tree, 'health-refresh')).disabled, false);
  assert.equal(healthStripBusy(appA.tree), false);

  // Late arrival of stale probe #1 must be discarded
  p1Ch.reject(new Error('stale im error'));
  p1Tr.resolve([sampleTriage()]);
  p1Cg.resolve(sampleCgHealth({ endpointHost: 'stale-cg.test', reachable: false, error: 'stale timeout' }));
  p1Eakb.resolve(sampleEakbHealth({ endpointHost: 'stale-eakb.test', reachable: false, error: 'stale eakb' }));
  await appA.settle();

  assert.equal(cardState(appA.tree, 'im').level, 'ok');
  assert.equal(cardState(appA.tree, 'cg').level, 'ok');
  assert.ok(cardState(appA.tree, 'cg').text.includes('fresh-cg.test'));
  assert.doesNotMatch(appA.html(), /stale-cg\.test|stale timeout|stale-eakb\.test/);

  // Ordering B: stale probe #1 resolves while newer probe #2 is STILL in-flight
  const b1Cg = Promise.withResolvers<ContextGraphHealthStatus>();
  const b2Cg = Promise.withResolvers<ContextGraphHealthStatus>();
  let roundB = 0;
  const appB = mountPanel({
    mode: 'isolated',
    overrides: {
      fetchContextGraphHealth: () => (++roundB === 1 ? b1Cg.promise : b2Cg.promise),
    },
  });
  t.after(() => appB.unmount());
  appB.triggerClickTestId('health-refresh', true);

  b1Cg.resolve(sampleCgHealth({ endpointHost: 'stale-early.test', latencyMs: 999 }));
  await appB.settle();
  // Probe #1 was superseded, so panel remains loading/busy until probe #2 completes
  assert.equal(cardState(appB.tree, 'cg').level, 'loading');
  assert.equal(hostProps(requireTestId(appB.tree, 'health-refresh')).disabled, true);
  assert.equal(healthStripBusy(appB.tree), true);
  assert.doesNotMatch(appB.html(), /stale-early\.test/);

  b2Cg.resolve(sampleCgHealth({ endpointHost: 'winner-r2.test', latencyMs: 8 }));
  await appB.settle();
  assert.equal(cardState(appB.tree, 'cg').level, 'ok');
  assert.ok(cardState(appB.tree, 'cg').text.includes('winner-r2.test'));
  assert.equal(hostProps(requireTestId(appB.tree, 'health-refresh')).disabled, false);
  assert.equal(healthStripBusy(appB.tree), false);

  // Ordering C: post-load overlapping refresh race where probe #2 rejects while probe #3 is in-flight
  const c2Ch = Promise.withResolvers<ImChannelRecord[]>();
  const c2Cg = Promise.withResolvers<ContextGraphHealthStatus>();
  const c2Eakb = Promise.withResolvers<EakbHealthStatus>();
  const c3Ch = Promise.withResolvers<ImChannelRecord[]>();
  const c3Cg = Promise.withResolvers<ContextGraphHealthStatus>();
  const c3Eakb = Promise.withResolvers<EakbHealthStatus>();
  let cChRound = 0;
  let cCgRound = 0;
  let cEakbRound = 0;

  const appC = mountPanel({
    mode: 'isolated',
    overrides: {
      fetchImChannels: () => {
        cChRound += 1;
        if (cChRound === 1) return Promise.resolve([sampleChannel({ id: 'ch-r1' })]);
        return cChRound === 2 ? c2Ch.promise : c3Ch.promise;
      },
      fetchContextGraphHealth: () => {
        cCgRound += 1;
        if (cCgRound === 1) return Promise.resolve(sampleCgHealth({ endpointHost: 'cg-r1.test', latencyMs: 16 }));
        return cCgRound === 2 ? c2Cg.promise : c3Cg.promise;
      },
      fetchEakbHealth: () => {
        cEakbRound += 1;
        if (cEakbRound === 1) return Promise.resolve(sampleEakbHealth({ endpointHost: 'eakb-r1.test', latencyMs: 22 }));
        return cEakbRound === 2 ? c2Eakb.promise : c3Eakb.promise;
      },
    },
  });
  t.after(() => appC.unmount());
  await appC.settle();
  assert.equal(cardState(appC.tree, 'im').level, 'ok');
  assert.equal(cardState(appC.tree, 'cg').level, 'ok');
  assert.equal(cardState(appC.tree, 'eakb').level, 'ok');

  // Launch probe #2, then launch probe #3 before probe #2 settles
  appC.triggerClickTestId('health-refresh');
  appC.triggerClickTestId('health-refresh', true);
  assert.equal(hostProps(requireTestId(appC.tree, 'health-refresh')).disabled, true);
  assert.equal(healthStripBusy(appC.tree), true);

  // Probe #2 rejects while probe #3 is still in-flight -> must keep busy=true and NOT flash err
  c2Ch.reject(new Error('stale probe2 im'));
  c2Cg.reject(new Error('stale probe2 cg'));
  c2Eakb.reject(new Error('stale probe2 eakb'));
  await appC.settle();

  assert.equal(hostProps(requireTestId(appC.tree, 'health-refresh')).disabled, true);
  assert.equal(healthStripBusy(appC.tree), true);
  assert.equal(cardState(appC.tree, 'im').level, 'ok');
  assert.equal(cardState(appC.tree, 'cg').level, 'ok');
  assert.equal(cardState(appC.tree, 'eakb').level, 'ok');
  assert.doesNotMatch(appC.html(), /stale probe2/);

  // Probe #3 settles cleanly and wins
  c3Ch.resolve([sampleChannel({ id: 'ch-r3-a' }), sampleChannel({ id: 'ch-r3-b' })]);
  c3Cg.resolve(sampleCgHealth({ endpointHost: 'cg-r3-win.test', latencyMs: 6 }));
  c3Eakb.resolve(sampleEakbHealth({ endpointHost: 'eakb-r3-win.test', latencyMs: 10 }));
  await appC.settle();

  assert.equal(hostProps(requireTestId(appC.tree, 'health-refresh')).disabled, false);
  assert.equal(healthStripBusy(appC.tree), false);
  assert.equal(cardState(appC.tree, 'im').level, 'ok');
  assert.ok(cardState(appC.tree, 'im').text.includes('2 channels · 0 triage items'));
  assert.equal(cardState(appC.tree, 'cg').level, 'ok');
  assert.ok(cardState(appC.tree, 'cg').text.includes('cg-r3-win.test'));
  assert.equal(cardState(appC.tree, 'eakb').level, 'ok');
  assert.ok(cardState(appC.tree, 'eakb').text.includes('eakb-r3-win.test'));
});

test('React StrictMode mount -> cleanup -> remount supersedes probe #1 cleanly [AC:stage-a-web-console-ui#AC-2]', async (t) => {
  // Subcase A: probe #1 resolves/rejects BEFORE probe #2 settles
  const a1Ch = Promise.withResolvers<ImChannelRecord[]>();
  const a1Tr = Promise.withResolvers<ImTriageItem[]>();
  const a1Cg = Promise.withResolvers<ContextGraphHealthStatus>();
  const a1Eakb = Promise.withResolvers<EakbHealthStatus>();

  const a2Ch = Promise.withResolvers<ImChannelRecord[]>();
  const a2Tr = Promise.withResolvers<ImTriageItem[]>();
  const a2Cg = Promise.withResolvers<ContextGraphHealthStatus>();
  const a2Eakb = Promise.withResolvers<EakbHealthStatus>();

  let aChCalls = 0;
  let aTrCalls = 0;
  let aCgCalls = 0;
  let aEakbCalls = 0;

  const appBefore = mountPanel({
    mode: 'isolated',
    strictMode: true,
    overrides: {
      fetchImChannels: () => (++aChCalls === 1 ? a1Ch.promise : a2Ch.promise),
      fetchImTriage: () => (++aTrCalls === 1 ? a1Tr.promise : a2Tr.promise),
      fetchContextGraphHealth: () => (++aCgCalls === 1 ? a1Cg.promise : a2Cg.promise),
      fetchEakbHealth: () => (++aEakbCalls === 1 ? a1Eakb.promise : a2Eakb.promise),
    },
  });
  t.after(() => appBefore.unmount());

  assert.equal(appBefore.bridge.calls.fetchImChannels!.length, 2);
  assert.equal(appBefore.bridge.calls.fetchImTriage!.length, 2);
  assert.equal(appBefore.bridge.calls.fetchContextGraphHealth!.length, 2);
  assert.equal(appBefore.bridge.calls.fetchEakbHealth!.length, 2);
  assert.equal(healthStripBusy(appBefore.tree), true);

  // Settle superseded probe #1 first (mix of reject & fulfill)
  a1Ch.reject(new Error('strict probe1 im error'));
  a1Tr.resolve([sampleTriage()]);
  a1Cg.resolve(sampleCgHealth({ endpointHost: 'strict-stale-cg.test', latencyMs: 500 }));
  a1Eakb.reject(new Error('strict probe1 eakb error'));
  await appBefore.settle();

  // Superseded probe #1 is ignored; panel stays busy/loading until probe #2 settles
  assert.equal(hostProps(requireTestId(appBefore.tree, 'health-refresh')).disabled, true);
  assert.equal(healthStripBusy(appBefore.tree), true);
  for (const id of ['im', 'cg', 'eakb'] as const) {
    assert.equal(cardState(appBefore.tree, id).level, 'loading');
  }
  assert.doesNotMatch(appBefore.html(), /strict-stale-cg\.test|strict probe1/);

  // Probe #2 resolves cleanly
  a2Ch.resolve([sampleChannel({ id: 'ch-strict-2' })]);
  a2Tr.resolve([]);
  a2Cg.resolve(sampleCgHealth({ endpointHost: 'strict-winner-cg.test', latencyMs: 13 }));
  a2Eakb.resolve(sampleEakbHealth({ endpointHost: 'strict-winner-eakb.test', latencyMs: 21 }));
  await appBefore.settle();

  assert.equal(hostProps(requireTestId(appBefore.tree, 'health-refresh')).disabled, false);
  assert.equal(healthStripBusy(appBefore.tree), false);
  assert.equal(cardState(appBefore.tree, 'im').level, 'ok');
  assert.ok(cardState(appBefore.tree, 'im').text.includes('1 channels · 0 triage items'));
  assert.equal(cardState(appBefore.tree, 'cg').level, 'ok');
  assert.ok(cardState(appBefore.tree, 'cg').text.includes('strict-winner-cg.test'));
  assert.equal(cardState(appBefore.tree, 'eakb').level, 'ok');
  assert.ok(cardState(appBefore.tree, 'eakb').text.includes('strict-winner-eakb.test'));

  // Subcase B: probe #2 settles FIRST, then probe #1 resolves/rejects AFTER probe #2
  const b1Ch = Promise.withResolvers<ImChannelRecord[]>();
  const b1Tr = Promise.withResolvers<ImTriageItem[]>();
  const b1Cg = Promise.withResolvers<ContextGraphHealthStatus>();
  const b1Eakb = Promise.withResolvers<EakbHealthStatus>();

  const b2Ch = Promise.withResolvers<ImChannelRecord[]>();
  const b2Tr = Promise.withResolvers<ImTriageItem[]>();
  const b2Cg = Promise.withResolvers<ContextGraphHealthStatus>();
  const b2Eakb = Promise.withResolvers<EakbHealthStatus>();

  let bChCalls = 0;
  let bTrCalls = 0;
  let bCgCalls = 0;
  let bEakbCalls = 0;

  const appAfter = mountPanel({
    mode: 'isolated',
    strictMode: true,
    overrides: {
      fetchImChannels: () => (++bChCalls === 1 ? b1Ch.promise : b2Ch.promise),
      fetchImTriage: () => (++bTrCalls === 1 ? b1Tr.promise : b2Tr.promise),
      fetchContextGraphHealth: () => (++bCgCalls === 1 ? b1Cg.promise : b2Cg.promise),
      fetchEakbHealth: () => (++bEakbCalls === 1 ? b1Eakb.promise : b2Eakb.promise),
    },
  });
  t.after(() => appAfter.unmount());

  b2Ch.resolve([sampleChannel({ id: 'ch-strict-b2' })]);
  b2Tr.resolve([]);
  b2Cg.resolve(sampleCgHealth({ endpointHost: 'strict-b2-cg.test', latencyMs: 11 }));
  b2Eakb.resolve(sampleEakbHealth({ endpointHost: 'strict-b2-eakb.test', latencyMs: 17 }));
  await appAfter.settle();

  assert.equal(healthStripBusy(appAfter.tree), false);
  assert.equal(cardState(appAfter.tree, 'cg').level, 'ok');
  assert.ok(cardState(appAfter.tree, 'cg').text.includes('strict-b2-cg.test'));

  // Late probe #1 resolves/rejects after probe #2 -> completely ignored
  b1Ch.resolve([]);
  b1Tr.reject(new Error('late strict triage error'));
  b1Cg.reject(new Error('late strict cg error'));
  b1Eakb.resolve(sampleEakbHealth({ endpointHost: 'late-strict-eakb.test', reachable: false, error: 'late err' }));
  await appAfter.settle();

  assert.equal(cardState(appAfter.tree, 'im').level, 'ok');
  assert.ok(cardState(appAfter.tree, 'im').text.includes('1 channels · 0 triage items'));
  assert.equal(cardState(appAfter.tree, 'cg').level, 'ok');
  assert.ok(cardState(appAfter.tree, 'cg').text.includes('strict-b2-cg.test'));
  assert.equal(cardState(appAfter.tree, 'eakb').level, 'ok');
  assert.ok(cardState(appAfter.tree, 'eakb').text.includes('strict-b2-eakb.test'));
  assert.doesNotMatch(appAfter.html(), /late strict|late-strict-eakb\.test/);
});

test('unmounting while health probes are in-flight skips all late state updates [AC:stage-a-web-console-ui#AC-2]', async (t) => {
  const dCh = Promise.withResolvers<ImChannelRecord[]>();
  const dTr = Promise.withResolvers<ImTriageItem[]>();
  const dCg = Promise.withResolvers<ContextGraphHealthStatus>();
  const dEakb = Promise.withResolvers<EakbHealthStatus>();

  const app = mountPanel({
    mode: 'isolated',
    overrides: {
      fetchImChannels: () => dCh.promise,
      fetchImTriage: () => dTr.promise,
      fetchContextGraphHealth: () => dCg.promise,
      fetchEakbHealth: () => dEakb.promise,
    },
  });
  t.after(() => app.unmount());

  assert.equal(app.bridge.calls.fetchImChannels!.length, 1);
  app.unmount();

  dCh.resolve([sampleChannel()]);
  dTr.reject(new Error('late triage rejection'));
  dCg.resolve(sampleCgHealth());
  dEakb.reject(new Error('late eakb rejection'));
  await flush();
  await flush();

  assert.equal(app.stateUpdatesAfterUnmount(), 0);
});

test('tabs honor omitted props, initialTab, ARIA relationships, click switching, and keyboard navigation [AC:stage-a-web-console-ui#AC-2] [AC:stage-a-web-console-ui#AC-3] [AC:stage-a-web-console-ui#AC-4]', async (t) => {
  // Invoking StageABridgePanel() directly with omitted (undefined) props defaults cleanly to 'im'
  const omittedApp = mountPanel({ mode: 'isolated', omitProps: true });
  t.after(() => omittedApp.unmount());
  await omittedApp.settle();
  assertTabAria(omittedApp.tree, 'im');
  assert.ok(requireTestId(omittedApp.tree, 'spy-im-pane'));

  const defaultApp = mountPanel({ mode: 'isolated' });
  t.after(() => defaultApp.unmount());
  await defaultApp.settle();
  assertTabAria(defaultApp.tree, 'im');
  assert.ok(requireTestId(defaultApp.tree, 'spy-im-pane'));

  // Explicit initialTab & invalid fallback
  const cgStart = mountPanel({ mode: 'isolated', props: { initialTab: 'context-graph' } });
  t.after(() => cgStart.unmount());
  await cgStart.settle();
  assertTabAria(cgStart.tree, 'context-graph');
  assert.ok(requireTestId(cgStart.tree, 'spy-cg-pane'));

  const eakbStart = mountPanel({ mode: 'isolated', props: { initialTab: 'eakb' } });
  t.after(() => eakbStart.unmount());
  await eakbStart.settle();
  assertTabAria(eakbStart.tree, 'eakb');
  assert.ok(requireTestId(eakbStart.tree, 'spy-eakb-pane'));

  const invalidStart = mountPanel({
    mode: 'isolated',
    props: { initialTab: 'bogus' as StageABridgeTab },
  });
  t.after(() => invalidStart.unmount());
  await invalidStart.settle();
  assertTabAria(invalidStart.tree, 'im');

  // Click switching & verifying changing initialTab via rerender does not reset active tab
  await defaultApp.clickTestId('stage-a-tab-context-graph');
  assertTabAria(defaultApp.tree, 'context-graph');
  await defaultApp.clickTestId('stage-a-tab-eakb');
  assertTabAria(defaultApp.tree, 'eakb');

  defaultApp.rerender({ initialTab: 'context-graph' });
  assertTabAria(defaultApp.tree, 'eakb');

  await defaultApp.clickTestId('stage-a-tab-im');
  assertTabAria(defaultApp.tree, 'im');

  // Keyboard navigation: ArrowRight (including wrap-around)
  assert.equal(defaultApp.pressKeyOnTab('im', 'ArrowRight').prevented, true);
  assertTabAria(defaultApp.tree, 'context-graph');
  assert.equal(defaultApp.pressKeyOnTab('context-graph', 'ArrowRight').prevented, true);
  assertTabAria(defaultApp.tree, 'eakb');
  assert.equal(defaultApp.pressKeyOnTab('eakb', 'ArrowRight').prevented, true);
  assertTabAria(defaultApp.tree, 'im');

  // Keyboard navigation: ArrowLeft (including wrap-around)
  assert.equal(defaultApp.pressKeyOnTab('im', 'ArrowLeft').prevented, true);
  assertTabAria(defaultApp.tree, 'eakb');
  assert.equal(defaultApp.pressKeyOnTab('eakb', 'ArrowLeft').prevented, true);
  assertTabAria(defaultApp.tree, 'context-graph');

  // Home & End (verify document focus transfer for BOTH targets)
  const focusedIds: string[] = [];
  withMockDocument(
    {
      getElementById(id: string) {
        return {
          focus() {
            focusedIds.push(id);
          },
        };
      },
    },
    () => {
      assert.equal(defaultApp.pressKeyOnTab('context-graph', 'Home').prevented, true);
      assertTabAria(defaultApp.tree, 'im');
      assert.equal(defaultApp.pressKeyOnTab('im', 'End').prevented, true);
      assertTabAria(defaultApp.tree, 'eakb');
    },
  );
  assert.equal(focusedIds.length, 2);
  assert.equal(focusedIds[0], hostProps(requireTestId(defaultApp.tree, 'stage-a-tab-im')).id);
  assert.equal(focusedIds[1], hostProps(requireTestId(defaultApp.tree, 'stage-a-tab-eakb')).id);

  // focusTabElement null guard when document.getElementById returns null
  withMockDocument({ getElementById: () => null }, () => {
    assert.equal(defaultApp.pressKeyOnTab('eakb', 'Home').prevented, true);
    assertTabAria(defaultApp.tree, 'im');
    assert.equal(defaultApp.pressKeyOnTab('im', 'End').prevented, true);
    assertTabAria(defaultApp.tree, 'eakb');
  });

  // Modifier keys (Alt, Meta, Ctrl, Shift) must be ignored without switching or preventDefault
  const modifierCases: ReadonlyArray<
    readonly [string, Partial<Record<'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey', boolean>>]
  > = [
    ['ArrowLeft', { altKey: true }],
    ['ArrowRight', { metaKey: true }],
    ['Home', { ctrlKey: true }],
    ['End', { shiftKey: true }],
  ];
  for (const [key, modifiers] of modifierCases) {
    assert.equal(defaultApp.pressKeyOnTab('eakb', key, modifiers).prevented, false);
    assertTabAria(defaultApp.tree, 'eakb');
  }

  // Ignored keys do not switch tabs or call preventDefault
  for (const key of ['Enter', 'Tab', 'Escape', 'ArrowDown', 'x']) {
    assert.equal(defaultApp.pressKeyOnTab('eakb', key).prevented, false);
    assertTabAria(defaultApp.tree, 'eakb');
  }
});

test('channel selection badge, Context Graph prop propagation, and onDistilled stay-on-tab refreshKey flow [AC:stage-a-web-console-ui#AC-2] [AC:stage-a-web-console-ui#AC-3] [AC:stage-a-web-console-ui#AC-4]', async (t) => {
  const app = mountPanel({ mode: 'isolated' });
  t.after(() => app.unmount());
  await app.settle();

  // Initially no selected channel badge
  assert.equal(findByTestId(app.tree, 'stage-a-selected-channel').length, 0);
  assert.equal(app.spies.imProps.at(-1)!.selectedChannelId, null);

  // Switch to EAKB initially -> exact refreshKey is 0
  await app.clickTestId('stage-a-tab-eakb');
  assert.equal(app.spies.eakbProps.at(-1)!.refreshKey, 0);

  // Switch to Context Graph before selecting a channel -> channel is null
  await app.clickTestId('stage-a-tab-context-graph');
  assert.equal(app.spies.cgProps.at(-1)!.channel ?? null, null);

  // Back to IM and select a channel WITH contextGraphId
  await app.clickTestId('stage-a-tab-im');
  const chWithGraph = sampleChannel({ id: 'ch-ops', title: 'Ops architecture', contextGraphId: 'cg_ops_1' });
  app.spies.imProps.at(-1)!.onSelectChannel?.(chWithGraph);
  app.render();

  assert.equal(app.spies.imProps.at(-1)!.selectedChannelId, 'ch-ops');
  const badgeWithGraph = requireTestId(app.tree, 'stage-a-selected-channel');
  const expectedGraphLabel = app.t('stageABridge.im.graphIdLabel', { id: 'cg_ops_1' });
  assert.ok(textOf(badgeWithGraph).includes('Ops architecture'));
  assert.ok(textOf(badgeWithGraph).includes(expectedGraphLabel));
  const spansWithGraph = selectedBadgeSpans(app.tree);
  assert.equal(spansWithGraph.length, 2);
  assert.equal(hostProps(spansWithGraph[0]!).title, 'Ops architecture');
  assert.equal(hostProps(spansWithGraph[1]!).title, expectedGraphLabel);

  // Switch to Context Graph -> receives full selected channel, badge stays visible
  await app.clickTestId('stage-a-tab-context-graph');
  assert.deepEqual(app.spies.cgProps.at(-1)!.channel, chWithGraph);
  assert.ok(textOf(requireTestId(app.tree, 'stage-a-selected-channel')).includes('Ops architecture'));

  // Trigger onDistilled -> stays on Context Graph tab and bumps EAKB refreshKey to exact 1
  const distilled: EakbDistillResult = {
    applied: true,
    proposal: sampleProposal({ proposal_id: 'pr-99', status: 'pending' }),
    deduped: false,
  };
  app.spies.cgProps.at(-1)!.onDistilled?.(distilled);
  app.render();
  assertTabAria(app.tree, 'context-graph');

  await app.clickTestId('stage-a-tab-eakb');
  assert.equal(app.spies.eakbProps.at(-1)!.refreshKey, 1);

  // Distill a second time and verify refreshKey advances to exact 2 while keeping Context Graph active
  await app.clickTestId('stage-a-tab-context-graph');
  app.spies.cgProps.at(-1)!.onDistilled?.({ ...distilled, deduped: true });
  app.render();
  assertTabAria(app.tree, 'context-graph');

  await app.clickTestId('stage-a-tab-eakb');
  assert.equal(app.spies.eakbProps.at(-1)!.refreshKey, 2);

  // Return to IM -> selection is preserved; test whitespace-padded, absent, and blank contextGraphId
  await app.clickTestId('stage-a-tab-im');
  assert.equal(app.spies.imProps.at(-1)!.selectedChannelId, 'ch-ops');

  const chPaddedGraph = sampleChannel({
    id: 'ch-padded',
    title: 'Padded graph channel',
    contextGraphId: '  cg_trimmed  ',
  });
  app.spies.imProps.at(-1)!.onSelectChannel?.(chPaddedGraph);
  app.render();
  const paddedSpans = selectedBadgeSpans(app.tree);
  const expectedTrimmedLabel = app.t('stageABridge.im.graphIdLabel', { id: 'cg_trimmed' });
  assert.equal(paddedSpans.length, 2);
  assert.equal(hostProps(paddedSpans[0]!).title, 'Padded graph channel');
  assert.equal(textOf(paddedSpans[1]!), expectedTrimmedLabel);
  assert.equal(hostProps(paddedSpans[1]!).title, expectedTrimmedLabel);

  const chNoGraph = sampleChannel({ id: 'ch-plain', title: 'Plain group', kind: 'group', contextGraphId: undefined });
  app.spies.imProps.at(-1)!.onSelectChannel?.(chNoGraph);
  app.render();

  const badgeNoGraph = requireTestId(app.tree, 'stage-a-selected-channel');
  assert.ok(textOf(badgeNoGraph).includes('Plain group'));
  assert.equal(selectedBadgeSpans(app.tree).length, 1);
  assert.equal(hostProps(selectedBadgeSpans(app.tree)[0]!).title, 'Plain group');
  assert.doesNotMatch(textOf(badgeNoGraph), /Graph:|undefined|null/);

  const chBlankGraph = sampleChannel({ id: 'ch-blank', title: 'Blank graph', kind: 'group', contextGraphId: '   ' });
  app.spies.imProps.at(-1)!.onSelectChannel?.(chBlankGraph);
  app.render();
  assert.equal(selectedBadgeSpans(app.tree).length, 1);
  assert.doesNotMatch(textOf(requireTestId(app.tree, 'stage-a-selected-channel')), /Graph:/);
});

test('selecting a new channel immediately updates health strip count and refresh reconciles remote updates [AC:stage-a-web-console-ui#AC-2] [AC:stage-a-web-console-ui#AC-3]', async (t) => {
  let remoteChannels: ImChannelRecord[] = [];
  const app = mountPanel({
    mode: 'isolated',
    overrides: {
      fetchImChannels: () => Promise.resolve(remoteChannels.map((item) => ({ ...item }))),
    },
  });
  t.after(() => app.unmount());
  await app.settle();

  assert.equal(cardState(app.tree, 'im').level, 'ok');
  assert.ok(cardState(app.tree, 'im').text.includes('0 channels · 0 triage items'));
  assert.equal(app.bridge.calls.fetchImChannels!.length, 1);

  // Creating/selecting a new channel immediately bumps health strip count (0 -> 1) without extra fetch
  const created = sampleChannel({
    id: 'ch-created',
    title: 'Initial incident room',
    contextGraphId: 'cg_incident_v1',
    updatedAt: '2026-12-24T06:00:00.000Z',
  });
  app.spies.imProps.at(-1)!.onSelectChannel?.(created);
  app.render();

  assert.equal(app.bridge.calls.fetchImChannels!.length, 1);
  assert.ok(cardState(app.tree, 'im').text.includes('1 channels · 0 triage items'));
  assert.equal(hostProps(selectedBadgeSpans(app.tree)[0]!).title, 'Initial incident room');
  assert.equal(
    hostProps(selectedBadgeSpans(app.tree)[1]!).title,
    app.t('stageABridge.im.graphIdLabel', { id: 'cg_incident_v1' }),
  );

  // Upserting the same channel ID updates in-place without inflating count
  const localEdited = { ...created, title: 'Incident room (local edit)' };
  app.spies.imProps.at(-1)!.onSelectChannel?.(localEdited);
  app.render();
  assert.ok(cardState(app.tree, 'im').text.includes('1 channels · 0 triage items'));

  // Refresh health with a remotely updated snapshot -> reconciles header badge & ContextGraphV03Pane
  const remoteUpdated = sampleChannel({
    id: 'ch-created',
    title: 'Incident room (remote rename)',
    contextGraphId: 'cg_incident_v2',
    updatedAt: '2026-12-24T07:00:00.000Z',
  });
  remoteChannels = [remoteUpdated];
  await app.clickTestId('health-refresh');

  const updatedSpans = selectedBadgeSpans(app.tree);
  assert.equal(updatedSpans.length, 2);
  assert.equal(textOf(updatedSpans[0]!), 'Incident room (remote rename)');
  assert.equal(hostProps(updatedSpans[0]!).title, 'Incident room (remote rename)');
  const expectedRemoteGraph = app.t('stageABridge.im.graphIdLabel', { id: 'cg_incident_v2' });
  assert.equal(textOf(updatedSpans[1]!), expectedRemoteGraph);
  assert.equal(hostProps(updatedSpans[1]!).title, expectedRemoteGraph);

  await app.clickTestId('stage-a-tab-context-graph');
  assert.deepEqual(app.spies.cgProps.at(-1)!.channel, remoteUpdated);

  // Refresh with a stale older snapshot -> preserves newer selectedChannel
  remoteChannels = [
    sampleChannel({
      id: 'ch-created',
      title: 'Stale older title',
      contextGraphId: 'cg_stale_old',
      updatedAt: '2026-12-24T05:00:00.000Z',
    }),
  ];
  await app.clickTestId('health-refresh');
  assert.deepEqual(app.spies.cgProps.at(-1)!.channel, remoteUpdated);
  assert.equal(textOf(selectedBadgeSpans(app.tree)[0]!), 'Incident room (remote rename)');

  // Refresh when channel is missing from fresh list -> preserves selectedChannel
  remoteChannels = [];
  await app.clickTestId('health-refresh');
  assert.deepEqual(app.spies.cgProps.at(-1)!.channel, remoteUpdated);

  // When IM health probe failed, selecting a channel must not mask IM err state
  const failedImApp = mountPanel({
    mode: 'isolated',
    overrides: {
      fetchImChannels: () => Promise.reject(new Error('im offline')),
    },
  });
  t.after(() => failedImApp.unmount());
  await failedImApp.settle();
  assert.equal(cardState(failedImApp.tree, 'im').level, 'err');
  failedImApp.spies.imProps.at(-1)!.onSelectChannel?.(created);
  failedImApp.render();
  assert.equal(cardState(failedImApp.tree, 'im').level, 'err');
});

// ---- 3. Full 3-pane integration tests (all 5 real .tsx components composed) ----

test('full 3-pane integration executes IM -> Context Graph -> Distill -> EAKB closed loop [AC:stage-a-web-console-ui#AC-2] [AC:stage-a-web-console-ui#AC-3] [AC:stage-a-web-console-ui#AC-4]', async (t) => {
  const ch = sampleChannel();
  const app = mountPanel({
    mode: 'integration',
    messages: en,
    seed: {
      channels: [ch],
      triage: [sampleTriage()],
      events: [sampleEvent()],
      cgHealth: sampleCgHealth(),
      eakbHealth: sampleEakbHealth(),
      nodesByGraph: { cg_release_v2: [sampleNode()] },
      bundleByGraph: { cg_release_v2: sampleBundle('cg_release_v2') },
      proposals: [sampleProposal()],
    },
  });
  t.after(() => app.unmount());

  // Loading -> resolved health strip using real buildThreeSystemHealthSummary
  assert.equal(cardState(app.tree, 'im').level, 'loading');
  assert.equal(healthStripBusy(app.tree), true);
  await app.settle();

  assert.equal(healthStripBusy(app.tree), false);
  assert.equal(cardState(app.tree, 'im').level, 'warn');
  assert.ok(cardState(app.tree, 'im').text.includes('1 channels · 1 triage items'));
  assert.equal(cardState(app.tree, 'cg').level, 'ok');
  assert.equal(cardState(app.tree, 'eakb').level, 'ok');
  assert.equal(findByTestId(app.tree, 'stage-a-selected-channel').length, 0);
  assert.equal(app.activePolls.size, 1, 'initial IM mount must register ImChannelPane poll timer');

  // Select channel inside real ImChannelPane
  const channelBtn = findAll(
    app.tree,
    (el, p) => el.type === 'button' && p['aria-pressed'] !== undefined && textOf(el).includes('Release v2 rollout'),
  )[0];
  assert.ok(channelBtn, 'expected real ImChannelPane to render channel button');
  const channelClick = hostProps(channelBtn).onClick;
  assert.equal(typeof channelClick, 'function', 'channel button must define onClick');
  await Promise.resolve(channelClick({ preventDefault() {}, stopPropagation() {} }));
  app.render();
  await app.settle();

  assert.equal(
    app.activePolls.size,
    2,
    'selecting a channel must mount ImChannelDetail poll timer alongside ImChannelPane',
  );
  const badge = requireTestId(app.tree, 'stage-a-selected-channel');
  assert.ok(textOf(badge).includes('Release v2 rollout'));
  assert.ok(textOf(badge).includes('Graph: cg_release_v2'));
  const badgeSpans = selectedBadgeSpans(app.tree);
  assert.equal(hostProps(badgeSpans[0]!).title, 'Release v2 rollout');
  assert.equal(hostProps(badgeSpans[1]!).title, 'Graph: cg_release_v2');
  assert.ok(app.html().includes('Agreed on 15m canary bake before full rollout.'));
  assert.ok(app.bridge.calls.fetchImEventsPage!.length >= 1, 'ImChannelDetail must call fetchImEventsPage');
  assert.deepEqual(app.bridge.calls.fetchImEventsPage![0], ['ch-release', 0]);
  assert.equal(app.bridge.calls.fetchImEvents!.length, 0, 'ImChannelDetail must not fall back to fetchImEvents');

  // Switch to Context Graph tab -> IM poll timers cleaned up, real ContextGraphV03Pane loads nodes
  await app.clickTestId('stage-a-tab-context-graph');
  assert.equal(app.activePolls.size, 0, 'leaving IM tab must clean up active IM poll timers');
  assertTabAria(app.tree, 'context-graph');
  const cgPane = requireAttr(app.tree, 'data-cg-graph-id', 'cg_release_v2');
  assert.equal(hostProps(cgPane)['data-cg-pane'], 'true');
  assert.deepEqual(app.bridge.calls.fetchContextGraphNodes, [['cg_release_v2']]);
  assert.ok(requireAttr(app.tree, 'data-cg-node-id', 'node-rollout-1'));
  assert.ok(app.html().includes('Always run 15m canary bake before full traffic shift.'));

  // Export bundle & distill -> stays on Context Graph tab with visible confirmation
  await app.clickAttr('data-cg-btn', 'export-bundle');
  assert.ok(requireAttr(app.tree, 'data-cg-bundle-preview', 'true'));
  assert.ok(app.html().includes('Rollout Knowledge Bundle'));

  await app.submitAttr('data-cg-form', 'distill');
  assertTabAria(app.tree, 'context-graph');
  const distillNotice = requireAttr(app.tree, 'data-cg-msg', 'distill');
  assert.ok(textOf(distillNotice).includes('pr-distill-2'));
  assert.equal(app.bridge.calls.distillBundleToEakbApi!.length, 1);

  // Switch to EAKB tab -> real EakbProposalsPane renders both existing & newly distilled proposals
  await app.clickTestId('stage-a-tab-eakb');
  assertTabAria(app.tree, 'eakb');
  assert.equal(app.bridge.calls.fetchEakbProposals!.length, 1);
  assert.equal(app.bridge.calls.fetchEakbSettings!.length, 1);
  assert.ok(app.html().includes('Baseline rollout checklist'));
  assert.ok(app.html().includes('Distilled rollout policy'));
  assert.ok(app.html().includes('pr-distill-2'));

  // Clicking global health refresh while on EAKB re-probes health AND triggers EAKB re-fetch
  await app.clickTestId('health-refresh');
  assert.equal(app.bridge.calls.fetchEakbProposals!.length, 2);
  assert.equal(app.bridge.calls.fetchEakbSettings!.length, 2);
  assert.equal(app.bridge.calls.fetchEakbHealth!.length, 2);

  // Switch back to IM -> channel selection remains active and both IM poll timers resume
  await app.clickTestId('stage-a-tab-im');
  assertTabAria(app.tree, 'im');
  const selectedBtn = findAll(
    app.tree,
    (el, p) => el.type === 'button' && p['aria-pressed'] !== undefined && textOf(el).includes('Release v2 rollout'),
  )[0];
  assert.ok(selectedBtn, 'expected selected channel button after returning to IM tab');
  assert.equal(String(hostProps(selectedBtn)['aria-pressed']), 'true');
  assert.equal(app.activePolls.size, 2);

  // Clicking health-refresh while on IM triggers BOTH health probe and ImChannelPane refreshSignal (+2 each)
  const channelsBefore = app.bridge.calls.fetchImChannels!.length;
  const triageBefore = app.bridge.calls.fetchImTriage!.length;
  await app.clickTestId('health-refresh');
  assert.equal(app.bridge.calls.fetchImChannels!.length, channelsBefore + 2);
  assert.equal(app.bridge.calls.fetchImTriage!.length, triageBefore + 2);

  app.unmount();
  assert.equal(app.activePolls.size, 0);
  assert.equal(app.stateUpdatesAfterUnmount(), 0);
});

test('full 3-pane integration shows Context Graph empty-channel state when no channel is selected [AC:stage-a-web-console-ui#AC-3]', async (t) => {
  const app = mountPanel({
    mode: 'integration',
    props: { initialTab: 'context-graph' },
    seed: { channels: [sampleChannel()] },
  });
  t.after(() => app.unmount());
  await app.settle();

  assertTabAria(app.tree, 'context-graph');
  assert.ok(requireAttr(app.tree, 'data-cg-empty', 'true'));
  assert.ok(app.text().includes(app.t('stageABridge.cg.noChannel')));
  assert.equal(app.bridge.calls.fetchContextGraphNodes!.length, 0);
});

test('renders zh and en with zero leaked i18n keys, zero hardcoded CJK, and strict CSS classes [AC:stage-a-web-console-ui#AC-5]', async (t) => {
  // Confirm strict CSS proxy actually rejects unknown class names
  assert.throws(() => STRICT_CSS_PROXY.definitelyMissingClassName, /Unknown CSS class/);

  // Static audit of StageABridgePanel.tsx source for hardcoded CJK and CSS module classes
  const panelSource = readFileSync(PANEL_PATH, 'utf8');
  assert.doesNotMatch(panelSource, CJK_RE, 'StageABridgePanel.tsx must not contain hardcoded CJK text');
  const referencedClasses = Array.from(panelSource.matchAll(/styles\.([A-Za-z_][A-Za-z0-9_]*)/g), (m) => m[1]!);
  assert.ok(referencedClasses.length > 0, 'StageABridgePanel.tsx should use stage-a-bridge.module.css classes');
  assert.deepEqual(
    referencedClasses.filter((name) => !CSS_CLASSES.has(name)),
    [],
    'All styles.* references in StageABridgePanel.tsx must exist in stage-a-bridge.module.css',
  );

  // Render full 3-pane integration across all 3 tabs in both en and zh
  for (const [locale, messages] of [
    ['en', en],
    ['zh', zh],
  ] as const) {
    const app = mountPanel({
      mode: 'integration',
      messages,
      props: { onOpenSettings: () => {} },
      seed: {
        channels: [sampleChannel()],
        events: [sampleEvent()],
        nodesByGraph: { cg_release_v2: [sampleNode()] },
        proposals: [sampleProposal()],
      },
    });
    t.after(() => app.unmount());
    await app.settle();

    // Select channel so selected-channel badge and populated Context Graph pane also render
    const channelBtn = findAll(
      app.tree,
      (el, p) => el.type === 'button' && p['aria-pressed'] !== undefined && textOf(el).includes('Release v2 rollout'),
    )[0];
    assert.ok(channelBtn, `${locale}: expected ImChannelPane to render channel button`);
    const channelClick = hostProps(channelBtn).onClick;
    assert.equal(typeof channelClick, 'function', `${locale}: channel button must define onClick`);
    await Promise.resolve(channelClick({ preventDefault() {}, stopPropagation() {} }));
    app.render();
    await app.settle();

    const expectedImReady = translate(messages, 'stageABridge.health.imReady', {
      channels: 1,
      triage: 0,
    });
    const expectedCgOnline = translate(messages, 'stageABridge.health.online', {
      host: 'cg.internal.test',
      latency: 19,
    });
    const expectedEakbOnline = translate(messages, 'stageABridge.health.online', {
      host: 'eakb.internal.test',
      latency: 34,
    });

    for (const tab of ['im', 'context-graph', 'eakb'] as const) {
      await app.clickTestId(`stage-a-tab-${tab}`);
      assertTabAria(app.tree, tab);
      const html = app.html();
      const text = app.text();
      assert.doesNotMatch(html, /stageABridge\./, `${locale}/${tab} leaked raw i18n key`);
      assert.doesNotMatch(html, /\bundefined\b|\bnull\b/, `${locale}/${tab} leaked undefined/null`);
      assert.doesNotMatch(
        html,
        UNINTERPOLATED_PLACEHOLDER_RE,
        `${locale}/${tab} leaked uninterpolated i18n placeholder`,
      );
      assert.ok(text.includes(messages.stageABridge.title), `${locale}/${tab} missing workbench title`);
      assert.ok(text.includes(messages.stageABridge.desc), `${locale}/${tab} missing workbench desc`);
      assert.ok(text.includes(messages.stageABridge.tabs.im), `${locale}/${tab} missing IM tab label`);
      assert.ok(text.includes(messages.stageABridge.tabs.contextGraph), `${locale}/${tab} missing CG tab label`);
      assert.ok(text.includes(messages.stageABridge.tabs.eakb), `${locale}/${tab} missing EAKB tab label`);
      assert.ok(text.includes(messages.stageABridge.health.im), `${locale}/${tab} missing IM health title`);
      assert.ok(
        text.includes(messages.stageABridge.health.contextGraph),
        `${locale}/${tab} missing Context Graph health title`,
      );
      assert.ok(text.includes(messages.stageABridge.health.eakb), `${locale}/${tab} missing EAKB health title`);
      assert.ok(text.includes(messages.stageABridge.health.refresh), `${locale}/${tab} missing health refresh label`);
      assert.ok(
        text.includes(messages.stageABridge.health.openSettings),
        `${locale}/${tab} missing open settings label`,
      );
      assert.ok(text.includes(expectedImReady), `${locale}/${tab} missing localized IM health detail`);
      assert.ok(text.includes(expectedCgOnline), `${locale}/${tab} missing localized CG health detail`);
      assert.ok(text.includes(expectedEakbOnline), `${locale}/${tab} missing localized EAKB health detail`);
      if (locale === 'en') {
        assert.doesNotMatch(html, CJK_RE, `en/${tab} must not contain CJK characters`);
      } else {
        assert.match(html, CJK_RE, `zh/${tab} should contain localized Chinese text`);
      }
    }
    app.unmount();
  }
});

test('bridge mock and integration panes exercise real conflict edges, paged events, EAKB settings, and thread/participant channel creation [AC:stage-a-web-console-ui#AC-2] [AC:stage-a-web-console-ui#AC-3] [AC:stage-a-web-console-ui#AC-4]', async (t) => {
  // 1. Real conflict helpers exported alongside fetchImEventsPage, fetchEakbSettings, createImChannel, and daemon CG contracts
  const mock = createBridgeMock({
    events: [
      sampleEvent({ id: 'ev-1', seq: 1, body: 'First' }),
      sampleEvent({ id: 'ev-2', seq: 2, body: 'Second' }),
    ],
    nodesByGraph: {
      cg_target: [
        sampleNode({ id: 'n-active-1', status: 'active' }),
        sampleNode({ id: 'n-superseded', status: 'superseded' }),
      ],
    },
    conflictsByGraph: {
      cg_target: [
        sampleConflictEdge({ id: 'e-live', sourceId: 'n-active-1', targetId: 'n-active-2' }),
        sampleConflictEdge({ id: 'e-stale', sourceId: 'n-active-1', targetId: 'n-superseded' }),
      ],
    },
    mergeByGraph: {
      cg_fork: {
        addedNodes: [sampleNode({ id: 'n-active-2', status: 'active' })],
        conflicts: [sampleConflictEdge({ id: 'e-merge', sourceId: 'n-active-1', targetId: 'n-active-2' })],
      },
    },
  });

  assert.equal(mock.api.filterActiveConflictEdges, filterActiveConflictEdges);
  assert.equal(mock.api.normalizeConflictEdges, normalizeConflictEdges);
  assert.equal(mock.api.listConflictedNodes, listConflictedNodes);

  assert.deepEqual(await mock.api.fetchEakbSettings(), {
    enabled: true,
    defaultCorpusId: '',
    timeoutMs: 3000,
    defaultAuthorityTier: 'l1_verified_agent',
  });

  const page1 = await mock.api.fetchImEventsPage('ch-release', 0);
  assert.deepEqual(
    { ids: page1.events.map((e) => e.id), nextSeq: page1.nextSeq, hasMore: page1.hasMore },
    { ids: ['ev-1', 'ev-2'], nextSeq: 2, hasMore: false },
  );
  const page2 = await mock.api.fetchImEventsPage('ch-release', 1);
  assert.deepEqual(
    { ids: page2.events.map((e) => e.id), nextSeq: page2.nextSeq, hasMore: page2.hasMore },
    { ids: ['ev-2'], nextSeq: 2, hasMore: false },
  );
  const flatEvents = await mock.api.fetchImEvents('ch-release', 1);
  assert.deepEqual(flatEvents.map((e) => e.id), ['ev-2']);

  const threadChannel = await mock.api.createImChannel({
    kind: 'thread',
    title: 'Canary follow-up',
    parentChannelId: 'ch-release',
    participantIds: ['alice', { id: 'bot-ops', kind: 'bot' }],
  });
  assert.equal(threadChannel.parentChannelId, 'ch-release');
  assert.deepEqual(threadChannel.metadata?.participantIds, ['alice', { id: 'bot-ops', kind: 'bot' }]);
  assert.deepEqual(mock.participantsByChannel.get(threadChannel.id), [
    'alice',
    { id: 'bot-ops', kind: 'bot' },
  ]);

  const nodesRes = await mock.api.fetchContextGraphNodes('cg_target');
  assert.deepEqual(nodesRes.nodes.map((n) => n.status), ['active', 'superseded']);
  assert.deepEqual(nodesRes.conflicts?.map((c) => c.id), ['e-live']);

  const mergeRes = await mock.api.mergeContextGraphApi('cg_target', 'cg_fork');
  assert.deepEqual(mergeRes.addedNodes?.map((n) => n.status), ['active']);
  assert.deepEqual(mergeRes.conflicts?.map((c) => c.id), ['e-merge']);

  const invalidMock = createBridgeMock({
    nodesByGraph: {
      cg_bad: [sampleNode({ id: 'n-bad', status: 'conflicted' })],
    },
  });
  await assert.rejects(() => invalidMock.api.fetchContextGraphNodes('cg_bad'), /active\|superseded\|retracted/);

  // 2. Real ContextGraphV03Pane + EakbProposalsPane integration with conflicts edges & configurable EAKB settings
  const app = mountPanel({
    mode: 'integration',
    seed: {
      channels: [sampleChannel()],
      events: [sampleEvent()],
      eakbSettings: { defaultAuthorityTier: 'l2_agent_draft', defaultCorpusId: 'ops-kb' },
      nodesByGraph: {
        cg_release_v2: [
          sampleNode({ id: 'node-a', status: 'active', content: 'Require 15m canary bake.' }),
          sampleNode({ id: 'node-b', status: 'active', content: 'Skip canary bake on hotfix.' }),
          sampleNode({ id: 'node-old', status: 'superseded', content: 'Superseded baseline.' }),
        ],
      },
      conflictsByGraph: {
        cg_release_v2: [
          sampleConflictEdge({ id: 'edge-ab', sourceId: 'node-a', targetId: 'node-b' }),
          sampleConflictEdge({ id: 'edge-old', sourceId: 'node-a', targetId: 'node-old' }),
        ],
      },
    },
  });
  t.after(() => app.unmount());
  await app.settle();

  const channelBtn = findAll(
    app.tree,
    (el, p) => el.type === 'button' && p['aria-pressed'] !== undefined && textOf(el).includes('Release v2 rollout'),
  )[0];
  assert.ok(channelBtn);
  await Promise.resolve(hostProps(channelBtn).onClick?.({ preventDefault() {}, stopPropagation() {} }));
  app.render();
  await app.settle();

  await app.clickTestId('stage-a-tab-context-graph');
  assert.ok(requireAttr(app.tree, 'data-cg-conflicted-count', '1'));
  assert.equal(hostProps(requireAttr(app.tree, 'data-cg-node-id', 'node-a'))['data-cg-node-status'], 'active');
  assert.equal(hostProps(requireAttr(app.tree, 'data-cg-node-id', 'node-b'))['data-cg-node-status'], 'active');
  assert.equal(hostProps(requireAttr(app.tree, 'data-cg-node-id', 'node-old'))['data-cg-node-status'], 'superseded');
  assert.equal(
    findAll(app.tree, (_el, p) => p['data-cg-node-conflicted'] === 'true').length,
    2,
    'only active nodes connected by active conflict edges should show conflicted badges',
  );
  assert.doesNotMatch(app.html(), /data-cg-node-status="conflicted"/);

  await app.clickTestId('stage-a-tab-eakb');
  assert.equal(app.bridge.calls.fetchEakbSettings!.length, 1);
  const tierSelect = findAll(app.tree, (el, p) => el.type === 'select' && p.name === 'authority_tier')[0];
  assert.ok(tierSelect, 'expected EakbProposalsPane authority_tier select');
  assert.equal(hostProps(tierSelect).value, 'l2_agent_draft');
});

// ---- 4. P0 real-time IM SSE, @Bot picker & receipt-to-PR jump tests ----

type MountedPanel = ReturnType<typeof mountPanel>;

async function selectChannelByTitle(app: MountedPanel, title: string): Promise<void> {
  const channelBtn = findAll(
    app.tree,
    (el, p) => el.type === 'button' && p['aria-pressed'] !== undefined && textOf(el).includes(title),
  )[0];
  assert.ok(channelBtn, `expected ImChannelPane to render channel button for "${title}"`);
  const onClick = hostProps(channelBtn).onClick;
  assert.equal(typeof onClick, 'function', 'channel button must define onClick');
  await Promise.resolve(onClick({ preventDefault() {}, stopPropagation() {} }));
  app.render();
  await app.settle();
}

function changeInputValue(el: React.ReactElement, value: string): void {
  const handler = hostProps(el).onChange;
  assert.equal(typeof handler, 'function', 'expected input/select/textarea to define onChange');
  handler({ target: { value }, currentTarget: { value } });
}

async function submitFormWithAriaLabel(app: MountedPanel, ariaLabel: string): Promise<void> {
  const forms = findAll(
    app.tree,
    (el) =>
      el.type === 'form' &&
      findAll(el, (_child, p) => String(p['aria-label'] ?? '') === ariaLabel).length > 0,
  );
  assert.equal(forms.length, 1, `expected exactly 1 form containing aria-label="${ariaLabel}"`);
  const onSubmit = hostProps(forms[0]!).onSubmit;
  assert.equal(typeof onSubmit, 'function', 'expected form to define onSubmit');
  let prevented = false;
  await Promise.resolve(
    onSubmit({
      preventDefault() {
        prevented = true;
      },
      stopPropagation() {},
    }),
  );
  assert.equal(prevented, true, `submit on form(${ariaLabel}) must call preventDefault()`);
  app.render();
  await app.settle(6);
}

function assertSourceI18nAndCssClean(filePath: string, label: string): void {
  const source = readFileSync(filePath, 'utf8');
  assert.doesNotMatch(source, CJK_RE, `${label} must not contain hardcoded CJK text`);
  const referencedClasses = Array.from(
    source.matchAll(/styles\.([A-Za-z_][A-Za-z0-9_]*)/g),
    (match) => match[1]!,
  );
  assert.ok(referencedClasses.length > 0, `${label} should use stage-a-bridge.module.css classes`);
  assert.deepEqual(
    referencedClasses.filter((name) => !CSS_CLASSES.has(name)),
    [],
    `All styles.* references in ${label} must exist in stage-a-bridge.module.css`,
  );
}

function assertLocaleOutputClean(html: string, locale: 'en' | 'zh', label: string): void {
  assert.doesNotMatch(html, /stageABridge\./, `${label} leaked raw i18n key`);
  assert.doesNotMatch(html, /\bundefined\b|\bnull\b/, `${label} leaked undefined/null`);
  assert.doesNotMatch(
    html,
    UNINTERPOLATED_PLACEHOLDER_RE,
    `${label} leaked uninterpolated i18n placeholder`,
  );
  if (locale === 'en') {
    assert.doesNotMatch(html, CJK_RE, `${label} must not contain CJK characters`);
  } else {
    assert.match(html, CJK_RE, `${label} should contain localized Chinese text`);
  }
}

function requireImDetailSection(tree: React.ReactNode): React.ReactElement {
  const imPane = requireTestId(tree, 'stage-a-panel-im');
  const detailSections = findAll(
    imPane,
    (el) => el.type === 'section' && findByTestId(el, 'im-stream-status').length === 1,
  );
  assert.equal(detailSections.length, 1, 'expected exactly 1 ImChannelDetail section');
  return detailSections[0]!;
}

function assertLiveChannelUpdated(
  app: MountedPanel,
  expectedTitle: string,
  expectedGraphId: string,
): void {
  const headerBadgeText = textOf(requireTestId(app.tree, 'stage-a-selected-channel'));
  assert.ok(
    headerBadgeText.includes(expectedTitle),
    `expected panel header badge to reflect updated channel "${expectedTitle}", got "${headerBadgeText}"`,
  );
  assert.ok(headerBadgeText.includes(expectedGraphId));

  const imPane = requireTestId(app.tree, 'stage-a-panel-im');
  const selectedRowBtns = findAll(
    imPane,
    (el, p) =>
      el.type === 'button' &&
      p['aria-pressed'] === true &&
      textOf(el).includes(expectedTitle),
  );
  assert.equal(selectedRowBtns.length, 1, 'IM channel list must reflect renamed channel live');
  assert.ok(
    textOf(selectedRowBtns[0]!).includes(app.t('stageABridge.im.statuses.resolved')),
    'IM channel list must reflect resolved status live',
  );

  const detailPane = requireImDetailSection(app.tree);
  assert.equal(
    findAll(detailPane, (el) => el.type === 'h3' && textOf(el) === expectedTitle).length,
    1,
    'IM detail pane heading must reflect updated channel title live',
  );
  assert.ok(
    textOf(detailPane).includes(app.t('stageABridge.im.statuses.resolved')),
    'IM detail pane must reflect resolved status live',
  );
  assert.equal(
    findAll(
      detailPane,
      (el) => el.type === 'button' && textOf(el) === app.t('stageABridge.im.reopenTopic'),
    ).length,
    1,
    'IM detail pane topic toggle must switch to reopen when channel is marked resolved live',
  );
  assert.equal(
    findAll(
      detailPane,
      (el) => el.type === 'button' && textOf(el) === app.t('stageABridge.im.resolveTopic'),
    ).length,
    0,
    'IM detail pane resolve button must clear once channel is marked resolved live',
  );
}

function assertLiveMemoryRendered(app: MountedPanel, key: string, value: string): void {
  const detailPane = requireImDetailSection(app.tree);
  const memoryRows = findAll(
    detailPane,
    (el) =>
      el.type === 'li' &&
      findAll(el, (child) => child.type === 'code' && textOf(child) === key).length === 1,
  );
  assert.equal(
    memoryRows.length,
    1,
    `expected shared memory key "${key}" to render once live in IM detail pane`,
  );
  assert.ok(
    textOf(memoryRows[0]!).includes(value),
    `expected shared memory "${key}" to display value "${value}", got "${textOf(memoryRows[0]!)}"`,
  );
}

test('isolated panel wires onKnowledgePrSubmitted (stay on IM) and onOpenKnowledgePr (jump to EAKB) with refreshKey bumps [AC:stage-a-p0-flywheel#AC-5]', async (t) => {
  const app = mountPanel({ mode: 'isolated' });
  t.after(() => app.unmount());
  await app.settle();

  assertTabAria(app.tree, 'im');
  const initialImProps = app.spies.imProps.at(-1)!;
  assert.equal(typeof initialImProps.onOpenKnowledgePr, 'function');
  assert.equal(typeof initialImProps.onKnowledgePrSubmitted, 'function');

  // Receiving a KB PR receipt increments eakbRefreshKey while keeping user on the IM tab
  initialImProps.onKnowledgePrSubmitted!(sampleKbPrReceipt({ proposalId: 'pr-auto-1' }));
  app.render();
  assertTabAria(app.tree, 'im');

  await app.clickTestId('stage-a-tab-eakb');
  assertTabAria(app.tree, 'eakb');
  assert.equal(app.spies.eakbProps.at(-1)!.refreshKey, 1);

  // Returning to IM and invoking onOpenKnowledgePr jumps directly to EAKB and bumps refreshKey again
  await app.clickTestId('stage-a-tab-im');
  assertTabAria(app.tree, 'im');
  app.spies.imProps.at(-1)!.onOpenKnowledgePr!('pr-auto-1');
  app.render();
  assertTabAria(app.tree, 'eakb');
  assert.equal(app.spies.eakbProps.at(-1)!.refreshKey, 2);

  // Invoking onOpenKnowledgePr without a proposalId also switches to EAKB cleanly
  await app.clickTestId('stage-a-tab-im');
  app.spies.imProps.at(-1)!.onOpenKnowledgePr!();
  app.render();
  assertTabAria(app.tree, 'eakb');
  assert.equal(app.spies.eakbProps.at(-1)!.refreshKey, 3);
});

test('full 3-pane real-time SSE, @Bot picker, bot status banner, and receipt-to-PR jump integration [AC:stage-a-p0-flywheel#AC-4] [AC:stage-a-p0-flywheel#AC-5]', async (t) => {
  const ch = sampleChannel();
  const app = mountPanel({
    mode: 'integration',
    messages: en,
    seed: {
      channels: [ch],
      bots: [sampleBot({ id: 'bot-ops', name: 'Ops Bot' })],
      events: [sampleEvent()],
      proposals: [sampleProposal()],
    },
  });
  t.after(() => app.unmount());
  await app.settle();

  // Select channel -> mounts SSE stream + polls + fetches Bot directory
  await selectChannelByTitle(app, 'Release v2 rollout');
  assert.equal(app.activeStreams.size, 1, 'selecting a channel must open 1 live SSE stream');
  assert.equal(app.activePolls.size, 2, 'ImChannelDetail must retain poll timer alongside SSE');
  assert.ok(app.bridge.calls.fetchImBots!.length >= 1, 'ImChannelDetail must call fetchImBots');
  assert.equal(
    hostProps(requireTestId(app.tree, 'im-stream-status'))['data-stream-state'],
    'connecting',
  );

  // Use @Bot picker to insert @bot-ops mention and submit message
  const picker = requireTestId(app.tree, 'im-mention-bot-picker');
  assert.equal(picker.type, 'select');
  assert.equal(hostProps(picker)['aria-label'], app.t('stageABridge.im.mentionBotLabel'));
  assert.equal(
    findAll(picker, (el) => el.type === 'option' && hostProps(el).value === 'bot-ops').length,
    1,
  );
  changeInputValue(picker, 'bot-ops');
  app.render();

  const composer = requireAttr(app.tree, 'aria-label', app.t('stageABridge.im.postPlaceholder'));
  const draftAfterPick = String(hostProps(composer).value ?? '');
  assert.ok(
    draftAfterPick.includes('@bot-ops'),
    `expected @Bot picker to insert @bot-ops, got "${draftAfterPick}"`,
  );
  const fullDraft = `${draftAfterPick}${draftAfterPick.endsWith(' ') ? '' : ' '}check canary health`;
  changeInputValue(composer, fullDraft);
  app.render();
  await submitFormWithAriaLabel(app, app.t('stageABridge.im.postPlaceholder'));

  assert.equal(app.bridge.calls.postImEvent!.length, 1);
  const [postedChannelId, postedInput] = app.bridge.calls.postImEvent![0] as [
    string,
    ImPostEventInput,
  ];
  assert.equal(postedChannelId, ch.id);
  assert.ok(postedInput.body.includes('@bot-ops'));
  assert.ok(postedInput.body.includes('check canary health'));

  // Emit im_bot_status (thinking) -> stream switches to live & thinking banner renders
  await app.emitStream({
    type: 'im_bot_status',
    channelId: ch.id,
    bot: sampleBotStatus({
      channelId: ch.id,
      botId: 'bot-ops',
      botName: 'Ops Bot',
      status: 'thinking',
    }),
  });
  assert.equal(hostProps(requireTestId(app.tree, 'im-stream-status'))['data-stream-state'], 'live');
  assert.ok(requireTestId(app.tree, 'im-bot-status-banner'));
  assert.ok(requireTestId(app.tree, 'im-bot-thinking-bot-ops'));

  // Emit im_event (bot reply) + im_bot_status (replied) -> appears immediately without polling & clears thinking
  const eventPollsBefore = app.bridge.calls.fetchImEventsPage!.length;
  const botReply = sampleEvent({
    id: 'ev-bot-reply-3',
    channelId: ch.id,
    seq: 3,
    senderId: 'bot-ops',
    senderKind: 'bot',
    kind: 'text',
    body: 'Canary metrics look healthy across all pods.',
  });
  await app.emitStream({ type: 'im_event', channelId: ch.id, event: botReply });
  await app.emitStream({
    type: 'im_bot_status',
    channelId: ch.id,
    bot: sampleBotStatus({
      channelId: ch.id,
      botId: 'bot-ops',
      botName: 'Ops Bot',
      status: 'replied',
      replyEventId: botReply.id,
    }),
  });
  assert.equal(
    app.bridge.calls.fetchImEventsPage!.length,
    eventPollsBefore,
    'SSE bot reply must render immediately without polling fetchImEventsPage',
  );
  assert.ok(app.html().includes('Canary metrics look healthy across all pods.'));
  assert.equal(findByTestId(app.tree, 'im-bot-thinking-bot-ops').length, 0);

  // Emit im_channel_updated -> both IM pane (list + detail) and panel header badge update live without refresh
  const channelFetchesBefore = app.bridge.calls.fetchImChannels!.length;
  const updatedChannel = sampleChannel({
    ...ch,
    title: 'Release v2 rollout (resolved)',
    topicStatus: 'resolved',
    updatedAt: '2026-12-24T06:05:00.000Z',
  });
  await app.emitStream({
    type: 'im_channel_updated',
    channelId: ch.id,
    channel: updatedChannel,
  });
  assert.equal(
    app.bridge.calls.fetchImChannels!.length,
    channelFetchesBefore,
    'im_channel_updated must update live without polling fetchImChannels',
  );
  assertLiveChannelUpdated(app, 'Release v2 rollout (resolved)', ch.contextGraphId!);

  // Emit im_memory_updated -> shared memory key/value appears and updates live in IM detail pane without manual refresh
  const memoryFetchesBefore = app.bridge.calls.fetchImMemories!.length;
  assert.ok(!app.html().includes('canary_bake_policy'));
  await app.emitStream({
    type: 'im_memory_updated',
    channelId: ch.id,
    memory: sampleMemory({
      id: 'mem-live-1',
      scopeId: ch.id,
      key: 'canary_bake_policy',
      value: '15m verified by Ops Bot',
    }),
  });
  assert.equal(
    app.bridge.calls.fetchImMemories!.length,
    memoryFetchesBefore,
    'im_memory_updated must render live without polling fetchImMemories',
  );
  assertLiveMemoryRendered(app, 'canary_bake_policy', '15m verified by Ops Bot');

  await app.emitStream({
    type: 'im_memory_updated',
    channelId: ch.id,
    memory: sampleMemory({
      id: 'mem-live-1',
      scopeId: ch.id,
      key: 'canary_bake_policy',
      value: '15m verified by Ops Bot (locked)',
      updatedAt: '2026-12-24T06:06:00.000Z',
    }),
  });
  assert.equal(
    app.bridge.calls.fetchImMemories!.length,
    memoryFetchesBefore,
    'im_memory_updated upsert must not poll fetchImMemories',
  );
  assertLiveMemoryRendered(app, 'canary_bake_policy', '15m verified by Ops Bot (locked)');

  // Add new proposal and emit auto-distill receipt + kb_pr_submitted event
  const autoProposal = sampleProposal({
    proposal_id: 'pr-auto-1',
    corpus_id: 'ops',
    title: 'Auto-distilled canary rollout policy',
    content: 'Verify canary health with Ops Bot before 100% traffic shift.',
    source_channel_id: ch.id,
    status: 'pending',
  });
  app.bridge.proposals.push(autoProposal);

  await app.emitStream({
    type: 'im_kb_pr_submitted',
    channelId: ch.id,
    receipt: sampleKbPrReceipt({
      channelId: ch.id,
      proposalId: autoProposal.proposal_id,
      corpusId: autoProposal.corpus_id,
      title: autoProposal.title,
      status: 'pending',
      deduped: false,
    }),
  });
  await app.emitStream({
    type: 'im_event',
    channelId: ch.id,
    event: sampleEvent({
      id: 'ev-kb-pr-4',
      channelId: ch.id,
      seq: 4,
      senderId: 'system',
      senderKind: 'agent',
      kind: 'kb_pr_submitted',
      body: 'Auto-distilled Knowledge PR pr-auto-1 (status: pending).',
      evidenceRefs: [{ kind: 'eakb_span', ref: autoProposal.proposal_id, label: autoProposal.title }],
    }),
  });

  assert.ok(textOf(requireTestId(app.tree, 'im-auto-distill-notice')).includes('pr-auto-1'));
  assert.ok(requireTestId(app.tree, 'im-auto-distill-view-pr'));
  assert.ok(requireTestId(app.tree, 'im-receipt-view-pr'));

  // Click im-auto-distill-view-pr -> jumps to EAKB, closes SSE stream, fetches & renders new PR
  const eakbFetchesBeforeNoticeJump = app.bridge.calls.fetchEakbProposals!.length;
  await app.clickTestId('im-auto-distill-view-pr');
  assertTabAria(app.tree, 'eakb');
  assert.equal(app.activeStreams.size, 0, 'leaving IM tab must close active SSE stream');
  assert.equal(app.activePolls.size, 0, 'leaving IM tab must stop active IM poll timers');
  assert.ok(app.bridge.calls.fetchEakbProposals!.length > eakbFetchesBeforeNoticeJump);
  assert.ok(app.html().includes('Auto-distilled canary rollout policy'));
  assert.ok(app.html().includes('pr-auto-1'));

  // Switch back to IM -> stream re-opens, emit kb_pr_submitted event, click im-receipt-view-pr -> jumps to EAKB
  await app.clickTestId('stage-a-tab-im');
  assertTabAria(app.tree, 'im');
  assert.equal(app.activeStreams.size, 1, 'returning to IM must re-open SSE stream for selected channel');
  await app.emitStream({
    type: 'im_event',
    channelId: ch.id,
    event: sampleEvent({
      id: 'ev-kb-pr-5',
      channelId: ch.id,
      seq: 5,
      senderId: 'system',
      senderKind: 'agent',
      kind: 'kb_pr_submitted',
      body: 'Auto-distilled Knowledge PR pr-auto-1 (status: pending).',
      evidenceRefs: [{ kind: 'eakb_span', ref: autoProposal.proposal_id, label: autoProposal.title }],
    }),
  });
  const eakbFetchesBeforeReceiptJump = app.bridge.calls.fetchEakbProposals!.length;
  await app.clickTestId('im-receipt-view-pr');
  assertTabAria(app.tree, 'eakb');
  assert.equal(app.activeStreams.size, 0);
  assert.ok(app.bridge.calls.fetchEakbProposals!.length > eakbFetchesBeforeReceiptJump);
  assert.ok(app.html().includes('Auto-distilled canary rollout policy'));

  app.unmount();
  assert.equal(app.activeStreams.size, 0);
  assert.equal(app.activePolls.size, 0);
  assert.equal(app.stateUpdatesAfterUnmount(), 0);
});

test('strict en/zh i18n, zero hardcoded CJK, and strict CSS class audit for P0 real-time IM UI states [AC:stage-a-p0-flywheel#AC-5]', async (t) => {
  // Static source audit across StageABridgePanel, ImChannelPane, and ImChannelDetail
  assertSourceI18nAndCssClean(PANEL_PATH, 'StageABridgePanel.tsx');
  assertSourceI18nAndCssClean(IM_PANE_PATH, 'ImChannelPane.tsx');
  assertSourceI18nAndCssClean(IM_DETAIL_PATH, 'ImChannelDetail.tsx');

  for (const [locale, messages] of [
    ['en', en],
    ['zh', zh],
  ] as const) {
    const ch = sampleChannel();
    const app = mountPanel({
      mode: 'integration',
      messages,
      seed: {
        channels: [ch],
        bots: [
          sampleBot({ id: 'bot-ops', name: 'Ops Bot' }),
          sampleBot({ id: 'bot-sec', name: 'Sec Bot' }),
        ],
        events: [sampleEvent()],
        proposals: [sampleProposal()],
      },
    });
    t.after(() => app.unmount());
    await app.settle();
    await selectChannelByTitle(app, 'Release v2 rollout');

    // Connecting state + populated @Bot picker
    assert.equal(
      hostProps(requireTestId(app.tree, 'im-stream-status'))['data-stream-state'],
      'connecting',
    );
    assert.ok(app.text().includes(messages.stageABridge.im.streamConnecting));
    assert.equal(
      hostProps(requireTestId(app.tree, 'im-mention-bot-picker'))['aria-label'],
      messages.stageABridge.im.mentionBotLabel,
    );
    assert.ok(app.text().includes(messages.stageABridge.im.mentionBotPlaceholder));
    assertLocaleOutputClean(app.html(), locale, `${locale}/im-connecting`);

    // Offline state via SSE error callback
    await app.failStream(new Error('stream dropped'), ch.id);
    assert.equal(
      hostProps(requireTestId(app.tree, 'im-stream-status'))['data-stream-state'],
      'offline',
    );
    assert.ok(app.text().includes(messages.stageABridge.im.streamOffline));
    assertLocaleOutputClean(app.html(), locale, `${locale}/im-offline`);

    // Live state with active bot thinking, bot error, auto-distill notice, and kb_pr_submitted receipt
    await app.emitStream({
      type: 'im_bot_status',
      channelId: ch.id,
      bot: sampleBotStatus({
        channelId: ch.id,
        botId: 'bot-ops',
        botName: 'Ops Bot',
        status: 'thinking',
      }),
    });
    await app.emitStream({
      type: 'im_bot_status',
      channelId: ch.id,
      bot: sampleBotStatus({
        channelId: ch.id,
        botId: 'bot-sec',
        botName: 'Sec Bot',
        status: 'error',
        reason: 'upstream timeout',
      }),
    });
    await app.emitStream({
      type: 'im_kb_pr_submitted',
      channelId: ch.id,
      receipt: sampleKbPrReceipt({
        channelId: ch.id,
        proposalId: 'pr-auto-9',
        corpusId: 'ops',
        title: 'Canary rollout guide',
        status: 'pending',
        deduped: false,
      }),
    });
    await app.emitStream({
      type: 'im_event',
      channelId: ch.id,
      event: sampleEvent({
        id: 'ev-kb-pr-i18n',
        channelId: ch.id,
        seq: 2,
        senderId: 'system',
        senderKind: 'agent',
        kind: 'kb_pr_submitted',
        body: 'Knowledge PR pr-auto-9 submitted.',
        evidenceRefs: [{ kind: 'eakb_span', ref: 'pr-auto-9', label: 'Canary rollout guide' }],
      }),
    });

    assert.equal(
      hostProps(requireTestId(app.tree, 'im-stream-status'))['data-stream-state'],
      'live',
    );
    assert.ok(requireTestId(app.tree, 'im-bot-status-banner'));
    assert.ok(requireTestId(app.tree, 'im-bot-thinking-bot-ops'));
    assert.ok(requireTestId(app.tree, 'im-bot-error-bot-sec'));
    assert.ok(requireTestId(app.tree, 'im-auto-distill-notice'));
    assert.ok(requireTestId(app.tree, 'im-auto-distill-view-pr'));
    assert.ok(requireTestId(app.tree, 'im-receipt-view-pr'));

    const renderedText = app.text();
    assert.ok(renderedText.includes(messages.stageABridge.im.streamLive));
    assert.ok(renderedText.includes(messages.stageABridge.im.viewKnowledgePr));
    assert.ok(renderedText.includes(messages.stageABridge.im.eventKinds.kb_pr_submitted));
    assert.ok(renderedText.includes('pr-auto-9'));
    assert.ok(renderedText.includes('upstream timeout'));
    assertLocaleOutputClean(app.html(), locale, `${locale}/im-live-all`);

    app.unmount();
    assert.equal(app.activeStreams.size, 0);
    assert.equal(app.activePolls.size, 0);
    assert.equal(app.stateUpdatesAfterUnmount(), 0);
  }
});
