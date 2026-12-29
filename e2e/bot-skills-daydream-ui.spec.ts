import { test, expect, type Locator, type Page } from '@playwright/test';

interface MockBot {
  id: string;
  name: string;
  agentId: string;
  canonicalSessionId: string;
}

interface MockSkill {
  id: string;
  name: string;
  description: string;
  ownerBotId: string;
  sharedBotIds: string[];
  canManage: boolean;
  enabled: boolean;
  content: string;
  revision: string;
}

interface MockSkillPolicy {
  mode: 'all' | 'selected';
  ids: string[];
  preloadIds?: string[];
}

interface MockSessionSummary {
  id: string;
  title: string;
  agentId: string;
  status: string;
  mode: string;
  metadata?: Record<string, unknown>;
}

const DEFAULT_BOTS: MockBot[] = [
  { id: 'a', name: 'Bot A', agentId: 'general', canonicalSessionId: 'sa' },
  { id: 'b', name: 'Bot B', agentId: 'general', canonicalSessionId: 'sb' },
];

const THREE_BOTS: MockBot[] = [
  ...DEFAULT_BOTS,
  { id: 'c', name: 'Bot C', agentId: 'general', canonicalSessionId: 'sc' },
];

function canonicalSessionsFor(bots: MockBot[]): MockSessionSummary[] {
  return bots.map((bot) => ({
    id: bot.canonicalSessionId,
    title: bot.name,
    agentId: bot.agentId,
    status: 'idle',
    mode: 'chat',
    metadata: { botId: bot.id, canonicalBotChat: true },
  }));
}

function makeBotSkills(long = false): MockSkill[] {
  return [
    {
      id: 'own',
      name: long ? 'LongSkill'.repeat(50) : 'check',
      description: 'health check',
      ownerBotId: 'a',
      sharedBotIds: [],
      canManage: true,
      enabled: true,
      content: long ? 'long-content-'.repeat(500) : '# Own checks',
      revision: 'r1',
    },
    {
      id: 'shared',
      name: 'check',
      description: 'shared check',
      ownerBotId: 'b',
      sharedBotIds: ['a'],
      canManage: false,
      enabled: true,
      content: '# Shared checks',
      revision: 'r2',
    },
  ];
}

/**
 * Installs a complete, in-memory `/api/**` mock layer so no request hits the daemon DB.
 * Register route-specific overrides *after* calling this helper (Playwright resolves routes LIFO).
 */
