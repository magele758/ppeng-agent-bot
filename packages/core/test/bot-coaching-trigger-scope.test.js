import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {BotCoachingService, coachingInstructions, coachingRejectionText, applyCoachingSkills} from '../dist/bots/bot-coaching.js';
import {SqliteStateStore} from '../dist/storage.js';
import {BotRoomService} from '../dist/rooms/index.js';
import {createChatSession} from '../dist/runtime/session-facade.js';
import {createProductAdminTools} from '../dist/tools/product-admin-tools.js';
import {PromptBuilder} from '../dist/model/prompt-builder.js';
import {createTempDir} from '../../../scripts/test/helpers/create-temp-dir.mjs';

function setup() {
  const values = new Map();
  const store = {getDaemonControl: (k) => structuredClone(values.get(k)), setDaemonControl: (k, v) => values.set(k, structuredClone(v))};
  return {store, service: new BotCoachingService(store)};
}
const check = [{scenario: 'probe', outcome: 'passed', evidence: 'trace:s#1'}];
const lesson = (id, rule, extra = {}) => ({id, rule, source: 'session:s#1', status: 'verified', checks: check, ...extra});

test('unscoped lessons always pass; scoped lessons are omitted when the turn does not match [AC:guard-trigger-scope#coaching]', () => {
  const {service, store} = setup();
  service.save('a', 0, {role: 'ops'}, [
    lesson('plain', 'ALWAYS-RULE'),
    lesson('host', 'UBUNTU-RULE', {triggerScope: {hosts: ['ubuntu2']}}),
    lesson('tool', 'DEPLOY-TOOL-RULE', {triggerScope: {requiresTools: ['bash']}}),
    lesson('kw', 'DEPLOY-KW-RULE', {triggerScope: {keywords: ['deploy'], excludeKeywords: ['dry-run']}}),
  ]);
  const none = coachingInstructions(store, 'a');
  assert.match(none, /ALWAYS-RULE/);
  assert.doesNotMatch(none, /UBUNTU-RULE|DEPLOY-TOOL-RULE|DEPLOY-KW-RULE/);
  const unrelated = coachingInstructions(store, 'a', {userText: 'hello', visibleTools: ['read_file'], host: 'mac'});
  assert.match(unrelated, /ALWAYS-RULE/);
  assert.doesNotMatch(unrelated, /UBUNTU-RULE|DEPLOY-TOOL-RULE|DEPLOY-KW-RULE/);
  const all = coachingInstructions(store, 'a', {userText: 'Please Deploy now', visibleTools: ['Bash'], host: 'Ubuntu2'});
  for (const r of ['ALWAYS-RULE', 'UBUNTU-RULE', 'DEPLOY-TOOL-RULE', 'DEPLOY-KW-RULE']) assert.match(all, new RegExp(r));
  const excluded = coachingInstructions(store, 'a', {userText: 'deploy dry-run', visibleTools: ['bash'], host: 'ubuntu2'});
  assert.doesNotMatch(excluded, /DEPLOY-KW-RULE/);
  assert.match(excluded, /DEPLOY-TOOL-RULE/);
});

test('contract is empty when every verified lesson is scoped away and the profile is empty', () => {
  const {service, store} = setup();
  service.save('a', 0, {}, [lesson('host', 'ONLY-UBUNTU', {triggerScope: {hosts: ['ubuntu2']}})]);
  assert.equal(coachingInstructions(store, 'a', {host: 'mac'}), '');
  assert.match(coachingInstructions(store, 'a', {host: 'ubuntu2'}), /ONLY-UBUNTU/);
  service.save('a', 1, {role: 'ops'}, [lesson('host', 'ONLY-UBUNTU', {triggerScope: {hosts: ['ubuntu2']}})]);
  const kept = coachingInstructions(store, 'a', {host: 'mac'});
  assert.match(kept, /bot_coaching_contract/);
  assert.doesNotMatch(kept, /ONLY-UBUNTU/);
});

test('triggerScope is validated and normalized on save', () => {
  const {service} = setup();
  assert.throws(() => service.save('a', 0, {}, [lesson('x', 'r', {triggerScope: 'nope'})]), /triggerScope/);
  assert.throws(() => service.save('a', 0, {}, [lesson('x', 'r', {triggerScope: {hosts: [1]}})]), /triggerScope/);
  const saved = service.save('a', 0, {}, [lesson('x', 'r', {triggerScope: {hosts: [' Ubuntu2 ', 'ubuntu2'], keywords: []}})]);
  assert.deepEqual(saved.lessons[0].triggerScope, {hosts: ['Ubuntu2']});
  const empty = service.save('b', 0, {}, [lesson('x', 'r', {triggerScope: {}})]);
  assert.equal('triggerScope' in empty.lessons[0], false);
});

