import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { deflateSync } from 'node:zlib';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { RawAgentRuntime } from '../dist/runtime.js';
import { BotGoalService } from '../dist/bots/goals/service.js';
import { tickBotGoals } from '../dist/bots/goals/scheduler.js';
import { classifyGoalMessage, isSelfContainedBotWork } from '../dist/bots/goals/intake.js';
import { coordinatorViewOf, pendingBotWorkPieces } from '../dist/bots/concurrent-fork.js';
import { embedReplyQuotes } from '../dist/reply-quote.js';
import { requestHumanRun } from '../dist/session/human-continuation.js';

function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) {
    let c = (crc ^ byte) & 0xff;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function png(n) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(4, 0);
  ihdr.writeUInt32BE(4, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: 4 }, () => [n * 37 % 256, n * 91 % 256, n * 53 % 256]).flat())]);
  const raw = Buffer.concat(Array.from({ length: 4 }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

function dataUrl(n) {
  return `data:image/png;base64,${png(n).toString('base64')}`;
}

class CaptureAdapter {
  constructor() {
    this.name = 'goal-fork-capture';
    this.calls = [];
    this.holdParent = '';
    this.held = false;
    this.release = () => {};
    this.gate = new Promise((resolve) => {
      this.release = resolve;
    });
  }

  async runTurn(input) {
    this.calls.push(input);
    if (this.holdParent && input.sessionId === this.holdParent) {
      this.held = true;
      await this.gate;
    }
    return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'ok' }] };
  }

  async summarizeMessages() {
    return '';
  }
}

function runtimeWith(t, adapter) {
  const dir = createTempDir(t, 'goal-fork-img-');
  const runtime = new RawAgentRuntime({ repoRoot: dir, stateDir: dir, modelAdapter: adapter });
  t.after(async () => {
    adapter.release();
    if (runtime.store.db.isOpen) await runtime.destroy();
  });
  runtime.store.setDaemonControl('tool_exposure_settings', { mode: 'full', pinnedGroups: {} });
  return runtime;
}

function openBot(runtime, name) {
  const bot = runtime.createBot({ name });
  const sid = runtime.openBot(bot.id).sessionId;
  return { bot, sid };
}

function imageParts(message) {
  return (message?.parts ?? []).filter((part) => part.type === 'image');
}

function userWithImages(store, sid) {
  return store.foldMessages(sid).find((message) => message.role === 'user' && imageParts(message).length > 0);
}

async function until(check, tries = 80) {
  for (let i = 0; i < tries; i += 1) {
    const value = check();
    if (value) return value;
    await delay(25);
  }
  return undefined;
}

async function resolvedUrls(call) {
  const wire = call.messages.flatMap((message) => message.parts).filter((part) => part.type === 'image');
  const urls = [];
  for (const part of wire) urls.push(await call.resolveImageDataUrl(part.assetId));
  return { wire, urls };
}

function bindRunning(store, service, botId, sid, goal, strategy) {
  const execution = service.claim(botId, goal.id, { strategy });
  service.updateExecution(botId, execution.id, { sessionId: sid });
  const session = store.getSession(sid);
  store.updateSession(sid, {
    metadata: { ...session.metadata, botGoalId: goal.id, botGoalExecutionId: execution.id }
  });
  return execution;
}

test('bare image placeholders stay chat and attachment-only pieces are kept [AC:bot-multiimage-flow-fixes#AC-3]', async (t) => {
  assert.equal(classifyGoalMessage('(image)').kind, 'chat');
  assert.equal(classifyGoalMessage('(IMAGE)').kind, 'chat');
  assert.equal(classifyGoalMessage('  (attachment) ').kind, 'chat');
  assert.equal(classifyGoalMessage('(Attachment)').kind, 'chat');
  assert.equal(classifyGoalMessage('按这两张图修改登录页').kind, 'new_goal');
  assert.equal(isSelfContainedBotWork('(image)'), true);
  assert.equal(isSelfContainedBotWork('按这两张图修改登录页'), false);

  const runtime = runtimeWith(t, new CaptureAdapter());
  const { sid } = openBot(runtime, 'Attach');
  const message = runtime.store.appendMessage(sid, 'user', [{
    type: 'text',
    text: '',
    attachmentRefs: [{ id: 'att-empty', name: 'brief.txt' }]
  }]);
  requestHumanRun(runtime.store, sid);
  const piece = pendingBotWorkPieces(runtime.store, sid).find((item) => item.id === message.id);
  assert.ok(piece, 'empty text with attachmentRefs must stay pending');
  assert.equal(piece.hasAttachment, true);
  assert.equal(piece.text, '');
});

