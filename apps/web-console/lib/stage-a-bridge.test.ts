import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import * as bridge from './stage-a-bridge.ts';
import type { ContextGraphHealthStatus } from './context-graph.ts';
import type {
  ContextGraphConflictEdge,
  ContextGraphKnowledgeBundle,
  ContextGraphNode,
  EakbHealthStatus,
  EakbKnowledgeProposal,
  ImChannelRecord,
  ImEventRecord,
  ImSharedMemoryRecord,
  ImTriageItem,
} from './stage-a-bridge-types.ts';
import { DEFAULT_EAKB_SETTINGS } from './eakb.ts';

const NOW = '2026-12-24T00:00:00Z';
const CHANNEL_ID = 'channel/论坛 #1';
const CHANNEL_PATH = '/api/im/channels/channel%2F%E8%AE%BA%E5%9D%9B%20%231';
const GRAPH_ID = 'graph/频道 #1';
const GRAPH_PATH = '/api/context-graph/graphs/graph%2F%E9%A2%91%E9%81%93%20%231';
const PROPOSAL_ID = 'proposal/一 #1';
const REVIEW_PATH = '/api/eakb/proposals/proposal%2F%E4%B8%80%20%231/review';
const L0_ERROR = 'EAKB request failed: http_409: [l0_override_required] L0 doc protected';

const CHANNEL: ImChannelRecord = {
  id: CHANNEL_ID,
  kind: 'bbs_topic',
  title: 'Design decisions',
  ownerId: 'owner',
  topicStatus: 'open',
  contextGraphId: GRAPH_ID,
  createdAt: NOW,
  updatedAt: NOW,
};
const EVENT: ImEventRecord = {
  id: 'event-1',
  channelId: CHANNEL_ID,
  seq: 1,
  idempotencyKey: 'proposal-1',
  senderId: 'owner',
  senderKind: 'human',
  kind: 'fact_proposal',
  visibility: 'public',
  body: 'We verified the source.',
  createdAt: NOW,
};
const MEMORY: ImSharedMemoryRecord = {
  id: 'memory-1',
  principalId: '*',
  scopeKind: 'channel',
  scopeId: CHANNEL_ID,
  key: 'source',
  value: 'reviewed',
  verificationState: 'verified',
  authorId: 'owner',
  updatedAt: NOW,
};
const TRIAGE: ImTriageItem = {
  channelId: CHANNEL_ID,
  event: EVENT,
  participantId: 'owner',
  priority: 1,
  reason: 'unread_event',
};
const GRAPH_HEALTH: ContextGraphHealthStatus = {
  configured: true,
  reachable: true,
  endpointHost: 'graph.test:8080',
  service: 'context-graph',
  version: '0.3',
  latencyMs: 0,
};
const EAKB_HEALTH: EakbHealthStatus = {
  configured: true,
  enabled: true,
  reachable: true,
  endpointHost: 'kb.test:8080',
  status: 'ok',
  latencyMs: 31,
};
const NODE: ContextGraphNode = {
  id: 'node-1',
  kind: 'fact',
  content: EVENT.body,
  status: 'active',
  version: 1,
  resourceKey: 'source/核查',
  validFrom: NOW,
  recordedAt: NOW,
};
const BUNDLE: ContextGraphKnowledgeBundle = {
  applied: true,
  graphId: GRAPH_ID,
  generatedAt: NOW,
  items: [{ nodeId: NODE.id, kind: NODE.kind, content: NODE.content, summary: 'Source verified' }],
  markdown: '# Verified source',
};
const PROPOSAL: EakbKnowledgeProposal = {
  proposal_id: PROPOSAL_ID,
  corpus_id: 'engineering',
  title: 'Verified source',
  content: BUNDLE.markdown,
  authority_tier: 'l1_verified_agent',
  evidence_refs: [{ kind: 'im_event', ref: EVENT.id }],
  source_graph_id: GRAPH_ID,
  source_channel_id: CHANNEL_ID,
  status: 'pending',
};

type FetchExchange = {
  path: string;
  method?: string;
  body?: unknown;
  status?: number;
  reply?: unknown;
};

function mockFetch(t: TestContext, ...exchanges: FetchExchange[]) {
  return t.mock.method(globalThis, 'fetch', async (path: string, init?: RequestInit) => {
    const exchange = exchanges.shift();
    assert.ok(exchange, `Unexpected request to ${path}`);
    assert.equal(path, exchange.path);
    assert.equal(init?.method ?? 'GET', exchange.method ?? 'GET');
    if (exchange.body === undefined) {
      assert.equal(init?.body, undefined);
    } else {
      assert.match(new Headers(init?.headers).get('content-type') ?? '', /^application\/json\b/i);
      assert.deepEqual(JSON.parse(String(init?.body)), exchange.body);
    }
    const status = exchange.status ?? 200;
    return exchange.reply === undefined ? new Response(null, { status }) : Response.json(exchange.reply, { status });
  });
}

