'use client';

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
} from 'react';
import { useI18n, type MessageKey } from '@/lib/i18n';
import {
  buildThreeSystemHealthSummary,
  fetchContextGraphHealth,
  fetchEakbHealth,
  fetchImChannels,
  fetchImTriage,
} from '@/lib/stage-a-bridge';
import type { ContextGraphHealthStatus } from '@/lib/context-graph';
import type {
  EakbDistillResult,
  EakbHealthStatus,
  ImChannelRecord,
  ImKbPrReceiptPayload,
  ImTriageItem,
  ThreeSystemHealthSummary,
} from '@/lib/stage-a-bridge-types';
import { ThreeSystemHealthStrip } from './ThreeSystemHealthStrip';
import { ImChannelPane } from './ImChannelPane';
import { ContextGraphV03Pane } from './ContextGraphV03Pane';
import { EakbProposalsPane } from './EakbProposalsPane';
import styles from './stage-a-bridge.module.css';

export type StageABridgeTab = 'im' | 'context-graph' | 'eakb';

export interface StageABridgePanelProps {
  initialTab?: StageABridgeTab;
  onOpenSettings?: () => void;
}

export interface HealthProbeState {
  channels: ImChannelRecord[];
  triage: ImTriageItem[];
  cgHealth: ContextGraphHealthStatus | null;
  eakbHealth: EakbHealthStatus | null;
  imFailed: boolean;
  loaded: boolean;
  busy: boolean;
}

export type HealthProbeResults = readonly [
  PromiseSettledResult<ImChannelRecord[]>,
  PromiseSettledResult<ImTriageItem[]>,
  PromiseSettledResult<ContextGraphHealthStatus>,
  PromiseSettledResult<EakbHealthStatus>,
];

interface TabSpec {
  id: StageABridgeTab;
  labelKey: MessageKey;
}

const TAB_ORDER: readonly StageABridgeTab[] = ['im', 'context-graph', 'eakb'];

const WORKBENCH_TABS: readonly TabSpec[] = [
  { id: 'im', labelKey: 'stageABridge.tabs.im' },
  { id: 'context-graph', labelKey: 'stageABridge.tabs.contextGraph' },
  { id: 'eakb', labelKey: 'stageABridge.tabs.eakb' },
];

const TAB_KEY_INDEX = new Map<string, (index: number, count: number) => number>([
  ['ArrowRight', (index, count) => (index + 1) % count],
  ['ArrowLeft', (index, count) => (index - 1 + count) % count],
  ['Home', () => 0],
  ['End', (_index, count) => count - 1],
]);

const INITIAL_HEALTH_STATE: HealthProbeState = {
  channels: [],
  triage: [],
  cgHealth: null,
  eakbHealth: null,
  imFailed: false,
  loaded: false,
  busy: true,
};

function errorText(err: unknown): string {
  if (err == null) return '';
  return (err instanceof Error ? err.message : String(err)).trim();
}

function settledOr<T>(result: PromiseSettledResult<T>, fallback: (reason: unknown) => T): T {
  return result.status === 'fulfilled' ? result.value : fallback(result.reason);
}

function offlineContextGraph(reason: unknown): ContextGraphHealthStatus {
  return {
    configured: true,
    reachable: false,
    endpointHost: null,
    service: null,
    version: null,
    latencyMs: null,
    error: errorText(reason),
  };
}

function offlineEakb(reason: unknown): EakbHealthStatus {
  return {
    configured: true,
    enabled: true,
    reachable: false,
    endpointHost: null,
    status: null,
    latencyMs: null,
    error: errorText(reason),
  };
}

export function normalizeInitialTab(tab?: StageABridgeTab): StageABridgeTab {
  if (tab && TAB_ORDER.includes(tab)) return tab;
  return 'im';
}

export function nextTabForKey(current: StageABridgeTab, key: string): StageABridgeTab | null {
  const resolveIndex = TAB_KEY_INDEX.get(key);
  if (!resolveIndex) return null;
  const currentIndex = TAB_ORDER.indexOf(current);
  const safeIndex = currentIndex >= 0 ? currentIndex : 0;
  return TAB_ORDER[resolveIndex(safeIndex, TAB_ORDER.length)];
}

export function resolveHealthProbeSettlement(
  results: HealthProbeResults,
): Omit<HealthProbeState, 'loaded' | 'busy'> {
  const [channelsRes, triageRes, cgRes, eakbRes] = results;
  return {
    channels: settledOr(channelsRes, () => []),
    triage: settledOr(triageRes, () => []),
    cgHealth: settledOr(cgRes, offlineContextGraph),
    eakbHealth: settledOr(eakbRes, offlineEakb),
    imFailed: channelsRes.status === 'rejected' || triageRes.status === 'rejected',
  };
}

export function summarizeHealthState(state: HealthProbeState): ThreeSystemHealthSummary {
  const summary = buildThreeSystemHealthSummary({
    channels: state.channels,
    triage: state.triage,
    cgHealth: state.cgHealth,
    eakbHealth: state.eakbHealth,
    loading: !state.loaded,
  });
  if (state.loaded && state.imFailed) {
    return { ...summary, im: { ...summary.im, level: 'err' } };
  }
  return summary;
}

