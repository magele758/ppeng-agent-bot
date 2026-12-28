import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import type { SidechatMessage, SidechatThread } from '@ppeng/api-types';

test.describe.configure({ mode: 'serial' });

const BASE_MESSAGE = '请分别说明甲摘录和乙摘录。先读缓存的定义，再问缓存的容量。';

let baseApi: APIRequestContext;
let baseSessionId: string;
let baseTitle: string;
let baseAssistantId: string;

async function clearBaseSidechats() {
  if (!baseApi || !baseSessionId) return;
  const res = await baseApi.get('/api/sidechats?sessionId=' + encodeURIComponent(baseSessionId));
  if (!res.ok()) return;
  const data = (await res.json()) as { items?: Array<{ thread: { id: string } }> };
  for (const item of data.items ?? []) {
    await baseApi.delete('/api/sidechats/' + item.thread.id);
  }
}

test.beforeAll(async ({ playwright }, testInfo) => {
  baseApi = await playwright.request.newContext({ baseURL: testInfo.project.use.baseURL });
  baseTitle = 'Sidechat core ' + crypto.randomUUID();
  const created = await baseApi.post('/api/sessions', {
    data: { title: baseTitle, agentId: 'general', mode: 'chat' }
  });
  expect(created.ok()).toBeTruthy();
  const { session } = await created.json();
  baseSessionId = session.id as string;
  const answer = await baseApi.post('/api/sessions/' + baseSessionId + '/messages', {
    data: { message: BASE_MESSAGE }
  });
  expect(answer.ok()).toBeTruthy();
  const record = await (await baseApi.get('/api/sessions/' + baseSessionId)).json();
  const source = record.messages.findLast((m: { role: string }) => m.role === 'assistant');
  expect(source?.id).toBeTruthy();
  baseAssistantId = source.id as string;
});

test.afterEach(async () => {
  await clearBaseSidechats();
});

test.afterAll(async () => {
  await clearBaseSidechats();
  if (baseSessionId) await baseApi.delete('/api/sessions/' + baseSessionId);
  await baseApi?.dispose();
});

async function openBaseSession(page: Page) {
  await page.goto('/#/chat');
  const sessionButton = page.locator('#sessionListMini .list-item--session').filter({ hasText: baseTitle });
  await sessionButton.click();
  const row = page.locator('[data-sidechat-message="' + baseAssistantId + '"]');
  const prose = row.locator('.chat-bubble__body.chat-bubble__md').first();
  await expect(prose).toContainText('再问缓存的容量');
  return { sessionButton, row, prose };
}

async function openWholeReply(page: Page) {
  await openBaseSession(page);
  const wholeReply = page.getByTestId('sidechat-whole').last();
  await wholeReply.focus();
  await wholeReply.press('Enter');
  return wholeReply;
}

async function annotate(page: Page, prose: Locator, quote: string, question: string) {
  await prose.evaluate((el, needle) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent ?? '';
      const at = text.indexOf(needle);
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + needle.length);
      const selection = getSelection();
      if (!selection) throw new Error('no selection');
      selection.removeAllRanges();
      selection.addRange(range);
      return;
    }
    throw new Error('missing ' + needle);
  }, quote);
  await page.getByTestId('sidechat-selection').click();
  await page.getByTestId('sidechat-input').fill(question);
  await page.getByTestId('sidechat-send').click();
  await expect(page.getByTestId('sidechat-panel')).toContainText(question);
}

async function confirmDelete(page: Page, accept: boolean) {
  page.once('dialog', async (dialog) => {
    expect(dialog.message()).toContain('删除这条侧聊批注');
    if (accept) await dialog.accept();
    else await dialog.dismiss();
  });
  await page.getByTestId('sidechat-delete').click();
}

async function savedTitles(request: APIRequestContext, sessionId: string) {
  const listed = await (await request.get('/api/sidechats?sessionId=' + encodeURIComponent(sessionId))).json();
  return listed.items.map((item: { thread: { title: string } }) => item.thread.title);
}

async function selectSecondOccurrence(prose: Locator, quote: string) {
  return prose.evaluate((root, value) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let prefix = '';
    let count = 0;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent ?? '';
      for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + value.length)) {
        if (++count !== 2) continue;
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + value.length);
        const selected = window.getSelection()!;
        selected.removeAllRanges();
        selected.addRange(range);
        return prefix.length + at;
      }
      prefix += text;
    }
    throw new Error('The fixture must contain the quote twice in the visible assistant reply.');
  }, quote);
}

