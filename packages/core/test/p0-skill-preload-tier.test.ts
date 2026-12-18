import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBotDefaultSkillsAppendix } from '../dist/skills/bot-preload.js';
import { gateMandatorySkillsForSession } from '../dist/skills/mandatory-skill-gate.js';
import { resolveSkillKind } from '../dist/skills/skill-registry.js';

const PROCEDURE_BODY = 'SECRET_PROCEDURE_BODY do not preload this checklist.';
const CONTRACT_BODY = 'PAYMENT_CONTRACT_BODY require confirmation before charging.';
const OUTBOUND_BODY = 'OUTBOUND_CONTRACT_BODY confirm the recipient before sending.';

function skill(id, extra) {
  return {
    id,
    name: id,
    description: extra.description,
    content: extra.content,
    triggerWords: extra.triggerWords,
    kind: extra.kind
  };
}

function hostFor(level) {
  const controls = new Map([
    ['bot_skill_selection:bot-1', { mode: 'all', preloadIds: ['research-notes', 'payment', 'outbound-send'] }]
  ]);
  if (level) controls.set('thinking_effort_settings', { level });
  const skills = [
    skill('research-notes', {
      description: 'when researching',
      content: PROCEDURE_BODY,
      triggerWords: ['when researching'],
      kind: 'procedure'
    }),
    skill('payment', { description: 'payment contract', content: CONTRACT_BODY, kind: 'contract' }),
    skill('outbound-send', { description: 'outbound contract', content: OUTBOUND_BODY, kind: 'contract' })
  ];
  return {
    store: { getDaemonControl: (key) => controls.get(key) },
    promptBuilder: {
      skillsForSession: async () => skills,
      getAllowedSkills: () => undefined
    },
    events: [],
    emitTrace(sessionId, event) {
      this.events.push({ sessionId, ...event });
    }
  };
}

function session(metadata) {
  return { id: `sess-${metadata.thinkingEffort ?? metadata.frontier ?? 'global'}`, metadata: { botId: 'bot-1', ...metadata } };
}

test('contract skills stay contract and other skills stay procedure', () => {
  assert.equal(resolveSkillKind('payment', {}), 'contract');
  assert.equal(resolveSkillKind('login', {}), 'contract');
  assert.equal(resolveSkillKind('outbound-send', {}), 'contract');
  assert.equal(resolveSkillKind('shopping', {}), 'contract');
  assert.equal(resolveSkillKind('site-playbooks', {}), 'contract');
  assert.equal(resolveSkillKind('research-notes', {}), 'procedure');
  assert.equal(resolveSkillKind('research-notes', { kind: 'contract' }), 'contract');
});

test('high thinking tiers preload contract bodies and only a procedure trigger line', async () => {
  for (const metadata of [{ thinkingEffort: 'high' }, { thinkingEffort: 'xhigh' }, { thinkingEffort: 'max' }, { frontier: true }]) {
    const host = hostFor();
    const result = await buildBotDefaultSkillsAppendix(host, session(metadata));
    assert.match(result.appendix, /PAYMENT_CONTRACT_BODY/);
    assert.match(result.appendix, /Trigger: when researching/);
    assert.equal(result.appendix.includes(PROCEDURE_BODY), false);
    assert.deepEqual(result.loadedIds.filter((id) => id === 'research-notes'), []);
    assert.ok(result.loadedIds.includes('payment'));
    assert.equal(host.events.some((event) => event.payload?.skillId === 'research-notes'), false);
  }

  const low = await buildBotDefaultSkillsAppendix(hostFor(), session({ thinkingEffort: 'low' }));
  assert.match(low.appendix, /SECRET_PROCEDURE_BODY/);
  assert.match(low.appendix, /PAYMENT_CONTRACT_BODY/);

  const globalHigh = await buildBotDefaultSkillsAppendix(hostFor('high'), session({}));
  assert.equal(globalHigh.appendix.includes(PROCEDURE_BODY), false);
  assert.match(globalHigh.appendix, /PAYMENT_CONTRACT_BODY/);

  const pinnedOff = await buildBotDefaultSkillsAppendix(hostFor('high'), session({ thinkingEffort: 'off' }));
  assert.match(pinnedOff.appendix, /SECRET_PROCEDURE_BODY/);
});

test('preloaded contract text does not satisfy the mandatory skill gate', async () => {
  const host = hostFor();
  const row = session({ thinkingEffort: 'xhigh' });
  const result = await buildBotDefaultSkillsAppendix(host, row);
  assert.match(result.appendix, /OUTBOUND_CONTRACT_BODY/);
  const decision = gateMandatorySkillsForSession(row.id, row.metadata, 'schedule_social_post', {});
  assert.equal(decision.ok, false);
  assert.match(decision.content, /outbound-send/);
});
