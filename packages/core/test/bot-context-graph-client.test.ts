import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { gunzipSync } from 'node:zlib';
import {
  CONTEXT_GRAPH_ARTIFACT_HEADING,
  MAX_CONTEXT_GRAPH_RESPONSE_BYTES,
  MAX_TOOL_EVENTS_PER_BATCH,
  attachContextGraphArtifactBlock,
  compileGraphContext,
  fetchGraphPreview,
  ingestRoomSummaryTurn,
  ingestSessionArtifactsOnly,
  probeContextGraphHealth,
  roomContextGraphId,
  sessionContextGraphId,
} from '../dist/session/context-graph-client.js';
import {
  compileBotTurnContextGraphBlock,
  compileRoomWakeContextGraphBlock,
  CONTEXT_GRAPH_GRAPH_ID_KEY,
  CONTEXT_GRAPH_SYNCED_AT_KEY,
  inheritForkContextGraphMetadata,
  ingestBotPrunedToolResults,
  isBotContextGraphSession,
  isSessionContextGraphSynced,
  markSessionContextGraphSynced,
  PARENT_CONTEXT_GRAPH_ID_KEY,
  readRoomContextGraphSync,
  resolveSessionTargetGraphId,
  ROOM_CONTEXT_GRAPH_SYNC_PREFIX,
  syncForkArtifactsToParentGraph,
  syncRoomSummaryToContextGraph,
  type BotContextGraphTraceEmitter,
} from '../dist/session/bot-context-graph.js';
import {
  CONTEXT_GRAPH_SETTINGS_KEY,
  DEFAULT_CONTEXT_GRAPH_SETTINGS,
  describeContextGraphConnection,
  MAX_CG_SETTINGS_TIMEOUT_MS,
  MAX_TURN_RECALL_MAX_CHARS,
  MIN_CG_SETTINGS_TIMEOUT_MS,
  MIN_TURN_RECALL_MAX_CHARS,
  readContextGraphSettings,
  writeContextGraphSettings,
} from '../dist/session/context-graph-settings.js';
import { SqliteStateStore } from '../dist/storage.js';
import type { SessionMessage } from '../dist/types.js';

interface RecordedRequest {
  method: string | undefined;
  path: string | undefined;
  authorization: string | undefined;
  body: unknown;
}

type MockHandler = (request: RecordedRequest, response: ServerResponse) => void;
const TEST_TOKEN = 'test-context-graph-token';

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

function decodeBody(request: IncomingMessage, body: Buffer): unknown {
  if (body.length === 0) return undefined;
  const bytes = request.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body;
  return JSON.parse(bytes.toString('utf8'));
}