test('整条回复的草稿关闭后可续写，已保存的首问丢失回执后重试只产生一条讨论 [AC:sidechat#AC-1] [AC:sidechat#AC-6]', async ({
  page,
  request
}) => {
  const wholeReply = await openWholeReply(page);
  const input = page.getByTestId('sidechat-input');
  await input.fill('展开这里的解释');
  await input.press('Escape');
  await expect(page.getByTestId('sidechat-panel')).toBeHidden();
  await expect(wholeReply).toBeFocused();
  await wholeReply.press('Enter');
  await expect(input).toHaveValue('展开这里的解释');
  const path = '/api/sidechats?sessionId=' + encodeURIComponent(baseSessionId);
  expect((await (await request.get(path)).json()).items).toHaveLength(0);

  const requestIds: string[] = [];
  await page.route('**/api/sidechats', async (route) => {
    requestIds.push(route.request().postDataJSON().requestId);
    if (requestIds.length > 1) return route.continue();
    const ack = await route.fetch();
    expect(ack.ok()).toBeTruthy();
    await route.abort();
  });
  const send = page.getByTestId('sidechat-send');
  await send.click();
  await expect(page.getByTestId('sidechat-panel').getByRole('alert')).toBeVisible();
  await expect(input).toHaveValue('展开这里的解释');
  await send.click();
  await expect(page.getByTestId('sidechat-thread')).toHaveCount(1);
  expect(requestIds).toHaveLength(2);
  expect(requestIds[1]).toBe(requestIds[0]);
  const { items } = await (await request.get(path)).json();
  expect(items).toHaveLength(1);
  const { messages } = await (await request.get('/api/sidechats/' + items[0].thread.id)).json();
  expect(messages.filter((message: SidechatMessage) => message.role === 'user')).toHaveLength(1);
});

test('手机侧栏停止正在展示的回复并重试，草稿和主回答保持独立 [AC:sidechat#AC-6]', async ({ page }) => {
  await openWholeReply(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const path = '/api/sidechats/sc-controlled';
  const ids: string[] = [];
  let turn: { thread: SidechatThread; messages: SidechatMessage[] };
  await page.route('**/api/sidechats', async (route) => {
    const body = route.request().postDataJSON();
    const at = new Date().toISOString();
    const base = { requestId: body.requestId, createdAt: at };
    turn = {
      thread: {
        id: 'sc-controlled',
        sessionId: body.sessionId,
        messageId: body.messageId,
        agentId: 'general',
        ordinal: 1,
        title: body.question,
        anchor: body.anchor,
        status: 'generating',
        grasp: 'thinking',
        note: '',
        createdAt: at,
        updatedAt: at
      },
      messages: [
        { ...base, role: 'user', id: 'u', status: 'complete', text: body.question },
        {
          ...base,
          role: 'assistant',
          id: 'a',
          status: 'generating',
          generationId: 'active-attempt',
          text: '部分回复'
        }
      ]
    };
    await route.fulfill({ json: turn });
  });
  await page.route('**' + path, (route) => route.fulfill({ json: turn }));
  await page.route('**' + path + '/stop', async (route) => {
    const { requestId, generationId } = route.request().postDataJSON();
    expect(generationId).toBe('active-attempt');
    expect(requestId).toBe(turn.messages[0]!.requestId);
    turn.thread.status = turn.messages[1]!.status = 'stopped';
    await route.fulfill({ json: turn });
  });
  await page.route('**' + path + '/retry', async (route) => {
    const { requestId, attemptId } = route.request().postDataJSON();
    expect(requestId).toBe(turn.messages[0]!.requestId);
    ids.push(attemptId);
    if (ids.length === 1) return route.abort();
    turn.thread.status = turn.messages[1]!.status = 'complete';
    turn.messages[1]!.text = '已完成补答';
    await route.fulfill({ json: turn });
  });

  const rail = page.getByTestId('sidechat-panel');
  const input = page.getByTestId('sidechat-input');
  await input.fill('独立追问');
  await page.getByTestId('sidechat-send').click();
  await rail.getByRole('button', { name: '停止', exact: true }).click();
  await expect(rail).toContainText('部分回复');
  await input.fill('下一条草稿');
  const retry = rail.getByRole('button', { name: '重试', exact: true });
  await retry.click();
  await expect(rail.getByRole('alert')).toBeVisible();
  await retry.click();
  await expect(rail).toContainText('已完成补答');
  expect(ids).toHaveLength(2);
  expect(ids[0]).toBeTruthy();
  expect(ids[0]).toBe(ids[1]);
  await expect(input).toHaveValue('下一条草稿');
  await expect(page.locator('#playMessages')).not.toContainText('独立追问');
});

test('在另一端删除来源后，返回查找结果会清除旧预览和筛选项 [AC:sidechat#AC-3]', async ({ page, request }) => {
  await openWholeReply(page);
  const title = 'Sidechat removed ' + crypto.randomUUID();
  const created = await request.post('/api/sessions', { data: { title, agentId: 'general', mode: 'chat' } });
  expect(created.ok()).toBeTruthy();
  const { session } = await created.json();
  let deleted = false;
  try {
    await request.post('/api/sessions/' + session.id + '/messages', { data: { message: '一句话解释缓存。' } });
    const record = await (await request.get('/api/sessions/' + session.id)).json();
    const source = record.messages.findLast((m: { role: string }) => m.role === 'assistant');
    const seed = await request.post('/api/sidechats', {
      data: {
        sessionId: session.id,
        messageId: source.id,
        anchor: { kind: 'message', quote: '缓存' },
        question: title,
        requestId: crypto.randomUUID()
      }
    });
    expect(seed.ok()).toBeTruthy();
    await page.getByTestId('sidechat-all').click();
    await page.getByRole('searchbox', { name: '搜索摘录、问题或回答' }).fill(title);
    const rail = page.getByTestId('sidechat-panel');
    await rail.locator('.sc-hit>button').filter({ hasText: title }).click();
    await expect(rail.getByText(title, { exact: true }).first()).toBeVisible();
    expect((await request.delete('/api/sessions/' + session.id)).ok()).toBeTruthy();
    deleted = true;
    await rail.getByRole('button', { name: '返回查找结果' }).click();
    await expect(rail).toContainText('没有找到匹配的批注');
    await rail.getByText('筛选', { exact: true }).click();
    await expect(rail.locator('option').filter({ hasText: title })).toHaveCount(0);
    expect((await request.get('/api/sessions/' + baseSessionId)).ok()).toBeTruthy();
  } finally {
    if (!deleted) await request.delete('/api/sessions/' + session.id);
  }
});

test('确认删除一条批注后，原文标记和侧栏只保留另一条，主对话还在 [AC:sidechat-delete#AC-1]', async ({
  page,
  request
}) => {
  const { prose } = await openBaseSession(page);
  await annotate(page, prose, '甲摘录', '留下的讨论');
  await page.getByTestId('sidechat-close').click();
  await annotate(page, prose, '乙摘录', '删掉的讨论');
  await confirmDelete(page, true);
  await expect(prose.locator('[data-sidechat-ids]', { hasText: '乙摘录' })).toHaveCount(0);
  await expect(prose.locator('[data-sidechat-ids]', { hasText: '甲摘录' })).toBeVisible();
  const panel = page.getByTestId('sidechat-panel');
  await expect(panel).toContainText('留下的讨论');
  await expect(panel).not.toContainText('删掉的讨论');
  await expect(page.locator('#playMessages')).toContainText(BASE_MESSAGE);
  expect(await savedTitles(request, baseSessionId)).toEqual(['留下的讨论']);
});

test('取消删除或删除失败时，批注和原文标记都还在 [AC:sidechat-delete#AC-4]', async ({ page, request }) => {
  const { prose } = await openBaseSession(page);
  await annotate(page, prose, '甲摘录', '还在的讨论');
  await confirmDelete(page, false);
  await expect(page.getByTestId('sidechat-delete')).toBeVisible();
  await expect(prose.locator('[data-sidechat-ids]')).toBeVisible();
  await page.route('**/api/sidechats/*', async (route) => {
    if (route.request().method() === 'DELETE') {
      await route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"unavailable"}' });
      return;
    }
    await route.continue();
  });
  await confirmDelete(page, true);
  await expect(page.getByTestId('sidechat-panel').getByRole('alert')).toContainText('没能删除');
  await expect(prose.locator('[data-sidechat-ids]')).toBeVisible();
  await expect(page.getByTestId('sidechat-panel')).toContainText('还在的讨论');
  expect(await savedTitles(request, baseSessionId)).toEqual(['还在的讨论']);
});

