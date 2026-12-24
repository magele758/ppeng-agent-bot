import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { join } from 'node:path';
import {
  IM_TOOL_NAMES,
  RawAgentRuntime,
  type RequestAuth
} from '@ppeng/agent-core';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { buildRoutePolicy } from '../dist/access/policy.js';
import { eakbRoutes } from '../dist/routes/eakb.js';
import { imRoutes } from '../dist/routes/im.js';
import { sessionsRoutes } from '../dist/routes/sessions.js';
import { Router } from '../dist/routing.js';

type CallOpts = { user?: string; admin?: boolean };

interface ParsedSseFrame {
  id?: string;
  event: string;
  data: Record<string, unknown>;
}

function mockModelAdapter(replyText: string) {
  return {
    name: 'p0-flywheel-test-model',
    async runTurn() {
      return {
        stopReason: 'end' as const,
        assistantParts: [{ type: 'text' as const, text: replyText }]
      };
    },
    async summarizeMessages() {
      return '';
    }
  };
}

function authFor(request: IncomingMessage): RequestAuth {
  const userId = typeof request.headers['x-test-user'] === 'string' && request.headers['x-test-user']
    ? request.headers['x-test-user']
    : 'user-a';
  return {
    isolate: true,
    labProxy: true,
    admin: request.headers['x-test-admin'] === '1',
    user: { id: userId, tenantId: 'tenant-p0' }
  };
}

function buildServer(rt: RawAgentRuntime, env: NodeJS.ProcessEnv): Server {
  const router = new Router({
    policy: buildRoutePolicy({ runtime: rt, owners: rt.store.resourceOwners() }),
    readBody: async (request) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString('utf8');
      return text ? JSON.parse(text) : {};
    }
  })
    .addAll(imRoutes(rt, env))
    .addAll(eakbRoutes(rt, env))
    .addAll(sessionsRoutes(rt));

  return createServer((request, response) => {
    void (async () => {
      try {
        const found = await router.dispatch(
          request,
          response,
          new URL(request.url ?? '/', 'http://127.0.0.1'),
          authFor(request)
        );
        if (!found) {
          response.statusCode = 404;
          response.setHeader('content-type', 'application/json');
          response.end(JSON.stringify({ error: 'not_found' }));
        }
      } catch (error) {
        const status = error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number'
          ? error.statusCode
          : 500;
        const code = error instanceof Error && 'code' in error && typeof error.code === 'string'
          ? error.code
          : 'INTERNAL_ERROR';
        if (!response.headersSent) {
          response.statusCode = status;
          response.setHeader('content-type', 'application/json');
          response.end(JSON.stringify({ code, error: error instanceof Error ? error.message : String(error) }));
        }
      }
    })();
  });
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function apiCall<T>(
  baseUrl: string,
  path: string,
  method = 'GET',
  payload?: unknown,
  opts: CallOpts = {}
): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = {};
  if (opts.user) headers['x-test-user'] = opts.user;
  if (opts.admin) headers['x-test-admin'] = '1';
  if (payload !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: payload !== undefined ? JSON.stringify(payload) : undefined
  });
  const body = (await response.json()) as T;
  return { status: response.status, body };
}

class SseCollector {
  readonly frames: ParsedSseFrame[] = [];
  readonly controller = new AbortController();
  private readonly waiters: Array<() => void> = [];
  private done = false;

  static async connect(
    url: string,
    headers: Record<string, string> = {}
  ): Promise<{ status: number; collector?: SseCollector; bodyText?: string }> {
    const collector = new SseCollector();
    const response = await fetch(url, {
      headers: { Accept: 'text/event-stream', ...headers },
      signal: collector.controller.signal
    });
    if (response.status !== 200) {
      return { status: response.status, bodyText: await response.text() };
    }
    assert.ok(response.body, 'SSE response must have a readable body');
    void collector.pump(response.body.getReader());
    return { status: 200, collector };
  }

