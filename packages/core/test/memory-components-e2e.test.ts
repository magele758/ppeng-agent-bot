import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { SqliteStateStore } from '../dist/storage.js';
import { RawAgentRuntime } from '../dist/runtime.js';
import { createToolServices } from '../dist/runtime/tool-services.js';
import { createBuiltinTools } from '../dist/tools/builtin-tools.js';
import { compileTurnAppendix } from '../dist/session/context-compiler.js';
import { writeMemorySettings } from '../dist/memory/memory-settings.js';
import {
  consolidateWikiPages,
  listWikiPages,
  resolveWikiRoot
} from '../dist/memory/memory-wiki.js';

function stubModel() {
  return {
    name: 'stub',
    async runTurn() {
      return { assistantParts: [{ type: 'text' as const, text: 'ok' }], stopReason: 'end' as const };
    },
    async completeText() {
      return JSON.stringify({ candidates: [] });
    }
  };
}

test('memory_search and memory_read access scoped Markdown Wiki without cross-user leak [AC:memory-components-upgrade#AC-3]', async (t) => {
  const dir = createTempDir(t, 'mem-wiki-tools-');
  const store = new SqliteStateStore(join(dir, 'state.sqlite'));
  t.after(() => store.db.close());
  store.upsertAgent({ id: 'general', name: 'General', role: 'assistant', instructions: '', capabilities: [] });

  const sessA = store.createSession({
    title: 'Alice chat',
    agentId: 'general',
    mode: 'chat',
    metadata: { userId: 'alice', tenantId: 't1' }
  });
  const sessB = store.createSession({
    title: 'Bob chat',
    agentId: 'general',
    mode: 'chat',
    metadata: { userId: 'bob', tenantId: 't1' }
  });

  const aliceWiki = resolveWikiRoot({ stateDir: dir, scope: { userId: 'alice', tenantId: 't1' } });
  consolidateWikiPages({
    wikiRoot: aliceWiki,
    items: [
      {
        id: 'm1',
        topic: 'deploy-runbook',
        title: 'Deploy Runbook',
        content: 'Always verify staging checksum before blue-green cutover.',
        links: ['rollback-guide'],
        sourceChars: 200
      }
    ]
  });

  const tools = createBuiltinTools(createToolServices({ store, stateDir: dir }));
  const search = tools.find((tool) => tool.name === 'memory_search')!;
  const read = tools.find((tool) => tool.name === 'memory_read')!;

  const found = JSON.parse((await search.execute({ session: sessA, stateDir: dir } as never, { query: 'blue-green cutover', scope: 'wiki' })).content);
  assert.equal(found.matches.length, 1);
  assert.equal(found.matches[0].scope, 'wiki');
  assert.equal(found.matches[0].ref, 'memory:wiki:deploy-runbook');

  const crossScope = JSON.parse((await search.execute({ session: sessA, stateDir: dir } as never, { query: 'blue-green cutover' })).content);
  assert.ok(crossScope.matches.some((m: { ref: string }) => m.ref === 'memory:wiki:deploy-runbook'));

  const opened = await read.execute({ session: sessA, stateDir: dir } as never, { ref: 'memory:wiki:deploy-runbook' });
  assert.equal(opened.ok, true);
  const page = JSON.parse(opened.content);
  assert.match(page.text, /staging checksum/);
  assert.deepEqual(page.links, ['rollback-guide']);

  // Bob cannot see or read Alice's wiki page.
  const bobSearch = JSON.parse((await search.execute({ session: sessB, stateDir: dir } as never, { query: 'blue-green cutover', scope: 'wiki' })).content);
  assert.equal(bobSearch.matches.length, 0);
  const bobRead = await read.execute({ session: sessB, stateDir: dir } as never, { ref: 'memory:wiki:deploy-runbook' });
  assert.equal(bobRead.ok, false);
});

test('ContextCompiler index mode auto-injects scoped Wiki index pointer [AC:memory-components-upgrade#AC-3] [AC:memory-components-upgrade#AC-4]', (t) => {
  const dir = createTempDir(t, 'mem-compiler-wiki-');
  const store = new SqliteStateStore(join(dir, 'state.sqlite'));
  t.after(() => store.db.close());
  store.upsertAgent({ id: 'general', name: 'General', role: 'assistant', instructions: '', capabilities: [] });
  writeMemorySettings(store, { compilerMode: 'index', wikiEnabled: true });

  const session = store.createSession({
    title: 'Index mode chat',
    agentId: 'general',
    mode: 'chat',
    metadata: { userId: 'u-idx', tenantId: 't-idx' }
  });
  store.agentMemory().set({
    scope: 'user.memory',
    namespace: 'semantic',
    key: 'preference:lang',
    value: 'Prefer concise Chinese answers',
    userId: 'u-idx',
    tenantId: 't-idx',
    importance: 0.9,
    confidence: 'high',
    verificationState: 'verified'
  });
  const wikiRoot = resolveWikiRoot({ stateDir: dir, scope: { userId: 'u-idx', tenantId: 't-idx' } });
  consolidateWikiPages({
    wikiRoot,
    items: [
      {
        id: 'w1',
        topic: 'architecture-notes',
        title: 'Architecture Notes',
        content: 'Core loop is decoupled from SQLite store.',
        sourceChars: 120
      }
    ]
  });

  const appendix = compileTurnAppendix({
    session,
    query: 'architecture',
    store,
    stateDir: dir
  });
  assert.match(appendix, /Architecture Notes|architecture-notes/);
  assert.match(appendix, /Prefer concise Chinese answers/);
});

test('DaydreamHost consolidates and repairs Bot Markdown Wiki after completion [AC:memory-components-upgrade#AC-3] [AC:memory-components-upgrade#AC-6]', async (t) => {
  let runtime: RawAgentRuntime | undefined;
  t.after(async () => {
    await runtime?.destroy();
  });
  const dir = createTempDir(t, 'mem-daydream-wiki-');
  runtime = new RawAgentRuntime({
    repoRoot: dir,
    stateDir: dir,
    modelAdapter: stubModel() as never,
    autoBootstrap: false
  });

  const bot = runtime.createBot({
    name: 'WikiBot',
    role: 'engineer',
    instructions: 'be careful'
  });
  const canonical = runtime.store.getSession(bot.canonicalSessionId)!;
  const userId = typeof canonical.metadata?.userId === 'string' ? canonical.metadata.userId : undefined;
  const tenantId = typeof canonical.metadata?.tenantId === 'string' ? canonical.metadata.tenantId : undefined;
  runtime.store.agentMemory().set({
    scope: 'user.memory',
    namespace: 'semantic',
    key: 'deploy:rule1',
    value: 'Run smoke tests before release; see [[deploy]]',
    userId,
    tenantId,
    agentId: bot.agentId,
    importance: 0.85,
    source: 'dialogue_extract'
  });

  runtime.daydream.local.patchSettings(bot.id, { enabled: true });
  const run = await runtime.daydream.local.run(bot.id, { date: '2026-12-10', manual: true });
  assert.equal(run.status, 'completed');

  const wikiRoot = resolveWikiRoot({
    stateDir: dir,
    scope: { userId, tenantId, agentId: bot.agentId }
  });
  const pages = listWikiPages(wikiRoot);
  assert.ok(pages.length >= 1);
  assert.ok(pages.some((p) => p.slug === 'deploy'));
});
