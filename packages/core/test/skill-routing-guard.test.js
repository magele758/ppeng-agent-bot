import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { loadWorkspaceSkills } from '../dist/skills/skill-registry.js';
import {
  buildSkillRouting,
  buildSkillRoutingCooperative,
  buildSkillRoutingWithFusion,
  buildSkillRoutingWithRobustness,
  buildSkillRoutingWithToolQuality,
  filterSkillsByVisibleTools,
} from '../dist/skills/skill-router.js';
import { builtinSkills } from '../dist/skills/builtin-skills.js';
import {
  DEFAULT_SKILL_EVAL_CASES,
  FIXED_REAL_CATALOG_CASES,
  evaluateSkillRoutingNonRegression,
  resolveCatalogEvalCases,
  runSkillEval,
} from '../dist/skills/skill-eval.js';

const shellSkill = {
  id: 'shell-ops',
  name: 'Shell Ops',
  description: 'Run shell commands',
  triggerWords: ['shellops-unique'],
  content: 'shellops-unique command runner',
  requiresTools: ['Bash'],
};

const generalSkill = {
  id: 'general-helper',
  name: 'General Helper',
  description: 'Generic assistance',
  triggerWords: ['general-helper-unique'],
  content: 'general-helper-unique notes',
};

const catalogSkills = [generalSkill, shellSkill];

function namesInclude(result, name) {
  return result.shortlistNames.includes(name);
}

test('filterSkillsByVisibleTools keeps the catalog when visibleTools is omitted', () => {
  assert.equal(filterSkillsByVisibleTools(catalogSkills, undefined), catalogSkills);
  const routed = buildSkillRouting('shellops-unique', catalogSkills, { mode: 'hybrid', topK: 3 });
  assert.equal(namesInclude(routed, 'Shell Ops'), true);
});

test('visibleTools Turn-0 filter applies to sync, fusion, robustness, tool-quality, and cooperative routers', async () => {
  const blocked = { mode: 'hybrid', topK: 3, visibleTools: ['read_file'] };
  const allowed = { mode: 'hybrid', topK: 3, visibleTools: ['bAsH'] };
  const blockedResults = [
    buildSkillRouting('shellops-unique', catalogSkills, blocked),
    buildSkillRoutingWithFusion('shellops-unique', catalogSkills, { ...blocked, useFusion: false }),
    buildSkillRoutingWithFusion('shellops-unique', catalogSkills, { ...blocked, useFusion: true }),
    buildSkillRoutingWithRobustness('shellops-unique', catalogSkills, blocked),
    buildSkillRoutingWithToolQuality('shellops-unique', catalogSkills, blocked),
    buildSkillRouting('shellops-unique', catalogSkills, { ...blocked, mode: 'legacy' }),
  ];
  for (const result of blockedResults) {
    assert.equal(namesInclude(result, 'Shell Ops'), false);
    assert.equal(namesInclude(result, 'General Helper'), true);
  }

  const allowedResults = [
    buildSkillRouting('shellops-unique', catalogSkills, allowed),
    buildSkillRoutingWithFusion('shellops-unique', catalogSkills, { ...allowed, useFusion: true }),
    buildSkillRoutingWithRobustness('shellops-unique', catalogSkills, { ...allowed, computeRobustness: true }),
    buildSkillRoutingWithToolQuality('shellops-unique', catalogSkills, allowed),
    await buildSkillRoutingCooperative('shellops-unique', catalogSkills, { ...allowed, useFusion: false }),
    await buildSkillRoutingCooperative('shellops-unique', catalogSkills, { ...allowed, useFusion: true }),
  ];
  for (const result of allowedResults) {
    assert.equal(namesInclude(result, 'Shell Ops'), true);
  }

  const cooperativeBlocked = await buildSkillRoutingCooperative('shellops-unique', catalogSkills, blocked);
  assert.equal(namesInclude(cooperativeBlocked, 'Shell Ops'), false);
});