  private async pump(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx = buffer.indexOf('\n\n');
        while (idx >= 0) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          this.parseBlock(block);
          idx = buffer.indexOf('\n\n');
        }
      }
    } catch {
      /* closed by abort */
    } finally {
      this.done = true;
      this.notify();
    }
  }

  private parseBlock(block: string): void {
    let id: string | undefined;
    let event = 'message';
    const dataLines: string[] = [];
    for (const rawLine of block.split('\n')) {
      const line = rawLine.trimEnd();
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('id:')) id = line.slice(3).trim();
      else if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length === 0) return;
    this.frames.push({ id, event, data: JSON.parse(dataLines.join('\n')) as Record<string, unknown> });
    this.notify();
  }

  private notify(): void {
    const pending = this.waiters.splice(0, this.waiters.length);
    for (const fn of pending) fn();
  }

  async waitFor(predicate: (frame: ParsedSseFrame) => boolean, timeoutMs = 4_000): Promise<ParsedSseFrame> {
    const existing = this.frames.find(predicate);
    if (existing) return existing;
    const deadline = Date.now() + timeoutMs;
    while (!this.done && Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(200, Math.max(10, deadline - Date.now())));
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      const hit = this.frames.find(predicate);
      if (hit) return hit;
    }
    throw new Error(`Timed out waiting for SSE frame; received ${JSON.stringify(this.frames)}`);
  }

  close(): void {
    this.controller.abort();
  }
}

test('RawAgentRuntime registers all 7 native participant-bound IM tools [AC:stage-a-p0-flywheel#AC-2]', (t) => {
  const dir = createTempDir(t, 'p0-im-runtime-tools-');
  const rt = new RawAgentRuntime({
    repoRoot: dir,
    stateDir: join(dir, 'state'),
    modelAdapter: mockModelAdapter('ok')
  });
  t.after(() => rt.destroy());
  const names = new Set(rt.tools.map((tool) => tool.name));
  for (const expected of IM_TOOL_NAMES) {
    assert.equal(names.has(expected), true, `missing native IM tool: ${expected}`);
  }
});

test('POST /api/im/channels/:id/events wakes mentioned Bot, streams reply via SSE, and blocks forged kb_pr_submitted [AC:stage-a-p0-flywheel#AC-1] [AC:stage-a-p0-flywheel#AC-4]', async (t) => {
  const dir = createTempDir(t, 'p0-bot-sse-');
  const rt = new RawAgentRuntime({
    repoRoot: dir,
    stateDir: join(dir, 'state'),
    modelAdapter: mockModelAdapter('Bot 汇总：已完成最新代码审查与风险核对。')
  });
  t.after(() => rt.destroy());

  const bot = rt.createBot({ name: 'ReviewerBot', agentId: 'general' });
  const server = buildServer(rt, {});
  const baseUrl = await listen(server);
  t.after(() => closeServer(server));

  const created = await apiCall<{ channel: { id: string } }>(
    baseUrl,
    '/api/im/channels',
    'POST',
    { kind: 'group', title: 'P0 联调群', participantIds: [{ id: bot.id, kind: 'bot' }] },
    { user: 'user-a' }
  );
  assert.equal(created.status, 201);
  const chId = created.body.channel.id;

  // Forged kb_pr_submitted from external HTTP client must be rejected
  const forged = await apiCall<{ error: string }>(
    baseUrl,
    `/api/im/channels/${encodeURIComponent(chId)}/events`,
    'POST',
    { kind: 'kb_pr_submitted', body: 'fake pr', structuredData: { proposalId: 'pr_fake' } },
    { user: 'user-a' }
  );
  assert.equal(forged.status, 400);

  // Reserved imbot: idempotencyKey prefix from external HTTP client must be rejected
  const reservedKey = await apiCall<{ error: string }>(
    baseUrl,
    `/api/im/channels/${encodeURIComponent(chId)}/events`,
    'POST',
    { kind: 'text', body: 'hijack key', idempotencyKey: `imbot:fake:${bot.id}` },
    { user: 'user-a' }
  );
  assert.equal(reservedKey.status, 400);

  const sse = await SseCollector.connect(
    `${baseUrl}/api/im/channels/${encodeURIComponent(chId)}/events/stream`,
    { 'x-test-user': 'user-a' }
  );
  assert.equal(sse.status, 200);
  assert.ok(sse.collector);
  t.after(() => sse.collector?.close());

  const posted = await apiCall<{ event: { id: string; seq: number }; deduped: boolean }>(
    baseUrl,
    `/api/im/channels/${encodeURIComponent(chId)}/events`,
    'POST',
    { kind: 'text', body: `@${bot.name} 请帮我汇总一下最新进展` },
    { user: 'user-a' }
  );
  assert.equal(posted.status, 201);
  assert.equal(posted.body.deduped, false);

  const botReplyFrame = await sse.collector.waitFor(
    (frame) =>
      frame.event === 'im_event'
      && (frame.data.event as { senderKind?: string; senderId?: string } | undefined)?.senderKind === 'bot'
  );
  const botEvent = botReplyFrame.data.event as {
    senderId: string;
    body: string;
    provenance: { authority: string; mustFenceAsData: boolean };
  };
  assert.equal(botEvent.senderId, bot.id);
  assert.match(botEvent.body, /Bot 汇总/);
  assert.equal(botEvent.provenance.authority, 'bot_relayed');
  assert.equal(botEvent.provenance.mustFenceAsData, true);

  const repliedStatus = await sse.collector.waitFor(
    (frame) =>
      frame.event === 'im_bot_status'
      && (frame.data.bot as { status?: string } | undefined)?.status === 'replied'
  );
  assert.equal((repliedStatus.data.bot as { botId: string }).botId, bot.id);
});

