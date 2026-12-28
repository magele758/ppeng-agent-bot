import { expect, test, type Page, type Route } from '@playwright/test';

/** Live chat surfaces with a mocked stream or transcript; no model turn runs on the daemon. */

async function start(page: Page, locale = 'zh') {
  const session = { id: 'retry-e2e', title: 'retry acceptance', mode: 'chat', status: 'running', agentId: 'general', metadata: {} };
  await page.route(/\/api\/sessions\/retry-e2e(?:\?|$)/, route => route.fulfill({ json: {
    session, messages: [{ id: 'retry-user', sessionId: session.id, seq: 1, role: 'user', parts: [{ type: 'text', text: 'retry acceptance message' }] }],
  } }));
  await page.route('**/api/sessions/retry-e2e/cancel', route => route.fulfill({ json: { session: { ...session, status: 'idle' } } }));
  // The saved preference outranks localStorage, so an earlier spec's language would win.
  await page.route('**/api/user/preferences', route => route.fulfill({ json: { scope: 'retry-e2e', values: { 'lab.locale': locale } } }));
  await page.addInitScript((locale) => {
    localStorage.setItem('lab.locale', locale);
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      if (String(input).endsWith('/api/chat/stream')) {
        const stream = new ReadableStream({ start(controller) {
          (window as any).retryEmit = (event: string, data: unknown) => controller.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
          (window as any).retryEnd = () => controller.close();
        }});
        return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
      }
      return original(input, init);
    };
  }, locale);
  await page.goto('/#/chat');
  await page.locator('#playInput').fill('retry acceptance message');
  await page.locator('#btnSend').click();
  await page.waitForFunction(() => typeof (window as any).retryEmit === 'function');
  await emit(page, { session }, 'session');
}

async function emit(page: Page, data: Record<string, unknown>, event = 'model') {
  await page.evaluate(({ event, data }) => (window as any).retryEmit(event, data), { event, data });
}

const progress = { type: 'model_retry', phase: 'waiting', model: 'alpha-1', retry: 1, maxRetries: 5, requests: 1, message: 'HTTP 503', reason: 'temporary', delayMs: 8000 };

test.describe('Model retry progress', () => {
  for (const locale of ['zh', 'en']) {
    test(`retry progress counts down and switches models (${locale}) [AC:model-retry-progress#AC-6]`, async ({ page }) => {
      await page.clock.install();
      await start(page, locale);
      // Freeze the page clock so each second of the countdown is stepped, not waited for.
      await page.clock.pauseAt(Date.now() + 5_000);
      await emit(page, progress);
      const status = page.getByTestId('model-retry-progress');
      await expect(status).toContainText('alpha-1');
      await expect(status).toContainText('1/5');
      await expect(status).toContainText('HTTP 503');
      await expect(status).toContainText(locale === 'zh' ? '8 秒' : '8s');
      await page.clock.runFor(1_000);
      await expect(status).toContainText(locale === 'zh' ? '7 秒' : '7s');
      await emit(page, { ...progress, phase: 'requesting' });
      await expect(status).toContainText(locale === 'zh' ? '正在重试' : 'Retrying');
      await emit(page, { ...progress, phase: 'switching', model: 'beta-1' });
      await expect(status).toContainText('beta-1');
      await expect(status).toContainText(locale === 'zh' ? '切换' : 'Switching');
    });
  }

  test('successful retry clears progress and replaces partial text [AC:model-retry-progress#AC-8]', async ({ page }) => {
    await start(page);
    await emit(page, { type: 'text_delta', text: 'discard this partial' });
    await emit(page, progress);
    await expect(page.getByTestId('model-retry-progress')).toBeVisible();
    await emit(page, { type: 'stream_reset', reason: 'retry' });
    await emit(page, { type: 'text_delta', text: 'successful answer' });
    await emit(page, { ...progress, phase: 'recovered' });
    await expect(page.getByTestId('model-retry-progress')).toHaveCount(0);
    await expect(page.locator('#playMessages')).not.toContainText('discard this partial');
    await expect(page.locator('#playMessages')).toContainText('successful answer');
    await expect(page.locator('.chat-turn--user', { hasText: 'retry acceptance message' })).toHaveCount(1);
  });

  test('exhaustion reports total requests and preserves the user message [AC:model-retry-progress#AC-9]', async ({ page }) => {
    await start(page);
    await emit(page, progress);
    await emit(page, { ...progress, phase: 'failed', reason: 'exhausted', requests: 8, message: 'HTTP 503 unavailable' });
    await emit(page, { message: 'HTTP 503 unavailable' }, 'error');
    await expect(page.getByTestId('model-retry-progress')).toHaveCount(0);
    await expect(page.locator('.chat-turn--streaming')).toHaveCount(0);
    await expect(page.getByText(/自动重试已耗尽.*8.*HTTP 503 unavailable/)).toBeVisible();
    await expect(page.locator('#playMessages')).toContainText('retry acceptance message');
  });

  test('stop dismisses retry progress immediately [AC:model-retry-progress#AC-7]', async ({ page }) => {
    await start(page);
    await emit(page, progress);
    await expect(page.getByTestId('model-retry-progress')).toBeVisible();
    await page.locator('#btnStopChat').click();
    await expect(page.getByTestId('model-retry-progress')).toHaveCount(0, { timeout: 1000 });
    await expect(page.getByText('已停止', { exact: true })).toBeVisible({ timeout: 1000 });
  });
});