test('同一回复的第二个重复词可挂两条批注，刷新后用键盘分别打开 [AC:sidechat#AC-1] [AC:sidechat#AC-4]', async ({
  page,
  request
}) => {
  const quote = '缓存';
  const unrelated = '整条回答的另一处批注';
  const seed = await request.post('/api/sidechats', {
    data: {
      sessionId: baseSessionId,
      messageId: baseAssistantId,
      anchor: { kind: 'message', quote: '整条回答' },
      question: unrelated,
      requestId: crypto.randomUUID()
    }
  });
  expect(seed.ok()).toBeTruthy();

  const { sessionButton, prose } = await openBaseSession(page);
  const questions = ['这里的容量怎么计算？', '容量和上下文长度有什么关系？'];
  let offset = 0;
  for (const question of questions) {
    offset = await selectSecondOccurrence(prose, quote);
    await page.getByTestId('sidechat-selection').click();
    await page.getByTestId('sidechat-input').fill(question);
    await page.getByTestId('sidechat-send').click();
    await expect(page.locator('.sc-messages article[data-role="user"]')).toContainText(question);
    await page.getByTestId('sidechat-close').click();
  }
  await page.reload();
  await sessionButton.click();
  const mark = prose.locator('[data-sidechat-ids]');
  await expect(mark).toHaveCount(1);
  await expect(mark).toHaveText(quote);
  await expect(mark).toHaveAttribute('tabindex', '0');
  const location = await mark.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el.closest('.chat-bubble__body')!);
    range.setEndBefore(el);
    return range.toString();
  });
  expect(location.length).toBe(offset);
  expect(location).toContain('先读缓存的定义，再问');
  const dock = page.getByTestId('sidechat-panel');
  for (const question of questions) {
    await mark.focus();
    await mark.press('Enter');
    const choices = dock.getByTestId('sidechat-thread');
    await expect(choices).toHaveCount(2);
    await expect(choices.filter({ hasText: unrelated })).toHaveCount(0);
    await choices.filter({ hasText: question }).click();
    await expect(dock.locator('.sc-messages article[data-role="user"]')).toHaveText(new RegExp(question));
    await dock.getByTestId('sidechat-close').click();
  }
});
