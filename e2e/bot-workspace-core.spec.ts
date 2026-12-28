import { test as base, expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import type { LabBot } from './helpers/bot-first-task';

type Room = { id: string; title: string };
type RoomInput = { title: string; botIds: string[]; hostBotId?: string; maxBotTurns?: number };
type Workspace = {
  botIds: Set<string>;
  roomIds: Set<string>;
  createBot: (name: string) => Promise<LabBot>;
  createRoom: (data: RoomInput) => Promise<Room>;
};

const test = base.extend<{ workspace: Workspace }>({
  workspace: async ({ request }, use) => {
    const botIds = new Set<string>();
    const roomIds = new Set<string>();
    await use({
      botIds,
      roomIds,
      async createBot(name) {
        const response = await request.post('/api/bots', { data: { name: `${name} ${crypto.randomUUID()}` } });
        expect(response.status(), await response.text()).toBe(201);
        const { bot } = (await response.json()) as { bot: LabBot };
        botIds.add(bot.id);
        return bot;
      },
      async createRoom(data) {
        const response = await request.post('/api/bot-rooms', { data });
        expect(response.status(), await response.text()).toBe(201);
        const { room } = (await response.json()) as { room: Room };
        roomIds.add(room.id);
        return room;
      },
    });
  },
});

test.afterEach(async ({ request, workspace }) => {
  for (const id of workspace.roomIds) {
    await expect.soft(await request.delete(`/api/bot-rooms/${id}`)).toBeOK();
  }
  for (const id of workspace.botIds) {
    const jobs = await request.get(`/api/cron/jobs?botId=${id}`);
    await expect.soft(jobs).toBeOK();
    if (jobs.ok()) {
      for (const job of (await jobs.json()).jobs as { id: string }[]) {
        await expect.soft(await request.delete(`/api/cron/jobs/${job.id}`)).toBeOK();
      }
    }
    await expect.soft(await request.patch(`/api/bots/${id}`, { data: { hidden: true } })).toBeOK();
  }
});

async function seedMessages(
  request: APIRequestContext,
  endpoint: string,
  messages: readonly ({ message: string; autoRun: false } | { text: string })[],
) {
  const chunkSize = 20;
  for (let i = 0; i < messages.length; i += chunkSize) {
    const results = await Promise.all(messages.slice(i, i + chunkSize).map((data) => request.post(endpoint, { data })));
    for (const response of results) await expect(response).toBeOK();
  }
}

async function switchToEnglish(page: Page) {
  await page.getByTestId('rail-foot-trigger').hover();
  const [saved] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === 'PATCH' &&
        new URL(response.url()).pathname === '/api/user/preferences' &&
        response.request().postDataJSON()?.values?.['lab.locale'] === 'en',
      { timeout: 15_000 },
    ),
    page.getByRole('button', { name: 'English', exact: true }).click(),
  ]);
  expect(saved.ok()).toBeTruthy();
  await expect(page.getByTestId('i18n-locale')).toHaveAttribute('data-locale', 'en');
}

async function restoreChinese(request: APIRequestContext) {
  await expect(await request.patch('/api/user/preferences', {
    data: { values: { 'lab.locale': 'zh' } },
  })).toBeOK();
}

async function openRoomChat(page: Page, title: string) {
  await page.goto('/#/bot');
  await page.getByRole('button', { name: `打开群聊 ${title}`, exact: true }).click();
  return page.getByTestId('play-group-chat');
}

async function openBotAutomation(page: Page, botId: string) {
  await page.goto('/#/agents/bots');
  await page.getByTestId(`bot-card-${botId}`).click();
  const detail = page.getByTestId('bot-detail');
  await detail.getByRole('tab', { name: '概览', exact: true }).click();
  return detail.locator('.bot-cron-panel');
}

async function openRoutine(panel: Locator, name: string) {
  const card = panel.getByTestId('bot-detail-routine').filter({ hasText: name });
  await card.locator(':scope > details > summary').click();
  return card;
}

async function loadRoutineRuns(card: Locator) {
  await card.getByText('任务内容与记录', { exact: true }).click();
  await card.getByRole('button', { name: '运行记录', exact: true }).click();
}

async function openRoutineOptions(panel: Locator) {
  const editor = panel.getByRole('dialog');
  await editor.getByText('高级选项', { exact: true }).click();
  return editor;
}

async function editRoutine(panel: Locator, name: string) {
  const card = await openRoutine(panel, name);
  await card.getByRole('button', { name: '修改', exact: true }).click();
  return openRoutineOptions(panel);
}

test('team work, history, rooms and software have real product entry points [AC:default-super-bot#AC-3] [AC:bot-history-memory#AC-1] [AC:bot-rooms#AC-1] [AC:bot-software-execution#AC-3]', async ({
  page,
  workspace,
}) => {
  const bot = await workspace.createBot('Workspace');
  await page.goto('/#/tasks/bots');
  await expect(page.getByTestId('bot-team-work')).toBeVisible();
  await page.goto('/#/agents/bots');
  await expect(page.getByTestId('bot-rooms')).toHaveCount(0);
  await page.getByTestId(`bot-card-${bot.id}`).click();
  await page.getByRole('tab', { name: '能力与权限', exact: true }).click();
  await expect(page.getByTestId('bot-connections')).toBeVisible();
  await page.getByRole('tab', { name: '记录', exact: true }).click();
  await expect(page.getByTestId('bot-history')).toBeVisible();
  await page.getByTestId('bot-history-query').fill('missing exact historical phrase');
  await page.getByTestId('bot-history-search').click();
  await expect(page.getByTestId('bot-history-empty')).toBeVisible();
  await page.goto('/#/bot');
  await page.locator('#btnPlayCreate').click();
  await expect(page.getByRole('menuitem', { name: '新建群聊', exact: true })).toBeVisible();
});

