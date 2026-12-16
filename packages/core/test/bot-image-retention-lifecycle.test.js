import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { SqliteStateStore } from '../dist/storage.js';
import {
  imageReferencedOnlyByRevokedExposure,
  ingestImageAsset,
  invalidateStaleWarmContactSheet,
  isImageProcessingAvailable,
  maintainImageRetention,
  reopenImageAsset
} from '../dist/image-assets.js';
import { applyBotChatCommand } from '../dist/bots/bot-chat-commands.js';
import { createBot, setBotDefinitionOwner } from '../dist/bots/index.js';
import { BotFunctionalGroupService } from '../dist/bots/functional-groups.js';
import { sharedExposureKey } from '../dist/bots/shared-context-isolation.js';
import { autoCompactSession, shortCompactConclusion } from '../dist/runtime/compact-host.js';
import { createExtensionRegistry } from '../dist/extensions/extension-registry.js';
import { botCompactInstruction } from '../dist/session/bot-compact-policy.js';
import { BOT_COMPRESSION_TIMEOUT_MS } from '../dist/session/compact-summary-deadline.js';
import { createToolServices } from '../dist/runtime/tool-services.js';
import { NotFoundError } from '../dist/errors.js';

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
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.concat([
    Buffer.from([0]),
    Buffer.from([n, 20 + n, 40 + n, n + 1, 60 + n, 80 + n])
  ]);
  const raw = Buffer.concat([row, row]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

function openStore(t, prefix) {
  let store;
  t.after(() => store?.db.close());
  const dir = createTempDir(t, prefix);
  store = new SqliteStateStore(join(dir, 'state.db'));
  return { dir, store };
}

function sheetRow(sessionId, id, derivedFromIds, rel) {
  const now = new Date().toISOString();
  return {
    id,
    sessionId,
    sha256: id.padEnd(64, 'a').slice(0, 64),
    mimeType: 'image/png',
    sourceType: 'derived',
    localRelPath: rel,
    sizeBytes: 32,
    derivedFromIds,
    retentionTier: 'warm',
    kind: 'contact_sheet',
    lastAccessAt: now,
    createdAt: now
  };
}

async function ingest(store, dir, sessionId, n) {
  return ingestImageAsset(store, dir, {
    sessionId,
    buffer: png(n),
    mimeType: 'image/png',
    sourceType: 'upload'
  });
}

function imagePart(asset) {
  return { type: 'image', assetId: asset.id, mimeType: 'image/png' };
}

function compactHost(store, dir) {
  return {
    store,
    stateDir: dir,
    modelAdapter: {
      name: 'scripted',
      async runTurn() {
        return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'ok' }] };
      },
      async summarizeMessages() {
        return 'Earlier screenshots were folded. image asset kept in the summary.';
      }
    },
    extensionRegistry: createExtensionRegistry(),
    turnShapeBySession: new Map(),
    emitTrace() {},
    prepareMessagesForModel: async (_session, messages) => messages
  };
}

function runContext(dir, session) {
  return {
    repoRoot: dir,
    stateDir: dir,
    session,
    agent: { id: session.agentId, name: 'agent', role: 'assistant', instructions: '', capabilities: [] }
  };
}

function warmId(store, sessionId) {
  return store.getSession(sessionId)?.metadata?.imageWarmContactAssetId;
}

