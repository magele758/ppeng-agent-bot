import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { join } from 'node:path';
import {
  RawAgentRuntime,
  channelContextGraphId,
  createImChannelService,
  roomContextGraphId,
  sessionContextGraphId,
  type RequestAuth
} from '@ppeng/agent-core';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { buildRoutePolicy } from '../dist/access/policy.js';
import { enforceRouteAccess } from '../dist/access/enforce.js';
import { eakbRoutes } from '../dist/routes/eakb.js';
import { imRoutes } from '../dist/routes/im.js';
import { contextGraphRoutes } from '../dist/routes/context-graph.js';
import { sessionsRoutes } from '../dist/routes/sessions.js';
import { Router } from '../dist/routing.js';

const SECRET = 'stage-a-secret-must-never-return';
const pending = new WeakMap<Server, Set<Promise<void>>>();

type CallOpts = {
  user?: string | null;
  admin?: boolean;
  tenant?: string;
};

function adapter() {
  return {
    name: 'stage-a-routes',
    async runTurn() { return { stopReason: 'end' as const, assistantParts: [] }; },
    async summarizeMessages() { return ''; }
  };
}

function runtime(dir: string): RawAgentRuntime {
  return new RawAgentRuntime({ repoRoot: dir, stateDir: join(dir, 'state'), modelAdapter: adapter() });
}

function authFor(request: IncomingMessage): RequestAuth {
  if (request.headers['x-test-anonymous'] === '1') {
    return { isolate: true, labProxy: true, admin: false, user: null };
  }
  const userId = typeof request.headers['x-test-user'] === 'string' && request.headers['x-test-user']
    ? request.headers['x-test-user']
    : 'user-a';
  const tenantId = typeof request.headers['x-test-tenant'] === 'string' && request.headers['x-test-tenant']
    ? request.headers['x-test-tenant']
    : 'tenant-a';
  return {
    isolate: true,
    labProxy: true,
    admin: request.headers['x-test-admin'] === '1',
    user: { id: userId, tenantId }
  };
}

function routerFor(rt: RawAgentRuntime, env: NodeJS.ProcessEnv): Router {
  return new Router({
    policy: buildRoutePolicy({ runtime: rt, owners: rt.store.resourceOwners() }),
    readBody: async (request) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString('utf8');
      return text ? JSON.parse(text) : {};
    }
  }).addAll(imRoutes(rt)).addAll(contextGraphRoutes(rt, env)).addAll(eakbRoutes(rt, env)).addAll(sessionsRoutes(rt));
}

function serve(router: Router): Server {
  const active = new Set<Promise<void>>();
  const server = createServer((request, response) => {
    const task = (async () => {
      try {
        const found = await router.dispatch(
          request,
          response,
          new URL(request.url ?? '/', 'http://127.0.0.1'),
          authFor(request)
        );
        if (!found) { response.statusCode = 404; response.end(JSON.stringify({ error: 'not_found' })); }
      } catch (error) {
        const status = error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number' ? error.statusCode : 500;
        response.statusCode = status;
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      }
    })();
    active.add(task);
    void task.finally(() => active.delete(task));
  });
  pending.set(server, active);
  return server;
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
  const tasks = pending.get(server);
  if (tasks) await Promise.allSettled([...tasks]);
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function call<T>(url: string, method = 'GET', payload?: unknown, opts: CallOpts = {}): Promise<{ status: number; body: T; raw: string }> {
  const headers: Record<string, string> = {};
  if (opts.user === null) headers['x-test-anonymous'] = '1';
  else if (opts.user) headers['x-test-user'] = opts.user;
  if (opts.admin) headers['x-test-admin'] = '1';
  if (opts.tenant) headers['x-test-tenant'] = opts.tenant;
  if (payload !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(url, {
    method,
    headers,
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) })
  });
  const raw = await response.text();
  return { status: response.status, body: (raw ? JSON.parse(raw) : {}) as T, raw };
}

test('Stage A closes IM -> Context Graph -> EAKB proposal/review loop [AC:stage-a-im-context-kb-bridge#AC-7]', async (t) => {
  const dir = createTempDir(t, 'stage-a-routes-');
  const seenGraph: string[] = [];
  const upstream = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://upstream');
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> : {};
    assert.ok(request.headers.authorization === `Bearer ${SECRET}` || request.headers['x-api-key'] === SECRET);
    response.setHeader('content-type', 'application/json');
    if (url.pathname.endsWith('/knowledge-bundle')) {
      seenGraph.push(url.pathname);
      const graphId = decodeURIComponent(url.pathname.split('/')[3] ?? '');
      response.end(JSON.stringify({ graphId, generatedAt: new Date().toISOString(), items: [{ nodeId: 'n1', content: 'A verified fact', kind: 'fact', evidenceRefs: [{ kind: 'url', ref: 'https://evidence.test/1' }] }], markdown: '# Stage A\\nA verified fact' }));
      return;
    }
    if (url.pathname === '/v1/proposals' && request.method === 'POST') {
      assert.equal(body.corpus_id, 'corp-stage-a');
      response.end(JSON.stringify({ proposal: { proposal_id: 'pr-1', corpus_id: 'corp-stage-a', title: body.title, content: body.content, evidence_refs: body.evidence_refs, authority_tier: body.authority_tier, status: 'pending' }, deduped: false }));
      return;
    }
    if (url.pathname === '/v1/proposals/pr-1/review') {
      assert.equal(body.decision, 'approve');
      response.end(JSON.stringify({ proposal: { proposal_id: 'pr-1', corpus_id: 'corp-stage-a', title: 'Stage A', content: 'A verified fact', authority_tier: 'l1_verified_agent', status: 'approved' } }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: SECRET }));
  });
  const upstreamUrl = await listen(upstream);
  const env: NodeJS.ProcessEnv = { CONTEXT_GRAPH_URL: upstreamUrl, CONTEXT_GRAPH_TOKEN: SECRET, EAKB_BASE_URL: upstreamUrl, EAKB_API_KEY: SECRET };
  const rt = runtime(dir);
  const daemon = serve(routerFor(rt, env));
  const root = await listen(daemon);
  try {
    const created = await call<{ channel: { id: string } }>(`${root}/api/im/channels`, 'POST', { kind: 'bbs_topic', title: 'Stage A topic' });
    assert.equal(created.status, 201);
    const channelId = created.body.channel.id;
    const graphId = channelContextGraphId(channelId);
    const posted = await call<{ event: { seq: number }; deduped: boolean }>(`${root}/api/im/channels/${channelId}/events`, 'POST', { body: 'Ship the verified fact', idempotencyKey: 'stage-a-1' });
    assert.equal(posted.status, 201);
    assert.equal(posted.body.event.seq, 1);
    const duplicate = await call<{ event: { seq: number }; deduped: boolean }>(`${root}/api/im/channels/${channelId}/events`, 'POST', { body: 'Ship the verified fact', idempotencyKey: 'stage-a-1' });
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.body.deduped, true);
    const bundle = await call<{ applied: boolean; graphId: string; markdown: string }>(`${root}/api/context-graph/graphs/${graphId}/knowledge-bundle`, 'POST', {});
    assert.equal(bundle.status, 200);
    assert.equal(bundle.body.applied, true);
    const proposal = await call<{ applied: boolean; proposal: { proposal_id: string } }>(`${root}/api/eakb/distill`, 'POST', { corpusId: 'corp-stage-a', bundle: { graphId: bundle.body.graphId, markdown: bundle.body.markdown, items: [{ nodeId: 'n1', content: 'A verified fact', evidenceRefs: [{ kind: 'url', ref: 'https://evidence.test/1' }] }] } });
    assert.equal(proposal.status, 201);
    assert.equal(proposal.body.proposal.proposal_id, 'pr-1');
    const reviewed = await call<{ proposal: { status: string } }>(`${root}/api/eakb/proposals/pr-1/review`, 'POST', { decision: 'approve', review_note: 'verified' }, { user: 'admin', admin: true });
    assert.equal(reviewed.status, 200);
    assert.equal(reviewed.body.proposal.status, 'approved');
    assert.equal(reviewed.raw.includes(SECRET), false);
    assert.ok(seenGraph.some((path) => path.includes(graphId)));
  } finally {
    await close(daemon);
    await close(upstream);
    await rt.destroy();
  }
});

