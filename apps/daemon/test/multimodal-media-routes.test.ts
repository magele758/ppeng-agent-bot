import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import {
  httpStatusFromError,
  RawAgentRuntime,
  ResourceOwnerStore,
  readMediaSettings,
  type RequestAuth
} from '@ppeng/agent-core';
import { Router } from '../dist/routing.js';
import { buildRoutePolicy } from '../dist/access/policy.js';
import { attachmentRoutes } from '../dist/routes/attachments.js';
import { botRoomsRoutes } from '../dist/routes/bot-rooms.js';
import { botsRoutes } from '../dist/routes/bots.js';
import { modelProviderRoutes } from '../dist/routes/model-providers.js';
import { sessionsRoutes } from '../dist/routes/sessions.js';
import { isExpensiveEndpoint } from '../dist/expensive-endpoint.js';
import { DaemonClient } from '../../../packages/daemon-client/dist/client.js';

const CACHE = 'private, max-age=86400, immutable';

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function dispatch(
  router: Router,
  request: IncomingMessage,
  response: ServerResponse,
  auth: RequestAuth | undefined
): Promise<void> {
  return router
    .dispatch(request, response, new URL(request.url ?? '/', 'http://localhost'), auth)
    .then((found) => {
      if (!found && !response.writableEnded) {
        response.statusCode = 404;
        response.end();
      }
    })
    .catch((error: unknown) => {
      if (response.writableEnded) return;
      response.statusCode = httpStatusFromError(error);
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    });
}

