import test from 'node:test';
import assert from 'node:assert/strict';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';

const { PromptBuilder, MAX_PROMPT_BUILDER_SESSION_CACHE } = await import('../dist/model/prompt-builder.js');

const MAPS = ['sessionSkillCache', 'stablePrefixCache', 'assembledBySession', 'routingBySession'];

function mockStore() {
  return {
    getDaemonControl() {
      return undefined;
    },
    listSessionMemory() {
      return [];
    },
    getSession(id) {
      return { id, mode: 'chat', todo: [], summary: '', metadata: {} };
    }
  };
}

function ctx(id, repoRoot) {
  return {
    agent: {
      id: 'general',
      name: 'Bot',
      role: 'assistant',
      instructions: 'Be helpful.',
      capabilities: []
    },
    session: { id, mode: 'chat', todo: [], summary: '', metadata: {} },
    repoRoot
  };
}

function message(sessionId) {
  return {
    id: `m-${sessionId}`,
    sessionId,
    role: 'user',
    parts: [{ type: 'text', text: 'hello' }],
    createdAt: '2026-12-18T00:00:00.000Z'
  };
}

function withAgentsSkillsOff(fn) {
  const saved = process.env.RAW_AGENT_AGENTS_SKILLS;
  process.env.RAW_AGENT_AGENTS_SKILLS = '0';
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (saved === undefined) delete process.env.RAW_AGENT_AGENTS_SKILLS;
      else process.env.RAW_AGENT_AGENTS_SKILLS = saved;
    });
}

function makeBuilder(dir) {
  return new PromptBuilder({ store: mockStore(), repoRoot: dir, stateDir: dir });
}

async function build(builder, dir, id) {
  return builder.buildSystemPromptParts(ctx(id, dir), [message(id)]);
}

test('four session caches stay within the cap after more sessions than the limit [AC:prompt-builder-cache-bounds#AC-1]', async (t) => {
  const dir = createTempDir(t, 'pb-cache-cap-');
  await withAgentsSkillsOff(async () => {
    const builder = makeBuilder(dir);
    const total = 300;
    assert.ok(total > MAX_PROMPT_BUILDER_SESSION_CACHE);
    for (let i = 0; i < total; i++) await build(builder, dir, `s${i}`);
    const newest = `s${total - 1}`;
    for (const name of MAPS) {
      const map = builder[name];
      assert.ok(map.size <= MAX_PROMPT_BUILDER_SESSION_CACHE, `${name} size ${map.size}`);
      assert.equal(map.has('s0'), false, `${name} kept the oldest session`);
      assert.equal(map.has(newest), true, `${name} dropped the newest session`);
    }
  });
});

test('reusing the oldest session keeps it and evicts the next-oldest [AC:prompt-builder-cache-bounds#AC-2]', async (t) => {
  const dir = createTempDir(t, 'pb-cache-lru-');
  await withAgentsSkillsOff(async () => {
    const builder = makeBuilder(dir);
    const max = MAX_PROMPT_BUILDER_SESSION_CACHE;
    for (let i = 0; i < max; i++) await build(builder, dir, `s${i}`);
    await build(builder, dir, 's0');
    await build(builder, dir, 's-new');
    for (const name of MAPS) {
      const map = builder[name];
      assert.equal(map.has('s0'), true, `${name} evicted the reused session`);
      assert.equal(map.has('s1'), false, `${name} kept the next-oldest session`);
      assert.equal(map.has('s-new'), true, `${name} missed the new session`);
      assert.ok(map.size <= max, `${name} size ${map.size}`);
    }
  });
});

