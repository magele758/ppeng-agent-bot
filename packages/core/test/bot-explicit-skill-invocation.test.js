import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';

process.env.RAW_AGENT_AGENTS_SKILLS = '0';

const BRO_BODY = 'BRO_SECRET_BODY follow the bro checklist.';
const OPEN_BODY = 'OPEN_NOTE_BODY keep notes tidy.';
const PRIVATE_BODY = 'PRIVATE_A_BODY only bot A may read this.';

function writeSkill(stateDir, folder, text) {
  const dir = join(stateDir, 'skills', folder);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), text);
}

function recorder() {
  const events = [];
  return { events, emitTrace(sessionId, event) { events.push({ sessionId, ...event }); } };
}

async function openRuntime(t) {
  const { RawAgentRuntime } = await import('../dist/runtime.js');
  let runtime = null;
  t.after(async () => { if (runtime) await runtime.destroy().catch(() => {}); });
  const dir = createTempDir(t, 'bot-explicit-skill-');
  const stateDir = join(dir, 'state');
  mkdirSync(stateDir, { recursive: true });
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
---
${OPEN_BODY}
`);
  runtime = new RawAgentRuntime({
    repoRoot: dir,
    stateDir,
    modelAdapter: {
      name: 'test',
      runTurn: async () => ({ assistantParts: [], stopReason: 'end' }),
      summarizeMessages: async () => ''
    }
  });
  const a = runtime.createBot({ name: 'Bot A' });
  const b = runtime.createBot({ name: 'Bot B' });
  writeSkill(stateDir, 'a-private', `---
name: a-private
description: Bot A private skill
owner-bot: ${a.id}
---
${PRIVATE_BODY}
`);
  await runtime.reloadWorkspaceSkills();
  return { dir, stateDir, a, b, runtime };
}

function say(runtime, sessionId, text) {
  runtime.store.appendMessage(sessionId, 'user', [{ type: 'text', text }]);
}

async function turnAppendix(fx, sessionId, query, opts = {}) {
  const { bindMemoryAppendixPrompt } = await import('../dist/runtime/l5-bindings.js');
  const rec = recorder();
  const prompt = bindMemoryAppendixPrompt({
    store: fx.runtime.store,
    promptBuilder: opts.promptBuilder ?? fx.runtime.promptBuilder,
    stateDir: fx.stateDir,
    emitTrace: rec.emitTrace
  });
  const session = fx.runtime.store.getSession(sessionId);
  const text = await prompt.buildMemoryAppendix({ session, sessionId }, { query, ...(opts.skipMemory ? { skipMemory: true } : {}) });
  return { text, events: rec.events, prompt };
}

async function load(fx, name, sessionId) {
  const { resolveSkillLoad } = await import('../dist/runtime/skill-load.js');
  const rec = recorder();
  const result = await resolveSkillLoad({ promptBuilder: fx.runtime.promptBuilder, emitTrace: rec.emitTrace }, name, sessionId);
  return { result, events: rec.events };
}

test('explicit invocation parser recognises top-level commands only [AC:bot-skill-explicit-and-save-ux#AC-1]', async () => {
  const { parseExplicitSkillRequest, matchExplicitSkillInvocation } = await import('../dist/skills/explicit-invocation.js');
  const skills = [
    { id: 'bro', name: 'bro', description: 'bro' },
    { id: 'herdr-flow', name: 'herdr-flow', description: 'flow' }
  ];
  const pick = (text) => {
    const hit = matchExplicitSkillInvocation(text, skills);
    return hit ? `${hit.skill.id}:${hit.pure ? 'pure' : 'task'}` : undefined;
  };
  assert.equal(pick('使用 bro'), 'bro:pure');
  assert.equal(pick('用 bro'), 'bro:pure');
  assert.equal(pick('用bro。'), 'bro:pure');
  assert.equal(pick('/bro'), 'bro:pure');
  assert.equal(pick('请使用 bro 技能'), 'bro:pure');
  assert.equal(pick('use the bro skill'), 'bro:pure');
  assert.equal(pick('用 bro 把上一句重说一遍'), 'bro:task');
  assert.equal(pick('/bro 总结一下'), 'bro:task');
  assert.equal(pick('使用 herdr-flow 拆任务'), 'herdr-flow:task');
  assert.equal(pick('> 使用 bro\n这句话是什么意思'), undefined);
  assert.equal(pick('“使用 bro”是什么意思'), undefined);
  assert.equal(pick('我昨天说使用 bro 不好用'), undefined);
  assert.equal(pick('/usr/bin/bro'), undefined);
  assert.equal(pick('使用 brother 模式'), undefined);
  assert.equal(pick('使用 herdr 拆任务'), undefined);
  assert.equal(pick('用户 bro 反馈'), undefined);
  const owned = [{ id: 'own', name: 'own', description: 'own', ownerBotId: 'bot-a' }, { id: 'bro', name: 'bro', description: 'shared' }];
  assert.equal(matchExplicitSkillInvocation('使用 nobro', owned, 'bot-a'), undefined);
  assert.equal(matchExplicitSkillInvocation('使用 bro', [{ id: 'x', name: 'bro', description: 'x' }, { id: 'y', name: 'bro', description: 'y', ownerBotId: 'bot-a' }], 'bot-a').skill.id, 'y');
  assert.equal(parseExplicitSkillRequest('plan the tasks'), undefined);
  assert.equal(parseExplicitSkillRequest(''), undefined);
});

test('explicit invocation injects the manual-only skill and authorizes load_skill for this turn only [AC:bot-skill-explicit-and-save-ux#AC-1]', async (t) => {
  const fx = await openRuntime(t);
  const sid = fx.a.canonicalSessionId;

  const before = await load(fx, 'bro', sid);
  assert.match(before.result.error, /disables autonomous model invocation/);

  say(fx.runtime, sid, '使用 bro');
  const turn = await turnAppendix(fx, sid, '使用 bro');
  assert.match(turn.text, /\[explicit-skill\]/);
  assert.match(turn.text, new RegExp(BRO_BODY));
  assert.match(turn.text, /### bro \(bro\)/);
  const injected = turn.events.find((event) => event.kind === 'skill_load' && event.payload.reason === 'explicit_invocation');
  assert.equal(injected.payload.skillId, 'bro');

  fx.runtime.store.appendMessage(sid, 'assistant', [{ type: 'tool_call', toolCallId: 'c1', name: 'load_skill', input: { name: 'bro' } }]);
  const loaded = await load(fx, 'bro', sid);
  assert.equal(loaded.result.error, undefined);
  assert.match(loaded.result.content, /BRO_SECRET_BODY/);
  assert.equal(loaded.events.at(-1).payload.rejected, false);
  assert.equal(loaded.events.at(-1).payload.explicitInvocation, true);

  fx.runtime.store.appendMessage(sid, 'assistant', [{ type: 'text', text: '已按 bro 的流程处理。' }]);
  const answered = await turnAppendix(fx, sid, '使用 bro');
  assert.equal(answered.text.includes(BRO_BODY), false);
  assert.match((await load(fx, 'bro', sid)).result.error, /disables autonomous model invocation/);

  say(fx.runtime, sid, '继续');
  const next = await turnAppendix(fx, sid, '继续');
  assert.equal(next.text.includes(BRO_BODY), false);
  const after = await load(fx, 'bro', sid);
  assert.match(after.result.error, /disables autonomous model invocation/);
});

test('explicit invocation bypasses strict lazy discovery when search_skills is unavailable [AC:bot-skill-explicit-and-save-ux#AC-1]', async (t) => {
  const fx = await openRuntime(t);
  const sid = fx.a.canonicalSessionId;
  fx.runtime.store.setDaemonControl('skill_settings', { disclosureMode: 'lazy', strictLoad: true, updatedAt: new Date().toISOString() });
  fx.runtime.promptBuilder.invalidateSkillsCache();

  say(fx.runtime, sid, '帮我整理一下笔记');
  const blocked = await load(fx, 'open-note', sid);
  assert.match(blocked.result.error, /search_skills/);

  say(fx.runtime, sid, '/open-note 帮我整理一下笔记');
  const allowed = await load(fx, 'open-note', sid);
  assert.equal(allowed.result.error, undefined);
  assert.match(allowed.result.content, /OPEN_NOTE_BODY/);
  const turn = await turnAppendix(fx, sid, '/open-note 帮我整理一下笔记');
  assert.match(turn.text, /OPEN_NOTE_BODY/);
});

test('explicit invocation does not authorize missing, foreign, disallowed, quoted, sub-task or non-Bot targets [AC:bot-skill-explicit-and-save-ux#AC-1]', async (t) => {
  const fx = await openRuntime(t);
  const store = fx.runtime.store;
  const sidA = fx.a.canonicalSessionId;
  const sidB = fx.b.canonicalSessionId;

  say(fx.runtime, sidA, '使用 nobro');
  assert.equal((await turnAppendix(fx, sidA, '使用 nobro')).text.includes('[explicit-skill]'), false);

  say(fx.runtime, sidA, '使用 a-private');
  assert.match((await turnAppendix(fx, sidA, '使用 a-private')).text, /PRIVATE_A_BODY/);
  say(fx.runtime, sidB, '使用 a-private');
  const foreign = await turnAppendix(fx, sidB, '使用 a-private');
  assert.equal(foreign.text.includes(PRIVATE_BODY), false);
  assert.ok((await load(fx, 'a-private', sidB)).result.error);

  const sessionA = store.getSession(sidA);
  store.updateSession(sidA, { metadata: { ...sessionA.metadata, allowedSkills: ['open-note'] } });
  say(fx.runtime, sidA, '使用 bro');
  assert.equal((await turnAppendix(fx, sidA, '使用 bro')).text.includes(BRO_BODY), false);
  assert.match((await load(fx, 'bro', sidA)).result.error, /allowedSkills|not enabled|not allowed/i);
  store.updateSession(sidA, { metadata: { ...sessionA.metadata } });

  const quoted = '> 使用 bro\n这句话是什么意思';
  say(fx.runtime, sidA, quoted);
  assert.equal((await turnAppendix(fx, sidA, quoted)).text.includes(BRO_BODY), false);
  assert.match((await load(fx, 'bro', sidA)).result.error, /disables autonomous model invocation/);

  const child = store.createSession({
    title: 'child',
    mode: 'subagent',
    agentId: sessionA.agentId,
    parentSessionId: sidA,
    metadata: { botId: fx.a.id }
  });
  say(fx.runtime, child.id, '使用 bro');
  assert.equal((await turnAppendix(fx, child.id, '使用 bro')).text.includes(BRO_BODY), false);
  assert.match((await load(fx, 'bro', child.id)).result.error, /disables autonomous model invocation/);

  const plain = store.createSession({ title: 'plain', mode: 'chat', agentId: sessionA.agentId, metadata: {} });
  say(fx.runtime, plain.id, '使用 bro');
  assert.match((await load(fx, 'bro', plain.id)).result.error, /disables autonomous model invocation/);
});

test('a pure explicit invocation stays a chat turn while stated delivery still becomes a goal [AC:bot-skill-explicit-and-save-ux#AC-2]', async (t) => {
  const fx = await openRuntime(t);
  const { prepareGoalIntake } = await import('../dist/bots/goals/runtime-host.js');
  const { requestHumanRun } = await import('../dist/session/human-continuation.js');
  const { BotGoalService } = await import('../dist/bots/goals/service.js');
  const sid = fx.a.canonicalSessionId;
  const service = new BotGoalService(fx.runtime.store, Date.now, sid);
  const traces = [];
  const host = { ...fx.runtime.goalRuntimeHost(), emitTrace: (sessionId, event) => traces.push(event) };
  const chat = async (text) => {
    say(fx.runtime, sid, text);
    requestHumanRun(fx.runtime.store, sid);
    await prepareGoalIntake(host, fx.runtime.store.getSession(sid));
  };

  for (const text of ['使用 bro', '用 bro', '/bro']) await chat(text);
  assert.deepEqual(service.list(fx.a.id), []);
  const intakes = traces.filter((event) => event.kind === 'goal_intake');
  assert.equal(intakes.length, 3);
  for (const intake of intakes) {
    assert.deepEqual(intake.payload.intents.map((intent) => intent.kind), ['chat']);
    assert.ok(intake.payload.downgrades.includes('explicit_skill_invocation'));
  }

  await chat('把登录失败提示改成中文，完成结果是用户看到中文错误');
  const goals = service.list(fx.a.id);
  assert.equal(goals.length, 1);
  assert.match(goals[0].objective, /完成结果是用户看到中文错误/);
});

test('appendix cache tag follows the Bot preload selection and catalog generation [AC:bot-skill-explicit-and-save-ux#AC-4]', async (t) => {
  const fx = await openRuntime(t);
  const { botSkillSelectionKey } = await import('../dist/skills/bot-selection.js');
  const { bindMemoryAppendixPrompt } = await import('../dist/runtime/l5-bindings.js');
  const { prepareTurnInput } = await import('../dist/turn/prepare-turn-input.js');
  const store = fx.runtime.store;
  const sid = fx.a.canonicalSessionId;
  const prompt = bindMemoryAppendixPrompt({ store, promptBuilder: fx.runtime.promptBuilder, stateDir: fx.stateDir });
  assert.equal(typeof prompt.appendixCacheTag, 'function');

  const plain = store.createSession({ title: 'plain', mode: 'chat', agentId: 'general', metadata: {} });
  assert.equal(prompt.appendixCacheTag(plain), '');

  const tag0 = prompt.appendixCacheTag(store.getSession(sid));
  store.setDaemonControl(botSkillSelectionKey(fx.a.id), { mode: 'all', preloadIds: ['bro'] });
  const tag1 = prompt.appendixCacheTag(store.getSession(sid));
  assert.notEqual(tag1, tag0);
  fx.runtime.promptBuilder.invalidateSkillsCache();
  const tag2 = prompt.appendixCacheTag(store.getSession(sid));
  assert.notEqual(tag2, tag1);

  say(fx.runtime, sid, 'hello');
  let tag = 'one';
  let built = 0;
  const pack = () => prepareTurnInput(sid, {
    store,
    autoCompact: async () => {},
    claimNextStep: () => [],
    prepareView: async (_s, msgs) => msgs,
    buildAppendix: () => { built += 1; return `appendix-${tag}`; },
    appendixCacheTag: () => tag
  });
  await pack();
  await pack();
  assert.equal(built, 1);
  tag = 'two';
  const packed = await pack();
  assert.equal(built, 2);
  assert.ok(packed.messages.some((m) => m.parts.some((p) => p.type === 'text' && p.text.includes('appendix-two'))));
});

test('fast mode keeps Bot default and explicit skill bodies while skipping memory recall [AC:bot-skill-explicit-and-save-ux#AC-4]', async (t) => {
  const fx = await openRuntime(t);
  const { botSkillSelectionKey } = await import('../dist/skills/bot-selection.js');
  const store = fx.runtime.store;
  const sid = fx.a.canonicalSessionId;
  store.setDaemonControl(botSkillSelectionKey(fx.a.id), { mode: 'all', preloadIds: ['open-note'] });
  const base = fx.runtime.promptBuilder;
  const withMemory = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === 'buildMemoryAppendixAsync') return async () => 'MEMORY_RECALL';
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });

  say(fx.runtime, sid, '使用 bro');
  const full = await turnAppendix(fx, sid, '使用 bro', { promptBuilder: withMemory });
  assert.match(full.text, /MEMORY_RECALL/);
  assert.match(full.text, /OPEN_NOTE_BODY/);
  assert.match(full.text, /BRO_SECRET_BODY/);

  const fast = await turnAppendix(fx, sid, '使用 bro', { promptBuilder: withMemory, skipMemory: true });
  assert.equal(fast.text.includes('MEMORY_RECALL'), false);
  assert.match(fast.text, /\[bot-default-skills\]/);
  assert.match(fast.text, /OPEN_NOTE_BODY/);
  assert.match(fast.text, /\[explicit-skill\]/);
  assert.match(fast.text, /BRO_SECRET_BODY/);

  assert.equal(base.buildMemoryAppendix({ session: store.getSession(sid) }, { query: 'x', skipMemory: true }), '');
  assert.equal(await base.buildMemoryAppendixAsync({ session: store.getSession(sid) }, { query: 'x', skipMemory: true }), '');
});

test('sessions without preload or explicit invocation scan no skills and add no skill text [AC:bot-skill-explicit-and-save-ux#AC-4]', async (t) => {
  const fx = await openRuntime(t);
  const store = fx.runtime.store;
  let scanned = false;
  const guarded = new Proxy(fx.runtime.promptBuilder, {
    get(target, prop, receiver) {
      if (prop === 'skillsForSession' || prop === 'allSkills') {
        return async () => { scanned = true; throw new Error('unexpected skill scan'); };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(receiver) : value;
    }
  });
  const sid = fx.b.canonicalSessionId;
  say(fx.runtime, sid, 'plan the tasks');
  const bot = await turnAppendix(fx, sid, 'plan the tasks', { promptBuilder: guarded });
  assert.equal(bot.text.includes('[bot-default-skills]'), false);
  assert.equal(bot.text.includes('[explicit-skill]'), false);
  assert.equal(bot.events.filter((event) => event.kind === 'skill_load').length, 0);

  const plain = store.createSession({ title: 'plain', mode: 'chat', agentId: 'general', metadata: {} });
  say(fx.runtime, plain.id, '使用 bro');
  const ordinary = await turnAppendix(fx, plain.id, '使用 bro', { promptBuilder: guarded });
  assert.equal(ordinary.text.includes(BRO_BODY), false);
  assert.equal(scanned, false);
});

test('kernel variant adapter preserves skipMemory and appendixCacheTag, and pendingUserText skips synthetic tool observations [AC:bot-skill-explicit-and-save-ux#AC-1] [AC:bot-skill-explicit-and-save-ux#AC-4]', async (t) => {
  const fx = await openRuntime(t);
  const { adaptCoreHostToAgentLoop } = await import('../dist/turn/kernel-variant-adapter.js');
  const { bindTurnKernelHost } = await import('../dist/runtime/l5-bindings.js');
  const { pendingUserText, parseExplicitSkillRequest } = await import('../dist/skills/explicit-invocation.js');
  const { botSkillSelectionKey } = await import('../dist/skills/bot-selection.js');
  const store = fx.runtime.store;
  const sid = fx.a.canonicalSessionId;

  assert.equal(parseExplicitSkillRequest('加载 bro')?.rest, 'bro');
  assert.equal(parseExplicitSkillRequest('load bro')?.rest, 'bro');

  say(fx.runtime, sid, '加载 bro');
  store.appendMessage(sid, 'assistant', [{ type: 'tool_call', toolCallId: 'c_media', name: 'screenshot', input: {} }]);
  store.appendMessage(sid, 'tool', [{ type: 'tool_result', toolCallId: 'c_media', name: 'screenshot', ok: true, content: 'ok' }]);
  store.appendMessage(sid, 'user', [{ type: 'text', text: '[Tool observations: media returned by tools, not a new user instruction.]' }]);
  assert.equal(pendingUserText(store.foldMessages(sid)), '加载 bro');

  const coreHost = bindTurnKernelHost(fx.runtime);
  const seen = [];
  coreHost.promptBuilder = {
    ...coreHost.promptBuilder,
    buildMemoryAppendix: async (_ctx, opts) => {
      seen.push(opts);
      return '[bot-default-skills]\nkept';
    },
  };
  const adapted = adaptCoreHostToAgentLoop(coreHost);
  assert.equal(typeof adapted.promptBuilder.appendixCacheTag, 'function');
  const before = adapted.promptBuilder.appendixCacheTag(store.getSession(sid));
  store.setDaemonControl(botSkillSelectionKey(fx.a.id), { mode: 'all', preloadIds: ['bro'] });
  const afterPin = adapted.promptBuilder.appendixCacheTag(store.getSession(sid));
  assert.notEqual(afterPin, before);
  store.updateSession(sid, { metadata: { ...store.getSession(sid).metadata, allowedSkills: ['bro'] } });
  const afterAllow = adapted.promptBuilder.appendixCacheTag(store.getSession(sid));
  assert.notEqual(afterAllow, afterPin);

  const result = await adapted.promptBuilder.buildMemoryAppendix(
    { sessionId: sid, agent: store.getAgent('general'), session: store.getSession(sid), workspaceRoot: fx.repoRoot, repoRoot: fx.repoRoot },
    { query: 'hi', stateDir: fx.stateDir, skipMemory: true }
  );
  assert.equal(result, '[bot-default-skills]\nkept');
  assert.equal(seen[0]?.skipMemory, true);
});
