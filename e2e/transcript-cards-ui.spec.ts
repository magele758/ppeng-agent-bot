import { expect, test, type Locator, type Page } from '@playwright/test';

/**
 * Cards inside a transcript. Every API answer is mocked, so no Bot or session is
 * created on the shared daemon; anything not listed answers 503.
 */

type Message = { role: string; parts: Array<Record<string, unknown>> } & Record<string, unknown>;

const HAN = /[\u3400-\u9fff]/;

const textMessage = (id: string, seq: number, role: string, text: string, extra: Record<string, unknown> = {}): Message =>
  ({ id, seq, role, parts: [{ type: 'text', text }], ...extra });

async function mockApi(page: Page, replies: Record<string, unknown>) {
  await page.route('**/api/**', route => {
    const { pathname } = new URL(route.request().url());
    const json = replies[pathname];
    return route.fulfill(json ? { json } : { status: 503, json: { error: 'offline' } });
  });
}

/** Notice cards are inspected one by one in the full transcript; brief grouping has its own coverage. */
async function showFullTranscript(page: Page) {
  await page.addInitScript(() => localStorage.setItem('lab.sessionBrief', '0'));
}

async function openBotTranscript(page: Page, messages: Message[]) {
  const bot = { id: 'cards-bot', name: 'Cards Bot', agentId: 'general', canonicalSessionId: 'cards-chat' };
  const session = {
    id: bot.canonicalSessionId, title: bot.name, mode: 'chat', status: 'idle', agentId: bot.agentId,
    metadata: { botId: bot.id, canonicalBotChat: true }
  };
  const transcript = { session, messages, hasMore: false, nextCursor: null };
  await mockApi(page, {
    '/api/auth/me': { loginRequired: false },
    '/api/bots': { bots: [bot] },
    '/api/sessions': { sessions: [session] },
    '/api/bot-work/default': { bot, session },
    [`/api/bots/${bot.id}/open`]: { bot, session },
    [`/api/sessions/${session.id}`]: transcript,
    [`/api/sessions/${session.id}/history`]: transcript
  });
  await page.goto('/#/bot');
}

async function openChatTranscript(page: Page, title: string, messages: Message[]) {
  const session = { id: `${title}-e2e`, title, mode: 'chat', status: 'idle', agentId: 'general' };
  await mockApi(page, {
    '/api/auth/me': { loginRequired: false },
    '/api/bots': { bots: [] },
    '/api/sessions': { sessions: [session] },
    [`/api/sessions/${session.id}`]: { session, messages, latestAssistant: '' }
  });
  await page.goto('/#/chat');
  await page.getByRole('button', { name: new RegExp(title) }).first().click();
}

async function reloadInEnglish(page: Page) {
  await page.evaluate(() => localStorage.setItem('lab.locale', 'en'));
  await page.reload();
}

async function expectFitsWidth(card: Locator) {
  const { client, scroll } = await card.evaluate(el => ({ client: el.clientWidth, scroll: el.scrollWidth }));
  expect(scroll).toBeLessThanOrEqual(client + 1);
}

