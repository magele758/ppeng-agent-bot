import { test, expect, type Page, type Route } from '@playwright/test';

type GoalSettings = {
  maxConcurrent: number;
  defaultBudgetUsd: number;
  maxAttempts: number;
  maxNoProgress: number;
  leaseMs: number;
  preferredStrategy: string;
};

type Goal = {
  id: string;
  title: string;
  status: string;
  progress: string;
  nextStep: string;
  priority: number;
  evidence: string[];
  budgetUsd: number;
  costUsd: number;
  blockedReason?: string;
  strategy?: string;
  strategyReason?: string;
};

type GoalBoard = {
  goals: Goal[];
  fail: boolean;
  settings?: GoalSettings;
};

type FixtureBot = { id: string; name: string; sessionId: string };

const defaultSettings: GoalSettings = {
  maxConcurrent: 2,
  defaultBudgetUsd: 10,
  maxAttempts: 8,
  maxNoProgress: 3,
  leaseMs: 60000,
  preferredStrategy: 'auto',
};

const statusLabel: Record<string, string> = {
  queued: '排队中',
  running: '执行中',
  waiting: '等待中',
  blocked: '已阻塞',
  paused: '已暂停',
  pending_review: '结果已返回（未自动核验）',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

function goal(id: string, title: string, status: string, nextStep = '', extra: Partial<Goal> = {}): Goal {
  return {
    id,
    title,
    status,
    progress: '',
    nextStep,
    priority: 0,
    evidence: [],
    budgetUsd: 10,
    costUsd: 0,
    ...extra,
  };
}

function fixture(id: string, name: string): FixtureBot {
  return { id, name, sessionId: `sess-${id}` };
}

function pathname(url: string): string {
  return new URL(url).pathname;
}

/** Flush queued browser macrotasks without depending on mocked timers. */
async function flushBrowserTurn(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => resolve();
        channel.port2.postMessage(null);
      }),
  );
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('lab.locale', 'zh');
    localStorage.setItem('lab.debugDisplay', '1');
    localStorage.setItem('lab.consoleMode', 'lab');
  });
  await page.route('**/api/user/preferences', (route) =>
    route.fulfill({
      json: {
        scope: 'goals-ui-test',
        values: {
          'lab.locale': 'zh',
          'lab.debugDisplay': '1',
          'lab.consoleMode': 'lab',
        },
      },
    }),
  );
});

