import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  BEHAVIOR_PRESET_IDS,
  CONSOLE_MODES,
  CONSOLE_MODE_CHANGED_EVENT,
  CONSOLE_MODE_KEY,
  DEFAULT_CONSOLE_MODE,
  EDITION_PROFILE_ENDPOINT,
  LAB_MODULE_IDS,
  isLabMode,
  nextConsoleMode,
  parseConsoleMode,
  readStoredConsoleMode,
  writeStoredConsoleMode
} from './console-mode.ts';
import { en } from './i18n/messages/en/index.ts';
import { zh } from './i18n/messages/zh/index.ts';
import {
  OPS_PANES,
  SECTION_IDS,
  SUB_PAGES,
  visibleOpsPanes,
  visibleSettingsCategories,
  visibleSubPages
} from './nav.ts';
import {
  filterSettingsEntries,
  isLabTierEntry,
  type SearchableSettingsEntry
} from './settings-search.ts';

test('console-mode 常量与行为预设契约完整', () => {
  assert.equal(CONSOLE_MODE_KEY, 'lab.consoleMode');
  assert.equal(CONSOLE_MODE_CHANGED_EVENT, 'ppeng-console-mode-changed');
  assert.equal(EDITION_PROFILE_ENDPOINT, '/api/edition/profile');
  assert.deepEqual([...CONSOLE_MODES], ['standard', 'lab']);
  assert.equal(DEFAULT_CONSOLE_MODE, 'standard');
  assert.deepEqual(
    [...LAB_MODULE_IDS],
    ['multi-agent', 'factory', 'eval-and-extend', 'domains', 'device', 'self-heal']
  );
  assert.deepEqual([...BEHAVIOR_PRESET_IDS], ['steady', 'frugal', 'explore']);
});

test('parseConsoleMode 规范化字符串别名与非法输入', () => {
  assert.equal(parseConsoleMode(undefined), 'standard');
  assert.equal(parseConsoleMode(null), 'standard');
  assert.equal(parseConsoleMode(42), 'standard');
  assert.equal(parseConsoleMode({}), 'standard');
  assert.equal(parseConsoleMode(''), 'standard');
  assert.equal(parseConsoleMode('standard'), 'standard');
  assert.equal(parseConsoleMode('STANDARD'), 'standard');
  assert.equal(parseConsoleMode('unknown'), 'standard');
  assert.equal(parseConsoleMode('lab'), 'lab');
  assert.equal(parseConsoleMode('  LAB  '), 'lab');
  assert.equal(parseConsoleMode('experimental'), 'lab');
  assert.equal(parseConsoleMode('Experimental'), 'lab');
  assert.equal(parseConsoleMode('full'), 'lab');
  assert.equal(parseConsoleMode(' FULL '), 'lab');
});

test('readStoredConsoleMode 与 writeStoredConsoleMode 支持持久化且容忍存储异常', () => {
  assert.equal(readStoredConsoleMode(undefined), 'standard');
  assert.doesNotThrow(() => writeStoredConsoleMode(undefined, 'lab'));

  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value)
  };
  assert.equal(readStoredConsoleMode(storage), 'standard');

  writeStoredConsoleMode(storage, 'lab');
  assert.equal(store.get(CONSOLE_MODE_KEY), 'lab');
  assert.equal(readStoredConsoleMode(storage), 'lab');

  writeStoredConsoleMode(storage, 'standard');
  assert.equal(store.get(CONSOLE_MODE_KEY), 'standard');
  assert.equal(readStoredConsoleMode(storage), 'standard');

  const brokenStorage = {
    getItem: () => {
      throw new Error('SecurityError');
    },
    setItem: () => {
      throw new Error('QuotaExceededError');
    }
  };
  assert.equal(readStoredConsoleMode(brokenStorage), DEFAULT_CONSOLE_MODE);
  assert.doesNotThrow(() => writeStoredConsoleMode(brokenStorage, 'lab'));
});