test('evictSession drops that session from all four caches immediately [AC:prompt-builder-cache-bounds#AC-3]', async (t) => {
  const dir = createTempDir(t, 'pb-cache-evict-');
  await withAgentsSkillsOff(async () => {
    const builder = makeBuilder(dir);
    await build(builder, dir, 'stay');
    await build(builder, dir, 'gone');
    await builder.searchSkills('hello', 'stay');
    await builder.searchSkills('hello', 'gone');
    builder.lastCognitivePhaseBySession.set('stay', { phase: 'answer', confidence: 1 });
    builder.lastCognitivePhaseBySession.set('gone', { phase: 'explore', confidence: 1 });
    for (const name of MAPS) assert.equal(builder[name].has('gone'), true, `${name} missing before evict`);
    assert.equal(builder.searchHitsBySession.has('gone'), true);
    assert.equal(builder.lastCognitivePhaseBySession.has('gone'), true);
    builder.evictSession('gone');
    for (const name of MAPS) {
      assert.equal(builder[name].has('gone'), false, `${name} still holds the released session`);
      assert.equal(builder[name].has('stay'), true, `${name} dropped an unrelated session`);
    }
    assert.equal(builder.searchHitsBySession.has('gone'), false);
    assert.equal(builder.searchHitsBySession.has('stay'), true);
    assert.equal(builder.lastCognitivePhaseBySession.has('gone'), false);
    assert.equal(builder.lastCognitivePhaseBySession.has('stay'), true);
  });
});

test('cached and rebuilt prompts keep the same stable prefix and full text [AC:prompt-builder-cache-bounds#AC-4]', async (t) => {
  const dir = createTempDir(t, 'pb-cache-text-');
  await withAgentsSkillsOff(async () => {
    const builder = makeBuilder(dir);
    const first = await build(builder, dir, 'keep');
    const cached = await build(builder, dir, 'keep');
    assert.equal(cached.stable, first.stable);
    assert.equal(cached.text, first.text);
    for (let i = 0; i < MAX_PROMPT_BUILDER_SESSION_CACHE; i++) await build(builder, dir, `other${i}`);
    for (const name of MAPS) assert.equal(builder[name].has('keep'), false, `${name} still holds the evicted session`);
    const rebuilt = await build(builder, dir, 'keep');
    assert.equal(rebuilt.stable, first.stable);
    assert.equal(rebuilt.text, first.text);
  });
});

const SESSION_MAPS = [
  'sessionSkillCache',
  'stablePrefixCache',
  'assembledBySession',
  'routingBySession',
  'searchHitsBySession',
  'lastCognitivePhaseBySession'
];

test('searchHitsBySession sweeps deleted sessions while keeping live strict-lazy skill loads intact [AC:prompt-builder-cache-bounds#AC-1] [AC:prompt-builder-cache-bounds#AC-3]', async (t) => {
  const dir = createTempDir(t, 'pb-search-cap-');
  await withAgentsSkillsOff(async () => {
    const live = new Set(['live-keeper']);
    const store = {
      getDaemonControl() {
        return undefined;
      },
      listSessionMemory() {
        return [];
      },
      getSession(id) {
        return live.has(id) ? { id, mode: 'chat', todo: [], summary: '', metadata: {} } : undefined;
      }
    };
    const builder = new PromptBuilder({ store, repoRoot: dir, stateDir: dir });
    await builder.searchSkills('hello', 'live-keeper');
    const total = MAX_PROMPT_BUILDER_SESSION_CACHE + 10;
    for (let i = 0; i < total; i++) {
      const id = `live-${i}`;
      live.add(id);
      await builder.searchSkills('hello', id);
    }
    // Live sessions must not lose search_skills authorization after 256 other live sessions search.
    assert.ok(Array.isArray(builder.getLastSkillSearchNames('live-keeper')));
    // Deleting sessions allows the next search write to sweep stale entries automatically.
    for (let i = 0; i < total; i++) live.delete(`live-${i}`);
    live.add('trigger-sweep');
    await builder.searchSkills('hello', 'trigger-sweep');
    assert.equal(builder.searchHitsBySession.has('live-keeper'), true);
    assert.equal(builder.searchHitsBySession.has('live-0'), false);
    assert.ok(builder.searchHitsBySession.size <= 2, `swept size ${builder.searchHitsBySession.size}`);

    const recoverStore = {
      ...store,
      foldMessages() {
        return [];
      },
      listMessages(id) {
        if (id !== 'recovered') return [];
        return [{
          id: 'm-tool',
          sessionId: id,
          role: 'user',
          parts: [{ type: 'tool_result', toolCallId: 'tc1', name: 'search_skills', content: JSON.stringify({ hits: [{ id: 'sk-1', name: 'alpha' }] }) }],
          createdAt: '2026-12-18T00:00:00.000Z'
        }];
      }
    };
    const recoverBuilder = new PromptBuilder({ store: recoverStore, repoRoot: dir, stateDir: dir });
    assert.deepEqual(recoverBuilder.getLastSkillSearchNames('recovered'), ['sk-1', 'alpha']);
  });
});

