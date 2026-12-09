/**
 * SkillEvalEngine: Evaluation and benchmark service for Skill Routing & Quality.
 * Provides quantitative metrics (Pass Rate, Top-1 Precision, Top-K Recall, MRR, Latency)
 * and synthetic test case generation.
 */

import { buildSkillRouting, buildSkillRoutingWithFusion, type SkillRoutingMode } from './skill-router.js';
import { loadAllSkills } from './builtin-skills.js';
import type { SkillSpec } from '../types.js';

export interface SkillEvalTestCase {
  id: string;
  query: string;
  topShouldInclude: string;
  category?: string;
  description?: string;
  /** Passes only when topShouldInclude is not rank 1. Used by the predeclared negative case. */
  forbidRankFirst?: boolean;
}

export interface SkillEvalResultCase {
  testCase: SkillEvalTestCase;
  passed: boolean;
  actualShortlist: string[];
  rank: number; // 1-indexed, -1 if not found
  scoreGap?: number;
  confidenceLevel?: string;
  latencyMs: number;
}

export interface SkillEvalSummary {
  mode: SkillRoutingMode;
  topK: number;
  useFusion: boolean;
  totalCases: number;
  passedCases: number;
  passRate: number; // 0.0 ~ 1.0
  top1Precision: number; // 0.0 ~ 1.0
  top3Recall: number; // 0.0 ~ 1.0
  mrr: number; // Mean Reciprocal Rank (0.0 ~ 1.0)
  averageLatencyMs: number;
  timestamp: string;
  details: SkillEvalResultCase[];
  /** How the case list was chosen relative to DEFAULT_SKILL_EVAL_CASES. */
  catalogCoverage: SkillEvalCatalogCoverage;
}

export interface SkillEvalCatalogCoverage {
  matchedDefaultCases: number;
  totalDefaultCases: number;
  usedRealCatalogFallback: boolean;
}

export interface SkillRoutingAnchor {
  query: string;
  expectedSkill: string;
}

export interface SkillRoutingHurtAnchor {
  query: string;
  expectedSkill: string;
  baselineRank: number;
  candidateRank: number;
}

export interface SkillRoutingOverTriggerAnchor {
  query: string;
  expectedSkill: string;
  intrusiveSkill: string;
}

export interface SkillRoutingNonRegressionInput {
  baselineSkills: SkillSpec[];
  candidateSkills: SkillSpec[];
  anchors: SkillRoutingAnchor[];
  topK?: number;
  mode?: SkillRoutingMode;
  visibleTools?: Iterable<string>;
}

export interface SkillRoutingNonRegressionResult {
  passed: boolean;
  hurtAnchors: SkillRoutingHurtAnchor[];
  overTriggeredAnchors: SkillRoutingOverTriggerAnchor[];
  preservedCount: number;
}

export interface SkillEvalOptions {
  mode?: SkillRoutingMode;
  topK?: number;
  useFusion?: boolean;
  skills?: SkillSpec[];
  testCases?: SkillEvalTestCase[];
}

export interface MultiModeSkillEvalResult {
  timestamp: string;
  totalSkillsCount: number;
  totalCasesCount: number;
  summaries: Record<string, SkillEvalSummary>;
}

/**
 * Default fallback evaluation cases if none are provided.
 */
