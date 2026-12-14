'use client';

import { useState, type FormEvent } from 'react';
import { useI18n } from '@/lib/i18n';
import type { MessageKey } from '@/lib/i18n/messages/types';
import {
  canMoveStackItem,
  liveGoalStripSummary,
  moveStackItem,
  reorderGoalBody,
  replaceGoalBody,
  retargetGoalBody,
  stackAlias,
  type BotGoalView,
} from '@/lib/bot-goals';

type StackAction = (body: Record<string, unknown>) => void;
type SteerResult = { ok: boolean; conflict: boolean; error: string };
type SteerNotice = { key: MessageKey; vars: Record<string, string | number> };

function goalActionPath(botId: string, goalId: string): string {
  return `/api/bots/${encodeURIComponent(botId)}/goals/${encodeURIComponent(goalId)}/actions`;
}

function parseJson(text: string): unknown {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

function readPayloadError(payload: unknown): string {
  const error = (payload as { error?: unknown } | null)?.error;
  return typeof error === 'string' ? error : '';
}

function classifySteerResponse(status: number, text: string): SteerResult {
  const error = readPayloadError(parseJson(text));
  if (status === 409) return { ok: false, conflict: true, error };
  if (status >= 400) return { ok: false, conflict: false, error: error || 'HTTP' };
  return { ok: true, conflict: false, error: '' };
}

function steerErrorText(error: unknown): string {
  return error instanceof Error ? error.message : 'HTTP';
}

export async function submitGoalSteer(input: {
  botId: string;
  goalId: string;
  sessionId: string;
  expectedRevision?: number;
  steer: string;
  fetcher?: typeof fetch;
}): Promise<SteerResult> {
  const body = retargetGoalBody({
    sessionId: input.sessionId,
    expectedRevision: input.expectedRevision,
    steer: input.steer,
  });
  if (!body) return { ok: false, conflict: false, error: '' };
  const runFetch = input.fetcher ?? fetch;
  try {
    const res = await runFetch(goalActionPath(input.botId, input.goalId), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return classifySteerResponse(res.status, await res.text());
  } catch (error) {
    return { ok: false, conflict: false, error: steerErrorText(error) };
  }
}

function steerNoticeFor(result: SteerResult): SteerNotice {
  if (result.conflict) return { key: 'goals.directiveConflict', vars: {} };
  if (!result.ok) return { key: 'goals.error', vars: { error: result.error || 'HTTP' } };
  return { key: 'goals.directiveSteered', vars: {} };
}

export function GoalLiveSummary({ goals }: { goals: readonly BotGoalView[] }) {
  const { t } = useI18n();
  const summary = liveGoalStripSummary(goals);
  const tone = summary.vars.blocked > 0 ? 'warn' : 'active';
  return (
    <p className="bot-goals__summary" data-tone={tone} data-testid="bot-goals-summary">
      <span className="bot-goals__summary-dot" aria-hidden="true" />
      <span>{t(summary.key, summary.vars)}</span>
    </p>
  );
}

export function GoalAlias({ seq }: { seq?: number }) {
  const { t } = useI18n();
  const alias = stackAlias(seq);
  if (!alias) return null;
  return <span className="bot-goals__alias" data-testid="bot-goal-alias">{t('goals.alias', { alias })}</span>;
}

export function GoalSteerToggle({ goalId, open, disabled, onToggle }: {
  goalId: string;
  open: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  const { t } = useI18n();
  const label = open ? t('goals.liveStripHide') : t('goals.liveStripSteer');
  return (
    <button
      type="button"
      className="btn btn-sm bot-goals__steer-btn"
      data-testid={`bot-goal-steer-toggle-${goalId}`}
      aria-expanded={open}
      disabled={disabled}
      onClick={onToggle}
    >
      {label}
    </button>
  );
}

async function handleSteerSubmit(input: {
  botId: string;
  goal: BotGoalView;
  sessionId: string;
  steer: string;
  setBusy: (busy: boolean) => void;
  setNotice: (notice: SteerNotice | null) => void;
  onClear: () => void;
  onUpdated: () => void;
}): Promise<void> {
  if (!input.steer.trim()) return;
  input.setBusy(true);
  const result = await submitGoalSteer({
    botId: input.botId,
    goalId: input.goal.id,
    sessionId: input.sessionId,
    expectedRevision: input.goal.revision,
    steer: input.steer,
  });
  input.setBusy(false);
  input.setNotice(steerNoticeFor(result));
  if (result.ok) input.onClear();
  if (result.ok || result.conflict) input.onUpdated();
}

export function GoalSteerForm({ botId, sessionId, goal, onUpdated, onClose }: {
  botId: string;
  sessionId: string;
  goal: BotGoalView;
  onUpdated: () => void;
  onClose?: () => void;
}) {
  const { t } = useI18n();
  const [steer, setSteer] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<SteerNotice | null>(null);
  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void handleSteerSubmit({
      botId,
      goal,
      sessionId,
      steer,
      setBusy,
      setNotice,
      onClear: () => setSteer(''),
      onUpdated,
    });
  };
  return (
    <form className="bot-goals__steer-form" data-testid={`bot-goal-steer-form-${goal.id}`} onSubmit={onSubmit}>
      <label className="bot-goals__steer-field">
        <span>{t('goals.directiveSteer')}</span>
        <input
          value={steer}
          placeholder={t('goals.directiveSteerPh')}
          data-testid={`bot-goal-steer-input-${goal.id}`}
          onChange={(event) => setSteer(event.target.value)}
        />
      </label>
      <div className="bot-goals__steer-actions">
        <button className="btn btn-sm" type="submit" disabled={busy}>
          {busy ? t('goals.directiveSaving') : t('goals.directiveSteerSubmit')}
        </button>
        {onClose ? <button type="button" className="btn btn-sm" onClick={onClose}>{t('goals.liveStripHide')}</button> : null}
      </div>
      {notice ? <p className="bot-goals__steer-notice" role="status">{t(notice.key, notice.vars)}</p> : null}
    </form>
  );
}

export function StackOrderButtons({ goalId, orderedIds, busy, onAction }: {
  goalId: string;
  orderedIds: readonly string[];
  busy: boolean;
  onAction: StackAction;
}) {
  const { t } = useI18n();
  if (orderedIds.length < 2) return null;
  return (
    <div className="bot-goals__order-group">
      <StackMoveButton direction="up" goalId={goalId} orderedIds={orderedIds} busy={busy} label={t('goals.moveUp')} onAction={onAction} />
      <StackMoveButton direction="down" goalId={goalId} orderedIds={orderedIds} busy={busy} label={t('goals.moveDown')} onAction={onAction} />
    </div>
  );
}

export function BotGoalStackControls({ goal, orderedIds, busy, attention, showPriority, onAction }: {
  goal: BotGoalView;
  orderedIds: readonly string[];
  busy: boolean;
  attention?: boolean;
  showPriority?: boolean;
  onAction: StackAction;
}) {
  return (
    <div className="bot-goals__stack" data-testid={`bot-goal-stack-${goal.id}`}>
      {showPriority && !attention ? <PriorityGoalForm goal={goal} busy={busy} onAction={onAction} /> : null}
      <ReplaceGoalForm goalId={goal.id} busy={busy} onAction={onAction} />
    </div>
  );
}

function PriorityGoalForm({ goal, busy, onAction }: { goal: BotGoalView; busy: boolean; onAction: StackAction }) {
  const { t } = useI18n();
  return (
    <form className="bot-goals__priority-form" onSubmit={(event) => submitPriority(event, onAction)}>
      <label>
        {t('goals.priority')}
        <input key={goal.priority} name="priority" type="number" min={-100} max={100} required defaultValue={goal.priority} />
      </label>
      <button className="btn btn-sm" disabled={busy}>{t('goals.setPriority')}</button>
    </form>
  );
}

function submitPriority(event: FormEvent<HTMLFormElement>, onAction: StackAction): void {
  event.preventDefault();
  const data = new FormData(event.currentTarget);
  onAction({ action: 'reprioritize', priority: Number(data.get('priority')) });
}

function StackMoveButton({ direction, goalId, orderedIds, busy, label, onAction }: {
  direction: 'up' | 'down';
  goalId: string;
  orderedIds: readonly string[];
  busy: boolean;
  label: string;
  onAction: StackAction;
}) {
  return (
    <button
      type="button"
      className="btn btn-sm"
      data-testid={`bot-goal-${direction}-${goalId}`}
      disabled={stackMoveDisabled(busy, orderedIds, goalId, direction)}
      onClick={() => moveGoal(orderedIds, goalId, direction, onAction)}
    >
      {label}
    </button>
  );
}

function stackMoveDisabled(busy: boolean, ids: readonly string[], id: string, direction: 'up' | 'down'): boolean {
  if (busy) return true;
  return !canMoveStackItem(ids, id, direction);
}

function moveGoal(ids: readonly string[], id: string, direction: 'up' | 'down', onAction: StackAction): void {
  const ordered = moveStackItem(ids, id, direction);
  if (!ordered) return;
  onAction(reorderGoalBody(ordered));
}

function ReplaceGoalForm({ goalId, busy, onAction }: { goalId: string; busy: boolean; onAction: StackAction }) {
  const { t } = useI18n();
  return (
    <form className="bot-goals__replace-form" data-testid={`bot-goal-replace-${goalId}`} onSubmit={(event) => submitReplace(event, onAction)}>
      <label className="bot-goals__replace-field">
        <span>{t('goals.replaceText')}</span>
        <input name="text" required />
      </label>
      <button className="btn btn-sm" type="submit" disabled={busy}>{t('goals.replaceSubmit')}</button>
      <p className="bot-goals__replace-hint">{t('goals.replaceHint')}</p>
    </form>
  );
}

function submitReplace(event: FormEvent<HTMLFormElement>, onAction: StackAction): void {
  event.preventDefault();
  const body = replaceGoalBody(fieldText(new FormData(event.currentTarget).get('text')));
  if (!body) return;
  onAction(body);
}

function fieldText(field: FormDataEntryValue | null): string {
  if (typeof field !== 'string') return '';
  return field;
}
