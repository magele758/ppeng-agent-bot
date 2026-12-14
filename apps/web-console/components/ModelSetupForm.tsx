'use client';

import { useMemo, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { useI18n, type I18nContextValue, type MessageKey } from '@/lib/i18n';
import {
  MODEL_PROVIDER_PRESETS,
  apiKeyAfterPresetSwitch,
  baseUrlFromModelsEndpoint,
  classifyScanError,
  defaultEnabledModelIds,
  pickDefaultModel,
  shouldApplyDerivedModelsBaseUrl,
  type ModelProviderKind,
  type ModelProvidersResponse,
  type PreviewScanResponse,
  type PublicModelProvider,
  type RemoteModelHint
} from '@/lib/model-providers';
import { SaveStatus } from './sections/settings/SaveStatus';
import { useAdvancedMode } from './ui';
import './sections/settings/settings.css';

const KIND_IDS: ModelProviderKind[] = ['openai-compatible', 'anthropic-compatible'];
const JSON_HEADERS = { 'Content-Type': 'application/json' };

type TestState = 'idle' | 'testing' | 'ok' | 'error';
type Translate = I18nContextValue['t'];

export type ModelSetupFormProps = {
  onSaved: (data: ModelProvidersResponse & { provider?: PublicModelProvider }) => void;
  onCancel?: () => void;
  onDone?: () => void;
};

function presetLabel(id: string, fallback: string, t: Translate): string {
  if (id === 'custom') return t('settings.model.customProvider');
  if (id === 'siliconflow') return t('settings.model.presetSiliconflow');
  return fallback;
}

function kindLabel(id: ModelProviderKind, t: Translate): string {
  switch (id) {
    case 'openai-compatible':
      return t('nav.kindOpenai');
    case 'anthropic-compatible':
      return t('nav.kindAnthropic');
    case 'heuristic':
      return t('nav.kindHeuristic');
    default: {
      const _exhaustive: never = id;
      return _exhaustive;
    }
  }
}

function formatScanError(raw: string | undefined, t: Translate): string {
  const kindOfError = classifyScanError(raw);
  if (kindOfError === 'unknown') {
    return t('settings.model.errors.unknown', { detail: (raw ?? '').slice(0, 160) || '—' });
  }
  return t(`settings.model.errors.${kindOfError}` as MessageKey);
}

function messageFromError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function createProviderRecord(
  existingId: string | null,
  body: Record<string, unknown>,
  onCreatedId: (id: string) => void
): Promise<{ providerId: string | null; created: (ModelProvidersResponse & { provider?: PublicModelProvider }) | null }> {
  if (existingId) return { providerId: existingId, created: null };
  const created = (await api('/api/model-providers', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(body)
  })) as ModelProvidersResponse & { provider?: PublicModelProvider };
  const providerId = created.provider?.id ?? null;
  if (providerId) onCreatedId(providerId);
  return { providerId, created };
}

async function patchGlobalDefault(
  providerId: string,
  modelId: string,
  provider?: PublicModelProvider
): Promise<ModelProvidersResponse & { provider?: PublicModelProvider }> {
  const next = (await api('/api/model-providers/default', {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify({ defaultRef: { providerId, modelId } })
  })) as ModelProvidersResponse;
  return provider ? { ...next, provider } : next;
}

async function persistProviderAndDefault(params: {
  existingProviderId: string | null;
  onCreatedProviderId: (id: string) => void;
  body: Record<string, unknown>;
  selected: string;
}): Promise<ModelProvidersResponse & { provider?: PublicModelProvider }> {
  const { providerId, created } = await createProviderRecord(
    params.existingProviderId,
    params.body,
    params.onCreatedProviderId
  );
  if (!providerId) return created as ModelProvidersResponse & { provider?: PublicModelProvider };
  return patchGlobalDefault(providerId, params.selected, created?.provider);
}

