import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {parse} from 'yaml';
import {UI_E2E_PATHS, globToRegExp, touchesUiE2ePaths} from '../ci/pr-ui-e2e-paths.mjs';

test('UI and E2E files trigger mocked Playwright on PR [AC:ci-action-reliability#AC-5]', () => {
  for (const file of [
    'apps/web-console/components/ChatTurns.tsx',
    'e2e/chat.spec.ts',
    'playwright.config.ts',
    'scripts/e2e-run.mjs',
    'scripts/e2e-suite.mjs',
    'scripts/e2e-lifecycle.mjs',
  ]) assert.equal(touchesUiE2ePaths([file]), true, file);
});

test('unrelated files do not trigger mocked Playwright', () => {
  for (const file of [
    'doc/CI.md',
    'packages/core/src/runtime.ts',
    'apps/daemon/src/server.ts',
    'README.md',
  ]) assert.equal(touchesUiE2ePaths([file]), false, file);
  assert.equal(touchesUiE2ePaths([]), false);
});

test('one UI file among unrelated files triggers mocked Playwright', () => {
  assert.equal(touchesUiE2ePaths(['doc/CI.md', 'packages/core/a.ts', 'apps/web-console/a.tsx']), true);
});

test('include list is the approved UI/E2E set', () => {
  assert.equal(UI_E2E_PATHS.length, 6);
  assert.deepEqual(UI_E2E_PATHS, [
    'apps/web-console/**',
    'e2e/**',
    'playwright.config.ts',
    'scripts/e2e-run.mjs',
    'scripts/e2e-suite.mjs',
    'scripts/e2e-lifecycle.mjs',
  ]);
});

test('globToRegExp matches ** across slashes and * within one segment', () => {
  assert.equal(globToRegExp('apps/web-console/**').test('apps/web-console/lib/nav.ts'), true);
  assert.equal(globToRegExp('e2e/*.spec.ts').test('e2e/chat.spec.ts'), true);
  assert.equal(globToRegExp('e2e/*.spec.ts').test('e2e/nested/chat.spec.ts'), false);
});

test('ci.yml e2e-mocked job runs Playwright only for UI PRs [AC:ci-action-reliability#AC-5]', () => {
  const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
  const job = ci.jobs['e2e-mocked'];
  assert.ok(job, 'e2e-mocked job must exist');
  assert.equal(job.name, 'Playwright E2E (mocked)');
  assert.match(String(job.if), /pull_request/);
  const checkout = job.steps.find((step) => String(step.uses ?? '').startsWith('actions/checkout@'));
  assert.equal(checkout?.with?.['fetch-depth'], 2);
  const runs = job.steps.map((step) => step.run ?? '').join('\n');
  assert.match(runs, /scripts\/ci\/pr-ui-e2e-paths\.mjs/);
  assert.match(runs, /node scripts\/build-workspace\.mjs/);
  assert.match(runs, /pnpm run build:web-console/);
  assert.match(runs, /node scripts\/e2e-run\.mjs --project=mocked --workers=2/);
  assert.match(runs, /playwright install .*chromium/);
  assert.equal(ci.jobs.quick.name, 'Quick gate');
  assert.equal(ci.jobs.core.name, 'Core unit tests');
  assert.equal(ci.jobs['main-health'].name, 'Main full health');
  assert.equal(ci.jobs['pg-contract'].name, 'PG18 contract');
  assert.equal(ci.jobs['release-gate'].name, 'Release gate');
});
