import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const createdSessionIds: string[] = [];
const createdBotIds: string[] = [];

type CatalogProvider = {
  id: string;
  kind: string;
  source?: string;
  baseUrl?: string;
  hasApiKey?: boolean;
  models?: Array<{ id: string; enabled: boolean }>;
};

test.afterEach(async ({ request }) => {
  await request.patch('/api/user/preferences', {
    data: { values: { theme: null, 'lab.locale': 'zh' }, initialize: false },
  });
  for (const id of createdSessionIds.splice(0)) {
    await request.delete(`/api/sessions/${id}`);
  }
  for (const id of createdBotIds.splice(0)) {
    await request.patch(`/api/bots/${id}`, { data: { hidden: true } });
  }
});

test('the minimalist home and full console switch both ways without opening a menu [AC:lite-minimal-console#AC-1] [AC:lite-minimal-console#AC-7]', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.lite-root')).toBeVisible();
  await expect(page.locator('#lite-sidebar')).toBeVisible();
  await expect(page.locator('.lite-main')).toBeVisible();
  await expect(page.locator('.lite-welcome__title')).toHaveText('今天想一起处理什么？');
  await expect(page.locator('.lite-sidebar__footer').getByRole('link', { name: '完整配置' })).toHaveAttribute('href', '/full#/settings');
  await expect(page.locator('.lite-sidebar__footer').getByRole('link', { name: '完整版' })).toHaveAttribute('href', '/full');

  await switchFromLiteToFull(page);
  await switchFromFullToLite(page);
  await expect(page.locator('#lite-sidebar')).toBeVisible();

  await page.goto('/lite');
  await expect(page.locator('.lite-root')).toBeVisible();
  await expect(page.locator('#lite-sidebar')).toBeVisible();
});

test('the two console switches are visible within the mobile viewport [AC:lite-minimal-console#AC-7]', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await expect(page.locator('.lite-root')).toBeVisible();

  await switchFromLiteToFull(page);
  await switchFromFullToLite(page);
});

test('legacy hash links and the explicit full route open the full console [AC:lite-minimal-console#AC-7]', async ({ page }) => {
  await page.goto('/full');
  await expect(page.locator('.lab-shell')).toBeVisible();
  await expect(page.getByTestId('switch-to-lite')).toBeInViewport();

  await page.goto('/');
  await expect(page.locator('.lite-root')).toBeVisible();
  await page.goto('/#/bot');
  await expect(page.locator('#nav-bot')).toHaveAttribute('aria-current', 'page');
  await page.goBack();
  await expect(page.locator('.lite-root')).toBeVisible();
  await page.goto('/#/settings');
  await expect(page.locator('#section-settings')).toBeVisible();
  await switchFromFullToLite(page);
});

async function switchFromLiteToFull(page: Page) {
  const link = page.locator('.lite-console-switch');
  await expect(link).toHaveAttribute('href', '/full');
  await expect(link).toBeVisible();
  await expect(link).toBeInViewport();
  await link.click();
  await expect(page.locator('.lab-shell')).toBeVisible();
}

async function switchFromFullToLite(page: Page) {
  const link = page.getByTestId('switch-to-lite');
  await expect(link).toHaveAttribute('href', '/');
  await expect(link).toBeVisible();
  await expect(link).toBeInViewport();
  await link.click();
  await expect(page).toHaveURL((url) => url.pathname === '/' && url.hash === '');
  await expect(page.locator('.lite-root')).toBeVisible();
}