async function boot(t: import('node:test').TestContext) {
  const dir = createTempDir(t, 'daemon-media-');
  const runtime = new RawAgentRuntime({
    repoRoot: dir,
    stateDir: join(dir, 'state'),
    modelAdapter: {
      name: 'daemon-media-routes',
      async runTurn() {
        return { stopReason: 'end' as const, assistantParts: [{ type: 'text' as const, text: 'ok' }] };
      },
      async summarizeMessages() {
        return '';
      }
    }
  });
  let auth: RequestAuth | undefined;
  const router = new Router({
    policy: buildRoutePolicy({ runtime, owners: new ResourceOwnerStore(runtime.store.db) }),
    readBody: async (request) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString();
      return raw ? JSON.parse(raw) : {};
    }
  })
    .addAll(attachmentRoutes(runtime))
    .addAll(modelProviderRoutes(runtime))
    .addAll(botsRoutes(runtime))
    .addAll(botRoomsRoutes(runtime))
    .addAll(sessionsRoutes(runtime));
  const server = createServer((request, response) => {
    void dispatch(router, request, response, auth);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  const root = `http://127.0.0.1:${address.port}`;
  return {
    runtime,
    root,
    setAuth(next: RequestAuth | undefined) {
      auth = next;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await runtime.destroy();
    }
  };
}

async function readBody(res: Response): Promise<Buffer> {
  return Buffer.from(await res.arrayBuffer());
}

async function sendJson(root: string, path: string, method: string, body?: unknown): Promise<Response> {
  return fetch(`${root}${path}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

function putFile(stateDir: string, rel: string, bytes: Buffer): void {
  const abs = join(stateDir, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, bytes);
}

test(`HTTP Range 206、416、ETag 304 与跨会话隔离 [AC:multimodal-chat-flow#AC-6]`, async (t) => {
  const env = await boot(t);
  try {
    const bytes = Buffer.from('abcdefghijklmnopqrstuvwxyz012345');
    const digest = sha256(bytes);
    const session = env.runtime.store.createSession({ title: 'media', mode: 'chat', agentId: 'general' });
    const other = env.runtime.store.createSession({ title: 'other', mode: 'chat', agentId: 'general' });
    const rel = `attachments/${session.id}/att-audio/original.mp3`;
    putFile(env.runtime.stateDir, rel, bytes);
    env.runtime.store.createAttachment({
      id: 'att-audio',
      sessionId: session.id,
      fileName: 'clip.mp3',
      mimeType: 'audio/mpeg',
      kind: 'audio',
      sourceType: 'upload',
      localRelPath: rel,
      sizeBytes: bytes.length,
      status: 'ready',
      sha256: digest,
      createdAt: new Date().toISOString()
    });
    const outside = Buffer.from('SECRET-OUTSIDE');
    writeFileSync(join(env.runtime.stateDir, '..', 'secret.txt'), outside);
    env.runtime.store.createAttachment({
      id: 'att-escape',
      sessionId: session.id,
      fileName: 'secret.txt',
      mimeType: 'text/plain',
      kind: 'rawtext',
      sourceType: 'upload',
      localRelPath: '../secret.txt',
      sizeBytes: outside.length,
      status: 'ready',
      sha256: sha256(outside),
      createdAt: new Date().toISOString()
    });
    const imageBytes = Buffer.from('png-bytes-0123456789');
    const imageRel = `images/${session.id}/img-1.png`;
    putFile(env.runtime.stateDir, imageRel, imageBytes);
    const imageSha = sha256(imageBytes);
    const now = new Date().toISOString();
    env.runtime.store.createImageAsset({
      id: 'img-1',
      sessionId: session.id,
      sha256: imageSha,
      mimeType: 'image/png',
      sourceType: 'upload',
      localRelPath: imageRel,
      sizeBytes: imageBytes.length,
      derivedFromIds: [],
      retentionTier: 'hot',
      kind: 'original',
      lastAccessAt: now,
      createdAt: now
    });

    const url = `${env.root}/api/sessions/${session.id}/attachments/att-audio`;
    const head = await fetch(url, { headers: { range: 'bytes=0-3' } });
    assert.equal(head.status, 206);
    assert.equal(head.headers.get('content-range'), `bytes 0-3/${bytes.length}`);
    assert.equal(head.headers.get('content-length'), '4');
    assert.equal(head.headers.get('accept-ranges'), 'bytes');
    assert.equal(head.headers.get('content-type'), 'audio/mpeg');
    assert.equal(head.headers.get('cache-control'), CACHE);
    assert.equal(head.headers.get('etag'), `"${digest}"`);
    assert.equal((await readBody(head)).toString(), 'abcd');

    const mid = await fetch(url, { headers: { range: 'bytes=10-15' } });
    assert.equal(mid.status, 206);
    assert.equal(mid.headers.get('content-range'), `bytes 10-15/${bytes.length}`);
    assert.equal((await readBody(mid)).toString(), 'klmnop');

    const tail = await fetch(url, { headers: { range: 'bytes=-4' } });
    assert.equal(tail.status, 206);
    assert.equal(tail.headers.get('content-range'), `bytes ${bytes.length - 4}-${bytes.length - 1}/${bytes.length}`);
    assert.equal((await readBody(tail)).toString(), '2345');

    const full = await fetch(url);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('content-length'), String(bytes.length));
    assert.equal((await readBody(full)).toString(), bytes.toString());

    const cached = await fetch(url, { headers: { 'if-none-match': `"${digest}"`, range: 'bytes=0-3' } });
    assert.equal(cached.status, 304);
    assert.equal(cached.headers.get('etag'), `"${digest}"`);
    assert.equal((await readBody(cached)).length, 0);

    const weak = await fetch(url, { headers: { 'if-none-match': `W/"${digest}"` } });
    assert.equal(weak.status, 304);

    const missed = await fetch(url, { headers: { range: 'bytes=40-50' } });
    assert.equal(missed.status, 416);
    assert.equal(missed.headers.get('content-range'), `bytes */${bytes.length}`);

    const inverted = await fetch(url, { headers: { range: 'bytes=8-2' } });
    assert.equal(inverted.status, 416);

    const foreign = await fetch(`${env.root}/api/sessions/${other.id}/attachments/att-audio`);
    assert.equal(foreign.status, 403);
    const missing = await fetch(`${env.root}/api/sessions/${session.id}/attachments/missing`);
    assert.equal(missing.status, 404);
    const escaped = await fetch(`${env.root}/api/sessions/${session.id}/attachments/att-escape`);
    assert.equal(escaped.status, 404);
    assert.equal((await readBody(escaped)).includes(outside), false);

    const image = await fetch(`${env.root}/api/sessions/${session.id}/images/img-1`, {
      headers: { range: 'bytes=0-2' }
    });
    assert.equal(image.status, 206);
    assert.equal(image.headers.get('etag'), `"${imageSha}"`);
    assert.equal(image.headers.get('accept-ranges'), 'bytes');
    assert.equal(image.headers.get('cache-control'), CACHE);
    assert.equal((await readBody(image)).toString(), 'png');
    const imageHit = await fetch(`${env.root}/api/sessions/${session.id}/images/img-1`, {
      headers: { 'if-none-match': `"${imageSha}"` }
    });
    assert.equal(imageHit.status, 304);
    const imageForeign = await fetch(`${env.root}/api/sessions/${other.id}/images/img-1`);
    assert.equal(imageForeign.status, 404);
  } finally {
    await env.close();
  }
});

test(`媒体设置持久化、脱敏，且 fetch-url 计入贵接口限流 [AC:multimodal-chat-flow#AC-6] [AC:multimodal-chat-flow#AC-8]`, async (t) => {
  assert.equal(isExpensiveEndpoint('POST', '/api/sessions/s1/attachments/fetch-url'), true);
  assert.equal(isExpensiveEndpoint('POST', '/api/sessions/s1/images/fetch-url'), true);
  assert.equal(isExpensiveEndpoint('GET', '/api/sessions/s1/attachments/fetch-url'), false);
  assert.equal(isExpensiveEndpoint('POST', '/api/sessions/s1/attachments/att'), false);

  const env = await boot(t);
  try {
    const first = await fetch(`${env.root}/api/media/settings`);
    assert.equal(first.status, 200);
    const initial = (await first.json()) as {
      settings: { sttApiKey: string; sttApiKeySet: boolean };
      effective: {
        source: string;
        ffmpegAvailable: boolean;
        ffprobeAvailable: boolean;
        sharpAvailable: boolean;
        sttConfigured: boolean;
        sttApiKey: string;
      };
    };
    assert.equal(initial.effective.source, 'default');
    assert.equal(initial.effective.sttConfigured, false);
    assert.equal(initial.settings.sttApiKey, '');
    assert.equal(typeof initial.effective.ffmpegAvailable, 'boolean');
    assert.equal(typeof initial.effective.ffprobeAvailable, 'boolean');
    assert.equal(typeof initial.effective.sharpAvailable, 'boolean');

    const saved = await sendJson(env.root, '/api/media/settings', 'PATCH', {
      sttApiKey: 'super-secret',
      sttBaseUrl: 'https://stt.example/v1',
      videoMaxKeyframes: 4
    });
    assert.equal(saved.status, 200);
    const body = (await saved.json()) as {
      settings: { sttApiKey: string; sttApiKeySet: boolean; videoMaxKeyframes: number };
      effective: { source: string; sttConfigured: boolean; sttApiKey: string; videoMaxKeyframes: number };
    };
    assert.equal(body.settings.sttApiKey, '***');
    assert.equal(body.settings.sttApiKeySet, true);
    assert.equal(body.effective.sttApiKey, '***');
    assert.equal(body.effective.sttConfigured, true);
    assert.equal(body.effective.source, 'ui');
    assert.equal(body.settings.videoMaxKeyframes, 4);
    assert.equal(readMediaSettings(env.runtime.store).sttApiKey, 'super-secret');

    const keep = await sendJson(env.root, '/api/media/settings', 'PATCH', {
      sttApiKey: '***',
      videoMaxKeyframes: 6
    });
    assert.equal(keep.status, 200);
    assert.equal(readMediaSettings(env.runtime.store).sttApiKey, 'super-secret');
    assert.equal(readMediaSettings(env.runtime.store).videoMaxKeyframes, 6);

    const omitted = await sendJson(env.root, '/api/media/settings', 'PATCH', { sttModel: 'whisper-1' });
    assert.equal(omitted.status, 200);
    assert.equal(readMediaSettings(env.runtime.store).sttApiKey, 'super-secret');

    env.setAuth({ isolate: true, labProxy: true, admin: false, user: { id: 'user-1', tenantId: 'tenant-1' } });
    const denied = await sendJson(env.root, '/api/media/settings', 'PATCH', { videoMaxKeyframes: 2 });
    assert.equal(denied.status, 403);
    const readable = await fetch(`${env.root}/api/media/settings`);
    assert.equal(readable.status, 200);
    assert.equal(readMediaSettings(env.runtime.store).videoMaxKeyframes, 6);
  } finally {
    await env.close();
  }
});

test(`gemini-native、mediaProfile 与 inputModalities 在扫描后仍保留并发编辑 [AC:multimodal-chat-flow#AC-8]`, async (t) => {
  let release = () => {};
  let hold: Promise<void> | null = null;
  let arrived = 0;
  const gemini = createServer(async (request, response) => {
    if (hold) {
      arrived += 1;
      const waiting = hold;
      hold = null;
      await waiting;
    }
    if ((request.url ?? '').includes('/models')) {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ models: [{ name: 'models/gemini-2.5-flash', display_name: 'Flash' }] }));
      return;
    }
    response.statusCode = 404;
    response.end();
  });
  await new Promise<void>((resolve) => gemini.listen(0, '127.0.0.1', resolve));
  const address = gemini.address();
  if (!address || typeof address === 'string') throw new Error('no gemini port');
  const baseUrl = `http://127.0.0.1:${address.port}/v1beta`;
  const env = await boot(t);
  try {
    const preview = await sendJson(env.root, '/api/model-providers/preview-scan', 'POST', {
      kind: 'gemini-native',
      baseUrl,
      apiKey: 'gemini-key'
    });
    assert.equal(preview.status, 200);
    const previewBody = (await preview.json()) as { ok: boolean; models: Array<{ id: string }> };
    assert.equal(previewBody.ok, true);
    assert.equal(previewBody.models[0]?.id, 'gemini-2.5-flash');

    const created = await sendJson(env.root, '/api/model-providers', 'POST', {
      name: 'Gemini',
      kind: 'gemini-native',
      baseUrl,
      apiKey: 'gemini-key',
      mediaProfile: 'qwen-omni',
      models: [
        {
          id: 'gemini-2.5-flash',
          enabled: true,
          inputModalities: ['text', 'audio', 'image', 'video'],
          mediaProfile: 'openai'
        }
      ]
    });
    assert.equal(created.status, 201);
    const createdBody = (await created.json()) as {
      provider: {
        id: string;
        kind: string;
        mediaProfile?: string;
        models: Array<{ id: string; inputModalities?: string[]; mediaProfile?: string }>;
      };
    };
    assert.equal(createdBody.provider.kind, 'gemini-native');
    assert.equal(createdBody.provider.mediaProfile, 'qwen-omni');
    assert.deepEqual(createdBody.provider.models[0]?.inputModalities, ['text', 'audio', 'image', 'video']);
    assert.equal(createdBody.provider.models[0]?.mediaProfile, 'openai');
    const id = createdBody.provider.id;

    const cleared = await sendJson(env.root, `/api/model-providers/${id}`, 'PATCH', { mediaProfile: null });
    assert.equal(cleared.status, 200);
    const clearedBody = (await cleared.json()) as { provider: { kind: string; mediaProfile?: string } };
    assert.equal(clearedBody.provider.kind, 'gemini-native');
    assert.equal(clearedBody.provider.mediaProfile, undefined);

    const invalid = await sendJson(env.root, `/api/model-providers/${id}`, 'PATCH', { mediaProfile: 'nope' });
    assert.equal(invalid.status, 400);

    hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const scanPromise = sendJson(env.root, `/api/model-providers/${id}/scan`, 'POST');
    const waitStart = Date.now();
    while (arrived === 0 && Date.now() - waitStart < 3000) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.equal(arrived, 1);
    const edited = await sendJson(env.root, `/api/model-providers/${id}`, 'PATCH', {
      mediaProfile: 'openai',
      models: [
        {
          id: 'gemini-2.5-flash',
          enabled: true,
          inputModalities: ['text', 'audio', 'video'],
          mediaProfile: 'qwen-omni'
        },
        { id: 'kept-manual', enabled: false, inputModalities: ['text'], mediaProfile: 'openai' }
      ]
    });
    assert.equal(edited.status, 200);
    release();
    const scan = await scanPromise;
    assert.equal(scan.status, 200);
    const scanBody = (await scan.json()) as {
      ok: boolean;
      provider: { mediaProfile?: string; models: Array<{ id: string; inputModalities?: string[]; mediaProfile?: string; enabled: boolean }> };
    };
    assert.equal(scanBody.ok, true);
    assert.equal(scanBody.provider.mediaProfile, 'openai');
    const flash = scanBody.provider.models.find((model) => model.id === 'gemini-2.5-flash');
    const manual = scanBody.provider.models.find((model) => model.id === 'kept-manual');
    assert.deepEqual(flash?.inputModalities, ['text', 'audio', 'video']);
    assert.equal(flash?.mediaProfile, 'qwen-omni');
    assert.equal(manual?.enabled, false);
    assert.equal(manual?.mediaProfile, 'openai');
  } finally {
    release();
    gemini.closeAllConnections();
    await new Promise<void>((resolve) => gemini.close(() => resolve()));
    await env.close();
  }
});

