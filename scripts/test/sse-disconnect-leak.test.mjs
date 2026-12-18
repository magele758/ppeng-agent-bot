import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { opendirSync } from 'node:fs';
import { ANONYMOUS_AUTH, RawAgentRuntime } from '@ppeng/agent-core';
import { HeuristicModelAdapter } from '../../packages/core/dist/model/model-adapters.js';
import { sessionsRoutes } from '../../apps/daemon/dist/routes/sessions.js';
import { createTempDir } from './helpers/create-temp-dir.mjs';

function countFds() {
  const dir = process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd';
  const handle = opendirSync(dir);
  try {
    const self = String(handle.fd);
    let count = 0;
    let entry = handle.readSync();
    while (entry !== null) {
      if (entry.name !== self && entry.name !== '.' && entry.name !== '..') count += 1;
      entry = handle.readSync();
    }
    return count;
  } finally {
    handle.closeSync();
  }
}

function listenerTotal(runtime) {
  let total = 0;
  for (const key of ['modelStreamListeners', 'sessionViewListeners', 'sessionRunWaiters']) {
    const map = runtime[key];
    if (!(map instanceof Map)) throw new Error(`session listener map ${key} is not reachable`);
    for (const set of map.values()) total += set.size;
  }
  return total;
}

function matchPattern(pattern, pathname) {
  const expected = pattern.split('/').filter(Boolean);
  const actual = pathname.split('/').filter(Boolean);
  if (expected.length !== actual.length) return null;
  const params = {};
  for (let i = 0; i < expected.length; i += 1) {
    const part = expected[i];
    if (part.startsWith(':')) params[part.slice(1)] = decodeURIComponent(actual[i]);
    else if (part !== actual[i]) return null;
  }
  return params;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(15);
  }
  return predicate();
}

function openAndDestroy(port, sessionId) {
  const body = JSON.stringify({ follow: true });
  return new Promise((resolve) => {
    const req = request({
      hostname: '127.0.0.1',
      port,
      method: 'POST',
      path: `/api/sessions/${encodeURIComponent(sessionId)}/stream`,
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body)
      }
    }, (res) => {
      let seen = '';
      res.setEncoding('utf8');
      const finish = () => {
        res.destroy();
        req.destroy();
        resolve(seen);
      };
      res.on('data', (chunk) => {
        seen += chunk;
        if (seen.includes('event: ready') || seen.includes('event: error')) finish();
      });
      res.on('error', () => resolve(seen));
      res.on('close', () => resolve(seen));
    });
    req.on('error', () => resolve(''));
    req.setTimeout(5000, () => {
      req.destroy();
      resolve('timeout');
    });
    req.write(body);
    req.end();
  });
}

test('连续拆掉 30 次 SSE 流后文件句柄回到基线且会话监听不增长 [AC:daemon-soak-and-parser-fuzz#AC-6]', async (t) => {
  const runtime = new RawAgentRuntime({
    repoRoot: createTempDir(t, 'sse-leak-repo-'),
    stateDir: createTempDir(t, 'sse-leak-state-'),
    modelAdapter: new HeuristicModelAdapter()
  });
  t.after(() => runtime.destroy());
  const session = runtime.createChatSession({ title: 'sse-leak', message: '你好' });
  const routes = sessionsRoutes(runtime);
  const server = createServer((incoming, response) => {
    let raw = '';
    incoming.on('data', (piece) => { raw += piece; });
    incoming.on('end', () => {
      const url = new URL(`http://x${incoming.url}`);
      const route = routes.find((item) => item.method === incoming.method && matchPattern(item.pattern, url.pathname));
      if (!route) {
        response.statusCode = 404;
        response.end('no route');
        return;
      }
      const params = matchPattern(route.pattern, url.pathname) ?? {};
      void Promise.resolve(route.handler({
        request: incoming,
        response,
        url,
        parts: url.pathname.split('/').filter(Boolean),
        params,
        requireParam: (name) => {
          const value = params[name];
          if (!value) throw new Error(`missing ${name}`);
          return value;
        },
        readBody: async () => (raw ? JSON.parse(raw) : {}),
        auth: ANONYMOUS_AUTH
      })).catch((error) => {
        if (!response.writableEnded) {
          response.statusCode = 500;
          response.end(error instanceof Error ? error.message : String(error));
        }
      });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  const port = server.address().port;
  const baselineFd = countFds();
  const baselineListeners = listenerTotal(runtime);

  for (let i = 0; i < 30; i += 1) {
    const seen = await openAndDestroy(port, session.id);
    assert.match(seen, /event: ready/, `connection ${i} did not open a stream: ${seen}`);
    const settled = await until(() => listenerTotal(runtime) <= baselineListeners, 1000);
    assert.equal(settled, true, `listeners stuck at ${listenerTotal(runtime)} after connection ${i}`);
  }

  const fdsSettled = await until(() => Math.abs(countFds() - baselineFd) <= 1, 2000);
  assert.equal(fdsSettled, true, `fd ${countFds()} baseline ${baselineFd}`);
  assert.ok(listenerTotal(runtime) <= baselineListeners);
}, { timeout: 60_000 });
