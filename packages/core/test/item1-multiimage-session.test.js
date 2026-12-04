import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { deflateSync } from 'node:zlib';
import { RawAgentRuntime } from '../dist/index.js';
import { NotFoundError, ValidationError } from '../dist/errors.js';
import { ingestImageAsset, isImageProcessingAvailable, readImageBuffer, reopenImageAsset, touchImageAccess } from '../dist/image-assets.js';
import { waitFor } from './helpers/settle.js';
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

test('重开图片与后台 retention 并发交错控制：同毫秒双 reopen 严格递增，encodeSheet 与 commit 窗口均不回写 cold [AC:file-multiimage-session-memory#AC-2]', async (t) => {
  const { root, rt } = setup(t);
  process.env.RAW_AGENT_IMAGE_HOT_LIMIT = '3';
  const sid = rt.createChatSession({ title: 'reopen-race-controlled' }).id;
  const atts = await uploadMany(rt, sid, 20, 5);
  rt.sendUserMessage(sid, 'turn 1 with 5 pics', { attachmentIds: atts.map((a) => a.id) });
  await rt.flushImageRetention(sid);

  const tool = chatAttachmentTool(rt.store);
  const ctx = () => ({ workspaceDir: root, stateDir: root, session: rt.store.getSession(sid), store: rt.store });

  // 1. Controlled same-millisecond concurrent readImage calls: prove overlap across await access() and strictly monotonic writes.
  const targetId = atts[0].imageAssetId;
  const beforeIso = rt.store.getImageAsset(targetId).lastAccessAt;
  const fixedNow = Date.parse(beforeIso);
  const origNow = Date.now;
  Date.now = () => fixedNow;

  const events = [];
  const writtenIso = [];
  const origGet = rt.store.getImageAsset.bind(rt.store);
  const origUpdate = rt.store.updateImageAsset.bind(rt.store);
  rt.store.getImageAsset = (id) => {
    if (id === targetId) events.push('get');
    return origGet(id);
  };
  rt.store.updateImageAsset = (id, patch) => {
    if (id === targetId && patch.lastAccessAt) {
      events.push('update');
      writtenIso.push(patch.lastAccessAt);
    }
    return origUpdate(id, patch);
  };
  try {
    const [r1, r2] = await Promise.all([
      tool.execute(ctx(), { id: atts[0].id }),
      tool.execute(ctx(), { id: atts[0].id })
    ]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    // touchImageAccess under the same frozen clock also advances monotonically.
    await touchImageAccess(rt.store, targetId);
  } finally {
    rt.store.getImageAsset = origGet;
    rt.store.updateImageAsset = origUpdate;
    Date.now = origNow;
  }
  assert.equal(writtenIso.length, 3, 'both concurrent reopens and touchImageAccess must write lastAccessAt');
  assert.deepEqual(events.slice(0, 2), ['get', 'get'], 'both reopens must overlap before either writes');
  assert.ok(writtenIso[0] > beforeIso, `first write ${writtenIso[0]} must exceed ${beforeIso}`);
  assert.ok(writtenIso[1] > writtenIso[0], `second write ${writtenIso[1]} must strictly exceed first ${writtenIso[0]}`);
  assert.ok(writtenIso[2] > writtenIso[1], `touch write ${writtenIso[2]} must strictly exceed second ${writtenIso[1]}`);
  assert.equal(rt.store.getImageAsset(targetId).lastAccessAt, writtenIso[2]);

  // 2. Deterministic interleaving during encodeSheet: configure keyframe picker HTTP barrier BEFORE
  // turn 2 triggers background retention, reopen pic-0 while retention is paused mid-encodeSheet,
  // then release barrier and verify pic-0 stays hot and excluded from contact sheet.
  if (await isImageProcessingAvailable()) {
    const sid2 = rt.createChatSession({ title: 'reopen-interleave-encode' }).id;
    const atts2 = await uploadMany(rt, sid2, 30, 5);
    rt.sendUserMessage(sid2, 'turn 1 with 5 pics', { attachmentIds: atts2.map((a) => a.id) });
    await rt.flushImageRetention(sid2);

    let pickerReached;
    let releasePicker;
    const pickerHit = new Promise((resolve) => { pickerReached = resolve; });
    const pickerGate = new Promise((resolve) => { releasePicker = resolve; });
    const pickerServer = createServer((_req, res) => {
      pickerReached();
      pickerGate.then(() => {
        res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
        res.end(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ keep: [atts2[0].imageAssetId, atts2[1].imageAssetId] }) } }]
        }));
      });
    });
    await new Promise((resolve) => pickerServer.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => {
      pickerServer.close(resolve);
      pickerServer.closeAllConnections();
    }));
    const prevEnv = {
      modelFlag: process.env.RAW_AGENT_IMAGE_KEYFRAME_MODEL,
      baseUrl: process.env.RAW_AGENT_BASE_URL,
      apiKey: process.env.RAW_AGENT_API_KEY,
      modelName: process.env.RAW_AGENT_MODEL_NAME
    };
    process.env.RAW_AGENT_IMAGE_KEYFRAME_MODEL = '1';
    process.env.RAW_AGENT_BASE_URL = `http://127.0.0.1:${pickerServer.address().port}`;
    process.env.RAW_AGENT_API_KEY = 'test-key';
    process.env.RAW_AGENT_MODEL_NAME = 'picker';
    t.after(() => {
      for (const [k, name] of [
        ['modelFlag', 'RAW_AGENT_IMAGE_KEYFRAME_MODEL'],
        ['baseUrl', 'RAW_AGENT_BASE_URL'],
        ['apiKey', 'RAW_AGENT_API_KEY'],
        ['modelName', 'RAW_AGENT_MODEL_NAME']
      ]) {
        if (prevEnv[k] === undefined) delete process.env[name];
        else process.env[name] = prevEnv[k];
      }
    });

    // Advance turn so all 5 older pics become eligible; hotLimit=3 leaves extras = [pic0, pic1] for one controlled sweep.
    rt.store.appendMessage(sid2, 'user', [{ type: 'text', text: 'turn 2 text only' }]);
    const retentionPromise = rt.flushImageRetention(sid2);
    await pickerHit;
    // Retention has selected [atts2[0], atts2[1]] and is paused mid-encodeSheet; reopen atts2[0] now!
    const reopenedMid = await tool.execute(
      { workspaceDir: root, stateDir: root, session: rt.store.getSession(sid2), store: rt.store },
      { id: atts2[0].id }
    );
    assert.equal(reopenedMid.ok, true);
    releasePicker();
    await retentionPromise;

    assert.equal(rt.store.getImageAsset(atts2[0].imageAssetId)?.retentionTier, 'hot', 'mid-flight reopened image stays hot');
    assert.equal(rt.store.getImageAsset(atts2[1].imageAssetId)?.retentionTier, 'cold', 'untouched extra is demoted to cold');
    const sheetId = rt.getSession(sid2).metadata?.imageWarmContactAssetId;
    const sheet = rt.store.getImageAsset(sheetId);
    assert.ok(sheet, 'contact sheet must be created for remaining demotable image');
    assert.ok(!sheet.derivedFromIds.includes(atts2[0].imageAssetId), 'contact sheet must exclude reopened pic0');
    assert.ok(sheet.derivedFromIds.includes(atts2[1].imageAssetId), 'contact sheet must include demoted pic1');

    // A follow-up sweep obeys LRU recency: demotes untouched pic2 before recently-reopened pic0.
    process.env.RAW_AGENT_IMAGE_KEYFRAME_MODEL = '0';
    await rt.flushImageRetention(sid2);
    assert.equal(rt.store.getImageAsset(atts2[0].imageAssetId)?.retentionTier, 'hot', 'reopened pic0 remains hot under LRU');
    assert.equal(rt.store.getImageAsset(atts2[2].imageAssetId)?.retentionTier, 'cold', 'untouched pic2 is demoted next');

    // 3. Deterministic interleaving at the final commit window (after contact sheet write, before finalDemotable check).
    const sid3 = rt.createChatSession({ title: 'reopen-interleave-commit' }).id;
    const atts3 = await uploadMany(rt, sid3, 40, 4);
    rt.sendUserMessage(sid3, 'turn 1 with 4 pics', { attachmentIds: atts3.map((a) => a.id) });
    await rt.flushImageRetention(sid3);

    let staleContact;
    const origCreateImage = rt.store.createImageAsset.bind(rt.store);
    rt.store.createImageAsset = (asset) => {
      const created = origCreateImage(asset);
      if (asset.kind === 'contact_sheet' && asset.sessionId === sid3) {
        staleContact = created;
        reopenImageAsset(rt.store, sid3, atts3[0].imageAssetId);
      }
      return created;
    };
    try {
      rt.store.appendMessage(sid3, 'user', [{ type: 'text', text: 'turn 2 text only' }]);
      await rt.flushImageRetention(sid3);
    } finally {
      rt.store.createImageAsset = origCreateImage;
    }
    assert.ok(staleContact, 'hook must have intercepted contact sheet creation');
    assert.equal(rt.store.getImageAsset(atts3[0].imageAssetId)?.retentionTier, 'hot', 'commit-window reopen is never clobbered');
    assert.equal(rt.store.getImageAsset(staleContact.id), undefined, 'stale contact sheet DB row must be rolled back');
    assert.equal(existsSync(join(root, staleContact.localRelPath)), false, 'stale contact sheet file must be unlinked');
  }
});

