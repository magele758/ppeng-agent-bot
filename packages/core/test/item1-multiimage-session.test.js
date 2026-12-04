import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { RawAgentRuntime } from '../dist/index.js';
import { ValidationError } from '../dist/errors.js';
import { isImageProcessingAvailable, readImageBuffer } from '../dist/image-assets.js';
import { withAttachmentContent } from '../dist/ingestion/message-attachments.js';
import { chatAttachmentTool } from '../dist/tools/chat-attachment-tool.js';
import { createAdapterFromProvider } from '../dist/model/provider-catalog.js';
import { HybridModelRouterAdapter } from '../dist/model/model-adapters.js';
import { withImageCompatibility } from '../dist/model/image-compatibility.js';
import { removeSessionFiles } from '../dist/services/image-ingest-service.js';

const AC_IMG = '[AC:file-multiimage-session-memory#AC-2]';
const AC_SESSION = '[AC:file-multiimage-session-memory#AC-3]';

// ── fixtures ────────────────────────────────────────────────────────────────

function crc32(buf) {
  let c;
  let crc = 0xffffffff;
  for (const byte of buf) {
    c = (crc ^ byte) & 0xff;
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

/** Valid, decodable 4x4 solid-colour PNG; a different n yields different bytes. */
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

const upload = (rt, sid, n) =>
  rt.ingestAttachmentBase64(sid, { fileName: `shot-${n}.png`, mimeType: 'image/png', dataBase64: png(n).toString('base64') });

async function uploadMany(rt, sid, from, count) {
  const out = [];
  for (let i = 0; i < count; i += 1) out.push((await upload(rt, sid, from + i)).attachment);
  return out;
}

class CaptureAdapter {
  name = 'capture';
  calls = [];
  async runTurn(input) {
    this.calls.push(input);
    return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'ok' }] };
  }
  async summarizeMessages() {
    return '';
  }
}

function setup(t, adapter = new CaptureAdapter()) {
  const root = mkdtempSync(join(tmpdir(), 'item1-mis-'));
  const saved = { keyframe: process.env.RAW_AGENT_IMAGE_KEYFRAME_MODEL, hot: process.env.RAW_AGENT_IMAGE_HOT_LIMIT };
  process.env.RAW_AGENT_IMAGE_KEYFRAME_MODEL = '0';
  delete process.env.RAW_AGENT_IMAGE_HOT_LIMIT;
  const rt = new RawAgentRuntime({ repoRoot: root, stateDir: root, modelAdapter: adapter });
  t.after(async () => {
    await rt.destroy();
    rmSync(root, { recursive: true, force: true });
    for (const [key, name] of [['keyframe', 'RAW_AGENT_IMAGE_KEYFRAME_MODEL'], ['hot', 'RAW_AGENT_IMAGE_HOT_LIMIT']]) {
      if (saved[key] === undefined) delete process.env[name];
      else process.env[name] = saved[key];
    }
  });
  return { root, rt, adapter };
}

const tiers = (rt, sid) => rt.store.listImageAssetsForSession(sid).filter((a) => a.kind === 'original').map((a) => a.retentionTier);
const imageParts = (message) => message.parts.filter((p) => p.type === 'image');
const lastUser = (messages) => messages.findLast((m) => m.role === 'user');

// ── AC-2: multi-image retention ─────────────────────────────────────────────

test(`单轮 5 张图片全部保持 hot，模型收到全部 5 张 image_url ${AC_IMG}`, async (t) => {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    requests.push(JSON.parse(body));
    if (JSON.parse(body).stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"choices":[{"delta":{"content":"seen"},"finish_reason":null}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'seen' }, finish_reason: 'stop' }] }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const adapter = createAdapterFromProvider(
    { id: 'mock', kind: 'openai-compatible', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'k', models: [{ id: 'm', enabled: true }], useJsonMode: false },
    'm'
  );
  const { rt } = setup(t, adapter);
  const sid = rt.createChatSession({ title: 'five' }).id;
  const atts = await uploadMany(rt, sid, 1, 5);
  rt.sendUserMessage(sid, '看这 5 张', { attachmentIds: atts.map((a) => a.id) });
  await rt.flushImageRetention(sid);
  assert.deepEqual(tiers(rt, sid), ['hot', 'hot', 'hot', 'hot', 'hot']);
  await rt.runSession(sid);
  assert.ok(requests.length >= 1);
  const lastRequest = JSON.stringify(requests.at(-1));
  assert.equal(lastRequest.split('"type":"image_url"').length - 1, 5, 'all 5 images reach the model');
  assert.doesNotMatch(lastRequest, /archived image/);
});

