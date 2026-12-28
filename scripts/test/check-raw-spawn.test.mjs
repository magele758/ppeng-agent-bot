import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createTempDir } from './helpers/create-temp-dir.mjs';
import {
  RAW_SPAWN_ALLOWLIST,
  REPO_ROOT,
  analyzeSource,
  listProductionSources,
  scanProduction,
} from '../ci/check-raw-spawn.mjs';

function violations(source, fileName = 'fixture.ts') {
  return analyzeSource(source, fileName);
}

function expectApi(source, api) {
  const found = violations(source);
  assert.ok(found.some((item) => item.api === api), found.map((item) => item.api).join(',') || 'no violation');
}

function expectClean(source, fileName) {
  assert.deepEqual(violations(source, fileName), []);
}

test('bare named, alias, and namespace child_process calls are rejected [AC:shared-test-support-and-spawn-gate#AC-3]', () => {
  const cases = [
    ["import { spawn } from 'node:child_process';\nspawn('bash');", 'spawn'],
    ["import { spawn as s } from 'node:child_process';\ns('bash');", 'spawn'],
    ["import * as cp from 'node:child_process';\ncp.spawn('bash');", 'spawn'],
    ["import * as cp from 'child_process';\ncp.spawnSync('bash');", 'spawnSync'],
    ["import { spawnSync } from 'node:child_process';\nspawnSync('bash');", 'spawnSync'],
    ["import { exec } from 'node:child_process';\nexec('bash');", 'exec'],
    ["import { execFile } from 'node:child_process';\nexecFile('bash');", 'execFile'],
    ["import { execFileSync } from 'node:child_process';\nexecFileSync('bash');", 'execFileSync'],
    ["import { spawn } from 'node:child_process';\nspawn('bash', { env: process.env });", 'spawn'],
    ["import { execFile } from 'node:child_process';\nimport { promisify } from 'node:util';\nconst execFileAsync = promisify(execFile);\nexport async function run(){ await execFileAsync('git', ['status'], { cwd: '.' }); }\n", 'execFile'],
    ["import { spawn as nodeSpawn } from 'node:child_process';\nfunction hostSpawn(command, args, options){ return nodeSpawn(command, args, options); }\nhostSpawn('bash', ['-lc', 'true'], {});\n", 'spawn'],
  ];
  for (const [source, api] of cases) expectApi(source, api);
  const located = violations("import { spawn } from 'node:child_process';\nexport function run() {\n  spawn('bash', ['-lc', 'true']);\n}\n");
  assert.equal(located.length, 1);
  assert.equal(located[0].file, 'fixture.ts');
  assert.equal(located[0].line, 3);
  assert.equal(located[0].api, 'spawn');
  expectClean(`
    import { spawn } from 'node:child_process';
    function sanitizeSpawnEnv(){ return {}; }
    export function run(db){
      db.exec('select 1');
      /a/.exec('a');
      return "spawn('bash')";
    }
    export function ok(){ return spawn('git', ['status'], { env: sanitizeSpawnEnv() }); }
  `);
  const raw = "import { spawnSync } from 'node:child_process';\nspawnSync('taskkill');\n";
  expectClean(raw, 'packages/core/src/sandbox/process-tree.ts');
  expectApi(raw, 'spawnSync');
});

