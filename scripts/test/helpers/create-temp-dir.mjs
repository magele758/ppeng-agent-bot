import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MISSING_AFTER = 'createTempDir requires t.after to be a function; refusing to create a temp directory that would not be cleaned up';

// node:test runs t.after FIFO, so a later hook (store close, appendTraceEvent)
// can recreate files inside dir after an eager rmSync. One coordinator per live
// context runs those later hooks first, then deletes. It must stay synchronous
// when every hook and rmSync finish sync: callers invoke the hook and stat the
// path immediately. One exit sweep is the backstop for dirs still busy at exit.
const createdDirs = new Set();
const contexts = new WeakMap();
const originalAfters = new WeakMap();
let exitSweepAttached = false;

const RACE_CODES = new Set(['ENOTEMPTY', 'EBUSY', 'EPERM', 'EACCES', 'EMFILE']);
const SYNC_RM = { recursive: true, force: true, maxRetries: 8, retryDelay: 25 };
const ASYNC_RM = { recursive: true, force: true, maxRetries: 10, retryDelay: 50 };
const SWEEP_RM = { recursive: true, force: true, maxRetries: 5, retryDelay: 20 };
const RACE_ROUNDS = 4;
const RACE_BACKOFF_MS = 40;

function sweepCreatedDirs() {
  for (const dir of createdDirs) {
    try {
      rmSync(dir, SWEEP_RM);
    } catch {
      /* exit handlers must not throw */
    }
  }
  createdDirs.clear();
}

function trackCreatedDir(dir) {
  createdDirs.add(dir);
  if (exitSweepAttached) return;
  exitSweepAttached = true;
  process.once('exit', sweepCreatedDirs);
}

function normalizedPrefix(prefix = 'ppeng-test-') {
  const value = prefix == null || prefix === '' ? 'ppeng-test-' : String(prefix);
  return value.endsWith('-') ? value : `${value}-`;
}

function requireAfter(t) {
  if (typeof t?.after !== 'function') throw new TypeError(MISSING_AFTER);
}

function isRaceCode(err) {
  return RACE_CODES.has(err?.code);
}

function isThenable(value) {
  return value != null && typeof value.then === 'function';
}

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function dropIfGone(dir) {
  if (existsSync(dir)) return false;
  createdDirs.delete(dir);
  return true;
}

function syncRemoveDir(dir) {
  try {
    rmSync(dir, SYNC_RM);
    createdDirs.delete(dir);
    return null;
  } catch (err) {
    if (dropIfGone(dir)) return null;
    if (isRaceCode(err)) return dir;
    throw err;
  }
}

function absorbSyncRemove(dir, retry, errors) {
  try {
    const raced = syncRemoveDir(dir);
    if (raced) retry.push(raced);
  } catch (err) {
    errors.push(err);
  }
}

function removeKnownDirs(state, errors) {
  const retry = [];
  for (const dir of state.dirs.splice(0)) absorbSyncRemove(dir, retry, errors);
  if (retry.length === 0) return undefined;
  return retryRaceDirs(retry, errors);
}

async function stillRacing(dir) {
  try {
    await rm(dir, ASYNC_RM);
    createdDirs.delete(dir);
    return false;
  } catch (err) {
    if (dropIfGone(dir)) return false;
    if (isRaceCode(err)) return true;
    throw err;
  }
}

async function absorbAsyncRemove(dir, errors) {
  try {
    return await stillRacing(dir);
  } catch (err) {
    errors.push(err);
    return false;
  }
}

async function oneRaceRound(dirs, errors) {
  const still = [];
  for (const dir of dirs) {
    if (await absorbAsyncRemove(dir, errors)) still.push(dir);
  }
  return still;
}

async function retryRaceDirs(dirs, errors) {
  let left = dirs;
  for (let round = 0; round < RACE_ROUNDS && left.length > 0; round += 1) {
    if (round > 0) await delay(RACE_BACKOFF_MS * round);
    left = await oneRaceRound(left, errors);
  }
}

function errorSummary(errors) {
  const first = errors[0];
  if (!first || typeof first.message !== 'string' || !first.message) return 'after hooks failed';
  return first.message;
}

function raiseErrors(errors) {
  if (errors.length === 0) return;
  if (errors.length === 1) throw errors[0];
  throw new AggregateError(errors, errorSummary(errors));
}

function finishCleanup(state, errors) {
  const pending = removeKnownDirs(state, errors);
  if (!pending) {
    state.done = true;
    raiseErrors(errors);
    return;
  }
  return pending.then(
    () => finishCleanup(state, errors),
    (err) => {
      errors.push(err);
      state.done = true;
      raiseErrors(errors);
    },
  );
}

function callHook(entry, context) {
  try {
    return { value: entry.fn(context) };
  } catch (error) {
    return { error };
  }
}

function chainHook(thenable, state, errors) {
  return thenable.then(
    () => drainHooks(state, errors),
    (error) => {
      errors.push(error);
      return drainHooks(state, errors);
    },
  );
}

function drainHooks(state, errors) {
  while (state.queue.length > 0) {
    const outcome = callHook(state.queue.shift(), state.context);
    if (outcome.error) {
      errors.push(outcome.error);
      continue;
    }
    if (isThenable(outcome.value)) return chainHook(outcome.value, state, errors);
  }
  return undefined;
}

function coordinate(state) {
  const errors = [];
  const pendingHooks = drainHooks(state, errors);
  if (!pendingHooks) return finishCleanup(state, errors);
  return pendingHooks.then(() => finishCleanup(state, errors));
}

function trueAfter(t) {
  const known = originalAfters.get(t);
  if (known) return known;
  const bound = t.after.bind(t);
  originalAfters.set(t, bound);
  return bound;
}

function registerAfter(state, original, fn, options) {
  if (state.done || typeof fn !== 'function') return original(fn, options);
  state.queue.push({ fn });
}

function canWrapAfter(t) {
  if (!Object.isExtensible(t)) return false;
  const own = Object.getOwnPropertyDescriptor(t, 'after');
  if (!own) return true;
  return own.configurable !== false;
}

function wrapAfter(t, state) {
  if (!canWrapAfter(t)) return;
  const original = trueAfter(t);
  try {
    Object.defineProperty(t, 'after', {
      configurable: true,
      writable: true,
      enumerable: false,
      value: (fn, options) => registerAfter(state, original, fn, options),
    });
  } catch {
    /* context rejected the override; exit sweep still covers leaked dirs */
  }
}

function attachDir(t, dir) {
  const current = contexts.get(t);
  if (current && !current.done) {
    current.dirs.push(dir);
    return;
  }
  const state = { context: t, dirs: [dir], queue: [], done: false };
  contexts.set(t, state);
  trueAfter(t)(() => coordinate(state));
  wrapAfter(t, state);
}

export function createTempDir(t, prefix = 'ppeng-test-') {
  requireAfter(t);
  const dir = mkdtempSync(join(tmpdir(), normalizedPrefix(prefix)));
  trackCreatedDir(dir);
  attachDir(t, dir);
  return dir;
}

export function createTempDirs(t, ...prefixes) {
  requireAfter(t);
  return prefixes.map((prefix) => createTempDir(t, prefix));
}
