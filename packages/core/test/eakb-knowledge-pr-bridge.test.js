import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildProposalFromKnowledgeBundle,
  computeProposalIdempotencyKey,
  createEakbProposal,
  describeEakbConnection,
  distillGraphToEakbProposal,
  EAKB_SETTINGS_KEY,
  getEakbProposal,
  isActiveKnowledgeBundle,
  listEakbProposals,
  probeEakbHealth,
  readEakbSettings,
  readEakbSpan,
  resolveEakbConfig,
  reviewEakbProposal,
  searchEakbHybrid,
  writeEakbSettings
} from '../dist/eakb/index.js';
import { SqliteStateStore } from '../dist/storage.js';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';

const TEST_KEY = 'eakb-test-api-key';

function json(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

function sampleProposal(overrides = {}) {
  return {
    proposal_id: 'prop-1',
    corpus_id: 'corp.finance.2026',
    title: '验收条款',
    authority_tier: 'l1_verified_agent',
    content: '第三期验收通过后付款',
    status: 'pending',
    proposer_id: 'agent-writer',
    evidence_refs: [{ kind: 'eakb_span', ref: 'span:doc.HT-2026-0088:sec.3.2', digest: 'sha256:abc' }],
    source_graph_id: 'ch_graph_1',
    source_channel_id: 'chan-1',
    ...overrides
  };
}

function closeStore(store) {
  if (store?.db?.isOpen) store.db.close();
}

function openFileStore(t, prefix) {
  const dir = createTempDir(t, prefix);
  const dbPath = join(dir, 'state.db');
  const store = new SqliteStateStore(dbPath);
  t.after(() => closeStore(store));
  return { dir, dbPath, store };
}

async function startEakbStub(t, handler) {
  const requests = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        body = raw;
      }
      const recorded = {
        method: request.method,
        path: request.url,
        apiKey: request.headers['x-api-key'],
        authorization: request.headers.authorization ?? null,
        body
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
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    baseUrl,
    requests,
    env: { EAKB_BASE_URL: baseUrl, EAKB_API_KEY: TEST_KEY }
  };
}

function queryOf(path) {
  const url = new URL(path, 'http://127.0.0.1');
  return url.searchParams;
}

test('EAKB KV settings persist across reopen and connection describe redacts secrets [AC:stage-a-im-context-kb-bridge#AC-5]', (t) => {
  const { dbPath, store } = openFileStore(t, 'eakb-settings-');

  const written = writeEakbSettings(store, {
    enabled: true,
    defaultCorpusId: 'corp.finance.2026',
    timeoutMs: 1200,
    defaultAuthorityTier: 'l1_verified_agent',
    baseUrl: 'http://127.0.0.1:18080/eakb',
    apiKey: TEST_KEY
  });
  assert.equal(written.defaultCorpusId, 'corp.finance.2026');
  assert.equal(written.timeoutMs, 1200);
  assert.equal(written.baseUrl, 'http://127.0.0.1:18080/eakb');
  assert.equal('apiKey' in written, false);
  assert.equal('api_key' in written, false);

  const persisted = store.getDaemonControl(EAKB_SETTINGS_KEY);
  const persistedJson = JSON.stringify(persisted);
  assert.equal(persistedJson.includes(TEST_KEY), false);
  assert.equal(persistedJson.includes('apiKey'), false);
  assert.equal(persistedJson.includes('api_key'), false);

  closeStore(store);
  const reopened = new SqliteStateStore(dbPath);
  t.after(() => closeStore(reopened));
  const read = readEakbSettings(reopened);
  assert.equal(read.defaultCorpusId, 'corp.finance.2026');
  assert.equal(read.baseUrl, 'http://127.0.0.1:18080/eakb');
  assert.equal(read.timeoutMs, 1200);

  const env = {
    EAKB_BASE_URL: 'http://kb.example.internal:8443/prefix',
    EAKB_API_KEY: TEST_KEY
  };
  const described = describeEakbConnection(env, reopened);
  assert.equal(described.configured, true);
  assert.equal(described.endpointHost, '127.0.0.1:18080');
  const describedJson = JSON.stringify(described);
  assert.equal(describedJson.includes(TEST_KEY), false);
  assert.equal(describedJson.includes('/eakb'), false);
  assert.equal(describedJson.includes('/prefix'), false);

  const resolved = resolveEakbConfig(env, { store: reopened });
  assert.ok(resolved);
  assert.equal(resolved.baseUrl, 'http://127.0.0.1:18080/eakb');
  assert.equal(resolved.apiKey, TEST_KEY);
  assert.equal(resolved.timeoutMs, 1200);
});

