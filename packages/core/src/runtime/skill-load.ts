/**
 * Skill load_skill / search_skills resolvers extracted from RawAgentRuntime.
 */

import { envBool } from '../env.js';
import type { PromptBuilder } from '../model/prompt-builder.js';
import { isSkillAllowed } from '../skills/skill-allowlist.js';
import { loadSkillNameDecision } from '../skills/skill-router.js';
import type { SkillManifest } from '../skills/skill-manifest.js';
import { discloseSkillBody, formatDisclosedSkillContent } from '../skills/skill-disclosure.js';
import type { SkillSpec } from '../types.js';
import type { TraceEvent } from '../stores/trace.js';

export interface SkillLoadHost {
  promptBuilder: PromptBuilder;
  emitTrace(sessionId: string, event: Omit<TraceEvent, 'ts' | 'sessionId'>): void;
}

function clampSearchLimit(raw: unknown, fallback = 8): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(20, Math.max(1, Math.floor(n)));
}

export async function resolveSkillSearch(
  host: SkillLoadHost,
  query: string,
  sessionId: string,
  limit?: unknown
): Promise<{ content: string }> {
  const q = String(query ?? '').trim();
  if (!q) {
    void host.emitTrace(sessionId, {
      kind: 'skill_search',
      payload: { query: q, limit: 0, hitCount: 0, names: [], rejected: true, reason: 'empty_query' }
    });
    return { content: JSON.stringify({ query: q, hits: [], hint: 'Provide a short task query.' }, null, 2) };
  }
  const topK = clampSearchLimit(limit, host.promptBuilder.getSkillRoutingSettings().topK);
  const hits = await host.promptBuilder.searchSkills(q, sessionId, topK);
  void host.emitTrace(sessionId, {
    kind: 'skill_search',
    payload: { query: q, limit: topK, hitCount: hits.length, names: hits.map((h) => h.name) }
  });
  return {
    content: JSON.stringify(
      {
        query: q,
        hits: hits.map((h) => ({
          id: h.id,
          ownerBotId: h.ownerBotId,
          name: h.name,
          description: h.description,
          score: h.score,
          reason: h.reason
        })),
        hint:
          hits.length === 0
            ? 'No matching skills. Try a shorter search_skills query or continue without loading a skill.'
            : 'Call load_skill with an exact id from hits when names overlap.'
      },
      null,
      2
    )
  };
}

function requiresSkillDiscovery(host: SkillLoadHost, skill: SkillSpec, sessionId: string): boolean {
  if (host.promptBuilder.isOwnSkill?.(sessionId, skill)) return false;
  const names = host.promptBuilder.getLastSkillSearchNames(sessionId) ?? [];
  return !names.includes(skill.id) && !names.includes(skill.name);
}

interface InvocationDecision {
  error?: string;
  skipStrict: boolean;
  trace?: Record<string, unknown>;
}

async function explicitlyInvoked(host: SkillLoadHost, sessionId: string, found: SkillSpec): Promise<boolean> {
  try {
    return (await host.promptBuilder.explicitSkillInvocation?.(sessionId))?.skill.id === found.id;
  } catch {
    return false;
  }
}

async function autonomousInvocationDecision(
  host: SkillLoadHost,
  name: string,
  sessionId: string,
  found: SkillSpec
): Promise<InvocationDecision> {
  if (host.promptBuilder.isSessionSkillPreloaded?.(sessionId, found.id)) return { skipStrict: true };
  if (await explicitlyInvoked(host, sessionId, found)) return { skipStrict: true, trace: { explicitInvocation: true } };
  if (found.disableModelInvocation !== true) return { skipStrict: false };
  void host.emitTrace(sessionId, {
    kind: 'skill_load',
    payload: {
      name,
      rejected: true,
      reason: 'model_invocation_disabled',
      skillId: found.id,
      skillName: found.name
    }
  });
  return {
    error: `Skill "${found.name}" disables autonomous model invocation. Ask the user to enable it as a default-loaded skill in Bot settings or invoke it explicitly in their message (for example 「使用 ${found.name}」 or 「/${found.name}」).`,
    skipStrict: false
  };
}

function strictSkillDiscovery(host: SkillLoadHost, skill: SkillSpec, sessionId: string): boolean {
  const disclosure = host.promptBuilder.getSkillDisclosure();
  const settings = host.promptBuilder.getSkillRoutingSettings();
  if (disclosure === 'full' || !settings.strictLoad) return false;
  if (disclosure !== 'lazy' && settings.routingMode === 'legacy') return false;
  return requiresSkillDiscovery(host, skill, sessionId);
}

