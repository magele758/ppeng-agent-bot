import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { createBot } from '../dist/bots/index.js';
import { applyConcurrentBotForks, parseConcurrentForks, type ConcurrentForkHost } from '../dist/bots/concurrent-fork.js';
import { inheritForkRetrievalMetadata } from '../dist/bots/fork-inheritance.js';
import { createChatSession } from '../dist/runtime/session-facade.js';
import { BotRoomService } from '../dist/rooms/index.js';
import { buildRoomContextView, roomContextStoredText } from '../dist/rooms/context-view.js';
import { prepareRoomContextView, readRoomSummary, refreshRoomSummary } from '../dist/rooms/rolling-summary.js';
import {
  CONTEXT_GRAPH_GRAPH_ID_KEY,
  CONTEXT_GRAPH_SYNCED_AT_KEY,
  markSessionContextGraphSynced,
  PARENT_CONTEXT_GRAPH_ID_KEY,
  readRoomContextGraphSync,
} from '../dist/session/bot-context-graph.js';
import { roomContextGraphId, sessionContextGraphId } from '../dist/session/context-graph-client.js';
import { MAX_CG_SETTINGS_TIMEOUT_MS, writeContextGraphSettings } from '../dist/session/context-graph-settings.js';
import { requestHumanRun } from '../dist/session/human-continuation.js';
import { SqliteStateStore } from '../dist/storage.js';

interface RecordedRequest {
  method: string | undefined;
  path: string | undefined;
  authorization: string | undefined;
  body: unknown;
}

type MockHandler = (request: RecordedRequest, response: ServerResponse) => void;
const TEST_TOKEN = 'test-context-graph-token';
const PREVIOUS_SYNCED_AT = '2000-01-01T00:00:00.000Z';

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
  return { env: { RAW_AGENT_CONTEXT_GRAPH_URL: baseUrl, RAW_AGENT_CONTEXT_GRAPH_TOKEN: TEST_TOKEN }, requests };
}

function bindCgEnv(t: TestContext, env: Record<string, string>): void {
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
}

function openStore(t: TestContext, file?: string): SqliteStateStore {
  const store = new SqliteStateStore(file ?? ':memory:');
  t.after(() => {
    try { store.db.close(); } catch { /* already closed */ }
  });
  writeContextGraphSettings(store, { timeoutMs: MAX_CG_SETTINGS_TIMEOUT_MS });
  return store;
}

