import http from 'node:http';
import net from 'node:net';

export const DEFAULT_SUPERVISOR_SHUTDOWN_GRACE_MS = 8_000;
export const DEFAULT_DAEMON_SHUTDOWN_GRACE_MS = 5_000;
export const DEFAULT_DAEMON_PRE_DRAIN_MS = 0;
export const DAEMON_SHUTDOWN_SAFETY_MARGIN_MS = 3_000;
export const MAX_SHUTDOWN_GRACE_MS = 86_400_000;

const DISABLED_FLAG_VALUES = new Set(['0', 'false', 'no', 'off']);
const MAX_PORT_ALLOCATION_ATTEMPTS = 24;

const REQUEST_HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'expect',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'upgrade'
]);

const PROTECTED_REQUEST_HEADERS = new Set([
  'content-length',
  'transfer-encoding',
  'host',
  'authorization'
]);

const RESPONSE_HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'upgrade',
  'transfer-encoding'
]);

function readTrimmedString(value) {
  if (typeof value === 'string') return value.trim();
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

function parseOptionalMs(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0 || value > MAX_SHUTDOWN_GRACE_MS) {
      return null;
    }
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed || !/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_SHUTDOWN_GRACE_MS) {
      return null;
    }
    return parsed;
  }
  return null;
}

export function isBlueGreenEnabled(env = process.env) {
  const primary = readTrimmedString(env?.SUPERVISOR_BLUE_GREEN);
  const raw = primary || readTrimmedString(env?.RAW_AGENT_SUPERVISOR_BLUE_GREEN);
  if (!raw) return true;
  return !DISABLED_FLAG_VALUES.has(raw.toLowerCase());
}

export function resolveStopChildGraceMs(env = process.env, explicitSupervisorGraceMs) {
  const explicitSup = parseOptionalMs(explicitSupervisorGraceMs);
  const envSup = parseOptionalMs(env?.SUPERVISOR_SHUTDOWN_GRACE_MS);
  const hasExplicitSup = explicitSup !== null || envSup !== null;
  const supervisorGraceMs = explicitSup ?? envSup ?? DEFAULT_SUPERVISOR_SHUTDOWN_GRACE_MS;

  const envDaemonGrace = parseOptionalMs(env?.RAW_AGENT_SHUTDOWN_GRACE_MS);
  const envPreDrain = parseOptionalMs(env?.RAW_AGENT_SHUTDOWN_PRE_DRAIN_MS);

  if (envDaemonGrace !== null || envPreDrain !== null) {
    const daemonGraceMs = envDaemonGrace ?? DEFAULT_DAEMON_SHUTDOWN_GRACE_MS;
    const preDrainMs = envPreDrain ?? DEFAULT_DAEMON_PRE_DRAIN_MS;
    const daemonBudget = daemonGraceMs + preDrainMs + DAEMON_SHUTDOWN_SAFETY_MARGIN_MS;
    return Math.max(supervisorGraceMs, daemonBudget);
  }

  if (hasExplicitSup) {
    return supervisorGraceMs;
  }

  return Math.max(
    DEFAULT_SUPERVISOR_SHUTDOWN_GRACE_MS,
    DEFAULT_DAEMON_SHUTDOWN_GRACE_MS + DAEMON_SHUTDOWN_SAFETY_MARGIN_MS
  );
}

export function parseSlotPorts(env = process.env) {
  const raw = typeof env?.SUPERVISOR_SLOT_PORTS === 'string' ? env.SUPERVISOR_SLOT_PORTS.trim() : '';
  if (!raw) return null;

  const parts = raw.split(',').map((part) => part.trim());
  if (parts.length !== 2) return null;

  const parsed = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const port = Number(part);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return null;
    parsed.push(port);
  }

  if (parsed[0] === parsed[1]) return null;
  return [parsed[0], parsed[1]];
}

function normalizeExcludedPorts(excludePorts) {
  const excluded = new Set();
  if (excludePorts == null || typeof excludePorts === 'string') {
    return excluded;
  }
  if (typeof excludePorts[Symbol.iterator] === 'function') {
    for (const item of excludePorts) {
      const num = Number(item);
      if (Number.isInteger(num)) excluded.add(num);
    }
  }
  return excluded;
}

