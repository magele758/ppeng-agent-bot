'use client';

import { useState } from 'react';
import { nextConsoleMode, type ConsoleMode } from '@/lib/console-mode';
import { useI18n } from '@/lib/i18n';
import { SettingsGroup, useConsoleMode } from './ui';

export function EditionModeSwitchButton({ next, label }: { next: ConsoleMode; label?: string }) {
  const { t } = useI18n();
  const [, setMode] = useConsoleMode();
  const [saving, setSaving] = useState(false);
  const defaultLabel = next === 'lab' ? t('consoleMode.switchToLab') : t('consoleMode.switchToStandard');
  const switchMode = async () => {
    setSaving(true);
    try {
      await setMode(next);
    } finally {
      setSaving(false);
    }
  };

  return (
    <button type="button" className="btn btn-primary btn-sm" disabled={saving} onClick={switchMode}>
      {label ?? defaultLabel}
    </button>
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
