'use client';

import type { CSSProperties } from 'react';
import { useI18n } from '@/lib/i18n';
import { isLabMode } from '@/lib/console-mode';
import { SettingsGroup, useConsoleMode } from './ui';
import { LoadGate, StatusLine } from './sections/settings/categories/kit/fields';
import { useSettingsResource, type SettingsResource } from './sections/settings/categories/kit/settings-store';

interface RuntimeSettings {
  a2uiEnabled: boolean;
  domains: string[];
}

interface RuntimeEffective {
  availableDomains: { id: string; label: string }[];
}

const DOMAINS_FIELDSET_STYLE: CSSProperties = {
  borderRadius: 'var(--ui-radius-md, 8px)',
  border: '1px solid var(--ui-border)',
  padding: '10px 12px',
  margin: 0
};

const DOMAINS_LEGEND_STYLE: CSSProperties = {
  padding: '0 6px',
  fontSize: 'var(--ui-text-sm)',
  fontWeight: 600,
  color: 'var(--ui-text)'
};

function toggleDomain(current: readonly string[], domainId: string, enabled: boolean): string[] {
  return enabled ? [...current, domainId] : current.filter((id) => id !== domainId);
}

function DomainPackFields({ resource }: { resource: SettingsResource<RuntimeSettings, RuntimeEffective> }) {
  const { t } = useI18n();
  const [mode] = useConsoleMode();
  const editable = isLabMode(mode);
  const domains = resource.settings?.domains ?? [];
  const available = resource.effective?.availableDomains ?? [];
  const visible = editable ? available : available.filter(({ id }) => domains.includes(id));

  if (visible.length === 0) return null;

  return (
    <fieldset style={DOMAINS_FIELDSET_STYLE}>
      <legend style={DOMAINS_LEGEND_STYLE}>{t('botSettings.domains')}</legend>
      <div className="settings-check-list">
        {visible.map(({ id, label }) => editable ? (
          <label key={id} className="settings-switch">
            <input
              type="checkbox"
              checked={domains.includes(id)}
              disabled={resource.busy}
              onChange={(e) => void resource.save({ domains: toggleDomain(domains, id, e.target.checked) })}
            />
            <span>{label}</span>
          </label>
        ) : <span key={id}>{label}</span>)}
      </div>
    </fieldset>
  );
}

export function RuntimeCapabilitiesCard() {
  const { t } = useI18n();
  const r = useSettingsResource<RuntimeSettings, RuntimeEffective>('/api/runtime-capabilities');

  return (
    <SettingsGroup
      title={t('botSettings.runtimeTitle')}
      id="card-runtime-capabilities"
      description={t('botSettings.globalHint')}
    >
      <LoadGate ready={!!r.settings} error={r.loadError} onRetry={() => void r.reload()}>
        <label className="settings-switch">
          <input
            type="checkbox"
            checked={r.settings?.a2uiEnabled ?? false}
            disabled={r.busy}
            onChange={(e) => void r.save({ a2uiEnabled: e.target.checked })}
          />
          <span>{t('botSettings.a2ui')}</span>
        </label>
        <DomainPackFields resource={r} />
        <StatusLine status={r.status} />
      </LoadGate>
    </SettingsGroup>
  );
}
