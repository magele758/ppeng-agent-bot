#!/usr/bin/env node
/**
 * 一键本地调试：先编译 core + daemon，再并行启动 daemon 与 Next（带 DAEMON_PROXY_TARGET）。
 * 端口冲突时在首选端口起向后退避（daemon / web 各 span 个候选）。
 * 用法：pnpm run dev
 */
import dotenv from 'dotenv';
import { realpathSync } from 'node:fs';
import { devWebHost, syncDevHttps } from './dev-tailnet-https.mjs';
import { runDevProcesses } from './dev-lab-processes.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { resolveBin, sanitizeScriptEnv } from './spawn-utils.mjs';
import { pickPort, writeDevLabPortsFile } from './port-utils.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// Repo-root `.env`：与 daemon(dotenv/config)同源，便于 RAW_AGENT_AUTH_TOKEN 同时注入 Next middleware
dotenv.config({ path: join(root, '.env') });

const SIGNAL_EXITS = new Set([129, 130, 143]);

export function stolenPortFailure(output, code) {
  if (SIGNAL_EXITS.has(code)) return false;
  return String(output ?? '').includes('EADDRINUSE');
}

async function pickAvoiding(pick, preferred, span, banned) {
  let start = Number(preferred);
  for (let i = 0; i < span; i += 1) {
    const port = await pick(start, span);
    if (!banned.has(port)) return port;
    start = port + 1;
  }
  throw new Error(`No free port outside occupied set near ${preferred}`);
}

export async function waitForLabReady({
  labUrl,
  signal,
  timeoutMs = 20_000,
  intervalMs = 350,
  probe = async (url, abortSignal) => {
    const res = await fetch(`${url}/api/auth/me`, { signal: abortSignal });
    return res.status < 500;
  }
}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) return false;
    try {
      if (await probe(labUrl, signal)) return true;
    } catch {
      /* keep polling until timeout or abort */
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return false;
}

export async function launchDevLab({
  env = process.env,
  run = runDevProcesses,
  pick = pickPort,
  log = console,
  writePorts = writeDevLabPortsFile,
  labRoot = root,
  waitReady = waitForLabReady
} = {}) {
  const preferredDaemon = Number(env.RAW_AGENT_DAEMON_PORT ?? 27070);
  const preferredWeb = Number(env.RAW_AGENT_WEB_PORT ?? env.PORT ?? 23000);
  const span = Math.max(1, Number(env.RAW_AGENT_PORT_SPAN ?? 20));
  const banned = new Set();
  let compiled = false;
  for (let attempt = 0; attempt < span; attempt += 1) {
    const daemonPort = await pickAvoiding(pick, preferredDaemon, span, banned);
    let webPort = await pickAvoiding(pick, preferredWeb, span, banned);
    if (webPort === daemonPort) webPort = await pickAvoiding(pick, daemonPort + 1, span, banned);
    const proxyTarget = `http://127.0.0.1:${daemonPort}`;
    if (daemonPort !== preferredDaemon) log.warn(`[dev-lab] daemon port ${preferredDaemon} busy → backoff to ${daemonPort}`);
    if (webPort !== preferredWeb) log.warn(`[dev-lab] web port ${preferredWeb} busy → backoff to ${webPort}`);
    const portsInfo = {
      daemonPort, webPort, proxyTarget,
      labUrl: `http://127.0.0.1:${webPort}`,
      daemonUrl: proxyTarget,
      preferred: { daemon: preferredDaemon, web: preferredWeb },
      at: new Date().toISOString()
    };
    const childEnv = sanitizeScriptEnv({
      ...env,
      RAW_AGENT_DAEMON_PORT: String(daemonPort),
      RAW_AGENT_LAB_URL: portsInfo.labUrl,
      DAEMON_PROXY_TARGET: proxyTarget,
      PORT: String(webPort)
    });
    const httpsAbort = new AbortController();
    let output = '';
    const publishReadyBanner = (ready) => {
      log.log('');
      log.log('[dev-lab] ────────────────────────────────────────');
      log.log(`[dev-lab] Agent Lab  → ${portsInfo.labUrl}${ready ? ' (ready)' : ' (starting…)'}`);
      log.log(`[dev-lab] Daemon API → ${portsInfo.daemonUrl}`);
      log.log('[dev-lab] ports file → .agent-state/dev-lab.ports.json');
      log.log('[dev-lab] ────────────────────────────────────────');
      log.log('');
    };
    const code = await run({
      cwd: labRoot,
      build: compiled ? undefined : { name: 'compile', command: resolveBin('pnpm'), args: ['exec', 'tsc', '-b', 'packages/core', 'apps/daemon'] },
      services: [
        { name: 'daemon', command: process.execPath, args: ['apps/daemon/dist/server.js'], env: childEnv },
        { name: 'web', command: resolveBin('pnpm'), args: ['--filter', '@ppeng/agent-lab-web', 'run', 'dev', '-p', String(webPort), '-H', devWebHost(labRoot)], env: childEnv }
      ],
      onReady: () => {
        portsInfo.at = new Date().toISOString();
        writePorts(join(labRoot, '.agent-state', 'dev-lab.ports.json'), portsInfo);
        log.log(`[dev-lab] waiting for Agent Lab (${portsInfo.labUrl}) to respond…`);
        void waitReady({ labUrl: portsInfo.labUrl, signal: httpsAbort.signal }).then((ready) => {
          if (httpsAbort.signal.aborted) return;
          publishReadyBanner(ready);
          void syncDevHttps({ root: labRoot, webPort, signal: httpsAbort.signal });
        });
      },
      onStop: () => httpsAbort.abort(),
      onOutput: (_name, chunk) => { output += chunk; }
    });
    compiled = true;
    if (!stolenPortFailure(output, code)) return code ?? 0;
    log.warn(`[dev-lab] port ${webPort} stolen after selection → retry`);
    banned.add(daemonPort);
    banned.add(webPort);
  }
  throw new Error(`No free port after ${span} stolen-port retries`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await launchDevLab();
}
