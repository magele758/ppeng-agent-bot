import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { openChat } from './font-fixture';

async function minimumSize(page: Page, selector: string, minimum: number) {
  const sizes = await page.locator(selector).evaluateAll(elements => elements
    .filter(el => (el as HTMLElement).checkVisibility())
    .map(el => ({ element: `${el.tagName}.${el.className}`, size: parseFloat(getComputedStyle(el).fontSize) })));
  expect(sizes.length, selector).toBeGreaterThan(0);
  expect(sizes.filter(item => item.size < minimum), selector).toEqual([]);
}

async function expectControlLabelsFit(page: Page) {
  const clipped = await page.locator('button').evaluateAll(elements => elements.flatMap(button => {
    if (!button.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return [];
    const bounds = button.getBoundingClientRect();
    const walker = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
    const failures: string[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement!;
      if (!node.textContent?.trim() || parent.closest('svg, .sr-only') || !parent.checkVisibility()) continue;
      // Model names are intentionally ellipsized, like long session titles.
      if (getComputedStyle(parent).textOverflow === 'ellipsis') continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) {
        if (rect.left < bounds.left - 1 || rect.right > bounds.right + 1 ||
            rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1) {
          failures.push(node.textContent);
        }
      }
    }
    return failures;
  }));
  expect(clipped).toEqual([]);
}

/**
 * Composites text and background through ancestor opacity, including translucent surfaces.
 * This runs inside expect.poll, so parsed colors stay cached on the page and the canvas
 * readback is only used for color syntaxes other than rgb()/rgba().
 */
async function contrastFailures(page: Page) {
  return page.locator('body *').evaluateAll(elements => {
    type Color = number[];
    const store = window as Window & { __e2eColors?: Map<string, Color> };
    const colors = (store.__e2eColors ??= new Map<string, Color>());
    let ctx: CanvasRenderingContext2D | null = null;
    const paint = (value: string): Color => {
      if (!ctx) {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      }
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = value;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
      return [r, g, b, a / 255];
    };
    const parse = (value: string): Color => {
      const rgb = /^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)$/.exec(value);
      return rgb ? [Number(rgb[1]), Number(rgb[2]), Number(rgb[3]), Number(rgb[4] ?? 1)] : paint(value);
    };
    // Callers change the alpha channel in place, so always hand out a copy.
    const color = (value: string): Color => {
      let parsed = colors.get(value);
      if (!parsed) colors.set(value, parsed = parse(value));
      return [...parsed];
    };
    const surfaces = new Map<HTMLElement, { background: string; opacity: number }>();
    const surface = (el: HTMLElement) => {
      let known = surfaces.get(el);
      if (!known) {
        const style = getComputedStyle(el);
        surfaces.set(el, known = { background: style.backgroundColor, opacity: Number(style.opacity) });
      }
      return known;
    };
    const over = (fg: Color, bg: Color): Color => {
      const alpha = fg[3] + bg[3] * (1 - fg[3]);
      return [...[0, 1, 2].map(i => alpha ? (fg[i] * fg[3] + bg[i] * bg[3] * (1 - fg[3])) / alpha : 0), alpha];
    };
    const luminance = (rgb: Color) => rgb.slice(0, 3).map(c => {
      const s = c / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    }).reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
    const failures: { element: string; text: string; ratio: number }[] = [];
    for (const el of elements) {
      if (!(el instanceof HTMLElement) || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
      if (el.closest(':disabled, [aria-disabled="true"], svg, .sr-only') || ['SCRIPT', 'STYLE', 'OPTION'].includes(el.tagName)) continue;
      const directText = [...el.childNodes].filter(n => n.nodeType === Node.TEXT_NODE).map(n => n.textContent).join('').trim();
      const placeholder = el.matches('input, textarea') && el.getAttribute('placeholder');
      if (!directText && !placeholder && !el.matches('select')) continue;
      const textStyle = placeholder ? getComputedStyle(el, '::placeholder') : getComputedStyle(el);
      let bg = color(surface(el).background);
      const ink = color(textStyle.color);
      if (placeholder) ink[3] *= Number(textStyle.opacity);
      let fg = over(ink, bg);
      for (let node: HTMLElement | null = el; node; node = node.parentElement) {
        const { opacity } = surface(node);
        bg[3] *= opacity;
        fg[3] *= opacity;
        const parentBg = node.parentElement ? color(surface(node.parentElement).background) : [255, 255, 255, 1];
        bg = over(bg, parentBg);
        fg = over(fg, parentBg);
      }
      const a = luminance(fg), b = luminance(bg);
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      if (ratio < 4.5) failures.push({ element: `${el.tagName}.${el.className}`, text: (directText || placeholder || '').slice(0, 50), ratio });
    }
    return failures;
  });
}

