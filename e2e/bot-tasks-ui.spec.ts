import { test, expect, type Page, type Route } from '@playwright/test';

interface MockBotRecord {
  id: string;
  name: string;
  title?: string;
  description?: string;
  agentId: string;
  canonicalSessionId?: string;
  hidden?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

interface MockSessionRecord {
  id: string;
  title: string;
  agentId: string;
  status: string;
  metadata?: Record<string, unknown>;
  createdAt?: string;
  updatedAt?: string;
}

interface BaseApiMockOptions {
  consoleMode?: 'standard' | 'lab';
  bots?: MockBotRecord[];
  sessions?: MockSessionRecord[];
  tasks?: unknown[];
  approvals?: unknown[];
  backgroundJobs?: unknown[];
  orchestrationRuns?: unknown[];
  botWorkStatus?: unknown[];
  cronJobs?: unknown[];
  botContextSettings?: { fallbackContextTokens: number };
  botWorkSettings?: { perBot: number; perPrincipal: number };
}

const jsonResponse = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
});

function makeBot(id: string, name: string, extra: Partial<MockBotRecord> = {}): MockBotRecord {
  const now = new Date().toISOString();
  return {
    id,
    name,
    title: extra.title ?? name,
    description: extra.description ?? '',
    agentId: extra.agentId ?? 'general',
    canonicalSessionId: extra.canonicalSessionId ?? `sess-${id}`,
    hidden: false,
    createdAt: now,
    updatedAt: now,
    ...extra,
  };
}

function makeBotSession(bot: MockBotRecord): MockSessionRecord {
  const now = bot.updatedAt ?? new Date().toISOString();
  return {
    id: bot.canonicalSessionId ?? `sess-${bot.id}`,
    title: `Bot Chat · ${bot.name}`,
    agentId: bot.agentId,
    status: 'idle',
    metadata: {
      botId: bot.id,
      botName: bot.name,
      canonicalBotChat: true,
    },
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Installs a 100% isolated `/api/**` base mock registered BEFORE any test-specific
 * `page.route` overrides (Playwright evaluates routes LIFO, so test-specific routes
 * always win and `route.fallback()` falls back here instead of hitting the daemon DB).
 */
async function installBaseApiMocks(page: Page, options: BaseApiMockOptions = {}): Promise<void> {
  const consoleMode = options.consoleMode ?? 'standard';
  const bots = options.bots ?? [];
  const sessions = options.sessions ?? bots.map(makeBotSession);
  const now = new Date().toISOString();
  const defaultBot = bots[0] ?? makeBot('default-bot', '默认助手');

  await page.addInitScript(
    ({ mode }) => {
      window.localStorage.setItem('lab.locale', 'zh');
      if (mode === 'lab') {
        window.localStorage.setItem('lab.consoleMode', 'lab');
      } else {
        window.localStorage.removeItem('lab.consoleMode');
      }
    },
    { mode: consoleMode },
  );

  const prefValues: Record<string, string | null> = {
    'lab.locale': 'zh',
    ...(consoleMode === 'lab' ? { 'lab.consoleMode': 'lab' } : {}),
  };

  const voiceSettings = {
    enabled: false,
    endpointUrl: '',
    instructions: '',
    audioFormat: 'pcm_24khz',
    enableTools: false,
    persistTranscript: false,
    voiceLabel: '',
  };

  const exactResponses: Record<string, unknown> = {
    '/api/auth/me': { loginRequired: false, providers: [], user: null },
    '/api/version': { name: 'raw-agent-daemon', version: '0.1.0' },
    '/api/health': { ok: true, adapter: 'mock' },
    '/api/edition/profile': { profile: consoleMode, effective: { profile: consoleMode } },
    '/api/user/preferences': { scope: 'local', values: prefValues },
    '/api/agents': { agents: [{ id: 'general', name: '通用助手', description: '' }] },
    '/api/bot-work/default': { bot: defaultBot },
    '/api/bot-work/metrics': {
      metrics: {
        from: now,
        to: now,
        tasks: 0,
        reviewed: 0,
        accepted: 0,
        acceptanceRate: null,
        firstAcceptedDeliveryMs: null,
        recordedHumanInterventions: 0,
        recoveryCandidates: 0,
        recovered: 0,
        recoveryRate: null,
        knownCostDeliveries: 0,
        costPerAcceptedDeliveryUsd: null,
      },
    },
    '/api/outbound-drafts': { drafts: [] },
    '/api/workspaces': { workspaces: [] },
    '/api/background-jobs': { jobs: options.backgroundJobs ?? [] },
    '/api/swarm/runs': { runs: [] },
    '/api/orchestration/runs': { runs: options.orchestrationRuns ?? [] },
    '/api/mailbox/all': { mail: [] },
    '/api/model-providers': {
      catalog: { providers: [], defaultRef: null, updatedAt: now },
      options: [],
      persisted: false,
      effective: { source: 'heuristic', defaultRef: { providerId: 'builtin', modelId: 'heuristic' } },
    },
    '/api/bot-functional-groups': { groups: [] },
    '/api/bot-rooms': { rooms: [] },
    '/api/cron/settings': { settings: { dialogToolsEnabled: true } },
    '/api/memory': { entries: [] },
    '/api/memory/suppressions': { suppressions: [] },
    '/api/sidechats': { sidechats: [] },
    '/api/bot-pin-settings': { state: null },
    '/api/projects': { projects: [] },
    '/api/cloud-folders': { folders: [], cloudFolders: [] },
    '/api/realtime-voice/settings': { settings: voiceSettings, effective: voiceSettings },
    '/api/session-recap/settings': { settings: { enabled: false }, effective: { enabled: false, active: false } },
    '/api/loop/settings': { settings: {}, effective: {} },
    '/api/optional-tool-groups': { enabled: false, catalog: { groups: [] } },
    '/api/input-suggestion/settings': { settings: { enabled: false }, effective: { enabled: false } },
    '/api/readiness': { ok: true, ready: true, checks: [] },
    '/api/self-heal/status': { running: false, enabled: false },
    '/api/self-heal/runs': { runs: [] },
    '/api/traces': { events: [], traces: [] },
    '/api/delivery/quiet-hours': { settings: {}, effective: {} },
    '/api/client-errors': { ok: true },
  };

  const getOnlyResponses: Record<string, unknown> = {
    '/api/bots': { bots },
    '/api/bot-work/status': { bots: options.botWorkStatus ?? [] },
    '/api/bot-work/tasks': { tasks: [], activeTasks: [], historyTasks: [], collaborations: [] },
    '/api/tasks': { tasks: options.tasks ?? [] },
    '/api/approvals': { approvals: options.approvals ?? [] },
    '/api/cron/jobs': { jobs: options.cronJobs ?? [] },
    '/api/bot-context-settings': { settings: options.botContextSettings ?? { fallbackContextTokens: 65536 } },
    '/api/bot-work/settings': { settings: options.botWorkSettings ?? { perBot: 20, perPrincipal: 200 } },
    '/api/sessions': { sessions },
  };

  const patternResponses: ReadonlyArray<readonly [RegExp, unknown]> = [
    [/^\/api\/bots\/[^/]+\/goals$/, { goals: [] }],
    [/^\/api\/bots\/[^/]+\/coaching$/, { coaching: { revision: 0, profile: {}, lessons: [] } }],
    [/^\/api\/bots\/[^/]+\/connections$/, { connections: [] }],
    [/^\/api\/bots\/[^/]+\/daydream$/, { enabled: false, entries: [] }],
    [/^\/api\/bot-work\/bots\/[^/]+\/control$/, { control: { paused: false, disabled: false } }],
    [/^\/api\/sessions\/[^/]+\/history$/, { messages: [], hasMore: false, nextBeforeSeq: null }],
    [/^\/api\/sessions\/[^/]+\/input-suggestion$/, { suggestions: [] }],
    [/^\/api\/sessions\/[^/]+\/skill-captures$/, { captures: [] }],
    [/^\/api\/sessions\/[^/]+\/skill-operations$/, { operations: [] }],
    [/^\/api\/sessions\/[^/]+\/activity$/, { items: [] }],
    [/^\/api\/sessions\/[^/]+\/artifacts$/, { artifacts: [] }],
    [
      /^\/api\/(skills|compact|prompt-variant|thinking-effort|goals|bot-finish|durable|git-checkpoints|context-graph)\/settings$/,
      { settings: {}, effective: {} },
    ],
  ];

  const resolveDynamicJson = (pathname: string, method: string): unknown | undefined => {
    const openMatch = method === 'POST' ? pathname.match(/^\/api\/bots\/([^/]+)\/open$/) : null;
    if (openMatch) {
      const botId = decodeURIComponent(openMatch[1]);
      const bot = bots.find((entry) => entry.id === botId) ?? makeBot(botId, botId);
      const session = sessions.find((entry) => entry.id === bot.canonicalSessionId) ?? makeBotSession(bot);
      return { bot, session };
    }
    const sessionMatch = method === 'GET' ? pathname.match(/^\/api\/sessions\/([^/]+)$/) : null;
    if (sessionMatch) {
      const sessionId = decodeURIComponent(sessionMatch[1]);
      const found = sessions.find((entry) => entry.id === sessionId) ?? {
        id: sessionId,
        title: sessionId,
        agentId: 'general',
        status: 'idle',
        metadata: {},
        createdAt: now,
        updatedAt: now,
      };
      return { session: found, messages: [] };
    }
    return patternResponses.find(([pattern]) => pattern.test(pathname))?.[1];
  };

  await page.route('**/api/**', async (route: Route) => {
    const req = route.request();
    const pathname = new URL(req.url()).pathname;
    const method = req.method();

    if (/^\/api\/bots\/[^/]+\/goals\/events$/.test(pathname)) {
      return route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': ok\n\n' });
    }
    if (pathname in exactResponses) {
      return route.fulfill(jsonResponse(exactResponses[pathname]));
    }
    if (method === 'GET' && pathname in getOnlyResponses) {
      return route.fulfill(jsonResponse(getOnlyResponses[pathname]));
    }
    const dynamicPayload = resolveDynamicJson(pathname, method);
    return route.fulfill(jsonResponse(dynamicPayload ?? {}));
  });
}