test('PATCH /api/im/channels/:id auto-distills resolved BBS topic to EAKB, streams kb_pr_submitted receipt, honors toggle, and preserves l0_override_required 409 [AC:stage-a-p0-flywheel#AC-3] [AC:stage-a-p0-flywheel#AC-4]', async (t) => {
  const dir = createTempDir(t, 'p0-auto-distill-');
  const rt = new RawAgentRuntime({
    repoRoot: dir,
    stateDir: join(dir, 'state'),
    modelAdapter: mockModelAdapter('ok')
  });
  t.after(() => rt.destroy());

  const proposalsCreated: Array<Record<string, unknown>> = [];
  const mockEakb = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      if (req.method === 'POST' && req.url === '/v1/proposals') {
        proposalsCreated.push(body as Record<string, unknown>);
        const id = `pr_auto_${proposalsCreated.length}`;
        res.statusCode = 201;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          deduped: false,
          proposal: {
            proposal_id: id,
            corpus_id: body.corpus_id,
            title: body.title,
            content: body.content,
            authority_tier: body.authority_tier ?? 'l1_verified_agent',
            status: 'pending'
          }
        }));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/proposals/pr_l0/review') {
        res.statusCode = 409;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          code: 'l0_override_required',
          message: 'target document is l0_authoritative; allow_override_l0 is required'
        }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not_found' }));
    })();
  });
  const eakbUrl = await listen(mockEakb);
  t.after(() => closeServer(mockEakb));

  const env: NodeJS.ProcessEnv = { EAKB_API_KEY: 'test-eakb-key' };
  const server = buildServer(rt, env);
  const baseUrl = await listen(server);
  t.after(() => closeServer(server));

  const patchedSettings = await apiCall<{ settings: { autoDistillOnResolve: boolean } }>(
    baseUrl,
    '/api/eakb/settings',
    'PATCH',
    { enabled: true, baseUrl: eakbUrl, defaultCorpusId: 'corp-p0', autoDistillOnResolve: true },
    { user: 'user-a', admin: true }
  );
  assert.equal(patchedSettings.status, 200);
  assert.equal(patchedSettings.body.settings.autoDistillOnResolve, true);

  // Verify L0 409 code passthrough on review route
  const l0Review = await apiCall<{ code: string; error: string }>(
    baseUrl,
    '/api/eakb/proposals/pr_l0/review',
    'POST',
    { decision: 'approve' },
    { user: 'user-a', admin: true }
  );
  assert.equal(l0Review.status, 409);
  assert.equal(l0Review.body.code, 'l0_override_required');

  const topic = await apiCall<{ channel: { id: string } }>(
    baseUrl,
    '/api/im/channels',
    'POST',
    { kind: 'bbs_topic', title: '缓存淘汰策略复盘' },
    { user: 'user-a' }
  );
  assert.equal(topic.status, 201);
  const topicId = topic.body.channel.id;

  await apiCall(
    baseUrl,
    `/api/im/channels/${encodeURIComponent(topicId)}/events`,
    'POST',
    { kind: 'fact_proposal', body: '已验证：L1 KV-Cache 滞回窗口保持在 80%-60% 命中率最高。' },
    { user: 'user-a' }
  );

  // Connect via alias stream path + global stream
  const chStream = await SseCollector.connect(
    `${baseUrl}/api/im/channels/${encodeURIComponent(topicId)}/stream`,
    { 'x-test-user': 'user-a' }
  );
  const globalStream = await SseCollector.connect(`${baseUrl}/api/im/stream`, { 'x-test-user': 'user-a' });
  assert.equal(chStream.status, 200);
  assert.equal(globalStream.status, 200);
  t.after(() => {
    chStream.collector?.close();
    globalStream.collector?.close();
  });

  const resolved = await apiCall<{
    channel: { topicStatus: string };
    autoDistill?: { applied: boolean; source?: string; proposal?: { proposal_id: string }; receiptEvent?: { kind: string } };
  }>(
    baseUrl,
    `/api/im/channels/${encodeURIComponent(topicId)}`,
    'PATCH',
    { topicStatus: 'resolved' },
    { user: 'user-a' }
  );
  assert.equal(resolved.status, 200);
  assert.equal(resolved.body.channel.topicStatus, 'resolved');
  assert.equal(resolved.body.autoDistill?.applied, true);
  assert.equal(resolved.body.autoDistill?.source, 'channel_facts');
  assert.equal(resolved.body.autoDistill?.proposal?.proposal_id, 'pr_auto_1');
  assert.equal(resolved.body.autoDistill?.receiptEvent?.kind, 'kb_pr_submitted');
  assert.equal(proposalsCreated.length, 1);

  const receiptFrame = await chStream.collector!.waitFor((f) => f.event === 'im_kb_pr_submitted');
  assert.equal((receiptFrame.data.receipt as { proposalId: string }).proposalId, 'pr_auto_1');
  const globalReceiptFrame = await globalStream.collector!.waitFor((f) => f.event === 'im_kb_pr_submitted');
  assert.equal((globalReceiptFrame.data.receipt as { proposalId: string }).proposalId, 'pr_auto_1');

  // Turn autoDistillOnResolve OFF and resolve another topic: must resolve cleanly without calling EAKB
  await apiCall(
    baseUrl,
    '/api/eakb/settings',
    'PATCH',
    { autoDistillOnResolve: false },
    { user: 'user-a', admin: true }
  );
  const topic2 = await apiCall<{ channel: { id: string } }>(
    baseUrl,
    '/api/im/channels',
    'POST',
    { kind: 'bbs_topic', title: '关闭开关不自动蒸馏' },
    { user: 'user-a' }
  );
  const resolved2 = await apiCall<{
    channel: { topicStatus: string };
    autoDistill?: { applied: boolean; fallbackReason?: string };
  }>(
    baseUrl,
    `/api/im/channels/${encodeURIComponent(topic2.body.channel.id)}`,
    'PATCH',
    { topicStatus: 'resolved' },
    { user: 'user-a' }
  );
  assert.equal(resolved2.status, 200);
  assert.equal(resolved2.body.channel.topicStatus, 'resolved');
  assert.equal(resolved2.body.autoDistill?.applied, false);
  assert.equal(resolved2.body.autoDistill?.fallbackReason, 'auto_distill_disabled');
  assert.equal(proposalsCreated.length, 1);
});

