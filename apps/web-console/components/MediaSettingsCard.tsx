'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getMediaSettings, patchMediaSettings } from '@/lib/api';
import { useI18n, type MessageKey } from '@/lib/i18n';
import type {
  MediaRuntimeFlags,
  MediaSettings,
  MediaSettingsPatch,
  MediaSettingsResponse,
} from '@/lib/types';
import { SettingsGroup } from './ui';
import {
  FieldRow,
  LoadGate,
  StatusLine,
  TextField,
  ToggleField,
} from './sections/settings/categories/kit/fields';
import type { SettingsStatus } from './sections/settings/categories/kit/settings-store';
import { useDraftForm, type DraftForm } from './sections/settings/categories/kit/useDraftForm';
import './sections/settings/settings.css';

const KB = 1024;
const MB = 1024 * 1024;

export const DEFAULT_MEDIA_SETTINGS: MediaSettings = {
  sttBaseUrl: '',
  sttApiKey: '',
  sttModel: 'whisper-1',
  sttLanguage: '',
  audioMaxBytes: 50 * MB,
  videoMaxBytes: 200 * MB,
  videoMaxKeyframes: 8,
  videoExtractAudio: true,
  imageNormalizeMaxDim: 2048,
  imageNormalizeMaxBytes: 1_500_000,
  contextMediaHighWaterBytes: 16 * MB,
  contextMediaLowWaterBytes: 8 * MB,
  hotAudioTurns: 2,
  hotVideoTurns: 1,
  geminiInlineMaxBytes: 12 * MB,
  updatedAt: '',
};

export type MediaDraft = {
  sttBaseUrl: string;
  sttApiKey: string;
  sttModel: string;
  sttLanguage: string;
  audioMaxMb: string;
  videoMaxMb: string;
  videoMaxKeyframes: string;
  videoExtractAudio: boolean;
  imageNormalizeMaxDim: string;
  imageNormalizeMaxKb: string;
  contextHighWaterMb: string;
  contextLowWaterMb: string;
  hotAudioTurns: string;
  hotVideoTurns: string;
  geminiInlineMaxMb: string;
};

export type MediaDraftErrors = Partial<Record<keyof MediaDraft, string>>;

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

type NumericDraftKey =
  | 'audioMaxMb'
  | 'videoMaxMb'
  | 'videoMaxKeyframes'
  | 'imageNormalizeMaxDim'
  | 'imageNormalizeMaxKb'
  | 'contextHighWaterMb'
  | 'contextLowWaterMb'
  | 'hotAudioTurns'
  | 'hotVideoTurns'
  | 'geminiInlineMaxMb';

interface NumericFieldSpec {
  key: NumericDraftKey;
  id: string;
  labelKey: MessageKey;
  hintKey?: MessageKey;
  unitKey?: MessageKey;
  min: number;
  max: number;
  integer: boolean;
  step: string;
}

interface CapabilitySpec {
  id: 'ffmpeg' | 'ffprobe' | 'sharp' | 'stt';
  flagKey: keyof MediaRuntimeFlags;
  readyKey: MessageKey;
  missingKey: MessageKey;
}

interface PatchMapper {
  apply: (patch: MediaSettingsPatch, draft: MediaDraft, baseline: MediaDraft) => void;
}

export interface SaveMediaDraftArgs {
  form: DraftForm<MediaDraft>;
  baseline: MediaDraft;
  t: Translate;
  patchSettings: (patch: MediaSettingsPatch) => Promise<MediaSettingsResponse>;
  onSaved: (response: MediaSettingsResponse) => void;
  setBusy: (busy: boolean) => void;
  setStatus: (status: SettingsStatus) => void;
}

export interface MediaSettingsFormProps {
  form: DraftForm<MediaDraft>;
  effective: MediaRuntimeFlags;
  sttApiKeySet: boolean;
  busy: boolean;
  onSave: () => void;
  onReset: () => void;
}

export interface MediaSettingsCardProps {
  initialData?: MediaSettingsResponse;
}

interface MediaDataState {
  data: MediaSettingsResponse | null;
  loadError: string | null;
  busy: boolean;
  status: SettingsStatus;
  setData: (next: MediaSettingsResponse) => void;
  setBusy: (busy: boolean) => void;
  setStatus: (status: SettingsStatus) => void;
  reload: () => Promise<void>;
}

