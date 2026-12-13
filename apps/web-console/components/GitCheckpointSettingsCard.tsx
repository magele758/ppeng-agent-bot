'use client';

import { useI18n, type MessageKey } from '@/lib/i18n';
import {
  DEFAULT_GIT_CHECKPOINT_SETTINGS,
  gitCheckpointRetentionOptions,
  type GitCheckpointSettings,
} from '@/lib/git-checkpoints';
import { SettingsGroup } from './ui';
import { LoadGate, SelectField, StatusLine, ToggleField } from './sections/settings/categories/kit/fields';
import { useSettingsResource, type SettingsResource } from './sections/settings/categories/kit/settings-store';

const PATH = '/api/git-checkpoints/settings';
type Resource = SettingsResource<GitCheckpointSettings, unknown>;
type Label = (path: string) => string;

function onOffKey(on: boolean): MessageKey {
  return on ? 'settingsEntries.common.on' : 'settingsEntries.common.off';
}

function childDisabled(busy: boolean, enabled: boolean): boolean {
  return busy || !enabled;
}

function EnabledRow({ settings, resource, label }: { settings: GitCheckpointSettings; resource: Resource; label: Label }) {
  const { t } = useI18n();
  const fallback = DEFAULT_GIT_CHECKPOINT_SETTINGS.enabled;
  return (
    <ToggleField
      id="field-gitCheckpoints-enabled"
      label={label('fields.enabled.label')}
      hint={label('fields.enabled.hint')}
      defaultText={t(onOffKey(fallback))}
      isDefault={settings.enabled === fallback}
      onRestore={() => void resource.save({ enabled: fallback })}
      checked={settings.enabled}
      disabled={resource.busy}
      onChange={(next) => void resource.save({ enabled: next })}
    />
  );
}

function RewindRow({ settings, resource, label }: { settings: GitCheckpointSettings; resource: Resource; label: Label }) {
  const { t } = useI18n();
  const fallback = DEFAULT_GIT_CHECKPOINT_SETTINGS.capturePreRewindSnapshot;
  return (
    <ToggleField
      id="field-gitCheckpoints-capturePreRewindSnapshot"
      label={label('fields.capturePreRewindSnapshot.label')}
      hint={label('fields.capturePreRewindSnapshot.hint')}
      defaultText={t(onOffKey(fallback))}
      isDefault={settings.capturePreRewindSnapshot === fallback}
      onRestore={() => void resource.save({ capturePreRewindSnapshot: fallback })}
      checked={settings.capturePreRewindSnapshot}
      disabled={childDisabled(resource.busy, settings.enabled)}
      onChange={(next) => void resource.save({ capturePreRewindSnapshot: next })}
    />
  );
}

function RetentionRow({ settings, resource, label }: { settings: GitCheckpointSettings; resource: Resource; label: Label }) {
  const fallback = DEFAULT_GIT_CHECKPOINT_SETTINGS.maxCheckpointsPerSession;
  return (
    <SelectField
      id="field-gitCheckpoints-maxCheckpointsPerSession"
      label={label('fields.maxCheckpointsPerSession.label')}
      hint={label('fields.maxCheckpointsPerSession.hint')}
      defaultText={String(fallback)}
      isDefault={settings.maxCheckpointsPerSession === fallback}
      onRestore={() => void resource.save({ maxCheckpointsPerSession: fallback })}
      value={String(settings.maxCheckpointsPerSession)}
      options={gitCheckpointRetentionOptions(settings.maxCheckpointsPerSession)}
      disabled={childDisabled(resource.busy, settings.enabled)}
      onChange={(next) => void resource.save({ maxCheckpointsPerSession: Number(next) })}
    />
  );
}

function Rows({ settings, resource, label }: { settings: GitCheckpointSettings; resource: Resource; label: Label }) {
  return (
    <>
      <EnabledRow settings={settings} resource={resource} label={label} />
      <RewindRow settings={settings} resource={resource} label={label} />
      <RetentionRow settings={settings} resource={resource} label={label} />
      <StatusLine status={resource.status} />
    </>
  );
}

export function GitCheckpointSettingsCard() {
  const { t } = useI18n();
  const resource = useSettingsResource<GitCheckpointSettings, unknown>(PATH);
  const label: Label = (path) => t(`settingsEntries.gitCheckpoints.${path}` as MessageKey);
  const settings = resource.settings;
  return (
    <SettingsGroup id="card-git-checkpoints" title={label('title')} description={label('desc')}>
      <LoadGate ready={settings !== null} error={resource.loadError} onRetry={() => void resource.reload()}>
        {settings ? <Rows settings={settings} resource={resource} label={label} /> : null}
      </LoadGate>
    </SettingsGroup>
  );
}
