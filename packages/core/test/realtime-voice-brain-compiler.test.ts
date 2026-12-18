import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { botInstructions, stripBotTextLoopBoilerplate } from '../dist/bots/bot-facade.js';
import { BotCoachingService } from '../dist/bots/bot-coaching.js';
import { writeBotFinishSettings } from '../dist/bots/goals/finish-settings.js';
import { readFinishWake } from '../dist/bots/goals/finish-wake.js';
import { BotGoalService } from '../dist/bots/goals/service.js';
import { sharedExposureKey } from '../dist/bots/shared-context-isolation.js';
import { DEFAULT_REALTIME_VOICE_SETTINGS } from '../dist/realtime-voice/settings.js';
import {
  compileVoiceBrainContext,
  VOICE_MODALITY_ANCHOR,
} from '../dist/realtime-voice/voice-context-compiler.js';
import { runVoicePostCallHooks } from '../dist/realtime-voice/voice-post-call.js';
import { RawAgentRuntime } from '../dist/runtime.js';

function createTestRuntime(t: test.TestContext) {
  const repoRoot = createTempDir(t, 'rv-brain-repo-');
  const stateDir = createTempDir(t, 'rv-brain-state-');
  const runtime = new RawAgentRuntime({
    repoRoot,
    stateDir,
    modelAdapter: {
      name: 'scripted-voice-test',
      async runTurn() {
        return {
          stopReason: 'end' as const,
          assistantParts: [{ type: 'text' as const, text: 'ok' }],
        };
      },
      async summarizeMessages() {
        return 'summary';
      },
    },
  });
  t.after(async () => {
    await runtime.destroy();
  });
  return { runtime, repoRoot, stateDir };
}

test('[AC:realtime-agent-v2#AC-2] botInstructions stays backward compatible while stripBotTextLoopBoilerplate removes text-loop boilerplate and preserves Chinese persona and SOP', () => {
  const persona = [
    '你是 Herdr 管理员，专门负责本机终端编排、服务健康检查与故障排查。',
    'SOP 1：遇到服务异常先查日志和端口占用，再决定是否重启。',
    'SOP 2：回复保持中文，优先给出根因与可执行下一步。',
  ].join('\n');

  const full = botInstructions({
    name: 'Herdr 管理员',
    title: '运维专家',
    description: '负责管理本机 Herdr 终端与任务调度。',
    persona,
  });

  // Backward compatibility: botInstructions output keeps existing text-loop lines intact.
  assert.match(full, /Use TodoWrite when it helps multi-step work/);
  assert.match(full, /\(session cut\); do not ask the user to start a new chat\./);
  assert.match(full, /bot_room_post/);
  assert.match(full, /create_bot/);
  assert.match(full, /Do not claim you lack that ability/);
  assert.match(full, /You choose the execution style for each request/);

  const stripped = stripBotTextLoopBoilerplate(full);

  // Text-loop boilerplate is removed.
  assert.doesNotMatch(stripped, /TodoWrite/);
  assert.doesNotMatch(stripped, /session cut/);
  assert.doesNotMatch(stripped, /bot_room_post/);
  assert.doesNotMatch(stripped, /Do not claim you lack that ability/);
  assert.doesNotMatch(stripped, /You choose the execution style/);
  assert.doesNotMatch(stripped, /goal_stack/);
  assert.doesNotMatch(stripped, /If one sentence answers the question/);

  // Identity, description, Chinese persona, and SOPs are fully preserved.
  assert.match(stripped, /^You are Herdr 管理员 \(运维专家\)\./);
  assert.ok(stripped.includes('负责管理本机 Herdr 终端与任务调度。'));
  assert.ok(stripped.includes('你是 Herdr 管理员，专门负责本机终端编排、服务健康检查与故障排查。'));
  assert.ok(stripped.includes('SOP 1：遇到服务异常先查日志和端口占用，再决定是否重启。'));
  assert.ok(stripped.includes('SOP 2：回复保持中文，优先给出根因与可执行下一步。'));
  assert.equal(stripBotTextLoopBoilerplate(''), '');
});