test('create and reopen a room with persistent membership [AC:bot-rooms#AC-1] [AC:bot-rooms#AC-4]', async ({
  page,
  request,
  workspace,
}) => {
  const bot = await workspace.createBot('Room member');
  const { bots } = await (await request.get('/api/bots')).json();
  const other = bots.find((member: { id: string }) => member.id !== bot.id);
  await page.goto('/#/bot');
  await page.locator('#btnPlayCreate').click();
  await page.getByRole('menuitem', { name: '新建群聊', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByTestId('bot-group-name').fill(`Room ${bot.id}`);
  await dialog.getByTestId(`bot-group-member-${bot.id}`).check();
  await dialog.getByTestId(`bot-group-member-${other.id}`).check();
  const createdRoom = page.waitForResponse(
    (response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/bot-rooms',
  );
  await dialog.locator('button[type=submit]').click();
  const roomResponse = await createdRoom;
  expect(roomResponse.ok()).toBeTruthy();
  workspace.roomIds.add((await roomResponse.json()).room.id);
  await page.getByRole('button', { name: `打开群聊 Room ${bot.id}`, exact: true }).click();
  const rooms = page.getByTestId('bot-rooms');
  await page.getByTestId('play-group-chat').getByRole('button', { name: '更多', exact: true }).click();
  await page.getByText('群聊设置', { exact: true }).click();
  await rooms.getByText('群聊运行状态', { exact: true }).click();
  await rooms.getByTestId('room-stop').click();
  await expect(rooms.getByTestId('room-status')).toHaveText(/已暂停/);
  await page.reload();
  await page.getByRole('button', { name: `打开群聊 Room ${bot.id}`, exact: true }).click();
  await page.getByTestId('play-group-chat').getByRole('button', { name: '更多', exact: true }).click();
  await page.getByText('群聊设置', { exact: true }).click();
  await expect(rooms.getByTestId('room-status')).toHaveText(/已暂停/);
});

test('schedule a one-time job and inspect its durable run history [AC:bot-routine-lifecycle#AC-4]', async ({
  page,
  request,
  workspace,
}) => {
  const bot = await workspace.createBot('Routine');
  const panel = await openBotAutomation(page, bot.id);
  await panel.getByTestId('routine-add').click();
  const editor = await openRoutineOptions(panel);
  const name = `Once ${bot.id}`;
  await editor.getByLabel('名称', { exact: true }).fill(name);
  await editor.getByLabel('任务内容', { exact: true }).fill('Record a deterministic scheduled task');
  await editor.getByLabel('计划类型').selectOption('once');
  const future = new Date(Date.now() + 86400000);
  const local = new Date(future.getTime() - future.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  await editor.getByLabel('执行时间').fill(local);
  await editor.getByLabel('时区', { exact: true }).fill('Asia/Shanghai');
  await editor.getByRole('button', { name: '添加定时任务', exact: true }).click();
  const card = await openRoutine(panel, name);
  const jobs = await (await request.get(`/api/cron/jobs?botId=${bot.id}`)).json();
  expect(jobs.jobs).toHaveLength(1);
  expect(jobs.jobs[0].scheduleKind).toBe('once_at');
  await loadRoutineRuns(card);
  await expect(card.getByText('暂无记录', { exact: true })).toBeVisible();
});

test('import a Bot software connection and revoke it persistently [AC:bot-software-execution#AC-3]', async ({
  page,
  request,
  workspace,
}) => {
  const bot = await workspace.createBot('Software');
  await page.goto('/#/agents/bots');
  await page.getByTestId(`bot-card-${bot.id}`).click();
  await page.getByRole('tab', { name: '能力与权限', exact: true }).click();
  const panel = page.getByTestId('bot-connections');
  await panel.getByText('高级接口导入与绑定', { exact: true }).click();
  await panel.getByLabel('连接标识').fill('e2e-weather');
  await panel.getByLabel('OpenAPI 文档（JSON）').fill(
    JSON.stringify({
      openapi: '3.0.3',
      info: { title: 'Weather', version: '1' },
      servers: [{ url: 'https://example.com' }],
      paths: {
        '/weather': {
          get: {
            operationId: 'readWeather',
            responses: { 200: { description: 'OK' } },
          },
        },
      },
    }),
  );
  await panel.getByRole('button', { name: '导入连接', exact: true }).click();
  await expect(panel.getByRole('heading', { name: 'e2e-weather' })).toBeVisible();
  await page.reload();
  await page.getByTestId(`bot-card-${bot.id}`).click();
  await page.getByRole('tab', { name: '能力与权限', exact: true }).click();
  await expect(panel.getByRole('heading', { name: 'e2e-weather' })).toBeVisible();
  await panel.getByRole('button', { name: '撤销连接', exact: true }).click();
  await expect(panel.getByRole('heading', { name: 'e2e-weather' })).toHaveCount(0);
  const result = await (await request.get(`/api/bots/${bot.id}/connections`)).json();
  expect(result.connections).toHaveLength(0);
});

test('search older original text and open surrounding history [AC:bot-history-memory#AC-1] [AC:bot-history-memory#AC-2]', async ({
  page,
  request,
  workspace,
}) => {
  const bot = await workspace.createBot('History');
  const { session } = await (await request.post(`/api/bots/${bot.id}/open`)).json();
  const endpoint = `/api/sessions/${session.id}/messages`;
  // Keep the anchor and its immediate context ahead of the bulk pages.
  await seedMessages(request, endpoint, [{ message: 'Original historical anchor 77331', autoRun: false }]);
  await seedMessages(request, endpoint, [{ message: 'Historical item 1', autoRun: false }]);
  await seedMessages(
    request,
    endpoint,
    Array.from({ length: 53 }, (_, i) => ({
      message: `Historical item ${i + 2}`,
      autoRun: false,
    })),
  );
  await page.goto('/#/agents/bots');
  await page.getByTestId(`bot-card-${bot.id}`).click();
  await page.getByRole('tab', { name: '记录', exact: true }).click();
  const panel = page.getByTestId('bot-history');
  await expect(panel.getByText('Original historical anchor 77331', { exact: false })).toHaveCount(0);
  await panel.getByRole('button', { name: '加载更早记录', exact: true }).click();
  await expect(panel.getByText(/Original historical anchor 77331/)).toBeVisible();
  await panel.getByTestId('bot-history-query').fill('Original historical anchor 77331');
  await panel.getByTestId('bot-history-search').click();
  await expect(panel.locator('article')).toHaveCount(1);
  await panel.getByRole('button', { name: '查看上下文', exact: true }).click();
  await expect(panel.getByRole('complementary', { name: '查看上下文' }).getByText('Historical item 1', { exact: true })).toBeVisible();
});

test('default Super Bot is selected and a saved alternative survives reload [AC:default-super-bot#AC-1] [AC:default-super-bot#AC-2]', async ({
  page,
  request,
  workspace,
}) => {
  const { bot: superBot } = await (await request.get('/api/bot-work/default')).json();
  const bot = await workspace.createBot('Preferred');
  await page.goto('/full');
  await page.locator('#nav-bot').click();
  const row = (id: string) => page.locator(`#sessionListMini [data-bot-id="${id}"] .list-item--session`);
  await expect(page.locator('#playTitle')).toHaveText(superBot.name);
  await expect(row(superBot.id)).toHaveClass(/\bselected\b/);
  await row(bot.id).click();
  await expect(page.locator('#playTitle')).toHaveText(bot.name);
  await page.reload();
  await expect(page.locator('#playTitle')).toHaveText(bot.name);
  await expect(row(bot.id)).toHaveClass(/\bselected\b/);
});

test('group reply is shown automatically and stays out of private chat [AC:bot-rooms#AC-2] [AC:bot-rooms#AC-3]', async ({
  page,
  request,
  workspace,
}) => {
  const bot = await workspace.createBot('Group speaker');
  const peer = await workspace.createBot('Group peer');
  const room = await workspace.createRoom({
    title: `Discussion ${bot.id}`,
    botIds: [bot.id, peer.id],
    hostBotId: bot.id,
    maxBotTurns: 2,
  });
  const panel = await openRoomChat(page, room.title);
  await panel.locator('textarea').fill(`@${bot.id} Group-only anchor 93371. Reply ready.`);
  await panel.getByRole('button', { name: '发送', exact: true }).click();
  await expect(
    panel.getByRole('log').getByRole('button', { name: `引用 ${bot.name} 的这条回复`, exact: true }),
  ).toBeVisible();
  const history = await (await request.get(`/api/sessions/${bot.canonicalSessionId}/history?query=Group-only`)).json();
  expect(history.messages).toHaveLength(0);
});

test('Bot chat opens a bounded history page and loads older messages [AC:bot-history-memory#AC-2]', async ({
  page,
  request,
  workspace,
}) => {
  const bot = await workspace.createBot('Paged chat');
  const { session } = await (await request.post(`/api/bots/${bot.id}/open`)).json();
  const endpoint = `/api/sessions/${session.id}/messages`;
  await seedMessages(request, endpoint, [{ message: 'Paged conversational item 0', autoRun: false }]);
  await seedMessages(
    request,
    endpoint,
    Array.from({ length: 54 }, (_, i) => ({
      message: `Paged conversational item ${i + 1}`,
      autoRun: false,
    })),
  );
  const modelViewRequests: string[] = [];
  const olderRequests: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/model-view')) modelViewRequests.push(request.url());
    if (new URL(request.url()).searchParams.has('beforeSeq')) olderRequests.push(request.url());
  });
  await page.goto('/#/agents/bots');
  await page.getByTestId(`bot-card-${bot.id}`).click();
  await page.getByTestId('bot-detail').getByRole('button', { name: '打开对话', exact: true }).click();
  await expect(page.locator('#playMessages').getByText('Paged conversational item 0', { exact: true })).toHaveCount(0);
  await expect(page.locator('#playMessages').getByText('Paged conversational item 54', { exact: true })).toBeVisible();
  const transcript = page.locator('#playMessages');
  // A real wheel event also reaches the history window when it is already at the top.
  await transcript.hover();
  await expect
    .poll(async () => {
      await page.mouse.wheel(0, -10_000);
      return transcript.getByText('Paged conversational item 0', { exact: true }).count();
    })
    .toBe(1);
  expect(olderRequests.length).toBeGreaterThan(0);
  expect(modelViewRequests).toHaveLength(0);
});

test('edit and delete private Bot memory while retaining its history source [AC:bot-history-memory#AC-3] [AC:bot-product-p2#AC-2]', async ({
  page,
  request,
  workspace,
}) => {
  const bot = await workspace.createBot('Memory');
  const { session } = await (await request.post(`/api/bots/${bot.id}/open`)).json();
  await request.post(`/api/sessions/${session.id}/messages`, {
    data: { message: 'Source says favorite color is green.', autoRun: false },
  });
  const { messages } = await (await request.get(`/api/sessions/${session.id}/history`)).json();
  const source = messages.find((message: { role: string }) => message.role === 'user');
  const created = await request.post('/api/memory', {
    data: {
      scope: 'user.memory',
      agentId: bot.id,
      key: 'favorite-color',
      value: 'green',
      sourceRefs: [{ sessionId: session.id, messageId: source.id, seq: source.seq }],
    },
  });
  expect(created.ok()).toBeTruthy();
  await page.goto('/#/agents/bots');
  await page.getByTestId(`bot-card-${bot.id}`).click();
  await page.getByRole('tab', { name: '记录', exact: true }).click();
  await page.getByTestId('bot-memory-settings').locator(':scope > summary').click();
  const panel = page.getByTestId('bot-memory');
  await expect(panel.locator('.memory-entry__summary')).toHaveText('green');
  await panel.locator('.memory-entry > details').first().locator('summary').first().click();
  await expect(panel).toContainText('适用范围：用户长期记忆');
  await expect(panel).toContainText('更新时间：');
  await panel.getByTestId('memory-sources').locator('summary').click();
  await panel.getByRole('button', { name: /记忆来源/ }).click();
  await expect(panel.getByText(/Source says favorite color is green/)).toBeVisible();
  await panel.getByRole('button', { name: '修改', exact: true }).click();
  await panel.getByRole('textbox').fill('blue');
  await panel.getByRole('button', { name: '保存', exact: true }).click();
  await expect(panel.locator('.memory-entry__summary')).toHaveText('blue');
  await panel.getByText('查看变更记录', { exact: true }).click();
  await expect(panel.getByText('green', { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: '移除', exact: true }).click();
  await expect(panel.getByText('暂无记录', { exact: true })).toBeVisible();
  const original = await (await request.get(`/api/sessions/${session.id}/history?query=favorite`)).json();
  expect(original.messages.length).toBeGreaterThan(0);
});

test('due one-time work reaches a completed run and its result is inspectable [AC:bot-routine-main-session#AC-1] [AC:bot-routine-lifecycle#AC-3]', async ({
  page,
  request,
  workspace,
}) => {
  const bot = await workspace.createBot('Due routine');
  const created = await request.post('/api/cron/jobs', {
    data: {
      botId: bot.id,
      name: `Due ${bot.id}`,
      prompt: 'Reply ready.',
      onceAt: new Date(Date.now() + 500).toISOString(),
      timezone: 'Asia/Shanghai',
      missedPolicy: 'coalesce',
    },
  });
  expect(created.ok()).toBeTruthy();
  const { job } = await created.json();
  await expect
    .poll(
      async () => {
        const { runs } = await (await request.get(`/api/cron/jobs/${job.id}/runs`)).json();
        return runs[0]?.status;
      },
      { timeout: 30000 },
    )
    .toBe('completed');
  const panel = await openBotAutomation(page, bot.id);
  const card = await openRoutine(panel, job.name);
  await loadRoutineRuns(card);
  await expect(card.getByText('已完成', { exact: true })).toBeVisible();
  await card.getByRole('button', { name: '详情', exact: true }).click();
  await expect(card.locator('pre')).toContainText('completed');
  const { runs } = await (await request.get(`/api/cron/jobs/${job.id}/runs`)).json();
  expect(runs[0].sessionId).toBe(bot.canonicalSessionId);
  expect(runs[0].result).toBeTruthy();
});

for (const routing of ['everyone', 'text-mention'] as const) {
  test(`Room routes ${routing} without selecting the mention list [AC:bot-rooms#AC-2]`, async ({
    page,
    request,
    workspace,
  }) => {
    const suffix = Date.now();
    const host = await workspace.createBot(`Host ${routing}`);
    const member = await workspace.createBot(`Member ${routing}`);
    const room = await workspace.createRoom({
      title: `Routing ${routing} ${suffix}`,
      botIds: [host.id, member.id],
      hostBotId: host.id,
    });
    const panel = await openRoomChat(page, room.title);
    await panel.locator('textarea').fill(routing === 'everyone' ? 'Reply ready.' : `@${member.id} Reply ready.`);
    const sent = page.waitForRequest(
      (req) => req.method() === 'POST' && req.url().endsWith(`/api/bot-rooms/${room.id}/messages`),
    );
    await panel.getByRole('button', { name: '发送', exact: true }).click();
    expect((await sent).postDataJSON()).not.toHaveProperty('mentions');
    const log = panel.getByRole('log');
    if (routing === 'everyone') {
      await expect(log.getByRole('button', { name: `引用 ${host.name} 的这条回复`, exact: true })).toHaveCount(0);
      await expect(log.getByRole('button', { name: `引用 ${member.name} 的这条回复`, exact: true })).toHaveCount(0);
    } else {
      await expect(log.getByRole('button', { name: `引用 ${member.name} 的这条回复`, exact: true })).toBeVisible({
        timeout: 30000,
      });
    }
    await expect
      .poll(
        async () => {
          const { turns } = await (await request.get(`/api/bot-rooms/${room.id}/turns`)).json();
          return turns[0]?.botIds;
        },
        { timeout: 30000 },
      )
      .toEqual(routing === 'everyone' ? [] : [member.id]);
    if (routing === 'text-mention') {
      const { turns } = await (await request.get(`/api/bot-rooms/${room.id}/turns`)).json();
      expect(turns[0].mentionedBotIds).toEqual([member.id]);
    }
  });
}

test('editing a routine can remove its existing precheck [AC:bot-routine-lifecycle#AC-4]', async ({
  page,
  request,
  workspace,
}) => {
  const bot = await workspace.createBot('Clear Precheck');
  const { job } = await (
    await request.post('/api/cron/jobs', {
      data: {
        botId: bot.id,
        name: `Clear existing precheck ${Date.now()}`,
        prompt: 'Reply ready.',
        onceAt: new Date(Date.now() + 86400000).toISOString(),
        timezone: 'UTC',
        missedPolicy: 'coalesce',
        precheck: { kind: 'predicate', source: '{"wakeAgent":false}' },
      },
    })
  ).json();
  const panel = await openBotAutomation(page, bot.id);
  const editor = await editRoutine(panel, job.name);
  await expect(editor.getByRole('combobox', { name: '预检', exact: true })).toHaveValue('predicate');
  await editor.getByRole('combobox', { name: '预检', exact: true }).selectOption('none');
  await editor.locator('button[type=submit]').click();
  await expect
    .poll(async () => {
      const { jobs } = await (await request.get(`/api/cron/jobs?botId=${bot.id}`)).json();
      return jobs.find((record: { id: string }) => record.id === job.id)?.metadata.precheck ?? null;
    })
    .toBeNull();
  await page.reload();
  const reopened = await editRoutine(await openBotAutomation(page, bot.id), job.name);
  await expect(reopened.getByRole('combobox', { name: '预检', exact: true })).toHaveValue('none');
});

test('Room polling preserves access to messages across a missed page [AC:bot-rooms#AC-6]', async ({
  page,
  request,
  workspace,
}) => {
  const bot = await workspace.createBot('Room Gap');
  const peer = await workspace.createBot('Room Gap Peer');
  const room = await workspace.createRoom({
    title: `Gap ${bot.id} ${Date.now()}`,
    botIds: [bot.id, peer.id],
    hostBotId: bot.id,
  });
  // Pause so the burst stays user rows. A speaking member would insert replies and push item 1 past one older page.
  expect((await request.post(`/api/bot-rooms/${room.id}/stop`)).ok()).toBeTruthy();
  await request.post(`/api/bot-rooms/${room.id}/messages`, { data: { text: 'Room gap initial' } });
  const panel = await openRoomChat(page, room.title);
  await expect(panel.getByRole('log')).toContainText('Room gap initial');
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**/api/bot-rooms/${room.id}/messages?limit=50`, async (route) => {
    await held;
    await route.continue();
  });
  try {
    await seedMessages(
      request,
      `/api/bot-rooms/${room.id}/messages`,
      Array.from({ length: 100 }, (_, i) => ({
        text: `Room gap item ${i + 1}`,
      })),
    );
  } finally {
    release();
  }
  await expect(panel.getByRole('log')).toContainText('Room gap item 100', { timeout: 30000 });
  await expect(panel.getByRole('log').getByText('Room gap item 1', { exact: true })).toHaveCount(0);
  const older = panel.getByRole('button', { name: '更早的消息', exact: true });
  await expect.poll(async () => older.count(), { timeout: 30000 }).toBeGreaterThan(0);
  await older.click();
  await expect(panel.getByRole('log').getByText('Room gap item 1', { exact: true })).toBeVisible({ timeout: 30000 });
});

test('switching Rooms clears the previous room draft and textual mentions without exposing retired attachment controls [AC:bot-rooms#AC-3]', async ({
  page,
  workspace,
}) => {
  const peer = await workspace.createBot('Scope Peer');
  const rooms = [];
  for (const suffix of ['A', 'B']) {
    const bot = await workspace.createBot(`Scope ${suffix}`);
    const room = await workspace.createRoom({
      title: `Scope ${bot.id} ${Date.now()}`,
      botIds: [bot.id, peer.id],
      hostBotId: bot.id,
    });
    rooms.push({ bot, room });
  }
  const panel = await openRoomChat(page, rooms[0].room.title);
  await panel.locator('textarea').fill(`@${rooms[0].bot.id} Draft for room A only`);
  await expect(panel.getByLabel('附件引用（逗号分隔）')).toHaveCount(0);
  await page.getByRole('button', { name: `打开群聊 ${rooms[1].room.title}`, exact: true }).click();
  await expect(panel.locator('textarea')).toHaveValue('');
  await expect(panel.getByRole('listbox', { name: '选择要 @ 的成员' })).toHaveCount(0);
  await expect(panel.getByLabel('附件引用（逗号分隔）')).toHaveCount(0);
  await panel.locator('textarea').fill(`@${rooms[1].bot.id} Reply ready.`);
  await panel.getByRole('button', { name: '发送', exact: true }).click();
  await expect(
    panel.getByRole('log').getByRole('button', { name: `引用 ${rooms[1].bot.name} 的这条回复`, exact: true }),
  ).toBeVisible({ timeout: 30000 });
});

test('guided HTTP binding persists and reports an unsuccessful check honestly [AC:bot-product-p1#AC-3] [AC:bot-product-p1#AC-5] [AC:bot-product-p1#AC-6] [AC:bot-product-p1#AC-8]', async ({
  page,
  request,
  workspace,
}) => {
  const bot = await workspace.createBot('Guided connection');
  await page.route(`**/api/bots/${bot.id}/connections/guided-http/probe`, (route) =>
    route.fulfill({
      json: {
        connection: {
          connectorId: 'guided-http',
          health: 'unavailable',
          healthReason: 'authorization_required',
          lastProbeAt: new Date().toISOString(),
          tools: [],
        },
      },
    }),
  );
  await page.goto(`/#/agents/bots?bot=${encodeURIComponent(bot.id)}&focus=connections`);
  await page.getByText('添加软件连接', { exact: true }).click();
  const wizard = page.getByTestId('bot-connection-wizard');
  await wizard.getByLabel('连接名称', { exact: true }).fill('guided-http');
  await wizard.getByLabel('操作名称', { exact: true }).fill('guided_http_read');
  await wizard.getByLabel('能完成的任务', { exact: true }).fill('Read project status');
  await wizard.getByLabel('服务地址', { exact: true }).fill('https://example.com/status');
  await wizard.getByRole('button', { name: '保存连接', exact: true }).click();
  const row = page
    .getByTestId('bot-connections')
    .locator('article')
    .filter({ has: page.getByRole('heading', { name: 'guided-http', exact: true }) });
  await expect(row).toContainText('Read project status');
  await expect(row).toContainText('已配置');
  await expect(row).toContainText('读取信息（GET）');
  await expect(row).toContainText('尚未验证');
  await row.getByRole('button', { name: '检查连接', exact: true }).click();
  await expect(page.getByTestId('bot-connections')).toContainText('连接验证未通过');
  await page.reload();
  await expect(row).toContainText('Read project status');
  await page.getByText('添加软件连接', { exact: true }).click();
  try {
    await switchToEnglish(page);
    await expect(wizard.getByRole('button', { name: 'Save connection', exact: true })).toBeVisible();
  } finally {
    await restoreChinese(request);
  }
});

test('first delivery can be revised with a persistent source version [AC:default-super-bot#AC-5] [AC:default-super-bot#AC-8] [AC:bot-product-p1#AC-7] [AC:bot-product-p2#AC-1]', async ({
  page,
  request,
  workspace,
}) => {
  const bot = await workspace.createBot('First delivery');
  await page.goto('/#/tasks/bots');
  const panel = page.getByTestId('bot-team-work');
  await panel.getByLabel('执行 Bot', { exact: true }).selectOption(bot.id);
  await panel.getByLabel('工作内容', { exact: true }).fill('Reply ready.');
  await panel.getByRole('button', { name: '分派任务', exact: true }).click();
  let taskId = '';
  await expect
    .poll(async () => {
      const { tasks } = await (await request.get('/api/bot-work/tasks')).json();
      const task = tasks.find((row: { targetBotId: string }) => row.targetBotId === bot.id);
      taskId = task?.id ?? '';
      return task?.status;
    })
    .toBe('completed');
  const { task } = await (await request.get(`/api/bot-work/tasks/${taskId}`)).json();
  expect(task.delivery.report).toBeTruthy();
  await panel.getByTestId('bot-work-history-toggle').click();
  await panel.getByRole('button', { name: '刷新', exact: true }).click();
  await panel
    .locator('article')
    .filter({ hasText: bot.name })
    .getByRole('button', { name: '详情', exact: true })
    .click();
  const delivery = panel.getByTestId('bot-task-delivery');
  await expect(delivery.locator('.markdown-body')).toHaveText(task.delivery.report);
  await expect(delivery).toContainText('目标尚未验证');
  await expect(delivery.getByRole('link', { name: '导出报告', exact: true })).toBeVisible();
  await expect(
    panel.getByRole('complementary').locator(':scope > p').getByText('已完成', { exact: true }),
  ).toBeVisible();
  await delivery.getByRole('button', { name: '基于此版本继续修改', exact: true }).click();
  await expect(panel).toContainText(`将沿用任务 ${taskId}`);
  await panel.getByLabel('工作内容', { exact: true }).fill('Add a short conclusion.');
  const revised = page.waitForResponse(
    (response) => response.request().method() === 'POST' && response.url().endsWith('/api/bot-work/tasks'),
  );
  await panel.getByRole('button', { name: '分派任务', exact: true }).click();
  const created = (await (await revised).json()).task;
  const latest = await (await request.get(`/api/bot-work/tasks/${created.id}`)).json();
  expect(latest.task.sourceDelivery).toEqual({ taskId, attempt: task.delivery.attempt });
  const original = await (await request.get(`/api/bot-work/tasks/${taskId}`)).json();
  expect(original.task.delivery).toEqual(task.delivery);
});

test('separate guided connections never overwrite each other’s saved credential [AC:bot-product-p1#AC-6]', async ({
  page,
  workspace,
}) => {
  const bot = await workspace.createBot('Credential isolation');
  const secretPaths: string[] = [];
  await page.route('**/api/secrets/*', (route) => {
    secretPaths.push(new URL(route.request().url()).pathname);
    return route.fulfill({ json: { ok: true } });
  });
  await page.route(`**/api/bots/${bot.id}/connections/*`, (route) =>
    route.request().method() === 'PUT' ? route.fulfill({ json: { connection: {} } }) : route.continue(),
  );
  await page.goto(`/#/agents/bots?bot=${bot.id}&focus=connections`);
  await page.getByText('添加软件连接', { exact: true }).click();
  const wizard = page.getByTestId('bot-connection-wizard');
  for (const name of ['first', 'second']) {
    await wizard.getByLabel('连接名称', { exact: true }).fill(name);
    await wizard.getByLabel('操作名称', { exact: true }).fill(`${name}_read`);
    await wizard.getByLabel('能完成的任务', { exact: true }).fill('Read status');
    await wizard.getByLabel('服务地址', { exact: true }).fill('https://example.com/status');
    await wizard.getByLabel('访问密钥（可选，仅保存不回显）', { exact: true }).fill(`test-only-${name}`);
    await wizard.getByRole('button', { name: '保存连接', exact: true }).click();
    await expect(wizard.getByLabel('访问密钥（可选，仅保存不回显）', { exact: true })).toHaveValue('');
  }
  expect(secretPaths).toHaveLength(2);
  expect(secretPaths[0]).not.toBe(secretPaths[1]);
});

test('OpenAPI file form grants only selected read scope without hand-written tool definitions [AC:bot-product-p1#AC-3] [AC:bot-product-p1#AC-5]', async ({
  page,
  request,
  workspace,
}) => {
  const bot = await workspace.createBot('File connection');
  await page.goto(`/#/agents/bots?bot=${bot.id}&focus=connections`);
  await page.getByText('添加软件连接', { exact: true }).click();
  const wizard = page.getByTestId('bot-connection-wizard');
  await wizard.getByLabel('连接方式', { exact: true }).selectOption('openapi');
  await wizard.getByLabel('连接名称', { exact: true }).fill('file-api');
  await wizard.getByLabel('选择接口说明文件', { exact: true }).setInputFiles({
    name: 'api.json',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({
        openapi: '3.0.0',
        servers: [{ url: 'https://example.com' }],
        paths: {
          '/status': { get: { operationId: 'file_read', summary: 'Read status' } },
          '/update': { post: { operationId: 'file_write', summary: 'Update status' } },
        },
      }),
    ),
  });
  await wizard.getByRole('button', { name: '保存连接', exact: true }).click();
  const row = page
    .getByTestId('bot-connections')
    .locator('article')
    .filter({ has: page.getByRole('heading', { name: 'file-api', exact: true }) });
  await expect(row).toContainText('Read status');
  await expect(row).not.toContainText('Update status');
  const { connections } = await (await request.get(`/api/bots/${bot.id}/connections`)).json();
  expect(connections[0].tools.map((tool: { name: string }) => tool.name)).toEqual(['file_read']);
});

test('completed task becomes a persisted routine with inputs, destination, timezone and notification rules [AC:bot-product-p2#AC-7]', async ({
  page,
  request,
  workspace,
}) => {
  const bot = await workspace.createBot('Routine source');
  const { task } = await (
    await request.post('/api/bot-work/tasks', { data: { targetBotId: bot.id, input: 'Summarize project progress' } })
  ).json();
  await expect
    .poll(async () => (await (await request.get(`/api/bot-work/tasks/${task.id}`)).json()).task.status)
    .toBe('completed');
  const peer = await workspace.createBot('Routine peer');
  const room = await workspace.createRoom({
    title: 'Report destination',
    botIds: [bot.id, peer.id],
    hostBotId: bot.id,
  });
  await page.goto('/#/tasks/bots');
  const panel = page.getByTestId('bot-team-work');
  const open = async () => {
    await panel
      .locator('article')
      .filter({ hasText: bot.name })
      .getByRole('button', { name: '详情', exact: true })
      .click();
    await panel.getByRole('button', { name: '保存为例行任务', exact: true }).click();
  };
  await open();
  const routine = panel.locator('.bot-cron-panel');
  const editor = await openRoutineOptions(routine);
  await expect(editor.getByLabel('任务内容', { exact: true })).toHaveValue('Summarize project progress');
  await editor.getByLabel('名称', { exact: true }).fill('Reusable report');
  await editor.getByLabel('输入来源', { exact: true }).fill('Project changelog');
  await editor.getByLabel('输出位置', { exact: true }).selectOption(room.id);
  await editor.getByLabel('时区', { exact: true }).fill('Asia/Shanghai');
  await editor.getByLabel('仅结果变化时通知', { exact: true }).check();
  await editor.getByLabel('连续失败多少次后提醒', { exact: true }).fill('3');
  await editor.getByLabel('报告发送前由我审批', { exact: true }).check();
  await editor.getByRole('button', { name: '添加定时任务', exact: true }).click();
  await expect(routine.locator('article').filter({ hasText: 'Reusable report' })).toBeVisible();
  const { jobs } = await (await request.get(`/api/cron/jobs?botId=${bot.id}`)).json();
  expect(jobs[0].metadata.sourceDelivery).toEqual({ taskId: task.id, attempt: 1 });
  expect(jobs[0].metadata.roomId).toBe(room.id);
  await page.reload();
  const reopened = await editRoutine(await openBotAutomation(page, bot.id), 'Reusable report');
  await expect(reopened.getByLabel('输入来源', { exact: true })).toHaveValue('Project changelog');
  await expect(reopened.getByLabel('输出位置', { exact: true })).toHaveValue(room.id);
  await expect(reopened.getByLabel('时区', { exact: true })).toHaveValue('Asia/Shanghai');
  await expect(reopened.getByLabel('仅结果变化时通知', { exact: true })).toBeChecked();
  await expect(reopened.getByLabel('连续失败多少次后提醒', { exact: true })).toHaveValue('3');
  await expect(reopened.getByLabel('报告发送前由我审批', { exact: true })).toBeChecked();
});

test('delegated members appear under one goal with collected deliveries [AC:bot-product-p2#AC-5]', async ({
  page,
  request,
  workspace,
}) => {
  const boss = await workspace.createBot('Coordinator');
  const worker = await workspace.createBot('Member');
  const goal = `Unified launch report ${crypto.randomUUID()}`;
  const root = (
    await (await request.post('/api/bot-work/tasks', { data: { targetBotId: boss.id, input: goal } })).json()
  ).task;
  await expect
    .poll(async () => (await (await request.get(`/api/bot-work/tasks/${root.id}`)).json()).task.status)
    .toBe('completed');
  const child = (
    await (
      await request.post('/api/bot-work/tasks', {
        data: { requesterBotId: boss.id, targetBotId: worker.id, parentTaskId: root.id, input: 'Verify release notes' },
      })
    ).json()
  ).task;
  await expect
    .poll(async () => (await (await request.get(`/api/bot-work/tasks/${child.id}`)).json()).task.status)
    .toBe('completed');
  await page.goto('/#/tasks/bots');
  const group = page.getByTestId('collaboration-summary').filter({ hasText: goal });
  await expect(group).toContainText('已完成 2 / 2 项');
  await expect(group).toContainText('汇总交付');
  await group.getByText('展开成员工作与恢复操作', { exact: true }).click();
  await expect(group.getByRole('button', { name: '详情', exact: true })).toHaveCount(2);
});

test('blocked collaboration exposes partial output and only retries the affected member [AC:bot-product-p2#AC-6]', async ({
  page,
}) => {
  let recovered = false;
  const retried: string[] = [];
  const good = {
    id: 'done',
    targetBotId: 'writer',
    input: 'Write report',
    status: 'completed',
    result: 'Report already delivered',
  };
  const bad = () => ({
    id: 'broken',
    targetBotId: 'reviewer',
    input: 'Verify report',
    status: recovered ? 'completed' : 'failed',
    failureReason: recovered ? undefined : 'Connection unavailable',
  });
  await page.route('**/api/bot-work/tasks?*', (route) =>
    route.fulfill({
      json: {
        tasks: [good, bad()],
        activeTasks: [],
        historyTasks: [good, bad()],
        collaborations: [
          {
            id: 'group',
            goal: 'Deliver verified report',
            status: recovered ? 'completed' : 'blocked',
            completed: recovered ? 2 : 1,
            total: 2,
            members: [good, bad()],
            blockers: recovered ? [] : [bad()],
            deliveries: [good],
          },
        ],
      },
    }),
  );
  await page.route('**/api/bot-work/tasks/broken', (route) => route.fulfill({ json: { task: bad() } }));
  await page.route('**/api/bot-work/tasks/*/retry', (route) => {
    retried.push(route.request().url().split('/').at(-2)!);
    recovered = true;
    return route.fulfill({ json: { task: bad() } });
  });
  await page.goto('/#/tasks/bots');
  const group = page.getByTestId('collaboration-summary');
  await expect(group).toContainText('部分工作受阻');
  await expect(group).toContainText('Connection unavailable');
  await expect(group).toContainText('Report already delivered');
  await group.getByText('展开成员工作与恢复操作', { exact: true }).click();
  await group
    .locator('article')
    .filter({ hasText: 'Verify report' })
    .getByRole('button', { name: '详情', exact: true })
    .click();
  await page.getByTestId('bot-team-work').locator('aside').getByRole('button', { name: '重试', exact: true }).click();
  await expect(group).toContainText('已完成 2 / 2 项');
  expect(retried).toEqual(['broken']);
});

test('routine report can be reviewed and approved without re-executing the task [AC:bot-product-p2#AC-7]', async ({
  page,
  request,
  workspace,
}) => {
  const bot = await workspace.createBot('Publish report');
  const peer = await workspace.createBot('Publish peer');
  const room = await workspace.createRoom({
    title: 'Approved report destination',
    botIds: [bot.id, peer.id],
    hostBotId: bot.id,
  });
  const { job } = await (
    await request.post('/api/cron/jobs', {
      data: {
        botId: bot.id,
        name: 'Review publication',
        prompt: 'Reply with a report',
        onceAt: new Date(Date.now() + 1000).toISOString(),
        roomId: room.id,
        deliveryPolicy: {
          inputSources: 'Current project',
          changesOnly: true,
          failureThreshold: 2,
          approvalBeforeSend: true,
        },
      },
    })
  ).json();
  let runId = '';
  await expect
    .poll(
      async () => {
        const { runs } = await (await request.get(`/api/cron/jobs/${job.id}/runs`)).json();
        runId = runs[0]?.id ?? '';
        return runs[0]?.publication;
      },
      { timeout: 20000 },
    )
    .toBe('pending');
  expect((await (await request.get(`/api/bot-rooms/${room.id}/messages`)).json()).messages).toHaveLength(0);
  const panel = await openBotAutomation(page, bot.id);
  const card = await openRoutine(panel, job.name);
  await loadRoutineRuns(card);
  await expect(card).toContainText('报告待发送');
  await card.getByRole('button', { name: '批准发送此报告', exact: true }).click();
  await expect
    .poll(async () => (await (await request.get(`/api/bot-rooms/${room.id}/messages`)).json()).messages.length)
    .toBe(1);
  const { run } = await (await request.get(`/api/cron/runs/${runId}`)).json();
  expect(run.attempt).toBe(1);
  expect(run.publication).toBe('approved');
});

async function acceptRoomWork(request: APIRequestContext, workspace: Workspace) {
  const coordinator = await workspace.createBot('Coordinator');
  const worker = await workspace.createBot('Worker');
  const room = await workspace.createRoom({
    title: `Work-${crypto.randomUUID()}`,
    botIds: [coordinator.id, worker.id],
    maxBotTurns: 1,
  });
  await expect(
    await request.patch(`/api/bot-rooms/${room.id}`, {
      data: { replyMode: 'task-collaboration' },
    }),
  ).toBeOK();
  const accepted = await request.post(`/api/bot-rooms/${room.id}/messages`, {
    data: { text: '请开发一个本地验收接口。', mentions: [worker.id], idempotencyKey: 'ui-work' },
  });
  await expect(accepted).toBeOK();
  const { turn } = await accepted.json();
  expect(turn.workRef.goalId).toBeTruthy();
  expect(turn.workRef.botId).toBe(worker.id);
  return { room, worker, goalId: turn.workRef.goalId as string };
}

test('group acceptance is localized and opens the original Bot work [AC:bot-room-work-continuity#AC-6]', async ({
  page,
  request,
  workspace,
}) => {
  const { room, worker } = await acceptRoomWork(request, workspace);
  await openRoomChat(page, room.title);
  const receipt = page.getByTestId('room-work-receipt').filter({ hasText: '已接收工作' });
  await expect(receipt).toBeVisible();
  await expect(receipt).toContainText('讨论结束不代表工作已交付');

  try {
    await switchToEnglish(page);
    const english = page.getByTestId('room-work-receipt').filter({ hasText: 'Work accepted' });
    await expect(english).toBeVisible();
    await expect(english).toContainText('Ending the discussion does not mean delivery is complete');
    await english.getByRole('button', { name: 'Open original work', exact: true }).click();
    await expect(page.locator(`#sessionListMini [data-bot-id="${worker.id}"]`)).toBeVisible();
    await expect(page.getByTestId('play-group-chat')).not.toBeVisible();
  } finally {
    await restoreChinese(request);
  }
});

test('quote survives send and reload through the real chat API [AC:bot-reply-quote#AC-1] [AC:bot-reply-quote#AC-5]', async ({
  page,
  request,
  workspace,
}) => {
  const bot = await workspace.createBot('Quote');
  const sessionPath = `/api/sessions/${bot.canonicalSessionId}`;
  await expect(
    await request.post(`${sessionPath}/messages`, {
      data: { message: 'Reply with a short greeting.', autoRun: false },
    }),
  ).toBeOK();
  // Use the synchronous API to create a genuine assistant source for the quote.
  const reply = await request.post(`${sessionPath}/run`);
  await expect(reply).toBeOK();
  const source = (await reply.json()).messages.findLast((message: { role: string }) => message.role === 'assistant');
  expect(source?.id).toBeTruthy();

  await page.goto('/#/bot');
  await page.locator(`#sessionListMini [data-bot-id="${bot.id}"] .list-item--session`).click();
  const box = page.locator('#playMessages');
  const quote = box.getByTestId('reply-quote-start').last();
  await expect(quote).toBeVisible();
  await quote.click();
  await expect(page.getByTestId('composer-reply-quote')).toBeVisible();
  const content = `quoted question ${crypto.randomUUID()}`;
  await page.getByLabel('消息内容').fill(content);
  const sent = page.waitForRequest(
    (req) =>
      req.method() === 'POST' &&
      /\/api\/(chat\/stream|sessions\/[^/]+\/(messages|stream))/.test(new URL(req.url()).pathname),
  );
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const replyTo = (await sent).postDataJSON().replyTo;
  expect(replyTo.messageId).toBe(source.id);
  await expect(box.getByTestId('message-reply-quote').last()).toContainText(replyTo.excerpt);
  await expect(box.locator('.chat-turn--streaming')).toHaveCount(0, { timeout: 60_000 });
  await page.reload();
  await expect(box).toContainText(content);
  await expect(box.getByTestId('message-reply-quote').last()).toContainText(replyTo.excerpt);
});

test('Lab saves and reloads an original-work watcher [AC:bot-linked-watchers#AC-6]', async ({
  page,
  request,
  workspace,
}) => {
  // A Room handoff persists the Bot goal as part of the message admission.
  const { worker, goalId } = await acceptRoomWork(request, workspace);
  const panel = await openBotAutomation(page, worker.id);
  await panel.getByTestId('routine-add').click();
  const editor = await openRoutineOptions(panel);
  await editor.getByPlaceholder('例如：晨报').fill('Linked original work');
  await editor.getByLabel('任务内容', { exact: true }).fill('Check current authorized work');
  await editor.getByLabel('原工作目标', { exact: true }).selectOption(goalId);
  await editor.getByLabel('当前 SOP 技能名或 ID（可选）', { exact: true }).fill('current-delivery-sop');
  await editor.getByRole('button', { name: '添加定时任务', exact: true }).click();
  await expect(editor).toBeHidden();
  const jobs = await request.get(`/api/cron/jobs?botId=${worker.id}`);
  await expect(jobs).toBeOK();
  const job = (await jobs.json()).jobs.find((entry: { name: string }) => entry.name === 'Linked original work');
  expect(job?.metadata.workLink).toEqual({ goalId, sopSkill: 'current-delivery-sop' });

  await page.reload();
  const reopened = await editRoutine(await openBotAutomation(page, worker.id), 'Linked original work');
  await expect(reopened.getByLabel('原工作目标', { exact: true })).toHaveValue(goalId);
  await expect(reopened.getByLabel('当前 SOP 技能名或 ID（可选）', { exact: true })).toHaveValue('current-delivery-sop');
});
