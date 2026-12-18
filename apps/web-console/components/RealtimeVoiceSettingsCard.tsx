'use client';

import { useMemo, useState } from 'react';
import { useI18n, type MessageKey } from '@/lib/i18n';
import { buildPatch } from '@/lib/settings-fields';
import {
  DEFAULT_REALTIME_VOICE_SETTINGS,
  probeRealtimeVoiceEndpoint,
  type RealtimeVoiceAudioFormat,
  type RealtimeVoiceHealthResult,
  type RealtimeVoiceSettings,
} from '@/lib/realtime-voice';
import { SettingsGroup } from './ui';
import {
  FieldRow,
  LoadGate,
  SelectField,
  StatusLine,
  TextField,
  ToggleField,
} from './sections/settings/categories/kit/fields';
import { useSettingsResource, type SettingsStatus } from './sections/settings/categories/kit/settings-store';
import { useDraftForm, type DraftForm } from './sections/settings/categories/kit/useDraftForm';

/** Composers listen for this after a successful save so the call control follows enable/disable. */
export const REALTIME_VOICE_SETTINGS_EVENT = 'ppeng-realtime-voice-settings-updated';

const SETTINGS_PATH = '/api/realtime-voice/settings';
const VOICE_KEYS = [
  'enabled',
  'endpointUrl',
  'instructions',
  'audioFormat',
  'enableTools',
  'persistTranscript',
  'enableUserStt',
  'enableDualBrain',
  'enableWsTransport',
  'voiceLabel',
] as const;
const DEFAULTS: VoiceDraft = {
  ...DEFAULT_REALTIME_VOICE_SETTINGS,
  enableUserStt: true,
  enableDualBrain: true,
  enableWsTransport: true,
};

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;
type VoiceDraft = {
  [K in keyof Required<RealtimeVoiceSettings>]: Required<RealtimeVoiceSettings>[K];
};
type VoiceFormModel = DraftForm<VoiceDraft>;
type ActionMode = 'save' | 'probe' | null;
type BoolKey =
  | 'enabled'
  | 'enableTools'
  | 'persistTranscript'
  | 'enableUserStt'
  | 'enableDualBrain'
  | 'enableWsTransport';

interface SaveArgs {
  form: VoiceFormModel;
  saved: VoiceDraft;
  invalidText: string;
  save: (patch: Record<string, unknown>) => Promise<boolean>;
  setMode: (mode: ActionMode) => void;
}

interface ProbeArgs {
  endpointUrl: string;
  invalidText: string;
  form: VoiceFormModel;
  setMode: (mode: ActionMode) => void;
  setStatus: (status: SettingsStatus) => void;
  t: Translate;
}

function hasValidWsParts(parsed: URL): boolean {
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return false;
  if (parsed.username || parsed.password) return false;
  return parsed.hostname.length > 0;
}

function isWsUrl(value: string): boolean {
  try {
    return hasValidWsParts(new URL(value.trim()));
  } catch {
    return false;
  }
}

function endpointProblem(endpointUrl: string): boolean {
  const trimmed = endpointUrl.trim();
  if (!trimmed) return false;
  return !isWsUrl(trimmed);
}

function deriveHealthPreview(endpointUrl: string): string {
  const trimmed = endpointUrl.trim();
  if (!isWsUrl(trimmed)) return '';
  const parsed = new URL(trimmed);
  if (parsed.protocol === 'wss:') return `https://${parsed.host}/health`;
  return `http://${parsed.host}/health`;
}