test('带图插话进子代理、队列提升子代理、子代理带图跟进，以及父子删除时物理图保护与彻底回收 [AC:file-multiimage-session-memory#AC-2] [AC:file-multiimage-session-memory#AC-3]', async (t) => {
  const { root, rt, adapter } = setup(t);
  const parent = rt.createChatSession({ title: 'steer-subagent-parent' }).id;
  const imgBytes = png(77);
  const img = await rt.ingestImageBase64(parent, { dataBase64: imgBytes.toString('base64'), mimeType: 'image/png' });

  // 1. Direct image-only steer (placeholder text '(image)') into subagent preserves image and delivers it to model.
  const contextParts = rt.steerAssetContext(parent, { imageAssetIds: [img.id] });
  const ack = rt.enqueueSteer(parent, '(image)', { steerMode: 'subagent', contextParts });
  assert.notEqual(ack.status, 'not_submitted');

  const child1 = rt.store.listSessions().find((s) => s.parentSessionId === parent && s.mode === 'subagent');
  assert.ok(child1, 'steering subagent session must be created');
  const child1Images = rt.store.listImageAssetsForSession(child1.id);
  assert.equal(child1Images.length, 1);
  const opening1 = rt.store.foldMessages(child1.id).find((m) => m.role === 'user');
  assert.equal(imageParts(opening1).length, 1);
  assert.equal(imageParts(opening1)[0].assetId, child1Images[0].id);

  // Wait for child1's automatic run to finish and verify model received the image and can resolve its bytes.
  await waitFor(() => adapter.calls.some((c) => c.sessionId === child1.id), { timeoutMs: 2000 });
  const child1Call = adapter.calls.find((c) => c.sessionId === child1.id);
  const child1WireImg = child1Call.messages.flatMap((m) => m.parts).find((p) => p.type === 'image');
  assert.equal(child1WireImg?.assetId, child1Images[0].id);
  assert.equal(
    await child1Call.resolveImageDataUrl?.(child1Images[0].id),
    `data:image/png;base64,${imgBytes.toString('base64')}`
  );

  // 2. Queued steer with imageAssetIds promoted to a second subagent via promoteSteerToSubagent preserves image too.
  const queued = rt.enqueueSteer(parent, '稍后分析', { target: 'next-run', contextParts });
  assert.notEqual(queued.status, 'not_submitted');
  const promoted = rt.promoteSteerToSubagent(parent, queued.item.id);
  assert.ok(promoted.childSessionId);
  const child2 = rt.getSession(promoted.childSessionId);
  const child2Images = rt.store.listImageAssetsForSession(child2.id);
  assert.equal(child2Images.length, 1);
  const opening2 = rt.store.foldMessages(child2.id).find((m) => m.role === 'user');
  assert.equal(imageParts(opening2).length, 1);
  assert.equal(imageParts(opening2)[0].assetId, child2Images[0].id);
  await waitFor(() => adapter.calls.some((c) => c.sessionId === child2.id), { timeoutMs: 2000 });

  // 3. Subagent follow-up with images (both sendUserMessage and next-step steer into the subagent).
  const follow1Bytes = png(78);
  const follow2Bytes = png(79);
  const follow1 = await rt.ingestImageBase64(child1.id, { dataBase64: follow1Bytes.toString('base64'), mimeType: 'image/png' });
  rt.sendUserMessage(child1.id, '补充一张局部截图', { imageAssetIds: [follow1.id] });
  await rt.runSession(child1.id);
  const follow1Call = adapter.calls.findLast((c) => c.sessionId === child1.id);
  assert.ok(imageParts(lastUser(follow1Call.messages)).some((p) => p.assetId === follow1.id));
  assert.equal(
    await follow1Call.resolveImageDataUrl?.(follow1.id),
    `data:image/png;base64,${follow1Bytes.toString('base64')}`
  );

  const follow2 = await rt.ingestImageBase64(child1.id, { dataBase64: follow2Bytes.toString('base64'), mimeType: 'image/png' });
  const childSteerParts = rt.steerAssetContext(child1.id, { imageAssetIds: [follow2.id] });
  rt.enqueueSteer(child1.id, '再看这张跟进图', { target: 'next-step', contextParts: childSteerParts });
  await rt.runSession(child1.id);
  const follow2Call = adapter.calls.findLast((c) => c.sessionId === child1.id);
  assert.ok(imageParts(lastUser(follow2Call.messages)).some((p) => p.assetId === follow2.id));
  assert.equal(
    await follow2Call.resolveImageDataUrl?.(follow2.id),
    `data:image/png;base64,${follow2Bytes.toString('base64')}`
  );

  // 4. Deleting parent keeps shared physical file while child1 & child2 live; deleting child1 keeps it for child2;
  // deleting the last referencing child (child2) removes the physical file and empty parent images dir cleanly.
  assert.equal(rt.deleteSession(parent), true);
  assert.deepEqual(await readImageBuffer(rt.store, root, child1Images[0].id), imgBytes);
  assert.deepEqual(await readImageBuffer(rt.store, root, child2Images[0].id), imgBytes);
  assert.equal(rt.deleteSession(child1.id), true);
  assert.deepEqual(await readImageBuffer(rt.store, root, child2Images[0].id), imgBytes);
  assert.equal(existsSync(join(root, 'images', child1.id)), false);
  assert.equal(rt.deleteSession(child2.id), true);
  assert.equal(existsSync(join(root, 'images', parent)), false, 'shared parent image dir must be cleaned once last child is deleted');
});