async function installBaseApiMocks(
  page: Page,
  options: {
    locale?: 'zh' | 'en';
    bots?: MockBot[];
    sessions?: MockSessionSummary[];
  } = {},
) {
  const locale = options.locale ?? 'zh';
  const bots = options.bots ?? DEFAULT_BOTS;
  const sessions = options.sessions ?? canonicalSessionsFor(bots);
  const prefs: Record<string, string | null> = { 'lab.locale': locale };

  await page.addInitScript((loc: string) => {
    localStorage.setItem('lab.locale', loc);
  }, locale);

  const exactResponses: Record<string, unknown> = {
    '/api/auth/me': { loginRequired: false, providers: [], user: null },
    '/api/version': { name: 'test', version: '0.0.0' },
    '/api/health': { ok: true },
    '/api/agents': { agents: [{ id: 'general', name: 'General' }] },
    '/api/bots': { bots },
    '/api/bot-work/default': { bot: bots[0] },
    '/api/bot-work/status': { bots: {} },
    '/api/bot-work/settings': { settings: { perBot: 1000, perPrincipal: 10000 } },
    '/api/bot-context-settings': { settings: { fallbackContextTokens: 131072 } },
    '/api/model-providers': {
      catalog: { providers: [], defaultRef: null, updatedAt: '' },
      options: [],
      persisted: false,
      effective: { source: 'heuristic', defaultRef: { providerId: 'heuristic', modelId: 'heuristic' } },
    },
    '/api/tools': { tools: [] },
    '/api/traces': { events: [], traces: [] },
    '/api/thinking-effort/settings': {
      settings: { level: 'medium' },
      effective: { level: 'medium', source: 'default' },
    },
    '/api/cron/settings': { settings: { dialogToolsEnabled: true } },
    '/api/bot-functional-groups': { groups: [] },
    '/api/sessions': { sessions },
    '/api/tasks': { tasks: [] },
    '/api/approvals': { approvals: [] },
    '/api/outbound-drafts': { drafts: [] },
    '/api/workspaces': { workspaces: [] },
    '/api/background-jobs': { jobs: [] },
    '/api/swarm/runs': { runs: [] },
    '/api/orchestration/runs': { runs: [] },
    '/api/mailbox/all': { mail: [] },
    '/api/skills': { skills: [] },
    '/api/cron/jobs': { jobs: [] },
    '/api/memory': { entries: [] },
    '/api/memory/suppressions': { suppressions: [] },
    '/api/projects': { projects: [] },
    '/api/cloud-folders': { folders: [] },
    '/api/optional-tool-groups': { enabled: false, catalog: { groups: [] } },
    '/api/readiness': { ready: true },
    '/api/self-heal/status': { active: [] },
    '/api/self-heal/runs': { runs: [] },
    '/api/edition/profile': { edition: 'community', features: {} },
    '/api/bot-pin-settings': { settings: {} },
    '/api/realtime-voice/settings': { settings: {}, effective: {} },
    '/api/session-recap/settings': { settings: {}, effective: {} },
    '/api/loop/settings': { settings: {}, effective: {} },
    '/api/input-suggestion/settings': { settings: {}, effective: {} },
    '/api/bot-rooms': { rooms: [] },
    '/api/client-errors': { ok: true },
  };

  const patternResponses: ReadonlyArray<readonly [RegExp, unknown]> = [
    [
      /^\/api\/bots\/[^/]+\/goals$/,
      {
        goals: [],
        settings: {
          maxConcurrent: 32,
          defaultBudgetUsd: 10,
          maxAttempts: 20,
          maxNoProgress: 3,
          leaseMs: 300000,
          preferredStrategy: 'auto',
        },
      },
    ],
    [/^\/api\/bots\/[^/]+\/connections$/, { connections: [] }],
    [/^\/api\/bots\/[^/]+\/materials$/, { materials: [] }],
    [/^\/api\/bots\/[^/]+\/coaching$/, { coaching: { profile: {}, lessons: [] } }],
    [/^\/api\/bot-work\/bots\/[^/]+\/control$/, { control: { paused: false, disabled: false } }],
    [/^\/api\/sessions\/[^/]+\/skill-captures$/, { captures: [] }],
    [/^\/api\/sessions\/[^/]+\/skill-operations$/, { operations: [] }],
    [/^\/api\/sessions\/[^/]+\/artifacts$/, { artifacts: [] }],
    [/^\/api\/sessions\/[^/]+\/input-suggestion$/, { suggestion: null }],
    [/^\/api\/sessions\/[^/]+\/history$/, { messages: [], hasMore: false, nextCursor: null }],
    [/^\/api\/sessions\/[^/]+\/activity$/, { items: [], events: [] }],
  ];

  const applyPreferencesPatch = (body: { values?: Record<string, string | null>; initialize?: boolean } | null) => {
    if (!body?.values) return;
    for (const [key, value] of Object.entries(body.values)) {
      if (!body.initialize || !(key in prefs)) {
        prefs[key] = value;
      }
    }
  };

  const resolveDynamicJson = (path: string): unknown | undefined => {
    const botMatch = path.match(/^\/api\/bots\/([^/]+)$/);
    if (botMatch) {
      const bot = bots.find((b) => b.id === botMatch[1]) ?? bots[0];
      return { bot, warnings: [] };
    }
    const openMatch = path.match(/^\/api\/bots\/([^/]+)\/open$/);
    if (openMatch) {
      const bot = bots.find((b) => b.id === openMatch[1]) ?? bots[0];
      return {
        bot,
        session: {
          id: bot.canonicalSessionId,
          agentId: bot.agentId,
          mode: 'chat',
          status: 'idle',
          metadata: { botId: bot.id, canonicalBotChat: true },
        },
      };
    }
    const sessionMatch = path.match(/^\/api\/sessions\/([^/]+)$/);
    if (sessionMatch) {
      const sid = sessionMatch[1];
      const existing = sessions.find((s) => s.id === sid);
      const bot = bots.find((b) => b.canonicalSessionId === sid);
      const session = existing ?? {
        id: sid,
        agentId: bot?.agentId ?? 'general',
        mode: 'chat',
        status: 'idle',
        metadata: bot ? { botId: bot.id, canonicalBotChat: true } : {},
      };
      return { session, messages: [] };
    }
    return patternResponses.find(([pattern]) => pattern.test(path))?.[1];
  };

  await page.route('**/api/**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;

    if (path === '/api/user/preferences') {
      if (req.method() === 'PATCH') {
        applyPreferencesPatch(req.postDataJSON() as { values?: Record<string, string | null>; initialize?: boolean } | null);
      }
      return route.fulfill({ json: { values: { ...prefs } } });
    }
    if (/^\/api\/bots\/[^/]+\/goals\/events$/.test(path)) {
      return route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': ok\n\n' });
    }
    if (path in exactResponses) {
      return route.fulfill({ json: exactResponses[path] });
    }
    return route.fulfill({ json: resolveDynamicJson(path) ?? {} });
  });
}

async function openSkillsDisclosure(container: Locator, locale: 'zh' | 'en' = 'zh'): Promise<Locator> {
  const tabName = locale === 'en' ? 'Capabilities & permissions' : '能力与权限';
  await container.getByRole('tab', { name: tabName, exact: true }).click();
  const disclosure = container.getByTestId('bot-skills-settings');
  const isOpen = await disclosure.evaluate((el) => (el as HTMLDetailsElement).open);
  if (!isOpen) {
    await disclosure.locator(':scope > summary').click();
  }
  return container.getByTestId('bot-detail-skills');
}