test('lite paper palette stays isolated and the narrow layout uses a drawer [AC:lite-minimal-console#AC-2]', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await page.goto('/lite');
  const tokens = await page.locator('.lite-root').evaluate((el) => {
    const style = getComputedStyle(el);
    return {
      bg: style.getPropertyValue('--lite-bg').trim().toLowerCase(),
      surface: style.getPropertyValue('--lite-surface').trim().toLowerCase(),
      glass: style.getPropertyValue('--glass-filter').trim(),
      backgroundImage: style.backgroundImage,
    };
  });
  expect(tokens.bg).toBe('#fbfbfa');
  expect(tokens.surface).toBe('#ffffff');
  expect(tokens.glass).toBe('none');
  expect(tokens.backgroundImage).toBe('none');
  const motion = await page.locator('.lite-sidebar').evaluate((el) => getComputedStyle(el).transitionDuration);
  const durations = motion.split(',').map((item) => Number.parseFloat(item.trim()));
  expect(durations.length).toBeGreaterThan(0);
  expect(durations.every((sec) => Number.isFinite(sec) && sec <= 0.001)).toBeTruthy();

  await page.setViewportSize({ width: 390, height: 844 });
  const overflowPx = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflowPx).toBeLessThanOrEqual(1);
  const sidebar = page.locator('#lite-sidebar');
  await expect(sidebar).toHaveAttribute('data-open', 'false');
  await expect.poll(async () => {
    const box = await sidebar.boundingBox();
    return box ? box.x + box.width : -1;
  }).toBeLessThanOrEqual(1);
  await page.getByRole('button', { name: '切换侧边栏' }).click();
  await expect(sidebar).toHaveAttribute('role', 'dialog');
  await expect(sidebar).toHaveAttribute('data-open', 'true');
  await expect(page.locator('.lite-backdrop')).toHaveAttribute('data-open', 'true');
  await expect.poll(async () => {
    const box = await sidebar.boundingBox();
    return box ? box.x : -999;
  }).toBeGreaterThanOrEqual(-1);
  await page.getByRole('button', { name: '关闭侧边栏' }).click();
  await expect(sidebar).toHaveAttribute('data-open', 'false');
  await expect.poll(async () => {
    const box = await sidebar.boundingBox();
    return box ? box.x + box.width : -1;
  }).toBeLessThanOrEqual(1);
});

