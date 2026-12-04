import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RawAgentRuntime, createMockLlm, mockText } from '../dist/exports/public.js';
import { MemorySuppressedError } from '../dist/memory/deletion-suppression.js';
import { DIALOGUE_EXTRACT_SYSTEM } from '../dist/memory/memory-dialogue-extract.js';
import { clearDreamThrottleForTest, dreamNowForUser, dreamRunKey } from '../dist/memory/memory-dreamer.js';
import { writeMemorySettings } from '../dist/memory/memory-settings.js';
import { compileTurnAppendix } from '../dist/session/context-compiler.js';
import { createToolServices } from '../dist/runtime/tool-services.js';
import { createMemoryTools } from '../dist/tools/memory-tools.js';
import { waitFor } from './helpers/settle.js';

const identity = { userId: 'pipeline-user', tenantId: 'pipeline-tenant' };
const summary = '已整理手册的变更步骤、预计影响和验收条件，并将可重复执行的核对清单及回滚步骤汇总给维护人员。';
const preference = '用户偏好：用简洁中文列出操作步骤';
const deferredDreamFact = '用户希望把发布窗口留给周五下午';
const retainedDreamFact = '用户偏好在发布手册中附上回滚清单';

function fixture(t, model = createMockLlm([mockText(summary)])) {
  const dir = mkdtempSync(join(tmpdir(), 'item1-memory-pipeline-'));
  const runtime = new RawAgentRuntime({ repoRoot: dir, stateDir: dir, modelAdapter: model });
  t.after(async () => {
    await runtime.destroy();
    rmSync(dir, { recursive: true, force: true });
  });
  const { store } = runtime;
  const memory = store.agentMemory();
  writeMemorySettings(store, {
    compilerEnabled: true,
    curatorMode: 'off',
    dreamerEnabled: false,
    dialogueExtract: true,
    embeddingRecallMode: 'off'
  });
  const tools = createMemoryTools(createToolServices({ store, stateDir: dir }));
  return {
    dir, runtime, store, memory,
    session: (metadata = identity) => runtime.createChatSession({ metadata }),
    ask: (session, question) => compileTurnAppendix({ store, session, query: question }),
    tool: (session, name, input) => tools.find((tool) => tool.name === name)
      .execute({ session, stateDir: dir, repoRoot: dir }, input)
  };
}

function completion(model, ...contents) {
  const prompts = [];
  model.completeText = async ({ system, user }) => {
    if (system !== DIALOGUE_EXTRACT_SYSTEM) return '{"met":true}';
    prompts.push(user);
    return JSON.stringify({ facts: contents.map((content) => ({ category: 'preference', content, importance: 0.88 })) });
  };
  return prompts;
}

async function runTurn(runtime, session, text) {
  runtime.sendUserMessage(session.id, text);
  const result = await runtime.runSession(session.id);
  assert.equal(result.status, 'idle');
}

test('heuristic turn-end identity reaches a natural question in a second session [AC:file-multiimage-session-memory#AC-4]', async (t) => {
  const model = createMockLlm([mockText(summary), mockText('小明')]);
  model.name = 'heuristic';
  const prompts = completion(model, preference);
  const { runtime, memory, session } = fixture(t, model);
  await runTurn(runtime, session(), '请记住我叫小明。');
  const learned = await waitFor(() => memory.search({ ...identity, scope: 'user.memory' })
    .find((row) => row.value === '用户姓名是小明'), { timeoutMs: 2000 });
  assert.equal(learned?.source, 'dialogue_extract');
  assert.deepEqual(prompts, []);

  await runTurn(runtime, session(), '我叫什么名字？');
  const presented = model.calls.at(-1).messages.flatMap((message) => message.parts)
    .some((part) => part.type === 'text' && part.text.includes(learned.value));
  assert.ok(presented, 'The second session must receive the stored identity in its model input');
});