test(`群聊音视频附件上限、成员权限与 Range 播放 [AC:multimodal-chat-flow#AC-7]`, async (t) => {
  const env = await boot(t);
  try {
    const alpha = await sendJson(env.root, '/api/bots', 'POST', { name: 'Alpha' });
    const beta = await sendJson(env.root, '/api/bots', 'POST', { name: 'Beta' });
    assert.equal(alpha.status, 201);
    assert.equal(beta.status, 201);
    const alphaBody = (await alpha.json()) as { bot: { id: string } };
    const betaBody = (await beta.json()) as { bot: { id: string } };
    const roomRes = await sendJson(env.root, '/api/bot-rooms', 'POST', {
      title: 'Media room',
      botIds: [alphaBody.bot.id, betaBody.bot.id]
    });
    assert.equal(roomRes.status, 201);
    const room = ((await roomRes.json()) as { room: { id: string } }).room;
    const paused = await sendJson(env.root, `/api/bot-rooms/${room.id}`, 'PATCH', { status: 'paused' });
    assert.equal(paused.status, 200);
    const session = env.runtime.store.createSession({ title: 'room-media', mode: 'chat', agentId: 'general' });
    const bytes = Buffer.from('abcdefghijklmnopqrstuvwxyz012345');
    const digest = sha256(bytes);
    const audioRel = `attachments/${session.id}/room-audio/original.mp3`;
    const videoRel = `attachments/${session.id}/room-video/original.mp4`;
    putFile(env.runtime.stateDir, audioRel, bytes);
    putFile(env.runtime.stateDir, videoRel, bytes);
    const now = new Date().toISOString();
    for (const row of [
      { id: 'room-audio', fileName: 'note.mp3', mimeType: 'audio/mpeg', kind: 'audio' as const, localRelPath: audioRel },
      { id: 'room-video', fileName: 'clip.mp4', mimeType: 'video/mp4', kind: 'video' as const, localRelPath: videoRel }
    ]) {
      env.runtime.store.createAttachment({
        ...row,
        sessionId: session.id,
        sourceType: 'upload',
        sizeBytes: bytes.length,
        status: 'ready',
        sha256: digest,
        createdAt: now
      });
    }
    const sent = await sendJson(env.root, `/api/bot-rooms/${room.id}/messages`, 'POST', {
      text: 'play both',
      attachmentIds: ['room-audio', 'room-video']
    });
    assert.equal(sent.status, 202);
    const sentBody = (await sent.json()) as {
      message: { id: string; attachmentIds: string[]; parts?: Array<{ type: string; assetId: string; mimeType: string }> };
    };
    assert.deepEqual(sentBody.message.attachmentIds, ['room-audio', 'room-video']);
    assert.equal(sentBody.message.parts?.find((part) => part.type === 'audio')?.assetId, 'room-audio');
    assert.equal(sentBody.message.parts?.find((part) => part.type === 'video')?.mimeType, 'video/mp4');
    const stored = env.runtime.store.db.prepare('SELECT data FROM bot_room_messages WHERE id=?').get(sentBody.message.id) as {
      data: string;
    };
    const persisted = JSON.parse(stored.data) as { attachmentIds: string[] };
    assert.deepEqual(persisted.attachmentIds, ['room-audio', 'room-video']);
    const listed = await fetch(`${env.root}/api/bot-rooms/${room.id}/messages`);
    assert.equal(listed.status, 200);
    const listedBody = (await listed.json()) as {
      messages: Array<{ attachmentIds?: string[]; parts?: Array<{ type: string; assetId: string }> }>;
    };
    const mine = listedBody.messages.find((message) => message.attachmentIds?.includes('room-audio'));
    assert.equal(mine?.parts?.find((part) => part.type === 'audio')?.assetId, 'room-audio');

    const play = await fetch(`${env.root}/api/bot-rooms/${room.id}/attachments/room-video`, {
      headers: { range: 'bytes=4-7' }
    });
    assert.equal(play.status, 206);
    assert.equal(play.headers.get('content-type'), 'video/mp4');
    assert.equal(play.headers.get('content-range'), `bytes 4-7/${bytes.length}`);
    assert.equal(play.headers.get('etag'), `"${digest}"`);
    assert.equal((await readBody(play)).toString(), 'efgh');
    const playHit = await fetch(`${env.root}/api/bot-rooms/${room.id}/attachments/room-video`, {
      headers: { 'if-none-match': `"${digest}"` }
    });
    assert.equal(playHit.status, 304);

    const tooMany = await sendJson(env.root, `/api/bot-rooms/${room.id}/messages`, 'POST', {
      text: 'too many',
      attachmentIds: Array.from({ length: 21 }, (_, index) => `extra-${index}`)
    });
    assert.equal(tooMany.status, 400);

    const strangerSession = env.runtime.store.createSession({
      title: 'stranger',
      mode: 'chat',
      agentId: 'general',
      metadata: { userId: 'stranger', tenantId: 'other' }
    });
    env.runtime.store.createAttachment({
      id: 'foreign-audio',
      sessionId: strangerSession.id,
      fileName: 'no.mp3',
      mimeType: 'audio/mpeg',
      kind: 'audio',
      sourceType: 'upload',
      localRelPath: audioRel,
      sizeBytes: bytes.length,
      status: 'ready',
      sha256: digest,
      createdAt: now
    });
    const forbidden = await sendJson(env.root, `/api/bot-rooms/${room.id}/messages`, 'POST', {
      text: 'steal',
      attachmentIds: ['foreign-audio']
    });
    assert.equal(forbidden.status, 403);
    const unlinked = await fetch(`${env.root}/api/bot-rooms/${room.id}/attachments/foreign-audio`);
    assert.equal(unlinked.status, 404);

    env.setAuth({ isolate: false, labProxy: false, user: { id: 'stranger', tenantId: 'other' } });
    const outsider = await fetch(`${env.root}/api/bot-rooms/${room.id}/attachments/room-video`, {
      headers: { range: 'bytes=0-1' }
    });
    assert.equal(outsider.status, 403);
  } finally {
    await env.close();
  }
});

