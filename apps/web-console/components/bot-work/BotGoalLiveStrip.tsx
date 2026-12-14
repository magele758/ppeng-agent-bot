'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import {
  BOT_GOALS_CHANGED_EVENT,
  botGoalsChangeTargetsSession,
  cancelGoalBody,
  liveGoalItems,
  liveGoalStripSummary,
  readEventSessionId,
  stackAlias,
  type BotGoalView,
} from '@/lib/bot-goals';
import { useI18n } from '@/lib/i18n';
import type { MessageKey } from '@/lib/i18n/messages/types';
import { BotGoalDirectiveForm } from './BotGoalDirectiveForm';

const STRATEGY_KEY: Record<string, MessageKey> = {
  auto: 'goals.strategy.auto',
  direct: 'goals.strategy.direct',
  subagent: 'goals.strategy.subagent',
  bot_delegate: 'goals.strategy.bot_delegate',
  ptc: 'goals.strategy.ptc',
  team_dag: 'goals.strategy.team_dag',
  swarm: 'goals.strategy.swarm',
  browser: 'goals.strategy.browser',
  computer: 'goals.strategy.computer',
  deep_research: 'goals.strategy.deep_research',
  orchestrator: 'goals.strategy.orchestrator',
  self_heal: 'goals.strategy.self_heal',
  factory: 'goals.strategy.factory',
  evolution: 'goals.strategy.evolution',
};

const PILL_TITLE_MAX = 36;
const PILL_REASON_MAX = 64;

function liveGoalQuery(botId: string | null | undefined, sessionId: string | null | undefined): string | null {
  if (!botId || !sessionId) return null;
  return `/api/bots/${encodeURIComponent(botId)}/goals?sessionId=${encodeURIComponent(sessionId)}`;
}

function goalActionPath(botId: string, goalId: string): string {
  return `/api/bots/${encodeURIComponent(botId)}/goals/${encodeURIComponent(goalId)}/actions`;
}

function goalsFromPayload(data: unknown): BotGoalView[] | null {
  if (!data || typeof data !== 'object') return null;
  const goals = (data as { goals?: unknown }).goals;
  return Array.isArray(goals) ? goals as BotGoalView[] : null;
}

function rememberGoals(stopped: boolean, data: unknown, setGoals: (goals: BotGoalView[]) => void): void {
  if (stopped) return;
  const goals = goalsFromPayload(data);
  if (!goals) return;
  setGoals(goals);
}

function clearGoals(setGoals: (goals: BotGoalView[]) => void): () => void {
  setGoals([]);
  return () => undefined;
}

function pollGoals(query: string, sessionId: string, setGoals: (goals: BotGoalView[]) => void): () => void {
  let stopped = false;
  const pull = () => {
    void api(query).then((data) => rememberGoals(stopped, data, setGoals)).catch(() => undefined);
  };
  const onChanged = (event: Event) => {
    const target = readEventSessionId(event as CustomEvent<{ sessionId?: string }>);
    if (botGoalsChangeTargetsSession(target, sessionId)) pull();
  };
  window.addEventListener?.(BOT_GOALS_CHANGED_EVENT, onChanged);
  pull();
  const timer = window.setInterval(pull, 4000);
  return () => {
    stopped = true;
    window.clearInterval(timer);
    window.removeEventListener?.(BOT_GOALS_CHANGED_EVENT, onChanged);
  };
}

function subscribeLiveGoals(
  botId: string | null | undefined,
  sessionId: string | null | undefined,
  setGoals: (goals: BotGoalView[]) => void
): () => void {
  const query = liveGoalQuery(botId, sessionId);
  if (!query || !sessionId) return clearGoals(setGoals);
  return pollGoals(query, sessionId, setGoals);
}

function useLiveGoalFeed(
  botId: string | null | undefined,
  sessionId: string | null | undefined,
  initialGoals: BotGoalView[]
) {
  const [goals, setGoals] = useState<BotGoalView[]>(initialGoals);
  const [nonce, setNonce] = useState(0);
  const reload = useCallback(() => setNonce((value) => value + 1), []);
  useEffect(() => subscribeLiveGoals(botId, sessionId, setGoals), [botId, sessionId, nonce]);
  return { goals, reload };
}

function parseJson(text: string): unknown {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

function readError(payload: unknown): string {
  const error = (payload as { error?: unknown } | null)?.error;
  return typeof error === 'string' ? error : '';
}

function dispatchGoalsChanged(sessionId: string): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  window.dispatchEvent(new CustomEvent(BOT_GOALS_CHANGED_EVENT, { detail: { sessionId } }));
}

async function parseCancelResponse(res: Response, sessionId: string): Promise<{ ok: boolean; error: string }> {
  const payload = parseJson(await res.text());
  if (!res.ok) return { ok: false, error: readError(payload) || 'HTTP' };
  dispatchGoalsChanged(sessionId);
  return { ok: true, error: '' };
}

function cancelErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'HTTP';
}

export async function cancelLiveGoal(input: {
  botId: string;
  goalId: string;
  sessionId: string;
  fetcher?: typeof fetch;
}): Promise<{ ok: boolean; error: string }> {
  const runFetch = input.fetcher ?? fetch;
  try {
    const res = await runFetch(goalActionPath(input.botId, input.goalId), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(cancelGoalBody(input.sessionId)),
    });
    return await parseCancelResponse(res, input.sessionId);
  } catch (error) {
    return { ok: false, error: cancelErrorMessage(error) };
  }
}

