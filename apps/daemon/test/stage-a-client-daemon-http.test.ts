import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import {
  AuthStore,
  RawAgentRuntime,
  channelContextGraphId,
  createImChannelService,
  httpStatusFromError
} from '@ppeng/agent-core';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { createDaemonApp } from '../dist/app.js';
import {
  EAKB_SETTINGS_PATH,
  eakbPayloadContainsSecret,
  eakbSettingsToDraft,
  eakbTextContainsSecret,
  prepareEakbSave
} from '../../web-console/lib/eakb.ts';
import {
  addContextGraphNodeApi,
  buildThreeSystemHealthSummary,
  createEakbProposalApi,
  createImChannel,
  distillBundleToEakbApi,
  exportContextGraphBundleApi,
  fetchContextGraphHealth,
  fetchContextGraphNodes,
  fetchEakbHealth,
  fetchEakbProposals,
  fetchEakbSettings,
  fetchImChannels,
  fetchImEventsPage,
  fetchImMemories,
  fetchImTriage,
  filterChannelsByKind,
  filterProposalsByStatus,
  forkContextGraphApi,
  listConflictedNodes,
  mergeContextGraphApi,
  postImEvent,
  queryContextGraphTimelineApi,
  resolveContextGraphConflictApi,
  reviewEakbProposalApi,
  searchEakbApi,
  updateImChannelStatus,
  upsertImMemory
} from '../../web-console/lib/stage-a-bridge.ts';

const CG_TOKEN = 'stage-a-cg-secret-must-not-leak';
const EAKB_API_KEY = 'stage-a-eakb-secret-must-not-leak';

const idleAdapter = {
  name: 'stage-a-client-daemon-http',
  async runTurn() {
    return { stopReason: 'end' as const, assistantParts: [] };
  },
  async summarizeMessages() {
    return '';
  }
};

interface MockCgNode {
  id: string;
  graphId: string;
  seq: number;
  turn: number;
  kind: string;
  role: string;
  scope: string;
  tier: string;
  content: string;
  summary: string;
  stub: string;
  salience: number;
  status: 'active' | 'superseded' | 'retracted';
  resourceKey: string | null;
  version: number;
  supersededBy: string | null;
  metadata: Record<string, unknown>;
  authorId: string | null;
  authority: string;
  aclScopes: string[];
  validFrom: string;
  validTo: string | null;
  recordedAt: string;
  invalidatedAt: string | null;
  evidenceRefs: Array<{ kind: string; ref: string; digest?: string; label?: string }>;
  createdAt: string;
  updatedAt: string;
}

interface MockCgEdge {
  id: string;
  graphId: string;
  sourceId: string;
  targetId: string;
  kind: 'depends_on' | 'supersedes' | 'conflicts_with';
  weight: number;
  metadata: Record<string, unknown>;
  createdAt: string;
}

interface MockGraph {
  id: string;
  name: string;
  nodes: MockCgNode[];
  edges: MockCgEdge[];
}

interface MockProposal {
  proposal_id: string;
  corpus_id: string;
  target_doc_id?: string;
  title: string;
  authority_tier: string;
  content: string;
  evidence_refs: Array<Record<string, unknown>>;
  source_graph_id?: string;
  source_channel_id?: string;
  status: 'pending' | 'approved' | 'rejected';
  review_note?: string;
  created_at: string;
  updated_at: string;
  decided_at?: string;
}