function buildModelsPayload(models: RemoteModelHint[], enabledIds: string[], selected: string) {
  const known = new Set(models.map((m) => m.id));
  const all: RemoteModelHint[] = known.has(selected) ? models : [...models, { id: selected }];
  const enabled = new Set(enabledIds);
  enabled.add(selected);
  return all.map((m) => ({ id: m.id, ownedBy: m.ownedBy, enabled: enabled.has(m.id) }));
}

function resolveProviderName(name: string, suggestedName: string, presetId: string, fallback: string, t: Translate): string {
  return name.trim() || suggestedName || presetLabel(presetId, fallback, t);
}

function WizardDoneView({
  model,
  onStartOver,
  onDone,
  t
}: {
  model: string;
  onStartOver: () => void;
  onDone?: () => void;
  t: Translate;
}) {
  return (
    <section className="model-wizard model-wizard--done" id="model-wizard" aria-label={t('settings.model.wizardTitle')}>
      <SaveStatus state="saved" savedLabel={t('settings.model.savedUse', { name: model })} />
      <div className="model-wizard__actions">
        <button type="button" className="btn btn-secondary btn-sm" onClick={onStartOver}>
          {t('settings.model.addAnother')}
        </button>
        {onDone ? (
          <button type="button" className="btn btn-primary btn-sm" onClick={onDone}>
            {t('settings.model.done')}
          </button>
        ) : null}
      </div>
    </section>
  );
}

function WizardProviderStep({
  presetId,
  saving,
  onChoose,
  t
}: {
  presetId: string;
  saving: boolean;
  onChoose: (id: string) => void;
  t: Translate;
}) {
  return (
    <div className="wizard-step">
      <h4 className="wizard-step__title">
        <span className="wizard-step__n" aria-hidden="true">1</span>
        {t('settings.model.stepProvider')}
      </h4>
      <div className="chip-row" role="radiogroup" aria-label={t('settings.model.providerGroup')}>
        {MODEL_PROVIDER_PRESETS.map((p) => (
          <button
            key={p.id}
            type="button"
            role="radio"
            aria-checked={presetId === p.id}
            className={`chip${presetId === p.id ? ' is-on' : ''}`}
            disabled={saving}
            onClick={() => onChoose(p.id)}
          >
            {presetLabel(p.id, p.label, t)}
          </button>
        ))}
      </div>
    </div>
  );
}

function WizardKeyStep({
  isCustom,
  baseUrl,
  apiKey,
  showKey,
  onBaseUrl,
  onApiKey,
  onToggleShowKey,
  t
}: {
  isCustom: boolean;
  baseUrl: string;
  apiKey: string;
  showKey: boolean;
  onBaseUrl: (value: string) => void;
  onApiKey: (value: string) => void;
  onToggleShowKey: () => void;
  t: Translate;
}) {
  return (
    <div className="wizard-step">
      <h4 className="wizard-step__title">
        <span className="wizard-step__n" aria-hidden="true">2</span>
        {t('settings.model.stepKey')}
      </h4>
      {isCustom ? (
        <label className="field">
          <span>{t('nav.baseUrl')}</span>
          <input
            value={baseUrl}
            onChange={(e) => onBaseUrl(e.target.value)}
            placeholder="https://api.example.com/v1"
            autoComplete="off"
            spellCheck={false}
          />
        </label>
      ) : null}
      <div className="field">
        <label htmlFor="model-wizard-key">{t('settings.model.apiKey')}</label>
        <div className="input-with-action">
          <input
            id="model-wizard-key"
            type={showKey ? 'text' : 'password'}
            value={apiKey}
            onChange={(e) => onApiKey(e.target.value)}
            placeholder={t('settings.model.apiKeyPlaceholder')}
            autoComplete="off"
            spellCheck={false}
          />
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-pressed={showKey}
            onClick={onToggleShowKey}
          >
            {showKey ? t('settings.model.hideKey') : t('settings.model.showKey')}
          </button>
        </div>
      </div>
      <p className="muted small">{t('settings.model.apiKeyHint')}</p>
    </div>
  );
}

