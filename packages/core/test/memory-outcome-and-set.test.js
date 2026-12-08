import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { SqliteStateStore } from '../dist/storage.js';
import { writeMemorySettings } from '../dist/memory/memory-settings.js';
import { resolveMemoryTurnOutcome, scheduleMemoryTurnEnd } from '../dist/memory/memory-turn-end.js';
import { readSessionMemoryWritePrevious } from '../dist/memory/session-memory-bridge.js';
import { createMemoryTools } from '../dist/tools/memory-tools.js';
import { waitFor } from './helpers/settle.js';

const TASK = 'Document the preview deploy rollback order, the acceptance checklist, and the maintenance window for the on-call operator.';
const TOOLS = ['bash', 'read_file', 'grep'];

function openStore(t) {
  const dir = createTempDir(t, 'memory-outcome-');
  const store = new SqliteStateStore(join(dir, 'state.db'));
  t.after(() => store.db.close());
  writeMemorySettings(store, {
    curatorMode: 'inline',
    dialogueExtract: false,
    dreamerEnabled: false,
    minTaskTools: 0
  });
  return { store, memory: store.agentMemory() };
}

function chatSession(store, title) {
  return store.createSession({
    title,
    mode: 'chat',
    agentId: 'general',
    metadata: { userId: 'outcome-user', tenantId: 'outcome-tenant' }
  });
}

function turnMessages(sessionId, tools) {
  const user = {
    id: `${sessionId}-user`,
    sessionId,
    role: 'user',
    parts: [{ type: 'text', text: TASK }],
    createdAt: '2026-12-08T00:00:00.000Z'
  };
  if (tools.length === 0) return [user];
  return [user, {
    id: `${sessionId}-assistant`,
    sessionId,
    role: 'assistant',
    parts: tools.map((name) => ({ type: 'tool_call', id: `${sessionId}-${name}`, name, input: {} })),
    createdAt: '2026-12-08T00:00:01.000Z'
  }];
}

async function runCurator(store, memory, title, params, tools) {
  const session = chatSession(store, title);
  scheduleMemoryTurnEnd({
    store: memory,
    settingsStore: store,
    session,
    messages: turnMessages(session.id, tools),
    agentId: 'general',
    ...params
  });
  const obs = await waitFor(() => {
    const row = memory.listObservations({ sessionId: session.id, limit: 10 })
      .find((item) => item.kind === 'task_end' && item.gate !== 'pending');
    return row ?? null;
  });
  const episodes = memory.search({
    scope: 'user.memory',
    userId: 'outcome-user',
    namespace: 'episodic',
    sessionId: session.id,
    limit: 10
  });
  return { obs, episodes };
}

function memoryTools(store) {
  return createMemoryTools({
    async upsertSessionMemory(sessionId, scope, key, value, metadata) {
      const entry = store.upsertSessionMemory({ sessionId, scope, key, value, metadata });
      const previous = readSessionMemoryWritePrevious(entry);
      if (previous === undefined) return;
      return { previous };
    },
    async listSessionMemory(sessionId, scope) {
      return store.listSessionMemory(sessionId, scope);
    },
    async deleteSessionMemory(sessionId, scope, key) {
      return store.deleteSessionMemory(sessionId, scope, key);
    },
    async upsertAgentMemory(input) {
      const saved = store.agentMemory().setWithPrevious({
        scope: input.scope,
        namespace: input.namespace,
        key: input.key,
        value: input.value,
        sessionId: input.sessionId,
        userId: input.userId,
        tenantId: input.tenantId,
        agentId: input.agentId,
        importance: 0.5,
        confidence: 'medium',
        source: 'user_provided'
      });
      return { previous: saved.previous };
    },
    async listAgentMemory(input) {
      return store.agentMemory().search({
        scope: input.scope,
        sessionId: input.sessionId,
        userId: input.userId,
        tenantId: input.tenantId,
        tenantOrGlobal: input.tenantOrGlobal,
        agentId: input.agentId,
        agentUnscoped: input.agentUnscoped,
        query: input.query,
        limit: input.limit ?? 40
      });
    },
    botLookup: store
  });
}

