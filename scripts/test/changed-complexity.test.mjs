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
  isWebConsoleCrapSource,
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

test('web-console uses zero-coverage CRAP: complexity 6 fails, 5 passes, test files stay on hard cap', () => {
  assert.equal(zeroCoverageCrap(5), 30);
  assert.ok(zeroCoverageCrap(6) > 30);
  assert.equal(maxComplexityAtZeroCoverage(), 5);
  assert.equal(complexityLimitFor('apps/web-console/components/X.tsx'), 5);
  assert.equal(complexityLimitFor('apps/web-console/lib/a.ts'), 5);
  assert.equal(complexityLimitFor('apps/web-console/components/X.test.ts'), 30);
  assert.equal(complexityLimitFor('apps/web-console/lib/a.spec.tsx'), 30);
  assert.equal(complexityLimitFor('apps/web-console/components/__fixtures__/a.ts'), 30);
  assert.equal(complexityLimitFor('packages/core/src/x.ts'), 30);
  assert.equal(isWebConsolePath('apps/web-console/lib/a.ts'), true);
  assert.equal(isWebConsolePath('packages/core/src/a.ts'), false);
  assert.equal(isWebConsoleCrapSource('apps/web-console/components/X.tsx'), true);
  assert.equal(isWebConsoleCrapSource('apps/web-console/components/X.test.ts'), false);
  assert.equal(isWebConsoleCrapSource('apps/web-console/lib/a.spec.tsx'), false);

  const body5 = `export function ok(x: number) {\n${Array.from({ length: 4 }, () => '  if (x) return 1;\n').join('')}  return 0;\n}\n`;
  const body6 = `export function bad(x: number) {\n${Array.from({ length: 5 }, () => '  if (x) return 1;\n').join('')}  return 0;\n}\n`;
  // complexity = 1 + number of ifs
  assert.deepEqual(overComplexTouched('apps/web-console/lib/ok.ts', body5, null).map((fn) => fn.name), []);
  const bad = overComplexTouched('apps/web-console/lib/bad.ts', body6, null);
  assert.deepEqual(bad.map((fn) => fn.name), ['bad']);
  assert.equal(bad[0].complexity, 6);
  // Same complexity 6 is fine outside web-console and in web-console test files under the hard cap of 30.
  assert.deepEqual(overComplexTouched('packages/core/src/bad.ts', body6, null), []);
  assert.deepEqual(overComplexTouched('apps/web-console/components/X.test.ts', body6, null), []);
});

test('overComplexTouched catches multiline JSX return edits without blaming outer functions for nested callbacks', () => {
  const tsx = [
    'export function Panel({ a, b, c, d, e, f }: any) {',
    '  const inner = () => {',
    '    return 1;',
    '  };',
    '  return (',
    '    <div>',
    '      {a && <span />}',
    '      {b && <span />}',
    '      {c && <span />}',
    '      {d && <span />}',
    '      {e && <span />}',
    '      {f && <span />}',
    '    </div>',
    '  );',
    '}',
  ].join('\n') + '\n';
  // Line 12 is deep inside the multiline return(...) JSX expression.
  assert.deepEqual(
    overComplexTouched('apps/web-console/components/Panel.tsx', tsx, new Set([12])).map((fn) => fn.name),
    ['Panel'],
  );
  // Line 3 is inside nested `inner`, not owned by `Panel`.
  assert.deepEqual(
    overComplexTouched('apps/web-console/components/Panel.tsx', tsx, new Set([3])),
    [],
  );
});

