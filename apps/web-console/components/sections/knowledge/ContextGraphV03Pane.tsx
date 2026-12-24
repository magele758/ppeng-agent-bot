'use client';

import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import { useI18n, type I18nContextValue } from '@/lib/i18n';
import {
  addContextGraphNodeApi,
  distillBundleToEakbApi,
  exportContextGraphBundleApi,
  fetchContextGraphNodes,
  filterActiveConflictEdges,
  forkContextGraphApi,
  mergeContextGraphApi,
  normalizeConflictEdges,
  queryContextGraphTimelineApi,
  resolveContextGraphConflictApi,
} from '@/lib/stage-a-bridge';
import type {
  ContextGraphAddNodeInput,
  ContextGraphAddNodeResult,
  ContextGraphConflictEdge,
  ContextGraphForkResult,
  ContextGraphKnowledgeBundle,
  ContextGraphNode,
  ContextGraphNodesResult,
  ContextGraphTimelineQueryInput,
  EakbDistillResult,
  ImChannelRecord,
} from '@/lib/stage-a-bridge-types';
import { ContextGraphNodeList } from './ContextGraphNodeList';
import {
  ContextGraphOpsBar,
  formatDistillOutcome,
  type ContextGraphBusyAction,
} from './ContextGraphOpsBar';
import styles from './stage-a-bridge.module.css';

type TranslateFn = I18nContextValue['t'];

export interface ContextGraphV03PaneProps {
  channel?: ImChannelRecord | null;
  graphId?: string | null;
  channelId?: string | null;
  onDistilled?: (result: EakbDistillResult) => void;
  onGraphForked?: (childGraphId: string) => void;
}

function trimmedNonEmpty(value?: string | null): string {
  return value ? value.trim() : '';
}

function errorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return trimmedNonEmpty(raw) || 'unknown';
}

function fallbackError(reason?: string): string {
  return trimmedNonEmpty(reason) || 'unknown';
}

function describeAddNodeError(res: ContextGraphAddNodeResult): string {
  const reason = trimmedNonEmpty(res.fallbackReason);
  if (reason) return reason;
  return res.conflict ? 'cas_conflict' : 'unknown';
}

function isConflictAddResult(res: ContextGraphAddNodeResult): boolean {
  return Boolean(res.conflict) || res.fallbackReason === 'cas_conflict';
}

function resolvedNodeId(node: ContextGraphNode | undefined, fallbackId: string): string {
  return node?.id ?? fallbackId;
}

function forkedChildId(res: ContextGraphForkResult): string | undefined {
  if (!res.applied) return undefined;
  return trimmedNonEmpty(res.childGraphId) || undefined;
}

function arrayLength(items?: readonly unknown[]): number {
  return items ? items.length : 0;
}

function upsertGraphNodes(
  nodes: readonly ContextGraphNode[],
  added?: readonly ContextGraphNode[],
): ContextGraphNode[] {
  if (!added || added.length === 0) return [...nodes];
  return added.reduce((acc, item) => upsertGraphNode(acc, item), [...nodes]);
}

function buildReplacementMap(
  winner?: ContextGraphNode,
  loser?: ContextGraphNode,
): Map<string, ContextGraphNode> {
  const replacements = new Map<string, ContextGraphNode>();
  if (loser) replacements.set(loser.id, loser);
  if (winner) replacements.set(winner.id, winner);
  return replacements;
}

function safeFilterActiveConflicts(
  edges: readonly ContextGraphConflictEdge[],
  nodes: readonly ContextGraphNode[],
): ContextGraphConflictEdge[] {
  return typeof filterActiveConflictEdges === 'function'
    ? filterActiveConflictEdges(edges, nodes)
    : [];
}

function safeNormalizeConflictEdges(raw: unknown): ContextGraphConflictEdge[] {
  return typeof normalizeConflictEdges === 'function' ? normalizeConflictEdges(raw) : [];
}

export function reconcileLoadedConflicts(
  prev: readonly ContextGraphConflictEdge[],
  incoming: readonly ContextGraphConflictEdge[] | undefined,
  nodes: readonly ContextGraphNode[],
): ContextGraphConflictEdge[] {
  if (incoming !== undefined) {
    return safeFilterActiveConflicts(safeNormalizeConflictEdges(incoming), nodes);
  }
  return safeFilterActiveConflicts(prev, nodes);
}