test('buildProposalFromKnowledgeBundle dedupes evidence and accepts native CG v0.3 bundles [AC:stage-a-im-context-kb-bridge#AC-5]', () => {
  const bundle = {
    graphId: 'ch_graph_1',
    markdown: '# 验收条款\n第三期验收通过后付款',
    items: [{ id: 'n1', text: '付款条件' }],
    evidenceRefs: [
      { kind: 'eakb_span', ref: 'span:doc.HT-2026-0088:sec.3.2', digest: 'sha256:abc', label: '付款条款' },
      { kind: 'eakb_span', ref: 'span:doc.HT-2026-0088:sec.3.2', digest: 'sha256:abc', label: 'dup' },
      { kind: 'im_event', ref: 'evt-9', digest: 'sha256:def' }
    ]
  };
  const opts = {
    corpusId: 'corp.finance.2026',
    channelId: 'chan-1',
    authorityTier: 'l1_verified_agent'
  };
  const first = buildProposalFromKnowledgeBundle(bundle, opts);
  const second = buildProposalFromKnowledgeBundle(bundle, opts);
  assert.equal(first.source_graph_id, 'ch_graph_1');
  assert.equal(first.source_channel_id, 'chan-1');
  assert.equal(first.authority_tier, 'l1_verified_agent');
  assert.equal(first.evidence_refs.length, 2);
  assert.equal(first.evidence_refs[0].excerpt, '付款条款');
  assert.equal(first.idempotency_key, second.idempotency_key);
  assert.match(first.idempotency_key, /^[a-f0-9]{64}$/);
  assert.equal(first.content.includes('第三期验收'), true);

  const native = buildProposalFromKnowledgeBundle({
    graphId: 'ch_graph_native',
    markdown: '# 频道知识\n验收后付款',
    items: [{
      nodeId: 'node-1',
      content: '第三期验收通过后付款',
      summary: '付款条件',
      kind: 'decision',
      evidenceRefs: [{ kind: 'eakb_span', ref: 'span:doc.HT:3.2', label: '验收条款' }]
    }]
  }, {
    corpusId: 'corp.finance.2026',
    channelId: 'chan-native'
  });
  assert.ok(native.content);
  assert.equal(native.content.includes('验收后付款'), true);
  assert.equal(native.evidence_refs.length, 1);
  assert.equal(native.evidence_refs[0].kind, 'eakb_span');
  assert.equal(native.evidence_refs[0].ref, 'span:doc.HT:3.2');
  assert.equal(native.evidence_refs[0].excerpt, '验收条款');
  assert.equal(native.source_graph_id, 'ch_graph_native');
  assert.equal(native.source_channel_id, 'chan-native');
  assert.equal(native.authority_tier, 'l1_verified_agent');
  assert.match(native.idempotency_key, /^[a-f0-9]{64}$/);
});