/**
 * Advances Playwright's installed virtual clock in bounded steps (< 5000ms abort timeout)
 * until a route-observed polling state flips, yielding one browser frame between steps
 * so async fetch/finally callbacks register their next poll timer cleanly.
 */
async function fastForwardUntil(
  page: Page,
  condition: () => boolean,
  stepMs = 1100,
  maxSteps = 8,
): Promise<void> {
  for (let step = 0; step < maxSteps && !condition(); step += 1) {
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    if (condition()) break;
    await page.clock.fastForward(stepMs);
  }
}

test.describe('Task Queue master-detail redesign (#/tasks/queue)', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  test('renders side-by-side master-detail split, priority bands, folded timeline events, filters, stepping, and empty states [AC:bot-tasks-queue-redesign#AC-5] [AC:bot-tasks-queue-redesign#AC-7]', async ({
    page,
  }) => {
    const now = Date.now();
    const iso = (minsAgo: number) => new Date(now - minsAgo * 60_000).toISOString();

    const failedTask = {
      id: 'task-failed',
      title: 'Deploy production',
      description: '定位单测回归并补齐验证。',
      status: 'failed',
      ownerAgentId: 'coder',
      sessionId: 'sess-task-1',
      blockedBy: ['task-dep-a', 'task-dep-b'],
      createdAt: iso(40),
      updatedAt: iso(2),
    };
    const activeTask = {
      id: 'task-active',
      title: 'Run release checks',
      description: '同步更新 CHANGELOG。',
      status: 'in_progress',
      ownerAgentId: 'coder',
      sessionId: 'sess-task-2',
      createdAt: iso(20),
      updatedAt: iso(5),
    };
    const pendingTask = {
      id: 'task-pending',
      title: 'Draft changelog',
      status: 'pending',
      ownerAgentId: 'writer',
      updatedAt: iso(10),
    };
    const doneTask = {
      id: 'task-done',
      title: 'Archived report',
      status: 'completed',
      ownerAgentId: 'ops',
      updatedAt: iso(30),
    };

    await installBaseApiMocks(page, {
      tasks: [doneTask, pendingTask, activeTask, failedTask],
      backgroundJobs: [],
    });
    await page.route('**/api/tasks/task-failed', (route) =>
      route.fulfill(
        jsonResponse({
          task: failedTask,
          events: [
            { id: 'ev-1', taskId: 'task-failed', kind: 'task.created', actor: 'system', payload: {}, createdAt: iso(40) },
            { id: 'ev-2', taskId: 'task-failed', kind: 'task.started', actor: 'coder', payload: {}, createdAt: iso(35) },
            { id: 'ev-3', taskId: 'task-failed', kind: 'task.updated', actor: 'coder', payload: { reason: 'Retry 1' }, createdAt: iso(25) },
            { id: 'ev-4', taskId: 'task-failed', kind: 'task.updated', actor: 'coder', payload: { reason: 'Retry 2' }, createdAt: iso(15) },
            { id: 'ev-5', taskId: 'task-failed', kind: 'task.updated', actor: 'coder', payload: { reason: 'Retry 3' }, createdAt: iso(8) },
            { id: 'ev-6', taskId: 'task-failed', kind: 'task.failed', actor: 'coder', payload: { reason: 'Exit code 1' }, createdAt: iso(2) },
          ],
        }),
      ),
    );
    await page.route('**/api/tasks/task-active', (route) =>
      route.fulfill(jsonResponse({ task: activeTask, events: [] })),
    );

    await page.goto('/#/tasks/queue');

    const listPane = page.getByTestId('task-queue-list-pane');
    const detailPane = page.getByTestId('task-queue-detail-pane');
    await expect(listPane).toBeVisible();
    await expect(detailPane).toBeVisible();

    const listBox = await listPane.boundingBox();
    const detailBox = await detailPane.boundingBox();
    expect(listBox).not.toBeNull();
    expect(detailBox).not.toBeNull();
    expect(listBox!.x).toBeLessThan(detailBox!.x);
    expect(listBox!.y).toBeLessThan(260);
    expect(detailBox!.y).toBeLessThan(260);

    // Priority bands render in order: attention (failed) -> active (in_progress) -> pending -> done (completed)
    const attentionBox = await page.getByTestId('queue-band-attention').boundingBox();
    const activeBox = await page.getByTestId('queue-band-active').boundingBox();
    const pendingBox = await page.getByTestId('queue-band-pending').boundingBox();
    const doneBox = await page.getByTestId('queue-band-done').boundingBox();
    expect(attentionBox!.y).toBeLessThan(activeBox!.y);
    expect(activeBox!.y).toBeLessThan(pendingBox!.y);
    expect(pendingBox!.y).toBeLessThan(doneBox!.y);

    // Auto-selected top-priority failed task loads dependencies, folded timeline, expand toggle, and stepping
    await expect(detailPane).toContainText('Deploy production');
    await expect(detailPane).toContainText('定位单测回归并补齐验证。');
    await expect(detailPane).toContainText('task-dep-a');
    await expect(detailPane).toContainText('task-dep-b');
    await expect(detailPane.getByTestId('queue-event-latest')).toContainText('Exit code 1');
    await expect(detailPane.getByTestId('queue-event-folded')).toHaveCount(3);
    await detailPane.getByRole('button', { name: /展开其余 2 条记录/ }).click();
    await expect(detailPane.getByTestId('queue-event-folded')).toHaveCount(5);
    await expect(detailPane.getByRole('button', { name: '查看会话', exact: true })).toBeVisible();

    await detailPane.getByRole('button', { name: '下一项', exact: true }).click();
    await expect(detailPane).toContainText('Run release checks');
    await expect(detailPane).toContainText('同步更新 CHANGELOG。');

    // Status filter bar & search + no-match reset remain intact
    const filters = page.locator('#taskStatusFilter');
    await expect(filters.getByTestId('status-filter-all')).toContainText('4');
    await expect(filters.getByTestId('status-filter-failed')).toContainText('1');
    await filters.getByTestId('status-filter-failed').click();
    await expect(page.locator('#listTasks .list-item')).toHaveCount(1);
    await expect(page.locator('#listTasks')).toContainText('Deploy production');

    await page.locator('#taskSearch').fill('no-such-task');
    await expect(listPane.getByText('没有匹配的任务')).toBeVisible();
    await listPane.getByRole('button', { name: '清除筛选', exact: true }).click();
    await expect(page.locator('#listTasks .list-item')).toHaveCount(4);

    // Scope switching surfaces jobs empty state cleanly; retired schedules tab is gone
    await expect(page.getByTestId('queue-scope-schedules')).toHaveCount(0);
    await page.getByTestId('queue-scope-jobs').click();
    await expect(listPane.getByText('没有后台任务')).toBeVisible();
  });

  test('resolves opaque Bot IDs to display names and distills verbose shell job commands [AC:bot-tasks-queue-redesign#AC-6]', async ({
    page,
  }) => {
    const botId = 'bot_78bcb2c239c14f50a31f959e6eea8cff';
    const rawCommand =
      'cd /Users/penglei/developer/self-test-grounding/ppeng-agent-core && grok --prompt-file /tmp/prompts/release-check.md --model fast > /tmp/grok.log 2>&1';
    const now = new Date().toISOString();
    const botOwnedTask = {
      id: 'task-bot-owned',
      title: '检查版本发布状态',
      description: '汇总 CI 结果与风险',
      status: 'in_progress',
      ownerAgentId: botId,
      sessionId: 'sess-release-bot',
      updatedAt: now,
    };

    await installBaseApiMocks(page, {
      bots: [makeBot(botId, '发布管家', { title: 'Release Bot', canonicalSessionId: 'sess-release-bot' })],
      tasks: [botOwnedTask],
      backgroundJobs: [
        {
          id: 'job-grok-1',
          sessionId: 'sess-release-bot',
          command: rawCommand,
          status: 'completed',
          result: 'All 42 checks passed without warnings.',
          createdAt: now,
          updatedAt: now,
        },
      ],
    });
    await page.route('**/api/tasks/task-bot-owned', (route) =>
      route.fulfill(jsonResponse({ task: botOwnedTask, events: [] })),
    );

    await page.goto('/#/tasks/queue');

    const taskRow = page.locator('#listTasks .list-item').first();
    await expect(taskRow).toContainText('发布管家');
    await expect(taskRow).not.toContainText(botId);

    await page.locator('#taskSearch').fill('发布管家');
    await expect(page.locator('#listTasks .list-item')).toHaveCount(1);
    await page.locator('#taskSearch').fill('');

    await page.getByTestId('queue-scope-jobs').click();
    const jobRow = page.locator('#listJobs .list-item').first();
    await expect(jobRow).toContainText('grok --prompt-file …/release-check.md --model fast');
    await expect(jobRow).not.toContainText('2>&1');

    await jobRow.click();
    const detailPane = page.getByTestId('task-queue-detail-pane');
    await expect(detailPane).toContainText(rawCommand);
    await expect(detailPane).toContainText('All 42 checks passed without warnings.');
  });
});

