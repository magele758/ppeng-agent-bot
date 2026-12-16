import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { deflateSync } from 'node:zlib';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { RawAgentRuntime } from '../dist/runtime.js';
import { BotGoalService } from '../dist/bots/goals/service.js';
import { tickBotGoals } from '../dist/bots/goals/scheduler.js';
import { classifyGoalMessage, isSelfContainedBotWork } from '../dist/bots/goals/intake.js';
import { applyConcurrentBotForks, coordinatorViewOf, pendingBotWorkPieces } from '../dist/bots/concurrent-fork.js';
import { forkOpeningMessage } from '../dist/bots/fork-inheritance.js';
import { embedReplyQuotes } from '../dist/reply-quote.js';
import { requestHumanRun } from '../dist/session/human-continuation.js';
import { withAttachmentContent } from '../dist/ingestion/message-attachments.js';
import { sharedExposureKey } from '../dist/bots/shared-context-isolation.js';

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

function userMessageAfter(store, sid, before) {
  return store.foldMessages(sid).find((message) => message.role === 'user' && !before.has(message.id));
}

async function seedIndexedTrigger(runtime, sid, objective, originalNs, newerNs) {
  const first = await runtime.ingestImageBase64(sid, { dataBase64: png(originalNs).toString('base64'), mimeType: 'image/png' });
  const second = await runtime.ingestImageBase64(sid, { dataBase64: png(originalNs + 1).toString('base64'), mimeType: 'image/png' });
  const before = new Set(runtime.store.foldMessages(sid).map((message) => message.id));
  runtime.sendUserMessage(sid, objective, { imageAssetIds: [first.id, second.id] });
  const user = userMessageAfter(runtime.store, sid, before);
  const newer = await runtime.ingestImageBase64(sid, { dataBase64: png(newerNs).toString('base64'), mimeType: 'image/png' });
  runtime.sendUserMessage(sid, `${objective} 新的无关图片`, { imageAssetIds: [newer.id] });
  return {
    user,
    sourceMessageId: `${user.id}:1`,
    originalUrls: [dataUrl(originalNs), dataUrl(originalNs + 1)],
    newerUrl: dataUrl(newerNs)
  };
}

function revokeMessage(store, sid, message) {
  store.setDaemonControl(sharedExposureKey(sid), {
    revoked: [{ fromSeq: message.seq, toSeq: message.seq, startedAt: '2020-01-01T00:00:00.000Z', endedAt: '2020-01-02T00:00:00.000Z' }]
  });
}

async function dispatchWorker(runtime, bot, sid, goal) {
  const service = new BotGoalService(runtime.store, Date.now, sid);
  bindRunning(runtime.store, service, bot.id, sid, goal, 'subagent');
  const tool = runtime.tools.find((item) => item.name === 'goal_dispatch');
  const result = JSON.parse((await tool.execute({
    session: runtime.store.getSession(sid),
    agent: runtime.store.getAgent(bot.agentId),
    repoRoot: runtime.repoRoot,
    stateDir: runtime.stateDir
  }, { preferredStrategy: 'subagent' })).content);
  assert.equal(result.status, 'waiting', result.content);
  return result.reference.slice('session:'.length);
}

function continuationChild(runtime, goalId) {
  return runtime.store.listSessions().find((session) =>
    session.metadata?.spawnSource === 'bot-goal-continuation' && session.metadata?.botGoalId === goalId);
}

function openingUser(store, childId) {
  return store.foldMessages(childId).find((message) => message.role === 'user');
}

