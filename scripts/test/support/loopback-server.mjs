import { AssertionError } from 'node:assert';
import { createServer } from 'node:http';

const MISSING_AFTER = 'startLoopbackServer requires t.after to be a function; refusing to listen without a cleanup hook';

function abortError() {
  const error = new Error('startLoopbackServer aborted');
  error.name = 'AbortError';
  return error;
}

function isAssertion(error) {
  return error instanceof AssertionError || error?.name === 'AssertionError';
}

function finishHandlerError(res) {
  if (res.destroyed || res.writableEnded) return;
  if (!res.headersSent) res.statusCode = 500;
  res.end();
}

function rejectAsyncAssertion(error) {
  if (!isAssertion(error)) {
    return false;
  }
  process.nextTick(() => {
    throw error;
  });
  return true;
}

function dispatch(handler, req, res) {
  let result;
  try {
    result = handler(req, res);
  } catch (error) {
    if (isAssertion(error)) throw error;
    finishHandlerError(res);
    return;
  }
  if (!result || typeof result.then !== 'function') return;
  result.then(undefined, (error) => {
    if (rejectAsyncAssertion(error)) return;
    finishHandlerError(res);
  });
}

function formatHost(host) {
  return host.includes(':') ? `[${host}]` : host;
}

function closeServer(server, state) {
  if (state.closed) return Promise.resolve();
  state.closed = true;
  try {
    server.closeAllConnections?.();
  } catch {
    /* not listening yet */
  }
  return new Promise((resolve) => {
    try {
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

function listenOnLoopback(server, host, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      server.off('error', onError);
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve();
    };
    const onError = (error) => finish(error);
    const onAbort = () => finish(abortError());
    server.on('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });
    server.listen(0, host, () => finish());
  });
}

function requireHandler(handler) {
  if (typeof handler !== 'function') {
    throw new TypeError('startLoopbackServer requires a handler function');
  }
}

function trackAbort(signal, close, registerAfter) {
  if (!signal) return;
  const onAbort = () => {
    void close();
  };
  signal.addEventListener('abort', onAbort, { once: true });
  registerAfter(() => signal.removeEventListener('abort', onAbort));
}

/**
 * Bind 127.0.0.1:0 (or opts.host), resolve when listening, and close on
 * listen failure, abort, and t.after. close() always calls closeAllConnections
 * before server.close so keep-alive clients cannot hold the test process open.
 */
export async function startLoopbackServer(t, handler, opts = {}) {
  if (typeof t?.after !== 'function') throw new TypeError(MISSING_AFTER);
  requireHandler(handler);
  const signal = opts.signal;
  if (signal?.aborted) throw abortError();
  const host = opts.host ?? '127.0.0.1';
  const server = createServer((req, res) => dispatch(handler, req, res));
  server.on('error', () => {});
  const state = { closed: false };
  const close = () => closeServer(server, state);
  t.after(close);
  trackAbort(signal, close, (fn) => t.after(fn));
  try {
    await listenOnLoopback(server, host, signal);
  } catch (error) {
    await close();
    throw error;
  }
  const address = server.address();
  if (!address || typeof address === 'string') {
    await close();
    throw new Error('startLoopbackServer did not bind a TCP port');
  }
  return {
    server,
    port: address.port,
    baseUrl: `http://${formatHost(host)}:${address.port}`,
    close,
  };
}
