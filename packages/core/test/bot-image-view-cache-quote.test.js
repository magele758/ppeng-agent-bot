import test from 'node:test';
import assert from 'node:assert/strict';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { OpenAICompatibleAdapter } from '../dist/model/model-adapters.js';
import { RawAgentRuntime } from '../dist/runtime.js';
import { createAssembledLoop, prepareTurnInput as assembledPrepareTurnInput } from '@ppeng/agent-loop';
import { prepareTurnInput } from '../dist/turn/prepare-turn-input.js';
import { l5ToAssembledIo } from '../dist/runtime/l5-bindings.js';
import { selectEpisodicMessages } from '../dist/model/episodic-selection.js';
import { estimateMessageTokens } from '../dist/model/token-estimate.js';
import { lastUserQueryFromMessages } from '../dist/session/context-compiler.js';
import { selectCompactableClosedRange } from '../dist/session/auto-compact.js';
import { withAttachmentContent } from '../dist/ingestion/message-attachments.js';
import { embedReplyQuotes } from '../dist/reply-quote.js';
import { buildImageViewCacheTag } from '../dist/runtime/l5-bindings.js';

function session(id = 'cache-session') {
  return {
    id, title: 'image history', mode: 'chat', status: 'idle', agentId: 'bot',
    background: false, todo: [], metadata: {}, createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  };
}

function message(id, role, parts, options = {}) {
  return {
    id, sessionId: options.sessionId ?? 'cache-session', role, parts,
    createdAt: options.createdAt ?? '2026-01-01T00:00:00.000Z',
    ...(options.seq === undefined ? {} : { seq: options.seq }),
    ...(options.key ? { key: options.key } : {}),
    ...(options.replyTo ? { replyTo: options.replyTo } : {})
  };
}

const text = value => ({ type: 'text', text: value });
const image = assetId => ({ type: 'image', assetId, mimeType: 'image/png' });
const observation = id => message(id, 'user', [text('[Tool observations: media returned by tools, not a new user instruction.]'), image(`tool-${id}`)], { key: 'tool-media-observation' });

test('image retention and contact-sheet changes invalidate the prepare view cache [AC:bot-multiimage-flow-fixes#AC-6]', async () => {
  const folded = [message('user-1', 'user', [text('look'), image('img-a')])];
  const sess = session();
  let tier = 'hot';
  let sheet = 'sheet-a';
  let prepares = 0;
  const assets = new Map([['img-a', { retentionTier: 'hot' }]]);
  const exposure = { value: null };
  const imageStore = {
    getImageAsset: id => assets.get(id),
    getAttachment: () => undefined,
    getDaemonControl: () => exposure.value
  };
  const deps = {
    store: {
      getSession: () => sess,
      foldMessages: () => folded,
      getDaemonControl: () => null,
      appendMessage: () => { throw new Error('unexpected append'); },
      hideByKey: () => 0
    },
    autoCompact: async () => {}, claimNextStep: () => [],
    applyFoldBudget: (_session, messages) => messages,
    viewCacheTag: (currentSession, budgeted) => buildImageViewCacheTag(imageStore, currentSession, budgeted),
    prepareView: async (_session, messages) => { prepares++; return messages; },
    buildAppendix: async () => ''
  };
  for (const next of ['hot', 'cold', 'hot']) {
    tier = next;
    assets.set('img-a', { retentionTier: tier });
    sess.metadata.imageWarmContactAssetId = sheet;
    await prepareTurnInput(sess.id, deps);
  }
  exposure.value = { revoked: true };
  await prepareTurnInput(sess.id, deps);
  sheet = 'sheet-b';
  sess.metadata.imageWarmContactAssetId = sheet;
  await prepareTurnInput(sess.id, deps);
  assert.equal(prepares, 5, 'tier transitions, shared exposure, and contact sheet changes rebuild the view');
});

test('reply target changes invalidate the prepare view cache [AC:bot-multiimage-flow-fixes#AC-6]', async () => {
  const quotedA = message('reply-a', 'assistant', [text('first')]);
  const quotedB = message('reply-b', 'assistant', [text('second')]);
  const user = message('reply-user', 'user', [text('question')], { replyTo: { messageId: quotedA.id, excerpt: 'first' } });
  const sess = session('reply-cache-session');
  let prepares = 0;
  const deps = {
    store: {
      getSession: () => sess,
      foldMessages: () => [user],
      readHistoryById: (_sid, id) => id === quotedA.id ? quotedA : quotedB,
      appendMessage: () => { throw new Error('unexpected append'); },
      hideByKey: () => 0
    },
    autoCompact: async () => {}, claimNextStep: () => [],
    prepareView: async (_session, messages) => { prepares++; return messages; },
    buildAppendix: async () => ''
  };
  await prepareTurnInput(sess.id, deps);
  user.replyTo = { messageId: quotedB.id, excerpt: 'second' };
  await prepareTurnInput(sess.id, deps);
  assert.equal(prepares, 2);
});

