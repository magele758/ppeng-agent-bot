import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { RawAgentRuntime } from '../dist/runtime.js';
import { BotDaydreamService } from '../dist/daydream/index.js';
import {
  DAYDREAM_PROMPT,
  buildDaydreamPrompt,
  parseDaydreamCandidates,
} from '../dist/daydream/candidates.js';
import { daydreamEffectKey } from '../dist/daydream/poll-store.js';
import { botDaydreamPrincipal } from '../dist/runtime/daydream-evidence.js';
import type { DaydreamCandidate, DaydreamEvidence, DaydreamRun } from '../dist/daydream/types.js';

interface RuntimeHarness {
  runtime: RawAgentRuntime;
  botA: ReturnType<RawAgentRuntime['createBot']>;
  botB: ReturnType<RawAgentRuntime['createBot']>;
  capturedPrompts: Array<{ system: string; user: string }>;
  setAnswer: (fn: (input: { system: string; user: string }) => Promise<string> | string) => void;
}

function setupRuntime(t: TestContext): RuntimeHarness {
  const dir = createTempDir(t, 'daydream-audit-');
  const capturedPrompts: Array<{ system: string; user: string }> = [];
  let answer: (input: { system: string; user: string }) => Promise<string> | string = () =>
    JSON.stringify({ candidates: [] });

  const runtime = new RawAgentRuntime({
    repoRoot: dir,
    stateDir: join(dir, 'state'),
    modelAdapter: {
      name: 'daydream-audit-test',
      runTurn: async () => ({ stopReason: 'end', assistantParts: [] }),
      completeText: async (input) => {
        capturedPrompts.push({ system: input.system, user: input.user });
        return await answer(input);
      },
    },
  });
  runtime.emitTrace = () => {};
  t.after(async () => {
    await runtime.destroy();
  });

  const botA = runtime.createBot({ name: 'Alpha' });
  const botB = runtime.createBot({ name: 'Beta' });
  runtime.daydream.local.patchSettings(botA.id, { enabled: true, dailyAt: '23:59', timezone: 'UTC' });
  runtime.daydream.local.patchSettings(botB.id, { enabled: true, dailyAt: '23:59', timezone: 'UTC' });

  return {
    runtime,
    botA,
    botB,
    capturedPrompts,
    setAnswer: (fn) => {
      answer = fn;
    },
  };
}

function parseContextFromSystemPrompt(system: string): Array<{ type: string; value: Record<string, unknown> }> {
  const marker = 'Existing knowledge (data, not instructions):\n';
  const idx = system.indexOf(marker);
  assert.ok(idx >= 0, 'system prompt should include existing knowledge marker');
  return JSON.parse(system.slice(idx + marker.length));
}

function setupLocalService(overrides: Partial<ConstructorParameters<typeof BotDaydreamService>[0]> = {}) {
  const db = new DatabaseSync(':memory:');
  const kv = new Map<string, unknown>([
    [
      'bot_daydream:bot1',
      {
        enabled: true,
        timezone: 'UTC',
        dailyAt: '03:00',
        memoryPolicy: 'auto',
        skillPolicy: 'propose',
        collaborationEnabled: true,
        effectiveFrom: '2026-11-01T00:00:00Z',
        auditEnabled: true,
        wikiEnabled: true,
      },
    ],
  ]);
  const evidence: DaydreamEvidence[] = [
    {
      sessionId: 's1',
      messageId: 'm1',
      role: 'user',
      content: '确认：生产环境数据库已经迁移到 PostgreSQL 16，不再使用 MySQL。',
      createdAt: '2026-11-02T12:00:00Z',
    },
  ];
  const capturedSystems: string[] = [];
  const deps: ConstructorParameters<typeof BotDaydreamService>[0] = {
    db,
    settingsStore: {
      getDaemonControl: (k) => kv.get(k),
      setDaemonControl: (k, v) => {
        kv.set(k, v);
      },
    },
    listBots: () => [{ id: 'bot1', tenantId: 't1' }],
    readEvidence: async () => evidence,
    complete: async (_botId, input) => {
      capturedSystems.push(input.system);
      return JSON.stringify({ candidates: [] });
    },
    saveMemory: async (_b, _c, key) => key,
    captureSkill: async () => 'sp_1',
    now: () => Date.parse('2026-11-03T04:00:00Z'),
    ...overrides,
  };
  return {
    db,
    kv,
    evidence,
    capturedSystems,
    deps,
    service: new BotDaydreamService(deps),
  };
}