const setTheme = (page: Page, theme: string) =>
  page.evaluate(value => document.documentElement.setAttribute('data-theme', value), theme);

/** At desktop and half width the input takes text and never overlaps the send button. */
async function expectComposerUsable(page: Page) {
  const original = page.viewportSize()!;
  const composer = page.locator('#playInput');
  const draft = await composer.inputValue();
  for (const width of [1280, 640]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.locator('#btnSend')).toBeVisible();
    await composer.fill(`中英文 draft ${width}`);
    await expect(composer).toHaveValue(`中英文 draft ${width}`);
    await expect(async () => {
      const input = await composer.boundingBox();
      const send = await page.locator('#btnSend').boundingBox();
      expect(input && send).toBeTruthy();
      const beside = input!.x + input!.width <= send!.x + 1;
      const above = input!.y + input!.height <= send!.y + 1;
      expect(beside || above, JSON.stringify({ width, input, send })).toBe(true);
    }).toPass({ timeout: 5_000 });
  }
  await composer.fill(draft);
  await page.setViewportSize(original);
}

test.describe('Font size preference', () => {
  test.use({ viewport: { width: 1280, height: 950 } });
  const saveFontSize = async (request: APIRequestContext, size: string | null) => {
    const saved = await request.patch('/api/user/preferences', {
      data: { values: { 'lab.fontSize': size, 'lab.locale': 'zh' }, initialize: false }
    });
    expect(saved.ok()).toBeTruthy();
  };
  test.beforeEach(({ request }) => saveFontSize(request, null));
  test.afterEach(async ({ page, request }) => {
    // Leave the console first: an open page could still send its unsaved size or language.
    await page.goto('about:blank');
    await saveFontSize(request, null);
  });

  test('font defaults, options, instant update, draft preservation and a usable composer at both extremes [AC:console-font-size-preference#AC-1] [AC:console-font-size-preference#AC-2] [AC:console-font-size-preference#AC-3] [AC:console-font-size-preference#AC-5]', async ({page}) => {
    await openChat(page);
    await expect(page.locator('#playInput')).toHaveCSS('font-size','14px');
    await page.locator('#playInput').fill('保留草稿');
    await page.getByRole('link',{name:'设置',exact:true}).click();
    const card=page.locator('#card-font-size');
    await expect(card).toBeVisible();
    await expect(card.locator('option')).toHaveText(['13px','14px（默认）','15px','16px','18px']);
    await expect(card.locator('.font-size-preview')).toContainText('Aa');
    await page.locator('#settingsSearch').fill('字体大小');
    await expect(card).toBeVisible();
    await page.locator('#settingsSearch').fill('');
    for(const size of [13,14,15,16,18]) {
      await card.getByRole('combobox',{name:'字体大小',exact:true}).selectOption(String(size));
      await expect(card.locator('.font-size-preview')).toHaveCSS('font-size',`${size}px`);
      await expect(card.getByRole('button')).toHaveCSS('font-size',`${size-1}px`);
      await page.getByRole('link',{name:'对话',exact:true}).click();
      await expect(page.locator('#playInput')).toHaveValue('保留草稿');
      await expect(page.locator('#playInput')).toHaveCSS('font-size',`${size}px`);
      await expect(page.locator('.chat-bubble__body').first()).toHaveCSS('font-size',`${size}px`);
      if(size===13||size===18) await expectComposerUsable(page);
      await page.getByRole('link',{name:'设置',exact:true}).click();
    }
    await page.getByRole('link',{name:'对话',exact:true}).click();
    await expect(page.locator('#playInput')).toHaveValue('保留草稿');
    await expect(page.locator('#playInput')).toHaveCSS('font-size','18px');
    await expect(page.locator('.chat-bubble__body').first()).toHaveCSS('font-size','18px');
  });
  test('saved font is applied before content and storage failure stays usable [AC:console-font-size-preference#AC-4]',async({page,request})=>{
    await saveFontSize(request,'15');
    await page.addInitScript(()=>{if(!localStorage.getItem('lab.fontSize')) localStorage.setItem('lab.fontSize','15');});
    await openChat(page);
    await expect(page.locator('#playInput')).toHaveCSS('font-size','15px');
    await page.getByRole('link',{name:'设置',exact:true}).click();
    const saved = page.waitForResponse(response =>
      response.url().includes('/api/user/preferences') &&
      response.request().method() === 'PATCH' &&
      response.ok() &&
      (response.request().postData() ?? '').includes('"lab.fontSize":"18"')
    );
    await page.locator('#card-font-size select').selectOption('18');
    await saved;
    const synced = page.waitForResponse(response =>
      response.url().includes('/api/user/preferences') &&
      response.request().method() === 'PATCH' &&
      response.ok()
    );
    await page.reload();
    await synced;
    await expect(page.locator('.font-size-preview')).toHaveCSS('font-size','18px');
    await page.getByRole('link',{name:'设置',exact:true}).click();
    await page.evaluate(()=>{Storage.prototype.setItem=()=>{throw Error('blocked');};});
    await page.locator('#card-font-size select').selectOption('13');
    await expect(page.locator('#card-font-size [role=alert]')).toBeVisible();
    await expect(page.locator('.font-size-preview')).toHaveCSS('font-size','13px');
  });
  test('keyboard reset and translated font controls [AC:console-font-size-preference#AC-6]',async({page})=>{
    await openChat(page);
    await page.getByRole('link',{name:'设置',exact:true}).click();
    const select=page.locator('#card-font-size select');
    await select.focus(); await select.press('ArrowDown'); await select.press('ArrowDown'); await select.press('ArrowDown'); await select.press('Tab');
    await expect(select).toHaveValue('18');
    await expect(page.getByRole('button',{name:'恢复默认',exact:true})).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(select).toHaveValue('14');
    await page.getByRole('button',{name:'English',exact:true}).first().click();
    await expect(page.locator('#card-font-size')).toContainText('Font size');
  });
});