const WINDOW = 1_000_000;

interface TurnMetric {
  turn: number;
  estimatedTokens: number;
  windowTokens?: number;
  actualInputTokens?: number | null;
  sentAt: string;
}

interface ChatFixture {
  id: string;
  name: string;
  turns: TurnMetric[];
}

function pathPattern(path: string): RegExp {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`/api/${escaped}(?:\\?.*)?$`);
}

function fulfill(route: Route, body: unknown) {
  return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
}

async function mockGet(page: Page, path: string, body: unknown) {
  await page.route(pathPattern(path), (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    return fulfill(route, body);
  });
}

function botFor(chat: ChatFixture) {
  return {
    id: `${chat.id}-bot`,
    name: chat.name,
    agentId: 'general',
    canonicalSessionId: chat.id
  };
}

function sessionFor(chat: ChatFixture) {
  const bot = botFor(chat);
  return {
    id: chat.id,
    title: chat.name,
    mode: 'chat',
    status: 'idle',
    agentId: 'general',
    metadata: { botId: bot.id, canonicalBotChat: true }
  };
}

function stackBody(sessionId: string) {
  return {
    sessionId,
    blocks: [{
      id: 'live-user',
      kind: 'user',
      label: '',
      text: '下一轮还没发送',
      tokens: 10,
      chars: 7,
      pinned: false,
      disposition: 'keep'
    }],
    budget: {
      mode: 'normal',
      windowTokens: 128000,
      capTokens: 25600,
      requestTokens: 10,
      pinnedTokens: 0,
      pinnedOverBudget: false,
      wouldSummarize: false,
      wouldCompact: false,
      ratio: 0.2,
      structuredTokens: null,
      hygieneTokens: null,
      historyTokens: null,
      messageTokens: 10
    }
  };
}

function historyBody(sessionId: string, turns: TurnMetric[]) {
  const requests = turns.map((turn) => {
    const windowTokens = turn.windowTokens ?? WINDOW;
    const actual = turn.actualInputTokens === undefined ? null : turn.actualInputTokens;
    return {
      sessionId,
      turn: turn.turn,
      turnNumber: turn.turn,
      sentAt: turn.sentAt,
      sentAtLabel: turn.sentAt,
      estimatedTokens: turn.estimatedTokens,
      windowTokens,
      windowPercent: windowTokens > 0 ? (turn.estimatedTokens / windowTokens) * 100 : null,
      actualInputTokens: actual,
      upstreamInputTokens: actual
    };
  });
  return {
    sessionId,
    snapshots: turns.map((turn) => ({
      id: `${sessionId}-snap-${turn.turn}`,
      turn: turn.turn,
      createdAt: turn.sentAt,
      blocks: [{
        id: `${sessionId}-block-${turn.turn}`,
        kind: 'user',
        label: '',
        text: `turn-${turn.turn}`,
        tokens: 12,
        chars: 6,
        pinned: false,
        disposition: 'keep'
      }],
      estimatedTokens: turn.estimatedTokens,
      windowTokens: turn.windowTokens ?? WINDOW,
      actualInputTokens: turn.actualInputTokens === undefined ? null : turn.actualInputTokens,
      sentAt: turn.sentAt
    })),
    requests,
    latestRequest: requests.at(-1) ?? null
  };
}

