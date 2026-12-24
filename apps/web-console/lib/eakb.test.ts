import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_EAKB_AUTO_DISTILL_ON_RESOLVE,
  DEFAULT_EAKB_SETTINGS,
  DEFAULT_EAKB_TIMEOUT_MS,
  EAKB_HEALTH_PATH,
  EAKB_SETTINGS_PATH,
  EAKB_TIMEOUT_CHOICES,
  EAKB_WRITABLE_TIERS,
  EMPTY_EAKB_DRAFT,
  MAX_EAKB_TIMEOUT_MS,
  MIN_EAKB_TIMEOUT_MS,
  buildEakbSettingsPatch,
  clampEakbTimeoutMs,
  eakbConnectionFromHealth,
  eakbConnectionOf,
  eakbConnectionState,
  eakbHealthState,
  eakbHealthVars,
  eakbPayloadContainsSecret,
  eakbSettingsToDraft,
  eakbTextContainsSecret,
  eakbTierOptions,
  eakbTimeoutOptions,
  isEakbWritableTier,
  parseValidatedEakbBaseUrl,
  prepareEakbSave,
  validateEakbDraft,
  type EakbDraft,
  type EakbHealthStatus,
} from './eakb.ts';
import { zh } from './i18n/messages/zh/index.ts';
import { en } from './i18n/messages/en/index.ts';

const MESSAGES = { invalidBaseUrl: 'invalid-base-url', invalidTimeout: 'invalid-timeout' };

function collectKeys(obj: unknown, prefix = ''): string[] {
  if (!obj || typeof obj !== 'object') return [prefix];
  return Object.entries(obj as Record<string, unknown>).flatMap(([k, v]) =>
    collectKeys(v, prefix ? `${prefix}.${k}` : k)
  );
}

function values(options: Array<{ value: string; label: string }>): string[] {
  return options.map((o) => o.value);
}

function draft(overrides: Partial<EakbDraft> = {}): EakbDraft {
  return { ...EMPTY_EAKB_DRAFT, ...overrides };
}

const HEALTH: EakbHealthStatus = {
  configured: true,
  enabled: true,
  reachable: true,
  endpointHost: 'kb.local:8080',
  status: 'ok',
  latencyMs: 42,
};

test('Lab defaults mirror the daemon eakb_settings defaults [AC:stage-a-web-console-ui#AC-1]', () => {
  assert.equal(EAKB_SETTINGS_PATH, '/api/eakb/settings');
  assert.equal(EAKB_HEALTH_PATH, '/api/eakb/health');
  assert.equal(DEFAULT_EAKB_TIMEOUT_MS, 3000);
  assert.equal(MIN_EAKB_TIMEOUT_MS, 200);
  assert.equal(MAX_EAKB_TIMEOUT_MS, 15000);
  assert.deepEqual(DEFAULT_EAKB_SETTINGS, {
    enabled: true,
    defaultCorpusId: '',
    timeoutMs: 3000,
    defaultAuthorityTier: 'l1_verified_agent',
  });
  assert.equal('baseUrl' in DEFAULT_EAKB_SETTINGS, false);
  assert.equal(DEFAULT_EAKB_AUTO_DISTILL_ON_RESOLVE, true);
  assert.deepEqual(EMPTY_EAKB_DRAFT, {
    enabled: true,
    baseUrl: '',
    defaultCorpusId: '',
    defaultAuthorityTier: 'l1_verified_agent',
    timeoutMs: '3000',
    autoDistillOnResolve: true,
  });
  assert.equal(EMPTY_EAKB_DRAFT.autoDistillOnResolve, true);
  assert.deepEqual(eakbSettingsToDraft(DEFAULT_EAKB_SETTINGS), EMPTY_EAKB_DRAFT);
  assert.equal(eakbSettingsToDraft(DEFAULT_EAKB_SETTINGS).autoDistillOnResolve, true);
  assert.deepEqual(eakbSettingsToDraft(null), EMPTY_EAKB_DRAFT);
  assert.equal(eakbSettingsToDraft({ baseUrl: 'http://127.0.0.1:8080' }).baseUrl, 'http://127.0.0.1:8080');
});