function probeTarget(endpointUrl: string): string | undefined {
  const trimmed = endpointUrl.trim();
  if (!trimmed) return undefined;
  return trimmed;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function countOf(value: number | undefined): number {
  return value ?? 0;
}

function offlineStatus(error: string, t: Translate): SettingsStatus {
  return { kind: 'err', text: t('realtimeVoice.settings.probeOffline', { error }) };
}

function probeStatusText(health: RealtimeVoiceHealthResult, t: Translate): SettingsStatus {
  if (!health.ok) return offlineStatus(health.error ?? '', t);
  return {
    kind: 'ok',
    text: t('realtimeVoice.settings.probeOnline', {
      sessions: countOf(health.sessions),
      capacity: countOf(health.capacity),
      latencyMs: health.latencyMs,
    }),
  };
}

function nextSettings(saved: RealtimeVoiceSettings, patch: Record<string, unknown>): RealtimeVoiceSettings {
  return { ...saved, ...(patch as Partial<RealtimeVoiceSettings>) };
}

function notifyUpdated(settings: RealtimeVoiceSettings): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(REALTIME_VOICE_SETTINGS_EVENT, { detail: { settings } }));
}

function controlsLocked(busy: boolean, mode: ActionMode): boolean {
  if (busy) return true;
  return mode !== null;
}

function saveDisabled(locked: boolean, dirty: boolean): boolean {
  if (locked) return true;
  return !dirty;
}

function asFormat(value: string): RealtimeVoiceAudioFormat {
  if (value === 'g711_ulaw_8khz') return value;
  return 'pcm_24khz';
}

function formatLabel(format: RealtimeVoiceAudioFormat, t: Translate): string {
  if (format === 'g711_ulaw_8khz') return t('realtimeVoice.settings.formatUlaw8k');
  return t('realtimeVoice.settings.formatPcm24k');
}

function formatOptions(t: Translate) {
  return [
    { value: 'pcm_24khz' as const, label: formatLabel('pcm_24khz', t) },
    { value: 'g711_ulaw_8khz' as const, label: formatLabel('g711_ulaw_8khz', t) },
  ];
}

function defaultOnOff(value: boolean, t: Translate): string {
  if (value) return t('settingsEntries.common.on');
  return t('settingsEntries.common.off');
}

function saveLabel(mode: ActionMode, t: Translate): string {
  if (mode === 'save') return t('realtimeVoice.settings.saving');
  return t('realtimeVoice.settings.save');
}

function probeLabel(mode: ActionMode, t: Translate): string {
  if (mode === 'probe') return t('realtimeVoice.settings.probing');
  return t('realtimeVoice.settings.probe');
}

function normalizeVoiceDraft(source: Partial<RealtimeVoiceSettings>): VoiceDraft {
  return {
    ...DEFAULTS,
    ...source,
    enableUserStt: source.enableUserStt ?? DEFAULTS.enableUserStt,
    enableDualBrain: source.enableDualBrain ?? DEFAULTS.enableDualBrain,
    enableWsTransport: source.enableWsTransport ?? DEFAULTS.enableWsTransport,
  };
}

async function saveVoiceDraft(args: SaveArgs): Promise<void> {
  if (endpointProblem(args.form.draft.endpointUrl)) {
    args.form.setError('endpointUrl', args.invalidText);
    return;
  }
  args.form.setError('endpointUrl', undefined);
  args.setMode('save');
  try {
    const normalizedDraft = normalizeVoiceDraft(args.form.draft);
    const normalizedSaved = normalizeVoiceDraft(args.saved);
    const patch = buildPatch(normalizedDraft, normalizedSaved, VOICE_KEYS) as Record<string, unknown>;
    const ok = await args.save(patch);
    if (!ok) return;
    notifyUpdated(nextSettings(normalizedSaved, patch));
  } finally {
    args.setMode(null);
  }
}

async function probeDraft(args: ProbeArgs): Promise<void> {
  if (endpointProblem(args.endpointUrl)) {
    args.form.setError('endpointUrl', args.invalidText);
    return;
  }
  args.form.setError('endpointUrl', undefined);
  args.setMode('probe');
  args.setStatus(null);
  try {
    const health = await probeRealtimeVoiceEndpoint(probeTarget(args.endpointUrl));
    args.setStatus(probeStatusText(health, args.t));
  } catch (error) {
    args.setStatus(offlineStatus(errorText(error), args.t));
  } finally {
    args.setMode(null);
  }
}