const STRING_DRAFT_KEYS = [
  'sttBaseUrl',
  'sttApiKey',
  'sttModel',
  'sttLanguage',
  'audioMaxMb',
  'videoMaxMb',
  'videoMaxKeyframes',
  'imageNormalizeMaxDim',
  'imageNormalizeMaxKb',
  'contextHighWaterMb',
  'contextLowWaterMb',
  'hotAudioTurns',
  'hotVideoTurns',
  'geminiInlineMaxMb',
] as const;

const CAPABILITY_SPECS: readonly CapabilitySpec[] = [
  {
    id: 'ffmpeg',
    flagKey: 'ffmpegAvailable',
    readyKey: 'media.mediaSettings.ffmpegReady',
    missingKey: 'media.mediaSettings.ffmpegMissing',
  },
  {
    id: 'ffprobe',
    flagKey: 'ffprobeAvailable',
    readyKey: 'media.mediaSettings.ffprobeReady',
    missingKey: 'media.mediaSettings.ffprobeMissing',
  },
  {
    id: 'sharp',
    flagKey: 'sharpAvailable',
    readyKey: 'media.mediaSettings.sharpReady',
    missingKey: 'media.mediaSettings.sharpMissing',
  },
  {
    id: 'stt',
    flagKey: 'sttConfigured',
    readyKey: 'media.mediaSettings.sttReady',
    missingKey: 'media.mediaSettings.sttMissing',
  },
];

const MEDIA_VIDEO_SPECS: readonly NumericFieldSpec[] = [
  {
    key: 'audioMaxMb',
    id: 'field-media-audioMaxBytes',
    labelKey: 'media.mediaSettings.audioMaxBytes',
    unitKey: 'media.mediaSettings.unitMb',
    min: 0.25,
    max: 512,
    integer: false,
    step: 'any',
  },
  {
    key: 'videoMaxMb',
    id: 'field-media-videoMaxBytes',
    labelKey: 'media.mediaSettings.videoMaxBytes',
    unitKey: 'media.mediaSettings.unitMb',
    min: 1,
    max: 2048,
    integer: false,
    step: 'any',
  },
  {
    key: 'videoMaxKeyframes',
    id: 'field-media-videoMaxKeyframes',
    labelKey: 'media.mediaSettings.videoMaxKeyframes',
    hintKey: 'media.mediaSettings.videoMaxKeyframesHint',
    min: 1,
    max: 32,
    integer: true,
    step: '1',
  },
];

const MEDIA_CACHE_SPECS: readonly NumericFieldSpec[] = [
  {
    key: 'imageNormalizeMaxDim',
    id: 'field-media-imageNormalizeMaxDim',
    labelKey: 'media.mediaSettings.imageNormalizeMaxDim',
    unitKey: 'media.mediaSettings.unitPx',
    min: 256,
    max: 6000,
    integer: true,
    step: '1',
  },
  {
    key: 'imageNormalizeMaxKb',
    id: 'field-media-imageNormalizeMaxBytes',
    labelKey: 'media.mediaSettings.imageNormalizeMaxBytes',
    unitKey: 'media.mediaSettings.unitKb',
    min: 128,
    max: 12288,
    integer: true,
    step: '1',
  },
  {
    key: 'contextHighWaterMb',
    id: 'field-media-contextHighWater',
    labelKey: 'media.mediaSettings.contextHighWater',
    unitKey: 'media.mediaSettings.unitMb',
    min: 2,
    max: 256,
    integer: false,
    step: 'any',
  },
  {
    key: 'contextLowWaterMb',
    id: 'field-media-contextLowWater',
    labelKey: 'media.mediaSettings.contextLowWater',
    unitKey: 'media.mediaSettings.unitMb',
    min: 1,
    max: 255,
    integer: false,
    step: 'any',
  },
  {
    key: 'hotAudioTurns',
    id: 'field-media-hotAudioTurns',
    labelKey: 'media.mediaSettings.hotAudioTurns',
    unitKey: 'media.mediaSettings.unitTurns',
    min: 1,
    max: 20,
    integer: true,
    step: '1',
  },
  {
    key: 'hotVideoTurns',
    id: 'field-media-hotVideoTurns',
    labelKey: 'media.mediaSettings.hotVideoTurns',
    unitKey: 'media.mediaSettings.unitTurns',
    min: 1,
    max: 10,
    integer: true,
    step: '1',
  },
  {
    key: 'geminiInlineMaxMb',
    id: 'field-media-geminiInlineThreshold',
    labelKey: 'media.mediaSettings.geminiInlineThreshold',
    hintKey: 'media.mediaSettings.geminiInlineThresholdHint',
    unitKey: 'media.mediaSettings.unitMb',
    min: 0.5,
    max: 20,
    integer: false,
    step: 'any',
  },
];

