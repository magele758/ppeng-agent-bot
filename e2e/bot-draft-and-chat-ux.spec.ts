import type { Page } from '@playwright/test';
import { test, expect } from './helpers/bot-pair';

test.describe('group chat recovery', () => {
  test('accepted group messages survive refresh failure and sending can recover [AC:bot-chat-image-compatibility#AC-3]', async ({ page }) => {
    const room = { id: 'recovery-probe', title: 'Recovery probe', botIds: [], status: 'active' };
    const messages: object[] = [];
    let failRefresh = false;
    let rejectFirst = true;
    let posts = 0;
    await page.route('**/api/bot-rooms', r => r.fulfill({ json: { rooms: [room] } }));
    await page.route('**/api/bot-rooms/recovery-probe', r => r.fulfill({ json: { room } }));
    await page.route('**/api/bot-rooms/recovery-probe/turns', r => r.fulfill({ json: { turns: posts ? [] : [{ id: 'previous-failure', status: 'failed', terminationReason: 'member_execution_failed' }] } }));
    await page.route('**/api/bot-rooms/recovery-probe/messages*', r => {
      if (r.request().method() === 'POST') {
        if (rejectFirst) { rejectFirst = false; return r.fulfill({ status: 503, json: { error: 'temporarily unavailable' } }); }
        posts++;
        const message = { id: `probe-${posts}`, seq: posts, sender: { type: 'user', id: 'probe', name: 'Me' }, text: r.request().postDataJSON().text };
        messages.push(message);
        failRefresh = true;
        return r.fulfill({ status: 202, json: { message } });
      }
      if (failRefresh) return r.fulfill({ status: 503, json: { error: 'refresh failed' } });
      return r.fulfill({ json: { messages, hasMore: false, nextCursor: null } });
    });
    await page.goto('/#/bot');
    await page.getByRole('button', { name: '打开群聊 Recovery probe', exact: true }).click();
    const panel = page.getByTestId('play-group-chat');
    const composer = panel.locator('textarea');
    await expect(composer).toBeEnabled();
    await expect(panel.getByRole('alert')).toContainText('你可以继续发送消息');
    await composer.fill('accepted once');
    await panel.getByTestId('play-group-send').click();
    await expect(panel).toContainText('消息没有发出');
    await expect(composer).toHaveValue('accepted once');
    expect(posts).toBe(0);
    await panel.getByTestId('play-group-send').click();
    await expect(composer).toHaveValue('');
    await expect(panel).not.toContainText('消息没有发出');
    expect(posts).toBe(1);
    failRefresh = false;
    await composer.fill('next message');
    await expect(panel.getByTestId('play-group-send')).toBeEnabled();
    await panel.getByTestId('play-group-send').click();
    await expect(composer).toHaveValue('');
    expect(posts).toBe(2);
  });
});

test.describe('input suggestion cache', () => {
  test('switching Bots and reloading restores each saved recommendation without touching drafts [AC:bot-input-suggestion-cache#AC-2]', async ({ page, botPair: bots }) => {
    const reads = new Map<string, number>();
    for (const [index, bot] of bots.entries()) {
      const id = bot.canonicalSessionId;
      await page.route(new RegExp(`/api/sessions/${id}(?:\\?|$)`), route => route.fulfill({ json: {
        session: { id, agentId: bot.id, mode: 'chat', status: 'idle', metadata: { canonicalBotChat: true } },
        messages: [{ id: `reply-${index}`, seq: 2, role: 'assistant', parts: [{ type: 'text', text: '已完成本轮回复' }] }],
        hasMore: false, nextCursor: null
      } }));
      await page.route(`**/api/sessions/${id}/input-suggestion`, route => {
        reads.set(id, (reads.get(id) ?? 0) + 1);
        return route.fulfill({ json: { enabled: true, suggestion: { primary: `保存的推荐 ${index}`, alternatives: [] } } });
      });
    }
    await page.goto('/#/bot');
    const select = async (index: number) => {
      await page.locator(`#sessionListMini [data-bot-id="${bots[index].id}"] .list-item--session`).click();
      await expect(page.locator('#playTitle')).toHaveText(bots[index].name);
    };
    const input = page.locator('#playInput');
    await select(0);
    await expect.poll(() => reads.get(bots[0].canonicalSessionId) ?? 0).toBeGreaterThan(0);
    await input.focus();
    await expect(page.locator('#playInputSuggestion')).toContainText('保存的推荐 0');
    await select(1);
    await input.focus();
    await expect(page.locator('#playInputSuggestion')).toContainText('保存的推荐 1');
    const before = reads.get(bots[0].canonicalSessionId) ?? 0;
    await select(0);
    // Restoration begins on selection, without requiring a new focus event.
    await expect.poll(() => reads.get(bots[0].canonicalSessionId) ?? 0).toBeGreaterThan(before);
    await input.focus();
    await expect(page.locator('#playInputSuggestion')).toContainText('保存的推荐 0');
    await page.reload();
    await input.focus();
    await expect(page.locator('#playInputSuggestion')).toContainText('保存的推荐 0');
    await input.fill('我自己写的草稿');
    await expect(page.locator('#playInputSuggestion')).toHaveCount(0);
    await input.blur(); await input.focus();
    await expect(input).toHaveValue('我自己写的草稿');
    await expect(page.locator('#playInputSuggestion')).toHaveCount(0);
  });
});

