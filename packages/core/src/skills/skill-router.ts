/**
 * SkillRouter: routing orchestration and environment configuration.
 * Lexical matching, scoring, and relationship computation live in ./skill-matcher.ts.
 *
 * 改造前/后对照与 env 说明见仓库 `doc/skill-router-baseline.md`.
 */
import { setImmediate as yieldToIO } from 'node:timers/promises';
import type { SkillSpec } from '../types.js';
import { filterSkillsByAllowlist, isSkillAllowed } from './skill-allowlist.js';
import { matchSkills } from './builtin-skills.js';
import {
  assessRoutingConfidence,
  assessRoutingConfidenceWithRobustness,
  buildSkillRelationshipCache,
  needsRebuild,
  routeSkillsLexical,
  routeSkillsWithFusion,
  tokenize,
  uniqueTokens,
  type RoutedSkill,
  type RoutingConfidenceInfo,
  type SkillRelationshipCache,
} from './skill-matcher.js';

export type SkillRoutingMode = 'legacy' | 'lexical' | 'hybrid';

function normalizeEnvMode(raw: string | undefined): SkillRoutingMode {
  const v = String(raw ?? '').trim().toLowerCase();
  if (v === 'legacy' || v === 'lexical' || v === 'hybrid') {
    return v;
  }
  return 'hybrid';
}

/** 路由模式：legacy=旧行为；lexical=仅全文词法 shortlist；hybrid=词法 shortlist ∪ trigger 命中 */
export function skillRoutingModeFromEnv(env: NodeJS.ProcessEnv = process.env): SkillRoutingMode {
  return normalizeEnvMode(env.RAW_AGENT_SKILL_ROUTING_MODE);
}

export function skillRoutingTopKFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const v = Number(env.RAW_AGENT_SKILL_ROUTING_TOP_K);
  if (Number.isFinite(v) && v >= 1) {
    return Math.min(50, Math.floor(v));
  }
  return 8;
}

