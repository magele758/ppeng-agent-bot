import { expect, test as base, type APIRequestContext, type Page } from '@playwright/test';
import { allocateBot, openFirstBot, presentAsNewBotUser, type LabBot } from './helpers/bot-first-task';

const dismissedKey = 'lab.botFirstTaskDismissed';
const sentKey = 'lab.botFirstTaskSent';
const preferencePath = '/api/user/preferences';
type Preferences = Record<string, string | null>;

async function firstTaskPreferences(request: APIRequestContext): Promise<Preferences> {
  const response = await request.get(preferencePath);
  expect(response.ok(), await response.text()).toBeTruthy();
  return (await response.json()).values;
}

async function savePreferences(request: APIRequestContext, values: Preferences) {
  const response = await request.patch(preferencePath, { data: { values } });
  expect(response.ok(), await response.text()).toBeTruthy();
}

const test = base.extend<{ createBot: () => Promise<LabBot> }>({
  createBot: [async ({ request }, use) => {
    const preferences = await firstTaskPreferences(request);
    const keys = [dismissedKey, sentKey, ...Object.keys(preferences).filter(key => key.startsWith(`${dismissedKey}.`))];
    const original = Object.fromEntries(keys.map(key => [key, preferences[key] ?? null]));
    const releases: Array<() => Promise<void>> = [];

    await savePreferences(request, Object.fromEntries(keys.map(key => [key, null])));
    try {
      await use(async () => {
        const held = await allocateBot(request);
        releases.push(held.release);
        return held.bot;
      });
    } finally {
      const results = await Promise.allSettled([
        savePreferences(request, original),
        ...releases.map(release => release()),
      ]);
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
      }
    }
  }, { auto: true }],
});

// These tests share the daemon account while each gets a fresh browser context.
test.describe.configure({ mode: 'default' });

const guideOf = (page: Page) => page.getByTestId('bot-first-task');
const composerOf = (page: Page) => page.getByTestId('composer-drop-target');
const inputOf = (page: Page) => page.locator('#playInput');
const closeGuide = (page: Page) => guideOf(page).getByRole('button', { name: '关闭首次任务引导', exact: true });

async function selectBot(page: Page, bot: LabBot) {
  await page.locator(`#sessionListMini [data-bot-id="${bot.id}"] .list-item--session`).click();
  await expect(page.locator('#playTitle')).toHaveText(bot.name);
}

async function expectGuideHidden(page: Page, bot: LabBot) {
  await expect(page.locator('#playTitle')).toHaveText(bot.name);
  await expect(composerOf(page)).toHaveAttribute('data-first-task', 'hidden');
  await expect(guideOf(page)).toHaveCount(0);
}

async function reenterBotSurface(page: Page) {
  await page.locator('#nav-settings').click();
  await page.locator('#nav-bot').click();
}

function recordMessagePosts(page: Page): string[] {
  const posts: string[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && /\/api\/sessions\/[^/]+\/(?:messages|stream)(?:[/?]|$)/.test(request.url())) {
      posts.push(request.url());
    }
  });
  return posts;
}

test('a new user can choose or type a first task, keep the draft, and send it [AC:bot-first-task-new-user#AC-1] [AC:bot-first-task-new-user#AC-2] [AC:bot-first-task-new-user#AC-3] [AC:bot-first-task-dismissal#AC-4] [AC:low-interference-onboarding-goals#AC-2] [AC:bot-product-p1#AC-1] [AC:bot-product-p1#AC-2] [AC:single-host-bot-completion#AC-7]', async ({ page, request, createBot }) => {
  const first = await createBot();
  const other = await createBot();
  await presentAsNewBotUser(page);
  await openFirstBot(page, first.id);
  await selectBot(page, first);

  const guide = guideOf(page);
  const input = inputOf(page);
  const posts = recordMessagePosts(page);
  const connection = guide.getByRole('link', { name: '检查软件连接', exact: true });
  const draft = '把本周安排整理成三件事';

  await expect(guide).toContainText('让 Bot 完成第一件事');
  await expect(guide).toContainText('可以直接说明目标');
  await expect(connection).toHaveAttribute('href', /focus=connections/);
  await guide.getByRole('button', { name: '整理我提供的材料', exact: true }).click();
  await expect(input).toHaveValue(/材料/);
  expect(posts).toHaveLength(0);
  await input.fill(draft);
  await expect(input).toHaveValue(draft);
  await expect(guide).toBeVisible();
  expect(posts).toHaveLength(0);

  await page.reload();
  await expect(page.locator('#playTitle')).toHaveText(first.name);
  await expect(guide).toBeVisible();
  await expect(input).toHaveValue(draft);
  await reenterBotSurface(page);
  await expect(page.locator('#playTitle')).toHaveText(first.name);
  await expect(guide).toBeVisible();
  await expect(input).toHaveValue(draft);
  await selectBot(page, other);
  await expectGuideHidden(page, other);
  await selectBot(page, first);
  await expect(guide).toBeVisible();
  await expect(input).toHaveValue(draft);

  await page.setViewportSize({ width: 390, height: 844 });
  await input.fill('手机端未发送草稿');
  const toggle = page.getByTestId('mobile-sessions-toggle');
  await toggle.click();
  await expect(input).toBeHidden();
  await toggle.click();
  await expect(input).toHaveValue('手机端未发送草稿');
  await page.setViewportSize({ width: 390, height: 520 });
  await expect(input).toBeInViewport({ ratio: 1 });
  await connection.scrollIntoViewIfNeeded();
  await expect(connection).toBeInViewport({ ratio: 1 });
  await expect(input).toBeInViewport({ ratio: 1 });
  await expect(input).toHaveValue('手机端未发送草稿');
  expect(posts).toHaveLength(0);

  await page.setViewportSize({ width: 1280, height: 804 });
  const message = 'First guide test message';
  await input.fill(message);
  await page.locator('#btnSend').click();
  await expectGuideHidden(page, first);
  await expect(page.locator('#playMessages')).toContainText(message);
  await expect.poll(async () => (await firstTaskPreferences(request))[sentKey]).toBe('1');
  await page.reload();
  await expect(page.locator('#playMessages')).toContainText(message);
  await expectGuideHidden(page, first);
  await selectBot(page, other);
  await expectGuideHidden(page, other);
});

