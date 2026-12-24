'use client';

import type { ReactElement } from 'react';
import { useI18n } from '@/lib/i18n';
import type { MessageKey } from '@/lib/i18n';
import { filterActiveConflictEdges, listConflictedNodes } from '@/lib/stage-a-bridge';
import type {
  ContextGraphConflictEdge,
  ContextGraphNode,
  ContextGraphNodeKind,
  ContextGraphNodeStatus,
} from '@/lib/stage-a-bridge-types';
import styles from './stage-a-bridge.module.css';

export type TranslateFn = (key: MessageKey, vars?: Record<string, string | number>) => string;

export const CONTEXT_GRAPH_NODE_KINDS: readonly ContextGraphNodeKind[] = [
  'fact',
  'decision',
  'hypothesis',
  'artifact',
  'constraint',
  'task',
  'summary',
];

const NODE_KIND_KEYS: Record<ContextGraphNodeKind, MessageKey> = {
  fact: 'stageABridge.cg.nodeKinds.fact',
  decision: 'stageABridge.cg.nodeKinds.decision',
  hypothesis: 'stageABridge.cg.nodeKinds.hypothesis',
  artifact: 'stageABridge.cg.nodeKinds.artifact',
  constraint: 'stageABridge.cg.nodeKinds.constraint',
  task: 'stageABridge.cg.nodeKinds.task',
  summary: 'stageABridge.cg.nodeKinds.summary',
};

const NODE_STATUS_KEYS: Record<ContextGraphNodeStatus, MessageKey> = {
  active: 'stageABridge.cg.statusActive',
  superseded: 'stageABridge.cg.statusSuperseded',
  retracted: 'stageABridge.cg.statusRetracted',
};

const NODE_STATUS_BADGE_MODIFIERS: Record<string, string> = {
  active: styles.badgeAccent,
};

const EMPTY_CONFLICTS: readonly ContextGraphConflictEdge[] = [];

function isKnownNodeKind(kind: string): kind is ContextGraphNodeKind {
  return Object.hasOwn(NODE_KIND_KEYS, kind);
}

function isKnownNodeStatus(status: string): status is ContextGraphNodeStatus {
  return Object.hasOwn(NODE_STATUS_KEYS, status);
}

export function formatNodeKindLabel(kind: string, t: TranslateFn): string {
  if (!isKnownNodeKind(kind)) return kind;
  return t(NODE_KIND_KEYS[kind]);
}

export function formatNodeStatusLabel(status: string, t: TranslateFn): string {
  if (!isKnownNodeStatus(status)) return status;
  return t(NODE_STATUS_KEYS[status]);
}

export function nodeStatusBadgeClass(status: string): string {
  if (!Object.hasOwn(NODE_STATUS_BADGE_MODIFIERS, status)) return styles.badge;
  return [styles.badge, NODE_STATUS_BADGE_MODIFIERS[status]].join(' ');
}

export function summarizeNodePreview(node: ContextGraphNode): string {
  const summary = node.summary?.trim();
  return summary ? summary : node.content;
}

function safeFilterActiveConflicts(
  conflictEdges: readonly ContextGraphConflictEdge[],
  nodes: readonly ContextGraphNode[],
): ContextGraphConflictEdge[] {
  return typeof filterActiveConflictEdges === 'function'
    ? filterActiveConflictEdges(conflictEdges, nodes)
    : [];
}

export function selectConflictedNodes(
  nodes: readonly ContextGraphNode[],
  conflictEdges: readonly ContextGraphConflictEdge[] = EMPTY_CONFLICTS,
): ContextGraphNode[] {
  const activeEdges = safeFilterActiveConflicts(conflictEdges, nodes);
  if (activeEdges.length === 0) return [];
  return listConflictedNodes(nodes, activeEdges);
}

