'use client';

import { useI18n } from '@/lib/i18n';
import { extractJobDisplayTitle } from '@/lib/task-queue-view';
import type { BotInfo } from '@/lib/types';
import { TaskQueueJobDetail } from './TaskQueueJobDetail';
import { TaskQueueStatusBadge } from './TaskQueueStatusBadge';
import { TaskQueueTaskDetail } from './TaskQueueTaskDetail';
import type { ResolvedQueueItem } from './task-queue-ui-helpers';
import styles from './task-queue.module.css';

function headerMetaOf(
  item: ResolvedQueueItem,
  t: ReturnType<typeof useI18n>['t']
): { badge: string; title: string; status: string | undefined } {
  if (item.kind === 'task') {
    return { badge: t('tasks.queue.taskTypeBadge'), title: item.task.title, status: item.task.status };
  }
  return {
    badge: t('tasks.queue.jobTypeBadge'),
    title: extractJobDisplayTitle(item.job.command, t('tasks.queue.unnamedJob')),
    status: item.job.status
  };
}

function DetailBody({
  item,
  bots,
  onOpenSession
}: {
  item: ResolvedQueueItem;
  bots: readonly BotInfo[];
  onOpenSession: (sessionId: string) => void;
}) {
  if (item.kind === 'task') {
    return <TaskQueueTaskDetail key={item.key} task={item.task} bots={bots} onOpenSession={onOpenSession} />;
  }
  return <TaskQueueJobDetail key={item.key} job={item.job} onOpenSession={onOpenSession} />;
}

export interface TaskQueueDetailPaneProps {
  item: ResolvedQueueItem | null;
  totalCount?: number;
  bots: readonly BotInfo[];
  hasPrev: boolean;
  hasNext: boolean;
  onStep: (delta: -1 | 1) => void;
  onClose: () => void;
  onOpenSession: (sessionId: string) => void;
  onGoBot?: () => void;
  onGoBotTasks?: () => void;
}

function EmptyQueueActions({
  totalCount,
  onGoBot,
  onGoBotTasks
}: {
  totalCount?: number;
  onGoBot?: () => void;
  onGoBotTasks?: () => void;
}) {
  const { t } = useI18n();
  if (totalCount !== 0) return null;
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'center', marginTop: 12 }}>
      {onGoBot ? (
        <button type="button" className="btn btn-primary btn-sm" onClick={onGoBot}>
          {t('tasks.queue.queueEmptyCta')}
        </button>
      ) : null}
      {onGoBotTasks ? (
        <button type="button" className="btn btn-ghost btn-sm" onClick={onGoBotTasks}>
          {t('tasks.queue.queueEmptyBotTasks')}
        </button>
      ) : null}
    </div>
  );
}

export function TaskQueueDetailPane({
  item,
  totalCount,
  bots,
  hasPrev,
  hasNext,
  onStep,
  onClose,
  onOpenSession,
  onGoBot,
  onGoBotTasks
}: TaskQueueDetailPaneProps) {
  const { t } = useI18n();

  if (!item) {
    const emptyTitle = totalCount === 0 ? t('tasks.queue.emptyTitle') : t('tasks.queue.selectItemPrompt');
    const emptyHint = totalCount === 0 ? t('tasks.queue.emptyDesc') : t('tasks.queue.selectItemHint');
    return (
      <aside className={styles.detailPane} data-testid="task-queue-detail-pane">
        <div className={styles.detailEmpty}>
          <h3 className={styles.detailEmptyTitle}>{emptyTitle}</h3>
          <p className={styles.detailEmptyHint}>{emptyHint}</p>
          <EmptyQueueActions totalCount={totalCount} onGoBot={onGoBot} onGoBotTasks={onGoBotTasks} />
        </div>
      </aside>
    );
  }

  const head = headerMetaOf(item, t);

  return (
    <aside className={styles.detailPane} data-testid="task-queue-detail-pane">
      <header className={styles.detailHeader}>
        <div className={styles.detailHeaderMain}>
          <span className={styles.typeChip}>{head.badge}</span>
          <h3 className={styles.detailTitle} title={head.title}>
            {head.title}
          </h3>
          <TaskQueueStatusBadge status={head.status} />
        </div>
        <div className={styles.detailNav}>
          <button
            type="button"
            className={styles.iconBtn}
            aria-label={t('tasks.queue.prevItem')}
            title={t('tasks.queue.prevItem')}
            disabled={!hasPrev}
            onClick={() => onStep(-1)}
          >
            ↑
          </button>
          <button
            type="button"
            className={styles.iconBtn}
            aria-label={t('tasks.queue.nextItem')}
            title={t('tasks.queue.nextItem')}
            disabled={!hasNext}
            onClick={() => onStep(1)}
          >
            ↓
          </button>
          <button
            type="button"
            className={styles.iconBtn}
            aria-label={t('tasks.queue.closeDetail')}
            title={t('tasks.queue.closeDetail')}
            onClick={onClose}
          >
            ×
          </button>
        </div>
      </header>
      <DetailBody item={item} bots={bots} onOpenSession={onOpenSession} />
    </aside>
  );
}