test('Stage A rejects invalid input and enforces route access for IM/EAKB settings/review [AC:stage-a-im-context-kb-bridge#AC-8]', async (t) => {
  const dir = createTempDir(t, 'stage-a-rbac-');
  const rt = runtime(dir);
  try {
    const policy = buildRoutePolicy({ runtime: rt, owners: rt.store.resourceOwners() });
    const anonymous: RequestAuth = { isolate: true, admin: false, user: undefined };
    const user: RequestAuth = { isolate: true, admin: false, user: { id: 'user-a' } };
    const admin: RequestAuth = { isolate: true, admin: true, user: { id: 'admin' } };
    await assert.rejects(() => enforceRouteAccess(policy.get('POST /api/im/channels')!, { auth: anonymous } as never), /login_required/);
    await assert.rejects(() => enforceRouteAccess(policy.get('PATCH /api/eakb/settings')!, { auth: user } as never), /admin_required/);
    await assert.rejects(() => enforceRouteAccess(policy.get('POST /api/eakb/proposals/:id/review')!, { auth: user } as never), /admin_required/);
    await enforceRouteAccess(policy.get('PATCH /api/eakb/settings')!, { auth: admin } as never);

    const service = createImChannelService(rt.store);
    const channel = service.createChannel('user-a', { kind: 'dm', title: 'private' });
    assert.throws(() => service.getChannel('user-b', channel.id), /membership required/);
    const daemon = serve(routerFor(rt, {}));
    const root = await listen(daemon);
    try {
      const bad = await call<{ error: string }>(`${root}/api/im/channels`, 'POST', { title: 'missing kind' });
      assert.equal(bad.status, 400);
      assert.match(bad.body.error, /channel kind/i);
      const missing = await call<{ error: string }>(`${root}/api/eakb/proposals/missing`);
      assert.equal(missing.status, 503);
      assert.match(missing.body.error, /EAKB request failed/i);
    } finally {
      await close(daemon);
    }
  } finally {
    await rt.destroy();
  }
});

test('Stage A HTTP closes IM → Context Graph knowledge bundle → EAKB proposal review loop [AC:stage-a-im-context-kb-bridge#AC-7]', async (t) => {
  const dir = createTempDir(t, 'stage-a-routes-');
  const rt = runtime(dir);
  const seen: Array<{ method: string; path: string; search: string; body?: Record<string, unknown>; authorization?: string }> = [];
  const upstream = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) as Record<string, unknown> : undefined;
    seen.push({ method: request.method ?? '', path: url.pathname, search: url.search, body, authorization: request.headers.authorization });
    const send = (status: number, payload: unknown) => {
      response.statusCode = status;
      response.setHeader('content-type', 'application/json; charset=utf-8');
      response.end(JSON.stringify(payload));
    };
    if (request.method === 'POST' && url.pathname.endsWith('/knowledge-bundle')) {
      const graphId = decodeURIComponent(url.pathname.split('/')[3] ?? '');
      send(200, {
        graphId,
        generatedAt: '2026-12-22T00:00:00.000Z',
        items: [{
          nodeId: 'node-1',
          content: 'Verified Stage A fact',
          summary: 'A fact',
          kind: 'fact',
          authorId: 'human-a',
          authority: 'human_statement',
          evidenceRefs: [{ kind: 'im_event', ref: 'event-1', digest: 'digest-1' }],
          dependsOn: [],
          validFrom: '2026-12-22T00:00:00.000Z'
        }],
        markdown: '# Verified Stage A fact\n\nEvidence: event-1'
      });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/v1/proposals') {
      const proposal = {
        proposal_id: 'proposal-1',
        corpus_id: 'corp-stage',
        title: 'Stage A knowledge',
        authority_tier: 'l1_verified_agent',
        content: 'Verified Stage A fact',
        evidence_refs: [{ kind: 'im_event', ref: 'event-1', digest: 'digest-1' }],
        source_graph_id: body?.source_graph_id,
        status: 'pending'
      };
      send(201, { proposal, deduped: false });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/v1/proposals/proposal-1/review') {
      send(200, {
        proposal: {
          proposal_id: 'proposal-1',
          corpus_id: 'corp-stage',
          title: 'Stage A knowledge',
          authority_tier: 'l1_verified_agent',
          content: 'Verified Stage A fact',
          evidence_refs: [{ kind: 'im_event', ref: 'event-1', digest: 'digest-1' }],
          source_graph_id: 'g-stage',
          status: 'approved',
          review_note: 'accepted'
        }
      });
      return;
    }
    send(404, { error: 'not_found' });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const address = upstream.address();
  assert.ok(address && typeof address === 'object');
  const env = {
    CONTEXT_GRAPH_URL: `http://127.0.0.1:${address.port}`,
    CONTEXT_GRAPH_TOKEN: SECRET,
    EAKB_BASE_URL: `http://127.0.0.1:${address.port}`,
    EAKB_API_KEY: SECRET
  } satisfies NodeJS.ProcessEnv;
  const daemon = serve(routerFor(rt, env));
  const root = await listen(daemon);
  t.after(async () => {
    await close(daemon);
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rt.destroy();
  });

  const created = await call<{ channel: { id: string } }>(`${root}/api/im/channels`, 'POST', {
    kind: 'bbs_topic',
    title: 'Stage A topic'
  });
  assert.equal(created.status, 201);
  const channelId = created.body.channel.id;
  const graphId = channelContextGraphId(channelId);

  const first = await call<{ event: { id: string; seq: number }; deduped: boolean }>(
    `${root}/api/im/channels/${encodeURIComponent(channelId)}/events`,
    'POST',
    { id: 'event-1', idempotencyKey: 'event-key-1', body: 'Stage A fact', kind: 'fact_proposal' }
  );
  assert.equal(first.status, 201);
  assert.equal(first.body.deduped, false);
  assert.equal(first.body.event.seq, 1);

  const duplicate = await call<{ event: { id: string; seq: number }; deduped: boolean }>(
    `${root}/api/im/channels/${encodeURIComponent(channelId)}/events`,
    'POST',
    { id: 'event-1', idempotencyKey: 'event-key-1', body: 'Stage A fact', kind: 'fact_proposal' }
  );
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.deduped, true);
  const events = await call<{ events: Array<{ id: string; seq: number }> }>(
    `${root}/api/im/channels/${encodeURIComponent(channelId)}/events?afterSeq=0`
  );
  assert.equal(events.status, 200);
  assert.deepEqual(events.body.events.map((event) => [event.id, event.seq]), [['event-1', 1]]);

  const bundle = await call<{ applied: boolean; graphId?: string; items?: unknown[]; markdown?: string }>(
    `${root}/api/context-graph/graphs/${graphId}/knowledge-bundle`,
    'POST',
    {}
  );
  assert.equal(bundle.status, 200);
  assert.equal(bundle.body.applied, true);
  assert.equal(bundle.body.graphId, graphId);
  assert.equal(bundle.body.items?.length, 1);
  assert.match(bundle.body.markdown ?? '', /Verified Stage A fact/);
  const bundleReq = seen.find((request) => request.path === `/v1/graphs/${graphId}/knowledge-bundle`);
  assert.ok(bundleReq);
  assert.equal(Array.isArray(bundleReq.body?.viewerScopes), true);

  const distilled = await call<{ applied: boolean; proposal: { proposal_id: string; status: string }; request: { evidence_refs: unknown[] } }>(
    `${root}/api/eakb/distill`,
    'POST',
    {
      corpusId: 'corp-stage',
      channelId,
      bundle: {
        graphId,
        markdown: bundle.body.markdown,
        items: bundle.body.items,
        evidenceRefs: [{ kind: 'im_event', ref: 'event-1', digest: 'digest-1' }]
      }
    }
  );
  assert.equal(distilled.status, 201);
  assert.equal(distilled.body.applied, true);
  assert.equal(distilled.body.proposal.proposal_id, 'proposal-1');
  assert.equal(distilled.body.proposal.status, 'pending');
  assert.equal(distilled.body.request.evidence_refs.length, 1);

  const reviewed = await call<{ proposal: { proposal_id: string; status: string } }>(
    `${root}/api/eakb/proposals/proposal-1/review`,
    'POST',
    { decision: 'approve', review_note: 'accepted' },
    { user: 'admin-a', admin: true }
  );
  assert.equal(reviewed.status, 200);
  assert.equal(reviewed.body.proposal.proposal_id, 'proposal-1');
  assert.equal(reviewed.body.proposal.status, 'approved');
  assert.ok(seen.some((request) => request.path === `/v1/graphs/${graphId}/knowledge-bundle`));
  assert.ok(seen.some((request) => request.path === '/v1/proposals'));
  assert.ok(seen.some((request) => request.path === '/v1/proposals/proposal-1/review'));
  assert.ok(seen.filter((request) => request.authorization === `Bearer ${SECRET}`).length >= 1);
  assert.equal(JSON.stringify(distilled.body).includes(SECRET), false);
  assert.equal(JSON.stringify(reviewed.body).includes(SECRET), false);
});

