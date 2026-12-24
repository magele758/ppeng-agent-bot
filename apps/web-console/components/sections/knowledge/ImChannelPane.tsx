'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n, type MessageKey } from '@/lib/i18n';
import { fetchImChannels, fetchImTriage, filterChannelsByKind } from '@/lib/stage-a-bridge';
import { startPollTimer } from '@/lib/poll-timer';
import type {
  ImChannelKind,
  ImChannelRecord,
  ImKbPrReceiptPayload,
  ImTriageItem,
} from '@/lib/stage-a-bridge-types';
import { EmptyState } from '../../ui/EmptyState';
import { ImChannelCreateForm } from './ImChannelCreateForm';
import { ImChannelDetail } from './ImChannelDetail';
import styles from './stage-a-bridge.module.css';

export interface ImChannelPaneProps {
  selectedChannelId?: string | null;
  onSelectChannel?: (channel: ImChannelRecord) => void;
  refreshSignal?: number;
  onOpenKnowledgePr?: (proposalId?: string) => void;
  onKnowledgePrSubmitted?: (receipt: ImKbPrReceiptPayload) => void;
}

type KindFilter = ImChannelKind | 'all';

interface PaneData {
  channels: ImChannelRecord[];
  triage: ImTriageItem[];
  error: string;
  loaded: boolean;
}

const FILTERS: KindFilter[] = ['all', 'dm', 'group', 'bbs_topic', 'thread', 'bot_link'];

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function classes(base: string, active: string, on: boolean): string {
  return on ? `${base} ${active}` : base;
}

function filterLabelKey(kind: KindFilter): MessageKey {
  const key = kind === 'all' ? 'stageABridge.im.filterAll' : `stageABridge.im.kinds.${kind}`;
  return key as MessageKey;
}

function usePaneData(refreshSignal: number | undefined) {
  const [data, setData] = useState<PaneData>({ channels: [], triage: [], error: '', loaded: false });
  const latest = useRef(0);

  const load = useCallback(async () => {
    const seq = ++latest.current;
    try {
      const [channels, triage] = await Promise.all([fetchImChannels(), fetchImTriage()]);
      if (seq === latest.current) setData({ channels, triage, error: '', loaded: true });
    } catch (err) {
      if (seq === latest.current) setData((prev) => ({ ...prev, error: errorText(err), loaded: true }));
    }
  }, []);

  const mutate = useCallback((change: (channels: ImChannelRecord[]) => ImChannelRecord[]) => {
    latest.current += 1;
    setData((prev) => ({ ...prev, channels: change(prev.channels), loaded: true }));
  }, []);

  useEffect(() => {
    const stop = startPollTimer({ run: load, delayMs: () => 5000 });
    return () => {
      latest.current += 1;
      stop();
    };
  }, [load, refreshSignal]);

  return { data, load, mutate };
}

function useSelection({ selectedChannelId, onSelectChannel }: ImChannelPaneProps) {
  const [internal, setInternal] = useState<string | null>(null);
  const selectedId = selectedChannelId === undefined ? internal : selectedChannelId;
  const current = useRef(selectedId);
  current.current = selectedId;

  const select = (channel: ImChannelRecord) => {
    current.current = channel.id;
    setInternal(channel.id);
    onSelectChannel?.(channel);
  };
  const notifyChange = (channel: ImChannelRecord) => {
    if (current.current === channel.id) onSelectChannel?.(channel);
  };

  return { selectedId, select, notifyChange };
}

function ErrorAlert({ error }: { error: string }) {
  const { t } = useI18n();
  if (!error) return null;
  return <p role="alert">{t('stageABridge.common.errorPrefix', { error })}</p>;
}

function FilterRow({ value, onChange }: { value: KindFilter; onChange: (kind: KindFilter) => void }) {
  const { t } = useI18n();
  return (
    <div className={styles.filterRow}>
      {FILTERS.map((kind) => (
        <button
          key={kind}
          type="button"
          className={classes(styles.pill, styles.pillActive, kind === value)}
          aria-pressed={kind === value}
          onClick={() => onChange(kind)}
        >
          {t(filterLabelKey(kind))}
        </button>
      ))}
    </div>
  );
}

interface ChannelListProps {
  channels: ImChannelRecord[];
  loaded: boolean;
  selectedId: string | null;
  onSelect: (channel: ImChannelRecord) => void;
}