test('web-console quick gate fails a touched complexity-6 function and growing baseline debt', () => {
  const root = mkdtempSync(join(tmpdir(), 'complexity-console-'));
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 'ci@example.com']);
  git(root, ['config', 'user.name', 'ci']);
  mkdirSync(join(root, 'apps/web-console/lib'), { recursive: true });
  mkdirSync(join(root, 'apps/web-console/components'), { recursive: true });
  mkdirSync(join(root, 'packages/core/src'), { recursive: true });

  const consoleFn = (name, ifs, note = '') =>
    `export function ${name}(x: number) {\n${note ? `  const tag = '${note}';\n` : ''}${Array.from({ length: ifs }, () => '  if (x) return 1;\n').join('')}  return 0;\n}\n`;
  const coreFn = (ifs) => `export function svc(x: number) {\n${Array.from({ length: ifs }, () => '  if (x) return 1;\n').join('')}  return 0;\n}\n`;
  const jsxPanel = (branches) => [
    'export function JsxPanel(p: Record<string, boolean>) {',
    '  return (',
    '    <div>',
    ...Array.from({ length: branches }, (_, i) => `      {p.f${i} && <span />}`),
    '    </div>',
    '  );',
    '}',
  ].join('\n') + '\n';

  writeFileSync(join(root, 'apps/web-console/lib/panel.ts'), consoleFn('panel', 5)); // complexity 6, already over at 0%
  writeFileSync(join(root, 'apps/web-console/lib/steady.ts'), consoleFn('steady', 6, 'v1')); // complexity 7, already over
  writeFileSync(join(root, 'apps/web-console/lib/shrunk.ts'), consoleFn('shrunk', 8)); // complexity 9, will pay down to 6
  writeFileSync(join(root, 'apps/web-console/lib/mega.ts'), consoleFn('mega', 31, 'v1')); // complexity 32, over hard cap
  writeFileSync(join(root, 'apps/web-console/components/JsxPanel.tsx'), jsxPanel(4)); // complexity 5, at threshold
  writeFileSync(join(root, 'packages/core/src/svc.ts'), coreFn(10)); // complexity 11, under hard cap 30
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'base']);

  git(root, ['checkout', '-b', 'pr']);
  // Grow the already-over console function by one branch -> FAIL.
  writeFileSync(join(root, 'apps/web-console/lib/panel.ts'), consoleFn('panel', 6));
  // Touch baseline-over console function without adding branches -> PASS (ratchet).
  writeFileSync(join(root, 'apps/web-console/lib/steady.ts'), consoleFn('steady', 6, 'v2'));
  // Pay down baseline-over console function from complexity 9 to 6 -> PASS (ratchet).
  writeFileSync(join(root, 'apps/web-console/lib/shrunk.ts'), consoleFn('shrunk', 5));
  // Touch a >30 hard-cap console function even without adding branches -> FAIL (hard cap).
  writeFileSync(join(root, 'apps/web-console/lib/mega.ts'), consoleFn('mega', 31, 'v2'));
  // Cross threshold inside multiline JSX return(...) from complexity 5 to 6 -> FAIL.
  writeFileSync(join(root, 'apps/web-console/components/JsxPanel.tsx'), jsxPanel(5));
  // Web-console test helper at complexity 9 -> PASS (not scored by crap-gate).
  writeFileSync(join(root, 'apps/web-console/components/JsxPanel.test.ts'), consoleFn('requireComponent', 8));
  // Core stays at complexity 11 after a touch -> PASS under hard-cap-only rule.
  writeFileSync(join(root, 'packages/core/src/svc.ts'), coreFn(10) + '// touch\n');
  // New console function at complexity 6 -> FAIL.
  writeFileSync(join(root, 'apps/web-console/lib/fresh.ts'), consoleFn('fresh', 5));
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'touch console debt, jsx, tests, and core']);

  const found = overComplexChanges(root);
  assert.ok(found.some((fn) => fn.file === 'apps/web-console/lib/panel.ts' && fn.grewOnDebt));
  assert.ok(found.some((fn) => fn.file === 'apps/web-console/lib/fresh.ts' && fn.complexity === 6));
  assert.ok(found.some((fn) => fn.file === 'apps/web-console/components/JsxPanel.tsx' && fn.complexity === 6));
  assert.ok(found.some((fn) => fn.file === 'apps/web-console/lib/mega.ts' && fn.rule === 'complexity-hard-cap'));
  assert.ok(!found.some((fn) => fn.file === 'apps/web-console/lib/steady.ts'), 'unchanged baseline debt <= 30 must pass ratchet');
  assert.ok(!found.some((fn) => fn.file === 'apps/web-console/lib/shrunk.ts'), 'shrinking baseline debt must pass ratchet');
  assert.ok(!found.some((fn) => fn.file === 'apps/web-console/components/JsxPanel.test.ts'), 'web-console test files are not scored by CRAP');
  assert.ok(!found.some((fn) => fn.file === 'packages/core/src/svc.ts'), 'backend under hard cap must not be zero-coverage-killed');
});
