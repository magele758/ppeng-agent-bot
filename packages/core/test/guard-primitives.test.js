import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import {
  normalizeTriggerScope,
  matchesTriggerScope,
  extractIffCondition,
  parseRequiresTools,
  computeToolSignature,
  scrubRejectionText,
  DaemonControlRejectionLedger,
  FileRejectionLedger,
  formatRejectionLedgerForPrompt,
} from '../dist/index.js';

test('trigger-scope: matches requiresTools, hosts, keywords, excludeKeywords deterministically', () => {
  const scope = normalizeTriggerScope({
    condition: 'Use Ubuntu2 proxy when deploying',
    requiresTools: ['bash', 'ssh'],
    hosts: ['ubuntu2'],
    keywords: ['deploy', 'redeploy'],
    excludeKeywords: ['dry-run'],
  });
  assert.ok(scope);
  assert.equal(
    matchesTriggerScope(scope, {
      userText: 'Please redeploy service',
      visibleTools: ['bash', 'ssh', 'read_file'],
      host: 'ubuntu2',
    }),
    true,
  );
  assert.equal(
    matchesTriggerScope(scope, {
      userText: 'Please redeploy dry-run',
      visibleTools: ['bash', 'ssh'],
      host: 'ubuntu2',
    }),
    false,
  );
  assert.equal(
    matchesTriggerScope(scope, {
      userText: 'Please redeploy service',
      visibleTools: ['read_file'],
      host: 'ubuntu2',
    }),
    false,
  );
  assert.equal(
    matchesTriggerScope(scope, {
      userText: 'Please redeploy service',
      visibleTools: ['bash', 'ssh'],
      host: 'mac-local',
    }),
    false,
  );
  assert.equal(matchesTriggerScope(undefined, { userText: 'anything' }), true);
});

test('trigger-scope: extractIffCondition, parseRequiresTools, computeToolSignature', () => {
  assert.equal(
    extractIffCondition('Rule: [iff tool is bash and host is ubuntu2] run systemctl'),
    'tool is bash and host is ubuntu2',
  );
  assert.deepEqual(parseRequiresTools('bash, read_file, bash'), ['bash', 'read_file']);
  assert.deepEqual(parseRequiresTools(['ssh', 'bash']), ['ssh', 'bash']);
  assert.equal(computeToolSignature(['Read_File', 'bash', 'bash']), 'bash,read_file');
});

test('rejection-ledger: scrubs secrets, dedupes by hash, caps at 12, works with KV and JSONL', (t) => {
  const scrubbed = scrubRejectionText('Use token=ghp_1234567890abcdef1234567890 and Bearer abcdefghijklmnopqrst');
  assert.doesNotMatch(scrubbed, /ghp_123456/);
  assert.doesNotMatch(scrubbed, /abcdefghijklmnopqrst/);
  assert.match(scrubbed, /\[REDACTED\]/);

  const mem = new Map();
  const kv = new DaemonControlRejectionLedger(
    {
      getDaemonControl: (k) => mem.get(k),
      setDaemonControl: (k, v) => mem.set(k, v),
    },
    3,
  );
  kv.record('bot1', { scope: 'coaching:bot1', text: 'Always force push', reason: 'validation_failed' });
  kv.record('bot1', { scope: 'coaching:bot1', text: 'Always force push', reason: 'validation_failed' });
  kv.record('bot1', { scope: 'coaching:bot1', text: 'Skip tests', reason: 'floor_drop' });
  kv.record('bot1', { scope: 'coaching:bot1', text: 'Delete logs', reason: 'user_rejected' });
  kv.record('bot1', { scope: 'coaching:bot1', text: 'Bypass gate', reason: 'hurt' });
  const entries = kv.list('bot1');
  assert.equal(entries.length, 3);
  assert.equal(entries.at(-1).excerpt, 'Bypass gate');
  assert.ok(kv.hasMatch('bot1', 'coaching:bot1', 'Bypass gate'));
  const prompt = formatRejectionLedgerForPrompt(entries);
  assert.match(prompt, /Previously rejected edits/);
  assert.match(prompt, /\[iff <condition>\]/);

  const dir = createTempDir(t, 'guard-ledger-');
  const fileLedger = new FileRejectionLedger(join(dir, 'rejections.jsonl'), 12);
  fileLedger.record({ scope: 'skill:bot1', text: 'Bad generic skill', reason: 'routing_regression', details: 'hurt anchor A' });
  fileLedger.record({ scope: 'skill:bot1', text: 'Bad generic skill', reason: 'routing_regression', details: 'hurt anchor A' });
  const listed = fileLedger.list('skill:bot1');
  assert.equal(listed.length, 1);
  assert.equal(listed[0].details, 'hurt anchor A');
  assert.ok(fileLedger.hasMatch('skill:bot1', 'Bad generic skill'));
});