export async function resolveSkillLoad(
  host: SkillLoadHost,
  name: string,
  sessionId: string
): Promise<{ content?: string; error?: string; manifest?: SkillManifest; skillId?: string; requiredSkills?: string[] }> {
  const skills = await host.promptBuilder.skillsForSession(sessionId);
  // A missing allowlist method means every skill, same as an absent allowedSkills list.
  const allowed = host.promptBuilder.getAllowedSkills?.(sessionId);
  const normalizedName = name.trim().toLowerCase();
  const matches = skills.filter((skill) => {
    const lookupKeys = [skill.name, skill.id, ...(skill.aliases ?? [])];
    return lookupKeys.some((candidate) => candidate.trim().toLowerCase() === normalizedName);
  });
  const allowedMatches = matches.filter((skill) => isSkillAllowed(skill, allowed));
  if (matches.length > 0 && allowedMatches.length === 0) {
    const denied = matches[0]!;
    const allowedDecision = loadSkillNameDecision(name, allowed, denied);
    void host.emitTrace(sessionId, {
      kind: 'skill_load',
      payload: {
        name,
        skillId: denied.id,
        skillName: denied.name,
        rejected: true,
        reason: 'not_in_allowed_skills'
      }
    });
    return {
      error: allowedDecision.ok
        ? `Skill "${denied.name}" is not enabled for this turn's allowedSkills. Stop. Do not load another name.`
        : allowedDecision.error
    };
  }
  const exact = allowedMatches.find(s => s.id.trim().toLowerCase() === normalizedName);
  if (!exact && allowedMatches.length > 1) {
    void host.emitTrace(sessionId, {
      kind: 'skill_load',
      payload: { name, rejected: true, reason: 'ambiguous' }
    });
    return { error: `Ambiguous skill "${name}". Choose an id: ${allowedMatches.map(s => `${s.id} (Bot ${s.ownerBotId ?? 'shared'})`).join(', ')}` };
  }
  const found = exact ?? allowedMatches[0];
  if (!found?.content) {
    void host.emitTrace(sessionId, {
      kind: 'skill_load',
      payload: { name, rejected: true, reason: 'not_found' }
    });
    return { error: `Skill "${name}" not found. Use search_skills for this task, then load an exact id from its hits.` };
  }
  const allowedDecision = loadSkillNameDecision(name, host.promptBuilder.getAllowedSkills(sessionId), found);
  if (!allowedDecision.ok) {
    void host.emitTrace(sessionId, {
      kind: 'skill_load',
      payload: {
        name,
        skillId: found.id,
        skillName: found.name,
        rejected: true,
        reason: 'not_in_allowed_skills'
      }
    });
    return { error: allowedDecision.error };
  }

  const invocation = await autonomousInvocationDecision(host, name, sessionId, found);
  if (invocation.error) return invocation;
  const disclosure = host.promptBuilder.getSkillDisclosure();
  const settings = host.promptBuilder.getSkillRoutingSettings();
  const mode = settings.routingMode;
  const routing = host.promptBuilder.getRouting(sessionId);
  const shortlist = new Set(routing?.shortlistNames ?? []);
  const searchNames = new Set(host.promptBuilder.getLastSkillSearchNames(sessionId) ?? []);
  const inShortlist =
    disclosure === 'full' || mode === 'legacy' || !routing
      ? true
      : shortlist.has(found.name) || shortlist.has(found.id);
  const inSearch = searchNames.has(found.name) || searchNames.has(found.id);
  const isStrict = !invocation.skipStrict && strictSkillDiscovery(host, found, sessionId);

  if (isStrict && disclosure === 'lazy') {
    if (searchNames.size === 0) {
      void host.emitTrace(sessionId, {
        kind: 'skill_load',
        payload: {
          name,
          skillId: found.id,
          skillName: found.name,
          inShortlist: false,
          rejected: true,
          reason: 'strict_lazy_no_search'
        }
      });
      return {
        error: `Skill "${found.name}" cannot be loaded until search_skills has been called this session (lazy disclosure + strict).`
      };
    }
    if (!inSearch) {
      void host.emitTrace(sessionId, {
        kind: 'skill_load',
        payload: {
          name,
          skillId: found.id,
          skillName: found.name,
          inShortlist: false,
          rejected: true,
          reason: 'strict_off_search',
          confidence: routing?.confidence.level
        }
      });
      return {
        error: `Skill "${found.name}" is not in the latest search_skills results. Strict mode is ON. Use search_skills for this task, then load an exact id from its hits. Do not load another name.`
      };
    }
  } else if (isStrict && !inShortlist) {
    void host.emitTrace(sessionId, {
      kind: 'skill_load',
      payload: { name, skillId: found.id, skillName: found.name, inShortlist: false, rejected: true, reason: 'strict_off_shortlist', confidence: routing?.confidence.level }
    });
    return { error: `Skill "${found.name}" is not in the current turn's shortlist. Strict mode is ON. Use search_skills for this task, then load an exact id from its hits. Do not load another name.` };
  }

  const listed =
    disclosure === 'lazy' ? inSearch || inShortlist : inShortlist;
  void host.emitTrace(sessionId, {
    kind: 'skill_load',
    payload: {
      name,
      skillId: found.id,
      skillName: found.name,
      inShortlist: listed,
      rejected: false,
      override:
        disclosure === 'lazy'
          ? !inSearch
          : disclosure === 'full'
            ? false
            : !inShortlist && mode !== 'legacy',
      confidence: routing?.confidence.level,
      ...invocation.trace
    }
  });
  const progressive = envBool(process.env, 'RAW_AGENT_SKILL_PROGRESSIVE', true);
  const disclosed = discloseSkillBody(found.content, { progressive });
  return {
    content: formatDisclosedSkillContent(disclosed),
    manifest: found.manifest,
    skillId: found.id,
    requiredSkills: found.requiredSkills
  };
}