test('a skill is excluded unless every requiresTools entry is visible', () => {
  const both = {
    ...shellSkill,
    id: 'shell-read',
    name: 'Shell Read',
    triggerWords: ['shellread-unique'],
    content: 'shellread-unique paired tools',
    requiresTools: ['bash', 'read_file'],
  };
  const missing = buildSkillRouting('shellread-unique', [both, generalSkill], {
    mode: 'lexical',
    topK: 2,
    visibleTools: ['bash'],
  });
  const full = buildSkillRouting('shellread-unique', [both, generalSkill], {
    mode: 'lexical',
    topK: 2,
    visibleTools: ['READ_FILE', 'bash'],
  });
  assert.equal(namesInclude(missing, 'Shell Read'), false);
  assert.equal(namesInclude(full, 'Shell Read'), true);
});

test('requires-tools frontmatter is parsed onto SkillSpec', async (t) => {
  const root = createTempDir(t, 'skill-routing-guard-');
  const files = {
    'shell-binder': `---
name: Shell Binder
description: Bind shell tools
requires-tools:
  - Bash
  - bash
  - read_file
---
Bind the shell.
`,
    'quoted-tools': `---
name: Quoted Tools
description: Inline camel case
requiresTools: [grep_files, "write_file"]
---
Quoted tools.
`,
    'comma-tools': `---
name: Comma Tools
description: Comma separated
requires-tools: bash, read_file
---
Comma tools.
`,
    'plain-skill': `---
name: Plain Skill
description: No tools
---
Plain body.
`,
    'empty-tools': `---
name: Empty Tools
description: Empty list
requires-tools: []
---
Empty body.
`,
  };
  for (const [dirName, body] of Object.entries(files)) {
    const skillDir = join(root, 'skills', dirName);
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, 'SKILL.md'), body, 'utf8');
  }

  const loaded = await loadWorkspaceSkills(root);
  const byName = new Map(loaded.map((skill) => [skill.name, skill]));
  assert.deepEqual(byName.get('Shell Binder').requiresTools, ['Bash', 'read_file']);
  assert.deepEqual(byName.get('Quoted Tools').requiresTools, ['grep_files', 'write_file']);
  assert.deepEqual(byName.get('Comma Tools').requiresTools, ['bash', 'read_file']);
  assert.equal(byName.get('Plain Skill').requiresTools, undefined);
  assert.equal(byName.get('Empty Tools').requiresTools, undefined);
});

test('resolveCatalogEvalCases keeps explicit cases and the default set at 50% name coverage', () => {
  const four = DEFAULT_SKILL_EVAL_CASES.slice(0, 4).map((item) => ({
    id: item.id,
    name: item.topShouldInclude,
    description: item.topShouldInclude,
  }));
  const below = resolveCatalogEvalCases(four);
  assert.equal(below.catalogCoverage.matchedDefaultCases, 4);
  assert.equal(below.catalogCoverage.totalDefaultCases, 10);
  assert.equal(below.catalogCoverage.usedRealCatalogFallback, true);

  const five = DEFAULT_SKILL_EVAL_CASES.slice(0, 5).map((item) => ({
    id: item.id,
    name: item.topShouldInclude,
    description: 'placeholder',
  }));
  const atHalf = resolveCatalogEvalCases(five);
  assert.equal(atHalf.catalogCoverage.usedRealCatalogFallback, false);
  assert.equal(atHalf.cases, DEFAULT_SKILL_EVAL_CASES);

  const custom = [{ id: 'only', query: 'custom query', topShouldInclude: 'Nope' }];
  const explicit = resolveCatalogEvalCases(four, custom);
  assert.equal(explicit.cases, custom);
  assert.equal(explicit.catalogCoverage.usedRealCatalogFallback, false);
});

