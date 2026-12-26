import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { BotDaydreamService } from '../dist/daydream/service.js';
import { readDaydreamSettings, updateDaydreamSettings } from '../dist/daydream/settings.js';
import { CapabilityRegistry, computeSchemaHash, writeDiscoverySettings } from '../dist/discovery/index.js';
import { runCaseGovernance } from '../dist/evolving/case-governance.js';
import { lifecycleForcesApproval, runLifecycleHook } from '../dist/hooks/lifecycle-hooks.js';
import { dreamRunKey } from '../dist/memory/memory-dreamer.js';
import { writeMemorySettings } from '../dist/memory/memory-settings.js';
import { scheduleMemoryTurnEnd } from '../dist/memory/memory-turn-end.js';
import { RawAgentRuntime } from '../dist/runtime.js';
import { toolLoopDepsFrom } from '../dist/runtime/l5-bindings.js';
import { runScheduler, shouldStartDaydream } from '../dist/runtime/scheduler-host.js';
import { COMPACT_SETTINGS_KEY, resolveMicroCompactConfig, writeCompactSettings } from '../dist/session/compact-settings.js';
import { SqliteStateStore } from '../dist/storage.js';
import { listSettingsAreas, writeSettingsArea } from '../dist/tools/product-admin-settings.js';
import { resolveProxyFakeIpMode, resolveWebSearchTemplate, writeWebSettings } from '../dist/tools/web-settings.js';

function stateStore(t) {
  const store = new SqliteStateStore(':memory:');
  t.after(() => store.db.close());
  return store;
}

test('tool pin checks use zero SQL and observe hot bind, disable and revoke [AC:simplify-hotpath-and-cleanup#AC-1]', (t) => {
  const store = stateStore(t);
  writeDiscoverySettings(store, { enabled: true });
  const { checkCapabilityPin } = toolLoopDepsFrom({ store });
  const registry = new CapabilityRegistry(store.capabilities());
  const schema = { type: 'object', properties: { value: { type: 'string' } } };
  const drift = { type: 'object', properties: { value: { type: 'number' } } };
  const card = registry.create({ kind: 'openapi', name: 'Pin fixture', endpoint: 'https://example.test', trust: 'verified' });
  t.mock.method(store.db, 'prepare');
  const assertNoSql = (name, inputSchema, expected) => {
    const before = store.db.prepare.mock.callCount();
    assert.equal(checkCapabilityPin(name, inputSchema).ok, expected);
    assert.equal(store.db.prepare.mock.callCount(), before);
  };

  assertNoSql('pin_fixture', drift, true);
  registry.bind(card.id, { approved: true, bindings: [{ toolName: 'pin_fixture', schemaHashPin: computeSchemaHash(schema) }] });
  assertNoSql('pin_fixture', schema, true);
  assertNoSql('other_tool', drift, true);
  writeDiscoverySettings(store, { enabled: false });
  assertNoSql('pin_fixture', drift, true);
  writeDiscoverySettings(store, { enabled: true });
  assert.equal(checkCapabilityPin('pin_fixture', drift).ok, false);
  assertNoSql('pin_fixture', drift, false);
  registry.revoke(card.id);
  assertNoSql('pin_fixture', drift, true);
});

