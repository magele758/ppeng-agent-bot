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

function allocateCharBudgets(needs: readonly number[], totalCap: number): number[] {
  const budgets = new Array<number>(needs.length).fill(0);
  const active = needs
    .map((need, index) => ({ index, need }))
    .filter(item => item.need > 0)
    .sort((a, b) => a.need - b.need);
  let remaining = totalCap;
  for (let i = 0; i < active.length; i++) {
    const left = active.length - i;
    const share = Math.floor(remaining / left);
    const { index, need } = active[i]!;
    if (need <= share) {
      budgets[index] = need;
      remaining -= need;
    } else {
      const extra = remaining - share * left;
      for (let j = i; j < active.length; j++) {
        budgets[active[j]!.index] = share + (j - i < extra ? 1 : 0);
      }
      break;
    }
  }
  return budgets;
}

function collectPreloadedPieces(skills: readonly SkillSpec[]): { pieces: PreloadedPiece[]; budgetIgnoredIds: string[] } {
  const initial = skills.map(skill => discloseSkillBody(skill.content ?? '', { maxChars: BOT_PRELOAD_SKILL_CHAR_CAP }));
  const budgets = allocateCharBudgets(initial.map(item => item.disclosed.length), BOT_PRELOAD_TOTAL_CHAR_CAP);
  const pieces: PreloadedPiece[] = [];
  const budgetIgnoredIds: string[] = [];
  for (let index = 0; index < skills.length; index++) {
    const skill = skills[index]!;
    const budget = budgets[index] ?? 0;
    if (budget <= 0) {
      budgetIgnoredIds.push(skill.id);
      continue;
    }
    const base = initial[index]!;
    const disclosed = budget < base.disclosed.length
      ? discloseSkillBody(skill.content ?? '', { maxChars: budget })
      : base;
    if (!disclosed.disclosed) {
      budgetIgnoredIds.push(skill.id);
      continue;
    }
    pieces.push({ skill, body: disclosed.disclosed, truncated: disclosed.truncated });
  }
  return { pieces, budgetIgnoredIds };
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
  const { pieces, budgetIgnoredIds } = collectPreloadedPieces(active);
  const allIgnoredIds = [...ignoredIds, ...budgetIgnoredIds];
  if (pieces.length === 0) return emptyPreload(allIgnoredIds);
  for (const piece of pieces) recordPreloadedSkill(host, session, piece);
  return {
    appendix: renderPreloadAppendix(pieces.map((piece) => `### ${piece.skill.name} (${piece.skill.id})\n${piece.body}`)),
    loadedIds: pieces.map((piece) => piece.skill.id),
    ignoredIds: allIgnoredIds
  };
}
