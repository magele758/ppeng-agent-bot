import assert from 'node:assert/strict';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  RawAgentRuntime,
  redactToolContent,
  writeToolExposure,
  type RunContext,
  type ToolContract,
} from '@ppeng/agent-core';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import {
  classifyVoiceToolTier,
  evaluateVoiceToolExecution,
  formatVoiceToolOutput,
  isPureFillerTranscript,
  isVoiceReadOnlyTool,
  resolveHotPluggableToolsFromSearch,
  selectInitialVoiceTools,
  VOICE_L0_READONLY_TOOL_NAMES,
} from '../dist/realtime-voice-tool-policy.js';

function tool(name: string, overrides: Partial<ToolContract> = {}): ToolContract {
  return {
    name,
    description: name,
    inputSchema: {},
    approvalMode: 'never',
    sideEffectLevel: 'none',
    async execute() { return { ok: true, content: '' }; },
    ...overrides,
  };
}

function boot(t: TestContext, extraTools: ToolContract[] = []) {
  const repoRoot = createTempDir(t, 'realtime-voice-tool-policy-');
  const stateDir = join(repoRoot, 'state');
  const runtime = new RawAgentRuntime({
    repoRoot,
    stateDir,
    extraTools,
    modelAdapter: {
      name: 'voice-policy-test',
      async runTurn() { return { stopReason: 'end', assistantParts: [] }; },
      async summarizeMessages() { return ''; },
    },
  });
  t.after(() => runtime.destroy());
  const session = runtime.store.createSession({
    title: 'Voice policy',
    mode: 'chat',
    agentId: 'general',
    metadata: { permissionMode: 'auto' },
  });
  const agent = runtime.store.getAgent(session.agentId);
  assert.ok(agent);
  const context: RunContext = { repoRoot, stateDir, session, agent };
  return { runtime, context, sessionId: session.id };
}

function registeredTool(runtime: RawAgentRuntime, name: string): ToolContract {
  const found = runtime.availableTools().find(candidate => candidate.name === name);
  assert.ok(found, `expected registered tool ${name}`);
  return found;
}

function names(tools: ToolContract[]): string[] {
  return tools.map(candidate => candidate.name);
}

test('classifies named changes and delegations even when they claim no side effects [AC:realtime-agent-v2#AC-3]', () => {
  const delegates = ['claude_code', 'codex_exec', 'cursor_agent', 'bot_delegate', 'goal_stack'];
  const approval = [
    'bash', 'bg_run', 'work_evidence', 'mcp_stock_read', 'goal_dispatch', 'goal_checkpoint',
    'wait_for', 'bot_create', 'bot_update', 'bot_open', 'bot_work_control_set', 'bot_room_create',
    'bot_room_update', 'bot_room_delete', 'bot_room_remove_member', 'bot_room_post',
    'lab_settings_update',
  ];
  for (const name of delegates) {
    assert.equal(classifyVoiceToolTier(tool(name)), 'L3_delegate', name);
    assert.equal(isVoiceReadOnlyTool(tool(name)), false, name);
  }
  for (const name of approval) {
    assert.equal(classifyVoiceToolTier(tool(name)), 'L2_approval', name);
    assert.equal(isVoiceReadOnlyTool(tool(name)), false, name);
  }
  for (const name of ['write_file', 'edit_file', 'TodoWrite']) {
    assert.equal(classifyVoiceToolTier(tool(name)), 'L1_controlled_edit', name);
  }
  assert.equal(VOICE_L0_READONLY_TOOL_NAMES.has('list_files'), false);
  assert.equal(isVoiceReadOnlyTool(tool('list_files')), false);
  assert.equal(classifyVoiceToolTier(tool('workspace_list')), 'L0_readonly');
  for (const name of ['quote_get', 'fundamentals_get', 'news_search']) {
    assert.equal(isVoiceReadOnlyTool(tool(name, { sideEffectLevel: 'system' })), true, name);
  }
  assert.equal(isVoiceReadOnlyTool(tool('read_file', { approvalMode: 'always' })), false);
  assert.equal(isVoiceReadOnlyTool({ name: 'read_file', needsApproval: true }), false);
  assert.equal(isVoiceReadOnlyTool({ ...tool('read_file'), needsApproval: true }), false);
});