test('blocked recovery and self-heal do not hold or repeat later scheduler ticks [AC:simplify-hotpath-and-cleanup#AC-2]', async (t) => {
  const store = stateStore(t);
  const session = store.createSession({ title: 'Recovery', agentId: 'general', mode: 'chat' });
  const run = store.durableJournal.beginRun({ runId: 'hotpath-recovery', sessionId: session.id });
  store.durableJournal.updateRun(run.runId, { status: 'resumable' });
  store.setDaemonControl('durable_settings', { mode: 'journal_only', chatRestartPolicy: 'auto_resume' });
  const blocker = Promise.withResolvers();
  let selfHealCalls = 0;
  let recoveryCalls = 0;
  let autonomousTicks = 0;
  const host = {
    store,
    stateDir: createTempDir(t, 'hotpath-scheduler'),
    log: { warn: (message) => assert.fail(message) },
    setCronStore: () => {},
    selfHeal: { processRuns: async () => { selfHealCalls++; await blocker.promise; } },
    swarmExecutor: { tick: async () => {} },
    orchestrationEngine: { tick: async () => {} },
    autonomousScheduler: { tick: async () => { autonomousTicks++; } },
    runSession: async () => { recoveryCalls++; await blocker.promise; return session; }
  };
  const dispatch = () => runScheduler({ ...host }, { background: true });
  const firstTick = dispatch();
  let firstFinished = false;
  void firstTick.then(() => { firstFinished = true; });
  try {
    await setImmediate();
    assert.equal(firstFinished, true, 'first tick was held by background work');
    assert.equal(selfHealCalls, 1);
    assert.equal(recoveryCalls, 1);
    assert.equal(autonomousTicks, 1);
    await dispatch();
    assert.equal(selfHealCalls, 1);
    assert.equal(recoveryCalls, 1);
    assert.equal(autonomousTicks, 2);
  } finally {
    blocker.resolve();
    await firstTick;
    await setImmediate();
  }
  await dispatch();
  assert.equal(selfHealCalls, 2);
  assert.equal(recoveryCalls, 2);
});

test('runtime releases a background tick while self-heal is still running [AC:simplify-hotpath-and-cleanup#AC-2]', async (t) => {
  let runtime;
  t.after(() => runtime?.destroy());
  const dir = createTempDir(t, 'hotpath-runtime-scheduler');
  runtime = new RawAgentRuntime({ repoRoot: dir, stateDir: dir });
  runtime.setEditionProfile({ profile: 'standard', enabledModules: ['self-heal'] });
  const blocker = Promise.withResolvers();
  const processRuns = t.mock.method(runtime.selfHeal, 'processRuns', () => blocker.promise).mock;
  const backgroundTick = runtime.runScheduler({ background: true });
  let awaitingTick;
  try {
    assert.equal(await Promise.race([backgroundTick.then(() => true), setImmediate(false)]), true,
      'background tick must return before self-heal completes');
    assert.equal(processRuns.callCount(), 1);

    awaitingTick = runtime.runScheduler({ background: false });
    assert.equal(await Promise.race([awaitingTick.then(() => true), setImmediate(false)]), false,
      'awaited tick must wait for in-flight self-heal');
    assert.equal(processRuns.callCount(), 1);
  } finally {
    blocker.resolve();
    await Promise.all([backgroundTick, awaitingTick]);
  }
});

