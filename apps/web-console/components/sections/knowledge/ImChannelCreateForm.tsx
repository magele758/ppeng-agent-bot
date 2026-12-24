'use client';

import { useState } from 'react';
import { useI18n, type MessageKey } from '@/lib/i18n';
import { createImChannel } from '@/lib/stage-a-bridge';
import type {
  ImChannelKind,
  ImChannelRecord,
  ImCreateChannelInput,
  ImCreateParticipantInput,
  ImParticipantKind,
} from '@/lib/stage-a-bridge-types';
import styles from './stage-a-bridge.module.css';

const KINDS: readonly ImChannelKind[] = ['dm', 'group', 'bbs_topic', 'thread', 'bot_link'];
const PARTICIPANT_KINDS: readonly ImParticipantKind[] = ['human', 'bot', 'agent', 'external'];
const SINGLE_PEER_KINDS = new Set<ImChannelKind>(['dm', 'bot_link']);

export interface ImChannelCreateFormProps {
  onCreated: (channel: ImChannelRecord) => void;
  channels?: readonly ImChannelRecord[];
  selectedChannelId?: string | null;
}

interface FormDraft {
  kind: ImChannelKind;
  title: string;
  space: string;
  peer: string;
  participants: string;
  participantKind: ImParticipantKind;
  parentChannelId: string;
}

function isSinglePeerKind(kind: ImChannelKind): boolean {
  return SINGLE_PEER_KINDS.has(kind);
}

function defaultParticipantKind(kind: ImChannelKind): ImParticipantKind {
  return kind === 'bot_link' ? 'bot' : 'human';
}

function parseParticipantIds(raw: string): string[] {
  const items = raw
    .split(/[,;\n]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  return [...new Set(items)];
}

function defaultParentChannelId(
  channels: readonly ImChannelRecord[],
  selectedChannelId: string | null | undefined,
): string {
  if (selectedChannelId && channels.some((channel) => channel.id === selectedChannelId)) {
    return selectedChannelId;
  }
  return channels[0]?.id ?? '';
}

function resolveParentChannelId(
  channels: readonly ImChannelRecord[],
  selectedChannelId: string | null | undefined,
  override: string | null,
): string {
  if (override === '') return '';
  if (override && channels.some((channel) => channel.id === override)) return override;
  return defaultParentChannelId(channels, selectedChannelId);
}

function buildParticipantEntries(draft: FormDraft): ImCreateParticipantInput[] {
  if (isSinglePeerKind(draft.kind)) {
    const id = draft.peer.trim();
    return id ? [{ id, kind: draft.participantKind }] : [];
  }
  return parseParticipantIds(draft.participants).map((id) => ({ id, kind: draft.participantKind }));
}

const KIND_VALIDATORS: Record<ImChannelKind, (draft: FormDraft) => boolean> = {
  dm: (draft) => draft.peer.trim().length > 0,
  bot_link: (draft) => draft.peer.trim().length > 0,
  group: (draft) => parseParticipantIds(draft.participants).length > 0,
  thread: (draft) => draft.parentChannelId.trim().length > 0,
  bbs_topic: () => true,
};

function isFormBlocked(draft: FormDraft, busy: boolean): boolean {
  return [busy, !draft.title.trim(), !KIND_VALIDATORS[draft.kind](draft)].includes(true);
}

function buildInput(draft: FormDraft): ImCreateChannelInput {
  const input: ImCreateChannelInput = { kind: draft.kind, title: draft.title.trim() };
  const spaceId = draft.space.trim();
  if (spaceId) input.spaceId = spaceId;
  if (draft.kind === 'thread') input.parentChannelId = draft.parentChannelId.trim();
  const participantIds = buildParticipantEntries(draft);
  if (participantIds.length > 0) input.participantIds = participantIds;
  return input;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function useCreateChannelForm({ onCreated, channels = [], selectedChannelId }: ImChannelCreateFormProps) {
  const [title, setTitle] = useState('');
  const [kind, setKind] = useState<ImChannelKind>('bbs_topic');
  const [space, setSpace] = useState('');
  const [peer, setPeer] = useState('');
  const [participants, setParticipants] = useState('');
  const [participantKind, setParticipantKind] = useState<ImParticipantKind>('human');
  const [parentOverride, setParentOverride] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const parentChannelId = resolveParentChannelId(channels, selectedChannelId, parentOverride);
  const draft: FormDraft = { kind, title, space, peer, participants, participantKind, parentChannelId };
  const blocked = isFormBlocked(draft, busy);

  const changeKind = (nextKind: ImChannelKind) => {
    setKind(nextKind);
    setParticipantKind(defaultParticipantKind(nextKind));
  };

  const resetDraft = () => {
    setTitle('');
    setSpace('');
    setPeer('');
    setParticipants('');
    setParentOverride(null);
    setParticipantKind(defaultParticipantKind(kind));
  };

  const submit = async (event: { preventDefault: () => void }) => {
    event.preventDefault();
    if (blocked) return;
    setBusy(true);
    setError(null);
    try {
      const channel = await createImChannel(buildInput(draft));
      resetDraft();
      onCreated(channel);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  return {
    channels,
    title,
    setTitle,
    kind,
    changeKind,
    space,
    setSpace,
    peer,
    setPeer,
    participants,
    setParticipants,
    participantKind,
    setParticipantKind,
    parentChannelId,
    setParentChannelId: setParentOverride,
    busy,
    error,
    blocked,
    submit,
  };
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
          {t(`stageABridge.im.kinds.${kind}` as MessageKey)}
        </option>
      ))}
    </select>
  );
}