test.describe('Bot Tasks master-detail redesign & dispatch (#/tasks/bots)', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  test('renders viewport-locked master-detail split, sanitizes prompts, folds raw instructions, and steps tasks with sticky footer actions [AC:bot-tasks-queue-redesign#AC-1] [AC:bot-tasks-queue-redesign#AC-2] [AC:bot-tasks-queue-redesign#AC-4]', async ({
    page,
  }) => {
    const now = new Date().toISOString();
    const rawGoalPrompt =
      'Continue goal goal_827c0bc9 under revision 1. Objective: 核对本周发布清单并输出摘要 Constraints: [] Previous progress: done Evidence: ["session_6dbf bash ok=true"]';
    const rawSchemaPrompt =
      'Message from Super Bot / bot_1: [OPC OS] OPC OS阶段工单：你是 OPC OS 代理拍板审查 Bot，负责审核阶段产出。严格只返回单个 JSON 对象：{"decision": "approve"}';
    const taskFailed = {
      id: 'bt-clean-1',
      targetBotId: 'bot-alpha',
      input: rawGoalPrompt,
      status: 'failed',
      failureReason: '缺少灰度确认记录',
      updatedAt: now,
    };
    const taskCompleted = {
      id: 'bt-clean-2',
      targetBotId: 'bot-alpha',
      input: rawSchemaPrompt,
      status: 'completed',
      updatedAt: now,
      delivery: {
        taskId: 'bt-clean-2',
        sessionId: 'sess-bot-alpha',
        attempt: 1,
        createdAt: now,
        executionStatus: 'completed',
        report: '# 检查完成\n所有项目就绪。',
        failureReason: null,
        verification: 'unverified',
        artifacts: [],
        receipts: [],
      },
    };
    const tasks = [taskFailed, taskCompleted];

    await installBaseApiMocks(page, {
      bots: [makeBot('bot-alpha', '研发助手')],
    });
    await page.route('**/api/bot-work/tasks?*', (route) =>
      route.fulfill(jsonResponse({ tasks, activeTasks: [], historyTasks: tasks, collaborations: [] })),
    );
    await page.route('**/api/bot-work/tasks/bt-clean-1', (route) =>
      route.fulfill(jsonResponse({ task: taskFailed })),
    );
    await page.route('**/api/bot-work/tasks/bt-clean-2', (route) =>
      route.fulfill(jsonResponse({ task: taskCompleted })),
    );

    await page.goto('/#/tasks/bots');
    const panel = page.getByTestId('bot-team-work');
    await expect(panel).toBeVisible();

    const composer = panel.locator('form').first();
    const firstRow = panel.locator('article').first();
    const detailAside = panel.locator('aside');

    await expect(composer).toBeVisible();
    await expect(firstRow).toBeVisible();
    await expect(detailAside).toBeVisible();

    // Compact quick-dispatch bar + side-by-side master-detail panes above the fold
    const composerBox = await composer.boundingBox();
    const rowBox = await firstRow.boundingBox();
    const asideBox = await detailAside.boundingBox();
    expect(composerBox).not.toBeNull();
    expect(rowBox).not.toBeNull();
    expect(asideBox).not.toBeNull();
    expect(composerBox!.height).toBeLessThan(120);
    expect(composerBox!.y).toBeLessThan(260);
    expect(rowBox!.x).toBeLessThan(asideBox!.x);
    expect(rowBox!.y).toBeLessThan(460);
    expect(asideBox!.y).toBeLessThan(360);

    // Prompt sanitization into clean row titles
    const titles = panel.locator('article > p');
    await expect(titles.nth(0)).toHaveText('核对本周发布清单并输出摘要');
    await expect(titles.nth(1)).toHaveText('你是 OPC OS 代理拍板审查 Bot，负责审核阶段产出');

    // Auto-selected failed task has sticky footer actions and folded raw prompt
    await expect(detailAside.locator(':scope > p')).toContainText('失败');
    await expect(detailAside).toContainText('缺少灰度确认记录');
    await expect(detailAside.locator('footer').getByRole('button', { name: '重试', exact: true })).toBeVisible();
    await expect(detailAside.locator('footer').getByRole('button', { name: '回到对话处理或补充要求', exact: true })).toBeVisible();

    const rawPromptDetails = detailAside.locator('details').filter({ hasText: '原始任务指令' });
    await expect(rawPromptDetails).toBeVisible();
    const promptBox = await rawPromptDetails.boundingBox();
    expect(promptBox).not.toBeNull();
    expect(promptBox!.height).toBeGreaterThanOrEqual(40);
    await expect(rawPromptDetails).not.toHaveAttribute('open', '');
    await expect(rawPromptDetails).toContainText('展开完整指令');
    await rawPromptDetails.locator('summary').click();
    await expect(rawPromptDetails).toHaveAttribute('open', '');
    await expect(rawPromptDetails).toContainText('收起指令');
    await expect(rawPromptDetails.locator('pre')).toContainText('Continue goal goal_827c0bc9');

    // Step to next task (completed with delivery) via ↓ stepper and back via ↑ stepper
    await detailAside.getByRole('button', { name: '下一项', exact: true }).click();
    await expect(detailAside.locator(':scope > p')).toContainText('已完成');
    await expect(detailAside.getByTestId('bot-task-delivery')).toContainText('所有项目就绪。');
    await expect(detailAside.getByRole('button', { name: '验收通过', exact: true })).toBeVisible();
    await expect(detailAside.getByRole('button', { name: '验收未通过', exact: true })).toBeVisible();
    await expect(detailAside.getByRole('button', { name: '基于此版本继续修改', exact: true })).toBeVisible();
    await expect(detailAside.getByRole('button', { name: '保存为例行任务', exact: true })).toBeVisible();

    await detailAside.getByRole('button', { name: '上一项', exact: true }).click();
    await expect(detailAside.locator(':scope > p')).toContainText('失败');
  });

  test('groups by priority band, retains readable history, supports search/faceted filtering, and dispatches work [AC:bot-tasks-queue-redesign#AC-3] [AC:bot-entry-simplification#AC-5]', async ({
    page,
  }) => {
    const now = Date.now();
    const iso = (hoursAgo: number) => new Date(now - hoursAgo * 3_600_000).toISOString();
    let dispatched = false;
    const dispatchedBodies: Array<{ targetBotId?: string; input?: string }> = [];

    const histTask = {
      id: 'bt-hist',
      targetBotId: 'bot-beta',
      input: '十天前的历史巡检',
      status: 'completed',
      result: '历史结果仍然可读',
      updatedAt: iso(240),
    };
    const runTask = { id: 'bt-run', targetBotId: 'bot-alpha', input: '执行构建验证', status: 'running', updatedAt: iso(2) };
    const failTask = {
      id: 'bt-fail',
      targetBotId: 'bot-alpha',
      input: '修复告警通道',
      status: 'failed',
      failureReason: 'Webhook 超时',
      updatedAt: iso(1),
    };
    const baseTasks = [histTask, runTask, failTask];
    const extraTask = { id: 'bt-new', targetBotId: 'bot-beta', input: '新的巡检任务', status: 'queued', updatedAt: iso(0) };

    await installBaseApiMocks(page, {
      bots: [makeBot('bot-alpha', '研发助手'), makeBot('bot-beta', '运维专员')],
    });
    await page.route('**/api/bot-work/tasks?*', (route) => {
      const list = dispatched ? [extraTask, ...baseTasks] : baseTasks;
      return route.fulfill(
        jsonResponse({
          tasks: list,
          activeTasks: list.filter((t) => t.status === 'running' || t.status === 'queued'),
          historyTasks: list.filter((t) => t.status === 'completed' || t.status === 'failed'),
          collaborations: [],
        }),
      );
    });
    for (const task of [...baseTasks, extraTask]) {
      await page.route(`**/api/bot-work/tasks/${task.id}`, (route) => route.fulfill(jsonResponse({ task })));
    }
    await page.route('**/api/bot-work/tasks', (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      dispatchedBodies.push(route.request().postDataJSON() as { targetBotId?: string; input?: string });
      dispatched = true;
      return route.fulfill(jsonResponse({ task: extraTask }));
    });

    await page.goto('/#/tasks/bots');
    const panel = page.getByTestId('bot-team-work');

    // Heading & lead copy referencing functional groups and group chats
    await expect(panel.getByRole('heading', { name: 'Bot 任务', exact: true })).toBeVisible();
    await expect(panel.getByTestId('bot-team-work-lead')).toContainText('功能分组');
    await expect(panel.getByTestId('bot-team-work-lead')).toContainText('群聊');

    // Priority bands rendered in order: 需关注 -> 进行中 -> 历史记录
    const attentionBtn = panel.getByRole('button', { name: /需关注/ });
    const activeBtn = panel.getByRole('button', { name: /进行中/ });
    const historyBtn = panel.getByRole('button', { name: /历史记录/ });
    await expect(attentionBtn).toBeVisible();
    await expect(activeBtn).toBeVisible();
    await expect(historyBtn).toBeVisible();
    const attentionBox = await attentionBtn.boundingBox();
    const activeBox = await activeBtn.boundingBox();
    const historyBox = await historyBtn.boundingBox();
    expect(attentionBox!.y).toBeLessThan(activeBox!.y);
    expect(activeBox!.y).toBeLessThan(historyBox!.y);

    // Existing history result remains readable when inspected
    await panel.locator('article').filter({ hasText: '十天前的历史巡检' }).getByRole('button', { name: '详情', exact: true }).click();
    await expect(panel.locator('aside').getByText('历史结果仍然可读')).toBeVisible();

    // Keyword search narrows list
    const searchInput = panel.getByPlaceholder('搜索任务内容、Bot 或编号');
    await searchInput.fill('告警');
    await expect(panel.locator('article')).toHaveCount(1);
    await expect(panel.locator('article').first()).toContainText('修复告警通道');
    await searchInput.fill('');
    await expect(panel.locator('article')).toHaveCount(3);

    // Faceted filter popover: filter by Bot & time range, then clear
    await panel.getByRole('button', { name: /^筛选/ }).click();
    const filterRegion = panel.getByRole('region', { name: '筛选' });
    await expect(filterRegion).toBeVisible();
    await filterRegion.getByRole('button', { name: /运维专员/ }).click();
    await expect(panel.locator('article')).toHaveCount(1);
    await expect(panel.locator('article').first()).toContainText('十天前的历史巡检');

    await filterRegion.getByRole('button', { name: '清除筛选', exact: true }).click();
    await expect(panel.locator('article')).toHaveCount(3);

    await filterRegion.getByRole('button', { name: /今天/ }).click();
    await expect(panel.locator('article')).toHaveCount(2);
    await filterRegion.getByRole('button', { name: '清除筛选', exact: true }).click();
    await filterRegion.getByRole('button', { name: '关闭', exact: true }).click();

    // Quick dispatch creates new task targeting selected Bot
    await panel.getByRole('combobox', { name: '执行 Bot', exact: true }).selectOption('bot-beta');
    await panel.getByLabel('工作内容', { exact: true }).fill('新的巡检任务');
    await panel.getByRole('button', { name: '分派任务', exact: true }).click();
    await expect(panel.locator('article')).toHaveCount(4);
    await expect(panel.getByText('运维专员: 新的巡检任务')).toBeVisible();
    expect(dispatchedBodies[0]?.targetBotId).toBe('bot-beta');
  });

  test('retrying an unconfirmed dispatch reuses its acceptance identity [AC:bot-product-p0#AC-1]', async ({
    page,
  }) => {
    const submissions: Array<{ idempotencyKey: string }> = [];
    const workerBot = makeBot('bot-dispatch-1', '派单助手');

    await installBaseApiMocks(page, { bots: [workerBot] });
    await page.route('**/api/bot-work/tasks', (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      submissions.push(route.request().postDataJSON() as { idempotencyKey: string });
      return route.fulfill(jsonResponse({ error: 'Connection interrupted after acceptance' }, 503));
    });

    await page.goto('/#/tasks/bots');
    const panel = page.getByTestId('bot-team-work');
    await panel.getByRole('combobox', { name: '执行 Bot', exact: true }).selectOption(workerBot.id);
    await panel.getByLabel('工作内容', { exact: true }).fill('Do this work once');
    await panel.getByRole('button', { name: '分派任务', exact: true }).click();
    await expect(panel.getByRole('alert')).toBeVisible();

    await panel.getByRole('button', { name: '分派任务', exact: true }).click();
    await expect.poll(() => submissions.length).toBe(2);
    expect(submissions[0].idempotencyKey).toBeTruthy();
    expect(submissions[1].idempotencyKey).toBe(submissions[0].idempotencyKey);
  });
});

