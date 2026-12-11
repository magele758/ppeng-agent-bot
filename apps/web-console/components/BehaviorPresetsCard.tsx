'use client';

import { useState } from 'react';
import {
  BEHAVIOR_PRESET_IDS,
  BEHAVIOR_SETTING_PATHS,
  behaviorPresetUpdates,
  matchBehaviorPreset,
  type BehaviorPresetId,
  type BehaviorSetting
} from '@/lib/behavior-presets';
import { useI18n } from '@/lib/i18n';
import { LoadGate, StatusLine } from './sections/settings/categories/kit/fields';
import { useSettingsResource, type SettingsResource, type SettingsStatus } from './sections/settings/categories/kit/settings-store';
import { SettingsGroup } from './ui';

type Fields = Record<string, unknown>;
type PresetResources = Record<BehaviorSetting, SettingsResource<Fields, Fields>>;

function usePresetResources(): PresetResources {
  return {
    thinkingEffort: useSettingsResource<Fields, Fields>(BEHAVIOR_SETTING_PATHS.thinkingEffort),
    skills: useSettingsResource<Fields, Fields>(BEHAVIOR_SETTING_PATHS.skills),
    compact: useSettingsResource<Fields, Fields>(BEHAVIOR_SETTING_PATHS.compact),
    sessionRecap: useSettingsResource<Fields, Fields>(BEHAVIOR_SETTING_PATHS.sessionRecap),
    inputSuggestion: useSettingsResource<Fields, Fields>(BEHAVIOR_SETTING_PATHS.inputSuggestion),
    loop: useSettingsResource<Fields, Fields>(BEHAVIOR_SETTING_PATHS.loop)
  };
}

function activePreset(resources: PresetResources) {
  return matchBehaviorPreset(Object.fromEntries(Object.entries(resources).map(([setting, state]) => [
    setting,
    { ...state.settings, ...state.effective }
  ])));
}

function reloadPresetResources(resources: PresetResources) {
  return Promise.all(Object.values(resources).map((resource) => resource.reload()));
}

async function writePreset(resources: PresetResources, id: BehaviorPresetId): Promise<boolean> {
  const results = await Promise.allSettled(behaviorPresetUpdates(id).map(({ setting, patch }) =>
    resources[setting].save(patch)
  ));
  const saved = results.every((result) => result.status === 'fulfilled' && result.value);
  if (!saved) await reloadPresetResources(resources);
  return saved;
}

// A category change can remount the card while requests from the previous instance are pending.
let presetSaveQueue = Promise.resolve();

function savePreset(resources: PresetResources, id: BehaviorPresetId) {
  const saved = presetSaveQueue.then(() => writePreset(resources, id));
  presetSaveQueue = saved.then(() => undefined, () => undefined);
  return saved;
}

function PresetButton({ id, active, busy, onApply }: {
  id: BehaviorPresetId;
  active: boolean;
  busy: boolean;
  onApply: (id: BehaviorPresetId) => void;
}) {
  const { t } = useI18n();

  return (
    <button
      type="button"
      className={active ? 'btn btn-primary' : 'btn'}
      aria-pressed={active}
      disabled={busy}
      onClick={() => onApply(id)}
      style={{
        display: 'flex', flexDirection: 'column', justifyContent: 'start', alignItems: 'start',
        gap: 6, padding: 12, height: '100%', textAlign: 'start', whiteSpace: 'normal'
      }}
    >
      <strong>{t(`behaviorPresets.${id}.name`)}</strong>
      <span>{t(`behaviorPresets.${id}.tagline`)}</span>
      {active ? <small>{t('behaviorPresets.active')}</small> : null}
    </button>
  );
}

export function BehaviorPresetsCard() {
  const { t } = useI18n();
  const resources = usePresetResources();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<SettingsStatus>(null);
  const active = activePreset(resources);
  const states = Object.values(resources);
  const error = states.find((resource) => resource.loadError)?.loadError ?? null;

  const apply = async (id: BehaviorPresetId) => {
    setBusy(true);
    setStatus({ kind: 'ok', text: t('behaviorPresets.applying') });
    const failed: SettingsStatus = { kind: 'err', text: t('behaviorPresets.saveFailed') };
    try {
      const saved = await savePreset(resources, id);
      setStatus(saved ? { kind: 'ok', text: t('behaviorPresets.applied', { name: t(`behaviorPresets.${id}.name`) }) } : failed);
    } catch {
      setStatus(failed);
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsGroup id="card-behavior-presets" title={t('behaviorPresets.title')} description={t('behaviorPresets.desc')}>
      <LoadGate ready={states.every((resource) => resource.settings !== null)} error={error} onRetry={() => void reloadPresetResources(resources)}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 10rem), 1fr))', gap: 8 }}>
          {BEHAVIOR_PRESET_IDS.map((id) => (
            <PresetButton key={id} id={id} active={id === active} busy={busy} onApply={apply} />
          ))}
        </div>
        <StatusLine status={status} />
      </LoadGate>
    </SettingsGroup>
  );
}
