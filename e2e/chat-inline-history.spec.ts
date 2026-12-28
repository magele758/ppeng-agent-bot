import { test, expect } from '@playwright/test';
import type { Page, Route } from '@playwright/test';
const condition = '完整目标：检查所有数据，保留原始证据，确认报告可读，然后向用户展示结论。'.repeat(5);
const settings = { maxConcurrent: 2, defaultBudgetUsd: 10, maxAttempts: 8, maxNoProgress: 3, leaseMs: 60000, preferredStrategy: 'auto' };

type ChatRouteHandler = (route: Route) => Promise<void>;

async function openChat(page: Page, viewport: { width: number; height: number }, { history, artifacts }: {
  history?: ChatRouteHandler;
  artifacts?: ChatRouteHandler;
} = {}) {
  await page.setViewportSize(viewport);
  await page.route('**/api/user/preferences', route => route.fulfill({
    json: { scope: 'history-test', values: { 'lab.debugDisplay': '1', 'lab.locale': 'zh' } }
  }));
  await page.addInitScript(() => {
    localStorage.setItem('lab.locale', 'zh');
    localStorage.setItem('lab.debugDisplay', '1');
  });
  const bots = ['a','b'].map(id=>({ id:`density-${id}`,name:`Density ${id}`,agentId:'general',canonicalSessionId:`density-session-${id}`,hidden:false }));
  const sessions = bots.map(bot=>({ id:bot.canonicalSessionId,title:bot.name,mode:'chat',status:'idle',agentId:'general',metadata:{botId:bot.id,canonicalBotChat:true,usageTotals:{inputTokens:100,outputTokens:10,totalTokens:110,requests:1},usageCostUsd:0.01} }));
  await page.route(url=>url.pathname==='/api/bots',r=>r.fulfill({json:{bots}}));
  await page.route(url=>url.pathname==='/api/sessions',r=>r.fulfill({json:{sessions}}));
  await page.route('**/api/bot-functional-groups',r=>r.fulfill({json:{groups:[]}}));
  await page.route('**/api/bot-rooms',r=>r.fulfill({json:{rooms:[]}}));
  await page.route('**/api/bot-work/default',r=>r.fulfill({json:{bot:bots[1]}}));
  for (const [i,bot] of bots.entries()) {
    const session=sessions[i];
    await page.route(url=>url.pathname===`/api/bots/${bot.id}`,r=>r.fulfill({json:{bot}}));
    await page.route(url=>url.pathname===`/api/bots/${bot.id}/open`,r=>r.fulfill({json:{bot,session}}));
    await page.route(url=>url.pathname===`/api/sessions/${session.id}`, i === 0 && history ? history : route => {
      // An exhausted feed hides retry even if the previous bot's error leaked.
      const hasMore = i === 1 && !new URL(route.request().url()).searchParams.has('beforeSeq');
      const start = hasMore ? 17 : 1;
      const messages = Array.from({length:16}, (_, n) => ({
        id:`m-${start+n}`,sessionId:session.id,seq:start+n,role:n%2?'assistant':'user',
        parts:[{type:'text',text:`聊天记录 ${start+n}`}],createdAt:new Date(1700000000000+start+n).toISOString()
      }));
      return route.fulfill({json:{session,messages,hasMore,nextCursor:hasMore ? start : null}});
    });
    await page.route(url => url.pathname === `/api/sessions/${session.id}/artifacts`,
      i === 0 && artifacts ? artifacts : route => route.fulfill({ json: { artifacts: [] } }));
    await page.route(url=>url.pathname===`/api/sessions/${session.id}/goal`,r=>r.fulfill({json:{goal:{goalId:'review',source:'bot',status:'active',condition,turnsUsed:1,maxTurns:8}}}));
    await page.route(url=>url.pathname===`/api/bots/${bot.id}/goals`,r=>r.fulfill({json:{goals:[{id:'review',title:'核对完整报告',status:'blocked',progress:'报告已保存',priority:0,evidence:[],budgetUsd:10,costUsd:0.01}],settings}}));
  }
  await page.goto('/#/bot');
  await expect(page.getByTestId('bot-detail-toggle')).toBeVisible();
  if(viewport.width<=760) await page.getByTestId('mobile-sessions-toggle').click();
  await page.locator('#sessionListMini [data-bot-id="density-a"] .list-item--session').click();
  await expect(page.locator('#playTitle')).toHaveText('Density a');
  await expect(page.locator('.goal-status-card')).toBeVisible();
  await expect(page.getByTestId('bot-goal-attention')).toBeVisible();
}


