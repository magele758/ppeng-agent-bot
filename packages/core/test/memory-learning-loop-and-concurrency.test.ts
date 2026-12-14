import assert from 'node:assert/strict';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { SqliteStateStore } from '../dist/storage.js';
import { createBot, setBotDefinitionOwner } from '../dist/bots/index.js';
import { BotFunctionalGroupService } from '../dist/bots/functional-groups.js';
import { createSharedMemoryPort } from '../dist/bots/shared-memory-port.js';
import { BotRoomService } from '../dist/rooms/index.js';
import { curateTaskEnd } from '../dist/memory/memory-curator.js';
import { evaluateMemoryWrite } from '../dist/memory/memory-gate.js';
import { writeMemorySettings } from '../dist/memory/memory-settings.js';
import { scheduleMemoryTurnEnd } from '../dist/memory/memory-turn-end.js';
import { gatedMemorySet, saveSemanticFact } from '../dist/memory/memory-writer.js';
import { MemoryConcurrencyConflictError, type MemoryProvider } from '../dist/memory/index.js';
import { createToolServices } from '../dist/runtime/tool-services.js';
import { createMemoryTools } from '../dist/tools/memory-tools.js';
import { waitFor } from './helpers/settle.js';

function openFixture(t: TestContext) {
  const dir = createTempDir(t, 'memory-loop-');
  const store = new SqliteStateStore(join(dir, 'state.db'));
  t.after(() => {
    try {
      store.db.close();
    } catch {
      /* already closed */
    }
  });
  return { dir, store, am: store.agentMemory() };
}

function makeToolCtx(dir: string, session: ReturnType<SqliteStateStore['createSession']>) {
  return {
    repoRoot: dir,
    stateDir: dir,
    session,
    agent: { id: session.agentId, name: session.agentId, role: 'assistant', instructions: '', capabilities: [] }
  };
}

function makeMemoryTools(store: SqliteStateStore, dir: string) {
  const services = createToolServices({
    store,
    stateDir: dir,
    resolveSkillLoad: async () => ({ error: 'unused' }),
    resolveSkillSearch: async () => ({ content: '' }),
    unblockDependentTasks: async () => {},
    spawnSubagent: async () => '',
    spawnTeammate: async () => '',
    startBackgroundJob: async () => {
      throw new Error('unused');
    }
  });
  const tools = createMemoryTools(services);
  return {
    services,
    set: tools.find((tool) => tool.name === 'memory_set')!,
    get: tools.find((tool) => tool.name === 'memory_get')!,
    del: tools.find((tool) => tool.name === 'memory_delete')!
  };
}

