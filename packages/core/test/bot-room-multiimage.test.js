import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { RawAgentRuntime } from '../dist/index.js';
import { resolveBotPrincipal, principalFromSession } from '../dist/bots/bot-identity.js';
import { BotGoalService } from '../dist/bots/goals/service.js';
import { readImageBuffer } from '../dist/image-assets.js';
import { createAdapterFromProvider } from '../dist/model/provider-catalog.js';
import { bindRoomImageToSession, collectBoundRoomImageParts } from '../dist/rooms/room-images.js';
import { SqliteStateStore } from '../dist/storage.js';


// ── PNG fixture helpers ─────────────────────────────────────────────────────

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

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** Valid, decodable 4x4 solid-colour PNG; each distinct n produces distinct bytes & sha256. */
function png(n) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(4, 0);
  ihdr.writeUInt32BE(4, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const pixel = [(n * 37) % 256, (n * 91) % 256, (n * 53) % 256];
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: 4 }, () => pixel).flat())]);
  const raw = Buffer.concat(Array.from({ length: 4 }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

function pngDataUrl(buf) {
  return `data:image/png;base64,${buf.toString('base64')}`;
}

async function uploadPng(rt, sessionId, fileName, buf) {
  return rt.ingestAttachmentBase64(sessionId, {
    fileName,
    mimeType: 'image/png',
    dataBase64: buf.toString('base64')
  });
}

// ── Test runtime & adapter helpers ──────────────────────────────────────────

class CaptureAdapter {
  name = 'capture';
  calls = [];
  handler = null;

  async runTurn(input) {
    const resolvedImages = new Map();
    for (const msg of input.messages ?? []) {
      for (const part of msg.parts ?? []) {
        if (part.type === 'image' && !resolvedImages.has(part.assetId)) {
          resolvedImages.set(part.assetId, await input.resolveImageDataUrl?.(part.assetId));
        }
      }
    }
    const record = {
      input,
      sessionId: input.sessionId,
      messages: input.messages,
      tools: input.tools,
      resolveImageDataUrl: input.resolveImageDataUrl,
      resolvedImages
    };
    this.calls.push(record);
    if (this.handler) {
      return this.handler(input, record);
    }
    return {
      stopReason: 'end',
      assistantParts: [{ type: 'text', text: `Captured reply #${this.calls.length}` }]
    };
  }

  async summarizeMessages() {
    return '';
  }
}

function createTestRuntime(t, prefix, adapter = new CaptureAdapter()) {
  const repoRoot = createTempDir(t, `${prefix}-repo-`);
  const stateDir = createTempDir(t, `${prefix}-state-`);
  const saved = {
    keyframe: process.env.RAW_AGENT_IMAGE_KEYFRAME_MODEL,
    hot: process.env.RAW_AGENT_IMAGE_HOT_LIMIT
  };
  process.env.RAW_AGENT_IMAGE_KEYFRAME_MODEL = '0';
  delete process.env.RAW_AGENT_IMAGE_HOT_LIMIT;
  const rt = new RawAgentRuntime({ repoRoot, stateDir, modelAdapter: adapter });
  t.after(async () => {
    await rt.destroy();
    for (const [key, name] of [
      ['keyframe', 'RAW_AGENT_IMAGE_KEYFRAME_MODEL'],
      ['hot', 'RAW_AGENT_IMAGE_HOT_LIMIT']
    ]) {
      if (saved[key] === undefined) delete process.env[name];
      else process.env[name] = saved[key];
    }
  });
  return { repoRoot, stateDir, rt, adapter };
}

function imagePartsOf(message) {
  return (message?.parts ?? []).filter((part) => part.type === 'image');
}

// ── Test 1: Multi-image Room delivery, late wakeup, dedup, material tools, uploader deletion ──

test('Room multi-image delivery binds copies per member, supports late wakeup, dedup/reopen, material tools, and survives uploader deletion [AC:bot-multiimage-flow-fixes#AC-1]', async (t) => {
  const { repoRoot, stateDir, rt, adapter } = createTestRuntime(t, 'room-multiimage');

  const botA = rt.createBot({ name: 'Alpha' });
  const botB = rt.createBot({ name: 'Beta' });
  const botC = rt.createBot({ name: 'Gamma' });
  const principal = resolveBotPrincipal(rt.store);

  const uploadSession = rt.createChatSession({ title: 'Uploader', metadata: { ...principal } });
  const uploadSessionId = uploadSession.id;

  const bufs = [png(1), png(2), png(3)];
  const expectedDataUrls = bufs.map(pngDataUrl);
  const uploaded = [
    await uploadPng(rt, uploadSessionId, 'img1.png', bufs[0]),
    await uploadPng(rt, uploadSessionId, 'img2.png', bufs[1]),
    await uploadPng(rt, uploadSessionId, 'img3.png', bufs[2])
  ];
  const sourceAssets = uploaded.map((item) => item.imageAsset);
  assert.equal(new Set(sourceAssets.map((asset) => asset.sha256)).size, 3, '3 PNGs must have distinct sha256');

  const room = rt.rooms.create(principal, {
    title: 'MultiImage Room',
    botIds: [botA.id, botB.id, botC.id],
    hostBotId: botA.id
  });

  // ── 1a: 3-image trigger -> Bot A ──────────────────────────────────────────
  rt.rooms.send(principal, room.id, {
    text: 'Alpha please inspect all 3 screenshots',
    mentions: [botA.id],
    attachmentIds: uploaded.map((item) => item.attachment.id)
  });
  await rt.rooms.tick();

  assert.equal(adapter.calls.length, 1);
  const botACall = adapter.calls[0];
  const botASessionId = botACall.sessionId;
  assert.notEqual(botASessionId, uploadSessionId);
  assert.notEqual(botASessionId, botA.canonicalSessionId);

  const botAUserMsg = botACall.messages.findLast((m) => m.role === 'user');
  const botAImgParts = imagePartsOf(botAUserMsg);
  assert.equal(botAImgParts.length, 3, 'Bot A should receive all 3 ImageParts');

  const botABoundIds = [];
  for (let i = 0; i < 3; i += 1) {
    const part = botAImgParts[i];
    const sourceAsset = sourceAssets[i];
    const boundAsset = rt.store.getImageAsset(part.assetId);
    assert.ok(boundAsset, `Bot A image ${i} asset must exist`);
    assert.equal(boundAsset.sessionId, botASessionId);
    assert.notEqual(boundAsset.id, sourceAsset.id);
    assert.ok(boundAsset.derivedFromIds.includes(sourceAsset.id));
    assert.equal(boundAsset.retentionTier, 'hot');
    assert.equal(botACall.resolvedImages.get(part.assetId), expectedDataUrls[i]);
    assert.equal(await botACall.resolveImageDataUrl(part.assetId), expectedDataUrls[i]);
    botABoundIds.push(boundAsset.id);
  }

  // ── 1b: Late-woken Bot B receives all 3 unseen prior room images ──────────
  rt.rooms.send(principal, room.id, {
    text: 'Beta please inspect those earlier 3 images',
    mentions: [botB.id]
  });
  await rt.rooms.tick();

  assert.equal(adapter.calls.length, 2);
  const botBCall = adapter.calls[1];
  const botBSessionId = botBCall.sessionId;
  assert.notEqual(botBSessionId, botASessionId);
  assert.notEqual(botBSessionId, uploadSessionId);
  assert.notEqual(botBSessionId, botB.canonicalSessionId);

  const botBUserMsg = botBCall.messages.findLast((m) => m.role === 'user');
  const botBImgParts = imagePartsOf(botBUserMsg);
  assert.equal(botBImgParts.length, 3, 'Late-woken Bot B should receive all 3 unseen room images in order');

  const botBBoundIds = [];
  for (let i = 0; i < 3; i += 1) {
    const part = botBImgParts[i];
    const sourceAsset = sourceAssets[i];
    const boundAsset = rt.store.getImageAsset(part.assetId);
    assert.ok(boundAsset, `Bot B image ${i} asset must exist`);
    assert.equal(boundAsset.sessionId, botBSessionId);
    assert.notEqual(boundAsset.id, sourceAsset.id);
    assert.notEqual(boundAsset.id, botABoundIds[i]);
    assert.ok(boundAsset.derivedFromIds.includes(sourceAsset.id));
    assert.equal(botBCall.resolvedImages.get(part.assetId), expectedDataUrls[i]);
    assert.equal(await botBCall.resolveImageDataUrl(part.assetId), expectedDataUrls[i]);
    botBBoundIds.push(boundAsset.id);
  }

  // ── 1c: Deduplication & cold-to-hot promotion across turns ────────────────
  assert.equal(
    rt.store.listImageAssetsForSession(botASessionId).filter((a) => a.kind === 'original').length,
    3
  );
  rt.store.updateImageAsset(botABoundIds[0], { retentionTier: 'cold' });
  assert.equal(rt.store.getImageAsset(botABoundIds[0]).retentionTier, 'cold');

  const directRebound = bindRoomImageToSession(rt.store, sourceAssets[0], botASessionId, stateDir);
  assert.equal(directRebound.id, botABoundIds[0], 'bindRoomImageToSession must reuse existing bound asset');
  assert.equal(directRebound.retentionTier, 'hot');
  assert.equal(rt.store.getImageAsset(botABoundIds[0]).retentionTier, 'hot');
  assert.equal(
    rt.store.listImageAssetsForSession(botASessionId).filter((a) => a.kind === 'original').length,
    3,
    're-binding must not create duplicate image_assets rows'
  );

  // Also verify cold-to-hot promotion & dedup through a real Room turn referencing att1
  rt.store.updateImageAsset(botABoundIds[0], { retentionTier: 'cold' });
  rt.rooms.send(principal, room.id, {
    text: 'Alpha double check img1 again',
    mentions: [botA.id],
    attachmentIds: [uploaded[0].attachment.id]
  });
  await rt.rooms.tick();

  const botADedupCall = adapter.calls.at(-1);
  assert.equal(botADedupCall.sessionId, botASessionId);
  const botADedupImgs = imagePartsOf(botADedupCall.messages.findLast((m) => m.role === 'user'));
  assert.equal(botADedupImgs.length, 1);
  assert.equal(botADedupImgs[0].assetId, botABoundIds[0]);
  assert.equal(rt.store.getImageAsset(botABoundIds[0]).retentionTier, 'hot');
  assert.equal(
    rt.store.listImageAssetsForSession(botASessionId).filter((a) => a.kind === 'original').length,
    3
  );
  assert.equal(await botADedupCall.resolveImageDataUrl(botABoundIds[0]), expectedDataUrls[0]);

  // ── 1d: room_material_list & room_material_read (direct + runtime tool loop) ──
  const textAtt = await rt.ingestAttachmentBase64(uploadSessionId, {
    fileName: 'room-notes.txt',
    mimeType: 'text/plain',
    dataBase64: Buffer.from('Alpha room specification note').toString('base64')
  });
  rt.rooms.sendHandled(principal, room.id, {
    text: 'Attached room text notes',
    mentions: [],
    attachmentIds: [textAtt.attachment.id]
  });

  const botCRoomSession = rt.createChatSession({
    title: 'Room · MultiImage Room · Gamma',
    agentId: botC.agentId,
    metadata: { roomId: room.id, botId: botC.id, ...principal }
  });
  const botCAgent = rt.store.getAgent(botC.agentId);
  const botCContext = { repoRoot, stateDir, session: botCRoomSession, agent: botCAgent };

  const materialListTool = rt.tools.find((tool) => tool.name === 'room_material_list');
  const materialReadTool = rt.tools.find((tool) => tool.name === 'room_material_read');
  assert.ok(materialListTool, 'room_material_list tool must exist on runtime');
  assert.ok(materialReadTool, 'room_material_read tool must exist on runtime');

  const listResult = await materialListTool.execute(botCContext, {});
  assert.equal(listResult.ok, true);
  const { materials } = JSON.parse(listResult.content);
  for (let i = 0; i < 3; i += 1) {
    const item = materials.find((entry) => entry.materialId === uploaded[i].attachment.id);
    assert.ok(item, `image material ${i} must be listed`);
    assert.equal(item.kind, 'image');
    assert.equal(item.imageAssetId, sourceAssets[i].id);
    assert.equal(item.mimeType, 'image/png');
  }
  const textMaterial = materials.find((entry) => entry.materialId === textAtt.attachment.id);
  assert.ok(textMaterial, 'text material must be listed');
  assert.equal(textMaterial.imageAssetId, undefined);
  assert.equal('imageAssetId' in textMaterial, false);

  const readResult = await materialReadTool.execute(botCContext, { materialId: uploaded[1].attachment.id });
  assert.equal(readResult.ok, true);
  const readPayload = JSON.parse(readResult.content);
  assert.equal(readPayload.materialId, uploaded[1].attachment.id);
  assert.equal(readPayload.mimeType, 'image/png');
  assert.equal(typeof readPayload.imageAssetId, 'string');
  assert.notEqual(readPayload.imageAssetId, sourceAssets[1].id);
  assert.ok(Array.isArray(readResult.images) && readResult.images.length === 1);
  const readImgPart = readResult.images[0];
  assert.equal(readImgPart.type, 'image');
  assert.equal(readImgPart.assetId, readPayload.imageAssetId);
  assert.equal(readImgPart.mimeType, 'image/png');
  assert.equal(readImgPart.retentionTier, 'hot');

  const botCBoundAsset = rt.store.getImageAsset(readImgPart.assetId);
  assert.ok(botCBoundAsset);
  assert.equal(botCBoundAsset.sessionId, botCRoomSession.id);
  assert.equal(botCBoundAsset.retentionTier, 'hot');
  assert.ok(botCBoundAsset.derivedFromIds.includes(sourceAssets[1].id));
  assert.equal(Buffer.compare(await readImageBuffer(rt.store, stateDir, readImgPart.assetId), bufs[1]), 0);

  // Real runtime tool-call loop: Bot B calls room_material_read on att3 and resolves real PNG on next model call
  rt.store.setDaemonControl('tool_exposure_settings', { mode: 'full', pinnedGroups: {} });
  rt.store.updateImageAsset(botBBoundIds[2], { retentionTier: 'cold' });
  let toolLoopTriggered = false;
  let roomMaterialReadExposed = false;
  adapter.handler = (input) => {
    const alreadyRead = input.messages
      .flatMap((m) => m.parts)
      .some((p) => p.type === 'tool_result' && p.toolCallId === 'room-mat-read-3');
    if (!alreadyRead) {
      toolLoopTriggered = true;
      roomMaterialReadExposed = input.tools.some((tool) => tool.name === 'room_material_read');
      return {
        stopReason: 'tool_use',
        assistantParts: [
          {
            type: 'tool_call',
            toolCallId: 'room-mat-read-3',
            name: 'room_material_read',
            input: { materialId: uploaded[2].attachment.id }
          }
        ]
      };
    }
    return {
      stopReason: 'end',
      assistantParts: [{ type: 'text', text: 'Reviewed img3 via room_material_read.' }]
    };
  };

  rt.rooms.send(principal, room.id, {
    text: 'Beta please reopen img3 using room_material_read',
    mentions: [botB.id]
  });
  await rt.rooms.tick();
  adapter.handler = null;

  assert.equal(toolLoopTriggered, true);
  assert.equal(roomMaterialReadExposed, true, 'room_material_read must be exposed on Room model turn');
  const toolLoopFollowupCall = adapter.calls.at(-1);
  assert.equal(toolLoopFollowupCall.sessionId, botBSessionId);
  const toolResultPart = toolLoopFollowupCall.messages
    .flatMap((m) => m.parts)
    .find((p) => p.type === 'tool_result' && p.toolCallId === 'room-mat-read-3');
  assert.ok(toolResultPart && toolResultPart.ok === true, 'room_material_read tool_result must succeed');
  const toolResultJson = JSON.parse(toolResultPart.content);
  assert.equal(toolResultJson.imageAssetId, botBBoundIds[2]);
  assert.equal(toolResultJson.mimeType, 'image/png');

  const toolObsMsg = toolLoopFollowupCall.messages.findLast((m) => m.role === 'user');
  const toolObsImgs = imagePartsOf(toolObsMsg);
  assert.equal(toolObsImgs.length, 1, 'tool observation user message must carry the returned ImagePart');
  assert.equal(toolObsImgs[0].assetId, botBBoundIds[2]);
  assert.equal(rt.store.getImageAsset(toolObsImgs[0].assetId).retentionTier, 'hot');
  assert.equal(toolLoopFollowupCall.resolvedImages.get(toolObsImgs[0].assetId), expectedDataUrls[2]);
  assert.equal(await toolLoopFollowupCall.resolveImageDataUrl(toolObsImgs[0].assetId), expectedDataUrls[2]);

  // ── 1e: Deleting uploader session preserves Room Bots' copied images ──────
  const uploaderImgDir = join(stateDir, 'images', uploadSessionId);
  assert.equal(existsSync(uploaderImgDir), true, 'uploader images dir should exist before deletion');
  assert.equal(rt.deleteSession(uploadSessionId), true);
  assert.equal(existsSync(uploaderImgDir), false, 'uploader images dir should be removed on deleteSession');

  for (let i = 0; i < 3; i += 1) {
    const aAsset = rt.store.getImageAsset(botABoundIds[i]);
    const bAsset = rt.store.getImageAsset(botBBoundIds[i]);
    assert.ok(aAsset && existsSync(join(stateDir, aAsset.localRelPath)));
    assert.ok(bAsset && existsSync(join(stateDir, bAsset.localRelPath)));
    assert.equal(Buffer.compare(await readImageBuffer(rt.store, stateDir, aAsset.id), bufs[i]), 0);
    assert.equal(Buffer.compare(await readImageBuffer(rt.store, stateDir, bAsset.id), bufs[i]), 0);
  }

  rt.rooms.send(principal, room.id, {
    text: 'Alpha summarize all 3 screenshots after uploader deletion',
    mentions: [botA.id]
  });
  await rt.rooms.tick();

  const postDeleteCall = adapter.calls.at(-1);
  assert.equal(postDeleteCall.sessionId, botASessionId);
  const historyImgIds = new Set(
    postDeleteCall.messages.flatMap((m) => imagePartsOf(m)).map((part) => part.assetId)
  );
  for (let i = 0; i < 3; i += 1) {
    assert.ok(historyImgIds.has(botABoundIds[i]), `Bot A history must retain bound image ${i}`);
    assert.equal(postDeleteCall.resolvedImages.get(botABoundIds[i]), expectedDataUrls[i]);
    assert.equal(await postDeleteCall.resolveImageDataUrl(botABoundIds[i]), expectedDataUrls[i]);
  }
});

// ── Test 2: Real OpenAI-compatible HTTP wire payload ────────────────────────

test('Room multi-image turn sends 3 real image_url PNG data URLs over OpenAI-compatible HTTP without missing placeholders [AC:bot-multiimage-flow-fixes#AC-1]', async (t) => {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    const parsed = JSON.parse(body);
    requests.push(parsed);
    if (parsed.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
      res.end(
        'data: {"choices":[{"delta":{"content":"Saw all 3 images"},"finish_reason":null}]}\n\n' +
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
        'data: [DONE]\n\n'
      );
    } else {
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'Saw all 3 images' }, finish_reason: 'stop' }]
      }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const adapter = createAdapterFromProvider(
    {
      id: 'mock',
      kind: 'openai-compatible',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'k',
      models: [{ id: 'm', enabled: true }],
      useJsonMode: false
    },
    'm'
  );
  const { rt } = createTestRuntime(t, 'room-multiimage-wire', adapter);
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));

  const botA = rt.createBot({ name: 'WireAlpha' });
  const botB = rt.createBot({ name: 'WireBeta' });
  const principal = resolveBotPrincipal(rt.store);
  const uploadSession = rt.createChatSession({ title: 'WireUploader', metadata: { ...principal } });

  const bufs = [png(4), png(5), png(6)];
  const expectedDataUrls = bufs.map(pngDataUrl);
  const uploaded = [
    await uploadPng(rt, uploadSession.id, 'wire1.png', bufs[0]),
    await uploadPng(rt, uploadSession.id, 'wire2.png', bufs[1]),
    await uploadPng(rt, uploadSession.id, 'wire3.png', bufs[2])
  ];

  const room = rt.rooms.create(principal, {
    title: 'Wire Payload Room',
    botIds: [botA.id, botB.id],
    hostBotId: botA.id
  });

  rt.rooms.send(principal, room.id, {
    text: 'Check all 3 wire screenshots',
    mentions: [botA.id],
    attachmentIds: uploaded.map((item) => item.attachment.id)
  });
  await rt.rooms.tick();

  assert.ok(requests.length >= 1, 'mock OpenAI server must receive at least 1 request');
  const reqBody = requests.at(-1);
  const imageBlocks = [];
  for (const msg of reqBody.messages ?? []) {
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block?.type === 'image_url') imageBlocks.push(block);
    }
  }
  assert.equal(imageBlocks.length, 3, 'HTTP wire request must include all 3 image_url blocks');
  assert.deepEqual(
    imageBlocks.map((block) => block.image_url?.url),
    expectedDataUrls
  );
  const serialized = JSON.stringify(reqBody);
  assert.doesNotMatch(serialized, /\[missing image/);
  assert.doesNotMatch(serialized, /\[archived image/);
});