test('cold images are cheap to episodic selection and intermediate episode requests survive [AC:bot-multiimage-flow-fixes#AC-6]', () => {
  const start = Date.parse('2026-01-01T00:00:00.000Z');
  const messages = [];
  for (let episode = 0; episode < 4; episode++) {
    const at = new Date(start + episode * 10 * 60_000).toISOString();
    messages.push(message(`user-${episode}`, 'user', [text(`episode-${episode}`), image(`img-${episode}`)], { createdAt: at }));
    messages.push(message(`assistant-${episode}`, 'assistant', [text(`answer-${episode}`)], { createdAt: new Date(Date.parse(at) + 1000).toISOString() }));
  }
  const isColdImage = () => true;
  const coldTokens = estimateMessageTokens([messages[0]], { isColdImage });
  const hotTokens = estimateMessageTokens([messages[0]]);
  assert.ok(coldTokens < 20 && hotTokens >= 1200, 'cold image estimate is a short archived-image placeholder instead of 1200 tokens');
  const selected = selectEpisodicMessages(messages, 80, { minRecentMessages: 1, isColdImage });
  assert.ok(selected.some(item => item.id === 'user-1'), 'intermediate episode first user request remains represented');
  const allCold = selectEpisodicMessages(messages, 1000, { isColdImage });
  assert.equal(allCold.length, messages.length, 'cold images do not prematurely prune history');
});

test('tool-media observations do not replace the human query, compaction anchor, or attachment expansion anchor [AC:bot-multiimage-flow-fixes#AC-6]', () => {
  const human = message('human', 'user', [text('real question')], { seq: 3 });
  const lastHuman = message('latest-human', 'user', [text('latest question'), { type: 'text', text: 'ref', attachmentRefs: [{ id: 'att-1' }] }], { seq: 8 });
  const observed = { ...observation('obs-2'), seq: 9 };
  assert.equal(lastUserQueryFromMessages([human, observed]), 'real question');
  const compact = selectCompactableClosedRange([
    message('system', 'system', [text('instructions')], { seq: 1 }),
    message('old', 'user', [text('old')], { seq: 2 }),
    human,
    message('answer', 'assistant', [text('answer')], { seq: 4 }),
    lastHuman,
    observed
  ], 1);
  assert.ok(compact, 'older prefix is compactable');
  assert.ok(!compact.older.some(item => item.id === 'latest-human'), 'human user turn stays protected');
  assert.equal(selectCompactableClosedRange([message('system-only', 'system', [text('instructions')], { seq: 1 }), observed], 1), null);

  const row = { id: 'att-1', sessionId: 'cache-session', fileName: 'own.png', imageAssetId: 'human-image', mimeType: 'image/png', status: 'ready' };
  const lookup = {
    getAttachment: id => id === row.id ? row : undefined,
    listSentAttachments: () => [row],
    getImageAsset: id => id === 'human-image' ? { id, retentionTier: 'hot', kind: 'original' } : undefined
  };
  const expanded = withAttachmentContent([lastHuman, observed], 'cache-session', lookup, 10000);
  assert.ok(expanded.find(item => item.id === 'latest-human').parts.some(part => part.type === 'image' && part.assetId === 'human-image'));
  const observationOnly = withAttachmentContent([observed], 'cache-session', lookup, 10000);
  assert.equal(observationOnly[0].parts.some(part => part.type === 'image' && part.assetId === 'human-image'), false);
});

