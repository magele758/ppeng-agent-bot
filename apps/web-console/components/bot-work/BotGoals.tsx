'use client';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import {
  BOT_GOALS_CHANGED_EVENT,
  botGoalsChangeTargetsSession,
  goalActions,
  goalSettingFieldMax,
  goalsPanelState,
  readEventSessionId,
  stackOrderIds,
  type BotGoalSettings,
  type BotGoalsSnapshot,
  type BotGoalView,
  type GoalStrategy,
} from '@/lib/bot-goals';
import {
  BotGoalStackControls,
  GoalAlias,
  GoalLiveSummary,
  GoalSteerForm,
  GoalSteerToggle,
  StackOrderButtons,
} from './BotGoalStackControls';
import './bot-goals.css';

const SETTING_FIELDS = [
  ['maxConcurrent', 'goals.concurrency'],
  ['defaultBudgetUsd', 'goals.budget'],
  ['maxAttempts', 'goals.attempts'],
  ['maxNoProgress', 'goals.noProgress'],
] as const;

const SETTINGS_STRATEGIES: readonly GoalStrategy[] = [
  'auto', 'direct', 'subagent', 'bot_delegate', 'ptc', 'team_dag', 'swarm', 'browser', 'computer', 'deep_research',
];

function isStaleRequest(alive: boolean, generation: number, current: number): boolean {
  return !alive || generation !== current;
}

function goalSettingsStep(key: keyof BotGoalSettings): number {
  return key === 'defaultBudgetUsd' ? 0.01 : 1;
}

function needsGoalAttention(panel: ReturnType<typeof goalsPanelState>): boolean {
  return !panel.show && panel.items.length === 1 && ['blocked', 'paused'].includes(panel.items[0].status);
}

function hideGoalPanel(failed: boolean, snapshot: BotGoalsSnapshot | null, multiple: boolean, attention: boolean): boolean {
  return failed || !snapshot || (!multiple && !attention);
}

function goalPanelShell(attention: boolean) {
  return { testId: attention ? 'bot-goal-attention' : 'bot-goals', open: attention || undefined };
}

function formatPanelLabel(base: string, selectedTitle: string | undefined): string {
  return selectedTitle ? `${base} · ${selectedTitle}` : base;
}

function isActionableGoal(goals: readonly BotGoalView[], selectedGoalId: string): boolean {
  return goals.some((goal) => goal.id === selectedGoalId && goalActions(goal.status).length > 0);
}

/** False until mount, so the desktop markup stays a native details element. */
function useNarrowChat(): boolean {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const media = window.matchMedia('(max-width: 760px)');
    const apply = () => setNarrow(media.matches);
    apply();
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, []);
  return narrow;
}

function useGoalSnapshot(base: string, sessionId: string, initialSnapshot: BotGoalsSnapshot | null) {
  const [snapshot, setSnapshot] = useState<BotGoalsSnapshot | null>(initialSnapshot);
  const [draft, setDraft] = useState<BotGoalSettings | null>(initialSnapshot?.settings ?? null);
  const [listFailed, setListFailed] = useState(false);
  const alive = useRef(true);
  const revision = useRef(0);
  const load = async (signal?: AbortSignal) => {
    const generation = ++revision.current;
    try {
      const value = await api(`${base}?sessionId=${encodeURIComponent(sessionId)}`, { signal }) as BotGoalsSnapshot;
      if (isStaleRequest(alive.current, generation, revision.current)) return;
      setSnapshot(value);
      setDraft((previous) => previous ?? value.settings);
      setListFailed(false);
    } catch {
      if (signal?.aborted || isStaleRequest(alive.current, generation, revision.current)) return;
      setListFailed(true);
    }
  };
  useEffect(() => {
    alive.current = true;
    const ac = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      await load(ac.signal);
      if (!ac.signal.aborted) timer = setTimeout(refresh, 5000);
    };
    const onGoalsChanged = (event: Event) => {
      const target = readEventSessionId(event as CustomEvent<{ sessionId?: string }>);
      if (botGoalsChangeTargetsSession(target, sessionId)) void load();
    };
    window.addEventListener?.(BOT_GOALS_CHANGED_EVENT, onGoalsChanged);
    void refresh();
    return () => {
      alive.current = false;
      revision.current++;
      ac.abort();
      clearTimeout(timer);
      window.removeEventListener?.(BOT_GOALS_CHANGED_EVENT, onGoalsChanged);
    };
  }, [base, sessionId]);
  return { snapshot, draft, setDraft, listFailed, alive, revision, load };
}

