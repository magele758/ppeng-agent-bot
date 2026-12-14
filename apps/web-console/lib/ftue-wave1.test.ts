import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  MODEL_PROVIDER_PRESETS,
  shouldApplyDerivedModelsBaseUrl,
  apiKeyAfterPresetSwitch
} from './model-providers.ts';
import { shouldShowSessionBriefBanner } from './session-brief.ts';
import { resolvePlayStatusForSession } from './play-status.ts';
import { zh } from './i18n/messages/zh/index.ts';
import { en } from './i18n/messages/en/index.ts';

const repoFile = (rel: string) => readFileSync(new URL(`../../../${rel}`, import.meta.url), 'utf8');
const webFile = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

test('Anthropic 预设包含 /v1 且扫描结果可回填 Anthropic 基址 [AC:ftue-wave1-onboarding-and-modals#AC-1]', () => {
  const anth = MODEL_PROVIDER_PRESETS.find((p) => p.id === 'anthropic');
  assert.ok(anth);
  assert.equal(anth.baseUrl, 'https://api.anthropic.com/v1');
  assert.equal(shouldApplyDerivedModelsBaseUrl('anthropic-compatible'), true);
  assert.equal(shouldApplyDerivedModelsBaseUrl('openai-compatible'), true);
  assert.equal(shouldApplyDerivedModelsBaseUrl('heuristic'), false);
});

test('切供应商清空旧 Key 且保留目标预设占位值，向导防过期扫描与防重复建商 [AC:ftue-wave1-onboarding-and-modals#AC-2]', () => {
  assert.equal(apiKeyAfterPresetSwitch('sk-openai-123', undefined), '');
  assert.equal(apiKeyAfterPresetSwitch('sk-openai-123', 'ollama'), 'ollama');
  assert.equal(apiKeyAfterPresetSwitch('ollama', undefined), '');
  const form = webFile('components/ModelSetupForm.tsx');
  assert.match(form, /apiKeyAfterPresetSwitch/);
  assert.match(form, /scanSeqRef/);
  assert.match(form, /createdProviderIdRef/);
});

test('Bot 和对话首页接入演示模式轻提示条，支持原地打开模型配置 [AC:ftue-wave1-onboarding-and-modals#AC-3]', () => {
  const banner = webFile('components/ModelOnboardingBanner.tsx');
  assert.match(banner, /onConfigure/);
  assert.match(banner, /compact/);
  const panel = webFile('components/PlayPanel.tsx');
  assert.match(panel, /<ModelOnboardingBanner\b[^>]*onConfigure=\{onOpenModelSetup\}/);
});

test('首屏引导卡套正式样式与居中列、发送图标对称、空态不挂假过程提示、已发送不跨页残留、Grok 入口后置 [AC:ftue-wave1-onboarding-and-modals#AC-4]', () => {
  const firstTask = webFile('components/bot-work/BotFirstTask.tsx');
  assert.doesNotMatch(firstTask, /<button type="button" onClick=/);
  assert.match(firstTask, /className="[^"]*bot-first-task__example/);
  assert.match(firstTask, /className="[^"]*bot-first-task__link/);

  const chatCss = webFile('components/sections/chat/chat.css');
  assert.match(chatCss, /\.chat-panel-body :is\([^)]*\.bot-first-task/);
  assert.match(chatCss, /\.chat-panel-body :is\([^)]*\.chat-composer-dock/);

  const panel = webFile('components/PlayPanel.tsx');
  assert.doesNotMatch(panel, /V4\.302a\.75\.75/);
  const grokAt = panel.indexOf('<GrokHistorySource');
  const pinAt = panel.indexOf('<BotPinArea');
  assert.ok(grokAt > 0 && pinAt > 0 && grokAt > pinAt, 'GrokHistorySource should appear after session list, not at top');

  assert.equal(shouldShowSessionBriefBanner(true, true), false);
  assert.equal(shouldShowSessionBriefBanner(true, false), true);
  assert.equal(shouldShowSessionBriefBanner(false, false), false);
  const transcript = webFile('components/PlayTranscript.tsx');
  assert.match(transcript, /shouldShowSessionBriefBanner/);

  assert.deepEqual(
    resolvePlayStatusForSession({ text: '已发送', ok: true, sessionId: 'sess_bot' }, 'sess_other'),
    { text: '' }
  );
  assert.deepEqual(
    resolvePlayStatusForSession({ text: '已发送', ok: true, sessionId: 'sess_bot' }, 'sess_bot'),
    { text: '已发送', ok: true, sessionId: 'sess_bot' }
  );
  assert.deepEqual(
    resolvePlayStatusForSession({ text: '已发送', ok: true, sessionId: 'sess_bot' }, null),
    { text: '' }
  );
});

test('模型与新建弹窗固定顶底栏、去冗余按钮、补关闭键并汉化软萌动态 [AC:ftue-wave1-onboarding-and-modals#AC-5]', () => {
  const settingsCss = webFile('components/sections/settings/settings.css');
  assert.match(settingsCss, /\.model-wizard__footer[\s\S]*position:\s*sticky/);
  assert.match(settingsCss, /\.model-setup-dialog[\s\S]*overflow:\s*hidden/);
  const dialog = webFile('components/ModelSettingsDialog.tsx');
  assert.match(dialog, /onDone=\{onClose\}/);
  const card = webFile('components/ModelProvidersCard.tsx');
  assert.match(card, /!adding/);

  const entryCss = webFile('components/BotEntryDialog.css');
  assert.doesNotMatch(entryCss, /display:\s*contents/);
  assert.match(entryCss, /\.bot-entry-dialog > \.ag-panel:has\(\.ag-form__scroll\)[\s\S]*display:\s*flex/);
  const createForm = webFile('components/sections/agents/BotCreateForm.tsx');
  assert.match(createForm, /data-testid="bot-create-close"/);
  const groupForm = webFile('components/sections/agents/BotGroupCreateForm.tsx');
  assert.match(groupForm, /data-testid="bot-group-close"/);

  assert.equal(zh.agents.bots.faceStyle.bloub, '软萌动态');
  assert.equal(en.agents.bots.faceStyle.bloub, 'Soft animated');
});

test('README 提供无 Corepack 分支，dev-lab 就绪探测且 daemon 占位页动态指向真实 Lab 地址 [AC:ftue-wave1-onboarding-and-modals#AC-6]', () => {
  const readmeEn = repoFile('README.md');
  const readmeZh = repoFile('README.zh.md');
  assert.match(readmeEn, /npm install -g pnpm@10\.29\.2/);
  assert.match(readmeZh, /npm install -g pnpm@10\.29\.2/);
  const devLab = repoFile('scripts/dev-lab.mjs');
  assert.match(devLab, /RAW_AGENT_LAB_URL/);
  assert.match(devLab, /waitForLabReady/);
  const server = repoFile('apps/daemon/src/server.ts');
  assert.match(server, /resolveStubLabUrl/);
});