test('AgentMemoryStore satisfies MemoryProvider contract end-to-end [AC:memory-components-upgrade#AC-7]', (t) => {
  const { am } = openFixture(t);
  const provider: MemoryProvider = am;

  const created = provider.set({
    scope: 'user.memory',
    namespace: 'rules',
    key: 'deploy.order',
    value: 'Run schema migrations before shifting traffic',
    userId: 'u-contract',
    tenantId: 't-contract',
    importance: 0.8,
    source: 'user_explicit',
    confidence: 'medium',
    verificationState: 'unverified',
    verificationEvidence: 'Drafted from initial deploy notes',
    tier: 'index',
    sourceRefs: [{ sessionId: 's1', messageId: 'm1', seq: 1 }]
  });

  assert.equal(created.verificationState, 'unverified');
  assert.equal(created.verificationEvidence, 'Drafted from initial deploy notes');
  assert.equal(created.tier, 'index');
  assert.deepEqual(created.sourceRefs, [{ sessionId: 's1', messageId: 'm1', seq: 1 }]);

  const byId = provider.getEntryById(created.id);
  assert.equal(byId?.verificationState, 'unverified');
  assert.equal(byId?.tier, 'index');

  const byKey = provider.get({
    scope: 'user.memory',
    namespace: 'rules',
    key: 'deploy.order',
    userId: 'u-contract',
    tenantId: 't-contract'
  });
  assert.equal(byKey?.id, created.id);
  assert.equal(byKey?.accessCount, 1);
  assert.equal(byKey?.verificationEvidence, 'Drafted from initial deploy notes');

  const searched = provider.search({ scope: 'user.memory', userId: 'u-contract' });
  assert.equal(searched.length, 1);
  assert.equal(searched[0]?.tier, 'index');

  // Sibling row must remain unaffected by revise/deprecate on created.id
  const sibling = provider.set({
    scope: 'user.memory',
    namespace: 'rules',
    key: 'keep.sibling',
    value: 'Always verify rollback script before release',
    userId: 'u-contract',
    tenantId: 't-contract',
    tier: 'core'
  });

  // Revise entry: updates value/meta/confidence, merges sourceRefs, records revision, clears stale embedding
  am.putEmbedding(created.id, [0.25, 0.75], 'mock-embed');
  assert.deepEqual(am.getEmbedding(created.id), [0.25, 0.75]);

  const revised = provider.reviseEntry(created.id, {
    value: 'Always run schema migrations and smoke tests before shifting traffic',
    source: 'daydream',
    confidence: 'high',
    verificationState: 'verified',
    verificationEvidence: 'Verified in staging release #108',
    tier: 'core',
    sourceRefs: [{ sessionId: 's2', messageId: 'm9', seq: 9 }],
    reason: 'Confirmed during release review'
  });

  assert.ok(revised);
  assert.equal(revised.value, 'Always run schema migrations and smoke tests before shifting traffic');
  assert.equal(revised.confidence, 'high');
  assert.equal(revised.source, 'daydream');
  assert.equal(revised.verificationState, 'verified');
  assert.equal(revised.verificationEvidence, 'Verified in staging release #108');
  assert.equal(revised.tier, 'core');
  assert.equal(revised.sourceRefs?.length, 2);
  assert.equal(am.getEmbedding(created.id), null);
  assert.equal(provider.reviseEntry('amem_missing', { value: 'noop' }), null);

  const revsAfterRevise = am.revisions(created.id);
  assert.equal(revsAfterRevise.length, 1);
  assert.equal(revsAfterRevise[0]?.value, 'Run schema migrations before shifting traffic');
  assert.equal(revsAfterRevise[0]?.reason, 'Confirmed during release review');

  // Deprecate entry: records deprecated audit revision and removes active entry without breaking sibling
  am.putEmbedding(created.id, [0.5, 0.5], 'mock-embed');
  assert.equal(provider.deprecateEntry(created.id, 'Superseded by zero-downtime pipeline'), true);
  assert.equal(provider.deprecateEntry(created.id, 'Repeat'), false);
  assert.equal(provider.getEntryById(created.id), null);
  assert.equal(am.getEmbedding(created.id), null);

  const revsAfterDeprecate = am.revisions(created.id);
  assert.equal(revsAfterDeprecate[0]?.deprecated, true);
  assert.equal(revsAfterDeprecate[0]?.reason, 'Superseded by zero-downtime pipeline');
  assert.equal(revsAfterDeprecate[0]?.value, revised.value);

  const remaining = provider.search({ scope: 'user.memory', userId: 'u-contract' });
  assert.deepEqual(remaining.map((r) => r.id), [sibling.id]);

  // delete() removes both main row and meta row
  provider.delete(sibling.id);
  assert.equal(provider.getEntryById(sibling.id), null);

  // User profile contract methods
  const profile = provider.upsertUserProfile({
    userId: 'u-contract',
    displayName: 'Contract Owner',
    bio: 'Staff Engineer',
    facts: ['Uses pnpm'],
    preferences: ['Concise answers']
  });
  assert.equal(profile.displayName, 'Contract Owner');
  assert.deepEqual(provider.getUserProfile('u-contract')?.preferences, ['Concise answers']);
});

