import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { FileRejectionLedger } from '../dist/guard/rejection-ledger.js';
import {
  SkillCaptureService,
  SkillProposalStore,
  buildSkillProposeReminder,
  checkCandidateSkillRoutingRegression,
  createSkillProposeTool,
  findHeadingRegression,
  lintSkillProposalStructure,
  skillRejectionLedgerPath,
  validateSkillProposalDraft
} from '../dist/skill-proposals/index.js';
import { loadStateDirSkills } from '../dist/skills/builtin-skills.js';

const GOOD = {
  name: 'deploy-staging',
  description: 'Deploy the app to staging and smoke-check it',
  body: '# Deploy staging\n\n1. Run the deploy script.\n2. Hit /healthz.\n'
};

function settings() {
  return { getDaemonControl: () => ({ enabled: true, remindEveryNToolCalls: 4 }) };
}

function ledgerOf(dir) {
  return new FileRejectionLedger(skillRejectionLedgerPath(dir), 12);
}

function skill(name, extra = {}) {
  return {
    id: name,
    name,
    description: extra.description ?? name,
    content: extra.content ?? '',
    ownerBotId: extra.ownerBotId,
    triggerWords: extra.triggerWords,
    source: extra.source ?? 'user'
  };
}

test('lint warns on missing precondition and long bodies without rejecting legacy drafts', () => {
  const legacy = validateSkillProposalDraft(GOOD);
  assert.equal(legacy.name, GOOD.name);
  assert.equal(legacy.description, GOOD.description);
  assert.match(legacy.body, /Run the deploy script/);
  assert.match(lintSkillProposalStructure(legacy).join('\n'), /missing trigger precondition/);
  assert.deepEqual(lintSkillProposalStructure({ ...legacy, summary: 'When the release is staged' }), []);
  assert.deepEqual(lintSkillProposalStructure({ ...legacy, body: `${legacy.body}\n适用条件: staging only` }), []);
  const iff = lintSkillProposalStructure({ ...legacy, description: 'Deploy [iff the target is staging]' });
  assert.equal(iff.some((warning) => /trigger precondition/.test(warning)), false);
  const longBody = `${'x'.repeat(6001)}\n[iff the target is staging]`;
  const longWarnings = lintSkillProposalStructure({ ...legacy, body: longBody });
  assert.equal(longWarnings.some((warning) => /learned body is long/.test(warning)), true);
  assert.equal(longWarnings.some((warning) => /trigger precondition/.test(warning)), false);
  assert.equal(validateSkillProposalDraft({ ...GOOD, body: longBody }).body.length, longBody.length);
});

test('routing gate skips a lone skill, ignores other bots, and rejects a displaced anchor', () => {
  const keeper = skill('keeper', { ownerBotId: 'bot-a', description: 'quiet ledger notes' });
  assert.equal(checkCandidateSkillRoutingRegression({
    candidate: keeper,
    existingSkills: [keeper]
  }), undefined);
  const harmless = checkCandidateSkillRoutingRegression({
    candidate: skill('notes', { ownerBotId: 'bot-a', description: 'release notes', content: 'write release notes' }),
    existingSkills: [skill('calendar', { ownerBotId: 'bot-a', description: 'calendar meetings', content: 'schedule meetings' })]
  });
  assert.equal(harmless, undefined);
  assert.equal(checkCandidateSkillRoutingRegression({
    candidate: skill('keeper-quiet-ledger-notes-new', { ownerBotId: 'bot-a', description: 'Verify releases' }),
    existingSkills: [skill('keeper', { ownerBotId: 'bot-b', description: 'quiet ledger notes' })]
  }), undefined);

  const rivals = ['one', 'two', 'three', 'four'].map((n) => skill(`keeper-quiet-ledger-notes-${n}`, {
    ownerBotId: 'bot-a',
    description: `keeper quiet ledger notes rival ${n}`,
    content: 'keeper quiet ledger notes'
  }));
  const displaced = checkCandidateSkillRoutingRegression({
    candidate: skill('keeper-quiet-ledger-notes-new', { ownerBotId: 'bot-a', description: 'Verify releases', content: '# Release' }),
    existingSkills: [keeper, ...rivals]
  });
  assert.equal(displaced.code, 'routing_regression');
  assert.deepEqual(displaced.displaced, ['keeper']);
  assert.match(displaced.message, /keeper/);

  const alpha = skill('alpha', { ownerBotId: 'bot-a', description: 'alpha unique zebra', content: 'alpha' });
  const explicit = checkCandidateSkillRoutingRegression({
    candidate: skill('alpha-unique-zebra', { ownerBotId: 'bot-a', description: 'alpha unique zebra', content: 'alpha unique zebra' }),
    existingSkills: [alpha],
    anchorQueries: [{ query: 'alpha unique zebra', expectedSkill: 'alpha' }],
    topK: 1
  });
  assert.equal(explicit.code, 'routing_regression');
  assert.deepEqual(explicit.displaced, ['alpha']);
});

