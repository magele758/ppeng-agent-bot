import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_LOCATION,
  OPS_PANES,
  SECTION_IDS,
  SUB_PAGES,
  canonicalOpsHash,
  formatHash,
  parseHash,
  visibleOpsPanes,
  visibleSettingsCategories,
  visibleSubPages
} from './nav.ts';
import { parseRailCollapsed } from './rail-collapsed.ts';

test('空 hash 与非法 hash 回落到 Bot [AC:console-navigation#AC-1]', () => {
  assert.deepEqual(parseHash(''), DEFAULT_LOCATION);
  assert.deepEqual(parseHash('#/nope'), DEFAULT_LOCATION);
  assert.deepEqual(parseHash('#/nope/ops'), DEFAULT_LOCATION);
});

test('一级导航为 Bot、对话、其余页，不含运维 [AC:console-navigation#AC-1]', () => {
  assert.deepEqual([...SECTION_IDS], ['bot', 'chat', 'agents', 'tasks', 'knowledge', 'settings']);
  assert.equal((SECTION_IDS as readonly string[]).includes('ops'), false);
  assert.equal(SUB_PAGES.settings.includes('ops'), true);
  assert.ok(SECTION_IDS.indexOf('bot') < SECTION_IDS.indexOf('chat'));
});

test('导航没有 Evolution 入口 [AC:ops-console#AC-9]', () => {
  assert.equal((SECTION_IDS as readonly string[]).includes('evolution'), false);
  for (const subs of Object.values(SUB_PAGES)) {
    assert.equal((subs as readonly string[]).includes('evolution'), false);
  }
});

test('hash 可解析为 section 与子页，往返一致 [AC:console-navigation#AC-2]', () => {
  assert.deepEqual(parseHash('#/settings/ops/health'), { section: 'settings', sub: 'ops', pane: 'health' });
  assert.equal(formatHash({ section: 'settings', sub: 'ops', pane: 'health' }), '#/settings/ops/health');
  assert.deepEqual(parseHash('#/bot'), { section: 'bot', sub: null, pane: null });
  assert.equal(formatHash({ section: 'bot', sub: null }), '#/bot');
  for (const section of SECTION_IDS) {
    for (const sub of SUB_PAGES[section]) {
      const pane = section === 'settings' && sub === 'ops' ? 'trajectory' : null;
      const loc = { section, sub, pane };
      assert.deepEqual(parseHash(formatHash(loc)), loc);
    }
  }
});

test('缺省或非法子页取该 section 的第一个子页 [AC:console-navigation#AC-2]', () => {
  assert.deepEqual(parseHash('#/settings'), { section: 'settings', sub: 'general', pane: null });
  assert.deepEqual(parseHash('#/tasks/bogus'), { section: 'tasks', sub: 'queue', pane: null });
  assert.deepEqual(parseHash('#/chat/whatever'), { section: 'chat', sub: null, pane: null });
});

test('旧运维地址落到设置中的同一页 [AC:console-navigation#AC-2] [AC:console-navigation#AC-3]', () => {
  assert.deepEqual(parseHash('#/ops'), { section: 'settings', sub: 'ops', pane: 'trajectory' });
  assert.deepEqual(parseHash('#/ops/health'), { section: 'settings', sub: 'ops', pane: 'health' });
  assert.deepEqual(parseHash('#/ops/trajectory'), { section: 'settings', sub: 'ops', pane: 'trajectory' });
  assert.equal(canonicalOpsHash('#/ops/health'), '#/settings/ops/health');
  assert.equal(canonicalOpsHash('#/ops'), '#/settings/ops/trajectory');
  assert.equal(canonicalOpsHash('#/settings/ops'), '#/settings/ops/trajectory');
  assert.equal(canonicalOpsHash('#/settings/ops/health'), null);
  assert.equal(canonicalOpsHash('#/chat'), null);
});

test('侧栏折叠偏好只认已保存的真值', () => {
  assert.equal(parseRailCollapsed(null), false);
  assert.equal(parseRailCollapsed(''), false);
  assert.equal(parseRailCollapsed('0'), false);
  assert.equal(parseRailCollapsed('1'), true);
  assert.equal(parseRailCollapsed('true'), true);
  assert.equal(parseRailCollapsed('false'), false);
});

test('single host opens Bot by default and retains explicit conversation routes [AC:single-host-bot-completion#AC-4]',()=>{
 assert.equal(parseHash('').section,'bot');
 assert.equal(parseHash('#/invalid').section,'bot');
 assert.equal(parseHash('#/chat').section,'chat');
 assert.equal(parseHash('#/settings/models').section,'settings');
});

test('visibleSettingsCategories 与 visibleOpsPanes 按 standard 与 lab 模式过滤', () => {
  assert.deepEqual([...visibleSettingsCategories('standard')], [
    'general',
    'models',
    'behavior',
    'safety',
    'tools',
    'integrations',
    'ops'
  ]);
  assert.deepEqual([...visibleSettingsCategories('lab')], [...SUB_PAGES.settings]);
  assert.deepEqual([...visibleOpsPanes('standard')], ['trajectory', 'health']);
  assert.deepEqual([...visibleOpsPanes('lab')], [...OPS_PANES]);
});

test('visibleSubPages 在 standard 隐藏 teams/runs/experimental 并保留其余分组，deep link 仍可解析', () => {
  assert.deepEqual([...visibleSubPages('agents', 'standard')], ['bots', 'agents', 'skills']);
  assert.deepEqual([...visibleSubPages('tasks', 'standard')], ['queue', 'bots', 'flows', 'inbox']);
  assert.deepEqual([...visibleSubPages('settings', 'standard')], [
    'general',
    'models',
    'behavior',
    'safety',
    'tools',
    'integrations',
    'ops'
  ]);
  assert.deepEqual([...visibleSubPages('knowledge', 'standard')], [...SUB_PAGES.knowledge]);
  assert.deepEqual([...visibleSubPages('bot', 'standard')], []);
  assert.deepEqual([...visibleSubPages('chat', 'standard')], []);

  for (const section of SECTION_IDS) {
    assert.deepEqual([...visibleSubPages(section, 'lab')], [...SUB_PAGES[section]]);
  }

  assert.deepEqual(parseHash('#/settings/experimental'), {
    section: 'settings',
    sub: 'experimental',
    pane: null
  });
  assert.deepEqual(parseHash('#/settings/ops/factory'), {
    section: 'settings',
    sub: 'ops',
    pane: 'factory'
  });
  assert.deepEqual(parseHash('#/ops/factory'), {
    section: 'settings',
    sub: 'ops',
    pane: 'factory'
  });
  assert.deepEqual(parseHash('#/agents/teams'), {
    section: 'agents',
    sub: 'teams',
    pane: null
  });
  assert.deepEqual(parseHash('#/tasks/runs'), {
    section: 'tasks',
    sub: 'runs',
    pane: null
  });
});

test('#/knowledge/bridge 解析往返一致且在 standard 与 lab 模式均可见 [AC:stage-a-web-console-ui#AC-2]', () => {
  const expected = { section: 'knowledge' as const, sub: 'bridge', pane: null };
  assert.deepEqual(parseHash('#/knowledge/bridge'), expected);
  assert.equal(formatHash(expected), '#/knowledge/bridge');
  assert.equal(visibleSubPages('knowledge', 'standard').includes('bridge'), true);
  assert.equal(visibleSubPages('knowledge', 'lab').includes('bridge'), true);
});