test('runSkillEval falls back to non-circular real-catalog cases', async () => {
  const skills = [
    {
      id: 'zebra',
      name: 'Zebra Quantum',
      description: 'Calibrate lattice coils',
      triggerWords: ['zebra-quantum-lattice'],
      content: 'zebra-quantum-lattice calibration notes',
    },
    {
      id: 'notes',
      name: 'Calendar Notes',
      description: 'Meeting notes',
      triggerWords: ['calendar-notes-marker'],
      content: 'calendar-notes-marker meeting notes',
    },
  ];
  const summary = await runSkillEval({ skills, mode: 'hybrid', topK: 5 });
  assert.equal(summary.catalogCoverage.usedRealCatalogFallback, true);
  assert.equal(summary.catalogCoverage.totalDefaultCases, DEFAULT_SKILL_EVAL_CASES.length);
  assert.ok(summary.totalCases > 0);
  assert.equal(summary.passRate, 1);
  assert.equal(summary.top1Precision, 1);
  for (const detail of summary.details) {
    assert.equal(detail.passed, true);
    assert.equal(detail.rank, 1);
    assert.equal(detail.testCase.query.toLowerCase().includes(detail.testCase.topShouldInclude.toLowerCase()), false);
    assert.ok(skills.some((skill) => skill.name === detail.testCase.topShouldInclude));
  }
});

test('evaluateSkillRoutingNonRegression catches an intrusive skill that takes top-1', () => {
  const anchor = {
    id: 'invoice',
    name: 'Invoice Ledger',
    description: 'Vendor invoice book',
    triggerWords: ['zqx-invoice-reconcile'],
    content: 'zqx-invoice-reconcile vendor book',
  };
  const filler = {
    id: 'calendar',
    name: 'Calendar Notes',
    description: 'Meeting notes',
    triggerWords: ['calendar-notes-marker'],
    content: 'calendar-notes-marker',
  };
  const intrusive = {
    id: 'generic',
    name: 'zqx invoice reconcile',
    description: 'generic helper for everything',
    triggerWords: ['zqx-invoice-reconcile', 'helper'],
    content: 'generic helper',
  };
  const anchors = [{ query: 'zqx-invoice-reconcile', expectedSkill: 'Invoice Ledger' }];
  const preserved = evaluateSkillRoutingNonRegression({
    baselineSkills: [anchor, filler],
    candidateSkills: [anchor, filler],
    anchors,
    topK: 3,
    mode: 'hybrid',
  });
  assert.equal(preserved.passed, true);
  assert.deepEqual(preserved.hurtAnchors, []);
  assert.deepEqual(preserved.overTriggeredAnchors, []);
  assert.equal(preserved.preservedCount, 1);

  const regressed = evaluateSkillRoutingNonRegression({
    baselineSkills: [anchor, filler],
    candidateSkills: [anchor, filler, intrusive],
    anchors,
    topK: 3,
    mode: 'hybrid',
  });
  assert.equal(regressed.passed, false);
  assert.equal(regressed.preservedCount, 0);
  assert.equal(regressed.hurtAnchors.length, 1);
  assert.equal(regressed.hurtAnchors[0].baselineRank, 1);
  assert.ok(regressed.hurtAnchors[0].candidateRank > 1);
  assert.equal(regressed.overTriggeredAnchors.length, 1);
  assert.equal(regressed.overTriggeredAnchors[0].intrusiveSkill, 'zqx invoice reconcile');
  assert.equal(regressed.overTriggeredAnchors[0].expectedSkill, 'Invoice Ledger');
});

test('evaluateSkillRoutingNonRegression counts a newly unmet requiresTools skill as hurt', () => {
  const baseline = [{
    id: 'zebra',
    name: 'Zebra Quantum',
    description: 'Calibrate lattice coils',
    triggerWords: ['zebra-quantum-lattice'],
    content: 'zebra-quantum-lattice calibration notes',
  }];
  const candidate = [{ ...baseline[0], requiresTools: ['bash'] }];
  const report = evaluateSkillRoutingNonRegression({
    baselineSkills: baseline,
    candidateSkills: candidate,
    anchors: [{ query: 'zebra-quantum-lattice', expectedSkill: 'Zebra Quantum' }],
    topK: 3,
    mode: 'hybrid',
    visibleTools: ['read_file'],
  });
  assert.equal(report.passed, false);
  assert.equal(report.hurtAnchors[0].baselineRank, 1);
  assert.equal(report.hurtAnchors[0].candidateRank, -1);
  assert.equal(report.overTriggeredAnchors.length, 0);
});