test.describe('Retina readability', () => {
  test.use({ deviceScaleFactor: 2, viewport: { width: 1440, height: 1000 }, contextOptions: { reducedMotion: 'reduce' } });
  test.beforeEach(async ({ page }) => {
    await page.route('**/api/user/preferences', route => route.fulfill({ json: { scope: 'readability-e2e', values: { 'lab.locale': 'zh' } } }));
  });

  test('chat text and composer meet the reading size floor at native Retina density [AC:mac-retina-text-readability#AC-1]', async ({ page }) => {
    await openChat(page);
    await minimumSize(page, '.chat-bubble__body, .chat-bubble__md p, #playInput', 14);
    const lines = await page.locator('.chat-bubble__body').evaluateAll(elements => elements.map(el => {
      const style = getComputedStyle(el);
      return parseFloat(style.lineHeight) / parseFloat(style.fontSize);
    }));
    for (const ratio of lines) expect(ratio).toBeGreaterThanOrEqual(1.5);
  });

  test('navigation, controls and supporting text meet the reading size floor [AC:mac-retina-text-readability#AC-2]', async ({ page }) => {
    await openChat(page);
    await minimumSize(page, '.session-item__title, .lab-rail__link, .composer-config-summary', 13);
    await minimumSize(page, '.session-item__meta, .session-date-group__label, .chat-turn__label', 12);
    await page.goto('/#/settings/general');
    await expect(page.locator('#section-settings')).toBeVisible();
    await minimumSize(page, '#section-settings button, #section-settings select, #section-settings input, #section-settings label', 13);
  });

  test('Bot page names controls and supporting copy remain legible in both themes [AC:mac-retina-text-readability#AC-2] [AC:mac-retina-text-readability#AC-3] [AC:console-font-size-preference#AC-5]', async ({ page }) => {
    await openChat(page, 'light', true);
    await minimumSize(page, '.session-item__title, .lab-rail__link', 13);
    await minimumSize(page, '#sessionListMini p, #sessionListMini h3, .session-item__meta', 12);
    for (const theme of ['light', 'dark']) {
      await setTheme(page, theme);
      for (const size of [13, 18]) {
        await page.evaluate(value => document.documentElement.setAttribute('data-font-size', String(value)), size);
        await expect.poll(() => contrastFailures(page), { message: `${theme} Bot ${size}px` }).toEqual([]);
      }
    }
  });

  test('text including secondary labels and placeholders has contrast in both themes [AC:mac-retina-text-readability#AC-3] [AC:console-font-size-preference#AC-5]', async ({ page }) => {
    await openChat(page);
    for (const theme of ['light', 'dark']) {
      await setTheme(page, theme);
      await expect.poll(() => contrastFailures(page), { message: `${theme} chat` }).toEqual([]);
    }
    await page.goto('/#/settings/general');
    await expect(page.locator('#section-settings')).toBeVisible();
    for (const theme of ['dark', 'light']) {
      await setTheme(page, theme);
      await expect.poll(() => contrastFailures(page), { message: `${theme} settings` }).toEqual([]);
    }
  });

  test('larger text preserves long titles messages code and form controls [AC:mac-retina-text-readability#AC-4]', async ({ page }) => {
    // Key-points-only mode is the default and folds code blocks away.
    await page.route('**/api/user/preferences', route => route.fulfill({ json: { scope: 'readability-e2e', values: { 'lab.sessionBrief': '0' } } }));
    await page.addInitScript(() => localStorage.setItem('lab.sessionBrief', '0'));
    await openChat(page);
    for (const width of [1280, 1440]) {
      await page.setViewportSize({ width, height: 1000 });
      await minimumSize(page, '.chat-bubble__body, #playInput', 14);
      const code = page.locator('.chat-bubble__md pre');
      expect(await code.evaluate(el => el.scrollWidth > el.clientWidth && ['auto', 'scroll'].includes(getComputedStyle(el).overflowX))).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await expect(page.getByRole('button', { name: '发送', exact: true })).toBeVisible();
      await expectControlLabelsFit(page);
      const bubbles = await page.locator('.chat-turn').evaluateAll(elements => elements.map(el => el.getBoundingClientRect().toJSON()));
      for (let i = 1; i < bubbles.length; i++) expect(bubbles[i].top).toBeGreaterThanOrEqual(bubbles[i - 1].bottom);
      await page.locator('.composer-config-summary').click();
      await expect(page.locator('#composerConfigPanel')).toBeVisible();
      await expectControlLabelsFit(page);
      const clipped = await page.locator('#composerConfigPanel label, #composerConfigPanel select').evaluateAll(elements =>
        elements.filter(el => (el as HTMLElement).checkVisibility() && ['hidden', 'clip'].includes(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 1).map(el => el.className));
      expect(clipped).toEqual([]);
      await page.locator('.composer-config-summary').click();
    }
  });

  test('200 percent desktop layout keeps reading typing and sending usable [AC:mac-retina-text-readability#AC-5]', async ({ page }) => {
    await openChat(page);
    // Emulate the CSS viewport at 200% desktop zoom; native browser zoom is a manual check.
    await page.setViewportSize({ width: 720, height: 500 });
    await minimumSize(page, '.chat-bubble__body, #playInput', 14);
    await expectControlLabelsFit(page);
    await page.getByLabel('消息内容').fill('放大后仍可编辑');
    await expect(page.getByLabel('消息内容')).toHaveValue('放大后仍可编辑');
    let sent = false;
    await page.route('**/api/sessions/retina-readability/stream', route => {
      sent = true;
      return route.fulfill({ status: 503, json: { error: 'Readability test: no upstream request' } });
    });
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect.poll(() => sent).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
});
