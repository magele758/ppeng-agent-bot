import { randomUUID } from 'node:crypto';
import { test as base, expect, type APIResponse, type Locator, type Page, type Response } from '@playwright/test';

type CreatedBot = { id: string; canonicalSessionId: string; faceStyle?: string };

const test = base.extend<{ owned: { bots: CreatedBot[]; roomIds: string[] } }>({
  owned: async ({ request }, use) => {
    const owned = { bots: [] as CreatedBot[], roomIds: [] as string[] };
    try {
      await use(owned);
    } finally {
      for (const roomId of owned.roomIds) {
        await expect.soft(await request.delete(`/api/bot-rooms/${roomId}`)).toBeOK();
      }
      for (const bot of owned.bots) {
        await expect.soft(await request.delete(`/api/bots/${bot.id}`)).toBeOK();
        await expect.soft(await request.delete(`/api/sessions/${bot.canonicalSessionId}`)).toBeOK();
      }
    }
  }
});

function creationForm(page: Page) {
  return page.getByRole('form', { name: '新建 Bot', exact: true });
}

function botChatRow(page: Page, name: string) {
  return page.locator('#sessionListMini .list-item--bot-chat').filter({
    has: page.getByText(name, { exact: true })
  });
}

async function recordCreatedBot(response: APIResponse | Response, bots: CreatedBot[]) {
  expect(response.status(), await response.text()).toBe(201);
  const { bot } = await response.json() as { bot: CreatedBot };
  bots.push(bot);
  return bot;
}

async function submitBot(page: Page, form: Locator, bots: CreatedBot[]) {
  const [response] = await Promise.all([
    page.waitForResponse(result => result.request().method() === 'POST' && new URL(result.url()).pathname === '/api/bots'),
    form.getByTestId('bot-create-submit').click()
  ]);
  const bot = await recordCreatedBot(response, bots);
  await expect(form).toHaveCount(0);
  return bot;
}

async function openManagementCreation(page: Page) {
  await page.goto('/#/agents/bots');
  await page.getByTestId('bot-create-open').click();
  return creationForm(page);
}

test('Bot management searches the roster and opens a focused creation panel with cancel and retry [AC:bot-entry-simplification#AC-4] [AC:bot-entry-simplification#AC-3]', async ({ page, owned }) => {
  await page.goto('/#/agents/bots');
  const view = page.locator('#botsView');
  const search = view.getByRole('searchbox', { name: '搜索 Bot' });
  await expect(search).toBeVisible();
  await expect(view.getByText('团队工作', { exact: true })).toHaveCount(0);
  await expect(view.getByText('运行限制', { exact: true })).toHaveCount(0);
  await expect(view.getByTestId('bot-group-open')).toHaveCount(0);
  const detail = view.getByTestId('bot-detail');
  await expect(detail).toHaveCount(0);
  const cards = view.locator('[data-testid^="bot-card-"]');
  const firstName = await cards.first().locator('.ag-card__title').innerText();
  await search.fill(firstName);
  await cards.filter({ has: page.getByText(firstName, { exact: true }) }).click();
  await expect(detail.getByRole('heading', { name: firstName, exact: true })).toBeVisible();
  await expect(detail).toHaveCount(1);

  let attempts = 0;
  await page.route('**/api/bots', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    attempts += 1;
    if (attempts === 1) return route.fulfill({ status: 503, json: { error: 'Probe unavailable' } });
    return route.continue();
  });
  const open = page.getByTestId('bot-create-open');
  const form = creationForm(page);
  await open.click();
  await expect(form).toBeVisible();
  await expect(search).toHaveCount(0);
  await expect(cards).toHaveCount(0);
  await form.getByRole('button', { name: '取消', exact: true }).click();
  expect(attempts).toBe(0);
  await expect(search).toBeVisible();

  await open.click();
  const submit = form.getByTestId('bot-create-submit');
  await expect(submit).toBeDisabled();
  await expect(form.getByLabel('显示标题', { exact: true })).not.toBeVisible();
  const name = `Focused Bot ${randomUUID()}`;
  await form.getByTestId('bot-create-name').fill(name);
  await submit.click();
  await expect(form.getByRole('alert')).toContainText('Probe unavailable');
  await expect(form).toBeVisible();
  await expect(cards).toHaveCount(0);
  const bot = await submitBot(page, form, owned.bots);
  await expect(page.locator('#playTitle')).toHaveText(name);
  expect(attempts).toBe(2);
  await page.goto('/#/agents/bots');
  await expect(cards.filter({ has: page.getByText(name, { exact: true }) })).toHaveCount(1);
  await expect(view.getByTestId(`bot-card-${bot.id}`)).toBeVisible();
});