test('[AC:realtime-agent-v2#AC-2] compileVoiceBrainContext uses non-brevity voice modality anchor and keeps CJK Bot identity within first 500 chars', async (t) => {
  const { runtime } = createTestRuntime(t);
  const bot = runtime.createBot({
    name: 'Herdr 管理员',
    title: '终端调度专家',
    description: '管理本机 Herdr 会话、监控进程和排查故障。',
  });
  const opened = runtime.openBot(bot.id);
  runtime.mergeSessionMetadata(opened.sessionId, {
    persona: '用自然中文对话，涉及运维操作先核实状态再行动。',
  });
  // Refresh agent instructions with a deliberately long English preamble before the Chinese persona
  // to verify CJK persona hoisting still keeps it inside the first 500 characters.
  const existingAgent = runtime.store.getAgent(bot.id)!;
  runtime.store.upsertAgent({
    ...existingAgent,
    instructions: [
      `You are ${bot.name} (${bot.title}).`,
      'Additional operational reference notes: '.repeat(12).trim(),
      'Persona: 用自然中文对话，涉及运维操作先核实状态再行动。',
      'Use TodoWrite when it helps multi-step work; bookkeeping is not the deliverable.',
      'This is a long-lived conversation. Older turns are compacted and keyframes are kept (session cut); do not ask the user to start a new chat.',
    ].join('\n'),
  });

  const ctx = await compileVoiceBrainContext(runtime, opened.sessionId, {
    settings: { ...DEFAULT_REALTIME_VOICE_SETTINGS, enabled: true, endpointUrl: 'ws://127.0.0.1:8795/v1/realtime' },
    effectiveToolNames: ['read_file', 'dispatch_agent_task'],
  });

  assert.ok(ctx.instructions.includes(VOICE_MODALITY_ANCHOR));
  assert.doesNotMatch(ctx.instructions, /Keep spoken replies concise and natural/i);
  assert.doesNotMatch(ctx.instructions, /TodoWrite/);
  assert.doesNotMatch(ctx.instructions, /session cut/);

  const first500 = ctx.instructions.slice(0, 500);
  assert.ok(first500.includes('Herdr 管理员'), `Expected Bot name in first 500 chars, got: ${first500}`);
  assert.ok(first500.includes('用自然中文对话'), `Expected CJK persona in first 500 chars, got: ${first500}`);
});