function WizardTestStatus({
  test,
  modelCount,
  testError,
  t
}: {
  test: TestState;
  modelCount: number;
  testError: string | null;
  t: Translate;
}) {
  if (test === 'ok') {
    return (
      <p className="save-status save-status--saved" role="status">
        <span className="save-status__dot" aria-hidden="true" />
        {modelCount ? t('settings.model.testOk', { count: modelCount }) : t('settings.model.testOkNoModels')}
      </p>
    );
  }
  if (test === 'error' && testError) {
    return (
      <p className="save-status save-status--error" role="alert">
        {testError}
      </p>
    );
  }
  return null;
}

function WizardTestStep({
  canTest,
  test,
  hasKey,
  modelCount,
  testError,
  onRunTest,
  t
}: {
  canTest: boolean;
  test: TestState;
  hasKey: boolean;
  modelCount: number;
  testError: string | null;
  onRunTest: () => void;
  t: Translate;
}) {
  const showNeedKey = !canTest && test !== 'testing' && !hasKey;
  return (
    <div className="wizard-step">
      <h4 className="wizard-step__title">
        <span className="wizard-step__n" aria-hidden="true">3</span>
        {t('settings.model.stepTest')}
      </h4>
      <div className="model-wizard__actions">
        <button type="button" className="btn btn-secondary btn-sm" disabled={!canTest} onClick={onRunTest}>
          {test === 'testing' ? t('settings.model.testing') : t('settings.model.test')}
        </button>
        {showNeedKey ? <span className="muted small">{t('settings.model.needKey')}</span> : null}
      </div>
      <WizardTestStatus test={test} modelCount={modelCount} testError={testError} t={t} />
    </div>
  );
}

function WizardModelPickStep({
  visible,
  models,
  defaultModel,
  saving,
  onChangeDefault,
  t
}: {
  visible: boolean;
  models: RemoteModelHint[];
  defaultModel: string;
  saving: boolean;
  onChangeDefault: (id: string) => void;
  t: Translate;
}) {
  if (!visible) return null;
  return (
    <div className="wizard-step">
      <h4 className="wizard-step__title">
        <span className="wizard-step__n" aria-hidden="true">4</span>
        {t('settings.model.stepSave')}
      </h4>
      {models.length ? (
        <label className="field">
          <span>{t('settings.model.defaultModel')}</span>
          <select value={defaultModel} onChange={(e) => onChangeDefault(e.target.value)} disabled={saving}>
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.id}
              </option>
            ))}
          </select>
        </label>
      ) : null}
    </div>
  );
}

function WizardEnabledModelsFieldset({
  models,
  enabledSet,
  defaultModel,
  setEnabledIds,
  t
}: {
  models: RemoteModelHint[];
  enabledSet: Set<string>;
  defaultModel: string;
  setEnabledIds: (updater: string[] | ((cur: string[]) => string[])) => void;
  t: Translate;
}) {
  if (!models.length) return null;
  return (
    <fieldset className="model-pick-panel">
      <legend>{t('settings.model.enabledModels')}</legend>
      <p className="muted small">{t('settings.model.enabledModelsHint')}</p>
      <div className="model-pick-panel__actions">
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEnabledIds(models.map((m) => m.id))}>
          {t('nav.selectAll')}
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEnabledIds(defaultModel ? [defaultModel] : [])}>
          {t('nav.selectNone')}
        </button>
      </div>
      <ul className="model-scan-list">
        {models.map((m) => (
          <li key={m.id}>
            <label className="toggle">
              <input
                type="checkbox"
                checked={enabledSet.has(m.id) || m.id === defaultModel}
                disabled={m.id === defaultModel}
                onChange={(e) =>
                  setEnabledIds((cur) => (e.target.checked ? [...cur, m.id] : cur.filter((x) => x !== m.id)))
                }
              />
              <code>{m.id}</code>
              {m.ownedBy ? <span className="muted"> · {m.ownedBy}</span> : null}
            </label>
          </li>
        ))}
      </ul>
    </fieldset>
  );
}