test('in-flight searchSkills and buildSystemPromptParts cannot repopulate caches after evictSession [AC:prompt-builder-cache-bounds#AC-3]', async (t) => {
  const dir = createTempDir(t, 'pb-inflight-evict-');
  await withAgentsSkillsOff(async () => {
    let releaseShared;
    const gate = new Promise((resolve) => { releaseShared = resolve; });
    const builder = new PromptBuilder({
      store: mockStore(),
      repoRoot: dir,
      stateDir: dir,
      async sharedSkills(sessionId) {
        if (sessionId === 'raced') await gate;
        return [];
      }
    });
    const pendingSearch = builder.searchSkills('hello', 'raced');
    const pendingPrompt = build(builder, dir, 'raced');
    await Promise.resolve();
    builder.evictSession('raced');
    for (let i = 0; i < 4200; i++) builder.evictSession(`other-evict-${i}`);
    releaseShared();
    await Promise.all([pendingSearch, pendingPrompt]);
    for (const name of SESSION_MAPS) {
      assert.equal(builder[name].has('raced'), false, `${name} repopulated after evictSession`);
    }
  });
});

test('deleteSession and lab_session_delete drop every PromptBuilder session cache [AC:prompt-builder-cache-bounds#AC-3]', async (t) => {
  const repoRoot = createTempDir(t, 'pb-rt-repo-');
  const stateDir = createTempDir(t, 'pb-rt-state-');
  await withAgentsSkillsOff(async () => {
    const { RawAgentRuntime } = await import('../dist/runtime.js');
    const runtime = new RawAgentRuntime({
      repoRoot,
      stateDir,
      modelAdapter: {
        name: 'scripted',
        async runTurn() {
          return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'ok' }] };
        },
        async summarizeMessages() {
          return 'summary';
        }
      }
    });
    t.after(() => runtime.destroy());
    const session = runtime.createChatSession({ title: 'evict-cache', message: 'hello' });
    const result = await runtime.runSession(session.id);
    assert.equal(result.status, 'idle');
    const builder = runtime.promptBuilder;
    for (const name of ['sessionSkillCache', 'stablePrefixCache', 'assembledBySession', 'routingBySession']) {
      assert.equal(builder[name].has(session.id), true, `${name} was not filled by the turn`);
    }
    await builder.searchSkills('hello', session.id);
    builder.lastCognitivePhaseBySession.set(session.id, { phase: 'answer', confidence: 1 });
    for (const name of SESSION_MAPS) {
      assert.equal(builder[name].has(session.id), true, `${name} missing before delete`);
    }
    assert.equal(runtime.deleteSession(session.id), true);
    for (const name of SESSION_MAPS) {
      assert.equal(builder[name].has(session.id), false, `${name} still holds the deleted session`);
    }
    assert.equal(runtime.store.getSession(session.id), undefined);

    const adminTarget = runtime.createChatSession({ title: 'admin-evict', message: 'hello' });
    const caller = runtime.createChatSession({ title: 'admin-caller', message: 'hello' });
    assert.equal((await runtime.runSession(adminTarget.id)).status, 'idle');
    await builder.searchSkills('hello', adminTarget.id);
    const deleteTool = runtime.tools.find((tool) => tool.name === 'lab_session_delete');
    assert.ok(deleteTool, 'lab_session_delete tool registered');
    const toolRes = await deleteTool.execute(
      { workspaceDir: repoRoot, repoRoot, stateDir, session: caller, agent: runtime.listAgents()[0] },
      { sessionId: adminTarget.id, confirm: true }
    );
    assert.equal(toolRes.ok, true);
    for (const name of SESSION_MAPS) {
      assert.equal(builder[name].has(adminTarget.id), false, `${name} leaked after lab_session_delete`);
    }
  });
});
