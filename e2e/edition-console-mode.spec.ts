import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { resetEditionConsoleMode } from './helpers/console-mode';

function waitForConsoleModePreferencePatch(page: Page, expectedMode: 'lab' | 'standard') {
  return page.waitForResponse((res) => {
    if (!res.url().includes('/api/user/preferences') || res.request().method() !== 'PATCH') return false;
    try {
      const body = res.request().postDataJSON() as { values?: Record<string, unknown>; initialize?: boolean } | null;
      return body?.initialize !== true && body?.values?.['lab.consoleMode'] === expectedMode;
    } catch {
      return false;
    }
  });
}

function waitForEditionProfilePatch(page: Page, expectedProfile: 'lab' | 'standard') {
  return page.waitForResponse((res) => {
    if (!res.url().includes('/api/edition/profile') || res.request().method() !== 'PATCH') return false;
    try {
      const body = res.request().postDataJSON() as { profile?: unknown } | null;
      return body?.profile === expectedProfile;
    } catch {
      return false;
    }
  });
}

async function expectSyncedMode(page: Page, mode: 'lab' | 'standard') {
  await page.waitForFunction(() => performance.getEntriesByName('preferences-applied').length > 0);
  await expect(page.locator('#card-edition-mode')).toBeVisible();
  await expect(page.locator('#card-edition-mode .badge')).toHaveText(mode === 'lab' ? '当前：高级实验版' : '当前：精简日常版');
  const experimental = page.locator('#settings-cat-experimental');
  if (mode === 'lab') await expect(experimental).toBeVisible();
  else await expect(experimental).toHaveCount(0);
}

async function reloadAndExpectMode(page: Page, request: APIRequestContext, mode: 'lab' | 'standard') {
  const [initialGet, migration] = await Promise.all([
    page.waitForResponse((res) => res.url().endsWith('/api/user/preferences') && res.request().method() === 'GET'),
    page.waitForResponse((res) => res.url().endsWith('/api/user/preferences') &&
      res.request().method() === 'PATCH' && res.request().postDataJSON().initialize === true),
    page.reload()
  ]);
  for (const response of [initialGet, migration]) {
    expect(response.status()).toBe(200);
    expect((await response.json()).values['lab.consoleMode']).toBe(mode);
  }
  await expectSyncedMode(page, mode);
  expect(await page.evaluate(() => localStorage.getItem('lab.consoleMode'))).toBe(mode);
  const profile = await request.get('/api/edition/profile');
  expect(profile.ok()).toBeTruthy();
  expect((await profile.json()).profile).toBe(mode);
}