async function installLab(page: Page, bots: FixtureBot[], options?: { defaultBot?: FixtureBot }) {
  const records = bots.map((bot) => ({
    id: bot.id,
    name: bot.name,
    agentId: 'general',
    canonicalSessionId: bot.sessionId,
    hidden: false,
  }));
  const sessions = bots.map((bot) => ({
    id: bot.sessionId,
    title: bot.name,
    mode: 'chat',
    status: 'idle',
    agentId: 'general',
    metadata: { botId: bot.id, canonicalBotChat: true },
  }));
  const fulfill = (route: Route, body: unknown) => route.fulfill({ json: body });
  await page.route((url) => url.pathname === '/api/bot-functional-groups', (route) => fulfill(route, { groups: [] }));
  await page.route((url) => url.pathname === '/api/bot-rooms', (route) => fulfill(route, { rooms: [] }));
  await page.route((url) => url.pathname === '/api/bot-work/default', (route) => {
    if (!options?.defaultBot) {
      return route.fulfill({ status: 404, json: { error: 'no default bot' } });
    }
    const record = records.find((item) => item.id === options.defaultBot!.id)!;
    const session = sessions.find((item) => item.id === options.defaultBot!.sessionId)!;
    return fulfill(route, { bot: record, session });
  });
  await page.route((url) => url.pathname === '/api/sessions', (route) => fulfill(route, { sessions }));
  await page.route((url) => url.pathname === '/api/bots', (route) => fulfill(route, { bots: records }));
  await page.route((url) => url.pathname === '/api/agents', (route) =>
    fulfill(route, { agents: [{ id: 'general', name: '通用助手', role: 'general' }] }),
  );
  await page.route((url) => url.pathname === '/api/model-providers', (route) =>
    fulfill(route, {
      catalog: { providers: [], defaultRef: null, updatedAt: '' },
      options: [],
      persisted: false,
      effective: { source: 'heuristic', defaultRef: { providerId: 'heuristic', modelId: 'heuristic' } },
    }),
  );
  await page.route((url) => url.pathname === '/api/cron/jobs', (route) => fulfill(route, { jobs: [] }));
  await page.route((url) => url.pathname === '/api/cron/settings', (route) =>
    fulfill(route, { settings: { dialogToolsEnabled: false } }),
  );
  await page.route((url) => url.pathname === '/api/bot-context-settings', (route) => fulfill(route, { settings: {} }));
  await page.route((url) => url.pathname === '/api/bot-work/settings', (route) =>
    fulfill(route, { settings: { perBot: 4, perPrincipal: 8 } }),
  );
  await page.route((url) => url.pathname === '/api/memory', (route) => fulfill(route, { entries: [] }));
  for (const bot of bots) {
    const record = records.find((item) => item.id === bot.id)!;
    const session = sessions.find((item) => item.id === bot.sessionId)!;
    await page.route((url) => url.pathname === `/api/bots/${bot.id}`, (route) => fulfill(route, { bot: record }));
    await page.route((url) => url.pathname === `/api/bots/${bot.id}/open`, (route) => fulfill(route, { bot: record, session }));
    // Close SSE stream cleanly with HTTP 204 so EventSource does not reconnect or hit the daemon.
    await page.route((url) => url.pathname === `/api/bots/${bot.id}/goals/events`, (route) =>
      route.fulfill({ status: 204, contentType: 'text/event-stream', body: '' }),
    );
    await page.route((url) => url.pathname === `/api/bots/${bot.id}/coaching`, (route) =>
      fulfill(route, { coaching: { profile: {}, lessons: [] } }),
    );
    await page.route((url) => url.pathname === `/api/bots/${bot.id}/connections`, (route) =>
      fulfill(route, { connections: [] }),
    );
    await page.route((url) => url.pathname === `/api/sessions/${bot.sessionId}`, (route) =>
      fulfill(route, {
        session,
        messages: [],
        latestAssistant: '',
      }),
    );
    await page.route((url) => url.pathname === `/api/sessions/${bot.sessionId}/history`, (route) =>
      fulfill(route, { messages: [], nextCursor: null, hasMore: false }),
    );
    await page.route((url) => url.pathname === `/api/sessions/${bot.sessionId}/goal`, (route) => fulfill(route, { goal: null }));
  }
}

async function installGoals(page: Page, botId: string, board: GoalBoard) {
  await page.route((url) => url.pathname === `/api/bots/${botId}/goals`, async (route) => {
    if (board.fail) {
      await route.fulfill({ status: 404, json: { error: 'Route not found' } });
      return;
    }
    await route.fulfill({ json: { goals: board.goals, settings: board.settings ?? defaultSettings } });
  });
}

async function selectBot(page: Page, id: string) {
  const row = page.locator(`#sessionListMini [data-bot-id="${id}"] .list-item--session`);
  await expect(row).toBeVisible();
  await row.click();
}

async function openBot(page: Page, bot: FixtureBot) {
  const pending = page.waitForResponse(
    (res) => res.request().method() === 'GET' && pathname(res.url()) === `/api/bots/${bot.id}/goals`,
    { timeout: 15_000 },
  );
  await selectBot(page, bot.id);
  await pending;
  await expect(page.locator('#playTitle')).toHaveText(bot.name);
  await expect(page.locator('#playInput')).toBeVisible();
  await flushBrowserTurn(page);
}

async function reloadBot(page: Page, bot: FixtureBot) {
  const pending = page.waitForResponse(
    (res) => res.request().method() === 'GET' && pathname(res.url()) === `/api/bots/${bot.id}/goals`,
    { timeout: 15_000 },
  );
  await page.reload();
  await pending;
  await expect(page.locator('#playTitle')).toHaveText(bot.name);
  await expect(page.locator('#playInput')).toBeVisible();
  await flushBrowserTurn(page);
}

/** Advance BotGoals.tsx recursive 5000ms setTimeout poll and wait for the next GET response. */
async function advanceGoalsPoll(page: Page, botId: string) {
  await flushBrowserTurn(page);
  const pending = page.waitForResponse(
    (res) => res.request().method() === 'GET' && pathname(res.url()) === `/api/bots/${botId}/goals`,
    { timeout: 15_000 },
  );
  await page.clock.fastForward(5000);
  await pending;
  await flushBrowserTurn(page);
}

