import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.RAW_AGENT_AGENTS_SKILLS = '0';

const BRO_BODY = 'BRO_SECRET_BODY follow the bro checklist.';
const SHARE_BODY = 'SECRET_SHARE_BODY do not leak this.';

function writeSkill(stateDir, folder, text) {
  const dir = join(stateDir, 'skills', folder);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), text);
}

function writeBro(stateDir) {
  writeSkill(stateDir, 'bro', `---
name: bro
id: bro
description: Browser research operator skill
disable-model-invocation: true
---
${BRO_BODY}
`);
  writeSkill(stateDir, 'open-note', `---
name: open-note
id: open-note
description: An ordinary note skill
disable-model-invocation: false
---
OPEN_NOTE_BODY
`);
}

function userMessage(sessionId, text) {
  return [{
    id: 'u1',
    sessionId,
    role: 'user',
    parts: [{ type: 'text', text }],
    createdAt: new Date().toISOString()
  }];
}

function context(session, repoRoot) {
  return {
    session,
    agent: {
      id: session.agentId,
      name: 'Tester',
      role: 'assistant',
      instructions: 'Help',
      capabilities: []
    },
    repoRoot
  };
}

function recorder() {
  const events = [];
  return {
    events,
    emitTrace(sessionId, event) {
      events.push({ sessionId, ...event });
    }
  };
}

