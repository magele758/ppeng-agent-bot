'use client';

import { useMemo, useState } from 'react';
import { api } from '@/lib/api';
import { useI18n, type MessageKey } from '@/lib/i18n';
import { isDirty } from '@/lib/settings-fields';
import {
  DEFAULT_EAKB_SETTINGS,
  EAKB_HEALTH_PATH,
  EAKB_SETTINGS_PATH,
  EMPTY_EAKB_DRAFT,
  MAX_EAKB_TIMEOUT_MS,
  MIN_EAKB_TIMEOUT_MS,
  eakbConnectionFromHealth,
  eakbConnectionOf,
  eakbConnectionState,
  eakbHealthState,
  eakbHealthVars,
  eakbPayloadContainsSecret,
  eakbSettingsToDraft,
  eakbTextContainsSecret,
  eakbTierOptions,
  eakbTimeoutOptions,
  prepareEakbSave,
  type EakbConnectionInfo,
  type EakbDraft,
  type EakbDraftErrors,
  type EakbDraftMessages,
  type EakbHealthStatus,
  type EakbMeta,
  type EakbSettings,
  type EakbWritableAuthorityTier,
} from '@/lib/eakb';
import { SettingsGroup } from './ui';
import {
  LoadGate,
  SaveBar,
  SelectField,
  StatusLine,
  TextField,
  ToggleField,
} from './sections/settings/categories/kit/fields';
import { useSettingsResource, type SettingsResource, type SettingsStatus } from './sections/settings/categories/kit/settings-store';
import { useDraftForm, type DraftForm } from './sections/settings/categories/kit/useDraftForm';

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;
type DraftChange = <K extends keyof EakbDraft>(key: K, value: EakbDraft[K]) => void;
type Resource = SettingsResource<EakbSettings, EakbMeta>;
type Form = DraftForm<EakbDraft>;

const DRAFT_KEYS = ['enabled', 'baseUrl', 'defaultCorpusId', 'defaultAuthorityTier', 'timeoutMs', 'autoDistillOnResolve'] as const;

export interface EakbSettingsFormProps {
  draft: EakbDraft;
  errors: EakbDraftErrors;
  savedDraft: EakbDraft;
  connection: EakbConnectionInfo | null;
  health: EakbHealthStatus | null;
  busy: boolean;
  status: SettingsStatus;
  t: Translate;
  onDraftChange: DraftChange;
  onSave: () => void;
  onReset: () => void;
  onProbe: () => void;
}

function onOffKey(on: boolean): MessageKey {
  if (on) return 'settingsEntries.common.on';
  return 'settingsEntries.common.off';
}

function savedEakbDraft(settings: EakbSettings | null): EakbDraft | null {
  if (!settings) return null;
  return eakbSettingsToDraft(settings);
}

function timeoutCurrent(raw: string): number {
  const value = Number(raw);
  if (Number.isFinite(value)) return value;
  return DEFAULT_EAKB_SETTINGS.timeoutMs;
}

function hostLooksSecret(host: string | null): boolean {
  if (!host) return false;
  return eakbTextContainsSecret(host);
}

function connectionHost(connection: EakbConnectionInfo | null): string {
  if (!connection) return '';
  if (hostLooksSecret(connection.endpointHost)) return '';
  return connection.endpointHost ?? '';
}

function healthHasSecret(health: EakbHealthStatus): boolean {
  if (eakbPayloadContainsSecret(health)) return true;
  return eakbTextContainsSecret(health.error ?? '');
}

function safeHealthVars(health: EakbHealthStatus): Record<string, string> {
  const vars = eakbHealthVars(health);
  if (!healthHasSecret(health)) return vars;
  return { latency: vars.latency, status: '-', error: '-', host: vars.host };
}

function describeEakbHealth(health: EakbHealthStatus, t: Translate): string {
  const state = eakbHealthState(health);
  return t(`settingsEntries.eakb.health.${state}` as MessageKey, safeHealthVars(health));
}

