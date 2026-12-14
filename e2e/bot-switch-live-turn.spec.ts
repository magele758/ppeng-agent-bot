import { test, expect, type APIRequestContext, type Page, type Request } from '@playwright/test';

type Bot = { id: string; name: string; canonicalSessionId: string };
async function bot(request: APIRequestContext, name: string): Promise<Bot> {
  const response = await request.post('/api/bots', { data: { name } });
  expect(response.status()).toBe(201);
  return (await response.json()).bot;
}
let pair: [Bot, Bot];
test.beforeAll(async ({ request }) => {
  pair = [await bot(request, 'Switch fixture A ' + Date.now()), await bot(request, 'Switch fixture B ' + Date.now())];
});
test.beforeEach(async ({ request }) => {
  for (const selected of pair) await request.patch(`/api/bots/${selected.id}`, { data: { hidden: false } });
});
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'wait' });
});
async function select(page: Page, selected: Bot) {
  await page.getByTestId('functional-group-ungrouped').locator(`[data-bot-id="${selected.id}"]`).getByRole('button').first().click();
  await expect(page.locator('#playTitle')).toContainText(selected.name);
}

function responseGate() {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  return { held, release };
}

async function holdNextRequest(page: Page, matcher: string | ((url: URL) => boolean)) {
  const gate = responseGate();
  let arrived!: (request: Request) => void;
  const request = new Promise<Request>(resolve => { arrived = resolve; });
  await page.route(matcher, async route => {
    arrived(route.request());
    await gate.held;
    await route.continue();
  }, { times: 1 });
  return { request, release: gate.release };
}

function boundedTranscript(bot: Bot) {
  return (url: URL) => url.pathname === `/api/sessions/${bot.canonicalSessionId}` && url.searchParams.has('messageLimit');
}

async function observeBotOwnership(page: Page, owners: Array<{ title: string; foreign: string[] }>) {
  return page.evaluateHandle((owners) => {
    const violations: Array<{ title: string; marker: string }> = [];
    const inspect = () => {
      const title = document.querySelector('#playTitle')?.textContent ?? '';
      const feed = document.querySelector('#playMessages')?.textContent ?? '';
      const owner = owners.find(candidate => title.includes(candidate.title));
      for (const marker of owner?.foreign ?? []) {
        if (feed.includes(marker)) violations.push({ title, marker });
      }
    };
    const observer = new MutationObserver(inspect);
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    inspect();
    return { observer, violations };
  }, owners);
}

test('switching Bot hides the old pending turn and ignores its late stream result [AC:bot-switch-live-turn#AC-1] [AC:bot-switch-live-turn#AC-2] [AC:bot-switch-live-turn#AC-3]', async ({ page, request }) => {
  const stamp = Date.now();
  const [a, b] = pair;
  const history = `B history ${stamp}`;
  await request.post(`/api/sessions/${b.canonicalSessionId}/messages`, { data: { message: history, autoRun: false } });
  let release!: () => void;
  let arrived!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { arrived = resolve; });
  await page.route(`**/api/sessions/${a.canonicalSessionId}/stream`, async route => {
    arrived();
    await held;
    await route.fulfill({ contentType: 'text/event-stream', body:
      `event: model\ndata: ${JSON.stringify({type: 'text_delta', delta: 'OLD STREAM ANSWER'})}\n\n` +
      `event: result\ndata: ${JSON.stringify({session: {id: a.canonicalSessionId}})}\n\n` });
  });
  try {
    await page.goto('/#/bot');
    await expect(page.getByTestId('functional-group-ungrouped')).toBeVisible();
    await select(page, a);
    const message = `A pending ${stamp}`;
    await page.locator('.play-main').getByLabel('消息内容').fill(message);
    await page.locator('.play-main').getByRole('button', {name: '发送', exact: true}).click();
    await started;
    await expect(page.locator('#playMessages')).toContainText(message);
    await select(page, b);
    await expect(page.locator('#playMessages')).toContainText(history);
    await expect(page.locator('#playMessages')).not.toContainText(message);
    const response = page.waitForResponse(`**/api/sessions/${a.canonicalSessionId}/stream`);
    release();
    await response;
    await expect(page.locator('#playTitle')).toContainText(b.name);
    await expect(page.locator('#playMessages')).toContainText(history);
    await expect(page.locator('#playMessages')).not.toContainText('OLD STREAM ANSWER');
    // A subsequent user action must still target B after the old response completes.
    const next = page.waitForRequest(`**/api/sessions/${b.canonicalSessionId}/stream`);
    await page.locator('.play-main').getByLabel('消息内容').fill(`B next ${stamp}`);
    await page.locator('.play-main').getByRole('button', {name: '发送', exact: true}).click();
    await next;
  } finally {
    release();
    await request.patch(`/api/bots/${a.id}`, {data: {hidden: true}});
    await request.patch(`/api/bots/${b.id}`, {data: {hidden: true}});
  }
});

