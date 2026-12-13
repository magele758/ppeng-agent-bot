import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { autoCompactSession } from '../dist/runtime/compact-host.js';
import { PromptBuilder } from '../dist/model/prompt-builder.js';
import {
  CONTEXT_GRAPH_GRAPH_ID_KEY,
  CONTEXT_GRAPH_SYNCED_AT_KEY,
  markSessionContextGraphSynced,
} from '../dist/session/bot-context-graph.js';
import {
  CONTEXT_GRAPH_ARTIFACT_HEADING,
  sessionContextGraphId,
} from '../dist/session/context-graph-client.js';
import { writeContextGraphSettings } from '../dist/session/context-graph-settings.js';
import { createExtensionRegistry } from '../dist/extensions/extension-registry.js';
import { SqliteStateStore } from '../dist/storage.js';
import type { SessionMessage, SessionRecord } from '../dist/types.js';

interface RecordedRequest {
  method: string | undefined;
  path: string | undefined;
  body: unknown;
}

interface TraceRecord {
  sessionId: string;
  kind: string;
  payload?: Record<string, unknown>;
}

const CG_ENV_KEYS = [
  'RAW_AGENT_CONTEXT_GRAPH_URL',
  'CONTEXT_GRAPH_URL',
  'RAW_AGENT_CONTEXT_GRAPH_TOKEN',
  'CONTEXT_GRAPH_TOKEN',
  'CG_AUTH_TOKEN',
  'RAW_AGENT_CONTEXT_GRAPH_TIMEOUT_MS',
  'CONTEXT_GRAPH_TIMEOUT_MS',
];

function decodeBody(request: IncomingMessage, raw: Buffer): unknown {
  if (raw.length === 0) return undefined;
  const bytes = String(request.headers['content-encoding'] ?? '').toLowerCase() === 'gzip' ? gunzipSync(raw) : raw;
  const text = bytes.toString('utf8').trim();
  if (!text) return undefined;
  return JSON.parse(text) as unknown;
}

async function startMockServer(t: TestContext, failStatus: () => number | undefined) {
  const requests: RecordedRequest[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      let body: unknown;
      try {
        body = decodeBody(request, Buffer.concat(chunks));
      } catch {
        body = undefined;
      }
      requests.push({ method: request.method, path: request.url, body });
      const status = failStatus();
      if (status) {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: false }));
        return;
      }
      if (request.url?.endsWith('/compile')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ promptText: '- src/app.ts is ready.' }));
        return;
      }
      const events = Array.isArray((body as { events?: unknown } | undefined)?.events)
        ? (body as { events: unknown[] }).events
        : [];
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        ok: true,
        id: (body as { id?: string } | undefined)?.id,
        ingestedSummary: { ingestedCount: events.length, skippedCount: 0 },
        compiled: { promptText: '- src/app.ts is ready.' },
        pruned: { prunedCount: events.length, charsSaved: 100, events: [] },
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { baseUrl, requests };
}

