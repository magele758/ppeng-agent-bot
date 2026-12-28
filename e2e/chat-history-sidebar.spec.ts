import { expect, test } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

function replicaName(id: string) {
  const bytes = Buffer.from('sand.client.slice.account.fixture.transcript.replicas.' + id);
  const bits = [...bytes].map(n => n.toString(2).padStart(8, '0')).join('');
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  return bits.match(/.{1,5}/g)!.map(chunk => alphabet[parseInt(chunk.padEnd(5, '0'), 2)]).join('') + '.blob';
}

test.describe('Local Grok history', () => {
  test('the conversation list, not the Bot list, opens ordered read-only history alongside a broken replica [AC:grok-local-history#AC-1] [AC:grok-local-history#AC-2] [AC:grok-local-history#AC-3] [AC:bot-sidebar-routing#AC-2]', async ({ page }, testInfo) => {
    // Playwright owns and clears this directory.
    const dir = testInfo.outputPath('grok-cache');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, replicaName('abcd1234-1234-1234-1234-123456789abc')), JSON.stringify({ schemaVersion: 1, value: { entries: [
      { kind: 'message', role: 'user', content: 'fixture question', seq: 1 },
      { kind: 'send-message', message: { type: 'text', content: 'fixture answer' }, seq: 2 }
    ] } }));
    await writeFile(join(dir, replicaName('abcd1234-1234-1234-1234-123456789abd')), '{');
    await writeFile(join(dir, 'other.blob'), 'unrelated');

    const source = page.locator('#sessionListMini').getByRole('button', { name: 'Grok Bot（本机）' });
    await page.goto('/#/bot');
    await expect(page.getByTestId('functional-group-ungrouped')).toBeVisible();
    await expect(source).toHaveCount(0);
    await page.goto('/#/chat');
    await expect(source).toBeVisible();

    await source.click();
    const dialog = page.getByRole('dialog', { name: 'Grok Bot（本机）' });
    await dialog.locator('input[type=file]').setInputFiles(dir);
    await expect(dialog.getByRole('status')).toContainText('1 个缓存文件');
    await dialog.getByRole('button', { name: 'fixture question' }).click();
    await expect(dialog.getByRole('listitem')).toHaveText([/用户.*fixture question/, /Grok Bot.*fixture answer/]);
    await expect(dialog.getByRole('textbox')).toHaveCount(0);
    await dialog.getByRole('button', { name: '返回会话列表' }).click();
    await expect(dialog.getByRole('button', { name: 'fixture question' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });

  test('reopens a previously authorized folder after reload', async ({ page }) => {
    await page.addInitScript(({ name }) => {
      Object.defineProperty(window, 'showDirectoryPicker', { value: async () => {
        const root = await navigator.storage.getDirectory();
        const handle = await root.getFileHandle(name, { create: true });
        const writer = await handle.createWritable();
        await writer.write(JSON.stringify({ schemaVersion: 1, value: { entries: [
          { kind: 'message', role: 'user', content: 'remembered conversation' }
        ] } }));
        await writer.close();
        return root;
      } });
    }, { name: replicaName('abcd1234-1234-1234-1234-123456789abc') });
    await page.goto('/#/chat');
    const source = page.locator('#sessionListMini').getByRole('button', { name: 'Grok Bot（本机）' });
    await source.click();
    await page.getByRole('button', { name: '选择缓存目录' }).click();
    const row = page.getByRole('button', { name: 'remembered conversation' });
    await expect(row).toBeVisible();
    await page.reload();
    await source.click();
    await row.click();
    await expect(page.getByRole('listitem').filter({ hasText: 'remembered conversation' })).toBeVisible();
  });
});

test.describe('History startup', () => {
  test('opened Bot shows history while the task list is pending [AC:history-startup-contention#AC-3]', async ({ page }) => {
    const bot = { id: 'history-bot', name: 'History', agentId: 'general', canonicalSessionId: 'history-chat' };
    const session = { id: bot.canonicalSessionId, title: bot.name, status: 'idle', mode: 'chat', agentId: bot.agentId, metadata: { botId: bot.id, canonicalBotChat: true } };
    await page.route('**/api/**', route => route.fulfill({ status: 503, json: { error: 'offline' } }));
    await page.route('**/api/auth/me', route => route.fulfill({ json: { loginRequired: false } }));
    const opened = page.waitForResponse(r => r.url().endsWith('/api/bots/history-bot/open'));
    const tasks = page.waitForRequest(r => r.url().endsWith('/api/tasks'));
    await page.route('**/api/bot-work/default', route => route.fulfill({ json: { bot } }));
    await page.route('**/api/bots/history-bot/open', route => route.fulfill({ json: { bot, session } }));
    await page.route('**/api/bots', route => route.fulfill({ json: { bots: [bot] } }));
    await page.route(url => url.pathname === '/api/sessions', route => route.fulfill({ json: { sessions: [session] } }));
    await page.route(url => url.pathname === '/api/sessions/history-chat', route => route.fulfill({ json: {
      session, messages: [{ id: 'msg', seq: 1, role: 'user', parts: [{ type: 'text', text: 'Previously saved message' }] }]
    } }));
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/tasks', async route => { await pending; await route.fulfill({ json: { tasks: [] } }); });
    try {
      // Only the tasks page reads the task list, so start there and leave while it is pending.
      await page.goto('/#/tasks');
      await tasks;
      await page.getByRole('navigation', { name: '一级导航' }).getByRole('link', { name: 'Bot', exact: true }).click();
      await opened;
      await expect(page.locator('.chat-bubble').filter({ hasText: 'Previously saved message' }).first()).toBeVisible({ timeout: 5000 });
    } finally {
      release();
    }
  });

  test('sidebar fetches visible questions and switching only loads the selected chat [AC:bot-sidebar-load#AC-1] [AC:bot-sidebar-load#AC-2]', async ({ page }) => {
    const bots = Array.from({ length: 48 }, (_, i) => ({ id: 'row-' + i, name: 'Sidebar ' + i, agentId: 'general', canonicalSessionId: 'chat-' + i }));
    const sessions = bots.map(b => ({ id: b.canonicalSessionId, title: b.name, agentId: b.agentId, status: 'idle', mode: 'chat', metadata: { botId: b.id, canonicalBotChat: true } }));
    const questions = new Set<string>();
    let taskReads = 0;
    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url());
      const id = url.pathname.split('/')[3];
      const session = sessions.find(s => s.id === id);
      const message = { id: 'm-' + id, seq: 1, role: 'user', parts: [{ type: 'text', text: 'Question ' + id }] };
      let json: unknown;
      if (url.pathname === '/api/auth/me') json = { loginRequired: false };
      if (url.pathname === '/api/bots') json = { bots };
      if (url.pathname === '/api/sessions') json = { sessions };
      if (url.pathname === '/api/tasks') { taskReads++; json = { tasks: [] }; }
      if (url.pathname === '/api/bot-work/default' || url.pathname.endsWith('/open')) json = { bot: bots[0], session: sessions[0] };
      if (url.pathname === '/api/bot-functional-groups') json = { groups: [] };
      if (session && (url.pathname === '/api/sessions/' + id || url.pathname.endsWith('/history'))) json = { session, messages: [message] };
      if (session && url.pathname.endsWith('/history') && url.searchParams.get('limit') === '4') questions.add(id);
      await route.fulfill(json ? { json } : { status: 503, json: { error: 'offline' } });
    });
    await page.goto('/#/bot');
    const rows = page.locator('#sessionListMini [data-session-id]');
    await expect(rows).toHaveCount(bots.length);
    await expect(page.locator('#playMessages')).toContainText('Question chat-0');
    const last = rows.last();
    const lastId = await last.getAttribute('data-session-id');
    await expect(rows.first().locator('.session-item__question-text')).toContainText('Question');
    expect(questions.has(lastId!)).toBe(false);
    await last.scrollIntoViewIfNeeded();
    await expect(last.locator('.session-item__question-text')).toContainText('Question ' + lastId);
    const before = taskReads;
    await last.click();
    await expect(page.locator('#playMessages')).toContainText('Question ' + lastId);
    expect(taskReads).toBe(before);
  });
});