test('chat creation previews optional appearance and preserves inputs on retry or cancel [AC:bot-settings-flow#AC-10] [AC:bot-settings-flow#AC-12]', async ({ page, request }) => {
  const response = await request.get('/api/bot-work/default');
  await expect(response).toBeOK();
  const { bot: originalBot } = await response.json() as { bot: { id: string; name: string } };
  const roster = await request.get('/api/bots');
  await expect(roster).toBeOK();
  const { bots: before } = await roster.json() as { bots: { name: string }[] };
  let posts = 0;
  await page.route('**/api/bots', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    posts += 1;
    return route.fulfill({ status: 503, json: { error: 'Try again' } });
  });
  await page.addInitScript(id => localStorage.setItem('lab.selectedBot', id), originalBot.id);
  await page.goto('/#/bot');
  const title = page.locator('#playTitle');
  await expect(title).toHaveText(originalBot.name);
  await page.locator('#btnPlayCreate').click();
  await page.getByRole('menuitem', { name: '新建 Bot', exact: true }).click();
  const form = creationForm(page);
  const submit = form.getByTestId('bot-create-submit');
  const nameInput = form.getByTestId('bot-create-name');
  await expect(submit).toBeDisabled();
  await nameInput.fill(originalBot.name);
  await expect(submit).toBeDisabled();
  await expect(form.getByRole('alert')).toContainText('已经有同名的 Bot');

  await expect(form.getByLabel('显示标题', { exact: true })).not.toBeVisible();
  await form.locator('summary').click();
  await expect(form.getByLabel('显示标题', { exact: true })).toBeVisible();
  await expect(form.getByLabel('希望它做什么？', { exact: true })).toBeVisible();
  await expect(form.getByRole('group', { name: '脸型', exact: true })).toBeVisible();
  await expect(form.getByRole('group', { name: '颜色', exact: true })).toBeVisible();
  await expect(form.getByRole('radiogroup', { name: '表情图标' })).toHaveCount(0);
  await expect(form.getByTestId('bot-create-avatar-url')).toHaveCount(0);
  await expect(form.getByRole('button', { name: '高级选项', exact: true })).toHaveCount(0);
  const preview = form.getByTestId('bot-face-choice-preview');
  const generatedFace = () => Promise.all([preview.getAttribute('data-bot-shape'), preview.getAttribute('data-bot-color')]);
  await nameInput.fill('Face Preview A');
  const firstFace = await generatedFace();
  await nameInput.fill('Face Preview B');
  await expect.poll(generatedFace).not.toEqual(firstFace);
  await expect(preview).toHaveAttribute('aria-label', 'Face Preview B 的机器人头像');

  const name = `Retry Face Bot ${randomUUID()}`;
  await nameInput.fill(name);
  const titleInput = form.getByTestId('bot-create-title');
  const description = form.getByTestId('bot-create-description');
  const heart = form.getByRole('button', { name: '心形', exact: true });
  const blue = form.getByRole('button', { name: '蓝', exact: true });
  await titleInput.fill('My title');
  await description.fill('My description');
  await heart.click();
  await blue.click();
  await expect(heart).toHaveAttribute('aria-pressed', 'true');
  await expect(blue).toHaveAttribute('aria-pressed', 'true');
  await expect(preview).toHaveAttribute('data-bot-shape', 'heart');
  await expect(preview).toHaveAttribute('data-bot-color', 'blue');
  await submit.click();
  await expect(form.getByRole('alert')).toContainText('创建失败');
  await expect(nameInput).toHaveValue(name);
  await expect(titleInput).toHaveValue('My title');
  await expect(description).toHaveValue('My description');
  await expect(heart).toHaveAttribute('aria-pressed', 'true');
  await expect(blue).toHaveAttribute('aria-pressed', 'true');
  await submit.click();
  await expect.poll(() => posts).toBe(2);
  await form.getByRole('button', { name: '取消', exact: true }).click();
  await expect(form).toHaveCount(0);
  await expect(title).toHaveText(originalBot.name);
  const after = await request.get('/api/bots');
  await expect(after).toBeOK();
  expect((await after.json()).bots.map((bot: { name: string }) => bot.name)).toEqual(before.map(bot => bot.name));
});

