'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { useI18n, type MessageKey } from '@/lib/i18n';
import {
  MODEL_PROVIDERS_CHANGED_EVENT,
  decodeModelValue,
  encodeModelValue,
  groupPickerOptionsByProvider,
  globalDefaultModelOptions,
  type ModelProvidersResponse,
  type ModelPickerOption,
  type PublicCatalogModel,
  type PublicModelProvider
} from '@/lib/model-providers';
import {
  MEDIA_PROFILES,
  MODEL_INPUT_MODALITIES,
  MODEL_PROVIDER_KINDS,
  type MediaProfile,
  type ModelInputModality,
  type ModelProviderKind as MultimodalProviderKind
} from '@/lib/types';
import { ModelSetupForm } from './ModelSetupForm';
import { SaveStatus } from './sections/settings/SaveStatus';
import { SettingsGroup, useAdvancedMode } from './ui';
import './sections/settings/settings.css';

export type ExtendedCatalogModel = PublicCatalogModel & {
  inputModalities?: ModelInputModality[];
};

export type ExtendedModelProvider = Omit<PublicModelProvider, 'kind' | 'models'> & {
  kind: MultimodalProviderKind;
  mediaProfile?: MediaProfile;
  models: ExtendedCatalogModel[];
};

export type ProviderEditDraft = {
  baseUrl: string;
  apiKey: string;
  kind: MultimodalProviderKind;
  mediaProfile: MediaProfile;
};

export type CreateProviderDraft = {
  name: string;
  kind: MultimodalProviderKind;
  mediaProfile?: MediaProfile;
  baseUrl: string;
  apiKey: string;
  manualModel?: string;
};

export const PROVIDER_KIND_LABEL_KEY: Record<MultimodalProviderKind, MessageKey> = {
  'openai-compatible': 'nav.kindOpenai',
  'anthropic-compatible': 'nav.kindAnthropic',
  'gemini-native': 'media.provider.geminiNative',
  heuristic: 'nav.kindHeuristic'
};

export const MEDIA_PROFILE_LABEL_KEY: Record<MediaProfile, MessageKey> = {
  openai: 'media.provider.profileOpenai',
  'qwen-omni': 'media.provider.profileQwenOmni'
};

export const MODALITY_LABEL_KEY: Record<ModelInputModality, MessageKey> = {
  text: 'media.provider.modalityText',
  image: 'media.provider.modalityImage',
  audio: 'media.provider.modalityAudio',
  video: 'media.provider.modalityVideo'
};

export const DEFAULT_BASE_URL_BY_KIND: Record<MultimodalProviderKind, string> = {
  'openai-compatible': 'https://api.openai.com/v1',
  'anthropic-compatible': 'https://api.anthropic.com/v1',
  'gemini-native': 'https://generativelanguage.googleapis.com/v1beta',
  heuristic: ''
};

export function asExtendedProviders(data: ModelProvidersResponse | null): ExtendedModelProvider[] {
  return (data?.catalog.providers ?? []) as unknown as ExtendedModelProvider[];
}

export function normalizeProviderKind(value: unknown): MultimodalProviderKind {
  return typeof value === 'string' && (MODEL_PROVIDER_KINDS as readonly string[]).includes(value)
    ? (value as MultimodalProviderKind)
    : 'openai-compatible';
}

export function normalizeMediaProfile(value: unknown): MediaProfile {
  return typeof value === 'string' && (MEDIA_PROFILES as readonly string[]).includes(value)
    ? (value as MediaProfile)
    : 'openai';
}

export function effectiveInputModalities(modalities?: readonly ModelInputModality[]): ModelInputModality[] {
  const set = new Set<string>(modalities ?? []);
  const canonical = MODEL_INPUT_MODALITIES.filter((m) => set.has(m));
  return canonical.length > 0 ? canonical : ['text'];
}

export function toggleInputModality(
  current: readonly ModelInputModality[] | undefined,
  modality: ModelInputModality,
  checked: boolean
): ModelInputModality[] {
  const next = new Set<ModelInputModality>(effectiveInputModalities(current));
  if (checked) next.add(modality);
  else next.delete(modality);
  const remaining = MODEL_INPUT_MODALITIES.filter((m) => next.has(m));
  return remaining.length > 0 ? remaining : effectiveInputModalities(current);
}

export function buildModelsWithModalities(
  models: readonly ExtendedCatalogModel[],
  modelId: string,
  inputModalities: ModelInputModality[]
): ExtendedCatalogModel[] {
  return models.map((m) => (m.id === modelId ? { ...m, inputModalities } : m));
}