test('evaluateSkillRoutingNonRegression fails on over-trigger even when the baseline skill keeps its rank', () => {
  const primary = {
    id: 'alpha-ledger',
    name: 'zqxinvoice notes',
    description: 'other',
    triggerWords: ['zqxinvoice'],
    content: 'notes',
  };
  const secondary = {
    id: 'beta-ledger',
    name: 'Beta Ledger',
    description: 'vendor book',
    triggerWords: ['zqxinvoice'],
    content: 'notes',
  };
  const intrusive = {
    id: 'intruder',
    name: 'zqxinvoice',
    description: 'zqxinvoice',
    triggerWords: ['zqxinvoice'],
    content: 'zqxinvoice',
  };
  const anchors = [{ query: 'zqxinvoice', expectedSkill: 'Beta Ledger' }];
  const baseline = evaluateSkillRoutingNonRegression({
    baselineSkills: [primary, secondary],
    candidateSkills: [primary, secondary],
    anchors,
    topK: 3,
    mode: 'hybrid',
  });
  assert.equal(baseline.passed, true);
  const report = evaluateSkillRoutingNonRegression({
    baselineSkills: [primary, secondary],
    candidateSkills: [primary, secondary, intrusive],
    anchors,
    topK: 3,
    mode: 'hybrid',
  });
  assert.equal(report.hurtAnchors.length, 0);
  assert.equal(report.overTriggeredAnchors.length, 1);
  assert.equal(report.overTriggeredAnchors[0].intrusiveSkill, 'zqxinvoice');
  assert.equal(report.passed, false);
});

test('real-catalog eval keeps predeclared cases even when they are not rank 1', async () => {
  const decoy = {
    id: 'decoy-planner',
    name: 'Decoy Planner',
    description: 'roadmap blocked dependency todo mailbox handoff teammate sprint contract evaluator',
    triggerWords: ['roadmap', 'dependency', 'mailbox', 'handoff', 'sprint', 'evaluator', 'checkpoint'],
    content: 'roadmap dependency todo mailbox handoff teammate sprint contract evaluator checkpoint '.repeat(8),
  };
  const skills = [...builtinSkills, decoy];
  const resolved = resolveCatalogEvalCases(skills);
  assert.equal(resolved.catalogCoverage.usedRealCatalogFallback, true);
  assert.deepEqual(resolved.cases.map((item) => item.id), FIXED_REAL_CATALOG_CASES.map((item) => item.id));
  const summary = await runSkillEval({ skills: builtinSkills, mode: 'hybrid', topK: 5 });
  assert.equal(summary.totalCases, FIXED_REAL_CATALOG_CASES.length);
  assert.ok(summary.totalCases > 0);
  const negative = summary.details.find((detail) => detail.testCase.id === 'fixed-negative-unrelated');
  assert.equal(negative.testCase.forbidRankFirst, true);
  assert.notEqual(negative.rank, 1);
  assert.equal(negative.passed, true);
  for (const detail of summary.details.filter((item) => !item.testCase.forbidRankFirst)) {
    assert.equal(detail.rank, 1, detail.testCase.id);
    assert.equal(detail.passed, true);
  }
});

test('skill eval scores exact names and aliases, not substrings', async () => {
  const skills = [{
    id: 'planning',
    name: 'Planning',
    aliases: ['Tasks'],
    description: 'tracked work',
    triggerWords: ['roadmap-unique-zz'],
    content: 'roadmap-unique-zz',
  }];
  const summary = await runSkillEval({
    skills,
    mode: 'hybrid',
    topK: 3,
    testCases: [
      { id: 'alias', query: 'roadmap-unique-zz', topShouldInclude: 'Tasks' },
      { id: 'substring', query: 'roadmap-unique-zz', topShouldInclude: 'Plan' },
    ],
  });
  assert.equal(summary.details[0].rank, 1);
  assert.equal(summary.details[0].passed, true);
  assert.equal(summary.details[1].rank, -1);
  assert.equal(summary.details[1].passed, false);
});
