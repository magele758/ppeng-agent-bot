#!/usr/bin/env node
/**
 * Backfill session_messages.search_text and rebuild the lean session_history_fts rows.
 *
 * Opening SqliteStateStore applies pending migrations (including v44) but does not
 * rewrite historical FTS bodies. Dry-run is the default. Pass --apply to fill
 * search_text and replace indexed text.
 */
import { resolve } from 'node:path';
import { SqliteStateStore } from '../../packages/core/dist/storage.js';
import { extractSearchableText } from '../../packages/core/dist/storage/searchable-text.js';

const USAGE = `Usage: node scripts/db/backfill-search-text.mjs --db <path> [options]

Options:
  --db <path>         SQLite database file (required)
  --batch-size <n>    Rows per backfill batch (default 500, clamped 1..5000)
  --apply             Fill search_text and rebuild lean FTS rows until none remain
  --compact           After --apply, run store.compactStorage()
  --verify            PRAGMA quick_check plus random listHistory spot checks
  --json              Print one JSON object on stdout
  --help              Show this help
`;

function parseArgs(argv) {
  const opts = {
    db: undefined,
    batchSize: 500,
    apply: false,
    compact: false,
    verify: false,
    json: false,
    help: false
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--apply') {
      opts.apply = true;
    } else if (arg === '--compact') {
      opts.compact = true;
    } else if (arg === '--verify') {
      opts.verify = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--db' || arg.startsWith('--db=')) {
      opts.db = arg === '--db' ? argv[++i] : arg.slice('--db='.length);
    } else if (arg === '--batch-size' || arg.startsWith('--batch-size=')) {
      const raw = arg === '--batch-size' ? argv[++i] : arg.slice('--batch-size='.length);
      const batchSize = Number(raw);
      if (!Number.isFinite(batchSize)) throw new Error('--batch-size must be a number');
      opts.batchSize = batchSize;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function tableExists(db, name) {
  return Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name));
}

function pendingRows(db) {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM session_messages WHERE search_text IS NULL`).get();
  return Number(row?.n ?? 0);
}

function ftsTextBytes(db) {
  if (!tableExists(db, 'session_history_fts')) return 0;
  const row = db.prepare(`SELECT COALESCE(SUM(length(text)), 0) AS n FROM session_history_fts`).get();
  return Number(row?.n ?? 0);
}

function estimatedSearchTextBytes(db) {
  if (!tableExists(db, 'session_history_fts')) return 0;
  const rows = db.prepare(
    `SELECT parts_json FROM session_messages
     WHERE id IN (SELECT message_id FROM session_history_fts)`
  ).all();
  let bytes = 0;
  for (const row of rows) bytes += extractSearchableText(row.parts_json == null ? '' : String(row.parts_json)).length;
  return bytes;
}

function estimate(db) {
  const ftsBytes = ftsTextBytes(db);
  const leanBytes = estimatedSearchTextBytes(db);
  return {
    pendingRows: pendingRows(db),
    ftsTextBytes: ftsBytes,
    estimatedSearchTextBytes: leanBytes,
    estimatedSavingsBytes: ftsBytes - leanBytes
  };
}

function applyBackfill(store, batchSize) {
  const totals = { scanned: 0, updated: 0, remaining: 0, batches: 0 };
  let guard = 0;
  for (;;) {
    const result = store.backfillSearchText({ batchSize });
    totals.scanned += result.scanned;
    totals.updated += result.updated;
    totals.remaining = result.remaining;
    totals.batches += 1;
    if (result.remaining === 0) return totals;
    if (result.updated === 0) {
      throw new Error(`backfill stalled with ${result.remaining} rows left`);
    }
    guard += 1;
    if (guard > 1_000_000) throw new Error('backfill exceeded batch guard');
  }
}

function quickCheck(db) {
  const rows = db.prepare('PRAGMA quick_check').all();
  const values = rows.map((row) => {
    if (row && typeof row === 'object' && 'quick_check' in row) return String(row.quick_check);
    return String(Object.values(row ?? {})[0] ?? '');
  });
  return values.length === 1 && values[0] === 'ok' ? 'ok' : values.join('; ') || 'empty';
}

function pickNeedle(searchText) {
  const line = String(searchText).split('\n').map((part) => part.trim()).find((part) => part.length >= 3);
  if (!line) return undefined;
  return line.slice(0, 48);
}

function spotCheck(store) {
  const rows = store.db.prepare(
    `SELECT id, session_id, search_text FROM session_messages
     WHERE search_text IS NOT NULL AND length(search_text) >= 3
       AND (surface_op IS NULL OR surface_op = 'append')
     ORDER BY RANDOM() LIMIT 5`
  ).all();
  const failures = [];
  for (const row of rows) {
    const needle = pickNeedle(row.search_text);
    if (!needle) continue;
    const page = store.listHistory(String(row.session_id), { query: needle, limit: 200 });
    if (!page.messages.some((message) => message.id === row.id)) {
      failures.push({ id: String(row.id), sessionId: String(row.session_id), needle });
    }
  }
  return { samples: rows.length, failures };
}

function emit(report, asJson) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(report)}\n`);
    return;
  }
  const lines = [
    `mode: ${report.mode}`,
    `pendingRows: ${report.pendingRows}`,
    `ftsTextBytes: ${report.ftsTextBytes}`,
    `estimatedSearchTextBytes: ${report.estimatedSearchTextBytes}`,
    `estimatedSavingsBytes: ${report.estimatedSavingsBytes}`
  ];
  if (report.apply) {
    lines.push(
      `scanned: ${report.apply.scanned}`,
      `updated: ${report.apply.updated}`,
      `remaining: ${report.apply.remaining}`,
      `batches: ${report.apply.batches}`
    );
  }
  if (report.after) {
    lines.push(
      `afterPendingRows: ${report.after.pendingRows}`,
      `afterFtsTextBytes: ${report.after.ftsTextBytes}`,
      `afterEstimatedSearchTextBytes: ${report.after.estimatedSearchTextBytes}`
    );
  }
  if (report.compact) lines.push(`compact: ${JSON.stringify(report.compact)}`);
  if (report.verify) lines.push(`verify: ${JSON.stringify(report.verify)}`);
  process.stdout.write(`${lines.join('\n')}\n`);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (!opts.db) {
    process.stderr.write(`${USAGE}\n--db is required\n`);
    return 1;
  }

  const store = new SqliteStateStore(resolve(opts.db));
  try {
    const before = estimate(store.db);
    const report = { mode: opts.apply ? 'apply' : 'dry-run', db: resolve(opts.db), ...before };
    if (opts.apply) {
      report.apply = applyBackfill(store, opts.batchSize);
      if (opts.compact) report.compact = store.compactStorage();
      report.after = estimate(store.db);
    }
    if (opts.verify) {
      const check = quickCheck(store.db);
      const spots = spotCheck(store);
      report.verify = { quickCheck: check, ...spots, ok: check === 'ok' && spots.failures.length === 0 };
    }
    emit(report, opts.json);
    return report.verify && report.verify.ok === false ? 1 : 0;
  } finally {
    if (store.db.isOpen) store.db.close();
  }
}

try {
  process.exitCode = main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