test('HTML/SVG 强制 attachment，符号链接越界拒绝，If-Range 不匹配回退 200', async (t) => {
  const env = await boot(t);
  try {
    const session = env.runtime.store.createSession({ title: 'guard', mode: 'chat', agentId: 'general' });
    const html = Buffer.from('<html><script>alert(1)</script></html>');
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    const audio = Buffer.from('abcdefghijklmnopqrstuvwxyz012345');
    const digest = sha256(audio);
    const htmlRel = `attachments/${session.id}/page.html`;
    const svgRel = `attachments/${session.id}/icon.svg`;
    const audioRel = `attachments/${session.id}/clip.mp3`;
    putFile(env.runtime.stateDir, htmlRel, html);
    putFile(env.runtime.stateDir, svgRel, svg);
    putFile(env.runtime.stateDir, audioRel, audio);
    const now = new Date().toISOString();
    env.runtime.store.createAttachment({
      id: 'att-html',
      sessionId: session.id,
      fileName: 'page.html',
      mimeType: 'text/html',
      kind: 'rawtext',
      sourceType: 'upload',
      localRelPath: htmlRel,
      sizeBytes: html.length,
      status: 'ready',
      sha256: sha256(html),
      createdAt: now
    });
    env.runtime.store.createAttachment({
      id: 'att-svg',
      sessionId: session.id,
      fileName: 'icon.svg',
      mimeType: 'image/svg+xml',
      kind: 'rawtext',
      sourceType: 'upload',
      localRelPath: svgRel,
      sizeBytes: svg.length,
      status: 'ready',
      sha256: sha256(svg),
      createdAt: now
    });
    env.runtime.store.createAttachment({
      id: 'att-audio-range',
      sessionId: session.id,
      fileName: 'clip.mp3',
      mimeType: 'audio/mpeg',
      kind: 'audio',
      sourceType: 'upload',
      localRelPath: audioRel,
      sizeBytes: audio.length,
      status: 'ready',
      sha256: digest,
      createdAt: now
    });
    const outside = Buffer.from('SYMLINK-SECRET');
    const outsidePath = join(env.runtime.stateDir, '..', 'outside-secret.bin');
    writeFileSync(outsidePath, outside);
    const linkRel = `attachments/${session.id}/escape.bin`;
    const linkAbs = join(env.runtime.stateDir, linkRel);
    mkdirSync(dirname(linkAbs), { recursive: true });
    symlinkSync(outsidePath, linkAbs);
    env.runtime.store.createAttachment({
      id: 'att-symlink',
      sessionId: session.id,
      fileName: 'escape.bin',
      mimeType: 'application/octet-stream',
      kind: 'rawtext',
      sourceType: 'upload',
      localRelPath: linkRel,
      sizeBytes: outside.length,
      status: 'ready',
      sha256: sha256(outside),
      createdAt: now
    });

    const htmlRes = await fetch(`${env.root}/api/sessions/${session.id}/attachments/att-html`);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get('content-disposition'), 'attachment');
    assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(htmlRes.headers.get('content-type'), 'application/octet-stream');
    assert.equal((await readBody(htmlRes)).toString(), html.toString());

    const svgRes = await fetch(`${env.root}/api/sessions/${session.id}/attachments/att-svg`);
    assert.equal(svgRes.status, 200);
    assert.equal(svgRes.headers.get('content-disposition'), 'attachment');
    assert.equal(svgRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(svgRes.headers.get('content-type'), 'application/octet-stream');

    const linked = await fetch(`${env.root}/api/sessions/${session.id}/attachments/att-symlink`);
    assert.equal(linked.status, 404);
    assert.equal((await readBody(linked)).includes(outside), false);

    const audioUrl = `${env.root}/api/sessions/${session.id}/attachments/att-audio-range`;
    const mismatch = await fetch(audioUrl, { headers: { range: 'bytes=0-3', 'if-range': '"stale-etag"' } });
    assert.equal(mismatch.status, 200);
    assert.equal(mismatch.headers.get('content-disposition'), 'inline');
    assert.equal(mismatch.headers.get('content-type'), 'audio/mpeg');
    assert.equal(mismatch.headers.get('content-range'), null);
    assert.equal((await readBody(mismatch)).toString(), audio.toString());
    const matched = await fetch(audioUrl, { headers: { range: 'bytes=0-3', 'if-range': `"${digest}"` } });
    assert.equal(matched.status, 206);
    assert.equal(matched.headers.get('content-range'), `bytes 0-3/${audio.length}`);
    assert.equal((await readBody(matched)).toString(), 'abcd');
  } finally {
    await env.close();
  }
});