interface MockDoc {
  doc_id: string;
  corpus_id: string;
  title: string;
  section_path: string;
  content: string;
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

async function startServer(
  server: Server,
  pending?: Set<Promise<void>>
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    async close() {
      if (pending) await Promise.allSettled([...pending]);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

interface MockUpstreamState {
  graphs: Map<string, MockGraph>;
  proposals: Map<string, MockProposal>;
  proposalsByIdem: Map<string, MockProposal>;
  approvedDocs: MockDoc[];
  protectedL0DocIds: Set<string>;
  createdGraphIds: string[];
  timelineRequests: Array<{ graphId: string; body: Record<string, unknown> }>;
  createdProposalBodies: Record<string, unknown>[];
  reviewRequests: Array<{ proposalId: string; body: Record<string, unknown> }>;
  searchRequests: Record<string, unknown>[];
  nodeSeq: number;
  edgeSeq: number;
  forkSeq: number;
  proposalSeq: number;
}

function respondJson(response: ServerResponse, statusCode: number, payload: unknown): void {
  response.statusCode = statusCode;
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify(payload));
}

function optTrimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function optString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function makeMockNode(graphId: string, body: Record<string, unknown>, idx: number): MockCgNode {
  const content = String(body.content ?? '');
  const recordedAt = '2026-04-01T00:05:00.000Z';
  return {
    id: optTrimmed(body.id) ?? `n${idx}`,
    graphId,
    seq: idx,
    turn: 1,
    kind: optString(body.kind) ?? 'fact',
    role: 'assistant',
    scope: 'global',
    tier: 'working_subgraph',
    content,
    summary: typeof body.summary === 'string' ? body.summary : content.slice(0, 80),
    stub: '',
    salience: 0.8,
    status: 'active',
    resourceKey: typeof body.resourceKey === 'string' ? body.resourceKey : null,
    version: 1,
    supersededBy: null,
    metadata: {},
    authorId: typeof body.authorId === 'string' ? body.authorId : null,
    authority: optString(body.authority) ?? 'agent_proposal',
    aclScopes: Array.isArray(body.aclScopes) ? (body.aclScopes as string[]) : [],
    validFrom: optString(body.validFrom) ?? '2026-04-01T00:00:00.000Z',
    validTo: null,
    recordedAt,
    invalidatedAt: null,
    evidenceRefs: Array.isArray(body.evidenceRefs)
      ? (body.evidenceRefs as Array<{ kind: string; ref: string; digest?: string; label?: string }>)
      : [],
    createdAt: recordedAt,
    updatedAt: recordedAt
  };
}

function handleCgCreateGraph(
  state: MockUpstreamState,
  body: Record<string, unknown>,
  response: ServerResponse
): void {
  const id = optTrimmed(body.id) ?? '';
  if (state.graphs.has(id)) {
    respondJson(response, 409, { error: { code: 'ALREADY_EXISTS', message: 'graph exists' } });
    return;
  }
  state.graphs.set(id, { id, name: optString(body.name) ?? 'graph', nodes: [], edges: [] });
  state.createdGraphIds.push(id);
  respondJson(response, 201, { ok: true, graph: { id } });
}

function matchesTimelineFilter(
  node: MockCgNode,
  resourceKey: string | undefined,
  asOfValidTime: string | undefined,
  asOfRecordedTime: string | undefined
): boolean {
  if (resourceKey && node.resourceKey !== resourceKey) return false;
  if (asOfValidTime && node.validFrom > asOfValidTime) return false;
  if (asOfRecordedTime && node.recordedAt > asOfRecordedTime) return false;
  return true;
}

function handleCgTimeline(
  state: MockUpstreamState,
  graph: MockGraph,
  body: Record<string, unknown>,
  response: ServerResponse
): void {
  state.timelineRequests.push({ graphId: graph.id, body });
  const resourceKey = optString(body.resourceKey);
  const asOfValidTime = optString(body.asOfValidTime);
  const asOfRecordedTime = optString(body.asOfRecordedTime);
  const entries = graph.nodes.filter((node) =>
    matchesTimelineFilter(node, resourceKey, asOfValidTime, asOfRecordedTime)
  );
  respondJson(response, 200, { ok: true, entries });
}

function handleCgFork(
  state: MockUpstreamState,
  graph: MockGraph,
  body: Record<string, unknown>,
  response: ServerResponse
): void {
  state.forkSeq += 1;
  const childGraphId = optTrimmed(body.childGraphId) ?? `${graph.id}_fork_${state.forkSeq}`;
  const nodeIdMap: Record<string, string> = {};
  const copiedNodes: MockCgNode[] = graph.nodes.map((node) => {
    state.nodeSeq += 1;
    const copyId = `${node.id}_fork_${state.nodeSeq}`;
    nodeIdMap[node.id] = copyId;
    return { ...node, id: copyId, graphId: childGraphId };
  });
  state.graphs.set(childGraphId, {
    id: childGraphId,
    name: optString(body.name) ?? `${graph.name}-fork`,
    nodes: copiedNodes,
    edges: []
  });
  respondJson(response, 200, {
    ok: true,
    childGraphId,
    nodeIdMap,
    copiedNodeIds: copiedNodes.map((n) => n.id)
  });
}

function recordMergeConflictEdges(
  state: MockUpstreamState,
  graph: MockGraph,
  rival: MockCgNode,
  mergedNode: MockCgNode,
  conflicts: MockCgEdge[],
  addedEdges: MockCgEdge[]
): void {
  const now = new Date().toISOString();
  state.edgeSeq += 1;
  const conflictEdge: MockCgEdge = {
    id: `edge-conflict-${state.edgeSeq}`,
    graphId: graph.id,
    sourceId: rival.id,
    targetId: mergedNode.id,
    kind: 'conflicts_with',
    weight: 1,
    metadata: { resourceKey: mergedNode.resourceKey },
    createdAt: now
  };
  graph.edges.push(conflictEdge);
  conflicts.push(conflictEdge);
  addedEdges.push(conflictEdge);

  // Also add a non-conflict edge to confirm daemon filters only conflicts_with.
  state.edgeSeq += 1;
  graph.edges.push({
    id: `edge-depends-${state.edgeSeq}`,
    graphId: graph.id,
    sourceId: rival.id,
    targetId: mergedNode.id,
    kind: 'depends_on',
    weight: 1,
    metadata: {},
    createdAt: now
  });
}

function activeRivalsForKey(graph: MockGraph, resourceKey: string | null): MockCgNode[] {
  if (resourceKey === null) return [];
  return graph.nodes.filter((existing) => existing.status === 'active' && existing.resourceKey === resourceKey);
}

function handleCgMerge(
  state: MockUpstreamState,
  graph: MockGraph,
  body: Record<string, unknown>,
  response: ServerResponse
): void {
  const source = state.graphs.get(optTrimmed(body.sourceGraphId) ?? '');
  if (!source) {
    respondJson(response, 404, { error: 'graph_not_found' });
    return;
  }
  const existingContents = new Set(graph.nodes.map((n) => n.content));
  const addedNodes: MockCgNode[] = [];
  const skippedNodeIds: string[] = [];
  const conflicts: MockCgEdge[] = [];
  const addedEdges: MockCgEdge[] = [];

  for (const srcNode of source.nodes) {
    if (existingContents.has(srcNode.content)) {
      skippedNodeIds.push(srcNode.id);
      continue;
    }
    state.nodeSeq += 1;
    const mergedNode: MockCgNode = { ...srcNode, id: `n${state.nodeSeq}`, graphId: graph.id, status: 'active' };
    const rivals = activeRivalsForKey(graph, mergedNode.resourceKey);
    graph.nodes.push(mergedNode);
    addedNodes.push(mergedNode);
    for (const rival of rivals) {
      recordMergeConflictEdges(state, graph, rival, mergedNode, conflicts, addedEdges);
    }
  }

  respondJson(response, 200, {
    ok: true,
    addedNodes,
    mergedNodeIds: addedNodes.map((n) => n.id),
    skippedNodeIds,
    conflicts,
    addedEdges
  });
}

function handleCgResolveConflict(
  state: MockUpstreamState,
  graph: MockGraph,
  body: Record<string, unknown>,
  response: ServerResponse
): void {
  const winner = graph.nodes.find((n) => n.id === body.winnerNodeId);
  const loser = graph.nodes.find((n) => n.id === body.loserNodeId);
  if (!winner || !loser) {
    respondJson(response, 404, { error: 'node_not_found' });
    return;
  }
  const now = new Date().toISOString();
  loser.status = 'superseded';
  loser.supersededBy = winner.id;
  loser.invalidatedAt = now;
  state.edgeSeq += 1;
  const supersedesEdge: MockCgEdge = {
    id: `edge-supersedes-${state.edgeSeq}`,
    graphId: graph.id,
    sourceId: winner.id,
    targetId: loser.id,
    kind: 'supersedes',
    weight: 1,
    metadata: {},
    createdAt: now
  };
  graph.edges.push(supersedesEdge);
  respondJson(response, 200, { ok: true, winner, loser, supersedesEdge });
}

function handleCgKnowledgeBundle(graph: MockGraph, response: ServerResponse): void {
  const activeNodes = graph.nodes.filter((n) => n.status === 'active');
  const items = activeNodes.map((n) => ({
    nodeId: n.id,
    content: n.content,
    summary: n.summary,
    kind: n.kind,
    authorId: n.authorId,
    authority: n.authority,
    evidenceRefs: n.evidenceRefs,
    dependsOn: [],
    validFrom: n.validFrom
  }));
  const markdown = `# Knowledge Bundle (${graph.id})\n\n${activeNodes.map((n) => `- ${n.content}`).join('\n')}`;
  respondJson(response, 200, {
    ok: true,
    graphId: graph.id,
    generatedAt: new Date().toISOString(),
    items,
    markdown
  });
}

function handleCgGraphRoute(
  state: MockUpstreamState,
  graph: MockGraph,
  tail: string,
  method: string,
  body: Record<string, unknown>,
  response: ServerResponse
): boolean {
  const routeKey = `${method} ${tail}`;
  if (routeKey === 'GET ') {
    respondJson(response, 200, { ok: true, nodes: graph.nodes, edges: graph.edges });
    return true;
  }
  if (routeKey === 'GET nodes') {
    // Omit inline `conflicts` so daemon exercises active conflict edge lookup against GET /v1/graphs/:id.
    respondJson(response, 200, { ok: true, nodes: graph.nodes });
    return true;
  }
  if (routeKey === 'POST nodes') {
    state.nodeSeq += 1;
    const node = makeMockNode(graph.id, body, state.nodeSeq);
    graph.nodes.push(node);
    respondJson(response, 200, { ok: true, node });
    return true;
  }
  if (routeKey === 'POST timeline') { handleCgTimeline(state, graph, body, response); return true; }
  if (routeKey === 'POST fork') { handleCgFork(state, graph, body, response); return true; }
  if (routeKey === 'POST merge') { handleCgMerge(state, graph, body, response); return true; }
  if (routeKey === 'POST conflicts/resolve') { handleCgResolveConflict(state, graph, body, response); return true; }
  if (routeKey === 'POST knowledge-bundle') { handleCgKnowledgeBundle(graph, response); return true; }
  return false;
}

function handleCgRequest(
  state: MockUpstreamState,
  path: string,
  method: string,
  body: Record<string, unknown>,
  request: IncomingMessage,
  response: ServerResponse
): boolean {
  if (path === '/health' && method === 'GET') {
    assert.equal(request.headers.authorization, `Bearer ${CG_TOKEN}`);
    respondJson(response, 200, { ok: true, service: 'context-graph', version: '0.3.0' });
    return true;
  }
  if (path === '/v1/graphs' && method === 'POST') {
    assert.equal(request.headers.authorization, `Bearer ${CG_TOKEN}`);
    handleCgCreateGraph(state, body, response);
    return true;
  }
  const cgMatch = path.match(/^\/v1\/graphs\/([^/]+)(?:\/(.*))?$/);
  if (!cgMatch) return false;
  assert.equal(request.headers.authorization, `Bearer ${CG_TOKEN}`);
  const graph = state.graphs.get(decodeURIComponent(cgMatch[1]!));
  if (!graph) {
    respondJson(response, 404, { error: 'graph_not_found' });
    return true;
  }
  return handleCgGraphRoute(state, graph, cgMatch[2] ?? '', method, body, response);
}

function buildMockProposal(id: string, body: Record<string, unknown>): MockProposal {
  const now = new Date().toISOString();
  const targetDocId = optString(body.target_doc_id);
  const sourceGraphId = optString(body.source_graph_id);
  const sourceChannelId = optString(body.source_channel_id);
  return {
    proposal_id: id,
    corpus_id: String(body.corpus_id ?? ''),
    ...(targetDocId ? { target_doc_id: targetDocId } : {}),
    title: String(body.title ?? ''),
    authority_tier: String(body.authority_tier ?? ''),
    content: String(body.content ?? ''),
    evidence_refs: Array.isArray(body.evidence_refs) ? (body.evidence_refs as Array<Record<string, unknown>>) : [],
    ...(sourceGraphId ? { source_graph_id: sourceGraphId } : {}),
    ...(sourceChannelId ? { source_channel_id: sourceChannelId } : {}),
    status: 'pending',
    created_at: now,
    updated_at: now
  };
}

function handleEakbCreateProposal(
  state: MockUpstreamState,
  body: Record<string, unknown>,
  response: ServerResponse
): void {
  state.createdProposalBodies.push(body);
  const idemKey = optTrimmed(body.idempotency_key);
  if (idemKey && state.proposalsByIdem.has(idemKey)) {
    respondJson(response, 200, { proposal: state.proposalsByIdem.get(idemKey), deduped: true });
    return;
  }
  state.proposalSeq += 1;
  const proposal = buildMockProposal(`pr-${state.proposalSeq}`, body);
  state.proposals.set(proposal.proposal_id, proposal);
  if (idemKey) state.proposalsByIdem.set(idemKey, proposal);
  respondJson(response, 201, { proposal, deduped: false });
}

function handleEakbListProposals(
  state: MockUpstreamState,
  url: URL,
  response: ServerResponse
): void {
  const statusFilter = url.searchParams.get('status');
  const corpusFilter = url.searchParams.get('corpus_id');
  const limitRaw = url.searchParams.get('limit');
  let list = [...state.proposals.values()];
  if (statusFilter) list = list.filter((p) => p.status === statusFilter);
  if (corpusFilter) list = list.filter((p) => p.corpus_id === corpusFilter);
  if (limitRaw) list = list.slice(0, Number(limitRaw));
  respondJson(response, 200, { proposals: list });
}

function requiresL0Override(
  state: MockUpstreamState,
  proposal: MockProposal,
  decision: string,
  body: Record<string, unknown>
): boolean {
  if (decision !== 'approve' || body.allow_override_l0 === true) return false;
  return Boolean(proposal.target_doc_id && state.protectedL0DocIds.has(proposal.target_doc_id));
}

function handleEakbReviewProposal(
  state: MockUpstreamState,
  proposalId: string,
  body: Record<string, unknown>,
  response: ServerResponse
): void {
  state.reviewRequests.push({ proposalId, body });
  const proposal = state.proposals.get(proposalId);
  if (!proposal) {
    respondJson(response, 404, { error: 'proposal_not_found' });
    return;
  }
  if (proposal.status !== 'pending') {
    respondJson(response, 409, { code: 'conflict', message: 'Proposal already decided' });
    return;
  }
  const decision = String(body.decision ?? '');
  if (requiresL0Override(state, proposal, decision, body)) {
    respondJson(response, 409, {
      code: 'l0_override_required',
      message: `L0 doc protected (${EAKB_API_KEY})`,
      request_id: 'req-l0-409'
    });
    return;
  }
  proposal.status = decision === 'approve' ? 'approved' : 'rejected';
  if (typeof body.review_note === 'string') proposal.review_note = body.review_note;
  proposal.decided_at = new Date().toISOString();
  proposal.updated_at = proposal.decided_at;
  if (proposal.status === 'approved') {
    state.approvedDocs.push({
      doc_id: proposal.target_doc_id ?? `doc-${proposal.proposal_id}`,
      corpus_id: proposal.corpus_id,
      title: proposal.title,
      section_path: 'Deploy Region',
      content: proposal.content
    });
  }
  respondJson(response, 200, { proposal });
}

function handleEakbSearch(
  state: MockUpstreamState,
  body: Record<string, unknown>,
  response: ServerResponse
): void {
  state.searchRequests.push(body);
  const query = String(body.query ?? '').toLowerCase();
  const limit = typeof body.limit === 'number' && Number.isFinite(body.limit) ? body.limit : 10;
  const hits = state.approvedDocs
    .filter((doc) => doc.content.toLowerCase().includes(query) || doc.title.toLowerCase().includes(query))
    .slice(0, limit)
    .map((doc) => ({
      title: doc.title,
      section_path: doc.section_path,
      snippet: `${doc.content} (echo ${EAKB_API_KEY})`,
      score: 0.96,
      span_ref: { corpus_id: doc.corpus_id, doc_id: doc.doc_id }
    }));
  respondJson(response, 200, { status: 'ok', hits });
}

function handleEakbRequest(
  state: MockUpstreamState,
  url: URL,
  method: string,
  body: Record<string, unknown>,
  request: IncomingMessage,
  response: ServerResponse
): boolean {
  const path = url.pathname;
  if (path === '/healthz' && method === 'GET') {
    assert.equal(request.headers['x-api-key'], EAKB_API_KEY);
    // Intentionally echo the API key to prove daemon redaction holds end-to-end.
    respondJson(response, 200, { status: `ok ${EAKB_API_KEY}` });
    return true;
  }
  if (path === '/v1/proposals' && method === 'POST') {
    assert.equal(request.headers['x-api-key'], EAKB_API_KEY);
    handleEakbCreateProposal(state, body, response);
    return true;
  }
  if (path === '/v1/proposals' && method === 'GET') {
    assert.equal(request.headers['x-api-key'], EAKB_API_KEY);
    handleEakbListProposals(state, url, response);
    return true;
  }
  const reviewMatch = path.match(/^\/v1\/proposals\/([^/]+)\/review$/);
  if (reviewMatch && method === 'POST') {
    assert.equal(request.headers['x-api-key'], EAKB_API_KEY);
    handleEakbReviewProposal(state, decodeURIComponent(reviewMatch[1]!), body, response);
    return true;
  }
  if (path === '/v1/search/hybrid' && method === 'POST') {
    assert.equal(request.headers['x-api-key'], EAKB_API_KEY);
    handleEakbSearch(state, body, response);
    return true;
  }
  return false;
}

async function dispatchMockUpstream(
  state: MockUpstreamState,
  request: IncomingMessage,
  response: ServerResponse
): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  const method = request.method ?? 'GET';
  const body = method === 'GET' ? {} : ((await readJsonBody(request)) as Record<string, unknown>);
  if (handleCgRequest(state, url.pathname, method, body, request, response)) return;
  if (handleEakbRequest(state, url, method, body, request, response)) return;
  respondJson(response, 404, { error: 'not_found', path: url.pathname });
}

function createMockUpstream() {
  const state: MockUpstreamState = {
    graphs: new Map<string, MockGraph>(),
    proposals: new Map<string, MockProposal>(),
    proposalsByIdem: new Map<string, MockProposal>(),
    approvedDocs: [],
    protectedL0DocIds: new Set(['doc-l0-deploy']),
    createdGraphIds: [],
    timelineRequests: [],
    createdProposalBodies: [],
    reviewRequests: [],
    searchRequests: [],
    nodeSeq: 0,
    edgeSeq: 0,
    forkSeq: 0,
    proposalSeq: 0
  };

  const pending = new Set<Promise<void>>();
  const server = createServer((request, response) => {
    const task = dispatchMockUpstream(state, request, response);
    pending.add(task);
    void task.finally(() => pending.delete(task));
  });

  return {
    server,
    pending,
    createdGraphIds: state.createdGraphIds,
    timelineRequests: state.timelineRequests,
    createdProposalBodies: state.createdProposalBodies,
    reviewRequests: state.reviewRequests,
    searchRequests: state.searchRequests
  };
}

test(
  'Stage A real web-console client closed loop against real createDaemonApp HTTP server [AC:stage-a-web-console-ui#AC-1] [AC:stage-a-web-console-ui#AC-2] [AC:stage-a-web-console-ui#AC-3] [AC:stage-a-web-console-ui#AC-4]',
  async (t) => {
    const dir = createTempDir(t, 'stage-a-client-daemon-');
    const mockUpstream = createMockUpstream();
    const upstream = await startServer(mockUpstream.server, mockUpstream.pending);

    const runtime = new RawAgentRuntime({
      repoRoot: dir,
      stateDir: join(dir, 'state'),
      modelAdapter: idleAdapter
    });
    const authStore = new AuthStore(runtime.store.db);
    const daemonToken = `stage-a-token-${randomBytes(8).toString('hex')}`;
    const env: NodeJS.ProcessEnv = {
      RAW_AGENT_AUTH_TOKEN: daemonToken,
      CONTEXT_GRAPH_URL: upstream.baseUrl,
      CONTEXT_GRAPH_TOKEN: CG_TOKEN,
      EAKB_BASE_URL: upstream.baseUrl,
      EAKB_API_KEY: EAKB_API_KEY
    };
    const app = createDaemonApp({
      runtime,
      authStore,
      env,
      repoRoot: dir,
      config: { storageCtx: {}, domainsMounted: [] },
      pkgName: 'stage-a-client-daemon-http-test',
      pkgVersion: '0.0.0',
      readBody: readJsonBody,
      readBodyLimit: 2_000_000
    });

    const daemonPending = new Set<Promise<void>>();
    const daemonServer = createServer((request, response) => {
      const task = (async () => {
        try {
          if (!(await app.handle(request, response))) {
            response.statusCode = 404;
            response.setHeader('content-type', 'application/json');
            response.end(JSON.stringify({ error: 'not_found' }));
          }
        } catch (error: unknown) {
          response.statusCode = httpStatusFromError(error);
          response.setHeader('content-type', 'application/json');
          response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
        }
      })();
      daemonPending.add(task);
      void task.finally(() => daemonPending.delete(task));
    });
    const daemon = await startServer(daemonServer, daemonPending);

    const originalFetch = globalThis.fetch;
    const observedCalls: Array<{ method: string; path: string; status: number }> = [];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      if (typeof input === 'string' && input.startsWith('/api/')) {
        const headers = new Headers(init?.headers);
        headers.set('authorization', `Bearer ${daemonToken}`);
        headers.set('x-ppeng-lab', '1');
        const response = await originalFetch(`${daemon.baseUrl}${input}`, { ...init, headers });
        observedCalls.push({
          method: (init?.method ?? 'GET').toUpperCase(),
          path: input,
          status: response.status
        });
        return response;
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    t.after(async () => {
      globalThis.fetch = originalFetch;
      await daemon.close();
      await upstream.close();
      await runtime.destroy();
    });

    // Verify production daemon bearer auth is actively enforced before client calls.
    const unauth = await originalFetch(`${daemon.baseUrl}/api/im/channels`);
    assert.equal(unauth.status, 401);

    // Shared loop artifacts carried from AC-1 -> AC-2 -> AC-3 -> AC-4.
    let bbsChannelId = '';
    let bbsGraphId = '';
    let exportedBundle: Awaited<ReturnType<typeof exportContextGraphBundleApi>> | undefined;

    await t.test('AC-1: EAKB settings save, disabled warn vs enabled ok health, and zero secret leakage [AC:stage-a-web-console-ui#AC-1]', async () => {
      const initialSettings = await fetchEakbSettings();
      const savedDraft = eakbSettingsToDraft(initialSettings);

      // Client-side validation rejects invalid URL before PATCH is sent.
      const invalidPlan = prepareEakbSave(
        { ...savedDraft, baseUrl: 'ftp://invalid.local/eakb' },
        savedDraft,
        { invalidBaseUrl: 'invalid url' }
      );
      assert.equal(invalidPlan.ok, false);

      // First save EAKB disabled with l2_agent_draft, then update to l1_verified_agent so both
      // transitions genuinely traverse PATCH /api/eakb/settings -> SQLite KV -> GET /api/eakb/settings.
      const draftTierDraft = {
        ...savedDraft,
        enabled: false,
        baseUrl: upstream.baseUrl,
        defaultCorpusId: 'corp-stage-a',
        defaultAuthorityTier: 'l2_agent_draft' as const,
        timeoutMs: '4500'
      };
      const draftTierPlan = prepareEakbSave(draftTierDraft, savedDraft, { invalidBaseUrl: 'invalid url' });
      assert.equal(draftTierPlan.ok, true);
      assert.equal(draftTierPlan.patch.defaultAuthorityTier, 'l2_agent_draft');

      const patchDraftTierRes = await fetch(EAKB_SETTINGS_PATH, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(draftTierPlan.patch)
      });
      assert.equal(patchDraftTierRes.status, 200);
      const afterDraftTier = await fetchEakbSettings();
      assert.equal(afterDraftTier.enabled, false);
      assert.equal(afterDraftTier.defaultAuthorityTier, 'l2_agent_draft');

      const l2SavedDraft = eakbSettingsToDraft(afterDraftTier);
      const disablePlan = prepareEakbSave(
        { ...l2SavedDraft, defaultAuthorityTier: 'l1_verified_agent' },
        l2SavedDraft,
        { invalidBaseUrl: 'invalid url' }
      );
      assert.equal(disablePlan.ok, true);
      assert.equal(disablePlan.patch.defaultAuthorityTier, 'l1_verified_agent');

      const patchDisableRes = await fetch(EAKB_SETTINGS_PATH, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(disablePlan.patch)
      });
      assert.equal(patchDisableRes.status, 200);
      const patchDisableText = await patchDisableRes.text();
      assert.equal(eakbTextContainsSecret(patchDisableText, [EAKB_API_KEY]), false);
      const patchDisableBody = JSON.parse(patchDisableText) as Record<string, unknown>;
      assert.equal(eakbPayloadContainsSecret(patchDisableBody), false);

      const persistedDisabled = await fetchEakbSettings();
      assert.equal(persistedDisabled.enabled, false);
      assert.equal(persistedDisabled.defaultCorpusId, 'corp-stage-a');
      assert.equal(persistedDisabled.defaultAuthorityTier, 'l1_verified_agent');
      assert.equal(persistedDisabled.timeoutMs, 4500);
      assert.equal(persistedDisabled.baseUrl, upstream.baseUrl);

      const [cgHealth, eakbDisabledHealth] = await Promise.all([
        fetchContextGraphHealth(),
        fetchEakbHealth()
      ]);
      assert.equal(eakbDisabledHealth.configured, true);
      assert.equal(eakbDisabledHealth.enabled, false);
      assert.equal(eakbDisabledHealth.endpointHost, new URL(upstream.baseUrl).host);
      assert.equal(eakbPayloadContainsSecret(eakbDisabledHealth), false);
      assert.equal(eakbTextContainsSecret(JSON.stringify(eakbDisabledHealth), [EAKB_API_KEY]), false);

      const disabledSummary = buildThreeSystemHealthSummary({
        channels: [],
        triage: [],
        cgHealth,
        eakbHealth: eakbDisabledHealth
      });
      assert.equal(disabledSummary.eakb.level, 'warn');
      assert.equal(disabledSummary.eakb.disabled, true);

      // Re-enable EAKB via real PATCH /api/eakb/settings.
      const disabledSavedDraft = eakbSettingsToDraft(persistedDisabled);
      const enablePlan = prepareEakbSave(
        { ...disabledSavedDraft, enabled: true },
        disabledSavedDraft,
        { invalidBaseUrl: 'invalid url' }
      );
      assert.equal(enablePlan.ok, true);
      const patchEnableRes = await fetch(EAKB_SETTINGS_PATH, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(enablePlan.patch)
      });
      assert.equal(patchEnableRes.status, 200);
      const patchEnableText = await patchEnableRes.text();
      assert.equal(eakbTextContainsSecret(patchEnableText, [EAKB_API_KEY]), false);

      const eakbEnabledHealth = await fetchEakbHealth();
      assert.equal(eakbEnabledHealth.configured, true);
      assert.equal(eakbEnabledHealth.enabled, true);
      assert.equal(eakbEnabledHealth.reachable, true);
      assert.equal(eakbPayloadContainsSecret(eakbEnabledHealth), false);
      assert.equal(eakbTextContainsSecret(JSON.stringify(eakbEnabledHealth), [EAKB_API_KEY]), false);

      const enabledSummary = buildThreeSystemHealthSummary({
        channels: [],
        triage: [],
        cgHealth,
        eakbHealth: eakbEnabledHealth
      });
      assert.equal(enabledSummary.eakb.level, 'ok');
      assert.equal(enabledSummary.eakb.disabled, undefined);
      assert.equal(enabledSummary.contextGraph.level, 'ok');
    });

