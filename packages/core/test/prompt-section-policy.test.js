import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeDomainBundles } from '../dist/domain.js';
import { resolvePromptToolVisibility } from '../dist/model/prompt-section-policy.js';
import { defaultSkillCandidates } from '../dist/skills/default-skill-candidates.js';
import { homeiotBundle } from '../../agent-homeiot/dist/index.js';

const SRE_TOOLS = ['prom_query', 'loki_query', 'k8s_get', 'pagerduty_list'];
const ALL_OFF = { includeBotsAndRooms: false, includeVision: false, includeHarnessSpec: false, includeMemory: false };
const ALL_ON = { includeBotsAndRooms: true, includeVision: true, includeHarnessSpec: true, includeMemory: true };

test('read-only domain tools turn off unrelated sections; no tool list keeps them all [AC:rsibench-domain-prompt-isolation#AC-1]', () => {
  const restricted = { restricted: true, toolDigest: 'k8s_get,loki_query,pagerduty_list,prom_query', ...ALL_OFF };
  assert.deepEqual(resolvePromptToolVisibility({ allowedTools: SRE_TOOLS }), restricted);
  assert.deepEqual(resolvePromptToolVisibility({ visibleTools: SRE_TOOLS }), restricted);

  const unrestricted = { restricted: false, toolDigest: 'all', ...ALL_ON };
  assert.deepEqual(resolvePromptToolVisibility({}), unrestricted);
  assert.deepEqual(resolvePromptToolVisibility({ visibleTools: undefined, allowedTools: undefined }), unrestricted);
});

test('toolDigest ignores order, duplicates and padding without mutating input [AC:rsibench-domain-prompt-isolation#AC-1]', () => {
  const messy = Object.freeze([' prom_query ', 'pagerduty_list', 'k8s_get', '', 'loki_query', 'prom_query']);
  assert.deepEqual(
    resolvePromptToolVisibility({ visibleTools: messy }),
    resolvePromptToolVisibility({ visibleTools: SRE_TOOLS })
  );
  assert.notEqual(
    resolvePromptToolVisibility({ visibleTools: SRE_TOOLS.slice(1) }).toolDigest,
    resolvePromptToolVisibility({ visibleTools: SRE_TOOLS }).toolDigest
  );
});

test('an empty tool list is restricted, and visibleTools wins over allowedTools [AC:rsibench-domain-prompt-isolation#AC-1]', () => {
  const none = { restricted: true, toolDigest: 'none', ...ALL_OFF };
  assert.deepEqual(resolvePromptToolVisibility({ visibleTools: [] }), none);
  assert.deepEqual(resolvePromptToolVisibility({ allowedTools: [] }), none);
  assert.deepEqual(resolvePromptToolVisibility({ visibleTools: [], allowedTools: ['vision_analyze'] }), none);
  assert.deepEqual(
    resolvePromptToolVisibility({ visibleTools: ['memory_get'], allowedTools: ['vision_analyze'] }),
    { restricted: true, toolDigest: 'memory_get', ...ALL_OFF, includeMemory: true }
  );
});

test('each trigger tool turns on only its own section [AC:rsibench-domain-prompt-isolation#AC-1]', () => {
  const triggers = {
    includeBotsAndRooms: [
      'create_bot', 'create_room', 'bot_create', 'bot_update', 'bot_room_create', 'bot_room_update', 'lab_settings_update',
    ],
    includeVision: ['vision_analyze'],
    includeHarnessSpec: ['harness_write_spec'],
    includeMemory: ['memory_set', 'memory_get', 'memory_search', 'memory_delete'],
  };
  for (const [section, names] of Object.entries(triggers)) {
    for (const name of names) {
      const { restricted, toolDigest, ...sections } = resolvePromptToolVisibility({ visibleTools: ['read_file', name] });
      assert.equal(restricted, true);
      assert.equal(toolDigest, [name, 'read_file'].sort().join(','));
      assert.deepEqual(sections, { ...ALL_OFF, [section]: true }, name);
    }
  }
});

test('merged bundle skills carry domainId and join that domain default pool [AC:rsibench-domain-prompt-isolation#AC-2]', () => {
  const skill = (id, extra = {}) => ({ id, name: id, description: '', content: 'x', source: 'agents', ...extra });
  const bundle = (id, skills) => ({ id, label: id, agents: [], tools: [], ...(skills ? { skills } : {}) });
  const oncall = skill('oncall-runbook');
  const { skills } = mergeDomainBundles([
    homeiotBundle,
    bundle('sre', [oncall, skill('shared-playbook', { domainId: 'stock' })]),
    bundle('erp', [skill('oncall-runbook')]),
    bundle('bare'),
  ]);

  assert.deepEqual(
    skills.map((s) => [s.id, s.domainId]),
    [['ha-readonly-playbook', 'homeiot'], ['oncall-runbook', 'sre'], ['shared-playbook', 'stock']]
  );
  assert.equal('domainId' in oncall, false, 'bundle source objects stay untouched');

  const ids = (options) => defaultSkillCandidates(skills, [], options).map((s) => s.id);
  assert.deepEqual(ids({ domainId: 'homeiot' }), ['ha-readonly-playbook']);
  assert.deepEqual(ids({ domainId: 'sre' }), ['oncall-runbook']);
  assert.deepEqual(ids({ domainId: 'stock' }), ['shared-playbook']);
  assert.deepEqual(ids({ domainId: 'erp' }), []);
  assert.deepEqual(ids({}), []);
});