export function nextBaseUrlForKindSwitch(
  currentUrl: string,
  prevKind: MultimodalProviderKind,
  nextKind: MultimodalProviderKind
): string {
  const trimmed = currentUrl.trim();
  if (!trimmed || trimmed === DEFAULT_BASE_URL_BY_KIND[prevKind]) {
    return DEFAULT_BASE_URL_BY_KIND[nextKind];
  }
  return currentUrl;
}

export function showEditBaseUrl(
  advanced: boolean,
  editKind: MultimodalProviderKind,
  currentKind: MultimodalProviderKind
): boolean {
  return advanced || editKind !== currentKind;
}

function isClearedHeuristicUrl(draft: ProviderEditDraft, current: ExtendedModelProvider): boolean {
  return draft.kind === 'heuristic' && !draft.baseUrl.trim() && Boolean(current.baseUrl.trim());
}

function changedBaseUrl(draft: ProviderEditDraft, current: ExtendedModelProvider): string | undefined {
  if (isClearedHeuristicUrl(draft, current)) return '';
  const next = draft.baseUrl.trim();
  return next && next !== current.baseUrl.trim() ? next : undefined;
}

function changedMediaProfile(draft: ProviderEditDraft, current: ExtendedModelProvider): MediaProfile | undefined {
  if (draft.kind !== 'openai-compatible') return undefined;
  const changed = draft.mediaProfile !== normalizeMediaProfile(current.mediaProfile) || draft.kind !== current.kind;
  return changed ? draft.mediaProfile : undefined;
}

function editPatchEntries(draft: ProviderEditDraft, current: ExtendedModelProvider): Array<[string, unknown]> {
  return [
    ['baseUrl', changedBaseUrl(draft, current)],
    ['apiKey', draft.apiKey.trim() || undefined],
    ['kind', draft.kind !== current.kind ? draft.kind : undefined],
    ['mediaProfile', changedMediaProfile(draft, current)]
  ];
}

export function buildProviderEditPatch(
  draft: ProviderEditDraft,
  current: ExtendedModelProvider
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const [key, value] of editPatchEntries(draft, current)) {
    if (value !== undefined) patch[key] = value;
  }
  return patch;
}

function createMediaProfilePart(kind: MultimodalProviderKind, mediaProfile?: MediaProfile): Record<string, unknown> {
  return kind === 'openai-compatible' ? { mediaProfile: normalizeMediaProfile(mediaProfile) } : {};
}

function createModelsPart(manualModel?: string): Record<string, unknown> {
  const modelId = (manualModel ?? '').trim();
  return modelId ? { models: [{ id: modelId, enabled: true }] } : {};
}

export function buildCreateProviderPayload(draft: CreateProviderDraft): Record<string, unknown> {
  return {
    name: draft.name.trim(),
    kind: draft.kind,
    baseUrl: draft.baseUrl.trim(),
    apiKey: draft.apiKey.trim(),
    useJsonMode: true,
    ...createMediaProfilePart(draft.kind, draft.mediaProfile),
    ...createModelsPart(draft.manualModel)
  };
}

export function canSubmitCreateProvider(
  kind: MultimodalProviderKind,
  baseUrl: string,
  apiKey: string,
  saving: boolean
): boolean {
  if (saving) return false;
  if (kind === 'heuristic') return true;
  return Boolean(baseUrl.trim() && apiKey.trim());
}

export type ModelProvidersCardProps = {
  onCatalogChange?: (data: ModelProvidersResponse) => void;
  heading?: string;
  inDialog?: boolean;
  onDone?: () => void;
};

function showEmptyConfigureHint(loadState: 'loading' | 'ready' | 'failed', count: number, adding: boolean): boolean {
  return loadState === 'ready' && count === 0 && !adding;
}

function showModelAddBar(inDialog: boolean | undefined, uiCount: number, adding: boolean): boolean {
  return !(inDialog && uiCount === 0 && adding);
}

const JSON_HEADERS = { 'Content-Type': 'application/json' };

type Notice = { kind: 'ok' | 'error'; text: string } | null;
type ScanResponse = ModelProvidersResponse & { ok?: boolean; error?: string; scanned?: number };

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function noticeFromEditScan(next: ScanResponse, t: ReturnType<typeof useI18n>['t']): Notice {
  if (next.ok === false) {
    return { kind: 'error', text: next.error || t('more.scanFailed') };
  }
  return { kind: 'ok', text: t('settings.model.list.keyUpdated', { count: next.scanned ?? 0 }) };
}

