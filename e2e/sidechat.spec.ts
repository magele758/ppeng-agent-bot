import { expect, test, type Locator, type Page, type APIRequestContext } from '@playwright/test';

const SHARED_TEXT = '前一段谈到缓存。再看 KV cache：如何复用缓存？';

let sharedApi: APIRequestContext;
let sharedBotId: string;
let olderSessionId: string;
let quote = '';

test.beforeAll(async ({ playwright }, testInfo) => {
  sharedApi = await playwright.request.newContext({ baseURL: testInfo.project.use.baseURL });
  const name = 'Sidechat shared ' + crypto.randomUUID();
  const botRes = await sharedApi.post('/api/bots', { data: { name: name + ' Bot' } });
  expect(botRes.ok()).toBeTruthy();
  const { bot } = await botRes.json();
  sharedBotId = bot.id as string;
  const openRes = await sharedApi.post('/api/bots/' + sharedBotId + '/open');
  expect(openRes.ok()).toBeTruthy();
  olderSessionId = ((await openRes.json()).session.id as string);

  const sent = await sharedApi.post('/api/sessions/' + olderSessionId + '/messages', { data: { message: SHARED_TEXT } });
  expect(sent.ok()).toBeTruthy();
  const olderMessages = (await (await sharedApi.get('/api/sessions/' + olderSessionId)).json()).messages;
  const source = olderMessages.filter((m: { role: string }) => m.role === 'assistant').at(-1);
  const reply = source.parts
    .filter((p: { type: string }) => p.type === 'text')
    .map((p: { text: string }) => p.text)
    .join('');
  quote = reply.includes('KV cache') ? 'KV cache' : reply.trim().slice(0, 3);
  expect(quote.length).toBeGreaterThan(0);

  const seed = await sharedApi.post('/api/sidechats', {
    data: {
      sessionId: olderSessionId,
      messageId: source.id,
      anchor: {
        kind: 'range',
        quote,
        start: reply.indexOf(quote),
        end: reply.indexOf(quote) + quote.length,
        prefix: '',
        suffix: ''
      },
      requestId: crypto.randomUUID(),
      question: '上一次学习时的问题'
    }
  });
  expect(seed.ok()).toBeTruthy();

  // Put the annotated reply outside the initial forty-message window.
  const additions = await Promise.all(
    Array.from({ length: 42 }, (_, i) =>
      sharedApi.post('/api/sessions/' + olderSessionId + '/messages', {
        data: { message: '后来的笔记 ' + i, autoRun: false }
      })
    )
  );
  for (const add of additions) expect(add.ok()).toBeTruthy();
});

test.afterAll(async () => {
  if (sharedApi && olderSessionId) await sharedApi.delete('/api/sessions/' + olderSessionId);
  if (sharedApi && sharedBotId) await sharedApi.delete('/api/bots/' + sharedBotId);
  await sharedApi?.dispose();
});

async function readingPosition(feed: Locator) {
  return feed.evaluate((element) => {
    const viewport = element.getBoundingClientRect();
    const row = [...element.querySelectorAll<HTMLElement>('[data-feed-key]')].find((item) => {
      const box = item.getBoundingClientRect();
      return box.bottom > viewport.top + 1 && box.top < viewport.bottom;
    });
    return {
      key: row?.dataset.feedKey,
      offset: row ? row.getBoundingClientRect().top - viewport.top : null,
      top: element.scrollTop
    };
  });
}

async function expectReadingPosition(feed: Locator, saved: Awaited<ReturnType<typeof readingPosition>>) {
  await expect.poll(async () => (await readingPosition(feed)).key).toBe(saved.key);
  await expect.poll(async () => Math.abs((await readingPosition(feed)).top - saved.top)).toBeLessThan(5);
  await expect.poll(async () => {
    const current = await readingPosition(feed);
    if (current.key !== saved.key || current.offset == null || saved.offset == null) return Infinity;
    return Math.abs(current.offset - saved.offset);
  }).toBeLessThan(5);
}

async function revisit(page: Page, request: APIRequestContext, mobile: boolean) {
  const title = 'Sidechat ' + crypto.randomUUID();
  const created = await request.post('/api/sessions', { data: { title, agentId: 'general', mode: 'chat' } });
  expect(created.ok()).toBeTruthy();
  const { session } = await created.json();
  try {
    const response = await request.post('/api/sessions/' + session.id + '/messages', { data: { message: SHARED_TEXT } });
    expect(response.ok()).toBeTruthy();
    if (mobile) await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/#/chat');
    if (mobile) await page.getByTestId('mobile-sessions-toggle').click();
    await page.locator('#sessionListMini .list-item--session').filter({ hasText: title }).first().click();
    const prose = page.locator('[data-sidechat-message] .chat-bubble__body').last();
    await expect(prose).toContainText(quote);
    await page.locator('#playInput').fill('我的主对话草稿');
    await prose.evaluate((el, needle) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        const at = node.textContent!.indexOf(needle);
        if (at < 0) continue;
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + needle.length);
        const s = getSelection()!;
        s.removeAllRanges();
        s.addRange(range);
        break;
      }
    }, quote);
    await page.getByTestId('sidechat-selection').click();
    const rail = page.getByTestId('sidechat-dock');
    const question = rail.locator('textarea');
    await question.fill('本次阅读的问题');
    await question.press('Enter');
    await expect(rail).toContainText('本次阅读的问题');
    await expect(rail.locator('.sc-messages article[data-role="assistant"]')).toBeVisible();
    await expect(page.locator('[data-sidechat-ids]').first()).toBeVisible();
    await question.fill('未发送的侧聊草稿');
    const feed = page.locator('#playMessages');
    const position = await readingPosition(feed);
    expect(position.key).toBeTruthy();
    await rail.getByRole('button', { name: /相同摘录/ }).click();
    await rail.getByRole('button', { name: /上一次学习时的问题/ }).first().click();
    await expect(page).toHaveURL(/#\/chat/);
    await rail.getByRole('button', { name: /打开来源/ }).click();
    await expect(page).toHaveURL(/#\/bot/);
    await expect(page.locator('#playMessages [data-sidechat-ids]').first()).toBeInViewport();
    await page.getByTestId('sidechat-return').click();
    await expect(page).toHaveURL(/#\/chat/);
    await expect(page.locator('#playInput')).toHaveValue('我的主对话草稿');
    await expectReadingPosition(feed, position);
    if (mobile) {
      await page.getByTestId('sidechat-entry').click();
      await rail.getByRole('button', { name: /本次阅读的问题/ }).first().click();
    }
    await expect(rail).toContainText('本次阅读的问题');
    await expect(question).toHaveValue('未发送的侧聊草稿');
    await expectReadingPosition(feed, position);
  } finally {
    await request.delete('/api/sessions/' + session.id);
  }
}

test('同摘录从普通对话预览 Bot 批注并回到原阅读位置 [AC:sidechat#AC-1] [AC:sidechat#AC-4] [AC:sidechat#AC-5]', async ({
  page,
  request
}) => {
  await revisit(page, request, false);
});

test('手机打开旧来源后回到原会话，保留两处输入草稿 [AC:sidechat#AC-1] [AC:sidechat#AC-5]', async ({
  page,
  request
}) => {
  await revisit(page, request, true);
});