test('[AC:realtime-agent-v2#AC-2] compileVoiceBrainContext injects coaching, active goals, workspace, clock, memory, scoped skills, media, and budget trimming', async (t) => {
  const { runtime, repoRoot } = createTestRuntime(t);

  // Create a workspace skill so skill catalog resolves its description.
  const skillDir = join(repoRoot, 'skills', 'herdr-ops');
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    [
      '---',
      'name: herdr-ops',
      'description: 安全巡检 Herdr 终端与服务状态，执行只读诊断与故障定位。',
      '---',
      '# Herdr Ops',
      'Detailed instructions here.',
    ].join('\n'),
    'utf8'
  );
  await runtime.reloadWorkspaceSkills();

  const bot = runtime.createBot({
    name: '巡检助手',
    title: '值班 SRE',
    description: '负责线上值班、巡检与故障跟踪。',
  });
  const opened = runtime.openBot(bot.id);
  const projectDir = createTempDir(t, 'rv-project-ws-');
  const project = runtime.store.projects().create({
    name: 'Ops Workspace',
    roots: [{ alias: 'ops', path: projectDir, isPrimary: true }],
  });

  runtime.mergeSessionMetadata(opened.sessionId, {
    userId: 'user-voice-1',
    allowedSkills: ['herdr-ops', 'custom-runbook'],
    workspaceBinding: { kind: 'project', projectId: project.id },
  });

  // Save verified coaching contract.
  new BotCoachingService(runtime.store).save(
    bot.id,
    0,
    {
      role: '线上巡检与终端管理员',
      completion: '先查真实日志再给结论',
      requiredSkills: ['herdr-ops'],
    },
    [
      {
        id: 'lesson-check-logs',
        rule: '排查问题前必须先读取最新日志证据',
        source: 'operator-2026-12',
        status: 'verified',
        checks: [{ scenario: 'log check', outcome: 'passed', evidence: 'verified in drill' }],
      },
    ]
  );

  // Create active, blocked, and completed goals (only active/blocked count toward activeGoalCount).
  const goalService = new BotGoalService(runtime.store, () => Date.parse('2026-12-18T07:00:00Z'), opened.sessionId);
  goalService.create({
    botId: bot.id,
    sessionId: opened.sessionId,
    title: '排查网关超时',
    objective: '排查 H20 语音网关 504 原因并给出修复方案',
  });
  const blocked = goalService.create({
    botId: bot.id,
    sessionId: opened.sessionId,
    title: '升级依赖版本',
    objective: '等待维护窗口后升级依赖',
  });
  goalService.block(bot.id, blocked.id, '等待维护窗口');
  const finished = goalService.create({
    botId: bot.id,
    sessionId: opened.sessionId,
    title: '历史巡检',
    objective: '已完成的历史巡检任务',
  });
  goalService.control(bot.id, finished.id, 'cancel');

  // Seed semantic memory for recall.
  runtime.store.agentMemory().set({
    scope: 'user.memory',
    namespace: 'semantic',
    key: 'fact:h20-gateway-port',
    value: '用户线上语音网关部署在 H20 机器 8795 端口，平时偏好先看根因再看修复命令。',
    userId: 'user-voice-1',
    sessionId: opened.sessionId,
    agentId: bot.id,
    importance: 0.9,
    source: 'user_explicit',
  });
  runtime.store.appendMessage(opened.sessionId, 'user', [{ type: 'text', text: '帮我查一下 H20 8795 网关超时情况' }]);

  const fixedNow = new Date('2026-12-18T07:30:00.000Z');
  const effectiveToolNames = [
    'memory_search',
    'history_search',
    'search_skills',
    'load_skill',
    'dispatch_agent_task',
    'inspect_goals',
  ];

  const ctx = await compileVoiceBrainContext(runtime, opened.sessionId, {
    settings: { ...DEFAULT_REALTIME_VOICE_SETTINGS, enabled: true, endpointUrl: 'ws://127.0.0.1:8795/v1/realtime' },
    effectiveToolNames,
    mediaSummary: 'User attached audio clip (18s, speech about 504 gateway errors) and screenshot of dashboard.',
    now: fixedNow,
  });

  assert.equal(ctx.hasCoachingContract, true);
  assert.equal(ctx.activeGoalCount, 2);
  assert.deepEqual(ctx.effectiveToolNames, effectiveToolNames);
  assert.ok(ctx.workspaceSummary.includes(projectDir));
  assert.ok(ctx.mediaSummary.includes('504 gateway errors'));
  assert.ok(ctx.skillSummary.includes('herdr-ops'));
  assert.ok(ctx.skillSummary.includes('[required]'));
  assert.ok(ctx.skillSummary.includes('安全巡检 Herdr 终端与服务状态'));
  assert.ok(ctx.skillSummary.length <= 800);

  // Verify all structured brain sections are injected.
  assert.ok(ctx.instructions.includes('<identity>'));
  assert.ok(ctx.instructions.includes('<coaching>'));
  assert.ok(ctx.instructions.includes('排查问题前必须先读取最新日志证据'));
  assert.ok(ctx.instructions.includes('<workspace>'));
  assert.ok(ctx.instructions.includes(projectDir));
  assert.ok(ctx.instructions.includes('<clock>'));
  assert.ok(ctx.instructions.includes('2026-12-18T07:30:00.000Z'));
  assert.ok(ctx.instructions.includes('<active_goals>'));
  assert.ok(ctx.instructions.includes('排查网关超时'));
  assert.ok(ctx.instructions.includes('等待维护窗口'));
  assert.ok(!ctx.instructions.includes('Use goal_stack with explicit targets'), 'Must not tell voice model to use unexposed goal_stack');
  assert.ok(!ctx.instructions.includes('steer_or_cancel_goal'), 'Must not mention unexposed steer_or_cancel_goal when only inspect_goals is exposed');
  assert.ok(ctx.instructions.includes('<memory>'));
  assert.ok(ctx.instructions.includes('8795'));
  assert.ok(ctx.instructions.includes('memory_search'));
  assert.ok(ctx.instructions.includes('history_search'));
  assert.ok(ctx.instructions.includes('<skills>'));
  assert.ok(ctx.instructions.includes('search_skills'));
  assert.ok(ctx.instructions.includes('load_skill'));
  assert.ok(ctx.instructions.includes('<media>'));
  assert.ok(ctx.instructions.includes('<capabilities>'));
  assert.ok(ctx.instructions.includes('dispatch_agent_task'));
  assert.ok(ctx.instructions.includes('绝不口头假装已完成'));
  assert.ok(ctx.instructions.length <= 9500);

  // contextDigest is stable across seconds-only clock changes and changes on real semantic delta.
  const ctxSameSemantic = await compileVoiceBrainContext(runtime, opened.sessionId, {
    settings: { ...DEFAULT_REALTIME_VOICE_SETTINGS, enabled: true, endpointUrl: 'ws://127.0.0.1:8795/v1/realtime' },
    effectiveToolNames,
    mediaSummary: 'User attached audio clip (18s, speech about 504 gateway errors) and screenshot of dashboard.',
    now: new Date('2026-12-18T07:30:45.000Z'),
  });
  assert.equal(ctxSameSemantic.contextDigest, ctx.contextDigest);

  const ctxChangedMedia = await compileVoiceBrainContext(runtime, opened.sessionId, {
    settings: { ...DEFAULT_REALTIME_VOICE_SETTINGS, enabled: true, endpointUrl: 'ws://127.0.0.1:8795/v1/realtime' },
    effectiveToolNames,
    mediaSummary: 'Updated media attachment: new error log video.',
    now: fixedNow,
  });
  assert.notEqual(ctxChangedMedia.contextDigest, ctx.contextDigest);

  // Strict maxInstructionsChars budget trimming still preserves voice anchor and CJK identity head.
  const ctxTight = await compileVoiceBrainContext(runtime, opened.sessionId, {
    settings: { ...DEFAULT_REALTIME_VOICE_SETTINGS, enabled: true, endpointUrl: 'ws://127.0.0.1:8795/v1/realtime' },
    effectiveToolNames,
    mediaSummary: 'A'.repeat(1100),
    overrideInstructions: 'B'.repeat(1200),
    maxInstructionsChars: 1600,
    now: fixedNow,
  });
  assert.ok(ctxTight.instructions.length <= 1600, `Expected <= 1600 chars, got ${ctxTight.instructions.length}`);
  assert.ok(ctxTight.instructions.includes(VOICE_MODALITY_ANCHOR));
  assert.ok(ctxTight.instructions.slice(0, 500).includes('巡检助手'));
});