export function appendMergeConflicts(
  prev: readonly ContextGraphConflictEdge[],
  incoming: readonly ContextGraphConflictEdge[] | undefined,
  nodes: readonly ContextGraphNode[],
): ContextGraphConflictEdge[] {
  const combined = incoming ? [...prev, ...incoming] : [...prev];
  return safeFilterActiveConflicts(safeNormalizeConflictEdges(combined), nodes);
}

export function pruneResolvedConflicts(
  prev: readonly ContextGraphConflictEdge[],
  loserId: string,
): ContextGraphConflictEdge[] {
  return prev.filter((edge) => edge.sourceId !== loserId && edge.targetId !== loserId);
}

function resolveNodesFetchResult(
  res: ContextGraphNodesResult,
): { nodes: ContextGraphNode[]; conflicts?: ContextGraphConflictEdge[]; error: string | null } {
  if (res.applied) return { nodes: res.nodes, conflicts: res.conflicts, error: null };
  if (isEmptyGraphFallback(res.fallbackReason)) return { nodes: [], conflicts: [], error: null };
  return { nodes: [], conflicts: [], error: fallbackError(res.fallbackReason) };
}

export function resolveActiveGraphId(
  graphId?: string | null,
  channel?: ImChannelRecord | null,
): string {
  const explicit = trimmedNonEmpty(graphId);
  if (explicit) return explicit;
  return trimmedNonEmpty(channel?.contextGraphId);
}

export function resolveActiveChannelId(
  channelId?: string | null,
  channel?: ImChannelRecord | null,
): string | undefined {
  const explicit = trimmedNonEmpty(channelId);
  if (explicit) return explicit;
  const fallback = trimmedNonEmpty(channel?.id);
  return fallback || undefined;
}

export function isEmptyGraphFallback(reason?: string): boolean {
  return reason === 'graph_not_found' || reason === 'not_found' || reason === 'http_404';
}

export function applyConflictResolution(
  nodes: readonly ContextGraphNode[],
  winner?: ContextGraphNode,
  loser?: ContextGraphNode,
): ContextGraphNode[] {
  const replacements = buildReplacementMap(winner, loser);
  const seen = new Set<string>();
  const next = nodes.map((item) => {
    seen.add(item.id);
    return replacements.get(item.id) ?? item;
  });
  if (winner && !seen.has(winner.id)) {
    next.push(winner);
  }
  return next;
}

export function upsertGraphNode(
  nodes: readonly ContextGraphNode[],
  node?: ContextGraphNode,
): ContextGraphNode[] {
  if (!node) return [...nodes];
  const index = nodes.findIndex((item) => item.id === node.id);
  if (index < 0) return [...nodes, node];
  const next = [...nodes];
  next[index] = node;
  return next;
}

function NoChannelState({ t }: { t: TranslateFn }): ReactElement {
  return (
    <section className={styles.panelCard} data-cg-pane="true" data-cg-empty="true">
      <div className={styles.panelHead}>
        <div>
          <h3 className={styles.panelTitle}>{t('stageABridge.cg.title')}</h3>
          <p className={styles.panelDesc}>{t('stageABridge.cg.desc')}</p>
        </div>
      </div>
      <p className={styles.statusNote} role="status">
        {t('stageABridge.cg.noChannel')}
      </p>
    </section>
  );
}

function PaneHeader({
  graphId,
  busy,
  onRefresh,
  t,
}: {
  graphId: string;
  busy: boolean;
  onRefresh: () => void;
  t: TranslateFn;
}): ReactElement {
  return (
    <div className={styles.panelHead}>
      <div>
        <h3 className={styles.panelTitle}>{t('stageABridge.cg.title')}</h3>
        <p className={styles.panelDesc}>{t('stageABridge.cg.desc')}</p>
      </div>
      <div className={styles.formRow}>
        <span className={`${styles.badge} ${styles.codeText}`}>
          {t('stageABridge.cg.graphHeader', { graphId })}
        </span>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          data-cg-btn="refresh-nodes"
          disabled={busy}
          onClick={onRefresh}
        >
          {t('stageABridge.cg.refreshNodes')}
        </button>
      </div>
    </div>
  );
}

function PaneAlert({ error, t }: { error: string | null; t: TranslateFn }): ReactElement | null {
  if (!error) return null;
  return (
    <div role="alert" data-cg-alert="true" className={styles.alertBox}>
      {t('stageABridge.common.errorPrefix', { error })}
    </div>
  );
}