function safeConnectionFromHealth(health: EakbHealthStatus): EakbConnectionInfo {
  const connection = eakbConnectionFromHealth(health);
  if (!hostLooksSecret(connection.endpointHost)) return connection;
  return { configured: connection.configured, endpointHost: null };
}

function pickEakbConnection(health: EakbHealthStatus | null, meta: EakbMeta | null): EakbConnectionInfo | null {
  if (health) return safeConnectionFromHealth(health);
  return eakbConnectionOf(meta);
}

function formConnection(connection: EakbConnectionInfo | null, health: EakbHealthStatus | null): EakbConnectionInfo | null {
  if (connection) return connection;
  if (!health) return null;
  return safeConnectionFromHealth(health);
}

function saveMessages(t: Translate): EakbDraftMessages {
  return {
    invalidBaseUrl: t('settingsEntries.eakb.validation.invalidBaseUrl'),
    invalidTimeout: t('settingsEntries.common.invalidRange', {
      min: String(MIN_EAKB_TIMEOUT_MS),
      max: String(MAX_EAKB_TIMEOUT_MS),
    }),
  };
}

function draftDirty(draft: EakbDraft, savedDraft: EakbDraft): boolean {
  return isDirty(draft, savedDraft, DRAFT_KEYS);
}

function tierLabel(tier: EakbWritableAuthorityTier, t: Translate): string {
  return t(`settingsEntries.eakb.tiers.${tier}` as MessageKey);
}

async function fetchEakbHealth(): Promise<EakbHealthStatus> {
  return (await api(EAKB_HEALTH_PATH)) as EakbHealthStatus;
}

async function commitEakbDraft(
  draft: EakbDraft,
  saved: EakbDraft,
  form: Form,
  resource: Resource,
  t: Translate,
  clearHealth: () => void,
): Promise<void> {
  const plan = prepareEakbSave(draft, saved, saveMessages(t));
  if (!plan.ok) {
    form.setErrors(plan.errors);
    return;
  }
  const ok = await resource.save(plan.patch as Record<string, unknown>);
  if (ok) clearHealth();
}

function probeEakb(resource: Resource, setHealth: (health: EakbHealthStatus) => void, t: Translate): void {
  void resource.run(async () => {
    const result = await fetchEakbHealth();
    setHealth(result);
    return result;
  }, (result) => describeEakbHealth(result, t));
}

function EakbConnectionLine({ connection, t }: { connection: EakbConnectionInfo | null; t: Translate }) {
  const state = eakbConnectionState(connection);
  return (
    <p className="settings-status" role="status" data-testid="eakb-connection">
      {t(`settingsEntries.eakb.connection.${state}` as MessageKey, { host: connectionHost(connection) })}
    </p>
  );
}

function EnabledField({ draft, busy, t, onDraftChange }: Pick<EakbSettingsFormProps, 'draft' | 'busy' | 't' | 'onDraftChange'>) {
  return (
    <ToggleField
      id="field-eakb-enabled"
      label={t('settingsEntries.eakb.fields.enabled.label')}
      hint={t('settingsEntries.eakb.fields.enabled.hint')}
      defaultText={t(onOffKey(EMPTY_EAKB_DRAFT.enabled))}
      isDefault={draft.enabled === EMPTY_EAKB_DRAFT.enabled}
      onRestore={() => onDraftChange('enabled', EMPTY_EAKB_DRAFT.enabled)}
      checked={draft.enabled}
      disabled={busy}
      onChange={(next) => onDraftChange('enabled', next)}
    />
  );
}