test('[AC:realtime-agent-v2#AC-2] compileVoiceBrainContext aligns capabilities strictly with effectiveToolNames', async (t) => {
  const { runtime } = createTestRuntime(t);
  const session = runtime.createChatSession({ title: 'Voice Tool Scope Test' });

  const readOnlyCtx = await compileVoiceBrainContext(runtime, session.id, {
    settings: { ...DEFAULT_REALTIME_VOICE_SETTINGS, enableTools: true },
    effectiveToolNames: ['read_file'],
  });
  assert.ok(readOnlyCtx.instructions.includes('read_file'));
  assert.ok(!readOnlyCtx.instructions.includes('dispatch_agent_task'));
  assert.ok(!readOnlyCtx.instructions.includes('goal_stack'));
  assert.ok(!readOnlyCtx.instructions.includes('memory_search'));

  const noToolsCtx = await compileVoiceBrainContext(runtime, session.id, {
    settings: { ...DEFAULT_REALTIME_VOICE_SETTINGS, enableTools: false },
    effectiveToolNames: ['dispatch_agent_task', 'memory_search'],
  });
  assert.deepEqual(noToolsCtx.effectiveToolNames, []);
  assert.ok(noToolsCtx.instructions.includes('Tools are disabled'));
  assert.ok(!noToolsCtx.instructions.includes('dispatch_agent_task'));
  assert.ok(!noToolsCtx.instructions.includes('memory_search'));

  const omittedToolsCtx = await compileVoiceBrainContext(runtime, session.id, {
    settings: { ...DEFAULT_REALTIME_VOICE_SETTINGS, enableTools: true },
  });
  assert.deepEqual(omittedToolsCtx.effectiveToolNames, []);
  assert.ok(!omittedToolsCtx.instructions.includes('memory_search'));
  assert.ok(!omittedToolsCtx.instructions.includes('search_skills'));
});