// ── Test 3: Quoted room message with image attachments ──────────────────────

test('Quoting an older already-seen Room bot message with image attachments binds and delivers the quoted image [AC:bot-multiimage-flow-fixes#AC-1]', async (t) => {
  const { rt, adapter } = createTestRuntime(t, 'room-multiimage-quote');

  const botA = rt.createBot({ name: 'QuoteAlpha' });
  const botB = rt.createBot({ name: 'QuoteBeta' });
  const principal = resolveBotPrincipal(rt.store);
  const uploadSession = rt.createChatSession({ title: 'QuoteUploader', metadata: { ...principal } });

  const quotedBuf = png(7);
  const quotedDataUrl = pngDataUrl(quotedBuf);
  const quotedAtt = await uploadPng(rt, uploadSession.id, 'quoted.png', quotedBuf);

  const room = rt.rooms.create(principal, {
    title: 'Quote Room',
    botIds: [botA.id, botB.id],
    hostBotId: botA.id
  });

  // Turn 1: produce a real bot reply (seq 2)
  rt.rooms.send(principal, room.id, { text: 'First turn to create bot reply', mentions: [botA.id] });
  await rt.rooms.tick();
  const botASessionId = adapter.calls[0].sessionId;
  const quotedBotMsg = rt.rooms
    .messages(principal, room.id)
    .messages.find((m) => m.sender.type === 'bot' && m.sender.id === botA.id);
  assert.ok(quotedBotMsg, 'bot reply message must exist');

  // Turn 2: advance Bot A's delivery cursor strictly past quotedBotMsg.seq
  rt.rooms.send(principal, room.id, { text: 'Advance cursor past seq 2', mentions: [botA.id] });
  await rt.rooms.tick();
  const delivery = rt.store.getSession(botASessionId)?.metadata?.roomDelivery;
  assert.ok(delivery && delivery.throughSeq > quotedBotMsg.seq, 'member cursor must be strictly past quoted seq');
  assert.equal(rt.store.listImageAssetsForSession(botASessionId).length, 0);

  // Attach the uploaded PNG onto the older bot message row (already outside unseen kept window)
  rt.store.db
    .prepare('UPDATE bot_room_messages SET data = ? WHERE id = ?')
    .run(JSON.stringify({ ...quotedBotMsg, attachmentIds: [quotedAtt.attachment.id] }), quotedBotMsg.id);

  // Turn 3: quote the older bot message with no attachments on the trigger message itself
  rt.rooms.send(principal, room.id, {
    text: 'Re-examine the image from that quoted reply',
    mentions: [botA.id],
    replyTo: { messageId: quotedBotMsg.id, excerpt: 'quoted' }
  });
  await rt.rooms.tick();

  const quotedCall = adapter.calls.at(-1);
  assert.equal(quotedCall.sessionId, botASessionId);
  const userMsg = quotedCall.messages.findLast((m) => m.role === 'user');
  assert.ok(userMsg);
  const promptText = userMsg.parts
    .filter((p) => p.type === 'text')
    .map((p) => p.text)
    .join('\n');
  assert.match(promptText, /\[Quoted message images: quoted\.png\]/);

  const imgs = imagePartsOf(userMsg);
  assert.equal(imgs.length, 1, 'quoted bot message image must be attached to member turn');
  const bound = rt.store.getImageAsset(imgs[0].assetId);
  assert.ok(bound);
  assert.equal(bound.sessionId, botASessionId);
  assert.notEqual(bound.id, quotedAtt.imageAsset.id);
  assert.ok(bound.derivedFromIds.includes(quotedAtt.imageAsset.id));
  assert.equal(bound.retentionTier, 'hot');
  assert.equal(quotedCall.resolvedImages.get(imgs[0].assetId), quotedDataUrl);
  assert.equal(await quotedCall.resolveImageDataUrl(imgs[0].assetId), quotedDataUrl);
});