test('parseValidatedEakbBaseUrl accepts http(s) URLs and strips trailing slashes [AC:stage-a-web-console-ui#AC-1]', () => {
  assert.equal(parseValidatedEakbBaseUrl('http://127.0.0.1:8080'), 'http://127.0.0.1:8080');
  assert.equal(parseValidatedEakbBaseUrl('https://kb.example/eakb/'), 'https://kb.example/eakb');
  assert.equal(parseValidatedEakbBaseUrl('  https://kb.example/eakb/  '), 'https://kb.example/eakb');
});

test('parseValidatedEakbBaseUrl rejects unsafe or malformed URLs [AC:stage-a-web-console-ui#AC-1]', () => {
  for (const raw of [
    'javascript:alert(1)',
    'ftp://kb.example/eakb',
    'http://user:pass@127.0.0.1:8080',
    'http://127.0.0.1:8080?x=1',
    'http://127.0.0.1:8080#frag',
    'http://127.0.0.1:8080/\u0000',
    'http://127.0.0.1:8080/\npath',
    '',
    '   ',
    null,
    undefined,
    8080,
    { href: 'http://127.0.0.1:8080' },
  ]) {
    assert.equal(parseValidatedEakbBaseUrl(raw), null, String(raw));
  }
});

test('empty draft baseUrl is valid and invalid non-empty URL sets errors.baseUrl [AC:stage-a-web-console-ui#AC-1]', () => {
  assert.deepEqual(validateEakbDraft(EMPTY_EAKB_DRAFT, MESSAGES), {});
  assert.deepEqual(validateEakbDraft(draft({ baseUrl: '   ' }), MESSAGES), {});
  assert.deepEqual(validateEakbDraft(draft({ baseUrl: 'http://127.0.0.1:8080' }), MESSAGES), {});
  assert.equal(validateEakbDraft(draft({ baseUrl: 'javascript:alert(1)' }), MESSAGES).baseUrl, MESSAGES.invalidBaseUrl);
  assert.equal(validateEakbDraft(draft({ baseUrl: 'ftp://kb.example' }), MESSAGES).baseUrl, MESSAGES.invalidBaseUrl);
});

test('prepareEakbSave rejects an invalid URL without producing a patch [AC:stage-a-web-console-ui#AC-1]', () => {
  const result = prepareEakbSave(draft({ baseUrl: 'http://user:pass@kb.example' }), EMPTY_EAKB_DRAFT, MESSAGES);
  assert.equal(result.ok, false);
  assert.equal((result as { patch?: unknown }).patch, undefined);
  if (result.ok) assert.fail('invalid URL must not save');
  assert.equal(result.errors.baseUrl, MESSAGES.invalidBaseUrl);
});

test('prepareEakbSave returns only changed fields and normalizes URL or clears it [AC:stage-a-web-console-ui#AC-1]', () => {
  const saved = draft({ baseUrl: 'http://127.0.0.1:8080', defaultCorpusId: 'corp-main' });
  const changed = prepareEakbSave(
    draft({
      enabled: false,
      baseUrl: 'https://kb.example/eakb/',
      defaultCorpusId: ' corp-next ',
      defaultAuthorityTier: 'l2_agent_draft',
      timeoutMs: '5000',
    }),
    saved,
    MESSAGES
  );
  assert.equal(changed.ok, true);
  if (!changed.ok) assert.fail('valid draft must save');
  assert.deepEqual(changed.patch, {
    enabled: false,
    baseUrl: 'https://kb.example/eakb',
    defaultCorpusId: 'corp-next',
    defaultAuthorityTier: 'l2_agent_draft',
    timeoutMs: 5000,
  });

  const cleared = prepareEakbSave(draft({ baseUrl: '' }), saved, MESSAGES);
  assert.equal(cleared.ok, true);
  if (!cleared.ok) assert.fail('empty baseUrl must save');
  assert.deepEqual(cleared.patch, { baseUrl: null, defaultCorpusId: '' });

  const unchanged = prepareEakbSave(saved, saved, MESSAGES);
  assert.equal(unchanged.ok, true);
  if (!unchanged.ok) assert.fail('unchanged draft must save');
  assert.deepEqual(unchanged.patch, {});

  assert.deepEqual(
    buildEakbSettingsPatch(draft({ baseUrl: 'https://kb.example/eakb/' }), EMPTY_EAKB_DRAFT),
    { baseUrl: 'https://kb.example/eakb' }
  );
});