test('Stage A health summary reports actual counts, endpoints and latency [AC:stage-a-web-console-ui#AC-2]', () => {
  const input = { channels: [CHANNEL], triage: [TRIAGE], cgHealth: GRAPH_HEALTH, eakbHealth: EAKB_HEALTH };
  assert.deepEqual(bridge.buildThreeSystemHealthSummary(input), {
    im: { level: 'warn', channelCount: 1, triageCount: 1 },
    contextGraph: { level: 'ok', host: 'graph.test:8080', latencyMs: 0 },
    eakb: { level: 'ok', host: 'kb.test:8080', latencyMs: 31 },
  });
  assert.equal(bridge.buildThreeSystemHealthSummary({ ...input, triage: [] }).im.level, 'ok');
});

test('Stage A health summary distinguishes initial load, absent configuration and a failed probe [AC:stage-a-web-console-ui#AC-2]', () => {
  const input = { channels: [], triage: [], cgHealth: null, eakbHealth: null };
  const loading = bridge.buildThreeSystemHealthSummary({ ...input, loading: true });
  assert.deepEqual([loading.im.level, loading.contextGraph.level, loading.eakb.level], ['loading', 'loading', 'loading']);
  const absent = bridge.buildThreeSystemHealthSummary(input);
  assert.deepEqual([absent.im.level, absent.contextGraph.level, absent.eakb.level], ['ok', 'warn', 'warn']);

  const degraded = bridge.buildThreeSystemHealthSummary({
    ...input,
    cgHealth: { ...GRAPH_HEALTH, reachable: false, error: 'timeout' },
    eakbHealth: { ...EAKB_HEALTH, configured: false, reachable: false },
  });
  assert.equal(degraded.contextGraph.level, 'err');
  assert.equal(degraded.contextGraph.error, 'timeout');
  assert.equal(degraded.eakb.level, 'warn');
  const offline = bridge.buildThreeSystemHealthSummary({
    ...input,
    cgHealth: { ...GRAPH_HEALTH, configured: false, reachable: false },
    eakbHealth: { ...EAKB_HEALTH, reachable: false, error: 'offline' },
  });
  assert.equal(offline.contextGraph.level, 'warn');
  assert.equal(offline.eakb.level, 'err');
  assert.equal(offline.eakb.error, 'offline');
  assert.equal('disabled' in offline.eakb, false);
  assert.equal('disabled' in offline.contextGraph, false);
});

test('Stage A health summary marks disabled EAKB as warn + disabled regardless of reachability [AC:stage-a-web-console-ui#AC-2]', () => {
  const base = { channels: [], triage: [], cgHealth: GRAPH_HEALTH };
  const disabledReachable = bridge.buildThreeSystemHealthSummary({
    ...base,
    eakbHealth: { ...EAKB_HEALTH, enabled: false, reachable: true },
  });
  assert.deepEqual(disabledReachable.eakb, {
    level: 'warn',
    host: EAKB_HEALTH.endpointHost,
    latencyMs: EAKB_HEALTH.latencyMs,
    disabled: true,
  });

  const disabledUnreachable = bridge.buildThreeSystemHealthSummary({
    ...base,
    eakbHealth: { ...EAKB_HEALTH, enabled: false, reachable: false, error: 'disabled' },
  });
  assert.deepEqual(disabledUnreachable.eakb, {
    level: 'warn',
    host: EAKB_HEALTH.endpointHost,
    latencyMs: EAKB_HEALTH.latencyMs,
    disabled: true,
    error: 'disabled',
  });
  assert.equal('disabled' in disabledUnreachable.contextGraph, false);
});

test('channel filters select a kind without mutating the supplied order [AC:stage-a-web-console-ui#AC-2]', () => {
  const dm: ImChannelRecord = { ...CHANNEL, id: 'dm-1', kind: 'dm' };
  const channels = Object.freeze([dm, CHANNEL]);
  assert.deepEqual(bridge.filterChannelsByKind(channels, 'bbs_topic'), [CHANNEL]);
  assert.deepEqual(bridge.filterChannelsByKind(channels, 'group'), []);
  const all = bridge.filterChannelsByKind(channels, 'all');
  assert.deepEqual(all, [dm, CHANNEL]);
  assert.notStrictEqual(all, channels);
});