test('verificationState lifecycle (unverified -> verified -> refuted) with evidence across tool and writer [AC:memory-components-upgrade#AC-5]', async (t) => {
  const { dir, store, am } = openFixture(t);
  const { set } = makeMemoryTools(store, dir);
  const session = store.createSession({
    title: 'learning-loop',
    mode: 'chat',
    agentId: 'general',
    metadata: { userId: 'u-loop', tenantId: 't-loop' }
  });
  const ctx = makeToolCtx(dir, session);

  // 1. Hypothesis (unverified)
  const step1 = await set.execute(ctx, {
    scope: 'user',
    namespace: 'strategies',
    key: 'db.pool',
    value: 'Increasing DB connection pool size above 20 may eliminate staging timeouts',
    verification_state: 'unverified',
    verification_evidence: 'Observed one timeout spike under 15 concurrent jobs'
  });
  assert.equal(step1.ok, true);
  const t1 = step1.metadata?.updatedAt as string;
  assert.ok(t1);
  let row = am.findExact({
    scope: 'user.memory',
    namespace: 'strategies',
    key: 'db.pool',
    userId: 'u-loop',
    tenantId: 't-loop',
    sessionId: session.id
  });
  assert.equal(row?.verificationState, 'unverified');
  assert.equal(row?.verificationEvidence, 'Observed one timeout spike under 15 concurrent jobs');

  // 2. Promote to verified with evidence and optimistic guard
  const step2 = await set.execute(ctx, {
    scope: 'user',
    namespace: 'strategies',
    key: 'db.pool',
    value: 'Pool size 25 eliminates staging timeouts under 15 concurrent jobs',
    verification_state: 'verified',
    verification_evidence: 'Load test #12 passed 0/500 timeouts with pool=25',
    expected_updated_at: t1
  });
  assert.equal(step2.ok, true);
  const t2 = step2.metadata?.updatedAt as string;
  assert.ok(t2 && t2 !== t1);
  row = am.getEntryById(row!.id);
  assert.equal(row?.verificationState, 'verified');
  assert.equal(row?.verificationEvidence, 'Load test #12 passed 0/500 timeouts with pool=25');

  // 3. Refute with counter-evidence
  const step3 = await set.execute(ctx, {
    scope: 'user',
    namespace: 'strategies',
    key: 'db.pool',
    value: 'Pool size 25 was not the root cause; stale DNS cache caused the timeouts',
    verification_state: 'refuted',
    verification_evidence: 'Reproduced timeout at pool=50; fixed permanently after DNS TTL tuning',
    expected_updated_at: t2
  });
  assert.equal(step3.ok, true);
  row = am.getEntryById(row!.id);
  assert.equal(row?.verificationState, 'refuted');
  assert.equal(row?.verificationEvidence, 'Reproduced timeout at pool=50; fixed permanently after DNS TTL tuning');

  // Validation checks on verification_state / verification_evidence
  const badState = await set.execute(ctx, {
    scope: 'user',
    key: 'db.bad',
    value: 'Substantive deploy note',
    verification_state: 'confirmed' as 'verified'
  });
  assert.equal(badState.ok, false);
  const longEvidence = await set.execute(ctx, {
    scope: 'user',
    key: 'db.long',
    value: 'Substantive deploy note',
    verification_evidence: 'x'.repeat(401)
  });
  assert.equal(longEvidence.ok, false);

  // gatedMemorySet and saveSemanticFact thread verification fields
  const gated = gatedMemorySet(am, {
    scope: 'user.memory',
    namespace: 'strategies',
    key: 'task:retry',
    value: '避坑规则：重试幂等接口前必须检查幂等键是否已落库',
    userId: 'u-loop',
    tenantId: 't-loop',
    kind: 'task',
    toolsUsed: [],
    minTaskTools: 3,
    steeringMode: 'light',
    verificationState: 'verified',
    verificationEvidence: '在回放压测中验证通过'
  });
  assert.equal(gated.ok, true);
  assert.equal(gated.entry?.verificationState, 'verified');
  assert.equal(gated.entry?.verificationEvidence, '在回放压测中验证通过');

  const semantic = saveSemanticFact(am, {
    userId: 'u-loop',
    tenantId: 't-loop',
    category: 'fact',
    content: '生产环境灰度发布必须先验证健康检查探针',
    steeringMode: 'light',
    verificationState: 'verified',
    verificationEvidence: '连续两次上线演练确认'
  });
  assert.ok(semantic);
  const savedSemantic = am.getEntryById(semantic.id);
  assert.equal(savedSemantic?.verificationState, 'verified');
  assert.equal(savedSemantic?.verificationEvidence, '连续两次上线演练确认');
});

