import { ObsidianSettings } from '../../knowledge/ObsidianSettings';
import { ExternalAgentConnectionsCard } from '../../../ExternalAgentConnectionsCard';
import { EventLogSettingsCard } from '../../../EventLogSettingsCard';
import { ExternalAgentSettingsCard } from '../../../ExternalAgentSettingsCard';
import { EakbSettingsCard } from '../../../EakbSettingsCard';
import type { SettingsEntry } from '../registry';

export const integrationsEntries: SettingsEntry[] = [
  {
    id: 'obsidian', category: 'integrations', tier: 'standard', titleKey: 'knowledge.vault.title',
    keywordsKey: 'knowledge.vault.help', render: () => <ObsidianSettings />
  },
  {
    id: 'eakb',
    category: 'integrations',
    tier: 'standard',
    titleKey: 'settingsEntries.eakb.title',
    keywordsKey: 'settingsEntries.eakb.keywords',
    render: () => <EakbSettingsCard />
  },
  {
    id: 'externalAgents',
    category: 'integrations',
    tier: 'lab',
    titleKey: 'externalAgents.title',
    keywordsKey: 'externalAgents.keywords',
    render: () => <><ExternalAgentSettingsCard /><ExternalAgentConnectionsCard /></>
  },
  {
    id: 'eventLog',
    category: 'integrations',
    tier: 'lab',
    titleKey: 'settingsEntries.eventLog.title',
    keywordsKey: 'settingsEntries.eventLog.keywords',
    render: () => <EventLogSettingsCard />
  }
];