test('checked lessons pin triggerScope; unchecked candidates may still be revised', () => {
  const {service} = setup();
  const checked = lesson('l', 'rule', {triggerScope: {hosts: ['ubuntu2']}});
  service.save('a', 0, {}, [checked]);
  assert.throws(() => service.save('a', 1, {}, [{...checked, triggerScope: {hosts: ['mac']}}]), /new candidate/);
  assert.throws(() => service.save('a', 1, {}, [{...checked, triggerScope: undefined}]), /new candidate/);
  assert.equal(service.save('a', 1, {}, [{...checked, status: 'retired'}]).revision, 2);
  const draft = {id: 'd', rule: 'draft', source: 's', status: 'candidate', checks: [], triggerScope: {hosts: ['a']}};
  service.save('c', 0, {}, [draft]);
  assert.deepEqual(service.save('c', 1, {}, [{...draft, triggerScope: {hosts: ['b']}}]).lessons[0].triggerScope, {hosts: ['b']});
});

test('requiredSkillScopes gates pinned skills and is validated', () => {
  const {service} = setup();
  const profile = {requiredSkills: ['sop', 'plain'], requiredSkillScopes: {sop: {requiresTools: ['bash']}}};
  const saved = service.save('a', 0, profile, []);
  assert.deepEqual(saved.profile.requiredSkillScopes, {sop: {requiresTools: ['bash']}});
  assert.throws(() => service.save('a', 1, {requiredSkillScopes: 'x'}, []), /object/);
  const skills = [{id: 'sop', name: 'Workflow'}, {id: 'plain', name: 'Plain'}];
  const routing = () => ({shortlistNames: [], keywordMatched: [], routed: []});
  const scopes = saved.profile.requiredSkillScopes;
  assert.deepEqual(applyCoachingSkills(routing(), skills, ['sop', 'plain'], scopes, {visibleTools: ['read_file']}).shortlistNames, ['Plain']);
  assert.deepEqual(applyCoachingSkills(routing(), skills, ['sop', 'plain'], scopes).shortlistNames, ['Plain']);
  assert.deepEqual(applyCoachingSkills(routing(), skills, ['sop', 'plain'], scopes, {visibleTools: ['bash']}).shortlistNames, ['Workflow', 'Plain']);
  assert.deepEqual(applyCoachingSkills(routing(), skills, ['sop', 'plain']).shortlistNames, ['Workflow', 'Plain']);
});

test('prompt builder passes Turn-0 context (userText, visibleTools, host) to runtime instructions and skill pinning', async () => {
  const {store, service} = setup();
  const session = {id: 'probe', agentId: 'b', mode: 'chat', todo: [], metadata: {botId: 'b', skillScope: 'full'}};
  const db = new DatabaseSync(':memory:');
  try {
    const fixtureStore = {...store, db, getBot: () => ({id: 'b', canonicalSessionId: 'probe'}), listSessionMemory: () => [], getSession: () => session};
    const seen = [];
    const builder = new PromptBuilder({
      store: fixtureStore,
      repoRoot: '/nonexistent-coaching-fixture',
      extraSkills: [{id: 'sop', name: 'Exact Workflow', description: 'workflow', content: 'steps'}],
      runtimeInstructions: (_id, turn) => { seen.push(turn); return coachingInstructions(store, 'b', turn); },
    });
    service.save('b', 0, {requiredSkills: ['sop'], requiredSkillScopes: {sop: {requiresTools: ['bash']}}}, [
      lesson('l', 'HOST-BOUND-RULE', {triggerScope: {hosts: ['ubuntu2'], requiresTools: ['bash']}}),
    ]);
    const base = {agent: {id: 'b', name: 'Bot', role: 'assistant', instructions: 'base', capabilities: []}, session, repoRoot: '/nonexistent-coaching-fixture'};
    const messages = [{id: 'm', sessionId: 'probe', role: 'user', parts: [{type: 'text', text: 'hello'}], createdAt: '2026-11-10T00:00:00Z'}];

    const off = await builder.buildSystemPromptParts({...base, visibleTools: ['read_file'], host: 'mac'}, messages);
    assert.doesNotMatch(off.dynamic, /HOST-BOUND-RULE/);
    assert.equal(builder.getRouting('probe')?.shortlistNames.includes('Exact Workflow'), false);
    assert.deepEqual(seen.at(-1), {userText: 'hello', visibleTools: ['read_file'], host: 'mac'});

    const on = await builder.buildSystemPromptParts({...base, visibleTools: ['bash'], host: 'Ubuntu2'}, messages);
    assert.match(on.dynamic, /HOST-BOUND-RULE/);
    assert.ok(builder.getRouting('probe')?.shortlistNames.includes('Exact Workflow'));
    assert.deepEqual(seen.at(-1), {userText: 'hello', visibleTools: ['bash'], host: 'Ubuntu2'});

    const legacy = await builder.buildSystemPromptParts(base, messages);
    assert.doesNotMatch(legacy.dynamic, /HOST-BOUND-RULE/);
    assert.deepEqual(seen.at(-1), {userText: 'hello'});
  } finally {
    db.close();
  }
});

