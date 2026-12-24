import {
  test,
  expect,
  type APIRequestContext,
  type ConsoleMessage,
  type Page,
  type Request
} from '@playwright/test';
import { resetEditionConsoleMode } from './helpers/console-mode';

interface EakbSettingsPayload {
  enabled: boolean;
  baseUrl?: string;
  defaultCorpusId: string;
  defaultAuthorityTier: 'l1_verified_agent' | 'l2_agent_draft';
  timeoutMs: number;
}

interface EakbSettingsPatchPayload {
  enabled: boolean;
  baseUrl: string | null;
  defaultCorpusId: string;
  defaultAuthorityTier: 'l1_verified_agent' | 'l2_agent_draft';
  timeoutMs: number;
}

const EAKB_DEFAULTS: EakbSettingsPatchPayload = {
  enabled: true,
  baseUrl: null,
  defaultCorpusId: '',
  defaultAuthorityTier: 'l1_verified_agent',
  timeoutMs: 3000
};

const CJK_RE = /[\u3400-\u9fff]/;
const RAW_I18N_KEY_RE = /\b(?:stageABridge|settingsEntries)\.[A-Za-z0-9_.-]+/;
const SECRET_KEY_RE = /^(?:api[_-]?key|token|authorization|secret)$/i;
const LEAKED_ENV_SECRET_RE = /(?:EAKB_API_KEY|RAW_AGENT_EAKB_API_KEY)\s*=\s*\S+/i;

function payloadContainsSecret(value: unknown, depth = 0): boolean {
  if (depth > 8 || value == null) return false;
  if (typeof value === 'string') return LEAKED_ENV_SECRET_RE.test(value);
  if (Array.isArray(value)) return value.some((item) => payloadContainsSecret(item, depth + 1));
  if (typeof value !== 'object') return false;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY_RE.test(key) && typeof item === 'string' && item.trim().length > 0) return true;
    if (payloadContainsSecret(item, depth + 1)) return true;
  }
  return false;
}

function isExpectedUnconfiguredUpstreamConsoleError(msg: ConsoleMessage): boolean {
  if (msg.type() !== 'error') return false;
  const text = msg.text();
  const locUrl = msg.location().url;
  return (
    /Failed to load resource: the server responded with a status of (404|503)\b/.test(text) &&
    (/\/api\/(context-graph|eakb)\//.test(locUrl) || locUrl === '')
  );
}

function trackRuntimeErrors(page: Page): { pageErrors: string[]; consoleErrors: string[] } {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    if (isExpectedUnconfiguredUpstreamConsoleError(msg)) return;
    consoleErrors.push(`${msg.text()} (${msg.location().url})`);
  });
  return { pageErrors, consoleErrors };
}

function toResetPatch(settings: EakbSettingsPayload): EakbSettingsPatchPayload {
  return {
    enabled: settings.enabled,
    baseUrl: settings.baseUrl ?? null,
    defaultCorpusId: settings.defaultCorpusId,
    defaultAuthorityTier: settings.defaultAuthorityTier,
    timeoutMs: settings.timeoutMs
  };
}

async function readEakbSettings(request: APIRequestContext): Promise<EakbSettingsPayload> {
  const res = await request.get('/api/eakb/settings');
  expect(res.ok(), `GET /api/eakb/settings failed: ${res.status()} ${await res.text()}`).toBeTruthy();
  const body = (await res.json()) as { settings: EakbSettingsPayload };
  return body.settings;
}

async function patchEakbSettings(request: APIRequestContext, patch: EakbSettingsPatchPayload): Promise<void> {
  const res = await request.patch('/api/eakb/settings', { data: patch });
  expect(res.ok(), `PATCH /api/eakb/settings failed: ${res.status()} ${await res.text()}`).toBeTruthy();
}

function assertCleanEnglishCopy(text: string, contextLabel: string): void {
  expect(text.trim().length, `${contextLabel} rendered empty text`).toBeGreaterThan(0);
  expect(text, `${contextLabel} leaked CJK text`).not.toMatch(CJK_RE);
  expect(text, `${contextLabel} leaked raw i18n key`).not.toMatch(RAW_I18N_KEY_RE);
}