test('[AC:realtime-agent-v2#AC-2] compileVoiceBrainContext preserves balanced XML and strict budget under tiny maxInstructionsChars, long English description, and short secrets', async (t) => {
  const { runtime } = createTestRuntime(t);
  const shortSecret = 'x9k2m7';
  const prev = process.env.VOICE_SHORT_API_KEY;
  process.env.VOICE_SHORT_API_KEY = shortSecret;
  t.after(() => {
    if (prev === undefined) delete process.env.VOICE_SHORT_API_KEY;
    else process.env.VOICE_SHORT_API_KEY = prev;
  });

  const bot = runtime.createBot({
    name: '中文调度官',
    title: '调度专家',
    description: 'Detailed English engineering handbook context. '.repeat(14).trim() + ` key=${shortSecret}`,
  });
  const opened = runtime.openBot(bot.id);
  runtime.mergeSessionMetadata(opened.sessionId, {
    persona: '优先使用中文回复，所有运维操作先汇报风险再执行。',
  });

  const ctx = await compileVoiceBrainContext(runtime, opened.sessionId, {
    settings: { ...DEFAULT_REALTIME_VOICE_SETTINGS, enableTools: true },
    effectiveToolNames: ['read_file', 'dispatch_agent_task'],
    mediaSummary: 'Long media summary '.repeat(40),
    maxInstructionsChars: 650,
  });

  assert.ok(ctx.instructions.length <= 650, `Expected <= 650 chars, got ${ctx.instructions.length}`);
  assert.ok(ctx.instructions.includes(VOICE_MODALITY_ANCHOR), 'Modality anchor must survive tight budget');
  assert.ok(!ctx.instructions.includes(shortSecret), 'Short secret must be redacted before budget assembly');
  assert.ok(ctx.instructions.slice(0, 500).includes('中文调度官'));
  assert.ok(ctx.instructions.slice(0, 500).includes('优先使用中文回复'));

  // Every rendered section XML tag must be balanced (no severed closing tags).
  const tags = ['identity', 'voice_instructions', 'coaching', 'workspace', 'clock', 'active_goals', 'memory', 'skills', 'media', 'capabilities'];
  for (const tag of tags) {
    const opens = (ctx.instructions.match(new RegExp(`<${tag}>`, 'g')) ?? []).length;
    const closes = (ctx.instructions.match(new RegExp(`</${tag}>`, 'g')) ?? []).length;
    assert.equal(opens, closes, `Unbalanced <${tag}> tag in tight-budget instructions:\n${ctx.instructions}`);
  }
});

test('[AC:realtime-agent-v2#AC-2] compileVoiceBrainContext preserves dialogue despite pure tool_call waves, hoists summary, projects media, and redacts secrets', async (t) => {
  const { runtime } = createTestRuntime(t);
  const secretValue = 'sk-voice-super-secret-token-987654321';
  const prevSecret = process.env.VOICE_TEST_API_KEY;
  process.env.VOICE_TEST_API_KEY = secretValue;
  t.after(() => {
    if (prevSecret === undefined) delete process.env.VOICE_TEST_API_KEY;
    else process.env.VOICE_TEST_API_KEY = prevSecret;
  });

  const session = runtime.createChatSession({ title: 'Tool Wave History' });
  runtime.store.updateSession(session.id, {
    summary: `Earlier rollout summary with key ${secretValue} kept compact.`,
  });

  // Real user & assistant conversation before a wave of 15 pure tool calls.
  runtime.store.appendMessage(session.id, 'user', [{ type: 'text', text: '我叫小明，请帮我检查部署日志。' }]);
  runtime.store.appendMessage(session.id, 'assistant', [{ type: 'text', text: '收到，我现在去检查部署日志。' }]);

  for (let i = 1; i <= 15; i++) {
    const callId = `tc-${i}`;
    runtime.store.appendMessage(session.id, 'assistant', [
      { type: 'tool_call', toolCallId: callId, name: 'bash', input: { command: `check-step-${i}` } },
    ]);
    runtime.store.appendMessage(session.id, 'tool', [
      {
        type: 'tool_result',
        toolCallId: callId,
        name: 'bash',
        ok: i !== 14,
        content: i === 15 ? `service healthy token=${secretValue}` : `step ${i} ok`,
      },
    ]);
  }

  // Media-only message (image + audio + video).
  runtime.store.appendMessage(session.id, 'user', [
    { type: 'image', assetId: 'img-1', mimeType: 'image/png' },
    { type: 'audio', assetId: 'aud-1', mimeType: 'audio/webm' },
    { type: 'video', assetId: 'vid-1', mimeType: 'video/mp4' },
  ]);

  // Long text + media in a single message must preserve [media: image] even when text > 500 chars.
  runtime.store.appendMessage(session.id, 'user', [
    { type: 'text', text: `请看这张截图：${'背景说明'.repeat(180)}` },
    { type: 'image', assetId: 'img-2', mimeType: 'image/png' },
  ]);

  // Long final reply (> 500 chars) to verify per-seed truncation.
  runtime.store.appendMessage(session.id, 'assistant', [
    { type: 'text', text: `排查完毕：${'日志细节'.repeat(200)}` },
  ]);

  const ctx = await compileVoiceBrainContext(runtime, session.id, {
    settings: { ...DEFAULT_REALTIME_VOICE_SETTINGS },
    effectiveToolNames: ['read_file'],
    maxSeedMessages: 10,
  });

  assert.ok(ctx.seedMessages.length <= 10);
  // Summary is first and redacted.
  assert.ok(ctx.seedMessages[0]?.text.startsWith('[summary] '));
  assert.ok(ctx.seedMessages[0]?.text.includes('[REDACTED:VOICE_TEST_API_KEY]'));
  assert.ok(!ctx.seedMessages[0]?.text.includes(secretValue));

  // Earlier human dialogue is NOT crowded out by 15 pure tool_call turns.
  const allSeedText = ctx.seedMessages.map((m) => m.text).join('\n');
  assert.ok(allSeedText.includes('我叫小明，请帮我检查部署日志。'), `Expected earlier user turn preserved, got:\n${allSeedText}`);
  assert.ok(allSeedText.includes('收到，我现在去检查部署日志。'));

  // Tool calls/results compressed into compact 1-line summary and redacted.
  assert.ok(allSeedText.includes('[tool bash -> ok:'));
  assert.ok(allSeedText.includes('[tool bash -> error:'));
  assert.ok(allSeedText.includes('[REDACTED:VOICE_TEST_API_KEY]'));
  assert.ok(!allSeedText.includes(secretValue));
  assert.ok(!ctx.instructions.includes(secretValue));

  // Media parts projected cleanly, including on long-text+image turn.
  assert.ok(allSeedText.includes('[media: image]'));
  assert.ok(allSeedText.includes('[media: audio]'));
  assert.ok(allSeedText.includes('[media: video]'));
  const longMediaSeed = ctx.seedMessages.find((m) => m.text.includes('请看这张截图'));
  assert.ok(longMediaSeed?.text.includes('[media: image]'), 'Long text must not clip [media: image] tag');

  // Every seed message is <= 500 chars.
  for (const seed of ctx.seedMessages) {
    assert.ok(seed.text.length <= 500, `Seed message exceeded 500 chars (${seed.text.length})`);
  }
});

