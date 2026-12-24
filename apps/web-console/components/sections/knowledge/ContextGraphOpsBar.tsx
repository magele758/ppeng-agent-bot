'use client';

import { useState, type FormEvent, type ReactElement } from 'react';
import { useI18n } from '@/lib/i18n';
import type {
  ContextGraphAddNodeInput,
  ContextGraphConflictEdge,
  ContextGraphKnowledgeBundle,
  ContextGraphNode,
  ContextGraphNodeKind,
  ContextGraphTimelineQueryInput,
  EakbDistillResult,
} from '@/lib/stage-a-bridge-types';
import {
  CONTEXT_GRAPH_NODE_KINDS,
  ContextGraphNodeList,
  formatNodeKindLabel,
  type TranslateFn,
} from './ContextGraphNodeList';
import styles from './stage-a-bridge.module.css';

export type ContextGraphBusyAction =
  | null
  | 'load'
  | 'add'
  | 'timeline'
  | 'conflict'
  | 'fork'
  | 'merge'
  | 'bundle'
  | 'distill';

export interface ContextGraphOpsBarProps {
  busyAction: ContextGraphBusyAction;
  conflictEdges?: readonly ContextGraphConflictEdge[];
  winnerNodeId: string;
  loserNodeId: string;
  onWinnerChange: (value: string) => void;
  onLoserChange: (value: string) => void;
  timelineEntries: readonly ContextGraphNode[] | null;
  conflictMessage: string | null;
  forkMessage: string | null;
  mergeMessage: string | null;
  mergeSourceId: string;
  onMergeSourceChange: (value: string) => void;
  bundle: ContextGraphKnowledgeBundle | null;
  distillMessage: string | null;
  distillIsError?: boolean;
  onAddNode: (input: ContextGraphAddNodeInput) => Promise<boolean>;
  onQueryTimeline: (input: ContextGraphTimelineQueryInput) => Promise<void>;
  onResolveConflict: (winnerNodeId: string, loserNodeId: string) => Promise<boolean>;
  onFork: (name?: string) => Promise<boolean>;
  onMerge: (sourceGraphId: string) => Promise<void>;
  onExportBundle: () => Promise<void>;
  onDistillBundle: (input: { corpusId?: string; title?: string; targetDocId?: string }) => Promise<void>;
}

const EMPTY_CONFLICTS: readonly ContextGraphConflictEdge[] = [];

function trimOptional(value?: string): string | undefined {
  const trimmed = value ? value.trim() : '';
  return trimmed || undefined;
}

export function buildAddNodePayload(
  kind: ContextGraphNodeKind,
  content: string,
  resourceKey: string,
): ContextGraphAddNodeInput | null {
  const trimmed = content.trim();
  if (!trimmed) return null;
  const trimmedKey = resourceKey.trim();
  return trimmedKey ? { kind, content: trimmed, resourceKey: trimmedKey } : { kind, content: trimmed };
}

export function buildTimelineQueryPayload(
  asOfValidTime: string,
  asOfRecordedTime = '',
  resourceKey = '',
): ContextGraphTimelineQueryInput {
  const payload: ContextGraphTimelineQueryInput = {};
  const valid = trimOptional(asOfValidTime);
  if (valid) payload.asOfValidTime = valid;
  const recorded = trimOptional(asOfRecordedTime);
  if (recorded) payload.asOfRecordedTime = recorded;
  const key = trimOptional(resourceKey);
  if (key) payload.resourceKey = key;
  return payload;
}

export function canResolveConflict(
  winnerNodeId: string,
  loserNodeId: string,
  busy: boolean,
): boolean {
  if (busy) return false;
  const winner = winnerNodeId.trim();
  const loser = loserNodeId.trim();
  if (!winner || !loser) return false;
  return winner !== loser;
}

function formatAppliedDistill(
  result: EakbDistillResult,
  t: TranslateFn,
): { text: string; isError: boolean } {
  const id = result.proposal?.proposal_id ?? '-';
  if (result.deduped) {
    return { text: t('stageABridge.cg.distillDeduped', { id }), isError: false };
  }
  const status = String(result.proposal?.status ?? 'pending');
  return { text: t('stageABridge.cg.distillSuccess', { id, status }), isError: false };
}