test('advertises conditional read_file and evaluates its actual local and remote arguments [AC:realtime-agent-v2#AC-3] [AC:realtime-agent-v2#AC-6]', async (t) => {
  const { runtime, context, sessionId } = boot(t, [tool('read_file', { approvalMode: 'always' })]);
  const readFile = registeredTool(runtime, 'read_file');
  assert.equal(typeof readFile.needsApproval, 'function');
  assert.equal(isVoiceReadOnlyTool(readFile), true);
  assert.equal(selectInitialVoiceTools(runtime, sessionId).find(candidate => candidate.name === readFile.name), readFile);

  const path = 'notes.txt';
  const local = await evaluateVoiceToolExecution(readFile, context, undefined, { path }, 'auto');
  assert.equal(local.tier, 'L0_readonly');
  assert.equal(local.decision, 'execute');
  const remote = await evaluateVoiceToolExecution(readFile, context, undefined, { path, machineId: 'other-machine' }, 'auto');
  assert.equal(remote.tier, 'L0_readonly');
  assert.equal(remote.decision, 'require_approval');
  assert.equal(remote.policyMandated, true);
  assert.deepEqual(remote.approvalCauses, ['remote_machine', 'conditional_needs_approval']);
  const brokenApproval = await evaluateVoiceToolExecution({
    name: readFile.name,
    async needsApproval() { throw new Error('could not check the workspace'); },
  }, context, undefined, { path }, 'auto');
  assert.equal(brokenApproval.decision, 'deny');
});

test('applies tool and file approval policy and preserves attachment reads in ask mode [AC:realtime-agent-v2#AC-6]', async (t) => {
  const { runtime, context, sessionId } = boot(t);
  const readFile = registeredTool(runtime, 'read_file');
  const protectedRead = await evaluateVoiceToolExecution(
    readFile, context,
    { pathRules: [{ toolPattern: 'read_file', match: 'exact', pathPrefix: 'restricted', when: 'always' }] },
    { path: 'restricted/notes.txt' }, 'auto',
  );
  assert.equal(protectedRead.decision, 'require_approval');
  assert.equal(protectedRead.policyMandated, true);
  assert.deepEqual(protectedRead.approvalCauses, ['path_policy']);
  assert.match(protectedRead.reason ?? '', /policy-mandated.*path_policy/);
  const ruleRead = await evaluateVoiceToolExecution(
    readFile, context, { rules: [{ toolPattern: 'read_*', match: 'glob', when: 'always' }] }, {}, 'auto',
  );
  assert.equal(ruleRead.decision, 'require_approval');
  assert.equal(ruleRead.policyMandated, true);
  assert.deepEqual(ruleRead.approvalCauses, ['tool_policy']);
  const mcp = await evaluateVoiceToolExecution(tool('mcp_fixture_lookup'), context, undefined, {}, 'auto');
  assert.equal(mcp.tier, 'L2_approval');
  assert.equal(mcp.decision, 'require_approval');
  assert.equal(mcp.policyMandated, true);
  assert.deepEqual(mcp.approvalCauses, ['tier_l2']);
  const alwaysTool = await evaluateVoiceToolExecution(tool('read_file', { approvalMode: 'always' }), context, undefined, {}, 'auto');
  assert.equal(alwaysTool.decision, 'require_approval');
  assert.equal(alwaysTool.policyMandated, true);
  assert.deepEqual(alwaysTool.approvalCauses, ['always_approval']);
  const conditionalOnly = await evaluateVoiceToolExecution({
    name: 'grep_files', approvalMode: 'never', needsApproval: async () => true,
  }, context, undefined, {}, 'auto');
  assert.equal(conditionalOnly.decision, 'require_approval');
  assert.equal(conditionalOnly.policyMandated, true);
  assert.deepEqual(conditionalOnly.approvalCauses, ['conditional_needs_approval']);
  const askOnly = await evaluateVoiceToolExecution(registeredTool(runtime, 'grep_files'), context, undefined, {}, 'ask');
  assert.equal(askOnly.decision, 'require_approval');
  assert.equal(askOnly.policyMandated, false);
  assert.deepEqual(askOnly.approvalCauses, ['permission_mode_ask']);
  assert.match(askOnly.reason ?? '', /^Voice tool requires user approval \(permission_mode_ask\)$/);
  const editInPlan = await evaluateVoiceToolExecution(registeredTool(runtime, 'write_file'), context, undefined, {}, 'plan');
  assert.equal(editInPlan.decision, 'deny');

  runtime.setPermissionMode(sessionId, { mode: 'ask' });
  const advertised = names(selectInitialVoiceTools(runtime, sessionId));
  for (const name of ['read_chat_attachment', 'search_chat_attachment']) {
    const attachment = registeredTool(runtime, name);
    assert.ok(advertised.includes(name), name);
    const auto = await evaluateVoiceToolExecution(attachment, context, undefined, {}, 'auto');
    const ask = await evaluateVoiceToolExecution(attachment, context, undefined, {}, 'ask');
    assert.equal(auto.decision, 'execute', name);
    assert.equal(ask.decision, 'require_approval', name);
    assert.equal(ask.policyMandated, true, name);
    assert.deepEqual(ask.approvalCauses, ['permission_mode_ask', 'permission_mode_gate'], name);
  }
});