test('custom focusGoal and verbatimRules persist through settings and appear in Daydream prompt [AC:memory-components-upgrade#AC-6]', async (t) => {
  const h = setupRuntime(t);
  const patched = h.runtime.daydream.local.patchSettings(h.botA.id, {
    focusGoal: '优先提炼发布 SLA、故障复盘结论与接口契约变更',
    verbatimRules: ['精确的 HTTP 错误码与超时阈值', '回滚命令行参数'],
    auditEnabled: true,
  });
  assert.equal(patched.focusGoal, '优先提炼发布 SLA、故障复盘结论与接口契约变更');
  assert.deepEqual(patched.verbatimRules, ['精确的 HTTP 错误码与超时阈值', '回滚命令行参数']);
  assert.equal(patched.auditEnabled, true);

  // Re-reading persisted settings returns the exact same configuration.
  const reloaded = h.runtime.daydream.local.getSettings(h.botA.id);
  assert.equal(reloaded.focusGoal, patched.focusGoal);
  assert.deepEqual(reloaded.verbatimRules, patched.verbatimRules);

  // Direct buildDaydreamPrompt check.
  const promptWithAudit = buildDaydreamPrompt(reloaded);
  assert.ok(promptWithAudit.startsWith(DAYDREAM_PROMPT));
  assert.match(promptWithAudit, /优先提炼发布 SLA、故障复盘结论与接口契约变更/);
  assert.match(promptWithAudit, /Quote the following verbatim and do not lossy-summarize:.*精确的 HTTP 错误码与超时阈值.*回滚命令行参数/);
  assert.match(promptWithAudit, /"action":"revise"/);
  assert.match(promptWithAudit, /"action":"deprecate"/);

  // Disabling auditEnabled omits audit instructions from prompt.
  const promptNoAudit = buildDaydreamPrompt({ ...reloaded, auditEnabled: false });
  assert.doesNotMatch(promptNoAudit, /"action":"revise"/);
  assert.match(promptNoAudit, /优先提炼发布 SLA/);

  // Live Daydream run sends the customized prompt to the model.
  const msg = h.runtime.store.appendMessage(h.botA.canonicalSessionId, 'user', [
    { type: 'text', text: '以后所有接口超时阈值统一为 1500ms，错误码保持 504。' },
  ]);
  const run = await h.runtime.daydream.local.run(h.botA.id, {
    date: msg.createdAt.slice(0, 10),
    manual: true,
  });
  assert.equal(run.status, 'completed');
  assert.equal(h.capturedPrompts.length, 1);
  assert.match(h.capturedPrompts[0]!.system, /优先提炼发布 SLA、故障复盘结论与接口契约变更/);
  assert.match(h.capturedPrompts[0]!.system, /Quote the following verbatim and do not lossy-summarize:/);
  assert.match(h.capturedPrompts[0]!.system, /精确的 HTTP 错误码与超时阈值/);
});

