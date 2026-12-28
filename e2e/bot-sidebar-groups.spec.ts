import { test, expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { dragSessionRow } from './helpers/drag-session-row';

type Bot = { id: string; name: string; canonicalSessionId: string; hidden?: boolean };
type Group = { id: string; name: string; botIds: string[] };

// Keep file order despite fullyParallel: the describes share one daemon.
test.describe.configure({ mode: 'default' });

function stamp(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function nextFrame(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
}

async function listBots(request: APIRequestContext): Promise<Bot[]> {
  const res = await request.get('/api/bots');
  expect(res.ok(), await res.text()).toBeTruthy();
  return (await res.json()).bots;
}

/** Super Bot is pinned by default, so it never sits in a sidebar group. */
async function ordinaryBots(request: APIRequestContext): Promise<Bot[]> {
  return (await listBots(request)).filter((bot) => !bot.hidden && bot.name !== 'Super Bot');
}

async function superBot(request: APIRequestContext): Promise<Bot> {
  const res = await request.get('/api/bot-work/default');
  expect(res.ok(), await res.text()).toBeTruthy();
  const { bot } = await res.json() as { bot: Bot };
  expect(bot.name).toBe('Super Bot');
  return bot;
}

async function createBot(request: APIRequestContext, name: string): Promise<Bot> {
  const res = await request.post('/api/bots', { data: { name } });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()).bot;
}

async function hideBot(request: APIRequestContext, bot: Bot): Promise<void> {
  await request.patch(`/api/bots/${bot.id}`, { data: { hidden: true } });
  await request.delete(`/api/sessions/${bot.canonicalSessionId}`);
}

async function openNewMenuItem(page: Page, name: string): Promise<void> {
  await page.locator('#btnPlayCreate').click();
  await page.getByRole('menuitem', { name, exact: true }).click();
}

function sidebarBotRow(page: Page, botId: string): Locator {
  return page.locator(`#sessionListMini [data-bot-id="${botId}"] .list-item--session`);
}

test.describe('entry sidebar', () => {
  test.beforeAll(async ({ request }) => {
    for (let count = (await ordinaryBots(request)).length; count < 2; count++) {
      await createBot(request, `Entry fixture ${stamp()}`);
    }
  });

  test('one accessible New menu opens dedicated creation without losing the current view [AC:bot-entry-simplification#AC-1] [AC:bot-entry-simplification#AC-2]', async ({ page }) => {
    await page.goto('/#/bot');
    const sidebar = page.locator('#panel-play.active .play-sidebar');
    await expect(sidebar.locator('.play-sidebar__head a')).toHaveCount(0);
    await expect(sidebar.getByTestId('play-group-create')).toHaveCount(0);
    const create = sidebar.locator('#btnPlayCreate');
    await expect(create).toHaveAccessibleName('新建');
    await create.hover();
    await expect(sidebar.getByRole('menu')).toBeVisible();
    const itemBounds = await sidebar.getByRole('menuitem').first().boundingBox();
    expect(itemBounds).toBeTruthy();
    await page.mouse.move(itemBounds!.x + itemBounds!.width / 2, itemBounds!.y + itemBounds!.height / 2, { steps: 20 });
    await expect(sidebar.getByRole('menu')).toBeVisible();
    await expect(sidebar.getByRole('menuitem')).toHaveCount(3);
    await sidebar.getByRole('menuitem', { name: '新建 Bot', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByTestId('bot-create')).toBeVisible();
    await expect(dialog.getByTestId('bot-group-create')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(create).toBeFocused();
    await expect(page).toHaveURL(/#\/bot$/);
    await create.focus();
    await create.press('ArrowDown');
    await expect(sidebar.getByRole('menuitem').first()).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(sidebar.getByRole('menu')).toHaveCount(0);
    await openNewMenuItem(page, '新建群聊');
    await expect(dialog.getByTestId('bot-group-create')).toBeVisible();
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    await openNewMenuItem(page, '新建功能分组');
    await expect(dialog.getByRole('textbox')).toBeVisible();
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
  });

  test('dedicated room and functional group creation report failures then show saved objects immediately [AC:bot-entry-simplification#AC-3]', async ({ page, request }) => {
    const bots = await ordinaryBots(request);
    expect(bots.length).toBeGreaterThan(1);
    const rooms: unknown[] = [];
    const groups: unknown[] = [];
    let fail = true;
    await page.route('**/api/bot-rooms', (route) => {
      if (route.request().method() === 'GET') return route.fulfill({ json: { rooms } });
      if (fail) return route.fulfill({ status: 503, json: { error: 'Room unavailable' } });
      const room = { ...route.request().postDataJSON(), id: 'entry-room', status: 'active' };
      rooms.push(room);
      return route.fulfill({ json: { room } });
    });
    await page.route('**/api/bot-functional-groups', (route) => {
      if (route.request().method() === 'GET') return route.fulfill({ json: { groups } });
      if (fail) return route.fulfill({ status: 503, json: { error: 'Group unavailable' } });
      const group = { ...route.request().postDataJSON(), id: 'entry-functional', botIds: [] };
      groups.push(group);
      return route.fulfill({ json: { group } });
    });
    await page.goto('/#/bot');
    await openNewMenuItem(page, '新建群聊');
    const dialog = page.getByRole('dialog');
    const submit = dialog.locator('button[type=submit]');
    await dialog.getByTestId('bot-group-name').fill('Entry room');
    for (const bot of bots.slice(0, 2)) await dialog.getByTestId(`bot-group-member-${bot.id}`).check();
    await submit.click();
    await expect(dialog.getByRole('alert').filter({ hasText: 'Room unavailable' })).toBeVisible();
    expect(rooms).toHaveLength(0);
    fail = false;
    await submit.click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('button', { name: '打开群聊 Entry room', exact: true })).toBeVisible();
    expect(rooms).toHaveLength(1);

    fail = true;
    await openNewMenuItem(page, '新建功能分组');
    await dialog.getByRole('textbox').fill('Entry functional');
    await submit.click();
    await expect(dialog.getByRole('alert')).toContainText('Group unavailable');
    expect(groups).toHaveLength(0);
    fail = false;
    await submit.click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId('functional-group-entry-functional')).toContainText('Entry functional');
    expect(groups).toHaveLength(1);
  });

  test('Bot removal names its preserved data and failure preserves the Bot [AC:bot-entry-simplification#AC-7]', async ({ page, request }) => {
    const bots = await listBots(request);
    const [bot] = await ordinaryBots(request);
    expect(bot).toBeTruthy();
    let writes = 0;
    let fail = true;
    let removed = false;
    await page.route('**/api/bots', (route) => route.fulfill({ json: { bots: bots.map((b) => b.id === bot.id && removed ? { ...b, hidden: true } : b) } }));
    await page.route(`**/api/bots/${bot.id}`, (route) => {
      writes++;
      if (fail) return route.fulfill({ status: 503, json: { error: 'Removal unavailable' } });
      removed = true;
      return route.fulfill({ json: { bot: { ...bot, hidden: true } } });
    });
    await page.goto('/#/bot');
    const trigger = page.getByRole('button', { name: `${bot.name} 的更多操作`, exact: true });
    const hide = async () => {
      await trigger.click();
      await page.getByTestId('bot-row-actions').getByRole('button', { name: '隐藏 Bot', exact: true }).click();
    };
    await expect(trigger).toBeVisible();
    page.once('dialog', async (dialog) => {
      expect(dialog.message()).toContain(bot.name);
      expect(dialog.message()).toContain('不会删除会话');
      await dialog.dismiss();
    });
    await hide();
    expect(writes).toBe(0);
    await expect(trigger).toBeVisible();
    page.once('dialog', (dialog) => dialog.accept());
    await hide();
    await expect(page.getByRole('alert').filter({ hasText: 'Removal unavailable' })).toBeVisible();
    await expect(trigger).toBeVisible();
    fail = false;
    page.once('dialog', (dialog) => dialog.accept());
    await hide();
    await expect(trigger).toHaveCount(0);
    await expect(page.getByLabel(`移动 ${bot.name} 到功能分组`, { exact: true })).toHaveCount(0);
    expect(writes).toBe(2);
  });

  test('functional group deletion confirms retained members and preserves them on cancellation or failure [AC:bot-entry-simplification#AC-7]', async ({ page, request }) => {
    const [bot] = await ordinaryBots(request);
    let exists = true;
    let fail = true;
    let writes = 0;
    await page.route('**/api/bot-functional-groups**', (route) => {
      if (route.request().method() === 'GET') {
        return route.fulfill({ json: { groups: exists ? [{ id: 'remove-probe', name: 'Remove probe', botIds: [bot.id] }] : [] } });
      }
      writes++;
      if (fail) return route.fulfill({ status: 503, json: { error: 'Group removal unavailable' } });
      exists = false;
      return route.fulfill({ json: { ok: true } });
    });
    await page.goto('/#/bot');
    const group = page.getByTestId('functional-group-remove-probe');
    const remove = group.getByRole('button', { name: '删除功能分组', exact: true });
    const removeFromMenu = async () => {
      await group.getByRole('button', { name: 'Remove probe 的更多操作', exact: true }).click();
      await remove.click();
    };
    await expect(group).toContainText(bot.name);
    page.once('dialog', async (dialog) => {
      expect(dialog.message()).toContain('Remove probe');
      expect(dialog.message()).toContain('Bot 将回到未分组');
      await dialog.dismiss();
    });
    await removeFromMenu();
    expect(writes).toBe(0);
    await expect(group).toBeVisible();
    page.once('dialog', (dialog) => dialog.accept());
    await removeFromMenu();
    await expect(page.getByRole('alert').filter({ hasText: 'Group removal unavailable' })).toBeVisible();
    await expect(group).toContainText(bot.name);
    fail = false;
    page.once('dialog', (dialog) => dialog.accept());
    await removeFromMenu();
    await expect(group).toHaveCount(0);
    await expect(page.getByTestId('functional-group-ungrouped')).toContainText(bot.name);
    expect(writes).toBe(2);
  });

  test('Bot rows have no move control or footer while chat and confirmed removal remain available [AC:bot-group-drag-only#AC-1]', async ({ page, request }) => {
    const [bot] = await ordinaryBots(request);
    expect(bot).toBeTruthy();
    await page.goto('/#/bot');
    const row = page.locator('#sessionListMini [draggable="true"]').filter({ has: page.getByRole('button', { name: `${bot.name} 的更多操作`, exact: true }) });
    await expect(row).toHaveCount(1);
    await expect(page.getByRole('combobox', { name: /^移动 .* 到功能分组$/ })).toHaveCount(0);
    const chatRow = row.locator('.list-item--session');
    const wrapperBox = await row.boundingBox();
    const chatBox = await chatRow.boundingBox();
    expect(wrapperBox).toBeTruthy();
    expect(chatBox).toBeTruthy();
    expect(Math.abs(wrapperBox!.height - chatBox!.height)).toBeLessThanOrEqual(1);
    await chatRow.click();
    await expect(page.locator('#playTitle')).toContainText(bot.name);
    let confirms = 0;
    page.once('dialog', async (dialog) => {
      confirms++;
      expect(dialog.message()).toContain(bot.name);
      await dialog.dismiss();
    });
    await row.getByRole('button', { name: `${bot.name} 的更多操作`, exact: true }).click();
    await page.getByTestId('bot-row-actions').getByRole('button', { name: '隐藏 Bot', exact: true }).click();
    expect(confirms).toBe(1);
    await expect(row).toBeVisible();
  });

  test('drag-only grouping persists successful moves and restores failed moves without losing the conversation [AC:bot-group-drag-only#AC-2]', async ({ page, request }) => {
    const [bot] = await ordinaryBots(request);
    expect(bot).toBeTruthy();
    const defaultBot = await superBot(request);
    await page.addInitScript((id) => localStorage.setItem('lab.selectedBot', id), defaultBot.id);
    const groups: Group[] = [{ id: 'drag-source', name: 'Drag source', botIds: [bot.id] }, { id: 'drag-target', name: 'Drag target', botIds: [] }];
    let fail = false;
    let writes = 0;
    let saveGate = deferred();
    await page.route('**/api/bot-functional-groups', (route) => route.fulfill({ json: { groups } }));
    await page.route(`**/api/bots/${bot.id}/functional-group`, async (route) => {
      writes++;
      await saveGate.promise;
      if (fail) return route.fulfill({ status: 503, json: { error: 'Drag save unavailable' } });
      const groupId = route.request().postDataJSON().groupId;
      for (const group of groups) group.botIds = group.botIds.filter((id) => id !== bot.id);
      groups.find((group) => group.id === groupId)?.botIds.push(bot.id);
      return route.fulfill({ json: { bot } });
    });
    const openReadyPage = async (reload = false) => {
      // The default Bot's post-open overview refresh restores scroll position, which can
      // move another row beneath native drag coordinates. Wait for its hydration first.
      const opened = page.waitForResponse((response) => new URL(response.url()).pathname === `/api/bots/${defaultBot.id}/open`);
      const hydrated = page.waitForResponse((response) => new URL(response.url()).pathname === `/api/sessions/${defaultBot.canonicalSessionId}/artifacts`);
      await Promise.all([reload ? page.reload() : page.goto('/#/bot'), opened, hydrated]);
      await expect(page.locator('#playTitle')).toHaveText(defaultBot.name);
    };
    await openReadyPage();
    const source = page.getByTestId('functional-group-drag-source');
    const target = page.getByTestId('functional-group-drag-target');
    const ungrouped = page.getByTestId('functional-group-ungrouped');
    const rowIn = (container: Locator) => container.locator(`[data-bot-id="${bot.id}"] .list-item--session`);
    const moveTo = async (from: Locator, to: Locator, groupId: string | null, status: number) => {
      saveGate = deferred();
      // Observe all Bot moves so dragging a neighbouring row fails with its identity.
      const sent = page.waitForRequest((req) => req.method() === 'PUT' && new URL(req.url()).pathname.endsWith('/functional-group'));
      await dragSessionRow(page, rowIn(from), to.locator('h3'));
      const move = await sent;
      expect(new URL(move.url()).pathname).toBe(`/api/bots/${bot.id}/functional-group`);
      expect(move.postDataJSON()).toEqual({ groupId });
      await expect(to).toHaveAttribute('aria-busy', 'true');
      await expect(rowIn(to)).toBeVisible();
      saveGate.resolve();
      const response = await move.response();
      expect(response?.status()).toBe(status);
      await response!.finished();
      await expect(to).toHaveAttribute('aria-busy', 'false');
    };
    await moveTo(source, target, 'drag-target', 200);
    await expect(rowIn(target)).toBeVisible();
    await expect.poll(() => groups[1].botIds).toContain(bot.id);
    await openReadyPage(true);
    await expect(rowIn(target)).toBeVisible();
    await moveTo(target, ungrouped, null, 200);
    await expect(rowIn(ungrouped)).toBeVisible();
    await expect.poll(() => groups[1].botIds).toEqual([]);
    await openReadyPage(true);
    await expect(rowIn(ungrouped)).toBeVisible();
    fail = true;
    await moveTo(ungrouped, source, 'drag-source', 503);
    await expect(page.getByRole('alert').filter({ hasText: 'Drag save unavailable' })).toBeVisible();
    await expect(rowIn(ungrouped)).toBeVisible();
    await expect(rowIn(source)).toHaveCount(0);
    await rowIn(ungrouped).click();
    await expect(page.locator('#playTitle')).toContainText(bot.name);
    expect((await request.get(`/api/sessions/${bot.canonicalSessionId}`)).ok()).toBeTruthy();
    expect(writes).toBe(3);
  });

  test('create dialog keeps actions visible while content scrolls and backdrop dismisses [AC:bot-entry-dialog-shell#AC-1] [AC:bot-entry-dialog-shell#AC-2] [AC:bot-entry-dialog-shell#AC-3] [AC:bot-entry-dialog-shell#AC-4] [AC:bot-entry-dialog-shell#AC-5]', async ({ page }) => {
    await page.setViewportSize({ width: 1000, height: 600 });
    await page.goto('/#/bot');
    await openNewMenuItem(page, '新建 Bot');
    const dialog = page.getByRole('dialog');
    await dialog.getByText('可选资料与外观', { exact: true }).click();
    const actions = dialog.locator('.ag-form__actions');
    const before = await actions.boundingBox();
    expect(before).not.toBeNull();
    expect(before!.y + before!.height).toBeLessThanOrEqual(600);
    const scroll = dialog.locator('.ag-form__scroll');
    expect(await scroll.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    await scroll.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    expect((await actions.boundingBox())!.y).toBeCloseTo(before!.y, 0);
    await dialog.locator('h2,h3').first().click();
    await expect(dialog).toBeVisible();
    expect(await page.locator('.bot-entry-backdrop').evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgba(0, 0, 0, 0.6)');
    await page.mouse.click(5, 5);
    await expect(dialog).toHaveCount(0);
    await openNewMenuItem(page, '新建 Bot');
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  });

  test('pressing and cancelling a Bot row gesture preserves the current conversation [AC:bot-group-drag-only#AC-2]', async ({ page, request }) => {
    const [current, other] = await ordinaryBots(request);
    expect(current).toBeTruthy();
    expect(other).toBeTruthy();
    await page.addInitScript((id) => localStorage.setItem('lab.selectedBot', id), current.id);
    await page.goto('/#/bot');
    const title = page.locator('#playTitle');
    await expect(title).toHaveText(current.name);
    const row = sidebarBotRow(page, other.id);
    await expect(row).toHaveCount(1);
    await row.scrollIntoViewIfNeeded();
    const box = await row.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + 12, box!.y + box!.height / 2);
    await page.mouse.down();
    try {
      // Let React commit any pointer handler before checking the unchanged view.
      await nextFrame(page);
      await expect(title).toHaveText(current.name);
      await expect(row).not.toHaveClass(/\bselected\b/);
      // Releasing outside the row cancels the click, as with a cancelled drag.
      await page.mouse.move(1, 1, { steps: 5 });
    } finally {
      await page.mouse.up();
    }
    await expect(title).toHaveText(current.name);
    await row.click();
    await expect(title).toHaveText(other.name);
  });

  test('an explicit Bot click wins a delayed saved-default lookup [AC:bot-settings-flow#AC-12]', async ({ page, request }) => {
    const [saved, chosen] = await ordinaryBots(request);
    expect(saved).toBeTruthy();
    expect(chosen).toBeTruthy();
    const lookupSeen = deferred();
    const lookupGate = deferred();
    let savedOpens = 0;
    await page.addInitScript((id) => localStorage.setItem('lab.selectedBot', id), saved.id);
    await page.route(`**/api/bots/${saved.id}/open`, async (route) => {
      savedOpens++;
      lookupSeen.resolve();
      await lookupGate.promise;
      await route.continue();
    });
    try {
      await page.goto('/#/bot');
      await lookupSeen.promise;
      const row = sidebarBotRow(page, chosen.id);
      await expect(row).toHaveCount(1);
      await row.click();
      await expect(page.locator('#playTitle')).toHaveText(chosen.name);
      const returned = page.waitForResponse((response) => new URL(response.url()).pathname === `/api/bots/${saved.id}/open`);
      lookupGate.resolve();
      await (await returned).finished();
      // The loader's promise continuation runs before the following rendered frame.
      await nextFrame(page);
      await nextFrame(page);
      await expect(page.locator('#playTitle')).toHaveText(chosen.name);
      await expect(row).toHaveClass(/\bselected\b/);
      expect(savedOpens).toBe(1);
    } finally {
      lookupGate.resolve();
    }
  });

  test('loading Bot sessions preserves the hovered New menu [AC:bot-entry-simplification#AC-2]', async ({ page, request }) => {
    const [bot] = await ordinaryBots(request);
    const sessionsGate = deferred();
    await page.route((url) => url.pathname === '/api/sessions', async (route) => {
      await sessionsGate.promise;
      await route.fulfill({ json: { sessions: [{ id: 'late-toolbar-session', title: 'Late session', status: 'idle', metadata: { botId: bot.id, canonicalBotChat: true } }] } });
    });
    await page.goto('/#/bot');
    const create = page.locator('#btnPlayCreate');
    await create.hover();
    await expect(page.getByRole('menu')).toBeVisible();
    const before = await create.boundingBox();
    sessionsGate.resolve();
    await expect(page.locator('.play-sidebar__batch')).toBeVisible();
    await expect.poll(async () => (await create.boundingBox())?.x).toBe(before!.x);
    await expect(page.getByRole('menu')).toBeVisible();
  });
});

test.describe('functional groups', () => {
  async function fixture(page: Page) {
    const bot = await createBot(page.request, `Grouping ${stamp()}`);
    await page.request.post(`/api/bots/${bot.id}/open`);
    const groups: Group[] = [];
    let failMove = false;
    let moveGate = Promise.resolve();
    await page.route('**/api/bot-functional-groups**', (route) => {
      const req = route.request();
      const id = new URL(req.url()).pathname.split('/')[3];
      if (req.method() === 'GET') return route.fulfill({ json: { groups } });
      if (req.method() === 'POST') {
        const group = { id: `group-${groups.length}`, name: req.postDataJSON().name, botIds: [] };
        groups.push(group);
        return route.fulfill({ json: { group } });
      }
      const index = groups.findIndex((g) => g.id === id);
      if (req.method() === 'PATCH') {
        groups[index].name = req.postDataJSON().name;
        return route.fulfill({ json: { group: groups[index] } });
      }
      groups.splice(index, 1);
      return route.fulfill({ json: { ok: true } });
    });
    await page.route(`**/api/bots/${bot.id}/functional-group`, async (route) => {
      await moveGate;
      if (failMove) return route.fulfill({ status: 500, json: { error: 'Move unavailable' } });
      groups.forEach((g) => { g.botIds = g.botIds.filter((id) => id !== bot.id); });
      groups.find((g) => g.id === route.request().postDataJSON().groupId)?.botIds.push(bot.id);
      return route.fulfill({ json: { bot } });
    });
    await page.goto('/#/bot');
    return {
      bot,
      groups,
      fail: () => { failMove = true; },
      holdMoves: () => {
        const gate = deferred();
        moveGate = gate.promise;
        return gate.resolve;
      }
    };
  }

  async function createGroupFromMenu(page: Page, name: string) {
    await openNewMenuItem(page, '新建功能分组');
    await page.getByLabel('功能分组名称', { exact: true }).fill(name);
    await page.getByRole('button', { name: '保存功能分组', exact: true }).click();
  }

  async function clickGroupAction(group: Locator, groupName: string, action: string) {
    await group.getByRole('button', { name: `${groupName} 的更多操作`, exact: true }).click();
    await group.getByRole('button', { name: action }).click();
  }

  test('custom functional groups replace dates while rooms remain accessible [AC:bot-functional-groups#AC-5]', async ({ page }) => {
    const f = await fixture(page);
    try {
      await expect(page.getByTestId('functional-group-ungrouped')).toContainText(f.bot.name);
      await expect(page.locator('#sessionListMini .session-date-group')).toHaveCount(0);
      await page.locator('#btnPlayCreate').click();
      await expect(page.getByRole('menuitem', { name: '新建群聊', exact: true })).toBeVisible();
    } finally {
      await hideBot(page.request, f.bot);
    }
  });

  test('create rename delete groups persists without deleting Bots or conversations [AC:bot-functional-groups#AC-6]', async ({ page }) => {
    const f = await fixture(page);
    try {
      await createGroupFromMenu(page, 'Research');
      await page.reload();
      const group = page.getByTestId('functional-group-group-0');
      await expect(group).toContainText('Research');
      await clickGroupAction(group, 'Research', '重命名功能分组');
      await page.getByLabel('功能分组名称', { exact: true }).fill('Writing');
      await page.getByRole('button', { name: '保存功能分组', exact: true }).click();
      await expect(group).toContainText('Writing');
      await dragSessionRow(page, page.getByTestId('functional-group-ungrouped').getByRole('button').filter({ hasText: f.bot.name }), group.locator('h3'));
      await expect.poll(() => f.groups[0]?.botIds).toContain(f.bot.id);
      page.once('dialog', (dialog) => dialog.accept());
      await clickGroupAction(group, 'Writing', '删除功能分组');
      await expect(group).toHaveCount(0);
      await page.reload();
      await expect(page.getByTestId('functional-group-ungrouped')).toContainText(f.bot.name);
      await expect(group).toHaveCount(0);
    } finally {
      await hideBot(page.request, f.bot);
    }
  });

  test('drag moves immediately persists and rolls back on failure [AC:bot-functional-groups#AC-7] [AC:bot-group-drag-only#AC-2]', async ({ page }) => {
    const f = await fixture(page);
    try {
      await createGroupFromMenu(page, 'Research');
      const group = page.getByTestId('functional-group-group-0');
      const ungrouped = page.getByTestId('functional-group-ungrouped');
      const rowIn = (section: Locator) => section.getByRole('button').filter({ hasText: f.bot.name });
      const releaseSave = f.holdMoves();
      await dragSessionRow(page, rowIn(ungrouped), group.locator('h3'));
      await expect(group).toHaveAttribute('aria-busy', 'true');
      await expect(group).toContainText(f.bot.name);
      releaseSave();
      await expect(group).toHaveAttribute('aria-busy', 'false');
      await expect.poll(() => f.groups[0]?.botIds).toContain(f.bot.id);
      await page.reload();
      await expect(group).toContainText(f.bot.name);
      f.fail();
      const releaseFailure = f.holdMoves();
      await dragSessionRow(page, rowIn(group), ungrouped.locator('h3'));
      await expect(ungrouped).toHaveAttribute('aria-busy', 'true');
      await expect(ungrouped).toContainText(f.bot.name);
      releaseFailure();
      await expect(page.getByRole('alert').filter({ hasText: 'Move unavailable' })).toBeVisible();
      await expect(group).toContainText(f.bot.name);
    } finally {
      await hideBot(page.request, f.bot);
    }
  });

  test('explicit group cleanup can be cancelled and preserves conversation history [AC:bot-group-cleanup#AC-1]', async ({ page, request }) => {
    const name = `Cleanup ${stamp()}`;
    const bot = await createBot(request, name);
    const { group } = await (await request.post('/api/bot-functional-groups', { data: { name } })).json();
    await request.put(`/api/bots/${bot.id}/functional-group`, { data: { groupId: group.id } });
    await request.post(`/api/sessions/${bot.canonicalSessionId}/messages`, { data: { message: 'Keep this conversation', autoRun: false } });
    await page.goto('/#/bot');
    const section = page.getByTestId(`functional-group-${group.id}`);
    const menu = section.getByRole('button', { name: `${name} 的更多操作`, exact: true }).first();
    const remove = section.getByRole('button', { name: '同时删除组内 Bot', exact: true });
    await menu.click();
    page.once('dialog', (dialog) => dialog.dismiss());
    await remove.click();
    await expect(section).toBeVisible();
    await menu.click();
    page.once('dialog', (dialog) => dialog.accept());
    await remove.click();
    await expect(section).toHaveCount(0);
    expect((await request.get(`/api/bots/${bot.id}`)).status()).toBe(404);
    const history = await (await request.get(`/api/sessions/${bot.canonicalSessionId}`)).json();
    expect(JSON.stringify(history)).toContain('Keep this conversation');
  });

  test('sidebar groups independently collapse and reopen [AC:functional-group-disclosure#AC-1]', async ({ page }) => {
    const f = await fixture(page);
    try {
      await createGroupFromMenu(page, 'Research');
      const group = page.getByTestId('functional-group-group-0');
      const ungrouped = page.getByTestId('functional-group-ungrouped');
      const toggle = group.getByRole('heading').getByRole('button');
      const looseToggle = ungrouped.getByRole('heading').getByRole('button');
      const bot = ungrouped.locator('[data-bot-id]').filter({ hasText: f.bot.name });
      const hint = group.getByText('拖拽 Bot 或群聊到这里');
      await expect(hint).toBeVisible();
      await expect(toggle).toHaveAttribute('aria-expanded', 'true', { timeout: 3000 });
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(toggle).toContainText('Research');
      await expect(group.getByText('0', { exact: true })).toBeVisible();
      await expect(hint).toBeHidden();
      await expect(bot).toBeVisible();
      await looseToggle.click();
      await expect(bot).toBeHidden();
      await toggle.focus();
      await toggle.press('Enter');
      await expect(hint).toBeVisible();
      await expect(bot).toBeHidden();
      await looseToggle.focus();
      await looseToggle.press('Space');
      await expect(bot).toBeVisible();
    } finally {
      await hideBot(page.request, f.bot);
    }
  });

  test('only current roster conversations appear as Bot entries [AC:bot-sidebar-routing#AC-1]', async ({ page, request }) => {
    const active = await createBot(request, `Visible ${stamp()}`);
    const removed = await createBot(request, `Historical ${stamp()}`);
    try {
      expect((await request.patch(`/api/bots/${removed.id}`, { data: { hidden: true } })).ok()).toBeTruthy();
      await page.goto('/#/bot');
      const sidebar = page.locator('#sessionListMini');
      const activeRow = sidebar.locator(`[data-session-id="${active.canonicalSessionId}"]`);
      const history = sidebar.locator(`[data-session-id="${removed.canonicalSessionId}"]`);
      await expect(activeRow).toBeVisible();
      await expect(history).toHaveCount(0);
      await activeRow.click();
      await expect(activeRow).toHaveAttribute('aria-current', 'true');
      await expect(page.locator('.chat-panel-header__title-row').first()).toContainText(active.name);
      await page.goto('/#/chat');
      await expect(history).toBeVisible();
      await history.click();
      await expect(history).toHaveAttribute('aria-current', 'true');
    } finally {
      for (const bot of [active, removed]) {
        await request.delete(`/api/bots/${bot.id}`);
        await request.delete(`/api/sessions/${bot.canonicalSessionId}`);
      }
    }
  });

  test('each group remembers its last disclosure state on reload [AC:bot-group-disclosure-memory#AC-1]', async ({ page }) => {
    const f = await fixture(page);
    try {
      await createGroupFromMenu(page, 'Remember');
      const group = page.getByTestId('functional-group-group-0').getByRole('heading').getByRole('button');
      const loose = page.getByTestId('functional-group-ungrouped').getByRole('heading').getByRole('button');
      await expect(group).toHaveAttribute('aria-expanded', 'true');
      await group.click();
      await page.reload();
      await expect(group).toHaveAttribute('aria-expanded', 'false', { timeout: 3000 });
      await expect(loose).toHaveAttribute('aria-expanded', 'true');
      await loose.click();
      await group.click();
      await page.reload();
      await expect(group).toHaveAttribute('aria-expanded', 'true');
      await expect(loose).toHaveAttribute('aria-expanded', 'false');
    } finally {
      await hideBot(page.request, f.bot);
    }
  });
});

test.describe('pin area', () => {
  type PinState = { customized: boolean; ids: string[]; roomIds?: string[] };

  const PIN_KEY = 'lab.botPins';
  const UNTOUCHED: PinState = { customized: false, ids: [], roomIds: [] };

  // Pins are stored on the shared daemon and override the browser cache, so seed them there.
  async function setPins(request: APIRequestContext, state: PinState): Promise<void> {
    const res = await request.put('/api/bot-pin-settings', { data: { state } });
    expect(res.ok(), await res.text()).toBeTruthy();
  }

  async function savedPinIds(request: APIRequestContext): Promise<string[]> {
    const { state } = await (await request.get('/api/bot-pin-settings')).json() as { state: PinState };
    return state.ids;
  }

  function sidebar(page: Page): Locator {
    return page.locator('#panel-play.active .play-sidebar');
  }

  function pinArea(page: Page): Locator {
    return sidebar(page).getByTestId('bot-pin-area');
  }

  function pinByName(page: Page, name: string): Locator {
    return pinArea(page).locator(`[data-testid="bot-pin-item"][data-bot-name="${name}"]`);
  }

  function groupSection(page: Page, id: string): Locator {
    return page.getByTestId(`functional-group-${id}`);
  }

  function draggableBot(page: Page, groupId: string, name: string): Locator {
    return groupSection(page, groupId).locator('[draggable="true"]').filter({ hasText: name });
  }

  async function createGroup(request: APIRequestContext, name: string): Promise<{ id: string; name: string }> {
    const res = await request.post('/api/bot-functional-groups', { data: { name } });
    expect(res.status(), await res.text()).toBe(201);
    return (await res.json()).group;
  }

  async function createRoom(request: APIRequestContext, title: string, botIds: string[]): Promise<{ id: string; title: string }> {
    const res = await request.post('/api/bot-rooms', { data: { title, botIds, hostBotId: botIds[0] } });
    expect(res.status(), await res.text()).toBe(201);
    return (await res.json()).room;
  }

  async function memberIds(request: APIRequestContext, groupId: string): Promise<string[]> {
    const res = await request.get('/api/bot-functional-groups');
    expect(res.ok(), await res.text()).toBeTruthy();
    const { groups } = await res.json() as { groups: Group[] };
    return groups.find((group) => group.id === groupId)?.botIds ?? [];
  }

  async function moveToGroup(request: APIRequestContext, botId: string, groupId: string): Promise<void> {
    const res = await request.put(`/api/bots/${botId}/functional-group`, { data: { groupId } });
    expect(res.ok(), await res.text()).toBeTruthy();
  }

  async function openBotPage(page: Page): Promise<void> {
    await page.goto('/#/bot');
    await expect(page.locator('#nav-bot')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('functional-group-ungrouped')).toBeVisible();
  }

  async function readPins(page: Page): Promise<PinState | null> {
    return page.evaluate((key) => {
      const raw = localStorage.getItem(key);
      return raw == null ? null : JSON.parse(raw) as PinState;
    }, PIN_KEY);
  }

  async function pinNames(page: Page): Promise<string[]> {
    return pinArea(page).getByTestId('bot-pin-item').evaluateAll((els) => els.map((el) => el.getAttribute('data-bot-name') ?? ''));
  }

  async function boxOf(locator: Locator): Promise<{ x: number; y: number; width: number; height: number }> {
    const box = await locator.boundingBox();
    expect(box).toBeTruthy();
    return box!;
  }

  async function dropOn(target: Locator, payload: { text?: string; fileName?: string }): Promise<void> {
    await target.evaluate((el, spec) => {
      const transfer = new DataTransfer();
      if (spec.text != null) transfer.setData('text/plain', spec.text);
      if (spec.fileName) transfer.items.add(new File(['pin-drop'], spec.fileName, { type: 'text/plain' }));
      for (const type of ['dragenter', 'dragover', 'drop'] as const) {
        el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer }));
      }
    }, payload);
  }

  async function pinChrome(page: Page): Promise<{ heading: string; rest: string }> {
    const norm = (value: string) => value.replace(/\s+/g, ' ').trim();
    const area = pinArea(page);
    await expect(area.getByTestId('bot-pin-item')).toHaveCount(0);
    const headingNode = area.getByRole('heading').first();
    await expect(headingNode).toBeVisible();
    const heading = norm(await headingNode.innerText());
    const rest = norm((await area.innerText()).replace(heading, ''));
    expect(heading.length).toBeGreaterThan(0);
    expect(rest.length).toBeGreaterThan(0);
    return { heading, rest };
  }

  async function sessionText(request: APIRequestContext, sessionId: string): Promise<string> {
    const res = await request.get(`/api/sessions/${sessionId}`);
    expect(res.ok(), await res.text()).toBeTruthy();
    const { messages } = await res.json() as { messages?: { parts?: { type?: string; text?: string }[] }[] };
    return (messages ?? [])
      .flatMap((message) => message.parts ?? [])
      .filter((part) => part.type === 'text')
      .map((part) => part.text ?? '')
      .join('\n');
  }

  async function sendOnCanonical(page: Page, request: APIRequestContext, bot: Bot, text: string): Promise<void> {
    const pending = page.waitForRequest((req) => req.method() === 'POST' && /\/stream$/.test(new URL(req.url()).pathname));
    await page.locator('.play-main').getByLabel('消息内容').fill(text);
    await page.locator('.play-main').getByRole('button', { name: '发送', exact: true }).click();
    const req = await pending;
    expect(new URL(req.url()).pathname).toBe(`/api/sessions/${bot.canonicalSessionId}/stream`);
    await expect(page.locator('#playMessages .chat-turn--user .chat-bubble__body').filter({ hasText: text })).toBeVisible();
    await expect.poll(() => sessionText(request, bot.canonicalSessionId)).toContain(text);
  }

  test.beforeEach(async ({ request }) => {
    await setPins(request, UNTOUCHED);
  });

  test.afterAll(async ({ request }) => {
    await setPins(request, UNTOUCHED);
  });

  test('置顶区在左侧功能分组和未分组上方，群聊不在其中 [AC:bot-pin-area#AC-1]', async ({ page, request }) => {
    const boss = await superBot(request);
    const member = await createBot(request, `Pin member ${stamp()}`);
    const group = await createGroup(request, `Pin group ${stamp()}`);
    const room = await createRoom(request, `Pin room ${stamp()}`, [boss.id, member.id]);
    try {
      await openBotPage(page);
      const area = pinArea(page);
      await expect(area).toHaveCount(1);
      await expect(area).toBeVisible();

      const sideBox = await boxOf(sidebar(page));
      const pinBox = await boxOf(area);
      expect(pinBox.x).toBeGreaterThanOrEqual(sideBox.x - 1);
      expect(pinBox.x + pinBox.width).toBeLessThanOrEqual(sideBox.x + sideBox.width + 1);

      for (const id of [group.id, 'ungrouped']) {
        const section = groupSection(page, id);
        await expect(section).toBeVisible();
        const sectionBox = await boxOf(section);
        expect(pinBox.y + pinBox.height).toBeLessThanOrEqual(sectionBox.y + 2);
      }
      const roomRow = page.getByTestId('play-group-row').filter({ hasText: room.title });
      await expect(roomRow).toBeVisible();
      await expect(area.getByTestId('play-group-row')).toHaveCount(0);
      await expect(area).not.toContainText(room.title);
      expect(await pinNames(page)).not.toContain(room.title);
    } finally {
      await request.delete(`/api/bot-rooms/${room.id}`);
      await request.delete(`/api/bot-functional-groups/${group.id}`);
      await hideBot(request, member);
    }
  });

  test('普通 Bot 拖进置顶区后可见、不重复、刷新仍在且原分组不变 [AC:bot-pin-area#AC-2]', async ({ page, request }) => {
    const boss = await superBot(request);
    const bot = await createBot(request, `Pin guest ${stamp()}`);
    const group = await createGroup(request, `Pin home ${stamp()}`);
    await moveToGroup(request, bot.id, group.id);
    try {
      await openBotPage(page);
      await expect(pinByName(page, boss.name)).toHaveCount(1);
      await expect(draggableBot(page, group.id, bot.name)).toHaveCount(1);
      await expect(groupSection(page, 'ungrouped')).not.toContainText(bot.name);

      await draggableBot(page, group.id, bot.name).dragTo(pinArea(page));
      await expect(pinByName(page, bot.name)).toHaveCount(1);
      await expect(pinByName(page, bot.name)).toContainText(bot.name);
      await expect(pinByName(page, boss.name)).toHaveCount(1);
      await expect(groupSection(page, group.id).locator(`[data-bot-name="${bot.name}"]`)).toHaveCount(0);
      await expect(groupSection(page, 'ungrouped')).not.toContainText(bot.name);
      expect(await memberIds(request, group.id)).toContain(bot.id);

      await pinByName(page, bot.name).dragTo(pinArea(page));
      await expect(pinByName(page, bot.name)).toHaveCount(1);
      await expect(pinByName(page, boss.name)).toHaveCount(1);

      const pinned = await readPins(page);
      expect(pinned?.customized).toBe(true);
      expect(pinned?.ids.filter((id) => id === bot.id)).toEqual([bot.id]);
      expect(pinned?.ids).toContain(boss.id);

      await expect.poll(() => savedPinIds(request)).toContain(bot.id);
      await page.reload();
      await expect(page.getByTestId('functional-group-ungrouped')).toBeVisible();
      await expect(pinByName(page, bot.name)).toHaveCount(1);
      await expect(pinByName(page, boss.name)).toHaveCount(1);
      await expect(groupSection(page, group.id).locator(`[data-bot-name="${bot.name}"]`)).toHaveCount(0);
      await expect(groupSection(page, 'ungrouped')).not.toContainText(bot.name);
      expect(await memberIds(request, group.id)).toContain(bot.id);
      expect(await readPins(page)).toEqual(pinned);
    } finally {
      await request.delete(`/api/bot-functional-groups/${group.id}`);
      await hideBot(request, bot);
    }
  });

  test('未自定义时置顶区已有 Super Bot [AC:bot-pin-area#AC-3]', async ({ page }) => {
    await openBotPage(page);
    await expect(pinByName(page, 'Super Bot')).toHaveCount(1);
    await expect(pinByName(page, 'Super Bot')).toContainText('Super Bot');
    await expect(groupSection(page, 'ungrouped').locator('[data-bot-name="Super Bot"]')).toHaveCount(0);
    await expect(pinArea(page)).toHaveCount(1);
    expect((await readPins(page)) ?? UNTOUCHED).toMatchObject({ customized: false, ids: [] });
    expect(await pinNames(page)).toEqual(['Super Bot']);
  });

  test('拖出置顶区后刷新不回来，原分组保留，Super Bot 也可以取消 [AC:bot-pin-area#AC-4]', async ({ page, request }) => {
    const boss = await superBot(request);
    const bot = await createBot(request, `Pin leave ${stamp()}`);
    const group = await createGroup(request, `Pin stay ${stamp()}`);
    await moveToGroup(request, bot.id, group.id);
    try {
      await setPins(request, { customized: true, ids: [boss.id, bot.id], roomIds: [] });
      await openBotPage(page);
      await expect(pinByName(page, bot.name)).toHaveCount(1);
      await expect(pinByName(page, boss.name)).toHaveCount(1);
      await expect(groupSection(page, group.id).locator(`[data-bot-name="${bot.name}"]`)).toHaveCount(0);
      await expect(groupSection(page, 'ungrouped').locator('[data-bot-name="Super Bot"]')).toHaveCount(0);
      expect(await memberIds(request, group.id)).toContain(bot.id);

      await pinByName(page, bot.name).dragTo(page.locator('.play-main-col'));
      await expect(pinByName(page, bot.name)).toHaveCount(0);
      await expect(pinByName(page, boss.name)).toHaveCount(1);
      await expect(groupSection(page, group.id)).toContainText(bot.name);
      await expect(groupSection(page, 'ungrouped')).not.toContainText(bot.name);

      await pinByName(page, boss.name).dragTo(page.locator('.play-main-col'));
      await expect(pinByName(page, boss.name)).toHaveCount(0);
      await expect(groupSection(page, 'ungrouped')).toContainText(boss.name);

      await expect.poll(() => savedPinIds(request)).toEqual([]);
      await page.reload();
      await expect(groupSection(page, 'ungrouped')).toContainText(boss.name);
      await expect(groupSection(page, group.id)).toContainText(bot.name);
      await expect(pinByName(page, boss.name)).toHaveCount(0);
      await expect(pinByName(page, bot.name)).toHaveCount(0);
      const state = await readPins(page);
      expect(state?.customized).toBe(true);
      expect(state?.ids).toEqual([]);
    } finally {
      await request.delete(`/api/bot-functional-groups/${group.id}`);
      await hideBot(request, bot);
    }
  });

  test('点击置顶项打开原来的对话且可以继续发消息 [AC:bot-pin-area#AC-5]', async ({ page, request }) => {
    const boss = await superBot(request);
    const peer = await createBot(request, `Pin peer ${stamp()}`);
    const room = await createRoom(request, `Pin chat ${stamp()}`, [boss.id, peer.id]);
    const first = `pin-origin-${stamp()}`;
    const second = `pin-follow-${stamp()}`;
    // Store the message on the real conversation without running a model turn.
    await page.route(`**/api/sessions/${boss.canonicalSessionId}/stream`, async (route) => {
      const { message } = route.request().postDataJSON() as { message: string };
      const saved = await request.post(`/api/sessions/${boss.canonicalSessionId}/messages`, { data: { message, autoRun: false } });
      expect(saved.ok()).toBeTruthy();
      await route.fulfill({ contentType: 'text/event-stream', body: 'event: done\ndata: {}\n\n' });
    });
    try {
      await openBotPage(page);
      await expect(pinByName(page, boss.name)).toHaveCount(1);
      await pinByName(page, boss.name).click();
      await expect(page.locator('#playTitle')).toContainText(boss.name);
      await expect(page.getByTestId('play-group-chat')).toHaveCount(0);
      await expect(page.locator('.play-main').getByLabel('消息内容')).toBeEnabled();

      await sendOnCanonical(page, request, boss, first);
      await page.getByRole('button', { name: `打开群聊 ${room.title}`, exact: true }).click();
      await expect(page.getByTestId('play-group-chat')).toBeVisible();

      await pinByName(page, boss.name).click();
      await expect(page.getByTestId('play-group-chat')).toHaveCount(0);
      await expect(page.locator('.play-main.chat-panel')).not.toHaveAttribute('hidden');
      await expect(page.locator('#playTitle')).toContainText(boss.name);
      await expect(page.locator('#playMessages')).toContainText(first);
      await expect(page.locator('.play-main').getByLabel('消息内容')).toBeEnabled();

      await sendOnCanonical(page, request, boss, second);
      const transcript = await sessionText(request, boss.canonicalSessionId);
      expect(transcript).toContain(first);
      expect(transcript).toContain(second);
      const again = await superBot(request);
      expect(again.canonicalSessionId).toBe(boss.canonicalSessionId);
      expect(again.id).toBe(boss.id);
    } finally {
      await request.delete(`/api/bot-rooms/${room.id}`);
      await hideBot(request, peer);
    }
  });

  test('拖入文字、文件或落到置顶区外空白不会产生无名字空项 [AC:bot-pin-area#AC-6]', async ({ page, request }) => {
    const boss = await superBot(request);
    const bot = await createBot(request, `Pin list ${stamp()}`);
    try {
      await openBotPage(page);
      await expect(pinByName(page, boss.name)).toHaveCount(1);
      const before = await pinNames(page);
      expect(before.every((name) => name.trim().length > 0)).toBe(true);

      await dropOn(pinArea(page), { text: `loose text ${stamp()}` });
      await dropOn(pinArea(page), { fileName: `pin-drop-${stamp()}.txt` });
      await dropOn(page.locator('.play-main-col'), { text: `outside ${stamp()}` });
      await dropOn(page.locator('#playTitle'), { fileName: `outside-${stamp()}.txt` });
      await draggableBot(page, 'ungrouped', bot.name).dragTo(page.locator('.play-main-col'));

      const after = await pinNames(page);
      expect(after).toEqual(before);
      await expect(page.locator('[data-testid="bot-pin-item"][data-bot-name=""]')).toHaveCount(0);
      await expect(page.locator('[data-testid="bot-pin-item"]:not([data-bot-name])')).toHaveCount(0);
      const roster = (await listBots(request)).map((item) => item.name);
      expect(after.every((name) => roster.includes(name))).toBe(true);

      await pinByName(page, boss.name).click();
      await expect(page.locator('#playTitle')).toContainText(boss.name);
      await draggableBot(page, 'ungrouped', bot.name).click();
      await expect(page.locator('#playTitle')).toContainText(bot.name);
      await expect(groupSection(page, 'ungrouped')).toContainText(bot.name);
      await expect(page.locator('.play-main').getByLabel('消息内容')).toBeEnabled();
    } finally {
      await hideBot(request, bot);
    }
  });

  test('中英文下置顶区标题、空状态和提示跟随界面语言 [AC:bot-pin-area#AC-7]', async ({ page, request }) => {
    const hasHan = (value: string) => /\p{Script=Han}/u.test(value);
    const switchLanguage = async (menu: string, language: string) => {
      await page.getByRole('button', { name: menu, exact: true }).hover();
      await page.locator('[data-testid="language-toggle"]:visible').first().getByRole('button', { name: language, exact: true }).click();
    };
    await setPins(request, { customized: true, ids: [], roomIds: [] });
    try {
      await openBotPage(page);
      await expect(pinArea(page).getByTestId('bot-pin-item')).toHaveCount(0);

      const chinese = await pinChrome(page);
      expect(hasHan(chinese.heading)).toBe(true);
      expect(hasHan(chinese.rest)).toBe(true);

      // A reload before the choice reaches the daemon lets the old saved language overwrite it.
      const languageSaved = page.waitForResponse((res) => res.request().method() === 'PATCH'
        && res.url().includes('/api/user/preferences') && !!res.request().postData()?.includes('"lab.locale":"en"'));
      await switchLanguage('模型与外观', 'English');
      await languageSaved;
      await expect(page.locator('html')).toHaveAttribute('lang', /^en/);
      const english = await pinChrome(page);
      expect(hasHan(english.heading)).toBe(false);
      expect(hasHan(english.rest)).toBe(false);
      expect(english.heading).toMatch(/[A-Za-z]/);
      expect(english.rest).toMatch(/[A-Za-z]/);
      expect(english.heading).not.toBe(chinese.heading);
      expect(english.rest).not.toBe(chinese.rest);
      expect(chinese.heading).not.toContain(english.heading);
      expect(english.heading).not.toContain(chinese.heading);
      expect(chinese.rest).not.toContain(english.rest);
      expect(english.rest).not.toContain(chinese.rest);

      await page.reload();
      await expect(page.locator('html')).toHaveAttribute('lang', /^en/);
      await expect(pinArea(page).getByTestId('bot-pin-item')).toHaveCount(0);
      expect(await pinChrome(page)).toEqual(english);

      await switchLanguage('Model and appearance', '中文');
      await expect(page.locator('html')).toHaveAttribute('lang', /^zh/);
      expect(await pinChrome(page)).toEqual(chinese);
    } finally {
      // The language is saved on the shared daemon; the page may close before its next sync.
      await request.patch('/api/user/preferences', { data: { values: { 'lab.locale': 'zh' }, initialize: false } });
    }
  });
});

