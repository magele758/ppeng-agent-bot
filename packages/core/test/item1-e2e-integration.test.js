import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { createDaemonApp } from '../../../apps/daemon/dist/app.js';
import { AuthStore, httpStatusFromError, RawAgentRuntime } from '../dist/index.js';
import { OpenAICompatibleAdapter } from '../dist/model/model-adapters.js';
import { waitFor } from './helpers/settle.js';

const owner = { userId: 'u-item1', tenantId: 't-item1' };
const intro = '请记住我叫小明，以后偏好用中文清单回答。';
const memoryValue = '用户姓名是小明';
const memoryQuestion = '我叫什么名字？';
const memoryPrefix = '本轮相关记忆与用户背景';
const compactSummary = '已核对库存和手册，后续继续按原件核对。';
const turnReply = '已核对原件和所需内容。';

function png(color) {
  function chunk(type, bytes) {
    const payload = Buffer.concat([Buffer.from(type), bytes]);
    const length = Buffer.alloc(4);
    const checksum = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    checksum.writeUInt32BE(crc32(payload));
    return Buffer.concat([length, payload, checksum]);
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.from('00000001000000010802000000', 'hex')),
    chunk('IDAT', deflateSync(Buffer.from([0, ...color]))),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

function textPdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 2 /Kids [4 0 R 6 0 R] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  ];
  for (const [index, text] of ['intake-cover', 'handover-page-two'].entries()) {
    const stream = `BT /F1 12 Tf 10 500 Td (${text}) Tj ET`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 600] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + index * 2} 0 R >>`,
      `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`
    );
  }
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = Buffer.byteLength(pdf);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join('')}`
    + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}

async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  return body.length ? JSON.parse(body) : {};
}

async function listen(handler) {
  const server = createServer(async (request, response) => {
    try {
      await handler(request, response);
    } catch (error) {
      response.writeHead(httpStatusFromError(error), { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: error.message }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    })
  };
}

function openAiToolCalls(tools, plan, requestIndex) {
  return plan.map(([name, args], index) => {
    assert.ok(tools.some((tool) => tool.function.name === name), `${name} must be offered to the upstream model`);
    return {
      id: `call_${requestIndex}_${index}`,
      type: 'function',
      function: { name, arguments: JSON.stringify(args) }
    };
  });
}

async function startUpstream() {
  const requests = [];
  let plan = [];
  const server = await listen(async (request, response) => {
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/v1/chat/completions');
    const body = await readJson(request);
    const system = body.messages[0]?.content;
    let message = { content: turnReply };
    if (system?.startsWith('你是用户记忆抽取助手')) {
      const userText = body.messages[1].content;
      const facts = userText.includes(intro) ? [
        { category: 'fact', content: memoryValue, importance: 0.95 },
        { category: 'preference', content: '用户偏好用中文清单回答', importance: 0.9 }
      ] : userText.includes('tenant-alpha-marker') ? [
        { category: 'preference', content: '租户Alpha专属梦境事实', importance: 0.9 }
      ] : userText.includes('tenant-beta-marker') ? [
        { category: 'preference', content: '租户Beta专属梦境事实', importance: 0.9 }
      ] : [];
      message = { content: JSON.stringify({ facts }) };
    } else if (system?.startsWith('Summarize the conversation state for continuation.')) {
      message = { content: compactSummary };
    } else if (body.tools?.length) {
      requests.push(body.messages);
      if (plan.length) {
        message = { content: null, tool_calls: openAiToolCalls(body.tools, plan, requests.length - 1) };
        plan = [];
      }
    }
    const finishReason = message.tool_calls ? 'tool_calls' : 'stop';
    if (body.stream) {
      const delta = message.tool_calls
        ? { tool_calls: message.tool_calls.map((call, index) => ({ ...call, index })) }
        : { content: message.content };
      const chunk = { choices: [{ delta, finish_reason: finishReason }] };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
    } else {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', ...message }, finish_reason: finishReason }] }));
    }
  });
  return { ...server, requests, callTools: (tools) => { plan = tools; } };
}

async function startDaemon(root, stateDir, upstream) {
  const runtime = new RawAgentRuntime({
    repoRoot: root,
    stateDir,
    modelAdapter: new OpenAICompatibleAdapter({
      baseUrl: `${upstream.url}/v1`,
      apiKey: 'item1-fixture',
      model: 'item1-vision',
      useJsonMode: false
    })
  });
  try {
    const app = createDaemonApp({
      runtime,
      authStore: new AuthStore(runtime.store.db),
      env: {},
      repoRoot: root,
      config: { storageCtx: {}, domainsMounted: [] },
      pkgName: 'item1-e2e',
      pkgVersion: '0.0.0',
      readBody: readJson,
      readBodyLimit: 2_000_000
    });
    const server = await listen(async (request, response) => {
      if (await app.handle(request, response)) return;
      response.writeHead(404);
      response.end();
    });
    return {
      runtime,
      url: server.url,
      async close() {
        try {
          await server.close();
        } finally {
          await runtime.destroy();
        }
      }
    };
  } catch (error) {
    await runtime.destroy();
    throw error;
  }
}

async function http(daemon, path, { body, status = 200, method = 'GET', headers = {}, bytes } = {}) {
  const response = await fetch(daemon.url + path, {
    method,
    headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    body: body === undefined ? bytes : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000)
  }).catch((error) => { throw new Error(`${method} ${path} failed`, { cause: error }); });
  const payload = Buffer.from(await response.arrayBuffer());
  assert.equal(response.status, status, `${method} ${path}: ${payload.toString('utf8')}`);
  return response.headers.get('content-type')?.includes('application/json') ? JSON.parse(payload) : payload;
}

