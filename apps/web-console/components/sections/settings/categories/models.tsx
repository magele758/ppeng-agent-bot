import { ModelProvidersCard } from '../../../ModelProvidersCard';
import { JevSettingsCard } from '../../../JevSettingsCard';
import { RealtimeVoiceSettingsCard } from '../../../RealtimeVoiceSettingsCard';
import type { SettingsEntry } from '../registry';

export const modelsEntries: SettingsEntry[] = [
  {
    id: 'modelProviders',
    category: 'models',
    tier: 'standard',
    titleKey: 'settings.entries.modelProviders.title',
    keywordsKey: 'settings.entries.modelProviders.keywords',
    render: () => <ModelProvidersCard />
  },
  {
    id: 'realtimeVoice',
    category: 'models',
    tier: 'standard',
    titleKey: 'settingsEntries.realtimeVoice.title',
    keywordsKey: 'settingsEntries.realtimeVoice.keywords',
    render: () => <RealtimeVoiceSettingsCard />
  },
  {
    id: 'jev',
    category: 'models',
    tier: 'lab',
    titleKey: 'settingsEntries.jev.title',
    keywordsKey: 'settingsEntries.jev.keywords',
    render: () => <JevSettingsCard />
  }
];