async function installChats(page: Page, chats: ChatFixture[]) {
  await page.route('**/api/user/preferences', (route) => fulfill(route, { scope: 'metric-e2e', values: { 'lab.locale': 'zh' } }));
  await page.addInitScript(() => {
    localStorage.setItem('lab.locale', 'zh');
    localStorage.setItem('theme', 'light');
    localStorage.setItem('lab.playRailOpen', '1');
    localStorage.removeItem('lab.selectedBot');
  });
  const bots = chats.map(botFor);
  const sessions = chats.map(sessionFor);
  await mockGet(page, 'bots', { bots });
  await mockGet(page, 'bot-functional-groups', { groups: [] });
  await mockGet(page, 'bot-rooms', { rooms: [] });
  await mockGet(page, 'sessions', { sessions });
  for (const chat of chats) {
    const bot = botFor(chat);
    const session = sessionFor(chat);
    const history = historyBody(chat.id, chat.turns);
    await page.route(pathPattern(`bots/${bot.id}/open`), (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      return fulfill(route, { bot, session });
    });
    await mockGet(page, `sessions/${chat.id}`, { session, messages: [], latestAssistant: '' });
    await mockGet(page, `sessions/${chat.id}/goal`, { goal: null });
    await mockGet(page, `sessions/${chat.id}/context-stack`, stackBody(chat.id));
    await page.route(pathPattern(`sessions/${chat.id}/context-snapshots`), (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      const latestOnly = new URL(route.request().url()).searchParams.get('latestOnly') === '1';
      if (latestOnly) return fulfill(route, { sessionId: chat.id, snapshots: [], latestRequest: history.latestRequest });
      return fulfill(route, history);
    });
  }
}

async function openContext(page: Page, name: string) {
  await page.locator('.session-item__title', { hasText: name }).first().click();
  await expect(page.locator('#playInput')).toBeVisible();
  await page.getByRole('tab', { name: '上下文', exact: true }).click();
  await expect(page.getByTestId('latest-request-metric')).toBeVisible();
  await expect(page.getByRole('slider', { name: '上下文时间' })).toBeVisible();
}

async function showChat(page: Page, current: ChatFixture, other?: ChatFixture) {
  await installChats(page, other ? [other, current] : [current]);
  await page.goto('/#/bot');
  if (other) {
    await openContext(page, other.name);
    const marker = other.turns.at(-1)?.estimatedTokens.toLocaleString('zh-CN');
    if (marker) await expect(page.getByTestId('latest-request-metric')).toContainText(marker);
  }
  await openContext(page, current.name);
}