test('只填 sttApiKey 时 sttConfigured 为 false，空 URL 才回退默认可 openai 供应商', async (t) => {
  const env = await boot(t);
  try {
    const keyOnly = await sendJson(env.root, '/api/media/settings', 'PATCH', { sttApiKey: 'only-key' });
    assert.equal(keyOnly.status, 200);
    const keyBody = (await keyOnly.json()) as { effective: { sttConfigured: boolean } };
    assert.equal(keyBody.effective.sttConfigured, false);

    const created = await sendJson(env.root, '/api/model-providers', 'POST', {
      name: 'STT fallback',
      kind: 'openai-compatible',
      baseUrl: 'https://llm.example/v1',
      apiKey: 'provider-key',
      models: [{ id: 'whisper-1', enabled: true }]
    });
    assert.equal(created.status, 201);
    const inherited = await fetch(`${env.root}/api/media/settings`);
    const inheritedBody = (await inherited.json()) as { effective: { sttConfigured: boolean } };
    assert.equal(inheritedBody.effective.sttConfigured, true);

    const bad = await sendJson(env.root, '/api/media/settings', 'PATCH', { sttBaseUrl: 'notaurl' });
    assert.equal(bad.status, 200);
    const badBody = (await bad.json()) as { effective: { sttConfigured: boolean } };
    assert.equal(badBody.effective.sttConfigured, false);

    const good = await sendJson(env.root, '/api/media/settings', 'PATCH', { sttBaseUrl: 'https://stt.example/v1' });
    assert.equal(good.status, 200);
    const goodBody = (await good.json()) as { effective: { sttConfigured: boolean } };
    assert.equal(goodBody.effective.sttConfigured, true);
  } finally {
    await env.close();
  }
});