function tryBindLoopbackPort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const addr = probe.address();
      const allocated = typeof addr === 'object' && addr !== null ? addr.port : null;
      probe.close((closeErr) => {
        if (closeErr) {
          reject(closeErr);
          return;
        }
        resolve(allocated);
      });
    });
  });
}

export async function allocateLoopbackPort(excludePorts = new Set()) {
  const excluded = normalizeExcludedPorts(excludePorts);
  for (let attempt = 0; attempt < MAX_PORT_ALLOCATION_ATTEMPTS; attempt += 1) {
    const candidate = await tryBindLoopbackPort();
    if (Number.isInteger(candidate) && candidate > 0 && !excluded.has(candidate)) {
      return candidate;
    }
  }
  throw new Error(`Unable to allocate an unexcluded loopback port after ${MAX_PORT_ALLOCATION_ATTEMPTS} attempts`);
}

const PRE_CONNECT_RETRY_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE']);
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function isValidTarget(target) {
  return Boolean(target && Number.isInteger(target.port) && target.port > 0 && target.port <= 65535);
}

function targetsEqual(a, b) {
  if (!isValidTarget(a) || !isValidTarget(b)) return false;
  return (a.host || '127.0.0.1') === (b.host || '127.0.0.1') && a.port === b.port;
}

function hasRequestBodyHeaders(req) {
  const cl = req.headers?.['content-length'];
  if (cl !== undefined) {
    const num = Number(cl);
    if (!Number.isFinite(num) || num > 0) return true;
  }
  return Boolean(req.headers?.['transfer-encoding']);
}

function parseConnectionTokens(connectionHeader) {
  const tokens = new Set();
  if (!connectionHeader) return tokens;
  const combined = Array.isArray(connectionHeader) ? connectionHeader.join(',') : String(connectionHeader);
  for (const part of combined.split(',')) {
    const token = part.trim().toLowerCase();
    if (token) tokens.add(token);
  }
  return tokens;
}

function buildForwardedRequestHeaders(req) {
  const connectionTokens = parseConnectionTokens(req.headers.connection);
  const headers = {};

  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (REQUEST_HOP_BY_HOP_HEADERS.has(lower)) continue;
    if (connectionTokens.has(lower) && !PROTECTED_REQUEST_HEADERS.has(lower)) continue;
    headers[lower] = value;
  }

  const remoteAddress = req.socket?.remoteAddress;
  if (remoteAddress) {
    const existingXff = headers['x-forwarded-for'];
    if (existingXff) {
      const prefix = Array.isArray(existingXff) ? existingXff.join(', ') : String(existingXff);
      headers['x-forwarded-for'] = `${prefix}, ${remoteAddress}`;
    } else {
      headers['x-forwarded-for'] = remoteAddress;
    }
  }

  if (!headers['x-forwarded-proto']) {
    headers['x-forwarded-proto'] = 'http';
  }

  return headers;
}

function buildForwardedResponseHeaders(upstreamHeaders) {
  const connectionTokens = parseConnectionTokens(upstreamHeaders.connection);
  const headers = {};
  for (const [key, value] of Object.entries(upstreamHeaders)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (RESPONSE_HOP_BY_HOP_HEADERS.has(lower)) continue;
    if (connectionTokens.has(lower)) continue;
    headers[key] = value;
  }
  return headers;
}