test('isLabMode 与 nextConsoleMode 在 standard 和 lab 之间切换', () => {
  assert.equal(isLabMode('standard'), false);
  assert.equal(isLabMode('lab'), true);
  assert.equal(nextConsoleMode('standard'), 'lab');
  assert.equal(nextConsoleMode('lab'), 'standard');
});

test('standard 模式隐藏实验与重型导航入口，切到 lab 后立即恢复并持久化 [AC:edition-profile-standard-lab#AC-2]', () => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value)
  };

  const initialMode = readStoredConsoleMode(storage);
  assert.equal(initialMode, 'standard');
  assert.deepEqual([...SECTION_IDS], ['bot', 'chat', 'agents', 'tasks', 'knowledge', 'settings']);

  assert.equal(visibleSettingsCategories(initialMode).includes('experimental'), false);
  assert.equal(visibleOpsPanes(initialMode).includes('factory'), false);
  assert.deepEqual([...visibleOpsPanes(initialMode)], ['trajectory', 'health']);
  assert.equal(visibleSubPages('agents', initialMode).includes('teams'), false);
  assert.equal(visibleSubPages('tasks', initialMode).includes('runs'), false);
  assert.equal(visibleSubPages('settings', initialMode).includes('experimental'), false);

  assert.deepEqual([...visibleSubPages('knowledge', initialMode)], [
    'memory',
    'collections',
    'pages',
    'ingestion',
    'bridge'
  ]);
  assert.deepEqual([...visibleSubPages('bot', initialMode)], []);
  assert.deepEqual([...visibleSubPages('chat', initialMode)], []);

  const toggledMode = nextConsoleMode(initialMode);
  writeStoredConsoleMode(storage, toggledMode);
  const reloadedMode = readStoredConsoleMode(storage);
  assert.equal(reloadedMode, 'lab');
  assert.equal(isLabMode(reloadedMode), true);

  assert.deepEqual([...visibleSettingsCategories(reloadedMode)], [...SUB_PAGES.settings]);
  assert.deepEqual([...visibleOpsPanes(reloadedMode)], [...OPS_PANES]);
  assert.equal(visibleSubPages('agents', reloadedMode).includes('teams'), true);
  assert.equal(visibleSubPages('tasks', reloadedMode).includes('runs'), true);
  assert.equal(visibleSubPages('settings', reloadedMode).includes('experimental'), true);
});

test('standard 模式默认隐藏实验设置项，搜索穿透 tier 与 advanced 并可识别 lab-only 条目 [AC:edition-profile-standard-lab#AC-3]', () => {
  const catalog: readonly SearchableSettingsEntry[] = [
    { id: 'lang', title: '语言', haystack: '语言 language 界面语言', tier: 'standard' },
    { id: 'sandbox', title: '命令沙箱', haystack: '命令沙箱 sandbox 安全', advanced: true },
    { id: 'jev', title: 'Jev 评估', haystack: 'Jev 评估 eval benchmark', advanced: true, tier: 'lab' },
    { id: 'langfuse', title: 'Langfuse 追踪', haystack: 'Langfuse tracing 可观测性', tier: 'lab' },
    { id: 'dynamic-tools', title: '动态工具', haystack: '动态工具 dynamic tools', advanced: true, tier: 'lab' },
    { id: 'discovery', title: '能力发现', haystack: '能力发现 discovery probe', tier: 'lab' }
  ];

  assert.deepEqual(
    filterSettingsEntries(catalog, '', false, 'standard').map((e) => e.id),
    ['lang']
  );
  assert.deepEqual(
    filterSettingsEntries(catalog, '', true, 'standard').map((e) => e.id),
    ['lang', 'sandbox']
  );

  for (const [query, expectedId] of [
    ['Jev', 'jev'],
    ['Langfuse', 'langfuse'],
    ['动态工具', 'dynamic-tools'],
    ['能力发现', 'discovery']
  ] as const) {
    const hits = filterSettingsEntries(catalog, query, false, 'standard');
    assert.deepEqual(
      hits.map((e) => e.id),
      [expectedId]
    );
    assert.equal(isLabTierEntry(hits[0]), true);
  }

  assert.equal(isLabTierEntry(catalog[0]), false);
  assert.equal(isLabTierEntry(catalog[1]), false);
});