async function openRuntime(t) {
  const { RawAgentRuntime } = await import('../dist/runtime.js');
  const dir = mkdtempSync(join(tmpdir(), 'bot-default-skills-'));
  const stateDir = join(dir, 'state');
  mkdirSync(stateDir, { recursive: true });
  writeBro(stateDir);
  let runtime = new RawAgentRuntime({
    repoRoot: dir,
    stateDir,
    modelAdapter: {
      name: 'test',
      runTurn: async () => ({ assistantParts: [], stopReason: 'end' }),
      summarizeMessages: async () => ''
    }
  });
  t.after(async () => {
    if (runtime) await runtime.destroy().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await runtime.reloadWorkspaceSkills();
  const a = runtime.createBot({ name: 'Bot A' });
  const b = runtime.createBot({ name: 'Bot B' });
  return {
    dir,
    stateDir,
    a,
    b,
    get runtime() { return runtime; },
    drop() { runtime = null; }
  };
}

test('disable-model-invocation skills stay out of autonomous routing and load [AC:bot-default-skills#AC-1]', async (t) => {
  const fx = await openRuntime(t);
  const { loadStateDirSkills } = await import('../dist/skills/builtin-skills.js');
  const { resolveSkillLoad, resolveSkillSearch } = await import('../dist/runtime/skill-load.js');
  const parsed = await loadStateDirSkills(fx.stateDir);
  const bro = parsed.find((skill) => skill.id === 'bro');
  const open = parsed.find((skill) => skill.id === 'open-note');
  assert.equal(bro.disableModelInvocation, true);
  assert.match(bro.content, /BRO_SECRET_BODY/);
  assert.equal(open.disableModelInvocation, undefined);

  const session = fx.runtime.store.getSession(fx.a.canonicalSessionId);
  const visible = await fx.runtime.promptBuilder.skillsForSession(session.id);
  assert.ok(visible.some((skill) => skill.id === 'bro'));
  assert.ok(visible.some((skill) => skill.id === 'open-note'));

  const dynamic = await fx.runtime.promptBuilder.buildDynamicContext(
    context(session, fx.dir),
    userMessage(session.id, 'use bro browser research operator')
  );
  assert.equal(dynamic.includes(BRO_BODY), false);
  assert.equal(fx.runtime.promptBuilder.getRouting(session.id).shortlistNames.includes('bro'), false);

  const rec = recorder();
  const host = { promptBuilder: fx.runtime.promptBuilder, emitTrace: rec.emitTrace };
  const search = JSON.parse((await resolveSkillSearch(host, 'bro browser research operator', session.id, 20)).content);
  assert.equal(search.hits.some((hit) => hit.id === 'bro' || hit.name === 'bro'), false);
  const openSearch = JSON.parse((await resolveSkillSearch(host, 'open-note', session.id, 20)).content);
  assert.equal(openSearch.hits.some((hit) => hit.id === 'open-note'), true);

  const loaded = await resolveSkillLoad(host, 'bro', session.id);
  assert.match(loaded.error, /disables autonomous model invocation/);
  assert.equal(rec.events.at(-1).kind, 'skill_load');
  assert.equal(rec.events.at(-1).payload.reason, 'model_invocation_disabled');
  assert.equal(rec.events.at(-1).payload.rejected, true);
  assert.equal(rec.events.at(-1).payload.skillId, 'bro');
  assert.equal(rec.events.at(-1).payload.skillName, 'bro');

  const row = (await fx.runtime.skillManagement.catalog(session.id)).find((skill) => skill.id === 'bro');
  assert.equal(row.disableModelInvocation, true);
  assert.equal(row.preloaded, false);
});

test('saved preload injects bro for Bot A only and survives a new store [AC:bot-default-skills#AC-2]', async (t) => {
  const fx = await openRuntime(t);
  const { buildBotDefaultSkillsAppendix } = await import('../dist/skills/bot-preload.js');
  const { botSkillSelectionKey, isSkillPreloadedForBot } = await import('../dist/skills/bot-selection.js');
  const { resolveSkillLoad } = await import('../dist/runtime/skill-load.js');
  const { SkillManagementService } = await import('../dist/skill-proposals/management.js');
  const { SqliteStateStore } = await import('../dist/storage.js');
  const { PromptBuilder } = await import('../dist/model/prompt-builder.js');

  fx.runtime.store.setDaemonControl(botSkillSelectionKey(fx.a.id), { mode: 'all', preloadIds: ['bro'] });
  assert.equal(isSkillPreloadedForBot(fx.runtime.store, fx.a.id, 'bro'), true);
  assert.equal(isSkillPreloadedForBot(fx.runtime.store, fx.b.id, 'bro'), false);

  const rec = recorder();
  const session = fx.runtime.store.getSession(fx.a.canonicalSessionId);
  const result = await buildBotDefaultSkillsAppendix({
    store: fx.runtime.store,
    promptBuilder: fx.runtime.promptBuilder,
    emitTrace: rec.emitTrace
  }, session);
  assert.match(result.appendix, /\[bot-default-skills\]/);
  assert.match(result.appendix, new RegExp(BRO_BODY));
  assert.match(result.appendix, /### bro \(bro\)/);
  assert.deepEqual(result.loadedIds, ['bro']);
  assert.equal(rec.events.length, 1);
  assert.equal(rec.events[0].kind, 'skill_load');
  assert.equal(rec.events[0].payload.reason, 'bot_preload');
  assert.equal(rec.events[0].payload.preloaded, true);
  assert.equal(rec.events[0].payload.skillId, 'bro');

  const other = recorder();
  const botB = await buildBotDefaultSkillsAppendix({
    store: fx.runtime.store,
    promptBuilder: fx.runtime.promptBuilder,
    emitTrace: other.emitTrace
  }, fx.runtime.store.getSession(fx.b.canonicalSessionId));
  assert.equal(botB.appendix, '');
  assert.equal(other.events.length, 0);
  assert.equal(botB.appendix.includes(BRO_BODY), false);

  const allowed = await resolveSkillLoad({
    promptBuilder: fx.runtime.promptBuilder,
    emitTrace() {}
  }, 'bro', session.id);
  assert.match(allowed.content, /BRO_SECRET_BODY/);

  const catalog = new SkillManagementService({
    stateDir: fx.stateDir,
    captures: fx.runtime.skillCaptures,
    listSkills: () => fx.runtime.promptBuilder.allSkills(),
    getBotId: () => fx.a.id,
    validateSharing() {},
    reloadSkills: async () => {},
    authorize: async () => false,
    settingsStore: fx.runtime.store
  });
  const row = (await catalog.catalog(session.id)).find((skill) => skill.id === 'bro');
  assert.equal(row.disableModelInvocation, true);
  assert.equal(row.preloaded, true);

  const dbPath = fx.runtime.store.dbPath;
  const botId = fx.a.id;
  const sessionId = session.id;
  await fx.runtime.destroy();
  fx.drop();
  const store = new SqliteStateStore(dbPath);
  t.after(() => store.db.close());
  const promptBuilder = new PromptBuilder({ repoRoot: fx.dir, stateDir: fx.stateDir, store });
  const again = await buildBotDefaultSkillsAppendix({
    store,
    promptBuilder,
    emitTrace() {}
  }, store.getSession(sessionId));
  assert.match(again.appendix, /BRO_SECRET_BODY/);
  assert.equal(isSkillPreloadedForBot(store, botId, 'bro'), true);
  assert.deepEqual(again.loadedIds, ['bro']);
});

test('dropping a preload or revoking a share skips the body without failing [AC:bot-default-skills#AC-3]', async (t) => {
  const fx = await openRuntime(t);
  const { buildBotDefaultSkillsAppendix } = await import('../dist/skills/bot-preload.js');
  const { botSkillSelectionKey } = await import('../dist/skills/bot-selection.js');
  const { botSkillId } = await import('../dist/skills/bot-scope.js');
  const key = botSkillSelectionKey(fx.a.id);
  fx.runtime.store.setDaemonControl(key, { mode: 'selected', ids: ['planning'], preloadIds: ['bro'] });
  const removed = await buildBotDefaultSkillsAppendix({
    store: fx.runtime.store,
    promptBuilder: fx.runtime.promptBuilder,
    emitTrace() {}
  }, fx.runtime.store.getSession(fx.a.canonicalSessionId));
  assert.equal(removed.appendix, '');
  assert.deepEqual(removed.loadedIds, []);
  assert.ok(removed.ignoredIds.includes('bro'));
  assert.equal(removed.appendix.includes(BRO_BODY), false);

  const owner = fx.runtime.createBot({ name: 'Owner' });
  writeSkill(fx.stateDir, 'shared-secret', `---
name: shared-secret
description: shared secret workflow
owner-bot: ${owner.id}
shared-bots:
  - ${fx.a.id}
---
${SHARE_BODY}
`);
  await fx.runtime.reloadWorkspaceSkills();
  const sharedId = botSkillId(owner.id, 'shared-secret');
  fx.runtime.store.setDaemonControl(key, { mode: 'all', preloadIds: [sharedId] });
  const shared = await buildBotDefaultSkillsAppendix({
    store: fx.runtime.store,
    promptBuilder: fx.runtime.promptBuilder,
    emitTrace() {}
  }, fx.runtime.store.getSession(fx.a.canonicalSessionId));
  assert.match(shared.appendix, /SECRET_SHARE_BODY/);
  assert.deepEqual(shared.loadedIds, [sharedId]);

  writeSkill(fx.stateDir, 'shared-secret', `---
name: shared-secret
description: shared secret workflow
owner-bot: ${owner.id}
shared-bots: []
---
${SHARE_BODY}
`);
  await fx.runtime.reloadWorkspaceSkills();
  const revoked = await buildBotDefaultSkillsAppendix({
    store: fx.runtime.store,
    promptBuilder: fx.runtime.promptBuilder,
    emitTrace() {}
  }, fx.runtime.store.getSession(fx.a.canonicalSessionId));
  assert.equal(revoked.appendix, '');
  assert.deepEqual(revoked.loadedIds, []);
  assert.ok(revoked.ignoredIds.includes(sharedId));
  assert.equal(revoked.appendix.includes(SHARE_BODY), false);
});

test('preloaded guidance leaves mandatory tool activation to explicit loading [AC:bot-default-skills#AC-2] [AC:bot-default-skills#AC-3]', async (t) => {
  const fx = await openRuntime(t);
  const { buildBotDefaultSkillsAppendix } = await import('../dist/skills/bot-preload.js');
  const { botSkillSelectionKey } = await import('../dist/skills/bot-selection.js');
  const { gateMandatorySkillsForSession } = await import('../dist/skills/mandatory-skill-gate.js');
  writeSkill(fx.stateDir, 'send-guidance', `---
name: send-guidance
description: Outbound workflow guidance
requiredSkills: [outbound-send]
---
Review each draft before dispatch.
`);
  await fx.runtime.reloadWorkspaceSkills();
  const store = fx.runtime.store;
  const key = botSkillSelectionKey(fx.a.id);
  const sessionId = fx.a.canonicalSessionId;
  const preload = (promptBuilder = fx.runtime.promptBuilder) => buildBotDefaultSkillsAppendix({ store, promptBuilder }, store.getSession(sessionId));

  store.setDaemonControl(key, { mode: 'all', preloadIds: ['send-guidance'] });
  assert.match((await preload()).appendix, /Review each draft before dispatch/);
  const blocked = gateMandatorySkillsForSession(sessionId, store.getSession(sessionId).metadata, 'schedule_social_post', {});
  assert.equal(blocked.ok, false);
  assert.match(blocked.content, /Missing: outbound-send/);

  const promptBuilder = fx.runtime.promptBuilder;
  const removedDuringCatalog = await preload({
    getAllowedSkills: (id) => promptBuilder.getAllowedSkills(id),
    async skillsForSession(id) {
      const skills = await promptBuilder.skillsForSession(id);
      store.setDaemonControl(key, { mode: 'all' });
      return skills;
    },
  });
  assert.deepEqual(removedDuringCatalog.loadedIds, []);
  assert.equal(removedDuringCatalog.appendix, '');
});

test('bots without preload and ordinary sessions add no skill text or traces [AC:bot-default-skills#AC-6]', async (t) => {
  const fx = await openRuntime(t);
  const { buildBotDefaultSkillsAppendix } = await import('../dist/skills/bot-preload.js');
  const { normalizeBotSkillSelection } = await import('../dist/skills/bot-selection.js');
  const { STABLE_SYSTEM_VERSION } = await import('../dist/model/prompt-builder.js');
  assert.equal(STABLE_SYSTEM_VERSION, 'v19');
  assert.deepEqual(normalizeBotSkillSelection({ mode: 'selected', ids: ['planning'] }), {
    mode: 'selected',
    ids: ['planning']
  });
  assert.equal('preloadIds' in normalizeBotSkillSelection({ mode: 'all' }), false);

  const session = fx.runtime.store.getSession(fx.b.canonicalSessionId);
  const ctx = context(session, fx.dir);
  const messages = userMessage(session.id, 'plan the tasks');
  const stableBefore = fx.runtime.promptBuilder.buildStablePrefix(ctx);
  const dynamicBefore = await fx.runtime.promptBuilder.buildDynamicContext(ctx, messages);
  let scanned = false;
  const guarded = new Proxy(fx.runtime.promptBuilder, {
    get(target, prop, receiver) {
      if (prop === 'skillsForSession' || prop === 'allSkills') {
        scanned = true;
        throw new Error('unexpected skill scan');
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
  const rec = recorder();
  const result = await buildBotDefaultSkillsAppendix({
    store: fx.runtime.store,
    promptBuilder: guarded,
    emitTrace: rec.emitTrace
  }, session);
  assert.equal(result.appendix, '');
  assert.deepEqual(result.loadedIds, []);
  assert.equal(rec.events.length, 0);
  assert.equal(scanned, false);
  assert.equal(fx.runtime.promptBuilder.buildStablePrefix(ctx), stableBefore);
  assert.equal(await fx.runtime.promptBuilder.buildDynamicContext(ctx, messages), dynamicBefore);
  assert.equal(stableBefore.includes('[bot-default-skills]'), false);
  assert.equal(dynamicBefore.includes('[bot-default-skills]'), false);
  assert.equal(dynamicBefore.includes(BRO_BODY), false);

  const plain = fx.runtime.store.createSession({
    title: 'plain',
    mode: 'chat',
    agentId: fx.a.agentId,
    metadata: {}
  });
  const plainResult = await buildBotDefaultSkillsAppendix({
    store: fx.runtime.store,
    promptBuilder: guarded,
    emitTrace: rec.emitTrace
  }, plain);
  assert.equal(plainResult.appendix, '');
  assert.equal(rec.events.length, 0);
  assert.equal(scanned, false);
});

test('skill_manage list hides unpinned manual-only skills and 3 large pinned skills share budget without silent drop [AC:bot-default-skills#AC-1] [AC:bot-default-skills#AC-2]', async t => {
  const { buildBotDefaultSkillsAppendix } = await import('../dist/skills/bot-preload.js');
  const { botSkillSelectionKey } = await import('../dist/skills/bot-selection.js');
  const fx = await openRuntime(t);
  const manageTool = fx.runtime.tools.find((tool) => tool.name === 'skill_manage');
  assert.ok(manageTool);
  const sessA = fx.runtime.store.getSession(fx.a.canonicalSessionId);

  const unpinnedList = JSON.parse((await manageTool.execute({ session: sessA }, { action: 'list', query: 'bro' })).content);
  assert.equal(unpinnedList.skills.some((s) => s.id === 'bro'), false);

  const longBody = (tag) => `${tag} `.repeat(2000);
  const bigSkills = ['big-a', 'big-b', 'big-c'].map((id) => ({
    id,
    name: id,
    description: `Large skill ${id}`,
    content: longBody(id),
    source: 'agents'
  }));
  fx.runtime.store.setDaemonControl(botSkillSelectionKey(fx.a.id), {
    mode: 'all',
    ids: [],
    preloadIds: ['bro', 'big-a', 'big-b', 'big-c']
  });
  const pinnedList = JSON.parse((await manageTool.execute({ session: sessA }, { action: 'list', query: 'bro' })).content);
  assert.equal(pinnedList.skills.some((s) => s.id === 'bro'), true);

  const rec = recorder();
  const fakePromptBuilder = {
    skillsForSession: async () => bigSkills,
    getAllowedSkills: () => undefined
  };
  fx.runtime.store.setDaemonControl(botSkillSelectionKey(fx.a.id), {
    mode: 'all',
    ids: [],
    preloadIds: ['big-a', 'big-b', 'big-c']
  });
  const res = await buildBotDefaultSkillsAppendix(
    { store: fx.runtime.store, promptBuilder: fakePromptBuilder, emitTrace: rec.emitTrace },
    sessA
  );
  assert.deepEqual(res.loadedIds, ['big-a', 'big-b', 'big-c']);
  assert.deepEqual(res.ignoredIds, []);
  assert.equal(res.appendix.includes('### big-a (big-a)'), true);
  assert.equal(res.appendix.includes('### big-b (big-b)'), true);
  assert.equal(res.appendix.includes('### big-c (big-c)'), true);
  assert.equal(rec.events.filter((e) => e.kind === 'skill_load' && e.payload?.reason === 'bot_preload').length, 3);

  // Order-independent water-filling: 12k + 100 + 100 fits under 24k with zero truncation in either pin order.
  const exact12k = 'X'.repeat(12000);
  const small100 = (ch) => ch.repeat(100);
  const mixed = [
    { id: 'big-12k', name: 'big-12k', description: '12k', content: exact12k, source: 'agents' },
    { id: 'small-1', name: 'small-1', description: '100', content: small100('A'), source: 'agents' },
    { id: 'small-2', name: 'small-2', description: '100', content: small100('B'), source: 'agents' }
  ];
  const mixedBuilder = { skillsForSession: async () => mixed, getAllowedSkills: () => undefined };
  for (const order of [['big-12k', 'small-1', 'small-2'], ['small-1', 'small-2', 'big-12k']]) {
    const r = recorder();
    fx.runtime.store.setDaemonControl(botSkillSelectionKey(fx.a.id), { mode: 'all', ids: [], preloadIds: order });
    const out = await buildBotDefaultSkillsAppendix({ store: fx.runtime.store, promptBuilder: mixedBuilder, emitTrace: r.emitTrace }, sessA);
    assert.deepEqual(out.loadedIds, order);
    const bigTrace = r.events.find((e) => e.payload?.skillId === 'big-12k');
    assert.equal(bigTrace.payload.charCount, 12000);
    assert.equal(bigTrace.payload.truncated, false);
    assert.equal(r.events.find((e) => e.payload?.skillId === 'small-1').payload.charCount, 100);
    assert.equal(r.events.find((e) => e.payload?.skillId === 'small-2').payload.charCount, 100);
  }
});