test('multi-intent source id keeps the original trigger images [AC:bot-multiimage-flow-fixes#AC-2]', async (t) => {
  const adapter = new CaptureAdapter();
  const runtime = runtimeWith(t, adapter);
  const objective = '请修复登录页并按这两张图改样式';

  const dispatched = openBot(runtime, 'IndexedDispatch');
  const dispatchSeed = await seedIndexedTrigger(runtime, dispatched.sid, objective, 51, 59);
  const dispatchService = new BotGoalService(runtime.store, Date.now, dispatched.sid);
  const dispatchGoal = dispatchService.create({
    botId: dispatched.bot.id,
    sessionId: dispatched.sid,
    title: objective,
    objective,
    sourceMessageId: dispatchSeed.sourceMessageId,
    resumeRequested: true
  });
  const workerId = await dispatchWorker(runtime, dispatched.bot, dispatched.sid, dispatchGoal);
  const workerOpening = openingUser(runtime.store, workerId);
  assert.equal(imageParts(workerOpening).length, 2);
  const workerCall = await until(() => adapter.calls.find((item) => item.sessionId === workerId));
  const workerUrls = await resolvedUrls(workerCall);
  assert.deepEqual(workerUrls.urls.sort(), dispatchSeed.originalUrls.sort());
  assert.equal(workerUrls.urls.includes(dispatchSeed.newerUrl), false);

  const continued = openBot(runtime, 'IndexedContinue');
  const continueSeed = await seedIndexedTrigger(runtime, continued.sid, objective, 61, 69);
  const continueService = new BotGoalService(runtime.store, Date.now, continued.sid);
  const continueGoal = continueService.create({
    botId: continued.bot.id,
    sessionId: continued.sid,
    title: objective,
    objective,
    sourceMessageId: continueSeed.sourceMessageId,
    resumeRequested: true
  });
  await tickBotGoals(runtime.goalRuntimeHost());
  const child = continuationChild(runtime, continueGoal.id);
  assert.ok(child, 'indexed continuation child');
  const opening = openingUser(runtime.store, child.id);
  assert.equal(imageParts(opening).length, 2);
  const call = await until(() => adapter.calls.find((item) => item.sessionId === child.id));
  const urls = await resolvedUrls(call);
  assert.deepEqual(urls.urls.sort(), continueSeed.originalUrls.sort());
  assert.equal(urls.urls.includes(continueSeed.newerUrl), false);
});

test('revoked shared exposure blocks goal trigger images [AC:bot-multiimage-flow-fixes#AC-5]', async (t) => {
  const adapter = new CaptureAdapter();
  const runtime = runtimeWith(t, adapter);
  const objective = '请修复登录页并按这两张图改样式';

  const dispatched = openBot(runtime, 'RevokedDispatch');
  const dispatchSeed = await seedIndexedTrigger(runtime, dispatched.sid, objective, 71, 79);
  revokeMessage(runtime.store, dispatched.sid, dispatchSeed.user);
  const dispatchService = new BotGoalService(runtime.store, Date.now, dispatched.sid);
  const dispatchGoal = dispatchService.create({
    botId: dispatched.bot.id,
    sessionId: dispatched.sid,
    title: objective,
    objective,
    sourceMessageId: dispatchSeed.sourceMessageId,
    resumeRequested: true
  });
  const workerId = await dispatchWorker(runtime, dispatched.bot, dispatched.sid, dispatchGoal);
  const workerOpening = openingUser(runtime.store, workerId);
  assert.equal(imageParts(workerOpening).length, 0);
  const workerCall = await until(() => adapter.calls.find((item) => item.sessionId === workerId));
  const workerUrls = await resolvedUrls(workerCall);
  assert.deepEqual(workerUrls.urls, []);

  const continued = openBot(runtime, 'RevokedContinue');
  const continueSeed = await seedIndexedTrigger(runtime, continued.sid, objective, 81, 89);
  revokeMessage(runtime.store, continued.sid, continueSeed.user);
  const continueService = new BotGoalService(runtime.store, Date.now, continued.sid);
  const continueGoal = continueService.create({
    botId: continued.bot.id,
    sessionId: continued.sid,
    title: objective,
    objective,
    sourceMessageId: continueSeed.sourceMessageId,
    resumeRequested: true
  });
  await tickBotGoals(runtime.goalRuntimeHost());
  const child = continuationChild(runtime, continueGoal.id);
  assert.ok(child, 'revoked continuation child');
  const opening = openingUser(runtime.store, child.id);
  assert.equal(imageParts(opening).length, 0);
  const call = await until(() => adapter.calls.find((item) => item.sessionId === child.id));
  const urls = await resolvedUrls(call);
  assert.deepEqual(urls.urls, []);
});

