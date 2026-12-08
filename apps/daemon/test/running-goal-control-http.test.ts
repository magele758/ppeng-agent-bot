import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { join } from 'node:path';
import {
  BotGoalService, httpStatusFromError, RawAgentRuntime, ResourceOwnerStore, type RequestAuth
} from '@ppeng/agent-core';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { Router } from '../dist/routing.js';
import { buildRoutePolicy } from '../dist/access/policy.js';
import { sessionsRoutes } from '../dist/routes/sessions.js';

const adapter = {
  name: 'running-goal-control-http-test',
  async runTurn() { return { stopReason: 'end' as const, assistantParts: [] }; },
  async summarizeMessages() { return ''; }
};

/** `x-test-user` signs in a Lab user; `x-test-anon: 1` is an isolated request without a user. No header is the operator. */
function authFor(request: IncomingMessage): RequestAuth | undefined {
  const user = request.headers['x-test-user'];
  if (user) return { isolate: true, labProxy: true, user: { id: String(user), tenantId: 't', email: `${user}@example.test` } };
  return request.headers['x-test-anon'] ? { isolate: true, labProxy: true } : undefined;
}

async function boot(t: TestContext) {
  let runtime: RawAgentRuntime | undefined;
  let server: Server | undefined;
  t.after(async () => {
    server?.closeAllConnections();
    await new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve());
    await runtime?.destroy().catch(() => {});
  });
  const dir = createTempDir(t, 'rgc-http-');
  runtime = new RawAgentRuntime({ repoRoot: dir, stateDir: join(dir, 'state'), modelAdapter: adapter as never });
  // Admission is the unit under test. Keep follow-up scheduling from racing the assertions.
  const quiet = runtime as unknown as Record<string, unknown>;
  quiet.scheduleHumanContinuations = () => {};
  quiet.scheduleRunningGoalTick = () => {};
  quiet.emitTrace = () => {};
  const router = new Router({
    policy: buildRoutePolicy({ runtime, owners: new ResourceOwnerStore(runtime.store.db) }),
    readBody: async request => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString();
      return text ? JSON.parse(text) : {};
    }
  }).addAll(sessionsRoutes(runtime));
  server = createServer((request, response) => {
    void router.dispatch(request, response, new URL(request.url ?? '/', 'http://localhost'), authFor(request)).then(found => {
      if (!found) { response.statusCode = 404; response.end(); }
    }).catch((error: unknown) => {
      response.statusCode = httpStatusFromError(error);
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    });
  });
  const live = server;
  await new Promise<void>(resolve => live.listen(0, '127.0.0.1', resolve));
  const address = live.address();
  assert.ok(address && typeof address === 'object');
  const root = `http://127.0.0.1:${address.port}`;

  const bot = runtime.createBot({ name: 'Running control' });
  const sessionId = bot.canonicalSessionId;
  const service = new BotGoalService(runtime.store, Date.now, sessionId);
  const create = (objective: string) =>
    service.create({ botId: bot.id, sessionId, title: objective, objective, sourceMessageId: `fixture:${objective}` });
  const steer = async (body: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${root}/api/sessions/${sessionId}/steer`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body)
    });
    return { status: response.status, data: await response.json() as Record<string, any> };
  };
  return { runtime, bot, sessionId, service, create, steer, transcript: () => runtime.store.foldMessages(sessionId) };
}

test('explicit [goal:id] steer over HTTP amends only that goal and returns the goal_control receipt [AC:bot-running-goal-control#AC-1]', async t => {
  const f = await boot(t);
  const a = f.create('Alpha objective');
  const b = f.create('Beta objective');
  const before = f.service.get(f.bot.id, a.id)!;

  const res = await f.steer({ text: `[goal:${b.id}] 追加要求：保留附件` });
  assert.equal(res.status, 200);
  assert.equal(res.data.ok, true);
  assert.equal(res.data.status, 'steered');
  assert.equal(res.data.route, 'goal_control');
  assert.equal(res.data.goalControl.usedExplicitTarget, true);
  assert.equal(res.data.goalControl.duplicate, false);
  assert.equal(res.data.goalControl.intents.length, 1);
  assert.equal(res.data.goalControl.intents[0].outcome, 'applied');
  assert.equal(res.data.goalControl.intents[0].goalId, b.id);
  assert.equal(res.data.session.id, f.sessionId);
  assert.equal('item' in res.data, false);

  assert.equal(f.service.get(f.bot.id, b.id)?.revision, b.revision + 1);
  assert.match(f.service.get(f.bot.id, b.id)!.constraints.join(), /保留附件/);
  assert.equal(f.service.get(f.bot.id, a.id)?.revision, before.revision);
  assert.deepEqual(f.service.get(f.bot.id, a.id)?.constraints, before.constraints);
});

test('plain steer over HTTP keeps the legacy response shape [AC:bot-running-goal-control#AC-2]', async t => {
  const f = await boot(t);
  f.create('Alpha objective');
  f.runtime.store.updateSession(f.sessionId, { status: 'running' });

  const res = await f.steer({ text: '回复再简短点' });
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.data).sort(), ['item', 'ok', 'session', 'status']);
  assert.equal(res.data.ok, true);
  assert.equal(res.data.status, 'steered');
  assert.equal(res.data.item.text, '回复再简短点');
  assert.equal('route' in res.data, false);
  assert.equal('goalControl' in res.data, false);
});

test('replayed clientRequestId returns the saved receipt without repeating goal changes [AC:bot-running-goal-control#AC-5]', async t => {
  const f = await boot(t);
  const a = f.create('Alpha objective');
  const body = { text: `[goal:${a.id}] 追加要求：先备份`, clientRequestId: ' req-1 ' };

  const first = await f.steer(body);
  assert.equal(first.data.route, 'goal_control');
  assert.equal(first.data.goalControl.duplicate, false);
  assert.equal(first.data.goalControl.requestId, 'req-1');
  const revision = f.service.get(f.bot.id, a.id)!.revision;
  const messages = f.transcript().length;

  const replay = await f.steer(body);
  assert.equal(replay.status, 200);
  assert.equal(replay.data.route, 'goal_control');
  assert.equal(replay.data.goalControl.duplicate, true);
  assert.equal(replay.data.goalControl.receiptId, first.data.goalControl.receiptId);
  assert.equal(f.service.get(f.bot.id, a.id)?.revision, revision);
  assert.equal(f.transcript().length, messages);

  const anonymous = await f.steer({ text: `[goal:${a.id}] 追加要求：再检查一遍` });
  assert.equal(anonymous.status, 200);
  assert.equal(anonymous.data.goalControl.duplicate, false);
  assert.equal(anonymous.data.goalControl.requestId, undefined);
  assert.equal(f.service.get(f.bot.id, a.id)?.revision, revision + 1);

  // Oversized ids are ignored, not rejected, so they cannot dedupe.
  const tooLong = 'x'.repeat(65);
  const oversized = await f.steer({ text: `[goal:${a.id}] 追加要求：第三条`, clientRequestId: tooLong });
  assert.equal(oversized.status, 200);
  assert.equal(oversized.data.goalControl.requestId, undefined);
});

test('steer keeps session access control and does not mutate goals for callers who fail it [AC:bot-running-goal-control#AC-6]', async t => {
  const f = await boot(t);
  const a = f.create('Alpha objective');
  const session = f.runtime.store.getSession(f.sessionId)!;
  f.runtime.store.updateSession(f.sessionId, { metadata: { ...session.metadata, userId: 'alice' } });
  const body = { text: `[goal:${a.id}] 追加要求：不该生效`, clientRequestId: 'denied-1' };
  const revision = f.service.get(f.bot.id, a.id)!.revision;
  const messages = f.transcript().length;

  const anonymous = await f.steer(body, { 'x-test-anon': '1' });
  assert.equal(anonymous.status, 401);
  const stranger = await f.steer(body, { 'x-test-user': 'mallory' });
  assert.ok([403, 404].includes(stranger.status), `stranger status ${stranger.status}`);
  assert.equal(f.service.get(f.bot.id, a.id)?.revision, revision);
  assert.equal(f.transcript().length, messages);

  const owner = await f.steer(body, { 'x-test-user': 'alice' });
  assert.equal(owner.status, 200);
  assert.equal(owner.data.route, 'goal_control');
  assert.equal(owner.data.goalControl.duplicate, false);
  assert.equal(f.service.get(f.bot.id, a.id)?.revision, revision + 1);
});
