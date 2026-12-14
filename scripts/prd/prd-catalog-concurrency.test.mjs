import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createTempDir } from '../test/helpers/create-temp-dir.mjs';
import { prepareTraceAndCoreCases } from './trace-model.mjs';

const repoRoot = path.resolve(import.meta.dirname, '../..');
const buildScript = path.join(repoRoot, 'scripts/prd/build-catalog.mjs');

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

function findTmpEntries(dir) {
  if (!existsSync(dir)) return [];
  const found = [];
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.name.startsWith('.tmp-')) found.push(full);
      else if (entry.isDirectory()) stack.push(full);
    }
  }
  return found;
}

function makeSpecYaml(id, title) {
  return [
    `id: ${id}`,
    `title: ${title}`,
    'status: implemented',
    `requirement: Fixture requirement for ${id}.`,
    'criteria:',
    '  - id: AC-1',
    `    given: fixture state for ${id}`,
    '    when: fixture action runs',
    '    then: fixture assertion passes',
    '',
  ].join('\n');
}

function makeCoreCasesYaml(ids, chapter = '01-overview') {
  const lines = ['note: Fixture core cases covering 领域包 and 交互卡片.', 'cases:'];
  ids.forEach((id, index) => {
    lines.push(
      `  - id: case-0${index + 1}`,
      `    title: Case ${index + 1}`,
      '    route: "#/bot"',
      '    aliases:',
      `      - alias-${index + 1}`,
      '    sources:',
      '      - src/entry.mjs',
      '    chapters:',
      `      - ${chapter}`,
      '    specs:',
      `      - ${id}`,
    );
  });
  return `${lines.join('\n')}\n`;
}

async function createMiniPrdRepo(t, prefix) {
  const root = createTempDir(t, prefix);
  const ids = Array.from({ length: 8 }, (_, index) => `feat-0${index + 1}`);
  for (const rel of ['acceptance', 'skills/demo', 'doc/bot', 'doc/prd/current', 'scripts/test', 'src']) {
    mkdirSync(path.join(root, rel), { recursive: true });
  }
  await writeFile(
    path.join(root, 'package.json'),
    `${JSON.stringify({ name: 'prd-fixture', scripts: { 'test:unit': 'node --test scripts/test/*.test.mjs' } }, null, 2)}\n`,
  );
  await writeFile(path.join(root, 'src/entry.mjs'), 'export const ok = true;\n');
  await writeFile(
    path.join(root, 'skills/demo/SKILL.md'),
    '---\nname: demo-skill\ndescription: Demo skill for PRD catalog fixture\n---\n\n# Demo\n',
  );
  await writeFile(
    path.join(root, 'doc/bot/01-guide.md'),
    `# Guide\n\nImplemented: ${ids.map((id) => `\`${id}\``).join(', ')}.\n`,
  );
  await writeFile(
    path.join(root, 'doc/prd/current/01-overview.md'),
    '---\ntitle: Overview\n---\n\n# Overview\n\nSee [Guide](../../bot/01-guide.md).\n',
  );
  for (const id of ids) {
    await writeFile(path.join(root, 'acceptance', `${id}.yaml`), makeSpecYaml(id, `Feature ${id}`));
  }
  // Construct fixture test lines without embedding literal acceptance tags in this source file.
  const callName = 'te' + 'st';
  const tagHead = '[' + 'AC:';
  const testBody = [
    "import { test } from 'node:test';",
    ...ids.map((id) => `${callName}('covers ${id} ${tagHead}${id}#AC-1]', () => {});`),
    '',
  ].join('\n');
  await writeFile(path.join(root, 'scripts/test/sample.test.mjs'), testBody);
  await writeFile(path.join(root, 'doc/prd/core-cases.yaml'), makeCoreCasesYaml(ids));
  return { root, ids };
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

    const helperUrl = pathToFileURL(path.join(repoRoot, 'scripts/prd/write-if-changed.mjs')).href;
    const workerCode = `import { writeIfChanged } from ${JSON.stringify(helperUrl)};