test('proposal filters retain the requested status and conflict helpers use active nodes + conflicts_with edges [AC:stage-a-web-console-ui#AC-3] [AC:stage-a-web-console-ui#AC-4]', () => {
  const approved = { ...PROPOSAL, proposal_id: 'approved-1', status: 'approved' };
  const proposals = Object.freeze([PROPOSAL, approved]);
  assert.deepEqual(bridge.filterProposalsByStatus(proposals, 'approved'), [approved]);
  assert.deepEqual(bridge.filterProposalsByStatus(proposals, 'merged'), []);
  assert.deepEqual(bridge.filterProposalsByStatus(proposals, 'all'), [PROPOSAL, approved]);
  assert.deepEqual(bridge.filterProposalsByStatus(proposals, ''), [PROPOSAL, approved]);

  const activeB: ContextGraphNode = { ...NODE, id: 'node-2', status: 'active' };
  const superseded: ContextGraphNode = { ...NODE, id: 'node-3', status: 'superseded', supersededBy: NODE.id };
  const retracted: ContextGraphNode = { ...NODE, id: 'node-4', status: 'retracted', invalidatedAt: NOW };
  const phantom: ContextGraphNode = { ...NODE, id: 'phantom-1', status: 'conflicted' };
  const nodes = Object.freeze([NODE, activeB, superseded, retracted, phantom]);

  // Phantom status without edges is NEVER matched.
  assert.deepEqual(bridge.listConflictedNodes(nodes), []);

  const edges: ContextGraphConflictEdge[] = [
    { id: 'e-active', sourceId: NODE.id, targetId: activeB.id, kind: 'conflicts_with' },
    { id: 'e-superseded', sourceId: NODE.id, targetId: superseded.id, kind: 'conflicts_with' },
    { id: 'e-retracted', sourceId: activeB.id, targetId: retracted.id, kind: 'conflicts_with' },
    { id: 'e-phantom', sourceId: NODE.id, targetId: phantom.id, kind: 'conflicts_with' },
  ];
  assert.deepEqual(bridge.filterActiveConflictEdges(edges, nodes), [edges[0]]);
  assert.deepEqual(bridge.listConflictedNodes(nodes, edges), [NODE, activeB]);

  // Unknown endpoints (not present in nodes list) remain active candidates for edges.
  const externalEdge: ContextGraphConflictEdge = { id: 'e-ext', sourceId: NODE.id, targetId: 'remote-9', kind: 'conflicts_with' };
  assert.deepEqual(bridge.filterActiveConflictEdges([externalEdge], nodes), [externalEdge]);
  assert.deepEqual(bridge.listConflictedNodes(nodes, [externalEdge]), [NODE]);
});

test('normalizeConflictEdges filters noise, accepts omitted/conflicts_with kinds and dedupes by pair or id [AC:stage-a-web-console-ui#AC-3]', () => {
  assert.deepEqual(bridge.normalizeConflictEdges(null), []);
  assert.deepEqual(bridge.normalizeConflictEdges('invalid'), []);

  const normalized = bridge.normalizeConflictEdges([
    null,
    'noise',
    {},
    { sourceId: '', targetId: 'n2' },
    { sourceId: 'n1', targetId: '   ' },
    { sourceId: 'n1', targetId: 'n2', kind: 'depends_on' },
    { sourceId: 'n1', targetId: 'n2', kind: 'supersedes' },
    {
      id: 'edge-1',
      graphId: GRAPH_ID,
      sourceId: ' n1 ',
      targetId: 'n2',
      kind: 'conflicts_with',
      weight: 1,
      metadata: { reason: 'cas' },
      createdAt: NOW,
    },
    // Reversed pair duplicate with different id must be deduped.
    { id: 'edge-1-rev', sourceId: 'n2', targetId: 'n1', kind: 'conflicts_with' },
    // Same id duplicate with different endpoints must be deduped.
    { id: 'edge-1', sourceId: 'n3', targetId: 'n4', kind: 'conflicts_with' },
    // Omitted kind with empty optional fields stripped.
    { id: '', graphId: '  ', sourceId: 'n3', targetId: 'n4', weight: Number.NaN, createdAt: '' },
  ]);

  assert.deepEqual(normalized, [
    {
      id: 'edge-1',
      graphId: GRAPH_ID,
      sourceId: 'n1',
      targetId: 'n2',
      kind: 'conflicts_with',
      weight: 1,
      metadata: { reason: 'cas' },
      createdAt: NOW,
    },
    { sourceId: 'n3', targetId: 'n4' },
  ]);
});

test('the review conflict detector requires both HTTP 409 and an l0_override_required marker [AC:stage-a-web-console-ui#AC-4]', () => {
  assert.equal(bridge.isL0ConflictResponse(409, { code: 'l0_override_required', error: L0_ERROR }), true);
  assert.equal(bridge.isL0ConflictResponse(409, { code: 'L0_OVERRIDE_REQUIRED' }), true);
  assert.equal(bridge.isL0ConflictResponse(409, { code: 'EAKB_UPSTREAM', error: L0_ERROR }), true);
  assert.equal(bridge.isL0ConflictResponse(409, { error: L0_ERROR }), true);
  assert.equal(bridge.isL0ConflictResponse(409, { message: 'Action blocked: [L0_OVERRIDE_REQUIRED]' }), true);
  assert.equal(bridge.isL0ConflictResponse(409, { code: 'EAKB_UPSTREAM', error: 'conflict with current resource state' }), false);

  assert.equal(bridge.isL0ConflictResponse(409, null), false);
  assert.equal(bridge.isL0ConflictResponse(409, {}), false);
  assert.equal(bridge.isL0ConflictResponse(409, { error: 'EAKB request failed: http_409' }), false);
  assert.equal(
    bridge.isL0ConflictResponse(409, { error: 'EAKB request failed: http_409: [conflict] proposal already merged' }),
    false,
  );
  assert.equal(bridge.isL0ConflictResponse(403, { code: 'l0_override_required', error: L0_ERROR }), false);
  assert.equal(bridge.isL0ConflictResponse(200, { error: L0_ERROR }), false);
});

