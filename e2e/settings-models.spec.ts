import { test, expect, type APIRequestContext, type Page, type Route } from '@playwright/test';
import { enableLabConsoleMode } from './helpers/console-mode';

type Provider = {
  id: string;
  name: string;
  kind: string;
  baseUrl: string;
  hasApiKey: boolean;
  apiKeyMasked: string;
  useJsonMode: boolean;
  models: Array<{ id: string; enabled: boolean }>;
  createdAt: string;
  updatedAt: string;
  source: 'ui' | 'builtin';
};

const NOW = '2026-01-01T00:00:00.000Z';

/** The daemon keeps this preference for every page, so set it rather than trust what an earlier test left. */
async function setAdvancedMode(request: APIRequestContext, on: boolean) {
  const saved = await request.patch('/api/user/preferences', {
    data: { values: { 'lab.settings.advanced': on ? '1' : null }, initialize: false }
  });
  expect(saved.ok()).toBeTruthy();
}

const heuristic: Provider = {
  id: 'heuristic',
  name: '本地启发式',
  kind: 'heuristic',
  baseUrl: '',
  hasApiKey: false,
  apiKeyMasked: '',
  useJsonMode: false,
  models: [{ id: 'heuristic', enabled: true }],
  createdAt: NOW,
  updatedAt: NOW,
  source: 'builtin'
};

function catalog(providers: Provider[], defaultRef: { providerId: string; modelId: string }) {
  return {
    catalog: { providers, defaultRef, updatedAt: NOW },
    options: providers.flatMap((p) =>
      p.models
        .filter((m) => m.enabled)
        .map((m) => ({ providerId: p.id, providerName: p.name, modelId: m.id, kind: p.kind, source: p.source }))
    ),
    persisted: providers.some((p) => p.source === 'ui'),
    effective: { source: providers.some((p) => p.source === 'ui') ? 'ui' : 'heuristic', defaultRef }
  };
}

const fulfillJson = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

/** In-memory model catalog so the wizard is exercised without touching the shared daemon state. */
async function mockModelCatalog(page: Page, opts: { scan?: 'ok' | 'auth' } = {}) {
  const state = {
    providers: [heuristic] as Provider[],
    defaultRef: { providerId: 'heuristic', modelId: 'heuristic' },
    scanBodies: [] as unknown[],
    createBodies: [] as Array<Record<string, unknown>>,
    defaultBodies: [] as unknown[],
    scan: opts.scan ?? 'ok'
  };
  await page.route(/\/api\/model-providers(\?.*)?$/, async (route) => {
    const req = route.request();
    if (req.method() === 'POST') {
      const body = req.postDataJSON() as Record<string, unknown>;
      state.createBodies.push(body);
      const provider: Provider = {
        id: 'prov-e2e',
        name: String(body.name || 'DeepSeek'),
        kind: String(body.kind),
        baseUrl: String(body.baseUrl),
        hasApiKey: true,
        apiKeyMasked: 'sk-…cret',
        useJsonMode: true,
        models: (body.models as Array<{ id: string; enabled: boolean }>) ?? [],
        createdAt: NOW,
        updatedAt: NOW,
        source: 'ui'
      };
      state.providers = [heuristic, provider];
      await fulfillJson(route, { provider, ...catalog(state.providers, state.defaultRef) }, 201);
      return;
    }
    await fulfillJson(route, catalog(state.providers, state.defaultRef));
  });
  await page.route('**/api/model-providers/default', async (route) => {
    const body = route.request().postDataJSON() as { defaultRef: { providerId: string; modelId: string } };
    state.defaultBodies.push(body);
    state.defaultRef = body.defaultRef;
    await fulfillJson(route, catalog(state.providers, state.defaultRef));
  });
  await page.route('**/api/model-providers/preview-scan', async (route) => {
    state.scanBodies.push(route.request().postDataJSON());
    if (state.scan === 'auth') {
      await fulfillJson(route, {
        ok: false,
        error: 'HTTP 401: {"error":"Incorrect API key"} (https://api.deepseek.com/v1/models, status 401)',
        models: []
      });
      return;
    }
    await fulfillJson(route, {
      ok: true,
      endpoint: 'https://api.deepseek.com/v1/models',
      suggestedName: 'DeepSeek',
      models: [{ id: 'deepseek-reasoner' }, { id: 'deepseek-chat' }, { id: 'text-embedding-x' }]
    });
  });
  return state;
}