async function startMockServer(t: TestContext, handler: MockHandler) {
  const requests: RecordedRequest[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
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
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const env = { CONTEXT_GRAPH_URL: baseUrl, CONTEXT_GRAPH_TOKEN: TEST_TOKEN };
  return { baseUrl, env, requests };
}

function openStore(t: TestContext): SqliteStateStore {
  const store = new SqliteStateStore(':memory:');
  t.after(() => store.db.close());
  return store;
}

function toolMessages(sessionId: string, callId = 'read-1', startSeq = 1): [SessionMessage, SessionMessage] {
  return [{
    id: `${callId}-call`,
    sessionId,
    seq: startSeq,
    role: 'assistant',
    parts: [{ type: 'tool_call', toolCallId: callId, name: 'read_file', input: { path: 'src/app.ts' } }],
    createdAt: '2026-12-13T00:00:00.000Z',
  }, {
    id: `${callId}-result`,
    sessionId,
    seq: startSeq + 1,
    role: 'tool',
    parts: [{ type: 'tool_result', toolCallId: callId, name: 'read_file', ok: true, content: 'export const status = "ready";' }],
    createdAt: '2026-12-13T00:00:01.000Z',
  }];
}

test('[AC:bot-context-graph#AC-1] settings defaults, bounds and partial writes persist in daemon_control', (t) => {
  const store = openStore(t);
  const expectedDefaults = {
    enabled: true,
    botPruneIngest: true,
    botTurnRecall: true,
    botRoomSync: true,
    botForkSync: true,
    turnRecallMaxChars: 600,
    timeoutMs: 1500,
  };
  assert.deepEqual(DEFAULT_CONTEXT_GRAPH_SETTINGS, expectedDefaults);
  assert.deepEqual(readContextGraphSettings(), expectedDefaults);
  assert.deepEqual(readContextGraphSettings(store), expectedDefaults);
  assert.deepEqual(readContextGraphSettings({
    getDaemonControl() { throw new Error('store unavailable'); },
  }), expectedDefaults);

  const disabled = writeContextGraphSettings(store, {
    enabled: false, botPruneIngest: false, turnRecallMaxChars: -1, timeoutMs: 99_999,
  });
  assert.deepEqual(disabled, {
    ...expectedDefaults,
    enabled: false,
    botPruneIngest: false,
    turnRecallMaxChars: MIN_TURN_RECALL_MAX_CHARS,
    timeoutMs: MAX_CG_SETTINGS_TIMEOUT_MS,
  });
  assert.deepEqual(store.getDaemonControl(CONTEXT_GRAPH_SETTINGS_KEY), disabled);

  const partial = writeContextGraphSettings(store, {
    botForkSync: false, turnRecallMaxChars: 99_999, timeoutMs: 1,
  });
  assert.deepEqual(partial, {
    ...disabled,
    botForkSync: false,
    turnRecallMaxChars: MAX_TURN_RECALL_MAX_CHARS,
    timeoutMs: MIN_CG_SETTINGS_TIMEOUT_MS,
  });
  assert.deepEqual(readContextGraphSettings(store), partial);

  store.setDaemonControl(CONTEXT_GRAPH_SETTINGS_KEY, {
    botTurnRecall: 'false', botRoomSync: false, turnRecallMaxChars: '650.9', timeoutMs: 'invalid',
  });
  assert.deepEqual(readContextGraphSettings(store), {
    ...expectedDefaults, botRoomSync: false, turnRecallMaxChars: 650,
  });
});

test('[AC:bot-context-graph#AC-1] connection description exposes only the host and port', () => {
  const connection = describeContextGraphConnection({
    CONTEXT_GRAPH_URL: 'https://cg.example:8443/private/prefix',
    CONTEXT_GRAPH_TOKEN: TEST_TOKEN,
  });
  assert.deepEqual(connection, { configured: true, endpointHost: 'cg.example:8443' });
  assert.deepEqual(describeContextGraphConnection({
    CONTEXT_GRAPH_URL: 'https://user:password@cg.example:8443/private/prefix',
    CONTEXT_GRAPH_TOKEN: TEST_TOKEN,
  }), { configured: false, endpointHost: null });
  assert.deepEqual(describeContextGraphConnection({}), { configured: false, endpointHost: null });
});

test('[AC:bot-context-graph#AC-1] persisted enabled setting gates Bot recall without HTTP', async (t) => {
  const { env, requests } = await startMockServer(t, (_request, response) => {
    json(response, 200, { promptText: '- A saved artifact' });
  });
  const store = openStore(t);
  const session = {
    id: 'canonical',
    mode: 'chat' as const,
    summary: '',
    metadata: { canonicalBotChat: true, [CONTEXT_GRAPH_SYNCED_AT_KEY]: '2026-12-13T00:00:00Z' },
  };
  writeContextGraphSettings(store, { enabled: false });
  assert.equal(await compileBotTurnContextGraphBlock({ store, session, query: 'artifact', env }), '');
  const contextMessages = toolMessages(session.id);
  assert.equal(await ingestBotPrunedToolResults({
    store, sessionId: session.id, contextMessages, prunedMessages: [contextMessages[1]], env,
  }), null);
  assert.deepEqual(inheritForkContextGraphMetadata(store, session, env), {});
  assert.equal(await syncForkArtifactsToParentGraph({
    store, parentSessionId: session.id, childSessionId: 'fork', env,
  }), null);
  assert.equal(await syncRoomSummaryToContextGraph({
    store, roomId: 'room', throughSeq: 1, messages: [], keyDecisions: [], summaryMd: 'Summary', env,
  }), null);
  store.setDaemonControl(`${ROOM_CONTEXT_GRAPH_SYNC_PREFIX}room`, {
    graphId: roomContextGraphId('room'), throughSeq: 1, syncedAt: '2026-12-13T00:00:00Z',
  });
  assert.equal(await compileRoomWakeContextGraphBlock({ store, roomId: 'room', recentMessages: [], env }), '');
  assert.equal(requests.length, 0);

  writeContextGraphSettings(store, { enabled: true });
  assert.match(await compileBotTurnContextGraphBlock({ store, session, query: 'artifact', env }), /A saved artifact/);
  assert.equal(requests.length, 1);
});

test('[AC:bot-context-graph#AC-2] compile posts a bounded focus and reads a nested prompt', async (t) => {
  const { env, requests } = await startMockServer(t, (_request, response) => {
    json(response, 200, { data: { promptText: '- A matching artifact' } });
  });
  const outcome = await compileGraphContext({
    graphId: 'team/alpha',
    focusQuery: `  ${'x'.repeat(750)}  `,
    activeScope: ' room ',
    maxOutputChars: 400.9,
    env,
  });
  assert.equal(outcome?.applied, true);
  assert.equal(outcome?.promptText, '- A matching artifact');
  assert.deepEqual(requests, [{
    method: 'POST',
    path: '/v1/graphs/team%2Falpha/compile',
    authorization: `Bearer ${TEST_TOKEN}`,
    body: { format: 'compact_markdown', focusQuery: 'x'.repeat(600), activeScope: 'room', maxOutputChars: 400 },
  }]);
});

test('[AC:bot-context-graph#AC-2] artifact-only ingest auto-creates an explicit graph and retries without compiling', async (t) => {
  let attempts = 0;
  const { env, requests } = await startMockServer(t, (request, response) => {
    if (request.path === '/v1/graphs') {
      json(response, 201, { id: 'parent/work' });
      return;
    }
    attempts += 1;
    if (attempts === 1) {
      json(response, 404, { error: 'graph_not_found' });
      return;
    }
    json(response, 200, { ingestedSummary: { ingestedCount: 1, skippedCount: 0 } });
  });
  const messages = toolMessages('child');
  const outcome = await ingestSessionArtifactsOnly({
    sessionId: 'child', graphId: 'parent/work', messages, env,
  });
  assert.equal(outcome?.applied, true);
  assert.equal(outcome?.graphId, 'parent/work');
  assert.equal(outcome?.ingestedCount, 1);
  assert.equal(outcome?.skippedCount, 0);
  const ingestPath = '/v1/graphs/parent%2Fwork/ingest-artifacts';
  const ingestBody = {
    events: [{
      callId: 'read-1',
      tool: 'read_file',
      args: { path: 'src/app.ts' },
      ok: true,
      output: 'export const status = "ready";',
      seq: 2,
    }],
    autoCreate: true,
    graphName: 'ppeng-session',
    responseMode: 'slim',
    prune: false,
    compile: false,
  };
  assert.deepEqual(requests.map(({ method, path, authorization, body }) => [method, path, authorization, body]), [
    ['POST', ingestPath, `Bearer ${TEST_TOKEN}`, ingestBody],
    ['POST', '/v1/graphs', `Bearer ${TEST_TOKEN}`, { id: 'parent/work', name: 'ppeng-session' }],
    ['POST', ingestPath, `Bearer ${TEST_TOKEN}`, ingestBody],
  ]);
});

test('[AC:bot-context-graph#AC-2] artifact-only ingest keeps the last bounded batch and fails open on bad responses', async (t) => {
  let invalid = false;
  const { env, requests } = await startMockServer(t, (_request, response) => {
    if (invalid) {
      response.writeHead(200).end('<server-error>');
      return;
    }
    json(response, 200, { ingested: { ingestedCount: 1_998, skippedCount: 2 } });
  });
  const sessionId = 'bulk';
  const messages = Array.from({ length: MAX_TOOL_EVENTS_PER_BATCH + 2 }, (_, i) =>
    toolMessages(sessionId, `call-${i}`, i * 2 + 1)
  ).flat();
  assert.equal(await ingestSessionArtifactsOnly({ sessionId, messages: [], env }), null);
  assert.equal(await ingestSessionArtifactsOnly({ sessionId, messages, env: {} }), null);
  assert.equal(requests.length, 0);

  const outcome = await ingestSessionArtifactsOnly({ sessionId, messages, env });
  assert.equal(outcome?.applied, true);
  assert.equal(outcome?.graphId, sessionContextGraphId(sessionId));
  assert.equal(outcome?.ingestedCount, 1_998);
  assert.equal(outcome?.skippedCount, 2);
  assert.equal(requests[0]?.path, `/v1/graphs/${sessionContextGraphId(sessionId)}/ingest-artifacts`);
  const { events } = requests[0]?.body as { events: Array<{ callId: string }> };
  assert.equal(events.length, MAX_TOOL_EVENTS_PER_BATCH);
  assert.equal(events[0]?.callId, 'call-2');
  assert.equal(events.at(-1)?.callId, `call-${MAX_TOOL_EVENTS_PER_BATCH + 1}`);

  invalid = true;
  const failed = await ingestSessionArtifactsOnly({ sessionId, messages: messages.slice(0, 2), env });
  assert.equal(failed?.applied, false);
  assert.ok(failed?.fallbackReason);
});

test('[AC:bot-context-graph#AC-2] compile fails open on graph miss, malformed payload, timeout and abort', { timeout: 20_000 }, async (t) => {
  const slowRequest = Promise.withResolvers<ServerResponse>();
  const { env, requests } = await startMockServer(t, (request, response) => {
    if (request.path === '/v1/graphs/missing/compile') {
      json(response, 404, { error: 'not_found' });
    } else if (request.path === '/v1/graphs/invalid/compile') {
      json(response, 200, { data: { promptText: { unexpected: true } } });
    } else if (request.path === '/v1/graphs/slow/compile') {
      slowRequest.resolve(response);
    }
  });
  assert.equal(await compileGraphContext({ graphId: '', env }), null);
  assert.equal(await compileGraphContext({ graphId: 'missing', env: {} }), null);
  assert.equal(requests.length, 0);

  const missing = await compileGraphContext({ graphId: 'missing', env });
  assert.equal(missing?.applied, false);
  assert.equal(missing?.fallbackReason, 'graph_not_found');
  assert.deepEqual(requests[0]?.body, { format: 'compact_markdown' });

  const malformed = await compileGraphContext({ graphId: 'invalid', env });
  assert.equal(malformed?.applied, false);
  assert.ok(malformed?.fallbackReason);

  t.mock.timers.enable({ apis: ['setTimeout'] });
  const timeoutMs = 200;
  const pending = compileGraphContext({ graphId: 'slow', env, timeoutMs });
  const slowResponse = await Promise.race([slowRequest.promise, pending.then(() => null)]);
  assert.ok(slowResponse, 'slow compile must reach the mock server');
  t.mock.timers.tick(timeoutMs);
  // Let a missing deadline settle as a successful response so the timeout assertion fails.
  json(slowResponse, 200, { promptText: 'Late response' });
  const timedOut = await pending;
  t.mock.timers.reset();
  assert.equal(timedOut?.applied, false);
  assert.equal(timedOut?.fallbackReason, 'timeout');

  const aborted = await compileGraphContext({ graphId: 'aborted', env, signal: AbortSignal.abort() });
  assert.equal(aborted?.applied, false);
  assert.equal(aborted?.fallbackReason, 'aborted');
  assert.equal(requests.length, 3);
});

test('[AC:bot-context-graph#AC-2] room ingest uses a stable ID, auto-creates and bounds turn content', async (t) => {
  const graphId = roomContextGraphId('room/团队');
  assert.match(graphId, /^room_[0-9a-f]{24}$/);
  assert.equal(roomContextGraphId('room/团队'), graphId);
  assert.notEqual(roomContextGraphId('room/ny'), graphId);
  const roomPath = `/v1/graphs/${graphId}/ingest`;
  let attempts = 0;
  const { env, requests } = await startMockServer(t, (request, response) => {
    if (request.path === '/v1/graphs') {
      json(response, 201, { id: graphId });
      return;
    }
    attempts += 1;
    if (attempts === 1) {
      json(response, 404, { error: 'not_found' });
    } else if (attempts === 4) {
      json(response, 500, { error: 'unavailable' });
    } else if (attempts === 5) {
      json(response, 200, {});
    } else {
      json(response, 200, { ok: true, addedNodes: [{ id: 'room-node' }] });
    }
  });

  const input = {
    roomId: 'room/团队',
    turn: 4.8,
    summaryMd: 's'.repeat(5_000),
    keyDecisions: Array.from({ length: 25 }, (_, i) => `Choice ${i}: ${'a'.repeat(500)}`),
    recentExcerpts: ['A recent fact', 'A decision about the next step'],
  };
  assert.equal(await ingestRoomSummaryTurn({ ...input, env: {} }), null);
  assert.equal(requests.length, 0);
  const outcome = await ingestRoomSummaryTurn({ ...input, env });
  assert.equal(outcome?.applied, true);
  assert.equal(outcome?.graphId, graphId);
  assert.deepEqual(requests.map(({ method, path }) => [method, path]), [
    ['POST', roomPath], ['POST', '/v1/graphs'], ['POST', roomPath],
  ]);
  assert.deepEqual(requests[1]?.body, { id: graphId, name: 'ppeng-room' });
  assert.deepEqual(requests[2]?.body, requests[0]?.body);
  const roomBody = requests[2]?.body as {
    turn: number; scope: string; userMessage: string; assistantMessage: string;
    decisions: Array<{ id: string; content: string }>;
  };
  assert.equal(roomBody.turn, 4);
  assert.equal(roomBody.scope, 'room');
  assert.match(roomBody.userMessage, /A recent fact/);
  assert.match(roomBody.userMessage, /A decision about the next step/);
  assert.equal(roomBody.assistantMessage, input.summaryMd.slice(0, 4_000));
  assert.deepEqual(roomBody.decisions, input.keyDecisions.slice(0, 20).map((content, i) => ({
    id: `dec_${input.turn}_${i}`, content: content.slice(0, 320),
  })));

  await ingestRoomSummaryTurn({
    ...input, turn: -2, summaryMd: 'Fallback summary', recentExcerpts: [], env,
  });
  assert.equal((requests[3]?.body as typeof roomBody).turn, 1);
  assert.match((requests[3]?.body as typeof roomBody).userMessage, /Fallback summary/);
  const failed = await ingestRoomSummaryTurn({ ...input, env });
  assert.equal(failed?.applied, false);
  assert.equal(failed?.fallbackReason, 'http_500');
  const empty = await ingestRoomSummaryTurn({ ...input, env });
  assert.equal(empty?.applied, false);
  assert.equal(empty?.fallbackReason, 'invalid_response');
});

test('[AC:bot-context-graph#AC-2] health uses Bearer auth and reports sanitized connection status', async (t) => {
  let status = 200;
  let service = 'context-graph';
  const { baseUrl, env, requests } = await startMockServer(t, (_request, response) => {
    json(response, status, status === 200
      ? { service, version: '0.2.5' }
      : { error: `upstream failed with token ${TEST_TOKEN}` });
  });
  assert.deepEqual(await probeContextGraphHealth({}), {
    configured: false, reachable: false, endpointHost: null, service: null, version: null, latencyMs: null,
  });
  assert.equal(requests.length, 0);
  const config = { ...env, CONTEXT_GRAPH_URL: `${baseUrl}/prefix` };
  const health = await probeContextGraphHealth(config, 1_000);
  assert.deepEqual(requests[0], {
    method: 'GET', path: '/prefix/health', authorization: `Bearer ${TEST_TOKEN}`, body: undefined,
  });
  assert.deepEqual(health, {
    configured: true, reachable: true, endpointHost: new URL(baseUrl).host,
    service: 'context-graph', version: '0.2.5', latencyMs: health.latencyMs,
  });
  assert.ok(typeof health.latencyMs === 'number' && health.latencyMs >= 0);

  service = `echo ${TEST_TOKEN}`;
  assert.equal(JSON.stringify(await probeContextGraphHealth(config)).includes(TEST_TOKEN), false);

  status = 503;
  const failure = await probeContextGraphHealth(config);
  assert.equal(failure.configured, true);
  assert.equal(failure.reachable, false);
  assert.equal(failure.endpointHost, new URL(baseUrl).host);
  assert.ok(failure.error);
  assert.equal(JSON.stringify(failure).includes(TEST_TOKEN), false);
});

test('[AC:bot-context-graph#AC-2] preview counts snapshot edges and nodes and fetches bounded optional views', async (t) => {
  const mermaid = 'flowchart TD\n  A --> B';
  const { env, requests } = await startMockServer(t, (request, response) => {
    switch (request.path) {
      case '/v1/graphs/preview%2Fid':
        json(response, 200, { graph: { id: 'preview/id' }, nodes: [{ id: 'A' }, { id: 'B' }], edges: [{}] });
        return;
      case '/v1/graphs/preview%2Fid/mermaid?format=text':
        response.writeHead(200, { 'content-type': 'text/plain' }).end(mermaid);
        return;
      case '/v1/graphs/preview%2Fid/compile':
        json(response, 200, { promptText: 'p'.repeat(1_000) });
        return;
      case '/v1/graphs/plain':
        json(response, 200, { nodes: [{}], edges: [] });
        return;
      default:
        json(response, 404, { error: 'not_found' });
    }
  });
  const missingPreview = {
    configured: true, graphId: 'missing', exists: false, nodeCount: 0, edgeCount: 0,
    mermaid: null, compiledPreview: null,
  };
  assert.deepEqual(await fetchGraphPreview({ graphId: 'missing', env: {} }), { ...missingPreview, configured: false });
  assert.equal(requests.length, 0);
  assert.deepEqual(await fetchGraphPreview({ graphId: 'missing', env }), missingPreview);
  assert.deepEqual(requests.map(({ path }) => path), ['/v1/graphs/missing']);

  const preview = await fetchGraphPreview({ graphId: 'preview/id', env });
  assert.deepEqual(preview, {
    configured: true, graphId: 'preview/id', exists: true, nodeCount: 2, edgeCount: 1,
    mermaid, compiledPreview: 'p'.repeat(800),
  });
  assert.equal(requests[1]?.method, 'GET');
  assert.equal(requests[1]?.path, '/v1/graphs/preview%2Fid');
  assert.deepEqual(new Set(requests.slice(2, 4).map(({ method, path }) => `${method} ${path}`)), new Set([
    'GET /v1/graphs/preview%2Fid/mermaid?format=text',
    'POST /v1/graphs/preview%2Fid/compile',
  ]));
  const compileRequest = requests.slice(2, 4).find(({ method }) => method === 'POST');
  assert.deepEqual(compileRequest?.body, { format: 'compact_markdown', maxOutputChars: 800 });
  assert.ok(requests.every(({ authorization }) => authorization === `Bearer ${TEST_TOKEN}`));

  const compiledOnly = await fetchGraphPreview({
    graphId: 'preview/id', includeMermaid: false, maxOutputChars: 125, env,
  });
  assert.equal(compiledOnly.mermaid, null);
  assert.equal(compiledOnly.compiledPreview, 'p'.repeat(125));
  assert.deepEqual(requests.slice(4, 6).map(({ path }) => path), [
    '/v1/graphs/preview%2Fid', '/v1/graphs/preview%2Fid/compile',
  ]);
  assert.deepEqual(await fetchGraphPreview({
    graphId: 'plain', includeMermaid: false, includeCompiled: false, env,
  }), {
    configured: true, graphId: 'plain', exists: true, nodeCount: 1, edgeCount: 0,
    mermaid: null, compiledPreview: null,
  });
  assert.deepEqual(requests.slice(6).map(({ path }) => path), ['/v1/graphs/plain']);
});

test('[AC:bot-context-graph#AC-2] preview aborts GET and fails open on malformed or oversized snapshots', async (t) => {
  const { env, requests } = await startMockServer(t, (request, response) => {
    if (request.path === '/v1/graphs/oversized') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write('{"nodes":[],"edges":[],"padding":"');
      response.end(`${'x'.repeat(MAX_CONTEXT_GRAPH_RESPONSE_BYTES)}"}`);
    } else {
      response.writeHead(200, { 'content-type': 'application/json' }).end('{invalid');
    }
  });
  const cancelled = await fetchGraphPreview({ graphId: 'cancelled', env, signal: AbortSignal.abort() });
  assert.equal(cancelled.exists, false);
  assert.equal(cancelled.error, 'aborted');
  assert.equal(requests.length, 0);

  const oversized = await fetchGraphPreview({ graphId: 'oversized', env });
  assert.equal(oversized.exists, false);
  assert.equal(oversized.error, 'response_too_large');
  const malformed = await fetchGraphPreview({ graphId: 'malformed', env });
  assert.equal(malformed.exists, false);
  assert.ok(malformed.error);
  assert.deepEqual(requests.map(({ path }) => path), ['/v1/graphs/oversized', '/v1/graphs/malformed']);
});

