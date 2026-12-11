import { RegisteredMachinesPanel } from '../../../RegisteredMachinesPanel';
import { RuntimeCapabilitiesCard } from '../../../RuntimeCapabilitiesCard';
import { ToolExposureSettingsCard } from '../../../ToolExposureSettingsCard';
import { AppControlSettingsCard } from '../../../AppControlSettingsCard';
import { ExternalAiSettingsCard } from '../../../ExternalAiSettingsCard';
import { ComputerUseSettingsCard } from '../../../ComputerUseSettingsCard';
import { UserVaultSettingsCard } from '../../../UserVaultSettingsCard';
import { ConnectorsSettingsCard } from '../../../ConnectorsSettingsCard';
import { SkillSettingsCard } from '../../../SkillSettingsCard';
import type { SettingsEntry } from '../registry';

export const toolsEntries: SettingsEntry[] = [
  { id: 'runtimeCapabilities', category: 'tools', tier: 'standard', titleKey: 'botSettings.runtimeTitle', keywordsKey: 'botSettings.runtimeKeywords', render: () => <RuntimeCapabilitiesCard /> },
  { id: 'toolExposure', category: 'tools', tier: 'lab', titleKey: 'settingsEntries.toolExposure.title', keywordsKey: 'settingsEntries.toolExposure.keywords', render: ({ sessionId }) => <ToolExposureSettingsCard sessionId={sessionId} /> },
  { id: 'computerUse', category: 'tools', tier: 'lab', titleKey: 'settingsEntries.computerUse.title', keywordsKey: 'settingsEntries.computerUse.keywords', render: () => <ComputerUseSettingsCard /> },
  { id: 'appControl', category: 'tools', tier: 'lab', titleKey: 'settingsEntries.appControl.title', keywordsKey: 'settingsEntries.appControl.keywords', render: () => <AppControlSettingsCard /> },
  { id: 'externalAi', category: 'tools', tier: 'lab', titleKey: 'settingsEntries.externalAi.title', keywordsKey: 'settingsEntries.externalAi.keywords', render: () => <ExternalAiSettingsCard /> },
  { id: 'userVault', category: 'tools', tier: 'lab', titleKey: 'settingsEntries.userVault.title', keywordsKey: 'settingsEntries.userVault.keywords', render: () => <UserVaultSettingsCard /> },
  { id: 'connectors', category: 'tools', tier: 'standard', titleKey: 'settingsEntries.connectors.title', keywordsKey: 'settingsEntries.connectors.keywords', render: () => <ConnectorsSettingsCard /> },
  {
    id: 'skills',
    category: 'tools',
    tier: 'standard',
    titleKey: 'settingsEntries.skills.title',
    keywordsKey: 'settingsEntries.skills.keywords',
    render: () => <SkillSettingsCard />
  },
  {
    id: 'registeredMachines',
    category: 'tools',
    tier: 'lab',
    titleKey: 'settingsEntries.registeredMachines.title',
    keywordsKey: 'settingsEntries.registeredMachines.keywords',
    render: () => <RegisteredMachinesPanel />
  }
];