test('EAKB HTTP client talks to a local stub for health, search, span, and Knowledge PRs [AC:stage-a-im-context-kb-bridge#AC-5]', async (t) => {
  const stub = await startEakbStub(t, (request, response) => {
    if (request.method === 'GET' && request.path === '/healthz') {
      json(response, 200, { status: 'ok', uptime_s: 12 });
      return;
    }
    if (request.method === 'POST' && request.path === '/v1/search/hybrid') {
      json(response, 200, { status: 'ok', hits: [{ snippet: '尾款', score: 0.9 }] });
      return;
    }
    if (request.method === 'POST' && request.path === '/v1/docs/read-span') {
      json(response, 200, { status: 'ok', content: '第三期验收条款' });
      return;
    }
    if (request.method === 'POST' && request.path === '/v1/proposals') {
      json(response, 201, { proposal: sampleProposal({ title: request.body.title }), deduped: false });
      return;
    }
    if (request.method === 'GET' && request.path?.startsWith('/v1/proposals?')) {
      json(response, 200, { proposals: [sampleProposal()] });
      return;
    }
    if (request.method === 'GET' && request.path === '/v1/proposals/prop-1') {
      json(response, 200, sampleProposal());
      return;
    }
    if (request.method === 'POST' && request.path === '/v1/proposals/prop-1/review') {
      if (request.body.allow_override_l0 !== true) {
        json(response, 409, {
          code: 'conflict',
          message: 'conflict with current resource state',
          request_id: 'req-l0-1'
        });
        return;
      }
      json(response, 200, { proposal: sampleProposal({ status: 'merged' }) });
      return;
    }
    json(response, 404, { code: 'not_found', message: 'resource not found' });
  });

  const health = await probeEakbHealth({ env: stub.env });
  assert.equal(health.configured, true);
  assert.equal(health.reachable, true);
  assert.equal(health.status, 'ok');
  assert.equal(stub.requests[0]?.path, '/healthz');
  assert.equal(stub.requests[0]?.apiKey, TEST_KEY);
  assert.equal(stub.requests[0]?.authorization, null);

  const search = await searchEakbHybrid(
    { query: '验收付款', corpus_ids: ['corp.finance.2026'] },
    { env: stub.env }
  );
  assert.equal(search.ok, true);
  assert.equal(search.data.hits[0].snippet, '尾款');
  assert.equal(stub.requests.some((row) => row.method === 'POST' && row.path === '/v1/search/hybrid'), true);

  const span = await readEakbSpan(
    { span_ref: { doc_ref: { corpus_id: 'c', doc_id: 'd', version_id: 'v' } }, max_chars: 400 },
    { env: stub.env }
  );
  assert.equal(span.ok, true);
  assert.equal(span.data.content, '第三期验收条款');
  assert.equal(stub.requests.some((row) => row.method === 'POST' && row.path === '/v1/docs/read-span'), true);

  const created = await createEakbProposal({
    corpus_id: 'corp.finance.2026',
    title: '验收条款',
    authority_tier: 'l1_verified_agent',
    content: '第三期验收通过后付款',
    evidence_refs: [{ kind: 'eakb_span', ref: 'span:1' }]
  }, { env: stub.env });
  assert.equal(created.ok, true);
  assert.equal(created.statusCode, 201);
  assert.equal(created.data.proposal.proposal_id, 'prop-1');
  const createReq = stub.requests.find((row) => row.method === 'POST' && row.path === '/v1/proposals');
  assert.equal(createReq?.apiKey, TEST_KEY);
  assert.equal(createReq?.authorization, null);

  const listed = await listEakbProposals({
    status: 'pending',
    corpus_id: 'corp.finance.2026',
    source_graph_id: 'ch_graph_1'
  }, { env: stub.env });
  assert.equal(listed.ok, true);
  assert.equal(listed.data.proposals.length, 1);
  const listReq = stub.requests.find((row) => row.method === 'GET' && row.path?.startsWith('/v1/proposals?'));
  assert.ok(listReq);
  const filters = queryOf(listReq.path);
  assert.equal(filters.get('status'), 'pending');
  assert.equal(filters.get('corpus_id'), 'corp.finance.2026');
  assert.equal(filters.get('source_graph_id'), 'ch_graph_1');

  const got = await getEakbProposal('prop-1', { env: stub.env });
  assert.equal(got.ok, true);
  assert.equal(got.data.proposal_id, 'prop-1');
  assert.equal(got.data.title, '验收条款');
  assert.equal(stub.requests.some((row) => row.method === 'GET' && row.path === '/v1/proposals/prop-1'), true);

  const blocked = await reviewEakbProposal('prop-1', { decision: 'approve' }, { env: stub.env });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.statusCode, 409);
  assert.equal(blocked.reason, 'http_409');
  assert.equal(blocked.conflict.code, 'conflict');
  assert.equal(blocked.conflict.message, 'conflict with current resource state');
  assert.equal(blocked.conflict.requestId, 'req-l0-1');
  assert.equal(blocked.conflict.body.code, 'conflict');

  const merged = await reviewEakbProposal(
    'prop-1',
    { decision: 'approve', allow_override_l0: true, review_note: 'admin override' },
    { env: stub.env }
  );
  assert.equal(merged.ok, true);
  assert.equal(merged.data.proposal.status, 'merged');
  const overrideReq = stub.requests.find((row) =>
    row.method === 'POST' && row.path === '/v1/proposals/prop-1/review' && row.body?.allow_override_l0 === true
  );
  assert.ok(overrideReq);
});