const sessionPath = (id) => `/api/sessions/${id}`;

async function createSession(daemon, title) {
  const { session } = await http(daemon, '/api/sessions', { method: 'POST', status: 201, body: { title, metadata: owner } });
  assert.equal(session.metadata.userId, owner.userId);
  assert.equal(session.metadata.tenantId, owner.tenantId);
  return session.id;
}

async function upload(daemon, session, fileName, mimeType, bytes, stream) {
  const options = stream
    ? { bytes, headers: { 'x-file-name': fileName, 'x-file-mime': mimeType } }
    : { body: { fileName, mimeType, dataBase64: bytes.toString('base64') } };
  const { attachment } = await http(daemon, `${sessionPath(session)}/attachments/${stream ? 'stream' : 'ingest-base64'}`, {
    ...options, method: 'POST', status: 201
  });
  assert.equal(attachment.status, 'ready', fileName);
  return attachment;
}

function wireParts(message) {
  return Array.isArray(message.content) ? message.content : [{ type: 'text', text: message.content ?? '' }];
}

function latestUser(messages) {
  return wireParts(messages.findLast((message) => message.role === 'user'));
}

function wireText(parts) {
  return parts.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
}

function wireImages(parts) {
  return parts.filter((part) => part.type === 'image_url').map((part) => part.image_url.url);
}

function pngUrl(bytes) {
  return `data:image/png;base64,${bytes.toString('base64')}`;
}

function assertCard(parts, attachments) {
  const card = parts.find((part) => part.type === 'text' && part.text.includes('[Session attachments · navigation card]'));
  assert.ok(card, 'the upstream must receive the attachment navigation card');
  for (const attachment of attachments) assert.ok(card.text.includes(`id=${attachment.id} "${attachment.fileName}"`), card.text);
  assert.match(card.text, /header: item, count/);
  assert.match(card.text, /2 pages/);
  return card.text;
}

async function send(daemon, upstream, id, message, { tools = [], attachmentIds } = {}) {
  const before = upstream.requests.length;
  upstream.callTools(tools);
  const { latestAssistant, messages, session } = await http(daemon, `${sessionPath(id)}/messages`, {
    method: 'POST', body: { message, attachmentIds }
  });
  assert.equal(latestAssistant, turnReply);
  const calls = upstream.requests.slice(before);
  assert.equal(calls.length, tools.length ? 2 : 1);
  const results = new Map();
  for (const [index, [name]] of tools.entries()) {
    const result = messages.flatMap((entry) => entry.parts).find((part) =>
      part.type === 'tool_result' && part.toolCallId === `call_${before}_${index}`);
    assert.ok(result?.ok, `${name}: ${result?.content ?? 'missing result'}`);
    results.set(index, JSON.parse(result.content));
    const forwarded = calls[1].findLast((entry) => entry.role === 'tool' && entry.tool_call_id === result.toolCallId);
    assert.ok(forwarded, `${name} result must reach the upstream model`);
  }
  await daemon.runtime.listTraceEvents(id, 1);
  return { first: latestUser(calls[0]), followup: calls[1], results, session };
}