test('execSync, fork, and web-console lib raw calls are rejected [AC:shared-test-support-and-spawn-gate#AC-3]', (t) => {
  expectApi("import { execSync } from 'node:child_process';\nexecSync('bash');", 'execSync');
  expectApi("import { fork } from 'node:child_process';\nfork('worker.js');", 'fork');
  const both = violations("import * as cp from 'node:child_process';\ncp.execSync('bash');\ncp.fork('worker.js');\n");
  assert.deepEqual(both.map((item) => item.api).sort(), ['execSync', 'fork']);
  const root = createTempDir(t, 'raw-spawn-web-');
  mkdirSync(join(root, 'apps/web-console/lib'), { recursive: true });
  mkdirSync(join(root, 'apps/web-console/test-utils'), { recursive: true });
  mkdirSync(join(root, 'apps/web-console/e2e'), { recursive: true });
  writeFileSync(join(root, 'apps/web-console/lib/leak.ts'), "import { execSync } from 'node:child_process';\nexport function leak(){ execSync('bash'); }\n");
  writeFileSync(join(root, 'apps/web-console/middleware.ts'), "import { fork } from 'node:child_process';\nfork('worker.js');\n");
  writeFileSync(join(root, 'apps/web-console/next.config.ts'), "import { execSync } from 'node:child_process';\nexecSync('bash');\n");
  writeFileSync(join(root, 'apps/web-console/playwright.config.ts'), "import { execSync } from 'node:child_process';\nexecSync('bash');\n");
  writeFileSync(join(root, 'apps/web-console/lib/leak.test.ts'), "import { fork } from 'node:child_process';\nfork('x');\n");
  writeFileSync(join(root, 'apps/web-console/test-utils/helper.ts'), "import { execSync } from 'node:child_process';\nexecSync('bash');\n");
  writeFileSync(join(root, 'apps/web-console/e2e/flow.ts'), "import { fork } from 'node:child_process';\nfork('x');\n");
  const found = scanProduction(root);
  assert.deepEqual(found.map((item) => `${item.file}:${item.line}:${item.api}`).sort(), [
    'apps/web-console/lib/leak.ts:2:execSync',
    'apps/web-console/middleware.ts:2:fork',
    'apps/web-console/next.config.ts:2:execSync',
  ]);
  const files = listProductionSources(REPO_ROOT);
  assert.ok(files.includes('apps/web-console/middleware.ts'));
  assert.ok(files.includes('apps/web-console/next.config.ts'));
  assert.ok(files.some((file) => file.startsWith('apps/web-console/lib/') && file.endsWith('.ts')));
  assert.equal(files.includes('apps/web-console/next-env.d.ts'), false);
  assert.equal(files.some((file) => file.startsWith('apps/web-console/test-utils/')), false);
  assert.equal(files.some((file) => file.startsWith('apps/web-console/e2e/')), false);
  assert.equal(files.some((file) => file.startsWith('apps/web-console/') && file.includes('.test.')), false);

  expectApi(`
    import { execSync } from 'node:child_process';
    function sanitizeSpawnEnv(){ return {}; }
    execSync('id', { env: sanitizeSpawnEnv(), env: process.env });
  `, 'execSync');
  expectApi(`
    import { spawn } from 'node:child_process';
    function sanitizeSpawnEnv(){ return {}; }
    const bad = { env: process.env };
    spawn('id', [], { env: sanitizeSpawnEnv(), ...bad });
  `, 'spawn');
  expectApi(`
    import { spawn } from 'node:child_process';
    function sanitizeSpawnEnv(){ return {}; }
    export function run(extra){ return spawn('id', [], { env: sanitizeSpawnEnv(), ...extra }); }
  `, 'spawn');
});

test('sanitizeSpawnEnv env and forwarded sanitized env are allowed [AC:shared-test-support-and-spawn-gate#AC-4]', () => {
  expectClean(`
    import { spawn } from 'node:child_process';
    function sanitizeSpawnEnv(options){ return options ?? {}; }
    export function run(){
      const env = sanitizeSpawnEnv();
      return spawn('git', ['status'], { cwd: '.', env: sanitizeSpawnEnv({ stripCredentials: true }) as Record<string, string> });
    }
    export function runBound(){
      const env = sanitizeSpawnEnv();
      return spawn('git', ['status'], { env });
    }
  `);
  expectClean(`
    import { spawn as nodeSpawn } from 'node:child_process';
    function sanitizeSpawnEnv(){ return {}; }
    function pickerChildEnv(){ return sanitizeSpawnEnv(); }
    function hostSpawn(command, args, options){ return nodeSpawn(command, [...args], options); }
    export function pick(deps = {}){
      const spawn = deps.spawn ?? hostSpawn;
      return spawn('osascript', ['-e', '1'], { env: pickerChildEnv(), shell: false });
    }
  `);
  expectClean(`
    import { spawn } from 'node:child_process';
    function sanitizeSpawnEnv(){ return {}; }
    function precheckChildEnv(){ return sanitizeSpawnEnv(); }
    function launch(command, env){
      return spawn('bash', ['-lc', command], { env, stdio: 'ignore' });
    }
    export function run(command){
      const env = precheckChildEnv();
      return launch(command, env);
    }
  `);
});

test('current production tree has no raw child_process spawn [AC:shared-test-support-and-spawn-gate#AC-5]', () => {
  for (const entry of RAW_SPAWN_ALLOWLIST) {
    assert.equal(typeof entry.file, 'string');
    assert.ok(entry.reason.trim().length >= 40, entry.file);
    const full = join(REPO_ROOT, entry.file);
    assert.equal(existsSync(full), true, entry.file);
    assert.match(readFileSync(full, 'utf8'), /child_process/);
  }
  const violations = scanProduction(REPO_ROOT);
  assert.deepEqual(violations, [], violations.map((item) => `${item.file}:${item.line}:${item.api}`).join('\n'));
  const result = spawnSync(process.execPath, ['scripts/ci/check-raw-spawn.mjs'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /no raw child_process calls/);
});

test('quick gate runs the raw spawn check on every pull request', () => {
  const source = readFileSync(join(REPO_ROOT, 'scripts/ci/quick-gate.mjs'), 'utf8');
  assert.match(source, /^\s*run\(\['scripts\/ci\/check-raw-spawn\.mjs'\]\);$/m);
});