test('attachment stays inline at mobile and desktop sizes [AC:chat-inline-history#AC-1]', async ({ page }) => {
  await openChat(page, { width: 390, height: 844 });
  for (const width of [360, 390, 760, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    const composer = page.locator('.chat-composer');
    const attach = composer.locator('[aria-controls="composerAttachPanel"]');
    await expect(attach).toHaveCount(1);
    const overlap = await composer.evaluate(el => {
      const boxes = ['.chat-composer__attach', '#playInput', '#btnSend'].map(selector =>
        el.querySelector(selector)!.getBoundingClientRect());
      return Math.min(...boxes.map(box => box.bottom)) - Math.max(...boxes.map(box => box.top));
    });
    // Report every broken width without losing file chooser and overflow checks.
    expect.soft(overlap, `inline controls at ${width}px`).toBeGreaterThan(0);
    await attach.click();
    await expect(page.locator('#composerAttachPanel')).toBeVisible();
    const chooser = page.waitForEvent('filechooser');
    await page.locator('#composerAttachPanel button').first().click();
    await chooser;
    await attach.click();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
});

async function openHistory(page: Page, { shortTail = false, viewport = { width: 390, height: 844 }, artifacts }: {
  shortTail?: boolean;
  viewport?: { width: number; height: number };
  artifacts?: ChatRouteHandler;
} = {}) {
  const feed = page.locator('#playMessages');
  const status = feed.locator('.chat-feed__older');
  const row = (seq: number) => feed.getByText(`History row ${seq}`, { exact: true });
  const requests: number[] = [];
  const pending: Route[] = [];

  async function fulfillPage(route: Route, before: number) {
    const start = shortTail && before === 151 ? 149 : Math.max(1,before-50);
    await route.fulfill({json:{session:{id:'density-session-a',status:'idle',agentId:'general',metadata:{botId:'density-a',canonicalBotChat:true}},messages:Array.from({length:before-start},(_,i)=>({id:`history-${start+i}`,seq:start+i,role:'user',parts:[{type:'text',text:`History row ${start+i}`}],createdAt:new Date(1700000000000+start+i).toISOString()})),hasMore:start>1,nextCursor:start>1?start:null}});
  }

  await openChat(page, viewport, {
    artifacts,
    history: async route => {
      const cursor = new URL(route.request().url()).searchParams.get('beforeSeq');
      if (cursor === null) return fulfillPage(route, 151);
      requests.push(Number(cursor));
      pending.push(route);
    }
  });
  await expect(row(150)).toBeInViewport();

  async function top() {
    // Report the restored position before entering the top again. Otherwise the
    // browser can coalesce both scroll events and the feed never leaves the top.
    await feed.evaluate(el => {
      el.dispatchEvent(new Event('scroll', { bubbles: true }));
      el.scrollTop = 0;
      el.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
  }

  async function requestedPage(before: number) {
    // The virtual feed needs to mount the reader's anchor before the response.
    await expect.poll(() => pending.length).toBe(1);
    expect(requests.at(-1)).toBe(before);
    await expect(status).toBeVisible();
    await expect(row(before)).toBeInViewport();
    return pending.shift()!;
  }

  async function prepend(before: number) {
    await fulfillPage(await requestedPage(before), before);
    await expect(status).toHaveCount(0);
    await expect.poll(() => feed.evaluate(el => el.scrollTop)).toBeGreaterThan(100);
    await expect(row(before)).toBeInViewport();
  }

  return { feed, status, row, top, requests, requestedPage, prepend };
}

test('scroll prepends history without a button or jumping [AC:chat-inline-history#AC-2]', async ({page}) => {
  const history = await openHistory(page);
  await expect(page.getByTestId('feed-load-older')).toHaveCount(0);
  await history.top();
  await history.prepend(101);
  await history.top();
  await history.prepend(51);
  await history.top();
  await expect(history.row(1)).toBeInViewport();
  await expect(history.status).toHaveCount(0);
  expect(history.requests).toEqual([101,51]);
});

test('a delayed artifact response preserves the history reading position [AC:chat-inline-history#AC-2]', async ({ page }) => {
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  const artifact = { id: 'history-artifact', title: 'History artifact' };
  await page.addInitScript(() => localStorage.setItem('lab.playRailOpen', '1'));
  try {
    const history = await openHistory(page, {
      viewport: { width: 1280, height: 1050 },
      artifacts: async route => {
        await held;
        await route.fulfill({ json: { artifacts: [artifact] } });
      }
    });
    await page.getByRole('tab', { name: '工件' }).click();
    await history.top();
    await history.prepend(101);

    release();
    await expect(page.getByRole('link', { name: artifact.title })).toBeVisible();
    await expect(history.row(101)).toBeInViewport();
  } finally {
    release();
  }
});

test('a late model banner keeps the latest message visible until the reader scrolls up [AC:chat-inline-history#AC-2]', async ({ page }) => {
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  await page.route('**/api/model-providers', async route => {
    await held;
    await route.fulfill({ json: {
      catalog: { providers: [], defaultRef: null, updatedAt: '' },
      options: [], persisted: false,
      effective: { source: 'heuristic', defaultRef: { providerId: 'heuristic', modelId: 'heuristic' } }
    } });
  });
  try {
    const history = await openHistory(page);
    const banner = page.getByTestId('play-model-onboarding');
    const bottomGap = () => history.feed.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
    await expect(banner).toHaveCount(0);
    await history.feed.hover();
    await page.mouse.wheel(0, 600);
    await expect.poll(bottomGap).toBeLessThanOrEqual(1);

    release();
    await expect(banner).toBeVisible();
    await expect.poll(bottomGap).toBeLessThanOrEqual(1);
    await expect(history.row(150)).toBeInViewport();

    await history.top();
    await history.prepend(101);
    await banner.getByRole('button', { name: '稍后再说' }).click();
    await expect(banner).toHaveCount(0);
    await expect(history.row(101)).toBeInViewport();
  } finally {
    release();
  }
});

test('failed history offers retry without an automatic request loop [AC:chat-inline-history#AC-3]', async ({page}) => {
  const history = await openHistory(page);
  await history.top();
  const first = await history.requestedPage(101);
  await first.fulfill({status:503,json:{error:'history unavailable'}});
  const retry = page.getByTestId('feed-retry-older');
  await expect(retry).toBeVisible();
  // Another scroll while already at the failed boundary must not retry it.
  await history.feed.dispatchEvent('scroll');
  await expect(retry).toBeInViewport();
  expect(history.requests).toEqual([101]);
  await retry.click();
  await expect(retry).toHaveCount(0);
  await history.prepend(101);
  expect(history.requests).toEqual([101,101]);
});

test('a short tail fills the viewport automatically [AC:chat-inline-history#AC-2]', async ({page}) => {
  const history = await openHistory(page, { shortTail: true });
  await history.prepend(149);
  await expect(history.row(150)).toBeInViewport();
  expect(history.requests).toEqual([149]);
});

test('a late history failure does not leak into another bot [AC:chat-inline-history#AC-3]', async ({page}) => {
  const history = await openHistory(page);
  await history.top();
  const late = await history.requestedPage(101);
  await page.getByTestId('mobile-sessions-toggle').click();
  await page.locator('#sessionListMini [data-bot-id="density-b"] .list-item--session').click();
  await expect(page.locator('#playTitle')).toHaveText('Density b');
  await expect(history.feed).toContainText('聊天记录');
  await late.fulfill({status:503,json:{error:'late failure'}});
  const response = await late.request().response();
  expect(response?.status()).toBe(503);
  await response!.finished();
  await expect(history.status).toHaveCount(0);
  await expect(page.getByTestId('feed-retry-older')).toHaveCount(0);
  await expect(history.feed).toContainText('聊天记录');
});