export const DEFAULT_SKILL_EVAL_CASES: SkillEvalTestCase[] = [
  {
    id: 'case-postgres',
    query: 'optimize slow postgres query and indexes',
    topShouldInclude: 'Postgres Tuning',
    category: 'database'
  },
  {
    id: 'case-mermaid',
    query: 'I need to render a mermaid flowchart to SVG',
    topShouldInclude: 'Pretty Mermaid',
    category: 'tools'
  },
  {
    id: 'case-skill-authoring',
    query: 'create a new Cursor agent skill with SKILL.md',
    topShouldInclude: 'Skill Authoring',
    category: 'development'
  },
  {
    id: 'case-lark-mail',
    query: 'compose email in feishu inbox',
    topShouldInclude: 'Lark Mail',
    category: 'communication'
  },
  {
    id: 'case-playwright',
    query: 'playwright browser automation CI e2e',
    topShouldInclude: 'Playwright E2E',
    category: 'testing'
  },
  {
    id: 'case-git',
    query: 'git rebase instead of messy merge conflict',
    topShouldInclude: 'Git Workflow',
    category: 'development'
  },
  {
    id: 'case-docker',
    query: 'docker compose production Dockerfile smaller image',
    topShouldInclude: 'Docker Deploy',
    category: 'devops'
  },
  {
    id: 'case-feishu-calendar',
    query: '飞书日历查询忙闲会议',
    topShouldInclude: 'Feishu Calendar',
    category: 'communication'
  },
  {
    id: 'case-python-conda',
    query: 'conda create virtualenv avoid global pip',
    topShouldInclude: 'Python Conda',
    category: 'environment'
  },
  {
    id: 'case-subagent',
    query: 'spawn subagent parallel research delegate',
    topShouldInclude: 'Subagent Tips',
    category: 'agent-core'
  }
];

/**
 * Generate synthetic evaluation test cases dynamically from loaded skill specifications.
 */
