import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTempDir } from './helpers/create-temp-dir.mjs';
import { withoutChildV8Coverage } from './helpers/uninstrumented-child-env.mjs';
import { sanitizeScriptEnv } from '../spawn-utils.mjs';
import {
  allocateLoopbackPort,
  createBlueGreenProxy,
  isBlueGreenEnabled,
  parseSlotPorts,
  resolveStopChildGraceMs,
} from '../lib/supervisor-proxy.mjs';
import {
  isBlueGreenEnabled as supervisorIsBlueGreenEnabled,
  resolveStopChildGraceMs as supervisorResolveStopChildGraceMs,
  stopChild,
  waitForReadiness,
} from '../supervisor.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const supervisorPath = join(repoRoot, 'scripts', 'supervisor.mjs');

async function waitForCondition(predicate, timeoutMs = 1500, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(intervalMs);
  }
  return Boolean(await predicate());
}

async function listenHttpServer(t, requestHandler, upgradeHandler) {
  const sockets = new Set();
  const server = http.createServer(requestHandler);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  if (upgradeHandler) {
    server.on('upgrade', (req, socket, head) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      upgradeHandler(req, socket, head);
    });
  }
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
    for (const sock of sockets) sock.destroy();
    await new Promise((resolve) => server.close(() => resolve()));
  };
  t.after(close);
  const { port } = server.address();
  return { server, host: '127.0.0.1', port, baseUrl: `http://127.0.0.1:${port}`, close };
}

async function getClosedLoopbackPort() {
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function startProxy(t, { getTarget, onProxyError }) {
  const proxy = createBlueGreenProxy({
    host: '127.0.0.1',
    port: 0,
    getTarget,
    onProxyError,
  });
  await proxy.listen();
  let closed = false;
  const close = async (forceAfterMs = 200) => {
    if (closed) return;
    closed = true;
    await proxy.close(forceAfterMs);
  };
  t.after(() => close(200));
  const addr = proxy.address();
  assert.ok(addr && typeof addr.port === 'number' && addr.port > 0, 'proxy must bind an ephemeral port');
  return { proxy, port: addr.port, baseUrl: `http://127.0.0.1:${addr.port}`, close };
}

function sendHttpRequest({ port, method = 'GET', path = '/', headers = {}, chunks = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        agent: false,
        headers: { connection: 'close', ...headers },
      },
      (res) => {
        const parts = [];
        res.on('data', (chunk) => parts.push(chunk));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(parts).toString('utf8'),
          });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    if (Array.isArray(chunks)) {
      (async () => {
        for (let i = 0; i < chunks.length; i += 1) {
          if (i > 0) await sleep(10);
          req.write(chunks[i]);
        }
        req.end();
      })().catch((err) => {
        req.destroy(err);
        reject(err);
      });
    } else {
      req.end();
    }
  });
}

function openRawTcp(t, port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    t.after(() => {
      if (!socket.destroyed) socket.destroy();
    });
    const onError = (err) => {
      socket.removeListener('connect', onConnect);
      reject(err);
    };
    const onConnect = () => {
      socket.removeListener('error', onError);
      resolve(socket);
    };
    socket.once('error', onError);
    socket.once('connect', onConnect);
  });
}

function createBufferWaiter(socket) {
  let buf = Buffer.alloc(0);
  let ended = false;
  let socketError = null;
  const waiters = [];

  const flush = () => {
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const waiter = waiters[i];
      if (waiter.predicate(buf, ended)) {
        waiters.splice(i, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(buf);
      } else if (ended || socketError) {
        waiters.splice(i, 1);
        clearTimeout(waiter.timer);
        waiter.reject(
          socketError ??
            new Error(`socket closed before condition was met (received=${JSON.stringify(buf.toString('utf8'))})`),
        );
      }
    }
  };

  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    flush();
  });
  socket.on('end', () => {
    ended = true;
    flush();
  });
  socket.on('close', () => {
    ended = true;
    flush();
  });
  socket.on('error', (err) => {
    socketError = err;
    flush();
  });

  return {
    get buffer() {
      return buf;
    },
    waitUntil(predicate, label, timeoutMs = 2000) {
      if (predicate(buf, ended)) return Promise.resolve(buf);
      if (ended || socketError) {
        return Promise.reject(
          socketError ?? new Error(`socket already closed before ${label} (received=${JSON.stringify(buf.toString('utf8'))})`),
        );
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === resolve);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`timed out waiting for ${label} (received=${JSON.stringify(buf.toString('utf8'))})`));
        }, timeoutMs);
        waiters.push({ predicate, resolve, reject, timer });
      });
    },
    waitForClose(timeoutMs = 2000) {
      return this.waitUntil((_, isEnded) => isEnded, 'socket close', timeoutMs);
    },
  };
}

async function spawnReadyFixture(t, scriptPath) {
  const child = spawn(process.execPath, [scriptPath], {
    env: withoutChildV8Coverage(sanitizeScriptEnv()),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already exited */
      }
    }
    await closed;
  });

  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`fixture did not emit READY in time\nstdout=${stdout}\nstderr=${stderr}`));
    }, 3000);
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.off('exit', onExit);
      child.off('error', onError);
    };
    const onData = (chunk) => {
      stdout += chunk.toString('utf8');
      if (stdout.includes('READY')) {
        cleanup();
        resolve();
      }
    };
    const onExit = (code, signal) => {
      cleanup();
      reject(new Error(`fixture exited before READY (code=${code}, signal=${signal})\nstderr=${stderr}`));
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    child.stdout.on('data', onData);
    child.once('exit', onExit);
    child.once('error', onError);
  });

  return { child, closed, getStderr: () => stderr };
}

