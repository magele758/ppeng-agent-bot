import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveHomeRoute } from './home-route.ts';

test('a hashless home opens the minimalist console [AC:lite-minimal-console#AC-7]', () => {
  assert.equal(resolveHomeRoute('/', ''), 'lite');
  assert.equal(resolveHomeRoute('/', '#'), 'lite');
  assert.equal(resolveHomeRoute('/', '#page-anchor'), 'lite');
});

test('home links with full-console navigation hashes keep opening the full console [AC:lite-minimal-console#AC-7]', () => {
  for (const hash of ['#/bot', '#/settings', '#/settings/models?provider=local', '#/ops/health', '#/legacy-tab', '#bot', '#ops/health']) {
    assert.equal(resolveHomeRoute('/', hash), 'full', hash);
  }
});

test('explicit full and minimalist paths stay in their respective consoles [AC:lite-minimal-console#AC-7]', () => {
  assert.equal(resolveHomeRoute('/full', ''), 'full');
  assert.equal(resolveHomeRoute('/full/', ''), 'full');
  assert.equal(resolveHomeRoute('/full', '#/settings'), 'full');
  assert.equal(resolveHomeRoute('/lite', ''), 'lite');
  assert.equal(resolveHomeRoute('/lite', '#/bot'), 'lite');
});