    await t.test('AC-2: IM channels (dm/group/bbs_topic/thread), event dedupe & pagination, shared memories, topic resolution, and triage [AC:stage-a-web-console-ui#AC-2]', async () => {
      const dm = await createImChannel({
        kind: 'dm',
        title: 'Direct DM',
        participantIds: ['peer-dm']
      });
      const group = await createImChannel({
        kind: 'group',
        title: 'Release Squad',
        participantIds: ['peer-a', { id: 'bot-b', kind: 'bot' }]
      });
      const bbs = await createImChannel({
        kind: 'bbs_topic',
        title: 'Deploy Region RFC'
      });
      const thread = await createImChannel({
        kind: 'thread',
        title: 'EU Fallback Thread',
        parentChannelId: bbs.id
      });

      assert.equal(dm.kind, 'dm');
      assert.equal(group.kind, 'group');
      assert.equal(bbs.kind, 'bbs_topic');
      assert.equal(bbs.contextGraphId, channelContextGraphId(bbs.id));
      assert.equal(thread.kind, 'thread');
      assert.equal(thread.parentChannelId, bbs.id);

      bbsChannelId = bbs.id;
      bbsGraphId = bbs.contextGraphId!;

      const allChannels = await fetchImChannels();
      assert.equal(allChannels.length, 4);
      assert.deepEqual(filterChannelsByKind(allChannels, 'thread').map((c) => c.id), [thread.id]);
      const bbsOnly = await fetchImChannels('bbs_topic');
      assert.deepEqual(bbsOnly.map((c) => c.id), [bbs.id]);

      // Post event (HTTP 201) and verify idempotent dedupe (HTTP 200).
      const beforePostIndex = observedCalls.length;
      const firstPost = await postImEvent(bbs.id, {
        body: 'Approve deploy region us-west-2',
        kind: 'approval_request',
        idempotencyKey: 'rfc-approve-1'
      });
      const dupPost = await postImEvent(bbs.id, {
        body: 'Approve deploy region us-west-2',
        kind: 'approval_request',
        idempotencyKey: 'rfc-approve-1'
      });
      assert.equal(firstPost.deduped, false);
      assert.equal(firstPost.event.seq, 1);
      assert.equal(dupPost.deduped, true);
      assert.equal(dupPost.event.id, firstPost.event.id);
      assert.equal(observedCalls[beforePostIndex]?.status, 201);
      assert.equal(observedCalls[beforePostIndex + 1]?.status, 200);

      // Incremental pagination on bbs_topic as new events arrive.
      const secondPost = await postImEvent(bbs.id, { body: 'Confirmed by SRE', kind: 'text' });
      assert.equal(secondPost.event.seq, 2);
      const bbsPage1 = await fetchImEventsPage(bbs.id, 0);
      assert.deepEqual(bbsPage1.events.map((e) => e.seq), [1, 2]);
      assert.equal(bbsPage1.nextSeq, 2);
      assert.equal(bbsPage1.hasMore, false);

      const thirdPost = await postImEvent(bbs.id, { body: 'Ready for Context Graph sync', kind: 'text' });
      assert.equal(thirdPost.event.seq, 3);
      const bbsPage2 = await fetchImEventsPage(bbs.id, bbsPage1.nextSeq);
      assert.deepEqual(bbsPage2.events.map((e) => e.seq), [3]);
      assert.equal(bbsPage2.nextSeq, 3);
      assert.equal(bbsPage2.hasMore, false);

      // Multi-page pagination (hasMore: true -> hasMore: false) across >100 events in group channel.
      const imService = createImChannelService(runtime.store);
      for (let i = 1; i <= 102; i += 1) {
        imService.postEvent('local', group.id, { body: `group-msg-${i}`, kind: 'text' });
      }
      const groupPage1 = await fetchImEventsPage(group.id, 0);
      assert.equal(groupPage1.events.length, 100);
      assert.equal(groupPage1.nextSeq, 100);
      assert.equal(groupPage1.hasMore, true);
      const groupPage2 = await fetchImEventsPage(group.id, groupPage1.nextSeq);
      assert.equal(groupPage2.events.length, 2);
      assert.deepEqual(groupPage2.events.map((e) => e.seq), [101, 102]);
      assert.equal(groupPage2.nextSeq, 102);
      assert.equal(groupPage2.hasMore, false);

      // Shared memories upsert and readback.
      const channelMem = await upsertImMemory(bbs.id, {
        scopeKind: 'channel',
        key: 'deploy-region',
        value: 'us-west-2'
      });
      const globalMem = await upsertImMemory(bbs.id, {
        scopeKind: 'global',
        key: 'approval-policy',
        value: 'two-reviewers'
      });
      assert.equal(channelMem.key, 'deploy-region');
      assert.equal(globalMem.scopeKind, 'global');
      const memories = await fetchImMemories(bbs.id);
      assert.equal(memories.some((m) => m.key === 'deploy-region' && m.value === 'us-west-2'), true);
      assert.equal(memories.some((m) => m.key === 'approval-policy' && m.value === 'two-reviewers'), true);

      // Resolve BBS topic with accepted event.
      const resolvedBbs = await updateImChannelStatus(bbs.id, 'resolved', secondPost.event.id);
      assert.equal(resolvedBbs.topicStatus, 'resolved');
      assert.equal(resolvedBbs.acceptedEventId, secondPost.event.id);

      // Triage lists unread approval_request at highest priority.
      const triage = await fetchImTriage();
      assert.equal(triage.length > 0, true);
      assert.equal(triage[0]?.channelId, bbs.id);
      assert.equal(triage[0]?.reason, 'approval_request');
      assert.equal(triage[0]?.priority, 400);
    });