test('distillGraphToEakbProposal uses store defaultCorpusId and emits a receipt [AC:stage-a-im-context-kb-bridge#AC-5]', async (t) => {
  const { store } = openFileStore(t, 'eakb-distill-');
  writeEakbSettings(store, {
    enabled: true,
    defaultCorpusId: 'corp.finance.2026',
    defaultAuthorityTier: 'l1_verified_agent'
  });

  const stub = await startEakbStub(t, (request, response) => {
    if (request.method === 'POST' && request.path === '/v1/proposals') {
      json(response, 201, {
        proposal: sampleProposal({
          title: request.body.title,
          content: request.body.content,
          evidence_refs: request.body.evidence_refs,
          source_graph_id: request.body.source_graph_id,
          source_channel_id: request.body.source_channel_id,
          idempotency_key: request.body.idempotency_key
        }),
        deduped: false
      });
      return;
    }
    json(response, 500, { code: 'internal_error' });
  });

  const receipts = [];
  const outcome = await distillGraphToEakbProposal({
    bundle: {
      graphId: 'ch_graph_1',
      markdown: '频道活跃知识：验收后付款',
      evidenceRefs: [{ kind: 'eakb_span', ref: 'span:doc.HT:3.2', digest: 'sha256:abc' }]
    },
    env: stub.env,
    store,
    channelId: 'chan-1',
    title: '频道验收知识',
    onReceipt: (proposal) => {
      receipts.push(proposal);
    }
  });

  assert.equal(outcome.applied, true);
  assert.equal(outcome.proposal.proposal_id, 'prop-1');
  assert.equal(outcome.request.authority_tier, 'l1_verified_agent');
  assert.equal(outcome.request.source_channel_id, 'chan-1');
  assert.equal(outcome.request.corpus_id, 'corp.finance.2026');
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].proposal_id, 'prop-1');
  const posted = stub.requests.find((row) => row.path === '/v1/proposals');
  assert.equal(posted.body.corpus_id, 'corp.finance.2026');
  assert.equal(posted.body.evidence_refs[0].ref, 'span:doc.HT:3.2');
  assert.match(posted.body.idempotency_key, /^[a-f0-9]{64}$/);
});

test('EAKB client and distill bridge fail open when disabled or the bundle is empty [AC:stage-a-im-context-kb-bridge#AC-5]', async (t) => {
  const { store } = openFileStore(t, 'eakb-failopen-');
  writeEakbSettings(store, { enabled: false, defaultCorpusId: 'corp.finance.2026' });
  const env = { EAKB_BASE_URL: 'http://127.0.0.1:9', EAKB_API_KEY: TEST_KEY };

  let unconfigured;
  await assert.doesNotReject(async () => {
    unconfigured = await createEakbProposal({
      corpus_id: 'corp.finance.2026',
      title: 'x',
      authority_tier: 'l1_verified_agent',
      content: 'y',
      evidence_refs: []
    }, { env, store });
  });
  assert.equal(unconfigured.ok, false);
  assert.equal(unconfigured.reason, 'disabled');

  let skipped;
  await assert.doesNotReject(async () => {
    skipped = await distillGraphToEakbProposal({
      bundle: { graphId: 'g1', markdown: 'active' },
      env,
      store,
      corpusId: 'corp.finance.2026'
    });
  });
  assert.equal(skipped.applied, false);
  assert.equal(skipped.fallbackReason, 'disabled');

  writeEakbSettings(store, { enabled: true });
  let empty;
  await assert.doesNotReject(async () => {
    empty = await distillGraphToEakbProposal({
      bundle: { graphId: 'g1', markdown: '   ', items: [] },
      env,
      store
    });
  });
  assert.equal(empty.applied, false);
  assert.equal(empty.fallbackReason, 'empty_bundle');
});