const ALL_NUMERIC_SPECS: readonly NumericFieldSpec[] = [
  ...MEDIA_VIDEO_SPECS,
  ...MEDIA_CACHE_SPECS,
];

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function bytesToMbText(bytes: number): string {
  return String(Math.round((bytes / MB) * 100) / 100);
}

function mbTextToBytes(raw: string): number {
  return Math.round(Number(raw.trim()) * MB);
}

function bytesToKbText(bytes: number): string {
  return String(Math.round(bytes / KB));
}

function kbTextToBytes(raw: string): number {
  return Math.round(Number(raw.trim()) * KB);
}

function intTextToNumber(raw: string): number {
  return Number(raw.trim());
}

function pickDefined(settings: Partial<MediaSettings>): Partial<MediaSettings> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(settings)) {
    if (value !== undefined) out[key] = value;
  }
  return out as Partial<MediaSettings>;
}

function resolveMediaSettings(settings: Partial<MediaSettings> | null | undefined): MediaSettings {
  if (!settings) return DEFAULT_MEDIA_SETTINGS;
  return { ...DEFAULT_MEDIA_SETTINGS, ...pickDefined(settings) };
}

export function mediaSettingsToDraft(settings?: Partial<MediaSettings> | null): MediaDraft {
  const resolved = resolveMediaSettings(settings);
  return {
    sttBaseUrl: resolved.sttBaseUrl,
    sttApiKey: '',
    sttModel: resolved.sttModel,
    sttLanguage: resolved.sttLanguage,
    audioMaxMb: bytesToMbText(resolved.audioMaxBytes),
    videoMaxMb: bytesToMbText(resolved.videoMaxBytes),
    videoMaxKeyframes: String(resolved.videoMaxKeyframes),
    videoExtractAudio: resolved.videoExtractAudio,
    imageNormalizeMaxDim: String(resolved.imageNormalizeMaxDim),
    imageNormalizeMaxKb: bytesToKbText(resolved.imageNormalizeMaxBytes),
    contextHighWaterMb: bytesToMbText(resolved.contextMediaHighWaterBytes),
    contextLowWaterMb: bytesToMbText(resolved.contextMediaLowWaterBytes),
    hotAudioTurns: String(resolved.hotAudioTurns),
    hotVideoTurns: String(resolved.hotVideoTurns),
    geminiInlineMaxMb: bytesToMbText(resolved.geminiInlineMaxBytes),
  };
}

const DEFAULT_DRAFT: MediaDraft = mediaSettingsToDraft(DEFAULT_MEDIA_SETTINGS);

function parseFiniteNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value)) return null;
  return value;
}

function inBounds(value: number, min: number, max: number): boolean {
  if (value < min) return false;
  return value <= max;
}

function isValidNumber(value: number | null, spec: NumericFieldSpec): boolean {
  if (value === null) return false;
  if (spec.integer && !Number.isInteger(value)) return false;
  return inBounds(value, spec.min, spec.max);
}

function checkNumericRule(
  draft: MediaDraft,
  spec: NumericFieldSpec,
  errors: MediaDraftErrors,
  t: Translate,
): void {
  const value = parseFiniteNumber(draft[spec.key]);
  if (isValidNumber(value, spec)) return;
  errors[spec.key] = t('settingsEntries.common.invalidRange', {
    min: spec.min,
    max: spec.max,
  });
}

function hasWaterError(errors: MediaDraftErrors): boolean {
  if (errors.contextHighWaterMb) return true;
  return Boolean(errors.contextLowWaterMb);
}

