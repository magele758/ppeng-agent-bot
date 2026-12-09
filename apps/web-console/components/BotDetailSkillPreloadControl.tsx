'use client';

import { useI18n } from '@/lib/i18n';
import type { MessageKey } from '@/lib/i18n/messages/types';
import styles from './BotDetailSkills.module.css';

/** Matches packages/core BOT_SKILL_PRELOAD_MAX. */
export const SKILL_PRELOAD_MAX = 8;

export interface SkillPolicy {
  mode: 'all' | 'selected';
  ids: string[];
  preloadIds: string[];
}

type PolicyInput = { mode?: string; ids?: unknown; preloadIds?: unknown } | null | undefined;

export function BotDetailSkillPreloadControl({ policy, skillId, skillName, manualOnly, disabled, onChange, savedPreloadIds, onSave, saving, saveError }: {
  policy?: PolicyInput;
  skillId: string;
  skillName: string;
  manualOnly: boolean;
  disabled: boolean;
  onChange: (next: SkillPolicy) => void;
  savedPreloadIds?: readonly string[];
  onSave?: () => void;
  saving?: boolean;
  saveError?: string;
}) {
  const { t } = useI18n();
  const view = policy ? preloadView(policy, skillId, savedPreloadIds) : undefined;
  if (!view) return null;
  return (
    <div className={styles.preloadRow} data-testid={`skill-preload-${skillId}`}>
      <ManualOnlyNote show={manualOnly} />
      <label className={styles.checkLabel}>
        <input
          type="checkbox"
          aria-label={`${t('skillProposals.defaultLoad')} ${skillName}`}
          checked={view.checked}
          disabled={preloadLocked(disabled, view.checked, view.count)}
          onChange={(event) => commitPreload(view.policy, skillId, event.target.checked, onChange)}
        />
        {t('skillProposals.defaultLoad')}
      </label>
      <PreloadMark show={view.markSaved} />
      <PendingPreloadBar pending={view.pending} checked={view.checked} onSave={onSave} saving={saving} saveError={saveError} />
    </div>
  );
}

function preloadView(policy: PolicyInput, skillId: string, savedPreloadIds?: readonly string[]) {
  const normalized = normalizeSkillPolicy(policy);
  const checked = normalized.preloadIds.includes(skillId);
  const saved = savedPreloadIds ? savedPreloadIds.includes(skillId) : checked;
  return { policy: normalized, checked, count: normalized.preloadIds.length, pending: checked !== saved, markSaved: checked && saved };
}

function PendingPreloadBar({ pending, checked, onSave, saving, saveError }: {
  pending: boolean;
  checked: boolean;
  onSave?: () => void;
  saving?: boolean;
  saveError?: string;
}) {
  const { t } = useI18n();
  if (!pending) return null;
  return (
    <>
      <span data-testid="skill-preload-unsaved">{t(preloadPendingKey(checked))}</span>
      <InlinePreloadSave onSave={onSave} saving={saving} />
      <PreloadSaveError message={saveError} />
    </>
  );
}

function preloadPendingKey(checked: boolean): MessageKey {
  return checked ? 'skillProposals.unsavedPreload' : 'skillProposals.unsavedPreloadRemove';
}

function InlinePreloadSave({ onSave, saving }: { onSave?: () => void; saving?: boolean }) {
  const { t } = useI18n();
  if (!onSave) return null;
  return (
    <button type="button" className="btn btn-primary btn-sm" data-testid="skill-preload-inline-save" disabled={Boolean(saving)} onClick={onSave}>
      {t('skillProposals.saveNow')}
    </button>
  );
}

function PreloadSaveError({ message }: { message?: string }) {
  if (!message) return null;
  return <span data-testid="skill-preload-error" role="alert">{message}</span>;
}

export function saveResultMessage(
  next: { ignoredPreloadIds?: string[] },
  submitted: readonly string[],
  t: (key: MessageKey, vars?: Record<string, string | number>) => string,
): string {
  const ignored = listedIgnored(next.ignoredPreloadIds, submitted);
  if (ignored.length === 0) return t('botSettings.nextStep');
  return t('skillProposals.preloadIgnoredWarn', { ids: ignored.join(', ') });
}

function listedIgnored(ignored: readonly string[] | undefined, submitted: readonly string[]): string[] {
  const known = ignored ?? [];
  return submitted.filter((id) => known.includes(id));
}

function ManualOnlyNote({ show }: { show: boolean }) {
  const { t } = useI18n();
  if (!show) return null;
  return <p className={styles.manualOnly} data-testid="skill-manual-only">{t('skillProposals.manualOnly')}</p>;
}

function PreloadMark({ show }: { show: boolean }) {
  const { t } = useI18n();
  if (!show) return null;
  return <span className={styles.preloadBadge} data-testid="skill-default-loaded">{t('skillProposals.defaultLoaded')}</span>;
}

function preloadLocked(disabled: boolean, checked: boolean, count: number): boolean {
  if (disabled) return true;
  if (checked) return false;
  return count >= SKILL_PRELOAD_MAX;
}

function commitPreload(policy: SkillPolicy, skillId: string, enabled: boolean, onChange: (next: SkillPolicy) => void): void {
  const next = withSkillPreload(policy, skillId, enabled);
  if (next === 'limit') return;
  onChange(next);
}

export function normalizeSkillPolicy(raw: PolicyInput): SkillPolicy {
  const mode = raw?.mode === 'selected' ? 'selected' : 'all';
  return { mode, ids: stringIds(raw?.ids), preloadIds: stringIds(raw?.preloadIds).slice(0, SKILL_PRELOAD_MAX) };
}

export function stampPolicy<T extends { policy: PolicyInput }>(data: T): T {
  return { ...data, policy: normalizeSkillPolicy(data.policy) } as T;
}

export function withSkillEnabled(policy: SkillPolicy, skillId: string, enabled: boolean): SkillPolicy {
  if (!enabled) return { ...policy, ids: withoutId(policy.ids, skillId), preloadIds: withoutId(policy.preloadIds, skillId) };
  if (policy.ids.includes(skillId)) return policy;
  return { ...policy, ids: [...policy.ids, skillId] };
}

export function withSkillPreload(policy: SkillPolicy, skillId: string, enabled: boolean): SkillPolicy | 'limit' {
  if (!enabled) return dropPreload(policy, skillId);
  if (policy.preloadIds.includes(skillId)) return policy;
  if (policy.preloadIds.length >= SKILL_PRELOAD_MAX) return 'limit';
  return { ...policy, ids: ensureSelected(policy, skillId), preloadIds: [...policy.preloadIds, skillId] };
}

function dropPreload(policy: SkillPolicy, skillId: string): SkillPolicy {
  return { ...policy, preloadIds: withoutId(policy.preloadIds, skillId) };
}

function ensureSelected(policy: SkillPolicy, skillId: string): string[] {
  if (policy.mode !== 'selected' || policy.ids.includes(skillId)) return policy.ids;
  return [...policy.ids, skillId];
}

function withoutId(ids: readonly string[], skillId: string): string[] {
  return ids.filter((id) => id !== skillId);
}

function stringIds(raw: unknown): string[] {
  const out: string[] = [];
  if (!Array.isArray(raw)) return out;
  for (const item of raw) pushSkillId(out, item);
  return out;
}

function pushSkillId(out: string[], item: unknown): void {
  if (typeof item !== 'string') return;
  const trimmed = item.trim();
  if (!trimmed || out.includes(trimmed)) return;
  out.push(trimmed);
}