export interface ContextGraphNodeListProps {
  nodes: readonly ContextGraphNode[];
  conflictEdges?: readonly ContextGraphConflictEdge[];
  loading?: boolean;
  embedded?: boolean;
  selectedNodeId?: string | null;
  winnerNodeId?: string;
  loserNodeId?: string;
  onSelectNode?: (node: ContextGraphNode) => void;
  onPickWinner?: (nodeId: string) => void;
  onPickLoser?: (nodeId: string) => void;
  titleKey?: MessageKey | null;
  emptyTitleKey?: MessageKey;
  emptyDescKey?: MessageKey | null;
}

function matchesNodeId(candidate: string | null | undefined, nodeId: string): boolean {
  return Boolean(candidate) && candidate === nodeId;
}

function rowClass(selected: boolean): string {
  return selected ? [styles.itemRow, styles.itemRowActive].join(' ') : styles.itemRow;
}

function pillClass(active: boolean): string {
  return active ? [styles.pill, styles.pillActive].join(' ') : styles.pill;
}

function ConflictedCountBadge({ count, t }: { count: number; t: TranslateFn }): ReactElement | null {
  if (count <= 0) return null;
  return (
    <span className={[styles.badge, styles.badgeDanger].join(' ')} data-cg-conflicted-count={count}>
      {t('stageABridge.cg.statusConflicted')} · {count}
    </span>
  );
}

interface NodeListHeaderProps {
  titleKey?: MessageKey | null;
  totalCount: number;
  conflictedCount: number;
  t: TranslateFn;
}

function NodeListHeader({ titleKey, totalCount, conflictedCount, t }: NodeListHeaderProps): ReactElement | null {
  if (titleKey === null) return null;
  const resolvedTitle = titleKey ?? 'stageABridge.cg.nodesTitle';
  return (
    <div className={styles.panelHead}>
      <h4 className={styles.panelTitle}>{t(resolvedTitle)}</h4>
      <div className={styles.filterRow}>
        <span className={styles.badge}>{totalCount}</span>
        <ConflictedCountBadge count={conflictedCount} t={t} />
      </div>
    </div>
  );
}

function EmptyNodeDesc({ emptyDescKey, t }: { emptyDescKey?: MessageKey | null; t: TranslateFn }): ReactElement | null {
  if (emptyDescKey === null) return null;
  return <p className={styles.panelDesc}>{t(emptyDescKey ?? 'stageABridge.cg.emptyNodesDesc')}</p>;
}

interface EmptyNodeStateProps {
  loading: boolean;
  emptyTitleKey?: MessageKey;
  emptyDescKey?: MessageKey | null;
  t: TranslateFn;
}

function EmptyNodeState({ loading, emptyTitleKey, emptyDescKey, t }: EmptyNodeStateProps): ReactElement {
  if (loading) {
    return (
      <p className={styles.statusNote} role="status">
        {t('stageABridge.common.loading')}
      </p>
    );
  }
  const titleKey = emptyTitleKey ?? 'stageABridge.cg.emptyNodes';
  return (
    <>
      <p className={styles.statusNote} role="status">
        {t(titleKey)}
      </p>
      <EmptyNodeDesc emptyDescKey={emptyDescKey} t={t} />
    </>
  );
}

function shouldShowNodeContentDetail(node: ContextGraphNode, selected: boolean): boolean {
  const content = node.content.trim();
  if (!content) return false;
  const summary = node.summary?.trim();
  if (summary) return summary !== content;
  return selected;
}

function NodeContentDetail({
  node,
  selected,
}: {
  node: ContextGraphNode;
  selected: boolean;
}): ReactElement | null {
  if (!shouldShowNodeContentDetail(node, selected)) return null;
  return <span className={styles.statusNote}>{node.content}</span>;
}

function NodeTemporalMeta({ node, t }: { node: ContextGraphNode; t: TranslateFn }): ReactElement {
  return (
    <>
      {node.validFrom ? (
        <span data-cg-valid-from={node.validFrom}>
          {t('stageABridge.cg.validTimeLabel', { time: node.validFrom })}
        </span>
      ) : null}
      {node.recordedAt ? (
        <span data-cg-recorded-at={node.recordedAt}>
          {t('stageABridge.cg.recordedTimeLabel', { time: node.recordedAt })}
        </span>
      ) : null}
    </>
  );
}