test('[AC:realtime-agent-v2#AC-2] compileVoiceBrainContext filters revoked shared context from seedMessages and suppresses stale summary', async (t) => {
  const { runtime } = createTestRuntime(t);
  const session = runtime.createChatSession({ title: 'Revoked Shared Context' });
  runtime.store.updateSession(session.id, {
    summary: 'SUMMARY_CONTAINING_REVOKED_GROUP_SECRET',
  });

  const m1 = runtime.store.appendMessage(session.id, 'user', [{ type: 'text', text: '公开消息一：你好' }]);
  const m2 = runtime.store.appendMessage(session.id, 'user', [{ type: 'text', text: '群聊机密消息：REVOKED_ALPHA' }]);
  const m3 = runtime.store.appendMessage(session.id, 'assistant', [{ type: 'text', text: '群聊机密回复：REVOKED_BETA' }]);
  runtime.store.appendMessage(
    session.id,
    'system',
    [{ type: 'text', text: 'COMPACT_REVOKED_PARAPHRASE' }],
    { key: 'compact-summary' }
  );
  const m5 = runtime.store.appendMessage(session.id, 'user', [{ type: 'text', text: '撤销后的新问题：今天天气怎样？' }]);
  const m6 = runtime.store.appendMessage(session.id, 'assistant', [{ type: 'text', text: '撤销后的正常回答：今天晴朗。' }]);

  assert.ok(typeof m1.seq === 'number' && typeof m2.seq === 'number' && typeof m3.seq === 'number');
  assert.ok(typeof m5.seq === 'number' && typeof m6.seq === 'number');

  runtime.store.setDaemonControl(sharedExposureKey(session.id), {
    revoked: [
      {
        fromSeq: m2.seq,
        toSeq: m3.seq,
        startedAt: m2.createdAt,
        endedAt: m3.createdAt,
        pending: false,
      },
    ],
  });

  const ctx = await compileVoiceBrainContext(runtime, session.id, {
    settings: { ...DEFAULT_REALTIME_VOICE_SETTINGS },
    effectiveToolNames: ['read_file'],
  });

  const combined = ctx.seedMessages.map((m) => m.text).join('\n');
  assert.ok(combined.includes('公开消息一：你好'));
  assert.ok(combined.includes('撤销后的新问题：今天天气怎样？'));
  assert.ok(combined.includes('撤销后的正常回答：今天晴朗。'));
  assert.ok(!combined.includes('REVOKED_ALPHA'), 'Revoked user message must be excluded');
  assert.ok(!combined.includes('REVOKED_BETA'), 'Revoked assistant message must be excluded');
  assert.ok(!combined.includes('SUMMARY_CONTAINING_REVOKED_GROUP_SECRET'), 'Session summary must be suppressed after revocation');
  assert.ok(!combined.includes('COMPACT_REVOKED_PARAPHRASE'), 'Compact summary must be suppressed after revocation');
});