function maxLowWater(high: number | null): number {
  const ceiling = high === null ? 1 : Number((high - 0.5).toFixed(1));
  return Math.max(1, ceiling);
}

function waterPairValid(high: number | null, low: number | null): boolean {
  if (high === null || low === null) return true;
  return low <= maxLowWater(high);
}

function validateWaterPair(
  draft: MediaDraft,
  errors: MediaDraftErrors,
  t: Translate,
): void {
  if (hasWaterError(errors)) return;
  const high = parseFiniteNumber(draft.contextHighWaterMb);
  const low = parseFiniteNumber(draft.contextLowWaterMb);
  if (waterPairValid(high, low)) return;
  errors.contextLowWaterMb = t('settingsEntries.common.invalidRange', {
    min: 1,
    max: maxLowWater(high),
  });
}

export function validateMediaDraft(draft: MediaDraft, t: Translate): MediaDraftErrors {
  const errors: MediaDraftErrors = {};
  for (const spec of ALL_NUMERIC_SPECS) {
    checkNumericRule(draft, spec, errors, t);
  }
  validateWaterPair(draft, errors, t);
  return errors;
}

function boundedDraftValue(raw: string, normalized: string, maxLen = 512): string {
  return raw.length > maxLen ? raw : normalized;
}

function stringMapper(key: 'sttBaseUrl' | 'sttModel' | 'sttLanguage'): PatchMapper {
  return {
    apply(patch, draft, baseline) {
      const next = boundedDraftValue(draft[key], draft[key].trim());
      if (next !== baseline[key].trim()) patch[key] = next;
    },
  };
}

function secretKeyMapper(): PatchMapper {
  return {
    apply(patch, draft) {
      const raw = draft.sttApiKey;
      const trimmed = raw.replace(/^ +| +$/g, '');
      if (trimmed.length > 0) patch.sttApiKey = boundedDraftValue(raw, trimmed);
    },
  };
}

function boolMapper(): PatchMapper {
  return {
    apply(patch, draft, baseline) {
      if (draft.videoExtractAudio !== baseline.videoExtractAudio) {
        patch.videoExtractAudio = draft.videoExtractAudio;
      }
    },
  };
}

function numericMapper<K extends keyof MediaSettingsPatch>(
  draftKey: NumericDraftKey,
  patchKey: K,
  convert: (raw: string) => MediaSettingsPatch[K],
): PatchMapper {
  return {
    apply(patch, draft, baseline) {
      if (draft[draftKey].trim() !== baseline[draftKey].trim()) {
        patch[patchKey] = convert(draft[draftKey]);
      }
    },
  };
}

const PATCH_MAPPERS: readonly PatchMapper[] = [
  stringMapper('sttBaseUrl'),
  secretKeyMapper(),
  stringMapper('sttModel'),
  stringMapper('sttLanguage'),
  numericMapper('audioMaxMb', 'audioMaxBytes', mbTextToBytes),
  numericMapper('videoMaxMb', 'videoMaxBytes', mbTextToBytes),
  numericMapper('videoMaxKeyframes', 'videoMaxKeyframes', intTextToNumber),
  boolMapper(),
  numericMapper('imageNormalizeMaxDim', 'imageNormalizeMaxDim', intTextToNumber),
  numericMapper('imageNormalizeMaxKb', 'imageNormalizeMaxBytes', kbTextToBytes),
  numericMapper('contextHighWaterMb', 'contextMediaHighWaterBytes', mbTextToBytes),
  numericMapper('contextLowWaterMb', 'contextMediaLowWaterBytes', mbTextToBytes),
  numericMapper('hotAudioTurns', 'hotAudioTurns', intTextToNumber),
  numericMapper('hotVideoTurns', 'hotVideoTurns', intTextToNumber),
  numericMapper('geminiInlineMaxMb', 'geminiInlineMaxBytes', mbTextToBytes),
];

export function buildMediaSettingsPatch(
  draft: MediaDraft,
  baseline: MediaDraft,
): MediaSettingsPatch {
  const patch: MediaSettingsPatch = {};
  for (const mapper of PATCH_MAPPERS) {
    mapper.apply(patch, draft, baseline);
  }
  return patch;
}

function syncStringField(
  form: DraftForm<MediaDraft>,
  key: (typeof STRING_DRAFT_KEYS)[number],
  next: MediaDraft,
): void {
  if (form.draft[key] !== next[key]) form.set(key, next[key]);
}

