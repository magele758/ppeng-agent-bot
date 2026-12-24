'use client';

import { useState } from 'react';
import { useI18n } from '@/lib/i18n';
import { createImChannel } from '@/lib/stage-a-bridge';
import type { ImChannelKind, ImChannelRecord, ImCreateChannelInput } from '@/lib/stage-a-bridge-types';
import styles from './stage-a-bridge.module.css';

const KINDS: readonly ImChannelKind[] = ['dm', 'group', 'bbs_topic', 'thread', 'bot_link'];

export interface ImChannelCreateFormProps {
  onCreated: (channel: ImChannelRecord) => void;
}

function buildInput(kind: ImChannelKind, title: string, space: string): ImCreateChannelInput {
  const input: ImCreateChannelInput = { kind, title: title.trim() };
  const spaceId = space.trim();
  if (spaceId) input.spaceId = spaceId;
  return input;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function useCreateChannelForm(onCreated: ImChannelCreateFormProps['onCreated']) {
  const [title, setTitle] = useState('');
  const [kind, setKind] = useState<ImChannelKind>('bbs_topic');
  const [space, setSpace] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const blocked = [!title.trim(), busy].includes(true);

  const submit = async (event: { preventDefault: () => void }) => {
    event.preventDefault();
    if (blocked) return;
    setBusy(true);
    setError(null);
    try {
      const channel = await createImChannel(buildInput(kind, title, space));
      setTitle('');
      setSpace('');
      onCreated(channel);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  return { title, setTitle, kind, setKind, space, setSpace, busy, error, blocked, submit };
}

function KindSelect({ value, onChange }: { value: ImChannelKind; onChange: (kind: ImChannelKind) => void }) {
  const { t } = useI18n();
  return (
    <select
      aria-label={t('stageABridge.im.kindLabel')}
      value={value}
      onChange={(event) => onChange(event.target.value as ImChannelKind)}
    >
      {KINDS.map((kind) => (
        <option key={kind} value={kind}>
          {t(`stageABridge.im.kinds.${kind}`)}
        </option>
      ))}
    </select>
  );
}

function CreateError({ error }: { error: string | null }) {
  const { t } = useI18n();
  if (error === null) return null;
  return (
    <p role="alert" className={styles.alertBox}>
      {t('stageABridge.common.errorPrefix', { error })}
    </p>
  );
}

export function ImChannelCreateForm({ onCreated }: ImChannelCreateFormProps) {
  const { t } = useI18n();
  const form = useCreateChannelForm(onCreated);
  const submitKey = (['stageABridge.im.createButton', 'stageABridge.im.creating'] as const)[Number(form.busy)];

  return (
    <form className={styles.formStack} onSubmit={form.submit}>
      <h3 className={styles.panelTitle}>{t('stageABridge.im.createTitle')}</h3>
      <div className={styles.formRow}>
        <input
          className={styles.inputGrow}
          aria-label={t('stageABridge.im.channelTitleLabel')}
          placeholder={t('stageABridge.im.channelTitlePlaceholder')}
          value={form.title}
          onChange={(event) => form.setTitle(event.target.value)}
        />
        <KindSelect value={form.kind} onChange={form.setKind} />
      </div>
      <div className={styles.formRow}>
        <input
          className={styles.inputGrow}
          aria-label={t('stageABridge.im.spaceLabel')}
          placeholder={t('stageABridge.im.spacePlaceholder')}
          value={form.space}
          onChange={(event) => form.setSpace(event.target.value)}
        />
        <button type="submit" className={styles.pill} disabled={form.blocked}>
          {t(submitKey)}
        </button>
      </div>
      <CreateError error={form.error} />
    </form>
  );
}