test('[AC:realtime-agent-v2#AC-7] runVoicePostCallHooks skips placeholder-only turns, deduplicates memory scheduling by sessionId:callId, and fails open', async (t) => {
  const { runtime } = createTestRuntime(t);
  const session = runtime.createChatSession({
    title: 'Voice Post Call Memory',
    metadata: { userId: 'user-post-1' },
  });

  // Missing session fails open.
  const missing = await runVoicePostCallHooks(runtime, 'non-existent-session', 'call-missing', {
    turns: [
      { role: 'user', text: '你好' },
      { role: 'assistant', text: '你好' },
    ],
  });
  assert.deepEqual(missing, {
    memoryScheduled: false,
    finishPromiseDetected: false,
    finishWakeRegistered: false,
  });

  // Placeholder user turn does not count as substantive exchange.
  const placeholderOnly = await runVoicePostCallHooks(runtime, session.id, 'call-placeholder', {
    turns: [
      { role: 'user', text: '[语音 2.1s]', isPlaceholder: true },
      { role: 'assistant', text: '我听到了你的语音。' },
    ],
  });
  assert.equal(placeholderOnly.memoryScheduled, false);

  // Substantive exchange schedules memory once, and duplicate callId is a no-op.
  const first = await runVoicePostCallHooks(runtime, session.id, 'call-dedup-1', {
    turns: [
      { role: 'user', text: '记住以后我只看中文结论，不要贴冗长原始日志。' },
      { role: 'assistant', text: '好的，已经记下你的偏好，以后只给中文结论。' },
    ],
    now: Date.parse('2026-12-18T08:00:00Z'),
  });
  assert.equal(first.memoryScheduled, true);

  const duplicate = await runVoicePostCallHooks(runtime, session.id, 'call-dedup-1', {
    turns: [
      { role: 'user', text: '记住以后我只看中文结论，不要贴冗长原始日志。' },
      { role: 'assistant', text: '好的，已经记下你的偏好，以后只给中文结论。' },
    ],
    now: Date.parse('2026-12-18T08:00:05Z'),
  });
  assert.equal(duplicate.memoryScheduled, false);

  // A distinct callId schedules again cleanly.
  const secondCall = await runVoicePostCallHooks(runtime, session.id, 'call-dedup-2', {
    turns: [
      { role: 'user', text: '另外我的部署机器叫 ubuntu2。' },
      { role: 'assistant', text: '明白了，记住了部署机器 ubuntu2。' },
    ],
    now: Date.parse('2026-12-18T08:05:00Z'),
  });
  assert.equal(secondCall.memoryScheduled, true);
});