async function reopen(daemon, upstream, id, message, csv, pdf, image, imageBytes) {
  const turn = await send(daemon, upstream, id, message, { tools: [
    ['search_chat_attachment', { id: csv.id, query: 'deep-inventory-row' }],
    ['read_chat_attachment', { id: pdf.id, pageStart: 2, pageEnd: 2 }],
    ['read_chat_attachment', { id: image.id }]
  ] });
  assertCard(turn.first, [csv, pdf, image]);
  assert.equal(turn.results.get(0).total, 1);
  assert.match(turn.results.get(0).results, /deep-inventory-row/);
  assert.match(turn.results.get(1).content, /handover-page-two/);
  assert.doesNotMatch(turn.results.get(1).content, /intake-cover/);
  assert.equal(turn.results.get(2).imageAssetId, image.imageAssetId);
  assert.ok(
    wireImages(latestUser(turn.followup)).includes(pngUrl(imageBytes)),
    'reopened original image must reach the immediate follow-up model request as image_url'
  );
  await assertImage(daemon, id, image, imageBytes);
}

async function assertImage(daemon, session, image, expected) {
  assert.deepEqual(await http(daemon, `${sessionPath(session)}/images/${image.imageAssetId}`), expected);
}

test('HTTP uploads, compaction, restart, fork and cross-session memory [AC:file-multiimage-session-memory#AC-1] [AC:file-multiimage-session-memory#AC-2] [AC:file-multiimage-session-memory#AC-3] [AC:file-multiimage-session-memory#AC-5]', { timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'item1-e2e-'));
  const stateDir = join(root, 'state');
  let upstream;
  let daemon;
  t.after(async () => {
    try {
      await daemon?.close();
    } finally {
      try {
        await upstream?.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });
  const settings = {
    RAW_AGENT_COMPACT_TOKEN_THRESHOLD: '5000',
    RAW_AGENT_IMAGE_HOT_LIMIT: '3',
    RAW_AGENT_IMAGE_KEYFRAME_MODEL: '0',
    RAW_AGENT_WORKING_LOG: '1'
  };
  for (const [key, value] of Object.entries(settings)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  upstream = await startUpstream();
  daemon = await startDaemon(root, stateDir, upstream);
  await http(daemon, '/api/memory/settings', { method: 'PATCH', body: {
    compilerEnabled: true, curatorMode: 'off', dreamerEnabled: false, dialogueExtract: true, embeddingRecallMode: 'off'
  } });

  const firstId = await createSession(daemon, 'Inventory intake');
  const csvBytes = Buffer.from('item,count\nopening-row,1\n' + 'ordinary-row,2\n'.repeat(80) + 'deep-inventory-row,42\n');
  const csv = await upload(daemon, firstId, 'inventory.csv', 'text/csv', csvBytes, true);
  const pdf = await upload(daemon, firstId, 'handover.pdf', 'application/pdf', textPdf(), false);
  const pixels = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0]].map(png);
  const images = [];
  for (const [index, bytes] of pixels.entries()) {
    images.push(await upload(daemon, firstId, `photo-${index + 1}.png`, 'image/png', bytes, index % 2 === 0));
  }
  const originals = [csv, pdf, ...images];
  const first = await send(daemon, upstream, firstId, intro, { attachmentIds: originals.map((row) => row.id) });
  assert.deepEqual(wireImages(first.first), pixels.map(pngUrl));
  assertCard(first.first, originals);
  const firstText = wireText(first.first);
  assert.match(firstText, /opening-row/);
  assert.match(firstText, /intake-cover/);
  assert.doesNotMatch(firstText, /deep-inventory-row/);

  const memoryPath = `/api/memory?scope=user.memory&userId=${owner.userId}`;
  const learned = await waitFor(async () => {
    const { entries } = await http(daemon, memoryPath);
    return entries.find((entry) => entry.value === memoryValue);
  });
  assert.equal(learned?.source, 'dialogue_extract');

  await reopen(daemon, upstream, firstId, '请查找库存深处的那一行，读手册第二页，并重新打开第一张照片。', csv, pdf, images[0], pixels[0]);

  // Add closed turns so autoCompact can archive the intake without cutting a tool wave.
  let compacted;
  for (let index = 1; index <= 16 && !compacted; index += 1) {
    const result = await send(daemon, upstream, firstId,
      `库存核对记录 ${index}。 ${'商品批次与交接顺序已经核对，继续处理后续清单。'.repeat(32)}`);
    compacted = result.session.summary;
  }
  assert.ok(compacted?.includes(compactSummary), 'autoCompact must save the model-generated continuation summary');
  const { events: compactEvents } = await http(daemon, `/api/traces?sessionId=${firstId}`);
  assert.ok(compactEvents.some((event) => event.kind === 'compact' && event.payload.didCompact
    && event.payload.reason !== 'request_budget'));
  const beforeRestart = await http(daemon, sessionPath(firstId));
  assert.ok(beforeRestart.messages.some((message) => message.key === 'compact-summary'));
  assert.ok(!daemon.runtime.store.foldMessages(firstId).some((message) => message.parts.some((part) => part.text === intro)),
    'the original attachment turn must have left the folded history');
  await daemon.close();
  daemon = undefined;

  daemon = await startDaemon(root, stateDir, upstream);
  const restored = await http(daemon, sessionPath(firstId));
  assert.equal(restored.session.summary, compacted);
  await reopen(daemon, upstream, firstId, '重启后重新检索库存、翻手册第二页并打开第一张照片。', csv, pdf, images[0], pixels[0]);

  const draft = await upload(daemon, firstId, csv.fileName, 'text/csv', csvBytes, false);
  assert.equal(draft.sha256, csv.sha256);
  assert.deepEqual(draft.structure.csv, csv.structure.csv);
  assert.equal(draft.headPreview, csv.headPreview);
  const { session: fork } = await http(daemon, `${sessionPath(firstId)}/fork`, {
    method: 'POST', status: 201, body: { title: 'Inventory fork' }
  });
  assert.equal(fork.metadata.userId, owner.userId);
  assert.equal(fork.metadata.tenantId, owner.tenantId);
  const { attachments: clones } = await http(daemon, `${sessionPath(fork.id)}/attachments`);
  assert.deepEqual(clones.map((row) => row.fileName).sort(), originals.map((row) => row.fileName).sort());
  const cloneByName = new Map(clones.map((row) => [row.fileName, row]));
  for (const original of originals) {
    const clone = cloneByName.get(original.fileName);
    assert.notEqual(clone.id, original.id);
    assert.equal(clone.sessionId, fork.id);
    assert.equal(clone.sha256, original.sha256);
    if (original.imageAssetId) assert.notEqual(clone.imageAssetId, original.imageAssetId);
  }
  const parentDirs = ['attachments', 'images', 'working-logs'].map((name) => join(stateDir, name, firstId));
  for (const dir of parentDirs) assert.ok(existsSync(dir), dir);
  await http(daemon, sessionPath(firstId), { method: 'DELETE' });
  await http(daemon, sessionPath(firstId), { status: 404 });
  for (const dir of parentDirs) assert.ok(!existsSync(dir), dir);
  await http(daemon, `${sessionPath(fork.id)}/images/${images[0].imageAssetId}`, { status: 404 });
  const forkImage = cloneByName.get(images[0].fileName);
  await reopen(daemon, upstream, fork.id, '请在分支里继续核对库存、手册和第一张照片。',
    cloneByName.get(csv.fileName), cloneByName.get(pdf.fileName), forkImage, pixels[0]);
  for (const [index, image] of images.entries()) await assertImage(daemon, fork.id, cloneByName.get(image.fileName), pixels[index]);

  const secondId = await createSession(daemon, 'Memory follow-up');
  const recall = await send(daemon, upstream, secondId, memoryQuestion, { tools: [
    ['memory_get', { scope: 'user', namespace: 'semantic' }],
    ['memory_search', { scope: 'user', query: '小明' }]
  ] });
  const appendix = wireText(recall.first);
  assert.match(appendix, new RegExp(`${memoryPrefix}[\\s\\S]*${memoryValue}`));
  assert.match(JSON.stringify(recall.results.get(0)), new RegExp(memoryValue));
  assert.match(JSON.stringify(recall.results.get(1).matches), /小明/);

  assert.deepEqual(await http(daemon, `/api/memory/${learned.id}`, { method: 'DELETE' }), { ok: true });
  const { suppressions } = await http(daemon, '/api/memory/suppressions');
  const suppression = suppressions.find((entry) => entry.memory.id === learned.id);
  assert.equal(suppression?.blockedCount, 0);
  await send(daemon, upstream, secondId, intro);
  const blocked = await waitFor(async () => {
    const { suppressions } = await http(daemon, '/api/memory/suppressions');
    return suppressions.find((entry) => entry.id === suppression.id && entry.blockedCount > 0);
  });
  assert.ok(blocked, 'a later extraction tried to save the deleted fact and was blocked');
  const { entries } = await http(daemon, memoryPath);
  assert.ok(!entries.some((entry) => entry.value === memoryValue));
  const freshId = await createSession(daemon, 'Recall after deletion');
  const afterDeletion = await send(daemon, upstream, freshId, memoryQuestion, { tools: [
    ['memory_search', { scope: 'user', query: '小明' }]
  ] });
  assert.doesNotMatch(wireText(afterDeletion.first), /小明/);
  assert.deepEqual(afterDeletion.results.get(0).matches, []);
});