async function setupBotSkillsMocks(
  page: Page,
  options: {
    locale?: 'zh' | 'en';
    long?: boolean;
  } = {},
) {
  let policy: MockSkillPolicy = { mode: 'all', ids: [], preloadIds: [] };
  let patchConflictError: string | null = null;
  let lastManageAction: { action?: string; skillId?: string; botIds?: string[] } | undefined;
  const rows = makeBotSkills(options.long);

  await installBaseApiMocks(page, { locale: options.locale });

  await page.route(/\/api\/bots\/[ab]\/skills(?:\?|$)/, async (route) => {
    const req = route.request();
    if (req.method() === 'PATCH') {
      if (patchConflictError) {
        return route.fulfill({ status: 409, json: { error: patchConflictError } });
      }
      const next = (req.postDataJSON() as { policy: MockSkillPolicy }).policy;
      policy = {
        mode: next.mode,
        ids: next.ids ?? [],
        preloadIds: next.preloadIds ?? [],
      };
    }
    return route.fulfill({
      json: {
        skills: req.url().includes('/a/') ? rows : [],
        policy,
        revision: 'v1',
        operations: [],
      },
    });
  });

  await page.route('**/api/bots/a/skills/manage', async (route) => {
    lastManageAction = route.request().postDataJSON() as { action?: string; skillId?: string; botIds?: string[] };
    return route.fulfill({ json: { status: 'saved' } });
  });

  return {
    policy: () => policy,
    setPatchConflict: (error: string | null) => {
      patchConflictError = error;
    },
    lastManageAction: () => lastManageAction,
  };
}