/** load_skill 是否仅允许当前轮的 routing shortlist（lexical/hybrid）；legacy 下不限制 */
export function skillLoadStrictFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = String(env.RAW_AGENT_SKILL_LOAD_STRICT ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

/** Whether to use FusionRAG-style context fusion for skill routing. Default: false. */
export function skillRoutingFusionFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = String(env.RAW_AGENT_SKILL_ROUTING_FUSION ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

// ── Exported types ─────────────────────────────────────────────────────────────

export interface SkillRoutingResult {
  mode: SkillRoutingMode;
  shortlistNames: string[];
  routed: RoutedSkill[];
  keywordMatched: SkillSpec[];
  /** Confidence assessment for routing quality */
  confidence: RoutingConfidenceInfo;
  /** Optional: relationship cache used for fusion (when fusion mode is active) */
  relationshipCache?: SkillRelationshipCache;
}

/** Extended options for skill routing with fusion support. */
export interface SkillRoutingOptions {
  mode: SkillRoutingMode;
  topK: number;
  /** Enable FusionRAG-style context fusion. Default: false for backward compatibility. */
  useFusion?: boolean;
  /** Pre-existing relationship cache (will be rebuilt if stale). */
  relationshipCache?: SkillRelationshipCache | null;
  /** Optional Turn-0 visible tool names; skills with requiresTools missing from this set are filtered out. */
  visibleTools?: Iterable<string>;
}

/**
 * Extended options for skill routing with particle-based robustness.
 */
export interface RobustRoutingOptions {
  mode: SkillRoutingMode;
  topK: number;
  /** Enable particle-based robustness computation (default: false for backward compatibility) */
  computeRobustness?: boolean;
  /** Number of particles for robustness estimation (default: 5) */
  particleCount?: number;
  /** Optional Turn-0 visible tool names. See filterSkillsByVisibleTools. */
  visibleTools?: Iterable<string>;
}

/**
 * Tool-quality-aware routing options.
 * Integrates learned tool performance metrics with skill routing.
 */
export interface ToolAwareRoutingOptions {
  mode: SkillRoutingMode;
  topK: number;
  /** Tool quality estimator with learned performance metrics. */
  toolDiscovery?: {
    estimateQuality(
      skillName: string,
      queryTokens: readonly string[]
    ): { quality: number; confidence: number };
  };
  /** Weight for tool quality in final score (0-1, default: 0.15). */
  qualityWeight?: number;
  /** Optional Turn-0 visible tool names. See filterSkillsByVisibleTools. */
  visibleTools?: Iterable<string>;
}

function visibleToolNameSet(visibleTools: Iterable<string>): Set<string> {
  const visible = new Set<string>();
  for (const tool of visibleTools) {
    const name = String(tool).trim().toLowerCase();
    if (name) visible.add(name);
  }
  return visible;
}

function skillToolsVisible(skill: SkillSpec, visible: Set<string>): boolean {
  const required = skill.requiresTools;
  if (!required || required.length === 0) return true;
  for (const tool of required) {
    if (!visible.has(tool.trim().toLowerCase())) return false;
  }
  return true;
}

/** Drop skills whose Turn-0 requiresTools are not all visible. Undefined leaves the catalog unchanged. */
export function filterSkillsByVisibleTools(skills: SkillSpec[], visibleTools?: Iterable<string>): SkillSpec[] {
  if (visibleTools === undefined) return skills;
  const visible = visibleToolNameSet(visibleTools);
  return skills.filter((skill) => skillToolsVisible(skill, visible));
}

// ── Exported routing functions ─────────────────────────────────────────────────

export function buildSkillRouting(
  userText: string,
  allSkills: SkillSpec[],
  options: { mode: SkillRoutingMode; topK: number; visibleTools?: Iterable<string> }
): SkillRoutingResult {
  const skills = filterSkillsByVisibleTools(allSkills, options.visibleTools);
  const { mode, topK } = options;

  if (mode === 'legacy') {
    const keywordMatched = matchSkills(userText, skills);
    const legacyConfidence: RoutingConfidenceInfo = keywordMatched.length > 0
      ? {
          level: 'high',
          scoreGap: 0,
          nearTopCount: keywordMatched.length,
          reason: `legacy keyword match: ${keywordMatched.length} skill(s) triggered`
        }
      : {
          level: 'low',
          scoreGap: 0,
          nearTopCount: 0,
          reason: 'legacy mode: no keyword matches'
        };
    return {
      mode,
      shortlistNames: skills.map((s) => s.name),
      routed: [],
      keywordMatched,
      confidence: legacyConfidence
    };
  }

  return finishSkillRouting(userText, skills, mode, routeSkillsLexical(userText, skills, topK));
}

function finishSkillRouting(userText: string, allSkills: SkillSpec[], mode: SkillRoutingMode, routed: RoutedSkill[]): SkillRoutingResult {
  const keywordMatched = mode === 'hybrid' ? matchSkills(userText, allSkills) : [];
  const confidence = assessRoutingConfidence(routed);
  const nameSet = new Set<string>();
  for (const r of routed) {
    nameSet.add(r.skill.name);
  }
  for (const s of keywordMatched) {
    nameSet.add(s.name);
  }
  const shortlistNames = [...nameSet];

  return {
    mode,
    shortlistNames,
    routed,
    keywordMatched,
    confidence
  };
}

/**
 * Build skill routing with optional FusionRAG-style context fusion.
 * When fusion is enabled, related skills receive a context boost based on
 * precomputed relationships, addressing the cross-context matching problem.
 */
export function buildSkillRoutingWithFusion(
  userText: string,
  allSkills: SkillSpec[],
  options: SkillRoutingOptions
): SkillRoutingResult {
  const skills = filterSkillsByVisibleTools(allSkills, options.visibleTools);
  const { mode, topK, useFusion = false, relationshipCache = null } = options;

  if (mode === 'legacy') {
    const keywordMatched = matchSkills(userText, skills);
    const legacyConfidence: RoutingConfidenceInfo = keywordMatched.length > 0
      ? {
          level: 'high',
          scoreGap: 0,
          nearTopCount: keywordMatched.length,
          reason: `legacy keyword match: ${keywordMatched.length} skill(s) triggered`
        }
      : {
          level: 'low',
          scoreGap: 0,
          nearTopCount: 0,
          reason: 'legacy mode: no keyword matches'
        };
    return {
      mode,
      shortlistNames: skills.map((s) => s.name),
      routed: [],
      keywordMatched,
      confidence: legacyConfidence
    };
  }

  const keywordMatched = mode === 'hybrid' ? matchSkills(userText, skills) : [];

  // Use fusion routing if enabled
  let cache = relationshipCache;
  let routed: RoutedSkill[];

  if (useFusion) {
    // Rebuild cache if needed
    if (needsRebuild(cache, skills)) {
      cache = buildSkillRelationshipCache(skills);
    }
    routed = routeSkillsWithFusion(userText, skills, cache!, topK);
  } else {
    routed = routeSkillsLexical(userText, skills, topK);
  }

  const confidence = assessRoutingConfidence(routed);
  const nameSet = new Set<string>();
  for (const r of routed) {
    nameSet.add(r.skill.name);
  }
  for (const s of keywordMatched) {
    nameSet.add(s.name);
  }
  const shortlistNames = [...nameSet];

  return {
    mode,
    shortlistNames,
    routed,
    keywordMatched,
    confidence,
    relationshipCache: useFusion ? cache! : undefined
  };
}

/**
 * Build skill routing with particle-based robustness estimation.
 * Inspired by arXiv:2603.01122 - confidence-aware prediction via particle filtering.
 *
 * This function extends the standard routing with robustness scoring:
 * - Generates query perturbations (particles) to test routing stability
 * - Computes robustness score (0-1) based on consistency across particles
 * - Adjusts confidence level based on robustness
 *
 * Use this when you need higher confidence in routing decisions, especially
 * for ambiguous queries or when the cost of a wrong match is high.
 */
export function buildSkillRoutingWithRobustness(
  userText: string,
  allSkills: SkillSpec[],
  options: RobustRoutingOptions
): SkillRoutingResult {
  const skills = filterSkillsByVisibleTools(allSkills, options.visibleTools);
  const { mode, topK, computeRobustness = false, particleCount = 5 } = options;

  // Get base routing result
  const baseResult = buildSkillRouting(userText, skills, { mode, topK, visibleTools: options.visibleTools });

  // Add robustness computation if requested
  if (computeRobustness && mode !== 'legacy' && baseResult.routed.length > 0) {
    const enhancedConfidence = assessRoutingConfidenceWithRobustness(
      baseResult.routed,
      userText,
      skills,
      { particleCount }
    );

    return {
      ...baseResult,
      confidence: enhancedConfidence
    };
  }

  return baseResult;
}

/**
 * Route skills with tool performance quality factored into rankings.
 *
 * This integrates learned tool quality estimates with skill routing, allowing
 * skills associated with better-performing tools to receive a quality boost.
 *
 * The quality boost is computed from:
 * 1. Token matching between query and learned token-quality patterns
 * 2. Overall tool reliability (confidence-weighted)
 *
 * @param userText - The user's query text
 * @param allSkills - All available skills
 * @param options - Routing options including tool discovery instance
 */
export function buildSkillRoutingWithToolQuality(
  userText: string,
  allSkills: SkillSpec[],
  options: ToolAwareRoutingOptions
): SkillRoutingResult {
  const skills = filterSkillsByVisibleTools(allSkills, options.visibleTools);
  const { mode, topK, toolDiscovery, qualityWeight = 0.15 } = options;

  // Get base routing result
  const baseResult = buildSkillRouting(userText, skills, { mode, topK, visibleTools: options.visibleTools });

  // If no tool discovery or no routed skills, return base result
  if (!toolDiscovery || baseResult.routed.length === 0) {
    return baseResult;
  }

  // Extract query tokens for quality matching
  const queryTokens = uniqueTokens(tokenize(userText));

  // Apply quality boost to routed skills
  const qualityBoosts = new Map<string, { boost: number; quality: number; confidence: number }>();

  for (const routed of baseResult.routed) {
    // Get quality estimate for this skill's tools
    const estimate = toolDiscovery.estimateQuality(routed.skill.name, queryTokens);

    if (estimate.confidence > 0) {
      // Compute boost proportional to quality and confidence
      // Higher confidence = more weight on the quality score
      const boost = estimate.quality * estimate.confidence * qualityWeight * 10;
      qualityBoosts.set(routed.skill.name, {
        boost: Math.round(boost * 10) / 10,
        quality: estimate.quality,
        confidence: estimate.confidence
      });
    }
  }

  // Apply boosts and re-sort
  const enhancedRouted = baseResult.routed.map(routed => {
    const boost = qualityBoosts.get(routed.skill.name);
    if (!boost) return routed;

    const newScore = routed.score + boost.boost;
    const qualityNote = `tool-quality:+${boost.boost.toFixed(1)} (${(boost.quality * 100).toFixed(0)}% @ ${(boost.confidence * 100).toFixed(0)}% conf)`;

    return {
      skill: routed.skill,
      score: Math.round(newScore * 10) / 10,
      reason: routed.reason.includes('tool-quality')
        ? routed.reason
        : `${routed.reason}; ${qualityNote}`
    };
  });

  // Re-sort after applying quality boosts
  enhancedRouted.sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name));

  // Recompute confidence after quality adjustments
  const enhancedConfidence = assessRoutingConfidence(enhancedRouted);

  return {
    ...baseResult,
    routed: enhancedRouted,
    confidence: {
      ...enhancedConfidence,
      reason: enhancedConfidence.reason + (qualityBoosts.size > 0
        ? `; ${qualityBoosts.size} skill(s) boosted by tool quality`
        : '')
    }
  };
}

