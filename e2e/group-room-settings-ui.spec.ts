import { test, expect, type Page } from '@playwright/test';

type MockRoom = Record<string, unknown> & {
  id: string;
  title: string;
  botIds: string[];
};

async function openRoomSettings(page: Page, title: string) {
  const panel = page.getByTestId('play-group-chat');
  await page.getByRole('button', { name: `打开群聊 ${title}`, exact: true }).click();
  await panel.getByRole('button', { name: '更多', exact: true }).click();
  await panel.getByRole('button', { name: '群聊设置', exact: true }).click();
  return { panel, settings: page.getByTestId('room-settings') };
}

async function setupRoomMocks(
  page: Page,
  options: {
    room: MockRoom;
    bots?: Array<{ id: string; name: string }>;
    groups?: Array<{ id: string; name: string; botIds: string[] }>;
    messages?: unknown[];
    turns?: unknown[];
    onPatch?: (body: Record<string, unknown>, room: MockRoom) => Promise<void> | void;
    shouldFailPatch?: () => boolean;
    onWrite?: () => void;
  }
) {
  const prefs: Record<string, string> = {};
  const { room, bots, groups, messages = [], turns = [], onPatch, shouldFailPatch, onWrite } = options;
  if (bots) await page.route('**/api/bots', (r) => r.fulfill({ json: { bots } }));
  if (groups) await page.route('**/api/bot-functional-groups', (r) => r.fulfill({ json: { groups } }));
  await page.route('**/api/bot-rooms', (r) => r.fulfill({ json: { rooms: [room] } }));
  await page.route(`**/api/bot-rooms/${room.id}`, async (r) => {
    if (r.request().method() === 'PATCH' || r.request().method() !== 'GET') {
      onWrite?.();
    }
    if (r.request().method() === 'PATCH') {
      const body = r.request().postDataJSON() as Record<string, unknown>;
      await onPatch?.(body, room);
      if (shouldFailPatch?.()) {
        return r.fulfill({ status: 503, json: { error: 'Save failed' } });
      }
      Object.assign(room, body);
    }
    return r.fulfill({ json: { room } });
  });
  await page.route(`**/api/bot-rooms/${room.id}/messages*`, (r) =>
    r.fulfill({ json: { messages, hasMore: false, nextCursor: null } })
  );
  await page.route('**/api/user/preferences', async (r) => {
    if (r.request().method() === 'PATCH') {
      const body = r.request().postDataJSON() as { values?: Record<string, string | null> };
      for (const [k, v] of Object.entries(body.values ?? {})) {
        if (v === null) delete prefs[k];
        else prefs[k] = v;
      }
    }
    return r.fulfill({ json: { scope: 'mock', values: prefs } });
  });
  await page.route(`**/api/bot-rooms/${room.id}/turns`, (r) => r.fulfill({ json: { turns } }));
}

async function advancePoll(page: Page, getCount: () => number, stepMs: number) {
  const before = getCount();
  await expect
    .poll(async () => {
      if (getCount() <= before) await page.clock.fastForward(stepMs);
      return getCount();
    })
    .toBeGreaterThan(before);
}

