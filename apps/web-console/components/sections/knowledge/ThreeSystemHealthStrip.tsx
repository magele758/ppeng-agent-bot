'use client';

import { useI18n, type I18nContextValue } from '@/lib/i18n';
import type { SystemBadgeLevel, ThreeSystemHealthSummary } from '@/lib/stage-a-bridge-types';
import styles from './stage-a-bridge.module.css';

export interface ThreeSystemHealthStripProps {
  summary: ThreeSystemHealthSummary;
  busy?: boolean;
  onRefresh: () => void;
  onOpenSettings?: () => void;
}

type Translate = I18nContextValue['t'];
type ImHealth = ThreeSystemHealthSummary['im'];
type RemoteHealth = ThreeSystemHealthSummary['contextGraph'] | ThreeSystemHealthSummary['eakb'];

const NO_VALUE = '-';

const DOT_CLASS: Record<SystemBadgeLevel, string> = {
  ok: styles.dotOk,
  warn: styles.dotWarn,
  err: styles.dotErr,
  loading: styles.dotLoading,
};

function onlineDetail(health: RemoteHealth, t: Translate): string {
  const latency = health.latencyMs ?? NO_VALUE;
  if (!health.host) return t('stageABridge.health.onlineNoHost', { latency });
  return t('stageABridge.health.online', { host: health.host, latency });
}

function warnDetail(health: RemoteHealth, t: Translate): string {
  if (health.disabled) return t('stageABridge.health.disabled');
  return t('stageABridge.health.unconfigured');
}

const REMOTE_DETAIL: Record<SystemBadgeLevel, (health: RemoteHealth, t: Translate) => string> = {
  ok: onlineDetail,
  warn: warnDetail,
  err: (health, t) => t('stageABridge.health.offline', { error: health.error || NO_VALUE }),
  loading: (_health, t) => t('stageABridge.health.loading'),
};

function imCounts(im: ImHealth, t: Translate): string {
  return t('stageABridge.health.imReady', { channels: im.channelCount, triage: im.triageCount });
}

/** The IM summary has no error field, so an `err` level can only say that IM is unreachable. */
const IM_DETAIL: Record<SystemBadgeLevel, (im: ImHealth, t: Translate) => string> = {
  ok: imCounts,
  warn: imCounts,
  err: (_im, t) => t('stageABridge.health.offline', { error: NO_VALUE }),
  loading: (_im, t) => t('stageABridge.health.loading'),
};

function HealthCard({ testId, title, level, detail }: {
  testId: string;
  title: string;
  level: SystemBadgeLevel;
  detail: string;
}) {
  return (
    <div className={styles.healthCard} data-testid={testId} data-level={level} aria-atomic="true">
      <div className={styles.healthHeader}>
        <span className={`${styles.healthDot} ${DOT_CLASS[level]}`} aria-hidden="true" />
        <span className={styles.healthTitle} title={title}>{title}</span>
      </div>
      <p className={styles.healthMeta} title={detail}>{detail}</p>
    </div>
  );
}

function OpenSettingsButton({ onOpenSettings }: Pick<ThreeSystemHealthStripProps, 'onOpenSettings'>) {
  const { t } = useI18n();
  if (!onOpenSettings) return null;
  return (
    <button type="button" className="btn btn-ghost btn-sm" data-testid="health-open-settings" onClick={onOpenSettings}>
      {t('stageABridge.health.openSettings')}
    </button>
  );
}

export function ThreeSystemHealthStrip({ summary, busy = false, onRefresh, onOpenSettings }: ThreeSystemHealthStripProps) {
  const { t } = useI18n();
  const { im, contextGraph, eakb } = summary;
  return (
    <div className={styles.healthBar} data-testid="three-system-health">
      <div className={styles.healthStrip} aria-live="polite" aria-busy={busy}>
        <HealthCard
          testId="health-card-im"
          title={t('stageABridge.health.im')}
          level={im.level}
          detail={IM_DETAIL[im.level](im, t)}
        />
        <HealthCard
          testId="health-card-cg"
          title={t('stageABridge.health.contextGraph')}
          level={contextGraph.level}
          detail={REMOTE_DETAIL[contextGraph.level](contextGraph, t)}
        />
        <HealthCard
          testId="health-card-eakb"
          title={t('stageABridge.health.eakb')}
          level={eakb.level}
          detail={REMOTE_DETAIL[eakb.level](eakb, t)}
        />
      </div>
      <div className={styles.healthActions}>
        <button type="button" className="btn btn-secondary btn-sm" data-testid="health-refresh" disabled={busy} onClick={onRefresh}>
          {t('stageABridge.health.refresh')}
        </button>
        <OpenSettingsButton onOpenSettings={onOpenSettings} />
      </div>
    </div>
  );
}