test.describe('Bot detail skills management', () => {
  test('available catalog, duplicate names, readonly body, empty search recovery, and Bot switch draft isolation [AC:bot-detail-skill-management#AC-1] [AC:bot-detail-skill-management#AC-2] [AC:bot-detail-skill-management#AC-5] [AC:bot-detail-skill-management#AC-7] [AC:bot-detail-skill-management#AC-9]', async ({
    page,
  }) => {
    const state = await setupBotSkillsMocks(page);
    await page.goto('/#/agents/bots?botId=a');
    await page.getByTestId('bot-card-a').click();

    const detail = page.getByTestId('bot-detail');
    const panel = await openSkillsDisclosure(detail);

    await expect(panel.getByTestId('skill-row-own')).toBeVisible();
    const sharedRow = panel.getByTestId('skill-row-shared');
    await expect(sharedRow).toContainText('只读');
    await expect(sharedRow.getByRole('button', { name: '撤销', exact: true })).toHaveCount(0);
    await sharedRow.locator('summary').click();
    await expect(sharedRow).toContainText('# Shared checks');

    await panel.getByLabel('搜索技能').fill('health');
    await expect(sharedRow).toHaveCount(0);

    await panel.getByLabel('搜索技能').fill('absent');
    await expect(panel).toContainText('没有匹配的技能');
    await panel.getByRole('button', { name: '清除搜索' }).click();
    await expect(panel.getByTestId('skill-row-own')).toBeVisible();

    await panel.getByLabel('技能使用范围').selectOption('selected');
    await expect(panel).toContainText('尚未保存');

    await page.getByTestId('bot-card-b').click();
    const botBPanel = await openSkillsDisclosure(detail);
    await expect(botBPanel.getByLabel('技能使用范围')).toHaveValue('all');
    expect(state.policy().mode).toBe('all');
  });

  test('failed save preserves selection for retry, selected empty survives reload, and share/revoke show affected Bots [AC:bot-detail-skill-management#AC-3] [AC:bot-detail-skill-management#AC-4] [AC:bot-detail-skill-management#AC-6] [AC:bot-detail-skill-management#AC-8]', async ({
    page,
  }) => {
    const state = await setupBotSkillsMocks(page);
    await page.goto('/#/agents/bots?botId=a');
    await page.getByTestId('bot-card-a').click();

    const detail = page.getByTestId('bot-detail');
    let panel = await openSkillsDisclosure(detail);

    state.setPatchConflict('Settings changed');
    await panel.getByLabel('技能使用范围').selectOption('selected');
    await panel.getByRole('button', { name: '保存技能设置' }).click();
    await expect(panel.getByRole('alert')).toContainText('Settings changed');
    await expect(panel.getByLabel('技能使用范围')).toHaveValue('selected');
    await expect(panel).toContainText('尚未保存');

    state.setPatchConflict(null);
    await panel.getByRole('button', { name: '保存技能设置' }).click();
    await expect.poll(state.policy).toEqual({ mode: 'selected', ids: [], preloadIds: [] });

    await page.reload();
    await page.getByTestId('bot-card-a').click();
    panel = await openSkillsDisclosure(detail);
    await expect(panel.getByLabel('技能使用范围')).toHaveValue('selected');

    const ownRow = panel.getByTestId('skill-row-own');
    await ownRow.getByLabel('Bot B', { exact: true }).check();
    await ownRow.getByRole('button', { name: '保存共享范围' }).click();
    await expect.poll(() => state.lastManageAction()?.botIds).toEqual(['b']);

    page.once('dialog', async (dialog) => {
      expect(dialog.message()).toContain('Bot A');
      await dialog.accept();
    });
    await ownRow.getByRole('button', { name: '撤销', exact: true }).click();
    await expect.poll(() => state.lastManageAction()?.action).toBe('delete');
    await expect(panel).toContainText('历史对话');
  });

  test('one operation confirmation completes without body review [AC:agent-skill-management#AC-2] [AC:agent-skill-management#AC-4] [AC:agent-skill-management#AC-8]', async ({
    page,
  }) => {
    const session: MockSessionSummary = {
      id: 'manage-ui',
      title: 'Manage UI',
      mode: 'chat',
      status: 'idle',
      agentId: 'general',
    };
    const row = {
      id: 'sm_ui',
      name: 'check',
      affectedBotIds: ['a', 'b'],
      input: { action: 'share', reason: 'Reusable checks' },
      status: 'pending',
    };
    let confirmations = 0;

    await installBaseApiMocks(page, { sessions: [session] });
    await page.route('**/api/sessions/manage-ui/skill-operations', (route) =>
      route.fulfill({ json: { operations: [row] } }),
    );
    await page.route('**/api/sessions/manage-ui/skill-operations/sm_ui/confirm', (route) => {
      confirmations += 1;
      row.status = 'saved';
      return route.fulfill({ json: { operation: row } });
    });

    await page.goto('/#/chat');
    await page.getByRole('button', { name: /Manage UI/ }).first().click();

    const card = page.getByRole('dialog', { name: '技能管理建议' });
    await expect(card).toContainText('Bot B');
    await card.getByRole('button', { name: '确认并执行' }).click();
    await expect(card).toContainText('已完成');
    await expect(card.getByRole('button', { name: '确认并执行' })).toHaveCount(0);
    await expect(card.getByRole('button', { name: '关闭提示', exact: true })).toBeVisible();
    expect(confirmations).toBe(1);
  });

  test('chat detail exposes current Bot skills, saves scope, and closes on narrow screens [AC:bot-detail-skill-management#AC-1] [AC:bot-detail-skill-management#AC-3] [AC:bot-detail-menu#AC-7]', async ({
    page,
  }) => {
    const state = await setupBotSkillsMocks(page);
    await page.goto('/#/bot');
    await page.getByRole('button', { name: /^Bot A/ }).first().click();

    const sidebar = page.getByTestId('bot-detail-panel');
    await page.getByTestId('bot-detail-toggle').click();
    await expect(sidebar).toBeVisible();

    const panel = await openSkillsDisclosure(sidebar);
    await expect(panel.getByTestId('skill-row-own')).toBeVisible();
    await expect(panel.getByTestId('skill-row-shared')).toContainText('只读');
    await panel.getByLabel('技能使用范围').selectOption('selected');
    await panel.getByRole('button', { name: '保存技能设置' }).click();
    await expect.poll(state.policy).toEqual({ mode: 'selected', ids: [], preloadIds: [] });
    await expect(page).toHaveURL(/#\/bot$/);

    await page.setViewportSize({ width: 823, height: 804 });
    await sidebar.getByTestId('bot-detail-close').click({ timeout: 5000 });
    await expect(sidebar).toHaveCount(0);
    await page.getByTestId('bot-detail-toggle').click();
    await expect(sidebar).toBeVisible();
  });

  test('skills controls stay grouped at every font size across desktop and narrow viewports [AC:bot-skill-panel-layout#AC-1] [AC:bot-skill-panel-layout#AC-2] [AC:bot-skill-panel-layout#AC-3] [AC:bot-skill-panel-layout#AC-4]', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 804 });
    const state = await setupBotSkillsMocks(page, { long: true });

    await page.goto('/#/bot');
    await page.getByRole('button', { name: /^Bot A/ }).first().click();

    const drawer = page.getByTestId('bot-detail-panel');
    await page.getByTestId('bot-detail-toggle').click();
    await expect(drawer).toBeVisible();

    const panel = await openSkillsDisclosure(drawer);

    for (const width of [1280, 820]) {
      await page.setViewportSize({ width, height: 804 });
      for (const size of [13, 14, 15, 16, 18]) {
        await page.evaluate((fontSize) => {
          document.documentElement.setAttribute('data-font-size', String(fontSize));
        }, size);
        const select = panel.getByLabel('技能使用范围');
        const search = panel.getByLabel('搜索技能');
        const save = panel.getByRole('button', { name: '保存技能设置' });
        const clear = panel.getByRole('button', { name: '清除搜索' });
        await expect(search).toBeVisible();

        const label = search.locator('..');
        expect(
          await label.evaluate((el) => {
            const range = document.createRange();
            range.selectNode(el.firstChild!);
            return range.getClientRects().length;
          }),
        ).toBe(1);

        const saveBox = await save.boundingBox();
        const searchBox = await search.boundingBox();
        expect(searchBox!.y).toBeGreaterThanOrEqual(saveBox!.y + saveBox!.height);

        const outerBox = await drawer.boundingBox();
        for (const control of [select, search, save, clear]) {
          const box = await control.boundingBox();
          expect(box!.x).toBeGreaterThanOrEqual(outerBox!.x);
          expect(box!.x + box!.width).toBeLessThanOrEqual(outerBox!.x + outerBox!.width);
          expect(await control.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
        }
      }
    }

    const longRow = panel.getByTestId('skill-row-own');
    await longRow.locator('summary').click();
    expect(await longRow.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expect(longRow.locator('pre')).toBeVisible();

    await panel.getByLabel('技能使用范围').selectOption('selected');
    await longRow.getByRole('checkbox').first().check();
    await panel.getByLabel('搜索技能').fill('absent');
    await expect(panel).toContainText('没有匹配');
    await panel.getByRole('button', { name: '清除搜索' }).focus();
    await page.keyboard.press('Enter');
    await expect(longRow.getByRole('checkbox').first()).toBeChecked();

    state.setPatchConflict('Save conflict');
    await panel.getByRole('button', { name: '保存技能设置' }).click();
    await expect(panel.getByRole('alert')).toContainText('Save conflict');
    await expect(panel).toContainText('尚未保存');
    expect(state.policy().mode).toBe('all');
  });

  test('English skill controls preserve selection through search and save [AC:bot-skill-panel-layout#AC-4]', async ({
    page,
  }) => {
    const state = await setupBotSkillsMocks(page, { locale: 'en' });
    await page.goto('/#/agents/bots?botId=a');
    await page.getByTestId('bot-card-a').click();

    const panel = await openSkillsDisclosure(page.getByTestId('bot-detail'), 'en');
    const select = panel.locator('select').first();
    await select.selectOption('selected');
    const own = panel.getByTestId('skill-row-own').getByRole('checkbox').first();
    await own.check();
    const search = panel.locator('input:not([type="checkbox"])').first();
    await search.fill('absent');
    await panel.getByRole('button', { name: 'Clear search', exact: true }).click();
    await expect(own).toBeChecked();
    await panel.getByRole('button', { name: 'Save skill settings', exact: true }).click();
    await expect.poll(state.policy).toEqual({ mode: 'selected', ids: ['own'], preloadIds: [] });
  });
});

