import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { enableLabConsoleMode } from './helpers/console-mode';

/** Reliability and governance controls against the real daemon. One Bot serves the whole file. */

type Bot = { id: string; name: string; canonicalSessionId: string };

let bot: Bot;
const ownedJobs: string[] = [];

test.beforeAll(async ({ request }) => {
  const response = await request.post('/api/bots', { data: { name: `E2E-reliability-${crypto.randomUUID()}` } });
  expect(response.ok(), await response.text()).toBeTruthy();
  bot = (await response.json()).bot;
});

test.afterAll(async ({ request }) => {
  if (bot) expect((await request.patch(`/api/bots/${bot.id}`, { data: { hidden: true } })).ok()).toBeTruthy();
});

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('lab.locale', 'zh'));
});

test.afterEach(async ({ request }) => {
  for (const id of ownedJobs.splice(0)) expect((await request.delete(`/api/cron/jobs/${id}`)).ok()).toBeTruthy();
});

async function openBotTab(page: Page, tab: string) {
  await page.addInitScript(() => localStorage.setItem('lab.playRailOpen', '1'));
  await page.goto('/#/bot');
  await page.locator(`#sessionListMini [data-bot-id="${bot.id}"] .list-item--session`).click();
  await page.getByRole('tab', { name: tab, exact: true }).click();
}

async function createJob(request: APIRequestContext, data: Record<string, unknown>) {
  const response = await request.post('/api/cron/jobs', { data: { botId: bot.id, prompt: 'inspect', intervalMs: 60_000, ...data } });
  expect(response.ok(), await response.text()).toBeTruthy();
  const { job } = await response.json();
  ownedJobs.push(job.id);
  return job as { id: string };
}

test('task contract, unknown cache usage and learning controls persist through Lab [AC:always-on-reliability#AC-4] [AC:always-on-reliability#AC-5] [AC:agent-learning-governance#AC-8]', async ({ page, request }) => {
  const read = async (path: string) => {
    const response = await request.get(`/api/sessions/${bot.canonicalSessionId}/${path}`);
    expect(response.ok(), path).toBeTruthy();
    return response.json();
  };
  const contract = page.getByText('长期任务与缓存诊断', { exact: true });
  const learning = page.getByText('学习与治理', { exact: true });
  const allowedTools = page.getByLabel('接触外部内容后允许的工具（每行一个精确名称）');
  await openBotTab(page, '上下文');

  await test.step('save the task contract', async () => {
    await contract.click();
    await page.getByLabel('目标', { exact: true }).fill('Draft a report');
    await page.getByLabel('约束与授权边界', { exact: true }).fill('Do not send');
    await page.getByLabel('证据引用（消息或文件）', { exact: true }).fill('message:original');
    await page.getByRole('button', { name: '保存任务契约', exact: true }).click();
    await expect(page.getByText('契约版本 1', { exact: false })).toBeVisible();
    expect((await read('reliability')).contract.constraints).toEqual(['Do not send']);
  });

  await test.step('save learning scope and queue limits', async () => {
    await learning.click();
    const panel = page.locator('details').filter({ has: page.locator('summary').filter({ hasText: /^学习与治理$/ }) }).first();
    await allowedTools.fill('write_file');
    await panel.getByRole('button', { name: '保存', exact: true }).first().click();
    await expect.poll(async () => (await read('learning')).scope.allowedEffects).toEqual(['write_file']);
    await panel.getByLabel('每次取出上限').fill('3');
    await panel.getByLabel('等待优先级每增加 10 分的秒数').fill('30');
    await panel.getByRole('button', { name: '保存', exact: true }).last().click();
    await expect.poll(async () => (await read('learning')).queueSettings).toEqual({ batchSize: 3, agingSeconds: 30 });
  });

  await test.step('both survive a reload', async () => {
    await page.reload();
    await page.getByRole('tab', { name: '上下文', exact: true }).click();
    await contract.click();
    await expect(page.getByLabel('约束与授权边界', { exact: true })).toHaveValue('Do not send');
    await expect(page.getByText('未知', { exact: true })).toBeVisible();
    await learning.click();
    await expect(page.getByLabel('每次取出上限')).toHaveValue('3');
    await expect(allowedTools).toHaveValue('write_file');
  });
});