function BaseUrlField({
  draft,
  errors,
  busy,
  t,
  onDraftChange,
}: Pick<EakbSettingsFormProps, 'draft' | 'errors' | 'busy' | 't' | 'onDraftChange'>) {
  return (
    <TextField
      id="field-eakb-baseUrl"
      type="url"
      label={t('settingsEntries.eakb.fields.baseUrl.label')}
      hint={t('settingsEntries.eakb.fields.baseUrl.hint')}
      placeholder={t('settingsEntries.eakb.fields.baseUrl.placeholder')}
      defaultText={t('settingsEntries.common.none')}
      isDefault={draft.baseUrl === EMPTY_EAKB_DRAFT.baseUrl}
      onRestore={() => onDraftChange('baseUrl', EMPTY_EAKB_DRAFT.baseUrl)}
      value={draft.baseUrl}
      error={errors.baseUrl}
      disabled={busy}
      onChange={(next) => onDraftChange('baseUrl', next)}
    />
  );
}

function CorpusField({
  draft,
  busy,
  t,
  onDraftChange,
}: Pick<EakbSettingsFormProps, 'draft' | 'busy' | 't' | 'onDraftChange'>) {
  return (
    <TextField
      id="field-eakb-defaultCorpusId"
      label={t('settingsEntries.eakb.fields.defaultCorpusId.label')}
      hint={t('settingsEntries.eakb.fields.defaultCorpusId.hint')}
      placeholder={t('settingsEntries.eakb.fields.defaultCorpusId.placeholder')}
      defaultText={t('settingsEntries.common.none')}
      isDefault={draft.defaultCorpusId === EMPTY_EAKB_DRAFT.defaultCorpusId}
      onRestore={() => onDraftChange('defaultCorpusId', EMPTY_EAKB_DRAFT.defaultCorpusId)}
      value={draft.defaultCorpusId}
      disabled={busy}
      onChange={(next) => onDraftChange('defaultCorpusId', next)}
    />
  );
}

function TierField({
  draft,
  busy,
  t,
  onDraftChange,
}: Pick<EakbSettingsFormProps, 'draft' | 'busy' | 't' | 'onDraftChange'>) {
  return (
    <SelectField
      id="field-eakb-defaultAuthorityTier"
      label={t('settingsEntries.eakb.fields.defaultAuthorityTier.label')}
      hint={t('settingsEntries.eakb.fields.defaultAuthorityTier.hint')}
      defaultText={tierLabel(EMPTY_EAKB_DRAFT.defaultAuthorityTier, t)}
      isDefault={draft.defaultAuthorityTier === EMPTY_EAKB_DRAFT.defaultAuthorityTier}
      onRestore={() => onDraftChange('defaultAuthorityTier', EMPTY_EAKB_DRAFT.defaultAuthorityTier)}
      value={draft.defaultAuthorityTier}
      options={eakbTierOptions((tier) => tierLabel(tier, t))}
      disabled={busy}
      onChange={(next) => onDraftChange('defaultAuthorityTier', next)}
    />
  );
}

function TimeoutField({
  draft,
  errors,
  busy,
  t,
  onDraftChange,
}: Pick<EakbSettingsFormProps, 'draft' | 'errors' | 'busy' | 't' | 'onDraftChange'>) {
  return (
    <SelectField
      id="field-eakb-timeoutMs"
      label={t('settingsEntries.eakb.fields.timeoutMs.label')}
      hint={t('settingsEntries.eakb.fields.timeoutMs.hint')}
      defaultText={EMPTY_EAKB_DRAFT.timeoutMs}
      isDefault={draft.timeoutMs === EMPTY_EAKB_DRAFT.timeoutMs}
      onRestore={() => onDraftChange('timeoutMs', EMPTY_EAKB_DRAFT.timeoutMs)}
      value={draft.timeoutMs}
      options={eakbTimeoutOptions(timeoutCurrent(draft.timeoutMs))}
      error={errors.timeoutMs}
      disabled={busy}
      onChange={(next) => onDraftChange('timeoutMs', next)}
    />
  );
}

