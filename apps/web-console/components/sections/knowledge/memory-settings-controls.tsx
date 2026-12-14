'use client';

import { useEffect, useState } from 'react';
import { useI18n } from '@/lib/i18n';
import styles from './knowledge.module.css';

export type CompilerMode = 'full' | 'index';
export type SteeringMode = 'auto' | 'light' | 'strict';

export interface MemoryAdvancedSettings {
  compilerMode?: CompilerMode;
  steeringMode?: SteeringMode;
  wikiEnabled?: boolean;
  wikiDir?: string;
}

export interface MemoryAdvancedSettingsPatch {
  compilerMode?: CompilerMode;
  steeringMode?: SteeringMode;
  wikiEnabled?: boolean;
  wikiDir?: string | null;
}

export function resolveCompilerMode(mode?: string): CompilerMode {
  return mode === 'index' ? 'index' : 'full';
}

export function resolveSteeringMode(mode?: string): SteeringMode {
  if (mode === 'light' || mode === 'strict') return mode;
  return 'auto';
}

export function normalizeWikiDirDraft(wikiDir?: string): string {
  return wikiDir ?? '';
}

export function isWikiDirDirty(draft: string, saved?: string): boolean {
  return draft.trim() !== normalizeWikiDirDraft(saved).trim();
}

export function hasWikiDirValue(draft: string, saved?: string): boolean {
  return Boolean(draft.trim() || normalizeWikiDirDraft(saved).trim());
}

export function buildCompilerModePatch(value: string): MemoryAdvancedSettingsPatch {
  return { compilerMode: resolveCompilerMode(value) };
}

export function buildSteeringModePatch(value: string): MemoryAdvancedSettingsPatch {
  return { steeringMode: resolveSteeringMode(value) };
}

export function buildWikiEnabledPatch(enabled: boolean): MemoryAdvancedSettingsPatch {
  return { wikiEnabled: Boolean(enabled) };
}

export function buildWikiDirPatch(raw: string): MemoryAdvancedSettingsPatch {
  const trimmed = raw.trim();
  return { wikiDir: trimmed.length > 0 ? trimmed : null };
}

type SaveFn = (patch: MemoryAdvancedSettingsPatch) => Promise<void> | void;

function CompilerModeField({
  value,
  busy,
  onSave
}: {
  value?: CompilerMode;
  busy: boolean;
  onSave: SaveFn;
}) {
  const { t } = useI18n();
  return (
    <label className={styles.field}>
      <span>{t('memory.compilerMode')}</span>
      <select
        id="memoryCompilerMode"
        className="input"
        disabled={busy}
        value={resolveCompilerMode(value)}
        onChange={(e) => void onSave(buildCompilerModePatch(e.target.value))}
      >
        <option value="full">{t('memory.compilerModeFull')}</option>
        <option value="index">{t('memory.compilerModeIndex')}</option>
      </select>
      <small className="muted">{t('memory.compilerModeHint')}</small>
    </label>
  );
}

function SteeringModeField({
  value,
  busy,
  onSave
}: {
  value?: SteeringMode;
  busy: boolean;
  onSave: SaveFn;
}) {
  const { t } = useI18n();
  return (
    <label className={styles.field}>
      <span>{t('memory.steeringMode')}</span>
      <select
        id="memorySteeringMode"
        className="input"
        disabled={busy}
        value={resolveSteeringMode(value)}
        onChange={(e) => void onSave(buildSteeringModePatch(e.target.value))}
      >
        <option value="auto">{t('memory.steeringModeAuto')}</option>
        <option value="light">{t('memory.steeringModeLight')}</option>
        <option value="strict">{t('memory.steeringModeStrict')}</option>
      </select>
      <small className="muted">{t('memory.steeringModeHint')}</small>
    </label>
  );
}

function WikiToggleField({
  wikiEnabled,
  busy,
  onSave
}: {
  wikiEnabled?: boolean;
  busy: boolean;
  onSave: SaveFn;
}) {
  const { t } = useI18n();
  return (
    <label className={styles.toggleRow}>
      <input
        id="memoryWikiEnabled"
        type="checkbox"
        disabled={busy}
        checked={wikiEnabled !== false}
        onChange={(e) => void onSave(buildWikiEnabledPatch(e.target.checked))}
      />
      <span>
        <span className={styles.toggleTitle}>{t('memory.wikiEnabled')}</span>
        <span className={styles.toggleDesc}>{t('memory.wikiEnabledDesc')}</span>
      </span>
    </label>
  );
}

function WikiDirField({
  wikiDir,
  busy,
  onSave
}: {
  wikiDir?: string;
  busy: boolean;
  onSave: SaveFn;
}) {
  const { t } = useI18n();
  const [dirInput, setDirInput] = useState(() => normalizeWikiDirDraft(wikiDir));
  useEffect(() => {
    setDirInput(normalizeWikiDirDraft(wikiDir));
  }, [wikiDir]);

  const saveDisabled = busy || !isWikiDirDirty(dirInput, wikiDir);
  const clearDisabled = busy || !hasWikiDirValue(dirInput, wikiDir);

  return (
    <div className={styles.field}>
      <label className={styles.field} htmlFor="memoryWikiDir">
        <span>{t('memory.wikiDir')}</span>
        <input
          id="memoryWikiDir"
          className="input"
          disabled={busy}
          placeholder={t('memory.wikiDirPh')}
          value={dirInput}
          onChange={(e) => setDirInput(e.target.value)}
        />
      </label>
      <small className="muted">{t('memory.wikiDirHint')}</small>
      <div className={styles.actions}>
        <button
          type="button"
          id="btnMemoryWikiDirSave"
          className="btn btn-secondary btn-sm"
          disabled={saveDisabled}
          onClick={() => void onSave(buildWikiDirPatch(dirInput))}
        >
          {t('memory.wikiDirSave')}
        </button>
        <button
          type="button"
          id="btnMemoryWikiDirClear"
          className="btn btn-ghost btn-sm"
          disabled={clearDisabled}
          onClick={() => {
            setDirInput('');
            void onSave({ wikiDir: null });
          }}
        >
          {t('memory.wikiDirClear')}
        </button>
      </div>
    </div>
  );
}

export function MemoryAdvancedSettingsControls({
  settings,
  busy,
  onSave
}: {
  settings: MemoryAdvancedSettings;
  busy: boolean;
  onSave: SaveFn;
}) {
  return (
    <>
      <CompilerModeField value={settings.compilerMode} busy={busy} onSave={onSave} />
      <SteeringModeField value={settings.steeringMode} busy={busy} onSave={onSave} />
      <WikiToggleField wikiEnabled={settings.wikiEnabled} busy={busy} onSave={onSave} />
      <WikiDirField wikiDir={settings.wikiDir} busy={busy} onSave={onSave} />
    </>
  );
}