test.describe('Approvals, Delivery, Unknown Retry & Cancellation (#/tasks/inbox & #/tasks/bots)', () => {
  test('inbox shows the full proposed message and target before approval and hides secrets [AC:bot-product-p0#AC-4]', async ({
    page,
  }) => {
    let pending = true;
    const content = `Actual outgoing message ${'detail '.repeat(70)}END-OF-MESSAGE`;

    await installBaseApiMocks(page);
    await page.route('**/api/approvals**', (route) => {
      if (route.request().method() === 'POST') {
        pending = false;
        return route.fulfill(jsonResponse({ ok: true }));
      }
      return route.fulfill(
        jsonResponse({
          approvals: pending
            ? [
                {
                  id: 'p0-approval',
                  sessionId: 'p0-source',
                  toolName: 'send_message',
                  reason: 'Send the reviewed report',
                  status: 'pending',
                  args: { receiveId: 'project-team', text: content, apiKey: 'not-for-display' },
                },
              ]
            : [],
        }),
      );
    });

    await page.goto('/#/tasks/inbox');
    const preview = page.getByTestId('approval-action-preview');
    await expect(preview).toContainText('project-team');
    await expect(preview).toContainText('END-OF-MESSAGE');
    await preview.locator('summary').click();
    await expect(preview).not.toContainText('not-for-display');

    await page.locator('#listApprovals').getByRole('button', { name: /批准/ }).click();
    await expect(preview).toHaveCount(0);
  });

  test('failed task retains readable report and artifact preview without verification claim, and unknown task requires explicit retry confirmation [AC:bot-product-p0#AC-5] [AC:bot-product-p0#AC-6] [AC:bot-product-p0#AC-7]', async ({
    page,
  }) => {
    const now = new Date().toISOString();
    let unknownTask = {
      id: 'p0-unknown',
      targetBotId: 'worker',
      input: 'Reconcile external operation',
      status: 'unknown',
      updatedAt: now,
    };
    const deliveryTask = {
      id: 'delivery-task',
      targetBotId: 'super-bot',
      input: 'Research delivery',
      status: 'failed',
      result: '# Partial report\nA useful finding.',
      failureReason: 'Second source unavailable',
      updatedAt: now,
      delivery: {
        taskId: 'delivery-task',
        sessionId: 'delivery-session',
        attempt: 1,
        executionStatus: 'failed',
        createdAt: now,
        report: '# Partial report\nA useful finding.',
        failureReason: 'Second source unavailable',
        verification: 'unverified',
        artifacts: [{ id: 'delivery-file', fileName: 'report.md', mimeType: 'text/markdown', totalBytes: 16 }],
        receipts: [
          {
            id: 'receipt-1',
            connectorId: 'research',
            toolName: 'fetch_source',
            state: 'completed',
            result: { ok: true, content: 'Source collected' },
          },
        ],
      },
    };
    const attempts: unknown[] = [];

    await installBaseApiMocks(page, {
      bots: [makeBot('worker', '执行专员'), makeBot('super-bot', '超级助手')],
    });
    await page.route('**/api/bot-work/tasks?*', (route) =>
      route.fulfill(
        jsonResponse({
          tasks: [unknownTask, deliveryTask],
          activeTasks: unknownTask.status === 'unknown' || unknownTask.status === 'queued' ? [unknownTask] : [],
          historyTasks: [deliveryTask],
          collaborations: [],
        }),
      ),
    );
    await page.route('**/api/bot-work/tasks/p0-unknown', (route) =>
      route.fulfill(jsonResponse({ task: unknownTask })),
    );
    await page.route('**/api/bot-work/tasks/delivery-task', (route) =>
      route.fulfill(jsonResponse({ task: deliveryTask })),
    );
    await page.route('**/api/bot-work/tasks/p0-unknown/retry', (route) => {
      attempts.push(route.request().postDataJSON());
      unknownTask = { ...unknownTask, status: 'queued' };
      return route.fulfill(jsonResponse({ task: unknownTask }));
    });
    await page.route('**/api/artifact/delivery-file/download', (route) =>
      route.fulfill({ status: 200, contentType: 'text/markdown', body: 'Actual file body' }),
    );

    await page.goto('/#/tasks/bots');
    const panel = page.getByTestId('bot-team-work');

    // Failed task delivery preserves report, failure reason, unverified notice, receipts, download & inline preview
    await panel
      .locator('article')
      .filter({ hasText: 'Research delivery' })
      .getByRole('button', { name: '详情', exact: true })
      .click();
    const delivery = page.getByTestId('bot-task-delivery');
    await expect(delivery.getByRole('heading', { name: 'Partial report' })).toBeVisible();
    await expect(delivery).toContainText('Second source unavailable');
    await expect(delivery).toContainText('尚未验证');
    await expect(delivery).toContainText('fetch_source');
    await expect(delivery.getByRole('link', { name: '下载 report.md' })).toHaveAttribute(
      'href',
      '/api/artifact/delivery-file/download',
    );
    await delivery.getByRole('button', { name: '预览 report.md' }).click();
    await expect(delivery.getByTestId('artifact-preview')).toHaveText('Actual file body');

    // Unknown task requires explicit verification before retry and links to its own Bot connections
    await panel
      .locator('article')
      .filter({ hasText: 'Reconcile external operation' })
      .getByRole('button', { name: '详情', exact: true })
      .click();
    const detail = panel.locator('aside');
    await expect(detail.getByRole('link', { name: '检查连接与核对软件操作' })).toHaveAttribute(
      'href',
      '#/agents/bots?bot=worker&focus=connections',
    );
    await expect(detail.getByRole('button', { name: '重试', exact: true })).toBeDisabled();
    expect(attempts).toEqual([]);
    await detail.getByRole('checkbox').check();
    await detail.getByRole('button', { name: '重试', exact: true }).click();
    await expect(detail).toContainText('排队中');
    expect(attempts).toEqual([{ confirmUnknown: true }]);
  });

  test('cancelled task explains that completed effects are not undone after refresh [AC:bot-product-p0#AC-8]', async ({
    page,
  }) => {
    let task = { id: 'p0-cancel', targetBotId: 'worker', input: 'Work to stop', status: 'running' };

    await installBaseApiMocks(page, {
      bots: [makeBot('worker', '执行专员')],
    });
    await page.route('**/api/bot-work/tasks?*', (route) =>
      route.fulfill(
        jsonResponse({
          tasks: [task],
          activeTasks: task.status === 'running' ? [task] : [],
          historyTasks: task.status === 'cancelled' ? [task] : [],
          collaborations: [],
        }),
      ),
    );
    await page.route('**/api/bot-work/tasks/p0-cancel', (route) => route.fulfill(jsonResponse({ task })));
    await page.route('**/api/bot-work/tasks/p0-cancel/cancel', (route) => {
      task = { ...task, status: 'cancelled' };
      return route.fulfill(jsonResponse({ task }));
    });

    await page.goto('/#/tasks/bots');
    const panel = page.getByTestId('bot-team-work');
    await panel.getByRole('button', { name: '取消', exact: true }).click();
    await expect(panel.locator('aside')).toContainText('此前已生效的外部操作不会因此撤销');

    await page.reload();
    await panel.getByRole('button', { name: '详情', exact: true }).click();
    await expect(panel.locator('aside')).toContainText('此前已生效的外部操作不会因此撤销');
  });
});