/**
 * Runtime routing yields between bounded catalog batches so cold lexical scans
 * cannot monopolize the daemon's HTTP event loop. Every skill is still scored.
 */
export async function buildSkillRoutingCooperative(
  userText: string,
  allSkills: SkillSpec[],
  options: SkillRoutingOptions
): Promise<SkillRoutingResult> {
  const skills = filterSkillsByVisibleTools(allSkills, options.visibleTools);
  if (options.useFusion) {
    await yieldToIO();
    return buildSkillRoutingWithFusion(userText, skills, options);
  }
  const { mode, topK } = options;
  if (mode === 'legacy' || !userText.trim() || !Number.isFinite(topK) || topK < 1) {
    return buildSkillRouting(userText, skills, options);
  }
  const ranked: RoutedSkill[] = [];
  for (let offset = 0; offset < skills.length; offset += 16) {
    await yieldToIO();
    ranked.push(...routeSkillsLexical(userText, skills.slice(offset, offset + 16), topK));
  }
  ranked.sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name));
  return finishSkillRouting(userText, skills, mode, ranked.slice(0, topK));
}

/** Catalog and load_skill share this turn's allowedSkills. Empty means every skill. */
export function skillsAllowedThisTurn<T extends { name: string; id?: string; aliases?: string[] }>(
  skills: T[],
  allowedSkills: readonly string[] | undefined
): T[] {
  return filterSkillsByAllowlist(skills, allowedSkills);
}

/** Reject a load_skill name that is not this turn's allowedSkills. No alternate name. */
export function loadSkillNameDecision(
  name: string,
  allowedSkills: readonly string[] | undefined,
  skill?: { name: string; id?: string; aliases?: string[] }
): { ok: true } | { ok: false; error: string } {
  const subject = skill ?? { name };
  if (isSkillAllowed(subject, allowedSkills)) return { ok: true };
  const label = skill?.name ?? name.trim();
  return {
    ok: false,
    error: `Skill "${label}" is not enabled for this turn's allowedSkills. Stop. Do not load another name.`
  };
}
