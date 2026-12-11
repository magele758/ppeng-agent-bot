import { DesktopNoticesCard } from '../../../bot-work/DesktopNotices';
import { ChatWidthSettingsCard } from '../../../ChatWidthSettingsCard';
import { DebugDisplaySettingsCard } from '../../../DebugDisplay';
import { EditionModeCard } from '../../../EditionModeCard';
import { FontSizeSettingsCard } from '../../../FontSizeSettingsCard';
import { LanguageSettingsCard } from '../../../LanguageSettingsCard';
import { RoomCapacitySettingsCard } from '../../../RoomCapacitySettingsCard';
import { SessionBriefSettingsCard } from '../../../SessionBriefSettingsCard';
import { ThemeSettingsCard } from '../../../ThemeSettingsCard';
import type { SettingsEntry } from '../registry';

export const generalEntries: SettingsEntry[] = [
  {
    id: 'editionMode',
    category: 'general',
    tier: 'standard',
    titleKey: 'editionMode.title',
    keywordsKey: 'editionMode.keywords',
    render: () => <EditionModeCard />
  },
  {
    id: 'language',
    category: 'general',
    tier: 'standard',
    titleKey: 'settings.entries.language.title',
    keywordsKey: 'settings.entries.language.keywords',
    render: () => <LanguageSettingsCard />
  },
  {
    id: 'theme',
    category: 'general',
    tier: 'standard',
    titleKey: 'settings.entries.theme.title',
    keywordsKey: 'settings.entries.theme.keywords',
    render: () => <ThemeSettingsCard />
  },
  { id: 'font-size', category: 'general', tier: 'standard', titleKey: 'settings.fontSize.title', keywordsKey: 'settings.fontSize.keywords', render: () => <FontSizeSettingsCard /> },
  { id: 'desktop-notices', category: 'general', tier: 'standard', titleKey: 'settings.desktopNotices.title', keywordsKey: 'settings.desktopNotices.keywords', render: () => <DesktopNoticesCard /> },
  { id: 'chat-width', category: 'general', tier: 'lab', titleKey: 'settings.chatWidth.title', keywordsKey: 'settings.chatWidth.keywords', render: () => <ChatWidthSettingsCard /> },
  { id: 'debug-display', category: 'general', tier: 'lab', titleKey: 'settings.debugDisplay.title', keywordsKey: 'settings.debugDisplay.keywords', render: () => <DebugDisplaySettingsCard /> },
  {
    id: 'session-brief',
    category: 'general',
    tier: 'lab',
    titleKey: 'settings.entries.sessionBrief.title',
    keywordsKey: 'settings.entries.sessionBrief.keywords',
    render: () => <SessionBriefSettingsCard />
  },
  {
    id: 'room-capacity',
    category: 'general',
    tier: 'lab',
    titleKey: 'settings.entries.roomCapacity.title',
    keywordsKey: 'settings.entries.roomCapacity.keywords',
    render: () => <RoomCapacitySettingsCard />
  }
];