test('HTTP image-only steer enters subagent with pixels, subagent follow-up image works, and dream-now isolates tenants [AC:file-multiimage-session-memory#AC-2] [AC:file-multiimage-session-memory#AC-4] [AC:file-multiimage-session-memory#AC-5]', { timeout: 30_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'item1-e2e-audit-'));
  const stateDir = join(root, 'state');
  let upstream;
  let daemon;
  t.after(async () => {
    try {
      await daemon?.close();
    } finally {
      try {
        await upstream?.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });
  upstream = await startUpstream();
  daemon = await startDaemon(root, stateDir, upstream);
  await http(daemon, '/api/memory/settings', { method: 'PATCH', body: { dreamerEnabled: true } });

  const parentId = await createSession(daemon, 'Steer parent');
  const firstBytes = png([12, 34, 56]);
  const followBytes = png([98, 76, 54]);
  const { asset: firstImg } = await http(daemon, `${sessionPath(parentId)}/images/ingest-base64`, {
    method: 'POST', status: 201, body: { dataBase64: firstBytes.toString('base64'), mimeType: 'image/png' }
  });

  const beforeSteerCalls = upstream.requests.length;
  const steerResp = await http(daemon, `${sessionPath(parentId)}/steer`, {
    method: 'POST',
    body: { imageAssetIds: [firstImg.id], steerMode: 'subagent' }
  });
  assert.equal(steerResp.ok, true);
  assert.notEqual(steerResp.status, 'rejected');

  const child = await waitFor(() =>
    daemon.runtime.listSessions().find((s) => s.parentSessionId === parentId && s.mode === 'subagent')
  );
  await waitFor(() => upstream.requests.length > beforeSteerCalls);
  const openingWire = latestUser(upstream.requests[beforeSteerCalls]);
  assert.ok(wireImages(openingWire).includes(pngUrl(firstBytes)), 'image-only steer subagent must receive image_url, not just placeholder');

  // Follow up with a new image directly on the subagent over HTTP.
  const { asset: followImg } = await http(daemon, `${sessionPath(child.id)}/images/ingest-base64`, {
    method: 'POST', status: 201, body: { dataBase64: followBytes.toString('base64'), mimeType: 'image/png' }
  });
  const beforeFollowCalls = upstream.requests.length;
  await http(daemon, `${sessionPath(child.id)}/messages`, {
    method: 'POST',
    body: { message: '请对比这张跟进图', imageAssetIds: [followImg.id] }
  });
  const followWire = latestUser(upstream.requests[beforeFollowCalls]);
  assert.ok(wireImages(followWire).includes(pngUrl(followBytes)), 'subagent HTTP follow-up image must reach upstream');

  // Cross-tenant POST /api/memory/dream-now isolates quotas and returned latest dream run.
  const dreamA = await http(daemon, '/api/memory/dream-now', {
    method: 'POST',
    body: {
      userId: 'http-shared-u',
      tenantId: 'tenant-alpha',
      messagesText: 'user: 我叫小甲\nuser: 偏好使用精简要点回复\nuser: 喜欢上午讨论方案'
    }
  });
  const dreamB = await http(daemon, '/api/memory/dream-now', {
    method: 'POST',
    body: {
      userId: 'http-shared-u',
      tenantId: 'tenant-beta',
      messagesText: 'user: 我叫小乙\nuser: 偏好使用表格对比回复\nuser: 喜欢下午复盘进展'
    }
  });
  assert.equal(dreamA.result, 'processed');
  assert.equal(dreamB.result, 'processed');
  assert.equal(dreamA.run?.tenantId, 'tenant-alpha');
  assert.equal(dreamB.run?.tenantId, 'tenant-beta');
  assert.match(dreamA.run?.journal ?? '', /小甲/);
  assert.doesNotMatch(dreamA.run?.journal ?? '', /小乙/);
  assert.match(dreamB.run?.journal ?? '', /小乙/);
  assert.doesNotMatch(dreamB.run?.journal ?? '', /小甲/);
});
