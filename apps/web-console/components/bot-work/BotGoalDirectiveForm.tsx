'use client';

import { useState, type FormEvent } from 'react';
import {
  LIVE_GOAL_STRATEGIES,
  LIVE_TASK_MODES,
  retargetGoalBody,
  stackAlias,
  type BotGoalView,
  type RetargetGoalBody,
} from '@/lib/bot-goals';
import { useI18n } from '@/lib/i18n';
import type { MessageKey } from '@/lib/i18n/messages/types';

type DirectivePost = {
  ok: boolean;
  conflict: boolean;
  steered: boolean;
  revision: number | undefined;
  error: string;
};

type FormNotice = { key: MessageKey; vars: Record<string, string | number> };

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

function errorText(payload: unknown): string {
  const error = (payload as { error?: unknown } | null)?.error;
  return typeof error === 'string' ? error : '';
}

function payloadSteered(payload: unknown): boolean {
  const row = payload as { applied?: unknown; result?: { applied?: unknown } } | null;
  const applied = row?.result?.applied ?? row?.applied;
  return applied === 'running-fence';
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

function payloadRevision(payload: unknown): number | undefined {
  const row = payload as { revision?: unknown; goal?: { revision?: unknown }; result?: { revision?: unknown } } | null;
  return numberOrUndefined(row?.revision) ?? numberOrUndefined(row?.result?.revision) ?? numberOrUndefined(row?.goal?.revision);
}

function classifyPost(status: number, text: string): DirectivePost {
  const payload = parseJson(text);
  if (status === 409) return { ok: false, conflict: true, steered: false, revision: undefined, error: errorText(payload) };
  if (status >= 400) return { ok: false, conflict: false, steered: false, revision: undefined, error: errorText(payload) };
  return { ok: true, conflict: false, steered: payloadSteered(payload), revision: payloadRevision(payload), error: '' };
}

function failedPost(): DirectivePost {
  return { ok: false, conflict: false, steered: false, revision: undefined, error: '' };
}

async function postRetarget(botId: string, goalId: string, body: RetargetGoalBody): Promise<DirectivePost> {
  const res = await fetch(goalActionPath(botId, goalId), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return classifyPost(res.status, await res.text());
}

function steerOnly(body: RetargetGoalBody): boolean {
  if (!body.steer) return false;
  return body.desiredTaskMode == null && body.strategy == null && body.completionCriteria == null;
}

function failureNotice(result: DirectivePost): FormNotice | null {
  if (result.conflict) return { key: 'goals.directiveConflict', vars: {} };
  if (!result.ok) return { key: 'goals.error', vars: { error: result.error || 'HTTP' } };
  return null;
}

function successNotice(result: DirectivePost, onlySteer: boolean): FormNotice {
  const key: MessageKey = onlySteer ? 'goals.directiveSteered' : 'goals.directiveSaved';
  return { key, vars: { revision: result.revision ?? '' } };
}

function noticeFor(result: DirectivePost, onlySteer: boolean): FormNotice {
  const failed = failureNotice(result);
  if (failed) return failed;
  return successNotice(result, onlySteer);
}

function formAlias(goal: BotGoalView): string {
  const alias = stackAlias(goal.seq);
  if (alias) return alias;
  return goal.id.length <= 8 ? goal.id : `${goal.id.slice(0, 7)}…`;
}

type SendInput = {
  botId: string;
  goal: BotGoalView;
  sessionId: string;
  mode: string;
  strategy: string;
  criteria: string;
  steer: string;
  setBusy: (busy: boolean) => void;
  setNotice: (notice: FormNotice | null) => void;
  onReset: () => void;
  onUpdated: () => void;
};

async function sendDirective(input: SendInput): Promise<void> {
  const body = retargetGoalBody({
    sessionId: input.sessionId,
    expectedRevision: input.goal.revision,
    desiredTaskMode: input.mode,
    strategy: input.strategy,
    criteriaText: input.criteria,
    steer: input.steer,
  });
  if (!body) return;
  input.setBusy(true);
  const result = await postRetarget(input.botId, input.goal.id, body).catch(failedPost);
  input.setBusy(false);
  input.setNotice(noticeFor(result, steerOnly(body)));
  if (result.ok) input.onReset();
  if (result.ok || result.conflict) input.onUpdated();
}

function FormTitle({ goal }: { goal: BotGoalView }) {
  const { t } = useI18n();
  return <p className="bot-goal-directive-form__title">{t('goals.directiveTitle', { alias: formAlias(goal) })}</p>;
}

function ModeField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const { t } = useI18n();
  return (
    <label className="bot-goal-directive-form__field">
      <span>{t('goals.directiveMode')}</span>
      <select value={value} data-testid="bot-goal-directive-mode" onChange={(event) => onChange(event.target.value)}>
        <option value="">{t('goals.directiveKeepCurrent')}</option>
        {LIVE_TASK_MODES.map((mode) => <option key={mode} value={mode}>{t(`goals.taskMode.${mode}`)}</option>)}
      </select>
    </label>
  );
}

function StrategyField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const { t } = useI18n();
  return (
    <label className="bot-goal-directive-form__field">
      <span>{t('goals.directiveStrategy')}</span>
      <select value={value} data-testid="bot-goal-directive-strategy" onChange={(event) => onChange(event.target.value)}>
        <option value="">{t('goals.directiveKeepCurrent')}</option>
        {LIVE_GOAL_STRATEGIES.map((strategy) => <option key={strategy} value={strategy}>{t(`goals.strategy.${strategy}`)}</option>)}
      </select>
    </label>
  );
}

