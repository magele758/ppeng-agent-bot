import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const SOURCES = [
  ['core sandbox', 'packages/core/src/sandbox/env-sanitizer.ts', 'INJECTION_VARS'],
  ['script spawn', 'scripts/spawn-utils.mjs', 'SANDBOX_INJECTION_ENV_KEYS'],
  ['evolution process', 'scripts/evolution/process.mjs', 'SANDBOX_INJECTION_ENV_KEYS']
];

function injectionNames(source, constName, label) {
  const match = source.match(new RegExp(`const ${constName} = new Set\\(\\[([\\s\\S]*?)\\]\\s*\\)`));
  assert.ok(match, `${label} is missing ${constName}`);
  const names = [...match[1].matchAll(/['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g)].map((hit) => hit[1]);
  assert.equal(new Set(names).size, names.length, `${label} lists a duplicate injection var`);
  return names.sort();
}

test('injection denylists stay identical across core, spawn-utils, and evolution [AC:test-isolation-process-groups#AC-4]', () => {
  const parsed = SOURCES.map(([label, rel, constName]) => {
    const source = readFileSync(join(repoRoot, rel), 'utf8');
    assert.match(source, /BASH_FUNC_/, `${label} must keep stripping exported bash functions`);
    return { label, names: injectionNames(source, constName, label) };
  });
  const [core, spawn, evolution] = parsed;
  assert.ok(core.names.length >= 20, 'core injection denylist parsed too few names');
  for (const anchor of ['LD_PRELOAD', 'NODE_OPTIONS', 'DYLD_INSERT_LIBRARIES', 'BASH_ENV']) {
    assert.ok(core.names.includes(anchor), `core denylist missing ${anchor}`);
  }
  assert.deepEqual(spawn.names, core.names, 'scripts/spawn-utils.mjs injection denylist diverged from core');
  assert.deepEqual(evolution.names, core.names, 'scripts/evolution/process.mjs injection denylist diverged from core');
});
