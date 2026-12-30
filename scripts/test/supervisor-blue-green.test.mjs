import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createTempDir } from './helpers/create-temp-dir.mjs';
import { withoutChildV8Coverage } from './helpers/uninstrumented-child-env.mjs';
import { waitUntil } from './support/wait-until.mjs';
import { envForEphemeralDaemon } from '../spawn-utils.mjs';
import { allocateLoopbackPort } from '../lib/supervisor-proxy.mjs';
import { SqliteStateStore } from '../../packages/core/dist/storage.js';
import { tryAcquireFdLock } from '../../packages/core/dist/teams/fd-lock.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const supervisorPath = join(repoRoot, 'scripts', 'supervisor.mjs');
const realDaemonEntry = join(repoRoot, 'apps', 'daemon', 'dist', 'server.js');
const realDaemonUrl = pathToFileURL(realDaemonEntry).href;
const SKIP_POSIX = process.platform === 'win32';

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function killSupervisorTree(child, signal) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform !== 'win32' && child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      /* fall through to direct child signal */
    }
  }
  try {
    child.kill(signal);
  } catch {
    /* already exited */
  }
}

function buildSupervisorEnv({ stateDir, envFile, daemonEntry, overrides = {} }) {
  const base = { ...process.env };
  for (const key of Object.keys(base)) {
    if (key.startsWith('SUPERVISOR_') || key.startsWith('RAW_AGENT_') || key.startsWith('DOTENV_')) {
      delete base[key];
    }
  }
  delete base.pm_exec_path;

  const isolated = withoutChildV8Coverage(envForEphemeralDaemon(base, { stateDir }));
  const env = {
    ...isolated,
    SUPERVISOR_ENV_FILE: envFile,
    SUPERVISOR_BLUE_GREEN: '1',
    SUPERVISOR_POLL_MS: '120',
    SUPERVISOR_READY_TIMEOUT_MS: '15000',
    RAW_AGENT_STATE_DIR: stateDir,
    RAW_AGENT_MODEL_PROVIDER: 'heuristic',
    RAW_AGENT_E2E_ISOLATE: '1',
    RAW_AGENT_AGENTS_SKILLS: '0',
    RAW_AGENT_SELF_HEAL_AUTO_START: '0',
    ...overrides,
  };
  if (daemonEntry) {
    env.SUPERVISOR_DAEMON_ENTRY = daemonEntry;
  }
  return env;
}

function parseSlotBoots(logs) {
  const matches = [];
  const re = /\[supervisor\] starting daemon: .+ \(slot=([A-Z]), port=(\d+), deferBackground=([01])\)/g;
  for (const match of logs.matchAll(re)) {
    matches.push({
      label: match[1],
      port: Number(match[2]),
      deferBackground: match[3] === '1',
    });
  }
  return matches;
}

function parseSwitches(logs) {
  const matches = [];
  const re = /\[supervisor\] switched traffic to slot ([A-Z]) \(127\.0\.0\.1:(\d+), pid=(\d+)\)/g;
  for (const match of logs.matchAll(re)) {
    matches.push({
      label: match[1],
      port: Number(match[2]),
      pid: Number(match[3]),
    });
  }
  return matches;
}

function parseOldSlotExits(logs) {
  const matches = [];
  const re = /\[supervisor\] old slot ([A-Z]) \(pid=(\d+)\) exited \(code=([^,]+), forced=(true|false)\)/g;
  for (const match of logs.matchAll(re)) {
    matches.push({
      label: match[1],
      pid: Number(match[2]),
      code: match[3],
      forced: match[4] === 'true',
    });
  }
  return matches;
}

function parseActivations(logs) {
  const matches = [];
  const re = /\[supervisor\] activated background tasks on slot ([A-Z]) \(pid=(\d+)\)/g;
  for (const match of logs.matchAll(re)) {
    matches.push({
      label: match[1],
      pid: Number(match[2]),
    });
  }
  return matches;
}

async function startSupervisor(t, { dir, stateDir, daemonEntry, envOverrides = {} }) {
  mkdirSync(stateDir, { recursive: true });
  const publicPort = await allocateLoopbackPort();
  const envFile = join(dir, 'supervisor.env');
  writeFileSync(
    envFile,
    `RAW_AGENT_DAEMON_HOST=127.0.0.1\nRAW_AGENT_DAEMON_PORT=${publicPort}\n`,
    'utf8',
  );

  const env = buildSupervisorEnv({ stateDir, envFile, daemonEntry, overrides: envOverrides });
  let logs = '';
  const child = spawn(process.execPath, [supervisorPath], {
    cwd: repoRoot,
    env,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => {
    logs += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk) => {
    logs += chunk.toString('utf8');
  });
  const closed = once(child, 'close');
  void closed.catch(() => {});

  const stopGracefully = async (timeoutMs = 5000) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      return await closed;
    }
    child.kill('SIGTERM');
    let timer;
    const result = await Promise.race([
      closed,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
        timer.unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
    if (result === null) {
      killSupervisorTree(child, 'SIGKILL');
      return await closed;
    }
    return result;
  };

  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      killSupervisorTree(child, 'SIGKILL');
    }
    await closed;
  });

  return {
    child,
    pid: child.pid,
    publicPort,
    baseUrl: `http://127.0.0.1:${publicPort}`,
    closed,
    stopGracefully,
    getLogs: () => logs,
    slotBoots: () => parseSlotBoots(logs),
    switches: () => parseSwitches(logs),
    oldSlotExits: () => parseOldSlotExits(logs),
    activations: () => parseActivations(logs),
  };
}

function sendHttp({ port, method = 'GET', path = '/', headers = {}, body = null, timeoutMs = 4000 }) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const reqHeaders = { connection: 'close', ...headers };
    if (payload !== null && !reqHeaders['content-type']) {
      reqHeaders['content-type'] = 'application/json';
      reqHeaders['content-length'] = String(Buffer.byteLength(payload));
    }

    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        agent: false,
        headers: reqHeaders,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            /* non-JSON body */
          }
          resolve({ statusCode: res.statusCode, headers: res.headers, text, json });
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`HTTP timeout after ${timeoutMs}ms on ${method} ${path}`));
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function waitForPublicReadiness(sup, predicate, timeoutMs = 15_000) {
  try {
    return await waitUntil(async () => {
      if (sup.child.exitCode !== null || sup.child.signalCode !== null) {
        throw new Error(`supervisor exited prematurely (code=${sup.child.exitCode}, signal=${sup.child.signalCode})`);
      }
      const res = await sendHttp({ port: sup.publicPort, path: '/api/readiness', timeoutMs: 1500 });
      if (res.statusCode !== 200 || !res.json?.ready) return false;
      return predicate ? (predicate(res.json) ? res.json : false) : res.json;
    }, { timeoutMs, intervalMs: 50 });
  } catch (err) {
    throw new Error(`Readiness condition not met within ${timeoutMs}ms\n${sup.getLogs()}`, { cause: err });
  }
}

async function waitForLogMatch(sup, predicate, label, timeoutMs = 15_000) {
  try {
    return await waitUntil(() => predicate(sup.getLogs()), { timeoutMs, intervalMs: 40 });
  } catch (err) {
    throw new Error(`Timed out waiting for ${label}\n${sup.getLogs()}`, { cause: err });
  }
}

