import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { BotGoalService, RawAgentRuntime, ResourceOwnerStore } from '@ppeng/agent-core';
import { Router } from '../dist/routing.js';
import { buildRoutePolicy } from '../dist/access/policy.js';
import { botGoalsRoutes } from '../dist/routes/bot-goals.js';

function listen(server: ReturnType<typeof createServer>): Promise<string> {
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing port');
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

async function harness(t: import('node:test').TestContext) {
  let runtime: RawAgentRuntime | undefined;
  t.after(async () => { if (runtime?.store.db.isOpen) await runtime.destroy(); });
  const dir = createTempDir(t, 'bot-goal-retarget-http-');
  runtime = new RawAgentRuntime({
    repoRoot: dir, stateDir: join(dir, 'state'),
    modelAdapter: { name: 'http-retarget', async runTurn() { return { stopReason: 'end', assistantParts: [] }; }, async summarizeMessages() { return ''; } },
  });
  const router = new Router({
    policy: buildRoutePolicy({ runtime, owners: new ResourceOwnerStore(runtime.store.db) }),
    readBody: async request => { const chunks = []; for await (const chunk of request) chunks.push(chunk); return JSON.parse(Buffer.concat(chunks).toString()); },
  }).addAll(botGoalsRoutes(runtime));
  const server = createServer((request, response) => {
    void router.dispatch(request, response, new URL(request.url ?? '/', 'http://localhost')).then(found => {
      if (!found) { response.statusCode = 404; response.end(); }
    }).catch(error => { response.statusCode = 400; response.end(JSON.stringify({ error: String(error) })); });
  });
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const root = await listen(server);
  const bot = runtime.createBot({ name: 'HTTP retarget' });
  const sessionId = runtime.openBot(bot.id).sessionId;
  const service = new BotGoalService(runtime.store, Date.now, sessionId);
  const act = (goalId: string, body: Record<string, unknown>) => fetch(`${root}/api/bots/${bot.id}/goals/${goalId}/actions`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, ...body }),
  });
  return { runtime, service, bot, sessionId, act };
}

test('POST retarget conflicts, delivers a pure steer, and cancels a superseded child', async t => {
  const { runtime, service, bot, sessionId, act } = await harness(t);
  const parentBefore = runtime.store.getSession(sessionId)?.status;
  const goal = service.create({ botId: bot.id, sessionId, title: 'Investigate', objective: 'Investigate' });
  const conflict = await act(goal.id, { action: 'retarget', objective: 'Changed', expectedRevision: 9 });
  assert.equal(conflict.status, 409);
  const conflictBody = await conflict.json();
  assert.equal(conflictBody.result.reason, 'revision_conflict');
  assert.equal(service.get(bot.id, goal.id)?.objective, 'Investigate');
  assert.equal(service.get(bot.id, goal.id)?.revision, 1);

  const child = runtime.store.createSession({
    mode: 'subagent', agentId: 'general', title: 'Worker', parentSessionId: sessionId,
    metadata: { botId: bot.id, userId: 'owner', botGoalId: goal.id, botGoalScopeSessionId: sessionId },
  });
  const execution = service.claim(bot.id, goal.id, { strategy: 'subagent' })!;
  service.updateExecution(bot.id, execution.id, { sessionId: child.id, runRef: `session:${child.id}` });
  const steered = await act(goal.id, { action: 'retarget', steer: '先跑单测' });
  assert.equal(steered.status, 200);
  const steerBody = await steered.json();
  assert.equal(steerBody.result.applied, 'running-fence');
  assert.equal(steerBody.result.revision, 1);
  assert.equal(steerBody.result.childSessionId, child.id);
  assert.match(JSON.stringify(runtime.store.listUnclaimedInbox(child.id)), /先跑单测/);
  assert.equal(runtime.store.getSession(sessionId)?.status, parentBefore);

  runtime.store.updateSession(child.id, { status: 'running' });
  const structural = await act(goal.id, { action: 'retarget', desiredTaskMode: 'planner' });
  assert.equal(structural.status, 200);
  const structuralBody = await structural.json();
  assert.equal(structuralBody.result.applied, 'running-fence');
  assert.ok(structuralBody.result.cancelSessionIds.includes(child.id));
  assert.equal(structuralBody.result.cancelSessionIds.includes(sessionId), false);
  assert.equal(structuralBody.goal.desiredTaskMode, 'planner');
  assert.equal(runtime.store.getSession(child.id)?.status, 'failed');
  assert.equal(runtime.store.getSession(sessionId)?.status, parentBefore);
  assert.equal((await act(goal.id, { action: 'retarget', strategy: 'direct' })).status, 400);
  assert.equal((await act(goal.id, { action: 'retarget' })).status, 400);
});