function HealthPreview({ endpointUrl }: { endpointUrl: string }) {
  const { t } = useI18n();
  const url = deriveHealthPreview(endpointUrl);
  if (!url) return null;
  return (
    <p className="muted small" data-testid="realtime-voice-health-url">
      {t('realtimeVoice.settings.healthUrlPrefix')} {url}
    </p>
  );
}

function InstructionsField({
  value,
  disabled,
  isDefault,
  onChange,
  onRestore,
}: {
  value: string;
  disabled: boolean;
  isDefault: boolean;
  onChange: (value: string) => void;
  onRestore: () => void;
}) {
  const { t } = useI18n();
  return (
    <FieldRow
      id="field-realtimeVoice-instructions"
      label={t('realtimeVoice.settings.instructionsLabel')}
      hint={t('realtimeVoice.settings.instructionsHint')}
      defaultText={t('settingsEntries.common.none')}
      isDefault={isDefault}
      onRestore={onRestore}
      busy={disabled}
    >
      <textarea
        id="field-realtimeVoice-instructions"
        value={value}
        disabled={disabled}
        rows={4}
        placeholder={t('realtimeVoice.settings.instructionsPlaceholder')}
        onChange={(event) => onChange(event.target.value)}
      />
    </FieldRow>
  );
}

const TOGGLE_COPY: Record<BoolKey, { label: MessageKey; hint: MessageKey }> = {
  enabled: { label: 'realtimeVoice.settings.enabledLabel', hint: 'realtimeVoice.settings.enabledHint' },
  enableTools: { label: 'realtimeVoice.settings.toolsLabel', hint: 'realtimeVoice.settings.toolsHint' },
  persistTranscript: { label: 'realtimeVoice.settings.persistLabel', hint: 'realtimeVoice.settings.persistHint' },
  enableUserStt: { label: 'realtimeVoice.settings.enableUserStt', hint: 'realtimeVoice.settings.enableUserSttHint' },
  enableDualBrain: { label: 'realtimeVoice.settings.enableDualBrain', hint: 'realtimeVoice.settings.enableDualBrainHint' },
  enableWsTransport: { label: 'realtimeVoice.settings.enableWsTransport', hint: 'realtimeVoice.settings.enableWsTransportHint' },
};

function readBoolDraft(draft: VoiceDraft, name: BoolKey): boolean {
  return (draft[name] as boolean | undefined) ?? DEFAULTS[name];
}

function BoolToggle({
  name,
  form,
  locked,
}: {
  name: BoolKey;
  form: VoiceFormModel;
  locked: boolean;
}) {
  const { t } = useI18n();
  const copy = toggleCopy(name);
  const checked = readBoolDraft(form.draft, name);
  return (
    <ToggleField
      id={`field-realtimeVoice-${name}`}
      label={t(copy.label)}
      hint={t(copy.hint)}
      checked={checked}
      disabled={locked}
      defaultText={defaultOnOff(DEFAULTS[name], t)}
      isDefault={checked === DEFAULTS[name]}
      onRestore={() => form.set(name, DEFAULTS[name])}
      onChange={(next) => form.set(name, next)}
    />
  );
}

function toggleCopy(name: BoolKey): { label: MessageKey; hint: MessageKey } {
  return TOGGLE_COPY[name];
}