test.describe('Bot Work State, Polling Outage Recovery & Pagination (#/bot & #/tasks/bots)', () => {
  test('Bot list and chat header expose queued/blocked work, and connection loss preserves last work and reconnects without reporting idle [AC:bot-product-p0#AC-2] [AC:bot-product-p0#AC-3]', async ({
    page,
  }) => {
    await page.clock.install();

    const bots = [makeBot('bot-state-1', '值守助手甲'), makeBot('bot-state-2', '值守助手乙')];
    let disconnected = false;
    let activeCount = 2;
    let abortedPolls = 0;
    let recoveredPolls = 0;

    await installBaseApiMocks(page, { bots });
    await page.route('**/api/bot-work/status', (route) => {
      if (disconnected) {
        abortedPolls += 1;
        return route.abort();
      }
      if (activeCount === 0) recoveredPolls += 1;
      return route.fulfill(
        jsonResponse({
          bots: bots.map((bot, idx) =>
            idx === 0
              ? {
                  bot,
                  activeWorkCount: activeCount,
                  pending: 3,
                  status: 'waiting_approval',
                  taskCounts: { waiting_approval: 1, unknown: 1 },
                }
              : { bot, activeWorkCount: 0, pending: 0, status: 'idle' },
          ),
        }),
      );
    });

    await page.goto('/#/bot');

    const row = page
      .locator('#sessionListMini .list-item--bot-chat')
      .filter({ has: page.getByTestId(`bot-work-summary-${bots[0].id}`) });
    const summary = row.getByTestId(`bot-work-summary-${bots[0].id}`);
    await expect(summary).toContainText('已接收 · 排队 3');
    await expect(summary).toContainText('等待你处理 1');
    await expect(summary).toContainText('结果待核对 1');
    const expectedSummaryText = await summary.innerText();

    // Open chat and inspect header details menu to verify matching work summary
    await row.click();
    await page.locator('.chat-panel-header .more-menu > button').click();
    await page.locator('.bot-header-secondary summary').click();
    await expect(page.locator('.chat-panel-header').getByTestId(`bot-work-summary-${bots[0].id}`)).toHaveText(
      expectedSummaryText,
    );

    // Working face is active before outage
    await expect(row.locator('[data-face-working]').first()).toHaveAttribute('data-face-working', 'true');

    // Trigger outage: BotWorkState requires failures >= 2 before showing stale notice
    disconnected = true;
    await fastForwardUntil(page, () => abortedPolls >= 2, 1100, 8);
    await expect(page.getByTestId('bot-work-connection')).toContainText('暂不可确认');
    await expect(page.getByTestId('bot-work-connection').locator('time')).toHaveAttribute('datetime', /T/);
    await expect(row.locator('[data-face-working]').first()).toHaveAttribute('data-face-working', 'true');

    // Reconnect with zero active work: stale banner clears and face transitions to idle
    disconnected = false;
    activeCount = 0;
    await fastForwardUntil(page, () => recoveredPolls >= 1, 1100, 8);
    await expect(page.getByTestId('bot-work-connection')).toHaveCount(0);
    await expect(row.locator('[data-face-working]').first()).toHaveAttribute('data-face-working', 'false');
  });

  test('task detail receives refreshed outcome and failed polling is visible [AC:bot-product-p0#AC-3]', async ({
    page,
  }) => {
    await page.clock.install();

    let disconnected = false;
    let abortedPolls = 0;
    let recoveredPolls = 0;
    let task = { id: 'p0-state', targetBotId: 'super-bot', input: 'P0 retained work', status: 'running' };

    await installBaseApiMocks(page, {
      bots: [makeBot('super-bot', '超级助手')],
    });
    await page.route('**/api/bot-work/tasks?*', (route) => {
      if (disconnected) {
        abortedPolls += 1;
        return route.abort();
      }
      if (task.status === 'failed') recoveredPolls += 1;
      return route.fulfill(
        jsonResponse({
          tasks: [task],
          activeTasks: task.status === 'running' ? [task] : [],
          historyTasks: task.status === 'running' ? [] : [task],
          collaborations: [],
        }),
      );
    });
    await page.route('**/api/bot-work/tasks/p0-state', (route) => route.fulfill(jsonResponse({ task })));

    await page.goto('/#/tasks/bots');
    const panel = page.getByTestId('bot-team-work');
    await panel.locator('article').filter({ hasText: task.input }).getByRole('button', { name: '详情', exact: true }).click();
    await expect(panel.locator('aside')).toContainText('执行中');

    // Disconnect and advance past useBotTeamWorkData's 3000ms poll interval
    disconnected = true;
    await fastForwardUntil(page, () => abortedPolls >= 1, 3100, 4);
    await expect(panel.getByTestId('bot-task-connection')).toContainText('暂不可确认');
    await expect(panel.locator('aside')).toContainText('执行中');

    // Reconnect with updated failed outcome and advance past next 3000ms poll
    task = { ...task, status: 'failed' };
    disconnected = false;
    await fastForwardUntil(page, () => recoveredPolls >= 1, 3100, 4);
    await expect(panel.getByTestId('bot-task-connection')).toHaveCount(0);
    await expect(panel.locator('aside')).toContainText('失败');
  });

  test('a known task finishing after loading older history remains visible [AC:default-super-bot#AC-8]', async ({
    page,
  }) => {
    await page.clock.install();

    let paged = false;
    let polledAfterPaging = false;
    const current = {
      id: 'recovery-current',
      targetBotId: 'super-bot',
      input: 'Known task finishes after pagination',
      status: 'running',
    };
    const older = {
      id: 'recovery-older',
      targetBotId: 'super-bot',
      input: 'Older closed task',
      status: 'completed',
    };

    await installBaseApiMocks(page, {
      bots: [makeBot('super-bot', '超级助手')],
    });
    await page.route('**/api/bot-work/tasks?*', (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.has('cursor')) {
        paged = true;
        return route.fulfill(
          jsonResponse({
            tasks: [current, older],
            activeTasks: [current],
            historyTasks: [older],
            collaborations: [],
            nextCursor: null,
            hasMore: false,
          }),
        );
      }
      if (paged) polledAfterPaging = true;
      const task = paged ? { ...current, status: 'completed', result: 'Recovered final result' } : current;
      return route.fulfill(
        jsonResponse({
          tasks: [task],
          activeTasks: paged ? [] : [task],
          historyTasks: paged ? [task] : [],
          collaborations: [],
          nextCursor: paged ? null : 'older',
          hasMore: !paged,
        }),
      );
    });
    await page.route('**/api/bot-work/tasks/recovery-current', (route) =>
      route.fulfill(
        jsonResponse({
          task: paged ? { ...current, status: 'completed', result: 'Recovered final result' } : current,
        }),
      ),
    );
    await page.route('**/api/bot-work/tasks/recovery-older', (route) => route.fulfill(jsonResponse({ task: older })));

    await page.goto('/#/tasks/bots');
    const panel = page.getByTestId('bot-team-work');
    await expect(panel.locator('article').filter({ hasText: current.input })).toContainText('执行中');
    await panel.getByTestId('bot-work-history-toggle').click();
    await panel.getByRole('button', { name: '加载更早记录', exact: true }).click();
    await expect(panel.locator('article').filter({ hasText: older.input })).toBeVisible();

    // Advance past useBotTeamWorkData's 3000ms poll so completion merges cleanly with older history
    await fastForwardUntil(page, () => polledAfterPaging, 3100, 4);
    await expect(panel.locator('article').filter({ hasText: current.input })).toContainText('已完成');
    await expect(panel.locator('article').filter({ hasText: older.input })).toBeVisible();
  });
});