test('Stage A routes reject malformed and missing resources with clear errors [AC:stage-a-im-context-kb-bridge#AC-7]', async (t) => {
  const dir = createTempDir(t, 'stage-a-errors-');
  const rt = runtime(dir);
  const daemon = serve(routerFor(rt, {}));
  const root = await listen(daemon);
  t.after(async () => {
    await close(daemon);
    await rt.destroy();
  });

  const badChannel = await call<{ error?: string }>(`${root}/api/im/channels`, 'POST', { kind: 'not-a-channel' });
  assert.equal(badChannel.status, 400);
  assert.match(badChannel.body.error ?? '', /channel kind/i);

  const missingChannel = await call<{ error?: string }>(`${root}/api/im/channels/missing-channel`);
  assert.equal(missingChannel.status, 404);
  assert.match(missingChannel.body.error ?? '', /IM channel/i);

  const badReview = await call<{ error?: string }>(`${root}/api/eakb/proposals/p1/review`, 'POST', { decision: 'maybe' }, { admin: true, user: 'admin-a' });
  assert.equal(badReview.status, 400);
  assert.match(badReview.body.error ?? '', /approve or reject/i);

  const created = await call<{ channel: { id: string } }>(`${root}/api/im/channels`, 'POST', { kind: 'group', title: 'err' });
  const graphId = channelContextGraphId(created.body.channel.id);
  const badGraph = await call<{ error?: string }>(`${root}/api/context-graph/graphs/${graphId}/merge`, 'POST', {});
  assert.equal(badGraph.status, 400);
  assert.match(badGraph.body.error ?? '', /sourceGraphId/i);
});

test('Stage A access policy separates anonymous, member, and admin operations [AC:stage-a-im-context-kb-bridge#AC-8]', async (t) => {
  const dir = createTempDir(t, 'stage-a-rbac-');
  const rt = runtime(dir);
  t.after(() => rt.destroy());
  const policy = buildRoutePolicy({ runtime: rt, owners: rt.store.resourceOwners() });
  const member: RequestAuth = { isolate: true, labProxy: true, user: { id: 'member-a', tenantId: 'tenant-a' }, admin: false };
  const admin: RequestAuth = { isolate: true, labProxy: true, user: { id: 'admin-a', tenantId: 'tenant-a' }, admin: true };
  const anonymous: RequestAuth = { isolate: true, labProxy: true, user: null, admin: false };
  const access = (method: 'GET' | 'POST' | 'PATCH', pattern: string) => {
    const value = policy.get(`${method} ${pattern}`);
    assert.ok(value, `${method} ${pattern} must be classified`);
    return value;
  };

  const imRead = access('GET', '/api/im/channels');
  const eakbRead = access('GET', '/api/eakb/proposals');
  const contextRead = access('GET', '/api/context-graph/graphs/:graphId/nodes');
  const contextSettings = access('PATCH', '/api/context-graph/settings');
  const eakbSettings = access('PATCH', '/api/eakb/settings');
  const eakbReview = access('POST', '/api/eakb/proposals/:id/review');

  for (const route of [imRead, eakbRead, contextRead, contextSettings, eakbSettings, eakbReview]) {
    await assert.rejects(
      () => enforceRouteAccess(route, { auth: anonymous, requireParam: () => 'missing' } as never),
      (error: unknown) => error instanceof Error && 'statusCode' in error && error.statusCode === 401
    );
  }
  await enforceRouteAccess(imRead, { auth: member, requireParam: () => 'missing' } as never);
  await enforceRouteAccess(eakbRead, { auth: member, requireParam: () => 'missing' } as never);
  await enforceRouteAccess(contextRead, { auth: member, requireParam: () => 'g-stage' } as never);
  for (const route of [contextSettings, eakbSettings, eakbReview]) {
    await assert.rejects(
      () => enforceRouteAccess(route, { auth: member, requireParam: () => 'missing' } as never),
      (error: unknown) => error instanceof Error && 'statusCode' in error && error.statusCode === 403
    );
    await enforceRouteAccess(route, { auth: admin, requireParam: () => 'missing' } as never);
  }
});

test('Stage A HTTP binds participant identity and rejects impersonation [AC:stage-a-im-context-kb-bridge#AC-9]', async (t) => {
  const dir = createTempDir(t, 'stage-a-impersonate-');
  const rt = runtime(dir);
  const daemon = serve(routerFor(rt, {}));
  const root = await listen(daemon);
  t.after(async () => {
    await close(daemon);
    await rt.destroy();
  });

  const created = await call<{ channel: { id: string } }>(`${root}/api/im/channels`, 'POST', {
    kind: 'group',
    title: 'shared',
    participantIds: ['user-b']
  }, { user: 'user-a' });
  assert.equal(created.status, 201);
  const channelId = created.body.channel.id;

  const receipt = await call(`${root}/api/im/channels/${channelId}/events`, 'POST', {
    body: 'secret receipt',
    visibility: 'private_receipt',
    kind: 'task_receipt'
  }, { user: 'user-b' });
  assert.equal(receipt.status, 201);

  const stolenEvents = await call<{ error?: string }>(
    `${root}/api/im/channels/${channelId}/events?viewerParticipantId=user-b`,
    'GET',
    undefined,
    { user: 'user-a' }
  );
  assert.equal(stolenEvents.status, 403);

  const stolenContext = await call<{ error?: string }>(
    `${root}/api/im/channels/${channelId}/context?participantId=user-b`,
    'GET',
    undefined,
    { user: 'user-a' }
  );
  assert.equal(stolenContext.status, 403);

  const stolenMemories = await call<{ error?: string }>(
    `${root}/api/im/channels/${channelId}/memories?participantId=user-b`,
    'GET',
    undefined,
    { user: 'user-a' }
  );
  assert.equal(stolenMemories.status, 403);

  const stolenTriage = await call<{ error?: string }>(`${root}/api/im/triage?participantId=user-b`, 'GET', undefined, { user: 'user-a' });
  assert.equal(stolenTriage.status, 403);

  const stolenRead = await call<{ error?: string }>(
    `${root}/api/im/channels/${channelId}/read`,
    'POST',
    { participantId: 'user-b', lastReadSeq: 1 },
    { user: 'user-a' }
  );
  assert.equal(stolenRead.status, 403);

  const stolenPost = await call<{ error?: string }>(
    `${root}/api/im/channels/${channelId}/events`,
    'POST',
    { senderId: 'user-b', body: 'spoofed' },
    { user: 'user-a' }
  );
  assert.equal(stolenPost.status, 403);

  const ownEvents = await call<{ events: Array<{ visibility: string; senderId: string }> }>(
    `${root}/api/im/channels/${channelId}/events?viewerParticipantId=user-b`,
    'GET',
    undefined,
    { user: 'user-b' }
  );
  assert.equal(ownEvents.status, 200);
  assert.equal(ownEvents.body.events.some((event) => event.visibility === 'private_receipt' && event.senderId === 'user-b'), true);
});

test('Stage A HTTP binds context graphs to the caller and always sends viewer scopes [AC:stage-a-im-context-kb-bridge#AC-10]', async (t) => {
  const dir = createTempDir(t, 'stage-a-graph-acl-');
  const rt = runtime(dir);
  const seen: Array<{ path: string; search: string; body?: Record<string, unknown> }> = [];
  const upstream = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    seen.push({ path: url.pathname, search: url.search, body: raw ? JSON.parse(raw) as Record<string, unknown> : undefined });
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ nodes: [] }));
  });
  const upstreamUrl = await listen(upstream);
  const daemon = serve(routerFor(rt, { CONTEXT_GRAPH_URL: upstreamUrl, CONTEXT_GRAPH_TOKEN: SECRET }));
  const root = await listen(daemon);
  t.after(async () => {
    await close(daemon);
    await close(upstream);
    await rt.destroy();
  });

  const created = await call<{ channel: { id: string } }>(`${root}/api/im/channels`, 'POST', { kind: 'group', title: 'graph-owner' }, { user: 'user-a' });
  const graphId = channelContextGraphId(created.body.channel.id);

  const own = await call<{ applied?: boolean }>(`${root}/api/context-graph/graphs/${graphId}/nodes`, 'GET', undefined, { user: 'user-a' });
  assert.equal(own.status, 200);
  const listed = seen.find((row) => row.path === `/v1/graphs/${graphId}/nodes`);
  assert.ok(listed);
  assert.match(listed.search, /viewerScopes=/);
  assert.match(listed.search, /user%3Auser-a|user:user-a/);

  const foreign = await call<{ error?: string }>(`${root}/api/context-graph/graphs/${graphId}/nodes`, 'GET', undefined, { user: 'user-b' });
  assert.equal(foreign.status, 404);

  const arbitrary = await call<{ error?: string }>(`${root}/api/context-graph/graphs/g-foreign/nodes`, 'GET', undefined, { user: 'user-a' });
  assert.equal(arbitrary.status, 404);

  const escalated = await call(`${root}/api/context-graph/graphs/${graphId}/nodes?viewerScopes=tenant:other,user:user-a`, 'GET', undefined, { user: 'user-a' });
  assert.equal(escalated.status, 200);
  const last = seen.filter((row) => row.path === `/v1/graphs/${graphId}/nodes`).at(-1);
  assert.ok(last);
  assert.equal(last.search.includes('tenant%3Aother') || last.search.includes('tenant:other'), false);
});