export function ContextGraphV03Pane({
  channel,
  graphId,
  channelId,
  onDistilled,
  onGraphForked,
}: ContextGraphV03PaneProps): ReactElement {
  const { t } = useI18n();
  const activeGraphId = resolveActiveGraphId(graphId, channel);
  const activeChannelId = resolveActiveChannelId(channelId, channel);

  const [nodes, setNodes] = useState<ContextGraphNode[]>([]);
  const [conflictEdges, setConflictEdges] = useState<ContextGraphConflictEdge[]>([]);
  const [busyAction, setBusyAction] = useState<ContextGraphBusyAction>(() =>
    activeGraphId ? 'load' : null,
  );
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [winnerNodeId, setWinnerNodeId] = useState('');
  const [loserNodeId, setLoserNodeId] = useState('');
  const [timelineEntries, setTimelineEntries] = useState<ContextGraphNode[] | null>(null);
  const [conflictMessage, setConflictMessage] = useState<string | null>(null);
  const [forkMessage, setForkMessage] = useState<string | null>(null);
  const [mergeMessage, setMergeMessage] = useState<string | null>(null);
  const [mergeSourceId, setMergeSourceId] = useState('');
  const [bundle, setBundle] = useState<ContextGraphKnowledgeBundle | null>(null);
  const [distillMessage, setDistillMessage] = useState<string | null>(null);
  const [distillIsError, setDistillIsError] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const epochRef = useRef(0);
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;

  const resetGraphState = useCallback(() => {
    setNodes([]);
    setConflictEdges([]);
    setSelectedNodeId(null);
    setWinnerNodeId('');
    setLoserNodeId('');
    setTimelineEntries(null);
    setConflictMessage(null);
    setForkMessage(null);
    setMergeMessage(null);
    setMergeSourceId('');
    setBundle(null);
    setDistillMessage(null);
    setDistillIsError(false);
    setError(null);
  }, []);

  const isCurrentEpoch = useCallback((epoch: number) => epochRef.current === epoch, []);

  const runGraphAction = useCallback(
    async <T,>(
      action: Exclude<ContextGraphBusyAction, null>,
      work: (epoch: number) => Promise<T>,
      fallback: T,
    ): Promise<T> => {
      const epoch = epochRef.current;
      setBusyAction(action);
      setError(null);
      try {
        return await work(epoch);
      } catch (err) {
        if (isCurrentEpoch(epoch)) setError(errorMessage(err));
        return fallback;
      } finally {
        if (isCurrentEpoch(epoch)) setBusyAction(null);
      }
    },
    [isCurrentEpoch],
  );

  const applyNodesSnapshot = useCallback((res: ContextGraphNodesResult): boolean => {
    if (res.applied) {
      setNodes(res.nodes);
      setConflictEdges((prev) => reconcileLoadedConflicts(prev, res.conflicts, res.nodes));
      return true;
    }
    if (isEmptyGraphFallback(res.fallbackReason)) {
      setNodes([]);
      setConflictEdges([]);
      return true;
    }
    return false;
  }, []);

  const refreshQuietly = useCallback(
    async (targetGraphId: string, epoch: number) => {
      try {
        const res = await fetchContextGraphNodes(targetGraphId);
        if (!isCurrentEpoch(epoch)) return;
        applyNodesSnapshot(res);
      } catch {
        // Quiet refresh preserves current optimistic list and caller error.
      }
    },
    [applyNodesSnapshot, isCurrentEpoch],
  );

  useEffect(() => {
    epochRef.current += 1;
    const epoch = epochRef.current;
    resetGraphState();
    if (!activeGraphId) {
      setBusyAction(null);
      return () => {
        epochRef.current += 1;
      };
    }
    setBusyAction('load');
    fetchContextGraphNodes(activeGraphId)
      .then((res) => {
        if (!isCurrentEpoch(epoch)) return;
        const next = resolveNodesFetchResult(res);
        setNodes(next.nodes);
        setConflictEdges((prev) => reconcileLoadedConflicts(prev, next.conflicts, next.nodes));
        setError(next.error);
      })
      .catch((err: unknown) => {
        if (!isCurrentEpoch(epoch)) return;
        setNodes([]);
        setConflictEdges([]);
        setError(errorMessage(err));
      })
      .finally(() => {
        if (isCurrentEpoch(epoch)) setBusyAction(null);
      });
    return () => {
      epochRef.current += 1;
    };
  }, [activeGraphId, isCurrentEpoch, resetGraphState]);

  const handlePickWinner = useCallback((nodeId: string) => {
    setWinnerNodeId(nodeId);
    setLoserNodeId((prev) => (prev === nodeId ? '' : prev));
  }, []);

  const handlePickLoser = useCallback((nodeId: string) => {
    setLoserNodeId(nodeId);
    setWinnerNodeId((prev) => (prev === nodeId ? '' : prev));
  }, []);

  const handleRefreshNodes = useCallback(async () => {
    if (!activeGraphId) return;
    await runGraphAction(
      'load',
      async (epoch) => {
        const res = await fetchContextGraphNodes(activeGraphId);
        if (!isCurrentEpoch(epoch)) return;
        if (!applyNodesSnapshot(res)) {
          setError(fallbackError(res.fallbackReason));
        }
      },
      undefined,
    );
  }, [activeGraphId, applyNodesSnapshot, isCurrentEpoch, runGraphAction]);

  const handleAddNode = useCallback(
    async (input: ContextGraphAddNodeInput): Promise<boolean> => {
      if (!activeGraphId) return false;
      return runGraphAction(
        'add',
        async (epoch) => {
          const res = await addContextGraphNodeApi(activeGraphId, input);
          if (!isCurrentEpoch(epoch)) return false;
          if (res.applied) {
            setNodes((prev) => upsertGraphNode(prev, res.node));
            await refreshQuietly(activeGraphId, epoch);
            return true;
          }
          setError(describeAddNodeError(res));
          if (isConflictAddResult(res)) {
            await refreshQuietly(activeGraphId, epoch);
          }
          return false;
        },
        false,
      );
    },
    [activeGraphId, isCurrentEpoch, refreshQuietly, runGraphAction],
  );

  const handleQueryTimeline = useCallback(
    async (input: ContextGraphTimelineQueryInput): Promise<void> => {
      if (!activeGraphId) return;
      await runGraphAction(
        'timeline',
        async (epoch) => {
          const res = await queryContextGraphTimelineApi(activeGraphId, input);
          if (!isCurrentEpoch(epoch)) return;
          if (res.applied) {
            setTimelineEntries(res.entries);
            return;
          }
          if (isEmptyGraphFallback(res.fallbackReason)) {
            setTimelineEntries([]);
            return;
          }
          setError(fallbackError(res.fallbackReason));
        },
        undefined,
      );
    },
    [activeGraphId, isCurrentEpoch, runGraphAction],
  );

  const handleResolveConflict = useCallback(
    async (winnerId: string, loserId: string): Promise<boolean> => {
      if (!activeGraphId) return false;
      setConflictMessage(null);
      return runGraphAction(
        'conflict',
        async (epoch) => {
          const res = await resolveContextGraphConflictApi(activeGraphId, winnerId, loserId);
          if (!isCurrentEpoch(epoch)) return false;
          if (!res.applied) {
            setError(fallbackError(res.fallbackReason));
            return false;
          }
          const finalWinner = resolvedNodeId(res.winner, winnerId);
          const finalLoser = resolvedNodeId(res.loser, loserId);
          setNodes((prev) => applyConflictResolution(prev, res.winner, res.loser));
          setConflictEdges((prev) => pruneResolvedConflicts(prev, finalLoser));
          setConflictMessage(
            t('stageABridge.cg.conflictResolved', {
              winner: finalWinner,
              loser: finalLoser,
            }),
          );
          setWinnerNodeId('');
          setLoserNodeId('');
          await refreshQuietly(activeGraphId, epoch);
          return true;
        },
        false,
      );
    },
    [activeGraphId, isCurrentEpoch, refreshQuietly, runGraphAction, t],
  );

  const handleFork = useCallback(
    async (name?: string): Promise<boolean> => {
      if (!activeGraphId) return false;
      setForkMessage(null);
      return runGraphAction(
        'fork',
        async (epoch) => {
          const res = await forkContextGraphApi(activeGraphId, name);
          if (!isCurrentEpoch(epoch)) return false;
          const childId = forkedChildId(res);
          if (!childId) {
            setError(fallbackError(res.fallbackReason));
            return false;
          }
          setForkMessage(t('stageABridge.cg.forkCreated', { childId }));
          setMergeSourceId(childId);
          onGraphForked?.(childId);
          return true;
        },
        false,
      );
    },
    [activeGraphId, isCurrentEpoch, onGraphForked, runGraphAction, t],
  );

  const handleMerge = useCallback(
    async (sourceGraphId: string): Promise<void> => {
      if (!activeGraphId) return;
      setMergeMessage(null);
      await runGraphAction(
        'merge',
        async (epoch) => {
          const res = await mergeContextGraphApi(activeGraphId, sourceGraphId);
          if (!isCurrentEpoch(epoch)) return;
          if (!res.applied) {
            setError(fallbackError(res.fallbackReason));
            return;
          }
          const nextNodes = upsertGraphNodes(nodesRef.current, res.addedNodes);
          setNodes((prev) => upsertGraphNodes(prev, res.addedNodes));
          setConflictEdges((prev) => appendMergeConflicts(prev, res.conflicts, nextNodes));
          setMergeMessage(
            t('stageABridge.cg.mergeDone', {
              added: arrayLength(res.addedNodes),
              conflicts: arrayLength(res.conflicts),
            }),
          );
          await refreshQuietly(activeGraphId, epoch);
        },
        undefined,
      );
    },
    [activeGraphId, isCurrentEpoch, refreshQuietly, runGraphAction, t],
  );

  const handleExportBundle = useCallback(async (): Promise<void> => {
    if (!activeGraphId) return;
    await runGraphAction(
      'bundle',
      async (epoch) => {
        const res = await exportContextGraphBundleApi(activeGraphId);
        if (!isCurrentEpoch(epoch)) return;
        if (!res.applied) {
          setError(fallbackError(res.fallbackReason));
          return;
        }
        setBundle(res);
        setDistillMessage(null);
        setDistillIsError(false);
      },
      undefined,
    );
  }, [activeGraphId, isCurrentEpoch, runGraphAction]);

  const handleDistillBundle = useCallback(
    async (input: { corpusId?: string; title?: string; targetDocId?: string }): Promise<void> => {
      if (!activeGraphId || !bundle) return;
      setDistillMessage(null);
      setDistillIsError(false);
      await runGraphAction(
        'distill',
        async (epoch) => {
          const res = await distillBundleToEakbApi({
            bundle,
            corpusId: input.corpusId,
            title: input.title,
            targetDocId: input.targetDocId,
            channelId: activeChannelId,
          });
          if (!isCurrentEpoch(epoch)) return;
          const outcome = formatDistillOutcome(res, t);
          setDistillMessage(outcome.text);
          setDistillIsError(outcome.isError);
          if (res.applied) {
            onDistilled?.(res);
          }
        },
        undefined,
      );
    },
    [activeChannelId, activeGraphId, bundle, isCurrentEpoch, onDistilled, runGraphAction, t],
  );

  if (!activeGraphId) {
    return <NoChannelState t={t} />;
  }

  return (
    <section
      className={styles.formStack}
      data-cg-pane="true"
      data-cg-graph-id={activeGraphId}
    >
      <div className={styles.panelCard}>
        <PaneHeader
          graphId={activeGraphId}
          busy={busyAction !== null}
          onRefresh={() => {
            void handleRefreshNodes();
          }}
          t={t}
        />
        <PaneAlert error={error} t={t} />
      </div>
      <div className={styles.splitLayout}>
        <ContextGraphNodeList
          nodes={nodes}
          conflictEdges={conflictEdges}
          loading={busyAction === 'load'}
          selectedNodeId={selectedNodeId}
          winnerNodeId={winnerNodeId}
          loserNodeId={loserNodeId}
          onSelectNode={(node) => setSelectedNodeId(node.id)}
          onPickWinner={handlePickWinner}
          onPickLoser={handlePickLoser}
        />
        <ContextGraphOpsBar
          key={activeGraphId}
          busyAction={busyAction}
          conflictEdges={conflictEdges}
          winnerNodeId={winnerNodeId}
          loserNodeId={loserNodeId}
          onWinnerChange={setWinnerNodeId}
          onLoserChange={setLoserNodeId}
          timelineEntries={timelineEntries}
          conflictMessage={conflictMessage}
          forkMessage={forkMessage}
          mergeMessage={mergeMessage}
          mergeSourceId={mergeSourceId}
          onMergeSourceChange={setMergeSourceId}
          bundle={bundle}
          distillMessage={distillMessage}
          distillIsError={distillIsError}
          onAddNode={handleAddNode}
          onQueryTimeline={handleQueryTimeline}
          onResolveConflict={handleResolveConflict}
          onFork={handleFork}
          onMerge={handleMerge}
          onExportBundle={handleExportBundle}
          onDistillBundle={handleDistillBundle}
        />
      </div>
    </section>
  );
}