test('会话删除与在途上传协调：URL 图片、URL 文档/图片附件、流式上传及异步落盘均不留孤立行或目录 [AC:file-multiimage-session-memory#AC-3]', async (t) => {
  const { root, rt } = setup(t);
  const prevPrivate = process.env.RAW_AGENT_WEB_FETCH_ALLOW_PRIVATE;
  process.env.RAW_AGENT_WEB_FETCH_ALLOW_PRIVATE = '1';
  t.after(() => {
    if (prevPrivate === undefined) delete process.env.RAW_AGENT_WEB_FETCH_ALLOW_PRIVATE;
    else process.env.RAW_AGENT_WEB_FETCH_ALLOW_PRIVATE = prevPrivate;
  });

  const makeHeldServer = (contentType, body) => {
    let release;
    let reached;
    const hit = new Promise((resolve) => { reached = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    const server = createServer((_req, res) => {
      reached();
      gate.then(() => {
        if (!res.destroyed) {
          res.writeHead(200, { 'content-type': contentType, connection: 'close' });
          res.end(body);
        }
      });
    });
    return {
      server,
      hit,
      release: () => release(),
      close: () => new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      })
    };
  };

  // Case A: in-flight ingestImageFromUrl
  const imgSrv = makeHeldServer('image/png', png(88));
  await new Promise((resolve) => imgSrv.server.listen(0, '127.0.0.1', resolve));
  t.after(() => imgSrv.close());
  const sidA = rt.createChatSession({ title: 'delete-mid-img-url' }).id;
  const inflightImg = rt.ingestImageFromUrl(sidA, `http://127.0.0.1:${imgSrv.server.address().port}/mid.png`);
  await imgSrv.hit;
  assert.equal(rt.deleteSession(sidA), true);
  imgSrv.release();
  await assert.rejects(() => inflightImg, NotFoundError);
  assert.equal(rt.store.listImageAssetsForSession(sidA).length, 0);
  assert.equal(existsSync(join(root, 'images', sidA)), false);

  // Case B: in-flight ingestAttachmentFromUrl (document CSV + image PNG)
  const docSrv = makeHeldServer('text/csv', Buffer.from('a,b\n1,2\n'));
  await new Promise((resolve) => docSrv.server.listen(0, '127.0.0.1', resolve));
  t.after(() => docSrv.close());
  const sidB = rt.createChatSession({ title: 'delete-mid-doc-url' }).id;
  const inflightDoc = rt.ingestAttachmentFromUrl(sidB, {
    url: `http://127.0.0.1:${docSrv.server.address().port}/data.csv`,
    fileName: 'data.csv',
    mimeType: 'text/csv'
  });
  await docSrv.hit;
  assert.equal(rt.deleteSession(sidB), true);
  docSrv.release();
  await assert.rejects(() => inflightDoc, NotFoundError);
  assert.equal(rt.store.listAttachmentsForSession(sidB).length, 0);
  assert.equal(existsSync(join(root, 'attachments', sidB)), false);

  const attImgSrv = makeHeldServer('image/png', png(89));
  await new Promise((resolve) => attImgSrv.server.listen(0, '127.0.0.1', resolve));
  t.after(() => attImgSrv.close());
  const sidB2 = rt.createChatSession({ title: 'delete-mid-att-img-url' }).id;
  const inflightAttImg = rt.ingestAttachmentFromUrl(sidB2, {
    url: `http://127.0.0.1:${attImgSrv.server.address().port}/pic.png`,
    fileName: 'pic.png',
    mimeType: 'image/png'
  });
  await attImgSrv.hit;
  assert.equal(rt.deleteSession(sidB2), true);
  attImgSrv.release();
  await assert.rejects(() => inflightAttImg, NotFoundError);
  assert.equal(rt.store.listAttachmentsForSession(sidB2).length, 0);
  assert.equal(rt.store.listImageAssetsForSession(sidB2).length, 0);
  assert.equal(existsSync(join(root, 'attachments', sidB2)), false);
  assert.equal(existsSync(join(root, 'images', sidB2)), false);

  // Case C: in-flight ingestAttachmentStream deleted mid-stream
  const sidC = rt.createChatSession({ title: 'delete-mid-stream' }).id;
  const stream = new PassThrough();
  const inflightStream = rt.ingestAttachmentStream(sidC, stream, { fileName: 'mid.txt', mimeType: 'text/plain' });
  stream.write(Buffer.from('partial line\n'));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(rt.deleteSession(sidC), true);
  stream.end();
  await assert.rejects(() => inflightStream, NotFoundError);
  assert.equal(rt.store.listAttachmentsForSession(sidC).length, 0);
  assert.equal(existsSync(join(root, 'attachments', sidC)), false);

  // Case D: deleteSession fires AFTER ingestImageAsset's initial session check (during async mkdir/writeFile).
  const sidD = rt.createChatSession({ title: 'delete-mid-write' }).id;
  const origList = rt.store.listImageAssetsForSession.bind(rt.store);
  let deletedMidWrite = false;
  rt.store.listImageAssetsForSession = (id) => {
    const rows = origList(id);
    if (id === sidD && !deletedMidWrite) {
      deletedMidWrite = true;
      queueMicrotask(() => { rt.deleteSession(sidD); });
    }
    return rows;
  };
  try {
    await assert.rejects(
      () => ingestImageAsset(rt.store, root, { sessionId: sidD, buffer: png(90), mimeType: 'image/png', sourceType: 'upload' }),
      NotFoundError
    );
  } finally {
    rt.store.listImageAssetsForSession = origList;
  }
  assert.equal(deletedMidWrite, true);
  assert.equal(rt.store.listImageAssetsForSession(sidD).length, 0);
  assert.equal(existsSync(join(root, 'images', sidD)), false);
});