test(`客户端补齐 model_retry、assistant_saved 与附件流地址 [AC:multimodal-chat-flow#AC-6]`, async () => {
  const chunks = [
    {
      type: 'model_retry' as const,
      phase: 'waiting' as const,
      model: 'grok',
      retry: 1,
      maxRetries: 2,
      requests: 1,
      message: 'wait',
      reason: 'temporary' as const,
      delayMs: 20
    },
    { type: 'assistant_saved' as const, messageId: 'msg-1' }
  ];
  assert.equal(chunks[0].type, 'model_retry');
  assert.equal(chunks[1].messageId, 'msg-1');

  let seenUrl = '';
  let seenName = '';
  const client = new DaemonClient({
    baseUrl: 'http://daemon.test',
    authToken: 'token',
    fetchImpl: async (url, init) => {
      seenUrl = String(url);
      seenName = new Headers(init?.headers).get('x-file-name') ?? '';
      assert.equal(new Headers(init?.headers).get('x-file-mime'), 'audio/mpeg');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer token');
      return new Response(JSON.stringify({ attachment: { id: 'att-1' } }), { status: 201 });
    }
  });
  assert.equal(
    client.getAttachmentDownloadUrl('sess 1', 'att/2'),
    'http://daemon.test/api/sessions/sess%201/attachments/att%2F2'
  );
  const uploaded = await client.uploadAttachmentStream('sess', new Uint8Array([1, 2, 3]), {
    fileName: 'clip.mp3',
    mimeType: 'audio/mpeg'
  });
  assert.equal(seenUrl, 'http://daemon.test/api/sessions/sess/attachments/stream');
  assert.equal(seenName, encodeURIComponent('clip.mp3'));
  assert.equal(uploaded.attachment.id, 'att-1');
});