test.describe('room deletion', () => {
  const room = { id: 'deletion-test-room', title: 'Deletion test room', botIds: [], status: 'active' };

  // Mock only Room storage: browser checks must never delete a person's real rooms.
  async function mockRoom(page: Page, failFirst = false) {
    let exists = true;
    let attempts = 0;
    await page.route('**/api/bot-rooms', (route) => route.fulfill({ json: { rooms: exists ? [room] : [] } }));
    await page.route(`**/api/bot-rooms/${room.id}`, (route) => {
      if (route.request().method() !== 'DELETE') return route.fulfill({ json: { room } });
      attempts++;
      if (failFirst && attempts === 1) return route.fulfill({ status: 503, json: { error: 'Temporarily unavailable' } });
      exists = false;
      return route.fulfill({ json: { deleted: true } });
    });
    await page.goto('/#/bot');
    return { attempts: () => attempts };
  }

  function roomRow(page: Page): Locator {
    return page.getByTestId('play-group-row').filter({ hasText: room.title });
  }

  function menuTrigger(row: Locator): Locator {
    return row.getByRole('button', { name: `${room.title} 的更多操作` });
  }

  async function clickGroupDelete(row: Locator) {
    await menuTrigger(row).click();
    await row.getByTestId('play-group-delete').click();
  }

  async function openRoomSettings(page: Page) {
    await roomRow(page).click();
    await page.getByTestId('play-group-chat').getByRole('button', { name: '更多', exact: true }).click();
    await page.getByRole('button', { name: '群聊设置', exact: true }).click();
  }

  test('group deletion stays behind the menu [AC:play-group-delete-menu#AC-1] [AC:play-group-delete-menu#AC-2]', async ({ page }) => {
    await mockRoom(page);
    const row = roomRow(page);
    await expect(row.getByTestId('play-group-delete')).toBeHidden();
    await menuTrigger(row).focus();
    await page.keyboard.press('Enter');
    await expect(row.getByTestId('play-group-delete')).toBeVisible();
    await expect(row.getByTestId('play-group-delete')).toHaveAttribute('aria-label', `删除群聊 ${room.title}`);
  });

  test.describe('touch browser', () => {
    test.use({ hasTouch: true });

    test('touch opens the same menu [AC:play-group-delete-menu#AC-2]', async ({ page }) => {
      await mockRoom(page);
      const row = roomRow(page);
      await menuTrigger(row).tap();
      await expect(row.getByTestId('play-group-delete')).toBeVisible();
    });
  });

  test('confirming deletion removes a room after refresh [AC:bot-functional-groups#AC-1] [AC:bot-entry-simplification#AC-7] [AC:play-group-delete-menu#AC-3]', async ({ page }) => {
    await mockRoom(page);
    const row = roomRow(page);
    await expect(row).toBeVisible();
    await row.click();
    await expect(page.getByTestId('play-group-chat')).toBeVisible();
    page.once('dialog', (dialog) => dialog.accept());
    await clickGroupDelete(row);
    await expect(row).toHaveCount(0);
    await expect(page.getByTestId('play-group-chat')).toHaveCount(0);
    await page.reload();
    await expect(page.getByTestId('functional-group-ungrouped')).toBeVisible();
    await expect(row).toHaveCount(0);
  });

  test('cancel or failure preserves a room with a visible error and retry [AC:bot-functional-groups#AC-2] [AC:bot-entry-simplification#AC-7] [AC:play-group-delete-menu#AC-3]', async ({ page }) => {
    const state = await mockRoom(page, true);
    const row = roomRow(page);
    page.once('dialog', (dialog) => {
      expect(dialog.message()).toContain(room.title);
      expect(dialog.message()).toContain('成员 Bot 和私人对话会保留');
      return dialog.dismiss();
    });
    await clickGroupDelete(row);
    expect(state.attempts()).toBe(0);
    await expect(row).toBeVisible();
    page.once('dialog', (dialog) => dialog.accept());
    await clickGroupDelete(row);
    await expect(page.getByTestId('play-group-delete-error')).toContainText(/删除失败|没能删除/);
    await expect(row).toBeVisible();
    page.once('dialog', (dialog) => dialog.accept());
    await clickGroupDelete(row);
    await expect(row).toHaveCount(0);
    expect(state.attempts()).toBe(2);
  });

  test('a room explicitly saves its own shared facts and reloads them [AC:bot-functional-groups#AC-8]', async ({ page }) => {
    let entries: Record<string, string> = {};
    await page.route(`**/api/bot-rooms/${room.id}/messages*`, (route) => route.fulfill({ json: { messages: [], nextCursor: null, hasMore: false } }));
    await page.route(`**/api/bot-rooms/${room.id}/turns`, (route) => route.fulfill({ json: { turns: [] } }));
    await page.route(`**/api/bot-shared-context?scope=room&id=${room.id}`, (route) => {
      if (route.request().method() === 'PUT') entries = route.request().postDataJSON().entries;
      return route.fulfill({ json: { entries } });
    });
    await mockRoom(page);
    await openRoomSettings(page);
    const editor = page.getByTestId('room-shared-context');
    await editor.locator('summary').click();
    await editor.getByTestId('room-shared-add').click();
    await editor.getByTestId('room-shared-key').fill('deployment');
    await editor.getByTestId('room-shared-value').fill('room-specific target');
    await editor.getByTestId('room-shared-save').click();
    await expect(editor.getByRole('status')).toContainText(/已保存/);
    expect(entries).toEqual({ deployment: 'room-specific target' });
    await page.reload();
    await openRoomSettings(page);
    await editor.locator('summary').click();
    await expect(editor.getByTestId('room-shared-value')).toHaveValue('room-specific target');
  });
});