test.describe('Edition console mode (standard vs lab)', () => {
  test.beforeEach(async ({ page, request }) => {
    await resetEditionConsoleMode(request);
    // UserPreferenceSync broadcasts this after receivePreferences, even when storage already matches.
    await page.addInitScript(() => {
      window.addEventListener('ppeng-theme-changed', () => performance.mark('preferences-applied'), { once: true });
    });
  });

  test.afterEach(async ({ request }) => {
    await resetEditionConsoleMode(request);
  });

  test('defaults to streamlined standard mode and sends no retired social-post-schedules requests', async ({ page }) => {
    const retiredScheduleRequests: string[] = [];
    page.on('request', (req) => {
      if (req.url().includes('/api/social-post-schedules')) {
        retiredScheduleRequests.push(`${req.method()} ${req.url()}`);
      }
    });

    await page.goto('/#/settings/general');
    await expectSyncedMode(page, 'standard');
    await expect(page.locator('#setting-chat-width')).toHaveCount(0);

    await page.goto('/#/agents');
    await expect(page.locator('#section-agents')).toBeVisible();
    await expect(page.locator('#section-agents-tab-teams')).toHaveCount(0);

    const tasksLoaded = page.waitForResponse(
      (res) => /\/api\/tasks(\?.*)?$/.test(res.url()) && res.request().method() === 'GET'
    );
    const jobsLoaded = page.waitForResponse(
      (res) => /\/api\/background-jobs(\?.*)?$/.test(res.url()) && res.request().method() === 'GET'
    );
    await page.goto('/#/tasks/queue');
    await Promise.all([tasksLoaded, jobsLoaded]);

    await expect(page.getByTestId('task-queue-list-pane')).toBeVisible();
    await expect(page.locator('#section-tasks-tab-runs')).toHaveCount(0);
    await expect(page.getByTestId('queue-scope-schedules')).toHaveCount(0);
    await expect(page.locator('#section-tasks-queue').getByRole('alert')).toHaveCount(0);
    expect(retiredScheduleRequests).toEqual([]);

    await page.goto('/#/settings/ops');
    await expect(page.locator('#section-ops')).toBeVisible();
    await expect(page.locator('#section-ops-tab-factory')).toHaveCount(0);
  });

  test('search previews lab entry, one-click switches to lab, and immediate reload stays lab', async ({
    page,
    request
  }) => {
    await page.goto('/#/settings/general');
    await expectSyncedMode(page, 'standard');

    await page.locator('#settingsSearch').fill('Langfuse');

    const entry = page.locator('#setting-langfuse');
    await expect(entry).toBeVisible();
    await expect(entry.locator('.settings-entry__tag')).toContainText('高级实验项');
    const preview = entry.getByText('该项属于高级实验版');
    await expect(preview).toBeVisible();

    const switchButton = entry.getByRole('button', {
      name: '启用高级实验模式',
      exact: true
    });
    await expect(switchButton).toBeVisible();

    const prefPatch = waitForConsoleModePreferencePatch(page, 'lab');
    const profilePatch = waitForEditionProfilePatch(page, 'lab');
    await switchButton.click();
    const [prefRes, profileRes] = await Promise.all([prefPatch, profilePatch]);
    expect(prefRes.status()).toBe(200);
    expect(profileRes.status()).toBe(200);

    await expect(page.locator('#settings-cat-experimental')).toBeVisible();
    await expect(preview).toBeHidden();

    // Reload immediately (well under the 3s sync interval) to verify no rollback occurs.
    await reloadAndExpectMode(page, request, 'lab');
  });

  test('rail footer ConsoleModeToggle switches standard -> lab -> standard and survives immediate reloads', async ({
    page,
    request
  }) => {
    await page.goto('/#/settings/general');
    await expectSyncedMode(page, 'standard');

    await page.getByTestId('rail-foot-trigger').click();
    const toggle = page.getByTestId('console-mode-toggle');
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute('data-console-mode', 'standard');

    const toLabPref = waitForConsoleModePreferencePatch(page, 'lab');
    const toLabProfile = waitForEditionProfilePatch(page, 'lab');
    await page.getByTestId('console-mode-lab').click();
    const [toLabPrefRes, toLabProfileRes] = await Promise.all([toLabPref, toLabProfile]);
    expect(toLabPrefRes.status()).toBe(200);
    expect(toLabProfileRes.status()).toBe(200);

    await expect(page.locator('#settings-cat-experimental')).toBeVisible();

    await reloadAndExpectMode(page, request, 'lab');

    await page.getByTestId('rail-foot-trigger').click();
    await expect(page.getByTestId('console-mode-toggle')).toHaveAttribute('data-console-mode', 'lab');

    const toStandardPref = waitForConsoleModePreferencePatch(page, 'standard');
    const toStandardProfile = waitForEditionProfilePatch(page, 'standard');
    await page.getByTestId('console-mode-standard').click();
    const [toStandardPrefRes, toStandardProfileRes] = await Promise.all([toStandardPref, toStandardProfile]);
    expect(toStandardPrefRes.status()).toBe(200);
    expect(toStandardProfileRes.status()).toBe(200);

    await expect(page.locator('#settings-cat-experimental')).toHaveCount(0);

    await reloadAndExpectMode(page, request, 'standard');
  });
});
