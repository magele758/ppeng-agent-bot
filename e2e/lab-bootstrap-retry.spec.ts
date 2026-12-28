import { expect, test, type Page } from '@playwright/test';

async function breakBundle(page: Page, script: RegExp) {
  await page.route(script, async route => {
    // A preload can start before the inline recovery listener has been parsed.
    // Fail after the server-rendered auth shell arrives, not on the watchdog timer.
    await page.locator('[data-boot-loading]').waitFor({ state: 'attached' });
    await route.abort();
  });
}

for (const entry of [
  { path: '/', hash: '#/bot', script: /\/app\/page-[^/]+\.js$/ },
  { path: '/full', hash: '#/settings/models', script: /\/app\/full\/page-[^/]+\.js$/ }
]) {
  test(`recover a broken entry bundle at ${entry.path}${entry.hash} [AC:lab-bootstrap-retry#AC-1]`, async ({ page }) => {
    await breakBundle(page, entry.script);
    await page.route('**/api/auth/me', route => route.fulfill({ json: { loginRequired: true, providers: ['google'] } }));
    await page.goto(`${entry.path}?labBuild=old${entry.hash}`, { waitUntil: 'commit' });
    await expect(page.locator('.login-card')).toBeVisible();
    const recovered = new URL(page.url());
    expect(recovered.pathname).toBe(entry.path);
    expect(recovered.hash).toBe(entry.hash);
    expect(recovered.searchParams.get('labRetry')).toBe('1');
  });
}

test('persistent entry failure stops and supports manual retry [AC:lab-bootstrap-retry#AC-2]', async ({ page }) => {
  const broken = /\/chunks\/webpack-[^/]+\.js/;
  const attempts: (string | null)[] = [];
  page.on('request', request => {
    if (request.isNavigationRequest()) attempts.push(new URL(request.url()).searchParams.get('labRetry'));
  });
  await breakBundle(page, broken);
  await page.route('**/api/auth/me', route => route.fulfill({ json: { loginRequired: true, providers: [] } }));
  await page.goto('/#/bot', { waitUntil: 'commit' });
  await expect(page.locator('[data-boot-failed] [data-boot-error]')).toBeVisible();
  expect(attempts).toEqual([null, '1']);
  const retry = page.locator('form[data-auth-reload] button');
  await expect(retry).toBeVisible();
  await page.unroute(broken);
  await retry.click();
  await expect(page.locator('.login-card')).toBeVisible();
  expect(new URL(page.url()).hash).toBe('#/bot');
});
