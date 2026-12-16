import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { RawAgentRuntime } from '../dist/index.js';
import { ingestImageAsset, readImageBuffer } from '../dist/image-assets.js';
import { bindInheritedImages } from '../dist/bots/fork-inheritance.js';
import { decideForkSiblingFileRead } from '../dist/bots/fork-sibling-isolation.js';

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
  assert.match(own.content, /SIBLING_B_IMAGE_SECRET/);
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