function startContinuousHttpProbe({ port, paths = ['/api/health'], intervalMs = 20 }) {
  let running = true;
  let total = 0;
  let idx = 0;
  const failures = [];

  const loop = (async () => {
    while (running) {
      const path = paths[idx % paths.length];
      idx += 1;
      try {
        const res = await sendHttp({ port, path, timeoutMs: 2500 });
        total += 1;
        if (res.statusCode !== 200) {
          failures.push(`${path} -> HTTP ${res.statusCode}: ${res.text.slice(0, 120)}`);
        }
      } catch (err) {
        total += 1;
        failures.push(`${path} -> ${err?.code || err?.message || String(err)}`);
      }
      if (running) await sleep(intervalMs);
    }
  })();

  return {
    async stop() {
      running = false;
      await loop;
      return { total, failures };
    },
  };
}

function parseSseFrames(raw) {
  const frames = [];
  for (const block of raw.split('\n\n')) {
    if (!block.trim()) continue;
    let event = 'message';
    const dataLines = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length > 0 || event !== 'message') {
      const dataText = dataLines.join('\n');
      let json = null;
      try {
        json = dataText ? JSON.parse(dataText) : null;
      } catch {
        /* non-JSON frame */
      }
      frames.push({ event, dataText, json });
    }
  }
  return frames;
}

async function openSseStream(t, { port, path, headers = {} }) {
  const req = http.request({
    host: '127.0.0.1',
    port,
    method: 'GET',
    path,
    agent: false,
    headers: { accept: 'text/event-stream', ...headers },
  });
  req.on('error', () => {
    /* expected when closed by test */
  });
  t.after(() => {
    if (!req.destroyed) req.destroy();
  });

  const res = await new Promise((resolve, reject) => {
    const onError = (err) => {
      req.off('response', onResponse);
      reject(err);
    };
    const onResponse = (response) => {
      req.off('error', onError);
      resolve(response);
    };
    req.once('error', onError);
    req.once('response', onResponse);
    req.end();
  });

  let buffer = '';
  let ended = false;
  let resolveEnded;
  const endedPromise = new Promise((resolve) => {
    resolveEnded = resolve;
  });

  res.on('error', () => {
    ended = true;
    resolveEnded();
  });
  res.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
  });
  res.once('end', () => {
    ended = true;
    resolveEnded();
  });
  res.once('close', () => {
    ended = true;
    resolveEnded();
  });

  return {
    statusCode: res.statusCode,
    headers: res.headers,
    getBuffer: () => buffer,
    isEnded: () => ended,
    frames: () => parseSseFrames(buffer),
    waitForText: (needle, timeoutMs = 8000) =>
      waitUntil(() => buffer.includes(needle), { timeoutMs, intervalMs: 20 }),
    waitForEvent: (eventName, timeoutMs = 8000) =>
      waitUntil(() => parseSseFrames(buffer).find((f) => f.event === eventName) ?? false, {
        timeoutMs,
        intervalMs: 20,
      }),
    close() {
      if (!res.destroyed) res.destroy();
      if (!req.destroyed) req.destroy();
    },
    waitForEnd: (timeoutMs = 5000) => {
      let timer;
      return Promise.race([
        endedPromise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`SSE stream did not end within ${timeoutMs}ms`)), timeoutMs);
          timer.unref?.();
        }),
      ]).finally(() => clearTimeout(timer));
    },
  };
}

function withSqliteStore(stateDir, fn) {
  const store = new SqliteStateStore(join(stateDir, 'runtime.sqlite'));
  try {
    return fn(store);
  } finally {
    store.db.close();
  }
}

function isRecoveryLockHeld(stateDir) {
  const lock = tryAcquireFdLock(join(stateDir, 'runtime-recovery.lock.db'));
  if (!lock) return true;
  lock.release();
  return false;
}

function seedCoexistenceWork(stateDir, roomId) {
  return withSqliteStore(stateDir, (store) => {
    const runningSession = store.createSession({
      mode: 'chat',
      agentId: 'general',
      title: 'In-progress chat during coexistence',
    });
    store.updateSession(runningSession.id, {
      status: 'running',
      activeWriterRunId: 'coexistence-writer-slot-a',
    });

    const sidechatSession = store.createSession({
      mode: 'chat',
      agentId: 'general',
      title: 'Sidechat handover source',
    });
    const { thread } = store.sidechats.start('reader', {
      sessionId: sidechatSession.id,
      agentId: sidechatSession.agentId,
      messageId: 'msg-source-1',
      question: 'Does standby defer sidechat recovery?',
      requestId: 'sidechat-coexistence-e2e',
      anchor: { kind: 'message', quote: 'Sidechat source' },
    });
    store.sidechats.releaseWorker();

    const now = new Date().toISOString();
    const runningTurnId = 'turn-coexistence-running';
    const runningTurn = {
      id: runningTurnId,
      roomId,
      messageId: 'msg-trigger-running',
      status: 'running',
      botIds: [],
      mentionedBotIds: [],
      maxBotTurns: 1,
      botTurns: 0,
      toolCalls: 0,
      costUsd: 0,
      costStatus: 'unknown',
      cursor: 0,
      createdAt: now,
      updatedAt: now,
    };
    store.db
      .prepare('INSERT INTO bot_room_turns(id, room_id, status, data) VALUES(?, ?, ?, ?)')
      .run(runningTurnId, roomId, 'running', JSON.stringify(runningTurn));

    return {
      runningSessionId: runningSession.id,
      sidechatSessionId: sidechatSession.id,
      sidechatThreadId: thread.id,
      runningTurnId,
    };
  });
}

function readSidechatStatus(stateDir, sessionId, threadId) {
  return withSqliteStore(stateDir, (store) => store.sidechats.get('reader', [sessionId], threadId));
}

function writeRealDaemonWrapper(dir, { crashOnGen = null, hangReadinessOnGen = null } = {}) {
  const genFile = join(dir, 'wrapper-gen.txt');
  const eventsFile = join(dir, 'wrapper-events.jsonl');
  const scriptPath = join(dir, 'real-daemon-wrapper.mjs');
  writeFileSync(
    scriptPath,
    [
      "import http from 'node:http';",
      "import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';",
      `const genFile = ${JSON.stringify(genFile)};`,
      `const eventsFile = ${JSON.stringify(eventsFile)};`,
      `const realDaemonUrl = ${JSON.stringify(realDaemonUrl)};`,
      `const crashOnGen = ${JSON.stringify(crashOnGen)};`,
      `const hangReadinessOnGen = ${JSON.stringify(hangReadinessOnGen)};`,
      'const gen = Number(existsSync(genFile) ? readFileSync(genFile, "utf8").trim() : "0") + 1;',
      'writeFileSync(genFile, String(gen), "utf8");',
      'const record = (event, extra = {}) => appendFileSync(eventsFile, JSON.stringify({ gen, pid: process.pid, port: Number(process.env.RAW_AGENT_DAEMON_PORT), event, ts: Date.now(), ...extra }) + "\\n");',
      'record("boot", { defer: process.env.RAW_AGENT_DEFER_BACKGROUND_TASKS === "1" });',
      'if (gen === crashOnGen) {',
      '  record("crash");',
      '  process.exit(1);',
      '}',
      'if (gen === hangReadinessOnGen) {',
      '  const server = http.createServer((req, res) => {',
      '    if (req.url === "/api/readiness") {',
      '      res.writeHead(503, { "content-type": "application/json", "cache-control": "no-store" });',
      '      res.end(JSON.stringify({ ready: false, reason: "injected_readiness_timeout" }));',
      '      return;',
      '    }',
      '    res.writeHead(503, { "content-type": "application/json" });',
      '    res.end(JSON.stringify({ ok: false }));',
      '  });',
      '  process.on("SIGTERM", () => {',
      '    record("sigterm");',
      '    server.close(() => process.exit(0));',
      '    setTimeout(() => process.exit(0), 100).unref();',
      '  });',
      '  server.listen(Number(process.env.RAW_AGENT_DAEMON_PORT), "127.0.0.1");',
      '} else {',
      '  process.on("SIGTERM", () => record("sigterm"));',
      '  await import(realDaemonUrl);',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );
  return { scriptPath, genFile, eventsFile };
}

function readJsonlEvents(filePath) {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function openRawTcpSocket(t, port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    t.after(() => {
      if (!socket.destroyed) socket.destroy();
    });
    const onError = (err) => {
      socket.off('connect', onConnect);
      reject(err);
    };
    const onConnect = () => {
      socket.off('error', onError);
      resolve(socket);
    };
    socket.once('error', onError);
    socket.once('connect', onConnect);
  });
}