describe('supervisor blue-green proxy and lifecycle unit tests', { concurrency: true }, () => {
  test('HTTP forwarding preserves headers and streams JSON bodies, returning 503 when target is null and 502 on upstream refusal [AC:daemon-blue-green-phase2a#AC-1]', async (t) => {
    const slotA = await listenHttpServer(t, (req, res) => {
      const bodyChunks = [];
      req.on('data', (chunk) => bodyChunks.push(chunk));
      req.on('end', () => {
        const rawBody = Buffer.concat(bodyChunks).toString('utf8');
        const parsedBody = rawBody ? JSON.parse(rawBody) : null;
        const status = req.method === 'POST' ? 201 : 200;
        res.writeHead(status, {
          'content-type': 'application/json',
          'x-upstream-slot': 'A',
        });
        res.end(
          JSON.stringify({
            slot: 'A',
            method: req.method,
            url: req.url,
            host: req.headers.host ?? null,
            authorization: req.headers.authorization ?? null,
            lastEventId: req.headers['last-event-id'] ?? null,
            xForwardedFor: req.headers['x-forwarded-for'] ?? null,
            contentType: req.headers['content-type'] ?? null,
            body: parsedBody,
          }),
        );
      });
    });

    let activeTarget = { host: slotA.host, port: slotA.port };
    const proxyErrors = [];
    const { proxy, port } = await startProxy(t, {
      getTarget: () => activeTarget,
      onProxyError: (err) => proxyErrors.push(err),
    });

    const getRes = await sendHttpRequest({
      port,
      method: 'GET',
      path: '/api/sessions?limit=5',
      headers: {
        host: 'lab.local:27070',
        authorization: 'Bearer secret-token-123',
        'last-event-id': 'evt-42',
        'x-forwarded-for': '198.51.100.7',
      },
    });
    assert.equal(getRes.statusCode, 200);
    assert.equal(getRes.headers['x-upstream-slot'], 'A');
    const getPayload = JSON.parse(getRes.body);
    assert.equal(getPayload.slot, 'A');
    assert.equal(getPayload.method, 'GET');
    assert.equal(getPayload.url, '/api/sessions?limit=5');
    assert.equal(getPayload.host, 'lab.local:27070');
    assert.equal(getPayload.authorization, 'Bearer secret-token-123');
    assert.equal(getPayload.lastEventId, 'evt-42');
    assert.equal(typeof getPayload.xForwardedFor, 'string');
    assert.ok(
      getPayload.xForwardedFor.includes('198.51.100.7'),
      `expected x-forwarded-for to preserve client IP, got ${getPayload.xForwardedFor}`,
    );

    const postObject = {
      sessionId: 'sess_stream_1',
      message: 'hello streamed json payload',
      items: [1, 2, 3],
    };
    const serialized = JSON.stringify(postObject);
    const postRes = await sendHttpRequest({
      port,
      method: 'POST',
      path: '/api/chat/messages',
      headers: {
        host: 'lab.local:27070',
        authorization: 'Bearer post-token-999',
        'content-type': 'application/json',
      },
      chunks: [serialized.slice(0, 20), serialized.slice(20, 45), serialized.slice(45)],
    });
    assert.equal(postRes.statusCode, 201);
    assert.equal(postRes.headers['x-upstream-slot'], 'A');
    const postPayload = JSON.parse(postRes.body);
    assert.equal(postPayload.method, 'POST');
    assert.equal(postPayload.url, '/api/chat/messages');
    assert.equal(postPayload.authorization, 'Bearer post-token-999');
    assert.deepEqual(postPayload.body, postObject);

    activeTarget = null;
    const unavailableRes = await sendHttpRequest({ port, path: '/api/health' });
    assert.equal(unavailableRes.statusCode, 503);
    assert.equal(unavailableRes.headers['retry-after'], '1');
    assert.equal(JSON.parse(unavailableRes.body).error, 'daemon_unavailable');

    const deadPort = await getClosedLoopbackPort();
    activeTarget = { host: '127.0.0.1', port: deadPort };
    const badGatewayRes = await sendHttpRequest({ port, path: '/api/health' });
    assert.equal(badGatewayRes.statusCode, 502);
    assert.equal(JSON.parse(badGatewayRes.body).error, 'bad_gateway');
    assert.ok(proxyErrors.length >= 1, 'expected onProxyError to be invoked on upstream refusal');

    assert.equal(
      await waitForCondition(() => proxy.getActiveConnectionCount() === 0, 1500),
      true,
      `expected active connection count to return to 0, got ${proxy.getActiveConnectionCount()}`,
    );
  });

  test('SSE passes through zero-buffered including draining, atomic cutover keeps in-flight SSE on slot A while routing new HTTP to slot B, and client abort cleans up upstream [AC:daemon-blue-green-phase2a#AC-1]', async (t) => {
    const activeUpstreamStreams = new Set();
    let activeSseRes = null;
    let slotAWhoamiHits = 0;
    let resolveDisconnectStreamReady;
    const disconnectStreamReady = new Promise((resolve) => {
      resolveDisconnectStreamReady = resolve;
    });
    let upstreamDisconnected = false;
    let resolveUpstreamDisconnected;
    const upstreamDisconnectedPromise = new Promise((resolve) => {
      resolveUpstreamDisconnected = resolve;
    });

    const slotA = await listenHttpServer(t, (req, res) => {
      if (req.url === '/api/whoami') {
        slotAWhoamiHits += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ slot: 'A' }));
        return;
      }
      if (req.url === '/api/stream-cutover') {
        activeUpstreamStreams.add(res);
        res.once('close', () => activeUpstreamStreams.delete(res));
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        res.flushHeaders?.();
        activeSseRes = res;
        res.write('event: ready\ndata: {"slot":"A","seq":1}\n\n');
        return;
      }
      if (req.url === '/api/stream-abort') {
        activeUpstreamStreams.add(res);
        const markDisconnected = () => {
          activeUpstreamStreams.delete(res);
          if (!res.writableFinished && !upstreamDisconnected) {
            upstreamDisconnected = true;
            resolveUpstreamDisconnected();
          }
        };
        res.once('close', markDisconnected);
        req.socket.once('close', markDisconnected);
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        res.flushHeaders?.();
        res.write('event: open\ndata: {"slot":"A","seq":1}\n\n');
        resolveDisconnectStreamReady(res);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    t.after(() => {
      for (const streamRes of activeUpstreamStreams) {
        if (!streamRes.destroyed) streamRes.destroy();
      }
    });

    const slotB = await listenHttpServer(t, (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ slot: 'B', url: req.url }));
    });

    let activeTarget = { host: slotA.host, port: slotA.port };
    const { proxy, port } = await startProxy(t, {
      getTarget: () => activeTarget,
    });

    // Part 1: zero-buffered SSE + atomic target cutover A -> B + immediate draining delivery
    let sseReceived = '';
    let sseEnded = false;
    const sseReq = http.request({
      host: '127.0.0.1',
      port,
      method: 'GET',
      path: '/api/stream-cutover',
      agent: false,
      headers: { accept: 'text/event-stream' },
    });
    t.after(() => {
      if (!sseReq.destroyed) sseReq.destroy();
    });

    const sseResponse = await new Promise((resolve, reject) => {
      const onError = (err) => {
        sseReq.off('response', onResponse);
        reject(err);
      };
      const onResponse = (res) => {
        sseReq.off('error', onError);
        resolve(res);
      };
      sseReq.once('error', onError);
      sseReq.once('response', onResponse);
      sseReq.end();
    });
    assert.equal(sseResponse.statusCode, 200);
    assert.match(sseResponse.headers['content-type'] ?? '', /text\/event-stream/);

    let resolveSseEnded;
    const sseEndedPromise = new Promise((resolve) => {
      resolveSseEnded = resolve;
    });
    sseResponse.on('data', (chunk) => {
      sseReceived += chunk.toString('utf8');
    });
    sseResponse.once('end', () => {
      sseEnded = true;
      resolveSseEnded();
    });

    assert.equal(
      await waitForCondition(() => sseReceived.includes('event: ready'), 1500),
      true,
      `expected immediate SSE ready frame without buffering, got ${JSON.stringify(sseReceived)}`,
    );
    assert.equal(sseEnded, false, 'SSE stream must still be open when ready chunk arrives');
    assert.ok(proxy.getActiveConnectionCount() >= 1, 'active SSE stream must be counted');

    // Atomic cutover to slot B while slot A SSE remains open
    activeTarget = { host: slotB.host, port: slotB.port };
    const postCutoverResponses = await Promise.all(
      Array.from({ length: 5 }, (_, idx) => sendHttpRequest({ port, path: `/api/whoami?n=${idx}` })),
    );
    for (const res of postCutoverResponses) {
      assert.equal(res.statusCode, 200);
      assert.equal(JSON.parse(res.body).slot, 'B');
    }
    assert.equal(slotAWhoamiHits, 0, 'new HTTP requests after cutover must not hit slot A');

    // Slot A pushes event: draining before closing; client must receive it immediately while stream is still open
    assert.ok(activeSseRes, 'slot A SSE response handle must be active');
    activeSseRes.write('event: draining\ndata: {"reason":"blue_green_cutover","graceMs":5000}\n\n');
    assert.equal(
      await waitForCondition(() => sseReceived.includes('event: draining'), 1500),
      true,
      `expected immediate SSE draining event before stream end, got ${JSON.stringify(sseReceived)}`,
    );
    assert.equal(sseEnded, false, 'event: draining must flush before upstream ends the stream');

    activeSseRes.write('event: done\ndata: {"slot":"A"}\n\n');
    activeSseRes.end();
    await Promise.race([
      sseEndedPromise,
      sleep(1500).then(() => {
        throw new Error('timed out waiting for slot A SSE stream to end');
      }),
    ]);
    assert.match(sseReceived, /event: done/);
    assert.equal(
      await waitForCondition(() => proxy.getActiveConnectionCount() === 0, 1500),
      true,
      `expected 0 active connections after SSE ended, got ${proxy.getActiveConnectionCount()}`,
    );

    // Part 2: bidirectional client disconnect cleanup on an open SSE stream
    activeTarget = { host: slotA.host, port: slotA.port };
    let abortReceived = '';
    const abortReq = http.request({
      host: '127.0.0.1',
      port,
      method: 'GET',
      path: '/api/stream-abort',
      agent: false,
      headers: { accept: 'text/event-stream' },
    });
    abortReq.on('error', () => {
      /* expected when client destroys the request */
    });
    t.after(() => {
      if (!abortReq.destroyed) abortReq.destroy();
    });

    const abortResponse = await new Promise((resolve, reject) => {
      const onError = (err) => {
        abortReq.off('response', onResponse);
        reject(err);
      };
      const onResponse = (res) => {
        abortReq.off('error', onError);
        resolve(res);
      };
      abortReq.once('error', onError);
      abortReq.once('response', onResponse);
      abortReq.end();
    });
    abortResponse.on('error', () => {
      /* expected on abrupt client teardown */
    });
    abortResponse.on('data', (chunk) => {
      abortReceived += chunk.toString('utf8');
    });

    await disconnectStreamReady;
    assert.equal(
      await waitForCondition(() => abortReceived.includes('event: open'), 1500),
      true,
      'expected initial open frame before aborting client SSE',
    );
    assert.ok(proxy.getActiveConnectionCount() >= 1);
    assert.equal(upstreamDisconnected, false);

    abortReq.destroy();
    await Promise.race([
      upstreamDisconnectedPromise,
      sleep(1500).then(() => {
        throw new Error('aborting client SSE did not close upstream request on slot A in time');
      }),
    ]);
    assert.equal(upstreamDisconnected, true);
    assert.equal(
      await waitForCondition(() => proxy.getActiveConnectionCount() === 0, 1500),
      true,
      `expected active connection count to drop to 0 after client abort, got ${proxy.getActiveConnectionCount()}`,
    );
  });

  test('HTTP Upgrade / WebSocket tunnels headers, head bytes, and bidirectional frames, returning 503 on null target and 502 on unreachable upstream [AC:daemon-blue-green-phase2a#AC-1]', async (t) => {
    let seenUpgrade = null;
    let backendSocketClosed = false;
    let resolveBackendClosed;
    const backendClosedPromise = new Promise((resolve) => {
      resolveBackendClosed = resolve;
    });

    const wsBackend = await listenHttpServer(
      t,
      (_req, res) => {
        res.writeHead(426);
        res.end('upgrade required');
      },
      (req, socket, head) => {
        seenUpgrade = {
          url: req.url,
          upgrade: req.headers.upgrade,
          connection: req.headers.connection,
          secWebSocketKey: req.headers['sec-websocket-key'],
          authorization: req.headers.authorization,
        };
        socket.once('close', () => {
          backendSocketClosed = true;
          resolveBackendClosed();
        });
        socket.once('end', () => {
          if (!socket.destroyed) socket.end();
        });
        socket.on('error', () => {
          if (!socket.destroyed) socket.destroy();
        });
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\n' +
            'Upgrade: websocket\r\n' +
            'Connection: Upgrade\r\n' +
            'Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n' +
            '\r\n',
        );
        if (head && head.length > 0) {
          socket.write(head);
        }
        socket.on('data', (chunk) => {
          socket.write(chunk);
        });
      },
    );

    let activeTarget = { host: wsBackend.host, port: wsBackend.port };
    const { proxy, port } = await startProxy(t, {
      getTarget: () => activeTarget,
    });

    // 1. Successful 101 Upgrade with trailing initial head bytes and bidirectional echo
    const wsSocket = await openRawTcp(t, port);
    const wsWaiter = createBufferWaiter(wsSocket);
    const headPayload = 'HEAD-INITIAL-FRAME-001\n';
    wsSocket.write(
      `GET /ws?room=alpha HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
        `Sec-WebSocket-Version: 13\r\n` +
        `Authorization: Bearer ws-secret-token\r\n` +
        `\r\n` +
        headPayload,
    );

    const headerEndToken = Buffer.from('\r\n\r\n');
    const afterHandshake = await wsWaiter.waitUntil(
      (buf) => buf.includes(headerEndToken),
      '101 Switching Protocols headers',
    );
    const headerEndIdx = afterHandshake.indexOf(headerEndToken);
    const headerText = afterHandshake.subarray(0, headerEndIdx).toString('utf8');
    assert.match(headerText, /^HTTP\/1\.1 101 Switching Protocols/i);
    assert.match(headerText, /\bUpgrade:\s*websocket\b/i);

    assert.ok(seenUpgrade, 'backend must receive upgrade request');
    assert.equal(seenUpgrade.url, '/ws?room=alpha');
    assert.equal(String(seenUpgrade.upgrade).toLowerCase(), 'websocket');
    assert.ok(String(seenUpgrade.connection).toLowerCase().includes('upgrade'));
    assert.equal(seenUpgrade.secWebSocketKey, 'dGhlIHNhbXBsZSBub25jZQ==');
    assert.equal(seenUpgrade.authorization, 'Bearer ws-secret-token');

    await wsWaiter.waitUntil(
      (buf) => buf.subarray(headerEndIdx + 4).includes(Buffer.from(headPayload)),
      'echoed initial head bytes',
    );

    const secondFrame = Buffer.from('FRAME-TWO:hello-bidirectional\n');
    wsSocket.write(secondFrame);
    await wsWaiter.waitUntil(
      (buf) => buf.subarray(headerEndIdx + 4).includes(secondFrame),
      'echoed second text frame',
    );

    const binaryFrame = Buffer.from([0x82, 0x04, 0xde, 0xad, 0xbe, 0xef]);
    wsSocket.write(binaryFrame);
    await wsWaiter.waitUntil(
      (buf) => buf.subarray(headerEndIdx + 4).includes(binaryFrame),
      'echoed binary frame',
    );

    assert.ok(proxy.getActiveConnectionCount() >= 1, 'open WS tunnel must count as active connection');
    wsSocket.destroy();
    await Promise.race([
      backendClosedPromise,
      sleep(1500).then(() => {
        throw new Error('closing WS client did not tear down backend tunnel socket');
      }),
    ]);
    assert.equal(backendSocketClosed, true);
    assert.equal(
      await waitForCondition(() => proxy.getActiveConnectionCount() === 0, 1500),
      true,
      `expected active connection count 0 after WS close, got ${proxy.getActiveConnectionCount()}`,
    );

    // 2. 503 on Upgrade when getTarget() returns null
    activeTarget = null;
    const nullUpgradeSocket = await openRawTcp(t, port);
    const nullWaiter = createBufferWaiter(nullUpgradeSocket);
    nullUpgradeSocket.write(
      `GET /ws HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
        `Sec-WebSocket-Version: 13\r\n` +
        `\r\n`,
    );
    const nullRespBuf = await nullWaiter.waitUntil(
      (buf, isEnded) => buf.includes(headerEndToken) || (isEnded && buf.length > 0),
      '503 Upgrade response',
      2000,
    );
    assert.match(nullRespBuf.toString('utf8'), /^HTTP\/1\.1 503\b/);

    // 3. 502 on Upgrade when upstream is unreachable
    const deadPort = await getClosedLoopbackPort();
    activeTarget = { host: '127.0.0.1', port: deadPort };
    const deadUpgradeSocket = await openRawTcp(t, port);
    const deadWaiter = createBufferWaiter(deadUpgradeSocket);
    deadUpgradeSocket.write(
      `GET /ws HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
        `Sec-WebSocket-Version: 13\r\n` +
        `\r\n`,
    );
    const deadRespBuf = await deadWaiter.waitUntil(
      (buf, isEnded) => buf.includes(headerEndToken) || (isEnded && buf.length > 0),
      '502 Upgrade response',
      2000,
    );
    assert.match(deadRespBuf.toString('utf8'), /^HTTP\/1\.1 502\b/);

    assert.equal(
      await waitForCondition(() => proxy.getActiveConnectionCount() === 0, 1500),
      true,
      `expected 0 active connections after rejected upgrades, got ${proxy.getActiveConnectionCount()}`,
    );
  });

  test('waitForReadiness polls through 503 draining and 400 until 200 ready:true [AC:daemon-blue-green-phase2a#AC-2]', async (t) => {
    let readinessCalls = 0;
    let healthCalls = 0;
    const srv = await listenHttpServer(t, (req, res) => {
      if (req.url === '/api/readiness') {
        readinessCalls += 1;
        if (readinessCalls === 1) {
          res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          res.end(JSON.stringify({ ready: false, draining: true, shuttingDown: true }));
          return;
        }
        if (readinessCalls === 2) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ready: false, checks: { sqliteReadWrite: false } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ready: true, checks: { stateDirWritable: true, sqliteReadWrite: true } }));
        return;
      }
      if (req.url === '/api/health') {
        healthCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const ready = await waitForReadiness(srv.baseUrl, {
      timeoutMs: 3000,
      pollIntervalMs: 25,
    });
    assert.equal(ready, true);
    assert.ok(readinessCalls >= 3, `expected at least 3 readiness probes, got ${readinessCalls}`);
    assert.equal(healthCalls, 0, 'should not fall back to /api/health when /api/readiness returns 503/400/200');
  });

  test('waitForReadiness falls back to /api/health when /api/readiness returns 404, 401, or 403 [AC:daemon-blue-green-phase2a#AC-2]', async (t) => {
    for (const fallbackStatus of [404, 401, 403]) {
      const visited = [];
      const srv = await listenHttpServer(t, (req, res) => {
        visited.push(req.url);
        if (req.url === '/api/readiness') {
          res.writeHead(fallbackStatus, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: `status_${fallbackStatus}` }));
          return;
        }
        if (req.url === '/api/health') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(404);
        res.end();
      });

      const ready = await waitForReadiness(srv.baseUrl, {
        timeoutMs: 2500,
        pollIntervalMs: 25,
      });
      assert.equal(ready, true, `expected fallback to succeed on /api/readiness HTTP ${fallbackStatus}`);
      assert.ok(visited.includes('/api/readiness'), `expected /api/readiness probe for status ${fallbackStatus}`);
      assert.ok(visited.includes('/api/health'), `expected /api/health fallback for status ${fallbackStatus}`);
      await srv.close();
    }
  });

  test('waitForReadiness returns false immediately when candidate child exits early [AC:daemon-blue-green-phase2a#AC-2]', async (t) => {
    const srv = await listenHttpServer(t, (_req, res) => {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ready: false, draining: true }));
    });

    const child = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(1), 80);'], {
      env: withoutChildV8Coverage(sanitizeScriptEnv()),
      stdio: 'ignore',
    });
    const closed = once(child, 'close');
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already exited */
        }
      }
      await closed;
    });

    const startedAt = Date.now();
    const ready = await waitForReadiness(srv.baseUrl, {
      child,
      timeoutMs: 5000,
      pollIntervalMs: 25,
    });
    const elapsed = Date.now() - startedAt;

    assert.equal(ready, false);
    assert.ok(elapsed < 2500, `expected early abort on child exit instead of 5000ms timeout, elapsed=${elapsed}ms`);

    await closed;
    const secondStart = Date.now();
    const readyAfterExit = await waitForReadiness(srv.baseUrl, {
      child,
      timeoutMs: 5000,
      pollIntervalMs: 25,
    });
    assert.equal(readyAfterExit, false);
    assert.ok(Date.now() - secondStart < 500, 'already-exited child should abort readiness immediately');
  });

  test('waitForReadiness returns false on timeout when readiness stays 503 [AC:daemon-blue-green-phase2a#AC-2]', async (t) => {
    let probes = 0;
    const srv = await listenHttpServer(t, (req, res) => {
      if (req.url === '/api/readiness') probes += 1;
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ready: false, draining: true }));
    });

    const startedAt = Date.now();
    const ready = await waitForReadiness(srv.baseUrl, {
      timeoutMs: 400,
      pollIntervalMs: 25,
    });
    const elapsed = Date.now() - startedAt;

    assert.equal(ready, false);
    assert.ok(probes >= 1, `expected at least 1 readiness probe before timeout, got ${probes}`);
    assert.ok(elapsed >= 300, `expected readiness probe to wait near timeoutMs=400, elapsed=${elapsed}ms`);
    assert.ok(elapsed < 2500, `expected readiness timeout to stop promptly, elapsed=${elapsed}ms`);
  });

  test('resolveStopChildGraceMs, isBlueGreenEnabled, parseSlotPorts, and allocateLoopbackPort handle all env combinations safely [AC:daemon-blue-green-phase2a#AC-3]', async () => {
    // resolveStopChildGraceMs: never 2000ms, aligns with daemon grace + preDrain + 3000 headroom
    assert.equal(resolveStopChildGraceMs({}), 8000);
    assert.notEqual(resolveStopChildGraceMs({}), 2000);
    assert.equal(resolveStopChildGraceMs({ SUPERVISOR_SHUTDOWN_GRACE_MS: '400' }), 400);
    assert.equal(resolveStopChildGraceMs({}, 400), 400);
    assert.equal(resolveStopChildGraceMs({}, 15000), 15000);
    assert.equal(resolveStopChildGraceMs({ SUPERVISOR_SHUTDOWN_GRACE_MS: '15000' }), 15000);
    assert.equal(resolveStopChildGraceMs({ RAW_AGENT_SHUTDOWN_GRACE_MS: '25000' }), 28000);
    assert.equal(
      resolveStopChildGraceMs({
        RAW_AGENT_SHUTDOWN_GRACE_MS: '25000',
        RAW_AGENT_SHUTDOWN_PRE_DRAIN_MS: '5000',
      }),
      33000,
    );
    assert.equal(
      resolveStopChildGraceMs({
        RAW_AGENT_SHUTDOWN_GRACE_MS: '4000',
        SUPERVISOR_SHUTDOWN_GRACE_MS: '5000',
      }),
      7000,
    );
    assert.equal(resolveStopChildGraceMs({ RAW_AGENT_SHUTDOWN_GRACE_MS: '4000' }, 5000), 7000);
    assert.equal(resolveStopChildGraceMs({ RAW_AGENT_SHUTDOWN_GRACE_MS: '4000' }, 15000), 15000);
    assert.equal(resolveStopChildGraceMs({ RAW_AGENT_SHUTDOWN_PRE_DRAIN_MS: '5000' }), 13000);

    // Invalid / negative values fall back safely
    assert.equal(resolveStopChildGraceMs({ SUPERVISOR_SHUTDOWN_GRACE_MS: 'not-a-number' }), 8000);
    assert.equal(resolveStopChildGraceMs({ SUPERVISOR_SHUTDOWN_GRACE_MS: '-500' }), 8000);
    assert.equal(resolveStopChildGraceMs({ SUPERVISOR_SHUTDOWN_GRACE_MS: '' }), 8000);
    assert.equal(resolveStopChildGraceMs({ RAW_AGENT_SHUTDOWN_GRACE_MS: 'abc' }), 8000);
    assert.equal(resolveStopChildGraceMs({ RAW_AGENT_SHUTDOWN_GRACE_MS: '-1000' }), 8000);
    assert.equal(resolveStopChildGraceMs({ RAW_AGENT_SHUTDOWN_PRE_DRAIN_MS: '-200' }), 8000);
    assert.equal(resolveStopChildGraceMs({}, -100), 8000);
    assert.equal(resolveStopChildGraceMs({}, Number.NaN), 8000);

    // Re-exports from supervisor.mjs
    assert.equal(typeof supervisorResolveStopChildGraceMs, 'function');
    assert.equal(supervisorResolveStopChildGraceMs({}), 8000);
    assert.equal(
      supervisorResolveStopChildGraceMs({
        RAW_AGENT_SHUTDOWN_GRACE_MS: '25000',
        RAW_AGENT_SHUTDOWN_PRE_DRAIN_MS: '5000',
      }),
      33000,
    );

    // isBlueGreenEnabled
    assert.equal(isBlueGreenEnabled({}), true);
    for (const offValue of ['0', 'false', 'FALSE', 'False', 'no', 'NO', 'off', 'Off']) {
      assert.equal(
        isBlueGreenEnabled({ SUPERVISOR_BLUE_GREEN: offValue }),
        false,
        `SUPERVISOR_BLUE_GREEN=${offValue} should disable blue-green`,
      );
      assert.equal(
        isBlueGreenEnabled({ RAW_AGENT_SUPERVISOR_BLUE_GREEN: offValue }),
        false,
        `RAW_AGENT_SUPERVISOR_BLUE_GREEN=${offValue} should disable blue-green`,
      );
    }
    for (const onValue of ['1', 'true', 'TRUE', 'yes', 'on']) {
      assert.equal(
        isBlueGreenEnabled({ SUPERVISOR_BLUE_GREEN: onValue }),
        true,
        `SUPERVISOR_BLUE_GREEN=${onValue} should keep blue-green enabled`,
      );
      assert.equal(
        isBlueGreenEnabled({ RAW_AGENT_SUPERVISOR_BLUE_GREEN: onValue }),
        true,
        `RAW_AGENT_SUPERVISOR_BLUE_GREEN=${onValue} should keep blue-green enabled`,
      );
    }
    assert.equal(typeof supervisorIsBlueGreenEnabled, 'function');
    assert.equal(supervisorIsBlueGreenEnabled({}), true);
    assert.equal(supervisorIsBlueGreenEnabled({ SUPERVISOR_BLUE_GREEN: '0' }), false);
    assert.equal(supervisorIsBlueGreenEnabled({ RAW_AGENT_SUPERVISOR_BLUE_GREEN: 'off' }), false);

    // parseSlotPorts
    assert.equal(parseSlotPorts({}), null);
    assert.equal(parseSlotPorts({ SUPERVISOR_SLOT_PORTS: '' }), null);
    assert.equal(parseSlotPorts({ SUPERVISOR_SLOT_PORTS: '   ' }), null);
    assert.deepEqual(parseSlotPorts({ SUPERVISOR_SLOT_PORTS: '38071,38072' }), [38071, 38072]);
    assert.deepEqual(parseSlotPorts({ SUPERVISOR_SLOT_PORTS: ' 38071 , 38072 ' }), [38071, 38072]);
    assert.deepEqual(parseSlotPorts({ SUPERVISOR_SLOT_PORTS: '1,65535' }), [1, 65535]);
    assert.equal(parseSlotPorts({ SUPERVISOR_SLOT_PORTS: '38071,38071' }), null);
    assert.equal(parseSlotPorts({ SUPERVISOR_SLOT_PORTS: '0,38072' }), null);
    assert.equal(parseSlotPorts({ SUPERVISOR_SLOT_PORTS: '38071,65536' }), null);
    assert.equal(parseSlotPorts({ SUPERVISOR_SLOT_PORTS: '-1,38072' }), null);
    assert.equal(parseSlotPorts({ SUPERVISOR_SLOT_PORTS: '70000,70001' }), null);
    assert.equal(parseSlotPorts({ SUPERVISOR_SLOT_PORTS: '38071' }), null);
    assert.equal(parseSlotPorts({ SUPERVISOR_SLOT_PORTS: '38071,38072,38073' }), null);
    assert.equal(parseSlotPorts({ SUPERVISOR_SLOT_PORTS: 'abc,38072' }), null);
    assert.equal(parseSlotPorts({ SUPERVISOR_SLOT_PORTS: '38071,38072.5' }), null);
    assert.equal(parseSlotPorts({ SUPERVISOR_SLOT_PORTS: ',' }), null);

    // allocateLoopbackPort
    const port1 = await allocateLoopbackPort();
    assert.ok(Number.isInteger(port1) && port1 >= 1 && port1 <= 65535);
    const port2 = await allocateLoopbackPort(new Set([port1]));
    assert.ok(Number.isInteger(port2) && port2 >= 1 && port2 <= 65535);
    assert.notEqual(port2, port1);
    const excluded = [port1, port2];
    const port3 = await allocateLoopbackPort(excluded);
    assert.ok(Number.isInteger(port3) && port3 >= 1 && port3 <= 65535);
    assert.ok(!excluded.includes(port3), `expected allocated port ${port3} to avoid excluded ports ${excluded}`);
  });

  test('stopChild lets a child draining for 2200ms exit cleanly with code 0 instead of hard-killing at 2000ms [AC:daemon-blue-green-phase2a#AC-3]', async (t) => {
    const dir = createTempDir(t, 'stop-child');
    const markerFile = join(dir, 'clean-exit.txt');
    const scriptPath = join(dir, 'slow-drain-child.mjs');
    writeFileSync(
      scriptPath,
      [
        "import { writeFileSync } from 'node:fs';",
        `const marker = ${JSON.stringify(markerFile)};`,
        'const keepAlive = setInterval(() => {}, 10_000);',
        "process.on('SIGTERM', () => {",
        '  setTimeout(() => {',
        "    writeFileSync(marker, 'clean-exit', 'utf8');",
        '    clearInterval(keepAlive);',
        '    process.exit(0);',
        '  }, 2200);',
        '});',
        "process.stdout.write('READY\\n');",
        '',
      ].join('\n'),
      'utf8',
    );

    const { child } = await spawnReadyFixture(t, scriptPath);
    const startedAt = Date.now();
    const result = await stopChild(child, {
      env: { RAW_AGENT_SHUTDOWN_GRACE_MS: '3500' },
    });
    const elapsed = Date.now() - startedAt;

    assert.equal(result.code, 0);
    assert.equal(result.forced, false);
    assert.equal(result.signal, null);
    assert.equal(child.exitCode, 0);
    assert.equal(existsSync(markerFile), true, 'child must finish its 2200ms drain and write clean-exit marker');
    assert.equal(readFileSync(markerFile, 'utf8'), 'clean-exit');
    assert.ok(elapsed >= 2000, `expected child to run >2000ms graceful drain, elapsed=${elapsed}ms`);
    assert.ok(elapsed < 5500, `expected child to exit well before grace timeout, elapsed=${elapsed}ms`);
  });

  test('stopChild sends SIGKILL after graceMs when a stuck child ignores SIGTERM [AC:daemon-blue-green-phase2a#AC-3]', async (t) => {
    const dir = createTempDir(t, 'stop-child');
    const scriptPath = join(dir, 'stuck-child.mjs');
    writeFileSync(
      scriptPath,
      [
        'setInterval(() => {}, 10_000);',
        "process.on('SIGTERM', () => {",
        '  // Intentionally ignore SIGTERM to exercise SIGKILL fallback.',
        '});',
        "process.stdout.write('READY\\n');",
        '',
      ].join('\n'),
      'utf8',
    );

    const { child } = await spawnReadyFixture(t, scriptPath);
    const startedAt = Date.now();
    const result = await stopChild(child, { graceMs: 350 });
    const elapsed = Date.now() - startedAt;

    assert.equal(result.forced, true);
    assert.equal(result.signal, 'SIGKILL');
    assert.equal(child.signalCode, 'SIGKILL');
    assert.ok(elapsed >= 280, `expected SIGKILL to wait for ~350ms graceMs, elapsed=${elapsed}ms`);
    assert.ok(elapsed < 2500, `expected stuck child to be killed promptly after 350ms, elapsed=${elapsed}ms`);
  });

  test('supervisor SIGUSR2 blue-green cutover activates standby background via IPC after old slot exits, and rolls back failed candidate without disturbing active slot [AC:daemon-blue-green-phase2a#AC-1] [AC:daemon-blue-green-phase2a#AC-2]', async (t) => {
    const dir = createTempDir(t, 'supervisor-bg-cutover');
    const publicPort = await allocateLoopbackPort();
    const envFile = join(dir, 'test.env');
    const fixturePath = join(dir, 'bg-fixture.mjs');
    writeFileSync(
      envFile,
      `RAW_AGENT_DAEMON_HOST=127.0.0.1\nRAW_AGENT_DAEMON_PORT=${publicPort}\n`,
      'utf8',
    );
    writeFileSync(
      fixturePath,
      [
        "import http from 'node:http';",
        "import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';",
        `const dir = ${JSON.stringify(dir)};`,
        'const genFile = dir + "/gen.txt";',
        'const gen = Number(existsSync(genFile) ? readFileSync(genFile, "utf8").trim() : "0") + 1;',
        'writeFileSync(genFile, String(gen));',
        'const defer = process.env.RAW_AGENT_DEFER_BACKGROUND_TASKS === "1";',
        'let bgActive = !defer;',
        'const logEvent = (ev) => appendFileSync(dir + "/lifecycle.jsonl", JSON.stringify({ gen, pid: process.pid, ...ev }) + "\\n");',
        'logEvent({ event: "boot", port: Number(process.env.RAW_AGENT_DAEMON_PORT), defer });',
        'process.on("message", (msg) => {',
        '  if (msg && msg.type === "supervisor:activate-background") {',
        '    bgActive = true;',
        '    logEvent({ event: "bg_activated" });',
        '    process.send?.({ type: "supervisor:background-activated", ok: true });',
        '  }',
        '});',
        'process.on("SIGTERM", () => {',
        '  logEvent({ event: "sigterm" });',
        '  setTimeout(() => {',
        '    logEvent({ event: "exit" });',
        '    process.exit(0);',
        '  }, 80);',
        '});',
        'http.createServer((req, res) => {',
        '  if (req.url === "/api/readiness") {',
        '    if (gen === 3) {',
        '      res.writeHead(503, { "content-type": "application/json" });',
        '      res.end(JSON.stringify({ ready: false, reason: "forced_failure" }));',
        '      return;',
        '    }',
        '    res.writeHead(200, { "content-type": "application/json" });',
        '    res.end(JSON.stringify({ ready: true, backgroundTasksActive: bgActive, gen, pid: process.pid }));',
        '    return;',
        '  }',
        '  if (req.url === "/api/daemon/restart-request") {',
        '    res.writeHead(200, { "content-type": "application/json" });',
        '    res.end(JSON.stringify({ restartRequest: null }));',
        '    return;',
        '  }',
        '  res.writeHead(200, { "content-type": "application/json" });',
        '  res.end(JSON.stringify({ gen, pid: process.pid, slotPort: Number(process.env.RAW_AGENT_DAEMON_PORT), bgActive }));',
        '}).listen(Number(process.env.RAW_AGENT_DAEMON_PORT), "127.0.0.1");',
        '',
      ].join('\n'),
      'utf8',
    );

    const env = withoutChildV8Coverage(sanitizeScriptEnv());
    for (const key of Object.keys(env)) {
      if (key.startsWith('SUPERVISOR_')) delete env[key];
    }
    delete env.RAW_AGENT_DAEMON_HOST;
    delete env.RAW_AGENT_DAEMON_PORT;
    delete env.RAW_AGENT_AUTH_TOKEN;
    delete env.RAW_AGENT_SHUTDOWN_GRACE_MS;
    delete env.RAW_AGENT_SHUTDOWN_PRE_DRAIN_MS;
    delete env.pm_exec_path;
    env.SUPERVISOR_ENV_FILE = envFile;
    env.SUPERVISOR_DAEMON_ENTRY = fixturePath;
    env.SUPERVISOR_POLL_MS = '100';
    env.SUPERVISOR_READY_TIMEOUT_MS = '1200';

    let output = '';
    const sup = spawn(process.execPath, [supervisorPath], {
      cwd: repoRoot,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    sup.stdout.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });
    sup.stderr.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });
    const closed = once(sup, 'close');
    t.after(async () => {
      try {
        process.kill(-sup.pid, 'SIGKILL');
      } catch {
        /* exited */
      }
      await closed;
    });

    const fetchWhoami = async () => {
      try {
        const res = await sendHttpRequest({ port: publicPort, path: '/api/whoami' });
        return res.statusCode === 200 ? JSON.parse(res.body) : null;
      } catch {
        return null;
      }
    };

    let gen1 = null;
    assert.equal(
      await waitForCondition(async () => {
        gen1 = await fetchWhoami();
        return gen1?.gen === 1 && gen1.bgActive === true;
      }, 4000),
      true,
      `gen 1 never became reachable through proxy\n${output}`,
    );
    assert.notEqual(gen1.slotPort, publicPort, 'blue-green slot must listen on a separate loopback port');

    // Trigger hot cutover via SIGUSR2 while probing continuously
    let probing = true;
    const probeFailures = [];
    const probeLoop = (async () => {
      while (probing) {
        try {
          const res = await sendHttpRequest({ port: publicPort, path: '/api/whoami' });
          if (res.statusCode !== 200) probeFailures.push(`HTTP ${res.statusCode}`);
        } catch (err) {
          probeFailures.push(err.message);
        }
        await sleep(15);
      }
    })();

    process.kill(sup.pid, 'SIGUSR2');

    let gen2 = null;
    assert.equal(
      await waitForCondition(async () => {
        gen2 = await fetchWhoami();
        return gen2?.gen === 2 && gen2.bgActive === true;
      }, 4000),
      true,
      `gen 2 did not cut over and activate background tasks\n${output}`,
    );
    probing = false;
    await probeLoop;

    assert.deepEqual(probeFailures, [], `expected zero HTTP failures during cutover, saw ${JSON.stringify(probeFailures)}`);
    assert.notEqual(gen2.pid, gen1.pid);
    assert.notEqual(gen2.slotPort, gen1.slotPort);

    const events = () =>
      readFileSync(join(dir, 'lifecycle.jsonl'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    const gen1ExitIdx = events().findIndex((e) => e.gen === 1 && e.event === 'exit');
    const gen2BgIdx = events().findIndex((e) => e.gen === 2 && e.event === 'bg_activated');
    assert.ok(gen1ExitIdx >= 0 && gen2BgIdx > gen1ExitIdx, 'gen 2 background activation must happen strictly after gen 1 exits');
    assert.equal(events().find((e) => e.gen === 2 && e.event === 'boot')?.defer, true);

    // Trigger second SIGUSR2 where gen 3 stays 503 -> must roll back and keep gen 2 untouched
    process.kill(sup.pid, 'SIGUSR2');
    assert.equal(
      await waitForCondition(() => output.includes('rolling back'), 4000),
      true,
      `expected rollback log when gen 3 fails readiness\n${output}`,
    );
    const afterRollback = await fetchWhoami();
    assert.equal(afterRollback?.gen, 2);
    assert.equal(afterRollback?.pid, gen2.pid);
    assert.equal(
      events().some((e) => e.gen === 2 && e.event === 'sigterm'),
      false,
      'active slot gen 2 must never receive SIGTERM on failed candidate rollback',
    );
  });

  test('supervisor respects SUPERVISOR_BLUE_GREEN=0 legacy direct-spawn mode [AC:daemon-blue-green-phase2a#AC-1]', async (t) => {
    const dir = createTempDir(t, 'supervisor-legacy-mode');
    const publicPort = await allocateLoopbackPort();
    const envFile = join(dir, 'test.env');
    const fixturePath = join(dir, 'legacy-fixture.mjs');
    writeFileSync(
      envFile,
      `RAW_AGENT_DAEMON_HOST=127.0.0.1\nRAW_AGENT_DAEMON_PORT=${publicPort}\n`,
      'utf8',
    );
    writeFileSync(
      fixturePath,
      [
        "import http from 'node:http';",
        "process.on('SIGTERM', () => process.exit(0));",
        'http.createServer((req, res) => {',
        '  res.writeHead(200, { "content-type": "application/json" });',
        '  if (req.url === "/api/health") { res.end(JSON.stringify({ ok: true })); return; }',
        '  if (req.url === "/api/daemon/restart-request") { res.end(JSON.stringify({ restartRequest: null })); return; }',
        '  res.end(JSON.stringify({ directPort: Number(process.env.RAW_AGENT_DAEMON_PORT) }));',
        '}).listen(Number(process.env.RAW_AGENT_DAEMON_PORT), "127.0.0.1");',
        '',
      ].join('\n'),
      'utf8',
    );

    const env = withoutChildV8Coverage(sanitizeScriptEnv());
    for (const key of Object.keys(env)) {
      if (key.startsWith('SUPERVISOR_')) delete env[key];
    }
    delete env.RAW_AGENT_DAEMON_HOST;
    delete env.RAW_AGENT_DAEMON_PORT;
    delete env.RAW_AGENT_AUTH_TOKEN;
    delete env.pm_exec_path;
    env.SUPERVISOR_ENV_FILE = envFile;
    env.SUPERVISOR_DAEMON_ENTRY = fixturePath;
    env.SUPERVISOR_BLUE_GREEN = '0';
    env.SUPERVISOR_POLL_MS = '100';

    let output = '';
    const sup = spawn(process.execPath, [supervisorPath], {
      cwd: repoRoot,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    sup.stdout.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });
    sup.stderr.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });
    const closed = once(sup, 'close');
    t.after(async () => {
      try {
        process.kill(-sup.pid, 'SIGKILL');
      } catch {
        /* exited */
      }
      await closed;
    });

    let body = null;
    assert.equal(
      await waitForCondition(async () => {
        try {
          const res = await sendHttpRequest({ port: publicPort, path: '/api/info' });
          if (res.statusCode === 200) {
            body = JSON.parse(res.body);
            return true;
          }
        } catch {
          /* booting */
        }
        return false;
      }, 4000),
      true,
      `legacy direct daemon did not listen on public port\n${output}`,
    );
    assert.equal(body.directPort, publicPort);
    assert.match(output, /mode=legacy/);
  });

  test('proxy delivers early 401/413 on streaming POST, handles 204/304/HEAD, and supports graceful/forced close escalation [AC:daemon-blue-green-phase2a#AC-1]', async (t) => {
    let holdResolve = null;
    const upstream = await listenHttpServer(t, (req, res) => {
      if (req.url === '/api/early-reject') {
        // Immediately reject with 401 without draining the streaming request body (mirrors daemon auth.ts)
        res.writeHead(401, { 'content-type': 'application/json', connection: 'close' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
      if (req.url === '/api/no-content') {
        res.writeHead(204, { 'x-empty': 'yes' });
        res.end();
        return;
      }
      if (req.url === '/api/not-modified') {
        res.writeHead(304, { etag: '"v1"' });
        res.end();
        return;
      }
      if (req.method === 'HEAD' && req.url === '/api/head-check') {
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': '12' });
        res.end();
        return;
      }
      if (req.url === '/api/hold') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.flushHeaders?.();
        res.write('event: open\ndata: {}\n\n');
        holdResolve = () => res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const proxyErrors = [];
    const { proxy, port } = await startProxy(t, {
      getTarget: () => ({ host: upstream.host, port: upstream.port }),
      onProxyError: (err) => proxyErrors.push(err),
    });

    // 1. Early 401 while client is still streaming POST body chunks
    const earlyRes = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/api/early-reject',
          agent: false,
          headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
        },
        (res) => {
          const parts = [];
          res.on('data', (c) => parts.push(c));
          res.on('end', () => resolve({ statusCode: res.statusCode, body: Buffer.concat(parts).toString('utf8') }));
          res.on('error', reject);
        },
      );
      req.on('error', () => {
        /* write EPIPE after server closes socket is normal when server rejects early */
      });
      req.write('{"chunk":1,');
      setTimeout(() => {
        if (!req.destroyed) {
          req.write('"chunk":2}');
          req.end();
        }
      }, 60);
    });
    assert.equal(earlyRes.statusCode, 401);
    assert.deepEqual(JSON.parse(earlyRes.body), { error: 'Unauthorized' });
    assert.deepEqual(proxyErrors, [], 'early upstream 401 must not trigger spurious onProxyError');

    // 2. 204 / 304 / HEAD
    const res204 = await sendHttpRequest({ port, path: '/api/no-content' });
    assert.equal(res204.statusCode, 204);
    assert.equal(res204.headers['x-empty'], 'yes');
    assert.equal(res204.body, '');

    const res304 = await sendHttpRequest({ port, path: '/api/not-modified' });
    assert.equal(res304.statusCode, 304);
    assert.equal(res304.headers.etag, '"v1"');

    const resHead = await sendHttpRequest({ port, method: 'HEAD', path: '/api/head-check' });
    assert.equal(resHead.statusCode, 200);
    assert.equal(resHead.headers['content-length'], '12');
    assert.equal(resHead.body, '');

    // 3. proxy.close(5000) escalated to immediate force close via proxy.close(0)
    const holdReq = http.request({ host: '127.0.0.1', port, path: '/api/hold', agent: false });
    holdReq.on('error', () => {});
    t.after(() => holdReq.destroy());
    await new Promise((resolve) => {
      holdReq.once('response', (r) => {
        r.on('error', () => {});
        r.once('data', () => resolve());
      });
      holdReq.end();
    });
    assert.equal(proxy.getActiveConnectionCount(), 1);
    const closeStarted = Date.now();
    const gracefulClose = proxy.close(5000);
    await sleep(30);
    await Promise.all([gracefulClose, proxy.close(0)]);
    assert.ok(Date.now() - closeStarted < 1500, 'proxy.close(0) must escalate an in-flight graceful close immediately');
    assert.equal(proxy.getActiveConnectionCount(), 0);
    holdResolve?.();
  });

  test('supervisor restart-request rollback leaves request unacknowledged without spin-looping and recovers on a new requestKey [AC:daemon-blue-green-phase2a#AC-2]', async (t) => {
    const dir = createTempDir(t, 'supervisor-req-rollback');
    const publicPort = await allocateLoopbackPort();
    const envFile = join(dir, 'test.env');
    const fixturePath = join(dir, 'req-rollback-fixture.mjs');
    const reqFile = join(dir, 'request.json');
    const genFile = join(dir, 'gen.txt');
    const acksFile = join(dir, 'acks.jsonl');

    writeFileSync(
      envFile,
      `RAW_AGENT_DAEMON_HOST=127.0.0.1\nRAW_AGENT_DAEMON_PORT=${publicPort}\n`,
      'utf8',
    );
    writeFileSync(
      reqFile,
      JSON.stringify({ requestedAt: '2026-12-30T00:00:00.000Z', runId: 'sheal_fail_1' }),
      'utf8',
    );
    writeFileSync(
      fixturePath,
      [
        "import http from 'node:http';",
        "import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';",
        `const dir = ${JSON.stringify(dir)};`,
        'const genFile = dir + "/gen.txt";',
        'const reqFile = dir + "/request.json";',
        'const acksFile = dir + "/acks.jsonl";',
        'const gen = Number(existsSync(genFile) ? readFileSync(genFile, "utf8").trim() : "0") + 1;',
        'writeFileSync(genFile, String(gen));',
        'if (gen === 2) process.exit(1);',
        'process.on("message", (msg) => {',
        '  if (msg && msg.type === "supervisor:activate-background") {',
        '    // Exercise ok:false handling: must NOT kill gen 3 with SIGUSR2',
        '    process.send?.({ type: "supervisor:background-activated", ok: false });',
        '  }',
        '});',
        'process.on("SIGTERM", () => {',
        '  appendFileSync(dir + "/sigterms.log", String(gen) + "\\n");',
        '  process.exit(0);',
        '});',
        'http.createServer((req, res) => {',
        '  if (req.url === "/api/readiness") {',
        '    res.writeHead(200, { "content-type": "application/json" });',
        '    res.end(JSON.stringify({ ready: true, gen }));',
        '    return;',
        '  }',
        '  if (req.method === "GET" && req.url === "/api/daemon/restart-request") {',
        '    const pending = existsSync(reqFile) ? JSON.parse(readFileSync(reqFile, "utf8")) : null;',
        '    res.writeHead(200, { "content-type": "application/json" });',
        '    res.end(JSON.stringify({ restartRequest: pending }));',
        '    return;',
        '  }',
        '  if (req.method === "POST" && req.url === "/api/daemon/restart-request/ack") {',
        '    appendFileSync(acksFile, JSON.stringify({ gen }) + "\\n");',
        '    rmSync(reqFile, { force: true });',
        '    res.writeHead(200, { "content-type": "application/json" });',
        '    res.end(JSON.stringify({ ok: true }));',
        '    return;',
        '  }',
        '  res.writeHead(200, { "content-type": "application/json" });',
        '  res.end(JSON.stringify({ gen, pid: process.pid }));',
        '}).listen(Number(process.env.RAW_AGENT_DAEMON_PORT), "127.0.0.1");',
        '',
      ].join('\n'),
      'utf8',
    );

    const env = withoutChildV8Coverage(sanitizeScriptEnv());
    for (const key of Object.keys(env)) {
      if (key.startsWith('SUPERVISOR_')) delete env[key];
    }
    delete env.RAW_AGENT_DAEMON_HOST;
    delete env.RAW_AGENT_DAEMON_PORT;
    delete env.RAW_AGENT_AUTH_TOKEN;
    delete env.pm_exec_path;
    env.SUPERVISOR_ENV_FILE = envFile;
    env.SUPERVISOR_DAEMON_ENTRY = fixturePath;
    env.SUPERVISOR_POLL_MS = '60';
    env.SUPERVISOR_READY_TIMEOUT_MS = '1200';

    let output = '';
    const sup = spawn(process.execPath, [supervisorPath], {
      cwd: repoRoot,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    sup.stdout.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });
    sup.stderr.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });
    const closed = once(sup, 'close');
    t.after(async () => {
      try {
        process.kill(-sup.pid, 'SIGKILL');
      } catch {
        /* exited */
      }
      await closed;
    });

    // Gen 2 crashes on boot -> rollback keeps gen 1 active, no ACK, no spin-loop past gen 2
    assert.equal(
      await waitForCondition(() => output.includes('rolling back'), 4000),
      true,
      `expected rollback log when gen 2 crashed\n${output}`,
    );
    await sleep(250);
    assert.equal(Number(readFileSync(genFile, 'utf8').trim()), 2, 'must not spin-spawn gen 3+ for the same failed restart-request');
    assert.equal(existsSync(acksFile), false, 'failed restart-request must not be acknowledged');
    assert.equal(existsSync(reqFile), true, 'failed restart-request must remain pending');
    assert.equal(existsSync(join(dir, 'sigterms.log')), false, 'gen 1 must not receive SIGTERM on rollback');

    const active1 = JSON.parse((await sendHttpRequest({ port: publicPort, path: '/api/whoami' })).body);
    assert.equal(active1.gen, 1);

    // Writing a NEW restart-request key recovers cleanly into gen 3, even when gen 3 replies ok:false to IPC activation
    writeFileSync(
      reqFile,
      JSON.stringify({ requestedAt: '2026-12-30T00:01:00.000Z', runId: 'sheal_recover_2' }),
      'utf8',
    );
    assert.equal(
      await waitForCondition(() => existsSync(acksFile), 4000),
      true,
      `expected new restart-request key to cut over and ACK on gen 3\n${output}`,
    );
    await sleep(150);
    const active3 = JSON.parse((await sendHttpRequest({ port: publicPort, path: '/api/whoami' })).body);
    assert.equal(active3.gen, 3, 'gen 3 must remain alive after replying ok:false to IPC background activation');
  });

  test('pre-connect ECONNREFUSED across a target switch retries transparently for GET, POST, and Upgrade [AC:daemon-blue-green-phase2a#AC-1]', async (t) => {
    const deadPort = await allocateLoopbackPort();
    const slotB = await listenHttpServer(
      t,
      (req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              slot: 'B',
              method: req.method,
              url: req.url,
              body: Buffer.concat(chunks).toString('utf8'),
            }),
          );
        });
      },
      (req, socket, head) => {
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\nUpgrade: echo\r\nConnection: Upgrade\r\nX-Slot: B\r\n\r\n',
        );
        if (head && head.length > 0) socket.write(head);
        socket.on('data', (chunk) => socket.write(chunk));
      },
    );

    // Simulate a request arriving right before activeSlot swaps: the first
    // getTarget() returns the closed deadPort (slot A), and the immediate retry
    // getTarget() sees the newly active slot B.
    let targetCalls = 0;
    let simulateCutover = true;
    const proxyErrors = [];
    const proxy = createBlueGreenProxy({
      host: '127.0.0.1',
      port: 0,
      getTarget: () => {
        targetCalls += 1;
        if (!simulateCutover) return { host: '127.0.0.1', port: deadPort };
        return targetCalls % 2 === 1
          ? { host: '127.0.0.1', port: deadPort }
          : { host: '127.0.0.1', port: slotB.port };
      },
      onProxyError: (err, ctx) => proxyErrors.push({ code: err?.code, ctx }),
    });
    await proxy.listen();
    t.after(() => proxy.close(200));
    const proxyPort = proxy.address().port;

    // 1) GET transparently retries on slot B
    const getRes = await sendHttpRequest({ port: proxyPort, path: '/api/readiness' });
    assert.equal(getRes.statusCode, 200);
    assert.deepEqual(JSON.parse(getRes.body), {
      slot: 'B',
      method: 'GET',
      url: '/api/readiness',
      body: '',
    });

    // 2) POST with multi-chunk JSON body preserves every byte and retries transparently on slot B
    const payload = JSON.stringify({ prompt: 'cutover-safe-post', seq: 42 });
    const postRes = await sendHttpRequest({
      port: proxyPort,
      method: 'POST',
      path: '/api/chat',
      headers: {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(payload)),
      },
      chunks: [payload.slice(0, 12), payload.slice(12)],
    });
    assert.equal(postRes.statusCode, 200);
    assert.deepEqual(JSON.parse(postRes.body), {
      slot: 'B',
      method: 'POST',
      url: '/api/chat',
      body: payload,
    });

    // 3) HTTP Upgrade transparently retries on slot B
    const upgradeEcho = await new Promise((resolve, reject) => {
      const sock = net.connect({ host: '127.0.0.1', port: proxyPort });
      let buf = '';
      let sentPing = false;
      sock.once('error', reject);
      sock.once('connect', () => {
        sock.write(
          `GET /ws/voice HTTP/1.1\r\nHost: 127.0.0.1:${proxyPort}\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n`,
        );
      });
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (!sentPing && buf.includes('\r\n\r\n')) {
          sentPing = true;
          assert.match(buf, /101 Switching Protocols/);
          assert.match(buf, /X-Slot: B/);
          sock.write('ping-after-cutover');
          return;
        }
        if (buf.includes('ping-after-cutover')) {
          sock.destroy();
          resolve(buf);
        }
      });
    });
    assert.match(upgradeEcho, /ping-after-cutover/);
    assert.equal(proxyErrors.length, 0, 'successful cutover retries must not report proxy errors');

    // 4) When target did NOT change, dead upstream still returns 502 bad_gateway
    simulateCutover = false;
    const deadRes = await sendHttpRequest({ port: proxyPort, path: '/api/readiness' });
    assert.equal(deadRes.statusCode, 502);
    assert.deepEqual(JSON.parse(deadRes.body), { error: 'bad_gateway' });
    assert.equal(proxyErrors.length, 1);
  });
});