export function upsertChannelRecord(
  channels: readonly ImChannelRecord[],
  channel: ImChannelRecord,
): ImChannelRecord[] {
  const index = channels.findIndex((item) => item.id === channel.id);
  if (index < 0) return [channel, ...channels];
  const next = channels.slice();
  next[index] = channel;
  return next;
}

function isStaleChannelSnapshot(current: ImChannelRecord, fresh: ImChannelRecord): boolean {
  return Boolean(current.updatedAt && fresh.updatedAt && fresh.updatedAt < current.updatedAt);
}

export function reconcileSelectedChannel(
  current: ImChannelRecord | null,
  freshChannels: readonly ImChannelRecord[],
): ImChannelRecord | null {
  if (!current) return null;
  const fresh = freshChannels.find((item) => item.id === current.id);
  if (!fresh) return current;
  return isStaleChannelSnapshot(current, fresh) ? current : fresh;
}

function useThreeSystemHealth(onChannelsLoaded?: (channels: ImChannelRecord[]) => void): {
  state: HealthProbeState;
  refresh: () => Promise<void>;
  syncChannel: (channel: ImChannelRecord) => void;
} {
  const [state, setState] = useState<HealthProbeState>(INITIAL_HEALTH_STATE);
  const seqRef = useRef(0);
  const onChannelsLoadedRef = useRef(onChannelsLoaded);
  onChannelsLoadedRef.current = onChannelsLoaded;

  const probe = useCallback(async () => {
    const seq = ++seqRef.current;
    setState((prev) => (prev.busy ? prev : { ...prev, busy: true }));
    const results = await Promise.allSettled([
      fetchImChannels(),
      fetchImTriage(),
      fetchContextGraphHealth(),
      fetchEakbHealth(),
    ]);
    if (seq !== seqRef.current) return;
    setState({
      ...resolveHealthProbeSettlement(results),
      loaded: true,
      busy: false,
    });
    if (results[0].status === 'fulfilled') {
      onChannelsLoadedRef.current?.(results[0].value);
    }
  }, []);

  const syncChannel = useCallback((channel: ImChannelRecord) => {
    setState((prev) =>
      prev.loaded && !prev.imFailed
        ? { ...prev, channels: upsertChannelRecord(prev.channels, channel) }
        : prev,
    );
  }, []);

  useEffect(() => {
    void probe();
    return () => {
      seqRef.current += 1;
    };
  }, [probe]);

  return { state, refresh: probe, syncChannel };
}

function hasModifierKey(event: KeyboardEvent<HTMLButtonElement>): boolean {
  return Boolean(event.altKey || event.ctrlKey || event.metaKey || event.shiftKey);
}

function focusTabElement(elementId: string): void {
  if (typeof document === 'undefined') return;
  const target = document.getElementById(elementId);
  if (target) target.focus();
}

function GraphIdBadge({ graphId }: { graphId?: string }): ReactElement | null {
  const { t } = useI18n();
  const trimmed = graphId ? graphId.trim() : '';
  if (!trimmed) return null;
  const label = t('stageABridge.im.graphIdLabel', { id: trimmed });
  return (
    <span className={`${styles.badge} ${styles.codeText}`} title={label}>
      {label}
    </span>
  );
}

function SelectedContextBadges({
  channel,
}: {
  channel: ImChannelRecord | null;
}): ReactElement | null {
  if (!channel) return null;
  return (
    <div className={styles.formRow} data-testid="stage-a-selected-channel">
      <span className={`${styles.badge} ${styles.badgeAccent}`} title={channel.title}>
        {channel.title}
      </span>
      <GraphIdBadge graphId={channel.contextGraphId} />
    </div>
  );
}

interface WorkbenchTabsProps {
  baseId: string;
  activeTab: StageABridgeTab;
  onSelectTab: (tab: StageABridgeTab) => void;
}

function WorkbenchTabs({
  baseId,
  activeTab,
  onSelectTab,
}: WorkbenchTabsProps): ReactElement {
  const { t } = useI18n();

  const handleKeyDown = (tab: StageABridgeTab, event: KeyboardEvent<HTMLButtonElement>) => {
    if (hasModifierKey(event)) return;
    const next = nextTabForKey(tab, event.key);
    if (!next) return;
    event.preventDefault();
    onSelectTab(next);
    focusTabElement(`${baseId}-tab-${next}`);
  };

  return (
    <div
      className={styles.paneTabs}
      role="tablist"
      aria-label={t('stageABridge.title')}
      data-testid="stage-a-tabs"
    >
      {WORKBENCH_TABS.map((tab) => {
        const isActive = tab.id === activeTab;
        return (
          <button
            key={tab.id}
            id={`${baseId}-tab-${tab.id}`}
            type="button"
            role="tab"
            aria-selected={isActive}
            aria-controls={`${baseId}-panel`}
            tabIndex={isActive ? 0 : -1}
            data-testid={`stage-a-tab-${tab.id}`}
            className={isActive ? `${styles.paneTab} ${styles.paneTabActive}` : styles.paneTab}
            onClick={() => onSelectTab(tab.id)}
            onKeyDown={(event) => handleKeyDown(tab.id, event)}
          >
            {t(tab.labelKey)}
          </button>
        );
      })}
    </div>
  );
}

