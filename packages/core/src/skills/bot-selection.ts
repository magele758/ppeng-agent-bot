import type { SkillSpec } from '../types.js';
import type { SkillProposalSettingsStore } from '../skill-proposals/settings.js';
import { isSkillAllowed } from './skill-allowlist.js';

export const BOT_SKILL_PRELOAD_MAX = 8;

export interface BotSkillSelection {
  mode: 'all' | 'selected';
  ids: string[];
  preloadIds?: string[];
}

export const botSkillSelectionKey = (bot: string) => `bot_skill_selection:${bot}`;

function normalizeIdList(raw: unknown, max?: number): string[] {
  if (!Array.isArray(raw)) return [];
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    deduped.push(trimmed);
    if (max !== undefined && deduped.length >= max) break;
  }
  return deduped;
}

export function normalizeBotSkillSelection(raw: unknown): BotSkillSelection {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : undefined;
  const mode = obj?.mode === 'selected' ? 'selected' : 'all';
  const ids = mode === 'selected' ? normalizeIdList(obj?.ids) : [];
  const preloadIds = normalizeIdList(obj?.preloadIds, BOT_SKILL_PRELOAD_MAX);
  return preloadIds.length > 0 ? { mode, ids, preloadIds } : { mode, ids };
}

export function readBotSkillSelection(
  store: SkillProposalSettingsStore,
  bot?: string
): BotSkillSelection {
  const raw = bot ? store.getDaemonControl?.(botSkillSelectionKey(bot)) : undefined;
  return normalizeBotSkillSelection(raw);
}

/** Human pinned this skill as a default-loaded skill for the Bot. */
export function isSkillPreloadedForBot(
  store: SkillProposalSettingsStore,
  botId: string | undefined,
  skillId: string
): boolean {
  if (!botId || !skillId) return false;
  return readBotSkillSelection(store, botId).preloadIds?.includes(skillId) ?? false;
}

export function selectBotSkills(skills: SkillSpec[], selection: BotSkillSelection) {
  return selection.mode === 'all'
    ? skills
    : skills.filter((s) => selectedSkill(s, selection.ids));
}

export function effectiveBotPreloadSkills(
  skills: readonly SkillSpec[],
  selection: BotSkillSelection,
  allowedSkills?: readonly string[]
): { active: SkillSpec[]; ignoredIds: string[] } {
  const requested = normalizeIdList(selection.preloadIds, BOT_SKILL_PRELOAD_MAX);
  if (requested.length === 0) return { active: [], ignoredIds: [] };
  const enabled = selectBotSkills([...skills], selection).filter((s) => isSkillAllowed(s, allowedSkills));
  const byId = new Map(enabled.map((s) => [s.id, s]));
  const active: SkillSpec[] = [];
  const ignoredIds: string[] = [];
  for (const id of requested) {
    const skill = byId.get(id);
    if (skill) active.push(skill);
    else ignoredIds.push(id);
  }
  return { active, ignoredIds };
}

function selectedSkill(skill: SkillSpec, ids: string[]): boolean {
  if (ids.includes(skill.id)) return true;
  if (skill.source !== 'builtin') return false;
  const legacy: Record<string, string> = { planning: 'tasks', subagents: 'team' };
  return ids.includes(legacy[skill.id] ?? '');
}
