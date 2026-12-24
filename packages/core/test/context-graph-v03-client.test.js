import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import {
  CONTEXT_GRAPH_ARTIFACT_HEADING,
  CONTEXT_GRAPH_EDGE_KINDS,
  CONTEXT_GRAPH_EVIDENCE_REF_KINDS,
  CONTEXT_GRAPH_NODE_AUTHORITIES,
  CONTEXT_GRAPH_NODE_KINDS,
  CONTEXT_GRAPH_NODE_STATUSES,
  CONTEXT_GRAPH_TIERS,
  addContextGraphNode,
  compileGraphContext,
  expandContextGraphNode,
  exportContextGraphKnowledgeBundle,
  fetchContextGraphConflictEdges,
  fetchGraphPreview,
  forkContextGraph,
  ingestAndCompileSessionArtifacts,
  listContextGraphNodes,
  mergeContextGraph,
  queryContextGraphTimeline,
  resolveContextGraphConfig,
  resolveContextGraphConflict,
  roomContextGraphId,
  sessionContextGraphId,
  updateContextGraphNode,
} from '../dist/session/context-graph-client.js';
import {
  CONTEXT_GRAPH_AUTHOR_ID_KEY,
  CONTEXT_GRAPH_FORK_GRAPH_ID_KEY,
  CONTEXT_GRAPH_GRAPH_ID_KEY,
  CONTEXT_GRAPH_SYNCED_AT_KEY,
  CONTEXT_GRAPH_VIEWER_SCOPES_KEY,
  PARENT_CONTEXT_GRAPH_ID_KEY,
  ROOM_CONTEXT_GRAPH_SYNC_PREFIX,
  compileBotTurnContextGraphBlock,
  compileRoomWakeContextGraphBlock,
  deriveRoomContextGraphViewerScopes,
  deriveSessionContextGraphAuthorId,
  deriveSessionContextGraphViewerScopes,
  exportBotKnowledgeBundle,
  forkBotContextGraph,
  inheritForkContextGraphMetadata,
  isSessionContextGraphSynced,
  markSessionContextGraphSynced,
  mergeBotForkContextGraph,
  normalizeContextGraphScopes,
  queryBotContextGraphTimeline,
  readExplicitSessionViewerScopes,
  resolveBotContextGraphConflict,
  resolveSessionTargetGraphId,
  syncForkArtifactsToParentGraph,
  writeBotContextGraphNode,
} from '../dist/session/bot-context-graph.js';
import { writeContextGraphSettings } from '../dist/session/context-graph-settings.js';
import { SqliteStateStore } from '../dist/storage.js';

const TEST_TOKEN = 'cg_v03_secret_token_never_leak_778899';

function json(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

function decodeBody(request, raw) {
  if (raw.length === 0) return undefined;
  const bytes = request.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw;
  const text = bytes.toString('utf8').trim();
  return text ? JSON.parse(text) : undefined;
}

async function startMockServer(t, handler) {
  const requests = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const recorded = {
        method: request.method,
        path: request.url,
        authorization: request.headers.authorization,
        body: decodeBody(request, Buffer.concat(chunks)),
      };
      requests.push(recorded);
      handler(recorded, response);
    });
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const env = { CONTEXT_GRAPH_URL: baseUrl, CONTEXT_GRAPH_TOKEN: TEST_TOKEN };
  return { baseUrl, env, requests };
}

function openStore(t) {
  const store = new SqliteStateStore(':memory:');
  t.after(() => store.db.close());
  return store;
}

function sampleNode(overrides = {}) {
  return {
    id: 'n_1',
    graphId: 'g_v03',
    seq: 1,
    turn: 1,
    kind: 'decision',
    role: 'assistant',
    scope: 'team-alpha',
    tier: 'stable_frame',
    content: 'Use optimistic CAS for concurrent agent writes.',
    summary: 'Use optimistic CAS',
    stub: '[decision n_1]',
    tokens: 12,
    summaryTokens: 4,
    stubTokens: 3,
    salience: 0.85,
    status: 'active',
    resourceKey: 'policy:cas',
    version: 1,
    supersededBy: null,
    metadata: { source: 'test' },
    authorId: 'bot:planner',
    authority: 'human_pinned',
    aclScopes: ['team:core'],
    validFrom: '2026-01-01T00:00:00.000Z',
    validTo: null,
    recordedAt: '2026-01-01T00:00:01.000Z',
    invalidatedAt: null,
    evidenceRefs: [{ kind: 'file', ref: 'src/cas.ts', label: 'CAS guard' }],
    createdAt: '2026-01-01T00:00:01.000Z',
    updatedAt: '2026-01-01T00:00:01.000Z',
    ...overrides,
  };
}

function toolMessages(sessionId, callId = 'read-1', startSeq = 1) {
  return [
    {
      id: `${callId}-call`,
      sessionId,
      seq: startSeq,
      role: 'assistant',
      parts: [{ type: 'tool_call', toolCallId: callId, name: 'read_file', input: { path: 'src/app.ts' } }],
      createdAt: '2026-12-22T00:00:00.000Z',
    },
    {
      id: `${callId}-result`,
      sessionId,
      seq: startSeq + 1,
      role: 'tool',
      parts: [{ type: 'tool_result', toolCallId: callId, name: 'read_file', ok: true, content: 'export const ok = true;' }],
      createdAt: '2026-12-22T00:00:01.000Z',
    },
  ];
}

test('v0.3 domain constants export complete enum vocabularies', () => {
  assert.ok(CONTEXT_GRAPH_NODE_KINDS.includes('decision'));
  assert.ok(CONTEXT_GRAPH_NODE_KINDS.includes('constraint'));
  assert.deepEqual(CONTEXT_GRAPH_NODE_AUTHORITIES, ['human_pinned', 'kb_verified', 'agent_proposal']);
  assert.deepEqual(CONTEXT_GRAPH_EVIDENCE_REF_KINDS, ['eakb_span', 'im_event', 'file', 'url']);
  assert.ok(CONTEXT_GRAPH_EDGE_KINDS.includes('conflicts_with'));
  assert.ok(CONTEXT_GRAPH_TIERS.includes('pinned_prefix'));
  assert.deepEqual(CONTEXT_GRAPH_NODE_STATUSES, ['active', 'superseded', 'retracted']);
});