test('IM lists and creates channels (including parentChannelId and participantIds), then resolves a topic [AC:stage-a-web-console-ui#AC-2]', async (t) => {
  const createInput = {
    kind: 'thread',
    title: CHANNEL.title,
    spaceId: 'engineering',
    parentChannelId: 'parent-1',
    participantIds: ['alice', { id: 'bot-1', kind: 'bot' as const }],
  } as const;
  const resolved = { ...CHANNEL, topicStatus: 'resolved', acceptedEventId: EVENT.id };
  const requests = mockFetch(t,
    { path: '/api/im/channels?kind=bbs_topic', reply: { channels: [CHANNEL] } },
    { path: '/api/im/channels', reply: {} },
    { path: '/api/bots', reply: { bots: [{ id: 'bot-1', name: 'Research Bot' }] } },
    {
      path: '/api/im/channels',
      method: 'POST',
      body: {
        kind: 'thread',
        title: CHANNEL.title,
        spaceId: 'engineering',
        parentChannelId: 'parent-1',
        participantIds: ['alice', { id: 'bot-1', kind: 'bot' }],
      },
      status: 201,
      reply: { channel: CHANNEL },
    },
    {
      path: CHANNEL_PATH,
      method: 'PATCH',
      body: { topicStatus: 'resolved', acceptedEventId: EVENT.id },
      reply: { channel: resolved },
    },
  );

  assert.deepEqual(await bridge.fetchImChannels('bbs_topic'), [CHANNEL]);
  assert.deepEqual(await bridge.fetchImChannels('all'), []);

  assert.deepEqual(await bridge.fetchImBots(), [{ id: 'bot-1', name: 'Research Bot' }]);
  assert.deepEqual(await bridge.createImChannel({ ...createInput, participantIds: [...createInput.participantIds] }), CHANNEL);
  assert.deepEqual(await bridge.updateImChannelStatus(CHANNEL_ID, 'resolved', EVENT.id), resolved);
  assert.equal(requests.mock.callCount(), 5);
});

test('IM carries incremental event cursors, page advancement and server deduplication receipts [AC:stage-a-web-console-ui#AC-2]', async (t) => {
  const postInput = { body: EVENT.body, kind: EVENT.kind, idempotencyKey: EVENT.idempotencyKey };
  const receipt = { event: EVENT, deduped: true };
  const eventSeq4: ImEventRecord = { ...EVENT, id: 'event-4', seq: 4 };
  const requests = mockFetch(t,
    { path: `${CHANNEL_PATH}/events?afterSeq=0`, reply: { events: [EVENT] } },
    { path: `${CHANNEL_PATH}/events`, reply: {} },
    { path: `${CHANNEL_PATH}/events?afterSeq=2`, reply: { events: [], nextSeq: 5, hasMore: true } },
    { path: `${CHANNEL_PATH}/events?afterSeq=5`, reply: { events: [], nextCursor: 8, hasMore: false } },
    { path: `${CHANNEL_PATH}/events?afterSeq=10`, reply: { events: [eventSeq4], nextSeq: 4, hasMore: 'yes' } },
    { path: `${CHANNEL_PATH}/events?afterSeq=0`, reply: { events: [EVENT, eventSeq4] } },
    { path: `${CHANNEL_PATH}/events`, method: 'POST', body: postInput, reply: receipt },
  );

  assert.deepEqual(await bridge.fetchImEvents(CHANNEL_ID, 0), [EVENT]);
  assert.deepEqual(await bridge.fetchImEvents(CHANNEL_ID), []);
  assert.deepEqual(await bridge.fetchImEventsPage(CHANNEL_ID, 2), { events: [], nextSeq: 5, hasMore: true });
  assert.deepEqual(await bridge.fetchImEventsPage(CHANNEL_ID, 5), { events: [], nextSeq: 8, hasMore: false });
  // Never regresses below afterSeq and requires strict boolean true for hasMore.
  assert.deepEqual(await bridge.fetchImEventsPage(CHANNEL_ID, 10), { events: [eventSeq4], nextSeq: 10, hasMore: false });
  // Legacy envelope without nextSeq/nextCursor derives cursor from events.
  assert.deepEqual(await bridge.fetchImEventsPage(CHANNEL_ID, 0), { events: [EVENT, eventSeq4], nextSeq: 4, hasMore: false });
  assert.deepEqual(await bridge.postImEvent(CHANNEL_ID, postInput), receipt);
  assert.equal(requests.mock.callCount(), 7);
});