test('assistant text and pure-image quotes carry image parts into the model view [AC:bot-multiimage-flow-fixes#AC-7]', async () => {
  const quotedText = message('quoted-text', 'assistant', [text('bot answer'), image('quoted-a')]);
  const user = message('user-text', 'user', [text('explain this'), image('quoted-a')], { replyTo: { messageId: quotedText.id, excerpt: 'answer' } });
  const quotedImage = message('quoted-image', 'assistant', [image('quoted-b')]);
  const userImage = message('user-image', 'user', [text('what is this?')], { replyTo: { messageId: quotedImage.id, excerpt: '' } });
  const view = embedReplyQuotes([quotedText, user, userImage], id => id === quotedImage.id ? quotedImage : undefined);
  const withText = view.find(item => item.id === user.id);
  assert.ok(withText.parts.some(part => part.type === 'text' && part.text.includes('[reply-quote]')));
  assert.ok(withText.parts.some(part => part.type === 'text' && part.text.includes('Quoted reply images: quoted-a')));
  assert.equal(withText.parts.filter(part => part.type === 'image' && part.assetId === 'quoted-a').length, 1, 'existing same image is deduplicated');
  const pure = view.find(item => item.id === userImage.id);
  assert.ok(pure.parts.some(part => part.type === 'text' && part.text.includes('[reply-quote]')));
  assert.ok(pure.parts.some(part => part.type === 'text' && part.text.includes('Quoted reply images: quoted-b')));
  assert.ok(pure.parts.some(part => part.type === 'image' && part.assetId === 'quoted-b'), 'pure-image quote is not skipped');
  const foldedUser = { ...userImage, id: 'folded-user' };
  const outsideWindow = embedReplyQuotes([foldedUser], id => id === quotedImage.id ? quotedImage : undefined)[0];
  assert.ok(outsideWindow.parts.some(part => part.type === 'image' && part.assetId === 'quoted-b'));
});

test('a Bot quotes a compacted cold image as model input while ordinary history stays archived [AC:bot-multiimage-flow-fixes#AC-7]', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    if (body.stream) {
      return new Response(
        'data: {"choices":[{"delta":{"content":"Received"},"finish_reason":null}]}\n\n' +
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
        'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } }
      );
    }
    return Response.json({ choices: [{ message: { role: 'assistant', content: 'Received' }, finish_reason: 'stop' }] });
  });
  const dir = createTempDir(t, 'cold-reply-quote-');
  const runtime = new RawAgentRuntime({
    repoRoot: dir,
    stateDir: dir,
    modelAdapter: new OpenAICompatibleAdapter({
      apiKey: 'test', baseUrl: 'http://127.0.0.1:1/v1', model: 'image-quote-test', useJsonMode: false
    })
  });
  t.after(() => runtime.destroy());
  const bot = runtime.createBot({ name: 'Cold quote' });
  const sid = runtime.openBot(bot.id).sessionId;
  const dataBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aLl0AAAAASUVORK5CYII=';
  const asset = await runtime.ingestImageBase64(sid, { dataBase64, mimeType: 'image/png' });
  const quoted = runtime.store.appendMessage(sid, 'assistant', [image(asset.id)]);
  runtime.store.appendReplacement(sid, {
    startSeq: quoted.seq, endSeq: quoted.seq, role: 'assistant',
    parts: [text('Earlier answer summarized.')], key: 'compact-summary'
  });
  runtime.store.appendMessage(sid, 'user', [text('An image in history'), image(asset.id)]);
  runtime.store.updateImageAsset(asset.id, { retentionTier: 'cold' });
  assert.ok(runtime.store.foldMessages(sid).every((item) => item.id !== quoted.id));

  runtime.sendUserMessage(sid, 'What is shown in your reply?', {
    replyTo: { messageId: quoted.id, excerpt: '(image)' }
  });
  await runtime.runSession(sid);

  const request = requests.find((body) => JSON.stringify(body).includes('[reply-quote]'));
  assert.ok(request, 'the model request must include the quote context');
  const ordinary = request.messages.find((item) => JSON.stringify(item.content).includes('An image in history'));
  assert.ok(ordinary);
  assert.ok(JSON.stringify(ordinary.content).includes(`[archived image ${asset.id}]`));
  assert.ok(!JSON.stringify(ordinary.content).includes('image_url'));
  const quote = request.messages.find((item) => JSON.stringify(item.content).includes('[reply-quote]'));
  const blocks = Array.isArray(quote?.content) ? quote.content : [];
  const urls = blocks.filter((part) => part.type === 'image_url').map((part) => part.image_url.url);
  assert.deepEqual(urls, [`data:image/png;base64,${dataBase64}`], 'the explicit quote carries the original image bytes');
  assert.equal(runtime.store.getImageAsset(asset.id).retentionTier, 'cold');
});