test('routine attention policy persists from Lab [AC:always-on-reliability#AC-2]', async ({ page, request }) => {
  await openBotTab(page, '定时');
  await page.getByTestId('routine-add').click();
  const form = page.locator('form.bot-cron-form');
  await form.getByPlaceholder('例如：晨报').fill('Attention policy test');
  await form.getByLabel('任务内容', { exact: true }).fill('Report structured facts');
  await form.locator('summary').filter({ hasText: '高级选项' }).click();
  await form.getByLabel('仅结果变化时通知', { exact: true }).check();
  await form.getByLabel('按结构化事实比较变化', { exact: true }).check();
  await form.getByLabel('启用安静时段（任务时区；延迟结果合并）', { exact: true }).check();
  await form.getByLabel('每日通知上限（0 为不限）', { exact: true }).fill('3');
  await form.locator('button[type=submit]').click();
  await expect(page.getByTestId('bot-detail-routine').filter({ hasText: 'Attention policy test' })).toBeVisible();
  const { jobs } = await (await request.get(`/api/cron/jobs?botId=${bot.id}`)).json();
  const job = jobs.find((item: { name: string }) => item.name === 'Attention policy test');
  ownedJobs.push(job.id);
  expect(job.metadata.deliveryPolicy).toMatchObject({ changesOnly: true, comparison: 'facts', quietStart: 22, quietEnd: 8, dailyBudget: 3 });
});

test('Lab explicitly upgrades a legacy precheck [AC:routine-strict-precheck#AC-1]', async ({ page, request }) => {
  const job = await createJob(request, {
    name: 'strict-check', precheck: { kind: 'predicate', source: '{"wakeAgent":false}', mode: 'compat' }
  });
  await page.goto('/#/agents/bots');
  await page.getByRole('searchbox', { name: '搜索 Bot' }).fill(bot.name);
  await page.getByTestId(`bot-card-${bot.id}`).click();
  const panel = page.getByTestId('bot-detail').locator('.bot-cron-panel');
  await panel.locator('.routine-row-summary').click();
  await panel.getByRole('button', { name: '修改', exact: true }).click();
  const form = page.locator('form.bot-cron-form');
  await form.locator('summary').filter({ hasText: '高级选项' }).click();
  const mode = form.getByTestId('strict-precheck-mode');
  await expect(mode).toHaveValue('compat');
  await mode.selectOption('strict');
  await form.locator('button[type=submit]').click();
  await expect.poll(async () => {
    const { jobs } = await (await request.get('/api/cron/jobs')).json();
    return jobs.find((item: { id: string }) => item.id === job.id)?.metadata.precheckMode;
  }).toBe('strict');
});

test('private task center saves policy and explicitly resumes [AC:routine-failure-governance#AC-1] [AC:routine-failure-governance#AC-8]', async ({ page, request }) => {
  await enableLabConsoleMode(page);
  const job = await createJob(request, { name: 'health policy' });
  const health = async () => {
    const response = await request.get(`/api/cron/jobs/${job.id}/health`);
    return response.ok() ? (await response.json()).health : null;
  };
  await page.goto('/#/tasks/runs');
  const card = page.getByTestId(`routine-health-${job.id}`);
  await expect(card).toBeVisible();
  await card.getByLabel('连续硬失败暂停阈值').fill('3');
  await card.getByRole('button', { name: '保存策略', exact: true }).click();
  await expect.poll(async () => (await health())?.policy.hardFailureThreshold).toBe(3);
  await page.reload();
  await expect(card.getByLabel('连续硬失败暂停阈值')).toHaveValue('3');
  await card.getByRole('button', { name: '恢复后续执行', exact: true }).click();
  await expect.poll(async () => (await health())?.resumeAfter).toBeTruthy();
});

test('a failed deletion stays visible, a retry suppresses it, and Lab can remember it again [AC:memory-deletion-suppression#AC-1] [AC:memory-deletion-suppression#AC-6] [AC:memory-deletion-suppression#AC-8]', async ({ page, request }) => {
  const key = `suppression-${Date.now()}`;
  const created = await request.post('/api/memory', { data: { scope: 'user.memory', namespace: 'default', key, value: '用户偏好简洁回答' } });
  expect(created.ok()).toBeTruthy();
  await page.goto('/#/knowledge/memory');
  await page.locator('#memorySearch').fill(key);
  const row = page.locator('#listMemory .list-item').filter({ hasText: key });
  const suppressed = page.getByTestId('memory-suppressions').locator('article').filter({ hasText: key });
  const confirm = row.getByRole('button', { name: '确认删除', exact: true });

  await page.route('**/api/memory/*', route => route.request().method() === 'DELETE'
    ? route.fulfill({ status: 500, json: { error: 'suppression write failed' } })
    : route.continue());
  await row.getByRole('button', { name: '删除', exact: true }).click();
  await confirm.click();
  await expect(page.getByText(/suppression write failed/).first()).toBeVisible();
  await expect(row).toBeVisible();
  await expect(suppressed).toHaveCount(0);

  // The confirmation stays open after a failure, so a retry is one click.
  await page.unroute('**/api/memory/*');
  await confirm.click();
  await expect(row).toHaveCount(0);
  await expect(suppressed).toContainText('阻止自动学习');
  await suppressed.getByRole('button', { name: '重新记住', exact: true }).click();
  await expect(row).toHaveCount(1);
  await expect(suppressed).toHaveCount(0);
});