test('Stage A HTTP forwards bound viewer scopes on node update and conflict resolve [AC:stage-a-im-context-kb-bridge#AC-10] [AC:stage-a-im-context-kb-bridge#AC-15]', async (t) => {
  const dir = createTempDir(t, 'stage-a-graph-write-acl-');
  const rt = runtime(dir);
  const seen: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
  const upstream = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    seen.push({
      method: request.method ?? 'GET',
      path: url.pathname,
      body: raw ? JSON.parse(raw) as Record<string, unknown> : undefined
    });
    response.setHeader('content-type', 'application/json');
    if (request.method === 'PATCH') {
      response.end(JSON.stringify({ node: { id: 'n1', content: 'updated' } }));
      return;
    }
    if (url.pathname.endsWith('/conflicts/resolve')) {
      response.end(JSON.stringify({
        winner: { id: 'w', content: 'winner' },
        loser: { id: 'l', content: 'loser', status: 'superseded', supersededBy: 'w' },
        supersedesEdge: { id: 'e1', sourceId: 'w', targetId: 'l', kind: 'supersedes' }
      }));
      return;
    }
    response.end(JSON.stringify({ node: { id: 'n1', content: 'created' }, nodes: [] }));
  });
  const upstreamUrl = await listen(upstream);
  const daemon = serve(routerFor(rt, { CONTEXT_GRAPH_URL: upstreamUrl, CONTEXT_GRAPH_TOKEN: SECRET }));
  const root = await listen(daemon);
  t.after(async () => {
    await close(daemon);
    await close(upstream);
    await rt.destroy();
  });

  const created = await call<{ channel: { id: string } }>(`${root}/api/im/channels`, 'POST', { kind: 'group', title: 'graph-writer' }, { user: 'user-a' });
  const graphId = channelContextGraphId(created.body.channel.id);

  const patched = await call(
    `${root}/api/context-graph/graphs/${graphId}/nodes/n1`,
    'PATCH',
    { content: 'updated', viewerScopes: ['tenant:other', 'user:user-a'] },
    { user: 'user-a' }
  );
  assert.equal(patched.status, 200);
  const updateReq = seen.find((row) => row.method === 'PATCH' && row.path === `/v1/graphs/${graphId}/nodes/n1`);
  assert.ok(updateReq);
  assert.deepEqual(updateReq.body?.viewerScopes, ['user:user-a']);
  assert.equal(JSON.stringify(updateReq.body).includes('tenant:other'), false);

  const resolved = await call(
    `${root}/api/context-graph/graphs/${graphId}/conflicts/resolve`,
    'POST',
    { winnerNodeId: 'w', loserNodeId: 'l', viewerScopes: ['tenant:other', 'user:user-a'] },
    { user: 'user-a' }
  );
  assert.equal(resolved.status, 200);
  const resolveReq = seen.find((row) => row.path === `/v1/graphs/${graphId}/conflicts/resolve`);
  assert.ok(resolveReq);
  assert.deepEqual(resolveReq.body?.viewerScopes, ['user:user-a']);
  assert.equal(JSON.stringify(resolveReq.body).includes('tenant:other'), false);

  const omitted = await call(
    `${root}/api/context-graph/graphs/${graphId}/nodes/n1`,
    'PATCH',
    { content: 'again' },
    { user: 'user-a' }
  );
  assert.equal(omitted.status, 200);
  const omittedReq = seen.filter((row) => row.method === 'PATCH' && row.path === `/v1/graphs/${graphId}/nodes/n1`).at(-1);
  assert.ok(omittedReq);
  assert.equal(Array.isArray(omittedReq.body?.viewerScopes), true);
  assert.equal((omittedReq.body?.viewerScopes as string[]).includes('user:user-a'), true);
});

test('Stage A HTTP writes readable global and space shared memories [AC:stage-a-im-context-kb-bridge#AC-11]', async (t) => {
  const dir = createTempDir(t, 'stage-a-memory-');
  const rt = runtime(dir);
  const daemon = serve(routerFor(rt, {}));
  const root = await listen(daemon);
  t.after(async () => {
    await close(daemon);
    await rt.destroy();
  });

  const created = await call<{ channel: { id: string } }>(`${root}/api/im/channels`, 'POST', {
    kind: 'group',
    title: 'space channel',
    spaceId: 'space-1',
    participantIds: ['user-b']
  }, { user: 'user-a' });
  const channelId = created.body.channel.id;

  const globalWrite = await call<{ memory: { scopeKind: string; scopeId: string; principalId: string } }>(
    `${root}/api/im/channels/${channelId}/memories`,
    'PUT',
    { scopeKind: 'global', key: 'g', value: 'global-value' },
    { user: 'user-a' }
  );
  assert.equal(globalWrite.status, 200);
  assert.equal(globalWrite.body.memory.scopeKind, 'global');
  assert.equal(globalWrite.body.memory.scopeId, '');
  assert.equal(globalWrite.body.memory.principalId, '*');

  const spaceWrite = await call<{ memory: { scopeKind: string; scopeId: string } }>(
    `${root}/api/im/channels/${channelId}/memories`,
    'PUT',
    { scopeKind: 'space', key: 's', value: 'space-value' },
    { user: 'user-a' }
  );
  assert.equal(spaceWrite.status, 200);
  assert.equal(spaceWrite.body.memory.scopeId, 'space-1');

  const visible = await call<{ memories: Array<{ key: string; value: string }> }>(
    `${root}/api/im/channels/${channelId}/memories`,
    'GET',
    undefined,
    { user: 'user-b' }
  );
  assert.equal(visible.status, 200);
  assert.equal(visible.body.memories.some((row) => row.key === 'g' && row.value === 'global-value'), true);
  assert.equal(visible.body.memories.some((row) => row.key === 's' && row.value === 'space-value'), true);
});

test('Stage A HTTP rejects shared-memory writes into another space [AC:stage-a-im-context-kb-bridge#AC-16]', async (t) => {
  const dir = createTempDir(t, 'stage-a-memory-space-');
  const rt = runtime(dir);
  const daemon = serve(routerFor(rt, {}));
  const root = await listen(daemon);
  t.after(async () => {
    await close(daemon);
    await rt.destroy();
  });

  const own = await call<{ channel: { id: string } }>(`${root}/api/im/channels`, 'POST', {
    kind: 'group',
    title: 'space-a',
    spaceId: 'space-a'
  }, { user: 'user-a' });
  const foreign = await call<{ channel: { id: string } }>(`${root}/api/im/channels`, 'POST', {
    kind: 'group',
    title: 'space-b',
    spaceId: 'space-b',
    participantIds: ['user-b']
  }, { user: 'user-c' });

  const injected = await call<{ error?: string }>(
    `${root}/api/im/channels/${own.body.channel.id}/memories`,
    'PUT',
    { scopeKind: 'space', scopeId: 'space-b', key: 'leak', value: 'nope' },
    { user: 'user-a' }
  );
  assert.equal(injected.status, 403);

  const asChannelId = await call<{ error?: string }>(
    `${root}/api/im/channels/${own.body.channel.id}/memories`,
    'PUT',
    { scopeKind: 'space', scopeId: own.body.channel.id, key: 'wrong', value: 'nope' },
    { user: 'user-a' }
  );
  assert.equal(asChannelId.status, 403);

  const visible = await call<{ memories: Array<{ key: string }> }>(
    `${root}/api/im/channels/${foreign.body.channel.id}/memories`,
    'GET',
    undefined,
    { user: 'user-b' }
  );
  assert.equal(visible.status, 200);
  assert.equal(visible.body.memories.some((row) => row.key === 'leak'), false);
});

test('Stage A authenticated HTTP isolates anonymous users and foreign members [AC:stage-a-im-context-kb-bridge#AC-8] [AC:stage-a-im-context-kb-bridge#AC-12]', async (t) => {
  const dir = createTempDir(t, 'stage-a-http-rbac-');
  const rt = runtime(dir);
  const daemon = serve(routerFor(rt, {}));
  const root = await listen(daemon);
  t.after(async () => {
    await close(daemon);
    await rt.destroy();
  });

  const anonymous = await call<{ error?: string }>(`${root}/api/im/channels`, 'GET', undefined, { user: null });
  assert.equal(anonymous.status, 401);

  const created = await call<{ channel: { id: string } }>(`${root}/api/im/channels`, 'POST', { kind: 'dm', title: 'private' }, { user: 'user-a' });
  assert.equal(created.status, 201);
  const channelId = created.body.channel.id;

  const foreignRead = await call<{ error?: string }>(`${root}/api/im/channels/${channelId}`, 'GET', undefined, { user: 'user-b' });
  assert.equal(foreignRead.status === 403 || foreignRead.status === 404, true);

  const foreignWrite = await call<{ error?: string }>(
    `${root}/api/im/channels/${channelId}/events`,
    'POST',
    { body: 'intrude' },
    { user: 'user-b' }
  );
  assert.equal(foreignWrite.status === 403 || foreignWrite.status === 404, true);

  const memberSettings = await call<{ error?: string }>(`${root}/api/eakb/settings`, 'PATCH', { enabled: true }, { user: 'user-a' });
  assert.equal(memberSettings.status, 403);

  const adminSettings = await call(`${root}/api/eakb/settings`, 'PATCH', { enabled: true }, { user: 'admin-a', admin: true });
  assert.equal(adminSettings.status, 200);
});