test.describe('Stage A Bridge & EAKB settings', () => {
  let savedEakbBeforeTest: EakbSettingsPayload | null = null;

  test.beforeEach(async ({ request }) => {
    await resetEditionConsoleMode(request);
    savedEakbBeforeTest = await readEakbSettings(request);
    await patchEakbSettings(request, EAKB_DEFAULTS);
  });

  test.afterEach(async ({ request }) => {
    await patchEakbSettings(request, savedEakbBeforeTest ? toResetPatch(savedEakbBeforeTest) : EAKB_DEFAULTS);
    savedEakbBeforeTest = null;
  });

  test('Integrations EAKB card validates baseUrl, persists settings without leaking secrets, and probes health in standard mode [AC:stage-a-web-console-ui#AC-1]', async ({
    page
  }) => {
    const errors = trackRuntimeErrors(page);

    await page.goto('/#/settings/integrations');

    // Default standard mode hides experimental settings while exposing #setting-eakb / #card-eakb immediately.
    await expect(page.locator('#settings-cat-experimental')).toHaveCount(0);
    const entry = page.locator('#setting-eakb');
    const card = page.locator('#card-eakb');
    await expect(entry).toBeVisible();
    await expect(card).toBeVisible();

    const enabledSwitch = card.locator('#field-eakb-enabled');
    const baseUrlInput = card.locator('#field-eakb-baseUrl');
    const corpusInput = card.locator('#field-eakb-defaultCorpusId');
    const tierSelect = card.locator('#field-eakb-defaultAuthorityTier');
    const timeoutSelect = card.locator('#field-eakb-timeoutMs');
    const saveButton = card.getByRole('button', { name: '保存' });
    const probeButton = card.getByRole('button', { name: '探测服务' });

    await expect(baseUrlInput).toBeVisible();
    await expect(card.locator('input[type="password"]')).toHaveCount(0);

    // Block invalid baseUrl client-side before any PATCH leaves the browser.
    let patchRequestCount = 0;
    const onRequest = (req: Request) => {
      if (req.method() === 'PATCH' && new URL(req.url()).pathname === '/api/eakb/settings') {
        patchRequestCount += 1;
      }
    };
    page.on('request', onRequest);

    await baseUrlInput.fill('ftp://invalid.local');
    await expect(saveButton).toBeEnabled();
    await saveButton.click();

    await expect(card.locator('#row-field-eakb-baseUrl [role="alert"]')).toBeVisible();
    await expect(baseUrlInput).toHaveAttribute('aria-invalid', 'true');
    expect(patchRequestCount).toBe(0);

    // Save valid settings via real PATCH /api/eakb/settings and verify no secret leakage.
    await enabledSwitch.uncheck();
    await baseUrlInput.fill('http://127.0.0.1:19999');
    await expect(card.locator('#row-field-eakb-baseUrl [role="alert"]')).toHaveCount(0);
    await corpusInput.fill('corp-e2e');
    await tierSelect.selectOption('l1_verified_agent');
    await timeoutSelect.selectOption('3000');

    const patchResPromise = page.waitForResponse(
      (res) => res.request().method() === 'PATCH' && new URL(res.url()).pathname === '/api/eakb/settings'
    );
    await saveButton.click();
    const patchRes = await patchResPromise;
    expect(patchRes.status()).toBe(200);
    expect(patchRequestCount).toBe(1);

    const patchRaw = await patchRes.text();
    expect(patchRaw).not.toMatch(LEAKED_ENV_SECRET_RE);
    const patchBody = JSON.parse(patchRaw) as {
      settings: EakbSettingsPayload;
      connection?: { configured: boolean; endpointHost: string | null };
    };
    expect(payloadContainsSecret(patchBody)).toBe(false);
    expect(patchBody.settings).toMatchObject({
      enabled: false,
      baseUrl: 'http://127.0.0.1:19999',
      defaultCorpusId: 'corp-e2e',
      defaultAuthorityTier: 'l1_verified_agent',
      timeoutMs: 3000
    });
    expect(patchBody.connection).toEqual({ configured: true, endpointHost: '127.0.0.1:19999' });

    const statusLine = card.locator('p.settings-status[role="status"]:not([data-testid="eakb-connection"])');
    await expect(card.getByTestId('eakb-connection')).toContainText('127.0.0.1:19999');
    await expect(statusLine).toContainText('已保存');

    // Reload and confirm persisted values come back from the real daemon SQLite store.
    const reloadGetPromise = page.waitForResponse(
      (res) => res.request().method() === 'GET' && new URL(res.url()).pathname === '/api/eakb/settings'
    );
    await page.reload();
    const reloadGetRes = await reloadGetPromise;
    expect(reloadGetRes.status()).toBe(200);
    const reloadBody = (await reloadGetRes.json()) as Record<string, unknown>;
    expect(payloadContainsSecret(reloadBody)).toBe(false);

    await expect(enabledSwitch).not.toBeChecked();
    await expect(baseUrlInput).toHaveValue('http://127.0.0.1:19999');
    await expect(corpusInput).toHaveValue('corp-e2e');
    await expect(tierSelect).toHaveValue('l1_verified_agent');
    await expect(timeoutSelect).toHaveValue('3000');
    await expect(card.getByTestId('eakb-connection')).toContainText('127.0.0.1:19999');

    // Trigger health probe button and confirm real GET /api/eakb/health updates status without errors.
    const healthResPromise = page.waitForResponse(
      (res) => res.request().method() === 'GET' && new URL(res.url()).pathname === '/api/eakb/health'
    );
    await probeButton.click();
    const healthRes = await healthResPromise;
    expect(healthRes.status()).toBe(200);

    const healthRaw = await healthRes.text();
    expect(healthRaw).not.toMatch(LEAKED_ENV_SECRET_RE);
    const healthBody = JSON.parse(healthRaw) as {
      configured: boolean;
      endpointHost: string | null;
      reachable: boolean;
    };
    expect(payloadContainsSecret(healthBody)).toBe(false);
    expect(healthBody.configured).toBe(true);
    expect(healthBody.endpointHost).toBe('127.0.0.1:19999');

    await expect(statusLine).toBeVisible();
    await expect(statusLine).toContainText(/企业知识库(已连通|不可达)/);
    await expect(card.locator('[role="alert"]')).toHaveCount(0);
    expect((await card.textContent()) ?? '').not.toMatch(LEAKED_ENV_SECRET_RE);

    expect(errors.pageErrors).toEqual([]);
    expect(errors.consoleErrors).toEqual([]);
  });

  test('Knowledge bridge mounts live three-system health, links to Integrations, persists IM SQLite flows, and switches tabs cleanly [AC:stage-a-web-console-ui#AC-2]', async ({
    page
  }) => {
    const errors = trackRuntimeErrors(page);
    const stamp = Date.now();
    const channelTitle = `E2E BBS Topic ${stamp}`;
    const spaceId = `e2e-space-${stamp}`;
    const eventBody = `E2E canary decision: bake 15m before shift (${stamp})`;
    const memoryKey = `deploy_window_${stamp}`;
    const memoryValue = `friday-2200-${stamp}`;

    await page.goto('/#/knowledge/bridge');

    // Verify bridge tab is active and mounts StageABridgePanel (NOT Memory).
    const bridgeTab = page.locator('#section-knowledge-tab-bridge');
    await expect(bridgeTab).toBeVisible();
    await expect(bridgeTab).toHaveAttribute('aria-selected', 'true');
    await expect(bridgeTab).toHaveClass(/is-active/);

    const bridgeSection = page.locator('#section-knowledge-bridge');
    const panel = bridgeSection.getByTestId('stage-a-bridge-panel');
    await expect(bridgeSection).toBeVisible();
    await expect(panel).toBeVisible();
    await expect(page.locator('#section-knowledge-memory')).toHaveCount(0);
    await expect(page.locator('#memoryScopes')).toHaveCount(0);

    // Verify three-system health strip renders live IM, Context Graph, and EAKB cards.
    const healthStrip = panel.getByTestId('three-system-health');
    await expect(healthStrip).toBeVisible();
    const imCard = healthStrip.getByTestId('health-card-im');
    const cgCard = healthStrip.getByTestId('health-card-cg');
    const eakbCard = healthStrip.getByTestId('health-card-eakb');
    await expect(imCard).toBeVisible();
    await expect(cgCard).toBeVisible();
    await expect(eakbCard).toBeVisible();
    await expect(imCard).toHaveAttribute('data-level', /^(ok|warn)$/);
    await expect(cgCard).toHaveAttribute('data-level', /^(ok|warn|err)$/);
    await expect(eakbCard).toHaveAttribute('data-level', /^(ok|warn|err)$/);

    // Click health strip settings CTA and confirm navigation to #/settings/integrations with #setting-eakb visible.
    await healthStrip.getByTestId('health-open-settings').click();
    await expect(page).toHaveURL(/#\/settings\/integrations$/);
    await expect(page.locator('#setting-eakb')).toBeVisible();
    await expect(page.locator('#card-eakb')).toBeVisible();

    // Return to #/knowledge/bridge and exercise real IM persistence flows.
    await page.goto('/#/knowledge/bridge');
    await expect(panel).toBeVisible();
    const imPanel = panel.getByTestId('stage-a-panel-im');
    await expect(imPanel).toBeVisible();

    // Create a real bbs_topic channel (POST /api/im/channels -> 201).
    await imPanel.getByLabel('频道类型').selectOption('bbs_topic');
    await imPanel.getByLabel('频道标题').fill(channelTitle);
    await imPanel.getByLabel('所属空间（可选）').fill(spaceId);

    const createChannelPromise = page.waitForResponse(
      (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/im/channels'
    );
    await imPanel.getByRole('button', { name: '创建频道' }).click();
    const createChannelRes = await createChannelPromise;
    expect(createChannelRes.status()).toBe(201);
    const createdChannelBody = (await createChannelRes.json()) as {
      channel: { id: string; kind: string; title: string; topicStatus: string; contextGraphId?: string };
    };
    expect(createdChannelBody.channel.kind).toBe('bbs_topic');
    expect(createdChannelBody.channel.title).toBe(channelTitle);
    expect(createdChannelBody.channel.topicStatus).toBe('open');
    const channelId = createdChannelBody.channel.id;

    const channelRowBtn = imPanel.locator('button[aria-pressed]', { hasText: channelTitle });
    await expect(channelRowBtn).toBeVisible();
    await expect(channelRowBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(panel.getByTestId('stage-a-selected-channel')).toContainText(channelTitle);
    await expect(imPanel.getByRole('heading', { level: 3, name: channelTitle })).toBeVisible();

    // Post a real event (POST /api/im/channels/:id/events -> 201).
    const eventsPath = `/api/im/channels/${encodeURIComponent(channelId)}/events`;
    await imPanel.getByLabel('消息类型').selectOption('fact_proposal');
    await imPanel.getByLabel('输入消息内容、事实提案或结论…').fill(eventBody);
    const postEventPromise = page.waitForResponse(
      (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === eventsPath
    );
    await imPanel.getByRole('button', { name: '发送消息' }).click();
    const postEventRes = await postEventPromise;
    expect(postEventRes.status()).toBe(201);
    await expect(imPanel).toContainText(eventBody);

    // Upsert a real shared memory (PUT /api/im/channels/:id/memories -> 200).
    const memoriesPath = `/api/im/channels/${encodeURIComponent(channelId)}/memories`;
    await imPanel.getByLabel('键名（例如 deploy_window）').fill(memoryKey);
    await imPanel.getByLabel('记忆内容').fill(memoryValue);
    const putMemoryPromise = page.waitForResponse(
      (res) => res.request().method() === 'PUT' && new URL(res.url()).pathname === memoriesPath
    );
    await imPanel.getByRole('button', { name: '写入记忆' }).click();
    const putMemoryRes = await putMemoryPromise;
    expect(putMemoryRes.status()).toBe(200);
    await expect(imPanel).toContainText(memoryKey);
    await expect(imPanel).toContainText(memoryValue);

    // Mark topic resolved (PATCH /api/im/channels/:id -> 200).
    const channelPath = `/api/im/channels/${encodeURIComponent(channelId)}`;
    const resolveTopicPromise = page.waitForResponse(
      (res) => res.request().method() === 'PATCH' && new URL(res.url()).pathname === channelPath
    );
    await imPanel.getByRole('button', { name: '标记已解决' }).click();
    const resolveTopicRes = await resolveTopicPromise;
    expect(resolveTopicRes.status()).toBe(200);
    const resolvedBody = (await resolveTopicRes.json()) as { channel: { topicStatus: string } };
    expect(resolvedBody.channel.topicStatus).toBe('resolved');
    await expect(imPanel.getByRole('button', { name: '重新打开' })).toBeVisible();
    await expect(channelRowBtn).toContainText('已解决');

    // Reload and verify channel, resolved status, event, and shared memory persist from SQLite.
    await page.reload();
    await expect(panel).toBeVisible();
    const persistedChannelBtn = panel.getByTestId('stage-a-panel-im').locator('button[aria-pressed]', {
      hasText: channelTitle
    });
    await expect(persistedChannelBtn).toBeVisible();
    await expect(persistedChannelBtn).toContainText('已解决');
    await persistedChannelBtn.click();
    await expect(persistedChannelBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(panel.getByTestId('stage-a-panel-im').getByRole('button', { name: '重新打开' })).toBeVisible();
    await expect(panel.getByTestId('stage-a-panel-im')).toContainText(eventBody);
    await expect(panel.getByTestId('stage-a-panel-im')).toContainText(memoryKey);
    await expect(panel.getByTestId('stage-a-panel-im')).toContainText(memoryValue);

    // Switch to Context Graph v0.3 tab and verify real panel transition.
    await panel.getByTestId('stage-a-tab-context-graph').click();
    await expect(panel.getByTestId('stage-a-tab-context-graph')).toHaveAttribute('aria-selected', 'true');
    const cgPanel = panel.getByTestId('stage-a-panel-context-graph');
    await expect(cgPanel).toBeVisible();
    await expect(cgPanel.locator('[data-cg-pane="true"]')).toBeVisible();
    await expect(cgPanel.locator('[data-cg-ops-bar="true"]')).toBeVisible();
    await expect(cgPanel.locator('[data-cg-btn="refresh-nodes"]')).toBeEnabled();

    // Switch to EAKB proposals tab and verify real panel transition.
    await panel.getByTestId('stage-a-tab-eakb').click();
    await expect(panel.getByTestId('stage-a-tab-eakb')).toHaveAttribute('aria-selected', 'true');
    const eakbPanel = panel.getByTestId('stage-a-panel-eakb');
    await expect(eakbPanel).toBeVisible();
    await expect(eakbPanel.getByRole('search')).toBeVisible();
    await expect(eakbPanel.getByRole('button', { name: '刷新提案' })).toBeEnabled();

    expect(errors.pageErrors).toEqual([]);
    expect(errors.consoleErrors).toEqual([]);
  });

  test('English locale renders #/knowledge/bridge and #/settings/integrations with zero CJK or raw key leaks [AC:stage-a-web-console-ui#AC-5]', async ({
    page
  }) => {
    const errors = trackRuntimeErrors(page);

    await page.route('**/api/user/preferences', (route) =>
      route.fulfill({
        json: {
          scope: 'stage-a-bridge-en',
          values: { 'lab.locale': 'en' }
        }
      })
    );
    await page.addInitScript(() => {
      window.localStorage.setItem('lab.locale', 'en');
    });

    // 1) Check #/knowledge/bridge across all three tabs in English locale.
    await page.goto('/#/knowledge/bridge');

    const bridgeTab = page.locator('#section-knowledge-tab-bridge');
    await expect(bridgeTab).toBeVisible();
    assertCleanEnglishCopy((await bridgeTab.textContent()) ?? '', '#section-knowledge-tab-bridge');

    const bridgeSection = page.locator('#section-knowledge-bridge');
    const panel = bridgeSection.getByTestId('stage-a-bridge-panel');
    await expect(panel).toBeVisible();
    await expect(panel.getByTestId('health-card-im')).toHaveAttribute('data-level', /^(ok|warn)$/);
    await expect(panel.getByTestId('health-card-cg')).toHaveAttribute('data-level', /^(ok|warn|err)$/);
    await expect(panel.getByTestId('health-card-eakb')).toHaveAttribute('data-level', /^(ok|warn|err)$/);
    await expect(panel.getByTestId('stage-a-panel-im').getByText('Loading…')).toHaveCount(0);

    const imBridgeText = (await bridgeSection.textContent()) ?? '';
    expect(imBridgeText).toContain('Three-system closed-loop workbench');
    expect(imBridgeText).toContain('IM Fabric');
    assertCleanEnglishCopy(imBridgeText, '#/knowledge/bridge (IM tab)');

    await panel.getByTestId('stage-a-tab-context-graph').click();
    await expect(panel.getByTestId('stage-a-panel-context-graph')).toBeVisible();
    const cgBridgeText = (await bridgeSection.textContent()) ?? '';
    expect(cgBridgeText).toContain('Context Graph v0.3 inspector');
    assertCleanEnglishCopy(cgBridgeText, '#/knowledge/bridge (Context Graph tab)');

    await panel.getByTestId('stage-a-tab-eakb').click();
    const eakbPanel = panel.getByTestId('stage-a-panel-eakb');
    await expect(eakbPanel).toBeVisible();
    await expect(eakbPanel.getByRole('button', { name: 'Refresh proposals' })).toBeEnabled();
    const eakbBridgeText = (await bridgeSection.textContent()) ?? '';
    expect(eakbBridgeText).toContain('Enterprise KB (EAKB) Knowledge PRs & search');
    assertCleanEnglishCopy(eakbBridgeText, '#/knowledge/bridge (EAKB tab)');

    // 2) Check #/settings/integrations (#setting-eakb) in English locale.
    await page.goto('/#/settings/integrations');
    const eakbSetting = page.locator('#setting-eakb');
    await expect(eakbSetting).toBeVisible();
    await expect(eakbSetting.locator('#field-eakb-baseUrl')).toBeVisible();

    const eakbSettingText = (await eakbSetting.textContent()) ?? '';
    expect(eakbSettingText).toContain('Enterprise KB (EAKB)');
    expect(eakbSettingText).toContain('Probe service');
    assertCleanEnglishCopy(eakbSettingText, '#/settings/integrations (#setting-eakb)');

    expect(errors.pageErrors).toEqual([]);
    expect(errors.consoleErrors).toEqual([]);
  });
});