export function formatDistillOutcome(
  result: EakbDistillResult,
  t: TranslateFn,
): { text: string; isError: boolean } {
  if (!result.applied) {
    const reason = result.fallbackReason?.trim() || 'unknown';
    return { text: t('stageABridge.cg.distillFailed', { reason }), isError: true };
  }
  return formatAppliedDistill(result, t);
}

function buildDistillPayload(
  corpusId: string,
  title: string,
  targetDocId: string,
): { corpusId?: string; title?: string; targetDocId?: string } {
  const payload: { corpusId?: string; title?: string; targetDocId?: string } = {};
  const trimmedCorpus = corpusId.trim();
  if (trimmedCorpus) payload.corpusId = trimmedCorpus;
  const trimmedTitle = title.trim();
  if (trimmedTitle) payload.title = trimmedTitle;
  const trimmedTarget = targetDocId.trim();
  if (trimmedTarget) payload.targetDocId = trimmedTarget;
  return payload;
}

function FeedbackNote({
  message,
  msgKey,
  isError = false,
}: {
  message: string | null;
  msgKey: string;
  isError?: boolean;
}): ReactElement | null {
  if (!message) return null;
  if (isError) {
    return (
      <p className={styles.alertBox} role="alert" data-cg-msg={msgKey}>
        {message}
      </p>
    );
  }
  return (
    <p className={styles.statusNote} role="status" data-cg-msg={msgKey}>
      {message}
    </p>
  );
}

function AddNodeSection({
  busy,
  onAddNode,
  t,
}: {
  busy: boolean;
  onAddNode: (input: ContextGraphAddNodeInput) => Promise<boolean>;
  t: TranslateFn;
}): ReactElement {
  const [kind, setKind] = useState<ContextGraphNodeKind>('fact');
  const [content, setContent] = useState('');
  const [resourceKey, setResourceKey] = useState('');

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const payload = buildAddNodePayload(kind, content, resourceKey);
    if (!payload) return;
    const ok = await onAddNode(payload);
    if (ok) {
      setContent('');
      setResourceKey('');
    }
  }

  return (
    <section className={styles.panelCard} data-cg-section="add-node">
      <div className={styles.panelHead}>
        <h4 className={styles.panelTitle}>{t('stageABridge.cg.addNodeTitle')}</h4>
      </div>
      <form
        className={styles.formStack}
        data-cg-form="add-node"
        onSubmit={(event) => {
          void handleSubmit(event);
        }}
      >
        <label className={styles.formRow}>
          <span className={styles.panelDesc}>{t('stageABridge.cg.nodeKindLabel')}</span>
          <select
            className={styles.inputGrow}
            data-cg-input="node-kind"
            aria-label={t('stageABridge.cg.nodeKindLabel')}
            value={kind}
            disabled={busy}
            onChange={(event) => setKind(event.target.value as ContextGraphNodeKind)}
          >
            {CONTEXT_GRAPH_NODE_KINDS.map((k) => (
              <option key={k} value={k}>
                {formatNodeKindLabel(k, t)}
              </option>
            ))}
          </select>
        </label>
        <textarea
          className={styles.textarea}
          data-cg-input="node-content"
          aria-label={t('stageABridge.cg.nodeContentPlaceholder')}
          value={content}
          disabled={busy}
          onChange={(event) => setContent(event.target.value)}
          placeholder={t('stageABridge.cg.nodeContentPlaceholder')}
        />
        <input
          type="text"
          className={styles.inputGrow}
          data-cg-input="node-resource-key"
          aria-label={t('stageABridge.cg.resourceKeyPlaceholder')}
          value={resourceKey}
          disabled={busy}
          onChange={(event) => setResourceKey(event.target.value)}
          placeholder={t('stageABridge.cg.resourceKeyPlaceholder')}
        />
        <div className={styles.formRow}>
          <button
            type="submit"
            className="btn btn-primary btn-sm"
            data-cg-btn="add-node"
            disabled={busy || !content.trim()}
          >
            {t('stageABridge.cg.addNodeButton')}
          </button>
        </div>
      </form>
    </section>
  );
}