function parentNotes(store: SqliteStateStore, sessionId: string): string {
  return store.foldMessages(sessionId)
    .filter((message) => message.role === 'system')
    .flatMap((message) => message.parts.map((part) => (part.type === 'text' ? part.text : '')))
    .join('\n');
}

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 15_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (true) {
    if (predicate()) return;
    if (performance.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function queueConcurrentWork(store: SqliteStateStore, sessionId: string): void {
  store.appendMessage(sessionId, 'user', [{ type: 'text', text: 'keep this on the parent' }]);
  requestHumanRun(store, sessionId);
  store.appendMessage(sessionId, 'user', [{ type: 'text', text: 'fork this extra piece' }]);
  requestHumanRun(store, sessionId);
}

function createSyncedParent(store: SqliteStateStore) {
  const parent = store.createSession({
    title: 'Bot', mode: 'chat', agentId: 'general',
    metadata: { canonicalBotChat: true, botId: 'b', userId: 'owner' },
  });
  const graphId = sessionContextGraphId(parent.id);
  store.updateSession(parent.id, {
    metadata: {
      ...parent.metadata,
      [CONTEXT_GRAPH_SYNCED_AT_KEY]: PREVIOUS_SYNCED_AT,
      [CONTEXT_GRAPH_GRAPH_ID_KEY]: graphId,
    },
  });
  return { parent, graphId };
}

function spawnForks(
  store: SqliteStateStore,
  parentId: string,
  runSession: (childId: string) => Promise<unknown>,
  traces?: Array<{ sessionId: string; kind: string; payload: Record<string, unknown> }>,
  goalHost?: ConcurrentForkHost['goalHost']
): string[] {
  return applyConcurrentBotForks({
    store,
    log: { warn() {} },
    runSession,
    goalHost,
    emitTrace(sessionId, event) {
      traces?.push({ sessionId, kind: event.kind, payload: event.payload });
    },
  }, parentId, true);
}

function plant(
  store: SqliteStateStore,
  roomId: string,
  sender: { type: 'user' | 'bot'; id: string; name: string },
  text: string
) {
  const seq = (store.db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS seq FROM bot_room_messages WHERE room_id=?').get(roomId) as { seq: number }).seq;
  const message = {
    id: `room_msg_${roomId}_${seq}`,
    roomId,
    seq,
    sender,
    text,
    attachmentIds: [] as string[],
    createdAt: new Date().toISOString(),
  };
  store.db.prepare('INSERT INTO bot_room_messages(id,room_id,seq,idem_key,data) VALUES(?,?,?,?,?)').run(
    message.id, roomId, seq, `line-${roomId}-${seq}`, JSON.stringify(message)
  );
  return message;
}

function roomFixture(t: TestContext) {
  const dir = createTempDir(t, 'cg-fork-room-');
  const store = openStore(t, join(dir, 'state.db'));
  const facade = { store, runImageRetention: async () => {}, wakeAllAutonomousSessions: () => {}, wakeAgentSessions: () => {} };
  const bots = ['Alpha', 'Beta'].map((name) => createBot(facade, { name }));
  const principal = { userId: 'owner', tenantId: 'team' };
  for (const bot of bots) {
    const session = store.getSession(bot.canonicalSessionId);
    store.updateSession(bot.canonicalSessionId, { metadata: { ...session!.metadata, ...principal } });
  }
  const host = {
    store,
    createChatSession: (input: Parameters<typeof createChatSession>[1]) => createChatSession(facade, input),
    runSession: async () => {},
    cancelSession: () => {},
  };
  const rooms = new BotRoomService(host);
  const room = rooms.create(principal, { title: 'Graph room', botIds: bots.map((bot) => bot.id), hostBotId: bots[0]!.id });
  const member = bots[1]!;
  const saved = store.getSession(member.canonicalSessionId)!;
  const session = { ...saved, metadata: { ...saved.metadata, ...principal, botId: member.id, roomId: room.id } };
  return { dir, store, bots, principal, room, member, session };
}

function plantDueRoom(store: SqliteStateStore, roomId: string, extra = ''): void {
  const user = { type: 'user' as const, id: 'owner', name: 'Owner' };
  plant(store, roomId, user, `目标：同步群图 ${extra}`.trim());
  plant(store, roomId, user, `结论：采用确定性 room 图 ROOM_GRAPH_DECISION ${extra}`.trim());
  for (let n = 0; n < 18; n += 1) plant(store, roomId, user, `filler ${n} ${extra}`.trim());
}

test('[AC:bot-context-graph#AC-5] nested fork retrieval metadata keeps parentContextGraphId', () => {
  const inherited = inheritForkRetrievalMetadata({
    [PARENT_CONTEXT_GRAPH_ID_KEY]: 'sess_nested_parent_graph',
    skillScope: 'all',
  });
  assert.equal(inherited[PARENT_CONTEXT_GRAPH_ID_KEY], 'sess_nested_parent_graph');
  assert.equal(inheritForkRetrievalMetadata({ [PARENT_CONTEXT_GRAPH_ID_KEY]: '   ' })[PARENT_CONTEXT_GRAPH_ID_KEY], undefined);
  assert.equal(inheritForkRetrievalMetadata({ [PARENT_CONTEXT_GRAPH_ID_KEY]: 12 })[PARENT_CONTEXT_GRAPH_ID_KEY], undefined);
});

test('[AC:bot-context-graph#AC-5] applyConcurrentBotForks propagates parentContextGraphId only when parent is synced and botForkSync is on', async (t) => {
  const { env } = await startMockServer(t, (_request, response) => {
    json(response, 200, { ingested: { ingestedCount: 1, skippedCount: 0 } });
  });
  bindCgEnv(t, env);
  const store = openStore(t);
  writeContextGraphSettings(store, { enabled: true, botForkSync: true });

  const unsynced = store.createSession({
    title: 'Bot', mode: 'chat', agentId: 'general',
    metadata: { canonicalBotChat: true, botId: 'b', userId: 'owner' },
  });
  queueConcurrentWork(store, unsynced.id);
  const unsyncedChildren = spawnForks(store, unsynced.id, () => new Promise(() => {}));
  assert.equal(unsyncedChildren.length, 1);
  assert.equal(store.getSession(unsyncedChildren[0]!)?.metadata?.[PARENT_CONTEXT_GRAPH_ID_KEY], undefined);

  const synced = store.createSession({
    title: 'Bot synced', mode: 'chat', agentId: 'general',
    metadata: { canonicalBotChat: true, botId: 'b', userId: 'owner' },
  });
  markSessionContextGraphSynced(store, synced.id);
  queueConcurrentWork(store, synced.id);
  const syncedChildren = spawnForks(store, synced.id, () => new Promise(() => {}));
  assert.equal(syncedChildren.length, 1);
  assert.equal(
    store.getSession(syncedChildren[0]!)?.metadata?.[PARENT_CONTEXT_GRAPH_ID_KEY],
    sessionContextGraphId(synced.id)
  );

  writeContextGraphSettings(store, { botForkSync: false });
  const gated = store.createSession({
    title: 'Bot gated', mode: 'chat', agentId: 'general',
    metadata: { canonicalBotChat: true, botId: 'b', userId: 'owner' },
  });
  markSessionContextGraphSynced(store, gated.id);
  queueConcurrentWork(store, gated.id);
  const gatedChildren = spawnForks(store, gated.id, () => new Promise(() => {}));
  assert.equal(gatedChildren.length, 1);
  assert.equal(store.getSession(gatedChildren[0]!)?.metadata?.[PARENT_CONTEXT_GRAPH_ID_KEY], undefined);
});

test('[AC:bot-context-graph#AC-5] finishSuccessfulFork ingests child tool artifacts into the parent graph and stamps contextGraphSyncedAt', async (t) => {
  const { env, requests } = await startMockServer(t, (_request, response) => {
    json(response, 200, { ingested: { ingestedCount: 1, skippedCount: 0 } });
  });
  bindCgEnv(t, env);
  const store = openStore(t);
  writeContextGraphSettings(store, { enabled: true, botForkSync: true });
  const { parent, graphId } = createSyncedParent(store);
  queueConcurrentWork(store, parent.id);
  const traces: Array<{ sessionId: string; kind: string; payload: Record<string, unknown> }> = [];
  const created = spawnForks(store, parent.id, async (childId) => {
    store.appendMessage(childId, 'assistant', [{
      type: 'tool_call', toolCallId: 'read-1', name: 'read_file', input: { path: 'src/app.ts' },
    }]);
    store.appendMessage(childId, 'tool', [{
      type: 'tool_result', toolCallId: 'read-1', name: 'read_file', ok: true, content: 'export const status = "ready";',
    }]);
    store.appendMessage(childId, 'assistant', [{ type: 'text', text: 'child finished with tools' }]);
    store.updateSession(childId, { status: 'idle' });
    return store.getSession(childId);
  }, traces);
  assert.equal(created.length, 1);
  const childId = created[0]!;
  await waitUntil(
    () => traces.some((event) => event.sessionId === parent.id
      && event.kind === 'cg_compaction'
      && event.payload.phase === 'fork_join'
      && event.payload.childSessionId === childId
      && event.payload.applied === true)
      && parseConcurrentForks(store.getSession(parent.id)?.metadata)[0]?.status === 'idle'
      && parentNotes(store, parent.id).includes('【子代理完成】'),
    'fork join trace, idle status, and coordinator note'
  );
  assert.equal(store.getSession(childId)?.metadata?.[PARENT_CONTEXT_GRAPH_ID_KEY], graphId);
  const parentMetadata = store.getSession(parent.id)?.metadata;
  assert.equal(parentMetadata?.[CONTEXT_GRAPH_GRAPH_ID_KEY], graphId);
  const syncedAt = parentMetadata?.[CONTEXT_GRAPH_SYNCED_AT_KEY];
  assert.ok(typeof syncedAt === 'string' && Date.parse(syncedAt) > Date.parse(PREVIOUS_SYNCED_AT));
  assert.equal(syncedAt, new Date(syncedAt).toISOString());
  assert.equal(store.getSession(childId)?.metadata?.[CONTEXT_GRAPH_SYNCED_AT_KEY], undefined);
  const ingest = requests.find((request) => request.path === `/v1/graphs/${graphId}/ingest-artifacts`);
  assert.ok(ingest);
  assert.deepEqual((ingest.body as { events: Array<{ callId: string; tool: string }> }).events.map((event) => event.callId), ['read-1']);
  assert.match(parentNotes(store, parent.id), /child finished with tools/);
});

test('[AC:bot-context-graph#AC-5] finishSuccessfulFork still delivers the coordinator note when the graph server returns 500', async (t) => {
  let sendErrorResponse: (() => void) | undefined;
  const { env, requests } = await startMockServer(t, (_request, response) => {
    sendErrorResponse = () => json(response, 500, { error: 'graph down' });
  });
  bindCgEnv(t, env);
  const store = openStore(t);
  writeContextGraphSettings(store, { enabled: true, botForkSync: true });
  const { parent, graphId } = createSyncedParent(store);
  queueConcurrentWork(store, parent.id);
  const traces: Array<{ sessionId: string; kind: string; payload: Record<string, unknown> }> = [];
  let reachedGoalSettlement = false;
  const created = spawnForks(store, parent.id, async (childId) => {
    store.appendMessage(childId, 'assistant', [{
      type: 'tool_call', toolCallId: 'read-500', name: 'read_file', input: { path: 'src/app.ts' },
    }]);
    store.appendMessage(childId, 'tool', [{
      type: 'tool_result', toolCallId: 'read-500', name: 'read_file', ok: true, content: 'still deliver',
    }]);
    store.appendMessage(childId, 'assistant', [{ type: 'text', text: 'note survives graph 500' }]);
    const child = store.getSession(childId)!;
    store.updateSession(childId, {
      status: 'idle',
      metadata: { ...child.metadata, botGoalScopeSessionId: parent.id },
    });
    return store.getSession(childId);
  }, traces, () => {
    // Fork join traces cover successful ingests. This hook runs after the graph sync returns.
    reachedGoalSettlement = true;
    return {
      store,
      isRunning: () => false,
      cancel: () => {},
      run: async () => {},
      capabilities: () => ({ registeredTools: [], enabledStrategies: [] }),
    };
  });
  assert.equal(created.length, 1);
  await waitUntil(() => sendErrorResponse !== undefined, 'fork join ingest request');
  assert.equal(reachedGoalSettlement, false);
  sendErrorResponse!();

  await waitUntil(
    () => reachedGoalSettlement
      && parseConcurrentForks(store.getSession(parent.id)?.metadata)[0]?.status === 'idle'
      && parentNotes(store, parent.id).includes('【子代理完成】'),
    'fork join after HTTP 500, idle status, and coordinator note'
  );
  assert.deepEqual(requests.map((request) => request.path), [`/v1/graphs/${graphId}/ingest-artifacts`]);
  assert.match(parentNotes(store, parent.id), /note survives graph 500/);
  const parentMetadata = store.getSession(parent.id)?.metadata;
  assert.equal(parentMetadata?.[CONTEXT_GRAPH_SYNCED_AT_KEY], PREVIOUS_SYNCED_AT);
  assert.equal(parentMetadata?.[CONTEXT_GRAPH_GRAPH_ID_KEY], graphId);
  assert.ok(!traces.some((event) => event.kind === 'cg_compaction'
    && event.payload.phase === 'fork_join' && event.payload.applied === true));
});

test('[AC:bot-context-graph#AC-6] refreshRoomSummary syncs folded messages to the deterministic room graph', async (t) => {
  const { env, requests } = await startMockServer(t, (request, response) => {
    if (request.path?.endsWith('/compile')) {
      json(response, 200, { promptText: 'Room graph decisions' });
      return;
    }
    json(response, 200, { ok: true, addedNodes: [{ id: 'room-node' }] });
  });
  bindCgEnv(t, env);
  const fixture = roomFixture(t);
  writeContextGraphSettings(fixture.store, { enabled: true, botRoomSync: true });
  plantDueRoom(fixture.store, fixture.room.id);
  const refreshed = await refreshRoomSummary(fixture.store, fixture.room.id);
  assert.equal(refreshed.refreshed, true);
  assert.equal(refreshed.failed, false);
  assert.ok((refreshed.record?.throughSeq ?? 0) >= 20);
  assert.ok(refreshed.record?.keyDecisions.some((item) => item.includes('ROOM_GRAPH_DECISION')));
  const graphId = roomContextGraphId(fixture.room.id);
  const sync = readRoomContextGraphSync(fixture.store, fixture.room.id);
  assert.equal(sync?.graphId, graphId);
  assert.equal(sync?.throughSeq, refreshed.record?.throughSeq);
  const ingest = requests.find((request) => request.path === `/v1/graphs/${graphId}/ingest`);
  assert.ok(ingest);
  const body = ingest.body as { userMessage: string; decisions: Array<{ content: string }>; assistantMessage: string };
  assert.match(body.userMessage, /\[#20 Owner\]: filler 17/);
  assert.ok(body.decisions.some((item) => item.content.includes('ROOM_GRAPH_DECISION')));
  assert.match(body.assistantMessage, /ROOM_GRAPH_DECISION/);
});

test('[AC:bot-context-graph#AC-6] refreshRoomSummary still saves the summary and advances throughSeq when the graph server fails', async (t) => {
  const { env, requests } = await startMockServer(t, (_request, response) => {
    json(response, 500, { error: 'graph down' });
  });
  bindCgEnv(t, env);
  const fixture = roomFixture(t);
  writeContextGraphSettings(fixture.store, { enabled: true, botRoomSync: true });
  plantDueRoom(fixture.store, fixture.room.id, 'FAIL_OPEN');
  const refreshed = await refreshRoomSummary(fixture.store, fixture.room.id);
  assert.equal(refreshed.refreshed, true);
  assert.equal(refreshed.failed, false);
  const saved = readRoomSummary(fixture.store, fixture.room.id);
  assert.ok(saved);
  assert.equal(saved.throughSeq, refreshed.record?.throughSeq);
  assert.ok(saved.throughSeq >= 20);
  assert.match(saved.summaryMd, /FAIL_OPEN|ROOM_GRAPH_DECISION|Objective/);
  assert.equal(readRoomContextGraphSync(fixture.store, fixture.room.id), null);
  assert.ok(requests.length > 0);
});

test('[AC:bot-context-graph#AC-6] prepareRoomContextView injects Room Context Graph State after sync and roomContextStoredText strips it', async (t) => {
  const { env, requests } = await startMockServer(t, (request, response) => {
    if (request.path?.endsWith('/compile')) {
      json(response, 200, { promptText: '  Compiled room artifact ROOM_CG_BLOCK  \n' });
      return;
    }
    json(response, 200, { ok: true, addedNodes: [{ id: 'room-node' }] });
  });
  bindCgEnv(t, env);
  const fixture = roomFixture(t);
  writeContextGraphSettings(fixture.store, { enabled: true, botRoomSync: true });
  plantDueRoom(fixture.store, fixture.room.id, 'WAKE');
  const view = await prepareRoomContextView({
    store: fixture.store,
    roomId: fixture.room.id,
    botId: fixture.member.id,
    session: fixture.session,
  });
  assert.equal(view.contextGraphIncluded, true);
  assert.match(view.text, /\[Room Context Graph State\]/);
  assert.match(view.text, /ROOM_CG_BLOCK/);
  const blackboardAt = view.text.indexOf('[Room Shared Blackboard]');
  const graphAt = view.text.indexOf('[Room Context Graph State]');
  const recentAt = view.text.indexOf('[Recent Room Messages]');
  assert.ok(blackboardAt >= 0 && graphAt > blackboardAt && recentAt > graphAt);
  const stored = roomContextStoredText(view.text);
  assert.doesNotMatch(stored, /\[Room Shared Blackboard\]/);
  assert.doesNotMatch(stored, /\[Room Context Graph State\]/);
  assert.doesNotMatch(stored, /ROOM_CG_BLOCK/);
  assert.match(stored, /\[Recent Room Messages\]/);
  assert.ok(requests.some((request) => request.path?.endsWith('/compile')));

  const assembled = buildRoomContextView({
    summary: { throughSeq: 1, summaryMd: 'kept summary' },
    sharedFacts: { topic: 'graph' },
    messages: [{ seq: 1, senderName: 'Owner', text: 'hello' }],
    contextGraphBlock: '  derived graph block  ',
  });
  assert.equal(assembled.contextGraphIncluded, true);
  const stripped = roomContextStoredText(assembled.text);
  assert.doesNotMatch(stripped, /\[Room Context Graph State\]/);
  assert.doesNotMatch(stripped, /derived graph block/);
  assert.match(stripped, /\[Recent Room Messages\]/);
});

test('[AC:bot-context-graph#AC-6] prepareRoomContextView makes zero HTTP calls when the room is cold or botRoomSync is off', async (t) => {
  const { env, requests } = await startMockServer(t, (_request, response) => {
    json(response, 200, { promptText: 'should not compile', ok: true });
  });
  bindCgEnv(t, env);
  const fixture = roomFixture(t);
  writeContextGraphSettings(fixture.store, { enabled: true, botRoomSync: true });
  plant(fixture.store, fixture.room.id, { type: 'user', id: 'owner', name: 'Owner' }, 'cold room ping');
  const cold = await prepareRoomContextView({
    store: fixture.store,
    roomId: fixture.room.id,
    botId: fixture.member.id,
    session: fixture.session,
  });
  assert.equal(cold.contextGraphIncluded, false);
  assert.doesNotMatch(cold.text, /\[Room Context Graph State\]/);
  assert.equal(requests.length, 0);

  plantDueRoom(fixture.store, fixture.room.id, 'SYNCED_THEN_OFF');
  await refreshRoomSummary(fixture.store, fixture.room.id);
  assert.ok(readRoomContextGraphSync(fixture.store, fixture.room.id));
  const afterSync = requests.length;
  assert.ok(afterSync > 0);
  writeContextGraphSettings(fixture.store, { botRoomSync: false });
  const gated = await prepareRoomContextView({
    store: fixture.store,
    roomId: fixture.room.id,
    botId: fixture.member.id,
    session: fixture.session,
  });
  assert.equal(gated.contextGraphIncluded, false);
  assert.doesNotMatch(gated.text, /\[Room Context Graph State\]/);
  assert.equal(requests.length, afterSync);
});