test('working-only header and settings member management [AC:group-active-header#AC-1] [AC:group-active-header#AC-2] [AC:group-active-header#AC-3]', async ({
  page
}) => {
  await page.clock.install();
  await page.setViewportSize({ width: 857, height: 804 });
  const bots = Array.from({ length: 9 }, (_, i) => ({ id: `member${i}`, name: `Member ${i}` }));
  const room: MockRoom = {
    id: 'active-header',
    title: 'Active header',
    botIds: bots.slice(0, 4).map((b) => b.id),
    hostBotId: bots[0].id,
    status: 'active',
    maxBotTurns: 8,
    maxToolCalls: 100,
    maxCostUsd: 1
  };
  let active = ['member0', 'member8'];
  let fail = false;
  let statusPolls = 0;

  await setupRoomMocks(page, {
    room,
    bots,
    groups: [{ id: 'dev', name: 'Dev', botIds: ['member0', 'member1'] }]
  });
  await page.route('**/api/bot-work/status', (r) => {
    statusPolls++;
    return r.fulfill({
      json: { bots: bots.map((bot) => ({ bot, activeWorkCount: active.includes(bot.id) ? 1 : 0 })) }
    });
  });
  await page.route('**/api/bot-rooms/active-header/members**', (r) => {
    if (fail) return r.fulfill({ status: 500, json: { error: 'save failed' } });
    if (r.request().method() === 'POST') room.botIds.push(r.request().postDataJSON().botId);
    else room.botIds = room.botIds.filter((id) => !r.request().url().endsWith('/' + id));
    return r.fulfill({ json: { room } });
  });

  await page.goto('/#/bot');
  await page.getByRole('button', { name: '打开群聊 Active header', exact: true }).click();
  const panel = page.getByTestId('play-group-chat');
  const strip = panel.getByTestId('room-working-members');
  await expect(strip.locator('.play-group-working__name')).toHaveText('Member 0');
  await expect(strip.locator('[data-face-mood]')).toHaveCount(1);
  await expect(panel.getByLabel('加入 Bot')).toHaveCount(0);
  await expect(panel.getByRole('button', { name: /^把 .* 移出群聊$/ })).toHaveCount(0);
  await expect(panel.getByTestId('room-shared-context')).toHaveCount(0);

  active = [];
  await advancePoll(page, () => statusPolls, 1500);
  await expect(strip).toHaveCount(0);

  active = ['member1'];
  await advancePoll(page, () => statusPolls, 2500);
  await expect(strip.locator('.play-group-working__name')).toHaveText('Member 1');

  await panel.getByRole('button', { name: '更多', exact: true }).click();
  await panel.getByRole('button', { name: '群聊设置', exact: true }).click();
  const settings = panel.getByTestId('room-settings');
  const members = settings.locator('.play-group-settings-members');
  await expect(members.getByRole('heading', { name: '已在群里', exact: true })).toBeVisible();
  await expect(members.getByRole('heading', { name: '添加成员', exact: true })).toBeVisible();
  await expect(members.getByTestId('play-group-member-search')).toBeVisible();
  await expect(members.getByRole('heading', { name: '未分组', exact: true })).toHaveCount(0);
  await expect(members.getByRole('button', { name: /移出整组/ })).toHaveCount(0);
  await expect(settings.getByTestId('room-shared-context')).toBeVisible();
  await expect(settings.getByRole('button', { name: '把 Member 0 移出群聊', exact: true })).toHaveCount(0);
  await expect(settings.getByRole('button', { name: '把 Member 1 移出群聊', exact: true })).toBeVisible();

  const search = settings.getByTestId('play-group-member-search');
  await search.fill('Member 8');
  await expect(settings.getByRole('button', { name: '把 Member 8 加入群聊', exact: true })).toBeVisible();
  await expect(settings.getByRole('button', { name: '把 Member 7 加入群聊', exact: true })).toHaveCount(0);
  await expect(settings.getByRole('button', { name: '把 Member 1 移出群聊', exact: true })).toBeVisible();
  await expect(settings.getByTestId('play-group-add-group-dev')).toHaveCount(0);
  await search.fill('');

  await settings.getByRole('button', { name: '把 Member 7 加入群聊', exact: true }).click();
  await expect(settings.getByRole('button', { name: '把 Member 7 移出群聊', exact: true })).toBeVisible();
  await settings.getByRole('button', { name: '把 Member 7 移出群聊', exact: true }).click();
  await expect(settings.getByRole('button', { name: '把 Member 7 移出群聊', exact: true })).toHaveCount(0);

  fail = true;
  await settings.getByRole('button', { name: '把 Member 7 加入群聊', exact: true }).click();
  await expect(settings).toContainText('没能更新群成员');
  fail = false;

  await settings.getByRole('button', { name: '把 Member 3 移出群聊', exact: true }).click();
  await settings.getByRole('button', { name: '把 Member 2 移出群聊', exact: true }).click();
  await expect(settings.getByRole('button', { name: '把 Member 0 移出群聊', exact: true })).toHaveCount(0);
  await expect(settings.getByRole('button', { name: '把 Member 1 移出群聊', exact: true })).toBeDisabled();

  await panel.getByRole('button', { name: '更多', exact: true }).click();
  await panel.getByRole('button', { name: '群聊设置', exact: true }).click();
  await expect(settings).toHaveCount(0);
  await expect(strip.locator('.play-group-working__name')).toHaveText('Member 1');
});

