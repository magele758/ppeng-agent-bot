import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  fakeIpEnvOverrides,
  fakeIpNoticeKey,
  fakeIpSaveNotice,
  searchUrlAfterSave,
  shownFakeIpMode
} from './fake-ip-mode.ts';

test('dropdown follows the effective Fake-IP policy when env overrides Lab [AC:fake-ip-settings-wiring#AC-4]', () => {
  assert.equal(shownFakeIpMode('auto', 'allow'), 'allow');
  assert.equal(shownFakeIpMode('deny', 'allow'), 'allow');
  assert.equal(shownFakeIpMode('deny', 'deny'), 'deny');
  assert.equal(shownFakeIpMode(undefined, undefined), 'auto');
  assert.equal(fakeIpEnvOverrides('deny', 'allow'), true);
  assert.equal(fakeIpEnvOverrides('allow', 'allow'), false);
  assert.equal(fakeIpSaveNotice('deny', 'allow'), 'env-hold');
  assert.equal(fakeIpSaveNotice('allow', 'allow'), 'saved');
  assert.equal(fakeIpNoticeKey('env-hold'), 'knowledge.ingestion.proxyFakeIpEnvHold');
  assert.equal(fakeIpNoticeKey('saved'), 'knowledge.ingestion.proxyFakeIpSaved');
  const source = readFileSync(new URL('./IngestionSettingsCard.tsx', import.meta.url), 'utf8');
  assert.match(source, /shownFakeIpMode\(props\.saved, props\.effective\)/);
  assert.match(source, /fakeIpEnvOverrides\(props\.saved, props\.effective\)/);
  assert.match(source, /fakeIpSaveNotice\(proxyFakeIpMode, data\.effective\?\.proxyFakeIpMode\)/);
});

test('saving Fake-IP keeps the visible search template in sync [AC:fake-ip-settings-wiring#AC-2]', () => {
  assert.equal(searchUrlAfterSave('https://example.com/?q={query}', ''), 'https://example.com/?q={query}');
  assert.equal(searchUrlAfterSave(undefined, 'https://example.com/?q={query}'), 'https://example.com/?q={query}');
  const source = readFileSync(new URL('./IngestionSettingsCard.tsx', import.meta.url), 'utf8');
  assert.match(source, /searchUrlAfterSave\(data\.effective\?\.searchUrl, data\.settings\.searchUrl\)/);
});