test.describe('Tool result cards', () => {
  test('renders a surface_update part injected into the session response', async ({ page }) => {
    // Exercises the A2uiSurface renderer, JSON Pointer bindings and the basic
    // catalog (Card / Column / Text / Button). The action endpoint contract is
    // covered by apps/daemon/test/a2ui-action-draft.test.ts and the regression run.
    const catalogId = 'https://a2ui.org/specification/v0_9/basic_catalog.json';
    const surfaceId = 'render-test';
    await openChatTranscript(page, 'a2ui-render', [{
      role: 'tool',
      parts: [
        { type: 'tool_result', toolCallId: 'c1', name: 'a2ui_render', ok: true, content: 'Surface render-test updated' },
        {
          type: 'surface_update',
          surfaceId,
          catalogId,
          messages: [
            { version: 'v0.9', createSurface: { surfaceId, catalogId } },
            {
              version: 'v0.9',
              updateComponents: {
                surfaceId,
                components: [
                  { id: 'root', component: 'Card', child: 'col' },
                  { id: 'col', component: 'Column', children: ['title', 'btn'] },
                  { id: 'title', component: 'Text', text: { path: '/greeting' } },
                  { id: 'btn', component: 'Button', child: 'btnLbl' },
                  { id: 'btnLbl', component: 'Text', text: 'Click me' }
                ]
              }
            },
            { version: 'v0.9', updateDataModel: { surfaceId, value: { greeting: 'Hello A2UI!' } } }
          ]
        }
      ]
    }]);

    // "Hello A2UI!" comes from the data model via { path: '/greeting' }.
    await expect(page.locator('.a2ui-surface').first()).toBeVisible();
    await expect(page.getByText('Hello A2UI!')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Click me' })).toBeVisible();
  });

  test('spawn_teammate blocked=true renders a prominent approval notice, other tools stay plain', async ({ page }) => {
    await showFullTranscript(page);
    const blocked = JSON.stringify({
      spawned: true,
      blocked: true,
      status: 'waiting_approval',
      teammateName: 'mate-e2e',
      teammateSessionId: 'sess-mate-e2e',
      blockedTools: ['bash'],
      approvalIds: ['apr-e2e-1'],
      approvals: [{ id: 'apr-e2e-1', tool: 'bash', reason: 'needs shell' }],
      remediation: 'Ask the user to approve it on the approvals page.'
    });
    await openChatTranscript(page, 'spawn-blocked', [{
      role: 'tool',
      parts: [
        { type: 'tool_result', toolCallId: 'c1', name: 'spawn_teammate', ok: true, content: blocked },
        { type: 'tool_result', toolCallId: 'c2', name: 'spawn_teammate', ok: true, content: 'Teammate mate-ok created' }
      ]
    }]);

    await expect(page.locator('.chat-tool-fold__pill--blocked')).toHaveCount(1);
    const notice = page.locator('.spawn-blocked');
    await expect(notice).toHaveCount(1);
    await expect(notice).toBeVisible();
    await expect(notice).toContainText('被审批挡住');
    await expect(notice).toContainText('sess-mate-e2e');
    await expect(notice).toContainText('apr-e2e-1');
    await expect(notice).toContainText('Ask the user to approve it on the approvals page.');
    await expect(page.getByRole('button', { name: '复制审批 id' })).toBeVisible();
  });
});

test('cron input stays in its detail dialog [AC:cron-message-details#AC-1] [AC:cron-message-details#AC-2] [AC:cron-detail-markdown#AC-1]', async ({ page }) => {
  const body = '汇总五个平台\n' + '采集资料\n'.repeat(200) + '最后一条资料\nInput sources: 只读资料\n' +
    JSON.stringify({ day: '2026-11-09', week: [{ file: 'daily.md', excerpt: '## 汇总\n\n- 已完成\n\n| 平台 | 数量 |\n| --- | --- |\n| A | 3 |' }] }) + '\n资料结束';
  await openBotTranscript(page, [
    textMessage('m0', 1, 'user', '[cron:日报] ' + body),
    textMessage('m1', 2, 'assistant', '正常的回复')
  ]);
  const feed = page.locator('#playMessages');
  await expect(feed).toContainText('正常的回复');
  await expect(feed).not.toContainText('最后一条资料', { timeout: 2000 });
  const trigger = feed.getByRole('button', { name: /日报/ });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: /日报/ });
  await expect(dialog).toContainText('汇总五个平台');
  await expect(dialog).toContainText('最后一条资料');
  await expect(dialog.locator('.chat-turn, .chat-bubble')).toHaveCount(0);
  await expect(dialog.getByRole('heading', { name: '汇总' })).toBeVisible();
  await expect(dialog.getByRole('listitem')).toContainText('已完成');
  await expect(dialog.getByRole('cell', { name: '3' })).toBeVisible();
  await expect(dialog).toContainText('2026-11-09');
  await expect(dialog).toContainText('资料结束');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test.describe('System notice cards', () => {
  test.beforeEach(async ({ page }) => showFullTranscript(page));

  test('risk cards distinguish system notices, preserve details and fit mobile in both languages [AC:risk-advisory-ui#AC-1] [AC:risk-advisory-ui#AC-2] [AC:risk-advisory-ui#AC-3]', async ({ page }) => {
    const info = '[risk-advisory]\nRisk signals detected:\n- iteration_near_limit (magnitude=2)\nChange strategy: try a different tool, smaller steps, or ask the user. Avoid repeating the failing pattern.';
    const warning = '[risk-advisory]\nRisk signals detected:\n- tool_error_streak (magnitude=3)';
    await openBotTranscript(page, [
      textMessage('info', 1, 'system', info),
      textMessage('user', 2, 'user', info),
      textMessage('warning', 3, 'system', warning),
      textMessage('unknown', 4, 'system', '[risk-advisory]\n- future_signal (magnitude=1)\n' + 'x'.repeat(300))
    ]);
    const cards = page.getByTestId('risk-advisory');
    await expect(cards).toHaveCount(3);
    await expect(cards.nth(0)).toContainText('本次执行接近迭代上限');
    await expect(cards.nth(1)).toContainText('执行异常提醒');
    await expect(cards.nth(0).locator('pre')).toBeHidden();
    await cards.nth(0).locator('summary').click();
    await expect(cards.nth(0).locator('pre')).toHaveText(info);
    await expect(page.locator('.chat-turn--user')).toContainText('[risk-advisory]');
    await expect(page.locator('.chat-turn--user').getByTestId('risk-advisory')).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await cards.nth(2).locator('summary').click();
    await expectFitsWidth(cards.nth(2));
    await reloadInEnglish(page);
    await expect(cards.nth(0)).toContainText('Run advisory');
    await expect(cards.nth(1)).toContainText('Execution warning');
    await expect(cards.nth(0)).not.toContainText(HAN);
  });

  test('summary and Jev cards are readable, collapsible, localized and mobile safe [AC:system-context-cards#AC-1] [AC:system-context-cards#AC-2] [AC:system-context-cards#AC-3] [AC:system-context-cards#AC-4]', async ({ page }) => {
    const summary = 'Goal\n- **Publish the demo**\n\nConstraints\n- Keep local settings private\n\nProgress\n- Tests pass\n\nDecisions\n- Use the existing renderer\n\nFiles\n- `demo.ts`\n\nNext steps\n1. Review the change\n\nHistory source: retained original messages 1-10.';
    const jev = '[jev-route] jev-route need_tools noul 0.77. Continue working.';
    const unfamiliar = '[jev-route] unfamiliar detail ' + 'x'.repeat(400);
    const texts = [summary, jev, '[jev-route] Achieved: jev-route done noul 0.90', unfamiliar];
    await openBotTranscript(page, [
      ...texts.map((text, i) => textMessage(`system-${i}`, i + 1, 'system', text)),
      textMessage('user-quote', 5, 'user', summary + '\n' + jev)
    ]);
    const card = page.getByTestId('system-summary-card');
    await expect(card).toHaveCount(1);
    await expect(card).toContainText('不代表当前目标的实时状态');
    for (const section of await card.locator('section').all()) await expect(section).toBeHidden();
    await card.getByText('展开摘要', { exact: true }).click();
    await expect(card.getByRole('heading', { name: '约束', exact: true })).toBeVisible();
    await expect(card.locator('section strong')).toHaveText('Publish the demo');
    await card.getByText('原始详情', { exact: true }).click();
    await expect(card.locator('pre')).toHaveText(summary);
    const jevCards = page.getByTestId('system-jev-card');
    await expect(jevCards).toHaveCount(3);
    await expect(jevCards.nth(0)).toContainText('建议继续调用工具');
    await expect(jevCards.nth(0)).toContainText('0.77');
    await expect(jevCards.nth(1)).toContainText('不等于目标已完成');
    await expect(jevCards.nth(0).locator('pre')).toBeHidden();
    await expect(page.locator('.chat-turn--user')).toHaveCount(1);
    await expect(page.locator('.chat-turn--user').locator('[data-testid$="-card"]')).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await jevCards.nth(2).locator('summary').click();
    await expect(jevCards.nth(2).locator('pre')).toHaveText(unfamiliar);
    for (const target of [card, jevCards.nth(2)]) await expectFitsWidth(target);
    await reloadInEnglish(page);
    await expect(card).toContainText('Conversation summary');
    await expect(jevCards.nth(0)).toContainText('Continue using tools');
    await expect(card).not.toContainText(HAN);
  });

  test('background receipts are system cards, including legacy user rows [AC:background-job-notice#AC-2]', async ({ page }) => {
    const text = 'Background job bg_legacy completed.\n(no output)';
    await openBotTranscript(page, [
      textMessage('legacy', 1, 'user', text, { key: 'background-job:bg_legacy' }),
      textMessage('current', 2, 'system', '[background-job] bg_current completed; finished_at=2026-11-11T02:39:28Z\n(no output)', { key: 'source:event:background-job:bg_current' }),
      textMessage('human', 3, 'user', text)
    ]);
    const cards = page.getByTestId('system-notice-card');
    await expect(cards).toHaveCount(2);
    for (const card of await cards.all()) await expect(card).toContainText('后台任务状态');
    await expect(page.locator('.chat-turn--user')).toHaveCount(1);
    await expect(page.locator('.chat-turn--user')).toContainText(text);
  });

  test('all system text has a collapsed, readable fallback and survives mobile and English [AC:system-message-ui#AC-1] [AC:system-message-ui#AC-2] [AC:system-message-ui#AC-4]', async ({ page }) => {
    const samples = [
      '[recovery] Stopped: empty_assistant',
      '[recovery-advisory] Try a smaller step.',
      '[model-fallback] A secondary model was selected.',
      '[goal] not yet met: evidence required',
      '[on-compact] Context has been summarized.',
      '[stop-hook] An extension requested another check.',
      '[bot-help] A helper returned a result.',
      '[command-hardline] A command was blocked.',
      '[explicit-shared-context] Background information.',
      '[future-marker] ' + 'long-original-'.repeat(100),
      'Unmarked extension output\n' + 'additional text '.repeat(100)
    ];
    await openBotTranscript(page, samples.map((text, i) => textMessage(`notice-${i}`, i + 1, 'system', text)));
    const cards = page.getByTestId('system-notice-card');
    await expect(cards).toHaveCount(samples.length);
    await expect(cards.nth(0)).toContainText('执行已停止');
    await expect(cards.nth(5)).toContainText('扩展通知');
    await expect(cards.nth(9)).toContainText('系统通知');
    await expect(page.locator('.chat-turn--system .chat-bubble__pre')).toHaveCount(0);
    for (const card of await cards.all()) await expect(card.locator('pre')).toBeHidden();
    await cards.nth(9).locator('summary').click();
    await expect(cards.nth(9).locator('pre')).toHaveText(samples[9]);
    await page.setViewportSize({ width: 390, height: 844 });
    for (const card of await cards.all()) await expectFitsWidth(card);
    await reloadInEnglish(page);
    await expect(cards.nth(0)).toContainText('Execution stopped');
    await expect(cards.nth(9)).toContainText('System notice');
    await expect(cards.nth(9)).not.toContainText(HAN);
  });
});
