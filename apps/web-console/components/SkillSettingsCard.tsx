'use client';

import { useEffect, useState, type CSSProperties } from 'react';
import { useI18n, type MessageKey } from '@/lib/i18n';
import { SettingsGroup } from './ui';
import {
  FieldRow,
  LoadGate,
  SourceBadge,
  StatusLine,
  type ChoiceOption,
  type FieldRowProps
} from './sections/settings/categories/kit/fields';
import { useSettingsResource } from './sections/settings/categories/kit/settings-store';

export type SkillDisclosureMode = 'shortlist' | 'lazy' | 'full';

interface SkillSettings {
  routingMode?: SkillEffective['routingMode'];
  strictLoad?: boolean;
  fusion?: boolean;
  disclosureMode: SkillDisclosureMode;
}

interface SkillEffective {
  routingMode: 'legacy' | 'lexical' | 'hybrid';
  topK: number;
  strictLoad: boolean;
  fusion: boolean;
  disclosureMode: SkillDisclosureMode;
  source: string;
}

const MODES: readonly SkillDisclosureMode[] = ['shortlist', 'lazy', 'full'];
const ROUTING_MODES: readonly SkillEffective['routingMode'][] = ['hybrid', 'lexical', 'legacy'];
const DEFAULT_MODE: SkillDisclosureMode = 'shortlist';
const SELECT_STYLE: CSSProperties = {
  width: '100%',
  minWidth: 0,
  boxSizing: 'border-box'
};

function SkillSelectRow<V extends string>({
  id,
  value,
  options,
  disabled,
  onChange,
  ...row
}: Omit<FieldRowProps, 'children'> & {
  value: V;
  options: readonly ChoiceOption<V>[];
  disabled?: boolean;
  onChange: (value: V) => void;
}) {
  return (
    <FieldRow id={id} busy={disabled} {...row}>
      <select
        id={id}
        value={value}
        disabled={disabled}
        style={SELECT_STYLE}
        aria-describedby={row.hint ? `${id}-hint` : undefined}
        onChange={(e) => onChange(e.target.value as V)}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </FieldRow>
  );
}

export function SkillSettingsCard() {
  const { t } = useI18n();
  const r = useSettingsResource<SkillSettings, SkillEffective>('/api/skills/settings');
  const [topK, setTopK] = useState('8');
  useEffect(() => {
    if (r.effective) setTopK(String(r.effective.topK));
  }, [r.effective?.topK]);
  const base = 'settingsEntries.skills';
  const label = (path: string) => t(`${base}.${path}` as MessageKey);
  const effective = { disclosureMode: DEFAULT_MODE, ...r.settings, ...r.effective };
  const routing = { routingMode: 'hybrid' as const, strictLoad: false, fusion: false, ...r.effective, ...r.settings };
  const mode = effective.disclosureMode;
  const options = MODES.map((v) => ({ value: v, label: label(`options.disclosure.${v}.label`) }));
  const routingOptions = ROUTING_MODES.map((value) => ({ value, label: t(`botSettings.${value}`) }));

  return (
    <SettingsGroup id="card-skill-disclosure" title={label('title')} description={label('desc')}>
      <LoadGate ready={r.settings !== null} error={r.loadError} onRetry={() => void r.reload()}>
        <SkillSelectRow
          id="field-skillDisclosure"
          label={label('fields.disclosure.label')}
          hint={`${label('fields.disclosure.hint')} ${label(`options.disclosure.${mode}.desc`)}`}
          value={mode}
          options={options}
          disabled={r.busy}
          defaultText={label(`options.disclosure.${DEFAULT_MODE}.label`)}
          isDefault={mode === DEFAULT_MODE}
          onRestore={() => void r.save({ disclosureMode: DEFAULT_MODE })}
          onChange={(disclosureMode) => void r.save({ disclosureMode })}
        />
        <SkillSelectRow
          id="field-skillRouting"
          label={t('botSettings.routing')}
          value={routing.routingMode}
          options={routingOptions}
          disabled={r.busy}
          onChange={(routingMode) => void r.save({ routingMode })}
        />
        <FieldRow id="field-skillTopK" label={t('botSettings.topK')} busy={r.busy}>
          <form
            className="input-with-action"
            onSubmit={(e) => {
              e.preventDefault();
              void r.save({ topK: Number(topK) });
            }}
          >
            <input
              id="field-skillTopK"
              type="number"
              min={1}
              max={50}
              step={1}
              required
              value={topK}
              disabled={r.busy}
              onChange={(e) => setTopK(e.target.value)}
            />
            <button className="btn btn-sm" disabled={r.busy || topK === String(r.effective?.topK)}>
              {t('botWork.save')}
            </button>
          </form>
        </FieldRow>
        <div className="settings-check-list">
          <label className="settings-switch">
            <input
              type="checkbox"
              checked={routing.strictLoad}
              disabled={r.busy}
              onChange={(e) => void r.save({ strictLoad: e.target.checked })}
            />
            <span>{t('botSettings.strict')}</span>
          </label>
          <label className="settings-switch">
            <input
              type="checkbox"
              checked={routing.fusion}
              disabled={r.busy}
              onChange={(e) => void r.save({ fusion: e.target.checked })}
            />
            <span>{t('botSettings.fusion')}</span>
          </label>
        </div>
        <p className="settings-field__hint">{t('botSettings.globalHint')}</p>
        <StatusLine status={r.status} />
        {r.effective ? <SourceBadge source={r.effective.source} /> : null}
      </LoadGate>
    </SettingsGroup>
  );
}