function WizardAdvancedSection(props: {
  advancedOpen: boolean;
  onToggle: () => void;
  isCustom: boolean;
  name: string;
  kind: ModelProviderKind;
  baseUrl: string;
  manualModel: string;
  models: RemoteModelHint[];
  enabledSet: Set<string>;
  defaultModel: string;
  onName: (value: string) => void;
  onKind: (value: ModelProviderKind) => void;
  onBaseUrl: (value: string) => void;
  onManualModel: (value: string) => void;
  setEnabledIds: (updater: string[] | ((cur: string[]) => string[])) => void;
  t: Translate;
}) {
  const { t } = props;
  return (
    <div className="wizard-advanced">
      <button
        type="button"
        className="btn btn-ghost btn-sm"
        aria-expanded={props.advancedOpen}
        aria-controls="model-wizard-advanced"
        onClick={props.onToggle}
      >
        {props.advancedOpen ? t('settings.model.advancedHide') : t('settings.model.advanced')}
      </button>
      {props.advancedOpen ? (
        <div className="wizard-advanced__body" id="model-wizard-advanced">
          <div className="row-3">
            <label className="field">
              <span>{t('settings.model.name')}</span>
              <input value={props.name} onChange={(e) => props.onName(e.target.value)} placeholder={t('settings.model.namePlaceholder')} autoComplete="off" />
            </label>
            <label className="field">
              <span>{t('nav.protocol')}</span>
              <select value={props.kind} onChange={(e) => props.onKind(e.target.value as ModelProviderKind)}>
                {KIND_IDS.map((id) => (
                  <option key={id} value={id}>{kindLabel(id, t)}</option>
                ))}
              </select>
            </label>
            {props.isCustom ? null : (
              <label className="field">
                <span>{t('nav.baseUrl')}</span>
                <input value={props.baseUrl} onChange={(e) => props.onBaseUrl(e.target.value)} placeholder="https://api.example.com/v1" autoComplete="off" spellCheck={false} />
              </label>
            )}
            <label className="field">
              <span>{t('settings.model.manualModel')}</span>
              <input value={props.manualModel} onChange={(e) => props.onManualModel(e.target.value)} placeholder={t('settings.model.manualModelPlaceholder')} autoComplete="off" spellCheck={false} />
            </label>
          </div>
          <WizardEnabledModelsFieldset
            models={props.models}
            enabledSet={props.enabledSet}
            defaultModel={props.defaultModel}
            setEnabledIds={props.setEnabledIds}
            t={t}
          />
        </div>
      ) : null}
    </div>
  );
}

function saveButtonLabel(saving: boolean, chosenModel: string, t: Translate): string {
  if (saving) return t('settings.saveState.saving');
  return chosenModel ? t('settings.model.saveAndUse', { name: chosenModel }) : t('settings.model.saveDisabled');
}

function WizardFooter({
  saveError,
  dirty,
  canSave,
  saving,
  chosenModel,
  onSave,
  onCancel,
  t
}: {
  saveError: string | null;
  dirty: boolean;
  canSave: boolean;
  saving: boolean;
  chosenModel: string;
  onSave: () => void;
  onCancel?: () => void;
  t: Translate;
}) {
  return (
    <>
      {saveError ? <p className="save-status save-status--error" role="alert">{saveError}</p> : null}
      {dirty && !saveError ? <SaveStatus state="dirty" /> : null}
      <div className="model-wizard__actions model-wizard__footer">
        <button type="button" className="btn btn-primary btn-sm" disabled={!canSave} onClick={onSave}>
          {saveButtonLabel(saving, chosenModel, t)}
        </button>
        {onCancel ? (
          <button type="button" className="btn btn-ghost btn-sm" disabled={saving} onClick={onCancel}>
            {t('common.cancel')}
          </button>
        ) : null}
      </div>
    </>
  );
}

function resolvedScanBaseUrl(endpoint: string | undefined, kind: ModelProviderKind): string | undefined {
  if (!endpoint || !shouldApplyDerivedModelsBaseUrl(kind)) return undefined;
  return baseUrlFromModelsEndpoint(endpoint);
}

