import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  changedLineSet,
  comparisonBase,
  complexityLimitFor,
  isWebConsolePath,
  maxComplexityAtZeroCoverage,
  overComplexChanges,
  overComplexTouched,
  zeroCoverageCrap,
  COMPLEXITY_LIMIT,
} from '../ci/changed-complexity.mjs';

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr);
}

const hot = `function hot(x) {\n${Array.from({ length: 31 }, () => '  if (x) return 1;\n').join('')}}\nfunction cold() { return 1; }\n`;

test('a touched function over 30 fails and an untouched one does not [AC:ci-fast-and-bihourly-gates#AC-9]', () => {
  assert.equal(COMPLEXITY_LIMIT, 30);
  const touched = overComplexTouched('sample.ts', hot, new Set([2]));
  assert.deepEqual(touched.map((fn) => fn.name), ['hot']);
  assert.ok(touched[0].complexity > 30);
  assert.deepEqual(overComplexTouched('sample.ts', hot, new Set([hot.split('\n').length])), []);
  assert.equal(changedLineSet('@@ -1 +2,1 @@\n+  if (x) return 1;\n').has(2), true);
  assert.match(readFileSync('scripts/ci/quick-gate.mjs', 'utf8'), /changed-complexity\.mjs/);
});

test('a merge commit ignores complex functions that arrived from the base branch [AC:ci-fast-and-bihourly-gates#AC-9]', () => {
  const root = mkdtempSync(join(tmpdir(), 'complexity-'));
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 'ci@example.com']);
  git(root, ['config', 'user.name', 'ci']);
  const hot = `function hot(x) {\n${Array.from({ length: 31 }, () => '  if (x) return 1;\n').join('')}}\n`;
  writeFileSync(join(root, 'hot.ts'), hot);
  git(root, ['add', 'hot.ts']);
  git(root, ['commit', '-m', 'base']);
  git(root, ['checkout', '-b', 'pr']);
  writeFileSync(join(root, 'note.txt'), 'pr\n');
  git(root, ['add', 'note.txt']);
  git(root, ['commit', '-m', 'pr']);
  git(root, ['checkout', 'main']);
  writeFileSync(join(root, 'hot.ts'), hot + 'const extra = 1;\n');
  git(root, ['add', 'hot.ts']);
  git(root, ['commit', '-m', 'main moves the complex function']);
  git(root, ['checkout', 'pr']);
  git(root, ['merge', 'main', '-m', 'merge']);
  assert.equal(comparisonBase(root), spawnSync('git', ['rev-parse', 'HEAD^1'], { cwd: root, encoding: 'utf8' }).stdout.trim());
  assert.deepEqual(overComplexChanges(root), []);
});

test('web-console uses zero-coverage CRAP: complexity 6 fails, 5 passes', () => {
  assert.equal(zeroCoverageCrap(5), 30);
  assert.ok(zeroCoverageCrap(6) > 30);
  assert.equal(maxComplexityAtZeroCoverage(), 5);
  assert.equal(complexityLimitFor('apps/web-console/components/X.tsx'), 5);
  assert.equal(complexityLimitFor('packages/core/src/x.ts'), 30);
  assert.equal(isWebConsolePath('apps/web-console/lib/a.ts'), true);
  assert.equal(isWebConsolePath('packages/core/src/a.ts'), false);

  const body5 = `export function ok(x: number) {\n${Array.from({ length: 4 }, () => '  if (x) return 1;\n').join('')}  return 0;\n}\n`;
  const body6 = `export function bad(x: number) {\n${Array.from({ length: 5 }, () => '  if (x) return 1;\n').join('')}  return 0;\n}\n`;
  // complexity = 1 + number of ifs
  assert.deepEqual(overComplexTouched('apps/web-console/lib/ok.ts', body5, null).map((fn) => fn.name), []);
  const bad = overComplexTouched('apps/web-console/lib/bad.ts', body6, null);
  assert.deepEqual(bad.map((fn) => fn.name), ['bad']);
  assert.equal(bad[0].complexity, 6);
  // Same complexity 6 is fine outside web-console under the hard cap of 30.
  assert.deepEqual(overComplexTouched('packages/core/src/bad.ts', body6, null), []);
});

test('web-console quick gate fails a touched complexity-6 function and growing baseline debt', () => {
  const root = mkdtempSync(join(tmpdir(), 'complexity-console-'));
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 'ci@example.com']);
  git(root, ['config', 'user.name', 'ci']);
  mkdirSync(join(root, 'apps/web-console/lib'), { recursive: true });
  mkdirSync(join(root, 'packages/core/src'), { recursive: true });

  const consoleFn = (ifs) => `export function panel(x: number) {\n${Array.from({ length: ifs }, () => '  if (x) return 1;\n').join('')}  return 0;\n}\n`;
  const coreFn = (ifs) => `export function svc(x: number) {\n${Array.from({ length: ifs }, () => '  if (x) return 1;\n').join('')}  return 0;\n}\n`;

  writeFileSync(join(root, 'apps/web-console/lib/panel.ts'), consoleFn(5)); // complexity 6, already over at 0%
  writeFileSync(join(root, 'packages/core/src/svc.ts'), coreFn(10)); // complexity 11, under hard cap 30
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'base']);

  git(root, ['checkout', '-b', 'pr']);
  // Grow the already-over console function by one branch.
  writeFileSync(join(root, 'apps/web-console/lib/panel.ts'), consoleFn(6));
  // Core stays at complexity 11 after a touch — must not fail under hard-cap-only rule.
  writeFileSync(join(root, 'packages/core/src/svc.ts'), coreFn(10) + '// touch\n');
  // New console function at complexity 6 should also fail.
  writeFileSync(join(root, 'apps/web-console/lib/fresh.ts'), consoleFn(5).replace('panel', 'fresh'));
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'touch console debt and core']);

  const found = overComplexChanges(root);
  assert.ok(found.some((fn) => fn.file === 'apps/web-console/lib/panel.ts' && fn.grewOnDebt));
  assert.ok(found.some((fn) => fn.file === 'apps/web-console/lib/fresh.ts' && fn.complexity === 6));
  assert.ok(!found.some((fn) => fn.file === 'packages/core/src/svc.ts'), 'backend under hard cap must not be zero-coverage-killed');
});