test('EAKB list proposals keeps numeric-string limit query params [AC:stage-a-im-context-kb-bridge#AC-13]', async (t) => {
  const stub = await startEakbStub(t, (request, response) => {
    if (request.method === 'GET' && request.path?.startsWith('/v1/proposals')) {
      json(response, 200, { proposals: [sampleProposal()] });
      return;
    }
    json(response, 404, { code: 'not_found', message: 'resource not found' });
  });

  const listed = await listEakbProposals({ limit: '2' }, { env: stub.env });
  assert.equal(listed.ok, true);
  const listReq = stub.requests.find((row) => row.method === 'GET' && row.path?.startsWith('/v1/proposals'));
  assert.ok(listReq);
  assert.equal(queryOf(listReq.path).get('limit'), '2');
});

test('EAKB successful responses redact echoed API keys [AC:stage-a-im-context-kb-bridge#AC-5] [AC:stage-a-im-context-kb-bridge#AC-21]', async (t) => {
  const stub = await startEakbStub(t, (request, response) => {
    if (request.method === 'POST' && request.path === '/v1/search/hybrid') {
      json(response, 200, { hits: [{ snippet: `leak ${TEST_KEY}` }], api_key: TEST_KEY });
      return;
    }
    if (request.method === 'GET' && request.path === '/healthz') {
      json(response, 200, { status: `ok ${TEST_KEY}` });
      return;
    }
    if (request.method === 'GET' && request.path?.startsWith('/v1/proposals')) {
      json(response, 200, { proposals: [sampleProposal({ title: `title ${TEST_KEY}` })] });
      return;
    }
    json(response, 404, { code: 'not_found', message: 'resource not found' });
  });

  const searched = await searchEakbHybrid({ query: '验收' }, { env: stub.env });
  assert.equal(searched.ok, true);
  assert.equal(JSON.stringify(searched.data).includes(TEST_KEY), false);

  const health = await probeEakbHealth({ env: stub.env });
  assert.equal(String(health.status ?? '').includes(TEST_KEY), false);

  const listed = await listEakbProposals({}, { env: stub.env });
  assert.equal(listed.ok, true);
  assert.equal(JSON.stringify(listed.data).includes(TEST_KEY), false);
});

const ITEM_BODY_FIELDS = ['content', 'text', 'markdown', 'summary', 'title'];

test('isActiveKnowledgeBundle decides items-only bundles by item body [AC:stage-a-im-context-kb-bridge#AC-5]', () => {
  for (const bundle of [null, undefined, 'bundle', 123, ['arr']]) {
    assert.equal(isActiveKnowledgeBundle(bundle), false);
  }
  assert.equal(isActiveKnowledgeBundle({ items: [{ content: '无图 ID' }] }), false);

  const nonPlain = [null, 'plain', 123, ['arr'], Object.assign(['arr'], { content: '数组不算条目' })];
  assert.equal(isActiveKnowledgeBundle({ graphId: 'g_items', items: nonPlain }), false);

  const blank = [
    {},
    { content: '', text: '   ', markdown: '\n\t', summary: '', title: ' ' },
    { content: 42, text: null, markdown: {}, summary: ['x'], title: true }
  ];
  assert.equal(isActiveKnowledgeBundle({ graphId: 'g_items', items: blank }), false);

  for (const field of ITEM_BODY_FIELDS) {
    const items = [...nonPlain, ...blank, { [field]: `来自 ${field}` }];
    assert.equal(isActiveKnowledgeBundle({ graphId: 'g_items', items }), true, field);
    assert.equal(isActiveKnowledgeBundle({ graph_id: 'g_items', items }), true, field);
  }
});