async function postCreateProvider(draft: CreateProviderDraft): Promise<ModelProvidersResponse> {
  return (await api('/api/model-providers', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(buildCreateProviderPayload(draft))
  })) as ModelProvidersResponse;
}

function providerStatus(p: ExtendedModelProvider): 'error' | 'ok' | 'unchecked' | 'builtin' {
  if (p.source === 'builtin' || p.kind === 'heuristic') return 'builtin';
  if (p.scanError) return 'error';
  if (p.scannedAt || p.models.some((m) => m.enabled)) return 'ok';
  return 'unchecked';
}

export type ProviderKindSelectProps = {
  value: MultimodalProviderKind;
  onChange: (kind: MultimodalProviderKind) => void;
  disabled?: boolean;
  testId?: string;
};

export function ProviderKindSelect({ value, onChange, disabled, testId }: ProviderKindSelectProps) {
  const { t } = useI18n();
  return (
    <label className="field">
      <span>{t('nav.protocol')}</span>
      <select
        data-testid={testId}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(normalizeProviderKind(e.target.value))}
      >
        {MODEL_PROVIDER_KINDS.map((kind) => (
          <option key={kind} value={kind}>
            {t(PROVIDER_KIND_LABEL_KEY[kind])}
          </option>
        ))}
      </select>
    </label>
  );
}

export type ProviderMediaProfileFieldProps = {
  kind: MultimodalProviderKind;
  value: MediaProfile;
  onChange: (profile: MediaProfile) => void;
  disabled?: boolean;
  testId?: string;
};

export function ProviderMediaProfileField({
  kind,
  value,
  onChange,
  disabled,
  testId
}: ProviderMediaProfileFieldProps) {
  const { t } = useI18n();
  if (kind !== 'openai-compatible') return null;
  return (
    <label className="field">
      <span>{t('media.provider.protocolProfile')}</span>
      <select
        data-testid={testId}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(normalizeMediaProfile(e.target.value))}
      >
        {MEDIA_PROFILES.map((profile) => (
          <option key={profile} value={profile}>
            {t(MEDIA_PROFILE_LABEL_KEY[profile])}
          </option>
        ))}
      </select>
    </label>
  );
}

export type ProviderProtocolMetaProps = {
  provider: Pick<ExtendedModelProvider, 'id' | 'kind' | 'mediaProfile'>;
};

export function ProviderProtocolMeta({ provider }: ProviderProtocolMetaProps) {
  const { t } = useI18n();
  const kind = normalizeProviderKind(provider.kind);
  const showQwenOmni = kind === 'openai-compatible' && provider.mediaProfile === 'qwen-omni';
  return (
    <span className="status-pill" data-testid={`provider-protocol-${provider.id}`}>
      {t(PROVIDER_KIND_LABEL_KEY[kind])}
      {showQwenOmni ? ` · ${t('media.provider.profileQwenOmni')}` : ''}
    </span>
  );
}

export type ProviderEditPanelProps = {
  provider: ExtendedModelProvider;
  advanced: boolean;
  busy: boolean;
  editApiKey: string;
  editBaseUrl: string;
  editKind: MultimodalProviderKind;
  editMediaProfile: MediaProfile;
  onEditApiKey: (value: string) => void;
  onEditBaseUrl: (value: string) => void;
  onEditKind: (kind: MultimodalProviderKind) => void;
  onEditMediaProfile: (profile: MediaProfile) => void;
  onSave: () => void;
};

