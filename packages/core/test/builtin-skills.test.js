import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { builtinSkills, loadWorkspaceSkills, matchSkills, mergeSkillsByName, parseSkillFrontmatter } from '../dist/skills/builtin-skills.js';

test('mergeSkillsByName: agents override workspace on same name', (t) => {
  const ws = [{ id: 'a', name: 'Foo', description: 'w', source: 'workspace' }];
  const ag = [{ id: 'a', name: 'Foo', description: 'g', source: 'agents' }];
  const m = mergeSkillsByName(ws, ag);
  assert.equal(m.length, 1);
  assert.equal(m[0].description, 'g');
  assert.equal(m[0].source, 'agents');
});

test('parseSkillFrontmatter: parses aliases and trigger word lists', (t) => {
  const parsed = parseSkillFrontmatter(`---
name: "Calendar Helper"
description: 'Schedules meetings'
aliases: [calendar-helper, planner]
triggerWords:
  - meeting
  - schedule
---
Use this skill for planning meetings.
`);

  assert.equal(parsed.meta.name, 'Calendar Helper');
  assert.equal(parsed.meta.description, 'Schedules meetings');
  assert.deepEqual(parsed.meta.aliases, ['calendar-helper', 'planner']);
  assert.deepEqual(parsed.meta.triggerWords, ['meeting', 'schedule']);
  assert.equal(parsed.body, 'Use this skill for planning meetings.');
});

test('loadWorkspaceSkills: maps frontmatter aliases and trigger words onto SkillSpec', async (t) => {
  const root = createTempDir(t, 'agent-core-skills-');
  const skillDir = join(root, 'skills', 'calendar-helper');
  await mkdir(skillDir, { recursive: true });
  await writeFile(
    join(skillDir, 'SKILL.md'),
    `---
name: Calendar Helper
description: Coordinate calendars
id: calendar-skill
aliases:
  - calendar-helper
  - meeting planner
keywords:
  - meeting
  - invite
---
Schedule meetings and coordinate invites.
`,
    'utf8'
  );

  const skills = await loadWorkspaceSkills(root);
  assert.equal(skills.length, 1);
  assert.equal(skills[0].id, 'calendar-skill');
  assert.deepEqual(skills[0].aliases, ['calendar-helper', 'meeting planner']);
  assert.deepEqual(skills[0].triggerWords, ['meeting', 'invite']);
  assert.equal(skills[0].skillPath, 'skills/calendar-helper/SKILL.md');
});

test('builtinSkills: built-in entries are loadable through load_skill content', (t) => {
  for (const skill of builtinSkills) {
    assert.equal(typeof skill.content, 'string', `${skill.name} should expose content`);
    assert.ok(skill.content.trim().length > 0, `${skill.name} should have non-empty content`);
  }
});

test('matchSkills: guided learning matches learning-oriented prompts', (t) => {
  const matched = matchSkills(
    'Guide me through implementing feature X. I am learning, so keep a plan.md and give hints or review my work.',
    builtinSkills
  );

  assert.ok(matched.some((skill) => skill.name === 'Guided learning'));
});

test('matchSkills: Latin triggers need word boundaries, CJK stays substring [AC:rsibench-skill-boundary#AC-1]', () => {
  const skill = (id, ...triggerWords) => ({ id, name: id, description: '', content: 'x', source: 'workspace', triggerWords });
  const skills = [skill('ha', 'HA'), skill('use', 'USE'), skill('pr', 'pr'), skill('review', 'code review'), skill('cjk', '过账')];
  const ids = (goal) => matchSkills(goal, skills).map((s) => s.id);

  assert.deepEqual(ids('what should we reuse in this sprint'), []);
  assert.deepEqual(ids('USE the ha cluster'), ['ha', 'use']);
  assert.deepEqual(ids('open a PR, then pr-check it'), ['pr']);
  assert.deepEqual(ids('检查HA状态'), ['ha']);
  assert.deepEqual(ids('please do a Code Review today'), ['review']);
  assert.deepEqual(ids('帮我过账这张单据'), ['cjk']);
});

test('matchSkills: builtins still match common inflections [AC:rsibench-skill-boundary#AC-1]', () => {
  const names = (goal) => matchSkills(goal).map((s) => s.name);

  for (const goal of ['planning', 'tasks', 'todos', 'dependencies']) assert.deepEqual(names(goal), ['Planning'], goal);
  for (const goal of ['subagents', 'teammates']) assert.deepEqual(names(goal), ['Subagents'], goal);
  assert.deepEqual(names('a specific airplane'), []);
});
