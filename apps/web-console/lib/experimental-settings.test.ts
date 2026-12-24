import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SUB_PAGES, parseHash, formatHash, visibleSettingsCategories } from './nav.ts';
import type { ConsoleMode } from './console-mode.ts';
import { filterSettingsEntries } from './settings-search.ts';
import { en } from './i18n/messages/en/index.ts';
import { zh } from './i18n/messages/zh/index.ts';
import { getMessage } from './i18n/t.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const categoriesDir = path.resolve(here, '../components/sections/settings/categories');
const settingsSectionPath = path.resolve(here, '../components/sections/settings/SettingsSection.tsx');
const gatewayCardPath = path.resolve(here, '../components/GatewaySettingsCard.tsx');

/** 原先靠设置条目的 advanced 标记整张收起的项。 */
const EXPERIMENTAL_IDS = [
  'modelFallback',
  'compact',
  'goalVerify',
  'agentLoopEngine',
  'sandboxCloudflare',
  'dynTools',
  'discovery',
  'langfuse'
] as const;

interface EntryFact {
  id: string;
  category: string;
  advanced: boolean;
  tier?: ConsoleMode;
  titleKey: string;
  keywordsKey: string;
}

function parseEntries(source: string): EntryFact[] {
  const out: EntryFact[] = [];
  const re = /\bid\s*:\s*['"]([^'"]+)['"]/g;
  for (const match of source.matchAll(re)) {
    const window = source.slice(match.index ?? 0, (match.index ?? 0) + 600);
    const category = window.match(/\bcategory\s*:\s*['"]([^'"]+)['"]/);
    if (!category) continue;
    const head = window.split(/\brender\s*:/)[0] ?? window;
    out.push({
      id: match[1] ?? '',
      category: category[1] ?? '',
      advanced: /\badvanced\s*:\s*true\b/.test(head),
      tier: head.match(/\btier\s*:\s*['"](standard|lab)['"]/)?.[1] as ConsoleMode | undefined,
      titleKey: head.match(/\btitleKey\s*:\s*['"]([^'"]+)['"]/)?.[1] ?? '',
      keywordsKey: head.match(/\bkeywordsKey\s*:\s*['"]([^'"]+)['"]/)?.[1] ?? ''
    });
  }
  return out;
}

function allEntries(): EntryFact[] {
  const files = readdirSync(categoriesDir).filter((name) => name.endsWith('.tsx'));
  return files.flatMap((name) => parseEntries(readFileSync(path.join(categoriesDir, name), 'utf8')));
}

function searchableEntries(entries: readonly EntryFact[], messages = zh) {
  return entries.map(({ id, advanced, tier, category, titleKey, keywordsKey }) => {
    const title = getMessage(messages, titleKey);
    const haystack = [title, getMessage(messages, keywordsKey), getMessage(messages, `settings.categories.${category}`), id].join(' ');
    return { id, haystack, title, advanced, tier };
  });
}

test('实验特性在精简版导航中隐藏，实验版无需显示高级即可进入 [AC:experimental-settings#AC-1] [AC:edition-profile-standard-lab#AC-2]', () => {
  assert.equal(zh.settings.categories.experimental, '实验特性');
  assert.equal(en.settings.categories.experimental, 'Experimental');
  assert.equal(SUB_PAGES.settings.includes('models'), true);
  assert.equal(SUB_PAGES.settings.includes('integrations'), true);
  assert.equal(SUB_PAGES.settings.includes('experimental'), true);
  const loc = { section: 'settings' as const, sub: 'experimental', pane: null };
  assert.deepEqual(parseHash('#/settings/experimental'), loc);
  assert.equal(formatHash(loc), '#/settings/experimental');

  const section = readFileSync(settingsSectionPath, 'utf8');
  assert.match(section, /visibleSettingsCategories\(/);
  assert.equal(visibleSettingsCategories('standard').includes('experimental'), false);
  assert.equal(visibleSettingsCategories('lab').includes('experimental'), true);
  const listed = allEntries().filter((entry) => entry.category === 'experimental');
  const searchable = searchableEntries(listed);
  assert.deepEqual(filterSettingsEntries(searchable, '', true, 'standard'), []);
  const visible = filterSettingsEntries(searchable, '', false, 'lab');
  assert.deepEqual(
    visible.map((entry) => entry.id),
    listed.map((entry) => entry.id)
  );
});

test('实验特性里有其余原高级项，Jev 独立归入模型 [AC:experimental-settings#AC-2]', () => {
  const listed = allEntries().filter((entry) => entry.category === 'experimental');
  assert.deepEqual(
    listed.map((entry) => entry.id),
    [...EXPERIMENTAL_IDS]
  );
  assert.equal(listed.every((entry) => entry.advanced === false), true);
  assert.equal(listed.every((entry) => entry.tier === 'lab'), true);
  assert.equal(zh.settingsEntries.jev.title, 'Jev 评估');
  assert.equal(en.settingsEntries.jev.title, 'Jev evaluation');
});

test('精简版只展示日常设置，所有更深入的设置仍可搜索 [AC:edition-profile-standard-lab#AC-2] [AC:edition-profile-standard-lab#AC-3]', () => {
  const entries = allEntries();
  const searchable = searchableEntries(entries);
  const standardIds = [
    'editionMode', 'language', 'theme', 'font-size', 'desktop-notices',
    'modelProviders', 'mediaSettings', 'realtimeVoice', 'behaviorPresets', 'agentLoop', 'sandbox', 'runtimeCapabilities',
    'skills', 'connectors', 'gateway', 'obsidian', 'eakb'
  ];
  assert.ok(entries.every((entry) => entry.tier !== undefined));
  const standardVisible = filterSettingsEntries(searchable, '', false, 'standard');
  assert.deepEqual(
    standardVisible.map((entry) => entry.id).sort(),
    standardIds.sort()
  );
  assert.equal(standardVisible.find((entry) => entry.id === 'eakb')?.tier, 'standard');
  assert.equal(entries.find((entry) => entry.id === 'eakb')?.category, 'integrations');
  const labSearches = [
    ['Jev', 'Jev', 'jev'],
    ['Langfuse', 'Langfuse', 'langfuse'],
    ['动态工具', 'dynamic tools', 'dynTools'],
    ['能力发现', 'capability discovery', 'discovery']
  ] as const;
  const english = searchableEntries(entries, en);
  for (const [zhQuery, enQuery, id] of labSearches) {
    const zhHits = filterSettingsEntries(searchable, zhQuery, false, 'standard');
    const enHits = filterSettingsEntries(english, enQuery, false, 'standard');
    assert.equal(zhHits.find((entry) => entry.id === id)?.tier, 'lab', zhQuery);
    assert.equal(enHits.find((entry) => entry.id === id)?.tier, 'lab', enQuery);
  }
  const source = readFileSync(settingsSectionPath, 'utf8');
  assert.match(source, /consoleMode\.searchLabBadge/);
  assert.match(source, /consoleMode\.searchSwitchToLab/);
  assert.match(source, /consoleMode\.hiddenCategoryHint/);
});

test('原分类不再重复这些项，显示高级仍只管其余分组 [AC:experimental-settings#AC-3]', () => {
  const entries = allEntries();
  const experimental = new Set(EXPERIMENTAL_IDS);
  for (const entry of entries) {
    if (entry.category === 'experimental') continue;
    assert.equal(experimental.has(entry.id as (typeof EXPERIMENTAL_IDS)[number]), false, entry.id);
  }
  assert.deepEqual(entries.filter((entry) => entry.id === 'jev').map(entry => entry.category), ['models']);
  const gateway = readFileSync(gatewayCardPath, 'utf8');
  assert.match(gateway, /SettingsGroup advanced title=\{t\('settings\.gateway\.webhook\.title'\)\}/);
  const section = readFileSync(settingsSectionPath, 'utf8');
  assert.match(section, /<AdvancedToggle \/>/);
});

const SWITCH_CARDS: Record<(typeof EXPERIMENTAL_IDS)[number], string> = {
  modelFallback: 'components/ModelFallbackCard.tsx',
  compact: 'components/CompactSettingsCard.tsx',
  goalVerify: 'components/GoalSettingsCard.tsx',
  agentLoopEngine: 'components/AgentLoopSettingsCard.tsx',
  sandboxCloudflare: 'components/SandboxSettingsCard.tsx',
  dynTools: 'components/DynToolsSettingsCard.tsx',
  discovery: 'components/DiscoverySettingsCard.tsx',
  langfuse: 'components/LangfuseSettingsCard.tsx'
};

test('每一项都有名称、说明和开关 [AC:experimental-settings#AC-4]', () => {
  assert.equal(zh.settings.experimentalSwitch, '启用{name}');
  assert.equal(en.settings.experimentalSwitch, 'Enable {name}');
  const row = readFileSync(path.resolve(here, '../components/ui/ExperimentRow.tsx'), 'utf8');
  assert.match(row, /role="switch"/);
  assert.match(row, /ui-group__title/);
  assert.match(row, /ui-group__desc/);
  assert.match(row, /\{on && children/);
  assert.doesNotMatch(row, /RAW_AGENT_/);
  const webRoot = path.resolve(here, '..');
  for (const id of EXPERIMENTAL_IDS) {
    const source = readFileSync(path.join(webRoot, SWITCH_CARDS[id]), 'utf8');
    assert.match(source, new RegExp(`switchId="${id}"`), id);
  }
});