export function generateSyntheticTestCases(skills: SkillSpec[]): SkillEvalTestCase[] {
  const cases: SkillEvalTestCase[] = [];

  for (let i = 0; i < skills.length; i++) {
    const skill = skills[i]!;

    // 1. Generate case from trigger words if present
    if (skill.triggerWords && skill.triggerWords.length > 0) {
      const trigger = skill.triggerWords[0]!;
      cases.push({
        id: `synth-trigger-${i}-${skill.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
        query: `How do I handle ${trigger} using ${skill.name}?`,
        topShouldInclude: skill.name,
        category: 'synthetic-trigger',
        description: `Synthetic test case from trigger word '${trigger}'`
      });
    }

    // 2. Generate case from description
    if (skill.description && skill.description.length > 5) {
      const descSnippet = skill.description.slice(0, 60);
      cases.push({
        id: `synth-desc-${i}-${skill.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
        query: `I need help with: ${descSnippet}`,
        topShouldInclude: skill.name,
        category: 'synthetic-description',
        description: `Synthetic test case from skill description`
      });
    }

    // 3. Generate case from alias if present
    if (skill.aliases && skill.aliases.length > 0) {
      const alias = skill.aliases[0]!;
      cases.push({
        id: `synth-alias-${i}-${skill.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
        query: `Execute task using ${alias}`,
        topShouldInclude: skill.name,
        category: 'synthetic-alias',
        description: `Synthetic test case from alias '${alias}'`
      });
    }
  }

  return cases;
}

const HONEST_CASE_CAP = 8;

/**
 * Frozen before any call to the router. These queries are the shipped builtin
 * intents plus one unrelated query that must not rank Planning first.
 */
export const FIXED_REAL_CATALOG_CASES: SkillEvalTestCase[] = [
  {
    id: 'fixed-planning',
    query: 'break the work into a roadmap with todo dependencies before broad edits',
    topShouldInclude: 'Planning',
    category: 'real-catalog',
    description: 'Predeclared Planning intent; not selected by rank'
  },
  {
    id: 'fixed-subagents',
    query: 'delegate bounded parallel work to a teammate through the mailbox and handoff',
    topShouldInclude: 'Subagents',
    category: 'real-catalog',
    description: 'Predeclared Subagents intent; not selected by rank'
  },
  {
    id: 'fixed-guided-learning',
    query: 'teach me and walk me through this with a hint and a review checkpoint',
    topShouldInclude: 'Guided learning',
    category: 'real-catalog',
    description: 'Predeclared Guided learning intent; not selected by rank'
  },
  {
    id: 'fixed-harness',
    query: 'run a long-running sprint contract with a planner and an evaluator',
    topShouldInclude: 'Long-running harness',
    category: 'real-catalog',
    description: 'Predeclared Long-running harness intent; not selected by rank'
  },
  {
    id: 'fixed-negative-unrelated',
    query: 'what is the boiling point of tungsten in a vacuum furnace',
    topShouldInclude: 'Planning',
    forbidRankFirst: true,
    category: 'real-catalog-negative',
    description: 'Unrelated query must not claim Planning as top-1'
  }
];

function normalizedSkillName(name: string): string {
  return name.trim().toLowerCase();
}

function matchedDefaultCaseCount(skills: SkillSpec[]): number {
  const names = new Set(skills.map((skill) => normalizedSkillName(skill.name)));
  let matched = 0;
  for (const testCase of DEFAULT_SKILL_EVAL_CASES) {
    if (names.has(normalizedSkillName(testCase.topShouldInclude))) matched += 1;
  }
  return matched;
}

function catalogCoverageFor(skills: SkillSpec[], usedRealCatalogFallback: boolean): SkillEvalCatalogCoverage {
  return {
    matchedDefaultCases: matchedDefaultCaseCount(skills),
    totalDefaultCases: DEFAULT_SKILL_EVAL_CASES.length,
    usedRealCatalogFallback,
  };
}

function queryContainsSkillName(query: string, skill: SkillSpec): boolean {
  const name = normalizedSkillName(skill.name);
  return Boolean(name) && query.toLowerCase().includes(name);
}

function descriptionProbe(skill: SkillSpec): string {
  const description = skill.description ?? '';
  const name = skill.name.trim();
  if (!name) return description;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return description.replace(new RegExp(escaped, 'ig'), ' ').replace(/\s+/g, ' ').trim();
}

function byDescendingLength(left: string, right: string): number {
  return right.trim().length - left.trim().length;
}

function deterministicProbe(skill: SkillSpec): string | undefined {
  const triggers = [...(skill.triggerWords ?? [])]
    .map((word) => word.replace(/\s+/g, ' ').trim())
    .filter((word) => word.length >= 3 && !queryContainsSkillName(word, skill))
    .sort(byDescendingLength);
  if (triggers[0]) return triggers[0].slice(0, 160);
  const description = descriptionProbe(skill);
  if (description.length >= 3 && !queryContainsSkillName(description, skill)) return description.slice(0, 160);
  return undefined;
}

function shortlistRank(shortlist: string[], expected: string): number {
  const target = normalizedSkillName(expected);
  if (!target) return -1;
  const index = shortlist.findIndex((name) => name.toLowerCase() === target);
  return index >= 0 ? index + 1 : -1;
}

function sameSkillIdentity(observed: string, expected: string, skills: SkillSpec[]): boolean {
  const left = observed.trim().toLowerCase();
  const right = expected.trim().toLowerCase();
  if (!left || !right) return false;
  if (left === right) return true;
  return skills.some((skill) => {
    const names = [skill.name, ...(skill.aliases ?? [])].map((name) => name.trim().toLowerCase()).filter(Boolean);
    return names.includes(left) && names.includes(right);
  });
}

function rankExpectedSkill(shortlist: string[], expected: string, skills: SkillSpec[]): number {
  const index = shortlist.findIndex((name) => sameSkillIdentity(name, expected, skills));
  return index >= 0 ? index + 1 : -1;
}

function honestCase(skill: SkillSpec, query: string, index: number): SkillEvalTestCase {
  const slug = skill.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'skill';
  return {
    id: `catalog-${index}-${slug}`,
    query,
    topShouldInclude: skill.name,
    category: 'real-catalog',
    description: 'Predeclared trigger probe; not selected by rank',
  };
}

function catalogHasFixedSkill(skills: SkillSpec[]): boolean {
  const names = new Set(skills.map((skill) => normalizedSkillName(skill.name)));
  return FIXED_REAL_CATALOG_CASES.some((item) => !item.forbidRankFirst && names.has(normalizedSkillName(item.topShouldInclude)));
}

function honestCatalogCases(skills: SkillSpec[]): SkillEvalTestCase[] {
  if (catalogHasFixedSkill(skills)) return FIXED_REAL_CATALOG_CASES.slice();
  const cases: SkillEvalTestCase[] = [];
  const ordered = [...skills].sort((left, right) => left.name.localeCompare(right.name));
  for (const skill of ordered) {
    if (cases.length >= HONEST_CASE_CAP) break;
    const query = deterministicProbe(skill);
    if (!query) continue;
    cases.push(honestCase(skill, query, cases.length));
  }
  return cases;
}

/**
 * Use explicit cases, the mock default set when at least half of its names exist,
 * or non-circular probes of the real catalog.
 */
export function resolveCatalogEvalCases(
  skills: SkillSpec[],
  explicitCases?: SkillEvalTestCase[]
): { cases: SkillEvalTestCase[]; catalogCoverage: SkillEvalCatalogCoverage } {
  if (explicitCases) {
    return { cases: explicitCases, catalogCoverage: catalogCoverageFor(skills, false) };
  }
  const preview = catalogCoverageFor(skills, false);
  if (preview.totalDefaultCases > 0 && preview.matchedDefaultCases * 2 >= preview.totalDefaultCases) {
    return { cases: DEFAULT_SKILL_EVAL_CASES, catalogCoverage: preview };
  }
  return {
    cases: honestCatalogCases(skills),
    catalogCoverage: catalogCoverageFor(skills, true),
  };
}

function baselineNameSet(skills: SkillSpec[]): Set<string> {
  return new Set(skills.map((skill) => normalizedSkillName(skill.name)));
}

function intrusiveSkill(
  shortlist: string[],
  baselineNames: Set<string>,
  expectedRank: number,
  topK: number
): string | undefined {
  const limit = Math.min(shortlist.length, topK);
  for (let index = 0; index < limit; index += 1) {
    const name = shortlist[index] ?? '';
    if (!name || baselineNames.has(name.toLowerCase())) continue;
    const rank = index + 1;
    if (expectedRank < 1 || rank < expectedRank) return name;
  }
  return undefined;
}

function judgeAnchor(
  anchor: SkillRoutingAnchor,
  baselineSkills: SkillSpec[],
  candidateSkills: SkillSpec[],
  options: { topK: number; mode: SkillRoutingMode; visibleTools?: Iterable<string> },
  baselineNames: Set<string>
): { hurt?: SkillRoutingHurtAnchor; overTriggered?: SkillRoutingOverTriggerAnchor; preserved: boolean } {
  const routing = { mode: options.mode, topK: options.topK, visibleTools: options.visibleTools };
  const baselineRank = shortlistRank(
    buildSkillRouting(anchor.query, baselineSkills, routing).shortlistNames,
    anchor.expectedSkill
  );
  const candidate = buildSkillRouting(anchor.query, candidateSkills, routing);
  const candidateRank = shortlistRank(candidate.shortlistNames, anchor.expectedSkill);
  const inBaselineTop = baselineRank >= 1 && baselineRank <= options.topK;
  if (!inBaselineTop) return { preserved: false };
  const dropped = candidateRank < 1 || candidateRank > options.topK;
  const lostTop = baselineRank === 1 && candidateRank !== 1;
  const hurt = dropped || lostTop
    ? { query: anchor.query, expectedSkill: anchor.expectedSkill, baselineRank, candidateRank }
    : undefined;
  const intrusive = intrusiveSkill(candidate.shortlistNames, baselineNames, candidateRank, options.topK);
  return {
    hurt,
    overTriggered: intrusive
      ? { query: anchor.query, expectedSkill: anchor.expectedSkill, intrusiveSkill: intrusive }
      : undefined,
    preserved: !hurt,
  };
}

/**
 * Strict HURT=0: an anchor that was inside the baseline top-K must stay in top-K,
 * and must keep rank 1 when the baseline had it at rank 1.
 */
export function evaluateSkillRoutingNonRegression(
  input: SkillRoutingNonRegressionInput
): SkillRoutingNonRegressionResult {
  const topK = input.topK ?? 5;
  const mode = input.mode ?? 'hybrid';
  const baselineNames = baselineNameSet(input.baselineSkills);
  const hurtAnchors: SkillRoutingHurtAnchor[] = [];
  const overTriggeredAnchors: SkillRoutingOverTriggerAnchor[] = [];
  let preservedCount = 0;
  for (const anchor of input.anchors) {
    const judged = judgeAnchor(
      anchor,
      input.baselineSkills,
      input.candidateSkills,
      { topK, mode, visibleTools: input.visibleTools },
      baselineNames
    );
    if (judged.hurt) hurtAnchors.push(judged.hurt);
    if (judged.overTriggered) overTriggeredAnchors.push(judged.overTriggered);
    if (judged.preserved) preservedCount += 1;
  }
  return {
    passed: hurtAnchors.length === 0 && overTriggeredAnchors.length === 0,
    hurtAnchors,
    overTriggeredAnchors,
    preservedCount,
  };
}

/**
 * Execute a single Skill Evaluation run.
 */
export async function runSkillEval(options: SkillEvalOptions = {}): Promise<SkillEvalSummary> {
  const mode = options.mode ?? 'hybrid';
  const topK = options.topK ?? 5;
  const useFusion = options.useFusion ?? false;

  const skills = options.skills ?? (await loadAllSkills());
  const resolved = resolveCatalogEvalCases(skills, options.testCases);
  const cases = resolved.cases;

  let totalPassed = 0;
  let top1Hits = 0;
  let top3Hits = 0;
  let reciprocalRankSum = 0;
  let totalLatencyMs = 0;

  const details: SkillEvalResultCase[] = [];

  for (const tc of cases) {
    const startTime = performance.now();
    const result = useFusion
      ? buildSkillRoutingWithFusion(tc.query, skills, { mode, topK, useFusion: true })
      : buildSkillRouting(tc.query, skills, { mode, topK });
    const endTime = performance.now();
    const latencyMs = Math.round((endTime - startTime) * 100) / 100;
    totalLatencyMs += latencyMs;

    const shortlist = result.shortlistNames;
    const rank = rankExpectedSkill(shortlist, tc.topShouldInclude, skills);
    const passed = tc.forbidRankFirst ? rank !== 1 : rank >= 1 && rank <= topK;

    if (passed) {
      totalPassed++;
    }
    if (rank === 1) {
      top1Hits++;
    }
    if (rank >= 1 && rank <= 3) {
      top3Hits++;
    }

    if (rank > 0) {
      reciprocalRankSum += 1 / rank;
    }

    details.push({
      testCase: tc,
      passed,
      actualShortlist: shortlist,
      rank,
      scoreGap: result.confidence.scoreGap,
      confidenceLevel: result.confidence.level,
      latencyMs
    });
  }

  const totalCases = cases.length;
  const passRate = totalCases > 0 ? Math.round((totalPassed / totalCases) * 1000) / 1000 : 0;
  const top1Precision = totalCases > 0 ? Math.round((top1Hits / totalCases) * 1000) / 1000 : 0;
  const top3Recall = totalCases > 0 ? Math.round((top3Hits / totalCases) * 1000) / 1000 : 0;
  const mrr = totalCases > 0 ? Math.round((reciprocalRankSum / totalCases) * 1000) / 1000 : 0;
  const averageLatencyMs = totalCases > 0 ? Math.round((totalLatencyMs / totalCases) * 100) / 100 : 0;

  return {
    mode,
    topK,
    useFusion,
    totalCases,
    passedCases: totalPassed,
    passRate,
    top1Precision,
    top3Recall,
    mrr,
    averageLatencyMs,
    timestamp: new Date().toISOString(),
    catalogCoverage: resolved.catalogCoverage,
    details
  };
}

/**
 * Compare multiple routing modes (e.g. legacy vs lexical vs hybrid vs fusion) in a single run.
 */
export async function compareSkillEvalModes(
  options: Omit<SkillEvalOptions, 'mode'> & { modes?: SkillRoutingMode[] } = {}
): Promise<MultiModeSkillEvalResult> {
  const modes = options.modes ?? ['legacy', 'lexical', 'hybrid'];
  const skills = options.skills ?? (await loadAllSkills());

  const summaries: Record<string, SkillEvalSummary> = {};

  for (const mode of modes) {
    summaries[mode] = await runSkillEval({
      ...options,
      mode,
      skills,
      useFusion: false
    });
  }

  // Also include fusion run for comparison
  summaries['hybrid-fusion'] = await runSkillEval({
    ...options,
    mode: 'hybrid',
    useFusion: true,
    skills
  });

  const first = summaries[modes[0] ?? 'hybrid'] ?? summaries['hybrid-fusion'];
  return {
    timestamp: new Date().toISOString(),
    totalSkillsCount: skills.length,
    totalCasesCount: first ? first.totalCases : 0,
    summaries
  };
}
