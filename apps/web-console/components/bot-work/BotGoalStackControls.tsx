'use client';

import { type FormEvent } from 'react';
import { useI18n } from '@/lib/i18n';
import {
  canMoveStackItem,
  moveStackItem,
  reorderGoalBody,
  replaceGoalBody,
  stackAlias,
  type BotGoalView,
} from '@/lib/bot-goals';

type StackAction = (body: Record<string, unknown>) => void;

export function GoalAlias({ seq }: { seq?: number }) {
  const { t } = useI18n();
  const alias = stackAlias(seq);
  if (!alias) return null;
  return <span className="bot-goals__alias" data-testid="bot-goal-alias">{t('goals.alias', { alias })}</span>;
}

export function BotGoalStackControls({ goal, orderedIds, busy, onAction }: {
  goal: BotGoalView;
  orderedIds: readonly string[];
  busy: boolean;
  onAction: StackAction;
}) {
  const { t } = useI18n();
  return (
    <div className="bot-goals__stack" data-testid={`bot-goal-stack-${goal.id}`}>
      <div className="bot-goals__actions">
        <StackMoveButton direction="up" goalId={goal.id} orderedIds={orderedIds} busy={busy} label={t('goals.moveUp')} onAction={onAction} />
        <StackMoveButton direction="down" goalId={goal.id} orderedIds={orderedIds} busy={busy} label={t('goals.moveDown')} onAction={onAction} />
      </div>
      <ReplaceGoalForm goalId={goal.id} busy={busy} onAction={onAction} />
    </div>
  );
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
