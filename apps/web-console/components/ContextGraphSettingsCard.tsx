'use client';

import { useState } from 'react';
import { api } from '@/lib/api';
import { useI18n, type MessageKey } from '@/lib/i18n';
import {
  DEFAULT_CONTEXT_GRAPH_SETTINGS,
  contextGraphConnectionFromHealth,
  contextGraphConnectionOf,
  contextGraphConnectionState,
  contextGraphHealthState,
  contextGraphHealthVars,
  contextGraphRecallCharOptions,
  contextGraphTimeoutOptions,
  type ContextGraphConnectionInfo,
  type ContextGraphHealthStatus,
  type ContextGraphMeta,
  type ContextGraphSettings,
  type ContextGraphSelectKey,
  type ContextGraphToggleKey,
} from '@/lib/context-graph';
import { SettingsGroup } from './ui';
import { LoadGate, SelectField, StatusLine, ToggleField } from './sections/settings/categories/kit/fields';
import { useSettingsResource, type SettingsResource } from './sections/settings/categories/kit/settings-store';

const PATH = '/api/context-graph/settings';
const HEALTH_PATH = '/api/context-graph/health';
const SUB_TOGGLES: ContextGraphToggleKey[] = ['botPruneIngest', 'botTurnRecall', 'botRoomSync', 'botForkSync'];
type Resource = SettingsResource<ContextGraphSettings, ContextGraphMeta>;
type Label = (path: string) => string;
type RowProps = { settings: ContextGraphSettings; resource: Resource; label: Label };

const SELECT_OPTIONS: Record<ContextGraphSelectKey, (current: number) => Array<{ value: string; label: string }>> = {
  turnRecallMaxChars: contextGraphRecallCharOptions,
  timeoutMs: contextGraphTimeoutOptions,
};

function onOffKey(on: boolean): MessageKey {
  return on ? 'settingsEntries.common.on' : 'settingsEntries.common.off';
}

function childDisabled(busy: boolean, enabled: boolean): boolean {
  return busy || !enabled;
}

function ToggleRow({ field, disabled, settings, resource, label }: RowProps & { field: ContextGraphToggleKey; disabled: boolean }) {
  const { t } = useI18n();
  const fallback = DEFAULT_CONTEXT_GRAPH_SETTINGS[field];
  return (
    <ToggleField
      id={`field-contextGraph-${field}`}
      label={label(`fields.${field}.label`)}
      hint={label(`fields.${field}.hint`)}
      defaultText={t(onOffKey(fallback))}
      isDefault={settings[field] === fallback}
      onRestore={() => void resource.save({ [field]: fallback })}
      checked={settings[field]}
      disabled={disabled}
      onChange={(next) => void resource.save({ [field]: next })}
    />
  );
}

function SelectRow({ field, settings, resource, label }: RowProps & { field: ContextGraphSelectKey }) {
  const fallback = DEFAULT_CONTEXT_GRAPH_SETTINGS[field];
  return (
    <SelectField
      id={`field-contextGraph-${field}`}
      label={label(`fields.${field}.label`)}
      hint={label(`fields.${field}.hint`)}
      defaultText={String(fallback)}
      isDefault={settings[field] === fallback}
      onRestore={() => void resource.save({ [field]: fallback })}
      value={String(settings[field])}
      options={SELECT_OPTIONS[field](settings[field])}
      disabled={childDisabled(resource.busy, settings.enabled)}
      onChange={(next) => void resource.save({ [field]: Number(next) })}
    />
  );
}

function ConnectionLine({ connection }: { connection: ContextGraphConnectionInfo | null }) {
  const { t } = useI18n();
  const state = contextGraphConnectionState(connection);
  const host = connection?.endpointHost ?? '';
  return (
    <p className="settings-status" role="status" data-testid="context-graph-connection">
      {t(`settingsEntries.contextGraph.connection.${state}` as MessageKey, { host })}
    </p>
  );
}

function useHealthProbe(resource: Resource) {
  const { t } = useI18n();
  const [health, setHealth] = useState<ContextGraphHealthStatus | null>(null);
  const describe = (result: ContextGraphHealthStatus) =>
    t(`settingsEntries.contextGraph.health.${contextGraphHealthState(result)}` as MessageKey, contextGraphHealthVars(result));
  const probe = async () => {
    const result = (await api(HEALTH_PATH)) as ContextGraphHealthStatus;
    setHealth(result);
    return result;
  };
  return { health, check: () => void resource.run(probe, describe) };
}

function pickConnection(health: ContextGraphHealthStatus | null, meta: ContextGraphMeta | null): ContextGraphConnectionInfo | null {
  return health ? contextGraphConnectionFromHealth(health) : contextGraphConnectionOf(meta);
}

function Connection({ resource }: { resource: Resource }) {
  const { t } = useI18n();
  const { health, check } = useHealthProbe(resource);
  return (
    <div className="settings-actions">
      <ConnectionLine connection={pickConnection(health, resource.effective)} />
      <button type="button" className="btn btn-ghost btn-sm" disabled={resource.busy} onClick={check}>
        {t('settingsEntries.contextGraph.health.check')}
      </button>
    </div>
  );
}

function Rows({ settings, resource, label }: RowProps) {
  const subDisabled = childDisabled(resource.busy, settings.enabled);
  return (
    <>
      <Connection resource={resource} />
      <ToggleRow field="enabled" disabled={resource.busy} settings={settings} resource={resource} label={label} />
      {SUB_TOGGLES.map((field) => (
        <ToggleRow key={field} field={field} disabled={subDisabled} settings={settings} resource={resource} label={label} />
      ))}
      <SelectRow field="turnRecallMaxChars" settings={settings} resource={resource} label={label} />
      <SelectRow field="timeoutMs" settings={settings} resource={resource} label={label} />
      <StatusLine status={resource.status} />
    </>
  );
}

export function ContextGraphSettingsCard() {
  const { t } = useI18n();
  const resource = useSettingsResource<ContextGraphSettings, ContextGraphMeta>(PATH);
  const label: Label = (path) => t(`settingsEntries.contextGraph.${path}` as MessageKey);
  const settings = resource.settings;
  return (
    <SettingsGroup id="card-context-graph" title={label('title')} description={label('desc')}>
      <LoadGate ready={settings !== null} error={resource.loadError} onRetry={() => void resource.reload()}>
        {settings ? <Rows settings={settings} resource={resource} label={label} /> : null}
      </LoadGate>
    </SettingsGroup>
  );
}