test('mode and budget guidance explains actual behavior without saving [AC:group-mode-explanations#AC-1] [AC:group-mode-explanations#AC-2]', async ({
  page
}) => {
  await page.setViewportSize({ width: 857, height: 804 });
  const room: MockRoom = {
    id: 'mode-guide',
    title: 'Mode guide',
    botIds: ['a', 'b'],
    hostBotId: 'a',
    status: 'active',
    replyMode: 'coordinator',
    maxBotTurns: 6,
    maxToolCalls: 100,
    maxCostUsd: 1
  };
  let writes = 0;
  await setupRoomMocks(page, { room, onWrite: () => writes++ });
  await page.goto('/#/bot');
  const { settings } = await openRoomSettings(page, room.title);
  await settings.getByText('详细流程与适用场景', { exact: true }).click();
  const guide = settings.getByTestId('group-mode-guide');
  await expect(guide).toContainText('不保证主持先说话');
  await expect(guide).toContainText('临时负责人');
  await expect(guide).toContainText('不自动安排协调者总结');
  await expect(guide).toContainText('@');
  await guide.scrollIntoViewIfNeeded();
  await settings.getByText('运行限制', { exact: true }).click();
  const limits = settings.locator('.room-settings-limits');
  await expect(limits).toContainText('一条消息');
  await expect(limits).toContainText('不是整个群的累计额度');
  await expect(limits).toContainText('按可获得的模型用量估算');
  await expect(limits).toContainText('默认关闭');
  await expect(limits.getByRole('spinbutton')).toHaveCount(3);
  expect(writes).toBe(0);
});

async function checkRapidSelection(page: Page, failLast: boolean) {
  const room: MockRoom = {
    id: 'rapid-mode',
    title: 'Rapid mode',
    botIds: ['a', 'b'],
    hostBotId: 'a',
    status: 'active',
    replyMode: 'coordinator'
  };
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const writes: string[] = [];

  await setupRoomMocks(page, {
    room,
    onPatch: async (body) => {
      const mode = String(body.replyMode);
      writes.push(mode);
      if (writes.length === 1) await pending;
    },
    shouldFailPatch: () => failLast && writes.length === 2
  });

  await page.goto('/#/bot');
  const { panel } = await openRoomSettings(page, room.title);
  const first = page.getByTestId('group-reply-mode-task-collaboration');
  const last = page.getByTestId('group-reply-mode-all-members');
  try {
    await first.check();
    await expect.poll(() => writes.length).toBe(1);
    await expect(last).toBeEnabled({ timeout: 1000 });
    await last.check();
    await expect(last).toBeChecked();
    expect(writes).toEqual(['task-collaboration']);
  } finally {
    release();
  }
  await expect.poll(() => writes).toEqual(['task-collaboration', 'all-members']);
  if (failLast) {
    await expect(first).toBeChecked();
    await expect(page.getByTestId('group-reply-mode-error')).toBeVisible();
    await last.check();
  }
  await expect.poll(() => room.replyMode).toBe('all-members');
  await panel.getByRole('button', { name: '更多', exact: true }).click();
  await panel.getByRole('button', { name: '群聊设置', exact: true }).click();
  await expect(page.getByTestId('room-settings')).toHaveCount(0);
  await panel.getByRole('button', { name: '更多', exact: true }).click();
  await panel.getByRole('button', { name: '群聊设置', exact: true }).click();
  await expect(last).toBeChecked();
}