test('lite reuses the same sessions, bots, models, theme, and language [AC:lite-minimal-console#AC-3]', async ({ page, request }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  const title = `lite shared ${Date.now()}`;
  const created = await request.post('/api/sessions', { data: { title, agentId: 'general', mode: 'chat' } });
  expect(created.ok()).toBeTruthy();
  const sessionId = (await created.json()).session.id as string;
  createdSessionIds.push(sessionId);

  const bots = ((await (await request.get('/api/bots')).json()).bots as Array<{ id: string; hidden?: boolean }>)
    .filter((bot) => !bot.hidden);
  expect(bots.length).toBeGreaterThan(0);
  const catalog = await (await request.get('/api/model-providers')).json();
  const modelValues = litePickerValues(catalog);
  expect(modelValues.length).toBeGreaterThan(0);

  await page.goto('/');
  const row = page.locator(`[data-session-id="${sessionId}"]`);
  await expect(row).toContainText(title);
  for (const bot of bots) {
    await expect(page.locator(`[data-bot-id="${bot.id}"]`)).toBeVisible();
  }

  await page.getByRole('button', { name: '切换模型' }).click();
  for (const value of modelValues) {
    await expect(page.locator(`.lite-model-option[data-model-value="${value}"]`)).toBeVisible();
  }
  await expect(page.locator('.lite-model-setup-link')).toHaveAttribute('href', '/full#/settings/models');
  await page.keyboard.press('Escape');

  await page.locator('.lite-sidebar__footer').getByRole('link', { name: '完整配置' }).click();
  await expect(page).toHaveURL((url) => url.pathname === '/full' && url.hash.startsWith('#/settings'));
  await expect(page.locator('#section-settings')).toBeVisible();
  await switchFromFullToLite(page);

  await page.getByRole('button', { name: '界面偏好' }).click();
  const prefs = page.locator('#lite-prefs');
  await expect(prefs.getByRole('link', { name: '去配置模型' })).toHaveAttribute('href', '/full#/settings/models');
  await expect(prefs.getByRole('link', { name: '完整配置' })).toHaveAttribute('href', '/full#/settings');
  await prefs.getByRole('button', { name: '深色', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect.poll(async () => preferenceValue(request, 'theme')).toBe('dark');
  const darkBg = await page.locator('.lite-root').evaluate((el) => getComputedStyle(el).getPropertyValue('--lite-bg').trim().toLowerCase());
  expect(darkBg).toBe('#161615');

  await prefs.getByRole('button', { name: 'English', exact: true }).click();
  await expect.poll(async () => preferenceValue(request, 'lab.locale')).toBe('en');
  await expect(page.locator('.lite-console-switch')).toHaveText('Full Console');
  await page.locator('.lite-console-switch').click();
  await expect(page.getByTestId('i18n-locale')).toHaveAttribute('data-locale', 'en');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});

test('sending clears the composer and the reply stays in the conversation [AC:lite-minimal-console#AC-4]', async ({ page }) => {
  await page.goto('/lite');
  await page.getByTestId('lite-media-file').setInputFiles({ name: 'pixel.png', mimeType: 'image/png', buffer: PNG_1X1 });
  const preview = page.getByTestId('pending-media-strip');
  await expect(preview.locator('.chat-image-thumb').getByAltText('pixel.png', { exact: true })).toBeVisible();
  await preview.getByRole('button', { name: '移除预览' }).click();
  await expect(preview).toHaveCount(0);

  const content = `lite reply ${Date.now()}`;
  const box = page.getByRole('textbox', { name: /输入消息/ });
  await box.fill(content);
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(box).toHaveValue('');
  await expect(page.locator('.lite-turn--user').last()).toContainText(content);
  await expect(page.locator('.lite-turn--assistant').last()).not.toBeEmpty({ timeout: 60_000 });
  await expect(page.locator('.lite-turn--streaming')).toHaveCount(0);

  const row = page.locator('.lite-session-item', { hasText: content });
  const sessionId = await row.getAttribute('data-session-id');
  if (sessionId) createdSessionIds.push(sessionId);
});

test('switching chats drops the in-flight bubble from the new view [AC:lite-minimal-console#AC-4] [AC:lite-minimal-console#AC-6]', async ({ page, request }) => {
  const otherTitle = `lite other ${Date.now()}`;
  const other = await request.post('/api/sessions', { data: { title: otherTitle, agentId: 'general', mode: 'chat' } });
  expect(other.ok()).toBeTruthy();
  const otherId = (await other.json()).session.id as string;
  createdSessionIds.push(otherId);

  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/sessions/*/stream', async (route) => {
    try {
      await held;
      await route.continue();
    } catch {
      // Leaving the session aborts the held stream.
    }
  });

  try {
    await page.goto('/lite');
    const content = `lite isolate ${Date.now()}`;
    const box = page.locator('textarea.lite-composer__textarea');
    await box.fill(content);
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(box).toHaveValue('');
    await expect(box).toHaveAttribute('placeholder', /正在回复中/);
    await expect(page.locator('.lite-turn--optimistic')).toContainText(content);
    const liveRow = page.locator('.lite-session-item', { hasText: content });
    await expect(liveRow).toBeVisible();
    const liveId = await liveRow.getAttribute('data-session-id');
    if (liveId) createdSessionIds.push(liveId);

    await page.locator(`[data-session-id="${otherId}"]`).getByRole('button').first().click();
    await expect(page.locator('.lite-header__title')).toHaveText(otherTitle);
    await expect(page.locator('.lite-main')).not.toContainText(content);
    await expect(page.locator('.lite-turn--optimistic')).toHaveCount(0);
  } finally {
    release();
  }
});

test('inline pending approval card renders tool details and submits approve decision [AC:lite-minimal-console#AC-5]', async ({ page, request }) => {
  const title = `lite approval ${Date.now()}`;
  const created = await request.post('/api/sessions', { data: { title, agentId: 'general', mode: 'chat' } });
  expect(created.ok()).toBeTruthy();
  const sessionId = (await created.json()).session.id as string;
  createdSessionIds.push(sessionId);

  let approved = false;
  await page.route('**/api/approvals', async (route) => {
    const approvals = approved
      ? []
      : [
          {
            id: 'apr_lite_e2e_1',
            toolName: 'bash',
            sessionId,
            status: 'pending',
            reason: 'Run workspace diagnostic check',
            args: { command: 'echo lite-ok' },
            createdAt: new Date().toISOString(),
          },
        ];
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ approvals }) });
  });
  await page.route('**/api/approvals/apr_lite_e2e_1/approve', async (route) => {
    approved = true;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });

  await page.goto('/lite');
  await page.locator(`[data-session-id="${sessionId}"]`).getByRole('button').first().click();
  const card = page.locator('.lite-approval[data-approval-id="apr_lite_e2e_1"]');
  await expect(card).toBeVisible();
  await expect(card).toContainText('bash');
  await expect(card).toContainText('Run workspace diagnostic check');
  await card.getByRole('button', { name: '批准执行' }).click();
  await expect(card).toHaveCount(0);
});