test('concurrent fork keeps a child-owned non-image attachment [AC:bot-multiimage-flow-fixes#AC-3]', async (t) => {
  const adapter = new CaptureAdapter();
  const runtime = runtimeWith(t, adapter);
  const { sid } = openBot(runtime, 'FileFork');
  const body = 'fork-attachment-line\n';
  const ingested = await runtime.ingestAttachmentBase64(sid, {
    dataBase64: Buffer.from(body).toString('base64'),
    fileName: 'brief.txt',
    mimeType: 'text/plain'
  });
  const host = {
    store: runtime.store,
    runSession: (id) => runtime.runSession(id),
    log: { warn() {} }
  };
  runtime.sendUserMessage(sid, '父会话先占着前台', { autoRun: true });
  applyConcurrentBotForks(host, sid, false);
  runtime.sendUserMessage(sid, '', { attachmentIds: [ingested.attachment.id], autoRun: true });
  const created = applyConcurrentBotForks(host, sid, true);
  assert.equal(created.length, 1);
  const childId = created[0];
  const opening = openingUser(runtime.store, childId);
  const text = opening.parts.find((part) => part.type === 'text');
  assert.ok(text?.text.trim(), 'opening text is non-empty');
  const ref = text.attachmentRefs?.[0];
  assert.ok(ref, 'child opening keeps attachmentRefs');
  assert.notEqual(ref.id, ingested.attachment.id);
  const row = runtime.store.getAttachment(ref.id);
  assert.equal(row?.sessionId, childId);
  assert.equal(row?.fileName, 'brief.txt');
  assert.equal(Boolean(row?.imageAssetId), false);
  assert.ok(row.localRelPath?.startsWith(`attachments/${childId}/`));
  assert.equal(existsSync(join(runtime.stateDir, row.localRelPath)), true);
  const expanded = withAttachmentContent([opening], childId, runtime.store, 100000);
  assert.match(JSON.stringify(expanded), new RegExp(ref.id));
  assert.match(JSON.stringify(expanded), /fork-attachment-line/);
  const tool = runtime.tools.find((item) => item.name === 'read_chat_attachment');
  const read = await tool.execute({
    session: runtime.store.getSession(childId),
    stateDir: runtime.stateDir,
    repoRoot: runtime.repoRoot,
    agent: runtime.store.getAgent(runtime.store.getSession(childId).agentId)
  }, { id: ref.id });
  assert.equal(read.ok, true, read.content);
  assert.match(read.content, /fork-attachment-line/);
  assert.ok(await until(() => adapter.calls.find((item) => item.sessionId === childId)), 'forked child model turn');
  await until(() => runtime.store.getSession(childId)?.status !== 'running');

  const other = openBot(runtime, 'ForeignOwner');
  const foreign = await runtime.ingestAttachmentBase64(other.sid, {
    dataBase64: Buffer.from('secret-foreign-line\n').toString('base64'),
    fileName: 'secret.txt',
    mimeType: 'text/plain'
  });
  const sanitized = forkOpeningMessage({
    store: runtime.store,
    parentSessionId: sid,
    childSessionId: childId,
    stateDir: runtime.stateDir,
    taskText: 'check only own attachment',
    triggerParts: [
      {
        type: 'text',
        text: 'check only own attachment',
        attachmentRefs: [
          { id: foreign.attachment.id, name: 'secret.txt' },
          { id: 'att_missing_unknown', name: 'ghost.txt' }
        ]
      }
    ]
  });
  const sanitizedText = sanitized.find((part) => part.type === 'text');
  assert.ok(sanitizedText, 'sanitized opening retains text part');
  assert.equal(sanitizedText.text, 'check only own attachment');
  assert.equal(sanitizedText.attachmentRefs, undefined, 'foreign and missing attachmentRefs must be dropped');
});