function TimelineSection({
  busy,
  timelineEntries,
  onQueryTimeline,
  t,
}: {
  busy: boolean;
  timelineEntries: readonly ContextGraphNode[] | null;
  onQueryTimeline: (input: ContextGraphTimelineQueryInput) => Promise<void>;
  t: TranslateFn;
}): ReactElement {
  const [asOfValidTime, setAsOfValidTime] = useState('');
  const [asOfRecordedTime, setAsOfRecordedTime] = useState('');
  const [resourceKey, setResourceKey] = useState('');

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (busy) return;
    void onQueryTimeline(buildTimelineQueryPayload(asOfValidTime, asOfRecordedTime, resourceKey));
  }

  return (
    <section className={styles.panelCard} data-cg-section="timeline">
      <div className={styles.panelHead}>
        <h4 className={styles.panelTitle}>{t('stageABridge.cg.timelineTitle')}</h4>
      </div>
      <form className={styles.formStack} data-cg-form="timeline" onSubmit={handleSubmit}>
        <input
          type="text"
          className={styles.inputGrow}
          data-cg-input="timeline-valid"
          aria-label={t('stageABridge.cg.timelineValidPlaceholder')}
          value={asOfValidTime}
          disabled={busy}
          onChange={(event) => setAsOfValidTime(event.target.value)}
          placeholder={t('stageABridge.cg.timelineValidPlaceholder')}
        />
        <input
          type="text"
          className={styles.inputGrow}
          data-cg-input="timeline-recorded"
          aria-label={t('stageABridge.cg.timelineRecordedPlaceholder')}
          value={asOfRecordedTime}
          disabled={busy}
          onChange={(event) => setAsOfRecordedTime(event.target.value)}
          placeholder={t('stageABridge.cg.timelineRecordedPlaceholder')}
        />
        <input
          type="text"
          className={styles.inputGrow}
          data-cg-input="timeline-resource-key"
          aria-label={t('stageABridge.cg.resourceKeyPlaceholder')}
          value={resourceKey}
          disabled={busy}
          onChange={(event) => setResourceKey(event.target.value)}
          placeholder={t('stageABridge.cg.resourceKeyPlaceholder')}
        />
        <div className={styles.formRow}>
          <button
            type="submit"
            className="btn btn-secondary btn-sm"
            data-cg-btn="timeline-query"
            disabled={busy}
          >
            {t('stageABridge.cg.timelineQueryButton')}
          </button>
        </div>
      </form>
      {timelineEntries !== null ? (
        <ContextGraphNodeList
          embedded
          nodes={timelineEntries}
          titleKey={null}
          emptyTitleKey="stageABridge.cg.timelineEmpty"
          emptyDescKey={null}
        />
      ) : null}
    </section>
  );
}

function conflictPairId(edge: ContextGraphConflictEdge): string {
  return `${edge.sourceId}::${edge.targetId}`;
}

function conflictPillClass(active: boolean): string {
  return active ? [styles.pill, styles.pillActive].join(' ') : styles.pill;
}

function isPairSelected(
  winnerNodeId: string,
  loserNodeId: string,
  expectedWinner: string,
  expectedLoser: string,
): boolean {
  return winnerNodeId === expectedWinner && loserNodeId === expectedLoser;
}

function ConflictPairRow({
  edge,
  busy,
  winnerNodeId,
  loserNodeId,
  onPickPair,
  t,
}: {
  edge: ContextGraphConflictEdge;
  busy: boolean;
  winnerNodeId: string;
  loserNodeId: string;
  onPickPair: (winnerId: string, loserId: string) => void;
  t: TranslateFn;
}): ReactElement {
  const keepSourceActive = isPairSelected(winnerNodeId, loserNodeId, edge.sourceId, edge.targetId);
  const keepTargetActive = isPairSelected(winnerNodeId, loserNodeId, edge.targetId, edge.sourceId);
  return (
    <li className={styles.itemRow} data-cg-conflict-pair={conflictPairId(edge)}>
      <span className={styles.itemMeta}>
        <span className={[styles.badge, styles.badgeDanger].join(' ')}>
          {t('stageABridge.cg.statusConflicted')}
        </span>
        <code className={styles.codeText}>
          {t('stageABridge.cg.conflictPairLabel', {
            source: edge.sourceId,
            target: edge.targetId,
          })}
        </code>
      </span>
      <div className={styles.filterRow}>
        <button
          type="button"
          className={conflictPillClass(keepSourceActive)}
          data-cg-pick-conflict="source"
          aria-pressed={keepSourceActive}
          disabled={busy}
          onClick={() => onPickPair(edge.sourceId, edge.targetId)}
        >
          {t('stageABridge.cg.keepNodeButton', { id: edge.sourceId })}
        </button>
        <button
          type="button"
          className={conflictPillClass(keepTargetActive)}
          data-cg-pick-conflict="target"
          aria-pressed={keepTargetActive}
          disabled={busy}
          onClick={() => onPickPair(edge.targetId, edge.sourceId)}
        >
          {t('stageABridge.cg.keepNodeButton', { id: edge.targetId })}
        </button>
      </div>
    </li>
  );
}

