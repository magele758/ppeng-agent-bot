'use client';

import type { CSSProperties } from 'react';
import { useI18n } from '@/lib/i18n';
import { SettingsGroup } from './ui';
import { LoadGate, StatusLine } from './sections/settings/categories/kit/fields';
import { useSettingsResource } from './sections/settings/categories/kit/settings-store';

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

export function RuntimeCapabilitiesCard() {
  const { t } = useI18n();
  const r = useSettingsResource<
    { a2uiEnabled: boolean; domains: string[] },
    { availableDomains: { id: string; label: string }[] }
  >('/api/runtime-capabilities');
  const domains = r.settings?.domains ?? [];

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
        <fieldset style={DOMAINS_FIELDSET_STYLE}>
          <legend style={DOMAINS_LEGEND_STYLE}>{t('botSettings.domains')}</legend>
          <div className="settings-check-list">
            {r.effective?.availableDomains.map((d) => (
              <label key={d.id} className="settings-switch">
                <input
                  type="checkbox"
                  checked={domains.includes(d.id)}
                  disabled={r.busy}
                  onChange={(e) => void r.save({ domains: toggleDomain(domains, d.id, e.target.checked) })}
                />
                <span>{d.label}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <StatusLine status={r.status} />
      </LoadGate>
    </SettingsGroup>
  );
}
