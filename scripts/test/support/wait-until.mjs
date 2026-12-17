function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function nonNegative(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return fallback;
  return number;
}

function timeoutError(timeoutMs, lastError) {
  const error = new Error(`waitUntil timed out after ${timeoutMs}ms`);
  if (lastError) error.cause = lastError;
  return error;
}

/**
 * Poll until `predicate` returns a truthy value or the total timeout elapses.
 * A thrown predicate is retried until the deadline. The truthy value is returned.
 */
export async function waitUntil(predicate, opts = {}) {
  if (typeof predicate !== 'function') {
    throw new TypeError('waitUntil requires a predicate function');
  }
  const timeoutMs = nonNegative(opts.timeoutMs, 2000);
  const intervalMs = nonNegative(opts.intervalMs, 20);
  const deadline = Date.now() + timeoutMs;
  let lastError;
  for (;;) {
    const polled = await pollOnce(predicate);
    if (polled.ok) return polled.value;
    lastError = polled.error;
    if (Date.now() >= deadline) throw timeoutError(timeoutMs, lastError);
    await delay(intervalMs);
  }
}

async function pollOnce(predicate) {
  try {
    const value = await predicate();
    if (value) return { ok: true, value };
    return { ok: false };
  } catch (error) {
    return { ok: false, error };
  }
}
