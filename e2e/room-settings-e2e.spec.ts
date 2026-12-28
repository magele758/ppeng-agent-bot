import { test, expect } from './helpers/bot-pair';

test('群聊设置改名称与任务协作模式在刷新后一并持久化 [AC:group-chat-settings-save#AC-1] [AC:group-chat-settings-save#AC-2] [AC:group-chat-settings-save#AC-3] [AC:room-task-collaboration#AC-1]', async ({
  page,
  request,
  botPair
}) => {
  const title = `Settings save ${crypto.randomUUID()}`;
  const renamed = `${title} 已改`;
  const response = await request.post('/api/bot-rooms', {
    data: { title, botIds: botPair.slice(0, 2).map((bot) => bot.id) }
  });
  expect(response.ok()).toBeTruthy();
  const { room } = await response.json();

  const openSettings = async (roomTitle: string) => {
    await page.getByRole('button', { name: `打开群聊 ${roomTitle}`, exact: true }).click();
    const panel = page.getByTestId('play-group-chat');
    await panel.getByRole('button', { name: '更多', exact: true }).click();
    await panel.getByRole('button', { name: '群聊设置', exact: true }).click();
    return page.getByTestId('room-settings');
  };

  let testError: unknown;
  try {
    await page.goto('/#/bot');
    const settings = await openSettings(title);

    await expect(settings.getByTestId('room-save')).toBeVisible();
    await expect(settings.getByTestId('room-save')).toBeEnabled({ timeout: 5000 });
    const saveBox = await settings.getByTestId('room-save').boundingBox();
    const titleBox = await settings.getByTestId('room-settings-title').boundingBox();
    const panelBox = await settings.boundingBox();
    expect(saveBox).toBeTruthy();
    expect(titleBox).toBeTruthy();
    expect(panelBox).toBeTruthy();
    expect(saveBox!.y).toBeGreaterThanOrEqual(panelBox!.y);
    expect(titleBox!.y).toBeGreaterThanOrEqual(panelBox!.y);
    expect(saveBox!.y + saveBox!.height).toBeLessThanOrEqual(panelBox!.y + panelBox!.height + 8);
    expect(titleBox!.y + titleBox!.height).toBeLessThanOrEqual(panelBox!.y + panelBox!.height + 8);

    await settings.getByTestId('room-settings-title').fill(renamed);
    await settings.getByTestId('room-save').click();
    await expect(settings.getByRole('status').filter({ hasText: '已保存' })).toBeVisible();
    await expect.poll(async () => (await (await request.get(`/api/bot-rooms/${room.id}`)).json()).room.title).toBe(renamed);

    await page.getByTestId('group-reply-mode-task-collaboration').check();
    await expect
      .poll(async () => (await (await request.get(`/api/bot-rooms/${room.id}`)).json()).room.replyMode)
      .toBe('task-collaboration');

    await page.reload();
    await openSettings(renamed);
    await expect(page.getByTestId('room-settings-title')).toHaveValue(renamed);
    await expect(page.getByTestId('group-reply-mode-task-collaboration')).toBeChecked();
    await expect(page.getByTestId('group-reply-mode-coordinator')).toBeEnabled();
    await expect(page.getByTestId('group-reply-mode-all-members')).toBeEnabled();
  } catch (err) {
    testError = err;
    throw err;
  } finally {
    const deleted = await request.delete(`/api/bot-rooms/${room.id}`);
    if (!testError) expect(deleted.ok()).toBeTruthy();
  }
});