function VoiceForm({
  form,
  locked,
  mode,
  onSave,
  onProbe,
}: {
  form: VoiceFormModel;
  locked: boolean;
  mode: ActionMode;
  onSave: () => void;
  onProbe: () => void;
}) {
  const { t } = useI18n();
  const draft = form.draft;
  return (
    <>
      <BoolToggle name="enabled" form={form} locked={locked} />
      <TextField
        id="field-realtimeVoice-endpoint"
        type="text"
        label={t('realtimeVoice.settings.endpointLabel')}
        hint={t('realtimeVoice.settings.endpointHint')}
        placeholder={t('realtimeVoice.settings.endpointPlaceholder')}
        value={draft.endpointUrl}
        disabled={locked}
        error={form.errors.endpointUrl}
        defaultText={t('settingsEntries.common.none')}
        isDefault={draft.endpointUrl === DEFAULTS.endpointUrl}
        onRestore={() => form.set('endpointUrl', DEFAULTS.endpointUrl)}
        onChange={(value) => form.set('endpointUrl', value)}
      />
      <HealthPreview endpointUrl={draft.endpointUrl} />
      <TextField
        id="field-realtimeVoice-voice"
        label={t('realtimeVoice.settings.voiceLabel')}
        hint={t('realtimeVoice.settings.voiceHint')}
        placeholder={t('realtimeVoice.settings.voicePlaceholder')}
        value={draft.voiceLabel}
        disabled={locked}
        defaultText={DEFAULTS.voiceLabel}
        isDefault={draft.voiceLabel === DEFAULTS.voiceLabel}
        onRestore={() => form.set('voiceLabel', DEFAULTS.voiceLabel)}
        onChange={(value) => form.set('voiceLabel', value)}
      />
      <SelectField
        id="field-realtimeVoice-format"
        label={t('realtimeVoice.settings.formatLabel')}
        hint={t('realtimeVoice.settings.formatHint')}
        value={asFormat(draft.audioFormat)}
        options={formatOptions(t)}
        disabled={locked}
        defaultText={formatLabel(DEFAULTS.audioFormat, t)}
        isDefault={draft.audioFormat === DEFAULTS.audioFormat}
        onRestore={() => form.set('audioFormat', DEFAULTS.audioFormat)}
        onChange={(value) => form.set('audioFormat', asFormat(value))}
      />
      <BoolToggle name="enableTools" form={form} locked={locked} />
      <BoolToggle name="persistTranscript" form={form} locked={locked} />
      <BoolToggle name="enableUserStt" form={form} locked={locked} />
      <BoolToggle name="enableDualBrain" form={form} locked={locked} />
      <BoolToggle name="enableWsTransport" form={form} locked={locked} />
      <InstructionsField
        value={draft.instructions}
        disabled={locked}
        isDefault={draft.instructions === DEFAULTS.instructions}
        onChange={(value) => form.set('instructions', value)}
        onRestore={() => form.set('instructions', DEFAULTS.instructions)}
      />
      <div className="settings-savebar">
        <button
          type="button"
          className="btn btn-primary btn-sm"
          data-testid="realtime-voice-save"
          disabled={saveDisabled(locked, form.dirty)}
          onClick={onSave}
        >
          {saveLabel(mode, t)}
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          data-testid="realtime-voice-probe"
          disabled={locked}
          onClick={onProbe}
        >
          {probeLabel(mode, t)}
        </button>
      </div>
    </>
  );
}

export function RealtimeVoiceSettingsCard() {
  const { t } = useI18n();
  const resource = useSettingsResource<VoiceDraft>(SETTINGS_PATH);
  const saved = useMemo(
    () => (resource.settings ? normalizeVoiceDraft(resource.settings) : null),
    [resource.settings]
  );
  const form = useDraftForm<VoiceDraft>(saved, DEFAULTS);
  const [mode, setMode] = useState<ActionMode>(null);
  const locked = controlsLocked(resource.busy, mode);
  const invalidText = t('realtimeVoice.settings.invalidUrl');
  const onSave = () => {
    if (!saved) return undefined;
    return saveVoiceDraft({ form, saved, invalidText, save: resource.save, setMode });
  };
  const onProbe = () => probeDraft({
    endpointUrl: form.draft.endpointUrl,
    invalidText,
    form,
    setMode,
    setStatus: resource.setStatus,
    t,
  });
  return (
    <SettingsGroup id="card-realtime-voice" title={t('realtimeVoice.settings.title')} description={t('realtimeVoice.settings.desc')}>
      <LoadGate ready={saved !== null} error={resource.loadError} onRetry={() => void resource.reload()}>
        {saved ? <VoiceForm form={form} locked={locked} mode={mode} onSave={onSave} onProbe={onProbe} /> : null}
        <StatusLine status={resource.status} />
      </LoadGate>
    </SettingsGroup>
  );
}