test('IM SSE enforces membership ACL, isolates private_receipt and private memories, replays Last-Event-ID, and halts after removal [AC:stage-a-p0-flywheel#AC-4]', async (t) => {
  const dir = createTempDir(t, 'p0-sse-acl-');
  const rt = new RawAgentRuntime({
    repoRoot: dir,
    stateDir: join(dir, 'state'),
    modelAdapter: mockModelAdapter('ok')
  });
  t.after(() => rt.destroy());

  const server = buildServer(rt, {});
  const baseUrl = await listen(server);
  t.after(() => closeServer(server));

  const created = await apiCall<{ channel: { id: string } }>(
    baseUrl,
    '/api/im/channels',
    'POST',
    { kind: 'group', title: 'ACL 隔离测试频道', participantIds: ['user-b'] },
    { user: 'user-a' }
  );
  const chId = created.body.channel.id;

  // Non-member rejected with HTTP 403 BEFORE SSE upgrade
  const denied = await SseCollector.connect(
    `${baseUrl}/api/im/channels/${encodeURIComponent(chId)}/events/stream`,
    { 'x-test-user': 'user-outsider' }
  );
  assert.equal(denied.status, 403);

  const streamA = await SseCollector.connect(
    `${baseUrl}/api/im/channels/${encodeURIComponent(chId)}/events/stream`,
    { 'x-test-user': 'user-a' }
  );
  const streamB = await SseCollector.connect(
    `${baseUrl}/api/im/channels/${encodeURIComponent(chId)}/events/stream`,
    { 'x-test-user': 'user-b' }
  );
  const outsiderGlobal = await SseCollector.connect(
    `${baseUrl}/api/im/stream`,
    { 'x-test-user': 'user-outsider' }
  );
  assert.equal(streamA.status, 200);
  assert.equal(streamB.status, 200);
  assert.equal(outsiderGlobal.status, 200);
  t.after(() => {
    streamA.collector?.close();
    streamB.collector?.close();
    outsiderGlobal.collector?.close();
  });

  // Seq 1: public message
  await apiCall(
    baseUrl,
    `/api/im/channels/${encodeURIComponent(chId)}/events`,
    'POST',
    { kind: 'text', body: 'public-1' },
    { user: 'user-a' }
  );
  // Seq 2: private receipt owned by user-a
  await apiCall(
    baseUrl,
    `/api/im/channels/${encodeURIComponent(chId)}/events`,
    'POST',
    { kind: 'task_receipt', visibility: 'private_receipt', body: 'SECRET_RECEIPT_A' },
    { user: 'user-a' }
  );
  // Seq 3: public message
  await apiCall(
    baseUrl,
    `/api/im/channels/${encodeURIComponent(chId)}/events`,
    'POST',
    { kind: 'text', body: 'public-3' },
    { user: 'user-a' }
  );

  await streamA.collector!.waitFor(
    (f) => f.event === 'im_event' && (f.data.event as { body?: string })?.body === 'public-3'
  );
  await streamB.collector!.waitFor(
    (f) => f.event === 'im_event' && (f.data.event as { body?: string })?.body === 'public-3'
  );

  assert.equal(
    streamA.collector!.frames.some((f) => JSON.stringify(f).includes('SECRET_RECEIPT_A')),
    true
  );
  assert.equal(
    streamB.collector!.frames.some((f) => JSON.stringify(f).includes('SECRET_RECEIPT_A')),
    false
  );
  assert.equal(outsiderGlobal.collector!.frames.length, 0);

  // Memory principal isolation: private memory for user-a vs shared memory '*'
  await apiCall(
    baseUrl,
    `/api/im/channels/${encodeURIComponent(chId)}/memories`,
    'PUT',
    { scopeKind: 'channel', principalId: 'user-a', key: 'priv_key', value: 'SECRET_MEM_A' },
    { user: 'user-a' }
  );
  await apiCall(
    baseUrl,
    `/api/im/channels/${encodeURIComponent(chId)}/memories`,
    'PUT',
    { scopeKind: 'channel', principalId: '*', key: 'shared_key', value: 'SHARED_MEM' },
    { user: 'user-a' }
  );

  await streamB.collector!.waitFor(
    (f) => f.event === 'im_memory_updated' && (f.data.memory as { key?: string })?.key === 'shared_key'
  );
  assert.equal(
    streamA.collector!.frames.some((f) => JSON.stringify(f).includes('SECRET_MEM_A')),
    true
  );
  assert.equal(
    streamB.collector!.frames.some((f) => JSON.stringify(f).includes('SECRET_MEM_A')),
    false
  );

  // Last-Event-ID replay for user-b starting from seq 1 must replay seq 3 ONLY (never seq 2 private receipt)
  const replayed = await SseCollector.connect(
    `${baseUrl}/api/im/channels/${encodeURIComponent(chId)}/events/stream`,
    { 'x-test-user': 'user-b', 'Last-Event-ID': '1' }
  );
  assert.equal(replayed.status, 200);
  t.after(() => replayed.collector?.close());
  const replayFrame = await replayed.collector!.waitFor(
    (f) => f.event === 'im_event' && (f.data.event as { seq?: number })?.seq === 3
  );
  assert.equal(replayFrame.id, '3');
  assert.equal(
    replayed.collector!.frames.some((f) => JSON.stringify(f).includes('SECRET_RECEIPT_A')),
    false
  );

  // Removing user-b halts future delivery on user-b's open stream
  const removed = await apiCall(
    baseUrl,
    `/api/im/channels/${encodeURIComponent(chId)}/participants/user-b`,
    'DELETE',
    undefined,
    { user: 'user-a' }
  );
  assert.equal(removed.status, 200);

  await apiCall(
    baseUrl,
    `/api/im/channels/${encodeURIComponent(chId)}/events`,
    'POST',
    { kind: 'text', body: 'AFTER_REMOVAL_SECRET' },
    { user: 'user-a' }
  );
  await streamA.collector!.waitFor(
    (f) => f.event === 'im_event' && (f.data.event as { body?: string })?.body === 'AFTER_REMOVAL_SECRET'
  );
  assert.equal(
    streamB.collector!.frames.some((f) => JSON.stringify(f).includes('AFTER_REMOVAL_SECRET')),
    false
  );

  // Re-add user-b (epoch 2), verify owner SSE replay never leaks user-b's private_receipt,
  // and verify remove+re-add during silence still closes an epoch-2 stream (now epoch 3)!
  await apiCall(
    baseUrl,
    `/api/im/channels/${encodeURIComponent(chId)}/participants`,
    'POST',
    { participantId: 'user-b', kind: 'human', role: 'member' },
    { user: 'user-a' }
  );
  await apiCall(
    baseUrl,
    `/api/im/channels/${encodeURIComponent(chId)}/events`,
    'POST',
    { kind: 'task_receipt', visibility: 'private_receipt', body: 'SECRET_RECEIPT_B_ONLY' },
    { user: 'user-b' }
  );
  const ownerReplay = await SseCollector.connect(
    `${baseUrl}/api/im/channels/${encodeURIComponent(chId)}/events/stream`,
    { 'x-test-user': 'user-a', 'Last-Event-ID': '0' }
  );
  assert.equal(ownerReplay.status, 200);
  t.after(() => ownerReplay.collector?.close());
  await ownerReplay.collector!.waitFor(
    (f) => f.event === 'im_event' && (f.data.event as { body?: string })?.body === 'AFTER_REMOVAL_SECRET'
  );
  assert.equal(
    ownerReplay.collector!.frames.some((f) => JSON.stringify(f).includes('SECRET_RECEIPT_B_ONLY')),
    false,
    'owner SSE replay must never disclose another participant private_receipt'
  );

  // Epoch-binding across remove + re-add during silence
  const streamBEpoch2 = await SseCollector.connect(
    `${baseUrl}/api/im/channels/${encodeURIComponent(chId)}/events/stream`,
    { 'x-test-user': 'user-b' }
  );
  assert.equal(streamBEpoch2.status, 200);
  t.after(() => streamBEpoch2.collector?.close());
  await apiCall(baseUrl, `/api/im/channels/${encodeURIComponent(chId)}/participants/user-b`, 'DELETE', undefined, { user: 'user-a' });
  await apiCall(baseUrl, `/api/im/channels/${encodeURIComponent(chId)}/participants`, 'POST', { participantId: 'user-b', kind: 'human', role: 'member' }, { user: 'user-a' });
  await apiCall(baseUrl, `/api/im/channels/${encodeURIComponent(chId)}/events`, 'POST', { kind: 'text', body: 'EPOCH_3_EVENT' }, { user: 'user-a' });
  await streamA.collector!.waitFor(
    (f) => f.event === 'im_event' && (f.data.event as { body?: string })?.body === 'EPOCH_3_EVENT'
  );
  assert.equal(
    streamBEpoch2.collector!.frames.some((f) => JSON.stringify(f).includes('EPOCH_3_EVENT')),
    false,
    'stale epoch-2 SSE stream must close after remove+re-add to epoch 3'
  );
});