test('lite preserves unsent drafts per bot and session across switches and sending [AC:composer-draft-per-session#AC-1] [AC:composer-draft-per-session#AC-2] [AC:composer-draft-per-session#AC-3] [AC:composer-draft-per-session#AC-6]', async ({ page, request }) => {
  const botARes = await request.post('/api/bots', { data: { name: `LiteDraftA-${Date.now()}` } });
  expect(botARes.ok()).toBeTruthy();
  const botA = (await botARes.json()).bot as { id: string; name: string };
  createdBotIds.push(botA.id);

  const botBRes = await request.post('/api/bots', { data: { name: `LiteDraftB-${Date.now()}` } });
  expect(botBRes.ok()).toBeTruthy();
  const botB = (await botBRes.json()).bot as { id: string; name: string };
  createdBotIds.push(botB.id);

  await page.goto('/');
  const botABtn = page.locator(`[data-bot-id="${botA.id}"] button`);
  const botBBtn = page.locator(`[data-bot-id="${botB.id}"] button`);
  await expect(botABtn).toBeVisible();
  await expect(botBBtn).toBeVisible();

  await botABtn.click();
  const box = page.locator('textarea.lite-composer__textarea');
  await expect(box).toBeVisible();
  await box.fill('草稿-A-测试');
  await page.getByTestId('lite-media-file').setInputFiles({ name: 'draft-a.png', mimeType: 'image/png', buffer: PNG_1X1 });
  await expect(page.getByTestId('pending-media-strip').locator('.chat-image-thumb').getByAltText('draft-a.png', { exact: true })).toBeVisible();

  await botBBtn.click();
  await expect(box).toBeVisible();
  await expect(box).toHaveValue('');
  await expect(page.getByTestId('pending-media-strip')).toHaveCount(0);

  const sentToB = `你好-B-${Date.now()}`;
  await box.fill(sentToB);
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(box).toHaveValue('');
  await expect(page.locator('.lite-turn--assistant').last()).not.toBeEmpty({ timeout: 60_000 });

  await botABtn.click();
  await expect(box).toBeVisible();
  await expect(box).toHaveValue('草稿-A-测试');
  await expect(page.getByTestId('pending-media-strip').locator('.chat-image-thumb').getByAltText('draft-a.png', { exact: true })).toBeVisible();

  await botBBtn.click();
  await expect(box).toBeVisible();
  await expect(box).toHaveValue('');
});

function litePickerValues(payload: { catalog?: { providers?: CatalogProvider[] } }): string[] {
  const values: string[] = [];
  const seen = new Set<string>();
  for (const provider of payload.catalog?.providers ?? []) {
    if (provider.source === 'env' || provider.id === '__env__') continue;
    const builtin = provider.kind === 'heuristic' || provider.source === 'builtin';
    if (!builtin) {
      if (!String(provider.baseUrl ?? '').trim()) continue;
      if (provider.source === 'ui' && !provider.hasApiKey) continue;
    }
    for (const model of provider.models ?? []) {
      if (!model.enabled) continue;
      const value = `${provider.id}::${model.id}`;
      if (seen.has(value)) continue;
      seen.add(value);
      values.push(value);
    }
  }
  return values;
}

async function preferenceValue(request: APIRequestContext, key: string): Promise<string | null> {
  const body = (await (await request.get('/api/user/preferences')).json()) as { values?: Record<string, string | null> };
  return body.values?.[key] ?? null;
}
