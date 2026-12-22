import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { RawAgentRuntime, type RequestAuth } from '@ppeng/agent-core';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { buildRoutePolicy } from '../dist/access/policy.js';
import { enforceRouteAccess } from '../dist/access/enforce.js';
import { eakbRoutes } from '../dist/routes/eakb.js';
import { imRoutes } from '../dist/routes/im.js';
import { contextGraphRoutes } from '../dist/routes/context-graph.js';
import { Router } from '../dist/routing.js';

const SECRET = 'stage-a-secret-must-never-return';
const pending = new WeakMap<Server, Set<Promise<void>>>();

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

function routerFor(rt: RawAgentRuntime, env: NodeJS.ProcessEnv): Router {
  return new Router({
    policy: buildRoutePolicy({ runtime: rt, owners: rt.store.resourceOwners() }),
    readBody: async (request) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString('utf8');
      return text ? JSON.parse(text) : {};
    }
  }).addAll(imRoutes(rt)).addAll(contextGraphRoutes(rt, env)).addAll(eakbRoutes(rt, env));
}

function serve(router: Router): Server {
  const active = new Set<Promise<void>>();
  const server = createServer((request, response) => {
    const task = (async () => {
      try {
        const found = await router.dispatch(request, response, new URL(request.url ?? '/', 'http://127.0.0.1'));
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

async function call<T>(url: string, method = 'GET', payload?: unknown): Promise<{ status: number; body: T; raw: string }> {
  const response = await fetch(url, {
    method,
    ...(payload === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
  });
  const raw = await response.text();
  return { status: response.status, body: (raw ? JSON.parse(raw) : {}) as T, raw };
}

test('Stage A closes IM -> Context Graph -> EAKB proposal/review loop [AC:stage-a-im-context-kb-bridge#AC-7]', async (t) => {
  const dir = createTempDir(t, 'stage-a-routes-');
  const upstream = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://upstream');
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> : {};
    assert.ok(request.headers.authorization === `Bearer ${SECRET}` || request.headers['x-api-key'] === SECRET);
    response.setHeader('content-type', 'application/json');
    if (url.pathname.endsWith('/knowledge-bundle')) {
      response.end(JSON.stringify({ graphId: 'graph-stage-a', generatedAt: new Date().toISOString(), items: [{ nodeId: 'n1', content: 'A verified fact', kind: 'fact', evidenceRefs: [{ kind: 'url', ref: 'https://evidence.test/1' }] }], markdown: '# Stage A\\nA verified fact' }));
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
    const posted = await call<{ event: { seq: number }; deduped: boolean }>(`${root}/api/im/channels/${channelId}/events`, 'POST', { body: 'Ship the verified fact', idempotencyKey: 'stage-a-1' });
    assert.equal(posted.status, 201);
    assert.equal(posted.body.event.seq, 1);
    const duplicate = await call<{ event: { seq: number }; deduped: boolean }>(`${root}/api/im/channels/${channelId}/events`, 'POST', { body: 'Ship the verified fact', idempotencyKey: 'stage-a-1' });
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.body.deduped, true);
    const bundle = await call<{ applied: boolean; graphId: string; markdown: string }>(`${root}/api/context-graph/graphs/graph-stage-a/knowledge-bundle`, 'POST', {});
    assert.equal(bundle.status, 200);
    assert.equal(bundle.body.applied, true);
    const proposal = await call<{ applied: boolean; proposal: { proposal_id: string } }>(`${root}/api/eakb/distill`, 'POST', { corpusId: 'corp-stage-a', bundle: { graphId: bundle.body.graphId, markdown: bundle.body.markdown, items: [{ nodeId: 'n1', content: 'A verified fact', evidenceRefs: [{ kind: 'url', ref: 'https://evidence.test/1' }] }] } });
    assert.equal(proposal.status, 201);
    assert.equal(proposal.body.proposal.proposal_id, 'pr-1');
    const reviewed = await call<{ proposal: { status: string } }>(`${root}/api/eakb/proposals/pr-1/review`, 'POST', { decision: 'approve', review_note: 'verified' });
    assert.equal(reviewed.status, 200);
    assert.equal(reviewed.body.proposal.status, 'approved');
    assert.equal(reviewed.raw.includes(SECRET), false);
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

    const service = (await import('@ppeng/agent-core')).createImChannelService(rt.store);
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
  const seen: Array<{ method: string; path: string; body?: Record<string, unknown>; authorization?: string }> = [];
  const upstream = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) as Record<string, unknown> : undefined;
    seen.push({ method: request.method ?? '', path: url.pathname, body, authorization: request.headers.authorization });
    const send = (status: number, payload: unknown) => {
      response.statusCode = status;
      response.setHeader('content-type', 'application/json; charset=utf-8');
      response.end(JSON.stringify(payload));
    };
    if (request.method === 'POST' && url.pathname === '/v1/graphs/g-stage/knowledge-bundle') {
      send(200, {
        graphId: 'g-stage',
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
        source_graph_id: 'g-stage',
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
    `${root}/api/context-graph/graphs/g-stage/knowledge-bundle`,
    'POST',
    { viewerScopes: ['tenant:stage-a'] }
  );
  assert.equal(bundle.status, 200);
  assert.equal(bundle.body.applied, true);
  assert.equal(bundle.body.graphId, 'g-stage');
  assert.equal(bundle.body.items?.length, 1);
  assert.match(bundle.body.markdown ?? '', /Verified Stage A fact/);

  const distilled = await call<{ applied: boolean; proposal: { proposal_id: string; status: string }; request: { evidence_refs: unknown[] } }>(
    `${root}/api/eakb/distill`,
    'POST',
    {
      corpusId: 'corp-stage',
      channelId,
      bundle: {
        graphId: 'g-stage',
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
    { decision: 'approve', review_note: 'accepted' }
  );
  assert.equal(reviewed.status, 200);
  assert.equal(reviewed.body.proposal.proposal_id, 'proposal-1');
  assert.equal(reviewed.body.proposal.status, 'approved');
  assert.ok(seen.some((request) => request.path === '/v1/graphs/g-stage/knowledge-bundle'));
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

  const badReview = await call<{ error?: string }>(`${root}/api/eakb/proposals/p1/review`, 'POST', { decision: 'maybe' });
  assert.equal(badReview.status, 400);
  assert.match(badReview.body.error ?? '', /approve or reject/i);

  const badGraph = await call<{ error?: string }>(`${root}/api/context-graph/graphs/g-stage/merge`, 'POST', {});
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
