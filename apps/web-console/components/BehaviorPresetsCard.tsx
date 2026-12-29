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

async function writePreset(resources: PresetResources, id: BehaviorPresetId): Promise<{ ok: number; failed: number }> {
  const results = await Promise.allSettled(behaviorPresetUpdates(id).map(({ setting, patch }) =>
    resources[setting].save(patch)
  ));
  const ok = results.filter((result) => result.status === 'fulfilled' && result.value).length;
  const failed = results.length - ok;
  if (failed > 0) await reloadPresetResources(resources);
  return { ok, failed };
}

// A category change can remount the card while requests from the previous instance are pending.
let presetSaveQueue = Promise.resolve();

function savePreset(resources: PresetResources, id: BehaviorPresetId) {
  const outcome = presetSaveQueue.then(() => writePreset(resources, id));
  presetSaveQueue = outcome.then(() => undefined, () => undefined);
  return outcome;
}

function CustomPresetNotice({ show }: { show: boolean }) {
  const { t } = useI18n();
  if (!show) return null;
  return (
    <p className="muted" data-testid="behavior-preset-custom" style={{ margin: '0 0 8px' }}>
      <strong>{t('behaviorPresets.custom')}</strong> · {t('behaviorPresets.customHint')}
    </p>
  );
}

function presetButtonStyle(active: boolean) {
  const base = {
    display: 'flex', flexDirection: 'column' as const, justifyContent: 'start', alignItems: 'start',
    gap: 6, padding: '12px 14px', height: '100%', textAlign: 'start' as const, whiteSpace: 'normal' as const,
    lineHeight: 1.45
  };
  if (active) return base;
  return {
    ...base,
    background: 'var(--ui-home-surface, var(--color-surface-base))',
    color: 'var(--ui-home-text, var(--color-text-primary))',
    border: '1px solid var(--ui-home-line-strong, var(--color-border-strong))'
  };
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
      style={presetButtonStyle(active)}
    >
      <strong style={{ fontWeight: 600 }}>{t(`behaviorPresets.${id}.name`)}</strong>
      <span style={{ fontWeight: 400, opacity: 0.9 }}>{t(`behaviorPresets.${id}.tagline`)}</span>
      {active ? <small style={{ fontWeight: 500, opacity: 0.85 }}>{t('behaviorPresets.active')}</small> : null}
    </button>
  );
}

function presetSaveStatus(
  outcome: { ok: number; failed: number },
  id: BehaviorPresetId,
  t: ReturnType<typeof useI18n>['t']
): SettingsStatus {
  if (outcome.failed === 0) return { kind: 'ok', text: t('behaviorPresets.applied', { name: t(`behaviorPresets.${id}.name`) }) };
  if (outcome.ok > 0) return { kind: 'err', text: t('behaviorPresets.partialFailed', { ok: outcome.ok, failed: outcome.failed }) };
  return { kind: 'err', text: t('behaviorPresets.saveFailed') };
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
    try {
      const outcome = await savePreset(resources, id);
      setStatus(presetSaveStatus(outcome, id, t));
    } catch {
      setStatus({ kind: 'err', text: t('behaviorPresets.saveFailed') });
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsGroup id="card-behavior-presets" title={t('behaviorPresets.title')} description={t('behaviorPresets.desc')}>
      <LoadGate ready={states.every((resource) => resource.settings !== null)} error={error} onRetry={() => void reloadPresetResources(resources)}>
        <CustomPresetNotice show={active === null} />
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 12rem), 1fr))', gap: 10 }}>
          {BEHAVIOR_PRESET_IDS.map((id) => (
            <PresetButton key={id} id={id} active={id === active} busy={busy} onApply={apply} />
          ))}
        </div>
        <StatusLine status={status} />
      </LoadGate>
    </SettingsGroup>
  );
}
