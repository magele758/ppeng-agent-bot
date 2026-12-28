import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { enableLabConsoleMode } from './helpers/console-mode';

/** Settings → Integrations against the real daemon. Grants and connections are put back after each check. */

const INBOUND = '/api/external-agents/settings';
const REMOTE = '/api/external-agents/connections';

let inboundBefore: Record<string, unknown>;
let remoteBefore: Record<string, unknown>;

async function settingsOf(request: APIRequestContext, path: string) {
  const response = await request.get(path);
  expect(response.ok(), path).toBeTruthy();
  return (await response.json()).settings;
}

async function openIntegrations(page: Page) {
  await enableLabConsoleMode(page);
  await page.addInitScript(() => {
    if (!localStorage.getItem('lab.locale')) localStorage.setItem('lab.locale', 'zh');
  });
  await page.goto('/#/settings/integrations');
}

test.beforeEach(async ({ request }) => {
  inboundBefore = await settingsOf(request, INBOUND);
  remoteBefore = await settingsOf(request, REMOTE);
});

test.afterEach(async ({ request }) => {
  await request.patch('/api/user/preferences', { data: { values: { 'lab.locale': null }, initialize: false } });
  await request.patch(INBOUND, { data: inboundBefore });
  await request.patch(REMOTE, { data: remoteBefore });
});

test('Lab configures inbound Bot grants and scoped remote connections in both languages [AC:external-agent-bots#AC-3]', async ({ page, request }) => {
  const [bot] = (await (await request.get('/api/bots')).json()).bots;
  expect(bot).toBeTruthy();
  const id = `peer-${Date.now()}`;
  const token = `remote-${crypto.randomUUID()}`;
  await openIntegrations(page);

  const inbound = page.locator('#card-externalAgents');
  await inbound.getByRole('button', { name: '添加接入方', exact: true }).click();
  const client = inbound.locator('[data-external-agent-client]').last();
  await client.getByLabel('接入方标识', { exact: true }).fill(id);
  await client.getByLabel('名称', { exact: true }).fill('Test client');
  await client.getByLabel('接入凭证', { exact: true }).fill(token);
  await client.getByLabel('允许的 Bot', { exact: true }).fill(bot.id);
  await inbound.getByRole('button', { name: '保存', exact: true }).click();
  await expect(inbound.getByRole('button', { name: '保存', exact: true })).toBeDisabled();

  const card = page.locator('#card-externalAgentConnections');
  await card.getByRole('button', { name: '添加远端连接', exact: true }).click();
  const row = card.locator('[data-external-agent-connection]').last();
  await row.getByLabel('连接标识', { exact: true }).fill(id);
  await row.getByLabel('名称', { exact: true }).fill('Test peer');
  await row.getByLabel('服务地址', { exact: true }).fill('https://peer.example.com');
  await row.getByLabel('远端凭证', { exact: true }).fill(token);
  await row.getByLabel('允许调用的本地 Bot', { exact: true }).fill(bot.id);
  await row.getByLabel('远端目标标识', { exact: true }).fill('remote-worker');
  await card.getByRole('button', { name: '保存', exact: true }).click();
  await expect(card.getByRole('button', { name: '保存', exact: true })).toBeDisabled();
  await expect(row.getByLabel('远端凭证', { exact: true })).toHaveValue('');

  await page.reload();
  await expect(row.getByLabel('服务地址', { exact: true })).toHaveValue('https://peer.example.com');
  expect(JSON.stringify(await settingsOf(request, REMOTE))).not.toContain(token);

  await request.patch('/api/user/preferences', { data: { values: { 'lab.locale': 'en' }, initialize: false } });
  await page.evaluate(() => localStorage.setItem('lab.locale', 'en'));
  await page.reload();
  await expect(card.getByRole('button', { name: 'Add remote connection', exact: true })).toBeVisible();
  await expect(inbound.getByLabel('Allowed Bots', { exact: true }).last()).toHaveValue(bot.id);
});

test('Lab saves external Agent grants and executor changes take effect immediately [AC:external-agent-task-handoff#AC-5]', async ({ page, request }) => {
  const id = `e2e-${Date.now()}`;
  const token = `handoff-${crypto.randomUUID()}-${crypto.randomUUID()}`;
  const headers = { authorization: `Bearer ${token}` };
  await openIntegrations(page);

  const card = page.locator('#card-externalAgents');
  await expect(card).toBeVisible();
  await card.getByRole('switch', { name: '启用外部任务交接', exact: true }).check();
  await card.getByRole('button', { name: '添加接入方', exact: true }).click();
  const client = card.locator('[data-external-agent-client]').last();
  await client.getByLabel('接入方标识', { exact: true }).fill(id);
  await client.getByLabel('名称', { exact: true }).fill('E2E handoff');
  await client.getByLabel('接入凭证', { exact: true }).fill(token);
  await client.getByLabel('允许的执行者', { exact: true }).fill('general');
  await client.getByLabel('默认执行者', { exact: true }).fill('general');
  await card.getByRole('button', { name: '保存', exact: true }).click();
  await expect(card.getByRole('status')).toBeVisible();
  await expect(client.getByLabel('接入凭证', { exact: true })).toHaveValue('');

  const submitted = await request.post('/api/external-agent/v1/tasks', {
    headers, data: { source: id, sourceTaskId: '1', goal: 'Reply with ready' }
  });
  expect(submitted.status()).toBe(202);
  const taskId = (await submitted.json()).task.id;
  await expect.poll(async () =>
    (await (await request.get(`/api/external-agent/v1/tasks/${taskId}`, { headers })).json()).task.status
  ).toBe('completed');

  await client.getByLabel('允许的执行者', { exact: true }).fill('main');
  await client.getByLabel('默认执行者', { exact: true }).fill('main');
  await card.getByRole('button', { name: '保存', exact: true }).click();
  await expect(card.getByRole('button', { name: '保存', exact: true })).toBeDisabled();
  const denied = await request.post('/api/external-agent/v1/tasks', {
    headers, data: { source: id, sourceTaskId: '2', goal: 'Reply with ready', agentId: 'general' }
  });
  expect(denied.status()).toBe(403);
  await page.reload();
  await expect(client.getByLabel('默认执行者', { exact: true })).toHaveValue('main');
});