test.describe('Bot-scoped skill capture and sharing', () => {
  test('private confirmation shows owner and explicit recipients [AC:bot-scoped-skill-sharing#AC-1] [AC:bot-scoped-skill-sharing#AC-3]', async ({
    page,
  }) => {
    const sid = 'scoped-capture-session';
    const session: MockSessionSummary = {
      id: sid,
      title: 'scoped capture',
      mode: 'chat',
      status: 'idle',
      agentId: 'general',
    };
    const capture = {
      id: 'sc_ui',
      name: 'release-check',
      description: 'Release',
      reason: 'Success',
      summary: 'Health checks',
      kind: 'new',
      status: 'pending',
      ownerBotId: 'a',
      sharedBotIds: [] as string[],
    };
    let confirmBody: unknown;

    await installBaseApiMocks(page, { bots: THREE_BOTS, sessions: [session] });
    await page.route(`**/api/sessions/${sid}/skill-captures`, (route) =>
      route.fulfill({ json: { captures: [capture] } }),
    );
    await page.route(`**/api/sessions/${sid}/skill-captures/sc_ui/confirm`, async (route) => {
      confirmBody = route.request().postDataJSON();
      capture.status = 'saved';
      await route.fulfill({ json: { capture } });
    });

    await page.goto('/#/chat');
    await page.getByRole('button', { name: /scoped capture/ }).first().click();

    const card = page.getByRole('dialog', { name: '技能沉淀建议' });
    await expect(card).toContainText('Bot A');
    await expect(card).toContainText('仅所属 Bot 可用');
    await expect(card.getByLabel('Bot B', { exact: true })).not.toBeChecked();
    await card.getByLabel('Bot B', { exact: true }).check();
    await card.getByRole('button', { name: '确认并提炼' }).click();
    await expect.poll(() => confirmBody).toEqual({ sharedBotIds: ['b'] });
  });

  test('manage ownership, read-only sharing, revoke warning and restrictions [AC:bot-scoped-skill-sharing#AC-10] [AC:bot-scoped-skill-sharing#AC-6] [AC:bot-scoped-skill-sharing#AC-7] [AC:bot-scoped-skill-sharing#AC-11]', async ({
    page,
  }) => {
    let row = {
      id: 'sp_ui',
      name: 'release-check',
      description: 'Release',
      status: 'approved',
      kind: 'new',
      ownerBotId: 'a',
      sharedBotIds: ['b'],
      blockedBotIds: ['b'],
      bodyPreview: '',
      bodyChars: 1,
      sessionId: 's',
      createdAt: '2026-10-21T00:00:00Z',
    };

    await installBaseApiMocks(page, { bots: THREE_BOTS });
    await page.route('**/api/skill-proposals', (route) => route.fulfill({ json: { proposals: [row] } }));
    await page.route('**/api/skill-proposals/settings', (route) =>
      route.fulfill({
        json: {
          settings: { enabled: true, remindEveryNToolCalls: 10 },
          effective: { enabled: true, source: 'ui' },
        },
      }),
    );
    await page.route('**/api/skill-proposals/sp_ui/sharing', async (route) => {
      row = { ...row, ...(route.request().postDataJSON() as Partial<typeof row>) };
      await route.fulfill({ json: { proposal: row } });
    });

    await page.goto('/#/agents/skills');
    const panel = page.getByTestId('bot-skill-manager');

    await panel.getByLabel('按 Bot 查看').selectOption('b');
    await expect(panel).toContainText('他人共享（只读）');
    await expect(panel).toContainText('已有技能使用限制');
    await expect(panel.getByRole('button', { name: '保存共享范围' })).toHaveCount(0);

    await panel.getByLabel('按 Bot 查看').selectOption('a');
    await expect(panel).toContainText('不会清除历史对话');
    await panel.getByLabel('Bot B', { exact: true }).uncheck();
    await panel.getByRole('button', { name: '保存共享范围' }).click();
    await expect.poll(() => row.sharedBotIds).toEqual([]);

    let confirmation = '';
    page.once('dialog', async (dialog) => {
      confirmation = dialog.message();
      await dialog.dismiss();
    });
    await panel.getByRole('button', { name: '撤销', exact: true }).click();
    expect(confirmation).toContain('Bot A');
    expect(confirmation).toContain('后续无法加载');
  });
});