test('[AC:bot-context-graph#AC-4] cold and ordinary sessions skip recall and matching summary blocks deduplicate', async (t) => {
  const promptText = '### Active files\n- src/app.ts is ready.';
  const { env, requests } = await startMockServer(t, (_request, response) => {
    json(response, 200, { promptText: `  ${promptText}\n  ` });
  });
  const store = openStore(t);
  const session = store.createSession({
    title: 'Bot chat', mode: 'chat', agentId: 'general', metadata: { canonicalBotChat: true, keep: 1 },
  });
  const query = 'Where is the implementation?';
  assert.equal(isBotContextGraphSession(session), true);
  assert.equal(isBotContextGraphSession({ mode: 'chat', metadata: { roomId: 'room-A' } }), true);
  assert.equal(isBotContextGraphSession({ mode: 'chat', metadata: { spawnSource: 'concurrent-bot-work' } }), true);
  assert.equal(isBotContextGraphSession({ mode: 'chat', metadata: { [PARENT_CONTEXT_GRAPH_ID_KEY]: 'inherited' } }), true);
  assert.equal(isBotContextGraphSession({ mode: 'chat', metadata: { roomId: ' ' } }), false);
  assert.equal(isSessionContextGraphSynced({ metadata: { [CONTEXT_GRAPH_SYNCED_AT_KEY]: ' ' } }), false);
  assert.equal(resolveSessionTargetGraphId(session, store), null);
  assert.equal(await compileBotTurnContextGraphBlock({ store, session, query, env }), '');
  const ordinary = {
    ...session, metadata: { [CONTEXT_GRAPH_SYNCED_AT_KEY]: '2026-12-13T00:00:00Z' },
  };
  assert.equal(await compileBotTurnContextGraphBlock({ store, session: ordinary, query, env }), '');
  assert.equal(requests.length, 0);

  markSessionContextGraphSynced(store, session.id, 'an-existing-graph');
  const synced = store.getSession(session.id)!;
  assert.equal(isSessionContextGraphSynced(synced), true);
  assert.equal(synced.metadata?.keep, 1);
  assert.equal(resolveSessionTargetGraphId(synced, store), 'an-existing-graph');
  assert.equal(await compileBotTurnContextGraphBlock({ store, session: synced, query, env }),
    `${CONTEXT_GRAPH_ARTIFACT_HEADING}\n${promptText}`);
  assert.deepEqual(requests[0]?.body, {
    format: 'compact_markdown', focusQuery: query, maxOutputChars: DEFAULT_CONTEXT_GRAPH_SETTINGS.turnRecallMaxChars,
  });
  assert.equal(requests[0]?.path, '/v1/graphs/an-existing-graph/compile');

  const summary = attachContextGraphArtifactBlock('Prior summary.', promptText);
  assert.equal(await compileBotTurnContextGraphBlock({ store, session: { ...synced, summary }, query, env }), '');
  assert.equal(await compileBotTurnContextGraphBlock({
    store, session: { ...synced, summary: `Prior summary.\n${promptText}` }, query, env,
  }), `${CONTEXT_GRAPH_ARTIFACT_HEADING}\n${promptText}`);
  assert.equal(requests.length, 3);
});