function applySuccessfulScan(
  res: PreviewScanResponse,
  kind: ModelProviderKind,
  presetId: string,
  setters: {
    setBaseUrl: (value: string) => void;
    setModels: (models: RemoteModelHint[]) => void;
    setDefaultModel: (model: string) => void;
    setEnabledIds: (ids: string[]) => void;
    setSuggestedName: (name: string) => void;
    setTest: (state: TestState) => void;
  }
): void {
  const derived = resolvedScanBaseUrl(res.endpoint, kind);
  if (derived) setters.setBaseUrl(derived);
  const pick = pickDefaultModel(res.models, presetId);
  setters.setModels(res.models);
  setters.setDefaultModel(pick ?? '');
  setters.setEnabledIds(defaultEnabledModelIds(res.models, pick));
  setters.setSuggestedName(res.suggestedName ?? '');
  setters.setTest('ok');
}

function isDirtyForm(saved: { model: string } | null, apiKey: string, apiKeyHint: string | undefined, name: string, test: TestState): boolean {
  if (saved) return false;
  return apiKey !== (apiKeyHint ?? '') || name.trim() !== '' || test === 'ok';
}

function canRunPreviewScan(baseUrl: string, apiKey: string, test: TestState, saving: boolean): boolean {
  return Boolean(baseUrl.trim() && apiKey.trim()) && test !== 'testing' && !saving;
}

function canSaveProvider(baseUrl: string, apiKey: string, chosenModel: string, test: TestState, saving: boolean): boolean {
  return Boolean(baseUrl.trim() && apiKey.trim() && chosenModel) && !saving && test !== 'testing';
}

