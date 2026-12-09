#!/usr/bin/env node
/**
 * Apply ppeng PostgreSQL migrations, then verify Stage 1 capabilities.
 * On a fresh database the capability gate waits until migration 000 has created extensions.
 *
 *   node scripts/db/pg-migrate.mjs --url <dsn> [--verify-only] [--json]
 *   DATABASE_URL=postgresql://... node scripts/db/pg-migrate.mjs
 */
import {
  applyPgMigrations,
  createPgPool,
  verifyPgCapabilities,
} from '../../packages/core/dist/index.js';

function parseArgs(argv) {
  const opts = {
    url: process.env.DATABASE_URL ?? '',
    verifyOnly: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--verify-only') {
      opts.verifyOnly = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--url' || arg.startsWith('--url=')) {
      const value = arg === '--url' ? argv[i + 1] : arg.slice('--url='.length);
      if (arg === '--url') i += 1;
      if (!value || value.startsWith('--')) {
        throw new Error('--url requires a DSN');
      }
      opts.url = value;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

function printHelp() {
  console.log(`pg-migrate — apply ppeng PostgreSQL migrations

Usage:
  node scripts/db/pg-migrate.mjs [--url <dsn>] [--verify-only] [--json]
  node scripts/db/pg-migrate.mjs --help

Options:
  --url <dsn>     Postgres connection string. Falls back to DATABASE_URL.
  --verify-only   Skip migrations and only run verifyPgCapabilities.
                  A normal run migrates first (000 creates extensions), then verifies.
  --json          Print one JSON object on stdout.
  --help          Show this help.

Exits 1 when the URL is missing, a step throws, or the capability report is not ok.
`);
}

function printText(applied, report, verifyOnly) {
  if (verifyOnly) {
    console.log('migrations: skipped (--verify-only)');
  } else {
    const names = (applied?.applied ?? []).map((row) => row.name ?? row.version).join(', ');
    console.log(
      `migrations: applied ${applied?.applied?.length ?? 0}` +
        `${names ? ` (${names})` : ''}, already ${applied?.alreadyApplied ?? 0}, version ${applied?.currentVersion ?? 0}`
    );
  }
  console.log(`postgres: ${report.pgVersion}`);
  console.log(`cjk trigrams: ${report.cjkTrigramCount}`);
  for (const [name, version] of Object.entries(report.extensions ?? {})) {
    console.log(`extension ${name}: ${version ?? 'missing'}`);
  }
  if (report.missing?.length) {
    console.error(`missing: ${report.missing.join(', ')}`);
  }
  console.log(report.ok ? 'capabilities: ok' : 'capabilities: failed');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return { json: opts.json };
  }
  if (!opts.url) {
    throw new Error('missing database URL: pass --url <dsn> or set DATABASE_URL');
  }

  const holder = await createPgPool(opts.url);
  try {
    const applied = opts.verifyOnly
      ? null
      : await applyPgMigrations(holder.pool, { verifyCapabilities: true });
    const report = await verifyPgCapabilities(holder.pool);
    const payload = {
      ok: Boolean(report.ok),
      verifyOnly: opts.verifyOnly,
      applied,
      report,
    };
    if (opts.json) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      printText(applied, report, opts.verifyOnly);
    }
    if (!report.ok) {
      process.exitCode = 1;
    }
  } finally {
    await holder.end();
  }
  return { json: opts.json };
}

const wantsJson = process.argv.includes('--json');
main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  if (wantsJson) {
    console.log(JSON.stringify({ ok: false, error: message }));
  } else {
    console.error(message);
  }
  process.exitCode = 1;
});