// ── Test 4: Task-collaboration handoff preserves multi-image attachments ────

test('Room task-collaboration handoff binds multi-image attachments into Owner Bot private session and survives uploader deletion [AC:bot-multiimage-flow-fixes#AC-8]', async (t) => {
  const { stateDir, rt, adapter } = createTestRuntime(t, 'room-multiimage-handoff');

  const hostBot = rt.createBot({ name: 'HandoffHost' });
  const workerBot = rt.createBot({ name: 'HandoffWorker' });
  const workerCanonical = rt.store.getSession(workerBot.canonicalSessionId);
  const principal = principalFromSession(rt.store, workerCanonical);

  let room = rt.rooms.create(principal, {
    title: 'Task Handoff Room',
    botIds: [hostBot.id, workerBot.id],
    hostBotId: hostBot.id
  });
  room = rt.rooms.patch(principal, room.id, { replyMode: 'task-collaboration' });

  const bufA = png(10);
  const bufB = png(11);
  const dataUrlA = pngDataUrl(bufA);
  const dataUrlB = pngDataUrl(bufB);
  const attA = await uploadPng(rt, hostBot.canonicalSessionId, 'handoff-a.png', bufA);
  const attB = await uploadPng(rt, hostBot.canonicalSessionId, 'handoff-b.png', bufB);
  assert.notEqual(attA.imageAsset.sha256, attB.imageAsset.sha256);

  const accepted = rt.rooms.sendHumanWork(principal, room.id, {
    text: '请开发页面修复并核对这两张截图。',
    mentions: [workerBot.id],
    attachmentIds: [attA.attachment.id, attB.attachment.id],
    idempotencyKey: 'handoff-multi-img'
  });
  const ref = accepted.turn.workRef;
  assert.ok(ref, 'sendHumanWork must create workRef');
  assert.equal(ref.sessionId, workerBot.canonicalSessionId);
  assert.equal(ref.botId, workerBot.id);

  const goalService = new BotGoalService(rt.store, Date.now, ref.sessionId);
  const goal = goalService.get(workerBot.id, ref.goalId);
  assert.ok(goal, 'BotGoal must exist for handed-off room work');
  assert.ok(goal.resources.includes(`room-attachment:${attA.attachment.id}`));
  assert.ok(goal.resources.includes(`room-attachment:${attB.attachment.id}`));

  const handoffMsg = rt.store
    .listMessages(workerBot.canonicalSessionId)
    .find((m) => m.id === goal.sourceMessageId);
  assert.ok(handoffMsg, 'handoff user message must exist in owner Bot canonical session');
  assert.equal(handoffMsg.role, 'user');
  assert.ok(
    handoffMsg.parts.some((p) => p.type === 'text' && p.text.includes('请开发页面修复并核对这两张截图'))
  );

  const handoffImgs = imagePartsOf(handoffMsg);
  assert.equal(handoffImgs.length, 2, 'handoff user message must carry both ImageParts');
  const sourceAssets = [attA.imageAsset, attB.imageAsset];
  for (let i = 0; i < 2; i += 1) {
    const part = handoffImgs[i];
    const bound = rt.store.getImageAsset(part.assetId);
    assert.ok(bound);
    assert.equal(bound.sessionId, workerBot.canonicalSessionId);
    assert.notEqual(bound.sessionId, hostBot.canonicalSessionId);
    assert.notEqual(bound.id, sourceAssets[i].id);
    assert.ok(bound.derivedFromIds.includes(sourceAssets[i].id));
    assert.equal(bound.retentionTier, 'hot');
    assert.equal(part.retentionTier, 'hot');
  }

  // Delete uploader session (hostBot.canonicalSessionId) to prove full physical independence
  const hostImgDir = join(stateDir, 'images', hostBot.canonicalSessionId);
  assert.equal(existsSync(hostImgDir), true);
  assert.equal(rt.deleteSession(hostBot.canonicalSessionId), true);
  assert.equal(existsSync(hostImgDir), false);

  adapter.handler = () => ({
    stopReason: 'end',
    assistantParts: [{ type: 'text', text: 'Reviewed both screenshots and completed the page fix.' }]
  });
  await rt.runSession(workerBot.canonicalSessionId);

  const workerCall = adapter.calls.find((c) => c.sessionId === workerBot.canonicalSessionId);
  assert.ok(workerCall, 'workerBot canonical session must run model turn');
  const modelHandoffMsg =
    workerCall.messages.find((m) => m.id === goal.sourceMessageId)
    ?? workerCall.messages.findLast((m) => m.role === 'user');
  const modelImgs = imagePartsOf(modelHandoffMsg);
  assert.equal(modelImgs.length, 2);
  assert.equal(workerCall.resolvedImages.get(modelImgs[0].assetId), dataUrlA);
  assert.equal(workerCall.resolvedImages.get(modelImgs[1].assetId), dataUrlB);
  assert.equal(await workerCall.resolveImageDataUrl(modelImgs[0].assetId), dataUrlA);
  assert.equal(await workerCall.resolveImageDataUrl(modelImgs[1].assetId), dataUrlB);
});