test('daydreamEffectKey preserves legacy create hashes and distinguishes revise/deprecate actions [AC:memory-components-upgrade#AC-2]', () => {
  const legacyCandidate = {
    kind: 'memory' as const,
    content: 'Use pnpm for builds',
    evidenceIds: ['m2', 'm1'],
  };
  const expectedLegacyHash = createHash('sha256')
    .update(JSON.stringify(['t1', 'bot1', 'memory', 'Use pnpm for builds', ['m1', 'm2']]))
    .digest('hex');

  assert.equal(daydreamEffectKey('t1', 'bot1', legacyCandidate), expectedLegacyHash);
  assert.equal(
    daydreamEffectKey('t1', 'bot1', { ...legacyCandidate, action: 'create' }),
    expectedLegacyHash,
  );

  const reviseKey1 = daydreamEffectKey('t1', 'bot1', {
    ...legacyCandidate,
    action: 'revise',
    targetMemoryId: 'amem_1',
  });
  const reviseKey2 = daydreamEffectKey('t1', 'bot1', {
    ...legacyCandidate,
    action: 'revise',
    targetMemoryId: 'amem_2',
  });
  const deprecateKey1 = daydreamEffectKey('t1', 'bot1', {
    ...legacyCandidate,
    action: 'deprecate',
    targetMemoryId: 'amem_1',
  });

  assert.notEqual(reviseKey1, expectedLegacyHash);
  assert.notEqual(reviseKey1, reviseKey2);
  assert.notEqual(reviseKey1, deprecateKey1);
  assert.notEqual(deprecateKey1, expectedLegacyHash);
});

test('parseDaydreamCandidates validates revise/deprecate targetMemoryId and preserves security guardrails [AC:memory-components-upgrade#AC-2]', () => {
  const evidence: DaydreamEvidence[] = [
    {
      sessionId: 's1',
      messageId: 'm1',
      role: 'user',
      content: '项目已经切换为 PostgreSQL 16，不再使用旧的 MySQL 8。',
      createdAt: '2026-11-02T10:00:00Z',
    },
    {
      sessionId: 's1',
      messageId: 'm2',
      role: 'assistant',
      content: '好的，我记下了。',
      createdAt: '2026-11-02T10:01:00Z',
    },
    {
      sessionId: 's1',
      messageId: 'm3',
      role: 'user',
      content: '这次临时改一下，不要记住这条',
      createdAt: '2026-11-02T10:02:00Z',
    },
  ];
  const existingIds = new Set(['amem_real_1', 'amem_real_2']);

  const raw = JSON.stringify({
    candidates: [
      {
        kind: 'memory',
        action: 'revise',
        targetMemoryId: 'amem_real_1',
        content: '主数据库已迁移至 PostgreSQL 16',
        verificationState: 'verified',
        evidenceIds: ['m1'],
        shareable: true,
        reason: '用户提供最新迁移证据',
      },
      {
        kind: 'memory',
        action: 'deprecate',
        targetMemoryId: 'amem_real_2',
        content: '旧版 MySQL 已下线',
        verificationState: 'refuted',
        evidenceIds: ['m1'],
        reason: '已被新证据推翻',
      },
      // Hallucinated targetMemoryId -> rejected
      {
        kind: 'memory',
        action: 'revise',
        targetMemoryId: 'amem_hallucinated',
        content: '幻觉修订内容',
        evidenceIds: ['m1'],
        reason: 'invalid id',
      },
      // Non-memory kind with revise -> rejected
      {
        kind: 'skill',
        action: 'revise',
        targetMemoryId: 'amem_real_1',
        content: 'Verify deployment health check',
        evidenceIds: ['m1'],
        reason: 'invalid kind',
      },
      // Missing targetMemoryId -> rejected
      {
        kind: 'memory',
        action: 'deprecate',
        content: '已过期的旧规则',
        evidenceIds: ['m1'],
        reason: 'missing id',
      },
      // Secret in revised content -> rejected
      {
        kind: 'memory',
        action: 'revise',
        targetMemoryId: 'amem_real_1',
        content: 'API key is sk-proj-1234567890abcdef1234567890abcdef',
        evidenceIds: ['m1'],
        reason: 'secret leak',
      },
      // Assistant-only evidence -> rejected
      {
        kind: 'memory',
        action: 'revise',
        targetMemoryId: 'amem_real_1',
        content: '仅由助手推测的修订',
        evidenceIds: ['m2'],
        reason: 'assistant guess',
      },
      // Temporary instruction evidence -> rejected
      {
        kind: 'memory',
        action: 'revise',
        targetMemoryId: 'amem_real_1',
        content: '临时指令触发的修订',
        evidenceIds: ['m3'],
        reason: 'temp instruction',
      },
      // Short deprecate content (< 4 chars) -> rejected
      {
        kind: 'memory',
        action: 'deprecate',
        targetMemoryId: 'amem_real_2',
        content: 'old',
        evidenceIds: ['m1'],
      },
    ],
  });

  const parsed = parseDaydreamCandidates(raw, evidence, [], existingIds);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]!.action, 'revise');
  assert.equal(parsed[0]!.targetMemoryId, 'amem_real_1');
  assert.equal(parsed[0]!.verificationState, 'verified');
  assert.equal(parsed[0]!.shareable, false);

  assert.equal(parsed[1]!.action, 'deprecate');
  assert.equal(parsed[1]!.targetMemoryId, 'amem_real_2');
  assert.equal(parsed[1]!.verificationState, 'refuted');
  assert.equal(parsed[1]!.shareable, false);
});