test('continuation child dispatching goal_dispatch passes trigger images to final worker unless revoked [AC:bot-multiimage-flow-fixes#AC-2] [AC:bot-multiimage-flow-fixes#AC-5]', async (t) => {
  const objective = '续跑后再派发隔离执行者按两张图修复';

  const runCombo = async (name, revokeBeforeDispatch) => {
    const adapter = new CaptureAdapter();
    const runtime = runtimeWith(t, adapter);
    const origRunTurn = adapter.runTurn.bind(adapter);
    let releaseCont = () => {};
    const contGate = new Promise((resolve) => {
      releaseCont = resolve;
    });
    adapter.runTurn = async (input) => {
      adapter.calls.push(input);
      if (runtime.store.getSession(input.sessionId)?.metadata?.spawnSource === 'bot-goal-continuation') {
        await contGate;
        return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'ok' }] };
      }
      return origRunTurn(input);
    };
    const { bot, sid } = openBot(runtime, name);
    const seed = await seedIndexedTrigger(runtime, sid, objective, revokeBeforeDispatch ? 95 : 91, 99);
    const service = new BotGoalService(runtime.store, Date.now, sid);
    const goal = service.create({
      botId: bot.id,
      sessionId: sid,
      title: objective,
      objective,
      sourceMessageId: seed.sourceMessageId,
      resumeRequested: true
    });
    await tickBotGoals(runtime.goalRuntimeHost());
    const cont = continuationChild(runtime, goal.id);
    assert.ok(cont, 'continuation child spawned');
    await until(() => adapter.calls.find((item) => item.sessionId === cont.id));
    if (revokeBeforeDispatch) revokeMessage(runtime.store, sid, seed.user);

    const dispatchTool = runtime.tools.find((item) => item.name === 'goal_dispatch');
    const dispatchRes = JSON.parse((await dispatchTool.execute({
      session: runtime.store.getSession(cont.id),
      agent: runtime.store.getAgent(bot.agentId),
      repoRoot: runtime.repoRoot,
      stateDir: runtime.stateDir
    }, { preferredStrategy: 'subagent' })).content);
    assert.equal(dispatchRes.status, 'waiting', JSON.stringify(dispatchRes));
    const workerId = dispatchRes.reference.slice('session:'.length);
    const workerOpening = openingUser(runtime.store, workerId);
    const workerCall = await until(() => adapter.calls.find((item) => item.sessionId === workerId));
    const workerUrls = await resolvedUrls(workerCall);
    releaseCont();
    await until(() => runtime.store.getSession(workerId)?.status !== 'running');
    await until(() => runtime.store.getSession(cont.id)?.status !== 'running');
    return { seed, workerOpening, workerUrls };
  };

  const ok = await runCombo('ContThenDispatch', false);
  assert.equal(imageParts(ok.workerOpening).length, 2, 'final worker receives both trigger images from continuation child');
  assert.deepEqual(ok.workerUrls.urls.sort(), ok.seed.originalUrls.sort());
  assert.equal(ok.workerUrls.urls.includes(ok.seed.newerUrl), false);

  const revoked = await runCombo('ContThenDispatchRevoked', true);
  assert.equal(imageParts(revoked.workerOpening).length, 0, 'revoked original trigger must not leak into worker');
  assert.deepEqual(revoked.workerUrls.urls, []);

  // Compound ctl:<requestId>:0 revocation on the canonical chat also blocks continuation -> worker dispatch.
  const ctlAdapter = new CaptureAdapter();
  const ctlRuntime = runtimeWith(t, ctlAdapter);
  const { bot: ctlBot, sid: ctlSid } = openBot(ctlRuntime, 'CtlRevoked');
  const ctlImg = await ctlRuntime.ingestImageBase64(ctlSid, { dataBase64: png(98).toString('base64'), mimeType: 'image/png' });
  const ctlMsg = ctlRuntime.store.appendMessage(
    ctlSid,
    'user',
    [{ type: 'text', text: '复合控制指令图' }, { type: 'image', assetId: ctlImg.id, mimeType: 'image/png' }],
    { key: 'goal-control:req-compound' }
  );
  const ctlService = new BotGoalService(ctlRuntime.store, Date.now, ctlSid);
  const ctlGoal = ctlService.create({
    botId: ctlBot.id,
    sessionId: ctlSid,
    title: '复合控制指令图',
    objective: '复合控制指令图',
    sourceMessageId: 'ctl:req-compound:0',
    resumeRequested: true
  });
  let releaseCtlCont = () => {};
  const ctlContGate = new Promise((resolve) => {
    releaseCtlCont = resolve;
  });
  const origCtlRunTurn = ctlAdapter.runTurn.bind(ctlAdapter);
  ctlAdapter.runTurn = async (input) => {
    ctlAdapter.calls.push(input);
    if (ctlRuntime.store.getSession(input.sessionId)?.metadata?.spawnSource === 'bot-goal-continuation') {
      await ctlContGate;
      return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'ok' }] };
    }
    return origCtlRunTurn(input);
  };
  await tickBotGoals(ctlRuntime.goalRuntimeHost());
  const ctlCont = continuationChild(ctlRuntime, ctlGoal.id);
  assert.ok(ctlCont, 'ctl continuation child spawned');
  await until(() => ctlAdapter.calls.find((item) => item.sessionId === ctlCont.id));
  assert.equal(imageParts(openingUser(ctlRuntime.store, ctlCont.id)).length, 1, 'continuation inherited ctl image before revocation');
  revokeMessage(ctlRuntime.store, ctlSid, ctlMsg);
  const ctlDispatchTool = ctlRuntime.tools.find((item) => item.name === 'goal_dispatch');
  const ctlDispatchRes = JSON.parse((await ctlDispatchTool.execute({
    session: ctlRuntime.store.getSession(ctlCont.id),
    agent: ctlRuntime.store.getAgent(ctlBot.agentId),
    repoRoot: ctlRuntime.repoRoot,
    stateDir: ctlRuntime.stateDir
  }, { preferredStrategy: 'subagent' })).content);
  assert.equal(ctlDispatchRes.status, 'waiting', JSON.stringify(ctlDispatchRes));
  const ctlWorkerId = ctlDispatchRes.reference.slice('session:'.length);
  assert.equal(imageParts(openingUser(ctlRuntime.store, ctlWorkerId)).length, 0, 'revoked ctl:<id>:0 trigger must not leak into worker');
  releaseCtlCont();
  await until(() => ctlRuntime.store.getSession(ctlWorkerId)?.status !== 'running');
  await until(() => ctlRuntime.store.getSession(ctlCont.id)?.status !== 'running');
});