export function ProviderEditPanel({
  provider,
  advanced,
  busy,
  editApiKey,
  editBaseUrl,
  editKind,
  editMediaProfile,
  onEditApiKey,
  onEditBaseUrl,
  onEditKind,
  onEditMediaProfile,
  onSave
}: ProviderEditPanelProps) {
  const { t } = useI18n();
  const baseUrlVisible = showEditBaseUrl(advanced, editKind, normalizeProviderKind(provider.kind));
  return (
    <div className="row-3 provider-row__panel" data-testid={`provider-edit-panel-${provider.id}`}>
      <label className="field">
        <span>{t('settings.model.apiKey')}</span>
        <input
          type="password"
          data-testid={`provider-edit-key-${provider.id}`}
          value={editApiKey}
          onChange={(e) => onEditApiKey(e.target.value)}
          placeholder={t('more.apiKeyKeep')}
          autoComplete="off"
        />
      </label>
      <ProviderKindSelect
        testId={`provider-edit-kind-${provider.id}`}
        value={editKind}
        disabled={busy}
        onChange={onEditKind}
      />
      <ProviderMediaProfileField
        testId={`provider-edit-profile-${provider.id}`}
        kind={editKind}
        value={editMediaProfile}
        disabled={busy}
        onChange={onEditMediaProfile}
      />
      {baseUrlVisible ? (
        <label className="field">
          <span>{t('nav.baseUrl')}</span>
          <input
            data-testid={`provider-edit-url-${provider.id}`}
            value={editBaseUrl}
            onChange={(e) => onEditBaseUrl(e.target.value)}
            placeholder={DEFAULT_BASE_URL_BY_KIND[editKind]}
            autoComplete="off"
            spellCheck={false}
          />
        </label>
      ) : null}
      <button
        type="button"
        className="btn btn-primary btn-sm"
        data-testid={`provider-edit-save-${provider.id}`}
        disabled={busy}
        onClick={onSave}
      >
        {t('more.saveAndRediscover')}
      </button>
    </div>
  );
}

export type ModelInputModalitiesEditorProps = {
  modelId: string;
  inputModalities?: readonly ModelInputModality[];
  busy: boolean;
  editable: boolean;
  onChange: (nextModalities: ModelInputModality[]) => void;
};

export function ModelInputModalitiesEditor({
  modelId,
  inputModalities,
  busy,
  editable,
  onChange
}: ModelInputModalitiesEditorProps) {
  const { t } = useI18n();
  const active = new Set(effectiveInputModalities(inputModalities));
  const disabled = busy || !editable;
  return (
    <div
      className="model-modalities"
      role="group"
      aria-label={t('media.provider.inputModalities')}
      data-testid={`model-modalities-${modelId}`}
      style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--ui-space-2)' }}
    >
      <span className="muted small">{t('media.provider.inputModalities')}</span>
      {MODEL_INPUT_MODALITIES.map((modality) => (
        <label key={modality} className="toggle">
          <input
            type="checkbox"
            data-testid={`model-modality-${modelId}-${modality}`}
            checked={active.has(modality)}
            disabled={disabled}
            onChange={(e) => onChange(toggleInputModality(inputModalities, modality, e.target.checked))}
          />
          <span>{t(MODALITY_LABEL_KEY[modality])}</span>
        </label>
      ))}
    </div>
  );
}

export type MultimodalProviderCreateFormProps = {
  onCreated: (data: ModelProvidersResponse) => void;
  initialKind?: MultimodalProviderKind;
};

