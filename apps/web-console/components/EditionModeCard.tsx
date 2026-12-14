'use client';

import { useState } from 'react';
import { nextConsoleMode, type ConsoleMode } from '@/lib/console-mode';
import { useI18n } from '@/lib/i18n';
import { SettingsGroup, useConsoleMode } from './ui';

function switchButtonClass(next: ConsoleMode): string {
  return next === 'standard' ? 'btn btn-secondary btn-sm' : 'btn btn-primary btn-sm';
}

export function EditionModeSwitchButton({ next, label }: { next: ConsoleMode; label?: string }) {
  const { t } = useI18n();
  const [, setMode] = useConsoleMode();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const defaultLabel = next === 'lab' ? t('consoleMode.switchToLab') : t('consoleMode.switchToStandard');
  const switchMode = async () => {
    setSaving(true);
    setError('');
    try {
      await setMode(next);
    } catch {
      setError(t('editionMode.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <span className="edition-switch-wrap">
      <button type="button" className={switchButtonClass(next)} disabled={saving} onClick={switchMode}>
        {label ?? defaultLabel}
      </button>
      {error ? <p className="ag-field__error" role="alert">{error}</p> : null}
    </span>
  );
}

export function EditionModeCard() {
  const { t } = useI18n();
  const [mode] = useConsoleMode();
  const current = mode === 'lab' ? t('consoleMode.labFull') : t('consoleMode.standardFull');

  return (
    <SettingsGroup id="card-edition-mode" title={t('editionMode.title')} description={t('editionMode.desc')}>
      <div className="settings-actions" style={{ alignItems: 'center' }}>
        <span className="badge" aria-live="polite">{t('consoleMode.currentBadge', { mode: current })}</span>
        <EditionModeSwitchButton next={nextConsoleMode(mode)} />
      </div>
    </SettingsGroup>
  );
}