test('POST /api/sessions strips client IM metadata and runtime IM tools enforce session-owner channel boundary [AC:stage-a-p0-flywheel#AC-2]', async (t) => {
  const dir = createTempDir(t, 'p0-session-im-authz-');
  const rt = new RawAgentRuntime({
    repoRoot: dir,
    stateDir: join(dir, 'state'),
    modelAdapter: mockModelAdapter('ok')
  });
  t.after(() => rt.destroy());

  const bot = rt.createBot({ name: 'PrivateOpsBot', agentId: 'general' });
  const server = buildServer(rt, {});
  const baseUrl = await listen(server);
  t.after(() => closeServer(server));

  // user-a creates a private channel with bot + agent 'general'
  const chRes = await apiCall<{ channel: { id: string } }>(
    baseUrl,
    '/api/im/channels',
    'POST',
    {
      kind: 'group',
      title: 'Private Ops Room',
      participantIds: [
        { id: bot.id, kind: 'bot' },
        { id: 'general', kind: 'agent' }
      ]
    },
    { user: 'user-a' }
  );
  const chId = chRes.body.channel.id;
  await apiCall(baseUrl, `/api/im/channels/${encodeURIComponent(chId)}/events`, 'POST', { body: 'TOP_SECRET_A' }, { user: 'user-a' });

  // Attacker user-b attempts to inject imParticipantId / imChannelId / imCausal via POST /api/sessions
  const forgedRes = await apiCall<{ session: { id: string; metadata: Record<string, unknown> } }>(
    baseUrl,
    '/api/sessions',
    'POST',
    {
      title: 'forged im session',
      autoRun: false,
      metadata: {
        imParticipantId: bot.id,
        imParticipantKind: 'bot',
        imChannelId: chId,
        imCausal: { hopCount: 0 }
      }
    },
    { user: 'user-b' }
  );
  assert.equal(forgedRes.status, 201);
  assert.equal(forgedRes.body.session.metadata.imParticipantId, undefined);
  assert.equal(forgedRes.body.session.metadata.imChannelId, undefined);
  assert.equal(forgedRes.body.session.metadata.imCausal, undefined);

  const byName = Object.fromEntries(rt.tools.map((tool) => [tool.name, tool]));
  const generalAgent = rt.listAgents().find((a) => a.id === 'general')!;
  const attackerSession = rt.store.getSession(forgedRes.body.session.id)!;
  const attackerCtx = {
    workspaceRoot: dir,
    repoRoot: dir,
    stateDir: join(dir, 'state'),
    session: attackerSession,
    agent: generalAgent
  };

  // Even as 'general' (a channel member), user-b's session CANNOT list or read user-a's channel!
  const listRes = await byName.im_list_channels!.execute(attackerCtx, {});
  assert.equal(listRes.ok, true);
  assert.equal(JSON.parse(listRes.content).channels.length, 0);

  const readRes = await byName.im_read_events!.execute(attackerCtx, { channelId: chId });
  assert.equal(readRes.ok, false);
  assert.equal(JSON.parse(readRes.content).error, 'FORBIDDEN');

  // Even if user-b tags metadata.botId on a session, cross-channel access is still blocked!
  const botTaggedRes = await apiCall<{ session: { id: string } }>(
    baseUrl,
    '/api/sessions',
    'POST',
    { title: 'forged bot session', autoRun: false, metadata: { botId: bot.id } },
    { user: 'user-b' }
  );
  const attackerBotSession = rt.store.getSession(botTaggedRes.body.session.id)!;
  const botReadRes = await byName.im_read_events!.execute({ ...attackerCtx, session: attackerBotSession }, { channelId: chId });
  assert.equal(botReadRes.ok, false);
  assert.equal(JSON.parse(botReadRes.content).error, 'FORBIDDEN');

  // Legitimate user-a session CAN read user-a's channel via the bound agent/bot
  const ownerRes = await apiCall<{ session: { id: string } }>(
    baseUrl,
    '/api/sessions',
    'POST',
    { title: 'owner session', autoRun: false },
    { user: 'user-a' }
  );
  const ownerSession = rt.store.getSession(ownerRes.body.session.id)!;
  const ownerRead = await byName.im_read_events!.execute({ ...attackerCtx, session: ownerSession }, { channelId: chId });
  assert.equal(ownerRead.ok, true);
  assert.match(ownerRead.content, /TOP_SECRET_A/);
});