function toolContext(session) {
  return {
    repoRoot: '/repo',
    stateDir: '/tmp',
    session,
    agent: { id: 'general', name: 'General', role: 'assistant', instructions: '', capabilities: [] }
  };
}

function readSet(result) {
  assert.equal(result.ok, true);
  assert.match(result.content, /^Set /);
  if (result.metadata && typeof result.metadata.overwrote === 'boolean') {
    return { message: result.content, ...result.metadata };
  }
  return JSON.parse(result.content);
}

test('resolveMemoryTurnOutcome prefers an explicit outcome, else failure, else partial on answered max_turns', () => {
  assert.equal(resolveMemoryTurnOutcome({}), 'success');
  assert.equal(resolveMemoryTurnOutcome({ outcome: 'success', stopReason: 'abort', goalMet: false }), 'aborted');
  assert.equal(resolveMemoryTurnOutcome({ outcome: 'success', stopReason: 'timeout', goalMet: false }), 'success');
  assert.equal(resolveMemoryTurnOutcome({ outcome: 'failure' }), 'failure');
  assert.equal(resolveMemoryTurnOutcome({ outcome: 'partial', stopReason: 'abort' }), 'aborted');
  assert.equal(resolveMemoryTurnOutcome({ outcome: 'partial', stopReason: 'timeout' }), 'partial');
  for (const stopReason of ['error', 'failed', 'timeout', 'repetition_abort', 'tool_loop_abort']) {
    assert.equal(resolveMemoryTurnOutcome({ stopReason }), 'failure');
  }
  for (const stopReason of ['abort', 'aborted', 'user_abort', ' Abort ']) {
    assert.equal(resolveMemoryTurnOutcome({ stopReason }), 'aborted');
  }
  assert.equal(resolveMemoryTurnOutcome({ goalMet: false }), 'failure');
  assert.equal(resolveMemoryTurnOutcome({ endedWithAnswer: false }), 'failure');
  assert.equal(resolveMemoryTurnOutcome({ stopReason: 'max_turns' }), 'failure');
  assert.equal(resolveMemoryTurnOutcome({ stopReason: 'max_turns', endedWithAnswer: false }), 'failure');
  assert.equal(resolveMemoryTurnOutcome({ stopReason: 'max_turns', endedWithAnswer: true, goalMet: false }), 'failure');
  assert.equal(resolveMemoryTurnOutcome({ stopReason: 'max_turns', endedWithAnswer: true }), 'partial');
  assert.equal(resolveMemoryTurnOutcome({ stopReason: 'max_turns', endedWithAnswer: true, goalMet: true }), 'partial');
  assert.equal(resolveMemoryTurnOutcome({ stopReason: 'end' }), 'success');
});

test('failure outcome rejects a no-tool turn and stores a multi-tool failure below success importance', async (t) => {
  assert.ok(TASK.length >= 40 && TASK.length <= 280);
  const { store, memory } = openStore(t);
  const failure = { outcome: 'failure', stopReason: 'timeout', goalMet: false };

  const missed = await runCurator(store, memory, 'no-tools', failure, []);
  assert.equal(missed.obs.outcome, 'failure');
  assert.equal(missed.obs.gate, 'rejected');
  assert.equal(missed.obs.gateReason, 'low_value');
  assert.deepEqual(missed.episodes, []);

  const stored = await runCurator(store, memory, 'with-tools', failure, TOOLS);
  assert.equal(stored.obs.outcome, 'failure');
  assert.equal(stored.obs.gate, 'accepted');
  assert.equal(stored.episodes.length, 1);
  assert.equal(stored.episodes[0].importance, 0.45);
  assert.match(stored.episodes[0].value, /^\[outcome:failure\] /);
  assert.match(stored.episodes[0].value, /rollback order/);
  assert.equal(stored.episodes[0].value.includes('[outcome:failure] [outcome:failure]'), false);

  const succeeded = await runCurator(store, memory, 'success', { outcome: 'success', stopReason: 'timeout', goalMet: false }, []);
  assert.equal(succeeded.obs.outcome, 'success');
  assert.equal(succeeded.obs.gate, 'accepted');
  assert.equal(succeeded.episodes.length, 1);
  assert.equal(succeeded.episodes[0].importance, 0.6);
  assert.equal(succeeded.episodes[0].value.includes('[outcome:'), false);
});