function NodeOptionalMeta({ node, t }: { node: ContextGraphNode; t: TranslateFn }): ReactElement {
  return (
    <>
      {node.resourceKey ? <code className={styles.codeText}>{node.resourceKey}</code> : null}
      <NodeTemporalMeta node={node} t={t} />
      {node.supersededBy ? <code className={styles.codeText}>→ {node.supersededBy}</code> : null}
    </>
  );
}

function NodeConflictBadge({ conflicted, t }: { conflicted: boolean; t: TranslateFn }): ReactElement | null {
  if (!conflicted) return null;
  return (
    <span className={[styles.badge, styles.badgeDanger].join(' ')} data-cg-node-conflicted="true">
      {t('stageABridge.cg.statusConflicted')}
    </span>
  );
}

function NodeMetaRow({
  node,
  conflicted,
  t,
}: {
  node: ContextGraphNode;
  conflicted: boolean;
  t: TranslateFn;
}): ReactElement {
  return (
    <span className={styles.itemMeta}>
      <span className={nodeStatusBadgeClass(node.status)}>{formatNodeStatusLabel(node.status, t)}</span>
      <NodeConflictBadge conflicted={conflicted} t={t} />
      <span className={styles.badge}>{formatNodeKindLabel(node.kind, t)}</span>
      <span className={styles.badge}>{t('stageABridge.cg.versionLabel', { version: node.version })}</span>
      <code className={styles.codeText}>{node.id}</code>
      <NodeOptionalMeta node={node} t={t} />
    </span>
  );
}

interface ConflictPickProps {
  nodeId: string;
  active: boolean;
  onPick?: (nodeId: string) => void;
  t: TranslateFn;
}

function WinnerPickButton({ nodeId, active, onPick, t }: ConflictPickProps): ReactElement | null {
  if (!onPick) return null;
  const label = t('stageABridge.cg.winnerPlaceholder');
  return (
    <button
      type="button"
      data-cg-pick-winner={nodeId}
      aria-label={`${label}: ${nodeId}`}
      aria-pressed={active}
      className={pillClass(active)}
      onClick={() => onPick(nodeId)}
    >
      {label}
    </button>
  );
}

function LoserPickButton({ nodeId, active, onPick, t }: ConflictPickProps): ReactElement | null {
  if (!onPick) return null;
  const label = t('stageABridge.cg.loserPlaceholder');
  return (
    <button
      type="button"
      data-cg-pick-loser={nodeId}
      aria-label={`${label}: ${nodeId}`}
      aria-pressed={active}
      className={pillClass(active)}
      onClick={() => onPick(nodeId)}
    >
      {label}
    </button>
  );
}

interface NodeConflictActionsProps {
  nodeId: string;
  winnerNodeId?: string;
  loserNodeId?: string;
  onPickWinner?: (nodeId: string) => void;
  onPickLoser?: (nodeId: string) => void;
  t: TranslateFn;
}

function NodeConflictActions({
  nodeId,
  winnerNodeId,
  loserNodeId,
  onPickWinner,
  onPickLoser,
  t,
}: NodeConflictActionsProps): ReactElement | null {
  if (!onPickWinner && !onPickLoser) return null;
  return (
    <div className={styles.filterRow}>
      <WinnerPickButton
        nodeId={nodeId}
        active={matchesNodeId(winnerNodeId, nodeId)}
        onPick={onPickWinner}
        t={t}
      />
      <LoserPickButton
        nodeId={nodeId}
        active={matchesNodeId(loserNodeId, nodeId)}
        onPick={onPickLoser}
        t={t}
      />
    </div>
  );
}

interface NodeListItemProps {
  node: ContextGraphNode;
  conflicted: boolean;
  selected: boolean;
  winnerNodeId?: string;
  loserNodeId?: string;
  onSelectNode?: (node: ContextGraphNode) => void;
  onPickWinner?: (nodeId: string) => void;
  onPickLoser?: (nodeId: string) => void;
  t: TranslateFn;
}