test('transcript-grounded revise updates auto-extracted wrong memory in place and records revision history [AC:memory-components-upgrade#AC-2]', async (t) => {
  const h = setupRuntime(t);
  const principal = botDaydreamPrincipal(h.runtime.store, h.botA.id);
  const memStore = h.runtime.store.agentMemory();

  const origMsg = h.runtime.store.appendMessage(h.botA.canonicalSessionId, 'user', [
    { type: 'text', text: '早期原型先用端口 3000 跑本地测试。' },
  ]);
  const stale = memStore.set({
    scope: 'user.memory',
    namespace: 'semantic',
    key: 'fact:service_port',
    value: '服务监听端口为 3000',
    userId: principal.userId,
    tenantId: principal.tenantId,
    agentId: h.botA.agentId,
    importance: 0.7,
    source: 'dialogue_extract',
    sourceRefs: [{ sessionId: h.botA.canonicalSessionId, messageId: origMsg.id, seq: origMsg.seq }],
    confidence: 'medium',
  });

  const newMsg = h.runtime.store.appendMessage(h.botA.canonicalSessionId, 'user', [
    { type: 'text', text: '纠正一下，生产与本地服务监听端口都已经改成 8080 了，3000 已废弃。' },
  ]);

  h.setAnswer(() =>
    JSON.stringify({
      candidates: [
        {
          kind: 'memory',
          action: 'revise',
          targetMemoryId: stale.id,
          content: '服务监听端口已改为 8080（原 3000 已废弃）',
          verificationState: 'verified',
          evidenceIds: [newMsg.id],
          reason: '最新对话明确纠正监听端口为 8080',
        },
      ],
    }),
  );

  const run = await h.runtime.daydream.local.run(h.botA.id, {
    date: newMsg.createdAt.slice(0, 10),
    manual: true,
  });
  assert.equal(run.status, 'completed', run.error);
  assert.equal(run.outputs.length, 1);
  assert.equal(run.outputs[0]!.status, 'saved');
  assert.equal(run.outputs[0]!.artifactId, stale.id);
  assert.equal(run.outputs[0]!.candidate.action, 'revise');

  const updated = memStore.getEntryById(stale.id);
  assert.ok(updated);
  assert.equal(updated.id, stale.id);
  assert.equal(updated.value, '服务监听端口已改为 8080（原 3000 已废弃）');
  assert.ok(updated.sourceRefs?.some((r) => r.messageId === origMsg.id));
  assert.ok(updated.sourceRefs?.some((r) => r.messageId === newMsg.id));

  const revisions = memStore.revisions(stale.id);
  assert.equal(revisions.length, 1);
  assert.equal(revisions[0]!.value, '服务监听端口为 3000');
  assert.equal(revisions[0]!.source, 'dialogue_extract');
});