test('compaction past old image turns clears the warm contact sheet [AC:bot-multiimage-flow-fixes#AC-5]', async (t) => {
  const { dir, store } = openStore(t, 'img-compact-');
  const session = store.createSession({ title: 'compact', mode: 'chat', agentId: 'agent-compact' });
  const old = await ingest(store, dir, session.id, 1);
  store.appendMessage(session.id, 'user', [imagePart(old)]);
  store.appendMessage(session.id, 'assistant', [{ type: 'text', text: 'noted the screenshot' }]);
  store.appendMessage(session.id, 'user', [{ type: 'text', text: 'continue without that picture' }]);
  const sheet = store.createImageAsset(sheetRow(session.id, 'sheet-compact', [old.id], 'images/sheet-compact.png'));
  store.updateSession(session.id, {
    metadata: { imageWarmContactAssetId: sheet.id, imageVisualSummary: 'old sheet' }
  });
  const compacted = await autoCompactSession(compactHost(store, dir), runContext(dir, store.getSession(session.id)), {
    force: true,
    keepRecent: 1
  });
  assert.ok(compacted.replaced, 'old image turn must be folded into a compact-summary');
  assert.equal(warmId(store, session.id), undefined);
  assert.equal(store.getImageAsset(sheet.id)?.retentionTier, 'cold');
  assert.equal(store.getSession(session.id)?.metadata?.imageVisualSummary, undefined);

  const synthetic = store.createSession({ title: 'synthetic', mode: 'chat', agentId: 'agent-compact' });
  store.appendMessage(synthetic.id, 'user', [{ type: 'text', text: 'old turn' }]);
  store.appendMessage(synthetic.id, 'assistant', [{ type: 'text', text: 'old answer' }]);
  store.appendMessage(synthetic.id, 'user', [{ type: 'text', text: 'latest' }]);
  const emptyDerived = store.createImageAsset(sheetRow(synthetic.id, 'sheet-empty-derived', [], 'images/sheet-empty.png'));
  store.updateSession(synthetic.id, {
    metadata: { imageWarmContactAssetId: emptyDerived.id, imageVisualSummary: 'synthetic' }
  });
  const kept = await autoCompactSession(compactHost(store, dir), runContext(dir, store.getSession(synthetic.id)), {
    force: true,
    keepRecent: 1
  });
  assert.ok(kept.replaced);
  assert.equal(warmId(store, synthetic.id), emptyDerived.id);
  assert.equal(invalidateStaleWarmContactSheet(store, synthetic.id), false);
  assert.equal(warmId(store, synthetic.id), emptyDerived.id);
});

test('canonical bot compaction also drops a sheet whose sources left the fold [AC:bot-multiimage-flow-fixes#AC-5]', async (t) => {
  const { dir, store } = openStore(t, 'img-bot-compact-');
  const session = store.createSession({
    title: 'bot compact',
    mode: 'chat',
    agentId: 'agent-bot-compact',
    metadata: { canonicalBotChat: true, botId: 'bot-compact' }
  });
  const old = await ingest(store, dir, session.id, 2);
  store.appendMessage(session.id, 'user', [imagePart(old)]);
  store.appendMessage(session.id, 'assistant', [{ type: 'text', text: 'saw it' }]);
  store.appendMessage(session.id, 'user', [{ type: 'text', text: 'new topic body' }]);
  const sheet = store.createImageAsset(sheetRow(session.id, 'sheet-bot', [old.id], 'images/sheet-bot.png'));
  const meta = store.getSession(session.id).metadata;
  store.updateSession(session.id, {
    metadata: { ...meta, imageWarmContactAssetId: sheet.id, imageVisualSummary: 'bot sheet' }
  });
  const compacted = await autoCompactSession(compactHost(store, dir), runContext(dir, store.getSession(session.id)), {
    force: true,
    keepRecent: 1
  });
  assert.ok(compacted.replaced);
  assert.equal(warmId(store, session.id), undefined);
  assert.match(botCompactInstruction('structured'), /preserve referenced image and attachment IDs/);
  const note = shortCompactConclusion([
    { role: 'user', parts: [imagePart(old)] }
  ]);
  assert.match(note, new RegExp(`\\[image ${old.id}\\]`));
});