async function openUpgradeTunnel(t, { port, path = '/ws', headPayload = '' }) {
  const socket = await openRawTcpSocket(t, port);
  let buf = Buffer.alloc(0);
  let ended = false;
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
  });
  socket.on('end', () => {
    ended = true;
  });
  socket.on('close', () => {
    ended = true;
  });
  socket.on('error', () => {
    ended = true;
  });

  socket.write(
    `GET ${path} HTTP/1.1\r\n` +
      `Host: 127.0.0.1:${port}\r\n` +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
      'Sec-WebSocket-Version: 13\r\n' +
      '\r\n' +
      headPayload,
  );

  const marker = Buffer.from('\r\n\r\n');
  await waitUntil(() => buf.includes(marker), { timeoutMs: 4000, intervalMs: 15 });
  const headerEnd = buf.indexOf(marker);
  const headerText = buf.subarray(0, headerEnd).toString('utf8');

  return {
    socket,
    headerText,
    bodyText: () => buf.subarray(headerEnd + 4).toString('utf8'),
    isEnded: () => ended,
    waitForBody: (needle, timeoutMs = 4000) =>
      waitUntil(() => buf.subarray(headerEnd + 4).toString('utf8').includes(needle), {
        timeoutMs,
        intervalMs: 15,
      }),
    waitForClose: (timeoutMs = 4000) =>
      waitUntil(() => ended, { timeoutMs, intervalMs: 15 }),
  };
}

function writeWsDrainFixture(dir) {
  const genFile = join(dir, 'ws-gen.txt');
  const eventsFile = join(dir, 'ws-events.jsonl');
  const scriptPath = join(dir, 'ws-daemon-fixture.mjs');
  writeFileSync(
    scriptPath,
    [
      "import http from 'node:http';",
      "import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';",
      `const genFile = ${JSON.stringify(genFile)};`,
      `const eventsFile = ${JSON.stringify(eventsFile)};`,
      'const gen = Number(existsSync(genFile) ? readFileSync(genFile, "utf8").trim() : "0") + 1;',
      'writeFileSync(genFile, String(gen), "utf8");',
      'const port = Number(process.env.RAW_AGENT_DAEMON_PORT);',
      'let bgActive = process.env.RAW_AGENT_DEFER_BACKGROUND_TASKS !== "1";',
      'let draining = false;',
      'const sockets = new Set();',
      'const logEv = (event, extra = {}) => appendFileSync(eventsFile, JSON.stringify({ gen, pid: process.pid, port, event, ts: Date.now(), ...extra }) + "\\n");',
      'logEv("boot", { bgActive });',
      'const server = http.createServer((req, res) => {',
      '  if (req.url === "/api/readiness") {',
      '    if (draining) {',
      '      res.writeHead(503, { "content-type": "application/json" });',
      '      res.end(JSON.stringify({ ready: false, draining: true }));',
      '      return;',
      '    }',
      '    res.writeHead(200, { "content-type": "application/json" });',
      '    res.end(JSON.stringify({ ready: true, gen, pid: process.pid, backgroundTasksActive: bgActive }));',
      '    return;',
      '  }',
      '  if (req.url === "/api/daemon/restart-request") {',
      '    res.writeHead(200, { "content-type": "application/json" });',
      '    res.end(JSON.stringify({ restartRequest: null }));',
      '    return;',
      '  }',
      '  res.writeHead(200, { "content-type": "application/json" });',
      '  res.end(JSON.stringify({ ok: true, gen, pid: process.pid, port, bgActive }));',
      '});',
      'let serverClosed = false;',
      'const maybeExit = () => {',
      '  if (draining && serverClosed && sockets.size === 0) {',
      '    logEv("exit");',
      '    process.exit(0);',
      '  }',
      '};',
      'server.on("upgrade", (req, socket, head) => {',
      '  sockets.add(socket);',
      '  socket.once("end", () => { if (!socket.destroyed) socket.end(); });',
      '  socket.once("close", () => { sockets.delete(socket); maybeExit(); });',
      '  socket.on("error", () => socket.destroy());',
      '  socket.write(',
      '    "HTTP/1.1 101 Switching Protocols\\r\\n" +',
      '    "Upgrade: websocket\\r\\n" +',
      '    "Connection: Upgrade\\r\\n" +',
      '    `X-Slot-Gen: ${gen}\\r\\n` +',
      '    "\\r\\n"',
      '  );',
      '  if (head?.length) socket.write(`gen${gen}:` + head.toString("utf8"));',
      '  socket.on("data", (chunk) => socket.write(`gen${gen}:` + chunk.toString("utf8")));',
      '});',
      'process.on("message", (msg) => {',
      '  if (msg?.type === "supervisor:activate-background") {',
      '    bgActive = true;',
      '    logEv("bg_activated");',
      '    process.send?.({ type: "supervisor:background-activated", ok: true });',
      '  }',
      '});',
      'process.on("SIGTERM", () => {',
      '  draining = true;',
      '  logEv("sigterm");',
      '  for (const sock of sockets) {',
      '    if (!sock.destroyed && sock.writable) sock.write(`DRAINING:gen${gen}\\n`);',
      '  }',
      '  server.close(() => { serverClosed = true; maybeExit(); });',
      '  server.closeIdleConnections?.();',
      '});',
      'server.listen(port, "127.0.0.1");',
      '',
    ].join('\n'),
    'utf8',
  );
  return { scriptPath, eventsFile };
}