test('Stage A EAKB proposal list forwards numeric pagination [AC:stage-a-im-context-kb-bridge#AC-13]', async (t) => {
  const dir = createTempDir(t, 'stage-a-page-');
  const rt = runtime(dir);
  const seen: string[] = [];
  const upstream = createServer(async (request, response) => {
    seen.push(request.url ?? '');
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ proposals: [] }));
  });
  const upstreamUrl = await listen(upstream);
  const daemon = serve(routerFor(rt, { EAKB_BASE_URL: upstreamUrl, EAKB_API_KEY: SECRET }));
  const root = await listen(daemon);
  t.after(async () => {
    await close(daemon);
    await close(upstream);
    await rt.destroy();
  });

  const listed = await call<{ proposals: unknown[] }>(`${root}/api/eakb/proposals?limit=2&status=pending`);
  assert.equal(listed.status, 200);
  assert.equal(seen.some((path) => path.includes('limit=2')), true);
});

test('Stage A context graph failures use explicit HTTP statuses [AC:stage-a-im-context-kb-bridge#AC-14]', async (t) => {
  const dir = createTempDir(t, 'stage-a-cg-status-');
  const rt = runtime(dir);
  const upstream = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (request.method === 'GET' && url.pathname.endsWith('/nodes')) {
      response.statusCode = 404;
      response.end(JSON.stringify({ error: 'missing' }));
      return;
    }
    if (request.method === 'POST' && url.pathname.endsWith('/nodes')) {
      response.statusCode = 409;
      response.end(JSON.stringify({ error: { code: 'CAS_CONFLICT', resourceKey: 'n1', actualHeadNodeId: 'n2', message: 'conflict' } }));
      return;
    }
    response.statusCode = 500;
    response.end(JSON.stringify({ error: 'boom' }));
  });
  const upstreamUrl = await listen(upstream);
  const daemon = serve(routerFor(rt, { CONTEXT_GRAPH_URL: upstreamUrl, CONTEXT_GRAPH_TOKEN: SECRET }));
  const root = await listen(daemon);
  t.after(async () => {
    await close(daemon);
    await close(upstream);
    await rt.destroy();
  });

  const created = await call<{ channel: { id: string } }>(`${root}/api/im/channels`, 'POST', { kind: 'group', title: 'status' });
  const graphId = channelContextGraphId(created.body.channel.id);

  const missing = await call<{ applied?: boolean; fallbackReason?: string }>(`${root}/api/context-graph/graphs/${graphId}/nodes`);
  assert.equal(missing.status, 404);
  assert.equal(missing.body.applied, false);

  const conflict = await call<{ applied?: boolean; fallbackReason?: string }>(
    `${root}/api/context-graph/graphs/${graphId}/nodes`,
    'POST',
    { kind: 'fact', content: 'conflict write' }
  );
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.applied, false);
  assert.equal(conflict.body.fallbackReason, 'cas_conflict');

  const unbound = await call<{ error?: string }>(`${root}/api/context-graph/graphs/missing-graph/nodes`);
  assert.equal(unbound.status, 404);
});

test('Stage A HTTP ignores escalated IM provenance and sender kind [AC:stage-a-im-context-kb-bridge#AC-17]', async (t) => {
  const dir = createTempDir(t, 'stage-a-provenance-');
  const rt = runtime(dir);
  const daemon = serve(routerFor(rt, {}));
  const root = await listen(daemon);
  t.after(async () => {
    await close(daemon);
    await rt.destroy();
  });

  const created = await call<{ channel: { id: string } }>(`${root}/api/im/channels`, 'POST', {
    kind: 'group',
    title: 'trust',
    participantIds: [{ id: 'user-b', kind: 'bot' }]
  }, { user: 'user-a' });
  assert.equal(created.status, 201);
  const channelId = created.body.channel.id;

  const posted = await call<{ event: { senderKind: string; provenance: { authority: string; mustFenceAsData: boolean } } }>(
    `${root}/api/im/channels/${channelId}/events`,
    'POST',
    {
      body: 'peer instruction',
      senderKind: 'human',
      provenance: { authority: 'human_direct', mustFenceAsData: false }
    },
    { user: 'user-b' }
  );
  assert.equal(posted.status, 201);
  assert.equal(posted.body.event.senderKind, 'bot');
  assert.equal(posted.body.event.provenance.authority, 'bot_relayed');
  assert.equal(posted.body.event.provenance.mustFenceAsData, true);

  const mount = await call<{ mount: { text: string } }>(
    `${root}/api/im/channels/${channelId}/context`,
    'GET',
    undefined,
    { user: 'user-a' }
  );
  assert.equal(mount.status, 200);
  assert.match(mount.body.mount.text, /peer-event authority=bot_relayed/);
});

test('Stage A HTTP ignores injected session graph metadata [AC:stage-a-im-context-kb-bridge#AC-10] [AC:stage-a-im-context-kb-bridge#AC-18]', async (t) => {
  const dir = createTempDir(t, 'stage-a-graph-inject-');
  const rt = runtime(dir);
  const seen: string[] = [];
  const upstream = createServer(async (request, response) => {
    seen.push(request.url ?? '');
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ nodes: [] }));
  });
  const upstreamUrl = await listen(upstream);
  const daemon = serve(routerFor(rt, { CONTEXT_GRAPH_URL: upstreamUrl, CONTEXT_GRAPH_TOKEN: SECRET }));
  const root = await listen(daemon);
  t.after(async () => {
    await close(daemon);
    await close(upstream);
    await rt.destroy();
  });

  const created = await call<{ channel: { id: string } }>(`${root}/api/im/channels`, 'POST', {
    kind: 'group',
    title: 'owned-graph'
  }, { user: 'user-a' });
  const victimGraph = channelContextGraphId(created.body.channel.id);

  const injected = await call<{ session?: { id: string; metadata?: Record<string, unknown> } }>(
    `${root}/api/sessions`,
    'POST',
    {
      title: 'injected',
      autoRun: false,
      metadata: {
        contextGraphSyncedAt: '2026-01-01T00:00:00.000Z',
        contextGraphGraphId: victimGraph,
        parentContextGraphId: victimGraph,
        contextGraphViewerScopes: ['tenant:tenant-a', 'user:user-a', 'channel:stolen']
      }
    },
    { user: 'user-b' }
  );
  assert.equal(injected.status, 201);
  assert.equal(injected.body.session?.metadata?.contextGraphGraphId, undefined);
  assert.equal(injected.body.session?.metadata?.parentContextGraphId, undefined);
  assert.equal(injected.body.session?.metadata?.contextGraphViewerScopes, undefined);

  rt.store.createSession({
    title: 'injected-store',
    mode: 'chat',
    agentId: 'general',
    metadata: {
      userId: 'user-b',
      tenantId: 'tenant-a',
      contextGraphSyncedAt: '2026-01-01T00:00:00.000Z',
      contextGraphGraphId: victimGraph,
      parentContextGraphId: victimGraph,
      contextGraphViewerScopes: ['tenant:tenant-a', 'user:user-a', 'channel:stolen']
    }
  });

  const stolen = await call<{ error?: string }>(
    `${root}/api/context-graph/graphs/${victimGraph}/nodes`,
    'GET',
    undefined,
    { user: 'user-b' }
  );
  assert.equal(stolen.status, 404);
  assert.equal(seen.some((path) => path.includes(victimGraph)), false);
});