function GoalToolbar(props: {
  items: readonly BotGoalView[];
  attention: boolean;
  selectedGoalId?: string | null;
  onSelectGoal?: (id: string | null) => void;
}) {
  const { t } = useI18n();
  const showTarget = Boolean(props.onSelectGoal && !props.attention);
  return (
    <div className="bot-goals__toolbar">
      <GoalLiveSummary goals={props.items} />
      {showTarget ? (
        <label className="bot-goals__target">
          <span>{t('goals.target')}</span>
          <select value={props.selectedGoalId ?? ''} onChange={(event) => props.onSelectGoal?.(event.target.value || null)}>
            <option value="">{t('goals.automatic')}</option>
            {props.items.map((goal) => <option key={goal.id} value={goal.id}>{goal.title}</option>)}
          </select>
        </label>
      ) : null}
    </div>
  );
}

function GoalCardHeader({ goal }: { goal: BotGoalView }) {
  const { t } = useI18n();
  return (
    <header>
      <GoalAlias seq={goal.seq} />
      <strong title={goal.title}>{goal.title}</strong>
      <div className="bot-goals__badges">
        {goal.strategy ? <span className="bot-goals__strategy">{t(`goals.strategy.${goal.strategy}`)}</span> : null}
        <span className="bot-goals__status" data-status={goal.status}>{t(`goals.status.${goal.status}`)}</span>
      </div>
    </header>
  );
}

function GoalBlockerCallout({ reason }: { reason?: string }) {
  const { t } = useI18n();
  if (!reason) return null;
  return (
    <div className="bot-goals__blocker" role="note">
      <span className="bot-goals__blocker-label">{t('goals.blocked')}</span>
      <span className="bot-goals__blocker-text">{reason}</span>
    </div>
  );
}

function waitStepText(wait: BotGoalView['wait']): string {
  if (!wait) return '';
  return wait.description || `${wait.source}: ${wait.correlationId}`;
}

function nextGoalStep(goal: BotGoalView): string {
  return goal.nextStep || waitStepText(goal.wait);
}

function hasGoalDetails(goal: BotGoalView): boolean {
  return [goal.progress, nextGoalStep(goal), goal.strategyReason, goal.evidence?.length].some(Boolean);
}

function GoalDetailRow({ label, value }: { label: string; value?: string }) {
  if (!value) return null;
  return <><dt>{label}</dt><dd>{value}</dd></>;
}

function GoalEvidenceRow({ label, items }: { label: string; items?: string[] }) {
  if (!items?.length) return null;
  return <><dt>{label}</dt><dd><ul>{items.map((item, index) => <li key={index}>{item}</li>)}</ul></dd></>;
}

function GoalMetaDetails({ goal }: { goal: BotGoalView }) {
  const { t } = useI18n();
  if (!hasGoalDetails(goal)) return null;
  return (
    <dl className="bot-goals__details">
      <GoalDetailRow label={t('goals.progress')} value={goal.progress} />
      <GoalDetailRow label={t('goals.next')} value={nextGoalStep(goal)} />
      <GoalDetailRow label={t('goals.reason')} value={goal.strategyReason} />
      <GoalEvidenceRow label={t('goals.evidence')} items={goal.evidence} />
    </dl>
  );
}

function GoalEstimate({ plan }: { plan: BotGoalView['deliveryPlan'] }) {
  const { t } = useI18n();
  if (plan?.estimatedUsd === undefined) return null;
  return <span className="bot-goals__usage">{t('goals.stageEstimate', { cost: plan.estimatedUsd.toFixed(3) })}</span>;
}