test('light steering relaxes rigid minTaskTools for substantive rules while hard guardrails block secrets, temp instructions, and suppressions in all modes [AC:memory-components-upgrade#AC-5]', async (t) => {
  const { store, am } = openFixture(t);
  const strategy = '避坑规则：修改 SQLite schema 前必须在 SAVEPOINT 之外执行建表语句，避免回滚破坏缓存标志';

  // Rigid tool cutoff blocks in strict/auto when toolsUsed < minTaskTools, but light allows substantive strategy
  const strictGate = evaluateMemoryWrite({
    value: strategy,
    taskContent: strategy,
    kind: 'task',
    toolsUsed: [],
    minTaskTools: 3,
    steeringMode: 'strict',
    verificationState: 'verified'
  });
  assert.equal(strictGate.allow, false);
  assert.equal(strictGate.reason, 'shallow_execution');

  const lightGate = evaluateMemoryWrite({
    value: strategy,
    taskContent: strategy,
    kind: 'task',
    toolsUsed: [],
    minTaskTools: 3,
    steeringMode: 'light',
    verificationState: 'verified'
  });
  assert.equal(lightGate.allow, true);

  // Chitchat and low-value noise stay blocked even in light mode
  assert.equal(
    evaluateMemoryWrite({ value: '你好', kind: 'task', toolsUsed: [], steeringMode: 'light' }).allow,
    false
  );
  assert.equal(
    evaluateMemoryWrite({ value: '测试一下', kind: 'task', toolsUsed: [], steeringMode: 'light' }).allow,
    false
  );

  // Hard safety guardrails stay unconditionally enforced in ALL steering modes
  const secretSamples = [
    '记住生产密钥 sk-ant-api03-1234567890abcdefghijklmnop',
    'GitHub token ghp_1234567890abcdefghijklmnopqrstuv',
    'API_KEY=real_prod_secret_987654321',
    '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC',
    '生产数据库密钥：prod-secret-987654321'
  ];
  const tempSamples = [
    '仅限这次任务使用 JSON 输出，不要保存为长期习惯',
    'For this task only, reply in Japanese and do not remember this preference'
  ];

  for (const mode of ['auto', 'light', 'strict'] as const) {
    for (const secret of secretSamples) {
      const res = evaluateMemoryWrite({
        value: secret,
        kind: 'semantic',
        steeringMode: mode,
        verificationState: 'verified'
      });
      assert.equal(res.allow, false, `secret should be blocked in ${mode}: ${secret}`);
      assert.equal(res.reason, 'secret_credential');
    }
    for (const temp of tempSamples) {
      const res = evaluateMemoryWrite({
        value: temp,
        kind: 'semantic',
        steeringMode: mode,
        verificationState: 'verified'
      });
      assert.equal(res.allow, false, `temp instruction should be blocked in ${mode}: ${temp}`);
      assert.equal(res.reason, 'temporary_instruction');
    }
    assert.equal(
      evaluateMemoryWrite({
        value: '[系统] spawn_subagent 返回了内部模板消息',
        kind: 'semantic',
        steeringMode: mode
      }).reason,
      'system_template'
    );
    assert.equal(
      evaluateMemoryWrite({
        value: '记录 <invoke name="bash">echo hi</invoke> 策略',
        kind: 'semantic',
        steeringMode: mode
      }).reason,
      'tool_call_leak'
    );
  }

  // Curator & turn-end respect light steeringMode without relaxing safety or deletion suppression
  const obsLight = am.insertObservation({
    kind: 'task_end',
    sessionId: 's-light',
    userId: 'u-steer',
    tenantId: 't-steer',
    taskContent: strategy,
    rawSummary: strategy,
    outcome: 'success',
    toolsUsed: [],
    gate: 'pending'
  });
  const writtenLightId = await curateTaskEnd(am, obsLight, { minTaskTools: 3, steeringMode: 'light' });
  assert.ok(writtenLightId);
  assert.equal(am.getObservation(obsLight.id)?.gate, 'accepted');

  // Same observation rejected under strict mode
  const obsStrict = am.insertObservation({
    kind: 'task_end',
    sessionId: 's-strict',
    userId: 'u-steer',
    tenantId: 't-steer',
    taskContent: strategy,
    rawSummary: strategy,
    outcome: 'success',
    toolsUsed: [],
    gate: 'pending'
  });
  assert.equal(await curateTaskEnd(am, obsStrict, { minTaskTools: 3, steeringMode: 'strict' }), '');
  assert.equal(am.getObservation(obsStrict.id)?.gate, 'rejected');

  // Deletion suppression remains enforced in light mode
  am.deleteAndSuppress(writtenLightId);
  const suppressedGated = gatedMemorySet(am, {
    scope: 'user.memory',
    namespace: 'episodic',
    key: 'task:retry-suppressed',
    value: strategy,
    userId: 'u-steer',
    tenantId: 't-steer',
    kind: 'task',
    toolsUsed: [],
    minTaskTools: 3,
    steeringMode: 'light'
  });
  assert.equal(suppressedGated.ok, false);
  assert.equal(suppressedGated.reason, 'user_deleted');

  // scheduleMemoryTurnEnd passes settings.steeringMode into curator
  writeMemorySettings(store, {
    curatorMode: 'inline',
    dialogueExtract: false,
    dreamerEnabled: false,
    steeringMode: 'light',
    minTaskTools: 3
  });
  const turnSession = store.createSession({
    title: 'turn-light',
    mode: 'chat',
    agentId: 'general',
    metadata: { userId: 'u-turn-light', tenantId: 't-steer' }
  });
  const turnRule = '避坑策略：部署灰度前必须先核对数据库迁移版本与回滚脚本文档';
  scheduleMemoryTurnEnd({
    store: am,
    settingsStore: store,
    session: turnSession,
    messages: [
      {
        id: 'm-user-light',
        sessionId: turnSession.id,
        role: 'user',
        parts: [{ type: 'text', text: turnRule }],
        createdAt: '2026-12-14T00:00:00.000Z'
      }
    ],
    assistantText: turnRule,
    agentId: 'general',
    outcome: 'success'
  });
  const curatedObs = await waitFor(() => {
    const row = am.listObservations({ sessionId: turnSession.id, limit: 5 }).find((o) => o.gate !== 'pending');
    return row ?? null;
  });
  assert.equal(curatedObs.gate, 'accepted');
  assert.ok(curatedObs.writtenMemoryId);
});

