import { test, expect, type Page } from '@playwright/test';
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

async function reloadAndWaitForPreferenceSync(page: Page) {
  const initialGet = page.waitForResponse(
    (res) => res.url().includes('/api/user/preferences') && res.request().method() === 'GET' && res.status() === 200
  );
  await page.reload();
  await initialGet;
  // Give UserPreferenceSync's initial migrate + receivePreferences cycle time to finish and settle.
  await page.waitForTimeout(600);
}

test.describe('Edition console mode (standard vs lab)', () => {
  test.beforeEach(async ({ request }) => {
    await resetEditionConsoleMode(request);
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
    await expect(page.locator('#card-edition-mode')).toBeVisible();
    await expect(page.locator('#settings-cat-experimental')).toHaveCount(0);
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
    await expect(page.locator('#card-edition-mode')).toBeVisible();
    await expect(page.locator('#settings-cat-experimental')).toHaveCount(0);

    await page.locator('#settingsSearch').fill('Langfuse');

    const entry = page.locator('#setting-langfuse');
    await expect(entry).toBeVisible();
    await expect(entry.locator('.settings-entry__tag')).toContainText('高级实验项');
    await expect(entry).toContainText('该项属于高级实验模式');

    const switchButton = entry.getByRole('button', {
      name: '启用高级实验模式以展开全部实验设置',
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
    await expect(entry.getByText('该项属于高级实验模式')).toBeHidden();

    // Reload immediately (well under the 3s sync interval) to verify no rollback occurs.
    await reloadAndWaitForPreferenceSync(page);

    await expect(page.locator('#settings-cat-experimental')).toBeVisible();
    expect(await page.evaluate(() => window.localStorage.getItem('lab.consoleMode'))).toBe('lab');
    const profileBody = (await (await request.get('/api/edition/profile')).json()) as { profile: string };
    expect(profileBody.profile).toBe('lab');
  });

  test('rail footer ConsoleModeToggle switches standard -> lab -> standard and survives immediate reloads', async ({
    page,
    request
  }) => {
    await page.goto('/#/settings/general');
    await expect(page.locator('#card-edition-mode')).toBeVisible();
    await expect(page.locator('#settings-cat-experimental')).toHaveCount(0);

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

    await reloadAndWaitForPreferenceSync(page);
    await expect(page.locator('#settings-cat-experimental')).toBeVisible();
    expect(await page.evaluate(() => window.localStorage.getItem('lab.consoleMode'))).toBe('lab');
    const labProfile = (await (await request.get('/api/edition/profile')).json()) as { profile: string };
    expect(labProfile.profile).toBe('lab');

    await page.getByTestId('rail-foot-trigger').click();
    await expect(page.getByTestId('console-mode-toggle')).toHaveAttribute('data-console-mode', 'lab');

    const toStandardPref = waitForConsoleModePreferencePatch(page, 'standard');
    const toStandardProfile = waitForEditionProfilePatch(page, 'standard');
    await page.getByTestId('console-mode-standard').click();
    const [toStandardPrefRes, toStandardProfileRes] = await Promise.all([toStandardPref, toStandardProfile]);
    expect(toStandardPrefRes.status()).toBe(200);
    expect(toStandardProfileRes.status()).toBe(200);

    await expect(page.locator('#settings-cat-experimental')).toHaveCount(0);

    await reloadAndWaitForPreferenceSync(page);
    await expect(page.locator('#settings-cat-experimental')).toHaveCount(0);
    expect(await page.evaluate(() => window.localStorage.getItem('lab.consoleMode'))).toBe('standard');
    const standardProfile = (await (await request.get('/api/edition/profile')).json()) as { profile: string };
    expect(standardProfile.profile).toBe('standard');
  });
});