test('stop reasons derive failure and answered max_turns derives partial through the curator', async (t) => {
  const { store, memory } = openStore(t);
  const aborted = await runCurator(store, memory, 'abort', { stopReason: 'abort' }, TOOLS);
  assert.equal(aborted.obs.outcome, 'aborted');
  assert.equal(aborted.obs.gate, 'skipped');
  assert.equal(aborted.obs.gateReason, 'aborted');
  assert.deepEqual(aborted.episodes, []);

  const partial = await runCurator(store, memory, 'partial', { stopReason: 'max_turns', endedWithAnswer: true }, TOOLS);
  assert.equal(partial.obs.outcome, 'partial');
  assert.equal(partial.episodes[0].importance, 0.45);
  assert.match(partial.episodes[0].value, /^\[outcome:partial\] /);
  assert.equal(partial.episodes[0].value.includes('[outcome:failure]'), false);
});

test('memory_set reports overwrote only when the stored value changes', async (t) => {
  const { store } = openStore(t);
  const session = chatSession(store, 'set');
  const set = memoryTools(store).find((tool) => tool.name === 'memory_set');
  const ctx = toolContext(session);
  const firstValue = 'north beacon mark';
  const secondValue = 'south beacon mark';

  const created = readSet(await set.execute(ctx, { scope: 'scratch', key: 'beacon', value: firstValue }));
  assert.equal(created.overwrote, false);
  assert.equal(Object.hasOwn(created, 'previousContent'), false);

  const replaced = readSet(await set.execute(ctx, { scope: 'scratch', key: 'beacon', value: secondValue }));
  assert.equal(replaced.overwrote, true);
  assert.equal(replaced.previousContent, firstValue);

  const same = readSet(await set.execute(ctx, { scope: 'scratch', key: 'beacon', value: secondValue }));
  assert.equal(same.overwrote, false);
  assert.equal(Object.hasOwn(same, 'previousContent'), false);

  const noisy = `alpha beacon\n${'n'.repeat(420)}\u0001tail`;
  readSet(await set.execute(ctx, { scope: 'scratch', key: 'long', value: noisy }));
  const truncated = readSet(await set.execute(ctx, { scope: 'scratch', key: 'long', value: 'short replacement beacon' }));
  assert.equal(truncated.overwrote, true);
  assert.ok(truncated.previousContent.length <= 400);
  assert.equal(truncated.previousContent.startsWith('alpha beacon n'), true);
  assert.equal(truncated.previousContent.includes('\n'), false);
  assert.equal(truncated.previousContent.includes('\u0001'), false);

  const durable = '用户偏好在发布手册里保留周五下午的发布窗口和回滚清单';
  const revised = '用户偏好在发布手册里保留周一上午的发布窗口和回滚清单';
  const userCreated = readSet(await set.execute(ctx, { scope: 'user', key: 'handbook.window', value: durable }));
  assert.equal(userCreated.overwrote, false);
  const userReplaced = readSet(await set.execute(ctx, { scope: 'user', key: 'handbook.window', value: revised }));
  assert.equal(userReplaced.overwrote, true);
  assert.equal(userReplaced.previousContent, durable);
});

test('memory_set applies_when annotates [iff] once', async (t) => {
  const { store } = openStore(t);
  const session = chatSession(store, 'iff');
  const set = memoryTools(store).find((tool) => tool.name === 'memory_set');
  const ctx = toolContext(session);
  const plain = 'run the rollback checklist for operators';

  const created = readSet(await set.execute(ctx, {
    scope: 'scratch',
    key: 'rule',
    value: plain,
    applies_when: '[iff preview deploy]'
  }));
  assert.equal(created.overwrote, false);
  assert.equal(created.appliesWhen, 'preview deploy');
  const stored = store.listSessionMemory(session.id, 'scratch').find((row) => row.key === 'rule');
  assert.equal(stored.value, `[iff preview deploy] ${plain}`);
  assert.equal(stored.value.split('[iff').length - 1, 1);

  const again = readSet(await set.execute(ctx, {
    scope: 'scratch',
    key: 'rule',
    value: stored.value,
    applies_when: 'another window'
  }));
  assert.equal(again.overwrote, false);
  assert.equal(again.appliesWhen, 'preview deploy');
  const kept = store.listSessionMemory(session.id, 'scratch').find((row) => row.key === 'rule');
  assert.equal(kept.value, stored.value);
  assert.equal(kept.value.split('[iff').length - 1, 1);
});

