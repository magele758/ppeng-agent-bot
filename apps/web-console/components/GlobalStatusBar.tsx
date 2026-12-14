'use client';

import { evolutionChipVisible } from '@/lib/evolution-surface';
import { isDemoAdapter } from '@/lib/ftue-wave3';
import { useI18n, type MessageKey } from '@/lib/i18n';
import { formatHash } from '@/lib/nav';
import { countSelfHealBad, overallHealth, type HealthLevel } from '@/lib/ops-health';
import { useLab } from './shell/LabProvider';
import { useOpsStatus } from './sections/ops/useOpsStatus';

const LEVEL_KEY: Record<HealthLevel, MessageKey> = {
  ok: 'ops.status.ok',
  warn: 'ops.status.warn',
  fail: 'ops.status.fail'
};

function statusChipPresentation(input: {
  loaded: boolean;
  level: HealthLevel;
  demoMode: boolean;
  t: ReturnType<typeof useI18n>['t'];
}): { tone: string; label: string } {
  if (!input.loaded) return { tone: 'checking', label: input.t('ops.status.checking') };
  if (input.level === 'ok' && input.demoMode) return { tone: 'warn', label: input.t('ops.status.demo') };
  return { tone: input.level, label: input.t(LEVEL_KEY[input.level]) };
}

/** One quiet health chip. Recent self-heal failures lower it; a running job gets its own chip. Evolution stays hidden. */
export function GlobalStatusBar() {
  const { t } = useI18n();
  const { serverMeta } = useLab();
  const { status } = useOpsStatus({ withRuns: true });
  const level = overallHealth({
    reachable: status.reachable,
    ready: status.ready,
    doctor: null,
    configWarnings: 0,
    selfHealBad: countSelfHealBad(status.selfHealRuns)
  }).level;
  const chip = statusChipPresentation({
    loaded: status.loaded,
    level,
    demoMode: isDemoAdapter(serverMeta?.adapter),
    t
  });
  const heal = status.selfHealActive?.length ?? 0;
  const showEvolution = evolutionChipVisible(status.evolution?.activeWorktrees ?? 0);
  const href = formatHash({ section: 'settings', sub: 'ops', pane: 'health' });

  return (
    <div className="global-status" role="group" aria-label={t('ops.status.aria')}>
      <a
        href={href}
        className={`global-status__chip global-status__link ops-chip ops-chip--${chip.tone}`}
        title={t('ops.status.open')}
      >
        <span className="ops-dot" aria-hidden="true" />
        {chip.label}
      </a>
      {heal > 0 ? (
        <a href={href} className="global-status__chip global-status__link is-run">
          {t('ops.status.healRunning', { n: heal })}
        </a>
      ) : null}
      {showEvolution ? (
        <a href={href} className="global-status__chip global-status__link is-run" data-testid="evolution-status-chip">
          {t('ops.status.evoRunning', { n: status.evolution?.activeWorktrees ?? 0 })}
        </a>
      ) : null}
    </div>
  );
}