export function MultimodalProviderCreateForm({
  onCreated,
  initialKind = 'openai-compatible'
}: MultimodalProviderCreateFormProps) {
  const { t } = useI18n();
  const [name, setName] = useState('');
  const [kind, setKind] = useState<MultimodalProviderKind>(initialKind);
  const [mediaProfile, setMediaProfile] = useState<MediaProfile>('openai');
  const [baseUrl, setBaseUrl] = useState(DEFAULT_BASE_URL_BY_KIND[initialKind]);
  const [apiKey, setApiKey] = useState('');
  const [manualModel, setManualModel] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const canSubmit = canSubmitCreateProvider(kind, baseUrl, apiKey, saving);

  const edit = <T,>(setter: (val: T) => void) => (val: T) => {
    setter(val);
    setSaved(false);
  };

  const handleKindChange = (nextKind: MultimodalProviderKind) => {
    setBaseUrl((cur) => nextBaseUrlForKindSwitch(cur, kind, nextKind));
    setKind(nextKind);
    setSaved(false);
  };

  const handleSubmit = async () => {
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const next = await postCreateProvider({ name, kind, mediaProfile, baseUrl, apiKey, manualModel });
      setName('');
      setApiKey('');
      setManualModel('');
      setSaved(true);
      onCreated(next);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section
      className="provider-row__panel"
      data-testid="multimodal-provider-create"
      aria-label={t('more.addProvider')}
    >
      <div className="muted small" data-testid="multimodal-create-heading">
        {`${t('more.addProvider')} · ${t('nav.protocol')}`}
      </div>
      <div className="row-3">
        <label className="field">
          <span>{t('settings.model.name')}</span>
          <input
            data-testid="multimodal-create-name"
            value={name}
            onChange={(e) => edit(setName)(e.target.value)}
            placeholder={t('settings.model.namePlaceholder')}
            disabled={saving}
            autoComplete="off"
          />
        </label>
        <ProviderKindSelect
          testId="multimodal-create-kind"
          value={kind}
          disabled={saving}
          onChange={handleKindChange}
        />
        <ProviderMediaProfileField
          testId="multimodal-create-profile"
          kind={kind}
          value={mediaProfile}
          disabled={saving}
          onChange={edit(setMediaProfile)}
        />
        <label className="field">
          <span>{t('nav.baseUrl')}</span>
          <input
            data-testid="multimodal-create-url"
            value={baseUrl}
            onChange={(e) => edit(setBaseUrl)(e.target.value)}
            placeholder={DEFAULT_BASE_URL_BY_KIND[kind]}
            disabled={saving}
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <label className="field">
          <span>{t('settings.model.apiKey')}</span>
          <input
            type="password"
            data-testid="multimodal-create-key"
            value={apiKey}
            onChange={(e) => edit(setApiKey)(e.target.value)}
            placeholder={t('settings.model.apiKeyPlaceholder')}
            disabled={saving}
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <label className="field">
          <span>{t('settings.model.manualModel')}</span>
          <input
            data-testid="multimodal-create-model"
            value={manualModel}
            onChange={(e) => edit(setManualModel)(e.target.value)}
            placeholder={t('settings.model.manualModelPlaceholder')}
            disabled={saving}
            autoComplete="off"
            spellCheck={false}
          />
        </label>
      </div>
      {error ? <SaveStatus state="error" error={error} /> : null}
      {saved ? <SaveStatus state="saved" savedLabel={t('common.saved')} /> : null}
      <div className="provider-row__actions">
        <button
          type="button"
          className="btn btn-primary btn-sm"
          data-testid="multimodal-create-submit"
          disabled={!canSubmit}
          onClick={() => void handleSubmit()}
        >
          {t('common.save')}
        </button>
      </div>
    </section>
  );
}

function AddProviderPanel({
  onSaved,
  onCancel,
  onDone
}: {
  onSaved: (next: ModelProvidersResponse) => void;
  onCancel: () => void;
  onDone?: () => void;
}) {
  return (
    <div className="model-add-panel">
      <ModelSetupForm onSaved={onSaved} onCancel={onCancel} onDone={onDone} />
      <MultimodalProviderCreateForm onCreated={onSaved} />
    </div>
  );
}

