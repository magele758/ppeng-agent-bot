import { test as base, expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import type { LabBot } from './helpers/bot-first-task';
import { enableLabConsoleMode } from './helpers/console-mode';

type PolicyFixtures = {
  ownedBots: Set<string>;
  createBot: (label: string) => Promise<LabBot>;
};

const test = base.extend<PolicyFixtures>({
  ownedBots: async ({ request }, use) => {
    const ids = new Set<string>();
    await use(ids);
    for (const id of ids) {
      const deleted = await request.delete(`/api/bots/${id}`);
      expect.soft(deleted.ok(), await deleted.text()).toBe(true);
    }
  },
  createBot: async ({ request, ownedBots }, use) => {
    await use(async (label) => {
      const name = `E2E ${label} ${crypto.randomUUID()}`;
      const created = await request.post('/api/bots', { data: { name } });
      expect(created.status(), await created.text()).toBe(201);
      const { bot } = (await created.json()) as { bot: LabBot };
      ownedBots.add(bot.id);
      return bot;
    });
  }
});

const botsPage = '/#/agents/bots';
const requiredTools = ['TodoWrite', 'load_skill', 'message_agent'];

type ToolCatalogRow = { name: string; availability?: string };
type PolicyWarning = { code: string; tools: string[] };
type BotSessionMetadata = {
  permissionMode?: string;
  allowedTools?: string[];
  maxTurns?: number;
  modelOverride?: { providerId: string; modelId: string };
};

async function fetchToolCatalog(request: APIRequestContext): Promise<ToolCatalogRow[]> {
  const res = await request.get('/api/tools');
  return ((await res.json()) as { tools: ToolCatalogRow[] }).tools;
}

function pickTwoToolNames(tools: ToolCatalogRow[]): [string, string] {
  const available = tools.filter(
    (tool) => tool.availability !== 'disabled' && tool.availability !== 'unconfigured'
  );
  const pool = available.length >= 2 ? available : tools;
  return [pool[0]!.name, pool[1]!.name];
}

async function sessionMetadata(request: APIRequestContext, id: string): Promise<BotSessionMetadata> {
  const res = await request.get(`/api/sessions/${id}`);
  return ((await res.json()) as { session: { metadata: BotSessionMetadata } }).session.metadata;
}

async function openBotSession(request: APIRequestContext, botId: string): Promise<string> {
  const opened = await request.post(`/api/bots/${botId}/open`);
  expect(opened.ok(), await opened.text()).toBe(true);
  return ((await opened.json()) as { session: { id: string } }).session.id;
}

async function selectBot(page: Page, botId: string) {
  await page.getByTestId(`bot-card-${botId}`).click();
  return page.getByTestId('bot-detail');
}

async function expandSummary(summary: Locator) {
  await expect(summary).toBeVisible();
  const closed = await summary.evaluate((el) => el.closest('details')?.open === false);
  if (closed) await summary.click();
}

async function openRuntimeSettings(page: Page, botId: string) {
  const detail = await selectBot(page, botId);
  await detail.getByRole('tab', { name: '概览', exact: true }).click();
  await expandSummary(detail.getByText('模型与运行配置', { exact: true }));
  return detail;
}

async function openAllowlists(page: Page, botId: string) {
  const detail = await selectBot(page, botId);
  await detail.getByRole('tab', { name: '能力与权限', exact: true }).click();
  await expandSummary(detail.getByTestId('bot-tools-settings').locator('summary'));
  const picker = detail.getByRole('group', { name: '允许使用的工具' });
  await expect(picker).toBeVisible();
  return picker;
}

function toolWarning(page: Page, name: string) {
  return page.getByRole('alert').filter({ hasText: name });
}

test.describe('Bot permission settings', () => {
  test('permission tier saves, bypass asks for confirmation, and reload shows the stored value [AC:bots#AC-5] [AC:fake-ip-settings-wiring#AC-3]', async ({
    page,
    request,
    createBot
  }) => {
    const bot = await createBot('Policy');
    const sessionId = await openBotSession(request, bot.id);
    const mode = async () => (await sessionMetadata(request, sessionId)).permissionMode;

    await page.goto(botsPage);
    await openRuntimeSettings(page, bot.id);
    const select = page.getByLabel('Bot 权限档');
    await expect(select).toBeEnabled();
    await expect(select).toHaveValue('auto');
    await expect(select.locator('option')).toHaveCount(5);

    await select.selectOption('ask');
    await expect.poll(mode).toBe('ask');

    await select.selectOption('bypass');
    const confirm = page.getByRole('alertdialog', { name: '把这个 Bot 切到 bypass？' });
    await expect(confirm).toBeVisible();
    expect(await mode()).toBe('ask');

    await confirm.getByRole('button', { name: '取消' }).click();
    await expect(confirm).toHaveCount(0);
    await expect(select).toHaveValue('ask');

    await select.selectOption('bypass');
    await page.getByRole('button', { name: '确认使用 bypass' }).click();
    await expect(page.getByText('这条 Bot 会话处于 bypass')).toBeVisible();

    await openBotSession(request, bot.id);
    await page.reload();
    await openRuntimeSettings(page, bot.id);
    await expect(select).toHaveValue('bypass');
  });

  test('allowlist warnings are saved, then still shown after a reload; clearing the list clears them [AC:fake-ip-settings-wiring#AC-3]', async ({
    page,
    request,
    createBot
  }) => {
    const bot = await createBot('Tools');
    const tools = await fetchToolCatalog(request);
    const narrow = tools.map((tool) => tool.name).find((name) => !requiredTools.includes(name))!;

    await page.goto(botsPage);
    const picker = await openAllowlists(page, bot.id);
    await expect(toolWarning(page, 'TodoWrite')).toHaveCount(0);
    await picker.locator(`[data-tool-name="${narrow}"] input[type="checkbox"]`).check();
    await page.getByRole('button', { name: '保存工具范围' }).click();
    for (const tool of requiredTools) {
      await expect(toolWarning(page, tool)).toBeVisible();
    }

    await page.reload();
    await openAllowlists(page, bot.id);
    for (const tool of requiredTools) {
      await expect(toolWarning(page, tool)).toBeVisible();
    }
    const read = await request.get(`/api/bots/${bot.id}`);
    const { warnings } = (await read.json()) as { warnings: PolicyWarning[] };
    expect(warnings).toEqual([{ code: 'missing_required_tools', tools: requiredTools }]);

    const cleared = await request.patch(`/api/bots/${bot.id}`, { data: { allowedTools: [] } });
    expect(cleared.ok()).toBe(true);
    await page.reload();
    await openAllowlists(page, bot.id);
    await expect(toolWarning(page, 'TodoWrite')).toHaveCount(0);
  });

  test('checkbox tool picker keeps prior selections across clicks and marks unconfigured web_search [AC:fake-ip-settings-wiring#AC-3]', async ({
    page,
    request,
    createBot
  }) => {
    const bot = await createBot('Picker');
    const tools = await fetchToolCatalog(request);
    const [first, second] = pickTwoToolNames(tools);

    await page.goto(botsPage);
    const picker = await openAllowlists(page, bot.id);
    const firstBox = picker.locator(`[data-tool-name="${first}"] input[type="checkbox"]`);
    const secondBox = picker.locator(`[data-tool-name="${second}"] input[type="checkbox"]`);

    await firstBox.check();
    await expect(firstBox).toBeChecked();
    await secondBox.check();
    await expect(firstBox).toBeChecked();
    await expect(secondBox).toBeChecked();

    await page.getByRole('button', { name: '保存工具范围' }).click();
    await expect.poll(async () => {
      const { allowedTools = [] } = await sessionMetadata(request, bot.canonicalSessionId);
      return [...allowedTools].sort();
    }).toEqual([first, second].sort());

    const webSearch = tools.find((tool) => tool.name === 'web_search');
    if (webSearch?.availability === 'unconfigured') {
      await expect(picker.locator('[data-tool-name="web_search"]')).toContainText('全局未配置');
    }
  });

  test('a deleted dynamic tool left in the allowlist is flagged, and one click removes only the stale name', async ({
    page,
    request,
    createBot
  }) => {
    const bot = await createBot('Stale');
    const tools = await fetchToolCatalog(request);
    const keep = tools.map((tool) => tool.name).find((name) => !requiredTools.includes(name))!;
    const dynName = `e2e_stale_${crypto.randomUUID().replaceAll('-', '')}`;
    const record = await request.post('/api/memory', {
      data: {
        scope: 'session.scratch',
        namespace: 'dyn-tools',
        key: dynName,
        sessionId: bot.canonicalSessionId,
        value: JSON.stringify({
          name: dynName,
          description: 'e2e',
          scope: 'session.scratch',
          status: 'active',
          source: { code: 'return 1' }
        })
      }
    });
    expect(record.status()).toBe(201);
    const { entry } = (await record.json()) as { entry: { id: string } };
    let removed = false;

    try {
      const saved = await request.patch(`/api/bots/${bot.id}`, {
        data: { allowedTools: [keep, dynName, 'mcp_s0_search'] }
      });
      expect(saved.ok()).toBe(true);
      const live = (await saved.json()) as { warnings: PolicyWarning[] };
      expect(live.warnings.map((warning) => warning.code)).toEqual(['missing_required_tools']);

      await page.goto(botsPage);
      await openAllowlists(page, bot.id);
      const stale = toolWarning(page, '已经失效');
      await expect(stale).toHaveCount(0);
      await expect(toolWarning(page, 'TodoWrite')).toContainText('MCP 工具名');

      const deleted = await request.delete(`/api/memory/${entry.id}`);
      expect(deleted.ok()).toBe(true);
      removed = true;
      await page.reload();
      await openAllowlists(page, bot.id);
      await expect(stale).toBeVisible();
      await expect(stale).toContainText(dynName);
      await expect(stale).not.toContainText(keep);
      const flagged = await request.get(`/api/bots/${bot.id}`);
      const { warnings } = (await flagged.json()) as { warnings: PolicyWarning[] };
      expect(warnings.find((warning) => warning.code === 'stale_allowed_tools')?.tools).toEqual([dynName]);

      await stale.getByRole('button', { name: '一键移除失效项' }).click();
      await expect(stale).toHaveCount(0);
      const { allowedTools } = await sessionMetadata(request, bot.canonicalSessionId);
      expect(allowedTools).toEqual([keep, 'mcp_s0_search']);
      await expect(toolWarning(page, 'TodoWrite')).toBeVisible();
    } finally {
      if (!removed) {
        const deleted = await request.delete(`/api/memory/${entry.id}`);
        expect.soft(deleted.ok(), await deleted.text()).toBe(true);
      }
    }
  });

  test('an old bypass Bot gets a confirmed one-click switch to auto, and nothing migrates on its own [AC:bots#AC-6]', async ({
    page,
    request,
    createBot
  }) => {
    const bot = await createBot('Legacy');
    const otherBot = await createBot('Legacy Other');
    const sid = await openBotSession(request, bot.id);
    const otherSid = await openBotSession(request, otherBot.id);
    for (const id of [sid, otherSid]) {
      const set = await request.patch(`/api/sessions/${id}`, {
        data: { permissionMode: 'bypass', confirmBypass: true }
      });
      expect(set.ok()).toBe(true);
    }
    const modeOf = async (id: string) => (await sessionMetadata(request, id)).permissionMode;

    await page.goto(botsPage);
    await openRuntimeSettings(page, bot.id);
    await expect(page.getByText('这条 Bot 会话处于 bypass')).toBeVisible();
    expect(await modeOf(sid)).toBe('bypass');

    await page.getByRole('button', { name: '改为 auto', exact: true }).click();
    const confirm = page.getByRole('alertdialog', { name: '把这个 Bot 改回 auto？' });
    await expect(confirm).toBeVisible();
    expect(await modeOf(sid)).toBe('bypass');

    await confirm.getByRole('button', { name: '取消' }).click();
    await expect(confirm).toHaveCount(0);
    expect(await modeOf(sid)).toBe('bypass');

    await page.getByRole('button', { name: '改为 auto', exact: true }).click();
    await page.getByRole('button', { name: '确认改为 auto' }).click();
    await expect.poll(() => modeOf(sid)).toBe('auto');
    await expect(page.getByLabel('Bot 权限档')).toHaveValue('auto');
    await expect(page.getByText('这条 Bot 会话处于 bypass')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '改为 auto', exact: true })).toHaveCount(0);
    expect(await modeOf(otherSid)).toBe('bypass');
  });

  test('the daemon refuses bypass without confirmBypass and Bot policy in create-time metadata [AC:bots#AC-5]', async ({
    request,
    createBot
  }) => {
    const bot = await createBot('Guard');
    const sessionId = await openBotSession(request, bot.id);

    const unconfirmed = await request.patch(`/api/sessions/${sessionId}`, {
      data: { permissionMode: 'bypass' }
    });
    expect(unconfirmed.status()).toBe(400);
    const cleared = await request.patch(`/api/sessions/${sessionId}`, {
      data: { permissionMode: null }
    });
    expect(cleared.status()).toBe(400);
    const viaCreate = await request.post('/api/sessions', {
      data: { botId: bot.id, autoRun: false, metadata: { permissionMode: 'bypass', allowedTools: [] } }
    });
    expect(viaCreate.status()).toBe(400);
    expect((await sessionMetadata(request, sessionId)).permissionMode).toBe('auto');
  });

  test('execution steps default to unlimited and both finite and unlimited selections persist [AC:unlimited-execution-steps#AC-3]', async ({
    page,
    request,
    createBot
  }) => {
    const bot = await createBot('Unlimited');
    await page.goto(botsPage);
    await openRuntimeSettings(page, bot.id);
    const select = page.getByLabel('Bot 单次执行步数上限');
    await expect(select).toHaveValue('0');
    await expect(select.getByRole('option', { name: '无上限', exact: true })).toHaveCount(1);
    for (const value of ['48', '0']) {
      await select.selectOption(value);
      await expect.poll(async () => {
        return (await sessionMetadata(request, bot.canonicalSessionId)).maxTurns;
      }).toBe(Number(value));
      await page.reload();
      await openRuntimeSettings(page, bot.id);
      await expect(select).toHaveValue(value);
    }
  });
});