/** Advance GoalStatusCard.tsx 4000ms setInterval poll and wait for the next GET response. */
async function advanceSessionGoalPoll(page: Page, sessionId: string) {
  await flushBrowserTurn(page);
  const pending = page.waitForResponse(
    (res) => res.request().method() === 'GET' && pathname(res.url()) === `/api/sessions/${sessionId}/goal`,
    { timeout: 15_000 },
  );
  await page.clock.fastForward(4000);
  await pending;
  await flushBrowserTurn(page);
}

async function expectGoalsHidden(page: Page, timeout = 2_000) {
  const composer = page.locator('.chat-composer-outer');
  await expect(page.getByTestId('bot-goals')).toHaveCount(0, { timeout });
  await expect(composer).not.toContainText('目标与进展', { timeout });
  await expect(composer).not.toContainText('下一条消息关联的目标', { timeout });
  await expect(composer).not.toContainText('目标操作失败', { timeout });
  await expect(composer).not.toContainText('Route not found', { timeout });
}

async function expandGoals(page: Page) {
  const panel = page.getByTestId('bot-goals');
  await expect(panel).toBeVisible();
  const summary = panel.locator(':scope > summary');
  await expect(summary).toContainText('目标与进展');
  const open = await panel.evaluate((el) => (el as HTMLDetailsElement).open);
  if (!open) await summary.click();
  return panel;
}

test('fewer than two listed goals stays hidden on open, refresh, and switch [AC:bot-goals-panel-threshold#AC-1] [AC:low-interference-onboarding-goals#AC-3]', async ({ page }) => {
  await page.clock.install();
  const empty = fixture('threshold-empty', 'Threshold empty');
  const single = fixture('threshold-single', 'Threshold single');
  const pair = fixture('threshold-pair', 'Threshold pair');
  const emptyBoard: GoalBoard = { goals: [], fail: false };
  const singleBoard: GoalBoard = { goals: [goal('g-run', 'Fix login', 'running', 'Verify login')], fail: false };
  const pairBoard: GoalBoard = {
    goals: [
      goal('g-run', 'Fix login', 'running', 'Verify login'),
      goal('g-wait', 'Watch deployment', 'waiting', 'Wait for deployment'),
    ],
    fail: false,
  };
  await installLab(page, [empty, single, pair]);
  await installGoals(page, empty.id, emptyBoard);
  await installGoals(page, single.id, singleBoard);
  await installGoals(page, pair.id, pairBoard);
  await page.goto('/#/bot');

  await test.step('open and refresh with zero goals', async () => {
    await openBot(page, empty);
    await expectGoalsHidden(page);
    await reloadBot(page, empty);
    await expectGoalsHidden(page);
  });

  await test.step('one running, completed, failed, or cancelled goal stays hidden', async () => {
    await openBot(page, single);
    await expectGoalsHidden(page);
    for (const status of ['completed', 'failed', 'cancelled'] as const) {
      singleBoard.goals = [goal('g-one', 'One goal', status, 'Next')];
      await advanceGoalsPoll(page, single.id);
      await expectGoalsHidden(page);
    }
  });

  await test.step('switching from two goals to fewer than two hides the panel', async () => {
    await openBot(page, pair);
    await expect(page.getByTestId('bot-goals')).toBeVisible();
    await openBot(page, empty);
    await expectGoalsHidden(page);
    await openBot(page, single);
    await expectGoalsHidden(page);
  });
});

test('a failed goal list stays hidden on open, refresh, and switch [AC:bot-goals-panel-threshold#AC-1] [AC:low-interference-onboarding-goals#AC-3]', async ({ page }) => {
  const broken = fixture('threshold-broken', 'Threshold broken');
  const empty = fixture('threshold-quiet', 'Threshold quiet');
  const pair = fixture('threshold-shown', 'Threshold shown');
  await installLab(page, [broken, empty, pair]);
  await installGoals(page, broken.id, { goals: [], fail: true });
  await installGoals(page, empty.id, { goals: [], fail: false });
  await installGoals(page, pair.id, {
    goals: [
      goal('g-run', 'Fix login', 'running', 'Verify login'),
      goal('g-wait', 'Watch deployment', 'waiting', 'Wait for deployment'),
    ],
    fail: false,
  });
  await page.goto('/#/bot');

  await openBot(page, broken);
  await expectGoalsHidden(page);
  await reloadBot(page, broken);
  await expectGoalsHidden(page);
  await openBot(page, empty);
  await expectGoalsHidden(page);
  await openBot(page, pair);
  await expect(page.getByTestId('bot-goals')).toBeVisible();
  await openBot(page, broken);
  await expectGoalsHidden(page);
});