test('autoDistillOnResolve defaults true and patches only when the toggle changes [AC:stage-a-p0-flywheel#AC-3]', () => {
  assert.equal(eakbSettingsToDraft({ autoDistillOnResolve: false }).autoDistillOnResolve, false);
  assert.equal(eakbSettingsToDraft({}).autoDistillOnResolve, true);
  assert.equal(
    eakbSettingsToDraft({ autoDistillOnResolve: 'yes' as unknown as boolean }).autoDistillOnResolve,
    true
  );

  const disabled = prepareEakbSave(draft({ autoDistillOnResolve: false }), EMPTY_EAKB_DRAFT, MESSAGES);
  assert.equal(disabled.ok, true);
  if (!disabled.ok) assert.fail('valid autoDistillOnResolve toggle must save');
  assert.deepEqual(disabled.patch, { autoDistillOnResolve: false });

  const unchanged = prepareEakbSave(EMPTY_EAKB_DRAFT, EMPTY_EAKB_DRAFT, MESSAGES);
  assert.equal(unchanged.ok, true);
  if (!unchanged.ok) assert.fail('unchanged autoDistillOnResolve must save');
  assert.deepEqual(unchanged.patch, {});
});

test('timeout options keep choices plus a custom saved value and clamp at 200/15000 [AC:stage-a-web-console-ui#AC-1]', () => {
  assert.deepEqual(EAKB_TIMEOUT_CHOICES, [500, 1000, 1500, 3000, 5000, 8000, 15000]);
  assert.deepEqual(values(eakbTimeoutOptions(3000)), ['500', '1000', '1500', '3000', '5000', '8000', '15000']);
  assert.deepEqual(values(eakbTimeoutOptions(2000)), ['500', '1000', '1500', '2000', '3000', '5000', '8000', '15000']);
  assert.deepEqual(values(eakbTimeoutOptions(200)), ['200', '500', '1000', '1500', '3000', '5000', '8000', '15000']);
  assert.equal(clampEakbTimeoutMs(200), 200);
  assert.equal(clampEakbTimeoutMs(15000), 15000);
  assert.equal(clampEakbTimeoutMs(199), 200);
  assert.equal(clampEakbTimeoutMs(15001), 15000);
  assert.equal(clampEakbTimeoutMs(3000.9), 3000);
});

test('L0 is not a writable authority tier while L1 and L2 are [AC:stage-a-web-console-ui#AC-1]', () => {
  assert.deepEqual([...EAKB_WRITABLE_TIERS], ['l1_verified_agent', 'l2_agent_draft']);
  assert.equal(isEakbWritableTier('l0_authoritative'), false);
  assert.equal(isEakbWritableTier('l1_verified_agent'), true);
  assert.equal(isEakbWritableTier('l2_agent_draft'), true);
  assert.equal(isEakbWritableTier('L0'), false);
  const options = eakbTierOptions((tier) => `label:${tier}`);
  assert.deepEqual(
    options.map((option) => option.value),
    ['l1_verified_agent', 'l2_agent_draft']
  );
  assert.equal(options.some((option) => option.value === 'l0_authoritative'), false);
  assert.deepEqual(options[0], { value: 'l1_verified_agent', label: 'label:l1_verified_agent' });
});

