import { test, expect } from '@playwright/test';

test.describe('Chat basics', () => {
  test('a new conversation shows the pending message, streams the reply and survives reload [AC:chat-basics#AC-1] [AC:chat-basics#AC-2] [AC:night-runtime-reliability#AC-2] [AC:chat-basics#AC-3] [AC:chat-basics#AC-4]', async ({ page }) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/api/chat/stream', async (route) => {
      await held;
      await route.continue();
    });

    await page.goto('/#/chat');
    const content = `e2e history ${Date.now()}`;
    const box = page.locator('#playMessages');
    const messages = box.locator('.chat-turn--user .chat-bubble__body');
    const reply = box.locator('.chat-turn--assistant .chat-bubble__body').last();
    const item = page.locator('#sessionListMini .list-item--session', { hasText: content });

    const [res] = await Promise.all([
      page.waitForResponse('**/api/chat/stream'),
      test.step('show the message and waiting indicator before the reply', async () => {
        await page.getByLabel('消息内容').fill(content);
        await page.getByRole('button', { name: '发送' }).click();
        await expect(messages.last()).toContainText(content);
        await expect(page.locator('#playInput')).toHaveValue('');
        const live = box.locator('.chat-turn--streaming .stream-live');
        await expect(live.locator('.stream-live__dot')).toHaveCount(3);
        await expect(live.locator('.stream-live__phase')).toHaveText('等待模型');
        await expect(live.locator('.stream-live__pace')).toHaveText(/\d+\.\ds/);
      }).finally(release)
    ]);

    await test.step('receive a durable streamed reply and list the session', async () => {
      expect(res.headers()['content-type']).toContain('text/event-stream');
      const wire = await res.text();
      expect(wire).toContain('event: result');
      expect(wire).toContain('"durableAssistantIds":true');
      expect(wire).toMatch(/"type":"assistant_saved","messageId":"[^"]+"/);
      await expect(box.locator('.chat-turn--streaming')).toHaveCount(0, { timeout: 60_000 });
      await expect(messages.last()).toContainText(content);
      await expect(reply).not.toBeEmpty();
      await expect(item).toBeVisible();
    });

    await test.step('reload and reopen the conversation from the list', async () => {
      await page.reload();
      await item.click();
      await expect(messages.first()).toContainText(content);
      await expect(reply).not.toBeEmpty();
    });
  });
});