function GoalExtendLimits({ goal, busy, onAction }: {
  goal: BotGoalView;
  busy: boolean;
  onAction: (body: Record<string, unknown>) => Promise<void>;
}) {
  const { t } = useI18n();
  if (!['blocked', 'paused'].includes(goal.status)) return null;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void onAction({ action: 'extend', additionalBudgetUsd: Number(data.get('budget')), additionalAttempts: Number(data.get('attempts')) });
  };
  return (
    <form className="bot-goals__extend-form" data-testid={`bot-goal-extend-${goal.id}`} onSubmit={submit}>
      <label>{t('goals.addBudget')}<input name="budget" type="number" min="0" step="0.01" defaultValue="0" required /></label>
      <label>{t('goals.addAttempts')}<input name="attempts" type="number" min="0" step="1" defaultValue="0" required /></label>
      <button className="btn btn-sm" type="submit" disabled={busy}>{t('goals.extend')}</button>
      <p className="bot-goals__form-hint">{t('goals.extendHint')}</p>
    </form>
  );
}

function GoalActionButton({ action, busy, onRun }: { action: 'pause' | 'resume' | 'cancel'; busy: boolean; onRun: () => void }) {
  const { t } = useI18n();
  const className = action === 'cancel' ? 'btn btn-sm bot-goals__cancel' : 'btn btn-sm';
  return <button className={className} type="button" disabled={busy} onClick={onRun}>{t(`goals.${action}`)}</button>;
}

function GoalCard(props: {
  botId: string;
  sessionId: string;
  goal: BotGoalView;
  orderedIds: readonly string[];
  busy: boolean;
  attention: boolean;
  onAction: (body: Record<string, unknown>) => Promise<void>;
  onUpdated: () => void;
}) {
  const { t } = useI18n();
  const [steerOpen, setSteerOpen] = useState(false);
  const { goal } = props;
  const actions = goalActions(goal.status);
  return (
    <article data-testid={`bot-goal-${goal.id}`}>
      <GoalCardHeader goal={goal} />
      <GoalBlockerCallout reason={goal.blockedReason} />
      <GoalMetaDetails goal={goal} />
      {goal.draining ? <p className="bot-goals__draining">{t('goals.draining')}</p> : null}
      <div className="bot-goals__bar">
        <div className="bot-goals__actions">
          {actions.map((action) => (
            <GoalActionButton key={action} action={action} busy={props.busy} onRun={() => void props.onAction({ action })} />
          ))}
          <GoalSteerToggle goalId={goal.id} open={steerOpen} disabled={props.busy} onToggle={() => setSteerOpen((value) => !value)} />
          <StackOrderButtons goalId={goal.id} orderedIds={props.orderedIds} busy={props.busy} onAction={(body) => void props.onAction(body)} />
        </div>
        <div className="bot-goals__meta-usage">
          <p className="bot-goals__usage">{t('goals.usage', { cost: (goal.costUsd ?? 0).toFixed(2), budget: goal.budgetUsd ?? 0 })}</p>
          <GoalEstimate plan={goal.deliveryPlan} />
        </div>
      </div>
      {steerOpen ? (
        <GoalSteerForm
          botId={props.botId}
          sessionId={props.sessionId}
          goal={goal}
          onUpdated={props.onUpdated}
          onClose={() => setSteerOpen(false)}
        />
      ) : null}
      <GoalExtendLimits goal={goal} busy={props.busy} onAction={props.onAction} />
      <BotGoalStackControls
        goal={goal}
        orderedIds={props.orderedIds}
        busy={props.busy}
        attention={props.attention}
        showPriority={actions.length > 0}
        onAction={(body) => void props.onAction(body)}
      />
    </article>
  );
}

function GoalSettingsPanel(props: {
  draft: BotGoalSettings | null;
  attention: boolean;
  busy: boolean;
  saved: boolean;
  onDraft: (next: BotGoalSettings) => void;
  onSave: (settings: BotGoalSettings) => void;
}) {
  const { t } = useI18n();
  if (!props.draft || props.attention) return null;
  const draft = props.draft;
  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    props.onSave(draft);
  };
  return (
    <details className="bot-goals__settings-disclosure">
      <summary>{t('goals.settings')}</summary>
      <form className="bot-goals__settings" onSubmit={onSubmit}>
        {SETTING_FIELDS.map(([key, labelKey]) => (
          <label key={key}>
            {t(labelKey)}
            <input
              type="number"
              min={goalSettingsStep(key)}
              max={goalSettingFieldMax(key)}
              step={goalSettingsStep(key)}
              required
              value={draft[key]}
              onChange={(event) => props.onDraft({ ...draft, [key]: Number(event.target.value) })}
            />
          </label>
        ))}
        <label>
          {t('goals.preference')}
          <select
            value={draft.preferredStrategy}
            onChange={(event) => props.onDraft({ ...draft, preferredStrategy: event.target.value as GoalStrategy })}
          >
            {SETTINGS_STRATEGIES.map((strategy) => <option key={strategy} value={strategy}>{t(`goals.strategy.${strategy}`)}</option>)}
          </select>
        </label>
        <button className="btn btn-sm" disabled={props.busy}>{t('goals.save')}</button>
        {props.saved ? <p role="status">{t('goals.saved')}</p> : null}
      </form>
    </details>
  );
}