function ParticipantKindSelect({
  value,
  onChange,
}: {
  value: ImParticipantKind;
  onChange: (kind: ImParticipantKind) => void;
}) {
  const { t } = useI18n();
  return (
    <select
      aria-label={t('stageABridge.im.participantKindLabel')}
      value={value}
      onChange={(event) => onChange(event.target.value as ImParticipantKind)}
    >
      {PARTICIPANT_KINDS.map((kind) => (
        <option key={kind} value={kind}>
          {t(`stageABridge.im.participantKinds.${kind}` as MessageKey)}
        </option>
      ))}
    </select>
  );
}

function NoParentNotice({ empty }: { empty: boolean }) {
  const { t } = useI18n();
  if (!empty) return null;
  return <p className={styles.statusNote}>{t('stageABridge.im.noParentChannels')}</p>;
}

function ParentChannelField({
  channels,
  value,
  onChange,
}: {
  channels: readonly ImChannelRecord[];
  value: string;
  onChange: (channelId: string) => void;
}) {
  const { t } = useI18n();
  const empty = channels.length === 0;
  return (
    <>
      <div className={styles.formRow}>
        <select
          className={styles.inputGrow}
          aria-label={t('stageABridge.im.parentChannelLabel')}
          value={value}
          disabled={empty}
          onChange={(event) => onChange(event.target.value)}
        >
          <option value="">{t('stageABridge.im.parentChannelPlaceholder')}</option>
          {channels.map((channel) => (
            <option key={channel.id} value={channel.id}>
              {channel.title}
            </option>
          ))}
        </select>
      </div>
      <NoParentNotice empty={empty} />
    </>
  );
}

function PeerFieldRow({
  peer,
  onPeerChange,
  participantKind,
  onParticipantKindChange,
}: {
  peer: string;
  onPeerChange: (value: string) => void;
  participantKind: ImParticipantKind;
  onParticipantKindChange: (kind: ImParticipantKind) => void;
}) {
  const { t } = useI18n();
  return (
    <div className={styles.formRow}>
      <input
        className={styles.inputGrow}
        aria-label={t('stageABridge.im.peerLabel')}
        placeholder={t('stageABridge.im.peerPlaceholder')}
        value={peer}
        onChange={(event) => onPeerChange(event.target.value)}
      />
      <ParticipantKindSelect value={participantKind} onChange={onParticipantKindChange} />
    </div>
  );
}

function ParticipantsFieldRow({
  participants,
  onParticipantsChange,
  participantKind,
  onParticipantKindChange,
}: {
  participants: string;
  onParticipantsChange: (value: string) => void;
  participantKind: ImParticipantKind;
  onParticipantKindChange: (kind: ImParticipantKind) => void;
}) {
  const { t } = useI18n();
  return (
    <div className={styles.formRow}>
      <input
        className={styles.inputGrow}
        aria-label={t('stageABridge.im.participantsLabel')}
        placeholder={t('stageABridge.im.participantsPlaceholder')}
        value={participants}
        onChange={(event) => onParticipantsChange(event.target.value)}
      />
      <ParticipantKindSelect value={participantKind} onChange={onParticipantKindChange} />
    </div>
  );
}

function KindSpecificFields({ form }: { form: ReturnType<typeof useCreateChannelForm> }) {
  if (isSinglePeerKind(form.kind)) {
    return (
      <PeerFieldRow
        peer={form.peer}
        onPeerChange={form.setPeer}
        participantKind={form.participantKind}
        onParticipantKindChange={form.setParticipantKind}
      />
    );
  }
  return (
    <>
      {form.kind === 'thread' && (
        <ParentChannelField
          channels={form.channels}
          value={form.parentChannelId}
          onChange={form.setParentChannelId}
        />
      )}
      <ParticipantsFieldRow
        participants={form.participants}
        onParticipantsChange={form.setParticipants}
        participantKind={form.participantKind}
        onParticipantKindChange={form.setParticipantKind}
      />
    </>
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

export function ImChannelCreateForm(props: ImChannelCreateFormProps) {
  const { t } = useI18n();
  const form = useCreateChannelForm(props);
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
        <KindSelect value={form.kind} onChange={form.changeKind} />
      </div>
      <KindSpecificFields form={form} />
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