test('/new force-clears the warm contact sheet even when sources remain [AC:bot-multiimage-flow-fixes#AC-5]', async (t) => {
  const { dir, store } = openStore(t, 'img-new-');
  const session = store.createSession({
    title: 'new',
    mode: 'chat',
    agentId: 'agent-new',
    metadata: { canonicalBotChat: true, botId: 'bot-new' }
  });
  const live = await ingest(store, dir, session.id, 3);
  store.appendMessage(session.id, 'user', [imagePart(live)]);
  const sheet = store.createImageAsset(sheetRow(session.id, 'sheet-new', [live.id], 'images/sheet-new.png'));
  const meta = store.getSession(session.id).metadata;
  store.updateSession(session.id, {
    metadata: { ...meta, imageWarmContactAssetId: sheet.id, imageVisualSummary: 'keep me' }
  });
  const result = await applyBotChatCommand(
    {
      store,
      getSession: (id) => store.getSession(id),
      appendSystemNote() {},
      cancelSession() {},
      updateBot() {},
      modelOptions: () => [],
      compactSession: async () => ({})
    },
    session.id,
    '/new'
  );
  assert.equal(result?.code, 'nothing_to_compact');
  assert.equal(warmId(store, session.id), undefined);
  assert.equal(store.getImageAsset(sheet.id)?.retentionTier, 'cold');
  assert.equal(store.getSession(session.id)?.metadata?.imageVisualSummary, undefined);
  assert.equal(store.foldMessages(session.id).some((message) => message.parts.some((part) => part.type === 'image' && part.assetId === live.id)), true);

  const viaRuntime = store.createSession({
    title: 'new-runtime',
    mode: 'chat',
    agentId: 'agent-new',
    metadata: { canonicalBotChat: true, botId: 'bot-new-runtime' }
  });
  store.appendMessage(viaRuntime.id, 'user', [{ type: 'text', text: 'old turn' }]);
  store.appendMessage(viaRuntime.id, 'assistant', [{ type: 'text', text: 'old answer' }]);
  const kept = await ingest(store, dir, viaRuntime.id, 7);
  store.appendMessage(viaRuntime.id, 'user', [imagePart(kept)]);
  store.appendMessage(viaRuntime.id, 'user', [{ type: 'text', text: 'still here' }]);
  const runtimeSheet = store.createImageAsset(sheetRow(viaRuntime.id, 'sheet-new-runtime', [kept.id], 'images/sheet-new-runtime.png'));
  const runtimeMeta = store.getSession(viaRuntime.id).metadata;
  store.updateSession(viaRuntime.id, {
    metadata: { ...runtimeMeta, imageWarmContactAssetId: runtimeSheet.id, imageVisualSummary: 'runtime sheet' }
  });
  const runtimeCompact = await autoCompactSession(compactHost(store, dir), runContext(dir, store.getSession(viaRuntime.id)), {
    force: true,
    keepRecent: 2,
    summaryTimeoutMs: BOT_COMPRESSION_TIMEOUT_MS
  });
  assert.ok(runtimeCompact.replaced);
  assert.equal(warmId(store, viaRuntime.id), undefined);
  assert.ok(store.foldMessages(viaRuntime.id).some((message) => message.parts.some((part) => part.type === 'image' && part.assetId === kept.id)));
});