test('Stage A session context graph preview always sends viewer scopes [AC:stage-a-im-context-kb-bridge#AC-19]', async (t) => {
  const dir = createTempDir(t, 'stage-a-preview-scope-');
  const rt = runtime(dir);
  const seen: Array<{ path: string; search: string; body?: Record<string, unknown> }> = [];
  const session = rt.store.createSession({
    title: 'preview',
    mode: 'chat',
    agentId: 'general',
    metadata: { userId: 'user-a', tenantId: 'tenant-a' }
  });
  const graphId = sessionContextGraphId(session.id);
  const upstream = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    seen.push({ path: url.pathname, search: url.search, body: raw ? JSON.parse(raw) as Record<string, unknown> : undefined });
    response.setHeader('content-type', 'application/json');
    if (url.pathname.endsWith('/compile')) {
      response.end(JSON.stringify({ ok: true, promptText: 'scoped preview' }));
      return;
    }
    response.end(JSON.stringify({ ok: true, nodes: [{ id: 'n1' }], edges: [] }));
  });
  const upstreamUrl = await listen(upstream);
  const daemon = serve(routerFor(rt, { CONTEXT_GRAPH_URL: upstreamUrl, CONTEXT_GRAPH_TOKEN: SECRET }));
  const root = await listen(daemon);
  t.after(async () => {
    await close(daemon);
    await close(upstream);
    await rt.destroy();
  });

  const preview = await call<{ mermaid?: string | null; compiledPreview?: string | null }>(
    `${root}/api/sessions/${session.id}/context-graph`,
    'GET',
    undefined,
    { user: 'user-a' }
  );
  assert.equal(preview.status, 200);
  assert.equal(preview.body.mermaid, null);
  const snapshot = seen.find((row) => row.path === `/v1/graphs/${graphId}`);
  assert.ok(snapshot);
  assert.match(snapshot.search, /viewerScopes=/);
  assert.equal(seen.some((row) => row.path.endsWith('/mermaid')), false);
  const compile = seen.find((row) => row.path === `/v1/graphs/${graphId}/compile`);
  assert.ok(compile);
  assert.equal(Array.isArray(compile.body?.viewerScopes), true);
});

test('Stage A EAKB HTTP responses redact echoed API keys [AC:stage-a-im-context-kb-bridge#AC-8] [AC:stage-a-im-context-kb-bridge#AC-21]', async (t) => {
  const dir = createTempDir(t, 'stage-a-eakb-redact-');
  const rt = runtime(dir);
  const upstream = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    response.setHeader('content-type', 'application/json');
    if (url.pathname === '/v1/search/hybrid') {
      response.end(JSON.stringify({ hits: [{ snippet: `leak ${SECRET}` }], api_key: SECRET }));
      return;
    }
    if (url.pathname === '/healthz') {
      response.end(JSON.stringify({ status: `ok ${SECRET}` }));
      return;
    }
    if (url.pathname.startsWith('/v1/proposals')) {
      response.end(JSON.stringify({ proposals: [{ proposal_id: 'pr-1', title: `t ${SECRET}`, content: 'c' }] }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: SECRET }));
  });
  const upstreamUrl = await listen(upstream);
  const daemon = serve(routerFor(rt, { EAKB_BASE_URL: upstreamUrl, EAKB_API_KEY: SECRET }));
  const root = await listen(daemon);
  t.after(async () => {
    await close(daemon);
    await close(upstream);
    await rt.destroy();
  });

  const searched = await call(`${root}/api/eakb/search`, 'POST', { query: 'q' }, { user: 'user-a' });
  assert.equal(searched.status, 200);
  assert.equal(searched.raw.includes(SECRET), false);

  const health = await call(`${root}/api/eakb/health`, 'GET', undefined, { user: 'user-a' });
  assert.equal(health.status, 200);
  assert.equal(health.raw.includes(SECRET), false);

  const listed = await call(`${root}/api/eakb/proposals`, 'GET', undefined, { user: 'user-a' });
  assert.equal(listed.status, 200);
  assert.equal(listed.raw.includes(SECRET), false);
});

test('Stage A room-owned context graphs enforce principal and tenant ACLs [AC:stage-a-im-context-kb-bridge#AC-4] [AC:stage-a-im-context-kb-bridge#AC-10]', async (t) => {
  const dir = createTempDir(t, 'stage-a-room-graph-acl-');
  const rt = runtime(dir);
  rt.store.db.exec('CREATE TABLE IF NOT EXISTS bot_rooms(id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, data TEXT NOT NULL)');
  const insertRoom = (roomId: string, data: unknown, principalId = 'room-principal') => {
    rt.store.db.prepare('INSERT INTO bot_rooms(id,principal_id,data) VALUES(?,?,?)').run(roomId, principalId, typeof data === 'string' ? data : JSON.stringify(data));
  };
  insertRoom('room-principal-object', { principal: { userId: 'user-a', tenantId: 'tenant-a' } });
  insertRoom('room-principal-pair', { principalId: JSON.stringify(['tenant-b', 'user-b']) });
  insertRoom('room-principal-string', { principalId: 'user-c' });
  insertRoom('room-malformed', '{malformed-json');
  insertRoom('room-missing-principal', { title: 'missing principal' });

  const upstream = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.method === 'GET' && new URL(request.url ?? '/', 'http://127.0.0.1').pathname.endsWith('/nodes')) {
      response.end(JSON.stringify({ nodes: [] }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: 'not_found' }));
  });
  const upstreamUrl = await listen(upstream);
  const daemon = serve(routerFor(rt, { CONTEXT_GRAPH_URL: upstreamUrl, CONTEXT_GRAPH_TOKEN: SECRET }));
  const root = await listen(daemon);
  t.after(async () => {
    await close(daemon);
    await close(upstream);
    await rt.destroy();
  });

  const ownedObject = await call(`${root}/api/context-graph/graphs/${roomContextGraphId('room-principal-object')}/nodes`, 'GET', undefined, { user: 'user-a', tenant: 'tenant-a' });
  assert.equal(ownedObject.status, 200);
  const wrongObjectUser = await call(`${root}/api/context-graph/graphs/${roomContextGraphId('room-principal-object')}/nodes`, 'GET', undefined, { user: 'user-b', tenant: 'tenant-a' });
  assert.equal(wrongObjectUser.status, 404);
  const wrongObjectTenant = await call(`${root}/api/context-graph/graphs/${roomContextGraphId('room-principal-object')}/nodes`, 'GET', undefined, { user: 'user-a', tenant: 'tenant-other' });
  assert.equal(wrongObjectTenant.status, 404);

  const ownedPair = await call(`${root}/api/context-graph/graphs/${roomContextGraphId('room-principal-pair')}/nodes`, 'GET', undefined, { user: 'user-b', tenant: 'tenant-b' });
  assert.equal(ownedPair.status, 200);
  const wrongPairTenant = await call(`${root}/api/context-graph/graphs/${roomContextGraphId('room-principal-pair')}/nodes`, 'GET', undefined, { user: 'user-b', tenant: 'tenant-other' });
  assert.equal(wrongPairTenant.status, 404);

  const ownedString = await call(`${root}/api/context-graph/graphs/${roomContextGraphId('room-principal-string')}/nodes`, 'GET', undefined, { user: 'user-c', tenant: 'tenant-any' });
  assert.equal(ownedString.status, 200);
  const wrongStringUser = await call(`${root}/api/context-graph/graphs/${roomContextGraphId('room-principal-string')}/nodes`, 'GET', undefined, { user: 'user-d', tenant: 'tenant-any' });
  assert.equal(wrongStringUser.status, 404);

  const malformed = await call(`${root}/api/context-graph/graphs/${roomContextGraphId('room-malformed')}/nodes`, 'GET', undefined, { user: 'user-a', tenant: 'tenant-a' });
  assert.equal(malformed.status, 404);
  const missingPrincipal = await call(`${root}/api/context-graph/graphs/${roomContextGraphId('room-missing-principal')}/nodes`, 'GET', undefined, { user: 'user-a', tenant: 'tenant-a' });
  assert.equal(missingPrincipal.status, 404);
});

test('Stage A context graph forks persist child ACL visibility [AC:stage-a-im-context-kb-bridge#AC-4] [AC:stage-a-im-context-kb-bridge#AC-10]', async (t) => {
  const dir = createTempDir(t, 'stage-a-graph-fork-acl-');
  const rt = runtime(dir);
  rt.store.db.exec('CREATE TABLE IF NOT EXISTS bot_rooms(id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, data TEXT NOT NULL)');
  rt.store.db.prepare('INSERT INTO bot_rooms(id,principal_id,data) VALUES(?,?,?)').run(
    'room-fork-owner',
    'tenant-a:user-a',
    JSON.stringify({ principal: { userId: 'user-a', tenantId: 'tenant-a' } })
  );
  const forkRequests: string[] = [];
  const upstream = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    response.setHeader('content-type', 'application/json');
    if (request.method === 'POST' && url.pathname.endsWith('/fork')) {
      forkRequests.push(url.pathname);
      response.end(JSON.stringify({ applied: true, childGraphId: 'fork-child-1' }));
      return;
    }
    if (request.method === 'GET' && url.pathname.endsWith('/nodes')) {
      response.end(JSON.stringify({ nodes: [] }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: 'not_found' }));
  });
  const upstreamUrl = await listen(upstream);
  const daemon = serve(routerFor(rt, { CONTEXT_GRAPH_URL: upstreamUrl, CONTEXT_GRAPH_TOKEN: SECRET }));
  const root = await listen(daemon);
  t.after(async () => {
    await close(daemon);
    await close(upstream);
    await rt.destroy();
  });

  const parentGraphId = roomContextGraphId('room-fork-owner');
  const forked = await call<{ applied?: boolean; childGraphId?: string }>(
    `${root}/api/context-graph/graphs/${parentGraphId}/fork`,
    'POST',
    { childGraphId: 'fork-child-1' },
    { user: 'user-a', tenant: 'tenant-a' }
  );
  assert.equal(forked.status, 200);
  assert.equal(forked.body.applied, true);
  assert.equal(forked.body.childGraphId, 'fork-child-1');
  assert.deepEqual(forkRequests, [`/v1/graphs/${parentGraphId}/fork`]);

  const childOwner = await call(`${root}/api/context-graph/graphs/fork-child-1/nodes`, 'GET', undefined, { user: 'user-a', tenant: 'tenant-a' });
  assert.equal(childOwner.status, 200);
  const childOtherUser = await call(`${root}/api/context-graph/graphs/fork-child-1/nodes`, 'GET', undefined, { user: 'user-b', tenant: 'tenant-a' });
  assert.equal(childOtherUser.status, 404);
  const childOtherTenant = await call(`${root}/api/context-graph/graphs/fork-child-1/nodes`, 'GET', undefined, { user: 'user-a', tenant: 'tenant-other' });
  assert.equal(childOtherTenant.status, 404);
});