test('save the latest selection after a slow reply-mode request [AC:group-mode-instant-selection#AC-1]', async ({
  page
}) => {
  await checkRapidSelection(page, false);
});

test('restore the last confirmed reply mode after an error [AC:group-mode-instant-selection#AC-2]', async ({
  page
}) => {
  await checkRapidSelection(page, true);
});

async function setupClarity(page: Page) {
  const bots = [
    { id: 'alpha', name: 'Alpha' },
    { id: 'beta', name: 'Beta' }
  ];
  const state = {
    room: {
      id: 'clarity',
      title: 'Clarity',
      botIds: ['alpha', 'beta'],
      hostBotId: 'alpha',
      status: 'active',
      maxBotTurns: 6,
      maxToolCalls: 100,
      maxCostUsd: 1,
      replyMode: 'coordinator'
    } as MockRoom,
    fail: false
  };
  await setupRoomMocks(page, {
    room: state.room,
    bots,
    groups: [
      { id: 'dev', name: '开发', botIds: ['alpha'] },
      { id: 'daily', name: '日常', botIds: [] }
    ],
    shouldFailPatch: () => state.fail
  });
  await page.goto('/#/bot');
  await page.getByRole('button', { name: '打开群聊 Clarity', exact: true }).click();
  return state;
}

test('member mentions omit sidebar groups [AC:group-settings-clarity#AC-1]', async ({ page }) => {
  await setupClarity(page);
  const composer = page.getByTestId('play-group-chat').locator('textarea').last();
  await composer.fill('@');
  const choices = page.getByRole('listbox', { name: '选择要 @ 的成员' });
  await expect(choices.getByRole('option')).toHaveCount(2);
  await expect(choices).not.toContainText('开发');
  await choices.getByRole('button', { name: /Alpha/ }).click();
  await expect(composer).toHaveValue('@Alpha ');
});

