import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  buildMemoryQueryParams,
  formatBotAgentBadge,
  formatBotCardDescription,
  isDemoAdapter,
  isObsidianVaultMissingError,
  localIsoDate,
  sandboxOptionDisabled,
  shouldHideEmptySuppressions
} from './ftue-wave3.ts';

const webRoot = path.resolve(import.meta.dirname, '..');

test('Standard toolbar hides dev meta, demo status warns, and brand active styles unify [AC:ftue-wave3-settings-emptystates-copy#AC-1]', () => {
  assert.equal(isDemoAdapter('heuristic'), true);
  assert.equal(isDemoAdapter('openai-compatible'), false);
  assert.equal(isDemoAdapter(undefined), false);

  const toolbarSrc = fs.readFileSync(path.join(webRoot, 'components', 'shell', 'ShellToolbar.tsx'), 'utf8');
  assert.match(toolbarSrc, /isLabMode\(mode\)/);

  const statusBarSrc = fs.readFileSync(path.join(webRoot, 'components', 'GlobalStatusBar.tsx'), 'utf8');
  assert.match(statusBarSrc, /isDemoAdapter/);

  const shellCss = fs.readFileSync(path.join(webRoot, 'styles', 'shell.css'), 'utf8');
  assert.match(shellCss, /\.chip\.is-on/);
  assert.match(shellCss, /\.seg-option\.is-on/);
  assert.match(shellCss, /--ui-home-accent/);

  const settingsCss = fs.readFileSync(path.join(webRoot, 'components', 'sections', 'settings', 'settings.css'), 'utf8');
  assert.match(settingsCss, /\.seg-group\s*\{[^}]*width:\s*fit-content/);

  const editionSrc = fs.readFileSync(path.join(webRoot, 'components', 'EditionModeCard.tsx'), 'utf8');
  assert.match(editionSrc, /btn-secondary/);
});

test('Dual advanced toggle clarified, edition save errors surfaced, and locked search preview compact [AC:ftue-wave3-settings-emptystates-copy#AC-2]', () => {
  const editionSrc = fs.readFileSync(path.join(webRoot, 'components', 'EditionModeCard.tsx'), 'utf8');
  assert.match(editionSrc, /role="alert"/);

  const settingsSectionSrc = fs.readFileSync(path.join(webRoot, 'components', 'sections', 'settings', 'SettingsSection.tsx'), 'utf8');
  assert.match(settingsSectionSrc, /fit-content|settings-lab-preview/);

  const zhShell = fs.readFileSync(path.join(webRoot, 'lib', 'i18n', 'messages', 'zh', 'shell.ts'), 'utf8');
  assert.match(zhShell, /本页技术参数/);
});

test('Sandbox disables unimplemented/unconfigured modes and BehaviorPresetsCard renders custom & partial failures [AC:ftue-wave3-settings-emptystates-copy#AC-3]', () => {
  assert.equal(sandboxOptionDisabled('container', 'auto', false), true);
  assert.equal(sandboxOptionDisabled('container', 'container', false), false);
  assert.equal(sandboxOptionDisabled('cloudflare-computer', 'auto', false), true);
  assert.equal(sandboxOptionDisabled('cloudflare-computer', 'auto', true), false);
  assert.equal(sandboxOptionDisabled('cloudflare-computer', 'cloudflare-computer', false), false);
  assert.equal(sandboxOptionDisabled('os', 'auto', false), false);

  const sandboxSrc = fs.readFileSync(path.join(webRoot, 'components', 'SandboxSettingsCard.tsx'), 'utf8');
  assert.match(sandboxSrc, /sandboxOptionDisabled/);

  const presetsSrc = fs.readFileSync(path.join(webRoot, 'components', 'BehaviorPresetsCard.tsx'), 'utf8');
  assert.match(presetsSrc, /behaviorPresets\.custom/);
  assert.match(presetsSrc, /fontWeight:\s*600/);
});