test.describe('Settings: model onboarding and guided setup', () => {
  test.beforeEach(({ request }) => setAdvancedMode(request, false));

  test('first-run hint shows while only the demo model exists and disappears once configured [AC:settings-models-onboarding#AC-1]', async ({
    page
  }) => {
    const state = await mockModelCatalog(page);
    await page.goto('/#/settings/general');
    const banner = page.locator('#model-onboarding');
    await expect(banner).toBeVisible({ timeout: 15_000 });
    await expect(banner).toContainText('还没有配置真实模型');
    await banner.getByRole('button', { name: '去配置模型' }).click();
    await expect(page).toHaveURL(/#\/settings\/models$/);

    state.providers = [
      heuristic,
      {
        ...heuristic,
        id: 'real',
        name: 'DeepSeek',
        kind: 'openai-compatible',
        baseUrl: 'https://api.deepseek.com/v1',
        hasApiKey: true,
        apiKeyMasked: 'sk-…1234',
        models: [{ id: 'deepseek-chat', enabled: true }],
        source: 'ui'
      }
    ];
    await page.reload();
    await expect(page.locator('#setting-modelProviders')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('#model-onboarding')).toHaveCount(0);
  });

  test('guided flow only needs an API key, auto-picks a model, and saves as default [AC:settings-models-onboarding#AC-2] [AC:settings-models-onboarding#AC-3]', async ({
    page
  }) => {
    const state = await mockModelCatalog(page);
    await page.goto('/#/settings/models');
    const wizard = page.locator('#model-wizard');
    await expect(wizard).toBeVisible({ timeout: 15_000 });

    await wizard.getByRole('radio', { name: 'DeepSeek' }).click();
    await expect(wizard.getByLabel('API Key')).toBeVisible();
    await expect(wizard.getByLabel('Base URL')).toHaveCount(0);
    await expect(wizard.getByLabel('协议')).toHaveCount(0);
    await expect(wizard.getByLabel('服务商名称')).toHaveCount(0);

    await wizard.getByLabel('API Key').fill('sk-secret');
    await wizard.getByRole('button', { name: '测试连接' }).click();
    await expect(wizard.getByRole('status').filter({ hasText: '连接成功，发现 3 个模型' })).toBeVisible();
    await expect(wizard.getByLabel('默认模型')).toHaveValue('deepseek-chat');
    expect(state.scanBodies[0]).toMatchObject({
      kind: 'openai-compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-secret'
    });

    await wizard.getByRole('button', { name: '保存并使用 deepseek-chat' }).click();
    await expect(wizard.getByRole('status').filter({ hasText: '已保存' })).toBeVisible();
    expect(state.createBodies).toHaveLength(1);
    expect(state.createBodies[0]).toMatchObject({ baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-secret' });
    expect(state.defaultBodies[0]).toEqual({ defaultRef: { providerId: 'prov-e2e', modelId: 'deepseek-chat' } });
    await expect(page.locator('#model-onboarding')).toHaveCount(0);
  });

  test('a failed connection test explains what to fix and allows retrying [AC:settings-models-onboarding#AC-4]', async ({
    page
  }) => {
    await mockModelCatalog(page, { scan: 'auth' });
    await page.goto('/#/settings/models');
    const wizard = page.locator('#model-wizard');
    await wizard.getByRole('radio', { name: 'DeepSeek' }).click();
    await wizard.getByLabel('API Key').fill('sk-wrong');
    await wizard.getByRole('button', { name: '测试连接' }).click();
    const alert = wizard.getByRole('alert');
    await expect(alert).toContainText('API Key 无效');
    await expect(alert).not.toContainText('status 401');
    await expect(wizard.getByRole('button', { name: '测试连接' })).toBeEnabled();
  });

  test('advanced options (name, protocol, Base URL, per-model list) stay hidden until opened [AC:settings-models-onboarding#AC-5]', async ({
    page
  }) => {
    await mockModelCatalog(page);
    await page.goto('/#/settings/models');
    const wizard = page.locator('#model-wizard');
    await wizard.getByRole('radio', { name: 'DeepSeek' }).click();
    await wizard.getByLabel('API Key').fill('sk-secret');
    await wizard.getByRole('button', { name: '测试连接' }).click();
    await expect(wizard.getByLabel('默认模型')).toBeVisible();
    await expect(wizard.getByRole('checkbox')).toHaveCount(0);

    await wizard.getByRole('button', { name: '高级选项' }).click();
    await expect(wizard.getByLabel('服务商名称')).toBeVisible();
    await expect(wizard.getByLabel('协议')).toBeVisible();
    await expect(wizard.getByLabel('Base URL')).toHaveValue('https://api.deepseek.com/v1');
    await expect(wizard.getByRole('checkbox')).toHaveCount(3);

    await wizard.getByRole('button', { name: '收起高级选项' }).click();
    await expect(wizard.getByLabel('Base URL')).toHaveCount(0);
  });
});

test.describe('Settings: search, saved states, gateway, theme', () => {
  test('search matches category names and synonyms, shows a count, and clears [AC:settings-models-onboarding#AC-6]', async ({
    page
  }) => {
    await mockModelCatalog(page);
    await page.goto('/#/settings/general');
    const search = page.locator('#settingsSearch');
    await search.fill('key');
    await expect(page.locator('#setting-modelProviders')).toBeVisible();
    await expect(page.locator('#setting-language')).toHaveCount(0);
    await expect(page.getByTestId('settings-search-count')).toBeVisible();

    await search.fill('飞书');
    await expect(page.locator('#setting-gateway')).toBeVisible();

    await search.fill('theme');
    await expect(page.locator('#setting-theme')).toBeVisible();

    await search.fill('通用');
    await expect(page.locator('#setting-language')).toBeVisible();
    await expect(page.locator('#setting-theme')).toBeVisible();

    await page.getByRole('button', { name: '清除搜索' }).click();
    await expect(search).toHaveValue('');
    await expect(page.getByTestId('settings-search-count')).toHaveCount(0);
    await expect(page.locator('#setting-language')).toBeVisible();
  });

  test('fallback card flags unsaved edits and confirms saves [AC:settings-models-onboarding#AC-7]', async ({ page, request }) => {
    await enableLabConsoleMode(page);
    await setAdvancedMode(request, true);
    try {
      let chain: Array<{ providerId: string; modelId: string }> = [];
      const view = () => ({
        settings: { chain, enabled: true, updatedAt: NOW },
        options: [{ providerId: 'p1', providerName: 'Prov', modelId: 'm1', kind: 'openai-compatible' }],
        chainStatus: chain.map((c) => ({ ...c, usable: true })),
        effective: { enabled: chain.length > 0, source: chain.length ? 'ui' : 'default' }
      });
      await page.route('**/api/model-fallback/settings', async (route) => {
        if (route.request().method() === 'PATCH') {
          chain = (route.request().postDataJSON() as { chain: typeof chain }).chain;
        }
        await fulfillJson(route, view());
      });
      await mockModelCatalog(page);
      await page.goto('/#/settings/experimental');
      const card = page.locator('#card-model-fallback');
      await expect(card.getByRole('button', { name: '保存备选链' })).toBeDisabled({ timeout: 15_000 });
      await expect(card.getByText('有未保存的修改')).toHaveCount(0);

      await card.getByLabel('添加备选模型').selectOption({ label: 'Prov / m1' });
      await card.getByRole('button', { name: '添加', exact: true }).click();
      await expect(card.getByText('有未保存的修改')).toBeVisible();
      await expect(card.getByRole('button', { name: '保存备选链' })).toBeEnabled();

      await card.getByRole('button', { name: '保存备选链' }).click();
      await expect(card.getByRole('status').filter({ hasText: '已保存' })).toBeVisible();
      await expect(card.getByText('有未保存的修改')).toHaveCount(0);
      await expect(card.getByRole('button', { name: '保存备选链' })).toBeDisabled();
    } finally {
      await setAdvancedMode(request, false);
    }
  });

  test('gateway card never shows secrets and only sends what changed [AC:settings-models-onboarding#AC-7] [AC:settings-models-onboarding#AC-8]', async ({
    page
  }) => {
    const patches: Array<Record<string, unknown>> = [];
    let feishuTokenSet = true;
    let senders: string[] = ['ou_existing'];
    await page.route('**/api/gateway/settings', async (route) => {
      if (route.request().method() === 'PATCH') {
        const body = route.request().postDataJSON() as Record<string, any>;
        patches.push(body);
        if (body.feishu?.verificationToken === null) feishuTokenSet = false;
        if (body.feishu?.allowedSenders) senders = body.feishu.allowedSenders;
      }
      await fulfillJson(route, {
        settings: {
          feishu: { verificationTokenSet: feishuTokenSet, encryptKeySet: false, allowedSenders: senders },
          wecom: { bridgeSecretSet: false, allowedSenders: [] },
          webhook: { allowedSenders: [] },
          updatedAt: NOW
        }
      });
    });
    await mockModelCatalog(page);
    await page.goto('/#/settings/integrations');
    const card = page.locator('#card-gateway');
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(card.getByText('已设置').first()).toBeVisible();
    await expect(card.getByRole('button', { name: '保存网关设置' })).toBeDisabled();

    await card.getByLabel('飞书加密密钥（Encrypt Key）').fill('enc-secret-123');
    await card.getByLabel('飞书发送者白名单').fill('ou_existing\nou_new');
    await expect(card.getByText('有未保存的修改')).toBeVisible();
    await card.getByRole('button', { name: '保存网关设置' }).click();
    await expect(card.getByRole('status').filter({ hasText: '已保存' })).toBeVisible();

    expect(patches).toHaveLength(1);
    expect(patches[0]).toEqual({
      feishu: { encryptKey: 'enc-secret-123', allowedSenders: ['ou_existing', 'ou_new'] }
    });
    await expect(card.getByLabel('飞书加密密钥（Encrypt Key）')).toHaveValue('');
    await expect(page.locator('body')).not.toContainText('enc-secret-123');

    await card.getByRole('button', { name: '清除飞书校验令牌（Verification Token）' }).click();
    await card.getByRole('button', { name: '保存网关设置' }).click();
    await expect(card.getByRole('status').filter({ hasText: '已保存' })).toBeVisible();
    expect(patches[1]).toEqual({ feishu: { verificationToken: null } });
  });

  test('theme choice applies immediately and survives reload [AC:settings-models-onboarding#AC-9]', async ({ page, request }) => {
    await mockModelCatalog(page);
    const preferences = '/api/user/preferences';
    const reset = await request.patch(preferences, { data: { values: { theme: null }, initialize: false } });
    expect(reset.ok()).toBeTruthy();
    // A reload discards pending writes. Migration PATCHes only fill missing keys.
    const themeSaved = (theme: 'dark' | null) => page.waitForResponse((response) => {
      if (!response.url().endsWith(preferences) || response.request().method() !== 'PATCH') return false;
      const body = response.request().postDataJSON();
      return body.initialize === false && body.values.theme === theme;
    });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto('/#/settings/general');
    const group = page.getByRole('radiogroup', { name: '主题' });
    await expect(group.getByRole('radio', { name: '跟随系统' })).toBeChecked();
    const darkSaved = themeSaved('dark');
    await group.getByRole('radio', { name: '深色' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    expect((await darkSaved).ok()).toBeTruthy();
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(group.getByRole('radio', { name: '深色' })).toBeChecked();

    await group.getByRole('radio', { name: '浅色' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

    const systemSaved = themeSaved(null);
    await group.getByRole('radio', { name: '跟随系统' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    expect(await page.evaluate(() => window.localStorage.getItem('theme'))).toBeNull();
    expect((await systemSaved).ok()).toBeTruthy();
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.reload();
    await expect(group.getByRole('radio', { name: '跟随系统' })).toBeChecked();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  });
});

test.describe('Login screen', () => {
  const requireLogin = (page: Page, providers: string[]) =>
    page.route('**/api/auth/me', (route) => fulfillJson(route, { loginRequired: true, providers, user: null }));

  test('shows the available sign-in methods, clear errors, and setup guidance [AC:settings-models-onboarding#AC-10]', async ({
    page
  }) => {
    await requireLogin(page, ['google', 'github']);
    await page.goto('/');
    await expect(page.getByRole('heading', { name: '登录 Agent Home' })).toBeVisible();
    await expect(page.getByRole('link', { name: '使用 Google 登录' })).toHaveAttribute('href', '/api/auth/google/start');
    await expect(page.getByRole('link', { name: '使用 GitHub 登录' })).toHaveAttribute('href', '/api/auth/github/start');
    await expect(page.locator('.login-card__error')).toHaveCount(0);

    await page.goto('/?auth_error=denied');
    await expect(page.locator('.login-card__error')).toContainText('登录已取消');
    await page.goto('/?auth_error=failed');
    await expect(page.locator('.login-card__error')).toContainText('登录失败');
  });

  test('explains how to enable login when no method is configured [AC:settings-models-onboarding#AC-10]', async ({
    page
  }) => {
    await requireLogin(page, []);
    await page.goto('/');
    await expect(page.getByText('尚未配置登录方式')).toBeVisible();
    await expect(page.getByText('RAW_AGENT_OAUTH_GOOGLE_CLIENT_ID', { exact: false })).toBeVisible();
    await expect(page.getByRole('link', { name: /使用 .* 登录/ })).toHaveCount(0);
  });
});

test.describe('Settings: global default model', () => {
  const probe: Provider = {
    ...heuristic,
    id: 'model-probe-provider',
    name: 'Probe Provider',
    kind: 'openai-compatible',
    baseUrl: 'https://models.invalid/v1',
    hasApiKey: true,
    apiKeyMasked: '••••',
    models: [
      { id: 'enabled-first', enabled: true },
      { id: 'enabled-second', enabled: true },
      { id: 'disabled-model', enabled: false }
    ],
    source: 'ui'
  };
  type Box = { x: number; y: number; width: number; height: number };
  const midY = (box: Box) => box.y + box.height / 2;
  const right = (box: Box) => box.x + box.width;
  const bottom = (box: Box) => box.y + box.height;

  /** The first save of a new default fails, so rollback and retry are both visible. */
  async function mockDefaultModel(page: Page, empty = false) {
    let selected = { providerId: probe.id, modelId: 'enabled-first' };
    let fail = true;
    const payload = () => empty
      ? {
          catalog: { providers: [], defaultRef: null, updatedAt: NOW },
          options: [],
          persisted: true,
          effective: { source: 'heuristic', defaultRef: { providerId: '__heuristic__', modelId: 'heuristic' } }
        }
      : catalog([probe], selected);
    await page.route(/\/api\/model-providers(?:\?.*)?$/, (route) => fulfillJson(route, payload()));
    await page.route('**/api/model-providers/default', (route) => {
      if (fail) {
        fail = false;
        return fulfillJson(route, { error: 'Save unavailable' }, 503);
      }
      selected = route.request().postDataJSON().defaultRef;
      return fulfillJson(route, payload());
    });
    return { selected: () => selected };
  }

  const defaultSelect = (page: Page) => page.getByLabel('全局默认模型', { exact: true });

  async function defaultRowBoxes(page: Page) {
    const boxes = await page.evaluate(() => {
      const body = document.querySelector('#card-model-providers .ui-group__body');
      const row = document.querySelector('.model-default-row');
      const label = row?.querySelector('label');
      const select = row?.querySelector('select');
      const note = row?.querySelector(':scope > .muted');
      const box = (el: Element) => {
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      };
      if (!body || !row || !label || !select) return null;
      return { body: box(body), label: box(label), select: box(select), note: note ? box(note) : null };
    });
    expect(boxes).toBeTruthy();
    return boxes!;
  }

  /** Groups boxes that share a visual line after wrapping. */
  function linesOf(items: Box[]) {
    const groups: Box[][] = [];
    for (const item of [...items].sort((a, b) => a.y - b.y || a.x - b.x)) {
      const last = groups.at(-1);
      if (!last || item.y >= bottom(last[0]) - 2) groups.push([item]);
      else last.push(item);
    }
    return groups;
  }

  test('global default selector uses existing enabled models, preserves saved value after failure, and persists successful choice [AC:global-default-model-clarity#AC-1] [AC:global-default-model-clarity#AC-6]', async ({ page }) => {
    const state = await mockDefaultModel(page);
    await page.goto('/#/settings/models');
    const select = defaultSelect(page);
    await expect(select).toHaveValue(`${probe.id}::enabled-first`);
    await expect(select.locator('option')).toHaveCount(2);
    await expect(select.locator('option', { hasText: 'disabled-model' })).toHaveCount(0);
    await expect(page.locator('.model-default-row')).toContainText('Probe Provider');
    await select.selectOption(`${probe.id}::enabled-second`);
    await expect(page.getByRole('alert').filter({ hasText: '保存全局默认模型失败' })).toBeVisible();
    expect(state.selected().modelId).toBe('enabled-first');
    await expect(select).toHaveValue(`${probe.id}::enabled-first`);
    await select.selectOption(`${probe.id}::enabled-second`);
    await expect(select).toHaveValue(`${probe.id}::enabled-second`);
    await page.reload();
    await expect(select).toHaveValue(`${probe.id}::enabled-second`);
  });

  test('title, menu, and provider note share one centered row and wrap without shifting the left edge [AC:global-default-model-row-align#AC-1] [AC:global-default-model-row-align#AC-2]', async ({ page }) => {
    await mockDefaultModel(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/#/settings/models');
    await expect(defaultSelect(page)).toHaveValue(`${probe.id}::enabled-first`);
    await expect(page.locator('.model-default-row > .muted')).toBeVisible();
    await expect(page.locator('.model-default-row > .muted')).toContainText('Probe Provider');

    await test.step('wide: one centered row', async () => {
      const { body, label, select, note } = await defaultRowBoxes(page);
      expect(note).toBeTruthy();
      expect(Math.abs(midY(label) - midY(select))).toBeLessThanOrEqual(2);
      expect(Math.abs(midY(note!) - midY(select))).toBeLessThanOrEqual(2);
      expect(note!.y).toBeGreaterThanOrEqual(select.y - 2);
      expect(bottom(note!)).toBeLessThanOrEqual(bottom(select) + 2);
      expect(Math.abs(label.x - body.x)).toBeLessThanOrEqual(1);
      expect(note!.x).toBeGreaterThanOrEqual(right(select) - 1);
      expect(right(note!)).toBeLessThanOrEqual(right(body) + 1);
      expect(right(select)).toBeLessThanOrEqual(right(body) + 1);
    });

    await test.step('narrow: wraps on the same left edge', async () => {
      await page.setViewportSize({ width: 480, height: 900 });
      await expect.poll(async () => {
        const { label, select, note } = await defaultRowBoxes(page);
        return Math.max(label.y, select.y, note?.y ?? 0) > bottom(label);
      }).toBe(true);
      const { body, label, select, note } = await defaultRowBoxes(page);
      expect(note).toBeTruthy();
      for (const line of linesOf([label, select, note!])) {
        expect(Math.abs(Math.min(...line.map((item) => item.x)) - body.x)).toBeLessThanOrEqual(1);
        for (const item of line) {
          expect(item.x).toBeGreaterThanOrEqual(body.x - 1);
          expect(right(item)).toBeLessThanOrEqual(right(body) + 1);
        }
      }
    });
  });

  test('no real configured model shows setup guidance in a row centered on the card edge [AC:global-default-model-clarity#AC-5] [AC:global-default-model-row-align#AC-3]', async ({ page }) => {
    await mockDefaultModel(page, true);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/#/settings/models');
    const card = page.locator('#card-model-providers');
    await expect(defaultSelect(page)).toBeVisible();
    await expect(defaultSelect(page)).toBeDisabled();
    await expect(card).toContainText('尚未配置可用模型');
    // Setup opens by itself when nothing is configured; closing it leaves a way back in.
    await expect(card.getByRole('region', { name: '添加模型服务商' })).toBeVisible();
    await card.getByRole('button', { name: '收起新增' }).click();
    await expect(card.getByRole('button', { name: '配置模型', exact: true })).toBeVisible();

    const { body, label, select, note } = await defaultRowBoxes(page);
    expect(note).toBeNull();
    expect(Math.abs(midY(label) - midY(select))).toBeLessThanOrEqual(2);
    expect(label.y).toBeGreaterThanOrEqual(select.y - 2);
    expect(bottom(label)).toBeLessThanOrEqual(bottom(select) + 2);
    expect(Math.abs(label.x - body.x)).toBeLessThanOrEqual(1);
    expect(right(select)).toBeLessThanOrEqual(right(body) + 1);
  });
});

test.describe('Settings: Jev connection', () => {
  const resetJev = (request: APIRequestContext) => request.patch('/api/jev/settings', {
    data: { baseUrl: '', clearApiKey: true, model: 'jev-latest', profile: 'off', armed: false }
  });

  test.beforeEach(async ({ page, request }) => {
    await enableLabConsoleMode(page);
    await page.addInitScript(() => localStorage.setItem('lab.locale', 'zh'));
    await setAdvancedMode(request, false);
    await resetJev(request);
  });
  test.afterEach(async ({ request }) => { await resetJev(request); });

  test('Jev is configurable under models even while off, and search has one entry [AC:jev-model-settings#AC-1]', async ({ page }) => {
    await page.goto('/#/settings/models');
    await expect(page.locator('#field-jevBaseUrl')).toBeVisible({ timeout: 3000 });
    await expect(page.locator('#field-jevApiKey')).toBeVisible();
    await expect(page.locator('#field-jevModel')).toBeVisible();
    await expect(page.getByTestId('advanced-toggle')).not.toBeChecked();
    await page.goto('/#/settings/experimental');
    await expect(page.locator('#setting-jev')).toHaveCount(0);
    await page.locator('#settingsSearch').fill('jev');
    await expect(page.locator('#setting-jev')).toHaveCount(1);
    await expect(page.locator('#field-jevBaseUrl')).toBeVisible();
  });

  test('connection saves while off, keeps its secret private and probes without enabling [AC:jev-model-settings#AC-2]', async ({ page, request }) => {
    await page.goto('/#/settings/models');
    const card = page.locator('#setting-jev');
    await expect(page.locator('#field-jevBaseUrl')).toBeVisible({ timeout: 3000 });
    await page.locator('#field-jevBaseUrl').fill('https://jev.example.test');
    await page.locator('#field-jevApiKey').fill('test-only-jev-key');
    await page.locator('#field-jevModel').fill('jev-test');
    await card.getByRole('button', { name: '保存', exact: true }).click();
    await expect(card.getByRole('status').filter({ hasText: '已保存' })).toBeVisible();
    const saved = await (await request.get('/api/jev/settings')).json();
    expect(saved.settings.apiKeySet).toBe(true);
    expect(JSON.stringify(saved)).not.toContain('test-only-jev-key');
    expect(saved.settings.armed).toBe(false);
    await page.reload();
    await expect(page.locator('#field-jevBaseUrl')).toHaveValue('https://jev.example.test');
    await expect(page.locator('#field-jevModel')).toHaveValue('jev-test');
    await expect(page.locator('#field-jevApiKey')).toHaveValue('');
    await page.route('**/api/jev/probe', async route => {
      expect(route.request().postDataJSON()).toEqual({ baseUrl: 'https://jev.example.test', model: 'jev-test' });
      await route.fulfill({ json: { ok: true } });
    });
    await card.getByRole('button', { name: '测试连接' }).click();
    await expect(card.getByRole('status').filter({ hasText: '连接成功' })).toBeVisible();
    expect((await (await request.get('/api/jev/settings')).json()).settings.armed).toBe(false);
    await page.locator('#field-jevArmed').check();
    await expect(card.getByTestId('jev-effective-state')).toHaveText('已接入评估');
    await page.locator('#field-jevArmed').uncheck();
    await expect(card.getByTestId('jev-effective-state')).toHaveText('已关闭，不调用评估模型');
    await expect(page.locator('#field-jevBaseUrl')).toBeVisible();
  });

  test('enabled and effective states are distinct, and failed saves roll back [AC:jev-model-settings#AC-3]', async ({ page, request }) => {
    await page.goto('/#/settings/models');
    const card = page.locator('#setting-jev');
    const toggle = page.locator('#field-jevArmed');
    await expect(toggle).toBeVisible({ timeout: 3000 });
    await toggle.check();
    await expect(card.getByRole('status').filter({ hasText: '已保存' })).toBeVisible();
    await expect(toggle).toBeChecked();
    await expect(card.getByTestId('jev-effective-state')).toHaveText('已开启，等待配置连接');
    await request.patch('/api/jev/settings', { data: { baseUrl: 'https://jev.example.test', profile: 'mini' } });
    await page.reload();
    await expect(card.getByTestId('jev-effective-state')).toHaveText('已开启，尚未选择评估环节');
    await page.route('**/api/jev/settings', route => route.request().method() === 'PATCH'
      ? route.fulfill({ status: 500, json: { error: 'test-save-failed' } }) : route.continue());
    // The failed PATCH may restore the checked state before uncheck() verifies it.
    await toggle.click();
    await expect(card.getByRole('alert')).toContainText('test-save-failed');
    await expect(toggle).toBeChecked();
    await expect(card.getByTestId('jev-effective-state')).toHaveText('已开启，尚未选择评估环节');
  });
});

type FallbackBody = { settings: { chain: Array<{ providerId: string; modelId: string }> } };

test.describe('Model fallback card', () => {
  let providerId = '';

  test.beforeAll(async ({ request }) => {
    const res = await request.post('/api/model-providers', {
      data: {
        name: 'E2E Fallback Provider',
        kind: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:1/v1',
        apiKey: 'sk-e2e-fallback',
        models: [
          { id: 'e2e-fb-one', enabled: true },
          { id: 'e2e-fb-two', enabled: true }
        ]
      }
    });
    expect(res.status()).toBe(201);
    providerId = ((await res.json()) as { provider: { id: string } }).provider.id;
    expect((await request.patch('/api/model-fallback/settings', {data:{chain:[],enabled:true}})).ok()).toBeTruthy();
  });

  test.afterAll(async ({ request }) => {
    await request.patch('/api/model-fallback/settings', { data: { chain: [], enabled: false } });
    await setAdvancedMode(request, false);
    if (providerId) await request.delete(`/api/model-providers/${providerId}`);
  });

  test('build an ordered chain, save, and keep it after reload [AC:model-fallback#AC-1]', async ({ page, request }) => {
    await enableLabConsoleMode(page);
    await setAdvancedMode(request, true);
    await page.goto('/#/settings/experimental');
    const card = page.locator('#card-model-fallback');
    await expect(card.getByRole('heading', { name: '模型备选' })).toBeVisible({ timeout: 15_000 });
    await expect(card.getByText('未配置备选模型，当前不会回退')).toBeVisible();

    const add = async (modelId: string) => {
      await card.getByLabel('添加备选模型').selectOption({ label: `E2E Fallback Provider / ${modelId}` });
      await card.getByRole('button', { name: '添加', exact: true }).click();
    };
    await add('e2e-fb-one');
    await add('e2e-fb-two');
    const rows = card.locator('[data-testid^="model-fallback-row-"]');
    await expect(rows).toHaveCount(2);

    await rows.nth(1).getByRole('button', { name: '上移' }).click();
    await expect(rows.nth(0)).toContainText('e2e-fb-two');
    await expect(rows.nth(1)).toContainText('e2e-fb-one');

    await card.getByRole('button', { name: '保存备选链' }).click();
    await expect(card.getByText('已保存，立即生效')).toBeVisible();

    const saved = (await (await request.get('/api/model-fallback/settings')).json()) as FallbackBody;
    expect(saved.settings.chain.map((r) => r.modelId)).toEqual(['e2e-fb-two', 'e2e-fb-one']);

    await page.reload();
    const reloaded = page.locator('#card-model-fallback').locator('[data-testid^="model-fallback-row-"]');
    await expect(reloaded).toHaveCount(2);
    await expect(reloaded.nth(0)).toContainText('e2e-fb-two');
    await expect(reloaded.nth(1)).toContainText('e2e-fb-one');

    await reloaded.nth(0).getByRole('button', { name: '移除' }).click();
    await card.getByRole('button', { name: '保存备选链' }).click();
    await expect(card.getByRole('status')).toHaveText('已保存，立即生效');
    await expect(reloaded).toHaveCount(1);
    const after = (await (await request.get('/api/model-fallback/settings')).json()) as FallbackBody;
    expect(after.settings.chain.map((r) => r.modelId)).toEqual(['e2e-fb-one']);
  });
});