function AutoDistillOnResolveField({ draft, busy, t, onDraftChange }: Pick<EakbSettingsFormProps, 'draft' | 'busy' | 't' | 'onDraftChange'>) {
  return (
    <ToggleField
      id="field-eakb-autoDistillOnResolve"
      label={t('settingsEntries.eakb.fields.autoDistillOnResolve.label')}
      hint={t('settingsEntries.eakb.fields.autoDistillOnResolve.hint')}
      defaultText={t(onOffKey(EMPTY_EAKB_DRAFT.autoDistillOnResolve))}
      isDefault={draft.autoDistillOnResolve === EMPTY_EAKB_DRAFT.autoDistillOnResolve}
      onRestore={() => onDraftChange('autoDistillOnResolve', EMPTY_EAKB_DRAFT.autoDistillOnResolve)}
      checked={draft.autoDistillOnResolve}
      disabled={busy}
      onChange={(next) => onDraftChange('autoDistillOnResolve', next)}
    />
  );
}

function ProbeButton({ busy, t, onProbe }: Pick<EakbSettingsFormProps, 'busy' | 't' | 'onProbe'>) {
  return (
    <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={onProbe}>
      {t('settingsEntries.eakb.health.check')}
    </button>
  );
}

export function EakbSettingsForm(props: EakbSettingsFormProps) {
  return (
    <>
      <EakbConnectionLine connection={formConnection(props.connection, props.health)} t={props.t} />
      <EnabledField draft={props.draft} busy={props.busy} t={props.t} onDraftChange={props.onDraftChange} />
      <BaseUrlField draft={props.draft} errors={props.errors} busy={props.busy} t={props.t} onDraftChange={props.onDraftChange} />
      <CorpusField draft={props.draft} busy={props.busy} t={props.t} onDraftChange={props.onDraftChange} />
      <TierField draft={props.draft} busy={props.busy} t={props.t} onDraftChange={props.onDraftChange} />
      <TimeoutField draft={props.draft} errors={props.errors} busy={props.busy} t={props.t} onDraftChange={props.onDraftChange} />
      <AutoDistillOnResolveField draft={props.draft} busy={props.busy} t={props.t} onDraftChange={props.onDraftChange} />
      <SaveBar dirty={draftDirty(props.draft, props.savedDraft)} busy={props.busy} onSave={props.onSave} onReset={props.onReset}>
        <ProbeButton busy={props.busy} t={props.t} onProbe={props.onProbe} />
      </SaveBar>
      <StatusLine status={props.status} />
    </>
  );
}

function EakbLoaded({
  resource,
  form,
  saved,
  health,
  setHealth,
  t,
}: {
  resource: Resource;
  form: Form;
  saved: EakbDraft | null;
  health: EakbHealthStatus | null;
  setHealth: (health: EakbHealthStatus | null) => void;
  t: Translate;
}) {
  if (!saved) return null;
  return (
    <EakbSettingsForm
      draft={form.draft}
      errors={form.errors}
      savedDraft={saved}
      connection={pickEakbConnection(health, resource.effective)}
      health={health}
      busy={resource.busy}
      status={resource.status}
      t={t}
      onDraftChange={form.set}
      onSave={() => void commitEakbDraft(form.draft, saved, form, resource, t, () => setHealth(null))}
      onReset={form.reset}
      onProbe={() => probeEakb(resource, setHealth, t)}
    />
  );
}

export function EakbSettingsCard() {
  const { t } = useI18n();
  const resource = useSettingsResource<EakbSettings, EakbMeta>(EAKB_SETTINGS_PATH);
  const saved = useMemo(() => savedEakbDraft(resource.settings), [resource.settings]);
  const form = useDraftForm(saved, EMPTY_EAKB_DRAFT);
  const [health, setHealth] = useState<EakbHealthStatus | null>(null);
  return (
    <SettingsGroup id="card-eakb" title={t('settingsEntries.eakb.title')} description={t('settingsEntries.eakb.desc')}>
      <LoadGate ready={resource.settings !== null} error={resource.loadError} onRetry={() => void resource.reload()}>
        <EakbLoaded resource={resource} form={form} saved={saved} health={health} setHealth={setHealth} t={t} />
      </LoadGate>
    </SettingsGroup>
  );
}