test('default agent-loop kernel forwards viewCacheTag and persists tool-media-observation key [AC:bot-multiimage-flow-fixes#AC-6]', async (t) => {
  const seen = [];
  let turn = 0;
  const dir = createTempDir(t, 'assembled-view-cache-');
  const runtime = new RawAgentRuntime({
    repoRoot: dir,
    stateDir: dir,
    modelAdapter: {
      name: 'stub',
      async runTurn(input) {
        seen.push(input.messages);
        turn += 1;
        if (turn === 1) {
          return {
            stopReason: 'tool_use',
            assistantParts: [{ type: 'tool_call', toolCallId: 'tc-obs-1', name: 'read_chat_attachment', input: { id: attId } }]
          };
        }
        return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'done' }] };
      }
    }
  });
  t.after(() => runtime.destroy());
  const bot = runtime.createBot({ name: 'Assembled Cache Bot' });
  const sid = runtime.openBot(bot.id).sessionId;
  const dataBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aLl0AAAAASUVORK5CYII=';
  const uploaded = await runtime.ingestAttachmentBase64(sid, { fileName: 'shot.png', mimeType: 'image/png', dataBase64 });
  const attId = uploaded.attachment.id;
  const imgId = uploaded.imageAsset.id;
  runtime.sendUserMessage(sid, 'inspect the screenshot', { attachmentIds: [attId] });
  await runtime.flushImageRetention(sid);

  await runtime.runSession(sid);
  const obsRow = runtime.store.listMessages(sid).find(
    (m) => m.role === 'user' && m.parts.some((p) => p.type === 'text' && p.text.startsWith('[Tool observations:'))
  );
  assert.ok(obsRow, 'tool image observation row persisted');
  assert.equal(obsRow.key, 'tool-media-observation');

  // Now demote the image to cold without modifying folded messages, then run again to prove
  // the default agent-loop kernel invalidates prepare cache via viewCacheTag.
  runtime.store.updateImageAsset(imgId, { retentionTier: 'cold' });
  const countBefore = seen.length;
  await runtime.runSession(sid);
  assert.ok(seen.length > countBefore, 'second run executes model turn');
  const lastMsgs = seen.at(-1);
  assert.ok(
    lastMsgs.some((m) => m.parts.some((p) => p.type === 'text' && p.text.includes(`[archived image ${imgId}]`))),
    'agent-loop kernel invalidated prepare view cache when image tier changed to cold'
  );
});

test('prepare reloads the stored session after compaction [AC:bot-multiimage-flow-fixes#AC-5]', async () => {
  const folded = [message('user-live', 'user', [text('look'), image('img-live')], { sessionId: 'live-reload' })];
  const stale = session('live-reload');
  stale.metadata = { imageWarmContactAssetId: 'sheet-old' };
  const live = {
    ...stale,
    summary: 'compacted away',
    updatedAt: '2026-02-02T00:00:00.000Z',
    metadata: {}
  };
  let stored = stale;
  const seen = [];
  const packed = await prepareTurnInput(stale.id, {
    store: {
      getSession: () => stored,
      foldMessages: () => folded,
      appendMessage: () => { throw new Error('unexpected append'); },
      hideByKey: () => 0
    },
    autoCompact: async () => { stored = live; },
    claimNextStep: () => [],
    applyFoldBudget: (current, messages) => { seen.push(current); return messages; },
    viewCacheTag: (current) => { seen.push(current); return String(current.metadata?.imageWarmContactAssetId ?? ''); },
    prepareView: async (current, messages) => { seen.push(current); return messages; },
    appendixCacheTag: (current) => { seen.push(current); return 'skills'; },
    buildAppendix: async (current) => { seen.push(current); return ''; }
  });
  assert.equal(seen.length, 5);
  for (const current of seen) assert.equal(current, live);
  assert.equal(packed.session, live);
});

test('pinned latest user is not double-counted against the episodic budget [AC:bot-multiimage-flow-fixes#AC-6]', () => {
  const body = 'x'.repeat(216);
  const filler = 'y'.repeat(400);
  const start = Date.parse('2026-06-01T00:00:00.000Z');
  const at = (minutes) => new Date(start + minutes * 60_000).toISOString();
  const firstUser = message('first-user', 'user', [text(body)], { createdAt: at(0), sessionId: 'budget' });
  const middle = message('middle-user', 'user', [text(filler)], { createdAt: at(10), sessionId: 'budget' });
  const latestUser = message('latest-user', 'user', [text(body)], { createdAt: at(20), sessionId: 'budget' });
  assert.equal(estimateMessageTokens([firstUser, latestUser]), 116);
  assert.ok(estimateMessageTokens([firstUser, middle, latestUser]) > 120);
  const selected = selectEpisodicMessages([firstUser, middle, latestUser], 120, {
    minRecentMessages: 1,
    includeInitialContext: true
  });
  assert.ok(selected.some((item) => item.id === 'first-user'), 'firstUser stays inside the 120 token budget');
  assert.ok(selected.some((item) => item.id === 'latest-user'));
  assert.equal(selected.some((item) => item.id === 'middle-user'), false);
});