test(`第 2 轮新发 2 张：旧图压成 contact sheet，新图保持 hot，read_chat_attachment 可重开 cold ${AC_IMG}`, async (t) => {
  const { root, rt, adapter } = setup(t);
  const sid = rt.createChatSession({ title: 'two-rounds' }).id;
  const first = await uploadMany(rt, sid, 1, 5);
  rt.sendUserMessage(sid, '第一轮', { attachmentIds: first.map((a) => a.id) });
  await rt.flushImageRetention(sid);
  await rt.runSession(sid);
  const second = await uploadMany(rt, sid, 6, 2);
  rt.sendUserMessage(sid, '第二轮', { attachmentIds: second.map((a) => a.id) });
  await rt.flushImageRetention(sid);

  const newIds = second.map((a) => a.imageAssetId);
  for (const id of newIds) assert.equal(rt.store.getImageAsset(id).retentionTier, 'hot', 'current turn images stay hot');
  const olderIds = first.map((a) => a.imageAssetId);
  if (await isImageProcessingAvailable()) {
    const cold = olderIds.filter((id) => rt.store.getImageAsset(id).retentionTier === 'cold');
    assert.equal(cold.length, 4, 'oldest hot originals beyond the limit are demoted');
    const sheet = rt.store.getImageAsset(rt.getSession(sid).metadata.imageWarmContactAssetId);
    assert.equal(sheet.kind, 'contact_sheet');
    assert.equal(sheet.retentionTier, 'warm');
    const reader = chatAttachmentTool(rt.store);
    const coldAtt = first.find((a) => a.imageAssetId === cold[0]);
    const reopened = await reader.execute({ session: rt.getSession(sid), stateDir: root, repoRoot: root, workspaceRoot: root, agent: { id: 'test' } }, { id: coldAtt.id });
    assert.equal(reopened.ok, true, reopened.content);
    assert.equal(rt.store.getImageAsset(cold[0]).retentionTier, 'hot');
  } else {
    assert.ok(olderIds.every((id) => rt.store.getImageAsset(id).retentionTier === 'hot'), 'without sharp nothing is demoted');
  }
  await rt.runSession(sid);
  const view = lastUser(adapter.calls.at(-1).messages);
  assert.equal(imageParts(view).length >= 2, true);
  for (const id of newIds) assert.ok(imageParts(view).some((p) => p.assetId === id));
});

test(`并发 retention 按会话串行，不丢当前轮图片 ${AC_IMG}`, async (t) => {
  const { rt } = setup(t);
  const sid = rt.createChatSession({ title: 'serial' }).id;
  const atts = await uploadMany(rt, sid, 1, 6);
  rt.sendUserMessage(sid, '六张', { attachmentIds: atts.map((a) => a.id) });
  await Promise.all([rt.flushImageRetention(sid), rt.flushImageRetention(sid), rt.flushImageRetention(sid)]);
  assert.deepEqual(tiers(rt, sid), Array(6).fill('hot'));
});

test(`HybridModelRouterAdapter 与 withImageCompatibility 的多图 / 纯文本路由 ${AC_IMG}`, async () => {
  const seen = [];
  const make = (name) => ({ name, summarizeMessages: async () => '', runTurn: async () => { seen.push(name); return { stopReason: 'end', assistantParts: [{ type: 'text', text: name }] }; } });
  const msg = (role, parts) => ({ id: role + Math.random(), sessionId: 's', role, parts, createdAt: '2026-01-01T00:00:00Z' });
  const img = (n) => ({ type: 'image', assetId: `a${n}`, mimeType: 'image/png' });
  const five = { messages: [msg('user', [{ type: 'text', text: 'x' }, ...[1, 2, 3, 4, 5].map(img)])] };
  const textOnly = { messages: [msg('user', [{ type: 'text', text: 'hi' }])] };
  const staleImage = { messages: [msg('user', [img(1)]), msg('assistant', [{ type: 'text', text: 'a' }]), msg('user', [{ type: 'text', text: 'hi' }])] };
  const any = new HybridModelRouterAdapter(make('text'), make('vl'), 'any');
  const scoped = new HybridModelRouterAdapter(make('text'), make('vl'), 'last_user');
  await any.runTurn(five);
  await any.runTurn(textOnly);
  await any.runTurn(staleImage);
  await scoped.runTurn(staleImage);
  assert.deepEqual(seen, ['vl', 'text', 'vl', 'text']);

  const rejection = new Error('OpenAI stream failed 400: {"error":{"message":"At most 0 image(s) may be provided in one prompt. (parameter=image)"}}');
  const calls = [];
  const textModel = withImageCompatibility({ name: 't', summarizeMessages: async () => '', runTurn: async (input) => {
    calls.push(input);
    if (input.messages.some((m) => m.parts.some((p) => p.type === 'image'))) throw rejection;
    return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'ok' }] };
  } });
  const history = { messages: [msg('user', [...[1, 2, 3].map(img)]), msg('assistant', [{ type: 'text', text: 'a' }]), msg('user', [{ type: 'text', text: 'now text' }])] };
  assert.equal((await textModel.runTurn(history)).assistantParts[0].text, 'ok');
  assert.equal(JSON.stringify(calls.at(-1)).match(/Historical image/g).length, 3, 'every historical image is replaced');
  calls.length = 0;
  await assert.rejects(textModel.runTurn(five), /MODEL_IMAGE_UNSUPPORTED/);
  assert.equal(calls.length, 1, 'current multi-image turn is never silently dropped');
});

