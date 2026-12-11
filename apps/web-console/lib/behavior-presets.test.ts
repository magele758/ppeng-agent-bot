import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BEHAVIOR_PRESET_IDS,
  behaviorPresetUpdates,
  matchBehaviorPreset,
  type BehaviorSettingsSnapshot
} from './behavior-presets.ts';

test('三档预设只写入 Daemon 支持的行为设置，保留本机操作权限 [AC:edition-profile-standard-lab#AC-2]', () => {
  assert.deepEqual(BEHAVIOR_PRESET_IDS, ['steady', 'frugal', 'explore']);
  for (const id of BEHAVIOR_PRESET_IDS) {
    const updates = behaviorPresetUpdates(id);
    assert.deepEqual(updates.map(({ path, patch }) => [path, Object.keys(patch).sort()]), [
      ['/api/thinking-effort/settings', ['level']],
      ['/api/skills/settings', ['disclosureMode']],
      ['/api/compact/settings', ['enabled', 'keepRecent', 'policy']],
      ['/api/session-recap/settings', ['active', 'enabled']],
      ['/api/input-suggestion/settings', ['enabled']],
      ['/api/loop/settings', ['repeatGuard']]
    ]);
    const [thinking, skills, compact, recap, suggestion, loop] = updates.map(({ patch }) => patch as Record<string, unknown>);
    assert.ok(typeof thinking.level === 'string' && ['off', 'low', 'medium', 'high'].includes(thinking.level));
    assert.ok(typeof skills.disclosureMode === 'string' && ['shortlist', 'lazy', 'full'].includes(skills.disclosureMode));
    const { policy, keepRecent } = compact;
    assert.ok(typeof policy === 'string' && ['keep_recent', 'after_any_assistant', 'after_text_assistant'].includes(policy));
    assert.ok(typeof keepRecent === 'number' && Number.isInteger(keepRecent) && keepRecent >= 0 && keepRecent <= 50);
    assert.equal(typeof compact.enabled, 'boolean');
    assert.equal(typeof recap.active, 'boolean');
    assert.equal(typeof recap.enabled, 'boolean');
    assert.equal(typeof suggestion.enabled, 'boolean');
    assert.ok(typeof loop.repeatGuard === 'string' && ['weak', 'all', 'off'].includes(loop.repeatGuard));
    if (id === 'frugal') {
      assert.equal(recap.active, true, 'manual recap stays available');
      assert.equal(recap.enabled, false);
      assert.equal(suggestion.enabled, false);
    }
  }
});

test('按生效参数识别当前预设，手动调整、加载不全或部分保存时显示为未匹配', () => {
  const configById = Object.fromEntries(BEHAVIOR_PRESET_IDS.map((id) => [
    id,
    Object.fromEntries(behaviorPresetUpdates(id).map(({ setting, patch }) => [
      setting,
      { ...patch, source: 'ui', updatedAt: '2026-12-11T00:00:00.000Z' }
    ])) as BehaviorSettingsSnapshot
  ]));

  for (const id of BEHAVIOR_PRESET_IDS) assert.equal(matchBehaviorPreset(configById[id]), id);

  assert.equal(matchBehaviorPreset({ ...configById.steady, compact: null }), null);
  assert.equal(matchBehaviorPreset({ ...configById.steady, compact: configById.frugal.compact }), null);
  assert.equal(matchBehaviorPreset({ ...configById.steady, loop: { repeatGuard: 'off' } }), null);
  assert.equal(matchBehaviorPreset({}), null);
});