test('a restricted Bot keeps core retrieval and trusted meta tools while other tools stay scoped [AC:realtime-agent-v2#AC-3]', (t) => {
  const { runtime } = boot(t, [tool('quote_get', { sideEffectLevel: 'system' })]);
  const bot = runtime.createBot({ name: 'Herdr 管理员' });
  runtime.updateBot(bot.id, { allowedTools: ['task_get'] });
  const sessionId = bot.canonicalSessionId;
  const extras = {
    extraMetaTools: [tool('inspect_goals'), tool('dispatch_agent_task', { approvalMode: 'always' }), tool('goal_stack')],
  };
  const advertised = names(selectInitialVoiceTools(runtime, sessionId, extras));
  for (const name of [
    'read_file', 'glob_files', 'grep_files', 'memory_search', 'memory_get', 'history_search',
    'history_read', 'read_chat_attachment', 'search_chat_attachment', 'tool_search',
    'search_skills', 'load_skill', 'task_get', 'inspect_goals',
  ]) {
    assert.ok(advertised.includes(name), name);
  }
  assert.equal(advertised.includes('quote_get'), false);
  assert.equal(advertised.includes('goal_stack'), false);
  const nonCanonical = runtime.store.createSession({
    title: 'Independent chat',
    agentId: bot.agentId,
    mode: 'chat',
    metadata: { canonicalBotChat: true, botId: bot.id, allowedTools: ['task_get'], permissionMode: 'auto' },
  });
  assert.deepEqual(names(selectInitialVoiceTools(runtime, nonCanonical.id, extras)), ['task_get']);
  const bounded = names(selectInitialVoiceTools(runtime, sessionId, { ...extras, maxDirectTools: 5 }));
  assert.equal(bounded.length, 5);
  assert.ok(bounded.includes('read_file'));
  assert.ok(bounded.includes('inspect_goals'));

  runtime.setPermissionMode(sessionId, { mode: 'plan' });
  const plan = names(selectInitialVoiceTools(runtime, sessionId, extras));
  assert.ok(plan.includes('read_file'));
  assert.equal(plan.includes('dispatch_agent_task'), false);

  const session = runtime.getSession(sessionId);
  assert.ok(session);
  runtime.store.updateSession(sessionId, { metadata: { ...session.metadata, permissionMode: 'deny' } });
  assert.deepEqual(selectInitialVoiceTools(runtime, sessionId, extras), []);
});

test('hot-plugs real legacy and enhanced tool_search hits without re-advertising them [AC:realtime-agent-v2#AC-3]', async (t) => {
  const { runtime, context, sessionId } = boot(t, [
    tool('quote_get', { sideEffectLevel: 'system' }),
    tool('fundamentals_get', { sideEffectLevel: 'system' }),
  ]);
  const search = registeredTool(runtime, 'tool_search');
  const direct = new Set(names(selectInitialVoiceTools(runtime, sessionId)));
  assert.ok(direct.has(search.name));
  for (const [searchStrategy, name] of [['legacy', 'quote_get'], ['enhanced', 'fundamentals_get']]) {
    assert.equal(direct.has(name), false, name);
    writeToolExposure(runtime.store, { searchStrategy });
    const result = await search.execute(context, { query: name, limit: 1 });
    assert.equal(result.ok, true, result.content);
    assert.ok(JSON.parse(result.content).hits.some(hit => hit.name === name), result.content);
    const hot = names(resolveHotPluggableToolsFromSearch(runtime, sessionId, result.content, direct));
    assert.deepEqual(hot, [name]);
    direct.add(name);
    assert.deepEqual(resolveHotPluggableToolsFromSearch(runtime, sessionId, result.content, direct), []);
  }
  writeToolExposure(runtime.store, { mode: 'full' });
  assert.equal(names(selectInitialVoiceTools(runtime, sessionId)).includes(search.name), false);
});