async function scrubTo(page: Page, index: number, label: string) {
  const scrub = page.getByRole('slider', { name: '上下文时间' });
  await expect(scrub).toBeEnabled();
  await scrub.evaluate((element, value) => {
    const input = element as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(input, String(value));
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, index);
  await expect(page.locator('.context-stack__replay-label')).toContainText(label);
}

function metricOf(page: Page) {
  return page.getByTestId('latest-request-metric');
}

async function expectNoPanelError(page: Page) {
  const panel = page.locator('.context-stack');
  await expect(panel).not.toContainText('读取上下文失败');
  await expect(panel).not.toContainText('回放记录读取失败');
  await expect(metricOf(page)).not.toContainText('无法读取最近请求统计');
}

const threeTurns: TurnMetric[] = [
  { turn: 1, estimatedTokens: 111000, actualInputTokens: 101000, sentAt: '2026-10-21T01:00:00.000Z' },
  { turn: 2, estimatedTokens: 222000, actualInputTokens: 202000, sentAt: '2026-10-21T02:00:00.000Z' },
  { turn: 3, estimatedTokens: 333000, actualInputTokens: 303000, sentAt: '2026-10-21T03:00:00.000Z' }
];

test.describe('Request metric follows the scrubbed turn', () => {
  test.use({ viewport: { width: 1218, height: 1104 }, contextOptions: { reducedMotion: 'reduce' } });

  test('拖到较早两轮时估算、占比、上游用量和发送时间都换成那一轮，拖回最新时恢复 [AC:request-metric-follows-turn#AC-1] [AC:request-metric-follows-turn#AC-2] [AC:request-metric-follows-turn#AC-3]', async ({ page }) => {
    await showChat(page, { id: 'metric-three', name: 'Metric Three', turns: threeTurns });
    const metric = metricOf(page);
    const upstream = metric.locator('p', { hasText: '上游输入用量' });
    await expect(metric).toContainText('333,000');

    await test.step('第 1 次', async () => {
      await scrubTo(page, 0, '第 1 次');
      await expect(metric).toContainText('第 1 次');
      await expect(metric).not.toContainText('最近一次已发送请求');
      await expect(metric).toContainText('111,000');
      await expect(metric).toContainText('11.1%');
      await expect(upstream).toContainText('101,000');
      await expect(metric.locator('time')).toHaveAttribute('dateTime', '2026-10-21T01:00:00.000Z');
      for (const other of ['222,000', '333,000', '22.2%', '33.3%', '202,000', '303,000']) {
        await expect(metric).not.toContainText(other);
      }
    });

    await test.step('第 2 次', async () => {
      await scrubTo(page, 1, '第 2 次');
      await expect(metric).toContainText('222,000');
      await expect(metric).not.toContainText('111,000');
      await expect(metric).not.toContainText('333,000');
    });

    await test.step('当前 · 最新', async () => {
      await scrubTo(page, threeTurns.length, '当前 · 最新');
      await expect(page.locator('.context-stack__replay-label')).toHaveText('当前 · 最新');
      await expect(metric).toContainText('最近一次已发送请求');
      await expect(metric).toContainText('333,000');
      await expect(metric).toContainText('33.3%');
      await expect(upstream).toContainText('303,000');
      await expect(metric.locator('time')).toHaveAttribute('dateTime', '2026-10-21T03:00:00.000Z');
      await expect(page.getByText('下一轮预览（估算）')).toBeVisible();
      await expect(metric).not.toContainText('111,000');
      await expect(metric).not.toContainText('222,000');
    });
  });

  test('没有上游用量的一轮显示未知且不借用另一轮 [AC:request-metric-follows-turn#AC-4]', async ({ page }) => {
    const turns: TurnMetric[] = [
      { turn: 1, estimatedTokens: 410000, windowTokens: 820000, actualInputTokens: null, sentAt: '2026-10-21T04:10:00.000Z' },
      { turn: 2, estimatedTokens: 420000, windowTokens: 700000, actualInputTokens: 777000, sentAt: '2026-10-21T05:20:00.000Z' }
    ];
    await showChat(page, { id: 'metric-unknown', name: 'Metric Unknown', turns });
    const metric = metricOf(page);
    await scrubTo(page, 0, '第 1 次');
    await expect(metric).toContainText('410,000');
    await expect(metric).toContainText('50.0%');
    await expect(metric.locator('p', { hasText: '上游输入用量' })).toContainText('未知');
    await expect(metric.locator('time')).toHaveAttribute('dateTime', '2026-10-21T04:10:00.000Z');
    await expect(metric).not.toContainText('777');
    await expect(metric).not.toContainText('420,000');
    await expect(metric).not.toContainText('60.0%');
  });

  test('拖动后不必刷新且停住时不跳回最近一次 [AC:request-metric-follows-turn#AC-5]', async ({ page }) => {
    await page.clock.install();
    await showChat(page, { id: 'metric-stay', name: 'Metric Stay', turns: threeTurns });
    const metric = metricOf(page);
    await expect(page.getByRole('button', { name: '刷新', exact: true })).toBeVisible();
    await scrubTo(page, 1, '第 2 次');
    await expect(metric).toContainText('222,000', { timeout: 1000 });
    await expect(metric).toContainText('22.2%');
    await expect(metric.locator('p', { hasText: '上游输入用量' })).toContainText('202,000');
    await expect(metric.locator('time')).toHaveAttribute('dateTime', '2026-10-21T02:00:00.000Z');
    // The panel re-reads the latest request every 1.5s; none of those answers may move the view.
    for (let i = 0; i < 3; i += 1) {
      const polled = page.waitForResponse((response) => response.url().includes('/metric-stay/context-snapshots?latestOnly=1'));
      await page.clock.runFor(1_500);
      await (await polled).finished();
      await expect(metric).toContainText('222,000');
      await expect(metric).not.toContainText('333,000');
      await expect(page.locator('.context-stack__replay-label')).toContainText('第 2 次');
    }
  });

  test('只有一轮时两种位置都是这一轮且不串到另一条对话 [AC:request-metric-follows-turn#AC-6]', async ({ page }) => {
    const current: ChatFixture = {
      id: 'metric-only',
      name: 'Metric Only',
      turns: [{ turn: 1, estimatedTokens: 610000, actualInputTokens: 61000, sentAt: '2026-10-21T06:00:00.000Z' }]
    };
    const other: ChatFixture = {
      id: 'metric-other',
      name: 'Metric Other',
      turns: [{ turn: 1, estimatedTokens: 980000, actualInputTokens: 98000, sentAt: '2026-10-21T09:30:00.000Z' }]
    };
    await showChat(page, current, other);
    await expectNoPanelError(page);
    const metric = metricOf(page);
    await expect(metric).toContainText('610,000');
    await expect(metric).not.toContainText('980,000');
    await expect(metric).not.toContainText('98,000');
    await scrubTo(page, 0, '第 1 次');
    await expectNoPanelError(page);
    await expect(metric).toContainText('610,000');
    await expect(metric).toContainText('61.0%');
    await expect(metric.locator('p', { hasText: '上游输入用量' })).toContainText('61,000');
    await expect(metric.locator('time')).toHaveAttribute('dateTime', '2026-10-21T06:00:00.000Z');
    await expect(metric).not.toContainText('980');
    await scrubTo(page, 1, '当前 · 最新');
    await expect(metric).toContainText('最近一次已发送请求');
    await expect(metric).toContainText('610,000');
    await expect(metric).toContainText('61.0%');
    await expect(metric.locator('p', { hasText: '上游输入用量' })).toContainText('61,000');
    await expect(metric.locator('time')).toHaveAttribute('dateTime', '2026-10-21T06:00:00.000Z');
    await expect(metric).not.toContainText('980');
  });

  test('还没有请求时等待且不显示发送时间或其他对话数字 [AC:request-metric-follows-turn#AC-7]', async ({ page }) => {
    const current: ChatFixture = { id: 'metric-empty', name: 'Metric Empty', turns: [] };
    const other: ChatFixture = {
      id: 'metric-filled',
      name: 'Metric Filled',
      turns: [{ turn: 1, estimatedTokens: 980000, actualInputTokens: 98000, sentAt: '2026-10-21T09:30:00.000Z' }]
    };
    await showChat(page, current, other);
    await expectNoPanelError(page);
    const metric = metricOf(page);
    await expect(metric).toContainText('等待请求');
    await expect(metric.locator('p', { hasText: '模型窗口占比' })).toContainText('未知');
    await expect(metric.locator('p', { hasText: '上游输入用量' })).toContainText('未知');
    await expect(metric).not.toContainText('发送时间');
    await expect(metric.locator('time')).toHaveCount(0);
    await expect(metric).not.toContainText('980');
    await expect(page.locator('.context-stack')).not.toContainText('980');
  });
});

test.describe('Lab 模型所见', () => {
  const STORED_MARKER = 'MODEL_VIEW_BASH_MARKER-';
  const STUB = '[previous: used bash — earlier tool output was omitted to save space]';

  // What the daemon puts in model-view is covered by packages/core/test/session-model-view.test.js.
  test('开模型所见见占位、关开关见原文', async ({ page }) => {
    const session = { id: 'model-view-e2e', title: 'model view acceptance', mode: 'chat', status: 'idle', agentId: 'general', metadata: {} };
    const text = (id: string, seq: number, role: string, value: string) => ({ id, seq, role, parts: [{ type: 'text', text: value }] });
    const transcript = (output: string) => [
      text('u1', 1, 'user', '跑一段长 bash dump'),
      { id: 'a1', seq: 2, role: 'assistant', parts: [{ type: 'tool_call', toolCallId: 'bash-1', name: 'bash', input: { command: 'dump' } }] },
      { id: 't1', seq: 3, role: 'tool', parts: [{ type: 'tool_result', toolCallId: 'bash-1', name: 'bash', ok: true, content: output }] },
      text('a2', 4, 'assistant', 'dump 已完成'),
      text('u2', 5, 'user', 'hello 再看一眼'),
      text('a3', 6, 'assistant', '好的')
    ];
    const stored = transcript(STORED_MARKER + 'x'.repeat(180));
    await page.route((url) => url.pathname === '/api/sessions', (route) => fulfill(route, { sessions: [session] }));
    await mockGet(page, `sessions/${session.id}`, { session, messages: stored, latestAssistant: '好的' });
    await mockGet(page, `sessions/${session.id}/model-view`, {
      stored,
      modelView: transcript(STUB),
      stats: { collapsed: 1, trimmed: 0, charsSaved: 130 },
      policy: 'after_text_assistant'
    });

    await page.route('**/api/user/preferences', (route) => fulfill(route, { scope: 'model-view-e2e', values: { 'lab.sessionBrief': '0' } }));
    await page.addInitScript(() => localStorage.setItem('lab.sessionBrief', '0'));
    await page.goto('/#/chat');
    await page.locator('.session-item__title', { hasText: session.title }).first().click();
    const feed = page.locator('#playMessages');
    const resultFold = feed.locator('.chat-tool-fold--result').first();
    const output = resultFold.locator('.chat-tool-io__block--out');
    const openFold = async () => {
      if (!(await resultFold.evaluate((el) => el instanceof HTMLDetailsElement && el.open))) {
        await resultFold.locator(':scope > summary').click();
      }
    };
    await expect(resultFold).toBeVisible();
    await openFold();
    await expect(output).toContainText(STORED_MARKER);

    await page.getByRole('button', { name: '更多', exact: true }).click();
    await page.getByLabel('模型所见').check();
    await expect(page.locator('.model-view-banner')).toContainText('仅模型视图');
    await expect(feed).toContainText('earlier tool output was omitted to save space');
    await expect(feed.locator('.chat-tool-fold__pill--model-view').first()).toBeVisible();
    await expect(output).not.toContainText(STORED_MARKER);

    await page.getByLabel('模型所见').uncheck();
    await openFold();
    await expect(output).toContainText(STORED_MARKER);
    await expect(page.locator('.model-view-banner')).toHaveCount(0);
  });

  test('目录刚返回时发送，新会话用通用助手而不是按 id 排在最前的探针', async ({ page }) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route('**/api/agents', async (route) => {
      if (route.request().method() === 'GET') await held;
      await route.continue();
    });
    const agentIds: Array<string | undefined> = [];
    await page.route('**/api/chat/stream', (route) => {
      agentIds.push((route.request().postDataJSON() as { agentId?: string }).agentId);
      return route.fulfill({ status: 503, json: { error: 'no model turn in this check' } });
    });

    await page.goto('/#/chat');
    await expect(page.locator('#panel-play')).toBeVisible();
    await page.getByLabel('消息内容').fill('目录竞态');
    await page.locator('.composer-config-summary').click();
    await expect(page.locator('#agentSelect')).toBeVisible();
    // Send in the same tick the catalog lands, before anything else can settle.
    await page.evaluate(() => {
      const select = document.getElementById('agentSelect')!;
      const obs = new MutationObserver(() => {
        obs.disconnect();
        document.getElementById('btnSend')?.click();
      });
      obs.observe(select, { childList: true, subtree: true });
    });
    release();
    await expect.poll(() => agentIds[0]).toBe('general');
  });
});