test('switching between two running Bots follows B after its transcript loads [AC:refresh-keeps-agent-run#AC-3] [AC:bot-switch-live-turn#AC-4]', async ({ page, request }) => {
  const stamp = Date.now();
  const [a, b] = pair;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const follows = new Set<string>();
  for (const selected of [a, b]) {
    await page.route(`**/api/sessions/${selected.canonicalSessionId}?*`, async route => {
      const response = await route.fetch();
      const data = await response.json();
      data.session.status = 'running';
      await route.fulfill({ response, json: data });
    });
    await page.route(`**/api/sessions/${selected.canonicalSessionId}/stream`, async route => {
      follows.add(selected.id);
      await held;
      await route.fulfill({ contentType: 'text/event-stream', body: 'event: ready\ndata: {}\n\n' });
    });
  }
  try {
    await page.goto('/#/bot');
    await select(page, a);
    await expect.poll(() => follows.has(a.id)).toBe(true);
    await select(page, b);
    await expect.poll(() => follows.has(b.id), { timeout: 3000 }).toBe(true);
  } finally {
    release();
    await request.patch(`/api/bots/${a.id}`, { data: { hidden: true } });
    await request.patch(`/api/bots/${b.id}`, { data: { hidden: true } });
  }
});

test('late failed A transcript cannot clear the selected B conversation [AC:bot-switch-live-turn#AC-4]', async ({ page, request }) => {
  const stamp = Date.now();
  const [a, b] = pair;
  const history = `Kept B history ${stamp}`;
  await request.post(`/api/sessions/${b.canonicalSessionId}/messages`, { data: { message: history, autoRun: false } });
  let release!: () => void;
  let arrived!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { arrived = resolve; });
  await page.route(`**/api/sessions/${a.canonicalSessionId}?*`, async route => {
    arrived();
    await held;
    await route.fulfill({ status: 500, json: { error: 'delayed A load failure' } });
  });
  try {
    await page.goto('/#/bot');
    await page.getByTestId('functional-group-ungrouped').locator(`[data-bot-id="${a.id}"]`).getByRole('button').first().click();
    await started;
    await select(page, b);
    await expect(page.locator('#playMessages')).toContainText(history);
    const failed = page.waitForResponse(response => response.url().includes(`/api/sessions/${a.canonicalSessionId}?`) && response.status() === 500);
    release();
    await failed;
    await expect(page.locator('#playTitle')).toContainText(b.name);
    await expect(page.locator('#playMessages')).toContainText(history);
  } finally {
    release();
    await request.patch(`/api/bots/${a.id}`, { data: { hidden: true } });
    await request.patch(`/api/bots/${b.id}`, { data: { hidden: true } });
  }
});