test('two listed goals show progress and the next-message association [AC:bot-goals-panel-threshold#AC-2] [AC:low-interference-onboarding-goals#AC-4]', async ({ page }) => {
  const mixed = fixture('threshold-mixed', 'Threshold mixed');
  const terminal = fixture('threshold-terminal', 'Threshold terminal');
  await installLab(page, [mixed, terminal]);
  await installGoals(page, mixed.id, {
    goals: [
      goal('g-run', 'Fix login', 'running', 'Verify login'),
      goal('g-wait', 'Watch deployment', 'waiting', 'Wait for deployment'),
    ],
    fail: false,
  });
  await installGoals(page, terminal.id, {
    goals: [
      goal('g-block', 'Need a decision', 'blocked', 'Ask which backup to restore'),
      goal('g-pause', 'Hold the migration', 'paused'),
    ],
    fail: false,
  });
  await page.goto('/#/bot');

  await openBot(page, mixed);
  const panel = await expandGoals(page);
  const running = panel.getByTestId('bot-goal-g-run');
  await expect(running).toContainText('Fix login');
  await expect(running).toContainText(statusLabel.running);
  await expect(running).toContainText('Verify login');
  await expect(panel.getByTestId('bot-goal-g-wait')).toContainText('Watch deployment');
  await expect(panel.getByTestId('bot-goal-g-wait')).toContainText(statusLabel.waiting);
  await panel.getByLabel('下一条消息关联的目标').selectOption('g-run');
  await expect(panel.locator(':scope > summary')).toContainText('Fix login');

  await openBot(page, terminal);
  const closed = await expandGoals(page);
  await expect(closed.getByTestId('bot-goal-g-block')).toContainText(statusLabel.blocked);
  await expect(closed.getByTestId('bot-goal-g-block')).toContainText('Ask which backup to restore');
  await expect(closed.getByTestId('bot-goal-g-pause')).toContainText(statusLabel.paused);
  await expect(closed.getByLabel('下一条消息关联的目标')).toBeVisible();
});

test('the goals panel appears and disappears when the listed count crosses two [AC:bot-goals-panel-threshold#AC-3] [AC:low-interference-onboarding-goals#AC-3] [AC:low-interference-onboarding-goals#AC-4]', async ({ page }) => {
  await page.clock.install();
  const bot = fixture('threshold-live', 'Threshold live');
  const running = goal('g-run', 'Fix login', 'running', 'Verify login');
  const waiting = goal('g-wait', 'Watch deployment', 'waiting', 'Wait for deployment');
  const board: GoalBoard = { goals: [running], fail: false };
  await installLab(page, [bot]);
  await installGoals(page, bot.id, board);
  await page.goto('/#/bot');
  await openBot(page, bot);
  await expectGoalsHidden(page);
  await page.evaluate(() => {
    (window as Window & { __goalPanel?: string }).__goalPanel = 'live';
  });

  board.goals = [running, waiting];
  await advanceGoalsPoll(page, bot.id);
  const panel = await expandGoals(page);
  await expect(panel.getByTestId('bot-goal-g-run')).toContainText('Verify login');
  await expect(panel.getByTestId('bot-goal-g-run')).toContainText(statusLabel.running);
  await expect(panel.getByTestId('bot-goal-g-wait')).toContainText(statusLabel.waiting);
  await panel.getByLabel('下一条消息关联的目标').selectOption('g-run');
  await expect(panel.locator(':scope > summary')).toContainText('Fix login');

  board.goals = [waiting];
  await advanceGoalsPoll(page, bot.id);
  await expectGoalsHidden(page);
  expect(await page.evaluate(() => (window as Window & { __goalPanel?: string }).__goalPanel)).toBe('live');
});