test('[AC:bot-context-graph#AC-3] prune ingest sends only pruned results with call arguments and records the outcome', async (t) => {
  let status = 200;
  const { env, requests } = await startMockServer(t, (_request, response) => {
    json(response, status, { ingestedSummary: { ingestedCount: 1, skippedCount: 0 } });
  });
  const events: Array<Parameters<BotContextGraphTraceEmitter>> = [];
  const emitTrace: BotContextGraphTraceEmitter = (sessionId, event) => {
    events.push([sessionId, event]);
  };
  const store = openStore(t);
  const session = store.createSession({
    title: 'Bot chat', mode: 'chat', agentId: 'general', metadata: { canonicalBotChat: true },
  });
  const target = toolMessages(session.id, 'pruned');
  const contextMessages = [...target, ...toolMessages(session.id, 'untouched', 3)];
  const input = { store, sessionId: session.id, contextMessages, prunedMessages: [target[1]], env, emitTrace };
  assert.equal((await ingestBotPrunedToolResults(input))?.applied, true);
  assert.equal(resolveSessionTargetGraphId(store.getSession(session.id)), sessionContextGraphId(session.id));
  assert.equal(isSessionContextGraphSynced(store.getSession(session.id)), true);
  assert.deepEqual((requests[0]?.body as { events: unknown }).events, [{
    callId: 'pruned',
    tool: 'read_file',
    args: { path: 'src/app.ts' },
    ok: true,
    output: 'export const status = "ready";',
    seq: 2,
  }]);

  status = 500;
  assert.equal((await ingestBotPrunedToolResults(input))?.applied, false);
  assert.equal(events.length, 2);
  assert.deepEqual(events.map(([sessionId, event]) => [
    sessionId, event.kind, event.payload.phase, event.payload.applied, event.payload.ingestedCount,
    event.payload.skippedCount, event.payload.fallbackReason,
  ]), [
    [session.id, 'cg_compaction', 'prune_ingest', true, 1, 0, undefined],
    [session.id, 'cg_compaction', 'prune_ingest', false, undefined, undefined, 'http_500'],
  ]);
  assert.ok(events.every(([, event]) => typeof event.payload.durationMs === 'number'));
});