export function ModelProvidersCard({ onCatalogChange, heading, inDialog, onDone }: ModelProvidersCardProps) {
  const { t } = useI18n();
  const [advanced] = useAdvancedMode();
  const [data, setData] = useState<ModelProvidersResponse | null>(null);
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [adding, setAdding] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editBaseUrl, setEditBaseUrl] = useState('');
  const [editApiKey, setEditApiKey] = useState('');
  const [editKind, setEditKind] = useState<MultimodalProviderKind>('openai-compatible');
  const [editMediaProfile, setEditMediaProfile] = useState<MediaProfile>('openai');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [addDraft, setAddDraft] = useState<Record<string, string>>({});
  const autoOpenedRef = useRef(false);
  const onCatalogChangeRef = useRef(onCatalogChange);
  onCatalogChangeRef.current = onCatalogChange;
  const loadedRef = useRef(false);

  const apply = useCallback((next: ModelProvidersResponse) => {
    setData(next);
    onCatalogChangeRef.current?.(next);
    if (loadedRef.current) window.dispatchEvent(new Event(MODEL_PROVIDERS_CHANGED_EVENT));
    loadedRef.current = true;
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const next = (await api('/api/model-providers')) as ModelProvidersResponse;
        if (!cancelled) {
          apply(next);
          setLoadState('ready');
        }
      } catch {
        if (!cancelled) {
          setData(null);
          setLoadState('failed');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [apply]);

  const providers = asExtendedProviders(data);
  const uiProviders = providers.filter((p) => p.source === 'ui');
  const defaultOptions = globalDefaultModelOptions(data);
  const configuredDefaultRef = data?.catalog.defaultRef ?? null;
  const defaultRef = defaultOptions.find((o) => o.providerId === configuredDefaultRef?.providerId && o.modelId === configuredDefaultRef?.modelId) ?? null;

  useEffect(() => {
    if (autoOpenedRef.current || !data) return;
    autoOpenedRef.current = true;
    if (uiProviders.length === 0) setAdding(true);
  }, [data, uiProviders.length]);

  const run = async (task: () => Promise<void>) => {
    setBusy(true);
    setNotice(null);
    try {
      await task();
    } catch (e) {
      setNotice({ kind: 'error', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const patchProvider = async (id: string, body: Record<string, unknown>) =>
    (await api(`/api/model-providers/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify(body)
    })) as ModelProvidersResponse;

  const scan = (id: string) =>
    run(async () => {
      const next = (await api(`/api/model-providers/${encodeURIComponent(id)}/scan`, {
        method: 'POST'
      })) as ModelProvidersResponse & { ok?: boolean; error?: string; scanned?: number };
      apply(next);
      setNotice(
        next.ok === false
          ? { kind: 'error', text: next.error || t('more.scanFailed') }
          : { kind: 'ok', text: t('more.scanned', { count: next.scanned ?? 0 }) }
      );
    });

  const remove = (id: string) =>
    run(async () => {
      apply((await api(`/api/model-providers/${encodeURIComponent(id)}`, { method: 'DELETE' })) as ModelProvidersResponse);
      setConfirmDeleteId(null);
      setNotice({ kind: 'ok', text: t('more.deleted') });
    });

  const setDefault = (providerId: string, modelId: string) =>
    run(async () => {
      try {
        apply(
        (await api('/api/model-providers/default', {
          method: 'PATCH',
          headers: JSON_HEADERS,
          body: JSON.stringify({ defaultRef: { providerId, modelId } })
        })) as ModelProvidersResponse
        );
        setNotice({ kind: 'ok', text: t('settings.model.globalDefault.saved', { model: modelId }) });
      } catch {
        setNotice({ kind: 'error', text: t('settings.model.globalDefault.saveFailed') });
      }
    });

  const addModel = (provider: ExtendedModelProvider, rawId: string) => {
    const modelId = rawId.trim();
    if (!modelId) {
      setNotice({ kind: 'error', text: t('more.fillModelId') });
      return Promise.resolve();
    }
    return run(async () => {
      const exists = provider.models.some((m) => m.id === modelId);
      const models = exists
        ? provider.models.map((m) => (m.id === modelId ? { ...m, enabled: true } : m))
        : [...provider.models, { id: modelId, enabled: true }];
      apply(await patchProvider(provider.id, { models }));
      setAddDraft((cur) => ({ ...cur, [provider.id]: '' }));
      setNotice({ kind: 'ok', text: t('more.addedModel', { model: modelId }) });
    });
  };

  const toggleModel = (provider: ExtendedModelProvider, modelId: string, enabled: boolean) =>
    run(async () => {
      const models = provider.models.map((m) => (m.id === modelId ? { ...m, enabled } : m));
      apply(await patchProvider(provider.id, { models }));
    });

  const updateModelModalities = (
    provider: ExtendedModelProvider,
    modelId: string,
    inputModalities: ModelInputModality[]
  ) =>
    run(async () => {
      const models = buildModelsWithModalities(provider.models, modelId, inputModalities);
      apply(await patchProvider(provider.id, { models }));
    });

  const toggleEdit = (provider: ExtendedModelProvider) => {
    setEditingId(editingId === provider.id ? null : provider.id);
    setEditBaseUrl(provider.baseUrl);
    setEditApiKey('');
    setEditKind(normalizeProviderKind(provider.kind));
    setEditMediaProfile(normalizeMediaProfile(provider.mediaProfile));
  };

  const changeEditKind = (nextKind: MultimodalProviderKind) => {
    setEditBaseUrl((cur) => nextBaseUrlForKindSwitch(cur, editKind, nextKind));
    setEditKind(nextKind);
  };

  const saveEdit = (provider: ExtendedModelProvider) =>
    run(async () => {
      const patch = buildProviderEditPatch(
        { baseUrl: editBaseUrl, apiKey: editApiKey, kind: editKind, mediaProfile: editMediaProfile },
        provider
      );
      if (!Object.keys(patch).length) {
        setNotice({ kind: 'error', text: t('more.fillUrlOrKey') });
        return;
      }
      apply(await patchProvider(provider.id, patch));
      setEditApiKey('');
      setEditingId(null);
      const next = (await api(`/api/model-providers/${encodeURIComponent(provider.id)}/scan`, {
        method: 'POST'
      })) as ScanResponse;
      apply(next);
      setNotice(noticeFromEditScan(next, t));
    });

  const grouped = groupPickerOptionsByProvider(defaultOptions);
  const defaultLabel = (() => {
    if (!defaultRef) return null;
    const p = providers.find((x) => x.id === defaultRef.providerId);
    return `${p?.name ?? defaultRef.providerId} / ${defaultRef.modelId}`;
  })();

  return (
    <div className="card" id="card-model-providers">
      <SettingsGroup
        title={heading ?? t('more.modelProvidersTitle')}
        description={`${t('settings.model.desc')}${data?.effective.source === 'env' ? ` ${t('more.modelProvidersEnvFallback')}` : ''}`}
      >
        {notice?.kind === 'error' ? <SaveStatus state="error" error={notice.text} /> : null}
        {notice?.kind === 'ok' ? <SaveStatus state="saved" savedLabel={notice.text} /> : null}

        <GlobalDefaultModelSelect grouped={grouped} defaultRef={defaultRef} defaultLabel={defaultLabel} busy={busy} setDefault={setDefault} />
        <p className="muted small">{t('settings.model.globalDefault.description')}</p>
        {showEmptyConfigureHint(loadState, defaultOptions.length, adding) ? (
          <div className="empty-hint">
            {t('settings.model.globalDefault.empty')}
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setAdding(true)}>
              {t('settings.model.globalDefault.configure')}
            </button>
          </div>
        ) : null}

        {showModelAddBar(inDialog, uiProviders.length, adding) ? (
          <div className="model-add-bar">
            <button
              type="button"
              className={`btn btn-sm${adding ? ' btn-ghost' : ' btn-primary'}`}
              aria-expanded={adding}
              onClick={() => setAdding((v) => !v)}
            >
              {adding ? t('more.collapseAdd') : t('more.addProvider')}
            </button>
          </div>
        ) : null}
        {adding ? (
          <AddProviderPanel
            onSaved={(next) => apply(next)}
            onCancel={() => setAdding(false)}
            onDone={onDone}
          />
        ) : null}

        <div className="provider-list">
          {loadState === 'loading' ? <div className="empty-hint">{t('common.loading')}</div> : null}
          {loadState === 'failed' ? <div className="empty-hint">{t('settings.model.list.loadFailed')}</div> : null}
          {loadState === 'ready' && providers.length === 0 ? <div className="empty-hint">{t('more.noProviders')}</div> : null}
          {providers.map((p) => {
            const status = providerStatus(p);
            const isUi = p.source === 'ui';
            const enabledCount = p.models.filter((m) => m.enabled).length;
            return (
              <article key={p.id} className="provider-row" data-testid={`provider-${p.id}`}>
                <div className="provider-row__head">
                  <strong>{p.name}</strong>
                  <span className={`status-pill status-pill--${status}`}>
                    {t(`settings.model.list.status.${status}`)}
                  </span>
                  <ProviderProtocolMeta provider={p} />
                  <span className="muted small provider-row__meta">
                    {isUi ? p.apiKeyMasked || t('more.noKey') : p.source === 'env' ? t('more.fromEnv') : t('more.builtin')}
                    {' · '}
                    {t('settings.model.list.modelCount', { count: enabledCount })}
                  </span>
                </div>
                {advanced && p.baseUrl ? (
                  <div className="muted small">
                    {p.baseUrl}
                    {p.scannedAt ? t('more.scannedAt', { at: p.scannedAt.slice(0, 19).replace('T', ' ') }) : ''}
                  </div>
                ) : null}
                {p.scanError ? <div className="muted err small">{p.scanError}</div> : null}
                {isUi ? (
                  <div className="provider-row__actions">
                    <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void scan(p.id)}>
                      {t('settings.model.list.retest')}
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={busy}
                      onClick={() => toggleEdit(p)}
                    >
                      {editingId === p.id ? t('more.cancelEdit') : t('settings.model.list.changeKey')}
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      aria-expanded={openId === p.id}
                      onClick={() => setOpenId(openId === p.id ? null : p.id)}
                    >
                      {t('settings.model.list.manageModels')}
                    </button>
                    {confirmDeleteId === p.id ? (
                      <>
                        <button type="button" className="btn btn-danger btn-sm" disabled={busy} onClick={() => void remove(p.id)}>
                          {t('settings.model.list.confirmDelete')}
                        </button>
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirmDeleteId(null)}>
                          {t('common.cancel')}
                        </button>
                      </>
                    ) : (
                      <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setConfirmDeleteId(p.id)}>
                        {t('more.delete')}
                      </button>
                    )}
                  </div>
                ) : null}
                {editingId === p.id ? (
                  <ProviderEditPanel
                    provider={p}
                    advanced={advanced}
                    busy={busy}
                    editApiKey={editApiKey}
                    editBaseUrl={editBaseUrl}
                    editKind={editKind}
                    editMediaProfile={editMediaProfile}
                    onEditApiKey={setEditApiKey}
                    onEditBaseUrl={setEditBaseUrl}
                    onEditKind={changeEditKind}
                    onEditMediaProfile={setEditMediaProfile}
                    onSave={() => void saveEdit(p)}
                  />
                ) : null}
                {openId === p.id && isUi ? (
                  <div className="provider-row__panel">
                    {isUi ? (
                      <div className="model-add-row">
                        <label className="field">
                          <span>{t('more.addModelId')}</span>
                          <input
                            value={addDraft[p.id] ?? ''}
                            onChange={(e) => setAddDraft((cur) => ({ ...cur, [p.id]: e.target.value }))}
                            placeholder={t('more.addModelPlaceholder')}
                            autoComplete="off"
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                void addModel(p, addDraft[p.id] ?? '');
                              }
                            }}
                          />
                        </label>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={busy || !(addDraft[p.id] ?? '').trim()}
                          onClick={() => void addModel(p, addDraft[p.id] ?? '')}
                        >
                          {t('more.add')}
                        </button>
                      </div>
                    ) : null}
                    {p.models.length ? (
                      <ul className="model-scan-list">
                        {p.models.map((m) => (
                          <li key={m.id}>
                            <label className="toggle">
                              <input
                                type="checkbox"
                                checked={m.enabled}
                                disabled={busy || !isUi}
                                onChange={(e) => void toggleModel(p, m.id, e.target.checked)}
                              />
                              <code>{m.id}</code>
                              {defaultRef?.providerId === p.id && defaultRef.modelId === m.id ? (
                                <span className="status-pill status-pill--ok">{t('settings.model.list.defaultBadge')}</span>
                              ) : null}
                            </label>
                            <label>{t('botWork.fallbackWindow')}<input type="number" min={1024} defaultValue={m.contextWindow??''} disabled={busy||!isUi} onBlur={e=>{const contextWindow=Number(e.target.value);if(contextWindow>=1024&&contextWindow!==m.contextWindow)void run(async()=>{apply(await patchProvider(p.id,{models:p.models.map(model=>model.id===m.id?{...model,contextWindow}:model)}));});}}/></label>
                            <ModelInputModalitiesEditor
                              modelId={m.id}
                              inputModalities={m.inputModalities}
                              busy={busy}
                              editable={isUi}
                              onChange={(next) => void updateModelModalities(p, m.id, next)}
                            />
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              disabled={busy || !m.enabled}
                              onClick={() => void setDefault(p.id, m.id)}
                            >
                              {t('settings.model.list.makeDefault')}
                            </button>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <div className="muted small">{t('more.noModelsFound')}</div>
                    )}
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      </SettingsGroup>
    </div>
  );
}

/** The global default stays controlled by the saved catalog, including failed saves. */
function GlobalDefaultModelSelect({ grouped, defaultRef, defaultLabel, busy, setDefault }: { grouped: ReturnType<typeof groupPickerOptionsByProvider>; defaultRef: ModelPickerOption | null; defaultLabel: string | null; busy: boolean; setDefault: (providerId: string, modelId: string) => Promise<void> }) {
  const { t } = useI18n();
  return (
    <div className="model-default-row">
      <label htmlFor="model-default-select">{t('settings.model.globalDefault.title')}</label>
      <select
        id="model-default-select"
        value={defaultRef ? encodeModelValue(defaultRef) : ''}
        disabled={busy || grouped.length === 0}
        onChange={(e) => {
          const ref = decodeModelValue(e.target.value);
          if (ref) void setDefault(ref.providerId, ref.modelId);
        }}
      >
        {!defaultRef ? <option value="">{t('settings.model.globalDefault.empty')}</option> : null}
        {grouped.map((g) => (
          <optgroup key={g.providerId} label={g.providerName}>
            {g.options.map((o) => (
              <option key={encodeModelValue(o)} value={encodeModelValue(o)}>
                {o.modelId}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
      {defaultLabel ? <span className="muted small">{defaultLabel}</span> : null}
    </div>
  );
}