test('IM unwraps shared memories and triage items, including empty list envelopes [AC:stage-a-web-console-ui#AC-2]', async (t) => {
  const memoryInput = { scopeKind: MEMORY.scopeKind, key: MEMORY.key, value: MEMORY.value };
  const requests = mockFetch(t,
    { path: `${CHANNEL_PATH}/memories`, reply: { memories: [MEMORY] } },
    { path: `${CHANNEL_PATH}/memories`, reply: {} },
    { path: `${CHANNEL_PATH}/memories`, method: 'PUT', body: memoryInput, reply: { memory: MEMORY } },
    { path: '/api/im/triage', reply: { items: [TRIAGE] } },
    { path: '/api/im/triage', reply: {} },
  );

  assert.deepEqual(await bridge.fetchImMemories(CHANNEL_ID), [MEMORY]);
  assert.deepEqual(await bridge.fetchImMemories(CHANNEL_ID), []);
  assert.deepEqual(await bridge.upsertImMemory(CHANNEL_ID, memoryInput), MEMORY);
  assert.deepEqual(await bridge.fetchImTriage(), [TRIAGE]);
  assert.deepEqual(await bridge.fetchImTriage(), []);
  assert.equal(requests.mock.callCount(), 5);
});

test('Stage A health endpoints pass through token-free daemon probe responses [AC:stage-a-web-console-ui#AC-2]', async (t) => {
  const requests = mockFetch(t,
    { path: '/api/context-graph/health', reply: GRAPH_HEALTH },
    { path: '/api/eakb/health', reply: EAKB_HEALTH },
  );

  assert.deepEqual(await bridge.fetchContextGraphHealth(), GRAPH_HEALTH);
  assert.deepEqual(await bridge.fetchEakbHealth(), EAKB_HEALTH);
  assert.equal(requests.mock.callCount(), 2);
});

test('Stage A dispatches the Lab sign-in event when the daemon says login is required', async (t) => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const window = new EventTarget();
  Object.defineProperty(globalThis, 'window', { configurable: true, value: window });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  const events: unknown[] = [];
  window.addEventListener('ppeng-login-required', (event) => events.push((event as CustomEvent).detail));
  const requests = mockFetch(t,
    { path: '/api/im/channels', status: 401, reply: { error: 'login_required', loginRequired: false } },
    { path: '/api/im/channels', status: 401, reply: { error: 'login_required' } },
  );

  await assert.rejects(bridge.fetchImChannels(), /login_required/);
  assert.deepEqual(events, []);
  await assert.rejects(bridge.fetchImChannels(), /login_required/);
  assert.deepEqual(events, [{ loginRequired: true }]);
  assert.equal(requests.mock.callCount(), 2);
});

test('Stage A rejects empty or dot-segment resource IDs before making a request', async (t) => {
  const requests = mockFetch(t);

  await assert.rejects(bridge.fetchImEvents(''), /Invalid resource ID/);
  await assert.rejects(bridge.fetchContextGraphNodes('.'), /Invalid resource ID/);
  await assert.rejects(bridge.reviewEakbProposalApi('..', { decision: 'approve' }), /Invalid resource ID/);
  assert.equal(requests.mock.callCount(), 0);
});

test('Context Graph reads nodes, normalizes conflict edges, and handles missing or unavailable graphs [AC:stage-a-web-console-ui#AC-3]', async (t) => {
  const listed = { applied: true, graphId: GRAPH_ID, nodes: [NODE] };
  const conflictEdge: ContextGraphConflictEdge = { id: 'e-1', sourceId: NODE.id, targetId: 'node-2', kind: 'conflicts_with' };
  const listedWithConflicts = {
    applied: true,
    graphId: GRAPH_ID,
    nodes: [NODE],
    conflicts: [
      conflictEdge,
      { id: 'e-dup', sourceId: 'node-2', targetId: NODE.id, kind: 'conflicts_with' },
      { sourceId: NODE.id, targetId: 'node-3', kind: 'depends_on' },
      null,
    ],
  };
  const requests = mockFetch(t,
    { path: `${GRAPH_PATH}/nodes`, reply: listed },
    { path: `${GRAPH_PATH}/nodes`, reply: listedWithConflicts },
    { path: `${GRAPH_PATH}/nodes`, status: 404, reply: { applied: false, fallbackReason: 'graph_not_found' } },
    { path: `${GRAPH_PATH}/nodes`, status: 503, reply: { applied: false, fallbackReason: 'unconfigured' } },
  );

  assert.deepEqual(await bridge.fetchContextGraphNodes(GRAPH_ID), listed);
  assert.deepEqual(await bridge.fetchContextGraphNodes(GRAPH_ID), {
    applied: true,
    graphId: GRAPH_ID,
    nodes: [NODE],
    conflicts: [conflictEdge],
  });
  assert.deepEqual(await bridge.fetchContextGraphNodes(GRAPH_ID), {
    applied: false, graphId: GRAPH_ID, nodes: [], fallbackReason: 'graph_not_found',
  });
  assert.deepEqual(await bridge.fetchContextGraphNodes(GRAPH_ID), {
    applied: false, graphId: GRAPH_ID, nodes: [], fallbackReason: 'unconfigured',
  });
  assert.equal(requests.mock.callCount(), 4);
});