test('memory_set rejects empty content before applies_when can make it look populated', async (t) => {
  const { store } = openStore(t);
  const session = chatSession(store, 'empty');
  const set = memoryTools(store).find((tool) => tool.name === 'memory_set');
  const ctx = toolContext(session);
  for (const value of ['', '   ']) {
    const rejected = await set.execute(ctx, { scope: 'scratch', key: 'empty-iff', value, applies_when: 'deploying staging' });
    assert.equal(rejected.ok, false);
    assert.match(rejected.content, /empty|rejected/i);
  }
  assert.equal(store.listSessionMemory(session.id, 'scratch').some((row) => row.key === 'empty-iff'), false);
});

test('memory_set does not treat another session with the same key as an overwrite', async (t) => {
  const { store } = openStore(t);
  const first = chatSession(store, 'session-a');
  const second = chatSession(store, 'session-b');
  const set = memoryTools(store).find((tool) => tool.name === 'memory_set');
  const secret = 'session A private schedule token=abcdefghijklmnop';
  const created = readSet(await set.execute(toolContext(first), { scope: 'user', key: 'handbook.window', value: secret }));
  assert.equal(created.overwrote, false);
  const other = readSet(await set.execute(toolContext(second), {
    scope: 'user',
    key: 'handbook.window',
    value: 'session B schedule'
  }));
  assert.equal(other.overwrote, false);
  assert.equal(Object.hasOwn(other, 'previousContent'), false);
  assert.equal(JSON.stringify(other).includes(secret), false);
  assert.equal(JSON.stringify(other).includes('session A'), false);
  const rows = store.agentMemory().search({
    scope: 'user.memory',
    userId: 'outcome-user',
    key: 'handbook.window',
    limit: 10
  });
  assert.equal(rows.length, 2);
});

test('memory_set omits previousContent when the overwritten row is not visible', async (t) => {
  const { store } = openStore(t);
  const session = chatSession(store, 'hidden');
  const set = memoryTools(store).find((tool) => tool.name === 'memory_set');
  const ctx = toolContext(session);
  const hidden = 'north beacon hidden mark';
  readSet(await set.execute(ctx, { scope: 'scratch', key: 'beacon', value: hidden }));
  store.setDaemonControl(`bot.sharedExposure:${session.id}`, {
    revoked: [{
      fromSeq: 1,
      toSeq: 9,
      startedAt: '2000-01-01T00:00:00.000Z',
      endedAt: '2099-01-01T00:00:00.000Z'
    }]
  });
  const replaced = readSet(await set.execute(ctx, { scope: 'scratch', key: 'beacon', value: 'south beacon visible mark' }));
  assert.equal(replaced.overwrote, true);
  assert.equal(Object.hasOwn(replaced, 'previousContent'), false);
  assert.equal(JSON.stringify(replaced).includes(hidden), false);
  assert.equal(replaced.message, 'Set scratch/beacon');
});