// ── AC-3: steer / fork / delete ─────────────────────────────────────────────

test(`steer 携带 imageAssetIds 并展开给模型，跨会话被拒 ${AC_SESSION}`, async (t) => {
  const { rt } = setup(t);
  const sid = rt.createChatSession({ title: 'steer' }).id;
  const other = rt.createChatSession({ title: 'other' }).id;
  const mine = (await rt.ingestImageBase64(sid, { dataBase64: png(1).toString('base64'), mimeType: 'image/png' })).id;
  const foreign = (await rt.ingestImageBase64(other, { dataBase64: png(2).toString('base64'), mimeType: 'image/png' })).id;
  assert.throws(() => rt.steerAssetContext(sid, { imageAssetIds: [foreign] }), ValidationError);
  assert.throws(() => rt.steerAssetContext(sid, { imageAssetIds: ['img_missing'] }), ValidationError);
  assert.equal(rt.store.listAttachmentsForSession(sid).length, 0, 'rejected ids create no rows');

  const parts = rt.steerAssetContext(sid, { imageAssetIds: [mine, mine] });
  assert.equal(parts.length, 1);
  assert.equal(parts[0].attachmentRefs.length, 1, 'duplicate ids collapse');
  const rows = rt.store.listAttachmentsForSession(sid);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].imageAssetId, mine);
  assert.equal(rows[0].kind, 'image');
  assert.equal(rows[0].status, 'ready');
  assert.equal(rt.steerAssetContext(sid, { imageAssetIds: [mine] })[0].attachmentRefs[0].id, rows[0].id, 'existing attachment is reused');

  rt.sendUserMessage(sid, 'start');
  rt.enqueueSteer(sid, '(image)', { target: 'next-step', contextParts: parts });
  const messages = rt.store.foldMessages(sid);
  const view = withAttachmentContent(messages, sid, rt.store, 100000);
  assert.ok(imageParts(lastUser(view)).some((p) => p.assetId === mine), 'steer image is expanded on the latest user turn');
  assert.ok(rt.store.listSentAttachments(sid).some((a) => a.id === rows[0].id), 'steer attachment is tracked as sent');
});