test('Context Graph node mutations expose a CAS conflict and return the resolved nodes [AC:stage-a-web-console-ui#AC-3]', async (t) => {
  const updateInput = { kind: NODE.kind, content: NODE.content, resourceKey: 'source/核查', expectedVersion: 1 };
  const added = { applied: true, graphId: GRAPH_ID, node: NODE };
  const loser = { ...NODE, id: 'node-2', status: 'superseded', supersededBy: NODE.id };
  const resolved = { applied: true, graphId: GRAPH_ID, winner: NODE, loser };
  const requests = mockFetch(t,
    { path: `${GRAPH_PATH}/nodes`, method: 'POST', body: updateInput, reply: added },
    {
      path: `${GRAPH_PATH}/nodes`,
      method: 'POST',
      body: updateInput,
      status: 409,
      reply: { applied: false, graphId: GRAPH_ID, conflict: { currentVersion: 2 }, fallbackReason: 'cas_conflict' },
    },
    {
      path: `${GRAPH_PATH}/conflicts/resolve`,
      method: 'POST',
      body: { winnerNodeId: NODE.id, loserNodeId: loser.id },
      reply: resolved,
    },
  );

  assert.deepEqual(await bridge.addContextGraphNodeApi(GRAPH_ID, updateInput), added);
  assert.deepEqual(await bridge.addContextGraphNodeApi(GRAPH_ID, updateInput), {
    applied: false, graphId: GRAPH_ID, conflict: true, fallbackReason: 'cas_conflict',
  });
  assert.deepEqual(await bridge.resolveContextGraphConflictApi(GRAPH_ID, NODE.id, loser.id), resolved);
  assert.equal(requests.mock.callCount(), 3);
});

test('Context Graph retries a first node once when the daemon identifies a missing graph [AC:stage-a-web-console-ui#AC-3]', async (t) => {
  const input = { kind: NODE.kind, content: NODE.content };
  const missing = { applied: false, graphId: GRAPH_ID, fallbackReason: 'graph_not_found' };
  const added = { applied: true, graphId: GRAPH_ID, node: NODE };
  const requests = mockFetch(t,
    { path: `${GRAPH_PATH}/nodes`, method: 'POST', body: input, status: 404, reply: missing },
    { path: `${GRAPH_PATH}/nodes`, method: 'POST', body: { ...input, autoCreate: true }, reply: added },
    { path: `${GRAPH_PATH}/nodes`, method: 'POST', body: input, status: 404, reply: missing },
    { path: `${GRAPH_PATH}/nodes`, method: 'POST', body: { ...input, autoCreate: true }, status: 404, reply: missing },
  );

  assert.deepEqual(await bridge.addContextGraphNodeApi(GRAPH_ID, input), added);
  await assert.rejects(bridge.addContextGraphNodeApi(GRAPH_ID, input), /graph_not_found/);
  assert.equal(requests.mock.callCount(), 4);
});

test('Context Graph preserves an unbound graph failure without retrying a node write [AC:stage-a-web-console-ui#AC-3]', async (t) => {
  const input = { kind: NODE.kind, content: NODE.content };
  const requests = mockFetch(t, {
    path: `${GRAPH_PATH}/nodes`, method: 'POST', body: input, status: 404, reply: { error: 'Context graph not found' },
  });

  await assert.rejects(bridge.addContextGraphNodeApi(GRAPH_ID, input), /Context graph not found/);
  assert.equal(requests.mock.callCount(), 1);
});