test('generated and customized Bot faces persist across one reload, chat and a shared room [AC:bot-settings-flow#AC-11]', async ({ page, request, owned }) => {
  const appearances: { bot: CreatedBot; name: string; shape: string; color: string; custom: boolean }[] = [];
  const title = page.locator('#playTitle');
  const customFields = { title: 'Persistent face title', description: 'Persistent face description' };
  for (const custom of [true, false]) {
    const name = `Face ${custom ? 'custom' : 'generated'} ${randomUUID()}`;
    const form = await openManagementCreation(page);
    await form.getByTestId('bot-create-name').fill(name);
    if (custom) {
      await form.locator('summary').click();
      await form.getByTestId('bot-create-title').fill(customFields.title);
      await form.getByTestId('bot-create-description').fill(customFields.description);
      await form.getByRole('button', { name: '六边形', exact: true }).click();
      await form.getByRole('button', { name: '蓝', exact: true }).click();
    }
    const preview = form.getByTestId('bot-face-choice-preview');
    const shape = await preview.getAttribute('data-bot-shape');
    const color = await preview.getAttribute('data-bot-color');
    expect(shape).toMatch(/^(?!empty$).+/);
    expect(color).toMatch(/^(?!empty$).+/);
    const bot = await submitBot(page, form, owned.bots);
    appearances.push({ bot, name, shape: shape!, color: color!, custom });
    await expect(page).toHaveURL(/#\/bot/);
    await expect(title).toHaveText(name);
  }

  const botIds = appearances.map(({ bot }) => bot.id);
  const roomTitle = `Face room ${randomUUID()}`;
  const roomResponse = await request.post('/api/bot-rooms', { data: { title: roomTitle, botIds, hostBotId: botIds[0] } });
  await expect(roomResponse).toBeOK();
  const { room } = await roomResponse.json() as { room: { id: string } };
  owned.roomIds.push(room.id);
  await page.reload();
  await expect(title).toHaveText(appearances[appearances.length - 1].name);

  const verifyFace = async (face: Locator, { shape, color }: { shape: string; color: string }) => {
    await expect(face).toHaveAttribute('data-bot-shape', shape);
    await expect(face).toHaveAttribute('data-bot-color', color);
    await expect(face).toHaveAttribute('data-face-working', 'false');
  };
  for (const appearance of appearances) {
    const { bot, name, shape, color, custom } = appearance;
    const result = await request.get(`/api/bots/${bot.id}`);
    await expect(result).toBeOK();
    const { bot: saved } = await result.json();
    expect(saved.name).toBe(name);
    expect(saved.avatar ?? null).toBeNull();
    if (custom) expect(saved).toMatchObject({ ...customFields, faceShape: shape, faceColor: color });

    const row = botChatRow(page, name);
    await verifyFace(row.locator('[data-bot-shape]').first(), appearance);
    await row.click();
    await expect(title).toHaveText(name);
    await verifyFace(page.locator('.chat-panel-header--bot [data-bot-shape]'), appearance);
    await verifyFace(page.getByTestId('composer-bot-face'), appearance);
  }

  await page.getByRole('button', { name: `打开群聊 ${roomTitle}`, exact: true }).click();
  await page.getByTestId('play-group-chat').getByRole('button', { name: '更多', exact: true }).click();
  await page.getByRole('button', { name: '群聊设置', exact: true }).click();
  for (const appearance of appearances) {
    await verifyFace(page.getByTestId(`room-member-face-${appearance.bot.id}`), appearance);
  }
});

test('Bloub creation, edit, animation and reduced motion [AC:bot-bloub-dynamic#AC-1] [AC:bot-bloub-dynamic#AC-2] [AC:bot-bloub-dynamic#AC-3]', async ({ page, request, owned }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  // Leave room for the Bot row alongside the fixtures created by earlier specs.
  await page.setViewportSize({ width: 1280, height: 1024 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const form = await openManagementCreation(page);
  const name = `Bloub test ${randomUUID()}`;
  await form.getByTestId('bot-create-name').fill(name);
  await form.locator('summary').click();
  await expect(form.getByTestId('bot-face-style-classic')).toBeVisible();
  await expect(form.getByTestId('bot-face-style-soft')).toBeVisible();
  await form.getByTestId('bot-face-style-bloub').click();
  await form.getByRole('button', { name: '珊瑚', exact: true }).click();
  const preview = form.getByTestId('bot-face-choice-preview');
  await expect(preview).toHaveAttribute('data-bloub-ready', 'true');
  await expect(preview).toHaveAttribute('data-bloub-color', 'coral');
  const silhouette = await preview.getAttribute('data-bloub-face');
  const bot = await submitBot(page, form, owned.bots);
  expect(bot.faceStyle).toBe('bloub');
  await expect(page).toHaveURL(/#\/bot(?:$|[?/])/);
  await expect(page.locator('#playTitle')).toHaveText(name);

  await page.goto('/#/agents/bots');
  const card = page.getByTestId(`bot-card-${bot.id}`);
  const cardFace = card.locator('[data-bloub-face]');
  await expect(cardFace).toHaveAttribute('data-bloub-face', silhouette!);
  await expect(cardFace).toHaveAttribute('data-bloub-color', 'coral');
  await card.click();
  const detail = page.getByTestId('bot-detail');
  const appearance = detail.locator('summary').filter({ hasText: '外观' });
  await appearance.click();
  const botPath = `/api/bots/${bot.id}`;
  const [updated] = await Promise.all([
    page.waitForResponse(result => result.request().method() === 'PATCH' && new URL(result.url()).pathname === botPath),
    detail.getByRole('button', { name: '薄荷', exact: true }).click()
  ]);
  expect(updated.status(), await updated.text()).toBe(200);
  const saved = await request.get(botPath);
  await expect(saved).toBeOK();
  expect((await saved.json()).bot).toMatchObject({ faceStyle: 'bloub', faceColor: 'mint' });
  await page.reload();
  await expect(cardFace).toHaveAttribute('data-bloub-color', 'mint');
  await expect(cardFace).toHaveAttribute('data-bloub-face', silhouette!);
  await card.click();
  await appearance.click();
  await expect(detail.getByTestId('bot-face-style-bloub')).toHaveAttribute('aria-pressed', 'true');

  let activeWorkCount = 1;
  await page.route('**/api/bot-work/status', route => route.fulfill({ json: { bots: [{ bot, activeWorkCount }] } }));
  await detail.getByRole('button', { name: '打开对话', exact: true }).click();
  await expect(page.locator('#playTitle')).toHaveText(name);
  await page.mouse.move(0, 0);
  const face = botChatRow(page, name).locator('[data-bloub-face]');
  const orbit = face.locator('[data-bloub-orbit]');
  await expect(face).toBeInViewport();
  await expect(face).toHaveAttribute('data-face-working', 'true');
  await expect(face).toHaveAttribute('data-bloub-animated', 'true');
  const before = await orbit.getAttribute('transform');
  await expect.poll(() => orbit.getAttribute('transform')).not.toBe(before);
  await expect(face).toHaveAttribute('data-bloub-face', silhouette!);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(face).toHaveAttribute('data-bloub-animated', 'false');
  await expect.poll(() => face.evaluate(svg => svg.getAnimations({ subtree: true }).length)).toBe(0);
  // Bloub draws through requestAnimationFrame, independently of the Web Animations API.
  const reducedTransforms = await orbit.evaluate(async element => {
    const first = element.getAttribute('transform');
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    return [first, element.getAttribute('transform')];
  });
  expect(reducedTransforms[1]).toBe(reducedTransforms[0]);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect(face).toHaveAttribute('data-bloub-animated', 'true');
  activeWorkCount = 0;
  await expect(face).toHaveAttribute('data-face-working', 'false');
  await expect(face).toHaveAttribute('data-bloub-animated', 'false');
  expect(errors).toEqual([]);
});

const SOFT_APPEARANCES = [
  ['pebble', 'butter', 'neutral'],
  ['squish', 'peach', 'happy'],
  ['capsule', 'coral', 'curious'],
  ['cloud', 'blush', 'sleepy'],
  ['drop', 'lilac', 'wink'],
  ['bean', 'sky', 'content'],
  ['nub', 'mint', 'wide'],
  ['pillow', 'sage', 'shy']
] as const;

test('all picker soft shapes persist through the real API [AC:bot-soft-create-runtime#AC-1]', async ({ request, owned }) => {
  for (const [faceShape, faceColor, faceExpression] of SOFT_APPEARANCES) {
    const appearance = { faceStyle: 'soft', faceShape, faceColor, faceExpression };
    const response = await request.post('/api/bots', { data: { name: `Soft ${faceShape} ${randomUUID()}`, ...appearance } });
    const bot = await recordCreatedBot(response, owned.bots);
    const saved = await request.get(`/api/bots/${bot.id}`);
    await expect(saved).toBeOK();
    expect((await saved.json()).bot).toMatchObject(appearance);
  }
});

test('soft creation preview survives submit and reload [AC:bot-soft-create-runtime#AC-2]', async ({ page, owned }) => {
  const form = await openManagementCreation(page);
  const name = `Soft UI ${randomUUID()}`;
  await form.getByTestId('bot-create-name').fill(name);
  await form.locator('summary').click();
  await form.getByRole('button', { name: '软萌机器人', exact: true }).click();
  const preview = form.getByTestId('bot-face-choice-preview');
  const attributes = ['data-soft-bot-face', 'data-soft-bot-color', 'data-soft-bot-expression'];
  const values = await Promise.all(attributes.map(attribute => preview.getAttribute(attribute)));
  const bot = await submitBot(page, form, owned.bots);
  expect(bot.faceStyle).toBe('soft');
  await expect(page.locator('#playTitle')).toHaveText(name);
  await page.goto('/#/agents/bots');
  await page.reload();
  const face = page.getByTestId(`bot-card-${bot.id}`).locator('[data-soft-bot-face]');
  for (const [index, attribute] of attributes.entries()) {
    await expect(face).toHaveAttribute(attribute, values[index]!);
  }
});