function writeStuckAndSerializationFixture(dir, { ignoreSigtermOnGen = null, drainDelayMs = 450 } = {}) {
  const genFile = join(dir, 'fixture-gen.txt');
  const eventsFile = join(dir, 'fixture-events.jsonl');
  const scriptPath = join(dir, 'lifecycle-fixture.mjs');
  writeFileSync(
    scriptPath,
    [
      "import http from 'node:http';",
      "import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';",
      `const genFile = ${JSON.stringify(genFile)};`,
      `const eventsFile = ${JSON.stringify(eventsFile)};`,
      `const ignoreSigtermOnGen = ${JSON.stringify(ignoreSigtermOnGen)};`,
      `const drainDelayMs = ${JSON.stringify(drainDelayMs)};`,
      'const gen = Number(existsSync(genFile) ? readFileSync(genFile, "utf8").trim() : "0") + 1;',
      'writeFileSync(genFile, String(gen), "utf8");',
      'const port = Number(process.env.RAW_AGENT_DAEMON_PORT);',
      'let bgActive = process.env.RAW_AGENT_DEFER_BACKGROUND_TASKS !== "1";',
      'let draining = false;',
      'const logEv = (event, extra = {}) => appendFileSync(eventsFile, JSON.stringify({ gen, pid: process.pid, port, event, ts: Date.now(), ...extra }) + "\\n");',
      'logEv("boot", { defer: !bgActive });',
      'const server = http.createServer((req, res) => {',
      '  if (req.url === "/api/readiness") {',
      '    if (draining) {',
      '      res.writeHead(503, { "content-type": "application/json" });',
      '      res.end(JSON.stringify({ ready: false, draining: true }));',
      '      return;',
      '    }',
      '    res.writeHead(200, { "content-type": "application/json" });',
      '    res.end(JSON.stringify({ ready: true, gen, pid: process.pid, backgroundTasksActive: bgActive }));',
      '    return;',
      '  }',
      '  if (req.url === "/api/daemon/restart-request") {',
      '    res.writeHead(200, { "content-type": "application/json" });',
      '    res.end(JSON.stringify({ restartRequest: null }));',
      '    return;',
      '  }',
      '  res.writeHead(200, { "content-type": "application/json" });',
      '  res.end(JSON.stringify({ ok: true, gen, pid: process.pid, port, bgActive }));',
      '});',
      'process.on("message", (msg) => {',
      '  if (msg?.type === "supervisor:activate-background") {',
      '    bgActive = true;',
      '    logEv("bg_activated");',
      '    process.send?.({ type: "supervisor:background-activated", ok: true });',
      '  }',
      '});',
      'const keepAlive = setInterval(() => {}, 10_000);',
      'process.on("SIGTERM", () => {',
      '  draining = true;',
      '  logEv("sigterm");',
      '  if (gen === ignoreSigtermOnGen) {',
      '    // Deliberately ignore SIGTERM to exercise SIGKILL escalation after graceMs.',
      '    return;',
      '  }',
      '  setTimeout(() => {',
      '    logEv("exit");',
      '    clearInterval(keepAlive);',
      '    server.close(() => process.exit(0));',
      '    setTimeout(() => process.exit(0), 50).unref();',
      '  }, drainDelayMs);',
      '});',
      'server.listen(port, "127.0.0.1");',
      '',
    ].join('\n'),
    'utf8',
  );
  return { scriptPath, eventsFile };
}

function maxConcurrentLiveGenerations(events) {
  const live = new Set();
  let peak = 0;
  for (const ev of events) {
    if (ev.event === 'boot') {
      live.add(ev.gen);
      if (live.size > peak) peak = live.size;
    } else if (ev.event === 'exit') {
      live.delete(ev.gen);
    }
  }
  return peak;
}