function ChannelList({ channels, loaded, selectedId, onSelect }: ChannelListProps) {
  const { t } = useI18n();
  if (!loaded) return <p className={styles.statusNote}>{t('stageABridge.common.loading')}</p>;
  if (channels.length === 0) {
    return (
      <EmptyState
        title={t('stageABridge.im.emptyChannels')}
        description={t('stageABridge.im.emptyChannelsDesc')}
      />
    );
  }
  return (
    <ul className={styles.itemList}>
      {channels.map((channel) => (
        <li key={channel.id}>
          <button
            type="button"
            className={classes(styles.itemRow, styles.itemRowActive, channel.id === selectedId)}
            aria-pressed={channel.id === selectedId}
            onClick={() => onSelect(channel)}
          >
            <span className={styles.itemTitle}>{channel.title}</span>
            <span className={styles.itemMeta}>
              <span className={styles.badge}>{t(`stageABridge.im.kinds.${channel.kind}` as MessageKey)}</span>
              <span className={styles.badge}>{t(`stageABridge.im.statuses.${channel.topicStatus}` as MessageKey)}</span>
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

interface TriageRowProps {
  item: ImTriageItem;
  channel: ImChannelRecord | undefined;
  onSelect: (channel: ImChannelRecord) => void;
}

function TriageRow({ item, channel, onSelect }: TriageRowProps) {
  const { t } = useI18n();
  const pick = () => {
    if (channel) onSelect(channel);
  };
  return (
    <li>
      <button type="button" className={styles.itemRow} onClick={pick}>
        <span className={styles.itemMeta}>
          <span className={styles.badge}>{t('stageABridge.im.triagePriority', { priority: item.priority })}</span>
          <span className={styles.badge}>{t(`stageABridge.im.eventKinds.${item.event.kind}` as MessageKey)}</span>
        </span>
        <span className={styles.itemTitle}>{channel ? channel.title : item.channelId}</span>
        <span>{item.event.body}</span>
      </button>
    </li>
  );
}

function TriageList({ data, onSelect }: { data: PaneData; onSelect: (channel: ImChannelRecord) => void }) {
  const { t } = useI18n();
  if (!data.loaded) return null;
  if (data.triage.length === 0) return <p className={styles.statusNote}>{t('stageABridge.im.emptyTriage')}</p>;
  return (
    <ul className={styles.itemList}>
      {data.triage.map((item) => (
        <TriageRow
          key={`${item.channelId}:${item.event.id}:${item.participantId}`}
          item={item}
          channel={data.channels.find((channel) => channel.id === item.channelId)}
          onSelect={onSelect}
        />
      ))}
    </ul>
  );
}

function findParentTitle(
  channels: readonly ImChannelRecord[],
  channel: ImChannelRecord | undefined,
): string | undefined {
  const parentId = channel?.parentChannelId;
  if (!parentId) return undefined;
  return channels.find((item) => item.id === parentId)?.title;
}

interface DetailColumnProps {
  channel: ImChannelRecord | undefined;
  parentTitle?: string;
  onChannelChange: (channel: ImChannelRecord) => void;
  onOpenKnowledgePr?: (proposalId?: string) => void;
  onKnowledgePrSubmitted?: (receipt: ImKbPrReceiptPayload) => void;
}

function DetailColumn({
  channel,
  parentTitle,
  onChannelChange,
  onOpenKnowledgePr,
  onKnowledgePrSubmitted,
}: DetailColumnProps) {
  const { t } = useI18n();
  if (!channel) return <p className={styles.statusNote}>{t('stageABridge.im.selectPrompt')}</p>;
  return (
    <ImChannelDetail
      key={channel.id}
      channel={channel}
      parentTitle={parentTitle}
      onChannelChange={onChannelChange}
      onOpenKnowledgePr={onOpenKnowledgePr}
      onKnowledgePrSubmitted={onKnowledgePrSubmitted}
    />
  );
}

export function ImChannelPane(props: ImChannelPaneProps) {
  const { t } = useI18n();
  const { data, load, mutate } = usePaneData(props.refreshSignal);
  const { selectedId, select, notifyChange } = useSelection(props);
  const [kind, setKind] = useState<KindFilter>('all');
  const selectedChannel = data.channels.find((channel) => channel.id === selectedId);

  const onCreated = (created: ImChannelRecord) => {
    mutate((channels) => [created, ...channels.filter((channel) => channel.id !== created.id)]);
    setKind('all');
    select(created);
    void load();
  };

  const onChannelChange = (updated: ImChannelRecord) => {
    const merged = { ...data.channels.find((channel) => channel.id === updated.id), ...updated };
    mutate((channels) => channels.map((channel) => (channel.id === updated.id ? merged : channel)));
    notifyChange(merged);
  };

  return (
    <div className={styles.splitLayout}>
      <section className={styles.panelCard}>
        <h2 className={styles.panelTitle}>{t('stageABridge.im.title')}</h2>
        <p className={styles.panelDesc}>{t('stageABridge.im.desc')}</p>
        <ErrorAlert error={data.error} />
        <ImChannelCreateForm
          onCreated={onCreated}
          channels={data.channels}
          selectedChannelId={selectedId}
        />
        <FilterRow value={kind} onChange={setKind} />
        <ChannelList
          channels={filterChannelsByKind(data.channels, kind)}
          loaded={data.loaded}
          selectedId={selectedId}
          onSelect={select}
        />
        <h3 className={styles.panelTitle}>{t('stageABridge.im.triageTitle')}</h3>
        <TriageList data={data} onSelect={select} />
      </section>
      <DetailColumn
        channel={selectedChannel}
        parentTitle={findParentTitle(data.channels, selectedChannel)}
        onChannelChange={onChannelChange}
        onOpenKnowledgePr={props.onOpenKnowledgePr}
        onKnowledgePrSubmitted={props.onKnowledgePrSubmitted}
      />
    </div>
  );
}