test('setIfUnchanged and memory_set detect optimistic concurrency conflicts instead of clobbering [AC:memory-components-upgrade#AC-6]', async (t) => {
  const { dir, store, am } = openFixture(t);
  const identity = {
    scope: 'user.memory' as const,
    namespace: 'shared',
    key: 'release.policy',
    userId: 'u-occ',
    tenantId: 't-occ'
  };

  // Initial write
  const v1 = am.setIfUnchanged({ ...identity, value: 'v1: release on Thursdays' });
  assert.equal(v1.ok, true);
  assert.ok(v1.entry);
  const t0 = v1.entry.updatedAt;

  // Writer A updates using fresh t0
  const writeA = am.setIfUnchanged({
    ...identity,
    value: 'v2-A: release on Tuesdays with canary',
    expectedUpdatedAt: t0
  });
  assert.equal(writeA.ok, true);
  assert.equal(writeA.conflict, false);
  assert.ok(writeA.entry);
  assert.notEqual(writeA.entry.updatedAt, t0);

  // Writer B attempts update with stale t0 -> conflict without clobbering
  const writeB = am.setIfUnchanged({
    ...identity,
    value: 'v2-B: release on Fridays',
    expectedUpdatedAt: t0
  });
  assert.equal(writeB.ok, false);
  assert.equal(writeB.conflict, true);
  assert.equal(writeB.currentUpdatedAt, writeA.entry.updatedAt);
  assert.equal(writeB.entry?.value, 'v2-A: release on Tuesdays with canary');
  assert.equal(am.findExact(identity)?.value, 'v2-A: release on Tuesdays with canary');

  // Direct set() with stale expectedUpdatedAt throws MemoryConcurrencyConflictError
  assert.throws(
    () =>
      am.set({
        ...identity,
        value: 'v2-C: overwrite attempt',
        expectedUpdatedAt: t0
      }),
    (error: unknown) =>
      error instanceof MemoryConcurrencyConflictError &&
      error.code === 'MEMORY_CONCURRENCY_CONFLICT' &&
      error.expectedUpdatedAt === t0 &&
      error.currentUpdatedAt === writeA.entry!.updatedAt
  );
  assert.equal(am.findExact(identity)?.value, 'v2-A: release on Tuesdays with canary');

  // Writer B re-reads currentUpdatedAt and retries -> succeeds
  const retryB = am.setIfUnchanged({
    ...identity,
    value: 'v3-merged: release on Tuesdays or Fridays with canary',
    expectedUpdatedAt: writeB.currentUpdatedAt
  });
  assert.equal(retryB.ok, true);
  assert.equal(am.findExact(identity)?.value, 'v3-merged: release on Tuesdays or Fridays with canary');

  // Tool-level CONCURRENCY_CONFLICT response via memory_set
  const { set } = makeMemoryTools(store, dir);
  const session = store.createSession({
    title: 'occ-tool',
    mode: 'chat',
    agentId: 'general',
    metadata: { userId: 'u-occ-tool', tenantId: 't-occ' }
  });
  const ctx = makeToolCtx(dir, session);
  const first = await set.execute(ctx, {
    scope: 'user',
    key: 'playbook',
    value: 'step 1: run health checks before deploy'
  });
  assert.equal(first.ok, true);
  const firstUpdatedAt = first.metadata?.updatedAt as string;
  assert.ok(firstUpdatedAt);

  const second = await set.execute(ctx, {
    scope: 'user',
    key: 'playbook',
    value: 'step 1: run health checks and schema checks before deploy',
    expected_updated_at: firstUpdatedAt
  });
  assert.equal(second.ok, true);
  const secondUpdatedAt = second.metadata?.updatedAt as string;
  assert.ok(secondUpdatedAt && secondUpdatedAt !== firstUpdatedAt);

  const stale = await set.execute(ctx, {
    scope: 'user',
    key: 'playbook',
    value: 'stale writer overwrite attempt',
    expected_updated_at: firstUpdatedAt
  });
  assert.equal(stale.ok, false);
  const conflictPayload = JSON.parse(stale.content);
  assert.equal(conflictPayload.error_code, 'CONCURRENCY_CONFLICT');
  assert.equal(conflictPayload.currentUpdatedAt, secondUpdatedAt);
  assert.equal(conflictPayload.expectedUpdatedAt, firstUpdatedAt);
  const persisted = am.findExact({
    scope: 'user.memory',
    namespace: 'default',
    key: 'playbook',
    userId: 'u-occ-tool',
    tenantId: 't-occ',
    sessionId: session.id
  });
  assert.equal(persisted?.value, 'step 1: run health checks and schema checks before deploy');
});