test('[AC:bot-context-graph#AC-5] fork inheritance follows persisted target metadata and join stamps the parent graph', async (t) => {
  const { env, requests } = await startMockServer(t, (_request, response) => {
    json(response, 200, { ingested: { ingestedCount: 1, skippedCount: 0 } });
  });
  const store = openStore(t);
  const parent = store.createSession({
    title: 'Bot parent', mode: 'chat', agentId: 'general', metadata: { canonicalBotChat: true },
  });
  const child = store.createSession({
    title: 'Bot fork', mode: 'chat', agentId: 'general', parentSessionId: parent.id,
  });
  assert.deepEqual(inheritForkContextGraphMetadata(store, parent, env), {});
  assert.equal(requests.length, 0);

  const graphId = sessionContextGraphId(parent.id);
  markSessionContextGraphSynced(store, parent.id);
  assert.deepEqual(inheritForkContextGraphMetadata(store, store.getSession(parent.id)!, env), {
    [PARENT_CONTEXT_GRAPH_ID_KEY]: graphId,
  });
  writeContextGraphSettings(store, { botForkSync: false });
  assert.deepEqual(inheritForkContextGraphMetadata(store, store.getSession(parent.id)!, env), {});
  writeContextGraphSettings(store, { botForkSync: true });
  for (const message of toolMessages(child.id)) {
    store.appendMessage(child.id, message.role, message.parts);
  }
  const trace: Array<Parameters<BotContextGraphTraceEmitter>> = [];
  const outcome = await syncForkArtifactsToParentGraph({
    store, parentSessionId: parent.id, childSessionId: child.id, env,
    emitTrace(sessionId, event) { trace.push([sessionId, event]); },
  });
  assert.equal(outcome?.applied, true);
  assert.equal(outcome?.graphId, graphId);
  assert.equal(requests[0]?.path, `/v1/graphs/${graphId}/ingest-artifacts`);
  assert.equal(requests.length, 1);
  assert.equal(isSessionContextGraphSynced(store.getSession(child.id)), false);
  assert.equal(store.getSession(parent.id)?.metadata?.[CONTEXT_GRAPH_GRAPH_ID_KEY], graphId);
  assert.equal(trace[0]?.[0], parent.id);
  assert.equal(trace[0]?.[1].kind, 'cg_compaction');
  assert.equal(trace[0]?.[1].payload.phase, 'fork_join');
  assert.equal(trace[0]?.[1].payload.childSessionId, child.id);
  assert.equal(trace[0]?.[1].payload.applied, true);
});

