import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTempDir as createTempDirFromHelper } from './helpers/create-temp-dir.mjs';
import { createTempDir, startLoopbackServer, waitUntil } from './support/index.mjs';

const supportDir = dirname(fileURLToPath(import.meta.url));
const readme = readFileSync(join(supportDir, 'support/README.md'), 'utf8');

function canBind(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    const finish = (ok) => {
      probe.removeAllListeners();
      if (!probe.listening) {
        resolve(ok);
        return;
      }
      probe.close(() => resolve(ok));
    };
    probe.once('error', () => finish(false));
    probe.listen(port, '127.0.0.1', () => finish(true));
  });
}

async function expectPortFree(port) {
  await waitUntil(() => canBind(port), { timeoutMs: 2000, intervalMs: 15 });
}

test('shared support exports are documented [AC:shared-test-support-and-spawn-gate#AC-1]', async () => {
  const support = await import('./support/index.mjs');
  const names = Object.keys(support).sort();
  assert.deepEqual(names, ['createTempDir', 'startLoopbackServer', 'waitUntil']);
  for (const name of names) {
    assert.match(readme, new RegExp(`^## ${name}$`, 'm'), name);
  }
  assert.match(readme, /改 `support\/` 公开导出须同步更新本 README/);
  assert.equal(createTempDir, createTempDirFromHelper);
  assert.equal(typeof startLoopbackServer, 'function');
  assert.equal(await waitUntil(() => 'ready', { timeoutMs: 50, intervalMs: 1 }), 'ready');
  await assert.rejects(
    () => waitUntil(() => false, { timeoutMs: 30, intervalMs: 5 }),
    /waitUntil timed out/,
  );
});

test('loopback port is free after success and handler failure [AC:shared-test-support-and-spawn-gate#AC-2]', async (t) => {
  const ports = [];
  await t.test('started', async (t2) => {
    const started = await startLoopbackServer(t2, (_req, res) => {
      res.end('ok');
    });
    ports.push(started.port);
    assert.equal(await (await fetch(started.baseUrl)).text(), 'ok');
  });
  await t.test('handler throws', async (t2) => {
    let hit = false;
    const started = await startLoopbackServer(t2, () => {
      hit = true;
      throw new Error('boom');
    });
    ports.push(started.port);
    const response = await fetch(started.baseUrl);
    assert.equal(hit, true);
    assert.equal(response.status, 500);
  });
  for (const port of ports) await expectPortFree(port);
});

test('cancelled or failed loopback bind releases the port [AC:shared-test-support-and-spawn-gate#AC-2]', async (t) => {
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    () => startLoopbackServer(t, (_req, res) => res.end('x'), { signal: aborted.signal }),
    (error) => error.name === 'AbortError',
  );
  await assert.rejects(() => startLoopbackServer(t, (_req, res) => res.end('x'), { host: '256.0.0.1' }));
  await assert.rejects(() => startLoopbackServer(undefined, () => {}), /t\.after/);

  const signal = new AbortController();
  const started = await startLoopbackServer(t, (_req, res) => res.end('ok'), { signal: signal.signal });
  signal.abort();
  await expectPortFree(started.port);
  await assert.rejects(fetch(started.baseUrl));
});