function ConflictPairList({
  conflictEdges,
  busy,
  winnerNodeId,
  loserNodeId,
  onPickPair,
  t,
}: {
  conflictEdges: readonly ContextGraphConflictEdge[];
  busy: boolean;
  winnerNodeId: string;
  loserNodeId: string;
  onPickPair: (winnerId: string, loserId: string) => void;
  t: TranslateFn;
}): ReactElement {
  if (conflictEdges.length === 0) {
    return (
      <p className={styles.statusNote} data-cg-conflicts-empty="true">
        {t('stageABridge.cg.noActiveConflicts')}
      </p>
    );
  }
  return (
    <div className={styles.formStack} data-cg-conflict-pairs="true">
      <p className={styles.panelDesc}>
        {t('stageABridge.cg.activeConflictsTitle', { count: conflictEdges.length })}
      </p>
      <ul className={styles.itemList}>
        {conflictEdges.map((edge) => (
          <ConflictPairRow
            key={edge.id ?? conflictPairId(edge)}
            edge={edge}
            busy={busy}
            winnerNodeId={winnerNodeId}
            loserNodeId={loserNodeId}
            onPickPair={onPickPair}
            t={t}
          />
        ))}
      </ul>
    </div>
  );
}

function ConflictSection({
  busy,
  conflictEdges,
  winnerNodeId,
  loserNodeId,
  onWinnerChange,
  onLoserChange,
  conflictMessage,
  onResolveConflict,
  t,
}: {
  busy: boolean;
  conflictEdges: readonly ContextGraphConflictEdge[];
  winnerNodeId: string;
  loserNodeId: string;
  onWinnerChange: (value: string) => void;
  onLoserChange: (value: string) => void;
  conflictMessage: string | null;
  onResolveConflict: (winnerNodeId: string, loserNodeId: string) => Promise<boolean>;
  t: TranslateFn;
}): ReactElement {
  function handlePickPair(nextWinner: string, nextLoser: string): void {
    onWinnerChange(nextWinner);
    onLoserChange(nextLoser);
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (!canResolveConflict(winnerNodeId, loserNodeId, busy)) return;
    void onResolveConflict(winnerNodeId.trim(), loserNodeId.trim());
  }

  return (
    <section className={styles.panelCard} data-cg-section="conflict">
      <div className={styles.panelHead}>
        <h4 className={styles.panelTitle}>{t('stageABridge.cg.conflictTitle')}</h4>
      </div>
      <ConflictPairList
        conflictEdges={conflictEdges}
        busy={busy}
        winnerNodeId={winnerNodeId}
        loserNodeId={loserNodeId}
        onPickPair={handlePickPair}
        t={t}
      />
      <form className={styles.formStack} data-cg-form="conflict" onSubmit={handleSubmit}>
        <input
          type="text"
          className={styles.inputGrow}
          data-cg-input="conflict-winner"
          aria-label={t('stageABridge.cg.winnerPlaceholder')}
          value={winnerNodeId}
          disabled={busy}
          onChange={(event) => onWinnerChange(event.target.value)}
          placeholder={t('stageABridge.cg.winnerPlaceholder')}
        />
        <input
          type="text"
          className={styles.inputGrow}
          data-cg-input="conflict-loser"
          aria-label={t('stageABridge.cg.loserPlaceholder')}
          value={loserNodeId}
          disabled={busy}
          onChange={(event) => onLoserChange(event.target.value)}
          placeholder={t('stageABridge.cg.loserPlaceholder')}
        />
        <div className={styles.formRow}>
          <button
            type="submit"
            className="btn btn-secondary btn-sm"
            data-cg-btn="conflict-resolve"
            disabled={!canResolveConflict(winnerNodeId, loserNodeId, busy)}
          >
            {t('stageABridge.cg.resolveConflictButton')}
          </button>
        </div>
      </form>
      <FeedbackNote message={conflictMessage} msgKey="conflict" />
    </section>
  );
}