test('[AC:realtime-agent-v2#AC-7] runVoicePostCallHooks detects unbacked verbal promises and registers finish-wake only without active goal or durable wait', async (t) => {
  const { runtime } = createTestRuntime(t);
  const bot = runtime.createBot({
    name: '跟进助手',
    title: '跟进助手',
    description: '负责任务跟进。',
  });
  const opened = runtime.openBot(bot.id);
  const humanMsg = runtime.store.appendMessage(opened.sessionId, 'user', [{ type: 'text', text: '帮我盯着发布进度' }]);
  const baseNow = Date.parse('2026-12-18T09:00:00Z');

  // 1. Completed answer without promise does not trigger promise detection or wake.
  const completed = await runVoicePostCallHooks(runtime, opened.sessionId, 'call-no-promise', {
    turns: [
      { role: 'user', text: '服务正常吗？' },
      { role: 'assistant', text: '稍等，我马上查一下。' },
      { role: 'assistant', text: '已确认，服务目前一切正常。' },
    ],
    now: baseNow,
  });
  assert.equal(completed.finishPromiseDetected, false);
  assert.equal(completed.finishWakeRegistered, false);
  assert.equal(readFinishWake(runtime.store, opened.sessionId), undefined);

  // 1b. Reply waiting on user login/credentials must not arm an autonomous finish wake.
  const needsUser = await runVoicePostCallHooks(runtime, opened.sessionId, 'call-needs-user', {
    turns: [
      { role: 'user', text: '帮我查一下账单' },
      { role: 'assistant', text: '请先登录并提供密码，我稍后再帮你查。' },
    ],
    now: baseNow,
  });
  assert.equal(needsUser.finishPromiseDetected, false);
  assert.equal(needsUser.finishWakeRegistered, false);
  assert.equal(readFinishWake(runtime.store, opened.sessionId), undefined);

  // 2. Unbacked verbal promise ("帮你盯着 / 稍后汇报") with wakeEnabled: false flags detection without registering wake.
  writeBotFinishSettings(runtime.store, { wakeEnabled: false });
  const wakeDisabled = await runVoicePostCallHooks(runtime, opened.sessionId, 'call-promise-disabled', {
    turns: [
      { role: 'user', text: '帮我盯着发布进度' },
      { role: 'assistant', text: '好的，我先帮你盯着，有结果再稍后汇报给你。' },
    ],
    now: baseNow,
  });
  assert.equal(wakeDisabled.finishPromiseDetected, true);
  assert.equal(wakeDisabled.finishWakeRegistered, false);
  assert.equal(readFinishWake(runtime.store, opened.sessionId), undefined);

  // 3. With wakeEnabled: true and no active goal / durable wait, registers a finish wake (even if followed by brief goodbye)
  // and deduplicates repeat teardown for the same sessionId:callId.
  writeBotFinishSettings(runtime.store, { wakeEnabled: true, wakeDelayMinutes: 5 });
  const registered = await runVoicePostCallHooks(runtime, opened.sessionId, 'call-promise-register', {
    turns: [
      { role: 'user', text: '帮我盯着发布进度' },
      { role: 'assistant', text: '好的，我帮你盯着，稍后汇报结果。' },
      { role: 'assistant', text: '好，那先这样，再见。' },
    ],
    now: baseNow,
  });
  assert.equal(registered.finishPromiseDetected, true);
  assert.equal(registered.finishWakeRegistered, true);
  const wake = readFinishWake(runtime.store, opened.sessionId);
  assert.ok(wake, 'Expected finish wake to be persisted');
  assert.equal(wake.sessionId, opened.sessionId);
  assert.equal(wake.humanMessageId, humanMsg.id);
  assert.equal(wake.dueAt, baseNow + 5 * 60_000);

  const duplicateWake = await runVoicePostCallHooks(runtime, opened.sessionId, 'call-promise-register', {
    turns: [
      { role: 'user', text: '帮我盯着发布进度' },
      { role: 'assistant', text: '好的，我帮你盯着，稍后汇报结果。' },
    ],
    now: baseNow + 1000,
  });
  assert.equal(duplicateWake.finishPromiseDetected, false);
  assert.equal(duplicateWake.finishWakeRegistered, false);

  // 4. When an active goal already exists in another bot session, promise is already backed -> no wake registered.
  const bot2 = runtime.createBot({
    name: '后台执行助手',
    title: '后台执行助手',
    description: '带活跃目标的助手。',
  });
  const opened2 = runtime.openBot(bot2.id);
  new BotGoalService(runtime.store, () => baseNow, opened2.sessionId).create({
    botId: bot2.id,
    sessionId: opened2.sessionId,
    title: '监控 CI 发布',
    objective: '持续监控 CI 发布并在结束后汇报',
  });

  const backedByGoal = await runVoicePostCallHooks(runtime, opened2.sessionId, 'call-promise-backed', {
    turns: [
      { role: 'user', text: '帮我跑完 CI 后汇报' },
      { role: 'assistant', text: '已经交给后台任务处理，我帮你盯着，完成后稍后汇报给你。' },
    ],
    now: baseNow,
  });
  assert.equal(backedByGoal.finishPromiseDetected, false);
  assert.equal(backedByGoal.finishWakeRegistered, false);
  assert.equal(readFinishWake(runtime.store, opened2.sessionId), undefined);
});