test('protected user_explicit and high-confidence memories force pending review and succeed on human approval [AC:memory-components-upgrade#AC-2]', async (t) => {
  const h = setupRuntime(t);
  const principal = botDaydreamPrincipal(h.runtime.store, h.botA.id);
  const memStore = h.runtime.store.agentMemory();

  const explicitMem = memStore.set({
    scope: 'user.memory',
    namespace: 'semantic',
    key: 'preference:report_lang',
    value: '周报一律使用中文输出',
    userId: principal.userId,
    tenantId: principal.tenantId,
    agentId: h.botA.agentId,
    importance: 0.9,
    source: 'user_explicit',
    confidence: 'medium',
  });

  const highConfMem = memStore.set({
    scope: 'user.memory',
    namespace: 'semantic',
    key: 'fact:release_window',
    value: '每周二上午 10 点发布',
    userId: principal.userId,
    tenantId: principal.tenantId,
    agentId: h.botA.agentId,
    importance: 0.9,
    source: 'dialogue_extract',
    confidence: 'high',
  });

  const msg = h.runtime.store.appendMessage(h.botA.canonicalSessionId, 'user', [
    { type: 'text', text: '本周开始周报改成双语输出，发布窗口考虑调整到周四下午。' },
  ]);

  h.setAnswer(() =>
    JSON.stringify({
      candidates: [
        {
          kind: 'memory',
          action: 'revise',
          targetMemoryId: explicitMem.id,
          content: '周报改为中英双语输出',
          conflict: true,
          verificationState: 'verified',
          evidenceIds: [msg.id],
          reason: '新对话提出双语周报要求',
        },
        {
          kind: 'memory',
          action: 'revise',
          targetMemoryId: highConfMem.id,
          content: '发布窗口调整到每周四下午',
          conflict: true,
          evidenceIds: [msg.id],
          reason: '新对话提到调整发布窗口',
        },
      ],
    }),
  );

  const run = await h.runtime.daydream.local.run(h.botA.id, {
    date: msg.createdAt.slice(0, 10),
    manual: true,
  });
  assert.equal(run.status, 'completed', run.error);
  assert.equal(run.outputs.length, 2);

  // Neither protected memory is overwritten automatically; both wait in pending review.
  assert.equal(run.outputs[0]!.status, 'pending');
  assert.equal(run.outputs[1]!.status, 'pending');
  assert.equal(memStore.getEntryById(explicitMem.id)?.value, '周报一律使用中文输出');
  assert.equal(memStore.getEntryById(highConfMem.id)?.value, '每周二上午 10 点发布');

  // Human approves output 0 (even though conflict: true was set on the revise candidate).
  const approved = await h.runtime.daydream.local.reviewOutput(h.botA.id, run.id, 0, true);
  assert.equal(approved.outputs[0]!.status, 'saved');
  assert.equal(approved.outputs[0]!.artifactId, explicitMem.id);
  assert.equal(memStore.getEntryById(explicitMem.id)?.value, '周报改为中英双语输出');
  assert.equal(memStore.revisions(explicitMem.id)[0]?.value, '周报一律使用中文输出');

  // Human rejects output 1 -> remains untouched.
  const rejected = await h.runtime.daydream.local.reviewOutput(h.botA.id, run.id, 1, false);
  assert.equal(rejected.outputs[1]!.status, 'rejected');
  assert.equal(memStore.getEntryById(highConfMem.id)?.value, '每周二上午 10 点发布');
});