export function BotGoals({ botId, sessionId, selectedGoalId, onSelectGoal, initialSnapshot = null }: {
  botId: string; sessionId: string; selectedGoalId?: string | null; onSelectGoal?: (id: string | null) => void;
  initialSnapshot?: BotGoalsSnapshot | null;
}) {
  const { t } = useI18n();
  const base = `/api/bots/${encodeURIComponent(botId)}/goals`;
  const feed = useGoalSnapshot(base, sessionId, initialSnapshot);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const narrow = useNarrowChat();
  const [narrowOpen, setNarrowOpen] = useState(false);

  const mutate = async (path: string, method: string, body: Record<string, unknown>) => {
    setBusy(true);
    setError('');
    setSaved(false);
    feed.revision.current++;
    try {
      const result = await api(path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, ...body }),
      }) as { settings?: BotGoalSettings };
      if (!feed.alive.current) return;
      if (result.settings) { feed.setDraft(result.settings); setSaved(true); }
      await feed.load();
    } catch (err) {
      if (feed.alive.current) setError(String(err));
    } finally {
      if (feed.alive.current) setBusy(false);
    }
  };

  const panel = goalsPanelState(feed.snapshot?.goals ?? []);
  useEffect(() => {
    if (feed.snapshot && selectedGoalId && !isActionableGoal(feed.snapshot.goals, selectedGoalId)) onSelectGoal?.(null);
  }, [feed.snapshot, selectedGoalId, onSelectGoal]);

  const attention = needsGoalAttention(panel);
  if (hideGoalPanel(feed.listFailed, feed.snapshot, panel.show, attention)) return null;

  const shell = goalPanelShell(attention);
  const orderedIds = stackOrderIds(panel.items);
  const selectedTitle = panel.items.find((goal) => goal.id === selectedGoalId)?.title;
  const summaryBase = attention ? t('goals.attention') : `${t('goals.title')} (${panel.count})`;
  const phoneLabel = formatPanelLabel(summaryBase, selectedTitle);

  return (
    <details className={`bot-goals${narrow && narrowOpen ? ' is-open' : ''}`} data-testid={shell.testId} open={narrow ? narrowOpen : shell.open}>
      <summary
        aria-expanded={narrow ? narrowOpen : undefined}
        onClick={(event) => {
          if (!narrow) return;
          event.preventDefault();
          setNarrowOpen((value) => !value);
        }}
      >
        {phoneLabel}
      </summary>
      <div className="bot-goals__body">
        {error ? <p className="bot-goals__error" role="alert">{t('goals.error', { error })}</p> : null}
        <GoalToolbar items={panel.items} attention={attention} selectedGoalId={selectedGoalId} onSelectGoal={onSelectGoal} />
        <div className="bot-goals__list">
          {panel.items.map((goal) => (
            <GoalCard
              key={goal.id}
              botId={botId}
              sessionId={sessionId}
              goal={goal}
              orderedIds={orderedIds}
              busy={busy}
              attention={attention}
              onAction={(body) => mutate(`${base}/${encodeURIComponent(goal.id)}/actions`, 'POST', body)}
              onUpdated={() => void feed.load()}
            />
          ))}
        </div>
        <GoalSettingsPanel
          draft={feed.draft}
          attention={attention}
          busy={busy}
          saved={saved}
          onDraft={(next) => { setSaved(false); feed.setDraft(next); }}
          onSave={(settings) => void mutate(`${base}/settings`, 'PATCH', { ...settings })}
        />
      </div>
    </details>
  );
}