test('goal_dispatch worker receives both parent trigger images [AC:bot-multiimage-flow-fixes#AC-2]', async (t) => {
  const adapter = new CaptureAdapter();
  const runtime = runtimeWith(t, adapter);
  const { bot, sid } = openBot(runtime, 'Dispatch');
  const first = await runtime.ingestImageBase64(sid, { dataBase64: png(11).toString('base64'), mimeType: 'image/png' });
  const second = await runtime.ingestImageBase64(sid, { dataBase64: png(12).toString('base64'), mimeType: 'image/png' });
  const task = '请修复登录页并按这两张图改样式';
  runtime.sendUserMessage(sid, task, { imageAssetIds: [first.id, second.id] });
  const user = userWithImages(runtime.store, sid);
  assert.equal(imageParts(user).length, 2);
  const service = new BotGoalService(runtime.store, Date.now, sid);
  const goal = service.create({
    botId: bot.id, sessionId: sid, title: task, objective: task, sourceMessageId: user.id, resumeRequested: true
  });
  bindRunning(runtime.store, service, bot.id, sid, goal, 'subagent');
  const tool = runtime.tools.find((item) => item.name === 'goal_dispatch');
  const ctx = {
    session: runtime.store.getSession(sid),
    agent: runtime.store.getAgent(bot.agentId),
    repoRoot: runtime.repoRoot,
    stateDir: runtime.stateDir
  };
  const result = JSON.parse((await tool.execute(ctx, { preferredStrategy: 'subagent' })).content);
  assert.equal(result.status, 'waiting', result.content);
  const childId = result.reference.slice('session:'.length);
  const opening = runtime.store.foldMessages(childId).find((message) => message.role === 'user');
  assert.equal(imageParts(opening).length, 2);
  const call = await until(() => adapter.calls.find((item) => item.sessionId === childId));
  assert.ok(call, 'worker model turn');
  const { wire, urls } = await resolvedUrls(call);
  assert.equal(wire.length, 2);
  assert.deepEqual(urls.sort(), [dataUrl(11), dataUrl(12)].sort());
});

test('continuation child receives the goal source images [AC:bot-multiimage-flow-fixes#AC-2]', async (t) => {
  const adapter = new CaptureAdapter();
  const runtime = runtimeWith(t, adapter);
  const { bot, sid } = openBot(runtime, 'Continue');
  const first = await runtime.ingestImageBase64(sid, { dataBase64: png(21).toString('base64'), mimeType: 'image/png' });
  const second = await runtime.ingestImageBase64(sid, { dataBase64: png(22).toString('base64'), mimeType: 'image/png' });
  const objective = '请修复登录页并按这两张图改样式';
  runtime.sendUserMessage(sid, objective, { imageAssetIds: [first.id, second.id] });
  runtime.store.appendMessage(sid, 'user', [{
    type: 'text',
    text: '[Tool observations: media returned by tools]\nlater shot'
  }]);
  const user = userWithImages(runtime.store, sid);
  const service = new BotGoalService(runtime.store, Date.now, sid);
  const goal = service.create({
    botId: bot.id, sessionId: sid, title: objective, objective, sourceMessageId: user.id, resumeRequested: true
  });
  await tickBotGoals(runtime.goalRuntimeHost());
  const child = runtime.store.listSessions().find((session) =>
    session.metadata?.spawnSource === 'bot-goal-continuation' && session.metadata?.botGoalId === goal.id);
  assert.ok(child, 'continuation child');
  const opening = runtime.store.foldMessages(child.id).find((message) => message.role === 'user');
  assert.equal(imageParts(opening).length, 2);
  const call = await until(() => adapter.calls.find((item) => item.sessionId === child.id));
  assert.ok(call, 'continuation model turn');
  const { urls } = await resolvedUrls(call);
  assert.deepEqual(urls.sort(), [dataUrl(21), dataUrl(22)].sort());
});