test('switching from a finished Bot hides its unlanded steer before and after B loads [AC:bot-switch-live-turn#AC-5]', async ({ page, request }) => {
  const stamp = Date.now();
  const [a, b] = pair;
  const aHistory = `A history ${stamp}`;
  const aSend = `A first send ${stamp}`;
  const aAnswer = `A finished answer ${stamp}`;
  const aSteer = `A unlanded steer ${stamp}`;
  const bHistory = `B history ${stamp}`;
  const bSend = `B next send ${stamp}`;
  const persist = (bot: Bot, message: string) => request.post(`/api/sessions/${bot.canonicalSessionId}/messages`, {
    data: { message, autoRun: false }
  });
  await expect(await persist(a, aHistory)).toBeOK();
  await expect(await persist(b, bHistory)).toBeOK();

  const aStream = `**/api/sessions/${a.canonicalSessionId}/stream`;
  const steer = `**/api/sessions/${a.canonicalSessionId}/steer`;
  const finishA = responseGate();
  await page.route(aStream, async route => {
    await finishA.held;
    await route.fulfill({ contentType: 'text/event-stream', body:
      `event: model\ndata: ${JSON.stringify({ type: 'text_delta', text: aAnswer })}\n\n` +
      `event: result\ndata: ${JSON.stringify({ session: { id: a.canonicalSessionId } })}\n\n` });
  });
  await page.route(steer, route => route.fulfill({ json: { ok: true, status: 'steered' } }));
  const release = [finishA.release];
  const send = async (message: string) => {
    await page.locator('#playInput').fill(message);
    await page.locator('#btnSend').click();
  };
  const feed = page.locator('#playMessages');
  const optimistic = feed.locator('[data-feed-key="optimistic"]');
  const stop = page.locator('#btnStopChat');
  try {
    await page.goto('/#/bot');
    await select(page, a);
    await expect(feed).toContainText(aHistory);
    const ownership = await observeBotOwnership(page, [
      { title: a.name, foreign: [bHistory, bSend] },
      { title: b.name, foreign: [aHistory, aSend, aAnswer, aSteer] }
    ]);
    const aStarted = page.waitForRequest(aStream);
    await send(aSend);
    await aStarted;
    await expect(stop).toBeVisible();

    // Hold A's next bounded read while its stream is still pending, so the steer
    // landing poll can complete after B opens and starts its own send.
    const aLanding = await holdNextRequest(page, boundedTranscript(a));
    release.push(aLanding.release);
    const receipt = page.waitForResponse(steer);
    await send(aSteer);
    expect((await receipt).ok()).toBe(true);
    const aLandingRequest = await aLanding.request;
    finishA.release();
    await expect(stop).toBeHidden();
    await expect(optimistic).toContainText(aSteer);

    const bHistoryLoad = await holdNextRequest(page, boundedTranscript(b));
    release.push(bHistoryLoad.release);
    await select(page, b);
    await bHistoryLoad.request;
    await expect(feed).not.toContainText(aSteer);
    await expect(feed).not.toContainText(bHistory);
    await expect(stop).toBeHidden();
    bHistoryLoad.release();
    await expect(feed).toContainText(bHistory);
    expect(await ownership.evaluate(({ violations }) => violations)).toEqual([]);
    await expect(optimistic).toHaveCount(0);

    const bStream = await holdNextRequest(page, `**/api/sessions/${b.canonicalSessionId}/stream`);
    release.push(bStream.release);
    await send(bSend);
    expect((await bStream.request).postDataJSON().message).toBe(bSend);
    await expect(optimistic).toContainText(bSend);

    const aLateResponse = page.waitForResponse(response => response.request() === aLandingRequest);
    await expect(await persist(a, aSteer)).toBeOK();
    aLanding.release();
    expect(JSON.stringify((await (await aLateResponse).json()).messages)).toContain(aSteer);
    await expect(page.locator('#playTitle')).toContainText(b.name);
    await expect(optimistic).toContainText(bSend);
    bStream.release();
    await expect(stop).toBeHidden();
    await expect(feed).toContainText(bSend);
    const bStored = await request.get(`/api/sessions/${b.canonicalSessionId}?messageLimit=20`);
    const bMessages = JSON.stringify((await bStored.json()).messages);
    expect(bMessages).toContain(bSend);
    expect(bMessages).not.toContain(aSteer);
    expect(await ownership.evaluate(({ observer, violations }) => {
      observer.disconnect();
      return violations;
    })).toEqual([]);
  } finally {
    for (const done of release) done();
    await request.patch(`/api/bots/${a.id}`, { data: { hidden: true } });
    await request.patch(`/api/bots/${b.id}`, { data: { hidden: true } });
  }
});