    await t.test('AC-3: Context Graph autoCreate retry, bi-temporal timeline, fork/merge conflicts, conflict resolution, and bundle export [AC:stage-a-web-console-ui#AC-3]', async () => {
      const cgHealth = await fetchContextGraphHealth();
      assert.equal(cgHealth.configured, true);
      assert.equal(cgHealth.reachable, true);
      assert.equal(cgHealth.version, '0.3.0');

      // Before creation: 404 maps to applied: false without throwing.
      const beforeCreate = await fetchContextGraphNodes(bbsGraphId);
      assert.equal(beforeCreate.applied, false);
      assert.equal(beforeCreate.fallbackReason, 'graph_not_found');
      assert.deepEqual(beforeCreate.nodes, []);

      // First addContextGraphNodeApi exercises real 404 -> autoCreate: true retry.
      const callCountBeforeAdd = observedCalls.length;
      const addedPrimary = await addContextGraphNodeApi(bbsGraphId, {
        kind: 'fact',
        content: 'Deploy target is us-west-2',
        summary: 'Primary deploy region',
        resourceKey: 'deploy.region',
        authority: 'agent_proposal',
        evidenceRefs: [{ kind: 'url', ref: 'https://rfc.example/deploy', label: 'RFC-42' }]
      });
      assert.equal(addedPrimary.applied, true);
      assert.ok(addedPrimary.node?.id);
      const primaryNodeId = addedPrimary.node!.id;
      const nodePostCalls = observedCalls
        .slice(callCountBeforeAdd)
        .filter((call) => call.method === 'POST' && call.path === `/api/context-graph/graphs/${encodeURIComponent(bbsGraphId)}/nodes`);
      assert.deepEqual(nodePostCalls.map((call) => call.status), [404, 200]);
      assert.equal(mockUpstream.createdGraphIds.includes(bbsGraphId), true);

      // Bi-temporal timeline query sends BOTH asOfValidTime and asOfRecordedTime and returns validFrom/recordedAt.
      const asOfValidTime = '2026-04-15T12:00:00.000Z';
      const asOfRecordedTime = '2026-04-16T00:00:00.000Z';
      const timeline = await queryContextGraphTimelineApi(bbsGraphId, {
        asOfValidTime,
        asOfRecordedTime,
        resourceKey: 'deploy.region'
      });
      assert.equal(timeline.applied, true);
      assert.equal(timeline.entries.length, 1);
      assert.equal(timeline.entries[0]?.id, primaryNodeId);
      assert.equal(timeline.entries[0]?.validFrom, '2026-04-01T00:00:00.000Z');
      assert.equal(timeline.entries[0]?.recordedAt, '2026-04-01T00:05:00.000Z');
      assert.equal(mockUpstream.timelineRequests.length, 1);
      assert.equal(mockUpstream.timelineRequests[0]?.body.asOfValidTime, asOfValidTime);
      assert.equal(mockUpstream.timelineRequests[0]?.body.asOfRecordedTime, asOfRecordedTime);
      assert.equal(mockUpstream.timelineRequests[0]?.body.resourceKey, 'deploy.region');

      // Fork, add competing fact on same resourceKey, merge back -> returns conflicts_with edge.
      const forked = await forkContextGraphApi(bbsGraphId, 'eu-proposal');
      assert.equal(forked.applied, true);
      assert.ok(forked.childGraphId);
      const childGraphId = forked.childGraphId!;

      const addedForkCompeting = await addContextGraphNodeApi(childGraphId, {
        kind: 'fact',
        content: 'Deploy target is eu-central-1',
        summary: 'Competing EU region',
        resourceKey: 'deploy.region',
        authority: 'agent_proposal'
      });
      assert.equal(addedForkCompeting.applied, true);

      const merged = await mergeContextGraphApi(bbsGraphId, childGraphId);
      assert.equal(merged.applied, true);
      assert.equal(merged.conflicts?.length, 1);
      const conflictEdge = merged.conflicts![0]!;
      assert.equal(conflictEdge.kind, 'conflicts_with');
      assert.equal(conflictEdge.sourceId, primaryNodeId);
      const competingNodeId = conflictEdge.targetId;
      assert.notEqual(competingNodeId, primaryNodeId);

      // fetchContextGraphNodes surfaces active conflict edges and listConflictedNodes identifies the active pair.
      const nodesWithConflict = await fetchContextGraphNodes(bbsGraphId);
      assert.equal(nodesWithConflict.applied, true);
      assert.equal(nodesWithConflict.conflicts?.length, 1);
      const conflictedPair = listConflictedNodes(nodesWithConflict.nodes, nodesWithConflict.conflicts);
      assert.deepEqual(
        conflictedPair.map((node) => node.id).sort(),
        [primaryNodeId, competingNodeId].sort()
      );

      // Resolve conflict -> loser becomes superseded and next fetchContextGraphNodes clears active conflicts.
      const resolved = await resolveContextGraphConflictApi(bbsGraphId, primaryNodeId, competingNodeId);
      assert.equal(resolved.applied, true);
      assert.equal(resolved.winner?.id, primaryNodeId);
      assert.equal(resolved.loser?.id, competingNodeId);
      assert.equal(resolved.loser?.status, 'superseded');

      const nodesAfterResolve = await fetchContextGraphNodes(bbsGraphId);
      assert.equal(nodesAfterResolve.applied, true);
      assert.deepEqual(nodesAfterResolve.conflicts, []);
      assert.deepEqual(listConflictedNodes(nodesAfterResolve.nodes, nodesAfterResolve.conflicts), []);

      // Export active knowledge bundle.
      const bundle = await exportContextGraphBundleApi(bbsGraphId);
      assert.equal(bundle.applied, true);
      assert.equal(bundle.graphId, bbsGraphId);
      assert.equal(bundle.items.length, 1);
      assert.equal(bundle.items[0]?.nodeId, primaryNodeId);
      assert.match(bundle.markdown, /Deploy target is us-west-2/);
      exportedBundle = bundle;
    });