function buildUpgradeRequestHead(req) {
  const method = req.method || 'GET';
  const url = req.url || '/';
  const httpVersion = req.httpVersion || '1.1';
  const lines = [`${method} ${url} HTTP/${httpVersion}`];
  const remoteAddress = req.socket?.remoteAddress;
  const xffValues = [];
  let xffHeaderName = 'X-Forwarded-For';

  if (Array.isArray(req.rawHeaders) && req.rawHeaders.length > 0) {
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i];
      const value = req.rawHeaders[i + 1] ?? '';
      const lower = name.toLowerCase();
      if (lower === 'proxy-connection') continue;
      if (lower === 'x-forwarded-for' && remoteAddress) {
        xffHeaderName = name;
        xffValues.push(value);
        continue;
      }
      lines.push(`${name}: ${value}`);
    }
  } else {
    for (const [name, value] of Object.entries(req.headers || {})) {
      if (value === undefined) continue;
      const lower = name.toLowerCase();
      if (lower === 'proxy-connection') continue;
      const values = Array.isArray(value) ? value : [String(value)];
      if (lower === 'x-forwarded-for' && remoteAddress) {
        xffValues.push(...values);
        continue;
      }
      for (const entry of values) {
        lines.push(`${name}: ${entry}`);
      }
    }
  }

  if (remoteAddress) {
    const mergedXff = xffValues.length > 0 ? `${xffValues.join(', ')}, ${remoteAddress}` : remoteAddress;
    lines.push(`${xffHeaderName}: ${mergedXff}`);
  }

  return `${lines.join('\r\n')}\r\n\r\n`;
}

function writeUpgradeErrorAndDestroy(socket, rawResponse) {
  if (!socket || socket.destroyed) return;
  socket.on('error', () => {});
  if (socket.writable) {
    socket.end(rawResponse, () => {
      if (!socket.destroyed) socket.destroy();
    });
  } else {
    socket.destroy();
  }
}