test('running steer queues a continuation that keeps both images [AC:bot-multiimage-flow-fixes#AC-2]', async (t) => {
  const adapter = new CaptureAdapter();
  const runtime = runtimeWith(t, adapter);
  const { bot, sid } = openBot(runtime, 'Steer');
  const service = new BotGoalService(runtime.store, Date.now, sid);
  const foreground = service.create({
    botId: bot.id, sessionId: sid, title: 'Foreground', objective: '整理现有报告', sourceMessageId: 'fixture:fg'
  });
  bindRunning(runtime.store, service, bot.id, sid, foreground, 'direct');
  const first = await runtime.ingestImageBase64(sid, { dataBase64: png(31).toString('base64'), mimeType: 'image/png' });
  const second = await runtime.ingestImageBase64(sid, { dataBase64: png(32).toString('base64'), mimeType: 'image/png' });
  const contextParts = runtime.steerAssetContext(sid, { imageAssetIds: [first.id, second.id] });
  const admitted = runtime.admitHumanSteer(sid, '另外分析这两张图', { clientRequestId: 'img-steer', contextParts });
  assert.equal(admitted.route, 'goal_control');
  const goalId = admitted.receipt.intents[0].goalId;
  const goal = service.get(bot.id, goalId);
  assert.equal(goal.sourceMessageId, admitted.receipt.receiptId);
  assert.equal(String(goal.sourceMessageId).startsWith('ctl:'), false);
  const child = await until(() => runtime.store.listSessions().find((session) =>
    session.metadata?.spawnSource === 'bot-goal-continuation' && session.metadata?.botGoalId === goalId));
  assert.ok(child, 'queued continuation child');
  const opening = runtime.store.foldMessages(child.id).find((message) => message.role === 'user');
  assert.equal(imageParts(opening).length, 2);
  const call = await until(() => adapter.calls.find((item) => item.sessionId === child.id));
  assert.ok(call, 'steer continuation model turn');
  const { urls } = await resolvedUrls(call);
  assert.deepEqual(urls.sort(), [dataUrl(31), dataUrl(32)].sort());
});

test('concurrent fork receives quoted image bytes and keeps the coordinator task text [AC:bot-multiimage-flow-fixes#AC-7]', async (t) => {
  const adapter = new CaptureAdapter();
  const runtime = runtimeWith(t, adapter);
  const { sid } = openBot(runtime, 'Quote');
  adapter.holdParent = sid;
  const quotedBody = `QUOTED-BODY-${'详'.repeat(180)}`;
  const task = '按这两张图修改登录页保持页眉';
  const shared = await runtime.ingestImageBase64(sid, { dataBase64: png(41).toString('base64'), mimeType: 'image/png' });
  const quotedOnly = await runtime.ingestImageBase64(sid, { dataBase64: png(42).toString('base64'), mimeType: 'image/png' });
  const taskOnly = await runtime.ingestImageBase64(sid, { dataBase64: png(43).toString('base64'), mimeType: 'image/png' });
  const quoted = runtime.store.appendMessage(sid, 'assistant', [
    { type: 'text', text: quotedBody },
    { type: 'image', assetId: shared.id, mimeType: 'image/png' },
    { type: 'image', assetId: quotedOnly.id, mimeType: 'image/png' }
  ]);
  runtime.sendUserMessage(sid, 'keep on the parent', { autoRun: true });
  const running = runtime.runHumanSession(sid);
  assert.ok(await until(() => adapter.held), 'parent turn started');
  runtime.sendUserMessage(sid, task, {
    autoRun: true,
    imageAssetIds: [shared.id, taskOnly.id],
    replyTo: { messageId: quoted.id, excerpt: '详' }
  });
  const joined = runtime.runHumanSession(sid);
  const child = await until(() => runtime.listSessions().find((session) =>
    session.parentSessionId === sid && session.mode === 'subagent' && session.metadata?.spawnSource === 'concurrent-bot-work'));
  assert.ok(child, 'forked child');
  const opening = runtime.store.foldMessages(child.id).filter((message) => message.role === 'user')
    .map((message) => message.parts.filter((part) => part.type === 'text').map((part) => part.text).join('\n'))
    .join('\n');
  assert.match(opening, /\[reply-quote\]/);
  assert.match(opening, /QUOTED-BODY-/);
  assert.match(opening, /按这两张图修改登录页保持页眉/);
  const call = await until(() => adapter.calls.find((item) => item.sessionId === child.id));
  assert.ok(call, 'forked child model turn');
  const { wire, urls } = await resolvedUrls(call);
  assert.deepEqual(urls.sort(), [dataUrl(41), dataUrl(42), dataUrl(43)].sort());
  for (const part of wire) {
    assert.equal(runtime.store.getImageAsset(part.assetId)?.sessionId, child.id);
  }
  const viewed = coordinatorViewOf(
    runtime.getSession(sid),
    embedReplyQuotes(runtime.store.foldMessages(sid), (id) => runtime.store.readHistoryById(sid, id))
  );
  const note = viewed.find((message) => message.parts.some((part) => part.type === 'text' && part.text.includes(task)));
  assert.ok(note, 'coordinator note keeps the real task');
  assert.match(note.parts[0].text, /任务摘录：按这两张图修改登录页保持页眉/);
  assert.doesNotMatch(note.parts[0].text, /\[reply-quote\]/);
  assert.doesNotMatch(note.parts[0].text, /QUOTED-BODY-/);
  adapter.release();
  await Promise.all([running, joined]);
});