test('heading regression keeps half of the mastered sections and yields to an explicit rewrite', () => {
  const existing = ['## Build', '## Health', '## Rollback', '## Notify'].map((heading) => `${heading}\nKeep.`).join('\n\n');
  assert.match(findHeadingRegression(existing, '## Build\nOnly one.', 'Check the release'), /heading_regression/);
  assert.equal(findHeadingRegression(existing, '## Build\nA.\n\n## Health\nB.', 'Check the release'), undefined);
  assert.equal(findHeadingRegression(existing, '# Rewritten\nNo sections.', 'Please rewrite the mastered sections'), undefined);
  assert.equal(findHeadingRegression(existing, '# 新稿', '请重写这些章节'), undefined);
  assert.equal(findHeadingRegression('## Only one\nStay.', '# Gone', 'Check the release'), undefined);
  assert.equal(findHeadingRegression(undefined, '# Gone', 'Check the release'), undefined);
});

test('approve archives the previous SKILL.md and reject/secret writes land in the ledger', (t) => {
  const dir = createTempDir(t, 'skill-archive-');
  const store = new SkillProposalStore(dir);
  const first = store.approve(store.create({ ...GOOD, sessionId: 's1' }).id);
  assert.equal(first.archivedSkillPath, undefined);
  const mastered = '# Deploy staging\n\n## Build\nRun.\n\n## Health\nCheck.\n';
  const second = store.approve(store.create({ ...GOOD, body: mastered, sessionId: 's2' }).id);
  assert.match(second.archivedSkillPath, /SKILL\.md\..+\.prev$/);
  const backup = readFileSync(join(dir, second.archivedSkillPath), 'utf8');
  assert.match(backup, /Run the deploy script/);
  assert.match(readFileSync(join(dir, second.installedPath), 'utf8'), /## Health/);
  assert.equal(readdirSync(join(dir, 'skills', 'deploy-staging')).some((name) => name.endsWith('.prev')), true);

  const pending = store.create({ ...GOOD, name: 'rejected-skill', sessionId: 's3' });
  store.reject(pending.id, 'not reusable');
  const rejected = ledgerOf(dir).list('skill:global');
  assert.ok(rejected.some((entry) => entry.reason === 'not reusable' && entry.excerpt.includes('rejected-skill')));

  const secret = store.create({ ...GOOD, name: 'secret-skill', sessionId: 's4' });
  const file = join(dir, 'skill-proposals', `${secret.id}.json`);
  const original = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...original, body: 'leak sk-abcdefghijklmnopqrstuvwxyz123456' }));
  assert.throws(() => store.approve(secret.id), /secret/);
  const rawLedger = readFileSync(skillRejectionLedgerPath(dir), 'utf8');
  assert.match(rawLedger, /"reason":"secret"/);
  assert.doesNotMatch(rawLedger, /sk-abcdefghijklmnopqrstuvwxyz123456/);
  assert.equal(existsSync(join(dir, 'skills', 'secret-skill')), false);
});