export function createBlueGreenProxy({ host = '127.0.0.1', port = 0, getTarget, onProxyError } = {}) {
  const activeSockets = new Set();
  const activeUpstreamReqs = new Set();
  const activeUpstreamSockets = new Set();
  const activeOpCleanups = new Set();

  let activeProxyOps = 0;
  let started = false;
  let listeningPending = false;
  let closed = false;
  let forceClosed = false;
  let closePromise = null;
  let forceTimer = null;
  let forceDeadline = Infinity;

  function handleRequest(req, res) {
    const initialTarget = getTarget?.();
    if (!isValidTarget(initialTarget)) {
      req.resume();
      res.writeHead(503, {
        'content-type': 'application/json; charset=utf-8',
        'retry-after': '1',
        'cache-control': 'no-store'
      });
      res.end(JSON.stringify({ error: 'daemon_unavailable' }));
      return;
    }

    req.socket?.setNoDelay?.(true);
    req.pause();
    activeProxyOps += 1;

    let done = false;
    let clientClosedEarly = false;
    let upstreamRes = null;
    let currentUpstreamReq = null;
    let retriedCutover = false;

    const headers = buildForwardedRequestHeaders(req);

    const markDone = () => {
      if (done) return;
      done = true;
      activeOpCleanups.delete(markDone);
      if (currentUpstreamReq) activeUpstreamReqs.delete(currentUpstreamReq);
      activeProxyOps = Math.max(0, activeProxyOps - 1);
      if (closePromise && !closed) {
        queueMicrotask(() => server.closeIdleConnections?.());
      }
    };
    activeOpCleanups.add(markDone);

    const isClientGone = () =>
      clientClosedEarly || res.destroyed || res.writableEnded || (req.destroyed && !req.complete);

    const abortUpstreamForClientDisconnect = () => {
      clientClosedEarly = true;
      if (currentUpstreamReq) {
        req.unpipe(currentUpstreamReq);
        if (!currentUpstreamReq.destroyed) currentUpstreamReq.destroy();
      }
      if (upstreamRes && !upstreamRes.destroyed) upstreamRes.destroy();
      markDone();
    };

    const dispatchToTarget = (target) => {
      let upstreamConnected = false;
      let pipedToUpstream = false;

      const upstreamReq = http.request({
        host: target.host || '127.0.0.1',
        port: target.port,
        method: req.method,
        path: req.url,
        headers,
        agent: false
      });
      currentUpstreamReq = upstreamReq;
      activeUpstreamReqs.add(upstreamReq);
      upstreamReq.setNoDelay(true);

      const startForwardingBody = () => {
        if (pipedToUpstream || done || clientClosedEarly || forceClosed || currentUpstreamReq !== upstreamReq) {
          return;
        }
        upstreamConnected = true;
        pipedToUpstream = true;
        if (req.readableEnded) {
          upstreamReq.end();
        } else {
          req.pipe(upstreamReq);
        }
      };

      upstreamReq.on('socket', (sock) => {
        sock.setNoDelay(true);
        activeUpstreamSockets.add(sock);
        sock.once('close', () => {
          activeUpstreamSockets.delete(sock);
        });
        if (!sock.connecting) {
          startForwardingBody();
        } else {
          sock.once('connect', startForwardingBody);
        }
      });

      upstreamReq.once('close', () => {
        activeUpstreamReqs.delete(upstreamReq);
      });

      upstreamReq.on('response', (uRes) => {
        if (currentUpstreamReq !== upstreamReq) {
          uRes.destroy();
          return;
        }
        upstreamRes = uRes;
        if (isClientGone()) {
          uRes.destroy();
          markDone();
          return;
        }

        const responseHeaders = buildForwardedResponseHeaders(uRes.headers);
        if (!req.complete) {
          responseHeaders.connection = 'close';
        }
        const statusCode = uRes.statusCode ?? 200;
        if (typeof uRes.statusMessage === 'string' && uRes.statusMessage.length > 0) {
          res.writeHead(statusCode, uRes.statusMessage, responseHeaders);
        } else {
          res.writeHead(statusCode, responseHeaders);
        }
        res.flushHeaders();

        uRes.on('error', (err) => {
          if (!clientClosedEarly && !forceClosed) {
            onProxyError?.(err, { phase: 'response', target, url: req.url });
          }
          if (!res.destroyed && !res.writableEnded) {
            res.destroy();
          }
          markDone();
        });

        uRes.on('aborted', () => {
          if (!clientClosedEarly && !res.destroyed && !res.writableEnded) {
            res.destroy();
          }
          markDone();
        });

        uRes.on('end', () => {
          // pipe() ends res; res 'finish'/'close' finalizes markDone().
        });

        uRes.on('close', () => {
          if (!uRes.complete && !res.destroyed && !res.writableEnded) {
            res.destroy();
            markDone();
          }
        });

        uRes.pipe(res);
      });

      upstreamReq.on('error', (err) => {
        if (currentUpstreamReq !== upstreamReq) return;
        req.unpipe(upstreamReq);
        activeUpstreamReqs.delete(upstreamReq);
        if (clientClosedEarly || forceClosed) {
          markDone();
          return;
        }
        // If upstream already sent a response (e.g. early 401/413 while request body
        // was still streaming), let uRes finish delivering the response instead of
        // aborting it with a spurious proxy error.
        if (upstreamRes !== null) {
          return;
        }

        const errCode = err?.code;
        const canRetryBodylessIdempotent =
          upstreamConnected &&
          IDEMPOTENT_METHODS.has(String(req.method || 'GET').toUpperCase()) &&
          !hasRequestBodyHeaders(req) &&
          !res.headersSent;
        const retryable =
          !retriedCutover &&
          PRE_CONNECT_RETRY_CODES.has(errCode) &&
          (!upstreamConnected || canRetryBodylessIdempotent);

        if (retryable) {
          const nextTarget = getTarget?.();
          if (isValidTarget(nextTarget) && !targetsEqual(target, nextTarget)) {
            retriedCutover = true;
            currentUpstreamReq = null;
            if (!upstreamReq.destroyed) upstreamReq.destroy();
            dispatchToTarget(nextTarget);
            return;
          }
        }

        onProxyError?.(err, { phase: 'request', target, url: req.url });
        if (!res.headersSent && !res.destroyed) {
          const errorHeaders = {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store'
          };
          if (!req.complete) {
            errorHeaders.connection = 'close';
          }
          res.writeHead(502, errorHeaders);
          res.end(JSON.stringify({ error: 'bad_gateway' }));
        } else if (!res.writableEnded && !res.destroyed) {
          res.destroy();
        }
        markDone();
      });
    };

    const onClientAbort = () => {
      if (!res.writableEnded) {
        abortUpstreamForClientDisconnect();
      }
    };

    const onResClose = () => {
      if (!res.writableEnded) {
        abortUpstreamForClientDisconnect();
      } else {
        markDone();
      }
    };

    req.on('aborted', onClientAbort);
    req.on('error', () => {
      abortUpstreamForClientDisconnect();
    });
    res.on('error', () => {
      if (!res.writableEnded) {
        abortUpstreamForClientDisconnect();
      } else {
        markDone();
      }
    });
    res.on('finish', markDone);
    res.on('close', onResClose);

    dispatchToTarget(initialTarget);
  }

  function handleUpgrade(req, clientSocket, head) {
    const initialTarget = getTarget?.();
    if (!isValidTarget(initialTarget)) {
      writeUpgradeErrorAndDestroy(
        clientSocket,
        'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nRetry-After: 1\r\nContent-Length: 0\r\n\r\n'
      );
      return;
    }

    clientSocket.setNoDelay(true);
    clientSocket.setTimeout(0);
    clientSocket.pause();

    activeProxyOps += 1;
    let done = false;
    let clientClosedEarly = false;
    let retriedCutover = false;
    let currentUpstreamSocket = null;

    const markDone = () => {
      if (done) return;
      done = true;
      activeOpCleanups.delete(markDone);
      activeProxyOps = Math.max(0, activeProxyOps - 1);
      if (closePromise && !closed) {
        queueMicrotask(() => server.closeIdleConnections?.());
      }
    };
    activeOpCleanups.add(markDone);

    const destroyBoth = () => {
      if (currentUpstreamSocket && !currentUpstreamSocket.destroyed) currentUpstreamSocket.destroy();
      if (!clientSocket.destroyed) clientSocket.destroy();
    };

    const connectUpgradeTarget = (target) => {
      let upstreamConnected = false;
      const upstreamSocket = net.connect({
        host: target.host || '127.0.0.1',
        port: target.port
      });
      currentUpstreamSocket = upstreamSocket;
      upstreamSocket.setNoDelay(true);
      upstreamSocket.setTimeout(0);
      activeUpstreamSockets.add(upstreamSocket);

      upstreamSocket.on('connect', () => {
        if (currentUpstreamSocket !== upstreamSocket) {
          upstreamSocket.destroy();
          return;
        }
        upstreamConnected = true;
        if (clientSocket.destroyed || clientClosedEarly || forceClosed) {
          upstreamSocket.destroy();
          markDone();
          return;
        }

        upstreamSocket.write(buildUpgradeRequestHead(req));
        if (head && head.length > 0) {
          upstreamSocket.write(head);
        }

        upstreamSocket.pipe(clientSocket);
        clientSocket.pipe(upstreamSocket);
        clientSocket.resume();
      });

      upstreamSocket.on('error', (err) => {
        if (currentUpstreamSocket !== upstreamSocket) return;
        if (
          !upstreamConnected &&
          !retriedCutover &&
          !clientClosedEarly &&
          !forceClosed &&
          PRE_CONNECT_RETRY_CODES.has(err?.code)
        ) {
          const nextTarget = getTarget?.();
          if (isValidTarget(nextTarget) && !targetsEqual(target, nextTarget)) {
            retriedCutover = true;
            currentUpstreamSocket = null;
            if (!upstreamSocket.destroyed) upstreamSocket.destroy();
            connectUpgradeTarget(nextTarget);
            return;
          }
        }
        if (!clientClosedEarly && !forceClosed) {
          onProxyError?.(err, { phase: 'upgrade', target, url: req.url });
        }
        if (!upstreamConnected && !clientSocket.destroyed && !clientClosedEarly && !forceClosed) {
          writeUpgradeErrorAndDestroy(
            clientSocket,
            'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'
          );
          if (!upstreamSocket.destroyed) upstreamSocket.destroy();
        } else {
          destroyBoth();
        }
        markDone();
      });

      upstreamSocket.on('close', () => {
        activeUpstreamSockets.delete(upstreamSocket);
        if (currentUpstreamSocket !== upstreamSocket) return;
        if (!clientSocket.destroyed) {
          clientSocket.end();
        }
        markDone();
      });
    };

    clientSocket.on('error', () => {
      clientClosedEarly = true;
      destroyBoth();
      markDone();
    });

    clientSocket.on('close', () => {
      clientClosedEarly = true;
      if (currentUpstreamSocket && !currentUpstreamSocket.destroyed) {
        currentUpstreamSocket.destroy();
      }
      markDone();
    });

    connectUpgradeTarget(initialTarget);
  }

  const server = http.createServer(handleRequest);
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;

  server.on('connection', (socket) => {
    if (forceClosed) {
      socket.destroy();
      return;
    }
    socket.setNoDelay(true);
    activeSockets.add(socket);
    socket.once('close', () => {
      activeSockets.delete(socket);
    });
  });

  server.on('upgrade', handleUpgrade);

  function forceDestroyAll() {
    forceClosed = true;
    if (forceTimer) {
      clearTimeout(forceTimer);
      forceTimer = null;
      forceDeadline = Infinity;
    }

    for (const sock of activeSockets) {
      try {
        sock.destroy();
      } catch {
        /* ignore */
      }
    }
    activeSockets.clear();

    for (const upstreamReq of activeUpstreamReqs) {
      try {
        upstreamReq.destroy();
      } catch {
        /* ignore */
      }
    }
    activeUpstreamReqs.clear();

    for (const upstreamSock of activeUpstreamSockets) {
      try {
        upstreamSock.destroy();
      } catch {
        /* ignore */
      }
    }
    activeUpstreamSockets.clear();

    for (const cleanup of [...activeOpCleanups]) {
      cleanup();
    }

    server.closeAllConnections?.();
  }

  function scheduleForceClose(delayMs) {
    const deadline = Date.now() + delayMs;
    if (forceTimer && deadline >= forceDeadline) return;
    if (forceTimer) clearTimeout(forceTimer);
    forceDeadline = deadline;
    forceTimer = setTimeout(forceDestroyAll, delayMs);
    forceTimer.unref?.();
  }

  function listen() {
    if (server.listening) {
      return Promise.resolve(server.address());
    }
    listeningPending = true;
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        listeningPending = false;
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        listeningPending = false;
        server.off('error', onError);
        started = true;
        resolve(server.address());
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });
  }

  function address() {
    return server.address();
  }

  function getActiveConnectionCount() {
    return activeProxyOps;
  }

  function startServerClose(forceAfterMs) {
    return new Promise((resolve, reject) => {
      server.close((err) => {
        if (forceTimer) {
          clearTimeout(forceTimer);
          forceTimer = null;
          forceDeadline = Infinity;
        }
        closed = true;
        if (err && err.code !== 'ERR_SERVER_NOT_RUNNING') {
          reject(err);
          return;
        }
        resolve();
      });

      server.closeIdleConnections?.();

      if (forceAfterMs === 0) {
        forceDestroyAll();
      } else if (typeof forceAfterMs === 'number' && Number.isFinite(forceAfterMs) && forceAfterMs > 0) {
        scheduleForceClose(forceAfterMs);
      }
    });
  }

  function close(forceAfterMs) {
    if (closed) {
      return closePromise ?? Promise.resolve();
    }

    if (closePromise) {
      if (forceAfterMs === 0) {
        forceDestroyAll();
      } else if (typeof forceAfterMs === 'number' && Number.isFinite(forceAfterMs) && forceAfterMs > 0) {
        scheduleForceClose(forceAfterMs);
      }
      return closePromise;
    }

    if (listeningPending && !server.listening) {
      closePromise = new Promise((resolve, reject) => {
        const finalize = () => {
          server.off('listening', onListening);
          server.off('error', onError);
        };
        const onListening = () => {
          finalize();
          startServerClose(forceAfterMs).then(resolve, reject);
        };
        const onError = () => {
          finalize();
          closed = true;
          resolve();
        };
        server.once('listening', onListening);
        server.once('error', onError);
      });
      return closePromise;
    }

    if (!server.listening && !started) {
      closed = true;
      if (forceAfterMs === 0) {
        forceDestroyAll();
      }
      closePromise = Promise.resolve();
      return closePromise;
    }

    closePromise = startServerClose(forceAfterMs);
    return closePromise;
  }

  return {
    server,
    listen,
    address,
    getActiveConnectionCount,
    close
  };
}