test('settings are divided and still save [AC:group-settings-clarity#AC-2] [AC:group-settings-clarity#AC-3]', async ({
  page
}) => {
  await page.setViewportSize({ width: 857, height: 804 });
  const state = await setupClarity(page);
  const panel = page.getByTestId('play-group-chat');
  await panel.getByRole('button', { name: '更多', exact: true }).click();
  await panel.getByRole('button', { name: '群聊设置', exact: true }).click();
  const settings = page.getByTestId('room-settings');
  await expect(settings.getByRole('group', { name: '基本信息' })).toBeVisible();
  await expect(settings.locator('textarea')).toHaveCount(0);
  const members = settings.getByTestId('play-group-current-members').locator('li');
  await expect(members).toHaveCount(2);
  await expect(members.nth(0)).toContainText('Alpha');
  await expect(members.nth(0).getByTestId('play-group-host')).toBeVisible();
  await expect(members.nth(1)).toContainText('Beta');
  await expect(settings.getByRole('button', { name: '把 Beta 移出群聊', exact: true })).toBeDisabled();
  await expect(settings.getByRole('button', { name: '把 Alpha 移出群聊', exact: true })).toHaveCount(0);
  const limits = settings.locator('details').filter({ hasText: '运行限制' });
  await expect(limits).not.toHaveAttribute('open', '');
  await limits.locator('summary').click();
  await limits.getByRole('checkbox', { name: '最多 Bot 发言次数' }).check();
  await limits.locator('label').filter({ hasText: '最多 Bot 发言次数' }).getByRole('spinbutton').fill('9');
  await settings.getByTestId('room-settings-title').fill('Renamed');
  await settings.getByTestId('room-save').click();
  await expect(settings.getByRole('status')).toHaveText('已保存');
  expect(state.room.title).toBe('Renamed');
  expect(state.room.turnCapEnabled).toBe(true);
  expect(state.room.maxBotTurns).toBe(9);
  await expect(settings).toContainText('选择后立即生效');
  const all = settings.getByTestId('group-reply-mode-all-members');
  await all.check();
  await expect(all).toBeChecked();
  await expect(all.locator('..')).toHaveClass(/is-selected/);
  await expect(all).toBeEnabled();
  state.fail = true;
  await settings.getByTestId('group-reply-mode-coordinator').click();
  await expect(all).toBeChecked();
  await expect(settings.getByTestId('group-reply-mode-error')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(settings.getByTestId('room-save')).toBeVisible();
  expect(await settings.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test('普通会话统一浮层 [AC:shared-chat-header#AC-1]', async ({ page }) => {
  const session = { id: 'header-chat', title: 'Header Chat', mode: 'chat', status: 'idle', agentId: 'general', metadata: {} };
  await page.route((url) => url.pathname === '/api/sessions', (r) => r.fulfill({ json: { sessions: [session] } }));
  await page.route('**/api/sessions/header-chat', (r) => r.fulfill({ json: { session, messages: [] } }));
  await page.goto('/#/chat');
  await page.locator('[data-session-id="header-chat"]').first().click();
  const header = page.locator('.chat-panel-header:visible').first();
  await expect(header).toHaveCSS('position', 'absolute');
  await expect(header.locator('#playMeta')).toBeHidden();
  await header.getByRole('button', { name: '更多', exact: true }).click();
  await expect(header.getByRole('menuitem', { name: /信息栏/ })).toBeVisible();
  await expect(header.locator('#btnRunSession, #btnCancelSession')).toHaveCount(0);
});

test('群聊设置收进统一菜单 [AC:shared-chat-header#AC-2]', async ({ page }) => {
  const room: MockRoom = {
    id: 'header-room',
    title: 'Header Room ' + '长群聊名称'.repeat(12),
    botIds: [],
    status: 'active'
  };
  await setupRoomMocks(page, { room });
  await page.goto('/#/bot');
  await page.getByTestId('play-group-row').filter({ hasText: 'Header Room' }).first().click();
  const panel = page.getByTestId('play-group-chat');
  const header = panel.locator('header.chat-panel-header');
  await expect(header).toHaveCSS('position', 'absolute');
  await expect(header.getByRole('button', { name: '群聊设置', exact: true })).toBeHidden();
  await header.getByRole('button', { name: '更多', exact: true }).click();
  await expect(header.getByTestId('room-default-model')).toHaveAttribute('href', '#/settings/models');
  await header.getByRole('button', { name: '群聊设置', exact: true }).click();
  await expect(panel.getByTestId('room-settings')).toBeVisible();
  for (const width of [1280, 360]) {
    await page.setViewportSize({ width, height: 804 });
    const title = await header.locator('.chat-panel-header__text').boundingBox();
    const actions = await header.locator('.chat-panel-header__actions').boundingBox();
    expect(title!.x + title!.width).toBeLessThanOrEqual(actions!.x);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
});

async function setupDebate(page: Page, seeded?: { messages: unknown[]; turns: unknown[] }) {
  const bots = [
    { id: 'alpha', name: 'Alpha' },
    { id: 'beta', name: 'Beta' },
    { id: 'gamma', name: 'Gamma' }
  ];
  const room: MockRoom = {
    id: 'debate',
    title: 'Debate',
    botIds: ['alpha', 'beta', 'gamma'],
    hostBotId: 'alpha',
    status: 'active',
    maxBotTurns: 0,
    maxToolCalls: 100,
    maxCostUsd: 1,
    replyMode: 'coordinator'
  };
  await setupRoomMocks(page, {
    room,
    bots,
    groups: [],
    messages: seeded?.messages ?? [],
    turns: seeded?.turns ?? []
  });
  await page.goto('/#/bot');
  await page.getByRole('button', { name: '打开群聊 Debate', exact: true }).click();
  return room;
}

test('debate can be chosen and its rounds, order, stances and judge are saved [AC:room-debate-mode#AC-13] [AC:room-debate-mode#AC-1]', async ({
  page
}) => {
  await page.setViewportSize({ width: 900, height: 900 });
  const room = await setupDebate(page);
  const panel = page.getByTestId('play-group-chat');
  await panel.getByRole('button', { name: '更多', exact: true }).click();
  await panel.getByRole('button', { name: '群聊设置', exact: true }).click();
  const settings = page.getByTestId('room-settings');
  await expect(settings.getByTestId('group-debate-settings')).toHaveCount(0);
  await settings.getByTestId('group-reply-mode-debate').check();
  await expect.poll(() => room.replyMode).toBe('debate');

  const debate = settings.getByTestId('group-debate-settings');
  await expect(debate).toBeVisible();
  await expect(debate.getByTestId('group-debate-rounds')).toHaveValue('3');
  await expect(debate.getByTestId('group-debate-judge')).toHaveValue('default');
  await expect(debate.getByTestId('group-debate-row-alpha').getByRole('checkbox')).not.toBeChecked();
  await expect(debate.getByTestId('group-debate-row-beta').getByRole('checkbox')).toBeChecked();
  await expect(debate.getByTestId('group-debate-summary')).toHaveText('一场辩论共 7 条发言，其中最后一条是 Alpha 的裁决。');
  await expect(debate.getByLabel('Beta 的立场')).toHaveAttribute('placeholder', '正方');
  await expect(debate.getByLabel('Gamma 的立场')).toHaveAttribute('placeholder', '反方');

  await debate.getByTestId('group-debate-rounds').fill('2');
  await debate.getByRole('button', { name: '把 Gamma 上移', exact: true }).click();
  await debate.getByLabel('Gamma 的立场').fill('猫更好');
  await debate.getByLabel('Beta 的立场').fill('狗更好');
  await expect(debate.getByTestId('group-debate-summary')).toHaveText('一场辩论共 5 条发言，其中最后一条是 Alpha 的裁决。');
  await debate.getByTestId('group-debate-save').click();
  await expect(debate.getByTestId('group-debate-save-state')).toHaveText('已保存');
  expect(room.debate).toEqual({
    rounds: 2,
    participants: [
      { botId: 'gamma', stance: '猫更好' },
      { botId: 'beta', stance: '狗更好' }
    ]
  });

  await debate.getByTestId('group-debate-row-beta').getByRole('checkbox').uncheck();
  await expect(debate.getByTestId('group-debate-issue')).toHaveText('至少需要两名参与者。');
  await expect(debate.getByTestId('group-debate-save')).toBeDisabled();
  expect(await settings.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test('a running debate shows the round and who is speaking [AC:room-debate-mode#AC-13] [AC:room-debate-mode#AC-3]', async ({
  page
}) => {
  await setupDebate(page, {
    messages: [
      {
        id: 'm1',
        roomId: 'debate',
        seq: 1,
        sender: { type: 'user', id: 'u', name: 'u' },
        text: '猫好还是狗好',
        attachmentIds: [],
        createdAt: new Date().toISOString(),
        turnId: 't1'
      },
      {
        id: 'm2',
        roomId: 'debate',
        seq: 2,
        sender: { type: 'bot', id: 'beta', name: 'Beta' },
        text: '猫更独立。',
        attachmentIds: [],
        createdAt: new Date().toISOString(),
        turnId: 't1'
      }
    ],
    turns: [
      {
        id: 't1',
        status: 'running',
        botIds: ['beta', 'gamma', 'alpha'],
        cursor: 0,
        replyMode: 'debate',
        debate: {
          rounds: 3,
          participants: [
            { botId: 'beta', stance: '正方' },
            { botId: 'gamma', stance: '反方' }
          ],
          judgeBotId: 'alpha',
          speeches: 6,
          step: 3
        }
      }
    ]
  });
  const chat = page.getByTestId('play-group-chat');
  await expect(chat.getByTestId('play-group-debate-progress')).toHaveText('辩论进行中：第 2 / 3 轮');
  await expect(chat.getByTestId('play-group-speaking')).toContainText('Gamma');
});