    await t.test('AC-4: EAKB distill, defaultAuthorityTier injection, unrelated vs L0 409 review override, and hybrid search [AC:stage-a-web-console-ui#AC-4]', async () => {
      assert.ok(exportedBundle);

      // Distill exported bundle (omitting corpusId uses saved defaultCorpusId: corp-stage-a).
      const distilled = await distillBundleToEakbApi({
        bundle: exportedBundle,
        title: 'Deploy Region Decision',
        targetDocId: 'doc-l0-deploy',
        channelId: bbsChannelId
      });
      assert.equal(distilled.applied, true);
      assert.equal(distilled.deduped, false);
      assert.ok(distilled.proposal?.proposal_id);
      assert.equal(distilled.proposal?.corpus_id, 'corp-stage-a');
      assert.equal(distilled.proposal?.authority_tier, 'l1_verified_agent');
      const l0ProposalId = distilled.proposal!.proposal_id;

      // Direct proposal creation omitting authority_tier proves daemon applies saved defaultAuthorityTier.
      const bodyCountBeforeDirect = mockUpstream.createdProposalBodies.length;
      const direct = await createEakbProposalApi({
        corpus_id: 'corp-stage-a',
        title: 'Secondary Proposal',
        content: 'Will be rejected first to test already-decided 409'
      });
      assert.equal(direct.deduped, false);
      assert.equal(direct.proposal.authority_tier, 'l1_verified_agent');
      assert.equal(
        mockUpstream.createdProposalBodies[bodyCountBeforeDirect]?.authority_tier,
        'l1_verified_agent'
      );
      const decidedProposalId = direct.proposal.proposal_id;

      const allProposals = await fetchEakbProposals();
      // 1 auto-distilled when AC-2 resolved the BBS topic + 2 explicitly created above.
      assert.equal(allProposals.length, 3);
      const pendingProposals = filterProposalsByStatus(allProposals, 'pending');
      assert.equal(pendingProposals.length, 3);
      assert.equal(pendingProposals.some((p) => p.proposal_id === l0ProposalId), true);
      assert.equal(pendingProposals.some((p) => p.proposal_id === decidedProposalId), true);

      // Unrelated 409 (already decided): conflict409 MUST be false.
      const rejected = await reviewEakbProposalApi(decidedProposalId, {
        decision: 'reject',
        review_note: 'Superseded by RFC'
      });
      assert.equal(rejected.ok, true);
      assert.equal(rejected.proposal?.status, 'rejected');

      const unrelated409 = await reviewEakbProposalApi(decidedProposalId, {
        decision: 'approve',
        review_note: 'Late retry'
      });
      assert.equal(unrelated409.ok, false);
      assert.equal(unrelated409.conflict409, false);
      assert.match(unrelated409.error ?? '', /Proposal already decided/);

      // L0 doc protection 409: conflict409 MUST be true without leaking secret.
      const l0Blocked = await reviewEakbProposalApi(l0ProposalId, {
        decision: 'approve',
        review_note: 'First attempt without override'
      });
      assert.equal(l0Blocked.ok, false);
      assert.equal(l0Blocked.conflict409, true);
      assert.match(l0Blocked.error ?? '', /l0_override_required/);
      assert.equal(eakbTextContainsSecret(l0Blocked.error ?? '', [EAKB_API_KEY]), false);

      // Retry with explicit allow_override_l0: true succeeds.
      const l0Approved = await reviewEakbProposalApi(l0ProposalId, {
        decision: 'approve',
        review_note: 'Admin confirmed L0 override',
        allow_override_l0: true
      });
      assert.equal(l0Approved.ok, true);
      assert.equal(l0Approved.proposal?.status, 'approved');
      assert.equal(l0Approved.proposal?.review_note, 'Admin confirmed L0 override');

      const approvedList = await fetchEakbProposals('approved');
      assert.deepEqual(approvedList.map((p) => p.proposal_id), [l0ProposalId]);

      // Hybrid search finds the approved document and redacts echoed EAKB API key.
      const search = await searchEakbApi('us-west-2', 5);
      assert.equal(search.status, 'ok');
      assert.equal(search.hits.length, 1);
      assert.equal(search.hits[0]?.title, 'Deploy Region Decision');
      assert.equal(search.hits[0]?.score, 0.96);
      assert.match(search.hits[0]?.snippet ?? '', /Deploy target is us-west-2/);
      assert.equal(eakbPayloadContainsSecret(search), false);
      assert.equal(eakbTextContainsSecret(JSON.stringify(search), [EAKB_API_KEY]), false);
    });
  }
);
