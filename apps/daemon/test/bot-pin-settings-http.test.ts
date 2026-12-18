import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { BotGoalService, RawAgentRuntime, ResourceOwnerStore } from '@ppeng/agent-core';
import { Router } from '../dist/routing.js';
import { buildRoutePolicy } from '../dist/access/policy.js';
import { botPinSettingsRoutes } from '../dist/routes/bot-pin-settings.js';
import { createTempDir, startLoopbackServer } from '../../../scripts/test/support/index.mjs';

test('pin HTTP persistence and migration [AC:bot-pin-sync#AC-1] [AC:bot-pin-sync#AC-2]', async (t) => {
  const dir = createTempDir(t, 'bot-goals-http-');
  const runtime = new RawAgentRuntime({ repoRoot: dir, stateDir: join(dir, 'state'), modelAdapter: {
    name: 'http-goals-test', async runTurn() { return { stopReason: 'end', assistantParts: [] }; }, async summarizeMessages() { return ''; }
  } });
  t.after(async () => { await runtime.destroy(); });
  const router = new Router({
    policy: buildRoutePolicy({ runtime, owners: new ResourceOwnerStore(runtime.store.db) }),
    readBody: async request => { const chunks = []; for await (const chunk of request) chunks.push(chunk); return JSON.parse(Buffer.concat(chunks).toString()); }
  }).addAll(botPinSettingsRoutes(runtime));
  const { baseUrl: root } = await startLoopbackServer(t, (request, response) => {
    void router.dispatch(request, response, new URL(request.url ?? '/', 'http://localhost')).then(found => {
      if (!found) { response.statusCode = 404; response.end(); }
    }).catch(error => { response.statusCode = 400; response.end(JSON.stringify({ error: String(error) })); });
  });
  const base = `${root}/api/bot-pin-settings`;
  const read = async () => (await (await fetch(base)).json()).state;
  const write = async (state, initialize = false) => fetch(base, {method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({state,initialize})});
  assert.equal(await read(), null);
  const state = {customized:true, ids:['rsi'], roomIds:[]};
  assert.equal((await write(state,true)).status,200);
  assert.deepEqual(await read(),state);
  const empty = {...state,ids:[]};
  assert.equal((await write(empty)).status,200);
  await write(state,true);
  assert.deepEqual(await read(),empty);
  assert.equal((await write({ids:[]})).status,400);
  assert.deepEqual(await read(),empty);
});
