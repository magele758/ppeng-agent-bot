import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { SqliteStateStore } from '../dist/storage.js';
import { PromptBuilder, STABLE_SYSTEM_VERSION } from '../dist/model/prompt-builder.js';
import { OpenAICompatibleAdapter } from '../dist/model/model-adapters.js';
import { RawAgentRuntime } from '../dist/runtime.js';
import { bindMemoryAppendixPrompt } from '../dist/runtime/l5-bindings.js';
import { applyMemoryAppendixToMessages } from '../dist/turn/prepare-turn-input.js';
import { autoCompactSession } from '../dist/runtime/compact-host.js';
import { createExtensionRegistry } from '../dist/extensions/extension-registry.js';
import { estimateMessageTokens } from '../dist/model/token-estimate.js';
import { resolveMaxContextTokens } from '../dist/session/session-budget.js';
import { botSkillSelectionKey } from '../dist/skills/bot-selection.js';
import {
  appendixBlocks,
  createCapturedScriptedAdapter,
  firstSystemText,
  offeredToolNames,
  renderContextSnapshot,
  stableSystemTag,
  systemBlocks,
  toolResults
} from './helpers/context-snapshot-render.js';

const STABLE = [
  'You are Oracle (assistant).',
  '',
  'Repository root: <ROOT>',
  '',
  'STABLE_BODY keep this wording out of the snapshot.'
].join('\n');

function userMessage(sessionId, text, stamp) {
  return {
    id: `msg-${text.length}`,
    sessionId,
    role: 'user',
    parts: [{ type: 'text', text }],
    createdAt: stamp
  };
}

