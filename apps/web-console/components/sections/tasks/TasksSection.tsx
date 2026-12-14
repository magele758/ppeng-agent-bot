'use client';

import { api } from '@/lib/api';
import { isLabMode } from '@/lib/console-mode';
import { useI18n } from '@/lib/i18n';
import { visibleSubPages } from '@/lib/nav';
import { BotTeamWork } from '../../bot-work/BotTeamWork';
import { useLab } from '../../shell/LabProvider';
import { useConsoleMode } from '../../ui';
import { SectionFrame } from '../SectionFrame';
import { InboxView } from './InboxView';
import { BotFlowView } from './BotFlowView';
import { RunsView } from './RunsView';
import { TaskQueueView } from './TaskQueueView';

export function TasksSection({ active }: { active: boolean }) {
  const { t } = useI18n();
  const lab = useLab();
  const [mode] = useConsoleMode();
  const subs = visibleSubPages('tasks', mode);
  const description = isLabMode(mode) ? t('shell.desc.tasks') : t('shell.desc.tasksStandard');
  return (
    <SectionFrame
      section="tasks"
      active={active}
      description={description}
      visibleSubs={subs}
      badges={{ inbox: lab.approvals.length }}
      renderSub={(sub) => {
        switch (sub) {
          case 'queue':
            return <TaskQueueView />;
          case 'bots':
            return <BotTeamWork bots={lab.bots} onOpen={async (bot) => {
              const data = await api(`/api/bots/${encodeURIComponent(bot.id)}/open`, { method: 'POST' }) as { session: { id: string } };
              await lab.openSession(data.session.id, { focusChat: true });
            }} />;
          case 'flows':
            return <BotFlowView />;
          case 'runs':
            return <RunsView />;
          case 'inbox':
            return <InboxView />;
          default:
            return null;
        }
      }}
    />
  );
}
