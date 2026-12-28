import { test as base, expect, type Locator } from '@playwright/test';
import { allocateBot } from './helpers/bot-first-task';

const originalMessage = 'Please retry this original message';

const test = base.extend<{ conversation: { row: Locator; sessionId: string } }>({
  conversation: async ({ page, request }, use) => {
    const { bot, release } = await allocateBot(request);
    try {
      const opened = await request.post(`/api/bots/${bot.id}/open`);
      expect(opened.ok()).toBeTruthy();
      const { session } = await opened.json();
      const seeded = await request.post(`/api/sessions/${session.id}/messages`, {
        data: { message: originalMessage, autoRun: false }
      });
      expect(seeded.ok()).toBeTruthy();
      await page.goto('/#/agents/bots');
      await page.getByRole('searchbox', { name: '搜索 Bot' }).fill(bot.name);
      await page.getByTestId(`bot-card-${bot.id}`).click();
      await page.getByTestId('bot-detail').getByRole('button', { name: '打开对话', exact: true }).click();
      const row = page.locator('#playMessages .chat-turn--user').filter({ hasText: originalMessage }).first();
      await expect(row).toBeVisible();
      await use({ row, sessionId: session.id });
    } finally {
      await release();
    }
  }
});

test('own message hover keyboard copy and copy failure [AC:user-message-actions#AC-1] [AC:user-message-actions#AC-2]', async ({ page, conversation }) => {
  const { row } = conversation;
  await page.evaluate(() => {
    let copiedText = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => { copiedText = text; },
        readText: async () => copiedText
      }
    });
  });
  await page.mouse.move(0, 0);
  await expect(row.locator('details.user-message-actions')).toHaveCSS('opacity', '0');
  await row.hover();
  await expect(row.locator('details.user-message-actions')).toHaveCSS('opacity', '1');
  await row.locator('summary').focus();
  await page.keyboard.press('Enter');
  await row.getByRole('button', { name: '复制', exact: true }).click();
  await expect(row.getByRole('status')).toHaveText('已复制');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(originalMessage);
  await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw Error('denied'); }; });
  await row.getByRole('button', { name: '复制', exact: true }).click();
  await expect(row.getByRole('status')).toHaveText('复制失败，请重试');
  await row.locator('summary').focus();
  await page.keyboard.press('Escape');
  await expect(row.locator('details')).not.toHaveAttribute('open', '');
  await expect(page.locator('.chat-turn--assistant .user-message-actions')).toHaveCount(0);
  await row.locator('summary').click();
  await expect(row.getByRole('button', { name: '重试', exact: true })).toBeVisible();
});

test('retry sends the selected message once and preserves draft across failure [AC:user-message-actions#AC-3] [AC:user-message-actions#AC-4]', async ({ page, conversation }) => {
  const { row, sessionId } = conversation;
  const draft = page.getByLabel('消息内容');
  const retry = row.getByRole('button', { name: '重试', exact: true });
  const stream = `**/api/sessions/${sessionId}/stream`;
  const attempts: string[] = [];
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  await page.route(stream, async route => {
    const body = route.request().postDataJSON();
    if (body.follow) return route.continue();
    attempts.push(body.message);
    await held;
    await route.fulfill({ status: 503, json: { error: 'offline' } });
  });
  try {
    await draft.fill('keep my unfinished draft');
    await row.hover();
    await row.locator('summary').click();
    await retry.click();
    await expect.poll(() => attempts).toEqual([originalMessage]);
    await expect(retry).toBeDisabled();
  } finally {
    release();
  }
  await expect(row.getByRole('status')).toHaveText('重试失败，请稍后再试');
  await expect(draft).toHaveValue('keep my unfinished draft');
  expect(attempts).toEqual([originalMessage]);
  await page.unroute(stream);

  const messages = page.locator('#playMessages');
  await expect(messages.locator('.chat-turn--assistant')).toHaveCount(0);
  const [response] = await Promise.all([
    page.waitForResponse(res => res.url().endsWith(`/api/sessions/${sessionId}/stream`) &&
      res.request().method() === 'POST' && !res.request().postDataJSON().follow),
    retry.click()
  ]);
  expect(response.request().postDataJSON().message).toBe(originalMessage);
  expect(response.ok()).toBeTruthy();
  expect(await response.text()).toContain('event: result');
  await expect(messages.locator('.chat-turn--streaming')).toHaveCount(0, { timeout: 60_000 });
  const reply = messages.locator('.chat-turn--assistant[data-sidechat-message] .chat-bubble__body').last();
  await expect(reply).toBeVisible();
  await expect(reply).toHaveText(/\S/);
  await expect(messages.locator('.chat-turn--assistant .user-message-actions')).toHaveCount(0);
  await expect(draft).toHaveValue('keep my unfinished draft');
});

test.describe('touch message actions', () => {
  test.use({ hasTouch: true });
  test('touch can open actions without hover [AC:user-message-actions#AC-1]', async ({ page, conversation }) => {
    const { row } = conversation;
    expect(await page.evaluate(() => matchMedia('(hover: none)').matches)).toBe(true);
    await expect(row.locator('details.user-message-actions')).toHaveCSS('opacity', '1');
    await row.locator('summary').tap();
    await expect(row.getByRole('button', { name: '复制', exact: true })).toBeVisible();
    await expect(row.getByRole('button', { name: '重试', exact: true })).toBeVisible();
  });
});
