'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import {
  BOT_GOALS_CHANGED_EVENT,
  botGoalsChangeTargetsSession,
  liveGoalItems,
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

const TASK_MODE_KEY: Record<string, MessageKey> = {
  auto: 'goals.taskMode.auto',
  fast: 'goals.taskMode.fast',
  planner: 'goals.taskMode.planner',
  deep_research: 'goals.taskMode.deep_research',
  browser: 'goals.taskMode.browser',
  computer: 'goals.taskMode.computer',
  teams: 'goals.taskMode.teams',
  dynamic_workflow: 'goals.taskMode.dynamic_workflow',
};

const PILL_TITLE_MAX = 36;

function liveGoalQuery(botId: string | null | undefined, sessionId: string | null | undefined): string | null {
  if (!botId || !sessionId) return null;
  return `/api/bots/${encodeURIComponent(botId)}/goals?sessionId=${encodeURIComponent(sessionId)}`;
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

function useLiveGoalFeed(botId: string | null | undefined, sessionId: string | null | undefined) {
  const [goals, setGoals] = useState<BotGoalView[]>([]);
  const [nonce, setNonce] = useState(0);
  const reload = useCallback(() => setNonce((value) => value + 1), []);
  useEffect(() => subscribeLiveGoals(botId, sessionId, setGoals), [botId, sessionId, nonce]);
  return { goals, reload };
}

function clippedId(id: string): string {
  if (id.length <= 8) return id;
  return `${id.slice(0, 7)}…`;
}

function pillAlias(goal: BotGoalView): string {
  return stackAlias(goal.seq) ?? clippedId(goal.id);
}

function pillTitle(title: string): string {
  if (title.length <= PILL_TITLE_MAX) return title;
  return `${title.slice(0, PILL_TITLE_MAX - 1)}…`;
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

function LiveStripHeader({ count }: { count: number }) {
  const { t } = useI18n();
  return <p className="bot-goal-live-strip__summary">{t('goals.liveStripCount', { count })}</p>;
}

function DirectButton({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const { t } = useI18n();
  const label = open ? t('goals.liveStripHide') : t('goals.liveStripDirect');
  return (
    <button type="button" className="btn btn-ghost btn-sm bot-goal-pill__direct" aria-expanded={open} onClick={onToggle}>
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

function GoalPill(props: { goal: BotGoalView; botId: string; sessionId: string; onUpdated: () => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const { goal } = props;
  return (
    <article className="bot-goal-pill" data-testid="bot-goal-pill" data-goal-id={goal.id}>
      <span className="bot-goal-pill__alias">{pillAlias(goal)}</span>
      <span className="bot-goal-pill__title" title={goal.title}>{pillTitle(goal.title)}</span>
      <span className="bot-goal-pill__badge" data-status={goal.status}>{t(`goals.status.${goal.status}`)}</span>
      <PillBadge map={STRATEGY_KEY} value={goal.strategy} />
      <PillBadge map={TASK_MODE_KEY} value={goal.desiredTaskMode} />
      <DirectButton open={open} onToggle={() => setOpen((value) => !value)} />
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
  const active = liveGoalItems(props.goals);
  if (active.length === 0) return null;
  return (
    <section className="bot-goal-live-strip" data-testid="bot-goal-live-strip">
      <LiveStripHeader count={active.length} />
      <div className="bot-goal-live-strip__pills">
        {active.map((goal) => (
          <GoalPill key={goal.id} goal={goal} botId={props.botId} sessionId={props.sessionId} onUpdated={props.onUpdated} />
        ))}
      </div>
    </section>
  );
}

export function BotGoalLiveStrip({ botId, sessionId }: { botId: string | null | undefined; sessionId: string | null | undefined }) {
  const feed = useLiveGoalFeed(botId, sessionId);
  return <LiveGoalStrip goals={feed.goals} botId={botId ?? ''} sessionId={sessionId ?? ''} onUpdated={feed.reload} />;
}