test('paths, ids, and timestamps collapse to one snapshot and token estimates stay out [AC:context-snapshot-oracle#AC-1]', (t) => {
  const leftDir = createTempDir(t, 'snap-left-');
  const rightDir = createTempDir(t, 'snap-right-');
  const leftTmp = createTempDir(t, 'snap-left-tmp-');
  const rightTmp = createTempDir(t, 'snap-right-tmp-');
  const leftId = '11111111-1111-4111-8111-111111111111';
  const rightId = '22222222-2222-4222-8222-222222222222';
  const leftUuid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const rightUuid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const leftStamp = '2026-01-02T03:04:05.000Z';
  const rightStamp = '2026-06-07T08:09:10.000Z';
  const turn = (dir, tmp, sessionId, stamp, extraUuid) => ({
    sessionId,
    systemPrompt: `${STABLE}\n\n---\n\nNo bound task.\nTodos: No active todos.`,
    cacheStablePrefix: STABLE,
    messages: [userMessage(sessionId, `file ${dir}/note tmp ${tmp}/out session ${sessionId} id ${extraUuid} at ${stamp} costs 424242 tokens`, stamp)],
    tools: [
      { name: 'zebra', description: `desc ${rightId}`, inputSchema: { type: 'object' } },
      { name: 'alpha', description: `desc ${leftId}`, inputSchema: { type: 'object' } }
    ]
  });
  const left = renderContextSnapshot(turn(leftDir, leftTmp, leftId, leftStamp, leftUuid), {
    cwd: leftDir,
    tempDir: leftTmp,
    sessionId: leftId,
    stablePrefix: STABLE
  });
  const right = renderContextSnapshot(turn(rightDir, rightTmp, rightId, rightStamp, rightUuid), {
    cwd: rightDir,
    tempDir: rightTmp,
    sessionId: rightId,
    stablePrefix: STABLE
  });
  assert.equal(left, right);
  assert.match(left, new RegExp(`system: ${stableSystemTag().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(left, /<CWD>\/note/);
  assert.match(left, /<TEMP_DIR>\/out/);
  assert.match(left, /<UUID>/);
  assert.match(left, /<SESSION_ID>/);
  assert.match(left, /<TIMESTAMP>/);
  assert.match(left, /<TOKENS>/);
  assert.match(left, /tools: alpha,zebra/);
  assert.equal(left.includes(leftDir), false);
  assert.equal(left.includes(rightDir), false);
  assert.equal(left.includes(leftId), false);
  assert.equal(left.includes(rightId), false);
  assert.equal(left.includes(leftUuid), false);
  assert.equal(left.includes(rightUuid), false);
  assert.equal(left.includes('424242'), false);
  assert.equal(left.includes('STABLE_BODY'), false);
  assert.equal(left.includes('desc '), false);

  const blocks = renderContextSnapshot([
    { kind: 'user', label: '', text: 'hello', tokens: 424242, chars: 5 },
    { kind: 'tool-result', label: 'bash', text: 'ok', tokens: 999001 }
  ]);
  assert.equal(blocks.includes('424242'), false);
  assert.equal(blocks.includes('999001'), false);
  assert.match(blocks, /user: hello/);
  assert.match(blocks, /tool-result: bash ok/);
});

test('stable wording stays behind the version tag and preserveMarkers keeps only named marks [AC:context-snapshot-oracle#AC-2]', (t) => {
  createTempDir(t, 'snap-stable-');
  const dynamic = [
    'No bound task.',
    'Todos: [{"id":"t1","content":"ship","status":"pending"}]',
    'Completion goal: ship it',
    'Skill routing (shortlist). Likely-relevant skills for this turn — call load_skill(name) for full SKILL.md:',
    '- alpha: one',
    '- beta: two'
  ].join('\n');
  const stableA = 'You are Alpha (assistant).\n\nRepository root: /tmp/a\n\nUNIQUE_STABLE_ALPHA wording that must not leak';
  const stableB = 'You are Beta (assistant).\n\nRepository root: /tmp/b\n\nUNIQUE_STABLE_BETA completely different copy';
  const snapA = renderContextSnapshot([
    { kind: 'system', label: '', text: `${stableA}\n\n---\n\n${dynamic}`, tokens: 10 }
  ], { stablePrefix: stableA });
  const snapB = renderContextSnapshot([
    { kind: 'system', label: '', text: `${stableB}\n\n---\n\n${dynamic}`, tokens: 99 }
  ], { stablePrefix: stableB });
  assert.equal(snapA, snapB);
  assert.match(snapA, new RegExp(`^system: <STABLE_SYSTEM ${STABLE_SYSTEM_VERSION}>`));
  assert.match(snapA, /system: <DYNAMIC todos=1 goals=1 skills=shortlist:2>/);
  assert.equal(snapA.includes('UNIQUE_STABLE_ALPHA'), false);
  assert.equal(snapA.includes('UNIQUE_STABLE_BETA'), false);
  assert.equal(snapA.includes('completely different'), false);

  const memory = [
    '本轮相关记忆与用户背景（仅供参考；如与用户最新指令冲突，以最新指令为准）：',
    '[bot-default-skills]',
    'SECRET_BODY orchid',
    '[Room Context Graph State]',
    'graph secret body'
  ].join('\n');
  const log = '[working log — durable trail across compaction]\n[Room Context Graph State]\nSECRET_LOG';
  const blocks = [
    { kind: 'memory', label: 'memory', text: memory, tokens: 50 },
    { kind: 'working-log', label: 'working-log', text: log, tokens: 20 }
  ];
  const collapsed = renderContextSnapshot(blocks);
  assert.match(collapsed, /memory: <MEMORY_APPENDIX>$/m);
  assert.match(collapsed, /working-log: <WORKING_LOG>$/m);
  assert.equal(collapsed.includes('SECRET_BODY'), false);
  assert.equal(collapsed.includes('[bot-default-skills]'), false);
  const kept = renderContextSnapshot(blocks, {
    preserveMarkers: ['[bot-default-skills]', '[Room Context Graph State]']
  });
  assert.match(kept, /memory: <MEMORY_APPENDIX> \[bot-default-skills\] \[Room Context Graph State\]/);
  assert.match(kept, /working-log: <WORKING_LOG> \[Room Context Graph State\]/);
  assert.equal(kept.includes('SECRET_BODY'), false);
  assert.equal(kept.includes('SECRET_LOG'), false);
  assert.equal(kept.includes('graph secret'), false);
});

test('skill appendix and memory stay in the user memory slot [AC:context-snapshot-oracle#AC-3]', async (t) => {
  const savedSkills = process.env.RAW_AGENT_AGENTS_SKILLS;
  process.env.RAW_AGENT_AGENTS_SKILLS = '0';
  const dir = createTempDir(t, 'snap-memory-');
  const stateDir = join(dir, 'state');
  mkdirSync(join(stateDir, 'skills', 'bro'), { recursive: true });
  writeFileSync(join(stateDir, 'skills', 'bro', 'SKILL.md'), `---
name: bro
id: bro
description: Browser research operator skill
disable-model-invocation: true
---
BRO_SECRET_BODY follow the bro checklist.
`);
  let runtime;
  t.after(async () => {
    if (savedSkills === undefined) delete process.env.RAW_AGENT_AGENTS_SKILLS;
    else process.env.RAW_AGENT_AGENTS_SKILLS = savedSkills;
    if (runtime) await runtime.destroy().catch(() => {});
  });
  runtime = new RawAgentRuntime({
    repoRoot: dir,
    stateDir,
    modelAdapter: {
      name: 'idle',
      async runTurn() {
        return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'ok' }] };
      },
      async summarizeMessages() {
        return 'summary';
      }
    }
  });
  await runtime.reloadWorkspaceSkills();
  const bot = runtime.createBot({ name: 'Snap' });
  runtime.store.setDaemonControl(botSkillSelectionKey(bot.id), { mode: 'all', preloadIds: ['bro'] });
  const session = runtime.store.getSession(bot.canonicalSessionId);
  runtime.store.upsertSessionMemory({
    sessionId: session.id,
    scope: 'scratch',
    key: 'plan',
    value: 'MEMORY_SECRET_ORCHID'
  });
  runtime.store.appendMessage(session.id, 'user', [{ type: 'text', text: 'please deploy the preview' }]);
  const prompt = bindMemoryAppendixPrompt({
    store: runtime.store,
    promptBuilder: runtime.promptBuilder,
    stateDir,
    emitTrace() {}
  });
  const agent = runtime.store.getAgent(bot.agentId);
  const ctx = { session, agent, repoRoot: dir };
  const view = runtime.store.foldMessages(session.id);
  const parts = await prompt.buildSystemPromptParts(ctx, view);
  const appendix = await prompt.buildMemoryAppendix(ctx, { query: 'please deploy the preview', stateDir });
  const messages = applyMemoryAppendixToMessages(view, appendix);
  const turn = {
    agent,
    sessionId: session.id,
    systemPrompt: parts.text,
    cacheStablePrefix: parts.stable,
    messages,
    tools: [{ name: 'read_file', description: 'read a file', inputSchema: { type: 'object' } }]
  };

  const leading = systemBlocks(turn).join('\n');
  assert.equal(leading.includes('[bot-default-skills]'), false);
  assert.equal(leading.includes('BRO_SECRET_BODY'), false);
  assert.equal(leading.includes('MEMORY_SECRET_ORCHID'), false);
  assert.equal(firstSystemText(turn).includes('[bot-default-skills]'), false);
  const slotted = [
    ...appendixBlocks(turn, 'memory'),
    ...appendixBlocks(turn, 'working-log'),
    ...messages.filter((message) => message.role === 'user').flatMap((message) => message.parts.filter((part) => part.type === 'text').map((part) => part.text))
  ].join('\n');
  assert.match(slotted, /\[bot-default-skills\]/);
  assert.match(slotted, /BRO_SECRET_BODY/);
  assert.match(slotted, /MEMORY_SECRET_ORCHID/);
  const memorySlot = appendixBlocks(turn, 'memory').join('\n');
  assert.match(memorySlot, /\[bot-default-skills\]|MEMORY_SECRET_ORCHID|BRO_SECRET_BODY/);

  const snap = renderContextSnapshot(turn, { stablePrefix: parts.stable, sessionId: session.id });
  const systemLines = snap.split('\n').filter((line) => line.startsWith('system:'));
  assert.ok(systemLines.some((line) => line.includes(stableSystemTag())));
  assert.equal(systemLines.some((line) => line.includes('[bot-default-skills]') || line.includes('BRO_SECRET_BODY') || line.includes('MEMORY_SECRET_ORCHID')), false);
  assert.match(snap, /memory: <MEMORY_APPENDIX>/);
  assert.equal(snap.includes('BRO_SECRET_BODY'), false);
  assert.equal(snap.includes('MEMORY_SECRET_ORCHID'), false);
});

test('wire cache prefix keeps stable system and moves dynamic context onto the latest user [AC:context-snapshot-oracle#AC-4]', async (t) => {
  createTempDir(t, 'snap-wire-');
  const savedAgents = process.env.RAW_AGENT_AGENTS_SKILLS;
  const savedFetch = globalThis.fetch;
  process.env.RAW_AGENT_AGENTS_SKILLS = '0';
  const wire = [];
  globalThis.fetch = async (_url, init) => {
    wire.push(JSON.parse(init.body));
    return Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
  };
  t.after(() => {
    globalThis.fetch = savedFetch;
    if (savedAgents === undefined) delete process.env.RAW_AGENT_AGENTS_SKILLS;
    else process.env.RAW_AGENT_AGENTS_SKILLS = savedAgents;
  });
  const control = new Map();
  const session = { id: 'followup-oracle', mode: 'chat', todo: [], summary: '', metadata: { botId: 'bot-oracle' } };
  const builder = new PromptBuilder({
    store: {
      getDaemonControl: (key) => control.get(key),
      setDaemonControl: (key, value) => control.set(key, value),
      listSessionMemory: () => [],
      getSession: () => session
    },
    repoRoot: '/nonexistent-repo-root-oracle',
    extraSkills: []
  });
  const agent = { id: 'general', name: 'Bot', role: 'assistant', instructions: 'Be helpful.', capabilities: [] };
  const adapter = new OpenAICompatibleAdapter({
    apiKey: 'fixture',
    baseUrl: 'https://example.test/v1',
    model: 'fixture',
    useJsonMode: false
  });
  const tools = [
    { name: 'zebra_tool', description: 'UNIQUE_TOOL_DESC_ZEBRA', inputSchema: { type: 'object', properties: {} } },
    { name: 'alpha_tool', description: 'UNIQUE_TOOL_DESC_ALPHA', inputSchema: { type: 'object', properties: {} } }
  ];
  const message = (id, role, text) => ({
    id,
    sessionId: session.id,
    role,
    parts: [{ type: 'text', text }],
    createdAt: '2026-11-10T00:00:00.000Z'
  });
  const send = async (messages) => {
    const parts = await builder.buildSystemPromptParts({ agent, session, repoRoot: '/nonexistent-repo-root-oracle' }, messages);
    const turn = {
      agent,
      systemPrompt: parts.text,
      cacheStablePrefix: parts.stable,
      tools,
      messages,
      sessionId: session.id
    };
    await adapter.runTurn(turn);
    return { parts, turn };
  };
  const firstMessages = [message('m1', 'user', 'hello'), message('m2', 'assistant', 'hi there'), message('m3', 'user', 'audit the invoice ledger')];
  await send(firstMessages);
  session.todo = [{ id: 't1', content: 'count the herd', status: 'in_progress' }];
  const second = await send([
    ...firstMessages,
    message('m4', 'assistant', 'the ledger balances'),
    message('m5', 'system', '[goal update] ledger audit finished'),
    message('m6', 'user', 'now run the zebra migration census')
  ]);
  const body = wire.at(-1);
  assert.deepEqual(offeredToolNames(second.turn), ['alpha_tool', 'zebra_tool']);
  assert.deepEqual(offeredToolNames(body), offeredToolNames(second.turn));
  assert.equal(JSON.stringify(body.tools).includes('UNIQUE_TOOL_DESC_ZEBRA'), true);
  const snap = renderContextSnapshot(body, { stablePrefix: second.parts.stable, sessionId: session.id });
  assert.equal(snap.includes('UNIQUE_TOOL_DESC_ZEBRA'), false);
  assert.equal(snap.includes('UNIQUE_TOOL_DESC_ALPHA'), false);
  assert.match(snap, /tools: alpha_tool,zebra_tool/);
  const systemLines = snap.split('\n').filter((line) => line.startsWith('system:'));
  assert.equal(systemLines.length, 1);
  assert.equal(systemLines[0], `system: ${stableSystemTag()}`);
  assert.equal(systemLines[0].includes('count the herd'), false);
  assert.equal(firstSystemText(body).includes('count the herd'), false);
  const userLines = snap.split('\n').filter((line) => line.startsWith('user:'));
  const latest = userLines.at(-1);
  assert.match(latest, /^user: <runtime_context> <DYNAMIC todos=1 /);
  assert.match(latest, /now run the zebra migration census/);
  assert.equal(body.messages[0].content.includes('count the herd'), false);
  assert.equal(String(body.messages.at(-1).content).startsWith('<runtime_context>\n'), true);
  assert.equal(String(body.messages.at(-1).content).includes('count the herd'), true);
});

test('captured adapter copies each track, and a child first turn is the delegated task without memory_set [AC:context-snapshot-oracle#AC-5]', async (t) => {
  const repoRoot = createTempDir(t, 'snap-fork-repo-');
  const stateDir = createTempDir(t, 'snap-fork-state-');
  const probe = createCapturedScriptedAdapter({
    parentSessionId: 'parent-session',
    parent: [() => ({ stopReason: 'end', assistantParts: [{ type: 'text', text: 'p' }] })],
    child: [(input) => {
      input.messages[0].parts[0].text = 'MUTATED';
      input.tools.push({ name: 'memory_set', description: 'nope', inputSchema: {} });
      return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'c' }] };
    }]
  });
  const original = {
    sessionId: 'child-session',
    systemPrompt: 'child system',
    messages: [{ id: 'm', sessionId: 'child-session', role: 'user', parts: [{ type: 'text', text: 'original task' }], createdAt: '2026-01-01T00:00:00.000Z' }],
    tools: [{ name: 'read_file', description: 'read', inputSchema: { type: 'object' } }]
  };
  await probe.runTurn(original);
  assert.equal(probe.childInputs.length, 1);
  assert.equal(probe.parentInputs.length, 0);
  assert.equal(probe.childInputs[0].messages[0].parts[0].text, 'original task');
  assert.deepEqual(probe.childInputs[0].tools.map((tool) => tool.name), ['read_file']);
  assert.equal(original.messages[0].parts[0].text, 'MUTATED');
  assert.equal(probe.inputsBySession('child-session').length, 1);

  const savedSkills = process.env.RAW_AGENT_AGENTS_SKILLS;
  process.env.RAW_AGENT_AGENTS_SKILLS = '0';
  const box = { parentId: '' };
  const adapter = createCapturedScriptedAdapter({
    parentSessionId: () => box.parentId,
    parent: [
      () => ({
        stopReason: 'tool_use',
        assistantParts: [{
          type: 'tool_call',
          toolCallId: 'spawn-1',
          name: 'spawn_subagent',
          input: {
            prompt: 'delegated task only',
            allowed_tools: ['read_file', 'memory_get', 'memory_set', 'grep']
          }
        }]
      }),
      () => ({ stopReason: 'end', assistantParts: [{ type: 'text', text: 'parent done' }] })
    ],
    child: [
      () => ({ stopReason: 'end', assistantParts: [{ type: 'text', text: 'child done' }] })
    ]
  });
  let runtime;
  t.after(async () => {
    if (savedSkills === undefined) delete process.env.RAW_AGENT_AGENTS_SKILLS;
    else process.env.RAW_AGENT_AGENTS_SKILLS = savedSkills;
    if (runtime) await runtime.destroy().catch(() => {});
  });
  runtime = new RawAgentRuntime({ repoRoot, stateDir, modelAdapter: adapter });
  runtime.store.setDaemonControl('tool_exposure_settings', { mode: 'full', pinnedGroups: {} });
  const session = runtime.createChatSession({
    title: 'parent',
    message: 'PARENT_ONLY_SECRET please delegate this'
  });
  box.parentId = session.id;
  await runtime.runSession(session.id);

  assert.ok(adapter.childInputs.length >= 1);
  const child = adapter.childInputs[0];
  const childText = JSON.stringify(child.messages);
  assert.equal(childText.includes('PARENT_ONLY_SECRET'), false);
  assert.match(childText, /delegated task only/);
  assert.equal((child.systemPrompt ?? '').includes('PARENT_ONLY_SECRET'), false);
  const names = offeredToolNames(child);
  assert.equal(names.includes('memory_set'), false);
  assert.equal(names.includes('read_file'), true);
  assert.equal(names.includes('memory_get') || names.includes('grep'), true);
  const snap = renderContextSnapshot(child, { stablePrefix: child.cacheStablePrefix, sessionId: child.sessionId });
  assert.equal(snap.includes('PARENT_ONLY_SECRET'), false);
  assert.match(snap, /delegated task only/);
  assert.match(snap, /system: <STABLE_SYSTEM /);
  assert.equal(snap.includes('memory_set'), false);
  assert.match(snap, /read_file/);
  assert.equal(adapter.parentInputs.length >= 1, true);
  assert.equal(adapter.parentInputs[0].sessionId, session.id);
  assert.notEqual(child.sessionId, session.id);
});

test('dual-compact summary input keeps a tool stub and the structured window [AC:context-snapshot-oracle#AC-6]', async (t) => {
  const dir = createTempDir(t, 'snap-compact-');
  const store = new SqliteStateStore(join(dir, 'state.db'));
  t.after(() => store.db.close());
  const windowTokens = resolveMaxContextTokens(process.env);
  const structuredTokens = Math.floor(windowTokens * 0.5);
  const hygieneTokens = Math.floor(windowTokens * 0.85);
  const session = store.createSession({
    title: 'bot chat',
    mode: 'chat',
    agentId: 'bot-a',
    metadata: { canonicalBotChat: true, botId: 'bot-a' }
  });
  const oldDump = `${'h'.repeat(400)}UNIQUE_OLD_TOOL_DUMP_${'Z'.repeat(800)}`;
  const recentDump = `RECENT_TOOL_FULL_${'Q'.repeat(800)}`;
  const turns = Array.from({ length: 24 }, (_, i) => ({
    role: 'user',
    parts: [{ type: 'text', text: `mid-${i}` }]
  }));
  const planned = [
    { role: 'user', parts: [{ type: 'text', text: 'pad' }] },
    { role: 'assistant', parts: [{ type: 'tool_call', toolCallId: 'old', name: 'bash', input: { command: 'old' } }] },
    { role: 'tool', parts: [{ type: 'tool_result', toolCallId: 'old', name: 'bash', ok: true, content: oldDump }] },
    ...turns,
    { role: 'assistant', parts: [{ type: 'tool_call', toolCallId: 'new', name: 'bash', input: { command: 'new' } }] },
    { role: 'tool', parts: [{ type: 'tool_result', toolCallId: 'new', name: 'bash', ok: true, content: recentDump }] }
  ];
  const withoutPad = estimateMessageTokens(planned.slice(1));
  const textTokens = Math.max(1, structuredTokens - withoutPad - 4);
  planned[0] = { role: 'user', parts: [{ type: 'text', text: 'P'.repeat(textTokens * 4) }] };
  for (const message of planned) store.appendMessage(session.id, message.role, message.parts);
  const tokens = estimateMessageTokens(store.foldMessages(session.id));
  assert.ok(tokens >= structuredTokens && tokens < hygieneTokens);

  const adapter = createCapturedScriptedAdapter({
    summarize: () => ['Goal: ship', 'Constraints: none', 'Progress: started', 'Decisions: sqlite', 'Files: a.ts', 'Next steps: test'].join('\n')
  });
  adapter.contextWindow = windowTokens;
  const host = {
    store,
    stateDir: dir,
    modelAdapter: adapter,
    extensionRegistry: createExtensionRegistry(),
    turnShapeBySession: new Map(),
    emitTrace() {},
    prepareMessagesForModel: async (_session, messages) => messages
  };
  const result = await autoCompactSession(host, {
    repoRoot: dir,
    stateDir: dir,
    session: store.getSession(session.id),
    agent: { id: 'bot-a', name: 'bot-a', role: 'assistant', instructions: '', capabilities: [] }
  });
  assert.ok(result.replaced);
  assert.equal(adapter.summaryInputs.length, 1);
  const asked = adapter.summaryInputs[0];
  const results = toolResults(asked);
  assert.ok(results.some((item) => item.name === 'bash' && item.stub));
  assert.equal(JSON.stringify(asked.messages).includes('UNIQUE_OLD_TOOL_DUMP'), false);
  assert.equal(JSON.stringify(asked.messages).includes('RECENT_TOOL_FULL_'), false);
  const snap = renderContextSnapshot({
    sessionId: session.id,
    systemPrompt: '',
    messages: asked.messages,
    tools: []
  }, { sessionId: session.id });
  assert.match(snap, /tool-stub: bash <STUB>/);
  assert.match(snap, /Structured compaction/);
  for (const section of ['Goal', 'Constraints', 'Progress', 'Decisions', 'Files', 'Next steps']) {
    assert.match(snap, new RegExp(section));
  }
  assert.match(snap, /mid-0/);
  assert.equal(snap.includes('UNIQUE_OLD_TOOL_DUMP'), false);
  assert.equal(snap.includes('RECENT_TOOL_FULL_'), false);
});