test('IM SSE Last-Event-ID catch-up drains >200 events and global stream omits channel-local event IDs [AC:stage-a-p0-flywheel#AC-4]', async (t) => {
  const dir = createTempDir(t, 'p0-sse-205-');
  const rt = new RawAgentRuntime({
    repoRoot: dir,
    stateDir: join(dir, 'state'),
    modelAdapter: mockModelAdapter('ok')
  });
  t.after(() => rt.destroy());

  const server = buildServer(rt, {});
  const baseUrl = await listen(server);
  t.after(() => closeServer(server));

  const chRes = await apiCall<{ channel: { id: string } }>(
    baseUrl,
    '/api/im/channels',
    'POST',
    { kind: 'group', title: 'Pagination Replay Room' },
    { user: 'user-a' }
  );
  const chId = chRes.body.channel.id;
  for (let i = 1; i <= 205; i += 1) {
    await apiCall(baseUrl, `/api/im/channels/${encodeURIComponent(chId)}/events`, 'POST', { body: `msg-${i}` }, { user: 'user-a' });
  }

  const replay = await SseCollector.connect(
    `${baseUrl}/api/im/channels/${encodeURIComponent(chId)}/events/stream`,
    { 'x-test-user': 'user-a', 'Last-Event-ID': '0' }
  );
  assert.equal(replay.status, 200);
  t.after(() => replay.collector?.close());
  const lastFrame = await replay.collector!.waitFor(
    (f) => f.event === 'im_event' && (f.data.event as { seq?: number })?.seq === 205
  );
  assert.equal(lastFrame.id, '205');
  assert.equal(replay.collector!.frames.filter((f) => f.event === 'im_event').length, 205);

  const globalStream = await SseCollector.connect(`${baseUrl}/api/im/stream`, { 'x-test-user': 'user-a' });
  assert.equal(globalStream.status, 200);
  t.after(() => globalStream.collector?.close());
  await apiCall(baseUrl, `/api/im/channels/${encodeURIComponent(chId)}/events`, 'POST', { body: 'msg-206' }, { user: 'user-a' });
  const globalFrame = await globalStream.collector!.waitFor(
    (f) => f.event === 'im_event' && (f.data.event as { seq?: number })?.seq === 206
  );
  assert.equal(globalFrame.id, undefined, 'global SSE stream must not emit channel-local seq as Last-Event-ID');
});