function CriteriaField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const { t } = useI18n();
  return (
    <label className="bot-goal-directive-form__field">
      <span>{t('goals.directiveCriteria')}</span>
      <textarea
        value={value}
        rows={2}
        placeholder={t('goals.directiveCriteriaPh')}
        data-testid="bot-goal-directive-criteria"
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}

function SteerField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const { t } = useI18n();
  return (
    <label className="bot-goal-directive-form__field">
      <span>{t('goals.directiveSteer')}</span>
      <input
        value={value}
        placeholder={t('goals.directiveSteerPh')}
        data-testid="bot-goal-directive-steer"
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}

function SubmitButton({ busy }: { busy: boolean }) {
  const { t } = useI18n();
  const label = busy ? t('goals.directiveSaving') : t('goals.directiveSubmit');
  return <button className="btn btn-sm" type="submit" disabled={busy}>{label}</button>;
}

function CloseButton({ onClose }: { onClose?: () => void }) {
  const { t } = useI18n();
  if (!onClose) return null;
  return <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>{t('goals.liveStripHide')}</button>;
}

function DirectiveNotice({ notice }: { notice: FormNotice | null }) {
  const { t } = useI18n();
  if (!notice) return null;
  return <p className="bot-goal-directive-form__notice" role="status">{t(notice.key, notice.vars)}</p>;
}

export function BotGoalDirectiveForm({ botId, sessionId, goal, onUpdated, onClose }: {
  botId: string;
  sessionId: string;
  goal: BotGoalView;
  onUpdated: () => void;
  onClose?: () => void;
}) {
  const [mode, setMode] = useState('');
  const [strategy, setStrategy] = useState('');
  const [criteria, setCriteria] = useState('');
  const [steer, setSteer] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<FormNotice | null>(null);
  const reset = () => {
    setMode('');
    setStrategy('');
    setCriteria('');
    setSteer('');
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void sendDirective({ botId, goal, sessionId, mode, strategy, criteria, steer, setBusy, setNotice, onReset: reset, onUpdated });
  };
  return (
    <form className="bot-goal-directive-form" data-testid="bot-goal-directive-form" onSubmit={submit}>
      <FormTitle goal={goal} />
      <ModeField value={mode} onChange={setMode} />
      <StrategyField value={strategy} onChange={setStrategy} />
      <CriteriaField value={criteria} onChange={setCriteria} />
      <SteerField value={steer} onChange={setSteer} />
      <div className="bot-goal-directive-form__actions">
        <SubmitButton busy={busy} />
        <CloseButton onClose={onClose} />
      </div>
      <DirectiveNotice notice={notice} />
    </form>
  );
}