function NodeRowBody({
  node,
  conflicted,
  selected,
  t,
}: {
  node: ContextGraphNode;
  conflicted: boolean;
  selected: boolean;
  t: TranslateFn;
}): ReactElement {
  const preview = summarizeNodePreview(node);
  return (
    <>
      <span className={styles.itemTitle} title={preview}>
        {preview}
      </span>
      <NodeContentDetail node={node} selected={selected} />
      <NodeMetaRow node={node} conflicted={conflicted} t={t} />
    </>
  );
}

function NodeListItem({
  node,
  conflicted,
  selected,
  winnerNodeId,
  loserNodeId,
  onSelectNode,
  onPickWinner,
  onPickLoser,
  t,
}: NodeListItemProps): ReactElement {
  return (
    <li className={styles.formStack} data-cg-node-id={node.id} data-cg-node-status={node.status}>
      {onSelectNode ? (
        <button
          type="button"
          className={rowClass(selected)}
          aria-pressed={selected}
          data-cg-node-select={node.id}
          onClick={() => onSelectNode(node)}
        >
          <NodeRowBody node={node} conflicted={conflicted} selected={selected} t={t} />
        </button>
      ) : (
        <div className={rowClass(selected)} data-cg-node-select={node.id}>
          <NodeRowBody node={node} conflicted={conflicted} selected={selected} t={t} />
        </div>
      )}
      <NodeConflictActions
        nodeId={node.id}
        winnerNodeId={winnerNodeId}
        loserNodeId={loserNodeId}
        onPickWinner={onPickWinner}
        onPickLoser={onPickLoser}
        t={t}
      />
    </li>
  );
}

function NodeListContainer({
  embedded,
  loading,
  children,
}: {
  embedded: boolean;
  loading: boolean;
  children: ReactElement[];
}): ReactElement {
  const busyAttr = loading || undefined;
  if (embedded) {
    return (
      <div className={styles.formStack} aria-busy={busyAttr}>
        {children}
      </div>
    );
  }
  return (
    <section className={styles.panelCard} aria-busy={busyAttr}>
      {children}
    </section>
  );
}

export function ContextGraphNodeList(props: ContextGraphNodeListProps): ReactElement {
  const { t } = useI18n();
  const {
    nodes,
    conflictEdges = EMPTY_CONFLICTS,
    loading = false,
    embedded = false,
    selectedNodeId,
    winnerNodeId,
    loserNodeId,
    onSelectNode,
    onPickWinner,
    onPickLoser,
    titleKey,
    emptyTitleKey,
    emptyDescKey,
  } = props;
  const activeConflicts = safeFilterActiveConflicts(conflictEdges, nodes);
  const conflictedIds = new Set(selectConflictedNodes(nodes, activeConflicts).map((node) => node.id));

  return (
    <NodeListContainer embedded={embedded} loading={loading}>
      <NodeListHeader
        key="header"
        titleKey={titleKey}
        totalCount={nodes.length}
        conflictedCount={activeConflicts.length}
        t={t}
      />
      {nodes.length === 0 ? (
        <EmptyNodeState
          key="empty"
          loading={loading}
          emptyTitleKey={emptyTitleKey}
          emptyDescKey={emptyDescKey}
          t={t}
        />
      ) : (
        <ul key="list" className={styles.itemList} data-cg-node-list="true">
          {nodes.map((node) => (
            <NodeListItem
              key={node.id}
              node={node}
              conflicted={conflictedIds.has(node.id)}
              selected={matchesNodeId(selectedNodeId, node.id)}
              winnerNodeId={winnerNodeId}
              loserNodeId={loserNodeId}
              onSelectNode={onSelectNode}
              onPickWinner={onPickWinner}
              onPickLoser={onPickLoser}
              t={t}
            />
          ))}
        </ul>
      )}
    </NodeListContainer>
  );
}