test.describe('Bot Routine Recovery & Global Limits Settings (#/agents/bots & #/settings/behavior)', () => {
  test('a cancelled routine with unconfirmed effects still requires explicit retry verification [AC:bot-routine-lifecycle#AC-3]', async ({
    page,
  }) => {
    const now = new Date().toISOString();
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
    const bot = makeBot('bot-recovery-ui', 'Recovery UI Bot');
    const job = {
      id: 'job-recovery-1',
      sessionId: bot.canonicalSessionId!,
      agentId: bot.agentId,
      name: 'Recovery UI fixture',
      prompt: 'Reply ready.',
      scheduleKind: 'once_at',
      scheduleValue: tomorrow,
      timezone: 'UTC',
      missedPolicy: 'coalesce',
      enabled: true,
      nextRunAt: tomorrow,
      createdAt: now,
      updatedAt: now,
      metadata: {},
    };
    const retryBodies: unknown[] = [];
    let run = {
      id: 'fixture-cancelled-unknown',
      status: 'cancelled',
      requiresEffectVerification: true,
      scheduledAt: now,
      attempt: 1,
    };

    await installBaseApiMocks(page, {
      bots: [bot],
      cronJobs: [job],
    });
    await page.route(`**/api/cron/jobs/${job.id}/runs*`, (route) =>
      route.fulfill(jsonResponse({ runs: [run] })),
    );
    await page.route('**/api/cron/runs/fixture-cancelled-unknown/retry', (route) => {
      const body = route.request().postDataJSON() as { confirmUnknown?: boolean };
      retryBodies.push(body);
      if (body.confirmUnknown !== true) {
        return route.fulfill(jsonResponse({ error: 'Effect verification required' }, 400));
      }
      run = { ...run, status: 'queued', requiresEffectVerification: false, attempt: 2 };
      return route.fulfill(jsonResponse({ run }, 202));
    });

    await page.goto('/#/agents/bots');
    await page.getByTestId(`bot-card-${bot.id}`).click();

    const panel = page.locator('.bot-cron-panel');
    const routineCard = panel.getByTestId('bot-detail-routine').filter({ hasText: job.name });
    await expect(routineCard).toBeVisible();
    await routineCard.locator('summary.routine-row-summary').click();
    await routineCard.locator('details.bot-settings-disclosure > summary').click();
    await routineCard.getByRole('button', { name: '运行记录', exact: true }).click();

    await expect(panel.getByRole('button', { name: '重试', exact: true })).toBeDisabled();
    expect(retryBodies).toEqual([]);
    await panel.getByLabel('已核对外部副作用，允许重新执行', { exact: true }).check();
    await panel.getByRole('button', { name: '重试', exact: true }).click();
    await expect.poll(() => retryBodies).toEqual([{ confirmUnknown: true }]);
    await expect(panel.getByText('排队中', { exact: true })).toBeVisible();
  });

  test('Bot global limits live in Settings with save and failure feedback [AC:bot-entry-simplification#AC-6]', async ({
    page,
  }) => {
    let context = 65536;
    let perBot = 20;
    let fail = false;

    await installBaseApiMocks(page, { consoleMode: 'lab' });
    await page.route('**/api/bot-context-settings', (route) => {
      if (route.request().method() !== 'GET') {
        if (fail) return route.fulfill(jsonResponse({ error: '限制保存失败' }, 500));
        context = (route.request().postDataJSON() as { fallbackContextTokens: number }).fallbackContextTokens;
      }
      return route.fulfill(jsonResponse({ settings: { fallbackContextTokens: context } }));
    });
    await page.route('**/api/bot-work/settings', (route) => {
      if (route.request().method() !== 'GET') {
        perBot = (route.request().postDataJSON() as { perBot: number }).perBot;
      }
      return route.fulfill(jsonResponse({ settings: { perBot, perPrincipal: 200 } }));
    });

    await page.goto('/#/settings/behavior');
    const panel = page.getByTestId('bot-global-limits');
    await expect(panel.getByRole('heading', { name: 'Bot 运行限制', exact: true })).toBeVisible();
    await expect(panel.getByLabel('保守上下文窗口', { exact: true })).toHaveValue('65536');

    await panel.getByLabel('每个 Bot 最大待处理数', { exact: true }).fill('30');
    await panel.getByRole('button', { name: '保存', exact: true }).click();
    await expect(panel.getByRole('status')).toHaveText('已保存，立即生效');

    await page.reload();
    await expect(panel.getByLabel('每个 Bot 最大待处理数', { exact: true })).toHaveValue('30');

    fail = true;
    await panel.getByRole('button', { name: '保存', exact: true }).click();
    await expect(panel.getByRole('alert')).toContainText('限制保存失败');
    await expect(panel.getByText('已保存，立即生效')).toHaveCount(0);
  });
});
