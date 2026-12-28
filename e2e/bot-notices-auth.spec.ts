import { expect, test, type Page } from '@playwright/test';

/**
 * Advance the fake clock until `count` more status reads go out. A read is only scheduled after the
 * previous one settled, so this also proves the first `count - 1` new reads were applied.
 */
async function advancePolls(page: Page, reads: () => number, count = 2) {
  const target = reads() + count;
  await expect.poll(async () => {
    await page.clock.runFor(1000);
    return reads();
  }, { intervals: [100] }).toBeGreaterThanOrEqual(target);
}

test.describe('login recovery and desktop notices', () => {
  test('recover a stalled login check [AC:lab-auth-loading-recovery#AC-1]', async ({ page }) => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/auth/me', async route => {
      await pending;
      await route.fulfill({ json: { loginRequired: true, providers: ['google'] } }).catch(() => {});
    });
    await page.clock.install();
    const check = page.waitForRequest('**/api/auth/me');
    await page.goto('/');
    try {
      await check;
      await page.clock.fastForward(8000); // AuthGate aborts the login check after 8s
      const retry = page.getByTestId('auth-retry');
      await expect(retry).toBeVisible({ timeout: 4000 });
      release();
      await retry.click();
      await expect(page.locator('.login-card')).toBeVisible();
    } finally { release(); }
  });

  test('document can recover before hydration [AC:lab-auth-loading-recovery#AC-2]', async ({ browser, baseURL }) => {
    const page = await browser.newPage({ javaScriptEnabled: false });
    try {
      const response = await page.goto(baseURL!);
      expect(response?.headers()['cache-control']).toMatch(/no-store|no-cache/);
      await expect(page.locator('noscript')).toBeVisible();
      expect(await page.locator('body').innerText()).toContain('此页面需要 JavaScript');
      // The reload button is revealed by a delayed CSS animation, which page.clock cannot drive:
      // check the delay is bounded, then finish the animation instead of sleeping through it.
      const reload = page.locator('form[data-auth-reload] button');
      const revealAt = await page.locator('form[data-auth-reload]').evaluate(form => Math.max(0,
        ...form.getAnimations().map(reveal => {
          const end = Number(reveal.effect!.getComputedTiming().endTime);
          reveal.finish();
          return end;
        })));
      expect(revealAt).toBeLessThanOrEqual(14000);
      await expect(reload).toBeVisible();
    } finally { await page.close(); }
  });

  test('enable, receive, open and disable desktop notices [AC:bot-browser-notices#AC-1] [AC:bot-browser-notices#AC-2] [AC:bot-browser-notices#AC-3]', async ({ page }) => {
    const bot = { id: 'notice-bot', name: 'Echo', canonicalSessionId: 'notice-chat', agentId: 'general' };
    const session = { id: bot.canonicalSessionId, title: 'Echo', mode: 'chat', status: 'idle', agentId: 'general', metadata: { botId: bot.id, canonicalBotChat: true } };
    let completed = 2;
    let status = 'idle';
    let polls = 0;
    const reads = () => polls;
    await page.addInitScript(() => {
      class DesktopNotice {
        static permission = 'default';
        static async requestPermission() { this.permission = 'granted'; return 'granted'; }
        onclick?: () => void;
        close() {}
        constructor(title: string) {
          document.documentElement.dataset.noticeTitle = title;
          document.documentElement.dataset.notices = String(Number(document.documentElement.dataset.notices || 0) + 1);
          Object.assign(window, { clickLatestNotice: () => this.onclick?.() });
        }
      }
      Object.defineProperty(window, 'Notification', { value: DesktopNotice });
    });
    await page.route('**/api/**', route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/bot-work/status') {
        polls++;
        return route.fulfill({ json: { bots: [{ bot, sessionId: session.id, status, taskCounts: { completed } }] } });
      }
      const replies: Record<string, unknown> = { '/api/auth/me': { loginRequired: false }, '/api/bot-functional-groups': { groups: [] }, '/api/bots': { bots: [bot] }, '/api/sessions': { sessions: [session] }, '/api/bot-work/default': { bot, session }, '/api/sessions/notice-chat': { session, messages: [] } };
      return route.fulfill(replies[path] ? { json: replies[path] } : { status: 503, json: { error: 'offline' } });
    });
    await page.clock.install();
    await page.goto('/#/settings/general');
    const toggle = page.getByTestId('desktop-notices-toggle');
    await expect(toggle).toBeVisible();
    await expect.poll(reads).toBeGreaterThan(0);
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await advancePolls(page, reads);
    const html = page.locator('html');
    await expect(html).not.toHaveAttribute('data-notices', /.+/);
    completed++;
    await advancePolls(page, reads);
    await expect(html).toHaveAttribute('data-notices', '1');
    status = 'waiting_approval';
    await advancePolls(page, reads);
    await expect(html).toHaveAttribute('data-notices', '2');
    await expect(html).toHaveAttribute('data-notice-title', /Echo/);
    await page.evaluate(() => (window as unknown as { clickLatestNotice(): void }).clickLatestNotice());
    await expect(page).toHaveURL(/#\/bot/);
    await page.goto('/#/settings/general');
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    completed++;
    await advancePolls(page, reads);
    await expect(html).not.toHaveAttribute('data-notices', '3');
  });

  test('a blocked site permission keeps notifications off [AC:bot-browser-notices#AC-2]', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('lab.desktopNotices', 'previous');
      Object.defineProperty(window, 'Notification', { value: { permission: 'denied' } });
    });
    await page.route('**/api/**', route => route.fulfill({ status: 503, json: { error: 'offline' } }));
    await page.route('**/api/auth/me', route => route.fulfill({ json: { loginRequired: false } }));
    await page.goto('/#/settings/general');
    const toggle = page.getByTestId('desktop-notices-toggle');
    await expect(toggle).toBeDisabled();
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  });
});