test('the advertised legacy tool_search finds workspace tools omitted from the voice budget [AC:realtime-agent-v2#AC-3]', async (t) => {
  const { runtime, context, sessionId } = boot(t);
  writeToolExposure(runtime.store, { searchStrategy: 'legacy' });
  const initial = selectInitialVoiceTools(runtime, sessionId, { maxDirectTools: 4 });
  const advertised = new Set(names(initial));
  assert.equal(advertised.has('workspace_list'), false);
  const search = initial.find(candidate => candidate.name === 'tool_search');
  assert.ok(search);
  const result = await search.execute(context, { query: 'workspace_list', limit: 1 });
  assert.equal(result.ok, true, result.content);
  assert.deepEqual(names(resolveHotPluggableToolsFromSearch(runtime, sessionId, result.content, advertised)), ['workspace_list']);
});

test('limits text and JSON hot-plugs and excludes delegate, unavailable, failed, and informational hits [AC:realtime-agent-v2#AC-3]', (t) => {
  const candidates = ['quote_get', 'fundamentals_get', 'news_search', 'mcp_voice_test', 'mcp_voice_failed'];
  const { runtime, sessionId } = boot(t, candidates.map(name => tool(name, { approvalMode: name.startsWith('mcp_') ? 'auto' : 'never' })));
  const hit = (name: string) => ({ source: 'local_tool', state: 'loaded', name });
  const raw = JSON.stringify({
    hits: [
      hit('goal_stack'), hit('bot_delegate'), hit('no_such_tool'),
      { ...hit('news_search'), source: 'capability' },
      { ...hit('mcp_voice_failed'), state: 'load_failed' },
      ...['quote_get', 'fundamentals_get', 'write_file', 'mcp_voice_test', 'read_file', 'workspace_list', 'task_list'].map(hit),
    ],
  });
  const hot = names(resolveHotPluggableToolsFromSearch(runtime, sessionId, raw, new Set()));
  assert.deepEqual(hot, ['quote_get', 'fundamentals_get', 'read_file', 'workspace_list']);
  const text = 'Matches:\n- `quote_get`: Current quote\n- `fundamentals_get`: Company figures';
  const almostFull = new Set(Array.from({ length: 23 }, (_, index) => `advertised_${index}`));
  assert.deepEqual(names(resolveHotPluggableToolsFromSearch(runtime, sessionId, text, almostFull)), ['quote_get']);
  almostFull.add('quote_get');
  assert.deepEqual(resolveHotPluggableToolsFromSearch(runtime, sessionId, text, almostFull), []);

  runtime.setPermissionMode(sessionId, { mode: 'plan' });
  const changes = JSON.stringify({ hits: [hit('write_file'), hit('mcp_voice_test')] });
  assert.deepEqual(resolveHotPluggableToolsFromSearch(runtime, sessionId, changes, new Set()), []);
  runtime.setPermissionMode(sessionId, { mode: 'auto' });
  const session = runtime.getSession(sessionId);
  assert.ok(session);
  runtime.store.updateSession(sessionId, { metadata: { ...session.metadata, allowedTools: ['read_file'] } });
  assert.deepEqual(resolveHotPluggableToolsFromSearch(runtime, sessionId, text, new Set()), []);
});

test('resolveHotPluggableToolsFromSearch strictly rejects non-L0 and approval-mandatory tools [AC:realtime-agent-v2#AC-3]', (t) => {
  const { runtime, sessionId } = boot(t, [
    tool('mcp_voice_lookup', { approvalMode: 'auto' }),
    tool('claude_code', { approvalMode: 'never' }),
    tool('goal_stack', { approvalMode: 'never' }),
    tool('quote_get', { approvalMode: 'always' }),
    { ...tool('fundamentals_get'), needsApproval: true as unknown as ToolContract['needsApproval'] },
  ]);
  const blocked = [
    'write_file', 'edit_file', 'TodoWrite', 'bash', 'mcp_voice_lookup',
    'claude_code', 'goal_stack', 'quote_get', 'fundamentals_get',
  ];
  const raw = JSON.stringify({ hits: blocked.map(name => ({ source: 'local_tool', state: 'loaded', name })) });
  assert.deepEqual(resolveHotPluggableToolsFromSearch(runtime, sessionId, raw, new Set()), []);
});