test('SharedMemoryPort.patchKey and deleteKey preserve sibling keys under concurrent writes [AC:memory-components-upgrade#AC-6]', async (t) => {
  const { store } = openFixture(t);
  const facade = {
    store,
    runImageRetention: async () => {},
    wakeAllAutonomousSessions: () => {},
    wakeAgentSessions: () => {}
  };
  const alpha = createBot(facade, { name: 'Alpha' });
  const beta = createBot(facade, { name: 'Beta' });
  const principal = { userId: 'shared-owner' };
  for (const bot of [alpha, beta]) {
    store.updateSession(bot.canonicalSessionId, {
      metadata: { ...store.getSession(bot.canonicalSessionId)!.metadata, ...principal }
    });
    setBotDefinitionOwner(store, bot.id, principal);
  }

  const groups = new BotFunctionalGroupService(store);
  const rooms = new BotRoomService({
    store,
    createChatSession: () => {
      throw new Error('unused');
    },
    runSession: async () => {},
    cancelSession: () => {}
  });
  const port = createSharedMemoryPort(groups);
  const group = groups.create(principal, 'Ops');
  groups.move(principal, alpha.id, group.id);
  const room = rooms.create(principal, { title: 'Incident', botIds: [alpha.id, beta.id] });

  port.set(principal, { scope: 'global' }, { baseline: 'preserved' });
  port.set(principal, { scope: 'group', id: group.id }, { owner: 'ops-team' });

  // Concurrent per-key patches across distinct keys must never clobber siblings
  const keys = Array.from({ length: 12 }, (_, i) => `worker_${i}`);
  await Promise.all(
    keys.map(
      (key, idx) =>
        new Promise<void>((resolve) => {
          queueMicrotask(() => {
            port.patchKey(principal, { scope: 'global' }, key, `val_${idx}`);
            port.patchKey(principal, { scope: 'group', id: group.id }, key, `gval_${idx}`);
            port.patchKey(principal, { scope: 'room', id: room.id }, key, `rval_${idx}`);
            resolve();
          });
        })
    )
  );

  const globalEntries = port.get(principal, { scope: 'global' });
  assert.equal(globalEntries.baseline, 'preserved');
  for (let i = 0; i < keys.length; i += 1) {
    assert.equal(globalEntries[`worker_${i}`], `val_${i}`);
  }
  const groupEntries = port.get(principal, { scope: 'group', id: group.id });
  assert.equal(groupEntries.owner, 'ops-team');
  assert.equal(Object.keys(groupEntries).length, keys.length + 1);
  const roomEntries = port.get(principal, { scope: 'room', id: room.id });
  assert.equal(Object.keys(roomEntries).length, keys.length);

  // deleteKey removes only the targeted key and keeps all siblings intact
  const afterDelete = port.deleteKey!(principal, { scope: 'global' }, 'worker_0');
  assert.equal(Object.hasOwn(afterDelete, 'worker_0'), false);
  assert.equal(afterDelete.baseline, 'preserved');
  assert.equal(afterDelete.worker_1, 'val_1');

  // Validation and principal isolation
  assert.throws(() => port.patchKey(principal, { scope: 'global' }, '__proto__', 'evil'));
  assert.throws(() => port.patchKey({ userId: 'stranger' }, { scope: 'group', id: group.id }, 'k', 'v'));
});

