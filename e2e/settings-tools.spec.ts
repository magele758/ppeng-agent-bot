import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { enableLabConsoleMode } from './helpers/console-mode';

/** Settings → Tools against the real daemon. Each check restores what it changed. */

const EXPOSURE = '/api/tool-exposure/settings';

async function settingsOf(request: APIRequestContext, path: string) {
  const response = await request.get(path);
  expect(response.ok(), path).toBeTruthy();
  return (await response.json()).settings;
}

async function saveLocale(request: APIRequestContext, locale: 'zh' | 'en' | null) {
  const saved = await request.patch('/api/user/preferences', { data: { values: { 'lab.locale': locale }, initialize: false } });
  expect(saved.ok()).toBeTruthy();
}

async function openToolSettings(page: Page, request: APIRequestContext) {
  await enableLabConsoleMode(page);
  await saveLocale(request, 'zh');
  await page.addInitScript(() => {
    if (!localStorage.getItem('lab.locale')) localStorage.setItem('lab.locale', 'zh');
  });
  await page.goto('/#/settings/tools');
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
}

test.afterEach(async ({ request }) => saveLocale(request, null));

test.describe('Desktop control switches', () => {
  const switches = [
    { card: '#card-computerUse', field: '#field-computerUseEnabled', path: '/api/computer-use/settings' },
    { card: '#card-appControl', field: '#field-appControlEnabled', path: '/api/app-control/settings' }
  ];
  const turnOff = async (request: APIRequestContext) => {
    for (const { path } of switches) expect((await request.patch(path, { data: { enabled: false } })).ok()).toBeTruthy();
  };

  test.beforeEach(async ({ request }) => turnOff(request));
  test.afterEach(async ({ request }) => turnOff(request));

  test('LCU and macOS app control persist, and their APIs reject bad input [AC:lcu-computer-use#AC-1] [AC:lcu-computer-use#AC-6] [AC:macos-app-control#AC-1]', async ({ page, request }) => {
    await openToolSettings(page, request);
    for (const { card, field, path } of switches) {
      await expect(page.locator(card)).toBeVisible();
      const toggle = page.locator(card).locator(field);
      await expect(toggle).not.toBeChecked();
      await toggle.check();
      await expect.poll(async () => (await settingsOf(request, path)).enabled, { message: path }).toBe(true);
    }
    await page.reload();
    for (const { field, path } of switches) {
      await expect(page.locator(field)).toBeChecked();
      await page.locator(field).uncheck();
      await expect.poll(async () => (await settingsOf(request, path)).enabled, { message: path }).toBe(false);
    }

    const [lcu, appControl] = switches;
    expect((await request.patch(lcu.path, { data: { command: 'relative-command' } })).status()).toBe(400);
    expect((await settingsOf(request, lcu.path)).command.startsWith('/')).toBe(true);
    expect((await request.patch(appControl.path, { data: { command: '/bin/osascript' } })).status()).toBe(400);
    expect((await settingsOf(request, appControl.path)).enabled).toBe(false);
  });
});

test.describe('Tool exposure', () => {
  test('delivery mode and search strategy persist and are explained in both languages [AC:tool-exposure-tiers#AC-10] [AC:tool-exposure-tiers#AC-13] [AC:tool-exposure-tiers#AC-11] [AC:tool-search-experiment#AC-5]', async ({ page, request }) => {
    const previous = await settingsOf(request, EXPOSURE);
    try {
      await openToolSettings(page, request);
      const card = page.getByTestId('tool-exposure-settings');
      const mode = card.getByRole('combobox', { name: '工具提供方式', exact: true });
      const strategy = card.locator('#tool-search-strategy');
      await expect(card).toBeVisible();
      await mode.selectOption('full');
      await expect.poll(async () => (await settingsOf(request, EXPOSURE)).mode).toBe('full');
      await strategy.selectOption('enhanced');
      await expect.poll(async () => (await settingsOf(request, EXPOSURE)).searchStrategy).toBe('enhanced');

      await page.reload();
      await expect(mode).toHaveValue('full');
      await expect(strategy).toHaveValue('enhanced');
      await expect(card).toContainText('请用新会话比较');
      await mode.selectOption('progressive');
      await expect(card).toContainText('外部服务发现');
      await expect(card.getByTestId('tool-exposure-counts')).toContainText('已注册');
      await expect(card).toContainText('尚未加载');
      await expect.poll(async () => (await settingsOf(request, EXPOSURE)).mode).toBe('progressive');

      await saveLocale(request, 'en');
      await page.evaluate(() => localStorage.setItem('lab.locale', 'en'));
      await page.reload();
      await expect(card).toContainText('Tool delivery');
      await expect(card).toContainText('External service discovery');
      await expect(card).toContainText('Enhanced search (experimental)');
      await expect(card).toContainText('Compare in fresh sessions');
      await strategy.selectOption('legacy');
      await expect.poll(async () => (await settingsOf(request, EXPOSURE)).searchStrategy).toBe('legacy');
      expect((await request.patch(EXPOSURE, { data: { searchStrategy: 'bad' } })).status()).toBe(400);
    } finally {
      await request.patch(EXPOSURE, {
        data: { mode: previous.mode, searchStrategy: previous.searchStrategy ?? 'legacy' }
      });
    }
  });

  test('pinning is saved for one agent and invalid settings are rejected [AC:tool-exposure-tiers#AC-6] [AC:tool-exposure-tiers#AC-11]', async ({ page, request }) => {
    await openToolSettings(page, request);
    const group = page.getByTestId('tool-exposure-settings').getByRole('checkbox', { name: 'Bot 配置', exact: true });
    await group.click();
    await expect(group).toBeChecked();
    await expect.poll(async () => (await settingsOf(request, EXPOSURE)).pinnedGroups.general).toContain('bot-config');
    await page.reload();
    await expect(group).toBeChecked();
    const view = await (await request.get(`${EXPOSURE}?agentId=general`)).json();
    expect(view.items.find((item: { name: string }) => item.name === 'bot_create').state).toBe('provided');
    expect((await request.patch(EXPOSURE, { data: { mode: 'invalid' } })).status()).toBe(400);
    expect((await request.patch(EXPOSURE, { data: { agentId: 'general', groups: ['does-not-exist'] } })).status()).toBe(400);
    await group.click();
    await expect(group).not.toBeChecked();
  });

  test('session detail and clear route preserve messages [AC:tool-exposure-tiers#AC-13] [AC:tool-exposure-tiers#AC-15]', async ({ request }) => {
    const created = await request.post('/api/sessions', { data: { agentId: 'general', mode: 'chat', title: 'Exposure acceptance' } });
    expect(created.ok()).toBeTruthy();
    const { id } = (await created.json()).session;
    const view = await request.get(`/api/sessions/${id}/tool-exposure`);
    expect(view.status()).toBe(200);
    const { counts, items } = await view.json();
    expect(counts.registered).toBe(items.length);
    expect(counts.available).toBe(counts.provided + counts.pending);
    expect(items.some((item: { reason?: string }) => item.reason === 'not_configured')).toBeTruthy();
    const before = await (await request.get(`/api/sessions/${id}`)).json();
    expect((await request.delete(`/api/sessions/${id}/tool-exposure`)).ok()).toBeTruthy();
    const after = await (await request.get(`/api/sessions/${id}`)).json();
    expect(after.messages).toEqual(before.messages);
  });
});
