import { AgentLoopSettingsCard } from '../../../AgentLoopSettingsCard';
import { BehaviorPresetsCard } from '../../../BehaviorPresetsCard';
import { PromptVariantSettingsCard } from '../../../PromptVariantSettingsCard';
import { ThinkingEffortSettingsCard } from '../../../ThinkingEffortSettingsCard';
import { InputSuggestionSettingsCard } from '../../../InputSuggestionSettingsCard';
import { SessionRecapSettingsCard } from '../../../SessionRecapSettingsCard';
import { GoalSettingsCard } from '../../../GoalSettingsCard';
import { BotFinishSettingsCard } from '../../../BotFinishSettingsCard';
import { GitCheckpointSettingsCard } from '../../../GitCheckpointSettingsCard';
import { ContextGraphSettingsCard } from '../../../ContextGraphSettingsCard';
import { DurableSettingsCard } from '../../../DurableSettingsCard';
import { DeliveryQuietHoursSettingsCard } from '../../../DeliveryQuietHoursSettingsCard';
import { BotLimits } from '../../../bot-work/BotLimits';
import type { SettingsEntry } from '../registry';

export const behaviorEntries: SettingsEntry[] = [
  {
    id: 'behaviorPresets',
    category: 'behavior',
    tier: 'standard',
    titleKey: 'behaviorPresets.title',
    keywordsKey: 'behaviorPresets.keywords',
    render: () => <BehaviorPresetsCard />
  },
  {
    id: 'agentLoop',
    category: 'behavior',
    tier: 'standard',
    titleKey: 'settingsEntries.agentLoop.title',
    keywordsKey: 'settingsEntries.agentLoop.keywords',
    render: () => <AgentLoopSettingsCard />
  },
  {
    id: 'botLimits',
    category: 'behavior',
    tier: 'lab',
    titleKey: 'botWork.globalLimits',
    keywordsKey: 'botWork.globalLimitsKeywords',
    render: () => <BotLimits />
  },
  {
    id: 'promptVariant',
    category: 'behavior',
    tier: 'lab',
    titleKey: 'settingsEntries.promptVariant.title',
    keywordsKey: 'settingsEntries.promptVariant.keywords',
    render: () => <PromptVariantSettingsCard />
  },
  {
    id: 'thinkingEffort',
    category: 'behavior',
    tier: 'lab',
    titleKey: 'settingsEntries.thinkingEffort.title',
    keywordsKey: 'settingsEntries.thinkingEffort.keywords',
    render: () => <ThinkingEffortSettingsCard />
  },
  {
    id: 'inputSuggestion',
    category: 'behavior',
    tier: 'lab',
    titleKey: 'settingsEntries.inputSuggestion.title',
    keywordsKey: 'settingsEntries.inputSuggestion.keywords',
    render: () => <InputSuggestionSettingsCard />
  },
  {
    id: 'sessionRecap',
    category: 'behavior',
    tier: 'lab',
    titleKey: 'settingsEntries.sessionRecap.title',
    keywordsKey: 'settingsEntries.sessionRecap.keywords',
    render: () => <SessionRecapSettingsCard />
  },
  {
    id: 'goal',
    category: 'behavior',
    tier: 'lab',
    titleKey: 'settingsEntries.goal.title',
    keywordsKey: 'settingsEntries.goal.keywords',
    render: () => <GoalSettingsCard />
  },
  {
    id: 'botFinish',
    category: 'behavior',
    tier: 'lab',
    titleKey: 'settingsEntries.botFinish.title',
    keywordsKey: 'settingsEntries.botFinish.keywords',
    render: () => <BotFinishSettingsCard />
  },
  {
    id: 'durable',
    category: 'behavior',
    tier: 'lab',
    titleKey: 'settingsEntries.durable.title',
    keywordsKey: 'settingsEntries.durable.keywords',
    render: () => <DurableSettingsCard />
  },
  {
    id: 'deliveryQuietHours',
    category: 'behavior',
    tier: 'lab',
    titleKey: 'settingsEntries.deliveryQuietHours.title',
    keywordsKey: 'settingsEntries.deliveryQuietHours.keywords',
    render: () => <DeliveryQuietHoursSettingsCard />
  },
  {
    id: 'gitCheckpoints',
    category: 'behavior',
    tier: 'lab',
    titleKey: 'settingsEntries.gitCheckpoints.title',
    keywordsKey: 'settingsEntries.gitCheckpoints.keywords',
    render: () => <GitCheckpointSettingsCard />
  },
  {
    id: 'contextGraph',
    category: 'behavior',
    tier: 'lab',
    titleKey: 'settingsEntries.contextGraph.title',
    keywordsKey: 'settingsEntries.contextGraph.keywords',
    render: () => <ContextGraphSettingsCard />
  }
];
