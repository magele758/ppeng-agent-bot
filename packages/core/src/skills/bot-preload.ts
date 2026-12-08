import type { PromptBuilder } from '../model/prompt-builder.js';
import { noteLoadedSkill } from './mandatory-skill-gate.js';
import { sessionBotId } from './bot-scope.js';
import { effectiveBotPreloadSkills, readBotSkillSelection } from './bot-selection.js';
import { discloseSkillBody } from './skill-disclosure.js';
import type { SqliteStateStore } from '../storage.js';
import type { TraceEvent } from '../stores/trace.js';
import type { SessionRecord, SkillSpec } from '../types.js';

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

function emptyPreload(ignoredIds: string[] = []): BotPreloadResult {
  return { appendix: '', loadedIds: [], ignoredIds };
}

interface PreloadedPiece {
  skill: SkillSpec;
  body: string;
  truncated: boolean;
}

function collectPreloadedPieces(skills: readonly SkillSpec[]): PreloadedPiece[] {
  const pieces: PreloadedPiece[] = [];
  let used = 0;
  for (const skill of skills) {
    const budget = Math.min(BOT_PRELOAD_SKILL_CHAR_CAP, BOT_PRELOAD_TOTAL_CHAR_CAP - used);
    if (budget <= 0) break;
    const disclosed = discloseSkillBody(skill.content ?? '', { maxChars: budget });
    const body = disclosed.disclosed;
    if (!body) continue;
    used += body.length;
    pieces.push({ skill, body, truncated: disclosed.truncated });
  }
  return pieces;
}

function renderPreloadAppendix(blocks: string[]): string {
  return [
    '[bot-default-skills]',
    'These skills were configured by the user as default-loaded skills for this Bot. Follow their instructions directly. Do not call load_skill again for them.',
    ...blocks
  ].join('\n\n');
}

function recordPreloadedSkill(host: BotPreloadHost, session: SessionRecord, piece: PreloadedPiece): void {
  const { skill, body, truncated } = piece;
  noteLoadedSkill(
    session.id,
    skill.name,
    skill.requiredSkills?.length ? { requiredSkills: skill.requiredSkills } : skill.manifest,
    session.metadata,
    host.store
  );
  host.emitTrace?.(session.id, {
    kind: 'skill_load',
    payload: {
      name: skill.name,
      skillId: skill.id,
      skillName: skill.name,
      preloaded: true,
      reason: 'bot_preload',
      truncated,
      charCount: body.length
    }
  });
}

export async function buildBotDefaultSkillsAppendix(
  host: BotPreloadHost,
  session: SessionRecord
): Promise<BotPreloadResult> {
  const botId = sessionBotId(session.metadata);
  if (!botId) return emptyPreload();
  const selection = readBotSkillSelection(host.store, botId);
  if (!selection.preloadIds?.length) return emptyPreload();
  const skills = await host.promptBuilder.skillsForSession(session.id);
  const allowed = host.promptBuilder.getAllowedSkills(session.id);
  const { active, ignoredIds } = effectiveBotPreloadSkills(skills, selection, allowed);
  if (active.length === 0) return emptyPreload(ignoredIds);
  const pieces = collectPreloadedPieces(active);
  if (pieces.length === 0) return emptyPreload(ignoredIds);
  for (const piece of pieces) recordPreloadedSkill(host, session, piece);
  return {
    appendix: renderPreloadAppendix(pieces.map((piece) => `### ${piece.skill.name} (${piece.skill.id})\n${piece.body}`)),
    loadedIds: pieces.map((piece) => piece.skill.id),
    ignoredIds
  };
}
