'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { visibleOpsPanes, type OpsPane } from '@/lib/nav';
import { opsTraceUrl } from '@/lib/trace-page';
import { OpsPanel } from '../../OpsPanel';
import { useLab } from '../../shell/LabProvider';
import { SubTabs, useConsoleMode } from '../../ui';
import { FactoryView } from './FactoryView';
import { HealthView } from './HealthView';
import './ops.css';

type TraceRow = { kind: string; ts: string; payload: unknown };

function TrajectoryView() {
  const { sessions, selectedSessionId, openSession } = useLab();
  const [traceRows, setTraceRows] = useState<TraceRow[]>([]);
  const [omittedEarlier, setOmittedEarlier] = useState(0);
  const [traceError, setTraceError] = useState(false);
  const [traceLoaded, setTraceLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setTraceRows([]);
    setOmittedEarlier(0);
    setTraceError(false);
    setTraceLoaded(false);

    const loadTrace = async () => {
      if (!selectedSessionId) return;
      const el = document.getElementById('traceTimeline');
      const top = el?.scrollTop ?? 0;
      try {
        const body = (await api(opsTraceUrl(selectedSessionId))) as {
          events?: TraceRow[];
          omittedEarlier?: number;
        };
        if (cancelled) return;
        setTraceRows(body.events ?? []);
        setOmittedEarlier(typeof body.omittedEarlier === 'number' ? body.omittedEarlier : 0);
        setTraceError(false);
        setTraceLoaded(true);
      } catch {
        if (cancelled) return;
        setTraceError(true);
        setTraceLoaded(true);
      }
      requestAnimationFrame(() => {
        const next = document.getElementById('traceTimeline');
        if (next) next.scrollTop = top;
      });
    };

    void loadTrace();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void loadTrace();
    }, 3000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [selectedSessionId]);

  return (
    <OpsPanel
      active
      sessions={sessions}
      selectedSessionId={selectedSessionId}
      onSelectSession={(id) => void openSession(id)}
      traceRows={traceRows}
      omittedEarlier={omittedEarlier}
      traceError={traceError}
      traceLoaded={traceLoaded}
    />
  );
}

function resolveOpsPane(pane: string | null, panes: readonly OpsPane[]): OpsPane {
  if (pane && (panes as readonly string[]).includes(pane)) return pane as OpsPane;
  return panes[0] ?? 'trajectory';
}

function opsPaneLabel(pane: OpsPane, t: ReturnType<typeof useI18n>['t']): string {
  if (pane === 'factory') return t('factory.title');
  if (pane === 'health') return t('shell.sub.ops.health');
  return t('shell.sub.ops.trajectory');
}

function OpsPaneContent({ pane }: { pane: OpsPane }) {
  if (pane === 'factory') return <FactoryView />;
  if (pane === 'health') return <HealthView />;
  return <TrajectoryView />;
}

/** 设置 → 运维。子页签仍是会话轨迹 / 系统健康。 */
export function OpsWorkspace({
  pane,
  onSelectPane
}: {
  pane: string | null;
  onSelectPane: (pane: string) => void;
}) {
  const { t } = useI18n();
  const [mode] = useConsoleMode();
  const panes = visibleOpsPanes(mode);
  const sub = resolveOpsPane(pane, panes);
  const items = panes.map((id) => ({ id, label: opsPaneLabel(id, t) }));
  return (
    <div className="ops-workspace" id="section-ops">
      <h2 className="ops-workspace__title">{t('shell.nav.ops')}</h2>
      <p className="muted small">{t('shell.desc.ops')}</p>
      <SubTabs
        items={items}
        active={sub}
        onSelect={onSelectPane}
        ariaLabel={t('shell.nav.subPages')}
        idPrefix="section-ops"
      />
      <div id={`section-ops-${sub}`}>
        <OpsPaneContent pane={sub} />
      </div>
    </div>
  );
}