test.describe('bot collaboration network', () => {
  async function openNetwork(page: Page) {
    const bots = ['Ada', 'Linus'].map(name => ({ id: name, name, agentId: 'general', canonicalSessionId: name }));
    await page.route('**/api/bots', route => route.fulfill({ json: { bots } }));
    await page.route('**/api/bot-rooms', route => route.fulfill({ json: { rooms: [] } }));
    const task = { id: 'test', requesterBotId: 'Ada', targetBotId: 'Linus', status: 'done',
      updatedAt: new Date().toISOString(), input: 'Review the sign-in flow' };
    await page.route('**/api/bot-work/tasks?limit=100', route => route.fulfill({ json: { tasks: [task], collaborations: [] } }));
    await page.goto('/#/tasks/flows?bot=Ada');
    const edge = page.getByRole('button', { name: 'Ada → Linus' });
    await expect(edge).toBeVisible();
    return edge;
  }

  test('pull back and inspect a handoff [AC:bot-network-motion#AC-1]', async ({ page }) => {
    const edge = await openNetwork(page);
    await expect(page.getByTestId('network-scene')).not.toHaveCSS('animation-name', 'none');
    await expect(edge.locator('path').first()).not.toHaveCSS('animation-name', 'none');
    await edge.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('handoff-preview')).toHaveText('Review the sign-in flow');
  });

  test('reduced motion retains the handoff [AC:bot-network-motion#AC-2]', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const edge = await openNetwork(page);
    await expect(page.getByTestId('network-scene')).toHaveCSS('animation-name', 'none');
    await expect(edge.locator('path').first()).toHaveCSS('animation-name', 'none');
    await edge.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('handoff-preview')).toBeVisible();
  });

  test('drag both ways without activating the starting face [AC:bot-network-pan#AC-1]', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openNetwork(page);
    const view = page.getByTestId('network-viewport');
    const offset = () => view.evaluate(el => el.scrollLeft);
    const face = page.getByRole('button', { name: 'Linus', exact: true });
    const box = await face.boundingBox();
    const start = await offset();
    await page.mouse.move(box!.x + 10, box!.y + 10);
    await page.mouse.down();
    await page.mouse.move(box!.x - 100, box!.y + 10, { steps: 8 });
    await page.mouse.up();
    expect(await offset()).toBeGreaterThan(start + 90);
    await expect(face).toHaveAttribute('data-selected', 'false');
    await page.mouse.down();
    await page.mouse.move(box!.x + 10, box!.y + 10, { steps: 8 });
    await page.mouse.up();
    expect(Math.abs(await offset() - start)).toBeLessThan(3);
    await face.click();
    await expect(face).toHaveAttribute('data-selected', 'true');
  });

  test('unfocused panorama cycles observed handoffs among actual faces [AC:bot-network-pan#AC-2]', async ({ page }) => {
    const bots = ['A', 'B', 'C', 'Idle'].map(name => ({ id: name, name, canonicalSessionId: name, agentId: 'general' }));
    await page.route('**/api/bots', r => r.fulfill({ json: { bots } }));
    await page.route('**/api/bot-rooms', r => r.fulfill({ json: { rooms: [] } }));
    const tasks = ['B', 'C'].map((targetBotId, i) => ({ id: String(i), requesterBotId: 'A', targetBotId,
      updatedAt: new Date(Date.now() - i * 1000).toISOString(), input: 'Review ' + targetBotId, status: 'done' }));
    await page.route('**/api/bot-work/tasks?limit=100', r => r.fulfill({ json: { tasks, collaborations: [] } }));
    await page.clock.install();
    await page.goto('/#/tasks/flows');
    const scene = page.getByTestId('network-scene');
    await expect(scene.getByRole('button', { name: 'Idle', exact: true })).toBeVisible();
    const preview = scene.getByTestId('handoff-preview');
    await expect(preview).toHaveText('Review B');
    await page.clock.fastForward(4800); // one playback interval; fires the timer at most once
    await expect(preview).toHaveText('Review C', { timeout: 4000 });
  });
});