function toolFixture(t) {
  let store;
  t.after(() => { try { store?.db.close(); } catch { /* already closed */ } });
  const dir = createTempDir(t, 'coaching-scope-');
  store = new SqliteStateStore(join(dir, 'state.db'));
  const facade = {store, runImageRetention: async () => {}, wakeAllAutonomousSessions() {}, wakeAgentSessions() {}};
  const rooms = new BotRoomService({store, createChatSession: (input) => createChatSession(facade, input), runSession: async () => {}, cancelSession() {}}, {recover: false});
  const tools = createProductAdminTools({store, facade, rooms, toolNames: () => tools.map((tool) => tool.name)});
  const session = createChatSession(facade, {title: 'coach', agentId: 'general'});
  const agent = {id: 'general', name: 'General', role: 'assistant', instructions: 'hello', capabilities: ['chat']};
  return {store, tools, session: {...session, metadata: {...session.metadata, userId: 'alice'}}, agent};
}
async function call(fx, name, args) {
  const result = await fx.tools.find((t) => t.name === name).execute({session: fx.session, agent: fx.agent}, args ?? {});
  return {ok: result.ok, body: JSON.parse(result.content)};
}

test('bot_coaching_save records rejections, returns them on failure, and bot_coaching_get replays them (capped)', async (t) => {
  const fx = toolFixture(t);
  const id = (await call(fx, 'bot_create', {name: 'Coach target'})).body.bot.id;
  assert.equal((await call(fx, 'bot_coaching_get', {bot: id})).body.recentRejections, undefined);

  const bad = {id: 'l1', rule: 'BAD-RULE', source: 's', status: 'verified', checks: []};
  const first = await call(fx, 'bot_coaching_save', {bot: id, revision: 0, profile: {}, lessons: [bad]});
  assert.equal(first.ok, false);
  assert.match(first.body.error, /passing evidence/);
  assert.equal(first.body.recentRejections.length, 1);
  assert.match(first.body.recentRejections[0].excerpt, /BAD-RULE/);

  const again = await call(fx, 'bot_coaching_save', {bot: id, revision: 0, profile: {}, lessons: [bad]});
  assert.equal(again.body.recentRejections.length, 1, 'identical rejection is deduplicated');

  const read = await call(fx, 'bot_coaching_get', {bot: id});
  assert.equal(read.ok, true);
  assert.equal(read.body.coaching.revision, 0);
  assert.equal(read.body.recentRejections.length, 1);

  const good = {id: 'l2', rule: 'GOOD', source: 's', status: 'verified', checks: check, triggerScope: {hosts: ['ubuntu2']}};
  assert.equal((await call(fx, 'bot_coaching_save', {bot: id, revision: 0, profile: {}, lessons: [good]})).ok, true);
  const mutated = await call(fx, 'bot_coaching_save', {bot: id, revision: 1, profile: {}, lessons: [{...good, triggerScope: {hosts: ['mac']}}]});
  assert.equal(mutated.ok, false);
  assert.match(mutated.body.error, /new candidate/);
  assert.equal(mutated.body.recentRejections.length, 2);

  for (let i = 0; i < 15; i += 1) await call(fx, 'bot_coaching_save', {bot: id, revision: 1, profile: {}, lessons: [{...bad, id: `n${i}`, rule: `BAD-${i}`}]});
  const capped = await call(fx, 'bot_coaching_get', {bot: id});
  assert.equal(capped.body.recentRejections.length, 12);
  assert.match(capped.body.recentRejections.at(-1).excerpt, /BAD-14/);
  assert.equal(capped.body.coaching.lessons[0].id, 'l2');
});

