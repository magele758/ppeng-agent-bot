'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n, type MessageKey } from '@/lib/i18n';
import {
  fetchImEvents,
  fetchImMemories,
  postImEvent,
  updateImChannelStatus,
  upsertImMemory,
} from '@/lib/stage-a-bridge';
import { startPollTimer } from '@/lib/poll-timer';
import type {
  ImChannelRecord,
  ImEventKind,
  ImEventRecord,
  ImSharedMemoryRecord,
} from '@/lib/stage-a-bridge-types';
import styles from './stage-a-bridge.module.css';

export interface ImChannelDetailProps {
  channel: ImChannelRecord;
  onChannelChange: (channel: ImChannelRecord) => void;
}

const POST_KINDS: ImEventKind[] = [
  'text',
  'fact_proposal',
  'artifact_ref',
  'task_receipt',
  'approval_request',
  'conflict_alert',
];

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function mergeEvents(previous: ImEventRecord[], incoming: ImEventRecord[]): ImEventRecord[] {
  const byId = new Map([...previous, ...incoming].map((event) => [event.id, event]));
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

function useChannelFeed(channelId: string) {
  const [events, setEvents] = useState<ImEventRecord[]>([]);
  const [memories, setMemories] = useState<ImSharedMemoryRecord[]>([]);
  const [error, setError] = useState('');
  const lastSeqRef = useRef(0);

  const load = useCallback(async () => {
    try {
      const [incoming, nextMemories] = await Promise.all([
        fetchImEvents(channelId, lastSeqRef.current),
        fetchImMemories(channelId),
      ]);
      lastSeqRef.current = Math.max(lastSeqRef.current, ...incoming.map((event) => event.seq));
      setEvents((previous) => mergeEvents(previous, incoming));
      setMemories(nextMemories);
      setError('');
    } catch (caught) {
      setError(errorText(caught));
    }
  }, [channelId]);

  useEffect(() => startPollTimer({ run: load, delayMs: () => 5000 }), [load]);

  return { events, memories, error, load };
}

function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const run = async (task: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await task();
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(false);
    }
  };

  return { busy, error, run };
}

function ErrorNote({ message }: { message: string }) {
  const { t } = useI18n();
  if (!message) return null;
  return <p role="alert">{t('stageABridge.common.errorPrefix', { error: message })}</p>;
}

function TopicToggle({ channel, onChannelChange }: ImChannelDetailProps) {
  const { t } = useI18n();
  const { busy, error, run } = useAction();
  const open = channel.topicStatus === 'open';

  const toggle = () =>
    run(async () => {
      onChannelChange(await updateImChannelStatus(channel.id, open ? 'resolved' : 'open'));
    });

  return (
    <>
      <button type="button" className={styles.pill} disabled={busy} onClick={toggle}>
        {t(open ? 'stageABridge.im.resolveTopic' : 'stageABridge.im.reopenTopic')}
      </button>
      <ErrorNote message={error} />
    </>
  );
}

function GraphBadge({ graphId }: { graphId?: string }) {
  const { t } = useI18n();
  if (!graphId) return null;
  return <span className={styles.badge}>{t('stageABridge.im.graphIdLabel', { id: graphId })}</span>;
}

function isTopic(channel: ImChannelRecord): boolean {
  return channel.kind === 'bbs_topic' || channel.kind === 'thread';
}

function ChannelHeader(props: ImChannelDetailProps) {
  const { t } = useI18n();
  const { channel } = props;
  return (
    <div className={styles.panelHead}>
      <h3 className={styles.panelTitle}>{channel.title}</h3>
      <div className={styles.formRow}>
        <span className={styles.badge}>{t(`stageABridge.im.kinds.${channel.kind}` as MessageKey)}</span>
        <span className={styles.badge}>{t(`stageABridge.im.statuses.${channel.topicStatus}` as MessageKey)}</span>
        <GraphBadge graphId={channel.contextGraphId} />
        {isTopic(channel) && <TopicToggle {...props} />}
      </div>
    </div>
  );
}

function EventRow({ event }: { event: ImEventRecord }) {
  const { t } = useI18n();
  return (
    <li className={styles.itemRow}>
      <div className={styles.itemMeta}>
        <span>{event.senderId}</span>
        <span className={styles.badge}>{t(`stageABridge.im.eventKinds.${event.kind}` as MessageKey)}</span>
        <time dateTime={event.createdAt}>{event.createdAt}</time>
      </div>
      <div className={styles.preBlock}>{event.body}</div>
    </li>
  );
}

