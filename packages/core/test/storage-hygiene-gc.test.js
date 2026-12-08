import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { SqliteStateStore } from '../dist/storage.js';
import { appendTraceEvent, pruneOldTraces } from '../dist/stores/trace.js';
import { CasFileJournalTx } from '../dist/durable/cas-file-tx.js';
import { tryAcquireFdLock } from '../dist/teams/fd-lock.js';

const JOURNAL_SIZE_LIMIT_BYTES = 67_108_864;
const DAY_MS = 24 * 60 * 60 * 1000;

function closeQuiet(store) {
  try {
    store?.db?.close();
  } catch {
    /* second close throws once the handle is already shut */
  }
}

function trackStores(t) {
  const open = [];
  t.after(() => {
    for (const store of open) closeQuiet(store);
  });
  return open;
}

function pragmaNumber(db, name) {
  const row = db.prepare(`PRAGMA ${name}`).get();
  const value = row?.[name] ?? Object.values(row ?? {})[0];
  return Number(value);
}

function assertCheckpoint(stats) {
  assert.equal(typeof stats.walBusy, 'number');
  assert.equal(typeof stats.walLog, 'number');
  assert.equal(typeof stats.walCheckpointed, 'number');
  assert.ok(Number.isFinite(stats.walBusy));
  assert.ok(Number.isFinite(stats.walLog));
  assert.ok(Number.isFinite(stats.walCheckpointed));
}

function stamp(path, when) {
  const at = new Date(when);
  utimesSync(path, at, at);
}

function writeTraceSession(root, name, body, when) {
  const dir = join(root, 'traces', name);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'events.jsonl');
  writeFileSync(file, body);
  stamp(file, when);
  stamp(dir, when);
  return dir;
}

test('sets incremental auto_vacuum and a 64MB journal limit, and compactStorage works', (t) => {
  const open = trackStores(t);
  const dir = createTempDir(t, 'storage-pragma-');
  const disk = new SqliteStateStore(join(dir, 'state.sqlite'));
  const memory = new SqliteStateStore(':memory:');
  open.push(disk, memory);

  assert.equal(pragmaNumber(disk.db, 'auto_vacuum'), 2);
  assert.equal(pragmaNumber(disk.db, 'journal_size_limit'), JOURNAL_SIZE_LIMIT_BYTES);

  assertCheckpoint(disk.compactStorage());
  assert.deepEqual(memory.compactStorage(), { walBusy: 0, walLog: 0, walCheckpointed: 0 });
});

test('rotates traces at the size cap and pruneOldTraces honors age and maxTotalBytes', async (t) => {
  const previous = process.env.RAW_AGENT_TRACE_MAX_BYTES;
  t.after(() => {
    if (previous === undefined) delete process.env.RAW_AGENT_TRACE_MAX_BYTES;
    else process.env.RAW_AGENT_TRACE_MAX_BYTES = previous;
  });
  const rotateDir = createTempDir(t, 'trace-rotate-');
  process.env.RAW_AGENT_TRACE_MAX_BYTES = '2048';

  const sessionId = 'trace-rotate';
  const current = join(rotateDir, 'traces', sessionId, 'events.jsonl');
  const rotated = `${current}.1`;
  const pad = 'x'.repeat(400);
  let sawRotation = false;
  for (let i = 0; i < 40; i += 1) {
    await appendTraceEvent(rotateDir, sessionId, { kind: 'turn_end', payload: { i, pad } });
    if (existsSync(rotated)) sawRotation = true;
  }
  assert.equal(sawRotation, true);
  const size = statSync(current).size;
  assert.ok(size < 2048 + 800, `events.jsonl grew to ${size}`);

  const pruneDir = createTempDir(t, 'trace-prune-');
  const nowMs = Date.now();
  const expired = writeTraceSession(pruneDir, 'expired-session', 'e'.repeat(4096), nowMs - 30 * DAY_MS);
  const older = writeTraceSession(pruneDir, 'older-fresh', 'o'.repeat(4096), nowMs - 2 * 60 * 60 * 1000);
  const newer = writeTraceSession(pruneDir, 'newer-fresh', 'n'.repeat(4096), nowMs - 30 * 1000);
  const newerBytes = statSync(join(newer, 'events.jsonl')).size;

  const pruned = await pruneOldTraces(pruneDir, {
    maxAgeMs: 10 * DAY_MS,
    maxTotalBytes: newerBytes,
    nowMs
  });
  assert.equal(existsSync(expired), false);
  assert.equal(existsSync(older), false);
  assert.equal(existsSync(newer), true);
  assert.equal(pruned.removedDirs, 2);
  assert.ok(pruned.reclaimedBytes >= 8192);
});