interface DaydreamRun {
  id: string;
  logicalDate: string;
  status: string;
  summary?: string;
  outputs: Array<{
    kind: 'memory' | 'skill';
    status: string;
    conflict?: boolean;
    summary: string;
    evidenceRefs?: Array<{ sessionId: string; messageId?: string; seq?: number }>;
  }>;
}

interface DaydreamKnowledgePayload {
  canGovern: boolean;
  submissions: Array<{
    id: string;
    summary: string;
    reason: string;
    status: string;
  }>;
  artifacts: Array<{
    id: string;
    summary: string;
    status: string;
    currentVersion: number;
  }>;
  evidenceOptions?: Array<{
    sessionId: string;
    messageId: string;
    observedAt: string;
  }>;
  feedback?: Array<{
    id: string;
    artifactId: string;
    artifactVersion: number;
    description: string;
    status: string;
    originalContent: string;
    originalSummary: string;
    available: boolean;
    reviewDecision?: {
      reason: string;
      content: string;
      summary: string;
    };
  }>;
}

async function setupDaydreamPage(
  page: Page,
  options: {
    canGovern?: boolean;
    installClock?: boolean;
  } = {},
) {
  let settingsData = {
    settings: {
      enabled: true,
      dailyAt: '03:00',
      timezone: 'Asia/Shanghai',
      memoryPolicy: 'auto',
      skillPolicy: 'propose',
      collaborationEnabled: true,
    },
    policy: {
      superBotId: '',
      publishPolicy: 'review',
      sharedBotIds: [] as string[],
    },
  };
  let runs: DaydreamRun[] = [
    {
      id: 'run1',
      logicalDate: '2026-11-02',
      status: 'completed',
      summary: 'Saved useful preference',
      outputs: [
        {
          kind: 'memory',
          status: 'saved',
          summary: 'Use typed APIs',
          evidenceRefs: [{ sessionId: 'sa', messageId: 'm1' }],
        },
      ],
    },
  ];
  let knowledge: DaydreamKnowledgePayload = {
    canGovern: options.canGovern ?? true,
    submissions: [
      {
        id: 'sub1',
        summary: 'Release checks',
        reason: 'Verified',
        status: 'pending',
      },
    ],
    artifacts: [],
  };
  let runPostError: { status: number; error: string } | null = null;
  let lastRunRequest: unknown;
  let lastDecision: unknown;
  let lastOutputReview: unknown;
  let governed = false;
  let lastFeedback: unknown;
  let revoked = false;
  let lastFeedbackDecision: unknown;

  if (options.installClock) {
    await page.clock.install();
  }

  await installBaseApiMocks(page);

  await page.route('**/api/bots/a/daydream/settings', async (route) => {
    if (route.request().method() === 'PATCH') {
      settingsData = route.request().postDataJSON() as typeof settingsData;
    }
    await route.fulfill({ json: settingsData });
  });

  await page.route('**/api/bots/a/daydream/runs', async (route) => {
    if (route.request().method() === 'POST') {
      if (runPostError) {
        return route.fulfill({ status: runPostError.status, json: { error: runPostError.error } });
      }
      lastRunRequest = route.request().postDataJSON();
    }
    return route.fulfill({ json: { runs } });
  });

  await page.route('**/api/bots/a/daydream/runs/*/outputs/*/review', async (route) => {
    lastOutputReview = route.request().postDataJSON();
    await route.fulfill({ json: { ok: true } });
  });

  await page.route('**/api/bots/a/daydream/knowledge', async (route) => {
    await route.fulfill({
      json: {
        ...knowledge,
        artifacts: revoked ? [] : knowledge.artifacts,
      },
    });
  });

  await page.route('**/api/bots/a/daydream/knowledge/govern', async (route) => {
    governed = true;
    await route.fulfill({ json: { ok: true } });
  });

  await page.route('**/api/bots/a/daydream/knowledge/sub1/decision', async (route) => {
    lastDecision = route.request().postDataJSON();
    knowledge = {
      ...knowledge,
      submissions: knowledge.submissions.map((sub) =>
        sub.id === 'sub1' ? { ...sub, status: 'accepted' } : sub,
      ),
    };
    await route.fulfill({ json: { ok: true } });
  });

  await page.route('**/api/bots/a/daydream/knowledge/shared/feedback', async (route) => {
    lastFeedback = route.request().postDataJSON();
    await route.fulfill({ json: { ok: true } });
  });

  await page.route('**/api/bots/a/daydream/knowledge/shared/revoke', async (route) => {
    revoked = true;
    await route.fulfill({ json: { ok: true } });
  });

  await page.route('**/api/bots/a/daydream/knowledge/feedback/f1/decision', async (route) => {
    lastFeedbackDecision = route.request().postDataJSON();
    await route.fulfill({ json: { ok: true } });
  });

  await page.goto('/#/agents/bots?botId=a');
  await page.getByTestId('bot-card-a').click();
  await page.getByTestId('bot-detail').getByRole('tab', { name: '每日复盘', exact: true }).click();
  const panel = page.getByTestId('bot-daydream');
  await expect(panel.getByLabel('运行时间')).toBeVisible();

  return {
    panel,
    data: () => settingsData,
    setRuns: (next: DaydreamRun[]) => {
      runs = next;
    },
    setKnowledge: (next: DaydreamKnowledgePayload) => {
      knowledge = next;
    },
    setRunPostError: (err: { status: number; error: string } | null) => {
      runPostError = err;
    },
    lastRunRequest: () => lastRunRequest,
    lastDecision: () => lastDecision,
    lastOutputReview: () => lastOutputReview,
    governed: () => governed,
    lastFeedback: () => lastFeedback,
    revoked: () => revoked,
    lastFeedbackDecision: () => lastFeedbackDecision,
  };
}