test('finished goals move to on-demand header history while live states stay visible [AC:unified-bot-goal-lifecycle#AC-3]', async ({ page }) => {
  await page.clock.install();
  const bot = fixture('unified-goal-history', 'Goal history');
  const board: GoalBoard = {
    goals: [
      goal('done', 'Shipped artifact', 'completed', '', { evidence: ['artifact checks passed'] }),
      goal('failed', 'Rejected upload', 'failed', '', { progress: 'Server rejected the upload' }),
    ],
    fail: false,
  };
  await installLab(page, [bot]);
  await installGoals(page, bot.id, board);
  await page.route(
    (url) => url.pathname === '/api/goals' && url.searchParams.get('sessionId') === bot.sessionId,
    (route) => route.fulfill({ json: { goals: board.goals } }),
  );
  let status = 'completed';
  await page.route(
    (url) => url.pathname === `/api/sessions/${bot.sessionId}/goal`,
    (route) =>
      route.fulfill({
        json: {
          goal: {
            goalId: 'done',
            status,
            condition: 'Shipped artifact',
            turnsUsed: 1,
            maxTurns: 8,
            source: 'bot',
          },
        },
      }),
  );

  await page.goto('/#/bot');
  const initialGoalCard = page.waitForResponse(
    (res) => res.request().method() === 'GET' && pathname(res.url()) === `/api/sessions/${bot.sessionId}/goal`,
    { timeout: 15_000 },
  );
  await openBot(page, bot);
  await initialGoalCard;
  await expect(page.locator('.goal-status-card')).toHaveCount(0);
  await expect(page.locator('.chat-composer-outer')).not.toContainText('Shipped artifact');

  const history = page.getByTestId('goal-history');
  await expect(history.locator('article')).toHaveCount(0);
  await history.locator('summary').click();
  await expect(history).toContainText('Shipped artifact');
  await expect(history).toContainText('artifact checks passed');
  await expect(history).toContainText('Rejected upload');
  await history.locator('summary').click();

  status = 'running';
  await advanceSessionGoalPoll(page, bot.sessionId);
  await expect(page.locator('.goal-status-card')).toContainText(statusLabel.running);

  status = 'blocked';
  await advanceSessionGoalPoll(page, bot.sessionId);
  await expect(page.locator('.goal-status-card')).toContainText(statusLabel.blocked);

  status = 'failed';
  await advanceSessionGoalPoll(page, bot.sessionId);
  await expect(page.locator('.goal-status-card')).toHaveCount(0);
});

test('single unverified result stays in history while a blocked goal can be funded and resumed [AC:bot-goal-lifecycle-boundaries#AC-3] [AC:bot-goal-lifecycle-boundaries#AC-7]', async ({ page }) => {
  await page.clock.install();
  const bot = fixture('single-review', 'Single review');
  await installLab(page, [bot]);
  const board: GoalBoard = {
    goals: [goal('review', '检查交付', 'pending_review', '', { evidence: ['交付回执'] })],
    fail: false,
  };
  await installGoals(page, bot.id, board);
  await page.route(
    (url) => url.pathname === '/api/goals' && url.searchParams.get('sessionId') === bot.sessionId,
    (route) => route.fulfill({ json: { goals: board.goals } }),
  );
  const actions: Record<string, unknown>[] = [];
  await page.route(
    (url) => url.pathname === `/api/bots/${bot.id}/goals/review/actions`,
    async (route) => {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      actions.push(body);
      const current = board.goals[0];
      if (body.action === 'extend') current.budgetUsd += Number(body.additionalBudgetUsd ?? 0);
      if (body.action === 'resume') current.status = 'running';
      await route.fulfill({ json: { goal: current } });
    },
  );

  await page.goto('/#/bot');
  await openBot(page, bot);
  const card = page.getByTestId('bot-goal-attention');
  await expect(card).toHaveCount(0);
  await expect(page.getByTestId('bot-goals')).toHaveCount(0);

  const history = page.getByTestId('goal-history');
  await history.locator('summary').click();
  await expect(history).toContainText('检查交付');
  await expect(history).toContainText(statusLabel.pending_review);
  await expect(history).toContainText('交付回执');
  await history.locator('summary').click();

  board.goals[0] = goal('review', '检查交付', 'blocked', '', {
    blockedReason: '预算不足',
    evidence: ['交付回执'],
  });
  await advanceGoalsPoll(page, bot.id);
  await expect(card).toBeVisible();
  await expect(page.getByTestId('bot-goals')).toHaveCount(0);
  await expect(card).toContainText(statusLabel.blocked);
  await expect(card).toContainText('预算不足');

  const funding = page.getByTestId('bot-goal-extend-review');
  await funding.locator('[name=budget]').fill('3');
  await funding.locator('[name=attempts]').fill('1');
  await funding.getByRole('button', { name: '增加此目标额度' }).click();
  await expect(card).toContainText('13');

  await card.getByRole('button', { name: '恢复', exact: true }).click();
  await expect(card).toHaveCount(0);
  await expect(page.getByTestId('bot-goals')).toHaveCount(0);
  expect(actions).toEqual([
    { sessionId: bot.sessionId, action: 'extend', additionalBudgetUsd: 3, additionalAttempts: 1 },
    { sessionId: bot.sessionId, action: 'resume' },
  ]);
});