function ForkMergeSection({
  busy,
  forkMessage,
  mergeMessage,
  mergeSourceId,
  onMergeSourceChange,
  onFork,
  onMerge,
  t,
}: {
  busy: boolean;
  forkMessage: string | null;
  mergeMessage: string | null;
  mergeSourceId: string;
  onMergeSourceChange: (value: string) => void;
  onFork: (name?: string) => Promise<boolean>;
  onMerge: (sourceGraphId: string) => Promise<void>;
  t: TranslateFn;
}): ReactElement {
  const [forkName, setForkName] = useState('');

  async function handleForkSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const trimmed = forkName.trim();
    const ok = await onFork(trimmed || undefined);
    if (ok) setForkName('');
  }

  function handleMergeSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const trimmed = mergeSourceId.trim();
    if (busy || !trimmed) return;
    void onMerge(trimmed);
  }

  return (
    <section className={styles.panelCard} data-cg-section="fork-merge">
      <div className={styles.panelHead}>
        <h4 className={styles.panelTitle}>{t('stageABridge.cg.forkMergeTitle')}</h4>
      </div>
      <form
        className={styles.formRow}
        data-cg-form="fork"
        onSubmit={(event) => {
          void handleForkSubmit(event);
        }}
      >
        <input
          type="text"
          className={styles.inputGrow}
          data-cg-input="fork-name"
          aria-label={t('stageABridge.cg.forkNamePlaceholder')}
          value={forkName}
          disabled={busy}
          onChange={(event) => setForkName(event.target.value)}
          placeholder={t('stageABridge.cg.forkNamePlaceholder')}
        />
        <button type="submit" className="btn btn-secondary btn-sm" data-cg-btn="fork" disabled={busy}>
          {t('stageABridge.cg.forkButton')}
        </button>
      </form>
      <FeedbackNote message={forkMessage} msgKey="fork" />
      <form className={styles.formRow} data-cg-form="merge" onSubmit={handleMergeSubmit}>
        <input
          type="text"
          className={styles.inputGrow}
          data-cg-input="merge-source"
          aria-label={t('stageABridge.cg.mergeSourcePlaceholder')}
          value={mergeSourceId}
          disabled={busy}
          onChange={(event) => onMergeSourceChange(event.target.value)}
          placeholder={t('stageABridge.cg.mergeSourcePlaceholder')}
        />
        <button
          type="submit"
          className="btn btn-secondary btn-sm"
          data-cg-btn="merge"
          disabled={busy || !mergeSourceId.trim()}
        >
          {t('stageABridge.cg.mergeButton')}
        </button>
      </form>
      <FeedbackNote message={mergeMessage} msgKey="merge" />
    </section>
  );
}

function DistillForm({
  busy,
  busyAction,
  onDistillBundle,
  t,
}: {
  busy: boolean;
  busyAction: ContextGraphBusyAction;
  onDistillBundle: (input: { corpusId?: string; title?: string; targetDocId?: string }) => Promise<void>;
  t: TranslateFn;
}): ReactElement {
  const [corpusId, setCorpusId] = useState('');
  const [title, setTitle] = useState('');
  const [targetDocId, setTargetDocId] = useState('');

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (busy) return;
    void onDistillBundle(buildDistillPayload(corpusId, title, targetDocId));
  }

  return (
    <form className={styles.formStack} data-cg-form="distill" onSubmit={handleSubmit}>
      <input
        type="text"
        className={styles.inputGrow}
        data-cg-input="distill-corpus"
        aria-label={t('stageABridge.cg.distillCorpusPlaceholder')}
        value={corpusId}
        disabled={busy}
        onChange={(event) => setCorpusId(event.target.value)}
        placeholder={t('stageABridge.cg.distillCorpusPlaceholder')}
      />
      <input
        type="text"
        className={styles.inputGrow}
        data-cg-input="distill-title"
        aria-label={t('stageABridge.cg.distillTitlePlaceholder')}
        value={title}
        disabled={busy}
        onChange={(event) => setTitle(event.target.value)}
        placeholder={t('stageABridge.cg.distillTitlePlaceholder')}
      />
      <input
        type="text"
        className={styles.inputGrow}
        data-cg-input="distill-target-doc"
        aria-label={t('stageABridge.cg.distillTargetDocPlaceholder')}
        value={targetDocId}
        disabled={busy}
        onChange={(event) => setTargetDocId(event.target.value)}
        placeholder={t('stageABridge.cg.distillTargetDocPlaceholder')}
      />
      <div className={styles.formRow}>
        <button type="submit" className="btn btn-primary btn-sm" data-cg-btn="distill" disabled={busy}>
          {busyAction === 'distill' ? t('stageABridge.cg.distilling') : t('stageABridge.cg.distillButton')}
        </button>
      </div>
    </form>
  );
}