test('keeps full skill text in chat and drops long code from the spoken output [AC:realtime-agent-v2#AC-3]', () => {
  const source = [
    '# Release procedure',
    '- Check the target and record the result.',
    '```js',
    'internalExampleLine();\n'.repeat(100),
    '```',
    '- Verify the final status.',
  ].join('\n');
  const output = formatVoiceToolOutput('load_skill', { ok: true, content: source }, {});
  assert.equal(output.chatContent, source);
  assert.match(output.modelOutput, /Release procedure/);
  assert.match(output.modelOutput, /Check the target/);
  assert.match(output.modelOutput, /Verify the final status/);
  assert.doesNotMatch(output.modelOutput, /internalExampleLine/);
  assert.match(output.modelOutput, /完整内容已写入对话卡片/);
  assert.equal(output.truncated, true);
  assert.ok(output.modelOutput.length <= 1200);
  assert.ok(output.summary.length > 0 && output.summary.length <= 160);
  assert.doesNotMatch(output.summary, /[\r\n]/);
});

test('hides environment markers and credential patterns from both speech fields [AC:realtime-agent-v2#AC-3]', () => {
  const env = { OPENAI_API_KEY: 'example-environment-secret-value' };
  const rawCredentials = ['sk-exampleSecret12345', 'ghp_exampleSecret12345', 'abc.def.signed-token', 'private-pass-7'];
  const content = [
    `Service key: ${env.OPENAI_API_KEY}`,
    rawCredentials[0], rawCredentials[1], `Bearer ${rawCredentials[2]}`, `password=${rawCredentials[3]}`,
  ].join('\n');
  const output = formatVoiceToolOutput('read_file', { ok: true, content }, env);
  assert.equal(output.chatContent, redactToolContent(content, env));
  assert.match(output.chatContent, /\[REDACTED:OPENAI_API_KEY\]/);
  for (const spoken of [output.modelOutput, output.summary]) {
    assert.match(spoken, /（已隐藏敏感信息）/);
    assert.doesNotMatch(spoken, /\[REDACTED:/);
    for (const secret of [...rawCredentials, env.OPENAI_API_KEY]) {
      assert.equal(spoken.includes(secret), false, 'credential visible to speech');
    }
  }
  const long = `Status: ready.\n${'Detailed status. '.repeat(130)}\nEnd of report.`;
  const oversized = formatVoiceToolOutput('read_file', { ok: true, content: long }, {});
  assert.equal(oversized.chatContent, long);
  assert.ok(oversized.modelOutput.length <= 1200);
  assert.ok(oversized.summary.length <= 160);
  assert.match(oversized.modelOutput, /完整内容已写入对话卡片/);
  assert.equal(oversized.truncated, true);

  const structured = JSON.stringify({ password: 'plain structured secret', log: 'password="quoted log secret"' });
  const spokenJson = formatVoiceToolOutput('read_file', { ok: true, content: structured }, {});
  assert.equal(spokenJson.chatContent, structured);
  assert.deepEqual(JSON.parse(spokenJson.modelOutput), {
    password: '（已隐藏敏感信息）', log: 'password="（已隐藏敏感信息）"',
  });
});

test('filters standalone Chinese and English waiting phrases while preserving answers [AC:realtime-agent-v2#AC-1] [AC:realtime-agent-v2#AC-3]', () => {
  for (const text of ['请稍等。', ' 好的，我帮您查一下！ ', 'One moment, let me check.', ' ONE MOMENT, LET ME CHECK… ']) {
    assert.equal(isPureFillerTranscript(text), true, text);
  }
  for (const text of [
    '', '好的，订单已发货。', '请稍等，检查结果已经发到群里。',
    'One moment, let me check. Your balance is $42.', 'Let me check whether order 430 has shipped.',
  ]) {
    assert.equal(isPureFillerTranscript(text), false, text);
  }
});