// ── Test 5: Security boundaries for room image binding & material tools ─────

test('Room image binding and room_material_read enforce principal and room-membership boundaries [AC:bot-multiimage-flow-fixes#AC-1]', async (t) => {
  const { repoRoot, stateDir, rt, adapter } = createTestRuntime(t, 'room-multiimage-security');

  const botA = rt.createBot({ name: 'SecAlpha' });
  const botB = rt.createBot({ name: 'SecBeta' });
  const principal = resolveBotPrincipal(rt.store);
  const foreignPrincipal = { userId: 'foreign-user-sec', tenantId: 'foreign-tenant' };

  const ownerUploadSession = rt.createChatSession({ title: 'SecOwnerUploader', metadata: { ...principal } });
  const foreignUploadSession = rt.createChatSession({ title: 'SecForeignUploader', metadata: { ...foreignPrincipal } });

  const roomImgAtt = await uploadPng(rt, ownerUploadSession.id, 'room-secret.png', png(12));
  const unlinkedImgAtt = await uploadPng(rt, ownerUploadSession.id, 'unlinked-private.png', png(13));
  const foreignKeptAtt = await uploadPng(rt, foreignUploadSession.id, 'foreign-kept.png', png(14));
  const foreignQuotedAtt = await uploadPng(rt, foreignUploadSession.id, 'foreign-quoted.png', png(15));

  const room = rt.rooms.create(principal, {
    title: 'Security Boundary Room',
    botIds: [botA.id, botB.id],
    hostBotId: botA.id
  });

  // Turn 1: link roomImgAtt into room and produce Bot A's reply (seq 2)
  rt.rooms.send(principal, room.id, {
    text: 'Alpha review the room image',
    mentions: [botA.id],
    attachmentIds: [roomImgAtt.attachment.id]
  });
  await rt.rooms.tick();
  assert.equal(adapter.calls.length, 1);
  const botASessionId = adapter.calls[0].sessionId;
  const quotedBotMsg = rt.rooms
    .messages(principal, room.id)
    .messages.find((m) => m.sender.type === 'bot' && m.sender.id === botA.id);
  assert.ok(quotedBotMsg, 'bot reply message must exist');

  const materialReadTool = rt.tools.find((tool) => tool.name === 'room_material_read');
  assert.ok(materialReadTool, 'room_material_read tool must exist on runtime');

  // 5a: Outsider principal session calling room_material_read on a room image
  const outsiderSession = rt.createChatSession({
    title: 'Outsider Room Probe',
    agentId: botA.agentId,
    metadata: { roomId: room.id, botId: botA.id, ...foreignPrincipal }
  });
  const outsiderResult = await materialReadTool.execute(
    { repoRoot, stateDir, session: outsiderSession, agent: rt.store.getAgent(botA.agentId) },
    { materialId: roomImgAtt.attachment.id }
  );
  assert.equal(outsiderResult.ok, false);
  assert.equal(outsiderResult.images, undefined);
  assert.equal(rt.store.listImageAssetsForSession(outsiderSession.id).length, 0);

  // 5b: Same-principal image attachment NOT linked to any message in this room
  const memberSession = rt.createChatSession({
    title: 'Member Unlinked Probe',
    agentId: botB.agentId,
    metadata: { roomId: room.id, botId: botB.id, ...principal }
  });
  const unlinkedResult = await materialReadTool.execute(
    { repoRoot, stateDir, session: memberSession, agent: rt.store.getAgent(botB.agentId) },
    { materialId: unlinkedImgAtt.attachment.id }
  );
  assert.equal(unlinkedResult.ok, false);
  assert.equal(unlinkedResult.images, undefined);
  assert.equal(rt.store.listImageAssetsForSession(memberSession.id).length, 0);

  // 5c: Foreign-principal image attachments planted directly into bot_room_messages
  // (both an unseen prior user message in kept AND an already-seen quoted bot message)
  const priorUserMsg = rt.rooms.sendHandled(principal, room.id, {
    text: 'Prior room user note in unseen window',
    mentions: []
  }).message;

  const delivery = rt.store.getSession(botASessionId)?.metadata?.roomDelivery;
  assert.ok(
    delivery && (delivery.throughSeq >= quotedBotMsg.seq || delivery.extraSeqs.includes(quotedBotMsg.seq)),
    'quoted bot message must already be delivered to Bot A'
  );
  assert.ok(
    priorUserMsg.seq > delivery.throughSeq && !delivery.extraSeqs.includes(priorUserMsg.seq),
    'prior user message must fall in Bot A unseen kept window'
  );

  rt.store.db
    .prepare('UPDATE bot_room_messages SET data = ? WHERE id = ?')
    .run(JSON.stringify({ ...priorUserMsg, attachmentIds: [foreignKeptAtt.attachment.id] }), priorUserMsg.id);
  rt.store.db
    .prepare('UPDATE bot_room_messages SET data = ? WHERE id = ?')
    .run(JSON.stringify({ ...quotedBotMsg, attachmentIds: [foreignQuotedAtt.attachment.id] }), quotedBotMsg.id);

  const foreignMaterialResult = await materialReadTool.execute(
    { repoRoot, stateDir, session: memberSession, agent: rt.store.getAgent(botB.agentId) },
    { materialId: foreignKeptAtt.attachment.id }
  );
  assert.equal(foreignMaterialResult.ok, false);
  assert.equal(foreignMaterialResult.images, undefined);
  assert.equal(rt.store.listImageAssetsForSession(memberSession.id).length, 0);

  const botAAssetsBefore = rt.store.listImageAssetsForSession(botASessionId).map((a) => a.id);
  assert.equal(botAAssetsBefore.length, 1);

  // Turn 2: Bot A runs with priorUserMsg in kept AND replyTo quoting quotedBotMsg
  rt.rooms.send(principal, room.id, {
    text: 'Alpha respond to that quoted reply',
    mentions: [botA.id],
    replyTo: { messageId: quotedBotMsg.id, excerpt: 'quoted' }
  });
  await rt.rooms.tick();

  assert.equal(adapter.calls.length, 2);
  const turn2Call = adapter.calls.at(-1);
  assert.equal(turn2Call.sessionId, botASessionId);
  const turn2UserMsg = turn2Call.messages.findLast((m) => m.role === 'user');
  assert.ok(turn2UserMsg);
  const turn2Prompt = turn2UserMsg.parts
    .filter((p) => p.type === 'text')
    .map((p) => p.text)
    .join('\n');

  assert.doesNotMatch(turn2Prompt, /\[Quoted message images:/);
  assert.doesNotMatch(turn2Prompt, /foreign-quoted\.png/);
  assert.equal(imagePartsOf(turn2UserMsg).length, 0, 'foreign images must not be delivered as ImageParts');

  const botAAssetsAfter = rt.store.listImageAssetsForSession(botASessionId);
  assert.deepEqual(botAAssetsAfter.map((a) => a.id), botAAssetsBefore, 'foreign images must not bind into member session');
  assert.equal(
    botAAssetsAfter.some(
      (a) => a.sha256 === foreignKeptAtt.imageAsset.sha256 || a.sha256 === foreignQuotedAtt.imageAsset.sha256
    ),
    false
  );
});

// ── Test 6: Edge cases of bindRoomImageToSession & collectBoundRoomImageParts ─

test('bindRoomImageToSession and collectBoundRoomImageParts handle same-session promotion, cross-session sha256 dedup, and :memory:/missing-file fallbacks [AC:bot-multiimage-flow-fixes#AC-1]', async (t) => {
  const { stateDir, rt } = createTestRuntime(t, 'room-multiimage-edges');
  const principal = resolveBotPrincipal(rt.store);

  const session1 = rt.createChatSession({ title: 'EdgeSession1', metadata: { ...principal } });
  const session2 = rt.createChatSession({ title: 'EdgeSession2', metadata: { ...principal } });
  const targetSession = rt.createChatSession({ title: 'EdgeTarget', metadata: { ...principal } });

  // 6a: Same-session bindRoomImageToSession (both hot and cold) promotes to hot and strictly advances lastAccessAt
  const sameUpload = await uploadPng(rt, session1.id, 'same-session.png', png(20));
  const sameAsset = sameUpload.imageAsset;
  assert.equal(sameAsset.retentionTier, 'hot');

  const hotRebound = bindRoomImageToSession(rt.store, sameAsset, session1.id, stateDir);
  assert.equal(hotRebound.id, sameAsset.id);
  assert.equal(hotRebound.retentionTier, 'hot');
  assert.ok(
    Date.parse(hotRebound.lastAccessAt) > Date.parse(sameAsset.lastAccessAt),
    'hot same-session bind must strictly advance lastAccessAt'
  );
  assert.equal(rt.store.listImageAssetsForSession(session1.id).length, 1);

  rt.store.updateImageAsset(sameAsset.id, { retentionTier: 'cold' });
  const cooledAsset = rt.store.getImageAsset(sameAsset.id);
  assert.equal(cooledAsset.retentionTier, 'cold');

  const coldRebound = bindRoomImageToSession(rt.store, cooledAsset, session1.id, stateDir);
  assert.equal(coldRebound.id, sameAsset.id);
  assert.equal(coldRebound.retentionTier, 'hot');
  assert.ok(
    Date.parse(coldRebound.lastAccessAt) > Date.parse(cooledAsset.lastAccessAt),
    'cold same-session bind must strictly advance lastAccessAt'
  );
  assert.equal(rt.store.getImageAsset(sameAsset.id).retentionTier, 'hot');
  assert.equal(rt.store.listImageAssetsForSession(session1.id).length, 1);

  // 6b: Cross-attachment same-sha256 deduplication across two distinct uploader sessions
  const dupBuf = png(21);
  const dupAtt1 = await uploadPng(rt, session1.id, 'dup-a.png', dupBuf);
  const dupAtt2 = await uploadPng(rt, session2.id, 'dup-b.png', dupBuf);
  assert.notEqual(dupAtt1.attachment.id, dupAtt2.attachment.id);
  assert.notEqual(dupAtt1.imageAsset.id, dupAtt2.imageAsset.id);
  assert.equal(dupAtt1.imageAsset.sha256, dupAtt2.imageAsset.sha256);

  const dedupParts = collectBoundRoomImageParts(
    rt.store,
    [dupAtt1.attachment.id, dupAtt2.attachment.id],
    targetSession.id,
    stateDir,
    principal
  );
  assert.equal(dedupParts.length, 1, 'identical bytes across two attachments must yield 1 ImagePart');
  assert.equal(dedupParts[0].type, 'image');
  assert.equal(dedupParts[0].mimeType, 'image/png');
  assert.equal(dedupParts[0].retentionTier, 'hot');
  const targetAssets = rt.store.listImageAssetsForSession(targetSession.id);
  assert.equal(targetAssets.length, 1, 'identical bytes across two attachments must bind only once');
  assert.equal(targetAssets[0].id, dedupParts[0].assetId);
  assert.equal(targetAssets[0].sha256, dupAtt1.imageAsset.sha256);
  assert.equal(existsSync(join(stateDir, targetAssets[0].localRelPath)), true);

  // 6c: :memory: DB-only fallback & missing-disk-file fallback with unknown MIME
  const memStore = new SqliteStateStore(':memory:');
  t.after(() => memStore.db.close());
  const createdAt = '2026-01-01T00:00:00.000Z';
  const syntheticImg = memStore.createImageAsset({
    id: 'img_mem_src',
    sessionId: 's1',
    sha256: 'deadbeef00000000000000000000000000000000000000000000000000000001',
    mimeType: 'application/octet-stream',
    sourceType: 'upload',
    localRelPath: 'images/s1/a.webp',
    sizeBytes: 123,
    derivedFromIds: [],
    retentionTier: 'cold',
    kind: 'original',
    lastAccessAt: createdAt,
    createdAt
  });

  const memBound = bindRoomImageToSession(memStore, syntheticImg, 's2');
  assert.notEqual(memBound.id, syntheticImg.id);
  assert.equal(memBound.sessionId, 's2');
  assert.equal(memBound.localRelPath, 'images/s1/a.webp');
  assert.equal(memBound.retentionTier, 'hot');
  assert.deepEqual(memBound.derivedFromIds, [syntheticImg.id]);

  // Also cover missing-disk-file fallback when an explicit stateDir is provided
  assert.equal(existsSync(join(stateDir, syntheticImg.localRelPath)), false);
  const missingFileBound = bindRoomImageToSession(memStore, syntheticImg, 's3', stateDir);
  assert.notEqual(missingFileBound.id, syntheticImg.id);
  assert.equal(missingFileBound.sessionId, 's3');
  assert.equal(missingFileBound.localRelPath, 'images/s1/a.webp');
  assert.equal(missingFileBound.retentionTier, 'hot');
  assert.deepEqual(missingFileBound.derivedFromIds, [syntheticImg.id]);
});

test('bindRoomImageToSession drops the copied file when insert fails and records the source attachment [AC:bot-multiimage-flow-fixes#AC-1]', async (t) => {
  const { stateDir, rt } = createTestRuntime(t, 'room-image-orphan');
  const principal = resolveBotPrincipal(rt.store);
  const source = rt.createChatSession({ title: 'OrphanSource', metadata: { ...principal } });
  const target = rt.createChatSession({ title: 'OrphanTarget', metadata: { ...principal } });
  const uploaded = await uploadPng(rt, source.id, 'orphan.png', png(30));
  const originalCreate = rt.store.createImageAsset.bind(rt.store);
  let copiedRel = '';
  rt.store.createImageAsset = (asset) => {
    if (asset.sessionId === target.id) {
      copiedRel = asset.localRelPath;
      assert.equal(existsSync(join(stateDir, asset.localRelPath)), true);
      throw new Error('insert failed');
    }
    return originalCreate(asset);
  };
  assert.throws(
    () => bindRoomImageToSession(rt.store, uploaded.imageAsset, target.id, stateDir, uploaded.attachment.id),
    /insert failed/
  );
  assert.equal(existsSync(join(stateDir, copiedRel)), false);
  assert.equal(rt.store.listImageAssetsForSession(target.id).length, 0);
  rt.store.createImageAsset = originalCreate;
  const bound = bindRoomImageToSession(rt.store, uploaded.imageAsset, target.id, stateDir, uploaded.attachment.id);
  assert.ok(bound.derivedFromIds.includes(uploaded.imageAsset.id));
  assert.ok(bound.derivedFromIds.includes(uploaded.attachment.id));
  assert.equal(existsSync(join(stateDir, bound.localRelPath)), true);
});

test('room_material_read returns the bound copy after the uploader session is deleted [AC:bot-multiimage-flow-fixes#AC-1]', async (t) => {
  const { repoRoot, stateDir, rt, adapter } = createTestRuntime(t, 'room-material-after-delete');
  const bot = rt.createBot({ name: 'MaterialReader' });
  const other = rt.createBot({ name: 'MaterialPeer' });
  const principal = resolveBotPrincipal(rt.store);
  const uploadSession = rt.createChatSession({ title: 'Uploader', metadata: { ...principal } });
  const uploaded = await uploadPng(rt, uploadSession.id, 'kept.png', png(31));
  const room = rt.rooms.create(principal, {
    title: 'Material Room',
    botIds: [bot.id, other.id],
    hostBotId: bot.id
  });
  rt.rooms.send(principal, room.id, {
    text: 'please look at this image',
    mentions: [bot.id],
    attachmentIds: [uploaded.attachment.id]
  });
  await rt.rooms.tick();
  const botSession = rt.store.getSession(adapter.calls[0].sessionId);
  const bound = rt.store.listImageAssetsForSession(botSession.id).find((asset) => asset.kind === 'original');
  assert.ok(bound);
  assert.ok(bound.derivedFromIds.includes(uploaded.attachment.id));
  assert.ok(bound.derivedFromIds.includes(uploaded.imageAsset.id));
  assert.equal(rt.deleteSession(uploadSession.id), true);
  assert.equal(rt.store.getAttachment(uploaded.attachment.id), undefined);

  const materialReadTool = rt.tools.find((tool) => tool.name === 'room_material_read');
  const result = await materialReadTool.execute(
    { repoRoot, stateDir, session: rt.store.getSession(botSession.id), agent: rt.store.getAgent(bot.agentId) },
    { materialId: uploaded.attachment.id }
  );
  assert.equal(result.ok, true);
  const body = JSON.parse(result.content);
  assert.equal(body.imageAssetId, bound.id);
  assert.equal(body.mimeType, 'image/png');
  assert.equal(result.images[0].assetId, bound.id);
  assert.equal(result.images[0].retentionTier, 'hot');

  const emptySession = rt.createChatSession({
    title: 'Member without copy',
    agentId: bot.agentId,
    metadata: { roomId: room.id, botId: bot.id, ...principal }
  });
  const missing = await materialReadTool.execute(
    { repoRoot, stateDir, session: emptySession, agent: rt.store.getAgent(bot.agentId) },
    { materialId: uploaded.attachment.id }
  );
  assert.equal(missing.ok, false);
  assert.equal(missing.images, undefined);
});