test('revoked shared exposure blocks spawn_subagent and concurrent fork image inheritance [AC:bot-multiimage-flow-fixes#AC-5]', async (t) => {
  const adapter = new CaptureAdapter();
  const runtime = runtimeWith(t, adapter);
  const { bot, sid } = openBot(runtime, 'RevokedSubagent');
  const img = await runtime.ingestImageBase64(sid, { dataBase64: png(103).toString('base64'), mimeType: 'image/png' });
  runtime.sendUserMessage(sid, '请分析这张撤销前发过的图', { imageAssetIds: [img.id] });
  const revokedUser = userWithImages(runtime.store, sid);
  revokeMessage(runtime.store, sid, revokedUser);

  // 1) Ordinary spawn_subagent must not copy revoked parent images.
  const spawnTool = runtime.tools.find((item) => item.name === 'spawn_subagent');
  const spawnRes = await spawnTool.execute({
    session: runtime.store.getSession(sid),
    agent: runtime.store.getAgent(bot.agentId),
    repoRoot: runtime.repoRoot,
    stateDir: runtime.stateDir
  }, { prompt: '请独立核查文字要求' });
  assert.equal(spawnRes.ok, true, spawnRes.content);
  const subagentId = spawnRes.metadata?.childSessionId;
  assert.ok(subagentId, 'subagent child session created');
  assert.equal(imageParts(openingUser(runtime.store, subagentId)).length, 0, 'subagent must not inherit revoked parent image');
  const subCall = await until(() => adapter.calls.find((item) => item.sessionId === subagentId));
  assert.deepEqual((await resolvedUrls(subCall)).urls, []);

  // 2) Concurrent fork skips revoked pending pieces and never copies revoked parent images.
  const { sid: forkSid } = openBot(runtime, 'RevokedFork');
  const forkImg = await runtime.ingestImageBase64(forkSid, { dataBase64: png(104).toString('base64'), mimeType: 'image/png' });
  const host = {
    store: runtime.store,
    runSession: (id) => runtime.runSession(id),
    log: { warn() {} }
  };
  runtime.sendUserMessage(forkSid, '父会话先占着前台', { autoRun: true });
  applyConcurrentBotForks(host, forkSid, false);
  runtime.sendUserMessage(forkSid, '撤销这条带图待处理消息', { imageAssetIds: [forkImg.id], autoRun: true });
  const revokedPending = userWithImages(runtime.store, forkSid);
  revokeMessage(runtime.store, forkSid, revokedPending);
  const created = applyConcurrentBotForks(host, forkSid, true);
  assert.equal(created.length, 0, 'revoked pending message must not spawn a concurrent fork');
});