test('goal settings save without restart and goal controls preserve other work [AC:bot-multi-goal-coordination#AC-14]', async ({ page }) => {
  const bot = fixture('multi-goal', 'Goals multi');
  let settings: GoalSettings = { ...defaultSettings };
  const goals: Goal[] = [
    goal('g-login', 'Fix login', 'running', 'Verify login', {
      progress: 'Found invalid cookie',
      strategy: 'subagent',
      strategyReason: 'Independent investigation',
      evidence: ['Reproduced failure'],
      costUsd: 1,
    }),
    goal('g-deploy', 'Watch deployment', 'waiting', 'Wait for deployment event', {
      progress: 'Build running',
    }),
  ];

  await installLab(page, [bot], { defaultBot: bot });
  await page.route(
    (url) => url.pathname === `/api/bots/${bot.id}/goals`,
    (route) => route.fulfill({ json: { goals, settings } }),
  );
  await page.route(
    (url) => url.pathname === `/api/bots/${bot.id}/goals/settings`,
    async (route) => {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      expect(body.sessionId).toBe(bot.sessionId);
      const { sessionId: _ignored, ...patch } = body;
      settings = { ...settings, ...(patch as Partial<GoalSettings>) };
      await route.fulfill({ json: { settings } });
    },
  );
  await page.route(
    (url) => url.pathname === `/api/bots/${bot.id}/goals/g-login/actions`,
    async (route) => {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      expect(body.sessionId).toBe(bot.sessionId);
      goals[0].status = body.action === 'pause' ? 'paused' : 'running';
      await route.fulfill({ json: { goal: goals[0] } });
    },
  );

  await page.goto('/#/agents/bots');
  await page.getByRole('listitem').filter({ hasText: bot.name }).click();
  const detailPanel = page.getByTestId('bot-detail').getByTestId('bot-goals');
  await expect(detailPanel).toBeVisible();
  await detailPanel.locator(':scope > summary').click();
  await expect(detailPanel).toContainText('Found invalid cookie');
  await expect(detailPanel).toContainText('Verify login');
  await expect(detailPanel).toContainText('Independent investigation');
  await expect(detailPanel).toContainText('Reproduced failure');

  await detailPanel.getByText('目标设置', { exact: true }).click();
  await detailPanel.getByLabel('同时执行的目标上限').fill('3');
  await detailPanel.getByLabel('每个目标默认预算（美元）').fill('12');
  await detailPanel.getByLabel('执行偏好').selectOption('subagent');
  await detailPanel.getByRole('button', { name: '保存目标设置' }).click();
  await expect(detailPanel.getByRole('status')).toContainText('已保存');
  await expect(detailPanel.getByLabel('同时执行的目标上限')).toHaveValue('3');
  await expect(detailPanel.getByLabel('每个目标默认预算（美元）')).toHaveValue('12');
  await expect(detailPanel.getByLabel('执行偏好')).toHaveValue('subagent');
  expect(settings.maxConcurrent).toBe(3);
  expect(settings.defaultBudgetUsd).toBe(12);
  expect(settings.preferredStrategy).toBe('subagent');

  const login = detailPanel.getByTestId('bot-goal-g-login');
  await login.getByRole('button', { name: '暂停', exact: true }).click();
  await expect(login).toContainText(statusLabel.paused);
  await expect(detailPanel.getByTestId('bot-goal-g-deploy')).toContainText(statusLabel.waiting);

  await page.getByTestId('bot-detail').getByRole('button', { name: '打开对话' }).click();
  await expect(page).toHaveURL(/#\/bot/);
  const chatPanel = page.locator('#panel-play').getByTestId('bot-goals');
  await expect(chatPanel.getByLabel('下一条消息关联的目标')).toBeAttached();
  await chatPanel.locator(':scope > summary').click();
  await chatPanel.getByLabel('下一条消息关联的目标').selectOption('g-login');
  await expect(chatPanel.locator(':scope > summary')).toContainText('Fix login');
});