const [file, payload] = process.argv.slice(1);
for (let i = 0; i < 6; i += 1) writeIfChanged(file, payload);`;
    const workers = await Promise.all(
      Array.from({ length: 4 }, (_, index) => runAsync(
        process.execPath,
        ['--input-type=module', '-e', workerCode, target, index % 2 === 0 ? 'updated\n' : 'next\n'],
        dir,
      )),
    );
    for (const worker of workers) {
      assert.equal(worker.code, 0, worker.stderr || worker.stdout);
    }
    assert.ok(['updated\n', 'next\n'].includes(readFileSync(target, 'utf8')));
    assert.deepEqual(readdirSync(dir), ['sample.md']);
  });

  test('parallel build-catalog runs do not rewrite up-to-date doc/prd files or flake git status [AC:prd-catalog-concurrent-idempotency#AC-2]', { timeout: 30_000 }, async () => {
    const buildSrc = readFileSync(buildScript, 'utf8');
    const traceSrc = readFileSync(path.join(repoRoot, 'scripts/prd/trace-model.mjs'), 'utf8');
    assert.doesNotMatch(buildSrc, /\bwriteFileSync\b/);
    assert.doesNotMatch(traceSrc, /\bwriteFileSync\b/);

    // Verify freshness loudly up front via read-only --check instead of a post-hoc git diff guard.
    const preCheck = await runAsync(process.execPath, [buildScript, '--check']);
    assert.equal(
      preCheck.code,
      0,
      preCheck.stderr || preCheck.stdout || 'doc/prd generated files must be fresh before concurrent test',
    );

    const baselineStatus = await runAsync('git', ['--no-optional-locks', 'status', '--porcelain', '--', 'doc/prd/']);
    assert.equal(baselineStatus.code, 0, baselineStatus.stderr);

    const probeFiles = ['doc/prd/core-cases.md', 'doc/prd/trace.json', 'doc/prd/catalog.json', 'doc/prd/shipped/index.md'].map((rel) => {
      const full = path.join(repoRoot, rel);
      const stat = statSync(full);
      return { rel, full, ino: stat.ino, mtimeMs: stat.mtimeMs };
    });

    const runs = await Promise.all(Array.from({ length: 4 }, async () => {
      const build = await runAsync(process.execPath, [buildScript]);
      assert.equal(build.code, 0, build.stderr || build.stdout);
      const check = await runAsync(process.execPath, [buildScript, '--check']);
      assert.equal(check.code, 0, check.stderr || check.stdout);
      const status = await runAsync('git', ['--no-optional-locks', 'status', '--porcelain', '--', 'doc/prd/']);
      assert.equal(status.code, 0, status.stderr);
      return status.stdout;
    }));

    for (const statusOut of runs) {
      assert.equal(statusOut, baselineStatus.stdout, `concurrent build changed doc/prd git status:\n${statusOut}`);
    }
    for (const probe of probeFiles) {
      assert.equal(statSync(probe.full).ino, probe.ino, `${probe.rel} inode changed`);
      assert.equal(statSync(probe.full).mtimeMs, probe.mtimeMs, `${probe.rel} mtime changed`);
    }
    assert.deepEqual(findTmpEntries(path.join(repoRoot, 'doc/prd')), []);
  });

  test('build-catalog --check reports missing, modified, and extra shipped files with zero disk writes', async (t) => {
    const { root } = await createMiniPrdRepo(t, 'prd-check-readonly-');

    const missingCheck = await runAsync(process.execPath, [buildScript, '--check', '--root', root]);
    assert.equal(missingCheck.code, 1);
    assert.match(missingCheck.stderr, /doc\/prd generated files are stale; run: node scripts\/prd\/build-catalog\.mjs/);
    for (const rel of [
      'doc/prd/catalog.json',
      'doc/prd/shipped/index.md',
      'doc/prd/shipped/feat.md',
      'doc/prd/backlog/from-acceptance.md',
      'doc/prd/current/skills.md',
      'doc/prd/trace.json',
      'doc/prd/trace.md',
      'doc/prd/core-cases.md',
    ]) {
      assert.ok(missingCheck.stderr.includes(rel), `expected ${rel} in stderr:\n${missingCheck.stderr}`);
    }
    assert.equal(existsSync(path.join(root, 'doc/prd/shipped')), false);
    assert.equal(existsSync(path.join(root, 'doc/prd/backlog')), false);
    assert.equal(existsSync(path.join(root, 'doc/prd/catalog.json')), false);
    assert.deepEqual(findTmpEntries(path.join(root, 'doc/prd')), []);

    const built = await runAsync(process.execPath, [buildScript, '--root', root]);
    assert.equal(built.code, 0, built.stderr || built.stdout);

    const freshCheck = await runAsync(process.execPath, [buildScript, '--check', '--root', root]);
    assert.equal(freshCheck.code, 0, freshCheck.stderr || freshCheck.stdout);

    const tracePath = path.join(root, 'doc/prd/trace.md');
    await writeFile(tracePath, '# stale edit\n');
    const past = new Date('2025-01-01T00:00:00Z');
    utimesSync(tracePath, past, past);
    const beforeModified = statSync(tracePath);

    const modifiedCheck = await runAsync(process.execPath, [buildScript, '--check', '--root', root]);
    assert.equal(modifiedCheck.code, 1);
    assert.match(modifiedCheck.stderr, /doc\/prd generated files are stale; run: node scripts\/prd\/build-catalog\.mjs/);
    assert.ok(modifiedCheck.stderr.includes('doc/prd/trace.md'), modifiedCheck.stderr);
    assert.equal(readFileSync(tracePath, 'utf8'), '# stale edit\n');
    assert.equal(statSync(tracePath).mtimeMs, beforeModified.mtimeMs);
    assert.equal(statSync(tracePath).ino, beforeModified.ino);

    const rebuilt = await runAsync(process.execPath, [buildScript, '--root', root]);
    assert.equal(rebuilt.code, 0, rebuilt.stderr || rebuilt.stdout);

    const extraPath = path.join(root, 'doc/prd/shipped/stale-extra.md');
    await writeFile(extraPath, '# old group\n');
    const extraCheck = await runAsync(process.execPath, [buildScript, '--check', '--root', root]);
    assert.equal(extraCheck.code, 1);
    assert.match(extraCheck.stderr, /doc\/prd generated files are stale; run: node scripts\/prd\/build-catalog\.mjs/);
    assert.ok(extraCheck.stderr.includes('doc/prd/shipped/stale-extra.md'), extraCheck.stderr);
    assert.equal(existsSync(extraPath), true, '--check must not delete extra files');

    const cleaned = await runAsync(process.execPath, [buildScript, '--root', root]);
    assert.equal(cleaned.code, 0, cleaned.stderr || cleaned.stdout);
    assert.equal(existsSync(extraPath), false);
    const cleanCheck = await runAsync(process.execPath, [buildScript, '--check', '--root', root]);
    assert.equal(cleanCheck.code, 0, cleanCheck.stderr || cleanCheck.stdout);
  });

  test('build-catalog validates trace and core-cases before writing any catalog file', async (t) => {
    const { root, ids } = await createMiniPrdRepo(t, 'prd-validate-before-write-');
    const initial = await runAsync(process.execPath, [buildScript, '--root', root]);
    assert.equal(initial.code, 0, initial.stderr || initial.stdout);

    const catalogPath = path.join(root, 'doc/prd/catalog.json');
    const shippedPath = path.join(root, 'doc/prd/shipped/feat.md');
    const past = new Date('2025-01-01T00:00:00Z');
    utimesSync(catalogPath, past, past);
    utimesSync(shippedPath, past, past);
    const beforeCatalog = { text: readFileSync(catalogPath, 'utf8'), stat: statSync(catalogPath) };
    const beforeShipped = { text: readFileSync(shippedPath, 'utf8'), stat: statSync(shippedPath) };

    // Change a spec title (catalog would mutate) AND break core-cases chapter reference (trace fails).
    await writeFile(path.join(root, 'acceptance/feat-01.yaml'), makeSpecYaml('feat-01', 'Updated Title Should Not Partially Write'));
    await writeFile(path.join(root, 'doc/prd/core-cases.yaml'), makeCoreCasesYaml(ids, '09-missing'));

    const specs = ids.map((id) => ({ id, title: `Feature ${id}`, status: 'implemented' }));
    const prepared = prepareTraceAndCoreCases(root, specs);
    assert.ok(prepared.errors.some((error) => error.includes('09-missing')));
    assert.equal(prepared.files.size, 0);

    const failed = await runAsync(process.execPath, [buildScript, '--root', root]);
    assert.equal(failed.code, 1);
    assert.match(failed.stderr, /09-missing/);

    assert.equal(readFileSync(catalogPath, 'utf8'), beforeCatalog.text);
    assert.equal(statSync(catalogPath).mtimeMs, beforeCatalog.stat.mtimeMs);
    assert.equal(statSync(catalogPath).ino, beforeCatalog.stat.ino);
    assert.equal(readFileSync(shippedPath, 'utf8'), beforeShipped.text);
    assert.equal(statSync(shippedPath).mtimeMs, beforeShipped.stat.mtimeMs);
    assert.equal(statSync(shippedPath).ino, beforeShipped.stat.ino);
    assert.deepEqual(findTmpEntries(path.join(root, 'doc/prd')), []);
  });

  test('concurrent mutating build-catalog runs inside an isolated temp repo succeed cleanly', async (t) => {
    const { root } = await createMiniPrdRepo(t, 'prd-concurrent-mutate-');
    mkdirSync(path.join(root, 'doc/prd/shipped'), { recursive: true });
    const obsoletePath = path.join(root, 'doc/prd/shipped/obsolete.md');
    await writeFile(obsoletePath, '# obsolete\n');

    const runs = await Promise.all(
      Array.from({ length: 4 }, () => runAsync(process.execPath, [buildScript, '--root', root])),
    );
    for (const run of runs) {
      assert.equal(run.code, 0, run.stderr || run.stdout);
    }
    assert.equal(existsSync(obsoletePath), false);
    assert.deepEqual(findTmpEntries(path.join(root, 'doc/prd')), []);

    const check = await runAsync(process.execPath, [buildScript, '--check', '--root', root]);
    assert.equal(check.code, 0, check.stderr || check.stdout);
  });
});