function withCgEnv(patch: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const saved: Record<string, string | undefined> = {};
  for (const key of CG_ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return fn().finally(() => {
    for (const key of CG_ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
}

function openStore(t: TestContext): SqliteStateStore {
  const store = new SqliteStateStore(':memory:');
  t.after(() => store.db.close());
  return store;
}

function oversized(marker: string): string {
  return `${'H'.repeat(900)}MID:${marker}:${'T'.repeat(900)}`;
}

function appendOversizedTool(store: SqliteStateStore, sessionId: string, callId: string, marker: string): string {
  const content = oversized(marker);
  store.appendMessage(sessionId, 'assistant', [{
    type: 'tool_call',
    toolCallId: callId,
    name: 'read_file',
    input: { path: `src/${callId}.ts` },
  }]);
  store.appendMessage(sessionId, 'tool', [{
    type: 'tool_result',
    toolCallId: callId,
    name: 'read_file',
    ok: true,
    content,
  }]);
  return content;
}

function makeHost(store: SqliteStateStore, stateDir: string, traces: TraceRecord[]) {
  return {
    store,
    stateDir,
    modelAdapter: {
      name: 'scripted',
      contextWindow: 16_000,
      async runTurn() {
        return { stopReason: 'end' as const, assistantParts: [{ type: 'text' as const, text: 'ok' }] };
      },
      async summarizeMessages() {
        return 'Ordinary prose summary.';
      },
      async completeText() {
        return '- Goal\nKeep going';
      },
    },
    extensionRegistry: createExtensionRegistry(),
    turnShapeBySession: new Map(),
    emitTrace(sessionId: string, event: { kind: string; payload?: Record<string, unknown> }) {
      traces.push({ sessionId, kind: event.kind, payload: event.payload });
    },
    prepareMessagesForModel: async (_session: SessionRecord, messages: SessionMessage[]) => messages,
  };
}

function runContext(stateDir: string, session: SessionRecord) {
  return {
    repoRoot: stateDir,
    stateDir,
    session,
    agent: {
      id: session.agentId,
      name: session.agentId,
      role: 'assistant' as const,
      instructions: '',
      capabilities: [] as string[],
    },
  };
}

function seedBot(store: SqliteStateStore, title: string): SessionRecord {
  return store.createSession({
    title,
    mode: 'chat',
    agentId: 'general',
    metadata: { canonicalBotChat: true, botId: 'bot-a' },
  });
}

function toolOutput(messages: readonly SessionMessage[], callId: string): string | undefined {
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type === 'tool_result' && part.toolCallId === callId) return part.content;
    }
  }
  return undefined;
}

function ingestOutputs(requests: RecordedRequest[]): string[] {
  return requests.flatMap((request) => {
    const events = (request.body as { events?: Array<{ output?: string }> } | undefined)?.events;
    return Array.isArray(events) ? events.map((event) => event.output ?? '') : [];
  });
}

test('[AC:bot-context-graph#AC-3] Bot pruneOnly ingests the oversized tool artifact, stamps contextGraphSyncedAt, and emits prune_ingest', async (t) => {
  const { baseUrl, requests } = await startMockServer(t, () => undefined);
  const stateDir = createTempDir(t, 'cg-bot-prune-');
  const store = openStore(t);
  const traces: TraceRecord[] = [];
  const walCommits = { n: 0 };
  const session = seedBot(store, 'prune-ok');
  store.appendMessage(session.id, 'user', [{ type: 'text', text: 'Read the source.' }]);
  const original = appendOversizedTool(store, session.id, 'read-1', 'KEEP_ME');
  const host = makeHost(store, stateDir, traces);

  await withCgEnv({ CONTEXT_GRAPH_URL: baseUrl, CONTEXT_GRAPH_TOKEN: 'cg-token' }, async () => {
    const result = await autoCompactSession(host, runContext(stateDir, store.getSession(session.id)!), {
      force: true,
      pruneOnly: true,
      onAfterWalCommit: () => { walCommits.n += 1; },
    });
    assert.ok(result.replaced);
    assert.equal(walCommits.n, 1);
    assert.equal(requests.length, 1);
    assert.match(requests[0]?.path ?? '', /\/ingest-artifacts$/);
    assert.equal(ingestOutputs(requests).includes(original), true);
    const folded = toolOutput(store.foldMessages(session.id), 'read-1') ?? '';
    assert.equal(folded.includes('MID:KEEP_ME:'), false);
    assert.equal(folded.length < original.length, true);
    const saved = store.getSession(session.id)!;
    assert.equal(typeof saved.metadata?.[CONTEXT_GRAPH_SYNCED_AT_KEY], 'string');
    assert.ok(saved.metadata?.[CONTEXT_GRAPH_SYNCED_AT_KEY]);
    assert.equal(saved.metadata?.[CONTEXT_GRAPH_GRAPH_ID_KEY], sessionContextGraphId(session.id));
    const cgTraces = traces.filter((event) => event.kind === 'cg_compaction');
    assert.equal(cgTraces.length, 1);
    assert.equal(cgTraces[0]?.payload?.phase, 'prune_ingest');
    assert.equal(cgTraces[0]?.payload?.applied, true);
    assert.equal(cgTraces[0]?.payload?.ingestedCount, 1);
    assert.equal(cgTraces[0]?.sessionId, session.id);
    assert.equal(JSON.stringify(cgTraces).includes('cg-token'), false);
  });
});

test('[AC:bot-context-graph#AC-3] pruneOnly still succeeds when the Context Graph server returns 500', async (t) => {
  const { baseUrl, requests } = await startMockServer(t, () => 500);
  const stateDir = createTempDir(t, 'cg-bot-prune-500-');
  const store = openStore(t);
  const traces: TraceRecord[] = [];
  const session = seedBot(store, 'prune-500');
  store.appendMessage(session.id, 'user', [{ type: 'text', text: 'Read the source.' }]);
  const original = appendOversizedTool(store, session.id, 'read-500', 'STILL_PRUNED');
  const host = makeHost(store, stateDir, traces);

  await withCgEnv({ CONTEXT_GRAPH_URL: baseUrl, CONTEXT_GRAPH_TOKEN: 'cg-token' }, async () => {
    const result = await autoCompactSession(host, runContext(stateDir, store.getSession(session.id)!), {
      force: true,
      pruneOnly: true,
    });
    assert.ok(result.replaced);
    assert.equal(requests.length > 0, true);
    const folded = toolOutput(store.foldMessages(session.id), 'read-500') ?? '';
    assert.equal(folded.includes('MID:STILL_PRUNED:'), false);
    assert.equal(folded.length < original.length, true);
    assert.equal(store.getSession(session.id)?.metadata?.[CONTEXT_GRAPH_SYNCED_AT_KEY], undefined);
    const cgTrace = traces.find((event) => event.kind === 'cg_compaction');
    assert.equal(cgTrace?.payload?.phase, 'prune_ingest');
    assert.equal(cgTrace?.payload?.applied, false);
    assert.equal(cgTrace?.payload?.fallbackReason, 'http_500');
  });
});

test('[AC:bot-context-graph#AC-3] enabled false and botPruneIngest false skip prune ingest with zero HTTP calls', async (t) => {
  const { baseUrl, requests } = await startMockServer(t, () => undefined);
  const stateDir = createTempDir(t, 'cg-bot-prune-off-');
  const store = openStore(t);
  const traces: TraceRecord[] = [];
  const host = makeHost(store, stateDir, traces);

  await withCgEnv({ CONTEXT_GRAPH_URL: baseUrl, CONTEXT_GRAPH_TOKEN: 'cg-token' }, async () => {
    for (const patch of [{ enabled: false }, { enabled: true, botPruneIngest: false }] as const) {
      writeContextGraphSettings(store, patch);
      const session = seedBot(store, `prune-${String(patch.enabled)}-${String('botPruneIngest' in patch && patch.botPruneIngest)}`);
      store.appendMessage(session.id, 'user', [{ type: 'text', text: 'Read the source.' }]);
      const original = appendOversizedTool(store, session.id, `read-${session.id}`, 'OFF');
      const before = requests.length;
      const beforeTraces = traces.length;
      const result = await autoCompactSession(host, runContext(stateDir, store.getSession(session.id)!), {
        force: true,
        pruneOnly: true,
      });
      assert.ok(result.replaced);
      assert.equal(requests.length, before);
      const folded = toolOutput(store.foldMessages(session.id), `read-${session.id}`) ?? '';
      assert.equal(folded.length < original.length, true);
      assert.equal(store.getSession(session.id)?.metadata?.[CONTEXT_GRAPH_SYNCED_AT_KEY], undefined);
      assert.equal(traces.slice(beforeTraces).some((event) => event.kind === 'cg_compaction'), false);
    }
    assert.equal(requests.length, 0);
  });
});

test('[AC:bot-context-graph#AC-3] enabled false suppresses runContextGraphCompaction with zero HTTP calls', async (t) => {
  const { baseUrl, requests } = await startMockServer(t, () => undefined);
  const stateDir = createTempDir(t, 'cg-compact-off-');
  const store = openStore(t);
  const traces: TraceRecord[] = [];
  writeContextGraphSettings(store, { enabled: false });
  const session = store.createSession({ title: 'ordinary', mode: 'chat', agentId: 'general' });
  store.appendMessage(session.id, 'user', [{ type: 'text', text: 'Edit src/core.ts' }]);
  store.appendMessage(session.id, 'assistant', [{
    type: 'tool_call', toolCallId: 'ord_w1', name: 'write_file', input: { path: 'src/core.ts', content: 'v1' },
  }]);
  store.appendMessage(session.id, 'tool', [{
    type: 'tool_result', toolCallId: 'ord_w1', name: 'write_file', ok: true, content: 'ok w1',
  }]);
  store.appendMessage(session.id, 'assistant', [{
    type: 'tool_call', toolCallId: 'ord_r1', name: 'read_file', input: { path: 'src/core.ts' },
  }]);
  store.appendMessage(session.id, 'tool', [{
    type: 'tool_result', toolCallId: 'ord_r1', name: 'read_file', ok: true, content: `${'R'.repeat(1800)}`,
  }]);
  for (let i = 0; i < 26; i += 1) {
    store.appendMessage(session.id, i % 2 === 0 ? 'user' : 'assistant', [{ type: 'text', text: `follow-${i}` }]);
  }
  const host = makeHost(store, stateDir, traces);

  await withCgEnv({ CONTEXT_GRAPH_URL: baseUrl, CONTEXT_GRAPH_TOKEN: 'cg-token' }, async () => {
    const result = await autoCompactSession(host, runContext(stateDir, store.getSession(session.id)!), { force: true });
    assert.ok(result.replaced);
    assert.equal(requests.length, 0);
    assert.equal(traces.some((event) => event.kind === 'cg_compaction'), false);
    assert.equal(store.getSession(session.id)?.metadata?.[CONTEXT_GRAPH_SYNCED_AT_KEY], undefined);
    assert.match(store.getSession(session.id)?.summary ?? '', /Ordinary prose summary/);
  });
});

test('[AC:bot-context-graph#AC-3] pruneToolResultsToFit ingests every shortened original and still returns replaced', async (t) => {
  const { baseUrl, requests } = await startMockServer(t, () => undefined);
  const stateDir = createTempDir(t, 'cg-bot-fit-');
  const store = openStore(t);
  const traces: TraceRecord[] = [];
  const session = seedBot(store, 'prune-fit');
  store.appendMessage(session.id, 'user', [{ type: 'text', text: 'Read both files.' }]);
  const first = appendOversizedTool(store, session.id, 'read-a', 'ONE');
  const second = appendOversizedTool(store, session.id, 'read-b', 'TWO');
  const host = makeHost(store, stateDir, traces);

  await withCgEnv({ CONTEXT_GRAPH_URL: baseUrl, CONTEXT_GRAPH_TOKEN: 'cg-token' }, async () => {
    const result = await autoCompactSession(host, runContext(stateDir, store.getSession(session.id)!), {
      force: true,
      pruneOnly: true,
      fitHistoryTokens: 40,
    });
    assert.ok(result.replaced);
    assert.equal(requests.length, 1);
    const outputs = ingestOutputs(requests);
    assert.equal(outputs.includes(first), true);
    assert.equal(outputs.includes(second), true);
    assert.equal(toolOutput(store.foldMessages(session.id), 'read-a')?.includes('MID:ONE:'), false);
    assert.equal(toolOutput(store.foldMessages(session.id), 'read-b')?.includes('MID:TWO:'), false);
    const cgTrace = traces.find((event) => event.kind === 'cg_compaction');
    assert.equal(cgTrace?.payload?.phase, 'prune_ingest');
    assert.equal(cgTrace?.payload?.applied, true);
    assert.equal(cgTrace?.payload?.ingestedCount, 2);
    assert.equal(store.getSession(session.id)?.metadata?.[CONTEXT_GRAPH_GRAPH_ID_KEY], sessionContextGraphId(session.id));
  });
});

test('[AC:bot-context-graph#AC-4] buildMemoryAppendixAsync injects Active Artifact State for a synced bot and not into the system prompt', async (t) => {
  const promptText = '- src/app.ts is ready.';
  const { baseUrl, requests } = await startMockServer(t, () => undefined);
  const stateDir = createTempDir(t, 'cg-bot-recall-');
  const store = openStore(t);
  const builder = new PromptBuilder({
    store,
    repoRoot: stateDir,
    sharedMemory: () => 'SHARED_MEMORY_MARKER',
  });
  const query = 'Where is the implementation?';
  const promptContext = (session: SessionRecord) => ({
    agent: {
      id: session.agentId,
      name: session.agentId,
      role: 'assistant' as const,
      instructions: 'Be helpful.',
      capabilities: [] as string[],
    },
    session,
    repoRoot: stateDir,
  });

  await withCgEnv({ CONTEXT_GRAPH_URL: baseUrl, CONTEXT_GRAPH_TOKEN: 'cg-token' }, async () => {
    const cold = seedBot(store, 'cold');
    const coldAppendix = await builder.buildMemoryAppendixAsync(promptContext(store.getSession(cold.id)!), { query });
    assert.equal(coldAppendix.includes(CONTEXT_GRAPH_ARTIFACT_HEADING), false);
    assert.equal(coldAppendix.includes('SHARED_MEMORY_MARKER'), true);
    const ordinary = store.createSession({
      title: 'plain',
      mode: 'chat',
      agentId: 'general',
      metadata: {
        [CONTEXT_GRAPH_SYNCED_AT_KEY]: '2026-12-13T00:00:00.000Z',
        [CONTEXT_GRAPH_GRAPH_ID_KEY]: 'plain-graph',
      },
    });
    const ordinaryAppendix = await builder.buildMemoryAppendixAsync(promptContext(store.getSession(ordinary.id)!), { query });
    assert.equal(ordinaryAppendix.includes(CONTEXT_GRAPH_ARTIFACT_HEADING), false);
    assert.equal(requests.length, 0);

    const syncedSession = seedBot(store, 'synced');
    markSessionContextGraphSynced(store, syncedSession.id, 'bot-graph-recall');
    writeContextGraphSettings(store, { botTurnRecall: false });
    const blocked = await builder.buildMemoryAppendixAsync(promptContext(store.getSession(syncedSession.id)!), { query });
    assert.equal(blocked.includes(CONTEXT_GRAPH_ARTIFACT_HEADING), false);
    assert.equal(requests.length, 0);

    writeContextGraphSettings(store, { botTurnRecall: true });
    const synced = store.getSession(syncedSession.id)!;
    const appendix = await builder.buildMemoryAppendixAsync(promptContext(synced), { query });
    assert.equal(appendix.includes('SHARED_MEMORY_MARKER'), true);
    assert.equal(appendix.includes(`${CONTEXT_GRAPH_ARTIFACT_HEADING}\n${promptText}`), true);
    assert.ok(appendix.indexOf('SHARED_MEMORY_MARKER') < appendix.indexOf(CONTEXT_GRAPH_ARTIFACT_HEADING));
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.path, '/v1/graphs/bot-graph-recall/compile');
    assert.equal((requests[0]?.body as { focusQuery?: string }).focusQuery, query);
    const syncAppendix = builder.buildMemoryAppendix(promptContext(store.getSession(syncedSession.id)!), { query });
    assert.equal(syncAppendix.includes(CONTEXT_GRAPH_ARTIFACT_HEADING), false);

    const beforeSystem = requests.length;
    const parts = await builder.buildSystemPromptParts(promptContext(store.getSession(syncedSession.id)!), []);
    assert.equal(parts.text.includes(CONTEXT_GRAPH_ARTIFACT_HEADING), false);
    assert.equal(parts.stable.includes(CONTEXT_GRAPH_ARTIFACT_HEADING), false);
    assert.equal(parts.dynamic.includes(CONTEXT_GRAPH_ARTIFACT_HEADING), false);
    assert.equal(requests.length, beforeSystem);

    const summary = `${CONTEXT_GRAPH_ARTIFACT_HEADING}\n${promptText}`;
    store.updateSession(syncedSession.id, { summary });
    const deduped = await builder.buildMemoryAppendixAsync(promptContext(store.getSession(syncedSession.id)!), { query });
    assert.equal(deduped.includes(CONTEXT_GRAPH_ARTIFACT_HEADING), false);
    assert.equal(deduped.includes('SHARED_MEMORY_MARKER'), true);
    assert.equal(requests.length, 2);
  });
});
