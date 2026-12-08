import type { PromptBuilder } from '../model/prompt-builder.js';
import type { SqliteStateStore } from '../storage.js';
import type { TraceEvent } from '../stores/trace.js';
import type { SessionRecord } from '../types.js';

export const BOT_PRELOAD_SKILL_CHAR_CAP = 12000;
export const BOT_PRELOAD_TOTAL_CHAR_CAP = 24000;

export interface BotPreloadHost {
  store: SqliteStateStore;
  promptBuilder: PromptBuilder;
  emitTrace?(sessionId: string, event: Omit<TraceEvent, 'ts' | 'sessionId'>): void;
}

export interface BotPreloadResult {
  appendix: string;
  loadedIds: string[];
  ignoredIds: string[];
}

export async function buildBotDefaultSkillsAppendix(
  _host: BotPreloadHost,
  _session: SessionRecord
): Promise<BotPreloadResult> {
  return { appendix: '', loadedIds: [], ignoredIds: [] };
}