test('外壳切换入口、导航裁剪接线与中英文双语文案契约一致 [AC:edition-profile-standard-lab#AC-2] [AC:edition-profile-standard-lab#AC-3]', () => {
  const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

  const uiIndex = read('../components/ui/index.ts');
  const hookSrc = read('../components/ui/useConsoleMode.ts');
  const editionCard = read('../components/EditionModeCard.tsx');
  const labShell = read('../components/shell/LabShell.tsx');
  const toolbar = read('../components/shell/ShellToolbar.tsx');
  const ops = read('../components/sections/ops/OpsSection.tsx');
  const agents = read('../components/sections/agents/AgentsSection.tsx');
  const tasks = read('../components/sections/tasks/TasksSection.tsx');

  assert.match(uiIndex, /export \{ useConsoleMode \} from '\.\/useConsoleMode'/);
  assert.match(hookSrc, /EDITION_PROFILE_ENDPOINT/);
  assert.match(hookSrc, /method:\s*'PATCH'/);
  assert.match(hookSrc, /CONSOLE_MODE_CHANGED_EVENT/);
  assert.match(hookSrc, /flushConsoleModePreference/);
  assert.match(hookSrc, /createPreferenceSync/);
  assert.match(hookSrc, /acknowledgePreferences/);
  assert.match(hookSrc, /Promise\.allSettled/);
  assert.match(hookSrc, /readonly \[ConsoleMode,\s*\(next:\s*ConsoleMode\)\s*=>\s*Promise<void>\]/);
  assert.match(hookSrc, /useCallback\(async\s*\(next:\s*ConsoleMode\):\s*Promise<void>/);

  assert.match(editionCard, /await setMode\(next\)/);
  assert.doesNotMatch(editionCard, /saveModePreference/);

  assert.match(labShell, /export function ConsoleModeToggle/);
  assert.match(labShell, /<ConsoleModeToggle \/>/);
  assert.match(labShell, /t\('consoleMode\.label'\)/);
  assert.match(labShell, /t\('consoleMode\.standard'\)/);
  assert.match(labShell, /t\('consoleMode\.lab'\)/);
  assert.doesNotMatch(labShell, />(精简版|实验版|Standard|Lab)</);

  assert.match(toolbar, /isLabMode\(mode\)/);
  assert.match(ops, /visibleOpsPanes\(mode\)/);
  assert.match(agents, /visibleSubPages\('agents',\s*mode\)/);
  assert.match(tasks, /visibleSubPages\('tasks',\s*mode\)/);

  const CJK = /[\u3400-\u9fff\uff00-\uffef]/;
  const collectLeaves = (value: unknown, prefix = ''): Array<[string, string]> => {
    if (typeof value === 'string') return [[prefix, value]];
    if (value === null || typeof value !== 'object') return [];
    return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) =>
      collectLeaves(v, prefix ? `${prefix}.${k}` : k)
    );
  };

  for (const ns of ['consoleMode', 'behaviorPresets', 'editionMode'] as const) {
    const zhLeaves = collectLeaves(zh[ns]);
    const enLeaves = collectLeaves(en[ns]);
    assert.ok(zhLeaves.length > 0, `${ns} zh leaves non-empty`);
    assert.deepEqual(
      enLeaves.map(([k]) => k).sort(),
      zhLeaves.map(([k]) => k).sort()
    );
    for (const [k, v] of zhLeaves) assert.ok(v.trim().length > 0, `zh.${ns}.${k} non-empty`);
    for (const [k, v] of enLeaves) {
      assert.ok(v.trim().length > 0, `en.${ns}.${k} non-empty`);
      assert.equal(CJK.test(v), false, `en.${ns}.${k} contains CJK: ${v}`);
    }
  }
});