test('connection state reads the token-free connection info [AC:stage-a-web-console-ui#AC-1]', () => {
  assert.equal(eakbConnectionOf(null), null);
  assert.equal(eakbConnectionOf({}), null);
  assert.equal(eakbConnectionState(null), 'unknown');
  assert.equal(eakbConnectionState({ configured: false, endpointHost: null }), 'notConfigured');
  assert.equal(eakbConnectionState({ configured: true, endpointHost: null }), 'configured');
  const connection = eakbConnectionOf({ connection: { configured: true, endpointHost: 'kb.local' } });
  assert.equal(eakbConnectionState(connection), 'configuredWithHost');
  assert.deepEqual(eakbConnectionFromHealth(HEALTH), { configured: true, endpointHost: 'kb.local:8080' });
});

test('health probe result maps to a message state and vars [AC:stage-a-web-console-ui#AC-1]', () => {
  assert.equal(eakbHealthState(HEALTH), 'reachable');
  assert.equal(eakbHealthState({ ...HEALTH, reachable: false, error: 'timeout' }), 'unreachable');
  assert.equal(eakbHealthState({ ...HEALTH, configured: false, reachable: false }), 'notConfigured');
  const reachableVars = eakbHealthVars(HEALTH);
  assert.equal(reachableVars.latency, '42');
  assert.equal(reachableVars.status, 'ok');
  assert.equal(reachableVars.error, '-');
  const failedVars = eakbHealthVars({ ...HEALTH, latencyMs: null, status: null, error: 'boom' });
  assert.equal(failedVars.latency, '-');
  assert.equal(failedVars.status, '-');
  assert.equal(failedVars.error, 'boom');
});

test('secret scanners detect nested credential fields and leaked key strings [AC:stage-a-web-console-ui#AC-1]', () => {
  assert.equal(eakbPayloadContainsSecret({ apiKey: 'sk-live-secret' }), true);
  assert.equal(eakbPayloadContainsSecret({ nested: { token: 'tok-live' } }), true);
  assert.equal(eakbPayloadContainsSecret({ headers: { authorization: 'Bearer abc' } }), true);
  assert.equal(eakbPayloadContainsSecret({ api_key: 'sk-live-secret' }), true);
  assert.equal(eakbPayloadContainsSecret({ secret: 'hidden' }), true);
  assert.equal(eakbPayloadContainsSecret({ apiKey: '' }), false);
  assert.equal(eakbPayloadContainsSecret({ nested: { token: '' } }), false);
  assert.equal(eakbPayloadContainsSecret({ configured: true, endpointHost: 'kb.local' }), false);
  assert.equal(eakbTextContainsSecret('leaked sk-live-secret in body', ['sk-live-secret']), true);
  assert.equal(eakbTextContainsSecret('EAKB_API_KEY=sk-live-secret'), true);
  assert.equal(eakbTextContainsSecret('connection host kb.local'), false);
});

test('eakb copy has identical zh/en keys for every field and state [AC:stage-a-web-console-ui#AC-5] [AC:stage-a-p0-flywheel#AC-5]', () => {
  const zhKeys = collectKeys(zh.settingsEntries.eakb).sort();
  const enKeys = collectKeys(en.settingsEntries.eakb).sort();
  assert.deepEqual(enKeys, zhKeys);
  for (const field of ['enabled', 'baseUrl', 'defaultCorpusId', 'defaultAuthorityTier', 'timeoutMs', 'autoDistillOnResolve']) {
    assert.ok(zhKeys.includes(`fields.${field}.label`), field);
    assert.ok(zhKeys.includes(`fields.${field}.hint`), field);
  }
  for (const state of ['unknown', 'notConfigured', 'configured', 'configuredWithHost']) {
    assert.ok(zhKeys.includes(`connection.${state}`), state);
  }
  for (const state of ['check', 'reachable', 'unreachable', 'notConfigured']) {
    assert.ok(zhKeys.includes(`health.${state}`), state);
  }
  assert.ok(zhKeys.includes('validation.invalidBaseUrl'));
  for (const tier of ['l1_verified_agent', 'l2_agent_draft']) {
    assert.ok(zhKeys.includes(`tiers.${tier}`), tier);
  }
});
