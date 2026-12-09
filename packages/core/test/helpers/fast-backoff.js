/**
 * Shrink only the long real-time waits inside a test (backoff, judge timeouts).
 * Delays below `minDelayMs` — polls, settle timers — keep their original delay.
 * The handle is Node's own Timeout, so `unref` / `ref` / `clearTimeout` still work.
 * Callers compute the real delay before `setTimeout`, so traces keep production
 * numbers; only the wall-clock sleep shrinks.
 */
export async function withCompressedLongTimers(fn, { minDelayMs = 1000, scaledMs = 5 } = {}) {
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = function setTimeout(callback, delay, ...args) {
    const wait = typeof delay === 'number' && Number.isFinite(delay) && delay >= minDelayMs ? scaledMs : delay;
    return realSetTimeout(callback, wait, ...args);
  };
  try {
    return await fn();
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
}