test('CasFileJournalTx.gc keeps the newest manifest per scope and drops expired blobs', (t) => {
  const stateDir = createTempDir(t, 'cas-tx-gc-');
  const scopeA = join(stateDir, 'ws-a');
  const scopeB = join(stateDir, 'ws-b');
  mkdirSync(scopeA, { recursive: true });
  mkdirSync(scopeB, { recursive: true });
  writeFileSync(join(scopeA, 'file.txt'), 'version-old-a');
  writeFileSync(join(scopeB, 'file.txt'), 'version-old-b');

  const tx = new CasFileJournalTx(stateDir);
  const oldA = tx.createSavepoint('scope-a', scopeA, 'a-old');
  const oldB = tx.createSavepoint('scope-b', scopeB, 'b-old');
  writeFileSync(join(scopeA, 'file.txt'), 'version-new-a');
  writeFileSync(join(scopeB, 'file.txt'), 'version-new-b');
  const newA = tx.createSavepoint('scope-a', scopeA, 'a-new');
  const newB = tx.createSavepoint('scope-b', scopeB, 'b-new');

  for (const savepoint of [oldA, oldB]) {
    const path = join(stateDir, 'tx-manifests', `${savepoint.ref}.json`);
    const manifest = JSON.parse(readFileSync(path, 'utf8'));
    manifest.createdAt = '2020-01-01T00:00:00.000Z';
    writeFileSync(path, JSON.stringify(manifest));
  }

  const digestsOf = (id) => Object.values(tx.readManifest(id).files).map((entry) => entry.sha256);
  const expiredDigests = [...digestsOf(oldA.ref), ...digestsOf(oldB.ref)];
  const keptDigests = new Set([...digestsOf(newA.ref), ...digestsOf(newB.ref)]);
  const orphan = join(stateDir, 'tx-blobs', 'orphan-unreferenced');
  writeFileSync(orphan, 'bye');

  const swept = tx.gc({ maxAgeMs: 1000, keepLatestPerScope: 1, nowMs: Date.now() });
  assert.equal(swept.removedManifests, 2);
  assert.ok(swept.removedBlobs >= 3);
  assert.equal(existsSync(join(stateDir, 'tx-manifests', `${oldA.ref}.json`)), false);
  assert.equal(existsSync(join(stateDir, 'tx-manifests', `${oldB.ref}.json`)), false);
  assert.equal(tx.readManifest(newA.ref)?.id, newA.ref);
  assert.equal(tx.readManifest(newB.ref)?.id, newB.ref);
  assert.equal(existsSync(orphan), false);
  for (const sha of expiredDigests) {
    if (keptDigests.has(sha)) continue;
    assert.equal(existsSync(join(stateDir, 'tx-blobs', sha)), false);
  }
  for (const sha of keptDigests) {
    assert.equal(existsSync(join(stateDir, 'tx-blobs', sha)), true);
  }

  writeFileSync(join(scopeA, 'file.txt'), 'mutated-after-gc');
  const rolled = tx.rollbackToManifest({
    workspaceRoot: scopeA,
    targetManifestId: newA.ref,
    force: true
  });
  assert.equal(rolled.ok, true);
  assert.equal(readFileSync(join(scopeA, 'file.txt'), 'utf8'), 'version-new-a');
});

test('sweepStaleWriterLocks removes only old unheld locks', (t) => {
  let held;
  const open = [];
  t.after(() => {
    try {
      held?.release();
    } catch {
      /* already released */
    }
    for (const store of open) closeQuiet(store);
  });
  const dir = createTempDir(t, 'writer-lock-sweep-');
  const store = new SqliteStateStore(join(dir, 'state.sqlite'));
  open.push(store);
  const row = store.createSession({ title: 'live-writer', mode: 'chat', agentId: 'general', summary: '' });
  store.claimWriter(row.id, 'run-live');

  const lockDir = join(dir, 'writer-locks');
  const sessionLocks = readdirSync(lockDir).filter((name) => name.endsWith('.lock.db'));
  assert.equal(sessionLocks.length, 1);
  const sessionLockPath = join(lockDir, sessionLocks[0]);
  const old = Date.now() - 48 * DAY_MS;
  stamp(sessionLockPath, old);

  const staleUnheld = join(lockDir, 'stale-unheld.lock.db');
  const freshUnheld = join(lockDir, 'fresh-unheld.lock.db');
  const staleHeld = join(lockDir, 'stale-held.lock.db');
  writeFileSync(staleUnheld, '');
  writeFileSync(freshUnheld, '');
  writeFileSync(staleHeld, '');
  stamp(staleUnheld, old);
  stamp(freshUnheld, Date.now() - 60 * 60 * 1000);
  held = tryAcquireFdLock(staleHeld);
  assert.ok(held);
  stamp(staleHeld, old);

  const swept = store.sessions.sweepStaleWriterLocks();
  assert.equal(swept.removed, 1);
  assert.ok(swept.skippedActive >= 1);
  assert.equal(existsSync(staleUnheld), false);
  assert.equal(existsSync(freshUnheld), true);
  assert.equal(existsSync(staleHeld), true);
  assert.equal(existsSync(sessionLockPath), true);
});