test.describe('interaction polish', () => {
  test.use({ viewport: { width: 1218, height: 1104 }, contextOptions: { reducedMotion: 'reduce' } });

  const sid = 'polish-session';
  const bot = { id: 'polish-bot', name: 'Polish Bot', agentId: 'general', canonicalSessionId: sid };
  const session = { id: sid, title: bot.name, mode: 'chat', status: 'idle', agentId: 'general', metadata: { botId: bot.id, canonicalBotChat: true } };
  const message = (id: string, text: string, role = 'assistant', key?: string) => ({ id, seq: Number(id.replace(/\D/g, '')) || 1, role, parts: [{ type: 'text', text }], ...(key ? { key } : {}) });

  /** Routes only; a test may override any of them before it navigates. */
  async function mockBot(page: Page, messages = [message('m1', '这是一条可引用的回复。\n'.repeat(12))]) {
    await page.addInitScript(() => { localStorage.setItem('lab.locale', 'zh'); localStorage.setItem('theme', 'light'); });
    await page.route('**/api/bots', r => r.fulfill({ json: { bots: [bot] } }));
    await page.route('**/api/bots/polish-bot/open', r => r.fulfill({ json: { bot, session } }));
    await page.route('**/api/bot-functional-groups', r => r.fulfill({ json: { groups: [] } }));
    await page.route('**/api/bot-rooms', r => r.fulfill({ json: { rooms: [] } }));
    await page.route(url => url.pathname === '/api/sessions', r => r.fulfill({ json: { sessions: [session] } }));
    await page.route(/\/api\/sessions\/polish-session(?:\?|$)/, r => r.fulfill({ json: { session, messages, latestAssistant: '' } }));
    await page.route('**/api/sessions/polish-session/goal', r => r.fulfill({ json: { goal: null } }));
  }

  async function openBot(page: Page) {
    await page.goto('/#/bot');
    await page.locator('.session-item__title', { hasText: bot.name }).click();
    await expect(page.locator('#playInput')).toBeVisible();
  }

  async function setup(page: Page, messages?: ReturnType<typeof message>[]) {
    await mockBot(page, messages);
    await openBot(page);
  }

  /** The information panel toggle lives in the chat header's "more" menu. */
  async function openHeaderMenu(page: Page, name = '更多') {
    await page.getByRole('button', { name, exact: true }).click();
  }

  async function toggleRail(page: Page, name: '展开信息栏' | '收起信息栏') {
    await openHeaderMenu(page);
    await page.getByRole('menuitem', { name, exact: true }).click();
  }

  test('compact quote previews preserve drafts and send the selected reply [AC:bot-workspace-interaction-polish#AC-1] [AC:bot-workspace-interaction-polish#AC-2]', async ({ page }) => {
    await setup(page);
    await page.locator('#playInput').fill('我的草稿');
    const start = page.getByTestId('reply-quote-start').first();
    await expect(start.locator('svg')).toHaveCount(1);
    await start.click();
    const quote = page.getByTestId('composer-reply-quote');
    await expect(quote).toContainText('Polish Bot');
    expect(await quote.locator('.composer-reply-quote__excerpt').evaluate(el => el.clientHeight <= parseFloat(getComputedStyle(el).lineHeight) * 3 + 1)).toBe(true);
    await page.getByTestId('composer-reply-quote-cancel').click();
    await expect(page.locator('#playInput')).toHaveValue('我的草稿');
    await start.click();
    let payload: any;
    await page.route('**/api/sessions/polish-session/stream', r => { payload = r.request().postDataJSON(); return r.fulfill({ status: 503, json: { error: 'fixture' } }); });
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect.poll(() => payload?.replyTo?.messageId).toBe('m1');
  });

  test('whole information rail collapses without discarding the selected tab or draft, with translated names [AC:bot-workspace-interaction-polish#AC-4] [AC:bot-workspace-interaction-polish#AC-17] [AC:bot-workspace-interaction-polish#AC-18]', async ({ page }) => {
    await setup(page);
    await toggleRail(page, '展开信息栏');
    await page.locator('#playInput').fill('保留');
    await page.getByRole('tab', { name: '工件', exact: true }).click();
    const before = await page.locator('.play-main-col').boundingBox();
    await toggleRail(page, '收起信息栏');
    await expect(page.locator('.play-rail')).toBeHidden();
    expect((await page.locator('.play-main-col').boundingBox())!.width).toBeGreaterThan(before!.width);
    await toggleRail(page, '展开信息栏');
    await expect(page.getByRole('tab', { name: '工件', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#playInput')).toHaveValue('保留');

    // Keep the English choice out of the shared daemon's saved preferences.
    await page.route('**/api/user/preferences', r => r.request().method() === 'PATCH' ? r.abort() : r.continue());
    await openHeaderMenu(page);
    await expect(page.getByRole('menuitem', { name: '收起信息栏' })).toBeVisible();
    await page.getByRole('button', { name: '模型与外观', exact: true }).hover();
    await page.getByRole('button', { name: 'English', exact: true }).first().click();
    await openHeaderMenu(page, 'More');
    await expect(page.getByRole('menuitem', { name: 'Collapse information panel' })).toBeVisible();
  });

  test('routine cards and long history are readable without hiding ordinary lookalikes [AC:bot-workspace-interaction-polish#AC-3] [AC:bot-workspace-interaction-polish#AC-16]', async ({ page }) => {
    await setup(page, [message('m1', '[routine:提醒] completed\nHello\nRun: routine_run_abc · /api/sessions/child', 'assistant', 'routine-result:routine_run_abc'), message('m2', '[routine:我只是输入了这个字符串] completed Hello', 'user'), message('m3', '长内容'.repeat(34000))]);
    await expect(page.getByTestId('routine-result-card')).toContainText('Hello');
    await expect(page.getByTestId('routine-result-card').locator('details')).not.toHaveAttribute('open');
    await expect(page.locator('#playMessages').getByText('[routine:我只是输入了这个字符串] completed Hello', { exact: true })).toBeVisible();
    const long = page.getByTestId('long-message');
    await expect(long).toBeVisible();
    expect((await long.innerText()).length).toBeLessThan(5000);
    await long.getByRole('button').click();
    expect((await long.innerText()).length).toBeGreaterThan(100000);
  });

  test('sidebar toolbar, group text and creation menu stay usable [AC:bot-workspace-interaction-polish#AC-5] [AC:bot-workspace-interaction-polish#AC-8] [AC:create-menu-trigger-hit-area#AC-1]', async ({ page }) => {
    await setup(page);
    const toolbar = page.getByTestId('session-toolbar');
    await expect(toolbar.locator('#btnPlayCreate svg')).toHaveCount(1);
    await toolbar.getByRole('button', { name: '筛选会话', exact: true }).click();
    await page.getByLabel('筛选会话列表').fill('no match');
    await page.getByRole('button', { name: '清除筛选', exact: true }).click();
    const title = page.locator('.session-item__title', { hasText: bot.name });
    await expect(title).toBeVisible();
    const heading = page.getByTestId('functional-group-ungrouped').locator('h3');
    expect(await heading.evaluate(el => getComputedStyle(el).color)).not.toBe(await title.evaluate(el => getComputedStyle(el).color));

    // Hovering opens the menu without covering its own trigger.
    const trigger = page.locator('#btnPlayCreate');
    const item = page.getByRole('menuitem', { name: '新建 Bot', exact: true });
    await trigger.hover();
    await expect(page.locator('#playCreateMenu')).toBeVisible();
    await expect.poll(() => trigger.evaluate(el => {
      const box = el.getBoundingClientRect();
      return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.closest('button')?.id;
    })).toBe('btnPlayCreate');
    await trigger.click();
    await item.click();
    await expect(page.getByRole('form', { name: '新建 Bot' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);

    // The menu survives the pointer crossing from its icon to an item.
    await trigger.click();
    await expect(item).toBeVisible();
    const button = await trigger.boundingBox();
    await page.mouse.move(button!.x + button!.width / 2, button!.y + button!.height + 2);
    await item.click({ timeout: 2000 });
    await expect(page.getByRole('dialog')).toBeVisible();
  });

  test('schedule details distinguish schedule kinds and persist edits without executing [AC:bot-workspace-interaction-polish#AC-11] [AC:bot-workspace-interaction-polish#AC-12] [AC:single-host-bot-completion#AC-5]', async ({ page }) => {
    let job = { id: 'cron-test', name: '每小时提醒', enabled: true, scheduleKind: 'cron5', scheduleValue: '0 * * * *', timezone: 'Asia/Shanghai' };
    await page.route('**/api/cron/jobs?botId=polish-bot', r => r.fulfill({ json: { jobs: [job, { ...job, id: 'once', name: '一次提醒', scheduleKind: 'once_at', enabled: false, scheduleValue: '2026-10-20T00:00:00Z' }] } }));
    await page.route('**/api/cron/jobs/cron-test', r => { const data = r.request().postDataJSON(); job = { ...job, scheduleValue: data.cron, timezone: data.timezone }; return r.fulfill({ json: { job } }); });
    await setup(page);
    await page.getByTestId('bot-detail-toggle').click();
    await expect(page.getByTestId('bot-detail-panel').getByRole('tab', { name: '概览', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('bot-detail-section-routines')).toContainText('一次性');
    await page.getByTestId('bot-detail-routine').first().locator('summary').first().click();
    await page.getByTestId('bot-detail-routine').first().getByRole('button', { name: '编辑计划' }).click();
    await page.getByLabel('Cron 表达式', { exact: true }).fill('invalid');
    await page.getByRole('button', { name: '保存计划' }).click();
    await expect(page.getByTestId('bot-detail-routine').first().getByRole('alert')).toContainText('计划保存失败');
    expect(job.scheduleValue).toBe('0 * * * *');
    await page.getByLabel('Cron 表达式', { exact: true }).fill('30 * * * *');
    await page.getByRole('button', { name: '保存计划' }).click();
    await expect.poll(() => job.scheduleValue).toBe('30 * * * *');
    await expect(page.getByTestId('bot-detail-routine').first()).toContainText('30 * * * *');
  });

  test('Bot settings use tabs; memory sources stay collapsed, preview files and report unavailable ones [AC:bot-workspace-interaction-polish#AC-13] [AC:bot-workspace-interaction-polish#AC-14] [AC:bot-workspace-interaction-polish#AC-15]', async ({ page }) => {
    await mockBot(page);
    await page.route('**/api/memory?**', r => r.fulfill({ json: { entries: [
      { id: 'mem1', key: 'compact:1-306', value: '用户偏好使用中文回复', scope: 'session.long', sourceRefs: [{ sessionId: sid, messageId: 'm1', seq: 1 }] },
      { id: 'file-memory', key: 'note', value: '文件记录', scope: 'session.long', source: 'artifact:art1', sessionId: sid }
    ] } }));
    await page.route('**/api/sessions/polish-session/history/1', r => r.fulfill({ json: { messages: [message('m1', '原始来源内容', 'user')] } }));
    await page.route('**/api/sessions/polish-session/artifacts', r => r.fulfill({ json: { artifacts: [{ id: 'art1', fileName: 'note.txt', mimeType: 'text/plain', totalBytes: 20 }] } }));
    let available = true;
    await page.route('**/api/artifact/art1/download', r => available ? r.fulfill({ contentType: 'text/plain', body: '真实文件内容' }) : r.fulfill({ status: 404 }));
    await page.goto('/#/agents/bots?bot=polish-bot&focus=permissions');
    const detail = page.getByTestId('bot-detail');
    await expect(detail.getByRole('tab', { name: '概览' })).toHaveAttribute('aria-selected', 'true');
    await expect(detail.getByTestId('bot-permissions')).toBeVisible();
    await detail.getByRole('tab', { name: '记录' }).click();
    await expect(detail.getByTestId('bot-permissions')).toBeHidden();
    await detail.getByTestId('bot-memory-settings').locator('summary').first().click();
    const memory = page.getByTestId('bot-memory');
    await expect(memory).toContainText('用户偏好使用中文回复');
    const sources = memory.getByTestId('memory-sources');
    await expect(sources).not.toHaveAttribute('open');
    await sources.locator('summary').click();
    await sources.getByRole('button').first().click();
    await expect(memory.getByTestId('memory-source-preview')).toContainText('原始来源内容');

    await memory.getByRole('button', { name: '查看来源文件' }).click();
    await expect(memory.getByTestId('memory-source-preview')).toContainText('真实文件内容');
    available = false;
    await memory.getByRole('button', { name: '查看来源文件' }).click();
    await expect(memory.getByRole('alert')).toContainText('来源不存在或无权查看');
  });

  test('latest sent context is distinct from preview and missing upstream usage [AC:bot-workspace-interaction-polish#AC-9] [AC:bot-workspace-interaction-polish#AC-10]', async ({ page }) => {
    let estimatedTokens = 42000;
    await page.route('**/api/sessions/polish-session/context-snapshots*', r => r.fulfill({ json: { sessionId: sid, snapshots: [], latestRequest: { sessionId: sid, sentAt: '2026-10-21T01:00:00Z', estimatedTokens, windowTokens: 131072 } } }));
    await page.clock.install();
    await setup(page);
    await toggleRail(page, '展开信息栏');
    await page.getByRole('tab', { name: '上下文', exact: true }).click();
    const metric = page.getByTestId('latest-request-metric');
    await expect(metric).toContainText('42,000');
    await expect(metric).toContainText('32.0%');
    await expect(metric).toContainText('未知');
    await expect(metric).not.toContainText('累计');
    estimatedTokens = 45000;
    await page.clock.runFor(1500);
    await expect(metric).toContainText('45,000', { timeout: 3000 });
  });

  test('shared information keeps drafts across scopes and close, retries failed saves and persists [AC:shared-info-compact#AC-1] [AC:shared-info-compact#AC-2] [AC:bot-workspace-interaction-polish#AC-6] [AC:bot-workspace-interaction-polish#AC-7]', async ({ page }) => {
    let entries = { language: '中文' }, fail = true;
    await mockBot(page);
    await page.route('**/api/bot-functional-groups', r => r.fulfill({ json: { groups: [{ id: 'group1', name: 'Research', botIds: [] }] } }));
    await page.route('**/api/bot-shared-context?**', r => {
      if (!r.request().url().includes('scope=global')) return r.fulfill({ json: { entries: { language: 'group' } } });
      if (r.request().method() === 'PUT') {
        if (fail) return r.fulfill({ status: 500, json: { error: 'save failed' } });
        entries = r.request().postDataJSON().entries;
      }
      return r.fulfill({ json: { entries } });
    });
    await openBot(page);
    const shared = page.getByRole('dialog', { name: '共享信息', exact: true });
    const entry = page.getByRole('button', { name: '共享信息', exact: true });
    const value = shared.getByLabel('第 1 条信息的内容');
    await entry.click();
    const box = await shared.boundingBox();
    expect(box!.width).toBeGreaterThan(500);
    expect(box!.x).toBeGreaterThan(200);
    await expect(value).toHaveValue('中文');
    await value.fill('unsaved');
    await shared.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(shared).toHaveCount(0);
    expect((await entry.boundingBox())!.height).toBeLessThanOrEqual(44);
    await entry.click();
    await expect(value).toHaveValue('unsaved');
    await shared.locator('select').selectOption('group1');
    await expect(value).toHaveValue('group');
    await shared.locator('select').selectOption('global');
    await expect(value).toHaveValue('unsaved');

    await value.fill('English');
    await shared.getByRole('button', { name: '保存共享信息' }).click();
    await expect(shared.getByRole('alert')).toBeVisible();
    await expect(value).toHaveValue('English');
    fail = false;
    await shared.getByRole('button', { name: '保存共享信息' }).click();
    await expect.poll(() => entries.language).toBe('English');
    await page.reload();
    await entry.click();
    await expect(value).toHaveValue('English');
  });

  test('large history stays responsive across scroll and rail resize [AC:feed-reading-anchor-boundary#AC-1] [AC:bot-workspace-interaction-polish#AC-16] [AC:bot-workspace-interaction-polish#AC-17]', async ({ page }) => {
    const messages = Array.from({ length: 2000 }, (_, i) => {
      const role = i % 2 === 0 ? 'user' : 'assistant';
      const text = i === 1999 ? '长消息'.repeat(34000) : `第 ${i + 1} 条消息\n` + '上下文测试内容。'.repeat(12);
      return message(`m${i + 1}`, text, role);
    });
    await setup(page, messages);
    const feed = page.locator('#playMessages');
    const rows = feed.locator('.chat-feed__row');
    const rail = page.locator('.play-rail');
    const readingRow = () => feed.evaluate(el => {
      const viewport = el.getBoundingClientRect();
      const row = Array.from(el.querySelectorAll<HTMLElement>('.chat-feed__row')).find(candidate => {
        const box = candidate.getBoundingClientRect();
        return box.bottom > viewport.top + 1 && box.top < viewport.bottom;
      });
      return Number(row?.dataset.feedKey?.split(':m')[1]) || 0;
    });
    await expect(page.getByTestId('long-message')).toBeVisible();
    await toggleRail(page, '展开信息栏');
    await expect(rail).toBeVisible();
    await feed.evaluate(el => { el.scrollTop = 0; });
    await expect.poll(readingRow).toBe(1);
    let lastReadingRow = 1;
    for (let i = 0; i < 10; i++) {
      const started = Date.now();
      await feed.evaluate((el, index) => { el.scrollTop = el.scrollHeight * (0.3 + index * 0.03); }, i);
      let visibleRow = lastReadingRow;
      await expect.poll(async () => {
        visibleRow = await readingRow();
        return visibleRow;
      }, { timeout: 1000 }).toBeGreaterThan(lastReadingRow);
      lastReadingRow = visibleRow;
      await page.locator('#playInput').fill(`草稿 ${i}`);
      await expect(page.locator('#playInput')).toHaveValue(`草稿 ${i}`);
      expect(Date.now() - started).toBeLessThan(1000);
    }
    expect(await rows.count()).toBeLessThan(60);

    // Let virtualization settle after moving a row to the clipping boundary.
    await expect.poll(() => feed.evaluate(async (el, n) => {
      const row = el.querySelector(`[data-feed-key="m:m${n}"]`);
      if (!row) return false;
      const visibleHeight = () => row.getBoundingClientRect().bottom - el.getBoundingClientRect().top;
      el.scrollTop = Math.ceil(el.scrollTop + visibleHeight() - 1);
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      const height = visibleHeight();
      return row.isConnected && height > 0 && height <= 1;
    }, lastReadingRow)).toBe(true);

    const readingNumber = await readingRow();
    expect(readingNumber).toBe(lastReadingRow + 1);
    const anchor = feed.locator(`[data-feed-key="m:m${readingNumber}"]`);
    const anchorTop = (await anchor.boundingBox())!.y;
    const trackWidth = () => feed.locator('.chat-feed__track').evaluateAll(([track]) => track?.getBoundingClientRect().width ?? NaN);
    const narrowWidth = await trackWidth();
    const anchorDrift = () => anchor.evaluateAll(([row], top) =>
      row ? Math.abs(row.getBoundingClientRect().top - top) : Infinity, anchorTop);
    await toggleRail(page, '收起信息栏');
    await expect(rail).toBeHidden();
    await expect.poll(trackWidth).toBeGreaterThan(narrowWidth);
    await expect.poll(anchorDrift).toBeLessThan(2);
    await toggleRail(page, '展开信息栏');
    await expect(rail).toBeVisible();
    await expect.poll(trackWidth).toBeLessThanOrEqual(narrowWidth);
    await expect.poll(anchorDrift).toBeLessThan(2);
  });

  test('ten session switches render long history within one second [AC:bot-workspace-interaction-polish#AC-16]', async ({ page }) => {
    const otherBot = { ...bot, id: 'polish-bot-2', name: 'Second Bot', canonicalSessionId: 'polish-session-2' };
    const otherSession = { ...session, id: 'polish-session-2', title: 'Second Bot', metadata: { botId: otherBot.id, canonicalBotChat: true } };
    const history = Array.from({ length: 2000 }, (_, i) => message(`m${i + 1}`, i === 1999 ? '长内容'.repeat(34000) : `记录 ${i}`));
    const session1Body = JSON.stringify({ session, messages: history });
    const session2Body = JSON.stringify({ session: otherSession, messages: history });
    await mockBot(page);
    await page.route('**/api/bots', r => r.fulfill({ json: { bots: [bot, otherBot] } }));
    await page.route(url => url.pathname === '/api/sessions', r => r.fulfill({ json: { sessions: [session, otherSession] } }));
    await page.route('**/api/bots/polish-bot-2/open', r => r.fulfill({ json: { bot: otherBot, session: otherSession } }));
    await page.route(/\/api\/sessions\/polish-session(?:-2)?(?:\?|$)/, r => r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: r.request().url().includes('session-2') ? session2Body : session1Body,
    }));
    await openBot(page);
    await page.locator('.session-item__title', { hasText: 'Second Bot' }).click();
    await expect(page.getByTestId('long-message')).toBeVisible();
    for (let i = 0; i < 10; i++) {
      const name = i % 2 === 0 ? 'Polish Bot' : 'Second Bot';
      const elapsedMs = await page.evaluate(
        (targetName) =>
          new Promise<number>((resolve, reject) => {
            const items = Array.from(document.querySelectorAll<HTMLElement>('.session-item__title'));
            const item = items.find((el) => el.textContent?.includes(targetName));
            if (!item) return reject(new Error(`session item not found: ${targetName}`));
            const isReady = () => {
              const title = document.querySelector('.play-main .chat-panel-title')?.textContent ?? '';
              const longMsg = document.querySelector<HTMLElement>('[data-testid="long-message"]');
              return title.includes(targetName) && Boolean(longMsg && longMsg.getBoundingClientRect().height > 0);
            };
            let done = false;
            const started = performance.now();
            const finish = () => {
              if (done) return;
              done = true;
              observer.disconnect();
              clearTimeout(timer);
              requestAnimationFrame(() => resolve(performance.now() - started));
            };
            const observer = new MutationObserver(() => {
              if (isReady()) finish();
            });
            const timer = setTimeout(() => {
              if (done) return;
              done = true;
              observer.disconnect();
              reject(new Error(`session switch to ${targetName} exceeded 2000ms`));
            }, 2000);
            observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });
            item.click();
            if (isReady()) finish();
          }),
        name,
      );
      expect(elapsedMs).toBeLessThan(1000);
      await expect(page.getByTestId('long-message')).toBeVisible();
      await expect(page.locator('.play-main .chat-panel-title')).toContainText(name);
    }
  });
});

test.describe('opening draft isolation', () => {
  async function pauseOpening(page: Page, botId: string) {
    const path = '/api/bots/' + botId + '/open';
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const requested = page.waitForRequest(request => new URL(request.url()).pathname === path);
    await page.route('**' + path, async route => { await held; await route.continue(); }, { times: 1 });
    return { requested, release, async finish() {
      const response = page.waitForResponse(result => new URL(result.url()).pathname === path);
      release();
      await response;
    } };
  }

  test('returning to an empty Bot does not reveal a different Bot’s pending draft [AC:composer-draft-per-session#AC-1] [AC:composer-draft-per-session#AC-2] [AC:lab-performance-regression-gate#AC-4]', async ({ page, request, botPair: [first] }) => {
    await page.addInitScript(id => localStorage.setItem('lab.selectedBot', id), first.id);
    const original = await pauseOpening(page, first.id);
    const draft = 'Private draft for the initially remembered Bot';
    let createdId: string | undefined;
    try {
      await page.goto('/#/bot', { waitUntil: 'domcontentloaded' });
      await original.requested;
      const composer = page.locator('.lab-shell [data-surface="bot"] #playInput');
      await composer.fill(draft);
      await page.locator('#btnPlayCreate').click();
      await page.getByRole('menuitem', { name: '新建 Bot', exact: true }).click();
      const form = page.getByRole('form', { name: '新建 Bot' });
      const name = 'Draft-isolation-' + crypto.randomUUID();
      await form.getByTestId('bot-create-name').fill(name);
      const created = page.waitForResponse(res => new URL(res.url()).pathname === '/api/bots' && res.request().method() === 'POST');
      await form.getByTestId('bot-create-submit').click();
      const second = (await (await created).json()).bot;
      createdId = second.id;
      await expect(page.locator('#playTitle')).toHaveText(name);
      await expect(composer).toHaveValue('');
      await original.finish();

      await page.locator('#nav-chat').click();
      await expect(page.locator('.lab-shell [data-surface="chat"] #playInput')).toBeVisible();
      const reopened = await pauseOpening(page, second.id);
      try {
        await page.locator('#nav-bot').click();
        await reopened.requested;
        await expect(page.getByTestId('composer-bot-face')).toHaveCount(0);
        await expect(composer).toHaveValue('', { timeout: 1500 });
        await reopened.finish();
      } finally {
        reopened.release();
      }
      await expect(page.getByTestId('composer-bot-face')).toBeVisible();
      await expect(composer).toHaveValue('');
      const select = async (id: string, title: string) => {
        await page.locator('#sessionListMini [data-bot-id="' + id + '"] .list-item--session').click();
        await expect(page.locator('#playTitle')).toHaveText(title);
      };
      await select(first.id, first.name);
      await expect(composer).toHaveValue(draft);
      await select(second.id, name);
      await expect(composer).toHaveValue('');
    } finally {
      original.release();
      if (createdId) await request.patch('/api/bots/' + createdId, { data: { hidden: true } });
    }
  });
});

test.describe('lab startup draft', () => {
  async function holdInitialOpen(page: Page, remembered?: string) {
    if (remembered) await page.addInitScript(id => localStorage.setItem('lab.selectedBot', id), remembered);
    const path = remembered ? '/api/bots/' + remembered + '/open' : '/api/bot-work/default';
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const requested = page.waitForRequest(req => new URL(req.url()).pathname === path);
    await page.route('**' + path, async route => { await held; await route.continue(); }, { times: 1 });
    await page.goto(remembered ? '/#/bot' : '/full', { waitUntil: 'domcontentloaded' });
    await requested;
    const composer = page.locator('.lab-shell [data-surface="bot"] #playInput');
    await composer.fill('Typed while opening');
    await expect(page.getByTestId('composer-bot-face')).toHaveCount(0);
    return { composer, release: async () => {
      const response = page.waitForResponse(res => new URL(res.url()).pathname === path);
      release();
      return (await (await response).json()).bot.name as string;
    } };
  }

  test('first visit binds the draft to the default Bot [AC:composer-draft-per-session#AC-4] [AC:lab-performance-regression-gate#AC-4]', async ({ page }) => {
    const opening = await holdInitialOpen(page);
    await expect(page.locator('#playTitle')).toHaveText(await opening.release());
    await expect(opening.composer).toHaveValue('Typed while opening', { timeout: 1500 });
  });

  test('remembered Bot adopts the opening draft and manual switches restore each draft [AC:composer-draft-per-session#AC-1] [AC:composer-draft-per-session#AC-2] [AC:composer-draft-per-session#AC-4] [AC:lab-performance-regression-gate#AC-4]', async ({ page, botPair: [first, second] }) => {
    const opening = await holdInitialOpen(page, first.id);
    await expect(page.locator('#playTitle')).toHaveText(await opening.release());
    await expect(opening.composer).toHaveValue('Typed while opening', { timeout: 1500 });
    const select = async (bot: typeof first) => {
      await page.locator('#sessionListMini [data-bot-id="' + bot.id + '"] .list-item--session').click();
      await expect(page.locator('#playTitle')).toHaveText(bot.name);
    };
    await select(second);
    await expect(opening.composer).toHaveValue('');
    await opening.composer.fill('Second draft');
    await select(first);
    await expect(opening.composer).toHaveValue('Typed while opening');
    await select(second);
    await expect(opening.composer).toHaveValue('Second draft');
  });

  test('manual selection supersedes a pending remembered Bot without claiming its input [AC:composer-draft-per-session#AC-1]', async ({ page, botPair: [first, second] }) => {
    const opening = await holdInitialOpen(page, first.id);
    await page.locator('#sessionListMini [data-bot-id="' + second.id + '"] .list-item--session').click();
    await expect(page.locator('#playTitle')).toHaveText(second.name);
    await expect(opening.composer).toHaveValue('');
    await opening.composer.fill('Second draft');
    await opening.release();
    await expect(page.locator('#playTitle')).toHaveText(second.name);
    await expect(opening.composer).toHaveValue('Second draft');
  });

  test('input delivered with the initial selection survives the same render [AC:composer-draft-per-session#AC-4] [AC:lab-performance-regression-gate#AC-4]', async ({ page }) => {
    // Deliver an input event after the open is accepted, before the new Bot paints.
    await page.addInitScript(() => {
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        write.call(this, key, value);
        if (key !== 'lab.selectedBot') return;
        Storage.prototype.setItem = write;
        queueMicrotask(() => {
          const field = document.querySelector<HTMLTextAreaElement>('#playInput')!;
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
          setter.call(field, '同一帧输入');
          field.dispatchEvent(new InputEvent('input', { bubbles: true, data: '同一帧输入', inputType: 'insertText' }));
        });
      };
    });
    await page.goto('/full');
    await expect(page.locator('#playTitle').getByTestId('bot-detail-toggle')).toBeVisible();
    await expect(page.locator('#playInput')).toHaveValue('同一帧输入', { timeout: 1500 });
  });
});