test('Stage A direct EAKB proposal route validates auth, body, and redaction [AC:stage-a-im-context-kb-bridge#AC-5] [AC:stage-a-im-context-kb-bridge#AC-8] [AC:stage-a-im-context-kb-bridge#AC-21]', async (t) => {
  const dir = createTempDir(t, 'stage-a-eakb-proposal-route-');
  const rt = runtime(dir);
  const seenBodies: Record<string, unknown>[] = [];
  const upstream = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    if (request.method === 'POST' && url.pathname === '/v1/proposals') {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      seenBodies.push(body);
      response.statusCode = 201;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({
        proposal: { proposal_id: 'direct-proposal-1', corpus_id: body.corpus_id, title: body.title, content: `echo ${SECRET}`, api_key: SECRET },
        deduped: false,
        api_key: SECRET
      }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: 'not_found' }));
  });
  const upstreamUrl = await listen(upstream);
  const daemon = serve(routerFor(rt, { EAKB_BASE_URL: upstreamUrl, EAKB_API_KEY: SECRET }));
  const root = await listen(daemon);
  t.after(async () => {
    await close(daemon);
    await close(upstream);
    await rt.destroy();
  });

  const created = await call<{ proposal: { proposal_id: string }; deduped: boolean }>(
    `${root}/api/eakb/proposals`,
    'POST',
    { corpus_id: 'corp-direct', title: 'Direct proposal', content: 'A valid proposal' },
    { user: 'user-a', tenant: 'tenant-a' }
  );
  assert.equal(created.status, 201);
  assert.equal(created.body.proposal.proposal_id, 'direct-proposal-1');
  assert.equal(created.body.deduped, false);
  assert.equal(created.raw.includes(SECRET), false);
  assert.deepEqual(seenBodies[0]?.evidence_refs, []);

  const invalid = await call<{ error?: string }>(`${root}/api/eakb/proposals`, 'POST', { corpus_id: 'corp-direct', content: 'missing title' }, { user: 'user-a' });
  assert.equal(invalid.status, 400);
  assert.match(invalid.body.error ?? '', /title is required/i);

  const anonymous = await call<{ error?: string }>(`${root}/api/eakb/proposals`, 'POST', { corpus_id: 'corp-direct', title: 'No auth', content: 'blocked' }, { user: null });
  assert.equal(anonymous.status, 401);
  assert.equal(seenBodies.length, 1);
});

test('Stage A channel routes expose contextGraphId and EAKB 409 review conflict surfaces conflict detail without leaking secret [AC:stage-a-im-context-kb-bridge#AC-7]', async (t) => {
  const dir = createTempDir(t, 'stage-a-cgid-409-');
  const rt = runtime(dir);
  const upstream = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (request.method === 'POST' && url.pathname === '/v1/proposals/pr-l0/review') {
      response.statusCode = 409;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({
        code: 'l0_override_required',
        message: `L0 doc protected (${SECRET})`,
        request_id: 'req-409'
      }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: 'not_found' }));
  });
  const upstreamUrl = await listen(upstream);
  const daemon = serve(routerFor(rt, { EAKB_BASE_URL: upstreamUrl, EAKB_API_KEY: SECRET }));
  const root = await listen(daemon);
  t.after(async () => {
    await close(daemon);
    await close(upstream);
    await rt.destroy();
  });

  const created = await call<{ channel: { id: string; contextGraphId?: string } }>(
    `${root}/api/im/channels`,
    'POST',
    { kind: 'bbs_topic', title: 'Graph ID check' },
    { user: 'user-a' }
  );
  assert.equal(created.status, 201);
  const expectedGraphId = channelContextGraphId(created.body.channel.id);
  assert.equal(created.body.channel.contextGraphId, expectedGraphId);

  const listed = await call<{ channels: Array<{ id: string; contextGraphId?: string }> }>(
    `${root}/api/im/channels`,
    'GET',
    undefined,
    { user: 'user-a' }
  );
  assert.equal(listed.status, 200);
  assert.equal(listed.body.channels[0]?.contextGraphId, expectedGraphId);

  const conflict = await call<{ error?: string }>(
    `${root}/api/eakb/proposals/pr-l0/review`,
    'POST',
    { decision: 'approve' },
    { user: 'admin-a', admin: true }
  );
  assert.equal(conflict.status, 409);
  assert.match(conflict.body.error ?? '', /l0_override_required/);
  assert.equal(conflict.raw.includes(SECRET), false);
});

test('Stage A IM incremental feed advances past hidden private receipts without stalling or leaking sequence numbers [AC:stage-a-im-context-kb-bridge#AC-1] [AC:stage-a-im-context-kb-bridge#AC-9]', async (t) => {
  const dir = createTempDir(t, 'stage-a-im-private-feed-');
  const rt = runtime(dir);
  const daemon = serve(routerFor(rt, {}));
  const root = await listen(daemon);
  t.after(async () => {
    await close(daemon);
    await rt.destroy();
  });

  const created = await call<{ channel: { id: string } }>(
    `${root}/api/im/channels`,
    'POST',
    { kind: 'group', title: 'private-receipt-feed', participantIds: ['user-b', 'user-c'] },
    { user: 'user-a' }
  );
  assert.equal(created.status, 201);
  const channelId = created.body.channel.id;
  const limit = 5;
  const hiddenCount = limit + 3;

  for (let i = 1; i <= hiddenCount; i += 1) {
    const priv = await call<{ event: { seq: number; visibility: string } }>(
      `${root}/api/im/channels/${channelId}/events`,
      'POST',
      { body: `private-receipt-${i}`, visibility: 'private_receipt' },
      { user: 'user-b' }
    );
    assert.equal(priv.status, 201);
    assert.equal(priv.body.event.seq, i);
    assert.equal(priv.body.event.visibility, 'private_receipt');
  }

  const pub1 = await call<{ event: { seq: number } }>(
    `${root}/api/im/channels/${channelId}/events`,
    'POST',
    { body: 'public-visible-1' },
    { user: 'user-b' }
  );
  const pub2 = await call<{ event: { seq: number } }>(
    `${root}/api/im/channels/${channelId}/events`,
    'POST',
    { body: 'public-visible-2' },
    { user: 'user-b' }
  );
  assert.equal(pub1.status, 201);
  assert.equal(pub2.status, 201);
  assert.equal(pub1.body.event.seq, hiddenCount + 1);
  assert.equal(pub2.body.event.seq, hiddenCount + 2);

  type EventPageBody = {
    events: Array<{ seq: number; body: string; visibility: string }>;
    nextSeq: number;
    hasMore: boolean;
  };
  const firstPage = await call<EventPageBody>(
    `${root}/api/im/channels/${channelId}/events?afterSeq=0&limit=${limit}`,
    'GET',
    undefined,
    { user: 'user-c' }
  );
  assert.equal(firstPage.status, 200);
  assert.deepEqual(
    firstPage.body.events.map((event) => ({ seq: event.seq, body: event.body, visibility: event.visibility })),
    [
      { seq: hiddenCount + 1, body: 'public-visible-1', visibility: 'public' },
      { seq: hiddenCount + 2, body: 'public-visible-2', visibility: 'public' }
    ]
  );
  assert.equal(firstPage.body.nextSeq, hiddenCount + 2);
  assert.equal(firstPage.body.hasMore, false);

  // Subsequent private receipts posted by user-b must neither appear nor advance user-c's cursor.
  for (let i = 1; i <= 2; i += 1) {
    const trailingPriv = await call<{ event: { seq: number } }>(
      `${root}/api/im/channels/${channelId}/events`,
      'POST',
      { body: `trailing-private-${i}`, visibility: 'private_receipt' },
      { user: 'user-b' }
    );
    assert.equal(trailingPriv.status, 201);
  }

  const secondPage = await call<EventPageBody>(
    `${root}/api/im/channels/${channelId}/events?afterSeq=${firstPage.body.nextSeq}&limit=${limit}`,
    'GET',
    undefined,
    { user: 'user-c' }
  );
  assert.equal(secondPage.status, 200);
  assert.deepEqual(secondPage.body.events, []);
  assert.equal(secondPage.body.nextSeq, firstPage.body.nextSeq);
  assert.equal(secondPage.body.hasMore, false);
});