function EventList({ events }: { events: ImEventRecord[] }) {
  const { t } = useI18n();
  if (events.length === 0) return <p className={styles.statusNote}>{t('stageABridge.im.emptyEvents')}</p>;
  return (
    <ul className={styles.itemList}>
      {events.map((event) => (
        <EventRow key={event.id} event={event} />
      ))}
    </ul>
  );
}

function PostForm({ channelId, onSaved }: { channelId: string; onSaved: () => Promise<void> }) {
  const { t } = useI18n();
  const [kind, setKind] = useState<ImEventKind>('text');
  const [body, setBody] = useState('');
  const { busy, error, run } = useAction();
  const blocked = busy || !body.trim();

  const submit = (event: { preventDefault: () => void }) => {
    event.preventDefault();
    if (blocked) return;
    void run(async () => {
      await postImEvent(channelId, { body: body.trim(), kind });
      setBody('');
      await onSaved();
    });
  };

  return (
    <form className={styles.formStack} onSubmit={submit}>
      <select
        aria-label={t('stageABridge.im.eventKindLabel')}
        value={kind}
        onChange={(event) => setKind(event.target.value as ImEventKind)}
      >
        {POST_KINDS.map((option) => (
          <option key={option} value={option}>
            {t(`stageABridge.im.eventKinds.${option}` as MessageKey)}
          </option>
        ))}
      </select>
      <textarea
        className={styles.textarea}
        aria-label={t('stageABridge.im.postPlaceholder')}
        placeholder={t('stageABridge.im.postPlaceholder')}
        value={body}
        onChange={(event) => setBody(event.target.value)}
      />
      <div className={styles.formRow}>
        <button type="submit" className={styles.pill} disabled={blocked}>
          {t('stageABridge.im.sendButton')}
        </button>
      </div>
      <ErrorNote message={error} />
    </form>
  );
}

function MemoryList({ memories }: { memories: ImSharedMemoryRecord[] }) {
  const { t } = useI18n();
  if (memories.length === 0) return <p className={styles.statusNote}>{t('stageABridge.im.emptyMemories')}</p>;
  return (
    <ul className={styles.itemList}>
      {memories.map((memory) => (
        <li key={memory.id} className={styles.itemMeta}>
          <code className={styles.codeText}>{memory.key}</code>: <span>{memory.value}</span>
        </li>
      ))}
    </ul>
  );
}

function MemoryInput(props: { label: string; value: string; onChange: (value: string) => void }) {
  return (
    <input
      className={styles.inputGrow}
      aria-label={props.label}
      placeholder={props.label}
      value={props.value}
      onChange={(event) => props.onChange(event.target.value)}
    />
  );
}

function MemoryForm({ channelId, onSaved }: { channelId: string; onSaved: () => Promise<void> }) {
  const { t } = useI18n();
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  const { busy, error, run } = useAction();
  const blocked = [busy, !key.trim(), !value.trim()].includes(true);

  const submit = (event: { preventDefault: () => void }) => {
    event.preventDefault();
    if (blocked) return;
    void run(async () => {
      await upsertImMemory(channelId, { scopeKind: 'channel', key: key.trim(), value: value.trim() });
      setKey('');
      setValue('');
      await onSaved();
    });
  };

  return (
    <form className={styles.formStack} onSubmit={submit}>
      <div className={styles.formRow}>
        <MemoryInput label={t('stageABridge.im.memoryKeyPlaceholder')} value={key} onChange={setKey} />
        <MemoryInput label={t('stageABridge.im.memoryValuePlaceholder')} value={value} onChange={setValue} />
        <button type="submit" className={styles.pill} disabled={blocked}>
          {t('stageABridge.im.memorySave')}
        </button>
      </div>
      <ErrorNote message={error} />
    </form>
  );
}

export function ImChannelDetail({ channel, onChannelChange }: ImChannelDetailProps) {
  const { t } = useI18n();
  const { events, memories, error, load } = useChannelFeed(channel.id);
  return (
    <section className={styles.panelCard}>
      <ChannelHeader channel={channel} onChannelChange={onChannelChange} />
      <h4 className={styles.panelTitle}>{t('stageABridge.im.eventsTitle')}</h4>
      <ErrorNote message={error} />
      <EventList events={events} />
      <PostForm channelId={channel.id} onSaved={load} />
      <h4 className={styles.panelTitle}>{t('stageABridge.im.memoriesTitle')}</h4>
      <MemoryList memories={memories} />
      <MemoryForm channelId={channel.id} onSaved={load} />
    </section>
  );
}