test('[AC:bot-context-graph#AC-6] room recall skips cold rooms and compiles recent messages after a successful sync', async (t) => {
  let ingestStatus = 500;
  const { env, requests } = await startMockServer(t, (request, response) => {
    if (request.path?.endsWith('/compile')) {
      json(response, 200, { promptText: '  Room decisions  \n' });
    } else {
      json(response, ingestStatus, { ok: true, addedNodes: [{ id: 'room-node' }] });
    }
  });
  const store = openStore(t);
  const roomId = 'team-room';
  const messages = Array.from({ length: 10 }, (_, i) => ({
    seq: i + 1, senderName: 'Ada', senderType: 'user' as const, text: `Fact #${i + 1}: ${'r'.repeat(250)}`,
  }));
  const wakeInput = { store, roomId, recentMessages: messages, env };
  const roomSummary = {
    store, roomId, throughSeq: 10, messages, keyDecisions: ['Ship on Monday'], summaryMd: 'Room summary.', env,
  };
  assert.equal(await compileRoomWakeContextGraphBlock(wakeInput), '');
  assert.equal(requests.length, 0);
  assert.equal((await syncRoomSummaryToContextGraph(roomSummary))?.applied, false);
  assert.equal(readRoomContextGraphSync(store, roomId), null);
  assert.equal(await compileRoomWakeContextGraphBlock(wakeInput), '');
  assert.equal(requests.length, 1);

  ingestStatus = 200;
  assert.equal((await syncRoomSummaryToContextGraph(roomSummary))?.applied, true);
  const sync = readRoomContextGraphSync(store, roomId);
  assert.equal(sync?.graphId, roomContextGraphId(roomId));
  assert.equal(sync?.throughSeq, 10);
  assert.ok(sync?.syncedAt && Number.isFinite(Date.parse(sync.syncedAt)));
  const { userMessage } = requests[1]?.body as { userMessage: string };
  assert.deepEqual(userMessage.split('\n'),
    messages.slice(-8).map(({ seq, senderName, text }) => `[#${seq} ${senderName}]: ${text.slice(0, 240)}`));

  const inherited = { id: 'fork', metadata: { roomId, [PARENT_CONTEXT_GRAPH_ID_KEY]: 'inherited' } };
  assert.equal(resolveSessionTargetGraphId(inherited, store), roomContextGraphId(roomId));
  assert.equal(resolveSessionTargetGraphId(inherited), 'inherited');
  assert.equal(resolveSessionTargetGraphId({
    ...inherited, metadata: { ...inherited.metadata, [CONTEXT_GRAPH_SYNCED_AT_KEY]: '2026-12-13T00:00:00Z' },
  }, store), sessionContextGraphId(inherited.id));

  const recentMessages = messages.map((m) => ({ ...m, text: m.text.slice(0, 24) }));
  assert.equal(await compileRoomWakeContextGraphBlock({ ...wakeInput, recentMessages }), 'Room decisions');
  const compile = requests[2]?.body as Record<string, unknown> & { focusQuery: string };
  assert.equal(requests[2]?.path, `/v1/graphs/${roomContextGraphId(roomId)}/compile`);
  assert.equal(compile.activeScope, 'room');
  assert.equal(compile.maxOutputChars, DEFAULT_CONTEXT_GRAPH_SETTINGS.turnRecallMaxChars);
  assert.doesNotMatch(compile.focusQuery, /Fact #7:/);
  assert.match(compile.focusQuery, /Fact #8:/);
  assert.match(compile.focusQuery, /Fact #9:/);
  assert.match(compile.focusQuery, /Fact #10:/);

  const older = await syncRoomSummaryToContextGraph({ ...roomSummary, throughSeq: 8, messages: messages.slice(0, 8) });
  assert.equal(older?.applied, true);
  assert.deepEqual(readRoomContextGraphSync(store, roomId), sync);
});