test('bot_coaching_save blocks a verbatim rejected payload and scrubs secrets', async (t) => {
  const fx = toolFixture(t);
  const id = (await call(fx, 'bot_create', {name: 'Secret coach'})).body.bot.id;
  const secret = `github_pat_${'a'.repeat(40)}`;
  const connection = 'postgres://appuser:s3cr3t-pass@db.internal:5432/app';
  const bad = {id: 'l1', rule: `never print ${secret} or ${connection}`, source: 's', status: 'verified', checks: []};
  const first = await call(fx, 'bot_coaching_save', {bot: id, revision: 0, profile: {}, lessons: [bad]});
  assert.equal(first.ok, false);
  assert.doesNotMatch(JSON.stringify(first.body), new RegExp(secret));
  assert.doesNotMatch(JSON.stringify(first.body), /s3cr3t-pass/);
  assert.match(JSON.stringify(first.body.recentRejections), /REDACTED/);
  const raw = fx.store.getDaemonControl(`guard_rejection_ledger:coaching:${id}`);
  assert.doesNotMatch(JSON.stringify(raw), new RegExp(secret));
  assert.doesNotMatch(JSON.stringify(raw), /s3cr3t-pass/);

  const again = await call(fx, 'bot_coaching_save', {bot: id, revision: 0, profile: {}, lessons: [bad]});
  assert.equal(again.ok, false);
  assert.match(again.body.error, /Previously rejected coaching edit/);
  assert.doesNotMatch(JSON.stringify(again.body), new RegExp(secret));

  const refined = await call(fx, 'bot_coaching_save', {
    bot: id,
    revision: 0,
    profile: {},
    lessons: [{...bad, triggerScope: {hosts: ['ubuntu2']}}],
  });
  assert.equal(refined.ok, false);
  assert.match(refined.body.error, /passing evidence/);
  assert.doesNotMatch(refined.body.error, /Previously rejected/);
  assert.doesNotMatch(JSON.stringify(refined.body), new RegExp(secret));
  assert.doesNotMatch(JSON.stringify(refined.body), /s3cr3t-pass/);

  const {service} = setup();
  const payload = {id: 'l9', rule: 'BAD-RULE', source: 's', status: 'verified', checks: []};
  service.recordRejection('a', coachingRejectionText({}, [payload]), 'validation', 'passing evidence');
  assert.throws(() => service.save('a', 0, {}, [payload]), /Previously rejected coaching edit \(validation\)/);
  assert.throws(() => service.save('a', 0, {}, [{...payload, rule: 'BAD-RULE refined'}]), /passing evidence/);
});

test('adding passing checks is not a verbatim replay of a rejected verified lesson', async (t) => {
  const fx = toolFixture(t);
  const id = (await call(fx, 'bot_create', {name: 'Evidence repair'})).body.bot.id;
  const broken = {id: 'friday', rule: 'do not ship on friday', source: 'review', status: 'verified', checks: [], triggerScope: {hosts: ['prod']}};
  const first = await call(fx, 'bot_coaching_save', {bot: id, revision: 0, profile: {}, lessons: [broken]});
  assert.equal(first.ok, false);
  assert.match(first.body.error, /passing evidence/);
  const again = await call(fx, 'bot_coaching_save', {bot: id, revision: 0, profile: {}, lessons: [broken]});
  assert.equal(again.ok, false);
  assert.match(again.body.error, /Previously rejected coaching edit/);
  const repaired = {...broken, checks: [{scenario: 'friday', outcome: 'passed', evidence: 'saw rejection'}]};
  const saved = await call(fx, 'bot_coaching_save', {bot: id, revision: 0, profile: {}, lessons: [repaired]});
  assert.equal(saved.ok, true, JSON.stringify(saved.body));
  assert.equal(saved.body.coaching.lessons[0].checks[0].outcome, 'passed');
  assert.match(coachingRejectionText({}, [repaired]), /friday\|passed\|saw rejection/);
  assert.match(fx.tools.find((tool) => tool.name === 'bot_coaching_save').description, /12-entry/);
});

test('rejection ledger is Bot-scoped and persisted through the store', () => {
  const {store, service} = setup();
  service.recordRejection('a', 'RULE-A', 'validation', 'why');
  assert.equal(service.recentRejections('b').length, 0);
  assert.equal(new BotCoachingService(store).recentRejections('a')[0].reason, 'validation');
  for (let i = 0; i < 20; i += 1) service.recordRejection('a', `R-${i}`, 'validation');
  assert.equal(service.recentRejections('a').length, 12);
  assert.equal(service.recentRejections('a', 3).length, 3);
});