test('resolved model completeText learns a preference, with recall scoped to the owner [AC:file-multiimage-session-memory#AC-4]', async (t) => {
  const model = createMockLlm([mockText(summary)]);
  const prompts = completion(model, preference);
  const { runtime, memory, session, ask } = fixture(t, model);
  await runTurn(runtime, session(), '请记住，我想长期沿用同一种回复风格。');
  const row = await waitFor(() => memory.search({ ...identity, scope: 'user.memory' })
    .find((entry) => entry.value === preference), { timeoutMs: 2000 });
  assert.equal(row?.source, 'dialogue_extract');
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /长期沿用/);

  const query = '根据我的偏好给个建议';
  assert.ok(ask(session(), query).includes(preference));
  for (const metadata of [
    { ...identity, userId: 'other-user' },
    { ...identity, tenantId: 'other-tenant' },
    { ...identity, botId: 'private-bot' }
  ]) {
    assert.ok(!ask(session(metadata), query).includes(preference));
  }
});

test('memory_get, memory_search and memory_read share cross-session identity [AC:file-multiimage-session-memory#AC-4]', async (t) => {
  const previousUser = process.env.RAW_AGENT_DEFAULT_USER_ID;
  const previousTenant = process.env.RAW_AGENT_DEFAULT_TENANT_ID;
  process.env.RAW_AGENT_DEFAULT_USER_ID = identity.userId;
  process.env.RAW_AGENT_DEFAULT_TENANT_ID = identity.tenantId;
  t.after(() => {
    if (previousUser === undefined) delete process.env.RAW_AGENT_DEFAULT_USER_ID;
    else process.env.RAW_AGENT_DEFAULT_USER_ID = previousUser;
    if (previousTenant === undefined) delete process.env.RAW_AGENT_DEFAULT_TENANT_ID;
    else process.env.RAW_AGENT_DEFAULT_TENANT_ID = previousTenant;
  });
  const { memory, session, tool } = fixture(t);
  const writer = session({});
  const reader = session({});
  assert.equal(reader.metadata.userId, undefined);
  const value = 'release handbook: ship on Friday';
  memory.set({ scope: 'user.memory', namespace: 'default', key: 'legacy', value: 'global preferences', userId: identity.userId });
  for (const scope of ['user', 'team', 'project']) {
    const key = `handbook.${scope}`;
    assert.equal((await tool(writer, 'memory_set', { scope, key, value })).ok, true);

    const listed = await tool(reader, 'memory_get', { scope });
    assert.equal(listed.ok, true);
    assert.notEqual(listed.content, 'No memory entries.');
    const rows = JSON.parse(listed.content);
    assert.ok(rows.some((row) => row.key === key && row.value === value));
    if (scope === 'user') assert.ok(rows.some((row) => row.key === 'legacy'));

    const found = await tool(reader, 'memory_search', { scope, query: 'handbook' });
    assert.equal(found.ok, true);
    const { matches } = JSON.parse(found.content);
    assert.equal(matches.length, 1);
    const opened = await tool(reader, 'memory_read', { ref: matches[0].ref });
    assert.equal(opened.ok, true);
    assert.equal(JSON.parse(opened.content).text, value);

    for (const metadata of [
      { ...identity, userId: 'other-user' },
      { ...identity, tenantId: 'other-tenant' },
      { ...identity, botId: 'private-bot' }
    ]) {
      const outsider = session(metadata);
      assert.ok(!(await tool(outsider, 'memory_get', { scope })).content.includes(value));
      const missed = await tool(outsider, 'memory_search', { scope, query: 'handbook' });
      assert.deepEqual(JSON.parse(missed.content).matches, []);
      const denied = await tool(outsider, 'memory_read', { ref: matches[0].ref });
      assert.equal(denied.ok, false);
      assert.equal(JSON.parse(denied.content).error_code, 'SOURCE_UNAVAILABLE');
    }
  }
});