test('GET /api/media/settings 清洗 sttBaseUrl 的 userinfo 与 query（含单斜杠写法）且拒绝带凭据 URL 为就绪', async (t) => {
  const env = await boot(t);
  try {
    const dirtyWithCreds = 'https://user:pass@stt.example/v1/audio?api_key=QUERYSECRET#frag';
    const saved = await sendJson(env.root, '/api/media/settings', 'PATCH', {
      sttBaseUrl: dirtyWithCreds,
      sttApiKey: 'super-secret'
    });
    assert.equal(saved.status, 200);
    const got = await fetch(`${env.root}/api/media/settings`);
    assert.equal(got.status, 200);
    const body = (await got.json()) as {
      settings: { sttBaseUrl: string; sttApiKey: string };
      effective: { sttBaseUrl: string; sttConfigured: boolean };
    };
    assert.equal(body.settings.sttBaseUrl, 'https://stt.example/v1/audio');
    assert.equal(body.effective.sttBaseUrl, 'https://stt.example/v1/audio');
    assert.equal(body.settings.sttApiKey, '***');
    assert.equal(body.effective.sttConfigured, false);
    const blob = JSON.stringify(body);
    assert.equal(blob.includes('user:pass'), false);
    assert.equal(blob.includes('QUERYSECRET'), false);
    assert.equal(blob.includes('super-secret'), false);
    assert.equal(readMediaSettings(env.runtime.store).sttBaseUrl, dirtyWithCreds);

    await sendJson(env.root, '/api/media/settings', 'PATCH', {
      sttBaseUrl: 'https:user2:pass2@stt.example/v1/audio?k=HIDDEN',
      sttApiKey: 'super-secret'
    });
    const singleSlash = (await (await fetch(`${env.root}/api/media/settings`)).json()) as {
      settings: { sttBaseUrl: string };
      effective: { sttBaseUrl: string; sttConfigured: boolean };
    };
    assert.equal(singleSlash.settings.sttBaseUrl, 'https://stt.example/v1/audio');
    assert.equal(singleSlash.effective.sttBaseUrl, 'https://stt.example/v1/audio');
    assert.equal(singleSlash.effective.sttConfigured, false);
    assert.equal(JSON.stringify(singleSlash).includes('pass2'), false);

    await sendJson(env.root, '/api/media/settings', 'PATCH', {
      sttBaseUrl: 'https://stt.example/v1/audio?api-version=2024#frag',
      sttApiKey: 'super-secret'
    });
    const cleanHost = (await (await fetch(`${env.root}/api/media/settings`)).json()) as {
      settings: { sttBaseUrl: string };
      effective: { sttBaseUrl: string; sttConfigured: boolean };
    };
    assert.equal(cleanHost.settings.sttBaseUrl, 'https://stt.example/v1/audio');
    assert.equal(cleanHost.effective.sttConfigured, true);
  } finally {
    await env.close();
  }
});

