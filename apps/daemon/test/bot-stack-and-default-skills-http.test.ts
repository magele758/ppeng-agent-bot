import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { BotGoalService, RawAgentRuntime, ResourceOwnerStore, inspectToolExposure, readBotSkillSelection } from '@ppeng/agent-core';
import { Router } from '../dist/routing.js';
import { buildRoutePolicy } from '../dist/access/policy.js';
import { botGoalsRoutes } from '../dist/routes/bot-goals.js';
import { skillProposalRoutes } from '../dist/routes/skill-proposals.js';
// Runtime wiring seams are not part of the public package surface.
// @ts-ignore built output, no declarations needed
import { bindTurnKernelHost, bindMemoryAppendixPrompt } from '../../../packages/core/dist/runtime/l5-bindings.js';
// @ts-ignore built output, no declarations needed
import { botSkillId } from '../../../packages/core/dist/skills/bot-scope.js';
// @ts-ignore built output, no declarations needed
import { workingLogPath } from '../../../packages/core/dist/session/working-log.js';

process.env.RAW_AGENT_AGENTS_SKILLS = '0';

const BRO_BODY = 'BRO_SECRET_BODY follow the bro checklist.';
const adapter = {
  name: 'stack-skills-http-test',
  async runTurn() { return { stopReason: 'end', assistantParts: [] }; },
  async summarizeMessages() { return ''; }
};

function writeSkill(stateDir: string, folder: string, text: string) {
  const dir = join(stateDir, 'skills', folder);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), text);
}

async function openRuntime(t: test.TestContext) {
  let runtime: RawAgentRuntime | undefined;
  t.after(async () => { await runtime?.destroy().catch(() => {}); });
  const dir = createTempDir(t, 'bot-stack-skills-http-');
  const stateDir = join(dir, 'state');
  writeSkill(stateDir, 'bro', `---\nname: bro\nid: bro\ndescription: Browser research operator skill\ndisable-model-invocation: true\n---\n${BRO_BODY}\n`);
  writeSkill(stateDir, 'open-note', `---\nname: open-note\nid: open-note\ndescription: An ordinary note skill\n---\nOPEN_NOTE_BODY\n`);
  runtime = new RawAgentRuntime({ repoRoot: dir, stateDir, modelAdapter: adapter as never });
  await runtime.reloadWorkspaceSkills();
  return { dir, stateDir, runtime };
}