test.describe('row menu', () => {
  test.beforeEach(async ({ page }) => {
    const pins = JSON.stringify({ ids: [], roomIds: [], customized: true });
    await page.addInitScript((value) => localStorage.setItem('lab.botPins', value), pins);
    const bot = { id: 'menu-bot', name: 'Menu Bot', canonicalSessionId: 'menu-session', agentId: 'general' };
    const session = { id: bot.canonicalSessionId, title: bot.name, mode: 'chat', status: 'idle', agentId: 'general', metadata: { botId: bot.id, canonicalBotChat: true } };
    await page.route('**/api/bot-functional-groups', (route) => route.fulfill({ json: { groups: [] } }));
    await page.route('**/api/bot-pin-settings', (route) => route.fulfill({ json: { state: JSON.parse(pins) } }));
    await page.route('**/api/user/preferences', (route) => route.fulfill({ json: { scope: 'menu-test', values: { 'lab.locale': 'zh', 'lab.botPins': pins } } }));
    await page.route('**/api/bots', (route) => route.fulfill({ json: { bots: [bot] } }));
    await page.route((url) => url.pathname === '/api/sessions', (route) => route.fulfill({ json: { sessions: [session] } }));
    await page.route('**/api/bots/menu-bot/open', (route) => route.fulfill({ json: { bot, session } }));
    await page.route((url) => url.pathname === '/api/sessions/menu-session', (route) => route.fulfill({ json: { session, messages: [] } }));
  });

  const moreActions = (page: Page) => page.getByRole('button', { name: 'Menu Bot 的更多操作', exact: true }).first();

  test('Bot 列表操作属于当前行 [AC:bot-row-menu#AC-1]', async ({ page }) => {
    await page.goto('/#/bot');
    const trigger = moreActions(page);
    await expect(trigger).toBeVisible({ timeout: 5000 });
    await trigger.click();
    const actions = page.getByTestId('bot-row-actions');
    await expect(actions.getByRole('button')).toHaveCount(7);
    await actions.getByRole('button', { name: '查看定时任务' }).click();
    await expect(page.getByRole('dialog').getByTestId('bot-detail-tab-routines')).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Escape');
    await trigger.click();
    await actions.getByRole('button', { name: '查看详情' }).click();
    await expect(page.getByTestId('bot-detail-panel')).toBeVisible();
  });

  test('Bot 顶部精简并悬浮操作 [AC:bot-row-menu#AC-2]', async ({ page }) => {
    await page.goto('/#/bot');
    await page.locator('.list-item--bot-chat').first().click();
    const header = page.locator('.chat-panel-header--bot:visible').first();
    await expect(header).toHaveCSS('position', 'absolute', { timeout: 3000 });
    const actionsBox = await header.locator('.chat-panel-header__actions').boundingBox();
    const titleBox = await header.locator('#playTitle').boundingBox();
    expect(actionsBox!.x).toBeGreaterThan(titleBox!.x + titleBox!.width);
    await expect(header.locator('#playMeta')).toBeHidden();
    await header.locator('#playTitle button').click();
    await expect(page.getByTestId('bot-detail-panel')).toBeVisible();
  });

  test('分组与群聊写入选中的目标 [AC:bot-row-menu#AC-1]', async ({ page }) => {
    const group = { id: 'menu-team', name: 'Menu team', botIds: [], roomIds: [] };
    const room = { id: 'menu-room', title: 'Menu room', botIds: [], status: 'active' };
    await page.route('**/api/bot-functional-groups', (route) => route.fulfill({ json: { groups: [group] } }));
    await page.route('**/api/bot-rooms', (route) => route.fulfill({ json: { rooms: [room] } }));
    await page.route('**/api/bots/*/functional-group', (route) => route.fulfill({ json: { ok: true } }));
    await page.route('**/api/bot-rooms/menu-room/members', (route) => route.fulfill({ json: { room } }));
    await page.goto('/#/bot');
    const trigger = moreActions(page);
    const actions = page.getByTestId('bot-row-actions');
    for (const [action, target, suffix] of [['加入分组', 'Menu team', '/functional-group'], ['加入群聊', 'Menu room', '/menu-room/members']]) {
      await trigger.click();
      await actions.getByRole('button', { name: action, exact: true }).click();
      const refreshed = action === '加入分组' ? page.waitForResponse((res) => res.url().endsWith('/api/bot-functional-groups')) : Promise.resolve();
      const request = page.waitForRequest((req) => req.url().endsWith(suffix));
      await page.getByRole('dialog').getByRole('button', { name: target }).click();
      expect((await request).postDataJSON()).toEqual(action === '加入分组' ? { groupId: group.id } : { botId: expect.any(String) });
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await refreshed;
    }
  });

  test('隐藏操作只出现在菜单且允许取消 [AC:bot-row-menu#AC-3]', async ({ page }) => {
    await page.goto('/#/bot');
    const row = page.locator('.list-item--bot-chat').filter({ has: page.getByTestId('bot-row-menu') }).first();
    await row.hover();
    await expect(row.locator('.session-item__delete')).toHaveCount(0);
    await row.getByTestId('bot-row-menu').click();
    page.once('dialog', async (dialog) => {
      expect(dialog.message()).toContain('隐藏');
      await dialog.dismiss();
    });
    await page.getByTestId('bot-row-actions').getByRole('button', { name: '隐藏 Bot', exact: true }).click();
    await expect(row).toBeVisible();
  });

  test('目标弹窗长列表在小屏内滚动 [AC:bot-row-menu#AC-4]', async ({ page }) => {
    await page.route('**/api/bot-functional-groups', (route) => route.fulfill({ json: { groups: Array.from({ length: 30 }, (_, i) => ({ id: String(i), name: `功能分组 ${i}`, botIds: [] })) } }));
    await page.goto('/#/bot');
    await page.getByTestId('bot-row-menu').first().click();
    await page.getByTestId('bot-row-actions').getByRole('button', { name: '加入分组', exact: true }).click();
    const dialog = page.getByRole('dialog');
    for (const width of [907, 360]) {
      await page.setViewportSize({ width, height: 640 });
      const box = await dialog.boundingBox();
      expect(box!.width).toBeLessThanOrEqual(480);
      expect(box!.x).toBeGreaterThanOrEqual(12);
      await expect(dialog.getByRole('button', { name: '取消', exact: true })).toBeInViewport();
      const list = dialog.locator('.bot-row-dialog__body');
      await expect(list).toHaveCSS('overflow-y', 'auto');
      await expect(dialog.locator('.bot-row-dialog__head')).toHaveCSS('padding-left', '24px');
      await list.evaluate((node) => node.scrollTop = node.scrollHeight);
      await expect(dialog.getByRole('button', { name: '功能分组 29', exact: true })).toBeInViewport();
    }
  });

  test('标题浮层和低干扰摘要 [AC:chat-floating-chrome#AC-1] [AC:chat-floating-chrome#AC-2]', async ({ page }) => {
    await page.goto('/#/bot');
    const row = page.locator('.list-item--bot-chat').first();
    await row.click();
    const header = page.locator('.chat-panel-header--bot:visible').first();
    await expect(header).toHaveCSS('position', 'absolute', { timeout: 1500 });
    await expect(row).toHaveCSS('border-radius', '0px');
    await expect(row).toHaveCSS('border-top-width', '0px');
    await page.evaluate(() => {
      const recap = document.createElement('div');
      recap.className = 'session-recap';
      recap.textContent = '摘要';
      document.querySelector('.chat-panel-body')!.append(recap);
    });
    await expect(page.locator('.session-recap').last()).toHaveCSS('border-top-width', '0px');
  });

  test('删除 Bot 明确保留记录且可取消 [AC:bot-delete#AC-3]', async ({ page }) => {
    await page.goto('/#/bot');
    const trigger = moreActions(page);
    await trigger.click();
    page.once('dialog', async (dialog) => {
      expect(dialog.message()).toContain('保留');
      await dialog.dismiss();
    });
    await page.getByTestId('bot-row-actions').getByRole('button', { name: '删除 Bot', exact: true }).click();
    await expect(trigger).toBeVisible();
    await page.route('**/api/bots/menu-bot', (route) => route.fulfill({ status: 409, json: { error: 'Task still running' } }));
    await trigger.click();
    page.once('dialog', (dialog) => dialog.accept());
    await page.getByTestId('bot-row-actions').getByRole('button', { name: '删除 Bot', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Task still running' })).toBeVisible();
  });

  test('顶部操作统一在更多菜单 [AC:chat-header-menu-only#AC-1]', async ({ page }) => {
    await page.goto('/#/bot');
    await page.locator('.list-item--bot-chat').first().click();
    const header = page.locator('.chat-panel-header--bot:visible').first();
    await expect(header.locator(':scope > .chat-panel-header__actions > .rail-toggle')).toHaveCount(0);
    await expect(header.locator('#btnCancelSession')).toHaveCount(0);
    const more = header.locator('.more-menu > button');
    await more.click();
    await expect(header.locator('#btnRunSession')).toHaveCount(0);
    const toggle = header.getByRole('menuitem', { name: /信息栏/ });
    const initial = await toggle.getAttribute('aria-expanded');
    await toggle.click();
    await more.click();
    await expect(toggle).toHaveAttribute('aria-expanded', String(initial !== 'true'));
    await toggle.click();
    await more.click();
    await expect(toggle).toHaveAttribute('aria-expanded', initial!);
  });
});