test('keyboard dismissal preserves the composer and stays dismissed across Bots in a narrow viewport [AC:bot-first-task-dismissal#AC-2] [AC:bot-first-task-dismissal#AC-3] [AC:bot-first-task-dismissal#AC-5] [AC:low-interference-onboarding-goals#AC-2]', async ({ page, request, createBot }) => {
  const first = await createBot();
  const other = await createBot();
  await page.setViewportSize({ width: 820, height: 804 });
  await presentAsNewBotUser(page);
  await openFirstBot(page, first.id);
  await selectBot(page, first);

  const posts = recordMessagePosts(page);
  const input = inputOf(page);
  await expect(guideOf(page)).toBeVisible();
  await input.fill('保留这份未发送的草稿');
  await closeGuide(page).focus();
  await page.keyboard.press('Enter');
  await expectGuideHidden(page, first);
  await expect(input).toHaveValue('保留这份未发送的草稿');
  await expect(input).toBeInViewport();
  await expect.poll(async () => (await firstTaskPreferences(request))[dismissedKey]).toBe('1');

  await page.reload();
  await expectGuideHidden(page, first);
  await selectBot(page, other);
  await expectGuideHidden(page, other);
  await selectBot(page, first);
  await expectGuideHidden(page, first);
  await expect(input).toBeInViewport();
  expect(posts).toHaveLength(0);
});

test('mouse dismissal on desktop keeps the guide off later empty Bots [AC:bot-first-task-new-user#AC-4] [AC:low-interference-onboarding-goals#AC-1] [AC:low-interference-onboarding-goals#AC-2]', async ({ page, request, createBot }) => {
  const first = await createBot();
  const other = await createBot();
  await page.setViewportSize({ width: 1280, height: 804 });
  await presentAsNewBotUser(page);
  await openFirstBot(page, first.id);
  await selectBot(page, first);

  const posts = recordMessagePosts(page);
  const input = inputOf(page);
  await expect(guideOf(page)).toBeVisible();
  await input.fill('关闭后这份草稿还在');
  await closeGuide(page).click();
  await expectGuideHidden(page, first);
  await expect(input).toHaveValue('关闭后这份草稿还在');
  await expect(input).toBeInViewport();
  await expect.poll(async () => (await firstTaskPreferences(request))[dismissedKey]).toBe('1');

  await selectBot(page, other);
  await expectGuideHidden(page, other);
  await page.reload();
  await expectGuideHidden(page, other);
  await reenterBotSurface(page);
  await expectGuideHidden(page, other);
  expect(posts).toHaveLength(0);
});

test('prior messaging keeps the guide off assistant-only history and new empty Bots [AC:bot-first-task-dismissal#AC-1] [AC:bot-first-task-new-user#AC-4] [AC:low-interference-onboarding-goals#AC-1] [AC:low-interference-onboarding-goals#AC-2]', async ({ page, request, createBot }) => {
  const previous = await createBot();
  const other = await createBot();
  const sent = await request.post(`/api/sessions/${previous.canonicalSessionId}/messages`, {
    data: { message: 'Previous user conversation', autoRun: false },
  });
  expect(sent.ok(), await sent.text()).toBeTruthy();

  await page.route(new RegExp(`/api/sessions/${previous.canonicalSessionId}(?:\\?|$)`), route => route.fulfill({
    json: {
      session: { id: previous.canonicalSessionId, agentId: previous.agentId, status: 'idle', metadata: {} },
      messages: Array.from({ length: 40 }, (_, i) => ({
        id: `assistant-${i}`,
        seq: 100 + i,
        role: 'assistant',
        parts: [{ type: 'text', text: `既有对话 ${i}` }],
      })),
      hasMore: true,
      nextCursor: 100,
    },
  }));
  await openFirstBot(page, previous.id);
  await selectBot(page, previous);
  await expect(page.locator('#playMessages')).toContainText('既有对话');
  await expectGuideHidden(page, previous);
  await page.reload();
  await expect(page.locator('#playMessages')).toContainText('既有对话');
  await expectGuideHidden(page, previous);

  await selectBot(page, other);
  await expectGuideHidden(page, other);
  await page.reload();
  await expectGuideHidden(page, other);
  await reenterBotSurface(page);
  await expectGuideHidden(page, other);
  await selectBot(page, previous);
  await expect(page.locator('#playMessages')).toContainText('既有对话');
  await expectGuideHidden(page, previous);
});
