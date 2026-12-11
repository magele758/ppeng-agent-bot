import test from 'node:test';
import assert from 'node:assert/strict';
import {
  filterSettingsEntries,
  isEntryVisibleInMode,
  isLabTierEntry,
  matchesQuery,
  type SearchableSettingsEntry
} from './settings-search.ts';
import { readStoredAdvanced, writeStoredAdvanced } from './advanced-mode.ts';

const entries = [
  { id: 'lang', haystack: '语言 language 界面语言' },
  { id: 'sandbox', haystack: '沙箱 sandbox 安全' },
  { id: 'jev', haystack: 'Jev 评估 eval', advanced: true }
];

test('默认只显示常用项，开启高级后显示全部 [AC:console-settings#AC-1]', () => {
  assert.deepEqual(filterSettingsEntries(entries, '', false).map((e) => e.id), ['lang', 'sandbox']);
  assert.deepEqual(filterSettingsEntries(entries, '', true).map((e) => e.id), ['lang', 'sandbox', 'jev']);
});

test('搜索只保留匹配项，且命中的高级项自动出现 [AC:console-settings#AC-2]', () => {
  assert.deepEqual(filterSettingsEntries(entries, 'sandbox', false).map((e) => e.id), ['sandbox']);
  assert.deepEqual(filterSettingsEntries(entries, 'EVAL', false).map((e) => e.id), ['jev']);
  assert.deepEqual(filterSettingsEntries(entries, '语言 language', false).map((e) => e.id), ['lang']);
});

test('无匹配返回空列表 [AC:console-settings#AC-3]', () => {
  assert.deepEqual(filterSettingsEntries(entries, 'zzz-none', true), []);
  assert.equal(matchesQuery('abc', ''), true);
});

test('高级开关偏好可持久化与读取 [AC:console-settings#AC-4]', () => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v)
  };
  assert.equal(readStoredAdvanced(storage), false);
  writeStoredAdvanced(storage, true);
  assert.equal(readStoredAdvanced(storage), true);
  writeStoredAdvanced(storage, false);
  assert.equal(readStoredAdvanced(storage), false);
});

test('标题命中的条目排在仅关键词命中的前面 [AC:settings-models-onboarding#AC-6]', () => {
  const ranked = [
    { id: 'a', title: '沙箱', haystack: '沙箱 sandbox 语言' },
    { id: 'b', title: '语言', haystack: '语言 language' },
    { id: 'c', title: '主题', haystack: '主题 theme 语言设置' }
  ];
  assert.deepEqual(filterSettingsEntries(ranked, '语言', false).map((e) => e.id), ['b', 'a', 'c']);
});

test('tier 与 consoleMode 控制实验项可见性，consoleMode 默认回退 lab', () => {
  const tiered: readonly SearchableSettingsEntry[] = [
    { id: 'lang', haystack: '语言 language', tier: 'standard' },
    { id: 'sandbox', haystack: '沙箱 sandbox', advanced: true },
    { id: 'langfuse', haystack: 'Langfuse 追踪', tier: 'lab' },
    { id: 'jev', haystack: 'Jev 评估', advanced: true, tier: 'lab' }
  ];

  assert.equal(isLabTierEntry(tiered[0]), false);
  assert.equal(isLabTierEntry(tiered[1]), false);
  assert.equal(isLabTierEntry(tiered[2]), true);
  assert.equal(isLabTierEntry(tiered[3]), true);

  assert.equal(isEntryVisibleInMode(tiered[2], true), true);
  assert.equal(isEntryVisibleInMode(tiered[2], true, 'standard'), false);
  assert.equal(isEntryVisibleInMode(tiered[3], true, 'standard'), false);
  assert.equal(isEntryVisibleInMode(tiered[1], true, 'standard'), true);
  assert.equal(isEntryVisibleInMode(tiered[1], false, 'standard'), false);

  assert.deepEqual(
    filterSettingsEntries(tiered, '', false).map((e) => e.id),
    ['lang', 'langfuse']
  );
  assert.deepEqual(
    filterSettingsEntries(tiered, '', true).map((e) => e.id),
    ['lang', 'sandbox', 'langfuse', 'jev']
  );
  assert.deepEqual(
    filterSettingsEntries(tiered, '', true, 'standard').map((e) => e.id),
    ['lang', 'sandbox']
  );
  assert.deepEqual(
    filterSettingsEntries(tiered, '   ', true, 'standard').map((e) => e.id),
    ['lang', 'sandbox']
  );
});

test('standard 模式下非空搜索穿透 tier=lab 与 advanced=true 并保留标题优先排序 [AC:edition-profile-standard-lab#AC-3]', () => {
  const tiered: readonly SearchableSettingsEntry[] = [
    { id: 'obs-doc', title: '日志导出', haystack: '日志导出 langfuse 指南', tier: 'standard' },
    { id: 'langfuse', title: 'Langfuse', haystack: 'Langfuse tracing 可观测性', tier: 'lab' },
    { id: 'jev', title: 'Jev', haystack: 'Jev eval 评估', advanced: true, tier: 'lab' },
    { id: 'discovery', title: '能力发现', haystack: '能力发现 discovery 动态工具', tier: 'lab' }
  ];

  const langfuseHits = filterSettingsEntries(tiered, 'langfuse', false, 'standard');
  assert.deepEqual(
    langfuseHits.map((e) => e.id),
    ['langfuse', 'obs-doc']
  );
  assert.equal(isLabTierEntry(langfuseHits[0]), true);

  const jevHits = filterSettingsEntries(tiered, 'jev', false, 'standard');
  assert.deepEqual(
    jevHits.map((e) => e.id),
    ['jev']
  );
  assert.equal(isLabTierEntry(jevHits[0]), true);

  const discoveryHits = filterSettingsEntries(tiered, '动态工具', false, 'standard');
  assert.deepEqual(
    discoveryHits.map((e) => e.id),
    ['discovery']
  );
  assert.equal(isLabTierEntry(discoveryHits[0]), true);
});