describe('supervisor real multi-process blue-green E2E tests', { concurrency: true }, () => {
  test(
    'real daemon SIGUSR2 cutover preserves zero-downtime HTTP, streams SSE draining, enforces two-process SQLite coexistence guardrails, and hands over ownership cleanly [AC:daemon-blue-green-phase2a#AC-1] [AC:daemon-blue-green-phase2a#AC-4]',
    { timeout: 45_000, skip: SKIP_POSIX },
    async (t) => {
      const dir = createTempDir(t, 'bg-e2e-sigusr2-coexist');
      const stateDir = join(dir, 'state');
      const sup = await startSupervisor(t, {
        dir,
        stateDir,
        envOverrides: {
          RAW_AGENT_SHUTDOWN_GRACE_MS: '10000',
          RAW_AGENT_DEFER_BACKGROUND_FALLBACK_MS: '300000',
        },
      });

      const slotAReady = await waitForPublicReadiness(sup, (r) => r.backgroundTasksActive === true);
      assert.equal(slotAReady.ready, true);
      assert.equal(slotAReady.backgroundTasksActive, true);
      assert.equal(isRecoveryLockHeld(stateDir), true, 'slot A must hold runtime-recovery.lock.db');

      const bootsAfterA = sup.slotBoots();
      assert.equal(bootsAfterA.length, 1);
      const slotAPort = bootsAfterA[0].port;
      assert.notEqual(slotAPort, sup.publicPort, 'slot A must listen on a private loopback port');
      assert.equal(bootsAfterA[0].deferBackground, false);

      // Prepare bots & a room through the public proxy on real daemon slot A.
      const botARes = await sendHttp({
        port: sup.publicPort,
        method: 'POST',
        path: '/api/bots',
        body: { name: 'Coexist Host' },
      });
      assert.equal(botARes.statusCode, 201, botARes.text);
      const botBRes = await sendHttp({
        port: sup.publicPort,
        method: 'POST',
        path: '/api/bots',
        body: { name: 'Coexist Member' },
      });
      assert.equal(botBRes.statusCode, 201, botBRes.text);
      const roomRes = await sendHttp({
        port: sup.publicPort,
        method: 'POST',
        path: '/api/bot-rooms',
        body: {
          title: 'Blue-Green Coexistence Room',
          botIds: [botARes.json.bot.id, botBRes.json.bot.id],
          maxBotTurns: 1,
        },
      });
      assert.equal(roomRes.statusCode, 201, roomRes.text);
      const roomId = roomRes.json.room.id;

      // Seed in-progress session, generating sidechat, and running room turn before cutover.
      const seeded = seedCoexistenceWork(stateDir, roomId);

      // Hold an active real SSE stream (/api/im/stream) on slot A so slot A stays alive in drain during coexistence.
      const sseOnA = await openSseStream(t, { port: sup.publicPort, path: '/api/im/stream' });
      assert.equal(sseOnA.statusCode, 200);
      assert.match(sseOnA.headers['content-type'] ?? '', /^text\/event-stream\b/);
      await sseOnA.waitForText(': connected', 4000);

      // Continuously probe public HTTP endpoints across the entire hot cutover.
      const probe = startContinuousHttpProbe({
        port: sup.publicPort,
        paths: ['/api/health', '/api/readiness'],
        intervalMs: 25,
      });

      process.kill(sup.pid, 'SIGUSR2');

      // Wait for atomic cutover to slot B AND real SSE event: draining from slot A.
      await waitForLogMatch(sup, () => sup.switches().length >= 1, 'traffic switch to slot B', 20_000);
      const drainingFrame = await sseOnA.waitForEvent('draining', 8000);
      assert.equal(drainingFrame.event, 'draining');
      assert.equal(drainingFrame.json?.reason, 'signal:SIGTERM');
      assert.equal(drainingFrame.json?.graceMs, 10000);

      const probeStats = await probe.stop();
      assert.ok(probeStats.total >= 5, `expected continuous probes during cutover, got ${probeStats.total}`);
      assert.deepEqual(probeStats.failures, [], `zero HTTP failures expected during cutover: ${JSON.stringify(probeStats.failures)}`);

      const bootsAfterCutover = sup.slotBoots();
      assert.equal(bootsAfterCutover.length, 2);
      const slotBPort = bootsAfterCutover[1].port;
      assert.equal(bootsAfterCutover[1].deferBackground, true, 'slot B must boot with RAW_AGENT_DEFER_BACKGROUND_TASKS=1');
      assert.notEqual(slotBPort, slotAPort);
      assert.notEqual(slotBPort, sup.publicPort);

      // Both real daemon instances are now simultaneously alive on the shared stateDir:
      // slot A has entered draining (stopped accepting new connections via server.close() while
      // keeping our live SSE stream open and holding runtime-recovery.lock.db), while slot B
      // serves the public proxy port in standby (backgroundTasksActive=false).
      assert.equal(sup.oldSlotExits().length, 0, 'slot A must still be alive while draining our open SSE stream');
      assert.equal(sseOnA.isEnded(), false, 'SSE stream on slot A must stay open until client closes or grace expires');

      const publicDuringCoexist = await sendHttp({ port: sup.publicPort, path: '/api/readiness' });
      assert.equal(publicDuringCoexist.statusCode, 200);
      assert.equal(publicDuringCoexist.json?.ready, true);
      assert.equal(
        publicDuringCoexist.json?.backgroundTasksActive,
        false,
        'standby slot B must report backgroundTasksActive=false while slot A is still draining',
      );
      assert.equal(isRecoveryLockHeld(stateDir), true, 'slot A must still hold runtime-recovery.lock.db during drain');

      // Foreground HTTP traffic succeeds on slot B during coexistence.
      const warmSessionRes = await sendHttp({
        port: sup.publicPort,
        method: 'POST',
        path: '/api/sessions',
        body: { mode: 'chat', title: 'Warm slot B session', message: 'hello during coexistence', autoRun: false },
      });
      assert.equal(warmSessionRes.statusCode, 201, warmSessionRes.text);

      // Enqueue a new Room turn via slot B during coexistence; standby scheduler must NOT execute it yet.
      const queuedMsgRes = await sendHttp({
        port: sup.publicPort,
        method: 'POST',
        path: `/api/bot-rooms/${roomId}/messages`,
        body: { text: 'Wait until background handover', mentions: [botARes.json.bot.id] },
      });
      assert.equal(queuedMsgRes.statusCode, 202, queuedMsgRes.text);
      const queuedTurnId = queuedMsgRes.json.turn.id;

      const schedDuringStandby = await sendHttp({
        port: sup.publicPort,
        method: 'POST',
        path: '/api/scheduler/run',
      });
      assert.equal(schedDuringStandby.statusCode, 200);

      // Verify coexistence guardrails: none of slot A's active work was prematurely marked interrupted or recovered.
      const runningSessionDuring = await sendHttp({
        port: sup.publicPort,
        path: `/api/sessions/${seeded.runningSessionId}`,
      });
      assert.equal(runningSessionDuring.statusCode, 200);
      assert.equal(
        runningSessionDuring.json?.session?.status,
        'running',
        'standby slot B must not mark slot A running session as process_interrupted during coexistence',
      );
      assert.equal(
        readSidechatStatus(stateDir, seeded.sidechatSessionId, seeded.sidechatThreadId)?.status,
        'generating',
        'standby slot B must not prematurely recover generating sidechat during coexistence',
      );
      const turnsDuring = await sendHttp({ port: sup.publicPort, path: `/api/bot-rooms/${roomId}/turns` });
      assert.equal(turnsDuring.statusCode, 200);
      assert.equal(
        turnsDuring.json.turns.find((turn) => turn.id === seeded.runningTurnId)?.status,
        'running',
        'standby slot B must not recover running room turn during coexistence',
      );
      assert.equal(
        turnsDuring.json.turns.find((turn) => turn.id === queuedTurnId)?.status,
        'queued',
        'standby slot B must not run queued room turn before background activation',
      );

      // Reconnect a fresh SSE client through publicPort -> reaches slot B cleanly.
      const sseOnB = await openSseStream(t, { port: sup.publicPort, path: '/api/im/stream' });
      assert.equal(sseOnB.statusCode, 200);
      await sseOnB.waitForText(': connected', 4000);

      // Release slot A's draining SSE stream -> slot A exits cleanly, supervisor hands over background ownership to slot B.
      sseOnA.close();
      await waitForLogMatch(sup, () => sup.oldSlotExits().length >= 1, 'old slot A clean exit', 10_000);
      const exitA = sup.oldSlotExits()[0];
      assert.equal(exitA.label, 'A');
      assert.equal(exitA.code, '0');
      assert.equal(exitA.forced, false);
      assert.equal(isPidAlive(exitA.pid), false, 'slot A process must have exited');

      await waitForLogMatch(sup, () => sup.activations().length >= 1, 'slot B background activation', 10_000);
      const slotBActivated = await waitForPublicReadiness(sup, (r) => r.backgroundTasksActive === true, 10_000);
      assert.equal(slotBActivated.backgroundTasksActive, true);
      assert.equal(isRecoveryLockHeld(stateDir), true, 'slot B must now hold runtime-recovery.lock.db');

      // Deferred recovery now ran on slot B after taking ownership!
      const recoveredSession = await sendHttp({
        port: sup.publicPort,
        path: `/api/sessions/${seeded.runningSessionId}`,
      });
      assert.equal(recoveredSession.statusCode, 200);
      assert.equal(recoveredSession.json?.session?.status, 'failed');
      assert.equal(recoveredSession.json?.session?.metadata?.outcome?.reason, 'process_interrupted');
      assert.equal(recoveredSession.json?.session?.activeWriterRunId, undefined);

      const recoveredSidechat = readSidechatStatus(stateDir, seeded.sidechatSessionId, seeded.sidechatThreadId);
      assert.equal(recoveredSidechat?.status, 'failed');
      assert.equal(recoveredSidechat?.messages.at(-1)?.error, 'interrupted');

      // Trigger scheduler (or wait for activated ticker) and verify both recovered & queued room turns.
      await sendHttp({ port: sup.publicPort, method: 'POST', path: '/api/scheduler/run' });
      const finalTurns = await waitUntil(async () => {
        const res = await sendHttp({ port: sup.publicPort, path: `/api/bot-rooms/${roomId}/turns` });
        const turns = res.json?.turns ?? [];
        const queued = turns.find((turn) => turn.id === queuedTurnId);
        return queued?.status === 'completed' ? turns : false;
      }, { timeoutMs: 8000, intervalMs: 50 });

      const recoveredRoomTurn = finalTurns.find((turn) => turn.id === seeded.runningTurnId);
      assert.equal(recoveredRoomTurn?.status, 'unknown');
      assert.equal(recoveredRoomTurn?.terminationReason, 'interrupted_requires_review');

      sseOnB.close();
      const [supCode] = await sup.stopGracefully(8000);
      assert.equal(supCode, 0, `supervisor should exit cleanly on SIGTERM\n${sup.getLogs()}`);
      assert.equal(isRecoveryLockHeld(stateDir), false, 'runtime-recovery.lock.db must be free after supervisor shutdown');
    },
  );

  test(
    'real daemon restart-request triggers zero-downtime blue-green cutover with Bearer auth forwarding and acknowledges restart_request on slot B [AC:daemon-blue-green-phase2a#AC-1]',
    { timeout: 40_000, skip: SKIP_POSIX },
    async (t) => {
      const dir = createTempDir(t, 'bg-e2e-restart-req');
      const stateDir = join(dir, 'state');
      const authToken = 'bg-e2e-bearer-token-42';
      const authHeaders = { authorization: `Bearer ${authToken}` };
      const sup = await startSupervisor(t, {
        dir,
        stateDir,
        envOverrides: {
          SUPERVISOR_POLL_MS: '100',
          RAW_AGENT_AUTH_TOKEN: authToken,
          RAW_AGENT_SHUTDOWN_GRACE_MS: '4000',
        },
      });

      await waitForPublicReadiness(sup, (r) => r.backgroundTasksActive === true);
      const unauthReq = await sendHttp({ port: sup.publicPort, path: '/api/daemon/restart-request' });
      assert.equal(unauthReq.statusCode, 401, 'unauthenticated request through proxy must still be rejected by daemon');
      const beforeReq = await sendHttp({
        port: sup.publicPort,
        path: '/api/daemon/restart-request',
        headers: authHeaders,
      });
      assert.equal(beforeReq.statusCode, 200);
      assert.equal(beforeReq.json?.restartRequest, null);

      const probe = startContinuousHttpProbe({ port: sup.publicPort, paths: ['/api/health'], intervalMs: 25 });

      withSqliteStore(stateDir, (store) => {
        store.setDaemonControl('restart_request', {
          requestedAt: new Date().toISOString(),
          runId: 'sheal_bg_e2e_cutover',
          reason: 'phase2a_e2e_test',
        });
      });

      await waitForLogMatch(sup, () => sup.switches().length >= 1, 'restart-request traffic switch', 20_000);
      await waitForLogMatch(sup, () => sup.oldSlotExits().length >= 1, 'old slot A exit', 10_000);
      await waitForLogMatch(sup, () => sup.activations().length >= 1, 'slot B activation', 10_000);
      await waitForLogMatch(
        sup,
        (logs) => logs.includes('restart-request acknowledged'),
        'restart-request ACK',
        10_000,
      );

      const probeStats = await probe.stop();
      assert.ok(probeStats.total >= 5);
      assert.deepEqual(probeStats.failures, [], `unexpected HTTP failures during restart-request cutover: ${JSON.stringify(probeStats.failures)}`);

      const afterReq = await sendHttp({
        port: sup.publicPort,
        path: '/api/daemon/restart-request',
        headers: authHeaders,
      });
      assert.equal(afterReq.statusCode, 200);
      assert.equal(afterReq.json?.restartRequest, null, 'restart-request must be cleared after ACK');

      const [switchB] = sup.switches();
      const [exitA] = sup.oldSlotExits();
      assert.equal(exitA.code, '0');
      assert.equal(exitA.forced, false);
      assert.notEqual(switchB.pid, exitA.pid);
      assert.equal(isPidAlive(exitA.pid), false);
      assert.equal(isPidAlive(switchB.pid), true);

      const readyB = await waitForPublicReadiness(sup, (r) => r.backgroundTasksActive === true, 8000);
      assert.equal(readyB.ready, true);
      assert.equal(readyB.backgroundTasksActive, true);
    },
  );

  test(
    'WebSocket / HTTP Upgrade tunnel stays alive across cutover, receives draining from slot A, and routes new upgrades to slot B [AC:daemon-blue-green-phase2a#AC-1]',
    { timeout: 25_000, skip: SKIP_POSIX },
    async (t) => {
      const dir = createTempDir(t, 'bg-e2e-ws-cutover');
      const stateDir = join(dir, 'state');
      const { scriptPath } = writeWsDrainFixture(dir);
      const sup = await startSupervisor(t, {
        dir,
        stateDir,
        daemonEntry: scriptPath,
        envOverrides: {
          SUPERVISOR_POLL_MS: '80',
          SUPERVISOR_READY_TIMEOUT_MS: '5000',
          SUPERVISOR_SHUTDOWN_GRACE_MS: '4000',
        },
      });

      const ready1 = await waitForPublicReadiness(sup, (r) => r.gen === 1 && r.backgroundTasksActive === true, 8000);
      assert.equal(ready1.gen, 1);

      // Establish a bidirectional WebSocket upgrade tunnel on slot A before cutover.
      const wsA = await openUpgradeTunnel(t, {
        port: sup.publicPort,
        path: '/ws/live?slot=first',
        headPayload: 'hello-head\n',
      });
      assert.match(wsA.headerText, /^HTTP\/1\.1 101 Switching Protocols/i);
      assert.match(wsA.headerText, /X-Slot-Gen:\s*1\b/i);
      await wsA.waitForBody('gen1:hello-head\n');

      const probe = startContinuousHttpProbe({ port: sup.publicPort, paths: ['/api/whoami'], intervalMs: 20 });

      process.kill(sup.pid, 'SIGUSR2');

      await waitForLogMatch(sup, () => sup.switches().length >= 1, 'WS cutover switch to slot B', 8000);
      // Slot A receives SIGTERM and notifies the open WS tunnel without breaking it mid-cutover.
      await wsA.waitForBody('DRAINING:gen1\n', 5000);

      // Existing WS tunnel on slot A can still exchange frames while slot B serves new traffic!
      wsA.socket.write('final-frame-on-A\n');
      await wsA.waitForBody('gen1:final-frame-on-A\n', 4000);

      // A new Upgrade request through the same public port now tunnels to slot B (gen 2).
      const wsB = await openUpgradeTunnel(t, {
        port: sup.publicPort,
        path: '/ws/live?slot=second',
        headPayload: 'after-cutover\n',
      });
      assert.match(wsB.headerText, /^HTTP\/1\.1 101 Switching Protocols/i);
      assert.match(wsB.headerText, /X-Slot-Gen:\s*2\b/i);
      await wsB.waitForBody('gen2:after-cutover\n', 4000);

      const probeStats = await probe.stop();
      assert.ok(probeStats.total >= 3);
      assert.deepEqual(probeStats.failures, [], `unexpected HTTP failures during WS cutover: ${JSON.stringify(probeStats.failures)}`);

      // Closing wsA allows slot A to finish draining and exit cleanly -> activates slot B.
      wsA.socket.destroy();
      await waitForLogMatch(sup, () => sup.oldSlotExits().length >= 1, 'slot A clean exit after WS close', 6000);
      const [exitA] = sup.oldSlotExits();
      assert.equal(exitA.code, '0');
      assert.equal(exitA.forced, false);

      await waitForPublicReadiness(sup, (r) => r.gen === 2 && r.backgroundTasksActive === true, 6000);
      wsB.socket.write('post-handover-frame\n');
      await wsB.waitForBody('gen2:post-handover-frame\n', 4000);
      wsB.socket.destroy();
    },
  );

  test(
    'candidate boot crash during restart-request rolls back cleanly, keeps real daemon slot A untouched, leaves restart-request pending, and recovers on a new request [AC:daemon-blue-green-phase2a#AC-2]',
    { timeout: 45_000, skip: SKIP_POSIX },
    async (t) => {
      const dir = createTempDir(t, 'bg-e2e-rollback-crash');
      const stateDir = join(dir, 'state');
      const { scriptPath, genFile, eventsFile } = writeRealDaemonWrapper(dir, { crashOnGen: 2 });
      const sup = await startSupervisor(t, {
        dir,
        stateDir,
        daemonEntry: scriptPath,
        envOverrides: {
          SUPERVISOR_POLL_MS: '100',
          SUPERVISOR_READY_TIMEOUT_MS: '15000',
          RAW_AGENT_SHUTDOWN_GRACE_MS: '4000',
        },
      });

      await waitForPublicReadiness(sup, (r) => r.backgroundTasksActive === true);
      const slotAEvent = readJsonlEvents(eventsFile).find((ev) => ev.gen === 1 && ev.event === 'boot');
      assert.ok(slotAEvent, 'gen 1 real daemon must have booted');

      const probe = startContinuousHttpProbe({ port: sup.publicPort, paths: ['/api/health', '/api/readiness'], intervalMs: 25 });

      const failedRequest = {
        requestedAt: '2026-12-30T01:00:00.000Z',
        runId: 'sheal_crash_rollback',
      };
      withSqliteStore(stateDir, (store) => {
        store.setDaemonControl('restart_request', failedRequest);
      });

      await waitForLogMatch(
        sup,
        (logs) => logs.includes('failed readiness — rolling back, keeping slot A active'),
        'candidate boot crash rollback',
        10_000,
      );
      await sleep(300);

      const probeStats = await probe.stop();
      assert.ok(probeStats.total >= 5);
      assert.deepEqual(probeStats.failures, [], `rollback must not interrupt slot A traffic: ${JSON.stringify(probeStats.failures)}`);

      // No spin-loop past gen 2, no SIGTERM sent to slot A, restart-request still unacknowledged.
      assert.equal(Number(readFileSync(genFile, 'utf8').trim()), 2, 'must not spin-spawn gen 3 for the same failed request');
      assert.equal(isPidAlive(slotAEvent.pid), true, 'slot A real daemon must remain alive');
      assert.equal(
        readJsonlEvents(eventsFile).some((ev) => ev.gen === 1 && ev.event === 'sigterm'),
        false,
        'slot A must never receive SIGTERM on failed candidate rollback',
      );
      const pendingReq = await sendHttp({ port: sup.publicPort, path: '/api/daemon/restart-request' });
      assert.equal(pendingReq.statusCode, 200);
      assert.deepEqual(pendingReq.json?.restartRequest, failedRequest, 'failed restart-request must stay unacknowledged');

      // Submitting a new restart-request key recovers cleanly into gen 3 (real daemon) and ACKs it.
      withSqliteStore(stateDir, (store) => {
        store.setDaemonControl('restart_request', {
          requestedAt: '2026-12-30T01:05:00.000Z',
          runId: 'sheal_recover_gen3',
        });
      });

      await waitForLogMatch(sup, () => sup.switches().length >= 1, 'recovery cutover to gen 3', 20_000);
      await waitForLogMatch(sup, (logs) => logs.includes('restart-request acknowledged'), 'recovery ACK', 10_000);
      await waitForLogMatch(sup, () => sup.activations().length >= 1, 'gen 3 background activation', 10_000);

      const afterRecover = await sendHttp({ port: sup.publicPort, path: '/api/daemon/restart-request' });
      assert.equal(afterRecover.json?.restartRequest, null);
      assert.equal(Number(readFileSync(genFile, 'utf8').trim()), 3);
    },
  );

  test(
    'candidate readiness timeout (503 hung boot) cleans up candidate and keeps real daemon slot A serving without SIGTERM [AC:daemon-blue-green-phase2a#AC-2]',
    { timeout: 35_000, skip: SKIP_POSIX },
    async (t) => {
      const dir = createTempDir(t, 'bg-e2e-rollback-timeout');
      const stateDir = join(dir, 'state');
      const { scriptPath, eventsFile } = writeRealDaemonWrapper(dir, { hangReadinessOnGen: 2 });
      const sup = await startSupervisor(t, {
        dir,
        stateDir,
        daemonEntry: scriptPath,
        envOverrides: {
          SUPERVISOR_POLL_MS: '120',
          SUPERVISOR_READY_TIMEOUT_MS: '1500',
        },
      });

      await waitForPublicReadiness(sup, (r) => r.backgroundTasksActive === true, 15_000);
      const slotA = readJsonlEvents(eventsFile).find((ev) => ev.gen === 1 && ev.event === 'boot');
      assert.ok(slotA);

      const probe = startContinuousHttpProbe({ port: sup.publicPort, paths: ['/api/health', '/api/readiness'], intervalMs: 25 });

      process.kill(sup.pid, 'SIGUSR2');

      await waitForLogMatch(
        sup,
        (logs) => logs.includes('failed readiness — rolling back, keeping slot A active'),
        'readiness timeout rollback',
        10_000,
      );

      const probeStats = await probe.stop();
      assert.ok(probeStats.total >= 5);
      assert.deepEqual(probeStats.failures, [], `readiness timeout rollback must keep slot A serving cleanly: ${JSON.stringify(probeStats.failures)}`);

      const gen2Boot = readJsonlEvents(eventsFile).find((ev) => ev.gen === 2 && ev.event === 'boot');
      assert.ok(gen2Boot, 'candidate gen 2 should have booted before timing out');
      await waitUntil(() => !isPidAlive(gen2Boot.pid), { timeoutMs: 4000, intervalMs: 25 });

      assert.equal(isPidAlive(slotA.pid), true, 'slot A must remain alive after candidate timeout rollback');
      assert.equal(
        readJsonlEvents(eventsFile).some((ev) => ev.gen === 1 && ev.event === 'sigterm'),
        false,
        'slot A must not receive SIGTERM on readiness timeout rollback',
      );
      const readyAfter = await sendHttp({ port: sup.publicPort, path: '/api/readiness' });
      assert.equal(readyAfter.statusCode, 200);
      assert.equal(readyAfter.json?.ready, true);
      assert.equal(readyAfter.json?.backgroundTasksActive, true);
    },
  );

  test(
    'stopChild grace aligns with RAW_AGENT_SHUTDOWN_GRACE_MS (>2s real SSE drain exits cleanly with code 0) [AC:daemon-blue-green-phase2a#AC-3]',
    { timeout: 45_000, skip: SKIP_POSIX },
    async (t) => {
      // Real daemon drains an open /api/im/stream SSE for 2400ms (> old 2000ms hard-kill bug) and exits cleanly with code 0.
      const dirSlow = createTempDir(t, 'bg-e2e-grace-slow');
      const stateDirSlow = join(dirSlow, 'state');
      const supSlow = await startSupervisor(t, {
        dir: dirSlow,
        stateDir: stateDirSlow,
        envOverrides: {
          RAW_AGENT_SHUTDOWN_PRE_DRAIN_MS: '200',
          RAW_AGENT_SHUTDOWN_GRACE_MS: '6000',
          RAW_AGENT_DEFER_BACKGROUND_FALLBACK_MS: '300000',
        },
      });

      await waitForPublicReadiness(supSlow, (r) => r.backgroundTasksActive === true);

      const sseOnA = await openSseStream(t, { port: supSlow.publicPort, path: '/api/im/stream' });
      assert.equal(sseOnA.statusCode, 200);
      await sseOnA.waitForText(': connected', 4000);

      process.kill(supSlow.pid, 'SIGUSR2');
      await waitForLogMatch(supSlow, () => supSlow.switches().length >= 1, 'slow-drain traffic switch', 20_000);
      await sseOnA.waitForEvent('draining', 8000);
      const drainStartedAt = Date.now();

      // Hold the SSE open past the legacy 2000ms hard-kill threshold.
      await sleep(2400);
      assert.equal(supSlow.oldSlotExits().length, 0, 'slot A must NOT be SIGKILLed at 2000ms while draining within grace');
      assert.equal(sseOnA.isEnded(), false, 'SSE stream must remain open past 2000ms within configured grace window');
      assert.equal(isRecoveryLockHeld(stateDirSlow), true, 'slot A must still hold runtime-recovery.lock.db during slow drain');

      // Now close the SSE -> slot A exits cleanly (code=0, forced=false).
      sseOnA.close();
      await waitForLogMatch(supSlow, () => supSlow.oldSlotExits().length >= 1, 'slow-drain clean exit', 10_000);
      const slowElapsed = Date.now() - drainStartedAt;
      const [exitSlow] = supSlow.oldSlotExits();
      assert.equal(exitSlow.code, '0');
      assert.equal(exitSlow.forced, false, `expected clean drain exit, not SIGKILL\n${supSlow.getLogs()}`);
      assert.ok(slowElapsed >= 2300, `expected >2000ms graceful drain duration, got ${slowElapsed}ms`);

      await waitForPublicReadiness(supSlow, (r) => r.backgroundTasksActive === true, 10_000);
      await supSlow.stopGracefully(8000);
    },
  );

  test(
    'stopChild escalates a stuck old slot ignoring SIGTERM past grace to SIGKILL and hands over to slot B [AC:daemon-blue-green-phase2a#AC-3]',
    { timeout: 25_000, skip: SKIP_POSIX },
    async (t) => {
      // Stuck old slot ignoring SIGTERM past SUPERVISOR_SHUTDOWN_GRACE_MS=500 is killed via SIGKILL and hands over to slot B.
      const dirStuck = createTempDir(t, 'bg-e2e-grace-sigkill');
      const stateDirStuck = join(dirStuck, 'state');
      const { scriptPath: stuckScript } = writeStuckAndSerializationFixture(dirStuck, { ignoreSigtermOnGen: 1 });
      const supStuck = await startSupervisor(t, {
        dir: dirStuck,
        stateDir: stateDirStuck,
        daemonEntry: stuckScript,
        envOverrides: {
          SUPERVISOR_POLL_MS: '80',
          SUPERVISOR_READY_TIMEOUT_MS: '5000',
          SUPERVISOR_SHUTDOWN_GRACE_MS: '500',
        },
      });

      await waitForPublicReadiness(supStuck, (r) => r.gen === 1, 8000);
      const probe = startContinuousHttpProbe({ port: supStuck.publicPort, paths: ['/api/whoami'], intervalMs: 25 });
      const cutoverStartedAt = Date.now();
      process.kill(supStuck.pid, 'SIGUSR2');

      await waitForLogMatch(supStuck, () => supStuck.switches().length >= 1, 'stuck-slot switch', 8000);
      await waitForLogMatch(supStuck, () => supStuck.oldSlotExits().length >= 1, 'stuck-slot SIGKILL exit', 6000);
      const killElapsed = Date.now() - cutoverStartedAt;

      const probeStats = await probe.stop();
      assert.deepEqual(probeStats.failures, [], `traffic to slot B must stay healthy while stuck slot A waits for SIGKILL: ${JSON.stringify(probeStats.failures)}`);

      const [exitStuck] = supStuck.oldSlotExits();
      assert.equal(exitStuck.forced, true);
      assert.equal(exitStuck.code, 'SIGKILL');
      assert.equal(isPidAlive(exitStuck.pid), false);
      assert.ok(killElapsed >= 450, `expected SIGKILL to wait for ~500ms grace, elapsed=${killElapsed}ms`);
      assert.match(supStuck.getLogs(), /sending SIGKILL/);

      await waitForPublicReadiness(supStuck, (r) => r.gen === 2 && r.backgroundTasksActive === true, 6000);
    },
  );

  test(
    'back-to-back SIGUSR2 signals serialize cutovers so at most 2 daemon instances ever coexist on SQLite [AC:daemon-blue-green-phase2a#AC-1] [AC:daemon-blue-green-phase2a#AC-4]',
    { timeout: 25_000, skip: SKIP_POSIX },
    async (t) => {
      const dir = createTempDir(t, 'bg-e2e-serialize-max2');
      const stateDir = join(dir, 'state');
      const { scriptPath, eventsFile } = writeStuckAndSerializationFixture(dir, { drainDelayMs: 900 });
      const sup = await startSupervisor(t, {
        dir,
        stateDir,
        daemonEntry: scriptPath,
        envOverrides: {
          SUPERVISOR_POLL_MS: '80',
          SUPERVISOR_READY_TIMEOUT_MS: '5000',
          SUPERVISOR_SHUTDOWN_GRACE_MS: '4000',
        },
      });

      await waitForPublicReadiness(sup, (r) => r.gen === 1 && r.backgroundTasksActive === true, 8000);
      const probe = startContinuousHttpProbe({ port: sup.publicPort, paths: ['/api/whoami'], intervalMs: 20 });

      // Trigger first cutover (gen 1 -> gen 2).
      process.kill(sup.pid, 'SIGUSR2');
      await waitForLogMatch(sup, () => sup.switches().length >= 1, 'first switch to gen 2', 8000);

      // Immediately trigger second cutover while gen 1 is still in its 450ms drain window!
      assert.equal(sup.oldSlotExits().length, 0, 'gen 1 should still be draining when second SIGUSR2 fires');
      process.kill(sup.pid, 'SIGUSR2');

      // Wait for second cutover (gen 2 -> gen 3) and full activation of gen 3.
      await waitForLogMatch(sup, () => sup.switches().length >= 2, 'second switch to gen 3', 10_000);
      await waitForLogMatch(sup, () => sup.oldSlotExits().length >= 2, 'both gen 1 and gen 2 exited', 10_000);
      await waitForPublicReadiness(sup, (r) => r.gen === 3 && r.backgroundTasksActive === true, 8000);

      const probeStats = await probe.stop();
      assert.ok(probeStats.total >= 5);
      assert.deepEqual(probeStats.failures, [], `unexpected HTTP failures during back-to-back cutovers: ${JSON.stringify(probeStats.failures)}`);

      const events = readJsonlEvents(eventsFile);
      const gen1ExitIdx = events.findIndex((ev) => ev.gen === 1 && ev.event === 'exit');
      const gen3BootIdx = events.findIndex((ev) => ev.gen === 3 && ev.event === 'boot');
      const gen2ExitIdx = events.findIndex((ev) => ev.gen === 2 && ev.event === 'exit');
      const gen3BgIdx = events.findIndex((ev) => ev.gen === 3 && ev.event === 'bg_activated');

      assert.ok(gen1ExitIdx >= 0 && gen3BootIdx > gen1ExitIdx, 'gen 3 must not boot until gen 1 has exited');
      assert.ok(gen2ExitIdx >= 0 && gen3BgIdx > gen2ExitIdx, 'gen 3 background activation must happen strictly after gen 2 exits');
      assert.ok(
        maxConcurrentLiveGenerations(events) <= 2,
        `expected <= 2 concurrent daemon instances on SQLite, saw peak=${maxConcurrentLiveGenerations(events)}`,
      );
    },
  );
});