test.describe('Bot settings flow', () => {
  test('Bot basics save, fail and report effect without losing input [AC:bot-settings-flow#AC-4] [AC:bot-settings-flow#AC-7]', async ({
    page,
    createBot
  }) => {
    const bot = await createBot('Basics');
    let fail = false;
    await page.route(`**/api/bots/${bot.id}`, (route) => {
      if (fail && route.request().method() === 'PATCH') {
        return route.fulfill({ status: 503, json: { error: 'Save unavailable' } });
      }
      return route.continue();
    });

    await page.goto(botsPage);
    const panel = await selectBot(page, bot.id);
    const name = `Updated ${bot.id}`;
    const basics = panel.getByTestId('bot-edit-basics');
    await expandSummary(basics.locator('summary'));
    const description = basics.getByLabel('用途与说明', { exact: true });
    const save = basics.getByRole('button', { name: '保存基本资料', exact: true });

    await basics.getByLabel('Bot 名称', { exact: true }).fill(name);
    await description.fill('Run verification');
    await save.click();
    await expect(panel.getByTestId('bot-save-effect')).toContainText('已保存 · 下次执行生效');
    await expect(page.getByTestId(`bot-card-${bot.id}`)).toContainText(name);

    fail = true;
    await description.fill('Keep my draft');
    await save.click();
    await expect(basics.getByRole('alert')).toContainText('Save unavailable');
    await expect(description).toHaveValue('Keep my draft');
  });

  test('skill and sharing drafts survive settings tabs [AC:bot-settings-flow#AC-3] [AC:bot-settings-flow#AC-6]', async ({
    page,
    createBot
  }) => {
    const bot = await createBot('Skill draft');
    await page.route('**/api/bots', (route) => route.fulfill({
      json: { bots: [bot, { id: 'share-target', name: 'Share target', agentId: 'general' }] }
    }));
    await page.route(new RegExp(`/api/bots/${bot.id}/skills(?:\\?|$)`), (route) => route.fulfill({
      json: {
        policy: { mode: 'all', ids: [] },
        revision: 'r1',
        operations: [],
        skills: [{
          id: 'own',
          name: 'check',
          description: 'check',
          canManage: true,
          enabled: true,
          ownerBotId: bot.id,
          sharedBotIds: [],
          revision: 's1'
        }]
      }
    }));

    await page.goto(botsPage);
    const panel = await selectBot(page, bot.id);
    const permissions = panel.getByRole('tab', { name: '能力与权限', exact: true });
    await permissions.click();
    await expandSummary(panel.getByTestId('bot-skills-settings').locator(':scope > summary'));
    const skills = panel.getByTestId('bot-detail-skills');
    const scope = skills.getByLabel('技能使用范围');
    const share = skills.getByLabel('Share target', { exact: true });
    await scope.selectOption('selected');
    await share.check();

    await panel.getByRole('tab', { name: '概览', exact: true }).click();
    await permissions.click();
    await expect(scope).toHaveValue('selected');
    await expect(share).toBeChecked();
    await expect(skills).toContainText('尚未保存');
    await expect(panel.getByLabel('Bot 允许的技能')).toHaveCount(0);
    await expect(panel.getByTestId('bot-connection-wizard')).not.toBeVisible();
  });

  test('create Bot opens its conversation with optional appearance collapsed [AC:bot-settings-flow#AC-5]', async ({
    page,
    request,
    ownedBots
  }) => {
    const name = `Create flow ${crypto.randomUUID()}`;
    try {
      await page.goto(botsPage);
      await page.getByTestId('bot-create-open').click();
      await expect(page.getByTestId('bot-create-title')).not.toBeVisible();
      await page.getByTestId('bot-create-name').fill(name);
      await page.getByTestId('bot-create-description').fill('Test assistant');
      await page.getByTestId('bot-create-submit').click();
      await expect(page).toHaveURL(/#\/(bot|chat)/);
      await expect(page.locator('#playTitle')).toContainText(name);
      await page.getByTestId('bot-detail-toggle').click();
      const panel = page.getByTestId('bot-detail-panel');
      await expandSummary(panel.getByTestId('bot-edit-basics').locator('summary'));
      await expect(panel.getByLabel('Bot 名称', { exact: true })).toHaveValue(name);
    } finally {
      const roster = await request.get('/api/bots');
      const { bots } = (await roster.json()) as { bots: LabBot[] };
      const created = bots.find((bot) => bot.name === name);
      if (created) ownedBots.add(created.id);
    }
  });

  test('global panel saves routing and live capabilities with honest status [AC:bot-settings-flow#AC-8] [AC:bot-settings-flow#AC-9] [AC:bot-settings-flow#AC-7]', async ({
    page,
    request
  }) => {
    await enableLabConsoleMode(page);
    const skillsUrl = '/api/skills/settings';
    const capabilitiesUrl = '/api/runtime-capabilities';
    const { effective: priorSkills } = await (await request.get(skillsUrl)).json();
    const { settings: priorCapabilities, availableDomains } = await (await request.get(capabilitiesUrl)).json();
    const domain = availableDomains[0];

    try {
      await page.goto('/#/settings/tools');
      const skills = page.locator('#card-skill-disclosure');
      const routing = skills.getByLabel('技能路由模式', { exact: true });
      const candidateCount = skills.getByLabel('候选技能数量', { exact: true });
      const strict = skills.getByLabel('仅允许加载本轮候选或已搜索的技能');
      const fusion = skills.getByLabel('融合关联技能');
      const skillStatus = skills.getByRole('status');

      await routing.selectOption('lexical');
      await expect(skillStatus).toContainText('下一执行步骤');
      await candidateCount.fill('3');
      await skills.getByRole('button', { name: '保存', exact: true }).click();
      await expect(skillStatus).toContainText('下一执行步骤');
      await strict.check();
      await expect(skillStatus).toContainText('已保存');
      await fusion.check();
      await expect(skillStatus).toContainText('已保存');

      const caps = page.locator('#card-runtime-capabilities');
      const a2ui = caps.getByLabel('允许 Bot 渲染交互卡片');
      const domainToggle = caps.getByLabel(domain.label, { exact: true });
      const capabilityStatus = caps.getByRole('status');
      await a2ui.check();
      await expect(capabilityStatus).toContainText('下一执行步骤');
      await domainToggle.check();
      await expect(capabilityStatus).toContainText('已保存');

      await page.reload();
      await expect(routing).toHaveValue('lexical');
      await expect(candidateCount).toHaveValue('3');
      await expect(strict).toBeChecked();
      await expect(fusion).toBeChecked();
      await expect(a2ui).toBeChecked();
      await expect(domainToggle).toBeChecked();
      expect((await fetchToolCatalog(request)).some((tool) => tool.name === 'a2ui_render')).toBe(true);

      await a2ui.uncheck();
      await expect(capabilityStatus).toContainText('已保存');
      expect((await fetchToolCatalog(request)).some((tool) => tool.name === 'a2ui_render')).toBe(false);
    } finally {
      const skills = await request.patch(skillsUrl, { data: priorSkills });
      expect.soft(skills.ok(), await skills.text()).toBe(true);
      const capabilities = await request.patch(capabilitiesUrl, { data: priorCapabilities });
      expect.soft(capabilities.ok(), await capabilities.text()).toBe(true);
    }
  });
});

// Invalid model references are covered by packages/core/test/bot-model-override.test.js.
test('pick a model for the Bot, persist it across reload, then follow default again [AC:bots#AC-4] [AC:agents-management#AC-6]', async ({
  page,
  request,
  createBot
}) => {
  const provider = await request.post('/api/model-providers', {
    data: {
      name: `E2E Bot Model ${crypto.randomUUID()}`,
      kind: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:1/v1',
      apiKey: 'sk-e2e-bot-model',
      models: [
        { id: 'e2e-model-a', enabled: true },
        { id: 'e2e-model-b', enabled: true }
      ]
    }
  });
  expect(provider.status(), await provider.text()).toBe(201);
  const { provider: { id: providerId } } = (await provider.json()) as { provider: { id: string } };
  const pinned = { providerId, modelId: 'e2e-model-b' };
  const selectedValue = `${providerId}::${pinned.modelId}`;

  try {
    const bot = await createBot('Model');
    const sessionId = await openBotSession(request, bot.id);
    const pinnedModel = async () => (await sessionMetadata(request, sessionId)).modelOverride;
    const select = page.getByLabel('Bot 使用的模型');
    const openConversation = async () => {
      await page.getByTestId('bot-detail').getByRole('button', { name: '打开对话' }).click();
      await expect(page).toHaveURL(/#\/bot/);
      await expect(page.locator('#nav-bot')).toHaveAttribute('aria-current', 'page');
      await expect(page.locator('#playModelSelect')).toHaveCount(0);
    };

    await page.goto(botsPage);
    await openRuntimeSettings(page, bot.id);
    await expect(select).toBeEnabled();
    await expect(select).toHaveValue('');
    await expect(select.locator('option', { hasText: '跟随默认' })).toHaveCount(1);
    await expect(select.locator('option', { hasText: pinned.modelId })).toHaveCount(1);

    await select.selectOption(selectedValue);
    await expect.poll(pinnedModel).toEqual(pinned);
    await expect(select).toHaveValue(selectedValue);

    await page.reload();
    await openRuntimeSettings(page, bot.id);
    await expect(select).toHaveValue(selectedValue);
    await openConversation();

    await page.goto(botsPage);
    await openRuntimeSettings(page, bot.id);
    await select.selectOption('');
    await expect.poll(pinnedModel).toBeUndefined();
    await expect(select).toHaveValue('');
    await openConversation();
  } finally {
    const deleted = await request.delete(`/api/model-providers/${providerId}`);
    expect.soft(deleted.ok(), await deleted.text()).toBe(true);
  }
});