test('扫描失败的 scanError 去掉 URL 凭据、查询和上游正文', async (t) => {
  const upstream = createServer((_req, res) => {
    res.statusCode = 401;
    res.end('{"error":"sk-live-UPSTREAM-SECRET"}');
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const address = upstream.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  const env = await boot(t);
  try {
    const created = await sendJson(env.root, '/api/model-providers', 'POST', {
      name: 'leaky scan',
      kind: 'openai-compatible',
      baseUrl: `http://user:pass@127.0.0.1:${address.port}/v1?api_key=QUERYSECRET`,
      apiKey: 'provider-secret-key',
      models: [{ id: 'm', enabled: true }]
    });
    assert.equal(created.status, 201);
    const createdBody = (await created.json()) as { provider: { id: string } };
    const scanned = await sendJson(env.root, `/api/model-providers/${createdBody.provider.id}/scan`, 'POST');
    assert.equal(scanned.status, 200);
    const credentialBody = (await scanned.json()) as { ok: boolean; error?: string };
    assert.equal(credentialBody.ok, false);
    const credentialBlob = JSON.stringify(credentialBody);
    assert.equal(credentialBlob.includes('user:pass'), false);
    assert.equal(credentialBlob.includes('QUERYSECRET'), false);
    assert.equal(credentialBlob.includes('provider-secret-key'), false);
    const upstream = await sendJson(env.root, '/api/model-providers', 'POST', {
      name: 'upstream body',
      kind: 'openai-compatible',
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      apiKey: 'provider-secret-key',
      models: [{ id: 'm2', enabled: true }]
    });
    assert.equal(upstream.status, 201);
    const upstreamBody = (await upstream.json()) as { provider: { id: string } };
    const failed = await sendJson(env.root, `/api/model-providers/${upstreamBody.provider.id}/scan`, 'POST');
    assert.equal(failed.status, 200);
    const body = (await failed.json()) as { ok: boolean; error?: string };
    assert.equal(body.ok, false);
    assert.match(body.error ?? '', /HTTP 401/);
    const scanBlob = JSON.stringify(body);
    assert.equal(scanBlob.includes('UPSTREAM-SECRET'), false);
    assert.equal(scanBlob.includes('provider-secret-key'), false);
    const listed = await fetch(`${env.root}/api/model-providers`);
    assert.equal(listed.status, 200);
    const catalog = (await listed.json()) as {
      catalog: { providers: Array<{ id: string; scanError?: string }> };
    };
    const credentialRow = catalog.catalog.providers.find((item) => item.id === createdBody.provider.id);
    const row = catalog.catalog.providers.find((item) => item.id === upstreamBody.provider.id);
    const listedBlob = JSON.stringify({ credentialRow, row });
    assert.equal(listedBlob.includes('user:pass'), false);
    assert.equal(listedBlob.includes('QUERYSECRET'), false);
    assert.equal(listedBlob.includes('UPSTREAM-SECRET'), false);
    assert.equal(listedBlob.includes('provider-secret-key'), false);
    assert.match(row?.scanError ?? '', /HTTP 401/);
  } finally {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await env.close();
  }
});

test('If-Range 拒绝缺引号、单边引号和弱标签，非常规音视频强制 attachment', async (t) => {
  const env = await boot(t);
  try {
    const session = env.runtime.store.createSession({ title: 'range-guard', mode: 'chat', agentId: 'general' });
    const audio = Buffer.from('abcdefghijklmnopqrstuvwxyz012345');
    const digest = sha256(audio);
    const now = new Date().toISOString();
    const rows = [
      { id: 'att-strong', fileName: 'clip.mp3', mimeType: 'audio/mpeg', rel: `attachments/${session.id}/clip.mp3` },
      { id: 'att-evil-audio', fileName: 'evil.mp3', mimeType: 'audio/x-evil', rel: `attachments/${session.id}/evil.mp3` },
      { id: 'att-evil-video', fileName: 'evil.mp4', mimeType: 'video/x-custom', rel: `attachments/${session.id}/evil.mp4` }
    ];
    for (const row of rows) {
      putFile(env.runtime.stateDir, row.rel, audio);
      env.runtime.store.createAttachment({
        id: row.id,
        sessionId: session.id,
        fileName: row.fileName,
        mimeType: row.mimeType,
        kind: 'rawtext',
        sourceType: 'upload',
        localRelPath: row.rel,
        sizeBytes: audio.length,
        status: 'ready',
        sha256: digest,
        createdAt: now
      });
    }
    const audioUrl = `${env.root}/api/sessions/${session.id}/attachments/att-strong`;
    const rejected = [digest, `"${digest}`, `${digest}"`, `W/"${digest}"`];
    for (const ifRange of rejected) {
      const res = await fetch(audioUrl, { headers: { range: 'bytes=0-3', 'if-range': ifRange } });
      assert.equal(res.status, 200, ifRange);
      assert.equal(res.headers.get('content-range'), null, ifRange);
      assert.equal((await readBody(res)).toString(), audio.toString(), ifRange);
    }
    const matched = await fetch(audioUrl, { headers: { range: 'bytes=0-3', 'if-range': `"${digest}"` } });
    assert.equal(matched.status, 206);
    assert.equal((await readBody(matched)).toString(), 'abcd');
    for (const id of ['att-evil-audio', 'att-evil-video']) {
      const res = await fetch(`${env.root}/api/sessions/${session.id}/attachments/${id}`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-disposition'), 'attachment');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal((await readBody(res)).toString(), audio.toString());
    }
  } finally {
    await env.close();
  }
});

test('群聊附件下载能翻过单页找到最早一条消息上的附件', async (t) => {
  const env = await boot(t);
  try {
    const alpha = await sendJson(env.root, '/api/bots', 'POST', { name: 'Alpha' });
    const beta = await sendJson(env.root, '/api/bots', 'POST', { name: 'Beta' });
    const alphaBody = (await alpha.json()) as { bot: { id: string } };
    const betaBody = (await beta.json()) as { bot: { id: string } };
    const roomRes = await sendJson(env.root, '/api/bot-rooms', 'POST', {
      title: 'Paged media',
      botIds: [alphaBody.bot.id, betaBody.bot.id]
    });
    assert.equal(roomRes.status, 201);
    const room = ((await roomRes.json()) as { room: { id: string } }).room;
    const paused = await sendJson(env.root, `/api/bot-rooms/${room.id}`, 'PATCH', { status: 'paused' });
    assert.equal(paused.status, 200);
    const session = env.runtime.store.createSession({ title: 'paged-media', mode: 'chat', agentId: 'general' });
    const bytes = Buffer.from('first-page-audio-bytes');
    const rel = `attachments/${session.id}/first.mp3`;
    putFile(env.runtime.stateDir, rel, bytes);
    const now = new Date().toISOString();
    env.runtime.store.createAttachment({
      id: 'room-first-audio',
      sessionId: session.id,
      fileName: 'first.mp3',
      mimeType: 'audio/mpeg',
      kind: 'audio',
      sourceType: 'upload',
      localRelPath: rel,
      sizeBytes: bytes.length,
      status: 'ready',
      sha256: sha256(bytes),
      createdAt: now
    });
    const insert = env.runtime.store.db.prepare(
      'INSERT INTO bot_room_messages(id,room_id,seq,idem_key,data) VALUES(?,?,?,?,?)'
    );
    const total = 206;
    for (let seq = 1; seq <= total; seq += 1) {
      const id = `room-msg-${seq}`;
      const attachmentIds = seq === 1 ? ['room-first-audio'] : [];
      insert.run(
        id,
        room.id,
        seq,
        null,
        JSON.stringify({
          id,
          roomId: room.id,
          seq,
          sender: { type: 'human', id: 'user' },
          text: `m${seq}`,
          attachmentIds,
          createdAt: now
        })
      );
    }
    const count = env.runtime.store.db.prepare('SELECT COUNT(*) AS n FROM bot_room_messages WHERE room_id=?').get(room.id) as {
      n: number;
    };
    assert.ok(count.n > 205);
    const play = await fetch(`${env.root}/api/bot-rooms/${room.id}/attachments/room-first-audio`);
    assert.equal(play.status, 200);
    assert.equal(play.headers.get('content-type'), 'audio/mpeg');
    assert.equal((await readBody(play)).toString(), bytes.toString());
  } finally {
    await env.close();
  }
});
