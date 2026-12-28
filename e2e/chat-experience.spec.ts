import { test, expect, type Page } from '@playwright/test';

const LONG_BASH_PROMPT = '跑一段长 bash dump';
const STORED_MARKER = 'MODEL_VIEW_BASH_MARKER-';

async function sendAndWait(page: Page, text: string) {
  await page.getByLabel('消息内容').fill(text);
  await page.getByRole('button', { name: '发送' }).click();
  await expect(page.locator('#playMessages .chat-turn--streaming')).toHaveCount(0, { timeout: 60_000 });
}

test.describe('Chat experience', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/#/chat');
  });

  test('hover-open create menu leaves its trigger clickable [AC:ci-action-reliability#AC-8]', async ({ page }) => {
    const trigger = page.getByRole('button', { name: '新增', exact: true });
    await trigger.hover();
    await expect(page.locator('#playCreateMenu')).toBeVisible();
    expect(await trigger.evaluate(el => {
      const box = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    })).toBe(true);
    await trigger.click({ timeout: 3000 });
    await page.getByRole('menuitem', { name: /新建会话/ }).click();
    await expect(page.locator('#playCreateMenu')).toHaveCount(0);
    await expect(page.getByLabel('消息内容')).toBeVisible();
  });

  test('composer essentials, advanced session options and the link to global settings [AC:chat-experience#AC-1] [AC:chat-experience#AC-2] [AC:chat-experience#AC-3]', async ({ page }) => {
    const composer = page.locator('.chat-composer-outer');
    await expect(composer.getByLabel('消息内容')).toBeVisible();
    await expect(composer.getByRole('button', { name: '发送' })).toBeVisible();
    await expect(composer.getByRole('button', { name: '附件' })).toBeVisible();
    await expect(composer.getByRole('button', { name: '选择可用模型' })).toBeVisible();
    await expect(composer.getByLabel('工作区')).toBeVisible();
    await expect(composer.locator('.composer-config-summary')).toBeVisible();

    const execution = page.getByRole('group', { name: '执行模式', exact: true });
    await expect(execution).toHaveCount(0);
    await expect(page.getByLabel('自主度')).toHaveCount(0);
    await expect(page.getByLabel('目标条件')).toHaveCount(0);
    const panel = page.locator('#composerConfigPanel');
    await expect(panel).toHaveCount(0);

    await composer.locator('.composer-config-summary').click();
    await expect(panel).toBeVisible();
    await expect(execution).toBeVisible();
    await expect(panel.getByLabel('Agent', { exact: true })).toBeVisible();
    await expect(panel.getByLabel('自主度')).toBeVisible();

    const advanced = panel.locator('details.session-settings__advanced');
    await expect(advanced).toHaveCount(1);
    await expect(advanced).not.toHaveAttribute('open', '');
    const goal = panel.getByLabel('目标条件');
    const orchestration = advanced.getByLabel('任务编排引擎');
    // The chat redesign promotes the goal to the common session fields, not orchestration.
    await expect(goal).toBeVisible();
    await expect(goal).toBeEditable();
    await expect(panel.getByText(/只影响当前会话/)).toBeVisible();
    await expect(orchestration).toHaveCount(1);
    await expect(orchestration).toBeHidden();
    await advanced.locator(':scope > summary').click();
    await expect(goal).toBeVisible();
    await expect(orchestration).toBeVisible();

    await expect(panel.getByLabel('工具结果压缩策略')).toHaveCount(0);
    await expect(panel.locator('#card-agent-loop, #card-compact')).toHaveCount(0);
    await expect(panel.getByText('Agent 循环', { exact: false })).toHaveCount(0);

    await panel.getByRole('link', { name: /全局设置/ }).click();
    await expect(page.locator('#section-settings')).toBeVisible();
    await expect(page).toHaveURL(/#\/settings/);
  });

  test('tool calls, results and thinking are collapsed by default and expand on click [AC:chat-experience#AC-4]', async ({
    page
  }) => {
    await page.getByRole("button", { name: "新增" }).click();
    await page.getByRole("menuitem", { name: /新建会话/ }).click();
    await page.locator(".composer-config-summary").click();
    await page.locator("#composerConfigPanel").getByLabel("Agent", { exact: true }).selectOption("");
    await page.locator(".composer-config-summary").click();
    await sendAndWait(page, LONG_BASH_PROMPT);

    // The brief transcript omits process rows entirely. Inspect their default folds in full view.
    const more = page.locator('.more-menu').getByRole('button', { name: '更多', exact: true });
    await more.click();
    const brief = page.getByLabel('只看关键信息', { exact: true });
    const wasBrief = await brief.isChecked();
    await brief.uncheck();
    await more.click();
    const folds = page.locator('#playMessages .chat-tool-fold');
    await expect(folds.first()).toBeVisible({ timeout: 30_000 });
    const count = await folds.count();
    for (let i = 0; i < count; i += 1) {
      await expect(folds.nth(i)).not.toHaveAttribute('open', '');
    }

    const resultFold = page.locator('#playMessages .chat-tool-fold--result').first();
    await expect(resultFold.locator(':scope > summary .chat-tool-fold__name')).not.toBeEmpty();
    await resultFold.locator(':scope > summary').click();
    await expect(resultFold.locator('.chat-tool-io__block--out')).toContainText(STORED_MARKER);

    await expect(page.locator('#playMessages .chat-turn--assistant .chat-bubble__md').last()).toBeVisible();
    await more.click();
    await brief.setChecked(wasBrief);
  });

  test('the session list groups by date, only busy or failed sessions carry a status label, and it filters [AC:chat-experience#AC-5]', async ({
    page
  }) => {
    const title = `e2e list ${Date.now()}`;
    await sendAndWait(page, title);

    const list = page.locator('#sessionListMini');
    await expect(list.locator('.session-date-group__label').first()).toBeVisible();
    const item = list.locator('.list-item--session', { hasText: title });
    await expect(item).toBeVisible();
    await expect(item.locator('.session-item__title')).toContainText(title);
    await expect(item.locator('.session-item__status')).toHaveCount(0);

    await page.getByRole('button', { name: '新增' }).click();
    await page.getByRole('menuitem', { name: /新建会话/ }).click();
    await page.getByTestId('session-toolbar').getByRole('button', { name: '筛选会话', exact: true }).click();
    await page.getByLabel('筛选会话列表').fill('zzz-no-such-session-zzz');
    await expect(item).toHaveCount(0);
    await page.getByLabel('筛选会话列表').fill(title);
    await expect(item).toBeVisible();
  });

  test('the Bot view points to Bots & Agents for managing bots [AC:chat-experience#AC-6]', async ({ page }) => {
    await page.locator('#nav-bot').click();
    await page.locator('#sessionListMini .list-item--bot-chat').first().click();
    await expect(page.getByTestId('bot-detail-toggle')).toHaveCount(1);
    await page.locator('.more-menu').getByRole('button', { name: '更多', exact: true }).click();
    await page.locator('.bot-header-secondary > summary').click();
    await page.getByRole('link', { name: /的权限设置/ }).click();
    await expect(page.locator('#section-agents')).toBeVisible();
    await expect(page).toHaveURL(/#\/agents\/bots/);
  });
});
