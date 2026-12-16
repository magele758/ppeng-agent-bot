import { expect, test } from '@playwright/test';

for (const entry of [
  { path: '/', hash: '#/bot', script: /\/app\/page-[^/]+\.js$/ },
  { path: '/full', hash: '#/settings/models', script: /\/app\/full\/page-[^/]+\.js$/ }
]) {
  test(`recover a broken entry bundle at ${entry.path}${entry.hash} [AC:lab-bootstrap-retry#AC-1]`, async ({ page }) => {
    await page.route(entry.script, route => route.abort());
    await page.route('**/api/auth/me', route => route.fulfill({ json: { loginRequired: true, providers: ['google'] } }));
    await page.goto(`${entry.path}?labBuild=old${entry.hash}`, { waitUntil: 'commit' });
    await expect(page.locator('.login-card')).toBeVisible({ timeout: 25000 });
    const recovered = new URL(page.url());
    expect(recovered.pathname).toBe(entry.path);
    expect(recovered.hash).toBe(entry.hash);
    expect(recovered.searchParams.get('labRetry')).toBe('1');
  });
}

test('persistent entry failure stops and supports manual retry [AC:lab-bootstrap-retry#AC-2]', async ({ page }) => {
  const broken = /\/chunks\/webpack-[^/]+\.js/;
  await page.route(broken, route => route.abort());
  await page.route('**/api/auth/me', route => route.fulfill({ json: { loginRequired: true, providers: [] } }));
  await page.goto('/#/bot', { waitUntil: 'commit' });
  await expect(page.locator('[data-boot-error]')).toBeVisible({ timeout: 35000 });
  await page.unroute(broken);
  await page.locator('form[data-auth-reload] button').click();
  await expect(page.locator('.login-card')).toBeVisible();
  expect(new URL(page.url()).hash).toBe('#/bot');
});