interface ActivePaneProps {
  activeTab: StageABridgeTab;
  selectedChannel: ImChannelRecord | null;
  selectedChannelId: string | null;
  imRefreshSignal: number;
  eakbRefreshKey: number;
  onSelectChannel: (channel: ImChannelRecord) => void;
  onDistilled: (result: EakbDistillResult) => void;
  onOpenKnowledgePr: (proposalId?: string) => void;
  onKnowledgePrSubmitted: (receipt: ImKbPrReceiptPayload) => void;
}

function ActivePane({
  activeTab,
  selectedChannel,
  selectedChannelId,
  imRefreshSignal,
  eakbRefreshKey,
  onSelectChannel,
  onDistilled,
  onOpenKnowledgePr,
  onKnowledgePrSubmitted,
}: ActivePaneProps): ReactElement {
  if (activeTab === 'im') {
    return (
      <ImChannelPane
        selectedChannelId={selectedChannelId}
        onSelectChannel={onSelectChannel}
        refreshSignal={imRefreshSignal}
        onOpenKnowledgePr={onOpenKnowledgePr}
        onKnowledgePrSubmitted={onKnowledgePrSubmitted}
      />
    );
  }
  if (activeTab === 'context-graph') {
    return <ContextGraphV03Pane channel={selectedChannel} onDistilled={onDistilled} />;
  }
  return <EakbProposalsPane refreshKey={eakbRefreshKey} />;
}

export function StageABridgePanel({
  initialTab,
  onOpenSettings,
}: StageABridgePanelProps = {}): ReactElement {
  const { t } = useI18n();
  const baseId = useId();
  const [activeTab, setActiveTab] = useState<StageABridgeTab>(() =>
    normalizeInitialTab(initialTab),
  );
  const [selectedChannel, setSelectedChannel] = useState<ImChannelRecord | null>(null);
  const [imRefreshSignal, setImRefreshSignal] = useState(0);
  const [eakbRefreshKey, setEakbRefreshKey] = useState(0);

  const handleChannelsLoaded = useCallback((freshChannels: ImChannelRecord[]) => {
    setSelectedChannel((prev) => reconcileSelectedChannel(prev, freshChannels));
  }, []);

  const { state, refresh, syncChannel } = useThreeSystemHealth(handleChannelsLoaded);

  const handleSelectChannel = useCallback(
    (channel: ImChannelRecord) => {
      setSelectedChannel(channel);
      syncChannel(channel);
    },
    [syncChannel],
  );

  const handleRefreshAll = useCallback(() => {
    void refresh();
    setImRefreshSignal((value) => value + 1);
    setEakbRefreshKey((value) => value + 1);
  }, [refresh]);

  const handleDistilled = useCallback((_result: EakbDistillResult) => {
    setEakbRefreshKey((value) => value + 1);
  }, []);

  const handleOpenKnowledgePr = useCallback((_proposalId?: string) => {
    setEakbRefreshKey((value) => value + 1);
    setActiveTab('eakb');
  }, []);

  const handleKnowledgePrSubmitted = useCallback((_receipt: ImKbPrReceiptPayload) => {
    setEakbRefreshKey((value) => value + 1);
  }, []);

  const summary = summarizeHealthState(state);
  const selectedChannelId = selectedChannel ? selectedChannel.id : null;

  return (
    <section
      className={styles.workbench}
      data-testid="stage-a-bridge-panel"
      aria-labelledby={`${baseId}-title`}
    >
      <header className={styles.panelHead}>
        <div className={styles.formStack}>
          <h2 id={`${baseId}-title`} className={styles.panelTitle}>
            {t('stageABridge.title')}
          </h2>
          <p className={styles.panelDesc}>{t('stageABridge.desc')}</p>
        </div>
        <SelectedContextBadges channel={selectedChannel} />
      </header>

      <ThreeSystemHealthStrip
        summary={summary}
        busy={state.busy}
        onRefresh={handleRefreshAll}
        onOpenSettings={onOpenSettings}
      />

      <WorkbenchTabs baseId={baseId} activeTab={activeTab} onSelectTab={setActiveTab} />

      <div
        id={`${baseId}-panel`}
        role="tabpanel"
        tabIndex={0}
        aria-labelledby={`${baseId}-tab-${activeTab}`}
        data-testid={`stage-a-panel-${activeTab}`}
      >
        <ActivePane
          activeTab={activeTab}
          selectedChannel={selectedChannel}
          selectedChannelId={selectedChannelId}
          imRefreshSignal={imRefreshSignal}
          eakbRefreshKey={eakbRefreshKey}
          onSelectChannel={handleSelectChannel}
          onDistilled={handleDistilled}
          onOpenKnowledgePr={handleOpenKnowledgePr}
          onKnowledgePrSubmitted={handleKnowledgePrSubmitted}
        />
      </div>
    </section>
  );
}