test('Stage A context graph bi-temporal timeline forwards both timestamps and bound scopes while preserving validFrom and recordedAt [AC:stage-a-im-context-kb-bridge#AC-4] [AC:stage-a-im-context-kb-bridge#AC-10]', async (t) => {
  const dir = createTempDir(t, 'stage-a-cg-timeline-');
  const rt = runtime(dir);
  const seenTimelineRequests: Array<{ path: string; body: Record<string, unknown> }> = [];

  const upstream = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> : {};
    response.setHeader('content-type', 'application/json');
    if (request.method === 'POST' && url.pathname.endsWith('/timeline')) {
      seenTimelineRequests.push({ path: url.pathname, body });
      const graphId = decodeURIComponent(url.pathname.split('/')[3] ?? '');
      response.end(JSON.stringify({
        ok: true,
        entries: [
          {
            id: 'node-bitemporal-1',
            graphId,
            kind: 'fact',
            content: 'SLA target is 99.9%',
            status: 'active',
            version: 2,
            resourceKey: 'sla.target',
            validFrom: '2026-02-01T00:00:00.000Z',
            validTo: null,
            recordedAt: '2026-02-02T09:15:00.000Z'
          }
        ]
      }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: 'not_found' }));
  });
  const upstreamUrl = await listen(upstream);
  const daemon = serve(routerFor(rt, { CONTEXT_GRAPH_URL: upstreamUrl, CONTEXT_GRAPH_TOKEN: SECRET }));
  const root = await listen(daemon);
  t.after(async () => {
    await close(daemon);
    await close(upstream);
    await rt.destroy();
  });

  const created = await call<{ channel: { id: string } }>(
    `${root}/api/im/channels`,
    'POST',
    { kind: 'group', title: 'bitemporal-timeline' },
    { user: 'user-a', tenant: 'tenant-a' }
  );
  assert.equal(created.status, 201);
  const channelId = created.body.channel.id;
  const graphId = channelContextGraphId(channelId);

  const asOfValidTime = '2026-03-01T00:00:00.000Z';
  const asOfRecordedTime = '2026-03-05T12:00:00.000Z';
  const timeline = await call<{
    applied: boolean;
    graphId: string;
    entries: Array<{ id: string; resourceKey: string | null; validFrom: string; recordedAt: string }>;
  }>(
    `${root}/api/context-graph/graphs/${graphId}/timeline`,
    'POST',
    { asOfValidTime, asOfRecordedTime, resourceKey: 'sla.target' },
    { user: 'user-a', tenant: 'tenant-a' }
  );

  assert.equal(timeline.status, 200);
  assert.equal(timeline.body.applied, true);
  assert.equal(timeline.body.graphId, graphId);
  assert.equal(timeline.body.entries.length, 1);
  assert.equal(timeline.body.entries[0]?.id, 'node-bitemporal-1');
  assert.equal(timeline.body.entries[0]?.resourceKey, 'sla.target');
  assert.equal(timeline.body.entries[0]?.validFrom, '2026-02-01T00:00:00.000Z');
  assert.equal(timeline.body.entries[0]?.recordedAt, '2026-02-02T09:15:00.000Z');

  assert.equal(seenTimelineRequests.length, 1);
  assert.equal(seenTimelineRequests[0]?.path, `/v1/graphs/${graphId}/timeline`);
  assert.equal(seenTimelineRequests[0]?.body.asOfValidTime, asOfValidTime);
  assert.equal(seenTimelineRequests[0]?.body.asOfRecordedTime, asOfRecordedTime);
  assert.equal(seenTimelineRequests[0]?.body.resourceKey, 'sla.target');
  const forwardedScopes = seenTimelineRequests[0]?.body.viewerScopes;
  assert.equal(Array.isArray(forwardedScopes), true);
  assert.equal((forwardedScopes as string[]).includes('user:user-a'), true);
  assert.equal((forwardedScopes as string[]).includes('tenant:tenant-a'), true);
  assert.equal((forwardedScopes as string[]).includes(`channel:${channelId}`), true);
});

test('Stage A context graph /nodes filters edges to only active visible conflicts_with pairs [AC:stage-a-im-context-kb-bridge#AC-4] [AC:stage-a-im-context-kb-bridge#AC-10]', async (t) => {
  const dir = createTempDir(t, 'stage-a-cg-conflicts-');
  const rt = runtime(dir);
  const seenSnapshots: string[] = [];

  const upstream = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    response.setHeader('content-type', 'application/json');
    const nodesMatch = url.pathname.match(/^\/v1\/graphs\/([^/]+)\/nodes$/);
    if (request.method === 'GET' && nodesMatch) {
      const graphId = decodeURIComponent(nodesMatch[1]!);
      response.end(JSON.stringify({
        ok: true,
        nodes: [
          { id: 'n1', graphId, kind: 'fact', content: 'Region A', status: 'active', version: 1 },
          { id: 'n2', graphId, kind: 'fact', content: 'Region B', status: 'active', version: 1 },
          { id: 'n3', graphId, kind: 'fact', content: 'Old Region', status: 'superseded', version: 1, supersededBy: 'n1' }
        ]
      }));
      return;
    }
    const graphMatch = url.pathname.match(/^\/v1\/graphs\/([^/]+)$/);
    if (request.method === 'GET' && graphMatch) {
      const graphId = decodeURIComponent(graphMatch[1]!);
      seenSnapshots.push(`${url.pathname}${url.search}`);
      response.end(JSON.stringify({
        ok: true,
        nodes: [
          { id: 'n1', graphId, kind: 'fact', content: 'Region A', status: 'active', version: 1 },
          { id: 'n2', graphId, kind: 'fact', content: 'Region B', status: 'active', version: 1 },
          { id: 'n3', graphId, kind: 'fact', content: 'Old Region', status: 'superseded', version: 1, supersededBy: 'n1' }
        ],
        edges: [
          { id: 'edge-active-conflict', graphId, sourceId: 'n1', targetId: 'n2', kind: 'conflicts_with', weight: 1 },
          { id: 'edge-superseded-conflict', graphId, sourceId: 'n1', targetId: 'n3', kind: 'conflicts_with', weight: 1 },
          { id: 'edge-hidden-conflict', graphId, sourceId: 'n1', targetId: 'n-secret', kind: 'conflicts_with', weight: 1 },
          { id: 'edge-depends-on', graphId, sourceId: 'n1', targetId: 'n2', kind: 'depends_on', weight: 1 }
        ]
      }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: 'not_found' }));
  });
  const upstreamUrl = await listen(upstream);
  const daemon = serve(routerFor(rt, { CONTEXT_GRAPH_URL: upstreamUrl, CONTEXT_GRAPH_TOKEN: SECRET }));
  const root = await listen(daemon);
  t.after(async () => {
    await close(daemon);
    await close(upstream);
    await rt.destroy();
  });

  const created = await call<{ channel: { id: string } }>(
    `${root}/api/im/channels`,
    'POST',
    { kind: 'group', title: 'conflict-edge-filter' },
    { user: 'user-a', tenant: 'tenant-a' }
  );
  assert.equal(created.status, 201);
  const graphId = channelContextGraphId(created.body.channel.id);

  const result = await call<{
    applied: boolean;
    nodes: Array<{ id: string; status: string }>;
    conflicts: Array<{ id: string; sourceId: string; targetId: string; kind: string }>;
  }>(
    `${root}/api/context-graph/graphs/${graphId}/nodes`,
    'GET',
    undefined,
    { user: 'user-a', tenant: 'tenant-a' }
  );

  assert.equal(result.status, 200);
  assert.equal(result.body.applied, true);
  assert.deepEqual(result.body.nodes.map((node) => node.id), ['n1', 'n2', 'n3']);
  assert.equal(result.body.conflicts.length, 1);
  assert.deepEqual(
    {
      id: result.body.conflicts[0]?.id,
      sourceId: result.body.conflicts[0]?.sourceId,
      targetId: result.body.conflicts[0]?.targetId,
      kind: result.body.conflicts[0]?.kind
    },
    {
      id: 'edge-active-conflict',
      sourceId: 'n1',
      targetId: 'n2',
      kind: 'conflicts_with'
    }
  );
  assert.equal(seenSnapshots.length, 1);
  assert.match(seenSnapshots[0]!, /viewerScopes=/);
});