test('cold Daydream probe waits for an eligible Bot and window or pending work [AC:simplify-hotpath-and-cleanup#AC-2]', (t) => {
  const store = stateStore(t);
  const before = Date.parse('2026-12-11T02:59:00Z');
  const after = Date.parse('2026-12-11T03:00:00Z');
  assert.equal(shouldStartDaydream(store, after), false);
  const session = store.createSession({ title: 'Daydream', agentId: 'bot', mode: 'chat' });
  const createdAt = '2026-12-10T00:00:00Z';
  store.createBot({ id: 'bot', name: 'Bot', title: 'Bot', description: '', agentId: 'bot',
    canonicalSessionId: session.id, hidden: false, faceShape: null, faceColor: null,
    faceStyle: null, faceExpression: null, avatar: null, createdAt, updatedAt: createdAt });
  store.setDaemonControl('daydream.instanceTimezone', 'UTC');
  updateDaydreamSettings({ settingsStore: store, now: () => before }, 'bot', { enabled: false });
  assert.equal(shouldStartDaydream(store, after), false);
  store.deleteDaemonControl('bot_daydream:bot');
  writeMemorySettings(store, { dreamerEnabled: false });
  assert.equal(shouldStartDaydream(store, after), false);
  writeMemorySettings(store, { dreamerEnabled: true });
  assert.equal(shouldStartDaydream(store, before), false);
  assert.equal(shouldStartDaydream(store, after), true);
  assert.equal(store.getDaemonControl('bot_daydream:bot'), undefined);
  assert.equal(store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'bot_daydream_runs'").get(), undefined);

  new BotDaydreamService({ db: store.db });
  store.db.prepare(`INSERT INTO bot_daydream_runs(id, bot_id, date, dedupe, body)
    VALUES ('run', 'bot', '2026-12-10', 'bot:2026-12-10', '{"status":"queued"}')`).run();
  assert.equal(shouldStartDaydream(store, before), true);
  updateDaydreamSettings({ settingsStore: store, now: () => before }, 'bot', { enabled: false });
  assert.equal(shouldStartDaydream(store, before), false);
});

test('tool lifecycle hooks preserve nested decision, input and message [AC:simplify-hotpath-and-cleanup#AC-3]', async (t) => {
  const script = join(createTempDir(t, 'hotpath-hook'), 'hook.cjs');
  const hookSpecificOutput = {
    permissionDecision: 'ask',
    updatedInput: { filter: 'revised' },
    systemMessage: 'Verify the updated input.'
  };
  writeFileSync(script, `process.stdout.write(${JSON.stringify(JSON.stringify({ hookSpecificOutput }))});\n`);
  const env = { RAW_AGENT_HOOK_PRE_TOOL: script, RAW_AGENT_HOOK_POST_TOOL: script };
  const payload = { sessionId: 'session', tool: 'lookup', input: { filter: 'initial' } };
  const pre = await runLifecycleHook(env, { ...payload, phase: 'pre_tool_use' });
  assert.equal(lifecycleForcesApproval(pre), true);
  assert.deepEqual(pre.updatedInput, hookSpecificOutput.updatedInput);
  assert.deepEqual(pre.input, hookSpecificOutput.updatedInput);
  assert.equal(pre.systemMessage, hookSpecificOutput.systemMessage);
  const post = await runLifecycleHook(env, { ...payload, phase: 'post_tool_use', ok: true });
  assert.equal(post.systemMessage, hookSpecificOutput.systemMessage);
});

test('Daydream settings reads leave missing and legacy records untouched [AC:simplify-hotpath-and-cleanup#AC-4]', (t) => {
  const store = stateStore(t);
  const deps = { settingsStore: store, now: () => Date.parse('2026-11-01T10:00:00Z') };
  const writes = t.mock.method(store, 'setDaemonControl');
  const initial = readDaydreamSettings(deps, 'bot');
  assert.equal(initial.enabled, false);
  assert.equal(writes.mock.callCount(), 0);
  store.setDaemonControl('bot_daydream:bot', { ...initial, maxChunks: 1 });
  assert.equal('maxChunks' in readDaydreamSettings(deps, 'bot'), false);
  assert.equal(store.getDaemonControl('bot_daydream:bot').maxChunks, 1);
  assert.equal(writes.mock.callCount(), 1);
  updateDaydreamSettings(deps, 'bot', { dailyAt: '06:30' });
  assert.equal('maxChunks' in store.getDaemonControl('bot_daydream:bot'), false);
});

test('turn-end keeps dialogue extraction and defers distillation to the owning Bot Daydream [AC:simplify-hotpath-and-cleanup#AC-4]', async (t) => {
  const dir = createTempDir(t, 'hotpath-memory');
  const runtime = new RawAgentRuntime({ repoRoot: dir, stateDir: dir });
  t.after(() => runtime.destroy());
  const { store } = runtime;
  const memory = store.agentMemory();
  const bot = runtime.createBot({ name: 'Daydream owner' });
  const session = store.getSession(bot.canonicalSessionId);
  writeMemorySettings(store, { curatorMode: 'inline', minTaskTools: 0, dreamerEnabled: true, dialogueExtract: true });
  const recent = [
    '以后请使用中文写操作手册。',
    '我们决定每月审查故障恢复手册。',
    '以后请用表格展示每项检查结果。'
  ].map((text) => store.appendMessage(session.id, 'user', [{ type: 'text', text }]));
  const tools = store.appendMessage(session.id, 'assistant', [
    { type: 'tool_call', name: 'read_file', toolCallId: 'read', input: {} },
    { type: 'tool_call', name: 'grep_files', toolCallId: 'grep', input: {} }
  ]);
  let dreamHistoryReads = 0;
  const input = {
    store: memory,
    settingsStore: store,
    botLookup: store,
    session,
    messages: [recent.at(-1), tools],
    readEarlierDreamMessages: () => { dreamHistoryReads++; return recent.slice(0, -1); },
    assistantText: '已验证缓存恢复顺序并完成质量复核，记录了业务恢复条件、值班交接规则以及后续季度审查的验收负责人。',
    completeText: async () => '{"facts":[{"category":"preference","content":"用表格展示每项检查结果","importance":0.85}]}'
  };
  const runKey = dreamRunKey(session.metadata.userId, { agentId: bot.agentId });

  scheduleMemoryTurnEnd(input);
  await setImmediate();
  const observations = memory.listObservations({ sessionId: session.id });
  assert.ok(observations.some((row) => row.kind === 'dialogue_extract' && row.gate === 'accepted'));
  assert.ok(observations.some((row) => row.kind === 'task_end' && row.gate === 'accepted'));
  assert.equal(dreamHistoryReads, 0);
  assert.equal(memory.latestDreamRun(runKey), null);

  updateDaydreamSettings({ settingsStore: store }, bot.id, { enabled: false });
  scheduleMemoryTurnEnd(input);
  await setImmediate();
  assert.equal(dreamHistoryReads, 1);
  assert.equal(memory.latestDreamRun(runKey)?.status, 'completed');
});

test('default-off evolving checks never query the case pool [AC:simplify-hotpath-and-cleanup#AC-5]', () => {
  let calls = 0;
  const store = { listActive: () => { calls++; return []; } };
  assert.deepEqual(runCaseGovernance(store, {}), { archivedExpired: 0, archivedDecayed: 0, archivedCapacity: 0 });
  assert.equal(calls, 0);
});

test('goals admin exposes and writes the persisted goal fields', (t) => {
  const store = stateStore(t);
  const goals = listSettingsAreas().find(({ area }) => area === 'goals');
  assert.deepEqual(goals.fields.sort(), ['allowCommandVerify', 'allowHttpVerify', 'defaultMaxTurns', 'entityEnabled']);
  const patch = { defaultMaxTurns: 12, entityEnabled: false, allowHttpVerify: false, allowCommandVerify: true };
  writeSettingsArea(store, 'goals', patch);
  const { updatedAt, ...saved } = store.getDaemonControl('goal_settings');
  assert.deepEqual(saved, patch);
});

test('micro-compact respects stored thresholds and only bootstraps absent settings from env', (t) => {
  const store = stateStore(t);
  const env = {
    RAW_AGENT_MICRO_COMPACT: '0',
    RAW_AGENT_MICRO_COMPACT_MIN_CHARS: '250',
    RAW_AGENT_MICRO_COMPACT_HARD_MAX_CHARS: '5000'
  };
  assert.equal(resolveMicroCompactConfig({ store, env }).minChars, 250);
  assert.equal(resolveMicroCompactConfig({ store, env }).hardMaxChars, 5000);
  store.setDaemonControl(COMPACT_SETTINGS_KEY, { policy: 'keep_recent', keepRecent: 2 });
  assert.equal(resolveMicroCompactConfig({ store, env }).minChars, 100);
  assert.equal(resolveMicroCompactConfig({ store, env }).hardMaxChars, 12_000);
  assert.equal(resolveMicroCompactConfig({ store, env }).enabled, false);
  writeCompactSettings(store, { minChars: 350, hardMaxChars: 6000 });
  assert.equal(resolveMicroCompactConfig({ store, env }).minChars, 350);
  assert.equal(resolveMicroCompactConfig({ store, env }).hardMaxChars, 6000);
});

test('legacy Fake-IP-only settings inherit search until a template is explicitly saved', (t) => {
  const store = stateStore(t);
  const searchUrl = 'https://example.test/?q={query}';
  const env = { RAW_AGENT_WEB_SEARCH_URL: searchUrl, RAW_AGENT_WEB_FETCH_ALLOW_FAKE_IP: 'deny' };
  store.setDaemonControl('web_settings', { proxyFakeIpMode: 'allow' });
  assert.equal(resolveProxyFakeIpMode(store, env), 'deny');
  assert.equal(resolveWebSearchTemplate(store, env), searchUrl);
  assert.equal(writeWebSettings(store, { proxyFakeIpMode: 'auto' }, env).searchUrl, searchUrl);
  writeWebSettings(store, { searchUrl: '' }, env);
  assert.equal(resolveWebSearchTemplate(store, env), undefined);
});
