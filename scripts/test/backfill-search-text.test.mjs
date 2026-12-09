import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { estimateIndexedSearchTextBytes } from '../db/backfill-search-text.mjs';

const script = fileURLToPath(new URL('../db/backfill-search-text.mjs', import.meta.url));

function runCli(args) {
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
}

function fingerprint(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const master = db.prepare(`SELECT type, name, sql FROM sqlite_master ORDER BY type, name`).all();
    const version = db.prepare(`SELECT version, description FROM schema_version ORDER BY version`).all();
    return JSON.stringify({ master, version });
  } finally {
    db.close();
  }
}

function seedV43(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE schema_version (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL,
      description TEXT NOT NULL
    );
    INSERT INTO schema_version (version, applied_at, description) VALUES (43, 't', 'v43');
    CREATE TABLE session_messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      parts_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      seq INTEGER NOT NULL,
      surface_op TEXT
    );
    CREATE VIRTUAL TABLE session_history_fts USING fts5(
      message_id UNINDEXED,
      session_id UNINDEXED,
      text,
      tokenize='trigram'
    );
  `);
  const insert = db.prepare(
    `INSERT INTO session_messages (id, session_id, role, parts_json, created_at, seq, surface_op)
     VALUES (?, 's1', 'user', ?, 't', ?, 'append')`
  );
  const index = db.prepare(
    `INSERT INTO session_history_fts (message_id, session_id, text) VALUES (?, 's1', ?)`
  );
  for (const [id, text, seq] of [['m1', 'aa', 1], ['m2', 'bbb', 2], ['m3', 'cccc', 3]]) {
    const parts = JSON.stringify([{ type: 'text', text }]);
    insert.run(id, parts, seq);
    index.run(id, parts);
  }
  db.close();
}

test('search text estimate pages parts_json by batch size [AC:pg18-v44-bootstrap#AC-5]', () => {
  const dir = mkdtempSync(join(tmpdir(), 'backfill-bytes-'));
  const dbPath = join(dir, 'v43.sqlite');
  seedV43(dbPath);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const paged = estimateIndexedSearchTextBytes(db, 1);
    const wide = estimateIndexedSearchTextBytes(db, 10);
    assert.equal(paged.maxLoaded, 1);
    assert.equal(wide.maxLoaded, 3);
    assert.equal(paged.bytes, wide.bytes);
    assert.equal(paged.bytes, 'aa'.length + 'bbb'.length + 'cccc'.length);
  } finally {
    db.close();
  }
});

test('default dry-run does not create a missing database or migrate v43 [AC:pg18-v44-bootstrap#AC-6]', () => {
  const dir = mkdtempSync(join(tmpdir(), 'backfill-dry-'));
  const missing = join(dir, 'missing.sqlite');
  const missingRun = runCli(['--db', missing, '--json']);
  assert.equal(missingRun.status, 1);
  assert.equal(missingRun.stderr.includes('database does not exist'), true);
  assert.equal(existsSync(missing), false);

  const dbPath = join(dir, 'v43.sqlite');
  seedV43(dbPath);
  const before = fingerprint(dbPath);
  const dry = runCli(['--db', dbPath, '--json', '--batch-size', '1']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(fingerprint(dbPath), before);
  const report = JSON.parse(dry.stdout);
  assert.equal(report.mode, 'dry-run');
  assert.equal(report.pendingRows, 3);
  assert.equal(report.estimatedSearchTextBytes, 'aa'.length + 'bbb'.length + 'cccc'.length);
});