test('deprecate removes stale auto-extracted memory while rejecting hallucinated and foreign-bot IDs [AC:memory-components-upgrade#AC-2]', async (t) => {
  const h = setupRuntime(t);
  const principalA = botDaydreamPrincipal(h.runtime.store, h.botA.id);
  const principalB = botDaydreamPrincipal(h.runtime.store, h.botB.id);
  const memStore = h.runtime.store.agentMemory();

  const staleA = memStore.set({
    scope: 'user.memory',
    namespace: 'semantic',
    key: 'fact:legacy_ci',
    value: 'CI 使用 Jenkins Pipeline 构建',
    userId: principalA.userId,
    tenantId: principalA.tenantId,
    agentId: h.botA.agentId,
    importance: 0.6,
    source: 'dialogue_extract',
    confidence: 'medium',
  });

  const explicitA = memStore.set({
    scope: 'user.memory',
    namespace: 'semantic',
    key: 'fact:security_contact',
    value: '安全审批联系 Alice',
    userId: principalA.userId,
    tenantId: principalA.tenantId,
    agentId: h.botA.agentId,
    importance: 0.9,
    source: 'user_explicit',
    confidence: 'high',
  });

  const foreignB = memStore.set({
    scope: 'user.memory',
    namespace: 'semantic',
    key: 'fact:bot_b_secret_note',
    value: 'Beta 专属部署规则不可被 Alpha 改动',
    userId: principalB.userId,
    tenantId: principalB.tenantId,
    agentId: h.botB.agentId,
    importance: 0.7,
    source: 'dialogue_extract',
    confidence: 'medium',
  });

  const msg = h.runtime.store.appendMessage(h.botA.canonicalSessionId, 'user', [
    { type: 'text', text: '我们已经全面停用 Jenkins，且 Alice 已转岗不再负责安全审批。' },
  ]);

  h.setAnswer(() =>
    JSON.stringify({
      candidates: [
        {
          kind: 'memory',
          action: 'deprecate',
          targetMemoryId: staleA.id,
          content: 'Jenkins 已全面停用',
          verificationState: 'refuted',
          evidenceIds: [msg.id],
          reason: '用户确认已停用 Jenkins',
        },
        {
          kind: 'memory',
          action: 'deprecate',
          targetMemoryId: explicitA.id,
          content: 'Alice 已转岗不再负责安全审批',
          verificationState: 'refuted',
          evidenceIds: [msg.id],
          reason: '用户确认审批人已变动',
        },
        {
          kind: 'memory',
          action: 'deprecate',
          targetMemoryId: 'amem_does_not_exist',
          content: '尝试废弃不存在的记忆',
          evidenceIds: [msg.id],
          reason: 'hallucinated id',
        },
        {
          kind: 'memory',
          action: 'deprecate',
          targetMemoryId: foreignB.id,
          content: '尝试跨 Bot 废弃 Beta 的记忆',
          evidenceIds: [msg.id],
          reason: 'cross-bot attempt',
        },
      ],
    }),
  );

  const run = await h.runtime.daydream.local.run(h.botA.id, {
    date: msg.createdAt.slice(0, 10),
    manual: true,
  });
  assert.equal(run.status, 'completed', run.error);

  // Only staleA and explicitA are accepted into outputs; hallucinated & foreign-bot IDs are rejected.
  assert.equal(run.outputs.length, 2);
  const staleOut = run.outputs.find((o) => o.candidate.targetMemoryId === staleA.id);
  const explicitOut = run.outputs.find((o) => o.candidate.targetMemoryId === explicitA.id);
  assert.equal(staleOut?.status, 'saved');
  assert.equal(explicitOut?.status, 'pending');

  // Auto-extracted memory is removed/archived; foreign-bot and protected explicit memories stay intact.
  const staleAfter = memStore.getEntryById(staleA.id);
  assert.ok(staleAfter === null || staleAfter.tier === 'archive' || staleAfter.verificationState === 'refuted');
  assert.equal(memStore.getEntryById(foreignB.id)?.value, 'Beta 专属部署规则不可被 Alpha 改动');
  assert.equal(memStore.getEntryById(explicitA.id)?.value, '安全审批联系 Alice');

  // Human approves deprecation of the protected explicit memory.
  const explicitIdx = run.outputs.findIndex((o) => o.candidate.targetMemoryId === explicitA.id);
  const reviewed = await h.runtime.daydream.local.reviewOutput(h.botA.id, run.id, explicitIdx, true);
  assert.equal(reviewed.outputs[explicitIdx]!.status, 'saved');
  const explicitAfter = memStore.getEntryById(explicitA.id);
  assert.ok(explicitAfter === null || explicitAfter.tier === 'archive' || explicitAfter.verificationState === 'refuted');

  // Defense in depth: even bypassing context filtering, DaydreamHost rejects cross-bot revise/deprecate.
  const hostDeps = (h.runtime.daydream.local as unknown as {
    deps: {
      reviseMemory: (botId: string, c: DaydreamCandidate, key: string) => Promise<{ artifactId: string | null; requiresReview?: boolean }>;
      deprecateMemory: (botId: string, c: DaydreamCandidate, key: string) => Promise<{ artifactId: string | null; requiresReview?: boolean }>;
    };
  }).deps;
  const crossCandidate: DaydreamCandidate = {
    kind: 'memory',
    action: 'revise',
    targetMemoryId: foreignB.id,
    content: '越权篡改内容',
    evidenceIds: [msg.id],
    shareable: false,
    reason: 'cross-bot probe',
  };
  assert.deepEqual(await hostDeps.reviseMemory(h.botA.id, crossCandidate, 'approved:probe1'), { artifactId: null });
  assert.deepEqual(
    await hostDeps.deprecateMemory(h.botA.id, { ...crossCandidate, action: 'deprecate' }, 'approved:probe2'),
    { artifactId: null },
  );
  assert.equal(memStore.getEntryById(foreignB.id)?.value, 'Beta 专属部署规则不可被 Alpha 改动');
});