function BundlePreviewBlock({ markdown }: { markdown: string }): ReactElement | null {
  if (!markdown.trim()) return null;
  return (
    <pre className={styles.preBlock} data-cg-bundle-preview="true">
      {markdown}
    </pre>
  );
}

function BundleDistillSection({
  busy,
  busyAction,
  bundle,
  distillMessage,
  distillIsError,
  onExportBundle,
  onDistillBundle,
  t,
}: {
  busy: boolean;
  busyAction: ContextGraphBusyAction;
  bundle: ContextGraphKnowledgeBundle | null;
  distillMessage: string | null;
  distillIsError?: boolean;
  onExportBundle: () => Promise<void>;
  onDistillBundle: (input: { corpusId?: string; title?: string; targetDocId?: string }) => Promise<void>;
  t: TranslateFn;
}): ReactElement {
  return (
    <section className={styles.panelCard} data-cg-section="bundle-distill">
      <div className={styles.panelHead}>
        <h4 className={styles.panelTitle}>{t('stageABridge.cg.bundleTitle')}</h4>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          data-cg-btn="export-bundle"
          disabled={busy}
          onClick={() => void onExportBundle()}
        >
          {t('stageABridge.cg.exportBundleButton')}
        </button>
      </div>
      {bundle ? (
        <>
          <p className={styles.statusNote} data-cg-bundle-count={bundle.items.length}>
            {t('stageABridge.cg.bundleCount', { count: bundle.items.length })}
          </p>
          <BundlePreviewBlock markdown={bundle.markdown} />
          <DistillForm
            busy={busy}
            busyAction={busyAction}
            onDistillBundle={onDistillBundle}
            t={t}
          />
        </>
      ) : (
        <p className={styles.statusNote}>{t('stageABridge.cg.bundleEmpty')}</p>
      )}
      <FeedbackNote message={distillMessage} msgKey="distill" isError={distillIsError} />
    </section>
  );
}

export function ContextGraphOpsBar(props: ContextGraphOpsBarProps): ReactElement {
  const { t } = useI18n();
  const busy = props.busyAction !== null;

  return (
    <div className={styles.formStack} data-cg-ops-bar="true">
      <AddNodeSection busy={busy} onAddNode={props.onAddNode} t={t} />
      <TimelineSection
        busy={busy}
        timelineEntries={props.timelineEntries}
        onQueryTimeline={props.onQueryTimeline}
        t={t}
      />
      <div className={styles.sectionGrid}>
        <ConflictSection
          busy={busy}
          conflictEdges={props.conflictEdges ?? EMPTY_CONFLICTS}
          winnerNodeId={props.winnerNodeId}
          loserNodeId={props.loserNodeId}
          onWinnerChange={props.onWinnerChange}
          onLoserChange={props.onLoserChange}
          conflictMessage={props.conflictMessage}
          onResolveConflict={props.onResolveConflict}
          t={t}
        />
        <ForkMergeSection
          busy={busy}
          forkMessage={props.forkMessage}
          mergeMessage={props.mergeMessage}
          mergeSourceId={props.mergeSourceId}
          onMergeSourceChange={props.onMergeSourceChange}
          onFork={props.onFork}
          onMerge={props.onMerge}
          t={t}
        />
      </div>
      <BundleDistillSection
        busy={busy}
        busyAction={props.busyAction}
        bundle={props.bundle}
        distillMessage={props.distillMessage}
        distillIsError={props.distillIsError}
        onExportBundle={props.onExportBundle}
        onDistillBundle={props.onDistillBundle}
        t={t}
      />
    </div>
  );
}