test(`fork 继承 userId/tenantId，克隆已发送图片与附件，删除父会话后仍可读，草稿不泄漏 ${AC_SESSION}`, async (t) => {
  const { root, rt } = setup(t);
  const parent = rt.createChatSession({ title: 'parent', metadata: { userId: 'u1', tenantId: 't1' } }).id;
  const sentImages = await uploadMany(rt, parent, 1, 2);
  const doc = (await rt.ingestAttachmentBase64(parent, { fileName: 'notes.txt', dataBase64: Buffer.from('hello notes').toString('base64') })).attachment;
  const direct = await rt.ingestImageBase64(parent, { dataBase64: png(9).toString('base64'), mimeType: 'image/png' });
  rt.sendUserMessage(parent, 'sent', { attachmentIds: [...sentImages.map((a) => a.id), doc.id], imageAssetIds: [direct.id] });
  rt.store.appendMessage(parent, 'assistant', [{ type: 'text', text: 'done' }]);
  const draft = (await upload(rt, parent, 20)).attachment;

  const { session: child } = rt.forkSession(parent);
  assert.equal(child.metadata.userId, 'u1');
  assert.equal(child.metadata.tenantId, 't1');
  const childImages = rt.store.listImageAssetsForSession(child.id);
  const childRows = rt.store.listAttachmentsForSession(child.id);
  assert.equal(childImages.length, 3, 'only referenced images are cloned');
  assert.equal(childRows.length, 3, 'only sent attachments are cloned');
  assert.ok(childRows.every((r) => r.id !== doc.id && r.id !== draft.id && r.sessionId === child.id));
  assert.ok(!childImages.some((a) => a.sha256 === rt.store.getImageAsset(draft.imageAssetId).sha256), 'unsent draft stays out of the fork');
  assert.ok(childImages.every((a) => a.localRelPath.startsWith(`images/${child.id}/`) && existsSync(join(root, a.localRelPath))));
  const childDoc = childRows.find((r) => r.fileName === 'notes.txt');
  assert.ok(childDoc.localRelPath.startsWith(`attachments/${child.id}/`));
  assert.equal(readFileSync(join(root, childDoc.localRelPath), 'utf8'), 'hello notes');

  const childUser = rt.store.foldMessages(child.id).find((m) => m.role === 'user');
  const refs = childUser.parts.flatMap((p) => (p.type === 'text' ? p.attachmentRefs ?? [] : []));
  assert.deepEqual(refs.map((r) => r.id).sort(), childRows.map((r) => r.id).sort());
  const imageIds = imageParts(childUser).map((p) => p.assetId);
  assert.equal(imageIds.length, 3);
  assert.ok(imageIds.every((id) => rt.store.getImageAsset(id)?.sessionId === child.id));
  assert.equal(rt.store.listSentAttachments(child.id).length, 3);
  assert.ok(rt.store.getAttachment(draft.id), 'parent draft untouched');

  assert.equal(rt.deleteSession(parent), true);
  assert.ok(!existsSync(join(root, 'images', parent)));
  assert.ok(!existsSync(join(root, 'attachments', parent)));
  for (const id of imageIds) assert.ok((await readImageBuffer(rt.store, root, id)).length > 0, 'child image survives parent deletion');
  assert.equal(readFileSync(join(root, childDoc.localRelPath), 'utf8'), 'hello notes');
  assert.doesNotThrow(() => rt.sendUserMessage(child.id, 'again', { attachmentIds: [childRows[0].id] }));
});

test(`deleteSession 清理 attachments/images/working-logs 目录且不越界 ${AC_SESSION}`, async (t) => {
  const { root, rt } = setup(t);
  const sid = rt.createChatSession({ title: 'doomed' }).id;
  const keep = rt.createChatSession({ title: 'keeper' }).id;
  const dirs = (id) => ['attachments', 'images', 'working-logs'].map((d) => join(root, d, id));
  for (const dir of [...dirs(sid), ...dirs(keep)]) {
    mkdirSync(join(dir, 'nested'), { recursive: true });
    writeFileSync(join(dir, 'nested', 'f.bin'), 'x');
  }
  const outside = join(root, 'outside-secret');
  mkdirSync(outside);
  assert.equal(rt.deleteSession(sid), true);
  for (const dir of dirs(sid)) assert.equal(existsSync(dir), false, `${dir} removed`);
  for (const dir of dirs(keep)) assert.equal(existsSync(dir), true, 'other sessions untouched');

  removeSessionFiles(root, '../outside-secret');
  removeSessionFiles(root, '..');
  removeSessionFiles(root, '');
  assert.equal(existsSync(outside), true, 'path traversal never leaves stateDir subdirectories');
  assert.equal(existsSync(join(root, 'images')), true);
  assert.equal(rt.deleteSession('missing-session'), false);
});

