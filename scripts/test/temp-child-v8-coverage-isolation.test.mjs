import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { sanitizeScriptEnv } from '../spawn-utils.mjs';
import { createTempDir } from './helpers/create-temp-dir.mjs';

const helperUrl = new URL('./helpers/uninstrumented-child-env.mjs', import.meta.url);

test('fixture children receive an explicit coverage opt-out and retain other settings [AC:ci-temp-child-v8-coverage-isolation#AC-1]', async t => {
  const { withoutChildV8Coverage } = await import(helperUrl);
  const dir = createTempDir(t, 'child-coverage-env-');
  const input = Object.freeze({ ...sanitizeScriptEnv(), NODE_V8_COVERAGE: dir, FIXTURE_VALUE: 'preserved' });
  const env = withoutChildV8Coverage(input);
  assert.deepEqual(env, { ...input, NODE_V8_COVERAGE: '' });
  assert.equal(input.NODE_V8_COVERAGE, dir);

  const child = spawnSync(process.execPath, ['-e', `
    console.log(JSON.stringify([process.env['NODE_V8_COVERAGE'], process.env.FIXTURE_VALUE]));
  `], { cwd: dir, env, encoding: 'utf8', timeout: 3000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), ['', 'preserved']);
  assert.deepEqual(readdirSync(dir), []);
});

test('coverage isolation is wired to the temp fixture spawns without changing performance discovery [AC:ci-temp-child-v8-coverage-isolation#AC-2]', () => {
  const targets = {
    'pnpm-dev-start.test.mjs': [
      /spawnSync\(\s*'pnpm',\s*\[\s*'install'[^\]]*\]\s*,\s*\{\s*cwd:\s*dir\s*,\s*env:\s*withoutChildV8Coverage\(/,
      /spawn\(\s*'pnpm',\s*\[\s*'dev'\s*\]\s*,\s*\{\s*cwd:\s*dir\s*,\s*env:\s*withoutChildV8Coverage\(/,
    ],
    'bot-migration-rollback.test.mjs': [
      /spawnSync\(\s*command,\s*args,\s*\{\s*cwd\s*,[^}]*?\benv:\s*withoutChildV8Coverage\(/,
    ],
    'dev-lab-process-cleanup.test.mjs': [
      /'scripts\/dev-lab\.mjs'\)\s*\]\s*,\s*\{\s*cwd:\s*dir\s*,\s*env:\s*withoutChildV8Coverage\(/,
      /'setInterval\(\(\)=>\{\},1000\)'\s*\]\s*,\s*\{\s*cwd:\s*f\.dir\s*,\s*env:\s*withoutChildV8Coverage\(/,
    ],
    'temp-child-v8-coverage-isolation.test.mjs': [],
  };
  const performanceMarker = ['process', 'env', 'NODE_V8_COVERAGE'].join('.');
  for (const [file, launches] of Object.entries(targets)) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.ok(!source.includes(performanceMarker), `${file} would be rerun by ci-unit-performance.mjs`);
    for (const launch of launches) assert.match(source, launch, `${file} temp spawn must disable child coverage`);
  }
});

test('an instrumented parent writes reports for itself and an inherited child, while an isolated launch writes none [AC:ci-temp-child-v8-coverage-isolation#AC-3]', t => {
  const dir = createTempDir(t, 'temp-child-v8-coverage-');
  const coverageDir = join(dir, 'coverage');
  mkdirSync(coverageDir);
  writeFileSync(join(dir, 'fixture.mjs'), 'console.log(process.env.FIXTURE_VALUE);\n');
  writeFileSync(join(dir, 'parent.mjs'), `
    import assert from 'node:assert/strict';
    import { spawnSync } from 'node:child_process';
    import { withoutChildV8Coverage } from ${JSON.stringify(helperUrl.href)};

    function launch(env) {
      const child = spawnSync(process.execPath, ['fixture.mjs'], { env, encoding: 'utf8', timeout: 2000 });
      assert.ifError(child.error);
      assert.equal(child.status, 0, child.stderr);
      assert.equal(child.stdout.trim(), 'visible');
      return child.pid;
    }

    const { NODE_V8_COVERAGE: coverage, ...env } = process.env;
    assert.ok(coverage, 'the parent must run with V8 coverage active');
    console.log(JSON.stringify({ inherited: launch(env), isolated: launch(withoutChildV8Coverage(env)) }));
  `);

  const parent = spawnSync(process.execPath, ['parent.mjs'], {
    cwd: dir,
    env: { ...sanitizeScriptEnv(), NODE_V8_COVERAGE: coverageDir, FIXTURE_VALUE: 'visible' },
    encoding: 'utf8',
    timeout: 4000,
  });
  assert.ifError(parent.error);
  assert.equal(parent.status, 0, parent.stderr);
  const { inherited, isolated } = JSON.parse(parent.stdout);
  const reports = readdirSync(coverageDir);
  const wroteCoverage = pid => reports.some(name => name.startsWith(`coverage-${pid}-`) && name.endsWith('.json'));
  assert.ok(wroteCoverage(parent.pid), 'the coverage parent must write a V8 report');
  assert.ok(wroteCoverage(inherited), 'omitting the key must reproduce the inherited V8 report');
  assert.ok(!wroteCoverage(isolated), 'the fixture child must write zero V8 reports');
});