test('automatic Dreamer uses three turns and honors deletion and explicit restore [AC:file-multiimage-session-memory#AC-4]', async (t) => {
  const model = createMockLlm([mockText(summary), mockText(summary), mockText(summary)]);
  const prompts = completion(model, deferredDreamFact, retainedDreamFact);
  const { dir, runtime, store, memory, session, tool } = fixture(t, model);
  writeMemorySettings(store, { curatorMode: 'inline', minTaskTools: 0, dreamerEnabled: true, dialogueExtract: false });
  const source = session();
  const row = memory.set({
    ...identity, scope: 'user.memory', namespace: 'semantic', key: 'preference:release', value: deferredDreamFact
  });
  const suppression = memory.deleteAndSuppress(row.id);
  assert.ok(suppression);

  const runKey = dreamRunKey(identity.userId, { tenantId: identity.tenantId });
  await runTurn(runtime, source, '请记住发布窗口要避开维护时段。');
  await runTurn(runtime, source, '请把周五下午的安排也放进发布手册。');
  assert.equal(memory.latestDreamRun(runKey), null);

  writeMemorySettings(store, { dialogueExtract: true });
  store.appendMessage(source.id, 'user', [
    { type: 'text', text: '请记住我对发布窗口的长期偏好。' },
    { type: 'text', text: '[memory appendix] excluded-context-sentinel' }
  ]);
  assert.equal((await runtime.runSession(source.id)).status, 'idle');
  const dream = await waitFor(() => {
    const current = memory.latestDreamRun(runKey);
    return current?.status === 'completed' ? current : null;
  }, { timeoutMs: 2000 });
  assert.ok(dream, 'The accepted third turn must finish an automatic dream');
  assert.equal(dream.factsCount, 1);
  const dreamPrompt = prompts.find((prompt) => prompt.includes('发布手册'));
  assert.ok(dreamPrompt, 'Dreamer must send earlier dialogue to completeText');
  for (const text of ['避开维护时段', '发布手册', '长期偏好']) assert.ok(dreamPrompt.includes(text));
  assert.doesNotMatch(dreamPrompt, /excluded-context-sentinel/);
  const userJournalDir = join(dir, 'memory-journals', identity.userId);
  const filename = `${dream.dreamDate}.md`;
  const journal = readFileSync(join(userJournalDir, `tenant-${identity.tenantId}`, filename), 'utf8');
  assert.match(journal, /^# 梦境日记/);
  assert.ok(journal.includes(retainedDreamFact));
  assert.ok(!journal.includes(deferredDreamFact));
  assert.equal(existsSync(join(userJournalDir, filename)), false);

  const input = { scope: 'user', namespace: 'semantic', key: row.key, value: row.value };
  assert.ok(prompts.some((prompt) => prompt.includes('长期偏好') && !prompt.includes('发布手册')));
  assert.equal(memory.listSuppressions()[0].blockedCount, 2);
  await assert.rejects(() => tool(session(), 'memory_set', input), MemorySuppressedError);
  assert.deepEqual(memory.search({ ...identity, namespace: 'semantic' }).map((entry) => entry.value), [retainedDreamFact]);

  const restored = memory.restoreSuppression(suppression.id);
  assert.equal(restored?.value, row.value);
  assert.equal((await tool(session(), 'memory_set', input)).ok, true);
});

test('assembled loop resolves image media within its session [AC:file-multiimage-session-memory#AC-4]', async (t) => {
  const model = createMockLlm([mockText(summary)]);
  const { runtime, session } = fixture(t, model);
  const owner = session();
  const other = session();
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGJgAAAAAgABmOGVKAAAAABJRU5ErkJggg==';
  const asset = await runtime.ingestImageBase64(owner.id, { dataBase64: png, mimeType: 'image/png' });
  const foreign = await runtime.ingestImageBase64(other.id, { dataBase64: png, mimeType: 'image/png' });
  runtime.sendUserMessage(owner.id, '请描述这张图片。', { imageAssetIds: [asset.id] });
  assert.equal((await runtime.runSession(owner.id)).status, 'idle');
  const call = model.calls.at(-1);
  const part = call.messages.flatMap((message) => message.parts).find((part) => part.type === 'image');
  assert.ok(part);
  assert.equal(await call.resolveMediaDataUrl?.(part), `data:image/png;base64,${png}`);
  assert.equal(await call.resolveMediaDataUrl({ ...part, assetId: foreign.id }), undefined);
});

test('ownerless ordinary subagent stays isolated from RAW_AGENT_DEFAULT_USER_ID cross-session memory [AC:file-multiimage-session-memory#AC-4]', async (t) => {
  const { store, memory, tool } = fixture(t);
  const prevUser = process.env.RAW_AGENT_DEFAULT_USER_ID;
  const prevTenant = process.env.RAW_AGENT_DEFAULT_TENANT_ID;
  process.env.RAW_AGENT_DEFAULT_USER_ID = 'default-owner';
  process.env.RAW_AGENT_DEFAULT_TENANT_ID = 'default-tenant';
  t.after(() => {
    if (prevUser === undefined) delete process.env.RAW_AGENT_DEFAULT_USER_ID;
    else process.env.RAW_AGENT_DEFAULT_USER_ID = prevUser;
    if (prevTenant === undefined) delete process.env.RAW_AGENT_DEFAULT_TENANT_ID;
    else process.env.RAW_AGENT_DEFAULT_TENANT_ID = prevTenant;
  });

  const seeded = memory.set({
    scope: 'user.memory',
    userId: 'default-owner',
    tenantId: 'default-tenant',
    namespace: 'semantic',
    key: 'secret:default',
    value: '默认用户的跨会话私密偏好'
  });
  const subagent = store.createSession({ title: 'plain-subagent', mode: 'subagent', agentId: 'general', metadata: {} });
  const got = await tool(subagent, 'memory_get', { scope: 'user', namespace: 'semantic' });
  assert.equal(got.ok, true);
  assert.doesNotMatch(got.content, /默认用户的跨会话私密偏好/);
  const searched = await tool(subagent, 'memory_search', { scope: 'user', query: '私密偏好' });
  assert.equal(searched.ok, true);
  assert.deepEqual(JSON.parse(searched.content).matches, []);
  const readById = await tool(subagent, 'memory_read', { scope: 'user', id: seeded.id });
  assert.equal(readById.ok, false);
});

test('auto-dreamer isolates throttling, dream runs, and journals across tenants for the same userId [AC:file-multiimage-session-memory#AC-4]', async (t) => {
  clearDreamThrottleForTest();
  t.after(() => clearDreamThrottleForTest());
  const { dir, store, memory } = fixture(t);
  writeMemorySettings(store, { dreamerEnabled: true });
  const dialogue = 'user: 请记住我喜欢用清单回复\nuser: 每次交付都要附带检查项\nuser: 偏好中文输出';
  const rA = await dreamNowForUser({
    store: memory,
    userId: 'shared-u',
    tenantId: 'tenant-a',
    messagesText: dialogue,
    settingsStore: store,
    stateDir: dir,
    completeText: async () => JSON.stringify({ facts: [{ category: 'preference', content: '租户A专属偏好', importance: 0.9 }] })
  });
  const rB = await dreamNowForUser({
    store: memory,
    userId: 'shared-u',
    tenantId: 'tenant-b',
    messagesText: dialogue,
    settingsStore: store,
    stateDir: dir,
    completeText: async () => JSON.stringify({ facts: [{ category: 'preference', content: '租户B专属偏好', importance: 0.9 }] })
  });
  assert.equal(rA, 'processed');
  assert.equal(rB, 'processed');
  const runA = memory.latestDreamRun(dreamRunKey('shared-u', { tenantId: 'tenant-a' }));
  const runB = memory.latestDreamRun(dreamRunKey('shared-u', { tenantId: 'tenant-b' }));
  assert.match(runA?.journal ?? '', /租户A专属偏好/);
  assert.doesNotMatch(runA?.journal ?? '', /租户B专属偏好/);
  assert.match(runB?.journal ?? '', /租户B专属偏好/);
  assert.doesNotMatch(runB?.journal ?? '', /租户A专属偏好/);
});