test.describe('Bot daydream configuration, runs, polling, and knowledge governance', () => {
  test('configuration, manual date evidence, failure error, pending output review, conflicting memory, and governance trigger [AC:bot-daydream-ui#AC-1] [AC:bot-daydream-ui#AC-2] [AC:bot-daydream-ui#AC-3]', async ({
    page,
  }) => {
    const ctx = await setupDaydreamPage(page);
    const { panel } = ctx;

    await expect(panel.getByLabel('开启每日复盘', { exact: true })).toBeChecked();
    await panel.getByLabel('开启每日复盘', { exact: true }).uncheck();
    await panel.getByLabel('运行时间').fill('04:30');
    await expect(panel.getByLabel('每批分析分段上限', { exact: true })).toHaveCount(0);
    await panel.getByRole('button', { name: '保存配置', exact: true }).click();
    await expect.poll(() => ctx.data().settings.dailyAt).toBe('04:30');
    await expect.poll(() => ctx.data().settings.enabled).toBe(false);
    await expect(panel.getByRole('status')).toContainText('已保存');

    await panel.getByLabel('复盘日期').fill('2026-11-02');
    await panel.getByRole('button', { name: '立即复盘', exact: true }).click();
    await expect.poll(ctx.lastRunRequest).toEqual({ date: '2026-11-02' });
    await panel
      .getByText('2026-11-02', { exact: false })
      .filter({ hasNot: page.locator('input') })
      .first()
      .click();
    await expect(panel).toContainText('Use typed APIs');
    await expect(panel).toContainText('m1');

    ctx.setRunPostError({ status: 503, error: 'Model unavailable' });
    await panel.getByRole('button', { name: '立即复盘', exact: true }).click();
    await expect(panel.getByRole('alert')).toContainText('Model unavailable');
    await expect(panel.getByRole('status')).toHaveCount(0);
    ctx.setRunPostError(null);

    ctx.setRuns([
      {
        id: 'run2',
        logicalDate: '2026-11-01',
        status: 'completed',
        summary: 'Pending skill',
        outputs: [{ kind: 'skill', status: 'pending', summary: 'Check release', evidenceRefs: [] }],
      },
      {
        id: 'conflict',
        logicalDate: '2026-11-02',
        status: 'completed',
        outputs: [{ kind: 'memory', status: 'pending', conflict: true, summary: 'Conflicting preference' }],
      },
    ]);
    await panel.getByRole('button', { name: '刷新记录', exact: true }).click();

    const pendingRecord = panel.locator('details').filter({ hasText: '2026-11-01' });
    await pendingRecord.locator('summary').click();
    await pendingRecord.getByRole('button', { name: '接受', exact: true }).click();
    await expect.poll(ctx.lastOutputReview).toEqual({ accept: true });

    const conflictRecord = panel.locator('details').filter({ hasText: '2026-11-02' });
    await conflictRecord.locator('summary').click();
    await expect(panel.getByText('Conflicting preference')).toBeVisible();
    await expect(panel.getByRole('link', { name: '前往记忆管理' })).toHaveAttribute('href', '#/knowledge/memory');
    const conflictOutput = panel.locator('li').filter({ hasText: 'Conflicting preference' }).last();
    await expect(conflictOutput.getByRole('button', { name: '接受', exact: true })).toHaveCount(0);

    await panel.getByRole('button', { name: '运行共享治理' }).click();
    await expect.poll(ctx.governed).toBe(true);
    await expect(panel.getByRole('status')).toContainText('已提交治理任务');
  });

  test('readonly candidates, explicit sharing scope, candidate decision, feedback evidence, revision, and confirmed revoke [AC:bot-daydream-ui#AC-3] [AC:bot-daydream-ui#AC-5]', async ({
    page,
  }) => {
    const ctx = await setupDaydreamPage(page, { canGovern: false });
    const { panel } = ctx;

    await expect(panel).toContainText('Release checks');
    await expect(panel.getByRole('button', { name: '接受', exact: true })).toHaveCount(0);

    ctx.setKnowledge({
      canGovern: true,
      submissions: [{ id: 'sub1', summary: 'Release checks', reason: 'Verified', status: 'pending' }],
      artifacts: [],
    });
    await panel.getByRole('button', { name: '刷新记录', exact: true }).click();

    await expect(panel.getByLabel('Bot B', { exact: true })).not.toBeChecked();
    await panel.getByLabel('Super Bot', { exact: true }).selectOption('b');
    await panel.getByLabel('Bot B', { exact: true }).check();
    await panel.getByRole('button', { name: '保存配置', exact: true }).click();
    await expect.poll(() => ctx.data().policy.sharedBotIds).toEqual(['b']);

    await panel.getByRole('button', { name: '接受', exact: true }).click();
    await expect.poll(ctx.lastDecision).toEqual({ decision: 'accept' });

    ctx.setKnowledge({
      canGovern: true,
      submissions: [],
      artifacts: [{ id: 'shared', summary: 'Shared release check', status: 'active', currentVersion: 2 }],
      evidenceOptions: [{ sessionId: 'sa', messageId: 'actual-message', observedAt: '2026-11-03T03:00:00Z' }],
      feedback: [
        {
          id: 'f1',
          artifactId: 'k1',
          artifactVersion: 3,
          description: 'A new limitation was verified',
          status: 'pending',
          originalContent: 'Original method',
          originalSummary: 'Original summary',
          available: true,
          reviewDecision: {
            reason: 'Incorporate verified limitation',
            content: 'Suggested method',
            summary: 'Suggested summary',
          },
        },
      ],
    });
    await panel.getByRole('button', { name: '刷新记录', exact: true }).click();

    await panel.locator('summary').filter({ hasText: '提交使用反馈' }).click();
    await panel.getByLabel('新增发现').fill('Verified by actual execution');
    await panel.getByLabel('实际证据消息').selectOption('actual-message');
    await panel.getByRole('button', { name: '提交反馈', exact: true }).click();
    await expect.poll(ctx.lastFeedback).toEqual({
      version: 2,
      kind: 'verified',
      description: 'Verified by actual execution',
      messageIds: ['actual-message'],
    });

    await panel.locator('summary').filter({ hasText: '审核反馈' }).click();
    await panel.getByLabel('修订后的完整内容').fill('Final verified method');
    await panel.getByRole('button', { name: '确认并发布修订' }).click();
    await expect.poll(ctx.lastFeedbackDecision).toEqual({
      action: 'revise',
      reason: 'Incorporate verified limitation',
      content: 'Final verified method',
      summary: 'Suggested summary',
      expectedVersion: 3,
    });

    page.once('dialog', (dialog) => dialog.accept());
    await panel.getByRole('button', { name: '撤销共享', exact: true }).click();
    await expect.poll(ctx.revoked).toBe(true);
    await expect(panel).not.toContainText('Shared release check');
  });

  test('poll completion refreshes runs without overwriting configuration [AC:bot-daydream-ui#AC-4]', async ({
    page,
  }) => {
    const ctx = await setupDaydreamPage(page, { installClock: true });
    const { panel } = ctx;

    await expect(panel).toContainText('2026-11-02');
    await page.clock.pauseAt(Date.now() + 5_000);
    await panel.getByLabel('运行时间').fill('07:00');
    ctx.setRuns([
      {
        id: 'later',
        logicalDate: '2026-11-03',
        status: 'completed',
        summary: 'Fresh result',
        outputs: [],
      },
    ]);

    const pollResponse = page.waitForResponse(
      async (res) =>
        res.url().includes('/api/bots/a/daydream/runs') &&
        res.request().method() === 'GET' &&
        (await res.text()).includes('2026-11-03'),
    );
    await expect
      .poll(async () => {
        await page.clock.fastForward(3500);
        return panel.textContent();
      })
      .toContain('2026-11-03');
    await pollResponse;

    await expect(panel).toContainText('2026-11-03');
    await expect(panel.getByLabel('运行时间')).toHaveValue('07:00');
  });
});