async function serve(t: test.TestContext, runtime: RawAgentRuntime, routes: ReturnType<typeof botGoalsRoutes>) {
  const router = new Router({
    policy: buildRoutePolicy({ runtime, owners: new ResourceOwnerStore(runtime.store.db) }),
    readBody: async request => { const chunks = []; for await (const chunk of request) chunks.push(chunk); return JSON.parse(Buffer.concat(chunks).toString()); }
  }).addAll(routes);
  const server: Server = createServer((request, response) => {
    void router.dispatch(request, response, new URL(request.url ?? '/', 'http://localhost')).then(found => {
      if (!found) { response.statusCode = 404; response.end(); }
    }).catch(error => {
      const code = (error as { statusCode?: number; code?: string })?.statusCode ?? ((error as { name?: string })?.name === 'ConflictError' ? 409 : 400);
      response.statusCode = code;
      response.end(JSON.stringify({ error: String(error) }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}

const post = (url: string, body: unknown) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const patch = (url: string, body: unknown) => fetch(url, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

function promptContext(runtime: RawAgentRuntime, sessionId: string, repoRoot: string) {
  const session = runtime.store.getSession(sessionId)!;
  const agent = runtime.store.getAgent(session.agentId)!;
  return { sessionId, session, agent, repoRoot, workspaceRoot: repoRoot };
}

test('goal stack HTTP reorders and replaces by stable alias without touching siblings [AC:bot-commander-task-stack#AC-2] [AC:bot-commander-task-stack#AC-4] [AC:bot-commander-task-stack#AC-5]', async t => {
  const { runtime } = await openRuntime(t);
  const cancelled: string[] = [];
  runtime.cancelSession = (id: string) => { cancelled.push(id); };
  const root = await serve(t, runtime, botGoalsRoutes(runtime));
  const bot = runtime.createBot({ name: 'Commander' });
  const sessionId = runtime.openBot(bot.id).sessionId;
  const service = new BotGoalService(runtime.store, Date.now, sessionId);
  const first = service.create({ botId: bot.id, sessionId, title: 'One', objective: 'First objective' });
  const second = service.create({ botId: bot.id, sessionId, title: 'Two', objective: 'Second objective' });
  const base = `${root}/api/bots/${bot.id}/goals`;
  const order = () => service.list(bot.id).map(goal => goal.id);
  assert.deepEqual(order(), [first.id, second.id]);

  const moved = await post(`${base}/${second.id}/actions`, { sessionId, action: 'reorder', ordered: ['g2', 'g1'] });
  assert.equal(moved.status, 200);
  const movedBody = await moved.json();
  assert.deepEqual(movedBody.goals.map((goal: { id: string }) => goal.id), [second.id, first.id]);
  assert.deepEqual(order(), [second.id, first.id]);
  assert.deepEqual(service.list(bot.id).map(goal => goal.seq), [2, 1]);
  assert.equal(service.list(bot.id).length, 2);

  for (const bad of [['g99'], [], 'g1', [7]]) {
    const response = await post(`${base}/${first.id}/actions`, { sessionId, action: 'reorder', ordered: bad });
    assert.equal(response.status, 400, JSON.stringify(bad));
    assert.deepEqual(order(), [second.id, first.id]);
  }

  const worker = runtime.store.createSession({ mode: 'subagent', agentId: 'general', title: 'Worker', parentSessionId: sessionId, metadata: { botId: bot.id, botGoalId: second.id, botGoalScopeSessionId: sessionId } });
  const execution = service.claim(bot.id, second.id, { strategy: 'direct' })!;
  service.updateExecution(bot.id, execution.id, { sessionId: worker.id });
  const sibling = service.get(bot.id, first.id)!;
  const replaced = await post(`${base}/g2/actions`, { sessionId, action: 'replace', text: 'Updated second objective' });
  assert.equal(replaced.status, 200);
  const replacedBody = await replaced.json();
  assert.equal(replacedBody.goal.id, second.id);
  assert.equal(replacedBody.goal.revision, second.revision + 1);
  assert.equal(replacedBody.goal.objective, 'Updated second objective');
  assert.deepEqual(cancelled, [worker.id]);
  assert.equal(service.get(bot.id, first.id)?.revision, sibling.revision);
  assert.equal(service.get(bot.id, first.id)?.objective, 'First objective');

  assert.equal((await post(`${base}/g2/actions`, { sessionId, action: 'replace', text: '  ' })).status, 400);
  assert.equal((await post(`${base}/${first.id}/actions`, { sessionId, action: 'cancel' })).status, 200);
  assert.equal(service.get(bot.id, second.id)?.status, 'queued');
  const missing = await post(`${base}/g99/actions`, { sessionId, action: 'cancel' });
  assert.equal(missing.status, 400);
  assert.equal(service.get(bot.id, second.id)?.status, 'queued');
});

test('goal_stack is exposed only to the canonical Bot chat and its stack rides beside the user turn [AC:bot-commander-task-stack#AC-1] [AC:bot-commander-task-stack#AC-6]', async t => {
  const { runtime, dir, stateDir } = await openRuntime(t);
  const bot = runtime.createBot({ name: 'Commander' });
  const sessionId = runtime.openBot(bot.id).sessionId;
  assert.ok(runtime.tools.some(tool => tool.name === 'goal_stack'));
  const state = (session: ReturnType<typeof runtime.store.getSession>) => {
    const agent = runtime.store.getAgent(session!.agentId)!;
    return inspectToolExposure({ env: process.env, tools: runtime.tools, agent, session: session!, settingsStore: runtime.store })
      .items.find(item => item.name === 'goal_stack')?.state;
  };
  assert.equal(state(runtime.store.getSession(sessionId)), 'provided');
  const worker = runtime.store.createSession({ mode: 'subagent', agentId: 'general', title: 'Worker', parentSessionId: sessionId, metadata: { botId: bot.id, botGoalWorker: true } });
  assert.notEqual(state(worker), 'provided');
  const plain = runtime.store.createSession({ mode: 'chat', agentId: 'general', title: 'Plain chat' });
  assert.notEqual(state(plain), 'provided');

  const host = bindTurnKernelHost((runtime as never as { l5(): never }).l5());
  const ask = (id: string) => host.promptBuilder.buildMemoryAppendix(promptContext(runtime, id, dir), { query: 'status', stateDir });
  assert.equal((await ask(sessionId)).includes('[bot-goal-stack]'), false);

  const service = new BotGoalService(runtime.store, Date.now, sessionId);
  const first = service.create({ botId: bot.id, sessionId, title: 'One', objective: 'First objective' });
  service.create({ botId: bot.id, sessionId, title: 'Two', objective: 'Second objective' });
  const log = workingLogPath(stateDir, sessionId);
  mkdirSync(dirname(log), { recursive: true });
  writeFileSync(log, '- WORKING_LOG_ANCHOR kept across the stack appendix\n');
  const appendix = await ask(sessionId);
  assert.match(appendix, /\[bot-goal-stack\]/);
  assert.match(appendix, /"alias":"g1"/);
  assert.match(appendix, /"alias":"g2"/);
  assert.match(appendix, /WORKING_LOG_ANCHOR/);
  service.control(bot.id, first.id, 'cancel');
  assert.doesNotMatch(await ask(sessionId), /First objective|"alias":"g1"/);
  assert.equal((await ask(worker.id)).includes('[bot-goal-stack]'), false);
});

test('Bot skills PATCH saves default-loaded skills, preloads them per Bot, and rejects bad pins [AC:bot-default-skills#AC-2] [AC:bot-default-skills#AC-3] [AC:bot-default-skills#AC-4] [AC:bot-default-skills#AC-5] [AC:bot-default-skills#AC-6]', async t => {
  const { runtime, dir, stateDir } = await openRuntime(t);
  const root = await serve(t, runtime, skillProposalRoutes(runtime));
  const botA = runtime.createBot({ name: 'Bot A' });
  const botB = runtime.createBot({ name: 'Bot B' });
  const url = (id: string) => `${root}/api/bots/${id}/skills`;
  const read = async (id: string) => (await fetch(url(id))).json() as Promise<{ skills: Array<{ id: string; disableModelInvocation?: boolean }>; policy: { mode: string; ids: string[]; preloadIds?: string[] }; revision: string }>;

  const initial = await read(botA.id);
  assert.equal(initial.skills.find(skill => skill.id === 'bro')?.disableModelInvocation, true);
  assert.deepEqual(initial.policy.preloadIds ?? [], []);

  const saved = await patch(url(botA.id), { revision: initial.revision, policy: { mode: 'all', ids: [], preloadIds: ['bro'] } });
  assert.equal(saved.status, 200);
  assert.deepEqual((await saved.json()).policy.preloadIds, ['bro']);
  assert.deepEqual(readBotSkillSelection(runtime.store, botA.id).preloadIds, ['bro']);
  assert.equal(readBotSkillSelection(runtime.store, botB.id).preloadIds, undefined);

  const events: Array<{ sessionId: string; kind: string; payload?: Record<string, unknown> }> = [];
  const traced = bindMemoryAppendixPrompt({ store: runtime.store, promptBuilder: runtime.promptBuilder, stateDir, emitTrace: (sessionId: string, event: { kind: string; payload?: Record<string, unknown> }) => events.push({ sessionId, ...event }) });
  const wired = bindTurnKernelHost((runtime as never as { l5(): never }).l5()).promptBuilder;
  const ask = (builder: typeof wired, id: string) => builder.buildMemoryAppendix(promptContext(runtime, id, dir), { query: 'go', stateDir });
  const reopened = await ask(wired, botA.canonicalSessionId);
  assert.match(reopened, /\[bot-default-skills\]/);
  assert.match(reopened, new RegExp(BRO_BODY));
  assert.equal(events.length, 0);
  await ask(traced, botA.canonicalSessionId);
  assert.ok(events.some(event => event.kind === 'skill_load' && event.payload?.reason === 'bot_preload' && event.payload?.name === 'bro'));

  events.length = 0;
  const other = await ask(traced, botB.canonicalSessionId);
  assert.equal(other.includes('[bot-default-skills]'), false);
  assert.equal(other.includes(BRO_BODY), false);
  assert.equal(events.length, 0);

  const current = await read(botA.id);
  const before = readBotSkillSelection(runtime.store, botA.id);
  const reject = async (policy: unknown, revision = current.revision) => {
    const response = await patch(url(botA.id), { revision, policy });
    assert.equal(response.status >= 400, true, JSON.stringify(policy));
    assert.deepEqual(readBotSkillSelection(runtime.store, botA.id), before);
  };
  await reject({ mode: 'all', ids: [], preloadIds: ['missing-skill'] });
  await reject({ mode: 'all', ids: [], preloadIds: 'bro' });
  await reject({ mode: 'all', ids: [], preloadIds: [7] });
  await reject({ mode: 'all', ids: [], preloadIds: Array.from({ length: 9 }, (_, i) => `s${i}`) });
  await reject({ mode: 'all', ids: [], preloadIds: [] }, 'stale-revision');

  const pinned = await patch(url(botA.id), { revision: current.revision, policy: { mode: 'selected', ids: [], preloadIds: ['bro'] } });
  assert.equal(pinned.status, 200);
  assert.deepEqual(readBotSkillSelection(runtime.store, botA.id).ids, ['bro']);
  const afterPin = await read(botA.id);
  const dropped = await patch(url(botA.id), { revision: afterPin.revision, policy: { mode: 'selected', ids: ['open-note'] } });
  assert.equal(dropped.status, 200);
  assert.deepEqual(readBotSkillSelection(runtime.store, botA.id), { mode: 'selected', ids: ['open-note'] });
  assert.equal((await ask(wired, botA.canonicalSessionId)).includes(BRO_BODY), false);

  // Catalog reports preloaded: true for saved pins in production RawAgentRuntime (Defect 8),
  // concurrent PATCH with identical revision allows only one winner (Defect 4),
  // and invisible revoked pins are stripped from GET policy so subsequent saves succeed (Defect 5).
  const beforeRace = await read(botA.id);
  const [raceA, raceB] = await Promise.all([
    patch(url(botA.id), { revision: beforeRace.revision, policy: { mode: 'all', ids: [], preloadIds: ['bro'] } }),
    patch(url(botA.id), { revision: beforeRace.revision, policy: { mode: 'all', ids: [], preloadIds: ['open-note'] } })
  ]);
  assert.deepEqual([raceA.status, raceB.status].sort((a, b) => a - b), [200, 409]);

  const afterRace = (await fetch(url(botA.id))).json() as Promise<{ skills: Array<{ id: string; preloaded?: boolean }>; policy: { preloadIds?: string[] }; revision: string; ignoredPreloadIds?: string[] }>;
  const raceView = await afterRace;
  const winnerId = raceView.policy.preloadIds?.[0];
  assert.ok(winnerId === 'bro' || winnerId === 'open-note');
  assert.equal(raceView.skills.find(s => s.id === winnerId)?.preloaded, true);

  // Inject a dead/revoked pin directly in storage and verify GET filters it out so saving another pin succeeds.
  runtime.store.setDaemonControl(`bot_skill_selection:${botA.id}`, { mode: 'all', ids: [], preloadIds: ['bro', 'revoked-ghost-skill'] });
  const afterRevoke = await (await fetch(url(botA.id))).json() as { policy: { mode: string; ids: string[]; preloadIds?: string[] }; ignoredPreloadIds?: string[]; revision: string };
  assert.deepEqual(afterRevoke.policy.preloadIds, ['bro']);
  assert.deepEqual(afterRevoke.ignoredPreloadIds, ['revoked-ghost-skill']);
  const saveAfterRevoke = await patch(url(botA.id), { revision: afterRevoke.revision, policy: { mode: 'all', ids: [], preloadIds: [...(afterRevoke.policy.preloadIds ?? []), 'open-note'] } });
  assert.equal(saveAfterRevoke.status, 200);
  assert.deepEqual(readBotSkillSelection(runtime.store, botA.id).preloadIds, ['bro', 'open-note']);

  // Two concurrent identical no-op PATCHes using the same revision still yield strictly [200, 409].
  const beforeNoopRace = await read(botA.id);
  const [noopA, noopB] = await Promise.all([
    patch(url(botA.id), { revision: beforeNoopRace.revision, policy: beforeNoopRace.policy }),
    patch(url(botA.id), { revision: beforeNoopRace.revision, policy: beforeNoopRace.policy })
  ]);
  assert.deepEqual([noopA.status, noopB.status].sort((a, b) => a - b), [200, 409]);

  // Revoked pin in selected mode is stripped from both policy.ids and policy.preloadIds so saving another pin succeeds.
  runtime.store.setDaemonControl(`bot_skill_selection:${botA.id}`, {
    mode: 'selected',
    ids: ['bro', 'revoked-ghost-skill'],
    preloadIds: ['revoked-ghost-skill']
  });
  const selectedRevoke = await (await fetch(url(botA.id))).json() as { policy: { mode: string; ids: string[]; preloadIds?: string[] }; ignoredPreloadIds?: string[]; revision: string };
  assert.deepEqual(selectedRevoke.policy, { mode: 'selected', ids: ['bro'] });
  assert.deepEqual(selectedRevoke.ignoredPreloadIds, ['revoked-ghost-skill']);
  const saveSelectedAfterRevoke = await patch(url(botA.id), {
    revision: selectedRevoke.revision,
    policy: { ...selectedRevoke.policy, preloadIds: ['open-note'] }
  });
  assert.equal(saveSelectedAfterRevoke.status, 200);
  assert.deepEqual(readBotSkillSelection(runtime.store, botA.id), {
    mode: 'selected',
    ids: ['bro', 'open-note'],
    preloadIds: ['open-note']
  });

  // Overlapping GET and PATCH during legacy allowlist migration never pairs a stale policy with a new revision,
  // and saved pins excluded by legacy allowlist still report preloaded=true alongside ignoredPreloadIds.
  const sessA = runtime.store.getSession(botA.canonicalSessionId)!;
  runtime.store.setDaemonControl(`bot_skill_selection:${botA.id}`, { mode: 'all', ids: [], preloadIds: ['open-note'] });
  runtime.store.updateSession(sessA.id, { metadata: { ...sessA.metadata, allowedSkills: ['bro'] } });
  const beforeOverlap = await (await fetch(url(botA.id))).json() as { skills: Array<{ id: string; enabled: boolean; preloaded?: boolean }>; policy: { mode: string; ids: string[]; preloadIds?: string[] }; ignoredPreloadIds?: string[]; revision: string };
  assert.deepEqual(beforeOverlap.policy.ids, ['bro']);
  assert.equal(beforeOverlap.skills.find(s => s.id === 'open-note')?.preloaded, true);
  assert.equal(beforeOverlap.skills.find(s => s.id === 'open-note')?.enabled, false);
  assert.deepEqual(beforeOverlap.ignoredPreloadIds, ['open-note']);
  const [overlapGet, overlapPatch] = await Promise.all([
    fetch(url(botA.id)),
    patch(url(botA.id), { revision: beforeOverlap.revision, policy: { mode: 'all', ids: [], preloadIds: ['open-note'] } })
  ]);
  assert.equal(overlapGet.status, 200);
  assert.equal(overlapPatch.status, 200);
  const overlapPayload = await overlapGet.json() as { skills: Array<{ id: string; enabled: boolean; preloaded?: boolean }>; policy: { mode: string; ids: string[]; preloadIds?: string[] }; revision: string };
  if (overlapPayload.policy.mode === 'selected') {
    const retryStale = await patch(url(botA.id), { revision: overlapPayload.revision, policy: overlapPayload.policy });
    assert.equal(retryStale.status, 409);
  } else {
    assert.deepEqual(overlapPayload.policy, { mode: 'all', ids: [], preloadIds: ['open-note'] });
    assert.equal(overlapPayload.skills.find(s => s.id === 'open-note')?.enabled, true);
    assert.equal(overlapPayload.skills.find(s => s.id === 'open-note')?.preloaded, true);
  }

  // Even when multiple sequential policy mutations occur mid-GET (before awaits resolve),
  // GET returns skills[].enabled, policy, and revision from the exact same synchronous state.
  const origCatalog = runtime.skillManagement.catalog.bind(runtime.skillManagement);
  let mutatedDuringGet = false;
  runtime.skillManagement.catalog = async (sid: string) => {
    const rows = await origCatalog(sid);
    if (!mutatedDuringGet) {
      mutatedDuringGet = true;
      runtime.store.setDaemonControl(`bot_skill_selection:${botA.id}`, { mode: 'selected', ids: ['bro'], preloadIds: ['bro'] });
      runtime.store.setDaemonControl(`bot_skill_selection:${botA.id}`, { mode: 'all', ids: [], preloadIds: ['bro'] });
      runtime.store.setDaemonControl(`bot_skill_selection:${botA.id}`, { mode: 'selected', ids: ['open-note'], preloadIds: ['open-note'] });
    }
    return rows;
  };
  try {
    const consistent = await (await fetch(url(botA.id))).json() as { skills: Array<{ id: string; enabled: boolean; preloaded?: boolean }>; policy: { mode: string; ids: string[]; preloadIds?: string[] } };
    assert.deepEqual(consistent.policy, { mode: 'selected', ids: ['open-note'], preloadIds: ['open-note'] });
    assert.equal(consistent.skills.find(s => s.id === 'open-note')?.enabled, true);
    assert.equal(consistent.skills.find(s => s.id === 'open-note')?.preloaded, true);
    assert.equal(consistent.skills.find(s => s.id === 'bro')?.enabled, false);
    assert.equal(consistent.skills.find(s => s.id === 'bro')?.preloaded, false);
  } finally {
    runtime.skillManagement.catalog = origCatalog;
  }

  // If the Bot's old canonical chat was deleted before GET started and recreated while catalog()
  // is awaiting, GET retries against the new canonical session so Bot-owned private skills and pins
  // match a fresh GET identically.
  writeSkill(stateDir, 'private-owned', `---\nname: private-owned\ndescription: Private owned skill\nowner-bot: ${botA.id}\n---\nPRIVATE_BODY\n`);
  await runtime.reloadWorkspaceSkills();
  const privateId = botSkillId(botA.id, 'private-owned');
  runtime.store.setDaemonControl(`bot_skill_selection:${botA.id}`, { mode: 'selected', ids: [privateId], preloadIds: [privateId] });
  const deadSid = runtime.store.getBot(botA.id)!.canonicalSessionId;
  runtime.store.deleteSession(deadSid);
  const recreatedSession = runtime.store.createSession({
    mode: 'chat',
    agentId: botA.agentId,
    title: 'Recreated canonical',
    metadata: { botId: botA.id, canonicalBotChat: true }
  });
  let swappedCanonical = false;
  runtime.skillManagement.catalog = async (sid: string) => {
    const rows = await origCatalog(sid);
    if (!swappedCanonical) {
      swappedCanonical = true;
      runtime.store.db.prepare('UPDATE bots SET canonical_session_id = ? WHERE id = ?').run(recreatedSession.id, botA.id);
    }
    return rows;
  };
  try {
    const afterRecreate = await (await fetch(url(botA.id))).json() as { skills: Array<{ id: string; enabled: boolean; preloaded?: boolean }>; policy: { mode: string; ids: string[]; preloadIds?: string[] }; ignoredPreloadIds?: string[]; revision: string };
    const freshAfterRecreate = await (await fetch(url(botA.id))).json() as { skills: Array<{ id: string; enabled: boolean; preloaded?: boolean }>; policy: { mode: string; ids: string[]; preloadIds?: string[] }; ignoredPreloadIds?: string[]; revision: string };
    assert.deepEqual(afterRecreate.policy, { mode: 'selected', ids: [privateId], preloadIds: [privateId] });
    assert.deepEqual(afterRecreate.policy, freshAfterRecreate.policy);
    assert.equal(afterRecreate.revision, freshAfterRecreate.revision);
    assert.equal(afterRecreate.ignoredPreloadIds, undefined);
    assert.equal(afterRecreate.skills.find(s => s.id === privateId)?.enabled, true);
    assert.equal(afterRecreate.skills.find(s => s.id === privateId)?.preloaded, true);
  } finally {
    runtime.skillManagement.catalog = origCatalog;
  }

  // PATCH must still return 200 after committing even if a shared recipient's canonical chat churns
  // across 5+ consecutive post-save catalog attempts.
  writeSkill(stateDir, 'shared-churn', `---\nname: shared-churn\ndescription: Shared skill\nowner-bot: ${botA.id}\nshared-bots:\n  - ${botB.id}\n---\nSHARED_CHURN\n`);
  await runtime.reloadWorkspaceSkills();
  const beforeChurn = await read(botA.id);
  const origSkillsForSession = runtime.promptBuilder.skillsForSession.bind(runtime.promptBuilder);
  let postSaveChurns = 0;
  let churnActive = false;
  runtime.promptBuilder.skillsForSession = async (sid: string) => {
    const out = await origSkillsForSession(sid);
    if (churnActive && postSaveChurns < 6) {
      postSaveChurns++;
      const nextB = runtime.store.createSession({
        mode: 'chat',
        agentId: botB.agentId,
        title: `Bot B churn ${postSaveChurns}`,
        metadata: { botId: botB.id, canonicalBotChat: true }
      });
      runtime.store.db.prepare('UPDATE bots SET canonical_session_id = ? WHERE id = ?').run(nextB.id, botB.id);
    }
    return out;
  };
  const origTx = runtime.store.transaction?.bind(runtime.store);
  if (origTx) {
    runtime.store.transaction = (<T>(fn: () => T) => {
      const res = origTx(fn);
      churnActive = true;
      return res;
    }) as typeof runtime.store.transaction;
  }
  try {
    const churnPatch = await patch(url(botA.id), {
      revision: beforeChurn.revision,
      policy: { mode: 'all', ids: [], preloadIds: ['bro'] }
    });
    assert.equal(churnPatch.status, 200);
    assert.deepEqual(readBotSkillSelection(runtime.store, botA.id).preloadIds, ['bro']);
  } finally {
    runtime.promptBuilder.skillsForSession = origSkillsForSession;
    if (origTx) runtime.store.transaction = origTx;
  }
});