test('default agent-loop viewCacheTag invalidates identical folds and memory uses the human question [AC:bot-multiimage-flow-fixes#AC-6]', async (t) => {
  const dir = createTempDir(t, 'assembled-identical-fold-');
  const runtime = new RawAgentRuntime({
    repoRoot: dir,
    stateDir: dir,
    modelAdapter: {
      name: 'stub',
      async runTurn() {
        return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'unused' }] };
      }
    }
  });
  t.after(() => runtime.destroy());
  const bot = runtime.createBot({ name: 'Identical Fold Bot' });
  const sid = runtime.openBot(bot.id).sessionId;
  const human = 'what changed in the screenshot';
  const dataBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aLl0AAAAASUVORK5CYII=';
  const shot = await runtime.ingestImageBase64(sid, { dataBase64, mimeType: 'image/png' });
  const sheet = await runtime.ingestImageBase64(sid, { dataBase64, mimeType: 'image/png' });
  runtime.store.appendMessage(sid, 'user', [text(human)]);
  runtime.store.appendMessage(sid, 'user', [
    text('[Tool observations: media returned by tools, not a new user instruction.]'),
    image(shot.id)
  ], { key: 'tool-media-observation' });
  const foldBefore = JSON.stringify(runtime.store.foldMessages(sid));

  const io = l5ToAssembledIo(runtime.l5(), sid);
  const loop = await createAssembledLoop({ preset: 'max', io });
  t.after(() => loop.close?.());
  const host = loop.host;
  assert.equal(typeof host.viewCacheTag, 'function');
  assert.equal(typeof host.prepareMessagesForModel, 'function');
  const session = runtime.store.getSession(sid);
  const agent = runtime.store.getAgent(session.agentId);
  let prepares = 0;
  const queries = [];
  const prepareView = async (current, messages) => {
    prepares += 1;
    return host.prepareMessagesForModel(current, messages);
  };
  const deps = {
    store: host.store,
    autoCompact: async () => {},
    claimNextStep: () => [],
    prepareView,
    viewCacheTag: (current, messages) => host.viewCacheTag(current, messages),
    applyFoldBudget: (current, folded) => host.applyFoldBudget ? host.applyFoldBudget(current, folded) : folded,
    buildAppendix: async (current, pack) => {
      queries.push(pack?.query ?? '');
      return host.promptBuilder.buildMemoryAppendix({
        sessionId: sid,
        agent,
        session: current,
        repoRoot: dir,
        workspaceRoot: dir
      }, { query: pack?.query, stateDir: dir });
    }
  };

  const hot = await assembledPrepareTurnInput(sid, deps);
  const cached = await assembledPrepareTurnInput(sid, deps);
  assert.equal(prepares, 1, 'identical folded messages reuse the prepare view');
  assert.equal(JSON.stringify(hot.viewMessages), JSON.stringify(cached.viewMessages));
  assert.ok(hot.viewMessages.some((item) => item.parts.some((part) => part.type === 'image' && part.assetId === shot.id)));

  runtime.store.updateImageAsset(shot.id, { retentionTier: 'cold' });
  const cold = await assembledPrepareTurnInput(sid, deps);
  assert.equal(JSON.stringify(runtime.store.foldMessages(sid)), foldBefore);
  assert.equal(prepares, 2, 'retentionTier alone invalidates viewCacheTag');
  assert.ok(cold.viewMessages.some((item) => item.parts.some((part) =>
    part.type === 'text' && part.text.includes(`[archived image ${shot.id}]`)
  )));

  runtime.mergeSessionMetadata(sid, { imageWarmContactAssetId: sheet.id });
  const withSheet = await assembledPrepareTurnInput(sid, deps);
  assert.equal(JSON.stringify(runtime.store.foldMessages(sid)), foldBefore);
  assert.equal(prepares, 3, 'imageWarmContactAssetId alone invalidates viewCacheTag');
  assert.ok(withSheet.viewMessages.some((item) => item.parts.some((part) => part.type === 'image' && part.assetId === sheet.id)));
  assert.ok(queries.length >= 1);
  assert.ok(queries.every((query) => query === human));
  assert.equal(queries.some((query) => query.startsWith('[Tool observations:')), false);
});