test('buildProposalFromKnowledgeBundle assembles items-only bundles by field priority [AC:stage-a-im-context-kb-bridge#AC-5]', () => {
  const docRef = { corpus_id: 'corp.finance.2026', doc_id: 'HT-2026-0088', version_id: 'v3' };
  const bundle = {
    graphId: 'ch_graph_items',
    items: [
      {
        content: '  正文-content  ',
        text: '忽略-text',
        markdown: '忽略-markdown',
        summary: '忽略-summary',
        title: '忽略-title',
        evidenceRefs: [{ kind: 'eakb_span', ref: 'span:a', digest: 'sha256:a', label: '条款A', docRef }]
      },
      null,
      'plain',
      123,
      ['arr'],
      { content: '   ', title: '' },
      { content: ' ', text: '正文-text', markdown: '忽略-markdown', summary: '忽略-summary', title: '忽略-title' },
      {
        content: 42,
        markdown: '正文-markdown',
        summary: '忽略-summary',
        title: '忽略-title',
        evidence_refs: [
          { kind: 'eakb_span', ref: 'span:a', digest: 'sha256:a', label: '重复' },
          { kind: 'im_event', ref: 'evt-1', label: '事件一' }
        ]
      },
      { summary: '正文-summary', title: '忽略-title' },
      { title: '正文-title' }
    ]
  };
  const opts = { corpusId: 'corp.finance.2026' };
  const request = buildProposalFromKnowledgeBundle(bundle, opts);

  assert.equal(
    request.content,
    ['正文-content', '正文-text', '正文-markdown', '正文-summary', '正文-title'].join('\n\n')
  );
  assert.equal(request.title, 'Knowledge bundle ch_graph_items');
  assert.equal(request.source_graph_id, 'ch_graph_items');
  assert.equal(request.metadata.item_count, bundle.items.length);
  assert.deepEqual(request.evidence_refs, [
    { kind: 'eakb_span', ref: 'span:a', digest: 'sha256:a', excerpt: '条款A', doc_ref: docRef },
    { kind: 'im_event', ref: 'evt-1', excerpt: '事件一' }
  ]);
  assert.match(request.idempotency_key, /^[a-f0-9]{64}$/);
  assert.equal(request.idempotency_key, computeProposalIdempotencyKey(request));
  assert.equal(buildProposalFromKnowledgeBundle(bundle, opts).idempotency_key, request.idempotency_key);

  const changed = buildProposalFromKnowledgeBundle(
    { ...bundle, items: [...bundle.items, { text: '新增条目' }] },
    opts
  );
  assert.notEqual(changed.idempotency_key, request.idempotency_key);
});

test('distillGraphToEakbProposal submits an items-only bundle and emits a receipt [AC:stage-a-im-context-kb-bridge#AC-5]', async (t) => {
  const { store } = openFileStore(t, 'eakb-distill-items-');
  writeEakbSettings(store, { enabled: true, defaultCorpusId: 'corp.finance.2026' });
  const stub = await startEakbStub(t, (request, response) => {
    if (request.method === 'POST' && request.path === '/v1/proposals') {
      json(response, 201, { proposal: sampleProposal({ content: request.body.content }), deduped: false });
      return;
    }
    json(response, 500, { code: 'internal_error' });
  });

  const receipts = [];
  const outcome = await distillGraphToEakbProposal({
    bundle: {
      graphId: 'ch_graph_items',
      items: [
        { summary: '验收后付款', evidenceRefs: [{ kind: 'eakb_span', ref: 'span:s' }] },
        { title: '付款条款', evidence_refs: [{ kind: 'im_event', ref: 'evt-2' }] },
        { text: '尾款 10%' }
      ]
    },
    env: stub.env,
    store,
    onReceipt: (proposal) => {
      receipts.push(proposal);
    }
  });

  const content = '验收后付款\n\n付款条款\n\n尾款 10%';
  assert.equal(outcome.applied, true);
  assert.equal(stub.requests.length, 1);
  const { body } = stub.requests[0];
  assert.equal(body.content, content);
  assert.equal(body.title, 'Knowledge bundle ch_graph_items');
  assert.deepEqual(body.evidence_refs.map((ref) => ref.ref), ['span:s', 'evt-2']);
  assert.match(body.idempotency_key, /^[a-f0-9]{64}$/);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].content, content);
});
