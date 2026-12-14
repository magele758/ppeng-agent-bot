import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createTempDir } from '../test/helpers/create-temp-dir.mjs';

const repoRoot = path.resolve(import.meta.dirname, '../..');

function runAsync(cmd, args, cwd = repoRoot) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', rejectRun);
    child.on('close', (code) => resolveRun({ code, stdout, stderr }));
  });
}

describe('PRD catalog concurrent idempotency', () => {
  test('writeIfChanged skips identical writes and atomically replaces changed files [AC:prd-catalog-concurrent-idempotency#AC-1]', async (t) => {
    const { writeIfChanged } = await import('./write-if-changed.mjs');
    const dir = createTempDir(t, 'prd-write-if-changed-');
    const target = path.join(dir, 'sample.md');

    assert.equal(writeIfChanged(target, 'hello\n'), true);
    assert.equal(readFileSync(target, 'utf8'), 'hello\n');
    assert.deepEqual(readdirSync(dir), ['sample.md']);

    const past = new Date('2025-01-01T00:00:00Z');
    utimesSync(target, past, past);
    const before = statSync(target);

    assert.equal(writeIfChanged(target, 'hello\n'), false);
    const afterSame = statSync(target);
    assert.equal(afterSame.mtimeMs, before.mtimeMs);
    assert.equal(afterSame.ino, before.ino);

    assert.equal(writeIfChanged(target, 'updated\n'), true);
    assert.equal(readFileSync(target, 'utf8'), 'updated\n');
    assert.deepEqual(readdirSync(dir), ['sample.md']);
  });

  test('parallel build-catalog runs do not rewrite up-to-date doc/prd files or flake git status [AC:prd-catalog-concurrent-idempotency#AC-2]', { timeout: 30_000 }, async () => {
    const buildSrc = readFileSync(path.join(repoRoot, 'scripts/prd/build-catalog.mjs'), 'utf8');
    const traceSrc = readFileSync(path.join(repoRoot, 'scripts/prd/trace-model.mjs'), 'utf8');
    assert.doesNotMatch(buildSrc, /\bwriteFileSync\b/);
    assert.doesNotMatch(traceSrc, /\bwriteFileSync\b/);

    const probeFiles = ['doc/prd/core-cases.md', 'doc/prd/trace.json', 'doc/prd/catalog.json'].map((rel) => {
      const full = path.join(repoRoot, rel);
      const stat = statSync(full);
      return { rel, full, ino: stat.ino, mtimeMs: stat.mtimeMs };
    });

    const runs = await Promise.all(Array.from({ length: 4 }, async () => {
      const build = await runAsync(process.execPath, ['scripts/prd/build-catalog.mjs']);
      assert.equal(build.code, 0, build.stderr || build.stdout);
      const status = await runAsync('git', ['status', '--porcelain', '--', 'doc/prd/']);
      assert.equal(status.code, 0, status.stderr);
      return status.stdout.trim();
    }));

    // When doc/prd is already clean against HEAD, concurrent builds must never touch disk or report dirty.
    const headClean = (await runAsync('git', ['diff', '--name-only', '--', 'doc/prd/'])).stdout.trim() === '';
    if (headClean) {
      for (const dirty of runs) assert.equal(dirty, '', `unexpected dirty doc/prd: ${dirty}`);
      for (const probe of probeFiles) {
        assert.equal(statSync(probe.full).ino, probe.ino, `${probe.rel} inode changed`);
        assert.equal(statSync(probe.full).mtimeMs, probe.mtimeMs, `${probe.rel} mtime changed`);
      }
    }
  });
});