test('Standard tasks subtitle omits hidden runs and empty queue offers actionable CTAs [AC:ftue-wave3-settings-emptystates-copy#AC-4]', () => {
  const tasksSectionSrc = fs.readFileSync(path.join(webRoot, 'components', 'sections', 'tasks', 'TasksSection.tsx'), 'utf8');
  assert.match(tasksSectionSrc, /tasksStandard|isLabMode/);

  const detailSrc = fs.readFileSync(path.join(webRoot, 'components', 'sections', 'tasks', 'TaskQueueDetailPane.tsx'), 'utf8');
  assert.match(detailSrc, /queueEmptyCta|onGoBot/);
});

test('Memory panel filters session scope by sessionId, hides empty suppressions, front-loads add form, and fixes search copy [AC:ftue-wave3-settings-emptystates-copy#AC-5]', () => {
  assert.equal(
    buildMemoryQueryParams('session.long', 'sess_42').toString(),
    'scope=session.long&limit=200&sessionId=sess_42'
  );
  assert.equal(
    buildMemoryQueryParams('user.memory', 'sess_42').toString(),
    'scope=user.memory&limit=200'
  );
  assert.equal(shouldHideEmptySuppressions(0, ''), true);
  assert.equal(shouldHideEmptySuppressions(1, ''), false);
  assert.equal(shouldHideEmptySuppressions(0, 'boom'), false);

  const memPanel = fs.readFileSync(path.join(webRoot, 'components', 'MemoryPanel.tsx'), 'utf8');
  assert.match(memPanel, /buildMemoryQueryParams/);
  assert.ok(memPanel.indexOf('memory.addTitle') < memPanel.indexOf('listMemory'), 'Add memory form should appear before the memory list');

  const suppressionsSrc = fs.readFileSync(path.join(webRoot, 'components', 'MemorySuppressions.tsx'), 'utf8');
  assert.match(suppressionsSrc, /shouldHideEmptySuppressions/);

  const zhMemory = fs.readFileSync(path.join(webRoot, 'lib', 'i18n', 'messages', 'zh', 'memory.ts'), 'utf8');
  assert.equal(zhMemory.includes('按键或内容搜索记忆'), false);
  assert.match(zhMemory, /按名称或内容搜索记忆/);
});

test('Bot cards hide raw UUID/English prompt dumps, Daydream adds Review Today, and Obsidian links to settings [AC:ftue-wave3-settings-emptystates-copy#AC-6]', () => {
  assert.equal(formatBotAgentBadge('bot_9f8e7d6c5b4a32109f8e7d6c5b4a3210', [], '默认助手'), '默认助手');
  assert.equal(
    formatBotAgentBadge('general', [{ id: 'general', name: '通用助手' }], '默认助手'),
    '通用助手'
  );

  const englishPrompt = 'You are an expert technical interviewer conducting structured mock interviews for software engineers.';
  assert.equal(formatBotCardDescription(englishPrompt, '专属助手'), '专属助手');
  assert.equal(
    formatBotCardDescription('Coordinate authorized bots. Use bot_team_status, bot_delegate and bot_task_results.', '专属助手'),
    '专属助手'
  );
  assert.equal(formatBotCardDescription('阅读文档并写每日摘要', '专属助手'), '阅读文档并写每日摘要');

  assert.match(localIsoDate(new Date(2026, 11, 14)), /^2026-12-14$/);

  assert.equal(isObsidianVaultMissingError(new Error('HTTP 400: obsidian_vault_required')), true);
  assert.equal(isObsidianVaultMissingError(new Error('network_error')), false);

  const botsViewSrc = fs.readFileSync(path.join(webRoot, 'components', 'sections', 'agents', 'BotsView.tsx'), 'utf8');
  assert.match(botsViewSrc, /formatBotAgentBadge/);
  assert.match(botsViewSrc, /formatBotCardDescription/);

  const daydreamSrc = fs.readFileSync(path.join(webRoot, 'components', 'daydream', 'BotDaydream.tsx'), 'utf8');
  assert.match(daydreamSrc, /localIsoDate/);
  assert.match(daydreamSrc, /daydream\.runToday/);

  const obsidianSrc = fs.readFileSync(path.join(webRoot, 'components', 'SaveToObsidian.tsx'), 'utf8');
  assert.match(obsidianSrc, /#\/settings\/integrations/);
});