function clippedText(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

function pillAlias(goal: BotGoalView): string {
  return stackAlias(goal.seq) ?? clippedText(goal.id, 8);
}

function labeledKey(map: Record<string, MessageKey>, value: string | undefined): MessageKey | undefined {
  if (!value) return undefined;
  return map[value];
}

function Badge({ label }: { label: string }) {
  if (!label) return null;
  return <span className="bot-goal-pill__badge">{label}</span>;
}

function PillBadge({ map, value }: { map: Record<string, MessageKey>; value?: string }) {
  const { t } = useI18n();
  const key = labeledKey(map, value);
  if (!key) return null;
  return <Badge label={t(key)} />;
}

function BlockedReason({ goal }: { goal: BotGoalView }) {
  const reason = goal.status === 'blocked' ? goal.blockedReason?.trim() : '';
  if (!reason) return null;
  return <span className="bot-goal-pill__reason" title={reason}>{clippedText(reason, PILL_REASON_MAX)}</span>;
}

function LiveStripHeader({ goals }: { goals: BotGoalView[] }) {
  const { t } = useI18n();
  const summary = liveGoalStripSummary(goals);
  return <p className="bot-goal-live-strip__summary">{t(summary.key, summary.vars)}</p>;
}

function LiveStripError({ error }: { error: string }) {
  const { t } = useI18n();
  if (!error) return null;
  return <p className="bot-goal-live-strip__error" role="alert">{t('goals.error', { error })}</p>;
}

function SteerButton({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const { t } = useI18n();
  const label = open ? t('goals.liveStripHide') : t('goals.liveStripSteer');
  return (
    <button type="button" className="btn btn-ghost btn-sm bot-goal-pill__direct" aria-expanded={open} onClick={onToggle}>
      {label}
    </button>
  );
}

function CancelButton({ busy, onCancel }: { busy: boolean; onCancel: () => void }) {
  const { t } = useI18n();
  const label = busy ? t('goals.cancelling') : t('goals.cancel');
  return (
    <button
      type="button"
      className="btn btn-ghost btn-sm bot-goal-pill__cancel"
      data-testid="bot-goal-pill-cancel"
      disabled={busy}
      onClick={onCancel}
    >
      {label}
    </button>
  );
}

function DirectiveSlot(props: {
  open: boolean;
  botId: string;
  sessionId: string;
  goal: BotGoalView;
  onUpdated: () => void;
  onClose: () => void;
}) {
  if (!props.open) return null;
  return (
    <BotGoalDirectiveForm
      botId={props.botId}
      sessionId={props.sessionId}
      goal={props.goal}
      onUpdated={props.onUpdated}
      onClose={props.onClose}
    />
  );
}

async function runCancel(props: {
  botId: string;
  goalId: string;
  sessionId: string;
  setBusy: (busy: boolean) => void;
  onUpdated: () => void;
  onError: (error: string) => void;
}): Promise<void> {
  props.setBusy(true);
  props.onError('');
  const result = await cancelLiveGoal({ botId: props.botId, goalId: props.goalId, sessionId: props.sessionId });
  props.setBusy(false);
  if (result.ok) props.onUpdated();
  else props.onError(result.error);
}

function GoalPill(props: {
  goal: BotGoalView;
  botId: string;
  sessionId: string;
  onUpdated: () => void;
  onError: (error: string) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const { goal } = props;
  const handleCancel = () => {
    void runCancel({
      botId: props.botId,
      goalId: goal.id,
      sessionId: props.sessionId,
      setBusy: setCancelling,
      onUpdated: props.onUpdated,
      onError: props.onError,
    });
  };
  return (
    <article className="bot-goal-pill" data-testid="bot-goal-pill" data-goal-id={goal.id}>
      <span className="bot-goal-pill__alias">{pillAlias(goal)}</span>
      <span className="bot-goal-pill__title" title={goal.title}>{clippedText(goal.title, PILL_TITLE_MAX)}</span>
      <span className="bot-goal-pill__badge" data-status={goal.status}>{t(`goals.status.${goal.status}`)}</span>
      <PillBadge map={STRATEGY_KEY} value={goal.strategy} />
      <BlockedReason goal={goal} />
      <SteerButton open={open} onToggle={() => setOpen((value) => !value)} />
      <CancelButton busy={cancelling} onCancel={handleCancel} />
      <DirectiveSlot
        open={open}
        botId={props.botId}
        sessionId={props.sessionId}
        goal={goal}
        onUpdated={props.onUpdated}
        onClose={() => setOpen(false)}
      />
    </article>
  );
}

function LiveGoalStrip(props: { goals: BotGoalView[]; botId: string; sessionId: string; onUpdated: () => void }) {
  const [error, setError] = useState('');
  const active = liveGoalItems(props.goals);
  if (active.length === 0) return null;
  return (
    <section className="bot-goal-live-strip" data-testid="bot-goal-live-strip">
      <LiveStripHeader goals={active} />
      <LiveStripError error={error} />
      <div className="bot-goal-live-strip__pills">
        {active.map((goal) => (
          <GoalPill
            key={goal.id}
            goal={goal}
            botId={props.botId}
            sessionId={props.sessionId}
            onUpdated={props.onUpdated}
            onError={setError}
          />
        ))}
      </div>
    </section>
  );
}

export function BotGoalLiveStrip({
  botId,
  sessionId,
  initialGoals = [],
}: {
  botId: string | null | undefined;
  sessionId: string | null | undefined;
  initialGoals?: BotGoalView[];
}) {
  const feed = useLiveGoalFeed(botId, sessionId, initialGoals);
  return <LiveGoalStrip goals={feed.goals} botId={botId ?? ''} sessionId={sessionId ?? ''} onUpdated={feed.reload} />;
}