test('group revocation clears a derived sheet and blocks vision_analyze [AC:bot-multiimage-flow-fixes#AC-5]', async (t) => {
  const { dir, store } = openStore(t, 'img-revoke-');
  const facade = { store, runImageRetention: async () => {}, wakeAllAutonomousSessions() {}, wakeAgentSessions() {} };
  const bot = createBot(facade, { name: 'Revoke' });
  const principal = { userId: 'owner' };
  const sid = bot.canonicalSessionId;
  store.updateSession(sid, { metadata: { ...store.getSession(sid).metadata, ...principal } });
  setBotDefinitionOwner(store, bot.id, principal);
  const groups = new BotFunctionalGroupService(store);
  const group = groups.create(principal, 'Research');
  groups.move(principal, bot.id, group.id);
  const attached = await ingest(store, dir, sid, 4);
  const visibleOnly = await ingest(store, dir, sid, 5);
  store.createAttachment({
    id: 'att-revoked',
    sessionId: sid,
    fileName: 'shot.png',
    mimeType: 'image/png',
    kind: 'image',
    sourceType: 'upload',
    sizeBytes: attached.sizeBytes,
    status: 'ready',
    imageAssetId: attached.id,
    createdAt: new Date().toISOString()
  });
  store.appendMessage(sid, 'user', [{
    type: 'text',
    text: 'group shot',
    attachmentRefs: [{ id: 'att-revoked', name: 'shot.png' }]
  }]);
  store.appendMessage(sid, 'user', [imagePart(visibleOnly)]);
  store.setDaemonControl(sharedExposureKey(sid), {
    active: { groupId: group.id, fromSeq: 1, startedAt: new Date().toISOString() },
    revoked: []
  });
  const sheet = store.createImageAsset(sheetRow(sid, 'sheet-revoke', [attached.id], 'images/sheet-revoke.png'));
  store.updateSession(sid, {
    metadata: {
      ...store.getSession(sid).metadata,
      imageWarmContactAssetId: sheet.id,
      imageVisualSummary: 'group sheet'
    }
  });
  const accessBefore = store.getImageAsset(visibleOnly.id).lastAccessAt;
  groups.move(principal, bot.id, null);
  assert.equal(warmId(store, sid), undefined);
  assert.equal(store.getImageAsset(sheet.id)?.retentionTier, 'cold');
  assert.equal(imageReferencedOnlyByRevokedExposure(store, sid, visibleOnly.id), true);
  assert.equal(imageReferencedOnlyByRevokedExposure(store, sid, attached.id), true);

  const previous = {
    model: process.env.RAW_AGENT_VL_MODEL_NAME,
    base: process.env.RAW_AGENT_VL_BASE_URL,
    key: process.env.RAW_AGENT_VL_API_KEY
  };
  process.env.RAW_AGENT_VL_MODEL_NAME = previous.model || 'vl-test';
  process.env.RAW_AGENT_VL_BASE_URL = previous.base || 'http://127.0.0.1:9';
  process.env.RAW_AGENT_VL_API_KEY = previous.key || 'test-key';
  t.after(() => {
    for (const [key, value] of [
      ['RAW_AGENT_VL_MODEL_NAME', previous.model],
      ['RAW_AGENT_VL_BASE_URL', previous.base],
      ['RAW_AGENT_VL_API_KEY', previous.key]
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const services = createToolServices({
    store,
    stateDir: dir,
    resolveSkillLoad: async () => ({}),
    resolveSkillSearch: async () => ({ content: '' }),
    unblockDependentTasks: async () => {},
    spawnSubagent: async () => '',
    spawnTeammate: async () => '',
    startBackgroundJob: async () => {
      throw new Error('unused');
    }
  });
  await assert.rejects(
    () => services.visionAnalyze({ sessionId: sid, assetIds: [visibleOnly.id, attached.id], prompt: 'describe' }),
    (error) => error instanceof NotFoundError
  );
  assert.equal(store.getImageAsset(visibleOnly.id).lastAccessAt, accessBefore);
});

test('later contact sheets retire the previous sheet row and file [AC:bot-multiimage-flow-fixes#AC-5]', async (t) => {
  assert.equal(await isImageProcessingAvailable(), true);
  const previous = process.env.RAW_AGENT_IMAGE_KEYFRAME_MODEL;
  process.env.RAW_AGENT_IMAGE_KEYFRAME_MODEL = '0';
  t.after(() => {
    if (previous === undefined) delete process.env.RAW_AGENT_IMAGE_KEYFRAME_MODEL;
    else process.env.RAW_AGENT_IMAGE_KEYFRAME_MODEL = previous;
  });
  const { dir, store } = openStore(t, 'img-sheets-');
  const session = store.createSession({ title: 'sheets', mode: 'chat', agentId: 'agent-sheets' });
  const assets = [];
  for (let n = 0; n < 5; n += 1) assets.push(await ingest(store, dir, session.id, 10 + n));
  store.appendMessage(session.id, 'user', assets.map(imagePart));
  store.appendMessage(session.id, 'user', [{ type: 'text', text: 'next' }]);
  const first = await maintainImageRetention({ store, stateDir: dir, session: store.getSession(session.id) });
  assert.ok(first.contactAsset, 'first sweep should mint a contact sheet');
  for (const id of first.contactAsset.derivedFromIds) reopenImageAsset(store, session.id, id);
  const second = await maintainImageRetention({ store, stateDir: dir, session: store.getSession(session.id) });
  assert.ok(second.contactAsset);
  assert.notEqual(second.contactAsset.id, first.contactAsset.id);
  assert.equal(store.getImageAsset(first.contactAsset.id), undefined);
  assert.equal(existsSync(join(dir, first.contactAsset.localRelPath)), false);
  assert.equal(store.getImageAsset(second.contactAsset.id)?.retentionTier, 'warm');
  assert.equal(warmId(store, session.id), second.contactAsset.id);
  assert.equal(existsSync(join(dir, second.contactAsset.localRelPath)), true);
});

test('concurrent fork images stay out of the parent contact sheet [AC:bot-multiimage-flow-fixes#AC-5]', async (t) => {
  assert.equal(await isImageProcessingAvailable(), true);
  const previous = process.env.RAW_AGENT_IMAGE_KEYFRAME_MODEL;
  process.env.RAW_AGENT_IMAGE_KEYFRAME_MODEL = '0';
  t.after(() => {
    if (previous === undefined) delete process.env.RAW_AGENT_IMAGE_KEYFRAME_MODEL;
    else process.env.RAW_AGENT_IMAGE_KEYFRAME_MODEL = previous;
  });
  const { dir, store } = openStore(t, 'img-fork-');
  const session = store.createSession({ title: 'fork', mode: 'chat', agentId: 'agent-fork' });
  const forkImage = await ingest(store, dir, session.id, 21);
  const normals = [];
  for (let n = 0; n < 4; n += 1) normals.push(await ingest(store, dir, session.id, 30 + n));
  const forkMessage = store.appendMessage(session.id, 'user', [imagePart(forkImage)]);
  store.appendMessage(session.id, 'user', normals.map(imagePart));
  store.appendMessage(session.id, 'user', [{ type: 'text', text: 'parent continues' }]);
  store.updateSession(session.id, {
    metadata: {
      concurrentBotForks: [{ sourceMessageId: forkMessage.id, childSessionId: 'child-1', status: 'running' }]
    }
  });
  const swept = await maintainImageRetention({ store, stateDir: dir, session: store.getSession(session.id) });
  assert.ok(swept.contactAsset);
  assert.equal(swept.contactAsset.derivedFromIds.includes(forkImage.id), false);
  assert.equal(store.getImageAsset(forkImage.id)?.retentionTier, 'hot');
});

test('tool-media observations after the human turn stay protected from demotion', async (t) => {
  assert.equal(await isImageProcessingAvailable(), true);
  const previous = process.env.RAW_AGENT_IMAGE_KEYFRAME_MODEL;
  process.env.RAW_AGENT_IMAGE_KEYFRAME_MODEL = '0';
  t.after(() => {
    if (previous === undefined) delete process.env.RAW_AGENT_IMAGE_KEYFRAME_MODEL;
    else process.env.RAW_AGENT_IMAGE_KEYFRAME_MODEL = previous;
  });
  const { dir, store } = openStore(t, 'img-observe-');
  const session = store.createSession({ title: 'observe', mode: 'chat', agentId: 'agent-observe' });
  const human = await ingest(store, dir, session.id, 41);
  const fillers = [];
  for (let n = 0; n < 3; n += 1) fillers.push(await ingest(store, dir, session.id, 50 + n));
  const observed = await ingest(store, dir, session.id, 60);
  store.appendMessage(session.id, 'user', fillers.map(imagePart));
  store.appendMessage(session.id, 'user', [imagePart(human)]);
  store.appendMessage(session.id, 'user', [
    { type: 'text', text: '[Tool observations: media returned by tools, not a new user instruction.]' },
    imagePart(observed)
  ], { key: 'tool-media-observation' });
  const swept = await maintainImageRetention({ store, stateDir: dir, session: store.getSession(session.id) });
  assert.ok(swept.contactAsset);
  assert.equal(store.getImageAsset(human.id)?.retentionTier, 'hot');
  assert.equal(store.getImageAsset(observed.id)?.retentionTier, 'hot');
  assert.equal(swept.contactAsset.derivedFromIds.includes(human.id), false);
  assert.equal(swept.contactAsset.derivedFromIds.includes(observed.id), false);
});

test('vision_analyze blocks revoked and empty-derived contact sheets pre-GC while allowing safe private sheets [AC:bot-multiimage-flow-fixes#AC-5]', async (t) => {
  const { dir, store } = openStore(t, 'img-vision-sheet-revoke-');
  const facade = { store, runImageRetention: async () => {}, wakeAllAutonomousSessions() {}, wakeAgentSessions() {} };
  const bot = createBot(facade, { name: 'VisionSheetRevoke' });
  const principal = { userId: 'owner' };
  const sid = bot.canonicalSessionId;
  store.updateSession(sid, { metadata: { ...store.getSession(sid).metadata, ...principal } });
  setBotDefinitionOwner(store, bot.id, principal);
  const groups = new BotFunctionalGroupService(store);
  const group = groups.create(principal, 'VisionResearch');
  groups.move(principal, bot.id, group.id);

  const privateImg = await ingest(store, dir, sid, 70);
  const inheritedOriginalBuf = png(76);
  const inheritedOriginal = await ingestImageAsset(store, dir, {
    sessionId: sid,
    buffer: inheritedOriginalBuf,
    mimeType: 'image/png',
    sourceType: 'derived',
    derivedFromIds: ['img-parent-cross-session'],
    kind: 'original',
    retentionTier: 'hot'
  });
  const privateMsg = store.appendMessage(sid, 'user', [imagePart(privateImg), imagePart(inheritedOriginal)]);
  assert.equal(privateMsg.seq, 1);

  const safeSheetBuf = png(74);
  const safePrivateSheet = await ingestImageAsset(store, dir, {
    sessionId: sid,
    buffer: safeSheetBuf,
    mimeType: 'image/png',
    sourceType: 'derived',
    derivedFromIds: [privateImg.id],
    kind: 'contact_sheet',
    retentionTier: 'warm'
  });

  const groupImg = await ingest(store, dir, sid, 71);
  const groupMsg = store.appendMessage(sid, 'user', [imagePart(groupImg)]);
  assert.equal(groupMsg.seq, 2);
  store.setDaemonControl(sharedExposureKey(sid), {
    active: { groupId: group.id, fromSeq: groupMsg.seq, startedAt: new Date().toISOString() },
    revoked: []
  });

  const revokedSheetBuf = png(72);
  const revokedSheet = await ingestImageAsset(store, dir, {
    sessionId: sid,
    buffer: revokedSheetBuf,
    mimeType: 'image/png',
    sourceType: 'derived',
    derivedFromIds: [privateImg.id, groupImg.id],
    kind: 'contact_sheet',
    retentionTier: 'warm'
  });
  const emptyDerivedSheet = await ingestImageAsset(store, dir, {
    sessionId: sid,
    buffer: png(73),
    mimeType: 'image/png',
    sourceType: 'derived',
    derivedFromIds: [],
    kind: 'contact_sheet',
    retentionTier: 'warm'
  });
  const danglingDerivedSheet = await ingestImageAsset(store, dir, {
    sessionId: sid,
    buffer: png(75),
    mimeType: 'image/png',
    sourceType: 'derived',
    derivedFromIds: ['img-missing-nonvisible'],
    kind: 'contact_sheet',
    retentionTier: 'warm'
  });

  store.updateSession(sid, {
    metadata: {
      ...store.getSession(sid).metadata,
      imageWarmContactAssetId: revokedSheet.id,
      imageVisualSummary: 'revoked mixed sheet'
    }
  });

  groups.move(principal, bot.id, null);
  assert.equal(store.getImageAsset(revokedSheet.id)?.retentionTier, 'cold');
  assert.equal(warmId(store, sid), undefined);
  assert.equal(existsSync(join(dir, revokedSheet.localRelPath)), true);
  assert.equal(existsSync(join(dir, emptyDerivedSheet.localRelPath)), true);
  assert.equal(existsSync(join(dir, danglingDerivedSheet.localRelPath)), true);
  assert.equal(existsSync(join(dir, safePrivateSheet.localRelPath)), true);
  assert.equal(existsSync(join(dir, inheritedOriginal.localRelPath)), true);

  let vlRequests = 0;
  const vlPayloads = [];
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      vlRequests += 1;
      try {
        vlPayloads.push(JSON.parse(body));
      } catch {
        vlPayloads.push(null);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve()));
  });
  const { port } = server.address();

  const previous = {
    model: process.env.RAW_AGENT_VL_MODEL_NAME,
    base: process.env.RAW_AGENT_VL_BASE_URL,
    key: process.env.RAW_AGENT_VL_API_KEY
  };
  process.env.RAW_AGENT_VL_MODEL_NAME = 'vl-test';
  process.env.RAW_AGENT_VL_BASE_URL = `http://127.0.0.1:${port}`;
  process.env.RAW_AGENT_VL_API_KEY = 'test-key';
  t.after(() => {
    for (const [key, value] of [
      ['RAW_AGENT_VL_MODEL_NAME', previous.model],
      ['RAW_AGENT_VL_BASE_URL', previous.base],
      ['RAW_AGENT_VL_API_KEY', previous.key]
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const services = createToolServices({
    store,
    stateDir: dir,
    resolveSkillLoad: async () => ({}),
    resolveSkillSearch: async () => ({ content: '' }),
    unblockDependentTasks: async () => {},
    spawnSubagent: async () => '',
    spawnTeammate: async () => '',
    startBackgroundJob: async () => {
      throw new Error('unused');
    }
  });

  const revokedAccessBefore = store.getImageAsset(revokedSheet.id).lastAccessAt;
  const emptyAccessBefore = store.getImageAsset(emptyDerivedSheet.id).lastAccessAt;
  const danglingAccessBefore = store.getImageAsset(danglingDerivedSheet.id).lastAccessAt;

  await assert.rejects(
    () => services.visionAnalyze({ sessionId: sid, assetIds: [revokedSheet.id], prompt: 'describe' }),
    (error) => error instanceof NotFoundError
  );
  assert.equal(vlRequests, 0);
  assert.equal(store.getImageAsset(revokedSheet.id)?.lastAccessAt, revokedAccessBefore);

  await assert.rejects(
    () => services.visionAnalyze({ sessionId: sid, assetIds: [emptyDerivedSheet.id], prompt: 'describe' }),
    (error) => error instanceof NotFoundError
  );
  assert.equal(vlRequests, 0);
  assert.equal(store.getImageAsset(emptyDerivedSheet.id)?.lastAccessAt, emptyAccessBefore);

  await assert.rejects(
    () => services.visionAnalyze({ sessionId: sid, assetIds: [danglingDerivedSheet.id], prompt: 'describe' }),
    (error) => error instanceof NotFoundError
  );
  assert.equal(vlRequests, 0);
  assert.equal(store.getImageAsset(danglingDerivedSheet.id)?.lastAccessAt, danglingAccessBefore);

  const answer = await services.visionAnalyze({
    sessionId: sid,
    assetIds: [revokedSheet.id, safePrivateSheet.id],
    prompt: 'describe'
  });
  assert.equal(answer, 'ok');
  assert.equal(vlRequests, 1);
  const userMessage = vlPayloads[0]?.messages?.find((message) => message.role === 'user');
  const sentImages = (Array.isArray(userMessage?.content) ? userMessage.content : [])
    .filter((part) => part?.type === 'image_url')
    .map((part) => part.image_url?.url);
  assert.deepEqual(sentImages, [`data:image/png;base64,${safeSheetBuf.toString('base64')}`]);
  assert.notEqual(sentImages[0], `data:image/png;base64,${revokedSheetBuf.toString('base64')}`);
  assert.equal(store.getImageAsset(revokedSheet.id)?.lastAccessAt, revokedAccessBefore);

  const inheritedAnswer = await services.visionAnalyze({
    sessionId: sid,
    assetIds: [inheritedOriginal.id],
    prompt: 'describe'
  });
  assert.equal(inheritedAnswer, 'ok');
  assert.equal(vlRequests, 2);
  const inheritedUserMsg = vlPayloads[1]?.messages?.find((message) => message.role === 'user');
  const inheritedSentImages = (Array.isArray(inheritedUserMsg?.content) ? inheritedUserMsg.content : [])
    .filter((part) => part?.type === 'image_url')
    .map((part) => part.image_url?.url);
  assert.deepEqual(inheritedSentImages, [`data:image/png;base64,${inheritedOriginalBuf.toString('base64')}`]);
});

test('concurrent revocation during contact-sheet encoding aborts commit and cleans up temp sheet [AC:bot-multiimage-flow-fixes#AC-5]', async (t) => {
  assert.equal(await isImageProcessingAvailable(), true);
  const previousKeyframe = process.env.RAW_AGENT_IMAGE_KEYFRAME_MODEL;
  const previousHotLimit = process.env.RAW_AGENT_IMAGE_HOT_LIMIT;
  process.env.RAW_AGENT_IMAGE_KEYFRAME_MODEL = '0';
  process.env.RAW_AGENT_IMAGE_HOT_LIMIT = '3';
  t.after(() => {
    if (previousKeyframe === undefined) delete process.env.RAW_AGENT_IMAGE_KEYFRAME_MODEL;
    else process.env.RAW_AGENT_IMAGE_KEYFRAME_MODEL = previousKeyframe;
    if (previousHotLimit === undefined) delete process.env.RAW_AGENT_IMAGE_HOT_LIMIT;
    else process.env.RAW_AGENT_IMAGE_HOT_LIMIT = previousHotLimit;
  });

  const { dir, store } = openStore(t, 'img-revoke-race-');
  const facade = { store, runImageRetention: async () => {}, wakeAllAutonomousSessions() {}, wakeAgentSessions() {} };
  const principal = { userId: 'owner' };
  const groups = new BotFunctionalGroupService(store);

  // Subcase 1: revocation in post-ingestImageAsset commit window
  const bot = createBot(facade, { name: 'RaceCommit' });
  const sid = bot.canonicalSessionId;
  store.updateSession(sid, { metadata: { ...store.getSession(sid).metadata, ...principal } });
  setBotDefinitionOwner(store, bot.id, principal);
  const group = groups.create(principal, 'RaceGroupCommit');
  groups.move(principal, bot.id, group.id);

  const groupImages = [];
  for (let n = 0; n < 5; n += 1) groupImages.push(await ingest(store, dir, sid, 80 + n));
  const groupTurn = store.appendMessage(sid, 'user', groupImages.map(imagePart));
  assert.equal(groupTurn.seq, 1);
  store.appendMessage(sid, 'user', [{ type: 'text', text: 'next' }]);
  store.setDaemonControl(sharedExposureKey(sid), {
    active: { groupId: group.id, fromSeq: groupTurn.seq, startedAt: new Date().toISOString() },
    revoked: []
  });

  let staleContact;
  const origCreate = store.createImageAsset.bind(store);
  store.createImageAsset = (asset) => {
    const created = origCreate(asset);
    if (!staleContact && asset.kind === 'contact_sheet' && asset.sessionId === sid) {
      staleContact = created;
      assert.equal(existsSync(join(dir, created.localRelPath)), true);
      groups.move(principal, bot.id, null);
    }
    return created;
  };
  let swept;
  try {
    swept = await maintainImageRetention({ store, stateDir: dir, session: store.getSession(sid) });
  } finally {
    store.createImageAsset = origCreate;
  }

  assert.ok(staleContact, 'must intercept created contact sheet before commit check');
  assert.deepEqual(swept, {});
  assert.equal(store.getImageAsset(staleContact.id), undefined);
  assert.equal(existsSync(join(dir, staleContact.localRelPath)), false);
  assert.equal(warmId(store, sid), undefined);
  assert.equal(store.getSession(sid)?.metadata?.imageVisualSummary, undefined);
  for (const img of groupImages) {
    assert.equal(store.getImageAsset(img.id)?.retentionTier, 'hot');
  }

  // Subcase 2: revocation mid-encodeSheet (before ingestImageAsset)
  const bot2 = createBot(facade, { name: 'RaceEncode' });
  const sid2 = bot2.canonicalSessionId;
  store.updateSession(sid2, { metadata: { ...store.getSession(sid2).metadata, ...principal } });
  setBotDefinitionOwner(store, bot2.id, principal);
  const group2 = groups.create(principal, 'RaceGroupEncode');
  groups.move(principal, bot2.id, group2.id);

  const privateImg2 = await ingestImageAsset(store, dir, {
    sessionId: sid2,
    buffer: png(90),
    mimeType: 'image/png',
    sourceType: 'upload',
    retentionTier: 'cold'
  });
  const privateMsg2 = store.appendMessage(sid2, 'user', [imagePart(privateImg2)]);
  assert.equal(privateMsg2.seq, 1);

  const priorPrivateSheet = await ingestImageAsset(store, dir, {
    sessionId: sid2,
    buffer: png(91),
    mimeType: 'image/png',
    sourceType: 'derived',
    derivedFromIds: [privateImg2.id],
    kind: 'contact_sheet',
    retentionTier: 'warm'
  });
  store.updateSession(sid2, {
    metadata: {
      ...store.getSession(sid2).metadata,
      imageWarmContactAssetId: priorPrivateSheet.id,
      imageVisualSummary: 'prior private sheet'
    }
  });

  const groupImages2 = [];
  for (let n = 0; n < 4; n += 1) groupImages2.push(await ingest(store, dir, sid2, 92 + n));
  const groupTurn2 = store.appendMessage(sid2, 'user', groupImages2.map(imagePart));
  assert.equal(groupTurn2.seq, 2);
  store.appendMessage(sid2, 'user', [{ type: 'text', text: 'next' }]);
  store.setDaemonControl(sharedExposureKey(sid2), {
    active: { groupId: group2.id, fromSeq: groupTurn2.seq, startedAt: new Date().toISOString() },
    revoked: []
  });

  const groupIds2 = new Set(groupImages2.map((asset) => asset.id));
  let revokedDuringEncode = false;
  let contactSheetCreates = 0;
  const origGet = store.getImageAsset.bind(store);
  const origCreate2 = store.createImageAsset.bind(store);
  store.getImageAsset = (id) => {
    if (!revokedDuringEncode && groupIds2.has(id)) {
      revokedDuringEncode = true;
      groups.move(principal, bot2.id, null);
    }
    return origGet(id);
  };
  store.createImageAsset = (asset) => {
    if (asset.kind === 'contact_sheet' && asset.sessionId === sid2) {
      contactSheetCreates += 1;
    }
    return origCreate2(asset);
  };
  let swept2;
  try {
    swept2 = await maintainImageRetention({ store, stateDir: dir, session: store.getSession(sid2) });
  } finally {
    store.getImageAsset = origGet;
    store.createImageAsset = origCreate2;
  }

  assert.equal(revokedDuringEncode, true, 'must trigger revocation mid-encodeSheet');
  assert.equal(contactSheetCreates, 0);
  assert.deepEqual(swept2, {});
  assert.equal(warmId(store, sid2), priorPrivateSheet.id);
  assert.equal(store.getSession(sid2)?.metadata?.imageVisualSummary, 'prior private sheet');
  assert.equal(store.getImageAsset(priorPrivateSheet.id)?.retentionTier, 'warm');
  assert.equal(existsSync(join(dir, priorPrivateSheet.localRelPath)), true);
  for (const asset of store.listImageAssetsForSession(sid2)) {
    if (asset.kind !== 'contact_sheet') continue;
    assert.equal(asset.derivedFromIds.some((id) => groupIds2.has(id)), false);
  }
  for (const img of groupImages2) {
    assert.equal(store.getImageAsset(img.id)?.retentionTier, 'hot');
  }
});