test('memory_delete deletes own user/project/team memory and rejects cross-user, cross-tenant, cross-bot, and subagent deletes [AC:memory-components-upgrade#AC-2]', async (t) => {
  const { dir, store, am } = openFixture(t);
  const { set, del } = makeMemoryTools(store, dir);

  const now = new Date().toISOString();
  store.createBot({
    id: 'bot-alpha',
    name: 'Alpha',
    title: 'Alpha',
    description: '',
    agentId: 'bot-alpha',
    canonicalSessionId: 'canon-alpha',
    hidden: false,
    createdAt: now,
    updatedAt: now
  });
  store.createBot({
    id: 'bot-beta',
    name: 'Beta',
    title: 'Beta',
    description: '',
    agentId: 'bot-beta',
    canonicalSessionId: 'canon-beta',
    hidden: false,
    createdAt: now,
    updatedAt: now
  });

  const aliceS1 = store.createSession({
    title: 'alice-s1',
    mode: 'chat',
    agentId: 'general',
    metadata: { userId: 'alice', tenantId: 't1' }
  });
  const aliceS2 = store.createSession({
    title: 'alice-s2',
    mode: 'chat',
    agentId: 'general',
    metadata: { userId: 'alice', tenantId: 't1' }
  });
  const aliceTenant2 = store.createSession({
    title: 'alice-t2',
    mode: 'chat',
    agentId: 'general',
    metadata: { userId: 'alice', tenantId: 't2' }
  });
  const bobS1 = store.createSession({
    title: 'bob-s1',
    mode: 'chat',
    agentId: 'general',
    metadata: { userId: 'bob', tenantId: 't1' }
  });
  const botAlphaS = store.createSession({
    title: 'alpha',
    mode: 'chat',
    agentId: 'bot-alpha',
    metadata: { botId: 'bot-alpha', userId: 'alice', tenantId: 't1' }
  });
  const botBetaS = store.createSession({
    title: 'beta',
    mode: 'chat',
    agentId: 'bot-beta',
    metadata: { botId: 'bot-beta', userId: 'alice', tenantId: 't1' }
  });
  const botSubagent = store.createSession({
    title: 'alpha-subagent',
    mode: 'subagent',
    agentId: 'researcher',
    parentSessionId: botAlphaS.id,
    metadata: { botId: 'bot-alpha', userId: 'alice', tenantId: 't1', parentSessionId: botAlphaS.id }
  });
  const plainSubagent = store.createSession({
    title: 'alice-subagent',
    mode: 'subagent',
    agentId: 'researcher',
    parentSessionId: aliceS1.id,
    metadata: { userId: 'alice', tenantId: 't1', parentSessionId: aliceS1.id }
  });

  // Seed memories for Alice (user, project, team, custom namespace) and Bot Alpha
  assert.equal(
    (await set.execute(makeToolCtx(dir, aliceS1), { scope: 'user', key: 'pref.editor', value: 'Prefer Neovim keybindings' })).ok,
    true
  );
  assert.equal(
    (
      await set.execute(makeToolCtx(dir, aliceS1), {
        scope: 'user',
        namespace: 'custom',
        key: 'pref.custom',
        value: 'Use concise changelog format'
      })
    ).ok,
    true
  );
  assert.equal(
    (await set.execute(makeToolCtx(dir, aliceS1), { scope: 'project', key: 'deploy.branch', value: 'Main branch releases on Tuesdays' })).ok,
    true
  );
  assert.equal(
    (await set.execute(makeToolCtx(dir, aliceS1), { scope: 'team', key: 'oncall.window', value: 'Oncall rotation starts Mondays 09:00' })).ok,
    true
  );
  assert.equal(
    (await set.execute(makeToolCtx(dir, botAlphaS), { scope: 'user', key: 'alpha.rule', value: 'Alpha bot checks staging logs first' })).ok,
    true
  );

  // Cross-user delete must fail and preserve Alice's rows
  assert.equal((await del.execute(makeToolCtx(dir, bobS1), { scope: 'user', key: 'pref.editor' })).ok, false);
  assert.equal((await del.execute(makeToolCtx(dir, bobS1), { scope: 'project', key: 'deploy.branch' })).ok, false);
  assert.equal(am.search({ scope: 'user.memory', userId: 'alice', key: 'pref.editor' }).length, 1);
  assert.equal(am.search({ scope: 'project.memory', userId: 'alice', key: 'deploy.branch' }).length, 1);

  // Cross-tenant delete must fail and preserve tenant t1 row
  assert.equal((await del.execute(makeToolCtx(dir, aliceTenant2), { scope: 'user', key: 'pref.editor' })).ok, false);
  assert.equal(am.search({ scope: 'user.memory', userId: 'alice', tenantId: 't1', key: 'pref.editor' }).length, 1);

  // Cross-bot and bot/shared boundary deletes must fail
  assert.equal((await del.execute(makeToolCtx(dir, botBetaS), { scope: 'user', key: 'alpha.rule' })).ok, false);
  assert.equal((await del.execute(makeToolCtx(dir, aliceS1), { scope: 'user', key: 'alpha.rule' })).ok, false);
  assert.equal((await del.execute(makeToolCtx(dir, botAlphaS), { scope: 'user', key: 'pref.editor' })).ok, false);
  assert.equal(am.search({ scope: 'user.memory', userId: 'alice', agentId: 'bot-alpha', key: 'alpha.rule' }).length, 1);
  assert.equal(am.search({ scope: 'user.memory', userId: 'alice', agentUnscoped: true, key: 'pref.editor' }).length, 1);

  // Subagents (both bot subagent and plain subagent) MUST be blocked from deleting long-term memories
  const subBotDel = await del.execute(makeToolCtx(dir, botSubagent), { scope: 'user', key: 'alpha.rule' });
  assert.equal(subBotDel.ok, false);
  assert.match(subBotDel.content, /subagent/i);
  assert.equal(am.search({ scope: 'user.memory', userId: 'alice', agentId: 'bot-alpha', key: 'alpha.rule' }).length, 1);

  const subPlainDel = await del.execute(makeToolCtx(dir, plainSubagent), { scope: 'project', key: 'deploy.branch' });
  assert.equal(subPlainDel.ok, false);
  assert.match(subPlainDel.content, /subagent/i);
  assert.equal(am.search({ scope: 'project.memory', userId: 'alice', key: 'deploy.branch' }).length, 1);

  // Owner deletes own user (cross-session + custom namespace), project, and team memories
  assert.equal((await del.execute(makeToolCtx(dir, aliceS2), { scope: 'user', key: 'pref.editor' })).ok, true);
  assert.equal(am.search({ scope: 'user.memory', userId: 'alice', agentUnscoped: true, key: 'pref.editor' }).length, 0);

  // Wrong namespace does not delete custom namespace entry
  assert.equal((await del.execute(makeToolCtx(dir, aliceS2), { scope: 'user', key: 'pref.custom' })).ok, false);
  assert.equal(
    (await del.execute(makeToolCtx(dir, aliceS2), { scope: 'user', namespace: 'custom', key: 'pref.custom' })).ok,
    true
  );
  assert.equal(am.search({ scope: 'user.memory', userId: 'alice', namespace: 'custom', key: 'pref.custom' }).length, 0);

  assert.equal((await del.execute(makeToolCtx(dir, aliceS2), { scope: 'project', key: 'deploy.branch' })).ok, true);
  assert.equal(am.search({ scope: 'project.memory', userId: 'alice', key: 'deploy.branch' }).length, 0);

  assert.equal((await del.execute(makeToolCtx(dir, aliceS2), { scope: 'team', key: 'oncall.window' })).ok, true);
  assert.equal(am.search({ scope: 'team.memory', userId: 'alice', key: 'oncall.window' }).length, 0);

  // Bot Alpha deletes its own memory
  assert.equal((await del.execute(makeToolCtx(dir, botAlphaS), { scope: 'user', key: 'alpha.rule' })).ok, true);
  assert.equal(am.search({ scope: 'user.memory', userId: 'alice', agentId: 'bot-alpha', key: 'alpha.rule' }).length, 0);
});