function syncDraftToSaved(form: DraftForm<MediaDraft>, next: MediaDraft): void {
  for (const key of STRING_DRAFT_KEYS) syncStringField(form, key, next);
  if (form.draft.videoExtractAudio !== next.videoExtractAudio) {
    form.set('videoExtractAudio', next.videoExtractAudio);
  }
}

async function submitMediaPatch(
  args: SaveMediaDraftArgs,
  patch: MediaSettingsPatch,
): Promise<boolean> {
  args.setBusy(true);
  args.setStatus(null);
  try {
    const response = await args.patchSettings(patch);
    syncDraftToSaved(args.form, mediaSettingsToDraft(response.settings));
    args.onSaved(response);
    args.setStatus({ kind: 'ok', text: args.t('media.mediaSettings.saved') });
    return true;
  } catch (error) {
    args.setStatus({ kind: 'err', text: errorText(error) });
    return false;
  } finally {
    args.setBusy(false);
  }
}

export async function saveMediaSettingsDraft(args: SaveMediaDraftArgs): Promise<boolean> {
  const errors = validateMediaDraft(args.form.draft, args.t);
  if (Object.keys(errors).length > 0) {
    args.form.setErrors(errors);
    return false;
  }
  args.form.setErrors({});
  const patch = buildMediaSettingsPatch(args.form.draft, args.baseline);
  if (Object.keys(patch).length === 0) {
    args.form.reset();
    return false;
  }
  return submitMediaPatch(args, patch);
}

function badgeClassName(ready: boolean): string {
  if (ready) return 'status-pill status-pill--ok';
  return 'status-pill status-pill--unchecked';
}

function CapabilityBadge({ spec, ready }: { spec: CapabilitySpec; ready: boolean }) {
  const { t } = useI18n();
  const labelKey = ready ? spec.readyKey : spec.missingKey;
  return (
    <span
      className={badgeClassName(ready)}
      data-testid={`media-cap-${spec.id}`}
      data-ready={String(ready)}
    >
      {t(labelKey)}
    </span>
  );
}

export function MediaCapabilitiesBadges({ effective }: { effective: MediaRuntimeFlags }) {
  return (
    <div className="provider-row__head settings-actions" data-testid="media-capabilities">
      {CAPABILITY_SPECS.map((spec) => (
        <CapabilityBadge key={spec.id} spec={spec} ready={effective[spec.flagKey]} />
      ))}
    </div>
  );
}

function optionalText(key: MessageKey | undefined, t: Translate): string | undefined {
  if (!key) return undefined;
  return t(key);
}

function formatDefaultWithUnit(value: string, unit: string | undefined): string {
  if (!unit) return value;
  return `${value} ${unit}`;
}

function describedBy(id: string, hint: string | undefined): string | undefined {
  if (!hint) return undefined;
  return `${id}-hint`;
}

function invalidFlag(error: string | undefined): true | undefined {
  if (!error) return undefined;
  return true;
}

function UnitTag({ unit }: { unit: string | undefined }) {
  if (!unit) return null;
  return <span className="muted small">{unit}</span>;
}

function NumericFieldRow({
  spec,
  form,
  busy,
}: {
  spec: NumericFieldSpec;
  form: DraftForm<MediaDraft>;
  busy: boolean;
}) {
  const { t } = useI18n();
  const unit = optionalText(spec.unitKey, t);
  const hint = optionalText(spec.hintKey, t);
  const value = form.draft[spec.key];
  const fallback = DEFAULT_DRAFT[spec.key];
  const error = form.errors[spec.key];
  return (
    <FieldRow
      id={spec.id}
      label={t(spec.labelKey)}
      hint={hint}
      defaultText={formatDefaultWithUnit(fallback, unit)}
      isDefault={value === fallback}
      onRestore={() => form.set(spec.key, fallback)}
      busy={busy}
      error={error}
    >
      <div className="input-with-action">
        <input
          id={spec.id}
          type="number"
          min={spec.min}
          max={spec.max}
          step={spec.step}
          value={value}
          disabled={busy}
          aria-invalid={invalidFlag(error)}
          aria-describedby={describedBy(spec.id, hint)}
          onChange={(event) => form.set(spec.key, event.target.value)}
        />
        <UnitTag unit={unit} />
      </div>
    </FieldRow>
  );
}