test('memory_set rejects a bare [iff] value and keeps Set text with structured overwrite metadata', async (t) => {
  const { store } = openStore(t);
  const session = chatSession(store, 'bare-iff');
  const set = memoryTools(store).find((tool) => tool.name === 'memory_set');
  const ctx = toolContext(session);
  const rejected = await set.execute(ctx, { scope: 'scratch', key: 'bare-iff', value: '[iff deploying staging]' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.content, /empty|rejected/i);
  assert.equal(store.listSessionMemory(session.id, 'scratch').some((row) => row.key === 'bare-iff'), false);

  const created = await set.execute(ctx, { scope: 'scratch', key: 'beacon', value: 'north beacon mark' });
  assert.equal(created.content, 'Set scratch/beacon');
  assert.equal(created.metadata.overwrote, false);
});

test('memory_set previous row is the exact namespace written in the same transaction', async (t) => {
  const { store } = openStore(t);
  const session = chatSession(store, 'namespace');
  const set = memoryTools(store).find((tool) => tool.name === 'memory_set');
  const ctx = toolContext(session);
  const spaced = 'spaced namespace schedule token=abcdefghijklmnop';
  store.agentMemory().set({
    scope: 'user.memory',
    namespace: ' default ',
    key: 'handbook.window',
    value: spaced,
    sessionId: session.id,
    userId: 'outcome-user',
    tenantId: 'outcome-tenant',
    importance: 0.5,
    confidence: 'medium',
    source: 'user_provided'
  });
  const created = readSet(await set.execute(ctx, { scope: 'user', key: 'handbook.window', value: 'plain namespace schedule' }));
  assert.equal(created.overwrote, false);
  assert.equal(Object.hasOwn(created, 'previousContent'), false);
  assert.equal(JSON.stringify(created).includes(spaced), false);
  assert.equal(JSON.stringify(created).includes('abcdefghijklmnop'), false);
  const kept = store.agentMemory().search({
    scope: 'user.memory',
    namespace: ' default ',
    key: 'handbook.window',
    sessionId: session.id,
    limit: 5
  });
  assert.equal(kept[0]?.value, spaced);

  const oldest = 'oldest handbook value past the list cap';
  readSet(await set.execute(ctx, { scope: 'user', key: 'capped.window', value: oldest }));
  for (let i = 0; i < 200; i += 1) {
    store.agentMemory().set({
      scope: 'user.memory',
      namespace: 'default',
      key: `filler-${i}`,
      value: `filler ${i} beacon`,
      sessionId: session.id,
      userId: 'outcome-user',
      tenantId: 'outcome-tenant',
      importance: 0.5,
      confidence: 'medium',
      source: 'user_provided'
    });
  }
  const replaced = readSet(await set.execute(ctx, { scope: 'user', key: 'capped.window', value: 'fresh handbook value' }));
  assert.equal(replaced.overwrote, true);
  assert.equal(replaced.previousContent, oldest);
});

test('memory_set redacts CJK credential labels in previousContent and reports one racing overwrite', async (t) => {
  const { store } = openStore(t);
  const session = chatSession(store, 'secret');
  const set = memoryTools(store).find((tool) => tool.name === 'memory_set');
  const ctx = toolContext(session);
  const secret = '维护口令：abcd1234 仅限值班';
  readSet(await set.execute(ctx, { scope: 'scratch', key: 'cred', value: secret }));
  const replaced = readSet(await set.execute(ctx, { scope: 'scratch', key: 'cred', value: 'rotated operator note' }));
  assert.equal(replaced.overwrote, true);
  assert.equal(replaced.previousContent.includes('abcd1234'), false);
  assert.match(replaced.previousContent, /REDACTED/);

  for (const [key, quotedSecret, rawVal] of [
    ['cred-quoted', '网页登录口令为 "quoted-secret-9876"', 'quoted-secret-9876'],
    ['cred-json', '{"数据库密码":"json-db-pass-4321"}', 'json-db-pass-4321']
  ]) {
    readSet(await set.execute(ctx, { scope: 'scratch', key, value: quotedSecret }));
    const next = readSet(await set.execute(ctx, { scope: 'scratch', key, value: 'cleared' }));
    assert.equal(next.overwrote, true);
    assert.equal(next.previousContent.includes(rawVal), false, key);
    assert.match(next.previousContent, /REDACTED/, key);
  }

  const [first, second] = await Promise.all([
    set.execute(ctx, { scope: 'scratch', key: 'race', value: 'value alpha beacon' }),
    set.execute(ctx, { scope: 'scratch', key: 'race', value: 'value beta beacon' })
  ]);
  const parsed = [readSet(first), readSet(second)];
  assert.equal(parsed.filter((row) => row.overwrote).length, 1);
  const winner = parsed.find((row) => row.overwrote);
  assert.ok(winner.previousContent === 'value alpha beacon' || winner.previousContent === 'value beta beacon');
  const stored = store.listSessionMemory(session.id, 'scratch').find((row) => row.key === 'race');
  assert.ok(stored.value === 'value alpha beacon' || stored.value === 'value beta beacon');
});