test('capture rejects routing and heading regressions and dedups cross-session repeats', async (t) => {
  const dir = createTempDir(t, 'skill-gate-');
  const owner = 'bot-a';
  const keeper = skill('keeper', { ownerBotId: owner, description: 'quiet ledger notes', content: '# Keeper' });
  const rivals = ['one', 'two', 'three', 'four'].map((n) => skill(`keeper-quiet-ledger-notes-${n}`, {
    ownerBotId: owner,
    description: `keeper quiet ledger notes rival ${n}`,
    content: 'keeper quiet ledger notes'
  }));
  let system = '';
  const routing = new SkillCaptureService({
    stateDir: dir,
    settingsStore: settings(),
    listSkills: async () => [keeper, ...rivals],
    getBotId: () => owner,
    getEvidence: () => 'The keeper workflow succeeded.',
    complete: async (_session, input) => {
      system = input.system;
      return JSON.stringify({ description: 'Verify releases', body: '# Release\n1. Build.\n2. Check health.' });
    },
    reloadSkills: async () => {}
  });
  const suggestion = {
    name: 'keeper-quiet-ledger-notes-new',
    description: 'Verify releases',
    reason: 'The keeper workflow succeeded',
    summary: 'Record the keeper release check'
  };
  const pending = await routing.suggest('s1', 'bot', suggestion);
  const failed = await routing.confirm('s1', pending.id);
  assert.equal(failed.status, 'failed', failed.error);
  assert.match(failed.error, /routing_regression/);
  assert.match(failed.error, /keeper/);
  assert.match(system, /\[iff <condition>\]/);
  assert.match(system, /mastered H2\/H3/);
  assert.equal(existsSync(join(dir, 'skills', suggestion.name)), false);
  const routingEntries = ledgerOf(dir).list(`skill:${owner}`);
  assert.ok(routingEntries.some((entry) => entry.reason === 'routing_regression'));

  const mastered = ['## Build', '## Health', '## Rollback', '## Notify'].map((heading) => `${heading}\nKeep this.`).join('\n\n');
  const store = new SkillProposalStore(dir);
  store.approve(store.create({
    name: 'release-check',
    description: 'Verify releases',
    body: mastered,
    sessionId: 'legacy'
  }).id);
  const before = readFileSync(join(dir, 'skills', 'release-check', 'SKILL.md'), 'utf8');
  const heading = new SkillCaptureService({
    stateDir: dir,
    settingsStore: settings(),
    listSkills: () => loadStateDirSkills(dir),
    getEvidence: () => 'Release checks passed.',
    complete: async () => JSON.stringify({ description: 'Verify releases', body: '## Build\nOnly the build remains.' }),
    reloadSkills: async () => {}
  });
  const update = await heading.suggest('s9', 'bot', {
    name: 'release-check',
    description: 'Verify releases',
    reason: 'The release workflow succeeded',
    summary: 'Check build and health endpoint'
  });
  assert.equal(update.kind, 'update');
  const wiped = await heading.confirm('s9', update.id);
  assert.equal(wiped.status, 'failed', wiped.error);
  assert.match(wiped.error, /heading_regression/);
  assert.equal(readFileSync(join(dir, 'skills', 'release-check', 'SKILL.md'), 'utf8'), before);
  assert.ok(ledgerOf(dir).list('skill:global').some((entry) => entry.reason === 'heading_regression'));

  const rewrite = new SkillCaptureService({
    stateDir: dir,
    settingsStore: settings(),
    listSkills: () => loadStateDirSkills(dir),
    getEvidence: () => 'Release checks passed.',
    complete: async () => JSON.stringify({ description: 'Verify releases', body: '# Release\n\n## Ship\nNew path only.' }),
    reloadSkills: async () => {}
  });
  const allowed = await rewrite.suggest('s8', 'bot', {
    name: 'release-check',
    description: 'Verify releases',
    reason: 'The release workflow succeeded',
    summary: 'Please rewrite the mastered sections'
  });
  const saved = await rewrite.confirm('s8', allowed.id);
  assert.equal(saved.status, 'saved', saved.error);
  assert.match(readFileSync(join(dir, 'skills', 'release-check', 'SKILL.md'), 'utf8'), /## Ship/);
  assert.ok(readdirSync(join(dir, 'skills', 'release-check')).some((name) => name.endsWith('.prev')));

  const dedupSuggestion = {
    name: 'release-note',
    description: 'Verify releases',
    reason: 'The release note succeeded',
    summary: 'Record the release note'
  };
  const dedup = new SkillCaptureService({
    stateDir: dir,
    settingsStore: settings(),
    listSkills: async () => [],
    getEvidence: () => 'done',
    complete: async () => JSON.stringify({ description: 'Verify releases', body: '# Release\n1. Build.' }),
    reloadSkills: async () => {}
  });
  const original = await dedup.suggest('s1', 'bot', dedupSuggestion);
  assert.equal(dedup.reject('s1', original.id, 'not reusable').rejectReason, 'not reusable');
  const sameSession = await dedup.suggest('s1', 'bot', dedupSuggestion);
  assert.equal(sameSession.id, original.id);
  assert.equal(sameSession.status, 'rejected');
  await assert.rejects(
    dedup.suggest('s2', 'bot', dedupSuggestion),
    /Previously rejected suggestion \(not reusable\)/
  );
  const refined = await dedup.suggest('s2', 'bot', {
    ...dedupSuggestion,
    summary: `${dedupSuggestion.summary} [iff the keeper ledger is the target]`
  });
  assert.equal(refined.status, 'pending');
  assert.notEqual(refined.id, original.id);

  await assert.rejects(
    dedup.suggest('s3', 'bot', { ...dedupSuggestion, name: 'secret-note', summary: 'use sk-abcdefghijklmnopqrstuvwxyz123456' }),
    /secret/
  );
  const globalEntries = ledgerOf(dir).list('skill:global');
  assert.ok(globalEntries.some((entry) => entry.reason === 'secret'));
  assert.doesNotMatch(JSON.stringify(globalEntries), /sk-abcdefghijklmnopqrstuvwxyz123456/);
  await assert.rejects(dedup.suggest('s3', 'bot', { ...dedupSuggestion, name: 'Not A Name' }), /invalid skill name/);
  assert.ok(ledgerOf(dir).list('skill:global').some((entry) => entry.reason === 'validation_failed'));
});

test('reminder appends the rejection ledger only when it fires, and the tool surfaces structure warnings', async (t) => {
  const dir = createTempDir(t, 'skill-remind-');
  const store = settings();
  const base = { settingsStore: store, agent: {}, session: { metadata: {} }, turn: 4 };
  const recentRejections = [{
    at: '2026-12-08T00:00:00.000Z',
    scope: 'skill:global',
    ruleHash: 'abc',
    excerpt: 'Record the keeper release check',
    reason: 'routing_regression'
  }];
  assert.equal(buildSkillProposeReminder({ ...base, turn: 3, recentRejections }), '');
  const fired = buildSkillProposeReminder({ ...base, recentRejections });
  assert.match(fired, /skill_propose/);
  assert.match(fired, /Previously rejected edits/);
  assert.match(fired, /routing_regression/);
  assert.match(fired, /Record the keeper release check/);
  assert.doesNotMatch(buildSkillProposeReminder(base), /Previously rejected edits/);

  const service = new SkillCaptureService({
    stateDir: dir,
    settingsStore: store,
    listSkills: async () => [],
    getEvidence: () => 'done',
    complete: async () => '{}',
    reloadSkills: async () => {}
  });
  const tool = createSkillProposeTool({ captures: service });
  assert.match(tool.description, /\[iff <condition>\]/);
  assert.match(tool.inputSchema.properties.summary.description, /适用条件/);
  const loose = JSON.parse((await tool.execute(
    { session: { id: 's1', metadata: {} }, agent: { id: 'general' } },
    { name: 'release-check', description: 'Verify releases', reason: 'It worked', summary: 'Check health' }
  )).content);
  assert.equal(loose.capture.status, 'pending');
  assert.ok(loose.warnings.some((warning) => /trigger precondition/.test(warning)));
  const scoped = JSON.parse((await tool.execute(
    { session: { id: 's2', metadata: {} }, agent: { id: 'general' } },
    { name: 'health-check', description: 'Verify releases', reason: 'It worked', summary: 'Check health [iff the service is staging]' }
  )).content);
  assert.equal(scoped.warnings.some((warning) => /trigger precondition/.test(warning)), false);
});