test('Context Graph posts bi-temporal timeline, branch, merge conflict normalization and bundle requests [AC:stage-a-web-console-ui#AC-3]', async (t) => {
  const query = { asOfValidTime: NOW, asOfRecordedTime: '2026-12-24T01:00:00Z', resourceKey: NODE.resourceKey ?? undefined };
  const timeline = { applied: true, graphId: GRAPH_ID, entries: [NODE] };
  const childGraphId = 'branch/一 #1';
  const fork = { applied: true, parentGraphId: GRAPH_ID, childGraphId, copiedNodeIds: [NODE.id] };
  const conflictEdge: ContextGraphConflictEdge = {
    id: 'e-merge-1',
    graphId: GRAPH_ID,
    sourceId: NODE.id,
    targetId: 'node-branch',
    kind: 'conflicts_with',
    weight: 1,
    metadata: {},
    createdAt: NOW,
  };
  const mergeReply = {
    applied: true,
    targetGraphId: GRAPH_ID,
    sourceGraphId: childGraphId,
    addedNodes: [NODE],
    conflicts: [
      conflictEdge,
      { sourceId: 'node-branch', targetId: NODE.id, kind: 'conflicts_with' },
      { sourceId: '', targetId: NODE.id },
    ],
  };
  const requests = mockFetch(t,
    { path: `${GRAPH_PATH}/timeline`, method: 'POST', body: query, reply: timeline },
    { path: `${GRAPH_PATH}/fork`, method: 'POST', body: { name: 'Branch draft' }, reply: fork },
    { path: `${GRAPH_PATH}/merge`, method: 'POST', body: { sourceGraphId: childGraphId }, reply: mergeReply },
    { path: `${GRAPH_PATH}/knowledge-bundle`, method: 'POST', body: {}, reply: BUNDLE },
  );

  assert.deepEqual(await bridge.queryContextGraphTimelineApi(GRAPH_ID, query), timeline);
  assert.deepEqual(await bridge.forkContextGraphApi(GRAPH_ID, 'Branch draft'), fork);
  assert.deepEqual(await bridge.mergeContextGraphApi(GRAPH_ID, childGraphId), {
    applied: true,
    targetGraphId: GRAPH_ID,
    sourceGraphId: childGraphId,
    addedNodes: [NODE],
    conflicts: [conflictEdge],
  });
  assert.deepEqual(await bridge.exportContextGraphBundleApi(GRAPH_ID), BUNDLE);
  assert.equal(requests.mock.callCount(), 4);
});

test('EAKB fetches settings with safe defaults and creates proposals with explicit or omitted tier [AC:stage-a-web-console-ui#AC-4]', async (t) => {
  const savedSettings = {
    enabled: false,
    defaultCorpusId: 'engineering',
    timeoutMs: 5000,
    defaultAuthorityTier: 'l2_agent_draft' as const,
    baseUrl: 'https://kb.test',
  };
  const createWithTier = {
    corpus_id: PROPOSAL.corpus_id,
    title: PROPOSAL.title,
    content: PROPOSAL.content,
    target_doc_id: 'doc-1',
    authority_tier: 'l1_verified_agent',
  } as const;
  const createWithoutTier = {
    corpus_id: PROPOSAL.corpus_id,
    title: PROPOSAL.title,
    content: PROPOSAL.content,
  };
  const receipt = { proposal: PROPOSAL, deduped: false };
  const requests = mockFetch(t,
    { path: '/api/eakb/settings', reply: { settings: savedSettings } },
    { path: '/api/eakb/settings', reply: { settings: { defaultAuthorityTier: 'l0_authoritative', timeoutMs: 'bad' } } },
    { path: '/api/eakb/settings', reply: {} },
    { path: '/api/eakb/proposals?status=needs%26review', reply: { proposals: [PROPOSAL] } },
    { path: '/api/eakb/proposals', reply: {} },
    { path: '/api/eakb/proposals', method: 'POST', body: createWithTier, status: 201, reply: receipt },
    { path: '/api/eakb/proposals', method: 'POST', body: createWithoutTier, status: 201, reply: receipt },
    { path: '/api/eakb/proposals', method: 'POST', body: createWithoutTier, status: 201, reply: receipt },
  );

  assert.deepEqual(await bridge.fetchEakbSettings(), savedSettings);
  assert.deepEqual(await bridge.fetchEakbSettings(), { ...DEFAULT_EAKB_SETTINGS });
  assert.deepEqual(await bridge.fetchEakbSettings(), { ...DEFAULT_EAKB_SETTINGS });
  assert.deepEqual(await bridge.fetchEakbProposals('needs&review'), [PROPOSAL]);
  assert.deepEqual(await bridge.fetchEakbProposals('all'), []);
  assert.deepEqual(await bridge.createEakbProposalApi(createWithTier), receipt);
  assert.deepEqual(await bridge.createEakbProposalApi(createWithoutTier), receipt);
  assert.deepEqual(await bridge.createEakbProposalApi({ ...createWithoutTier, authority_tier: undefined }), receipt);
  assert.equal(requests.mock.callCount(), 8);
});

test('EAKB review exposes a 409 before the caller explicitly opts in to L0 override [AC:stage-a-web-console-ui#AC-4]', async (t) => {
  const firstInput = { decision: 'approve', review_note: 'Evidence checked' } as const;
  const overrideInput = { ...firstInput, allow_override_l0: true };
  const reviewed = { ...PROPOSAL, status: 'approved' };
  const goServerL0Error = 'EAKB request failed: http_409: [conflict] conflict with current resource state';
  const requests = mockFetch(t,
    { path: REVIEW_PATH, method: 'POST', body: firstInput, status: 409, reply: { code: 'l0_override_required', error: L0_ERROR } },
    { path: REVIEW_PATH, method: 'POST', body: firstInput, status: 409, reply: { code: 'l0_override_required', error: goServerL0Error } },
    { path: REVIEW_PATH, method: 'POST', body: overrideInput, reply: { proposal: reviewed } },
  );

  assert.deepEqual(await bridge.reviewEakbProposalApi(PROPOSAL_ID, firstInput), {
    ok: false, conflict409: true, error: L0_ERROR,
  });
  assert.deepEqual(await bridge.reviewEakbProposalApi(PROPOSAL_ID, firstInput), {
    ok: false, conflict409: true, error: goServerL0Error,
  });
  assert.equal(requests.mock.callCount(), 2);
  assert.deepEqual(await bridge.reviewEakbProposalApi(PROPOSAL_ID, overrideInput), { ok: true, proposal: reviewed });
  assert.equal(requests.mock.callCount(), 3);
});