/** Guided flow: provider → API key → test connection → pick model → save. Advanced is opt-in. */
export function ModelSetupForm({ onSaved, onCancel, onDone }: ModelSetupFormProps) {
  const { t } = useI18n();
  const [globalAdvanced] = useAdvancedMode();
  const [advancedLocal, setAdvancedLocal] = useState<boolean | null>(null);
  const advancedOpen = advancedLocal ?? globalAdvanced;

  const [presetId, setPresetId] = useState('openai');
  const preset = MODEL_PROVIDER_PRESETS.find((p) => p.id === presetId) ?? MODEL_PROVIDER_PRESETS[0]!;
  const [kind, setKind] = useState<ModelProviderKind>(preset.kind);
  const [baseUrl, setBaseUrl] = useState(preset.baseUrl);
  const [apiKey, setApiKey] = useState(preset.apiKeyHint ?? '');
  const [showKey, setShowKey] = useState(false);
  const [name, setName] = useState('');
  const [suggestedName, setSuggestedName] = useState('');

  const [test, setTest] = useState<TestState>('idle');
  const [testError, setTestError] = useState<string | null>(null);
  const [models, setModels] = useState<RemoteModelHint[]>([]);
  const [enabledIds, setEnabledIds] = useState<string[]>([]);
  const [defaultModel, setDefaultModel] = useState('');
  const [manualModel, setManualModel] = useState('');

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ model: string } | null>(null);
  const scanSeqRef = useRef(0);
  const createdProviderIdRef = useRef<string | null>(null);

  const chosenModel = manualModel.trim() || defaultModel.trim();
  const canTest = canRunPreviewScan(baseUrl, apiKey, test, saving);
  const canSave = canSaveProvider(baseUrl, apiKey, chosenModel, test, saving);
  const dirty = isDirtyForm(saved, apiKey, preset.apiKeyHint, name, test);
  const enabledSet = useMemo(() => new Set(enabledIds), [enabledIds]);

  const resetTest = () => {
    scanSeqRef.current += 1;
    createdProviderIdRef.current = null;
    setTest('idle');
    setTestError(null);
    setModels([]);
    setEnabledIds([]);
    setDefaultModel('');
    setSaveError(null);
  };

  const choosePreset = (id: string) => {
    const next = MODEL_PROVIDER_PRESETS.find((p) => p.id === id);
    if (!next) return;
    setPresetId(id);
    setKind(next.kind);
    setBaseUrl(next.baseUrl);
    setApiKey((cur) => apiKeyAfterPresetSwitch(cur, next.apiKeyHint));
    resetTest();
  };

  const finishScanError = (seq: number, raw: string | undefined): boolean => {
    if (scanSeqRef.current !== seq) return false;
    setTest('error');
    setTestError(formatScanError(raw, t));
    return false;
  };

  const runTest = async (): Promise<boolean> => {
    const seq = ++scanSeqRef.current;
    setTest('testing');
    setTestError(null);
    setSaveError(null);
    try {
      const res = (await api('/api/model-providers/preview-scan', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ kind, baseUrl: baseUrl.trim(), apiKey: apiKey.trim() })
      })) as PreviewScanResponse;
      if (scanSeqRef.current !== seq) return false;
      if (!res.ok) return finishScanError(seq, res.error);
      applySuccessfulScan(res, kind, presetId, { setBaseUrl, setModels, setDefaultModel, setEnabledIds, setSuggestedName, setTest });
      return true;
    } catch (e) {
      return finishScanError(seq, messageFromError(e));
    }
  };

  const save = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      const selected = chosenModel;
      const next = await persistProviderAndDefault({
        existingProviderId: createdProviderIdRef.current,
        onCreatedProviderId: (id) => { createdProviderIdRef.current = id; },
        body: {
          name: resolveProviderName(name, suggestedName, preset.id, preset.label, t),
          kind,
          baseUrl: baseUrl.trim(),
          apiKey: apiKey.trim(),
          useJsonMode: true,
          models: buildModelsPayload(models, enabledIds, selected)
        },
        selected
      });
      createdProviderIdRef.current = null;
      setSaved({ model: selected });
      onSaved(next);
    } catch (e) {
      setSaveError(messageFromError(e));
    } finally {
      setSaving(false);
    }
  };

  const startOver = () => {
    setSaved(null);
    setName('');
    setApiKey(preset.apiKeyHint ?? '');
    setManualModel('');
    resetTest();
  };

  if (saved) {
    return <WizardDoneView model={saved.model} onStartOver={startOver} onDone={onDone ?? onCancel} t={t} />;
  }

  return (
    <section className="model-wizard" id="model-wizard" aria-label={t('settings.model.wizardTitle')}>
      <WizardProviderStep presetId={presetId} saving={saving} onChoose={choosePreset} t={t} />
      <WizardKeyStep
        isCustom={presetId === 'custom'}
        baseUrl={baseUrl}
        apiKey={apiKey}
        showKey={showKey}
        onBaseUrl={(value) => { setBaseUrl(value); resetTest(); }}
        onApiKey={(value) => { setApiKey(value); resetTest(); }}
        onToggleShowKey={() => setShowKey((v) => !v)}
        t={t}
      />
      <WizardTestStep
        canTest={canTest}
        test={test}
        hasKey={Boolean(apiKey.trim())}
        modelCount={models.length}
        testError={testError}
        onRunTest={() => void runTest()}
        t={t}
      />
      <WizardModelPickStep
        visible={test === 'ok' || Boolean(manualModel.trim())}
        models={models}
        defaultModel={defaultModel}
        saving={saving}
        onChangeDefault={setDefaultModel}
        t={t}
      />
      <WizardAdvancedSection
        advancedOpen={advancedOpen}
        onToggle={() => setAdvancedLocal(!advancedOpen)}
        isCustom={presetId === 'custom'}
        name={name}
        kind={kind}
        baseUrl={baseUrl}
        manualModel={manualModel}
        models={models}
        enabledSet={enabledSet}
        defaultModel={defaultModel}
        onName={setName}
        onKind={(value) => { setKind(value); resetTest(); }}
        onBaseUrl={(value) => { setBaseUrl(value); resetTest(); }}
        onManualModel={setManualModel}
        setEnabledIds={setEnabledIds}
        t={t}
      />
      <WizardFooter
        saveError={saveError}
        dirty={dirty}
        canSave={canSave}
        saving={saving}
        chosenModel={chosenModel}
        onSave={() => void save()}
        onCancel={onCancel}
        t={t}
      />
    </section>
  );
}