function secretPlaceholder(sttApiKeySet: boolean, t: Translate): string | undefined {
  if (sttApiKeySet) return t('settingsEntries.common.keepSecret');
  return undefined;
}

function defaultOnOff(value: boolean, t: Translate): string {
  if (value) return t('settingsEntries.common.on');
  return t('settingsEntries.common.off');
}

function SttFields({
  form,
  sttApiKeySet,
  busy,
}: {
  form: DraftForm<MediaDraft>;
  sttApiKeySet: boolean;
  busy: boolean;
}) {
  const { t } = useI18n();
  const { draft } = form;
  return (
    <>
      <TextField
        id="field-media-sttBaseUrl"
        type="url"
        label={t('media.mediaSettings.sttBaseUrl')}
        hint={t('media.mediaSettings.sttBaseUrlHint')}
        placeholder={t('media.mediaSettings.sttBaseUrlPlaceholder')}
        value={draft.sttBaseUrl}
        disabled={busy}
        defaultText={t('settingsEntries.common.none')}
        isDefault={draft.sttBaseUrl === DEFAULT_DRAFT.sttBaseUrl}
        onRestore={() => form.set('sttBaseUrl', DEFAULT_DRAFT.sttBaseUrl)}
        onChange={(value) => form.set('sttBaseUrl', value)}
      />
      <TextField
        id="field-media-sttApiKey"
        type="password"
        label={t('media.mediaSettings.sttApiKey')}
        hint={t('media.mediaSettings.sttApiKeyHint')}
        placeholder={secretPlaceholder(sttApiKeySet, t)}
        value={draft.sttApiKey}
        disabled={busy}
        onChange={(value) => form.set('sttApiKey', value)}
      />
      <TextField
        id="field-media-sttModel"
        type="text"
        label={t('media.mediaSettings.sttModel')}
        hint={t('media.mediaSettings.sttModelHint')}
        placeholder={t('media.mediaSettings.sttModelPlaceholder')}
        value={draft.sttModel}
        disabled={busy}
        defaultText={DEFAULT_DRAFT.sttModel}
        isDefault={draft.sttModel === DEFAULT_DRAFT.sttModel}
        onRestore={() => form.set('sttModel', DEFAULT_DRAFT.sttModel)}
        onChange={(value) => form.set('sttModel', value)}
      />
      <TextField
        id="field-media-sttLanguage"
        type="text"
        label={t('media.mediaSettings.sttLanguage')}
        hint={t('media.mediaSettings.sttLanguageHint')}
        placeholder={t('media.mediaSettings.sttLanguagePlaceholder')}
        value={draft.sttLanguage}
        disabled={busy}
        defaultText={t('settingsEntries.common.none')}
        isDefault={draft.sttLanguage === DEFAULT_DRAFT.sttLanguage}
        onRestore={() => form.set('sttLanguage', DEFAULT_DRAFT.sttLanguage)}
        onChange={(value) => form.set('sttLanguage', value)}
      />
    </>
  );
}

function actionDisabled(dirty: boolean, busy: boolean): boolean {
  if (busy) return true;
  return !dirty;
}

function saveButtonLabel(busy: boolean, t: Translate): string {
  if (busy) return t('media.mediaSettings.saving');
  return t('media.mediaSettings.save');
}

function MediaSaveBar({
  dirty,
  busy,
  onSave,
  onReset,
}: {
  dirty: boolean;
  busy: boolean;
  onSave: () => void;
  onReset: () => void;
}) {
  const { t } = useI18n();
  const disabled = actionDisabled(dirty, busy);
  return (
    <div className="settings-savebar">
      <button
        type="button"
        className="btn btn-primary btn-sm"
        data-testid="media-settings-save"
        disabled={disabled}
        onClick={onSave}
      >
        {saveButtonLabel(busy, t)}
      </button>
      <button
        type="button"
        className="btn btn-ghost btn-sm"
        data-testid="media-settings-reset"
        disabled={disabled}
        onClick={onReset}
      >
        {t('media.mediaSettings.reset')}
      </button>
    </div>
  );
}