test('EAKB review distinguishes permission errors, generic 409 conflicts and body-less 409 responses from L0 conflicts [AC:stage-a-web-console-ui#AC-4]', async (t) => {
  const input = { decision: 'reject', allow_override_l0: false } as const;
  const mergedError = 'EAKB request failed: http_409: [conflict] proposal already merged';
  const requests = mockFetch(t,
    { path: REVIEW_PATH, method: 'POST', body: input, status: 403, reply: { error: 'admin_required' } },
    { path: REVIEW_PATH, method: 'POST', body: input, status: 409 },
    { path: REVIEW_PATH, method: 'POST', body: input, status: 409, reply: { error: mergedError } },
    { path: REVIEW_PATH, method: 'POST', body: input, status: 502, reply: {} },
  );

  assert.deepEqual(await bridge.reviewEakbProposalApi(PROPOSAL_ID, input), {
    ok: false, conflict409: false, error: 'admin_required',
  });
  assert.deepEqual(await bridge.reviewEakbProposalApi(PROPOSAL_ID, input), {
    ok: false, conflict409: false, error: 'HTTP 409',
  });
  assert.deepEqual(await bridge.reviewEakbProposalApi(PROPOSAL_ID, input), {
    ok: false, conflict409: false, error: mergedError,
  });
  assert.deepEqual(await bridge.reviewEakbProposalApi(PROPOSAL_ID, input), {
    ok: false, conflict409: false, error: 'HTTP 502',
  });
  assert.equal(requests.mock.callCount(), 4);
});

test('EAKB review requires a proposal in a successful response [AC:stage-a-web-console-ui#AC-4]', async (t) => {
  const input = { decision: 'approve' } as const;
  const requests = mockFetch(t,
    { path: REVIEW_PATH, method: 'POST', body: input, reply: {} },
    { path: REVIEW_PATH, method: 'POST', body: input, reply: { proposal: { status: 'approved' } } },
  );

  await assert.rejects(bridge.reviewEakbProposalApi(PROPOSAL_ID, input), /expected proposal/);
  await assert.rejects(bridge.reviewEakbProposalApi(PROPOSAL_ID, input), /expected proposal/);
  assert.equal(requests.mock.callCount(), 2);
});

test('the distillation bridge posts the knowledge bundle and retains proposal and deduplication status [AC:stage-a-web-console-ui#AC-3]', async (t) => {
  const input = { bundle: BUNDLE, corpusId: PROPOSAL.corpus_id, title: PROPOSAL.title, channelId: CHANNEL_ID };
  const receipt = { applied: true, proposal: PROPOSAL, deduped: true };
  const fallback = { applied: false, fallbackReason: 'unconfigured' };
  const requests = mockFetch(t,
    { path: '/api/eakb/distill', method: 'POST', body: input, status: 201, reply: receipt },
    { path: '/api/eakb/distill', method: 'POST', body: { bundle: BUNDLE }, reply: fallback },
  );

  assert.deepEqual(await bridge.distillBundleToEakbApi(input), receipt);
  assert.deepEqual(await bridge.distillBundleToEakbApi({ bundle: BUNDLE }), fallback);
  assert.equal(requests.mock.callCount(), 2);
});

test('EAKB search retains scored excerpts and normalizes absent or malformed hits [AC:stage-a-web-console-ui#AC-4]', async (t) => {
  const query = '核查 & evidence';
  const scored = { title: PROPOSAL.title, snippet: 'Source verified', score: 0.92, section_path: 'Sources' };
  const result = { status: 'ok', hits: [scored] };
  const requests = mockFetch(t,
    { path: '/api/eakb/search', method: 'POST', body: { query, limit: 12 }, reply: result },
    { path: '/api/eakb/search', method: 'POST', body: { query }, reply: { status: 'ok' } },
    { path: '/api/eakb/search', method: 'POST', body: { query }, reply: { status: 'ok', hits: {} } },
  );

  assert.deepEqual(await bridge.searchEakbApi(query, 12), result);
  assert.deepEqual(await bridge.searchEakbApi(query), { status: 'ok', hits: [] });
  assert.deepEqual(await bridge.searchEakbApi(query), { status: 'ok', hits: [] });
  assert.equal(requests.mock.callCount(), 3);
});
