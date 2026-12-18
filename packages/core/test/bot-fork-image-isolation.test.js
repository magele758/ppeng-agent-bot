import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { RawAgentRuntime } from '../dist/index.js';
import { ingestImageAsset, readImageBuffer } from '../dist/image-assets.js';
import { bindInheritedImages } from '../dist/bots/fork-inheritance.js';
import { decideForkSiblingFileRead } from '../dist/bots/fork-sibling-isolation.js';
import { sharedExposureKey } from '../dist/bots/shared-context-isolation.js';
import { resolveStoredMediaDataUrl } from '../dist/runtime/l5-bindings.js';
import { cloneForkAssets, inheritWarmContactSheet } from '../dist/session/fork-assets.js';

function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) {
    let c = (crc ^ byte) & 0xff;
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

function png(n) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(4, 0);
  ihdr.writeUInt32BE(4, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const pixel = Buffer.from([n, n, n]);
  const row = Buffer.concat([Buffer.from([0]), pixel, pixel, pixel, pixel]);
  const raw = Buffer.concat([row, row, row, row]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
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

function setup(t) {
  const root = createTempDir(t, 'fork-img-iso-');
  const adapter = new CaptureAdapter();
  const rt = new RawAgentRuntime({ repoRoot: root, stateDir: root, modelAdapter: adapter });
  t.after(async () => {
    await rt.destroy();
  });
  return { root, rt, adapter };
}

function tool(rt, name) {
  const found = rt.tools.find((item) => item.name === name);
  assert.ok(found, name);
  return found;
}

function toolContext(root, session) {
  return {
    repoRoot: root,
    stateDir: root,
    workspaceRoot: root,
    session,
    agent: { id: session.agentId, name: 'general', role: 'general', instructions: '', capabilities: [] }
  };
}

async function putImage(rt, root, sessionId, n, marker) {
  return ingestImageAsset(rt.store, root, {
    sessionId,
    buffer: Buffer.concat([png(n), Buffer.from(marker)]),
    mimeType: 'image/png',
    sourceType: 'upload'
  });
}

function childCopy(rt, childId, parentAssetId) {
  return rt.store.listImageAssetsForSession(childId).find((asset) => asset.derivedFromIds.includes(parentAssetId));
}

test('Bot fork opening resolves its own audio and video and drops unavailable media [AC:multimodal-chat-flow#AC-5]', async (t) => {
  const { root, rt } = setup(t);
  const bot = rt.createBot({ name: 'Media Fork' });
  const parent = rt.openBot(bot.id).sessionId;
  const foreign = rt.createChatSession({ title: 'foreign media' }).id;
  const audioBytes = Buffer.from('RIFFxxxxWAVE').toString('base64');
  const videoBytes = Buffer.from('test video bytes').toString('base64');
  const { attachment: audio } = await rt.ingestAttachmentBase64(parent, {
    fileName: 'note.wav', mimeType: 'audio/wav', dataBase64: audioBytes
  });
  const { attachment: video } = await rt.ingestAttachmentBase64(parent, {
    fileName: 'clip.mp4', mimeType: 'video/mp4', dataBase64: videoBytes
  });
  const { attachment: unavailable } = await rt.ingestAttachmentBase64(parent, {
    fileName: 'lost.mp4', mimeType: 'video/mp4', dataBase64: videoBytes
  });
  unlinkSync(join(root, unavailable.localRelPath));
  const { attachment: foreignAudio } = await rt.ingestAttachmentBase64(foreign, {
    fileName: 'private.wav', mimeType: 'audio/wav', dataBase64: audioBytes
  });
  const audioPart = { type: 'audio', assetId: audio.id, mimeType: 'audio/wav' };
  const videoPart = { type: 'video', assetId: video.id, mimeType: 'video/mp4' };
  const trigger = rt.store.appendMessage(parent, 'user', [
    { type: 'text', text: 'Review both recordings', attachmentRefs: [{ id: audio.id, name: audio.fileName }] },
    audioPart,
    videoPart,
    { ...audioPart, assetId: foreignAudio.id },
    { ...audioPart, assetId: 'att-missing' },
    { ...videoPart, assetId: unavailable.id },
    { ...videoPart, assetId: audio.id }
  ]);

  const ack = rt.enqueueSteer(parent, 'Review both recordings', {
    steerMode: 'subagent', contextParts: trigger.parts
  });
  assert.notEqual(ack.status, 'not_submitted');
  const child = rt.store.listSessions().find((session) => session.parentSessionId === parent && session.mode === 'subagent');
  assert.ok(child);
  const opening = rt.getSessionMessages(child.id).find((row) => row.role === 'user');
  assert.ok(opening);
  const childMedia = opening.parts.filter((part) => part.type === 'audio' || part.type === 'video');
  assert.deepEqual(childMedia.map((part) => part.type), ['audio', 'video']);
  const [childAudio, childVideo] = childMedia;
  assert.notEqual(childAudio.assetId, audio.id);
  assert.notEqual(childVideo.assetId, video.id);
  assert.deepEqual(opening.parts.find((part) => part.type === 'text').attachmentRefs, [
    { id: childAudio.assetId, name: audio.fileName }
  ]);
  assert.equal(rt.store.listAttachmentsForSession(child.id).length, 2);
  assert.equal(await resolveStoredMediaDataUrl(rt, childAudio, child.id), `data:audio/wav;base64,${audioBytes}`);
  assert.equal(await resolveStoredMediaDataUrl(rt, childVideo, child.id), `data:video/mp4;base64,${videoBytes}`);
  assert.equal(await resolveStoredMediaDataUrl(rt, audioPart, child.id), undefined);
  assert.equal(await resolveStoredMediaDataUrl(rt, videoPart, child.id), undefined);
});

test('dangling and foreign image ids are dropped; a missing file stays shared but hot [AC:bot-multiimage-flow-fixes#AC-4]', () => {
  const created = [];
  const parentAsset = {
    id: 'img-parent',
    sessionId: 'parent',
    sha256: 'sha',
    mimeType: 'image/png',
    sourceType: 'upload',
    localRelPath: 'images/parent/a.png',
    sizeBytes: 4,
    derivedFromIds: [],
    retentionTier: 'cold',
    kind: 'original',
    lastAccessAt: '2000-01-01T00:00:00.000Z',
    createdAt: '2000-01-01T00:00:00.000Z'
  };
  const foreign = { ...parentAsset, id: 'img-foreign', sessionId: 'other' };
  const store = {
    getImageAsset(id) {
      if (id === parentAsset.id) return parentAsset;
      if (id === foreign.id) return foreign;
      return undefined;
    },
    createImageAsset(asset) {
      created.push(asset);
      return asset;
    }
  };
  const parts = bindInheritedImages(store, 'parent', 'child', [
    { type: 'text', text: 'keep' },
    { type: 'image', assetId: 'missing', mimeType: 'image/png' },
    { type: 'image', assetId: foreign.id, mimeType: 'image/png' },
    { type: 'image', assetId: parentAsset.id, mimeType: 'image/png', retentionTier: 'cold' }
  ]);
  assert.equal(parts.length, 2);
  assert.equal(parts[0].text, 'keep');
  assert.equal(created.length, 1);
  assert.equal(created[0].sessionId, 'child');
  assert.equal(created[0].localRelPath, parentAsset.localRelPath);
  assert.equal(created[0].retentionTier, 'hot');
  assert.equal(parts[1].assetId, created[0].id);
  assert.equal(parts[1].retentionTier, 'hot');
  assert.ok(created[0].derivedFromIds.includes(parentAsset.id));
});

test('concurrent fork siblings keep hot private copies and cannot read or list each other’s images [AC:bot-multiimage-flow-fixes#AC-4]', async (t) => {
  const { root, rt } = setup(t);
  const parent = rt.createChatSession({ title: 'fork-parent' }).id;
  const imageA = await putImage(rt, root, parent, 3, 'SIBLING_A_IMAGE_SECRET');
  const imageB = await putImage(rt, root, parent, 4, 'SIBLING_B_IMAGE_SECRET');
  rt.store.updateImageAsset(imageA.id, { retentionTier: 'cold' });
  rt.store.updateImageAsset(imageB.id, { retentionTier: 'cold' });
  const steerA = rt.enqueueSteer(parent, 'look at A', {
    steerMode: 'subagent',
    contextParts: rt.steerAssetContext(parent, { imageAssetIds: [imageA.id] })
  });
  const steerB = rt.enqueueSteer(parent, 'look at B', {
    steerMode: 'subagent',
    contextParts: rt.steerAssetContext(parent, { imageAssetIds: [imageB.id] })
  });
  assert.notEqual(steerA.status, 'not_submitted');
  assert.notEqual(steerB.status, 'not_submitted');

  const children = rt.store.listSessions().filter((session) => session.parentSessionId === parent && session.mode === 'subagent');
  assert.equal(children.length, 2);
  const childA = children.find((session) => childCopy(rt, session.id, imageA.id));
  const childB = children.find((session) => childCopy(rt, session.id, imageB.id));
  assert.ok(childA && childB && childA.id !== childB.id);
  const copyA = childCopy(rt, childA.id, imageA.id);
  const copyB = childCopy(rt, childB.id, imageB.id);
  assert.equal(copyA.retentionTier, 'hot');
  assert.equal(copyB.retentionTier, 'hot');
  assert.equal(rt.store.getImageAsset(imageA.id).retentionTier, 'cold');
  assert.ok(copyA.localRelPath.startsWith(`images/${childA.id}/`));
  assert.ok(copyB.localRelPath.startsWith(`images/${childB.id}/`));
  assert.notEqual(copyA.localRelPath, copyB.localRelPath);
  assert.notEqual(copyA.localRelPath, imageA.localRelPath);
  assert.equal(existsSync(join(root, copyA.localRelPath)), true);
  assert.equal(existsSync(join(root, copyB.localRelPath)), true);

  mkdirSync(join(root, 'attachments', parent), { recursive: true });
  writeFileSync(join(root, 'attachments', parent, 'brief.txt'), 'PARENT_ATTACHMENT_OK\n');
  rt.store.createAttachment({
    id: 'att-parent-brief',
    sessionId: parent,
    fileName: 'brief.txt',
    mimeType: 'text/plain',
    kind: 'rawtext',
    sourceType: 'upload',
    localRelPath: `attachments/${parent}/brief.txt`,
    sizeBytes: 22,
    status: 'ready',
    createdAt: new Date().toISOString()
  });

  const readFile = tool(rt, 'read_file');
  const globFiles = tool(rt, 'glob_files');
  const ctxB = toolContext(root, rt.getSession(childB.id));
  const own = await readFile.execute(ctxB, { path: copyB.localRelPath });
  assert.equal(own.ok, true, own.content);
  assert.match(own.content, /vision_analyze/);
  assert.equal(readFileSync(join(root, copyB.localRelPath)).includes('SIBLING_B_IMAGE_SECRET'), true);
  const sibling = await readFile.execute(ctxB, { path: copyA.localRelPath });
  assert.equal(sibling.ok, false);
  assert.equal(sibling.content.includes('SIBLING_A_IMAGE_SECRET'), false);
  const parentImage = await readFile.execute(ctxB, { path: imageA.localRelPath });
  assert.equal(parentImage.ok, false);
  assert.equal(parentImage.content.includes('SIBLING_A_IMAGE_SECRET'), false);
  const parentAttachment = await readFile.execute(ctxB, { path: `attachments/${parent}/brief.txt` });
  assert.equal(parentAttachment.ok, true, parentAttachment.content);
  assert.match(parentAttachment.content, /PARENT_ATTACHMENT_OK/);

  const listed = await globFiles.execute(ctxB, { pattern: 'images/**/*', max_results: 50 });
  assert.equal(listed.ok, true, listed.content);
  assert.match(listed.content, new RegExp(copyB.localRelPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(listed.content.includes(copyA.localRelPath), false);
  assert.equal(listed.content.includes(imageA.localRelPath), false);
  assert.equal(listed.content.includes(imageB.localRelPath), false);
  const parentTree = await globFiles.execute(ctxB, { pattern: `images/${parent}/**`, max_results: 50 });
  assert.equal(parentTree.content.includes(imageA.localRelPath), false);
  const siblingTree = await globFiles.execute(ctxB, { pattern: `images/${childA.id}/**`, max_results: 50 });
  assert.equal(siblingTree.content.includes(copyA.localRelPath), false);

  const sharedRel = `images/${parent}/shared-fallback.png`;
  writeFileSync(join(root, sharedRel), 'SHARED_FALLBACK_OK\n');
  const facts = {
    reader: rt.getSession(childB.id),
    sessions: [rt.getSession(parent), rt.getSession(childA.id), rt.getSession(childB.id)],
    claims: [],
    workspaceRoot: root,
    stateDir: root,
    parentAttachmentPaths: [imageA.localRelPath],
    parentMaterialPaths: [],
    readerOwnedImagePaths: [sharedRel]
  };
  assert.equal(decideForkSiblingFileRead(facts, join(root, sharedRel)).kind, 'own');
  assert.equal(decideForkSiblingFileRead(facts, join(root, imageA.localRelPath)).allow, false);
});

test('explicit fork sends the cloned warm contact sheet on the next model turn and skips sheets with hidden sources [AC:bot-multiimage-flow-fixes#AC-4]', async (t) => {
  const { root, rt, adapter } = setup(t);
  const parent = rt.createChatSession({ title: 'contact-parent' }).id;
  const imageA = await putImage(rt, root, parent, 11, 'FORK_SOURCE_A');
  const imageB = await putImage(rt, root, parent, 12, 'FORK_SOURCE_B');
  rt.store.appendMessage(parent, 'user', [
    { type: 'text', text: 'both visible' },
    { type: 'image', assetId: imageA.id, mimeType: 'image/png' },
    { type: 'image', assetId: imageB.id, mimeType: 'image/png' }
  ]);
  rt.store.appendMessage(parent, 'assistant', [{ type: 'text', text: 'noted' }]);
  const contact = await ingestImageAsset(rt.store, root, {
    sessionId: parent,
    buffer: Buffer.concat([png(21), Buffer.from('WARM_CONTACT_SHEET_BYTES')]),
    mimeType: 'image/png',
    sourceType: 'derived',
    derivedFromIds: [imageA.id, imageB.id],
    kind: 'contact_sheet',
    retentionTier: 'warm'
  });
  const parentSession = rt.store.getSession(parent);
  rt.store.updateSession(parent, {
    metadata: { ...parentSession.metadata, imageWarmContactAssetId: contact.id }
  });

  const { session: forked } = rt.forkSession(parent);
  const child = rt.getSession(forked.id);
  const sheetId = child.metadata.imageWarmContactAssetId;
  assert.equal(sheetId, forked.metadata.imageWarmContactAssetId);
  const sheet = rt.store.getImageAsset(sheetId);
  assert.equal(sheet.sessionId, child.id);
  assert.equal(sheet.kind, 'contact_sheet');
  assert.ok(sheet.localRelPath.startsWith(`images/${child.id}/`));
  assert.equal(existsSync(join(root, sheet.localRelPath)), true);
  const childOriginals = rt.store.listImageAssetsForSession(child.id).filter((asset) => asset.kind === 'original');
  const childIds = new Set(childOriginals.map((asset) => asset.id));
  assert.equal(sheet.derivedFromIds.length, 2);
  assert.ok(sheet.derivedFromIds.every((id) => childIds.has(id)));
  assert.equal(sheet.derivedFromIds.includes(imageA.id), false);

  assert.equal(rt.deleteSession(parent), true);
  assert.equal(existsSync(join(root, 'images', parent)), false);
  assert.equal(existsSync(join(root, sheet.localRelPath)), true);
  assert.match((await readImageBuffer(rt.store, root, sheet.id)).toString('utf8'), /WARM_CONTACT_SHEET_BYTES/);
  rt.sendUserMessage(child.id, 'Compare the visible history.');
  await rt.runSession(child.id);
  const call = adapter.calls.find((input) => input.sessionId === child.id);
  assert.ok(call, 'the fork must reach the model adapter');
  const sheetMessage = call.messages.find((message) =>
    message.parts.some((part) => part.type === 'image' && part.assetId === sheetId)
  );
  assert.ok(sheetMessage, 'the fork must send its copy of the contact sheet');
  assert.ok(sheetMessage.parts.some((part) => part.type === 'text' && part.text.includes('contact sheet')));

  const hiddenParent = rt.createChatSession({ title: 'hidden-contact' }).id;
  const hiddenImage = await putImage(rt, root, hiddenParent, 31, 'HIDDEN_ONLY_IMAGE');
  const visibleImage = await putImage(rt, root, hiddenParent, 32, 'STILL_VISIBLE_IMAGE');
  rt.store.appendMessage(hiddenParent, 'user', [
    { type: 'text', text: 'revoke me' },
    { type: 'image', assetId: hiddenImage.id, mimeType: 'image/png' }
  ]);
  rt.store.appendMessage(hiddenParent, 'user', [
    { type: 'text', text: 'keep me' },
    { type: 'image', assetId: visibleImage.id, mimeType: 'image/png' }
  ]);
  rt.store.appendMessage(hiddenParent, 'assistant', [{ type: 'text', text: 'done' }]);
  const hiddenNode = rt.store.listSurfaceNodes(hiddenParent).find((node) =>
    node.parts.some((part) => part.type === 'image' && part.assetId === hiddenImage.id)
  );
  rt.store.setDaemonControl(`bot.sharedExposure:${hiddenParent}`, {
    revoked: [{ fromSeq: hiddenNode.seq, toSeq: hiddenNode.seq, startedAt: '2020-01-01T00:00:00.000Z', endedAt: '2020-01-02T00:00:00.000Z' }]
  });
  const hiddenSheet = await ingestImageAsset(rt.store, root, {
    sessionId: hiddenParent,
    buffer: Buffer.concat([png(33), Buffer.from('HIDDEN_CONTACT_SHEET')]),
    mimeType: 'image/png',
    sourceType: 'derived',
    derivedFromIds: [hiddenImage.id, visibleImage.id],
    kind: 'contact_sheet',
    retentionTier: 'warm'
  });
  const hiddenSession = rt.store.getSession(hiddenParent);
  rt.store.updateSession(hiddenParent, {
    metadata: { ...hiddenSession.metadata, imageWarmContactAssetId: hiddenSheet.id }
  });
  const hiddenFork = rt.forkSession(hiddenParent).session;
  assert.equal(hiddenFork.metadata.imageWarmContactAssetId, undefined);
  const hiddenChildAssets = rt.store.listImageAssetsForSession(hiddenFork.id);
  assert.equal(hiddenChildAssets.some((asset) => asset.kind === 'contact_sheet'), false);
  assert.equal(hiddenChildAssets.some((asset) => asset.sha256 === hiddenImage.sha256), false);
  assert.equal(hiddenChildAssets.some((asset) => asset.sha256 === visibleImage.sha256), true);
});

test('fork blocks warm contact sheets from an active shared group window but keeps private-only sheets [AC:bot-multiimage-flow-fixes#AC-4]', async (t) => {
  const { root, rt } = setup(t);
  const parent = rt.createChatSession({ title: 'active-exposure-parent' }).id;
  const privateImage = await putImage(rt, root, parent, 41, 'PRIVATE_BEFORE_GROUP_IMG');
  const groupImage = await putImage(rt, root, parent, 42, 'ACTIVE_GROUP_WINDOW_IMG');

  rt.store.appendMessage(parent, 'user', [
    { type: 'text', text: 'private image before group' },
    { type: 'image', assetId: privateImage.id, mimeType: 'image/png' }
  ]);
  rt.store.appendMessage(parent, 'assistant', [{ type: 'text', text: 'private reply' }]);
  rt.store.appendMessage(parent, 'user', [
    { type: 'text', text: 'group image in active window' },
    { type: 'image', assetId: groupImage.id, mimeType: 'image/png' }
  ]);
  rt.store.appendMessage(parent, 'assistant', [{ type: 'text', text: 'group reply' }]);

  const parentNodes = rt.store.listSurfaceNodes(parent);
  const privateNode = parentNodes.find((node) =>
    node.parts.some((part) => part.type === 'image' && part.assetId === privateImage.id)
  );
  const groupNode = parentNodes.find((node) =>
    node.parts.some((part) => part.type === 'image' && part.assetId === groupImage.id)
  );
  assert.ok(privateNode, 'private image node must exist');
  assert.ok(groupNode, 'group image node must exist');
  assert.ok(groupNode.seq > 1);
  assert.ok(privateNode.seq < groupNode.seq);

  rt.store.setDaemonControl(sharedExposureKey(parent), {
    active: { groupId: 'group-active', fromSeq: groupNode.seq, startedAt: '2026-01-01T00:00:00.000Z' },
    revoked: []
  });

  // Case A: warm contact sheet mixes pre-group private image and active shared group image.
  const mixedSheet = await ingestImageAsset(rt.store, root, {
    sessionId: parent,
    buffer: Buffer.concat([png(43), Buffer.from('MIXED_ACTIVE_GROUP_SHEET')]),
    mimeType: 'image/png',
    sourceType: 'derived',
    derivedFromIds: [privateImage.id, groupImage.id],
    kind: 'contact_sheet',
    retentionTier: 'warm'
  });
  rt.store.updateSession(parent, {
    metadata: { ...rt.store.getSession(parent).metadata, imageWarmContactAssetId: mixedSheet.id }
  });

  const { session: forked } = rt.forkSession(parent);
  const childExposure = rt.store.getDaemonControl(sharedExposureKey(forked.id));
  assert.ok(childExposure && Array.isArray(childExposure.revoked) && childExposure.revoked.length > 0);
  assert.equal(childExposure.active, undefined);
  assert.equal(childExposure.revoked[0].fromSeq, groupNode.seq);
  assert.ok(childExposure.revoked[0].toSeq >= groupNode.seq);
  assert.equal(childExposure.revoked[0].pending, false);
  assert.equal(forked.metadata.imageWarmContactAssetId, undefined);
  assert.equal(rt.getSession(forked.id).metadata.imageWarmContactAssetId, undefined);

  const forkedAssets = rt.store.listImageAssetsForSession(forked.id);
  assert.equal(forkedAssets.length, 1);
  assert.equal(forkedAssets.some((asset) => asset.kind === 'contact_sheet'), false);
  assert.equal(forkedAssets.some((asset) => asset.sha256 === groupImage.sha256), false);
  assert.equal(forkedAssets.some((asset) => asset.sha256 === privateImage.sha256), true);

  const forkedDir = join(root, 'images', forked.id);
  assert.equal(existsSync(forkedDir), true);
  const forkedFiles = readdirSync(forkedDir);
  assert.equal(forkedFiles.length, 1);
  assert.equal(`images/${forked.id}/${forkedFiles[0]}`, forkedAssets[0].localRelPath);

  // Case B: warm contact sheet derived strictly from pre-group private image is safely inherited.
  const privateOnlySheet = await ingestImageAsset(rt.store, root, {
    sessionId: parent,
    buffer: Buffer.concat([png(44), Buffer.from('PRIVATE_ONLY_WARM_SHEET')]),
    mimeType: 'image/png',
    sourceType: 'derived',
    derivedFromIds: [privateImage.id],
    kind: 'contact_sheet',
    retentionTier: 'warm'
  });
  rt.store.updateSession(parent, {
    metadata: { ...rt.store.getSession(parent).metadata, imageWarmContactAssetId: privateOnlySheet.id }
  });

  const { session: safeFork } = rt.forkSession(parent);
  const safeChild = rt.getSession(safeFork.id);
  const safeSheetId = safeChild.metadata.imageWarmContactAssetId;
  assert.ok(safeSheetId, 'private-only warm contact sheet should be inherited');
  assert.equal(safeFork.metadata.imageWarmContactAssetId, safeSheetId);

  const safeSheet = rt.store.getImageAsset(safeSheetId);
  assert.ok(safeSheet);
  assert.equal(safeSheet.sessionId, safeChild.id);
  assert.equal(safeSheet.kind, 'contact_sheet');
  assert.ok(safeSheet.localRelPath.startsWith(`images/${safeChild.id}/`));
  assert.equal(existsSync(join(root, safeSheet.localRelPath)), true);

  const safeAssets = rt.store.listImageAssetsForSession(safeChild.id);
  const childPrivateCopy = safeAssets.find((asset) => asset.kind === 'original' && asset.sha256 === privateImage.sha256);
  assert.ok(childPrivateCopy, 'child must own a cloned copy of privateImage');
  assert.equal(safeAssets.some((asset) => asset.sha256 === groupImage.sha256), false);
  assert.deepEqual(safeSheet.derivedFromIds, [childPrivateCopy.id]);
  assert.equal(safeSheet.derivedFromIds.includes(privateImage.id), false);

  // Case C: unattributed warm contact sheet (derivedFromIds: []) is blocked under active shared exposure
  // for both full-history and partial-prefix forks ending before active.fromSeq.
  const unattributedSheet = await ingestImageAsset(rt.store, root, {
    sessionId: parent,
    buffer: Buffer.concat([png(45), Buffer.from('UNATTRIBUTED_ACTIVE_GROUP_SHEET')]),
    mimeType: 'image/png',
    sourceType: 'derived',
    derivedFromIds: [],
    kind: 'contact_sheet',
    retentionTier: 'warm'
  });
  rt.store.updateSession(parent, {
    metadata: { ...rt.store.getSession(parent).metadata, imageWarmContactAssetId: unattributedSheet.id }
  });

  const { session: unattributedFullFork } = rt.forkSession(parent);
  assert.equal(unattributedFullFork.metadata.imageWarmContactAssetId, undefined);
  assert.equal(rt.getSession(unattributedFullFork.id).metadata.imageWarmContactAssetId, undefined);
  const unattributedFullAssets = rt.store.listImageAssetsForSession(unattributedFullFork.id);
  assert.equal(unattributedFullAssets.filter((asset) => asset.kind === 'contact_sheet').length, 0);
  assert.equal(unattributedFullAssets.some((asset) => asset.sha256 === groupImage.sha256), false);

  const { session: unattributedPrefixFork } = rt.forkSession(parent, { boundarySeq: privateNode.seq });
  assert.equal(unattributedPrefixFork.metadata.seedSeq, privateNode.seq);
  assert.equal(unattributedPrefixFork.metadata.imageWarmContactAssetId, undefined);
  assert.equal(rt.getSession(unattributedPrefixFork.id).metadata.imageWarmContactAssetId, undefined);
  const unattributedPrefixAssets = rt.store.listImageAssetsForSession(unattributedPrefixFork.id);
  assert.equal(unattributedPrefixAssets.filter((asset) => asset.kind === 'contact_sheet').length, 0);
  assert.equal(unattributedPrefixAssets.some((asset) => asset.sha256 === privateImage.sha256), true);
  assert.equal(unattributedPrefixAssets.some((asset) => asset.sha256 === groupImage.sha256), false);

  // Case D: partial-prefix fork via boundarySeq drops warm contact sheet derived from an image after boundarySeq.
  const prefixParent = rt.createChatSession({ title: 'partial-prefix-parent' }).id;
  const earlyImage = await putImage(rt, root, prefixParent, 46, 'PREFIX_EARLY_IMAGE');
  const laterImage = await putImage(rt, root, prefixParent, 47, 'PREFIX_LATER_IMAGE');
  rt.store.appendMessage(prefixParent, 'user', [
    { type: 'text', text: 'private image at seq 1' },
    { type: 'image', assetId: earlyImage.id, mimeType: 'image/png' }
  ]);
  rt.store.appendMessage(prefixParent, 'assistant', [{ type: 'text', text: 'assistant reply at seq 2' }]);
  rt.store.appendMessage(prefixParent, 'user', [
    { type: 'text', text: 'later image at seq 3' },
    { type: 'image', assetId: laterImage.id, mimeType: 'image/png' }
  ]);
  rt.store.appendMessage(prefixParent, 'assistant', [{ type: 'text', text: 'assistant reply at seq 4' }]);

  const prefixNodes = rt.store.listSurfaceNodes(prefixParent);
  assert.deepEqual(
    prefixNodes.map((node) => node.seq),
    [1, 2, 3, 4]
  );

  const laterOnlySheet = await ingestImageAsset(rt.store, root, {
    sessionId: prefixParent,
    buffer: Buffer.concat([png(48), Buffer.from('LATER_ONLY_WARM_SHEET')]),
    mimeType: 'image/png',
    sourceType: 'derived',
    derivedFromIds: [laterImage.id],
    kind: 'contact_sheet',
    retentionTier: 'warm'
  });
  rt.store.updateSession(prefixParent, {
    metadata: { ...rt.store.getSession(prefixParent).metadata, imageWarmContactAssetId: laterOnlySheet.id }
  });

  const { session: prefixFork } = rt.forkSession(prefixParent, { boundarySeq: 2 });
  assert.equal(prefixFork.metadata.seedSeq, 2);
  assert.equal(prefixFork.metadata.imageWarmContactAssetId, undefined);
  assert.equal(rt.getSession(prefixFork.id).metadata.imageWarmContactAssetId, undefined);
  const prefixForkAssets = rt.store.listImageAssetsForSession(prefixFork.id);
  assert.equal(prefixForkAssets.filter((asset) => asset.kind === 'contact_sheet').length, 0);
  assert.equal(prefixForkAssets.some((asset) => asset.sha256 === earlyImage.sha256), true);
  assert.equal(prefixForkAssets.some((asset) => asset.sha256 === laterImage.sha256), false);
});

test('fork rolls back cloned contact sheet files and DB rows when createImageAsset or updateSession throws [AC:bot-multiimage-flow-fixes#AC-4]', async (t) => {
  const { root, rt } = setup(t);
  const parent = rt.createChatSession({ title: 'contact-rollback-parent' }).id;
  const visibleImage = await putImage(rt, root, parent, 51, 'ROLLBACK_VISIBLE_IMAGE');
  rt.store.appendMessage(parent, 'user', [
    { type: 'text', text: 'visible image for rollback test' },
    { type: 'image', assetId: visibleImage.id, mimeType: 'image/png' }
  ]);
  rt.store.appendMessage(parent, 'assistant', [{ type: 'text', text: 'noted' }]);

  const contact = await ingestImageAsset(rt.store, root, {
    sessionId: parent,
    buffer: Buffer.concat([png(52), Buffer.from('ROLLBACK_CONTACT_SHEET')]),
    mimeType: 'image/png',
    sourceType: 'derived',
    derivedFromIds: [visibleImage.id],
    kind: 'contact_sheet',
    retentionTier: 'warm'
  });
  rt.store.updateSession(parent, {
    metadata: { ...rt.store.getSession(parent).metadata, imageWarmContactAssetId: contact.id }
  });

  // Subcase 1: createImageAsset fails while persisting cloned contact sheet.
  const origCreateImageAsset = rt.store.createImageAsset.bind(rt.store);
  let createFailedChildId;
  rt.store.createImageAsset = (asset) => {
    if (asset.sessionId !== parent && asset.kind === 'contact_sheet') {
      createFailedChildId = asset.sessionId;
      throw new Error('injected contact sheet create failure');
    }
    return origCreateImageAsset(asset);
  };
  try {
    assert.throws(() => rt.forkSession(parent), /injected contact sheet create failure/);
  } finally {
    rt.store.createImageAsset = origCreateImageAsset;
  }
  assert.ok(createFailedChildId && createFailedChildId !== parent);
  assert.equal(existsSync(join(root, 'images', createFailedChildId)), false);
  assert.equal(rt.store.getSession(createFailedChildId), undefined);
  assert.equal(rt.store.listImageAssetsForSession(createFailedChildId).length, 0);

  // Subcase 2: updateSession fails while linking cloned contact sheet metadata onto child.
  const origUpdateSession = rt.store.updateSession.bind(rt.store);
  let updateFailedChildId;
  rt.store.updateSession = (sessionId, patch) => {
    if (sessionId !== parent && patch?.metadata?.imageWarmContactAssetId) {
      updateFailedChildId = sessionId;
      throw new Error('injected contact sheet update failure');
    }
    return origUpdateSession(sessionId, patch);
  };
  try {
    assert.throws(() => rt.forkSession(parent), /injected contact sheet update failure/);
  } finally {
    rt.store.updateSession = origUpdateSession;
  }
  assert.ok(updateFailedChildId && updateFailedChildId !== parent);
  assert.equal(existsSync(join(root, 'images', updateFailedChildId)), false);
  assert.equal(rt.store.getSession(updateFailedChildId), undefined);
  assert.equal(rt.store.listImageAssetsForSession(updateFailedChildId).length, 0);

  // Subcase 3: standalone inheritWarmContactSheet rollback when updateSession throws
  // must preserve the existing child session and its pre-existing image row + file.
  const existingChild = rt.createChatSession({ title: 'standalone-inherit-child' });
  const preExistingImage = await putImage(rt, root, existingChild.id, 53, 'PRE_EXISTING_CHILD_IMAGE');
  const existingChildDir = join(root, 'images', existingChild.id);
  const preExistingFileName = preExistingImage.localRelPath.split('/').pop();
  assert.deepEqual(readdirSync(existingChildDir), [preExistingFileName]);

  const origUpdateForStandalone = rt.store.updateSession.bind(rt.store);
  rt.store.updateSession = (sessionId, patch) => {
    if (sessionId === existingChild.id && patch?.metadata?.imageWarmContactAssetId) {
      throw new Error('injected standalone inherit update failure');
    }
    return origUpdateForStandalone(sessionId, patch);
  };
  try {
    assert.throws(
      () => inheritWarmContactSheet({ store: rt.store, stateDir: root }, parent, existingChild.id, new Map()),
      /injected standalone inherit update failure/
    );
  } finally {
    rt.store.updateSession = origUpdateForStandalone;
  }
  const survivingChild = rt.store.getSession(existingChild.id);
  assert.ok(survivingChild, 'existing child session must survive standalone rollback');
  assert.equal(survivingChild.metadata.imageWarmContactAssetId, undefined);
  assert.ok(rt.store.getImageAsset(preExistingImage.id), 'pre-existing image row must survive rollback');
  assert.equal(existsSync(join(root, preExistingImage.localRelPath)), true);
  const existingChildAssets = rt.store.listImageAssetsForSession(existingChild.id);
  assert.equal(existingChildAssets.filter((asset) => asset.kind === 'contact_sheet').length, 0);
  assert.equal(existingChildAssets.length, 1);
  assert.equal(existingChildAssets[0].id, preExistingImage.id);
  assert.deepEqual(readdirSync(existingChildDir), [preExistingFileName]);

  // Subcase 4: direct cloneForkAssets atomicity when contact sheet createImageAsset throws
  // must also roll back Transaction #1's cloned original image rows and leave zero orphan files.
  const parentSession = rt.store.getSession(parent);
  const parentNodes = rt.store.listSurfaceNodes(parent);
  const endSeq = parentNodes[parentNodes.length - 1].seq;
  const directChild = rt.store.createSession({
    title: 'direct-clone-fork-assets-child',
    mode: parentSession.mode,
    agentId: parentSession.agentId,
    parentSessionId: parent,
    background: false,
    metadata: { forkedFrom: parent, seedSeq: endSeq }
  });
  const copiedWal = rt.store.copyWalPrefix(parent, directChild.id, endSeq);
  assert.ok(copiedWal >= 2);
  const directChildNodes = rt.store.listSurfaceNodes(directChild.id);
  assert.ok(
    directChildNodes.some((node) => node.parts.some((part) => part.type === 'image' && part.assetId === visibleImage.id)),
    'copied WAL prefix must reference visibleImage'
  );

  const origCreateForDirect = rt.store.createImageAsset.bind(rt.store);
  rt.store.createImageAsset = (asset) => {
    if (asset.sessionId === directChild.id && asset.kind === 'contact_sheet') {
      throw new Error('injected direct cloneForkAssets contact sheet failure');
    }
    return origCreateForDirect(asset);
  };
  try {
    assert.throws(
      () => cloneForkAssets({ store: rt.store, stateDir: root }, parent, directChild.id),
      /injected direct cloneForkAssets contact sheet failure/
    );
  } finally {
    rt.store.createImageAsset = origCreateForDirect;
  }
  assert.equal(rt.store.listImageAssetsForSession(directChild.id).length, 0);
  assert.equal(existsSync(join(root, 'images', directChild.id)), false);
  assert.equal(rt.store.getSession(directChild.id).metadata.imageWarmContactAssetId, undefined);
  const afterRollbackNodes = rt.store.listSurfaceNodes(directChild.id);
  assert.ok(
    afterRollbackNodes.some((node) => node.parts.some((part) => part.type === 'image' && part.assetId === visibleImage.id)),
    'rolled-back WAL must still point to parent visibleImage rather than a rolled-back clone id'
  );

  // Parent assets and metadata remain intact after all rollbacks.
  assert.equal(rt.store.getSession(parent).metadata.imageWarmContactAssetId, contact.id);
  assert.equal(existsSync(join(root, visibleImage.localRelPath)), true);
  assert.equal(existsSync(join(root, contact.localRelPath)), true);
});