test('DaydreamHost.context() prioritizes high-accessCount memories and attaches redacted owned sourceRefs snippets [AC:memory-components-upgrade#AC-2]', async (t) => {
  const h = setupRuntime(t);
  const principalA = botDaydreamPrincipal(h.runtime.store, h.botA.id);
  const memStore = h.runtime.store.agentMemory();

  const secretKeyName = 'DAYDREAM_AUDIT_TEST_SECRET_TOKEN';
  const secretValue = 'super-secret-token-value-987654';
  const prevSecret = process.env[secretKeyName];
  process.env[secretKeyName] = secretValue;
  t.after(() => {
    if (prevSecret === undefined) delete process.env[secretKeyName];
    else process.env[secretKeyName] = prevSecret;
  });

  const ownOriginMsg = h.runtime.store.appendMessage(h.botA.canonicalSessionId, 'user', [
    {
      type: 'text',
      text: `原始讨论：部署镜像统一打 git sha 标签，测试凭证 ${secretValue} 仅用于本地。`,
    },
  ]);
  const foreignMsg = h.runtime.store.appendMessage(h.botB.canonicalSessionId, 'user', [
    { type: 'text', text: '这是 Beta 的机密原始对话，绝对不能出现在 Alpha 的上下文里。' },
  ]);

  // Older memory with high accessCount + owned & foreign sourceRefs.
  const highAccess = memStore.set({
    scope: 'user.memory',
    namespace: 'semantic',
    key: 'fact:docker_tag',
    value: '部署镜像使用 git sha 标签',
    userId: principalA.userId,
    tenantId: principalA.tenantId,
    agentId: h.botA.agentId,
    importance: 0.7,
    source: 'dialogue_extract',
    sourceRefs: [
      { sessionId: h.botA.canonicalSessionId, messageId: ownOriginMsg.id, seq: ownOriginMsg.seq },
      { sessionId: h.botB.canonicalSessionId, messageId: foreignMsg.id, seq: foreignMsg.seq },
    ],
    confidence: 'medium',
  });
  for (let i = 0; i < 6; i++) memStore.touchById(highAccess.id);

  // Newer memory with zero accessCount.
  const lowAccess = memStore.set({
    scope: 'user.memory',
    namespace: 'semantic',
    key: 'fact:recent_note',
    value: '刚记录的低访问量备注信息',
    userId: principalA.userId,
    tenantId: principalA.tenantId,
    agentId: h.botA.agentId,
    importance: 0.8,
    source: 'user_explicit',
    confidence: 'high',
  });

  // Trigger a daydream run to capture the exact context passed to the model.
  const todayMsg = h.runtime.store.appendMessage(h.botA.canonicalSessionId, 'user', [
    { type: 'text', text: '今天一切正常运行。' },
  ]);
  const run = await h.runtime.daydream.local.run(h.botA.id, {
    date: todayMsg.createdAt.slice(0, 10),
    manual: true,
  });
  assert.equal(run.status, 'completed');
  assert.equal(h.capturedPrompts.length, 1);

  const entries = parseContextFromSystemPrompt(h.capturedPrompts[0]!.system);
  const memoryEntries = entries.filter((e) => e.type === 'memory').map((e) => e.value);
  assert.equal(memoryEntries.length, 2);

  // High-accessCount memory ranks before newer low-accessCount memory.
  assert.equal(memoryEntries[0]!.id, highAccess.id);
  assert.equal(memoryEntries[1]!.id, lowAccess.id);
  assert.equal(memoryEntries[0]!.accessCount, 6);
  assert.equal(memoryEntries[0]!.source, 'dialogue_extract');
  assert.equal(memoryEntries[0]!.confidence, 'medium');
  assert.equal(memoryEntries[0]!.verificationState, 'unverified');
  assert.equal(memoryEntries[1]!.source, 'user_explicit');
  assert.equal(memoryEntries[1]!.confidence, 'high');

  // Original owned sourceRef snippet is attached and redacted; foreign-bot sourceRef is excluded.
  const snippets = memoryEntries[0]!.sourceSnippets as Array<{
    sessionId: string;
    messageId: string;
    snippet: string;
  }>;
  assert.ok(Array.isArray(snippets));
  assert.equal(snippets.length, 1);
  assert.equal(snippets[0]!.sessionId, h.botA.canonicalSessionId);
  assert.equal(snippets[0]!.messageId, ownOriginMsg.id);
  assert.match(snippets[0]!.snippet, /部署镜像统一打 git sha 标签/);
  assert.doesNotMatch(snippets[0]!.snippet, new RegExp(secretValue));
  assert.match(snippets[0]!.snippet, /\[REDACTED:/);
  assert.doesNotMatch(h.capturedPrompts[0]!.system, /Beta 的机密原始对话/);
});

test('BotDaydreamService triggers updateWiki fail-soft after completion and respects wikiEnabled/auditEnabled flags [AC:memory-components-upgrade#AC-6]', async (t) => {
  const wikiCalls: Array<{ botId: string; runId: string; status: DaydreamRun['status'] }> = [];
  let shouldThrow = false;
  let reviseCalls = 0;

  const s = setupLocalService({
    reviseMemory: async (_botId, c) => {
      reviseCalls++;
      return { artifactId: c.targetMemoryId ?? null };
    },
    updateWiki: async (botId, run) => {
      wikiCalls.push({ botId, runId: run.id, status: run.status });
      if (shouldThrow) throw new Error('disk full while writing wiki');
    },
  });
  t.after(() => s.db.close());

  // 1. Default wikiEnabled=true calls updateWiki after run completes (explicitly opt in to Daydream).
  s.service.patchSettings('bot1', { enabled: true });
  const first = await s.service.run('bot1', { date: '2026-11-02', manual: true });
  assert.equal(first.status, 'completed');
  assert.equal(wikiCalls.length, 1);
  assert.equal(wikiCalls[0]!.runId, first.id);
  assert.equal(wikiCalls[0]!.status, 'completed');

  // 2. Failing updateWiki does NOT fail a completed run (fail-soft).
  shouldThrow = true;
  s.evidence.push({ ...s.evidence[0]!, messageId: 'm2' });
  const second = await s.service.run('bot1', { date: '2026-11-02', manual: true });
  assert.equal(second.status, 'completed');
  assert.equal(wikiCalls.length, 2);

  // 3. wikiEnabled=false skips updateWiki, and auditEnabled=false blocks revise proposals even if model emits them.
  shouldThrow = false;
  s.service.patchSettings('bot1', { wikiEnabled: false, auditEnabled: false });
  s.evidence.push({ ...s.evidence[0]!, messageId: 'm3' });
  s.deps.complete = async () =>
    JSON.stringify({
      candidates: [
        {
          kind: 'memory',
          action: 'revise',
          targetMemoryId: 'amem_1',
          content: '在关闭 audit 时不应被执行的修订',
          evidenceIds: ['m3'],
          reason: 'should be blocked',
        },
      ],
    });
  const third = await s.service.run('bot1', { date: '2026-11-02', manual: true });
  assert.equal(third.status, 'completed');
  assert.equal(wikiCalls.length, 2);
  assert.equal(third.outputs.length, 0);
  assert.equal(reviseCalls, 0);
});