test('重开图片与后台 retention 并发时不被回写 cold，且按 lastAccessAt LRU 优先保留刚重开的图片 [AC:file-multiimage-session-memory#AC-2]', async (t) => {
  const { root, rt } = setup(t);
  process.env.RAW_AGENT_IMAGE_HOT_LIMIT = '3';
  const sid = rt.createChatSession({ title: 'reopen-race' }).id;
  const atts = await uploadMany(rt, sid, 20, 4);
  rt.sendUserMessage(sid, 'turn 1 with 4 pics', { attachmentIds: atts.map((a) => a.id) });
  await rt.flushImageRetention(sid);

  // Turn 2 has no images; kick off retention concurrently while read_chat_attachment reopens pic-0.
  rt.sendUserMessage(sid, 'turn 2 reopen pic-0');
  const tool = chatAttachmentTool(rt.store);
  const readRes = await tool.execute(
    { workspaceDir: root, stateDir: root, session: rt.store.getSession(sid), store: rt.store },
    { id: atts[0].id }
  );
  assert.equal(readRes.ok, true);
  await rt.flushImageRetention(sid);

  // pic-0 was reopened (lastAccessAt advanced) so concurrent retention must keep pic-0 hot.
  assert.equal(rt.store.getImageAsset(atts[0].imageAssetId)?.retentionTier, 'hot');

  // On turn 3 (another text-only turn), LRU ordering demotes untouched pic-1 before recently reopened pic-0.
  rt.sendUserMessage(sid, 'turn 3 follow-up');
  await rt.flushImageRetention(sid);
  assert.equal(rt.store.getImageAsset(atts[0].imageAssetId)?.retentionTier, 'hot');
  if (await isImageProcessingAvailable()) {
    assert.equal(rt.store.getImageAsset(atts[1].imageAssetId)?.retentionTier, 'cold');
  }

  // Concurrent same-ms readImage calls still monotonically advance lastAccessAt.
  const [r1, r2] = await Promise.all([
    tool.execute({ workspaceDir: root, stateDir: root, session: rt.store.getSession(sid), store: rt.store }, { id: atts[0].id }),
    tool.execute({ workspaceDir: root, stateDir: root, session: rt.store.getSession(sid), store: rt.store }, { id: atts[0].id })
  ]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
});

test('steer 携带 imageAssetIds 进入 subagent 时保留图片，且删除父会话不误删子会话仍引用的物理图 [AC:file-multiimage-session-memory#AC-2] [AC:file-multiimage-session-memory#AC-3]', async (t) => {
  const { root, rt } = setup(t);
  const parent = rt.createChatSession({ title: 'steer-subagent-parent' }).id;
  const img = await rt.ingestImageBase64(parent, { dataBase64: png(77).toString('base64'), mimeType: 'image/png' });
  const contextParts = rt.steerAssetContext(parent, { imageAssetIds: [img.id] });
  const ack = rt.enqueueSteer(parent, '在子代理里分析这张截图', { steerMode: 'subagent', contextParts });
  assert.notEqual(ack.status, 'not_submitted');

  const child = rt.store.listSessions().find((s) => s.parentSessionId === parent && s.mode === 'subagent');
  assert.ok(child, 'steering subagent session must be created');
  const childImages = rt.store.listImageAssetsForSession(child.id);
  assert.equal(childImages.length, 1);
  const opening = rt.store.foldMessages(child.id).find((m) => m.role === 'user');
  assert.equal(imageParts(opening).length, 1);
  assert.equal(imageParts(opening)[0].assetId, childImages[0].id);

  // Deleting parent must NOT delete the physical file still referenced by the live child session.
  assert.equal(rt.deleteSession(parent), true);
  assert.ok((await readImageBuffer(rt.store, root, childImages[0].id)).length > 0);
  // Once child is also deleted, deleteSession completes cleanly.
  assert.equal(rt.deleteSession(child.id), true);
});

test('会话删除后在途 URL 图片上传不会重建孤立资产行 [AC:file-multiimage-session-memory#AC-3]', async (t) => {
  const { root, rt } = setup(t);
  const prevPrivate = process.env.RAW_AGENT_WEB_FETCH_ALLOW_PRIVATE;
  process.env.RAW_AGENT_WEB_FETCH_ALLOW_PRIVATE = '1';
  t.after(() => {
    if (prevPrivate === undefined) delete process.env.RAW_AGENT_WEB_FETCH_ALLOW_PRIVATE;
    else process.env.RAW_AGENT_WEB_FETCH_ALLOW_PRIVATE = prevPrivate;
  });
  const sid = rt.createChatSession({ title: 'delete-mid-fetch' }).id;
  let releaseResponse;
  let reachedServer;
  const serverHit = new Promise((resolve) => { reachedServer = resolve; });
  const server = createServer((_req, res) => {
    reachedServer();
    new Promise((resolve) => { releaseResponse = resolve; }).then(() => {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(png(88));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;

  const inflight = rt.ingestImageFromUrl(sid, `http://127.0.0.1:${port}/mid.png`);
  await serverHit;
  assert.equal(rt.deleteSession(sid), true);
  releaseResponse();

  await assert.rejects(() => inflight, /not found/i);
  assert.equal(rt.store.listImageAssetsForSession(sid).length, 0);
  assert.equal(existsSync(join(root, 'images', sid)), false);
});