test('fork preserves file attachments beyond 20 image refs and rolls back session and files on insert failure [AC:bot-multiimage-flow-fixes#AC-3]', async (t) => {
  const adapter = new CaptureAdapter();
  const runtime = runtimeWith(t, adapter);
  const { sid } = openBot(runtime, 'ManyAttach');
  const host = {
    store: runtime.store,
    runSession: (id) => runtime.runSession(id),
    log: { warn() {} }
  };

  const ids = [];
  for (let i = 0; i < 20; i += 1) {
    const imgAtt = await runtime.ingestAttachmentBase64(sid, {
      dataBase64: png(120 + i).toString('base64'),
      fileName: `shot-${i}.png`,
      mimeType: 'image/png'
    });
    ids.push(imgAtt.attachment.id);
  }
  const file1 = await runtime.ingestAttachmentBase64(sid, {
    dataBase64: Buffer.from('trailing-file-alpha\n').toString('base64'),
    fileName: 'alpha.txt',
    mimeType: 'text/plain'
  });
  const file2 = await runtime.ingestAttachmentBase64(sid, {
    dataBase64: Buffer.from('trailing-file-beta\n').toString('base64'),
    fileName: 'beta.txt',
    mimeType: 'text/plain'
  });
  ids.push(file1.attachment.id, file2.attachment.id);

  runtime.sendUserMessage(sid, '父会话先占着前台', { autoRun: true });
  applyConcurrentBotForks(host, sid, false);
  runtime.sendUserMessage(sid, '', { attachmentIds: ids, autoRun: true });
  const created = applyConcurrentBotForks(host, sid, true);
  assert.equal(created.length, 1);
  const childId = created[0];
  const opening = openingUser(runtime.store, childId);
  assert.equal(imageParts(opening).length, 20, 'all 20 images copied');
  const textPart = opening.parts.find((part) => part.type === 'text');
  assert.ok(textPart, 'opening retains text carrier');
  assert.deepEqual(
    (textPart.attachmentRefs ?? []).map((ref) => ref.name),
    ['alpha.txt', 'beta.txt'],
    'non-image file attachments after 20 images must not be truncated away'
  );
  await until(() => runtime.store.getSession(childId)?.status !== 'running');

  // Rollback atomicity: fail the 2nd createAttachment call during fork and verify zero orphan session, DB rows, or copied files.
  const failAdapter = new CaptureAdapter();
  const failRuntime = runtimeWith(t, failAdapter);
  const failHost = {
    store: failRuntime.store,
    runSession: (id) => failRuntime.runSession(id),
    log: { warn() {} }
  };
  const { sid: failSid } = openBot(failRuntime, 'RollbackFork');
  const failImg = await failRuntime.ingestImageBase64(failSid, { dataBase64: png(150).toString('base64'), mimeType: 'image/png' });
  const okFile = await failRuntime.ingestAttachmentBase64(failSid, {
    dataBase64: Buffer.from('first-file\n').toString('base64'),
    fileName: 'first.txt',
    mimeType: 'text/plain'
  });
  const boomFile = await failRuntime.ingestAttachmentBase64(failSid, {
    dataBase64: Buffer.from('second-file\n').toString('base64'),
    fileName: 'second.txt',
    mimeType: 'text/plain'
  });
  // Keep autoRun enqueue and applyConcurrentBotForks synchronous with no awaits in between.
  failRuntime.sendUserMessage(failSid, '父会话先占着前台', { autoRun: true });
  applyConcurrentBotForks(failHost, failSid, false);
  failRuntime.sendUserMessage(failSid, '并发分支回滚验证', {
    imageAssetIds: [failImg.id],
    attachmentIds: [okFile.attachment.id, boomFile.attachment.id],
    autoRun: true
  });

  const sessionsBefore = new Set(failRuntime.store.listSessions().map((s) => s.id));
  const imageCountBefore = failRuntime.store.db.prepare('SELECT COUNT(*) AS n FROM image_assets').get().n;
  const attachmentCountBefore = failRuntime.store.db.prepare('SELECT COUNT(*) AS n FROM attachments').get().n;
  const imgDirsBefore = new Set(existsSync(join(failRuntime.stateDir, 'images')) ? readdirSync(join(failRuntime.stateDir, 'images')) : []);
  const attDirsBefore = new Set(existsSync(join(failRuntime.stateDir, 'attachments')) ? readdirSync(join(failRuntime.stateDir, 'attachments')) : []);

  const origCreateAttachment = failRuntime.store.createAttachment.bind(failRuntime.store);
  let attCalls = 0;
  failRuntime.store.createAttachment = (record) => {
    attCalls += 1;
    if (attCalls === 2) throw new Error('simulated attachment insert failure');
    return origCreateAttachment(record);
  };
  try {
    assert.throws(() => applyConcurrentBotForks(failHost, failSid, true), /simulated attachment insert failure/);
  } finally {
    failRuntime.store.createAttachment = origCreateAttachment;
  }

  const sessionsAfter = failRuntime.store.listSessions().map((s) => s.id);
  const orphanSessions = sessionsAfter.filter((id) => !sessionsBefore.has(id));
  assert.deepEqual(orphanSessions, [], 'failed fork must roll back child session');
  assert.equal(
    failRuntime.store.db.prepare('SELECT COUNT(*) AS n FROM image_assets').get().n,
    imageCountBefore,
    'failed fork must roll back child image_assets DB rows'
  );
  assert.equal(
    failRuntime.store.db.prepare('SELECT COUNT(*) AS n FROM attachments').get().n,
    attachmentCountBefore,
    'failed fork must roll back child attachments DB rows'
  );
  const imgDirsAfter = existsSync(join(failRuntime.stateDir, 'images')) ? readdirSync(join(failRuntime.stateDir, 'images')) : [];
  const attDirsAfter = existsSync(join(failRuntime.stateDir, 'attachments')) ? readdirSync(join(failRuntime.stateDir, 'attachments')) : [];
  assert.deepEqual(imgDirsAfter.filter((d) => !imgDirsBefore.has(d)), [], 'failed fork must clean up copied child image files');
  assert.deepEqual(attDirsAfter.filter((d) => !attDirsBefore.has(d)), [], 'failed fork must clean up copied child attachment files');
});
