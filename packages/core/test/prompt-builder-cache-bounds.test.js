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

test('searchHitsBySession stays within the session cap [AC:prompt-builder-cache-bounds#AC-1]', async (t) => {
  const dir = createTempDir(t, 'pb-search-cap-');
  await withAgentsSkillsOff(async () => {
    const builder = makeBuilder(dir);
    const total = MAX_PROMPT_BUILDER_SESSION_CACHE + 2;
    for (let i = 0; i < total; i++) await builder.searchSkills('hello', `q${i}`);
    const map = builder.searchHitsBySession;
    assert.ok(map.size <= MAX_PROMPT_BUILDER_SESSION_CACHE, `searchHits size ${map.size}`);
    assert.equal(map.has('q0'), false);
    assert.equal(map.has(`q${total - 1}`), true);
  });
});

test('deleteSession drops every PromptBuilder session cache [AC:prompt-builder-cache-bounds#AC-3]', async (t) => {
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
  });
});
