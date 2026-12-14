'use client';

import { useEffect, useState } from 'react';
import { useI18n } from '@/lib/i18n';
import type { DaydreamSettings } from './types';
import styles from './Daydream.module.css';

export function parseVerbatimLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 20);
}

export function formatVerbatimLines(rules?: string[]): string {
  return Array.isArray(rules) ? rules.join('\n') : '';
}

export function syncVerbatimDraft(currentDraft: string, canonicalNext: string): string {
  if (formatVerbatimLines(parseVerbatimLines(currentDraft)) === canonicalNext) {
    return currentDraft;
  }
  return canonicalNext;
}

export function buildFocusGoalPatch(raw: string): Partial<DaydreamSettings> {
  return { focusGoal: raw };
}

export function buildVerbatimRulesPatch(raw: string): Partial<DaydreamSettings> {
  return { verbatimRules: parseVerbatimLines(raw) };
}

type PatchHandler = (patch: Partial<DaydreamSettings>) => void;

function FocusGoalField({
  focusGoal,
  onChange
}: {
  focusGoal?: string;
  onChange: PatchHandler;
}) {
  const { t } = useI18n();
  return (
    <label className={styles.field}>
      {t('daydream.focusGoal')}
      <textarea
        id="daydreamFocusGoal"
        className="input"
        rows={2}
        maxLength={500}
        value={focusGoal ?? ''}
        placeholder={t('daydream.focusGoalPh')}
        onChange={(e) => onChange(buildFocusGoalPatch(e.target.value))}
      />
      <small className="muted">{t('daydream.focusGoalHint')}</small>
    </label>
  );
}

function VerbatimRulesField({
  rules,
  onChange
}: {
  rules?: string[];
  onChange: PatchHandler;
}) {
  const { t } = useI18n();
  const rulesKey = formatVerbatimLines(rules);
  const [draft, setDraft] = useState(rulesKey);
  useEffect(() => {
    setDraft((prev) => syncVerbatimDraft(prev, rulesKey));
  }, [rulesKey]);

  return (
    <label className={styles.field}>
      {t('daydream.verbatimRules')}
      <textarea
        id="daydreamVerbatimRules"
        className="input"
        rows={3}
        value={draft}
        placeholder={t('daydream.verbatimRulesPh')}
        onChange={(e) => {
          setDraft(e.target.value);
          onChange(buildVerbatimRulesPatch(e.target.value));
        }}
      />
      <small className="muted">{t('daydream.verbatimRulesHint')}</small>
    </label>
  );
}

function AuditToggleField({
  auditEnabled,
  onChange
}: {
  auditEnabled?: boolean;
  onChange: PatchHandler;
}) {
  const { t } = useI18n();
  return (
    <div>
      <label>
        <input
          id="daydreamAuditEnabled"
          type="checkbox"
          checked={auditEnabled !== false}
          onChange={(e) => onChange({ auditEnabled: e.target.checked })}
        />{' '}
        {t('daydream.auditEnabled')}
      </label>
      <div>
        <small className="muted">{t('daydream.auditEnabledHint')}</small>
      </div>
    </div>
  );
}

function WikiToggleField({
  wikiEnabled,
  onChange
}: {
  wikiEnabled?: boolean;
  onChange: PatchHandler;
}) {
  const { t } = useI18n();
  return (
    <div>
      <label>
        <input
          id="daydreamWikiEnabled"
          type="checkbox"
          checked={wikiEnabled !== false}
          onChange={(e) => onChange({ wikiEnabled: e.target.checked })}
        />{' '}
        {t('daydream.wikiEnabled')}
      </label>
      <div>
        <small className="muted">{t('daydream.wikiEnabledHint')}</small>
      </div>
    </div>
  );
}

export function DaydreamAdvancedFields({
  settings,
  onChange
}: {
  settings: DaydreamSettings;
  onChange: PatchHandler;
}) {
  return (
    <>
      <FocusGoalField focusGoal={settings.focusGoal} onChange={onChange} />
      <VerbatimRulesField rules={settings.verbatimRules} onChange={onChange} />
      <AuditToggleField auditEnabled={settings.auditEnabled} onChange={onChange} />
      <WikiToggleField wikiEnabled={settings.wikiEnabled} onChange={onChange} />
    </>
  );
}