export function MediaSettingsForm({
  form,
  effective,
  sttApiKeySet,
  busy,
  onSave,
  onReset,
}: MediaSettingsFormProps) {
  const { t } = useI18n();
  return (
    <>
      <MediaCapabilitiesBadges effective={effective} />
      <SttFields form={form} sttApiKeySet={sttApiKeySet} busy={busy} />
      {MEDIA_VIDEO_SPECS.map((spec) => (
        <NumericFieldRow key={spec.key} spec={spec} form={form} busy={busy} />
      ))}
      <ToggleField
        id="field-media-videoExtractAudio"
        label={t('media.mediaSettings.videoExtractAudio')}
        hint={t('media.mediaSettings.videoExtractAudioHint')}
        checked={form.draft.videoExtractAudio}
        disabled={busy}
        defaultText={defaultOnOff(DEFAULT_MEDIA_SETTINGS.videoExtractAudio, t)}
        isDefault={form.draft.videoExtractAudio === DEFAULT_MEDIA_SETTINGS.videoExtractAudio}
        onRestore={() => form.set('videoExtractAudio', DEFAULT_MEDIA_SETTINGS.videoExtractAudio)}
        onChange={(next) => form.set('videoExtractAudio', next)}
      />
      {MEDIA_CACHE_SPECS.map((spec) => (
        <NumericFieldRow key={spec.key} spec={spec} form={form} busy={busy} />
      ))}
      <MediaSaveBar dirty={form.dirty} busy={busy} onSave={onSave} onReset={onReset} />
    </>
  );
}

function initialResponse(initialData?: MediaSettingsResponse): MediaSettingsResponse | null {
  return initialData ?? null;
}

function draftFromResponse(data: MediaSettingsResponse | null): MediaDraft | null {
  if (!data) return null;
  return mediaSettingsToDraft(data.settings);
}

function useMediaSettingsData(initialData?: MediaSettingsResponse): MediaDataState {
  const [data, setDataState] = useState<MediaSettingsResponse | null>(() =>
    initialResponse(initialData),
  );
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<SettingsStatus>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const reload = useCallback(async () => {
    setLoadError(null);
    try {
      const next = await getMediaSettings();
      if (mountedRef.current) setDataState(next);
    } catch (error) {
      if (mountedRef.current) setLoadError(errorText(error));
    }
  }, []);

  useEffect(() => {
    if (initialData) return;
    void reload();
  }, [initialData, reload]);

  const setData = useCallback((next: MediaSettingsResponse) => {
    setDataState(next);
    setLoadError(null);
  }, []);

  return { data, loadError, busy, status, setData, setBusy, setStatus, reload };
}

function runMediaSave(
  savedDraft: MediaDraft | null,
  form: DraftForm<MediaDraft>,
  state: MediaDataState,
  t: Translate,
): Promise<boolean> | undefined {
  if (!savedDraft) return undefined;
  return saveMediaSettingsDraft({
    form,
    baseline: savedDraft,
    t,
    patchSettings: patchMediaSettings,
    onSaved: state.setData,
    setBusy: state.setBusy,
    setStatus: state.setStatus,
  });
}

export function MediaSettingsCard({ initialData }: MediaSettingsCardProps = {}) {
  const { t } = useI18n();
  const state = useMediaSettingsData(initialData);
  const savedDraft = useMemo(() => draftFromResponse(state.data), [state.data]);
  const form = useDraftForm<MediaDraft>(savedDraft, DEFAULT_DRAFT);
  const onSave = () => runMediaSave(savedDraft, form, state, t);
  const onReset = () => {
    form.reset();
    state.setStatus(null);
  };
  return (
    <SettingsGroup
      id="card-media-settings"
      title={t('media.mediaSettings.title')}
      description={t('media.mediaSettings.subtitle')}
    >
      <LoadGate ready={state.data !== null} error={state.loadError} onRetry={() => void state.reload()}>
        {state.data ? (
          <MediaSettingsForm
            form={form}
            effective={state.data.effective}
            sttApiKeySet={Boolean(state.data.settings.sttApiKeySet)}
            busy={state.busy}
            onSave={onSave}
            onReset={onReset}
          />
        ) : null}
        <StatusLine status={state.status} />
      </LoadGate>
    </SettingsGroup>
  );
}