test('multi-agent ACL viewerScopes & bi-temporal options flow through compile, ingest-artifacts, list, expand & preview [AC:stage-a-im-context-kb-bridge#AC-4]', async (t) => {
  const { env, requests } = await startMockServer(t, (req, res) => {
    const url = new URL(req.path, 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/v1/graphs/g_acl/compile') {
      json(res, 200, {
        ok: true,
        promptText: `Public rule + leaked ${TEST_TOKEN}`,
        diagnostics: {
          totalGraphNodes: 5,
          activeCandidates: 3,
          aclFilteredCount: 2,
          temporalFilteredCount: 1,
        },
        conflicts: [
          {
            edgeId: 'e_conf',
            sourceNodeId: 'n_new',
            targetNodeId: 'n_old',
            sourceExcerpt: `New ${TEST_TOKEN}`,
            targetExcerpt: 'Old rule',
            includedInContext: true,
          },
        ],
      });
      return;
    }
    if (req.method === 'POST' && url.pathname.endsWith('/ingest-artifacts')) {
      json(res, 200, {
        compiled: { promptText: '- src/app.ts (v1)' },
        pruned: { prunedCount: 1, charsSaved: 10, events: [] },
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/graphs/g_acl/nodes') {
      const hasScopeParam = url.searchParams.has('viewerScopes');
      const scopes = (url.searchParams.get('viewerScopes') ?? '').split(',').filter(Boolean);
      const nodes = !hasScopeParam || scopes.includes('team:secret')
        ? [sampleNode({ id: 'pub', aclScopes: [] }), sampleNode({ id: 'sec', aclScopes: ['team:secret'] })]
        : [sampleNode({ id: 'pub', aclScopes: [] })];
      json(res, 200, { ok: true, nodes });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/graphs/g_acl/nodes/sec') {
      const scopes = (url.searchParams.get('viewerScopes') ?? '').split(',').filter(Boolean);
      if (url.searchParams.has('viewerScopes') && !scopes.includes('team:secret')) {
        json(res, 404, { ok: false, error: { code: 'NOT_FOUND' } });
        return;
      }
      json(res, 200, {
        ok: true,
        nodeId: 'sec',
        content: `Secret body ${TEST_TOKEN}`,
        version: 2,
        status: 'active',
        resourceKey: 'secret:key',
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/graphs/g_acl') {
      json(res, 200, {
        ok: true,
        nodes: [sampleNode({ id: 'pub', aclScopes: [] })],
        edges: [],
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/graphs/g_acl/mermaid') {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('flowchart TD\n  A --> B');
      return;
    }
    json(res, 404, { ok: false, error: { code: 'NOT_FOUND' } });
  });

  // 1. compileGraphContext preserves empty viewerScopes: [] (public-only) and bi-temporal instants + redacts token
  const publicOnly = await compileGraphContext({
    graphId: 'g_acl',
    viewerScopes: [],
    asOfValidTime: '2026-01-15T08:00:00+08:00',
    asOfRecordedTime: '2026-01-16T00:00:00.000Z',
    maxTokens: 1024,
    recordCacheState: false,
    env,
  });
  assert.equal(publicOnly?.applied, true);
  assert.equal(publicOnly?.promptText, 'Public rule + leaked [REDACTED]');
  assert.equal(publicOnly?.diagnostics?.aclFilteredCount, 2);
  assert.equal(publicOnly?.diagnostics?.temporalFilteredCount, 1);
  assert.equal(publicOnly?.conflicts?.length, 1);
  assert.equal(publicOnly?.conflicts?.[0]?.sourceExcerpt, 'New [REDACTED]');
  assert.equal(JSON.stringify(publicOnly).includes(TEST_TOKEN), false);
  assert.deepEqual(requests[0]?.body, {
    format: 'compact_markdown',
    maxTokens: 1024,
    recordCacheState: false,
    viewerScopes: [],
    asOfValidTime: '2026-01-15T08:00:00+08:00',
    asOfRecordedTime: '2026-01-16T00:00:00.000Z',
  });

  // 2. ingestAndCompileSessionArtifacts forwards v0.3 compileOptions
  const ingested = await ingestAndCompileSessionArtifacts({
    sessionId: 'sess-acl',
    messages: toolMessages('sess-acl'),
    viewerScopes: ['team:core', ' team:core ', ''],
    asOfValidTime: '2026-02-01T00:00:00.000Z',
    asOfRecordedTime: '2026-02-02T00:00:00.000Z',
    env,
  });
  assert.equal(ingested?.applied, true);
  assert.deepEqual(requests[1]?.body.compileOptions, {
    format: 'compact_markdown',
    viewerScopes: ['team:core'],
    asOfValidTime: '2026-02-01T00:00:00.000Z',
    asOfRecordedTime: '2026-02-02T00:00:00.000Z',
  });

  // 3. listContextGraphNodes preserves empty viewerScopes as `?viewerScopes=`
  const pubList = await listContextGraphNodes({ graphId: 'g_acl', viewerScopes: [], env });
  assert.equal(pubList?.applied, true);
  assert.deepEqual(pubList?.nodes.map((n) => n.id), ['pub']);
  assert.equal(requests[2]?.path, '/v1/graphs/g_acl/nodes?viewerScopes=');

  const secList = await listContextGraphNodes({ graphId: 'g_acl', viewerScopes: ['team:secret'], env });
  assert.equal(secList?.applied, true);
  assert.deepEqual(secList?.nodes.map((n) => n.id), ['pub', 'sec']);
  assert.equal(requests[3]?.path, '/v1/graphs/g_acl/nodes?viewerScopes=team%3Asecret');

  // 4. expandContextGraphNode returns node_not_found when hidden by ACL, succeeds when visible (token redacted)
  const hidden = await expandContextGraphNode({ graphId: 'g_acl', nodeId: 'sec', viewerScopes: ['team:core'], env });
  assert.equal(hidden?.applied, false);
  assert.equal(hidden?.fallbackReason, 'node_not_found');

  const visible = await expandContextGraphNode({ graphId: 'g_acl', nodeId: 'sec', viewerScopes: ['team:secret'], env });
  assert.equal(visible?.applied, true);
  assert.equal(visible?.node.nodeId, 'sec');
  assert.equal(visible?.node.content, 'Secret body [REDACTED]');
  assert.equal(visible?.node.version, 2);

  // 5. fetchGraphPreview under viewerScopes skips un-ACL'd Mermaid by default and passes viewerScopes to snapshot + compile
  const beforePreview = requests.length;
  const scopedPreview = await fetchGraphPreview({
    graphId: 'g_acl',
    viewerScopes: ['team:core'],
    asOfValidTime: '2026-01-15T00:00:00.000Z',
    env,
  });
  assert.equal(scopedPreview.exists, true);
  assert.equal(scopedPreview.nodeCount, 1);
  assert.equal(scopedPreview.mermaid, null);
  assert.match(scopedPreview.compiledPreview ?? '', /Public rule/);
  const previewSlice = requests.slice(beforePreview);
  assert.equal(previewSlice.some((r) => r.path.includes('/mermaid')), false);
  assert.equal(previewSlice[0]?.path, '/v1/graphs/g_acl?viewerScopes=team%3Acore');
  const compileReq = previewSlice.find((r) => r.path === '/v1/graphs/g_acl/compile');
  assert.deepEqual(compileReq?.body.viewerScopes, ['team:core']);
  assert.equal(compileReq?.body.asOfValidTime, '2026-01-15T00:00:00.000Z');

  // Scoped preview suppresses un-ACL'd Mermaid even when includeMermaid: true is passed
  const blockedMermaid = await fetchGraphPreview({
    graphId: 'g_acl',
    viewerScopes: ['team:core'],
    includeMermaid: true,
    includeCompiled: false,
    env,
  });
  assert.equal(blockedMermaid.mermaid, null);

  // Explicit allowUnscopedMermaid: true opts in to Mermaid under scoped preview
  const withMermaid = await fetchGraphPreview({
    graphId: 'g_acl',
    viewerScopes: ['team:core'],
    includeMermaid: true,
    allowUnscopedMermaid: true,
    includeCompiled: false,
    env,
  });
  assert.match(withMermaid.mermaid ?? '', /flowchart TD/);
});

test('addContextGraphNode supports autoCreate, v0.3 provenance/bi-temporal fields, 409 CAS_CONFLICT & ALREADY_EXISTS [AC:stage-a-im-context-kb-bridge#AC-4]', async (t) => {
  let graphExists = false;
  const { env, requests } = await startMockServer(t, (req, res) => {
    if (req.method === 'POST' && req.path === '/v1/graphs') {
      graphExists = true;
      json(res, 201, { ok: true, graph: { id: req.body.id } });
      return;
    }
    if (req.method === 'POST' && req.path === '/v1/graphs/g_cas/nodes') {
      if (!graphExists) {
        json(res, 404, { ok: false, error: { code: 'NOT_FOUND' } });
        return;
      }
      if (req.body.onConflict === 'reject' && req.body.expectedParentNodeId === 'stale_parent') {
        json(res, 409, {
          ok: false,
          error: {
            code: 'CAS_CONFLICT',
            message: `CAS conflict with ${TEST_TOKEN}`,
            resourceKey: req.body.resourceKey,
            actualHeadNodeId: 'head_v2',
            expectedParentNodeId: 'stale_parent',
          },
        });
        return;
      }
      if (req.body.id === 'dup_id') {
        json(res, 409, { ok: false, error: { code: 'ALREADY_EXISTS', message: 'duplicate' } });
        return;
      }
      json(res, 201, {
        ok: true,
        node: sampleNode({
          id: req.body.id ?? 'n_created',
          graphId: 'g_cas',
          kind: req.body.kind,
          content: req.body.content,
          authorId: req.body.authorId ?? null,
          authority: req.body.authority ?? 'agent_proposal',
          aclScopes: req.body.aclScopes ?? [],
          resourceKey: req.body.resourceKey ?? null,
          validFrom: req.body.validFrom ?? '2026-01-01T00:00:00.000Z',
          validTo: req.body.validTo ?? null,
          evidenceRefs: req.body.evidenceRefs ?? [],
        }),
      });
      return;
    }
    if (req.method === 'PATCH' && req.path === '/v1/graphs/g_cas/nodes/n_pin') {
      json(res, 200, { ok: true, node: sampleNode({ id: 'n_pin', content: req.body.content, status: req.body.status ?? 'active' }) });
      return;
    }
    if (req.method === 'POST' && req.path === '/v1/graphs/g_cas/conflicts/resolve') {
      json(res, 200, {
        ok: true,
        winner: sampleNode({ id: req.body.winnerNodeId, status: 'active' }),
        loser: sampleNode({ id: req.body.loserNodeId, status: 'superseded', supersededBy: req.body.winnerNodeId }),
        supersedesEdge: {
          id: 'e_sup',
          graphId: 'g_cas',
          sourceId: req.body.winnerNodeId,
          targetId: req.body.loserNodeId,
          kind: 'supersedes',
          weight: 1,
          metadata: { reason: 'conflict_resolution' },
          createdAt: '2026-01-02T00:00:00.000Z',
        },
      });
      return;
    }
    json(res, 404, { ok: false, error: { code: 'NOT_FOUND' } });
  });

  // Auto-create graph on 404 + full v0.3 fields
  const created = await addContextGraphNode({
    graphId: 'g_cas',
    autoCreate: true,
    graphName: 'shared-hot-graph',
    id: 'n_pin',
    turn: 3,
    kind: 'constraint',
    role: 'system',
    scope: 'security',
    tier: 'pinned_prefix',
    content: 'Retain audit logs for 7 years.',
    summary: '7-year audit retention',
    salience: 0.95,
    resourceKey: 'policy:audit',
    dependsOn: ['n_root'],
    authorId: 'user:alice',
    authority: 'human_pinned',
    aclScopes: ['team:core', 'team:sec'],
    validFrom: '2026-01-01T00:00:00.000Z',
    validTo: '2027-01-01T00:00:00.000Z',
    evidenceRefs: [{ kind: 'eakb_span', ref: 'kb://audit/v1#L1-L10', digest: 'sha256:abc', label: 'Audit policy' }],
    env,
  });
  assert.equal(created?.applied, true);
  assert.equal(created?.node.id, 'n_pin');
  assert.equal(created?.node.authority, 'human_pinned');
  assert.deepEqual(created?.node.aclScopes, ['team:core', 'team:sec']);
  assert.equal(created?.node.evidenceRefs[0]?.kind, 'eakb_span');
  assert.deepEqual(requests.slice(0, 3).map((r) => `${r.method} ${r.path}`), [
    'POST /v1/graphs/g_cas/nodes',
    'POST /v1/graphs',
    'POST /v1/graphs/g_cas/nodes',
  ]);
  assert.deepEqual(requests[1]?.body, { id: 'g_cas', name: 'shared-hot-graph' });

  // Optimistic CAS conflict (409 CAS_CONFLICT) returns structured conflict details without leaking token
  const conflict = await addContextGraphNode({
    graphId: 'g_cas',
    kind: 'artifact',
    resourceKey: 'file:config.json',
    content: '{"v":2}',
    expectedParentNodeId: 'stale_parent',
    expectedVersion: 1,
    onConflict: 'reject',
    authority: 'agent_proposal',
    env,
  });
  assert.equal(conflict?.applied, false);
  assert.equal(conflict?.fallbackReason, 'cas_conflict');
  assert.deepEqual(conflict?.conflict, {
    code: 'CAS_CONFLICT',
    message: 'CAS conflict with [REDACTED]',
    resourceKey: 'file:config.json',
    actualHeadNodeId: 'head_v2',
    expectedParentNodeId: 'stale_parent',
  });
  assert.equal(JSON.stringify(conflict).includes(TEST_TOKEN), false);

  // Non-CAS 409 ALREADY_EXISTS
  const dup = await addContextGraphNode({
    graphId: 'g_cas',
    id: 'dup_id',
    kind: 'fact',
    content: 'duplicate node',
    env,
  });
  assert.equal(dup?.applied, false);
  assert.equal(dup?.fallbackReason, 'already_exists');
  assert.equal(dup?.conflict, undefined);

  // PATCH update node
  const updated = await updateContextGraphNode({
    graphId: 'g_cas',
    nodeId: 'n_pin',
    content: 'Retain audit logs for 10 years.',
    status: 'active',
    salience: 0.99,
    viewerScopes: ['team:core', ' team:core ', ''],
    env,
  });
  assert.equal(updated?.applied, true);
  assert.equal(updated?.node.content, 'Retain audit logs for 10 years.');
  const updateReq = requests.find((r) => r.method === 'PATCH' && String(r.path).includes('/nodes/n_pin'));
  assert.deepEqual(updateReq?.body.viewerScopes, ['team:core']);

  // Resolve conflict
  const resolved = await resolveContextGraphConflict({
    graphId: 'g_cas',
    winnerNodeId: 'n_pin',
    loserNodeId: 'n_agent_proposal',
    viewerScopes: ['team:core'],
    env,
  });
  assert.equal(resolved?.applied, true);
  assert.equal(resolved?.winner.id, 'n_pin');
  assert.equal(resolved?.loser.status, 'superseded');
  assert.equal(resolved?.loser.supersededBy, 'n_pin');
  assert.equal(resolved?.supersedesEdge.kind, 'supersedes');
  const resolveReq = requests.find((r) => String(r.path).endsWith('/conflicts/resolve'));
  assert.deepEqual(resolveReq?.body.viewerScopes, ['team:core']);
});

test('timeline, fork, merge, and knowledge-bundle v0.3 client primitives match server HTTP contract [AC:stage-a-im-context-kb-bridge#AC-4]', async (t) => {
  const { env, requests } = await startMockServer(t, (req, res) => {
    if (req.method === 'POST' && req.path === '/v1/graphs/g_ops/timeline') {
      json(res, 200, {
        ok: true,
        graphId: 'g_ops',
        entries: [
          sampleNode({ id: 'price_jan', resourceKey: 'pricing:plan', content: 'Plan $10' }),
        ],
      });
      return;
    }
    if (req.method === 'POST' && req.path === '/v1/graphs/g_parent/fork') {
      json(res, 201, {
        ok: true,
        childGraphId: req.body.childGraphId ?? 'g_fork_auto',
        nodeIdMap: { stable: 'stable', scoped: 'scoped' },
        copiedNodeIds: ['stable', 'scoped'],
      });
      return;
    }
    if (req.method === 'POST' && req.path === '/v1/graphs/g_parent/merge') {
      json(res, 200, {
        ok: true,
        graphId: 'g_parent',
        addedNodes: [sampleNode({ id: 'merge_scoped_1', content: 'v2' })],
        skippedNodeIds: ['stable'],
        conflicts: [
          {
            id: 'e_conflict_1',
            graphId: 'g_parent',
            sourceId: 'merge_scoped_1',
            targetId: 'scoped',
            kind: 'conflicts_with',
            weight: 1,
            metadata: { reason: 'cas_conflict' },
            createdAt: '2026-01-03T00:00:00.000Z',
          },
        ],
        addedEdges: [],
        mergedNodeIds: ['merge_scoped_1'],
      });
      return;
    }
    if (req.method === 'POST' && req.path === '/v1/graphs/g_parent/knowledge-bundle') {
      json(res, 200, {
        ok: true,
        graphId: 'g_parent',
        generatedAt: '2026-01-04T00:00:00.000Z',
        items: [
          {
            nodeId: 'dec_1',
            content: `Use prepared statements (${TEST_TOKEN})`,
            summary: 'Use prepared statements',
            kind: 'decision',
            authorId: 'bot:lead',
            authority: 'kb_verified',
            evidenceRefs: [{ kind: 'url', ref: 'https://example.test/sql' }],
            dependsOn: ['constraint_1'],
            validFrom: '2026-01-01T00:00:00.000Z',
          },
        ],
        markdown: `## decision dec_1\n\nUse prepared statements (${TEST_TOKEN})`,
      });
      return;
    }
    json(res, 404, { ok: false, error: { code: 'NOT_FOUND' } });
  });

  const timeline = await queryContextGraphTimeline({
    graphId: 'g_ops',
    resourceKey: 'pricing:plan',
    viewerScopes: [],
    asOfValidTime: '2026-01-15T00:00:00.000Z',
    asOfRecordedTime: '2026-01-16T00:00:00.000Z',
    env,
  });
  assert.equal(timeline?.applied, true);
  assert.deepEqual(timeline?.entries.map((e) => e.id), ['price_jan']);
  assert.deepEqual(requests[0]?.body, {
    resourceKey: 'pricing:plan',
    viewerScopes: [],
    asOfValidTime: '2026-01-15T00:00:00.000Z',
    asOfRecordedTime: '2026-01-16T00:00:00.000Z',
  });

  const forked = await forkContextGraph({
    parentGraphId: 'g_parent',
    childGraphId: 'g_child_1',
    name: 'feature-a-fork',
    description: 'Isolated branch',
    scope: 'feature-a',
    viewerScopes: ['team:core'],
    env,
  });
  assert.equal(forked?.applied, true);
  assert.equal(forked?.childGraphId, 'g_child_1');
  assert.deepEqual(forked?.copiedNodeIds, ['stable', 'scoped']);
  assert.deepEqual(requests[1]?.body, {
    childGraphId: 'g_child_1',
    name: 'feature-a-fork',
    description: 'Isolated branch',
    scope: 'feature-a',
    viewerScopes: ['team:core'],
  });

  const merged = await mergeContextGraph({
    targetGraphId: 'g_parent',
    sourceGraphId: 'g_child_1',
    viewerScopes: ['team:core'],
    env,
  });
  assert.equal(merged?.applied, true);
  assert.deepEqual(merged?.mergedNodeIds, ['merge_scoped_1']);
  assert.deepEqual(merged?.skippedNodeIds, ['stable']);
  assert.equal(merged?.conflicts.length, 1);
  assert.equal(merged?.conflicts[0]?.kind, 'conflicts_with');
  assert.deepEqual(requests[2]?.body, { sourceGraphId: 'g_child_1', viewerScopes: ['team:core'] });

  const bundle = await exportContextGraphKnowledgeBundle({
    graphId: 'g_parent',
    viewerScopes: ['team:core'],
    kinds: ['decision', 'constraint'],
    minAuthority: 'kb_verified',
    env,
  });
  assert.equal(bundle?.applied, true);
  assert.equal(bundle?.graphId, 'g_parent');
  assert.equal(bundle?.items.length, 1);
  assert.equal(bundle?.items[0]?.nodeId, 'dec_1');
  assert.equal(bundle?.items[0]?.authority, 'kb_verified');
  assert.equal(bundle?.items[0]?.content, 'Use prepared statements ([REDACTED])');
  assert.equal(bundle?.markdown, '## decision dec_1\n\nUse prepared statements ([REDACTED])');
  assert.equal(JSON.stringify(bundle).includes(TEST_TOKEN), false);
  assert.deepEqual(requests[3]?.body, {
    viewerScopes: ['team:core'],
    kinds: ['decision', 'constraint'],
    minAuthority: 'kb_verified',
  });
});

test('bot-context-graph scope derivation, ACL turn/room recall, CAS write, conflict resolve, timeline & knowledge bundle', async (t) => {
  const { env, requests } = await startMockServer(t, (req, res) => {
    if (req.path.endsWith('/compile')) {
      json(res, 200, { ok: true, promptText: '### Scoped facts\n- Team core decision' });
      return;
    }
    if (req.path.endsWith('/nodes') && req.method === 'POST') {
      if (req.body.onConflict === 'reject') {
        json(res, 409, {
          ok: false,
          error: {
            code: 'CAS_CONFLICT',
            resourceKey: req.body.resourceKey,
            actualHeadNodeId: 'head_1',
            expectedParentNodeId: req.body.expectedParentNodeId,
          },
        });
        return;
      }
      json(res, 201, { ok: true, node: sampleNode({ id: 'bot_n1', authorId: req.body.authorId }) });
      return;
    }
    if (req.path.endsWith('/conflicts/resolve')) {
      json(res, 200, {
        ok: true,
        winner: sampleNode({ id: req.body.winnerNodeId }),
        loser: sampleNode({ id: req.body.loserNodeId, status: 'superseded', supersededBy: req.body.winnerNodeId }),
        supersedesEdge: { id: 'e1', graphId: 'g', sourceId: req.body.winnerNodeId, targetId: req.body.loserNodeId, kind: 'supersedes', weight: 1, metadata: {}, createdAt: '' },
      });
      return;
    }
    if (req.path.endsWith('/timeline')) {
      json(res, 200, { ok: true, entries: [sampleNode({ id: 't_1' })] });
      return;
    }
    if (req.path.endsWith('/knowledge-bundle')) {
      json(res, 200, {
        ok: true,
        graphId: 'g',
        generatedAt: '2026-12-22T00:00:00.000Z',
        items: [{ nodeId: 'd1', content: 'Verified rule', summary: 'Rule', kind: 'decision', authorId: 'bot:a', authority: 'kb_verified', evidenceRefs: [], dependsOn: [], validFrom: '2026-01-01T00:00:00.000Z' }],
        markdown: '## decision d1\n\nVerified rule',
      });
      return;
    }
    json(res, 404, { ok: false });
  });

  // Pure scope/author derivation helpers
  assert.deepEqual(normalizeContextGraphScopes([' a ', 'b', '', 42, 'a']), ['a', 'b']);
  assert.deepEqual(readExplicitSessionViewerScopes({ metadata: { [CONTEXT_GRAPH_VIEWER_SCOPES_KEY]: [] } }), []);
  assert.equal(readExplicitSessionViewerScopes({ metadata: {} }), undefined);
  assert.deepEqual(
    deriveSessionContextGraphViewerScopes(
      {
        id: 's1',
        agentId: 'researcher',
        metadata: { tenantId: 'acme', userId: 'u1', botId: 'b1', roomId: 'r1', imChannelId: 'ch1', imThreadId: 'th1', teamId: 'core', groupId: 'g1' },
      },
      { includeAgentScope: true, extraScopes: ['custom:scope'] }
    ),
    ['tenant:acme', 'user:u1', 'bot:b1', 'room:r1', 'channel:ch1', 'thread:th1', 'team:core', 'group:g1', 'agent:researcher', 'custom:scope']
  );
  assert.deepEqual(
    deriveSessionContextGraphViewerScopes({ metadata: { [CONTEXT_GRAPH_VIEWER_SCOPES_KEY]: ['team:only'], tenantId: 'ignored' } }),
    ['team:only']
  );
  assert.deepEqual(
    deriveRoomContextGraphViewerScopes('room-1', { botId: 'b1', userId: 'u1', tenantId: 't1', extraScopes: ['team:x'] }),
    ['room:room-1', 'tenant:t1', 'user:u1', 'bot:b1', 'team:x']
  );
  assert.equal(deriveSessionContextGraphAuthorId({ metadata: { [CONTEXT_GRAPH_AUTHOR_ID_KEY]: 'custom:author', botId: 'b1' } }), 'custom:author');
  assert.equal(deriveSessionContextGraphAuthorId({ metadata: { botId: 'b1' } }), 'bot:b1');
  assert.equal(deriveSessionContextGraphAuthorId({ metadata: { userId: 'u1' } }), 'user:u1');
  assert.equal(deriveSessionContextGraphAuthorId({ agentId: 'general', id: 's1', metadata: {} }), 'agent:general');
  assert.equal(deriveSessionContextGraphAuthorId({ id: 's1', metadata: {} }), 'session:s1');

  const store = openStore(t);
  const botSession = store.createSession({
    title: 'Scoped bot',
    mode: 'chat',
    agentId: 'general',
    metadata: {
      canonicalBotChat: true,
      botId: 'alpha',
      [CONTEXT_GRAPH_VIEWER_SCOPES_KEY]: ['team:core'],
    },
  });

  // Cold session returns null for timeline / conflict resolve / knowledge bundle (0 HTTP calls)
  assert.equal(await queryBotContextGraphTimeline({ store, sessionId: botSession.id, env }), null);
  assert.equal(await exportBotKnowledgeBundle({ store, sessionId: botSession.id, env }), null);
  assert.equal(await resolveBotContextGraphConflict({ store, sessionId: botSession.id, winnerNodeId: 'a', loserNodeId: 'b', env }), null);
  assert.equal(requests.length, 0);

  // writeBotContextGraphNode writes node, derives authorId, marks session synced, emits trace
  const traces = [];
  const written = await writeBotContextGraphNode({
    store,
    sessionId: botSession.id,
    kind: 'decision',
    content: 'Adopt v0.3 shared hot graph',
    authority: 'kb_verified',
    aclScopes: ['team:core'],
    env,
    emitTrace: (sid, ev) => { traces.push([sid, ev]); },
  });
  assert.equal(written?.applied, true);
  assert.equal(written?.node.authorId, 'bot:alpha');
  assert.deepEqual(requests.find((r) => r.method === 'POST' && String(r.path).endsWith('/nodes'))?.body.viewerScopes, ['team:core']);
  assert.equal(isSessionContextGraphSynced(store.getSession(botSession.id)), true);
  assert.equal(traces[0]?.[1].payload.phase, 'node_write');
  assert.equal(traces[0]?.[1].payload.casConflict, false);

  // CAS conflict on writeBotContextGraphNode is fail-open and surfaced in trace
  const casConflict = await writeBotContextGraphNode({
    store,
    sessionId: botSession.id,
    kind: 'artifact',
    resourceKey: 'file:a.ts',
    content: 'v2',
    expectedParentNodeId: 'stale',
    onConflict: 'reject',
    env,
    emitTrace: (sid, ev) => { traces.push([sid, ev]); },
  });
  assert.equal(casConflict?.applied, false);
  assert.equal(casConflict?.fallbackReason, 'cas_conflict');
  assert.equal(casConflict?.conflict?.actualHeadNodeId, 'head_1');
  assert.equal(traces[1]?.[1].payload.casConflict, true);

  // compileBotTurnContextGraphBlock forwards session contextGraphViewerScopes + bi-temporal options
  const syncedBot = store.getSession(botSession.id);
  const recallBlock = await compileBotTurnContextGraphBlock({
    store,
    session: syncedBot,
    query: 'What did team core decide?',
    asOfValidTime: '2026-06-01T00:00:00.000Z',
    env,
  });
  assert.match(recallBlock, new RegExp(CONTEXT_GRAPH_ARTIFACT_HEADING.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const compileReq = requests.find((r) => r.path.endsWith('/compile'));
  assert.deepEqual(compileReq?.body.viewerScopes, ['team:core']);
  assert.equal(compileReq?.body.asOfValidTime, '2026-06-01T00:00:00.000Z');

  // Room wake compile forwards explicit viewerScopes + bi-temporal options
  store.setDaemonControl(`${ROOM_CONTEXT_GRAPH_SYNC_PREFIX}r_acl`, {
    graphId: roomContextGraphId('r_acl'),
    throughSeq: 5,
    syncedAt: '2026-12-22T00:00:00.000Z',
  });
  const roomWake = await compileRoomWakeContextGraphBlock({
    store,
    roomId: 'r_acl',
    recentMessages: [{ seq: 5, senderName: 'Ada', text: 'Check policy' }],
    viewerScopes: ['room:r_acl', 'bot:alpha'],
    asOfRecordedTime: '2026-12-22T00:00:00.000Z',
    env,
  });
  assert.match(roomWake, /Team core decision/);
  const roomCompileReq = requests.at(-1);
  assert.deepEqual(roomCompileReq?.body.viewerScopes, ['room:r_acl', 'bot:alpha']);
  assert.equal(roomCompileReq?.body.asOfRecordedTime, '2026-12-22T00:00:00.000Z');

  // Timeline, conflict resolution, and knowledge bundle now work on synced session & respect session viewerScopes
  const timeline = await queryBotContextGraphTimeline({
    store,
    sessionId: botSession.id,
    resourceKey: 'policy:cas',
    asOfValidTime: '2026-06-01T00:00:00.000Z',
    env,
  });
  assert.equal(timeline?.applied, true);
  assert.deepEqual(requests.at(-1)?.body.viewerScopes, ['team:core']);

  const resolved = await resolveBotContextGraphConflict({
    store,
    sessionId: botSession.id,
    winnerNodeId: 'bot_n1',
    loserNodeId: 'bot_n2',
    env,
  });
  assert.equal(resolved?.applied, true);
  assert.deepEqual(requests.at(-1)?.body.viewerScopes, ['team:core']);

  const bundle = await exportBotKnowledgeBundle({
    store,
    sessionId: botSession.id,
    kinds: ['decision'],
    minAuthority: 'kb_verified',
    env,
  });
  assert.equal(bundle?.applied, true);
  assert.equal(bundle?.items[0]?.nodeId, 'd1');
  assert.deepEqual(requests.at(-1)?.body.viewerScopes, ['team:core']);
});

test('v0.3 bot fork/merge orchestration isolates child graph, propagates ACL scopes, and syncForkArtifactsToParentGraph merges or falls back', async (t) => {
  let mergeStatus = 200;
  const { env, requests } = await startMockServer(t, (req, res) => {
    if (req.path.endsWith('/fork')) {
      json(res, 201, {
        ok: true,
        childGraphId: req.body.childGraphId,
        nodeIdMap: { c1: 'c1' },
        copiedNodeIds: ['c1'],
      });
      return;
    }
    if (req.path.endsWith('/ingest-artifacts')) {
      json(res, 200, { ok: true, ingestedSummary: { ingestedCount: 1, skippedCount: 0 } });
      return;
    }
    if (req.path.endsWith('/merge')) {
      if (mergeStatus !== 200) {
        json(res, mergeStatus, { ok: false, error: { code: 'NOT_FOUND' } });
        return;
      }
      json(res, 200, {
        ok: true,
        graphId: 'target',
        addedNodes: [sampleNode({ id: 'merged_1' })],
        skippedNodeIds: ['c1'],
        conflicts: [
          { id: 'e_c', graphId: 'target', sourceId: 'merged_1', targetId: 'orig_1', kind: 'conflicts_with', weight: 1, metadata: {}, createdAt: '' },
        ],
        addedEdges: [],
        mergedNodeIds: ['merged_1'],
      });
      return;
    }
    json(res, 404, { ok: false });
  });

  const store = openStore(t);
  const parent = store.createSession({
    title: 'Parent',
    mode: 'chat',
    agentId: 'general',
    metadata: {
      canonicalBotChat: true,
      [CONTEXT_GRAPH_VIEWER_SCOPES_KEY]: ['team:core'],
    },
  });
  markSessionContextGraphSynced(store, parent.id);
  const parentGraphId = sessionContextGraphId(parent.id);

  // inheritForkContextGraphMetadata preserves parentContextGraphId + contextGraphViewerScopes
  assert.deepEqual(inheritForkContextGraphMetadata(store, store.getSession(parent.id), env), {
    [PARENT_CONTEXT_GRAPH_ID_KEY]: parentGraphId,
    [CONTEXT_GRAPH_VIEWER_SCOPES_KEY]: ['team:core'],
  });

  const child = store.createSession({
    title: 'Forked child',
    mode: 'subagent',
    agentId: 'general',
    parentSessionId: parent.id,
  });

  // forkBotContextGraph forks on server and stamps isolated fork graph + ACL onto child session
  const traces = [];
  const forked = await forkBotContextGraph({
    store,
    parentSessionId: parent.id,
    childSessionId: child.id,
    scope: 'subtask-1',
    env,
    emitTrace: (sid, ev) => { traces.push([sid, ev]); },
  });
  assert.equal(forked?.applied, true);
  const childGraphId = sessionContextGraphId(child.id);
  assert.equal(forked?.childGraphId, childGraphId);
  const updatedChild = store.getSession(child.id);
  assert.equal(updatedChild?.metadata?.[CONTEXT_GRAPH_FORK_GRAPH_ID_KEY], childGraphId);
  assert.equal(updatedChild?.metadata?.[PARENT_CONTEXT_GRAPH_ID_KEY], parentGraphId);
  assert.deepEqual(updatedChild?.metadata?.[CONTEXT_GRAPH_VIEWER_SCOPES_KEY], ['team:core']);
  assert.equal(resolveSessionTargetGraphId(updatedChild, store), childGraphId);
  assert.equal(traces[0]?.[1].payload.phase, 'fork_create');

  // mergeBotForkContextGraph merges child's forked graph into parent graph and surfaces conflicts
  const merged = await mergeBotForkContextGraph({
    store,
    parentSessionId: parent.id,
    childSessionId: child.id,
    env,
    emitTrace: (sid, ev) => { traces.push([sid, ev]); },
  });
  assert.equal(merged?.applied, true);
  assert.deepEqual(merged?.mergedNodeIds, ['merged_1']);
  assert.equal(merged?.conflicts.length, 1);
  assert.equal(traces[1]?.[1].payload.phase, 'fork_merge');
  assert.equal(traces[1]?.[1].payload.conflictCount, 1);

  // syncForkArtifactsToParentGraph detects CONTEXT_GRAPH_FORK_GRAPH_ID_KEY and uses ingest-to-child + merge
  for (const msg of toolMessages(child.id)) {
    store.appendMessage(child.id, msg.role, msg.parts);
  }
  const beforeSync = requests.length;
  const synced = await syncForkArtifactsToParentGraph({
    store,
    parentSessionId: parent.id,
    childSessionId: child.id,
    env,
    emitTrace: (sid, ev) => { traces.push([sid, ev]); },
  });
  assert.equal(synced?.applied, true);
  assert.equal(synced?.graphId, parentGraphId);
  assert.equal(synced?.ingestedCount, 1);
  assert.equal(synced?.skippedCount, 1);
  assert.deepEqual(requests.slice(beforeSync).map((r) => `${r.method} ${r.path}`), [
    `POST /v1/graphs/${childGraphId}/ingest-artifacts`,
    `POST /v1/graphs/${parentGraphId}/merge`,
  ]);
  // Regression check: /merge MUST receive parent's explicit ACL viewerScopes!
  assert.deepEqual(requests.at(-1)?.body.viewerScopes, ['team:core']);

  // mergeBotForkContextGraph without parentSessionId still inherits child's explicit viewerScopes
  const childScopedMerge = await mergeBotForkContextGraph({
    store,
    targetGraphId: parentGraphId,
    childSessionId: child.id,
    env,
  });
  assert.equal(childScopedMerge?.applied, true);
  assert.deepEqual(requests.at(-1)?.body.viewerScopes, ['team:core']);

  // If server returns 404 on /merge (older v0.2 server), syncForkArtifactsToParentGraph falls back to v0.2 ingest to parent
  mergeStatus = 404;
  const beforeFallback = requests.length;
  const fallbackSynced = await syncForkArtifactsToParentGraph({
    store,
    parentSessionId: parent.id,
    childSessionId: child.id,
    env,
  });
  assert.equal(fallbackSynced?.applied, true);
  assert.equal(fallbackSynced?.graphId, parentGraphId);
  assert.deepEqual(requests.slice(beforeFallback).map((r) => `${r.method} ${r.path}`), [
    `POST /v1/graphs/${childGraphId}/ingest-artifacts`,
    `POST /v1/graphs/${parentGraphId}/merge`,
    `POST /v1/graphs/${parentGraphId}/ingest-artifacts`,
  ]);
});

test('v0.3 client and bot orchestration respect disabled settings, unconfigured env, abort, malformed responses & zero token leaks [AC:stage-a-im-context-kb-bridge#AC-4]', async (t) => {
  const { env, requests } = await startMockServer(t, (req, res) => {
    if (req.path.includes('bad_json')) {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{broken');
      return;
    }
    if (req.path.includes('bad_shape')) {
      json(res, 200, { ok: true, unexpected: true });
      return;
    }
    if (req.path.includes('huge_err')) {
      json(res, 409, { ok: false, padding: 'x'.repeat(80 * 1024) });
      return;
    }
    json(res, 500, { ok: false, error: { message: `internal ${TEST_TOKEN}` } });
  });

  // Unconfigured env or blank IDs -> null with 0 HTTP calls
  assert.equal(await addContextGraphNode({ graphId: 'g', kind: 'fact', content: 'x', env: {} }), null);
  assert.equal(await addContextGraphNode({ graphId: ' ', kind: 'fact', content: 'x', env }), null);
  assert.equal(await addContextGraphNode({ graphId: 'g', kind: 'fact', content: '  ', env }), null);
  assert.equal(await updateContextGraphNode({ graphId: 'g', nodeId: 'n', content: 'x', env: {} }), null);
  assert.equal(await listContextGraphNodes({ graphId: '', env }), null);
  assert.equal(await expandContextGraphNode({ graphId: 'g', nodeId: ' ', env }), null);
  assert.equal(await resolveContextGraphConflict({ graphId: 'g', winnerNodeId: 'a', loserNodeId: '', env }), null);
  assert.equal(await queryContextGraphTimeline({ graphId: 'g', env: {} }), null);
  assert.equal(await forkContextGraph({ parentGraphId: ' ', env }), null);
  assert.equal(await mergeContextGraph({ targetGraphId: 'a', sourceGraphId: '', env }), null);
  assert.equal(await exportContextGraphKnowledgeBundle({ graphId: 'g', env: {} }), null);
  assert.equal(requests.length, 0);

  // Disabled persisted settings gate all bot v0.3 operations with 0 HTTP calls
  const store = openStore(t);
  const s = store.createSession({ title: 'Bot', mode: 'chat', agentId: 'general', metadata: { canonicalBotChat: true } });
  markSessionContextGraphSynced(store, s.id);
  writeContextGraphSettings(store, { enabled: false });
  assert.equal(await writeBotContextGraphNode({ store, sessionId: s.id, kind: 'fact', content: 'hi', env }), null);
  assert.equal(await resolveBotContextGraphConflict({ store, sessionId: s.id, winnerNodeId: 'a', loserNodeId: 'b', env }), null);
  assert.equal(await queryBotContextGraphTimeline({ store, sessionId: s.id, env }), null);
  assert.equal(await forkBotContextGraph({ store, parentSessionId: s.id, env }), null);
  assert.equal(await mergeBotForkContextGraph({ store, parentSessionId: s.id, sourceGraphId: 'other', env }), null);
  assert.equal(await exportBotKnowledgeBundle({ store, sessionId: s.id, env }), null);
  assert.equal(requests.length, 0);

  // botForkSync: false gates fork & merge even when enabled: true
  writeContextGraphSettings(store, { enabled: true, botForkSync: false });
  assert.equal(await forkBotContextGraph({ store, parentSessionId: s.id, env }), null);
  assert.equal(await mergeBotForkContextGraph({ store, parentSessionId: s.id, sourceGraphId: 'other', env }), null);
  assert.equal(requests.length, 0);

  // Pre-aborted AbortSignal -> fail-open without hitting server
  const aborted = AbortSignal.abort();
  const abortAdd = await addContextGraphNode({ graphId: 'g', kind: 'fact', content: 'x', env, signal: aborted });
  assert.equal(abortAdd?.applied, false);
  assert.equal(abortAdd?.fallbackReason, 'aborted');
  assert.equal(requests.length, 0);

  // Fail-open on 500, malformed JSON, bad shape, oversized 409 error body; never leak token
  const outcomes = await Promise.all([
    addContextGraphNode({ graphId: 'g_500', kind: 'fact', content: 'x', env }),
    addContextGraphNode({ graphId: 'huge_err', kind: 'fact', content: 'x', env }),
    updateContextGraphNode({ graphId: 'bad_json', nodeId: 'n1', content: 'y', env }),
    listContextGraphNodes({ graphId: 'bad_shape', env }),
    expandContextGraphNode({ graphId: 'bad_shape', nodeId: 'n1', env }),
    resolveContextGraphConflict({ graphId: 'bad_shape', winnerNodeId: 'a', loserNodeId: 'b', env }),
    queryContextGraphTimeline({ graphId: 'bad_shape', env }),
    forkContextGraph({ parentGraphId: 'bad_shape', env }),
    mergeContextGraph({ targetGraphId: 'bad_shape', sourceGraphId: 'src', env }),
    exportContextGraphKnowledgeBundle({ graphId: 'bad_shape', env }),
  ]);
  for (const outcome of outcomes) {
    assert.equal(outcome?.applied, false);
    assert.ok(outcome?.fallbackReason);
    assert.equal(JSON.stringify(outcome).includes(TEST_TOKEN), false);
  }
});

test('audit regressions: chunked error cap, deep token redaction, fork child ID precedence, child ingest failure & store throw safety', async (t) => {
  let childIngestStatus = 200;
  const { env, requests } = await startMockServer(t, (req, res) => {
    if (req.path === '/v1/graphs/chunked_err/nodes') {
      res.writeHead(409, { 'content-type': 'application/json' });
      // Stream >64KiB without Content-Length (chunked) and never end — client must abort immediately
      res.write(`{"ok":false,"error":{"message":"${'z'.repeat(70 * 1024)}`);
      return;
    }
    if (req.path === '/v1/graphs/g_leak/nodes') {
      if (req.body.onConflict === 'reject') {
        json(res, 409, {
          ok: false,
          error: {
            code: 'CAS_CONFLICT',
            message: `err ${TEST_TOKEN}`,
            resourceKey: `file:${TEST_TOKEN}`,
            actualHeadNodeId: `head_${TEST_TOKEN}`,
            expectedParentNodeId: `exp_${TEST_TOKEN}`,
          },
        });
        return;
      }
      json(res, 201, {
        ok: true,
        node: sampleNode({
          id: `n_${TEST_TOKEN}`,
          authorId: `bot:${TEST_TOKEN}`,
          resourceKey: `rk:${TEST_TOKEN}`,
          metadata: { nested: { secret: `leak ${TEST_TOKEN}` }, list: [TEST_TOKEN] },
          evidenceRefs: [{ kind: 'url', ref: `https://example.test/?t=${TEST_TOKEN}`, label: `lbl ${TEST_TOKEN}` }],
        }),
      });
      return;
    }
    if (req.path === '/v1/graphs/g_leak/knowledge-bundle') {
      json(res, 200, {
        ok: true,
        graphId: `g_${TEST_TOKEN}`,
        generatedAt: '2026-12-22T00:00:00.000Z',
        items: [{
          nodeId: `item_${TEST_TOKEN}`,
          content: 'Safe text',
          summary: 'Summary',
          kind: 'decision',
          authorId: `author_${TEST_TOKEN}`,
          authority: 'kb_verified',
          evidenceRefs: [{ kind: 'file', ref: `path/${TEST_TOKEN}.ts`, digest: `sha:${TEST_TOKEN}` }],
          dependsOn: [`dep_${TEST_TOKEN}`],
          validFrom: '2026-01-01T00:00:00.000Z',
        }],
        markdown: '## decision',
      });
      return;
    }
    if (req.path === '/v1/graphs/g_parent_id/fork') {
      json(res, 201, {
        ok: true,
        graphId: 'g_parent_id',
        childGraph: { id: 'g_actual_child' },
        nodeIdMap: { [`k_${TEST_TOKEN}`]: `v_${TEST_TOKEN}` },
        copiedNodeIds: [`v_${TEST_TOKEN}`],
      });
      return;
    }
    if (req.path === '/v1/graphs/g_self_fork/fork') {
      json(res, 201, { ok: true, graphId: 'g_self_fork' });
      return;
    }
    if (req.path.endsWith('/ingest-artifacts')) {
      json(res, childIngestStatus, childIngestStatus === 200
        ? { ok: true, ingestedSummary: { ingestedCount: 1, skippedCount: 0 } }
        : { ok: false, error: { code: 'INTERNAL' } });
      return;
    }
    if (req.path.endsWith('/merge')) {
      json(res, 200, { ok: true, graphId: 'target', addedNodes: [], skippedNodeIds: [], conflicts: [], addedEdges: [] });
      return;
    }
    json(res, 404, { ok: false });
  });

  // 1. Chunked >64KiB error response settles immediately as http_409 (not timeout)
  const t0 = Date.now();
  const chunkedErr = await addContextGraphNode({ graphId: 'chunked_err', kind: 'fact', content: 'hi', timeoutMs: 2_000, env });
  const elapsed = Date.now() - t0;
  assert.equal(chunkedErr?.applied, false);
  assert.equal(chunkedErr?.fallbackReason, 'http_409');
  assert.ok(elapsed < 1_000, `expected immediate abort on chunked >64KiB error, took ${elapsed}ms`);

  // 2. Deep token redaction across node metadata, evidenceRefs, CAS fields, fork maps & knowledge bundle
  const leakNode = await addContextGraphNode({ graphId: 'g_leak', kind: 'fact', content: 'hi', env });
  assert.equal(leakNode?.applied, true);
  assert.equal(JSON.stringify(leakNode).includes(TEST_TOKEN), false);
  assert.equal(leakNode?.node.metadata.nested.secret, 'leak [REDACTED]');
  assert.equal(leakNode?.node.evidenceRefs[0]?.ref, 'https://example.test/?t=[REDACTED]');

  const leakCas = await addContextGraphNode({
    graphId: 'g_leak', kind: 'artifact', resourceKey: 'file:x', content: 'v2', onConflict: 'reject', env,
  });
  assert.equal(leakCas?.fallbackReason, 'cas_conflict');
  assert.equal(JSON.stringify(leakCas).includes(TEST_TOKEN), false);

  const leakBundle = await exportContextGraphKnowledgeBundle({ graphId: 'g_leak', env });
  assert.equal(leakBundle?.applied, true);
  assert.equal(JSON.stringify(leakBundle).includes(TEST_TOKEN), false);

  // 3. Fork prefers childGraph.id over parent graphId, and rejects self-pointing childGraphId === parentGraphId
  const goodFork = await forkContextGraph({ parentGraphId: 'g_parent_id', env });
  assert.equal(goodFork?.applied, true);
  assert.equal(goodFork?.childGraphId, 'g_actual_child');
  assert.equal(JSON.stringify(goodFork).includes(TEST_TOKEN), false);

  const selfFork = await forkContextGraph({ parentGraphId: 'g_self_fork', env });
  assert.equal(selfFork?.applied, false);
  assert.equal(selfFork?.fallbackReason, 'invalid_response');

  // 4. syncForkArtifactsToParentGraph aborts merge when child ingest returns 500 (no silent stale merge)
  const store = openStore(t);
  const parent = store.createSession({ title: 'P', mode: 'chat', agentId: 'general', metadata: { canonicalBotChat: true } });
  const child = store.createSession({
    title: 'C',
    mode: 'subagent',
    agentId: 'general',
    parentSessionId: parent.id,
    metadata: { [CONTEXT_GRAPH_FORK_GRAPH_ID_KEY]: 'child_fork_g' },
  });
  for (const m of toolMessages(child.id)) store.appendMessage(child.id, m.role, m.parts);
  childIngestStatus = 500;
  const beforeFailedSync = requests.length;
  const failedSync = await syncForkArtifactsToParentGraph({ store, parentSessionId: parent.id, childSessionId: child.id, env });
  assert.equal(failedSync?.applied, false);
  assert.equal(failedSync?.fallbackReason, 'http_500');
  assert.equal(requests.slice(beforeFailedSync).some((r) => r.path.endsWith('/merge')), false);

  // 5. syncForkArtifactsToParentGraph tolerates store.getSession throwing (fail-open)
  childIngestStatus = 200;
  const throwingStore = {
    getDaemonControl: store.getDaemonControl.bind(store),
    setDaemonControl: store.setDaemonControl.bind(store),
    foldMessages: store.foldMessages.bind(store),
    updateSession: store.updateSession.bind(store),
    getSession() { throw new Error('sqlite busy'); },
  };
  const safeSync = await syncForkArtifactsToParentGraph({
    store: throwingStore,
    parentSessionId: parent.id,
    childSessionId: child.id,
    env,
  });
  assert.equal(safeSync?.applied, true);

  // 6. writeBotContextGraphNode with explicit graphId does NOT overwrite session's contextGraphGraphId
  markSessionContextGraphSynced(store, parent.id, 'session_own_graph');
  const extWrite = await writeBotContextGraphNode({
    store,
    sessionId: parent.id,
    graphId: 'g_leak',
    kind: 'fact',
    content: 'External graph write',
    env,
  });
  assert.equal(extWrite?.applied, true);
  assert.equal(store.getSession(parent.id)?.metadata?.[CONTEXT_GRAPH_GRAPH_ID_KEY], 'session_own_graph');
});

test('fetchContextGraphConflictEdges fetches ACL-scoped conflicts_with edges, ignores non-conflicts, redacts tokens, and fails open', async (t) => {
  const { env, requests } = await startMockServer(t, (req, res) => {
    const url = new URL(req.path, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/v1/graphs/g_edges') {
      json(res, 200, {
        ok: true,
        nodes: [sampleNode({ id: 'n_a' }), sampleNode({ id: 'n_b' })],
        edges: [
          {
            id: `e_conf_${TEST_TOKEN}`,
            graphId: 'g_edges',
            sourceId: 'n_a',
            targetId: `n_b_${TEST_TOKEN}`,
            kind: 'conflicts_with',
            weight: 1,
            metadata: { note: `secret ${TEST_TOKEN}`, nested: { tok: TEST_TOKEN } },
            createdAt: '2026-01-05T00:00:00.000Z',
          },
          {
            id: 'e_dep',
            graphId: 'g_edges',
            sourceId: 'n_a',
            targetId: 'n_b',
            kind: 'depends_on',
            weight: 1,
            metadata: {},
            createdAt: '2026-01-05T00:00:00.000Z',
          },
          {
            id: 'e_sup',
            graphId: 'g_edges',
            sourceId: 'n_a',
            targetId: 'n_b',
            kind: 'supersedes',
            weight: 1,
            metadata: {},
            createdAt: '2026-01-05T00:00:00.000Z',
          },
        ],
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/graphs/g_conflicts_prop') {
      json(res, 200, {
        ok: true,
        conflicts: [
          {
            id: 'e_c1',
            graphId: 'g_conflicts_prop',
            sourceId: 'n_1',
            targetId: 'n_2',
            kind: 'conflicts_with',
            weight: 1,
            metadata: {},
            createdAt: '2026-01-06T00:00:00.000Z',
          },
          {
            id: 'e_ignored',
            graphId: 'g_conflicts_prop',
            sourceId: 'n_1',
            targetId: 'n_3',
            kind: 'depends_on',
            weight: 1,
            metadata: {},
            createdAt: '2026-01-06T00:00:00.000Z',
          },
        ],
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/graphs/g_500') {
      json(res, 500, { ok: false, error: { message: `boom ${TEST_TOKEN}` } });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/graphs/g_bad_shape') {
      json(res, 200, { ok: true, nodes: [] });
      return;
    }
    json(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `missing ${TEST_TOKEN}` } });
  });

  const config = resolveContextGraphConfig(env);
  assert.ok(config);

  // Unconfigured or blank graphId -> null with 0 HTTP calls
  assert.equal(await fetchContextGraphConflictEdges(null, 'g_edges'), null);
  assert.equal(await fetchContextGraphConflictEdges(undefined, 'g_edges'), null);
  assert.equal(await fetchContextGraphConflictEdges(config, '   '), null);
  assert.equal(requests.length, 0);

  // Extracts conflicts_with from payload.edges, forwards viewerScopes, ignores depends_on/supersedes, redacts secrets
  const fromEdges = await fetchContextGraphConflictEdges(config, 'g_edges', {
    viewerScopes: ['team:core', ' team:core ', ''],
  });
  assert.equal(fromEdges?.applied, true);
  assert.equal(fromEdges?.graphId, 'g_edges');
  assert.equal(fromEdges?.conflicts.length, 1);
  assert.equal(fromEdges?.conflicts[0]?.id, 'e_conf_[REDACTED]');
  assert.equal(fromEdges?.conflicts[0]?.sourceId, 'n_a');
  assert.equal(fromEdges?.conflicts[0]?.targetId, 'n_b_[REDACTED]');
  assert.equal(fromEdges?.conflicts[0]?.kind, 'conflicts_with');
  assert.equal(fromEdges?.conflicts[0]?.metadata.note, 'secret [REDACTED]');
  assert.equal(fromEdges?.conflicts[0]?.metadata.nested.tok, '[REDACTED]');
  assert.equal(JSON.stringify(fromEdges).includes(TEST_TOKEN), false);
  assert.equal(requests[0]?.method, 'GET');
  assert.equal(requests[0]?.path, '/v1/graphs/g_edges?viewerScopes=team%3Acore');

  // Empty viewerScopes: [] preserves public-only `?viewerScopes=` and parses payload.conflicts
  const fromConflicts = await fetchContextGraphConflictEdges(config, 'g_conflicts_prop', {
    viewerScopes: [],
  });
  assert.equal(fromConflicts?.applied, true);
  assert.deepEqual(fromConflicts?.conflicts.map((e) => e.id), ['e_c1']);
  assert.equal(requests[1]?.path, '/v1/graphs/g_conflicts_prop?viewerScopes=');

  // Fail-open on 404, 500, invalid shape, and pre-aborted signal
  const notFound = await fetchContextGraphConflictEdges(config, 'g_missing');
  assert.equal(notFound?.applied, false);
  assert.equal(notFound?.fallbackReason, 'graph_not_found');
  assert.deepEqual(notFound?.conflicts, []);
  assert.equal(JSON.stringify(notFound).includes(TEST_TOKEN), false);

  const serverErr = await fetchContextGraphConflictEdges(config, 'g_500');
  assert.equal(serverErr?.applied, false);
  assert.equal(serverErr?.fallbackReason, 'http_500');
  assert.deepEqual(serverErr?.conflicts, []);
  assert.equal(JSON.stringify(serverErr).includes(TEST_TOKEN), false);

  const badShape = await fetchContextGraphConflictEdges(config, 'g_bad_shape');
  assert.equal(badShape?.applied, false);
  assert.equal(badShape?.fallbackReason, 'invalid_response');
  assert.deepEqual(badShape?.conflicts, []);

  const beforeAbort = requests.length;
  const aborted = await fetchContextGraphConflictEdges(config, 'g_edges', {
    signal: AbortSignal.abort(),
  });
  assert.equal(aborted?.applied, false);
  assert.equal(aborted?.fallbackReason, 'aborted');
  assert.deepEqual(aborted?.conflicts, []);
  assert.equal(requests.length, beforeAbort);
});

test('listContextGraphNodes parses inline conflicts or edges without issuing extra HTTP requests', async (t) => {
  const { env, requests } = await startMockServer(t, (req, res) => {
    const url = new URL(req.path, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/v1/graphs/g_inline_conflicts/nodes') {
      json(res, 200, {
        ok: true,
        nodes: [sampleNode({ id: 'n1' }), sampleNode({ id: 'n2' })],
        conflicts: [
          {
            id: `e_inline_${TEST_TOKEN}`,
            graphId: 'g_inline_conflicts',
            sourceId: 'n1',
            targetId: 'n2',
            kind: 'conflicts_with',
            weight: 1,
            metadata: { leak: TEST_TOKEN },
            createdAt: '2026-01-07T00:00:00.000Z',
          },
          {
            id: 'e_non_conflict',
            graphId: 'g_inline_conflicts',
            sourceId: 'n1',
            targetId: 'n2',
            kind: 'depends_on',
            weight: 1,
            metadata: {},
            createdAt: '2026-01-07T00:00:00.000Z',
          },
        ],
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/graphs/g_inline_edges/nodes') {
      json(res, 200, {
        ok: true,
        nodes: [sampleNode({ id: 'n1' }), sampleNode({ id: 'n2' })],
        edges: [
          {
            id: 'e_edge_conf',
            graphId: 'g_inline_edges',
            sourceId: 'n1',
            targetId: 'n2',
            kind: 'conflicts_with',
            weight: 1,
            metadata: {},
            createdAt: '2026-01-07T00:00:00.000Z',
          },
          {
            id: 'e_edge_sup',
            graphId: 'g_inline_edges',
            sourceId: 'n1',
            targetId: 'n2',
            kind: 'supersedes',
            weight: 1,
            metadata: {},
            createdAt: '2026-01-07T00:00:00.000Z',
          },
        ],
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/graphs/g_plain_nodes/nodes') {
      json(res, 200, {
        ok: true,
        nodes: [sampleNode({ id: 'n1' })],
      });
      return;
    }
    json(res, 404, { ok: false });
  });

  // 1. Inline `conflicts` parsed & filtered to `conflicts_with`, secrets redacted, exactly 1 HTTP request
  const fromInlineConflicts = await listContextGraphNodes({
    graphId: 'g_inline_conflicts',
    viewerScopes: ['team:core'],
    env,
  });
  assert.equal(fromInlineConflicts?.applied, true);
  assert.equal(requests.length, 1);
  assert.equal(fromInlineConflicts?.conflicts?.length, 1);
  assert.equal(fromInlineConflicts?.conflicts?.[0]?.id, 'e_inline_[REDACTED]');
  assert.equal(fromInlineConflicts?.conflicts?.[0]?.metadata.leak, '[REDACTED]');
  assert.equal(JSON.stringify(fromInlineConflicts).includes(TEST_TOKEN), false);

  // 2. Inline `edges` parsed & filtered to `conflicts_with`, exactly 1 additional HTTP request
  const fromInlineEdges = await listContextGraphNodes({
    graphId: 'g_inline_edges',
    env,
  });
  assert.equal(fromInlineEdges?.applied, true);
  assert.equal(requests.length, 2);
  assert.deepEqual(fromInlineEdges?.conflicts?.map((e) => e.id), ['e_edge_conf']);

  // 3. Plain `/nodes` response without `conflicts`/`edges` leaves `conflicts` undefined and issues no fallback request
  const plain = await listContextGraphNodes({
    graphId: 'g_plain_nodes',
    env,
  });
  assert.equal(plain?.applied, true);
  assert.equal(requests.length, 3);
  assert.equal(plain?.conflicts, undefined);
});
