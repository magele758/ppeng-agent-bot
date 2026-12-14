import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { findSecretLikeContent, SkillCaptureService, skillRejectionLedgerPath } from '../dist/skill-proposals/index.js';
import {
  normalizeTriggerScope,
  matchesTriggerScope,
  extractIffCondition,
  canonicalizeIffCondition,
  parseRequiresTools,
  computeToolSignature,
  computeRuleHash,
  scrubRejectionText,
  DaemonControlRejectionLedger,
  DEFAULT_REJECTION_LOCK_STALE_MS,
  DEFAULT_REJECTION_LOCK_WAIT_MS,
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

test('trigger-scope: parses tool names from well-formed fallback lists', () => {
  assert.equal(
    extractIffCondition('Rule: [iff tool is bash and host is ubuntu2] run systemctl'),
    'tool is bash and host is ubuntu2',
  );
  assert.deepEqual(parseRequiresTools('bash, read_file, bash'), ['bash', 'read_file']);
  assert.deepEqual(parseRequiresTools(`["bash", 'read_file', mcp__host__tool]`), ['bash', 'read_file', 'mcp__host__tool']);
  assert.deepEqual(parseRequiresTools(['ssh', 'bash']), ['ssh', 'bash']);
  assert.deepEqual(parseRequiresTools('[read_file, grep] extra'), []);
  assert.deepEqual(parseRequiresTools(`bash, read/file, "grep, write_file`), ['bash', 'write_file']);
});

test('trigger-scope: bounds tool signatures and ignores case, order, and duplicates', () => {
  const signature = computeToolSignature(['Read_File', 'bash', 'bash']);
  assert.match(signature, /^[a-f0-9]{16}$/);
  assert.equal(signature, computeToolSignature(['Bash', 'read_file']));
  assert.notEqual(signature, computeToolSignature(['Bash', 'write_file']));
  assert.equal(computeToolSignature([]), 'e3b0c44298fc1c14');
  assert.match(computeToolSignature(Array.from({ length: 1000 }, (_, i) => `tool_${i}`)), /^[a-f0-9]{16}$/);
});

test('trigger-scope: rejects condition-only and noisy keyword scopes', () => {
  const condition = 'only on Ubuntu2';
  assert.throws(
    () => normalizeTriggerScope({ condition, keywords: [' '] }),
    { message: 'triggerScope.condition requires at least one structured constraint' },
  );
  assert.equal(matchesTriggerScope({ condition }, { userText: 'deploy', host: 'mac' }), false);
  assert.throws(() => normalizeTriggerScope({ keywords: ['a'] }), /triggerScope\.keywords/);
  assert.throws(() => normalizeTriggerScope({ keywords: ['to'] }), /entry too short/);
  assert.throws(() => normalizeTriggerScope({ keywords: ['in'] }), /entry too short/);
  assert.throws(() => normalizeTriggerScope({ excludeKeywords: ['on'] }), /entry too short/);
  assert.throws(() => normalizeTriggerScope({ excludeKeywords: ['!?'] }), /triggerScope\.excludeKeywords/);
  assert.deepEqual(normalizeTriggerScope({ condition, keywords: ['ship', 'api', '生产'] }).keywords, ['ship', 'api', '生产']);
  assert.equal(matchesTriggerScope(normalizeTriggerScope({ keywords: ['生产'] }), { userText: '请在生产发布' }), true);
});

test('trigger-scope: exclusions require user text and hosts match delimiter boundaries', () => {
  const exclusion = normalizeTriggerScope({ excludeKeywords: ['dry-run'] });
  for (const userText of [undefined, '', ' \t\n']) {
    assert.equal(matchesTriggerScope(exclusion, { userText }), false);
  }
  assert.equal(matchesTriggerScope(exclusion, { userText: 'deploy' }), true);
  const production = normalizeTriggerScope({ hosts: ['prod'] });
  for (const host of ['prod', 'PROD.internal', 'https://prod.internal:443']) {
    assert.equal(matchesTriggerScope(production, { host }), true, host);
  }
  for (const host of ['not-prod.example', 'production', 'preprod', 'prod-2']) {
    assert.equal(matchesTriggerScope(production, { host }), false, host);
  }
  assert.equal(matchesTriggerScope({ hosts: ['prod.internal'] }, { host: 'prodXinternal' }), false);
});

test('rejection-ledger: preserves canonical iff identity and blocks a 300-character proposal replay', async (t) => {
  const stateDir = createTempDir(t, 'guard-iff-');
  const ledger = new FileRejectionLedger(skillRejectionLedgerPath(stateDir));
  const service = new SkillCaptureService({
    stateDir,
    settingsStore: { getDaemonControl: () => ({ enabled: true }) },
    getBotId: () => 'bot1',
    listSkills: async () => [],
    getEvidence: () => 'Service shipped',
    complete: async () => '{}',
    reloadSkills: async () => {},
  });
  t.after(() => service.close());
  const longCondition = `When the host is ${'x'.repeat(283)}`;
  assert.equal(longCondition.length, 300);
  for (const condition of ['When  the host is PROD', longCondition]) {
    const summary = `Ship the service [iff ${condition}]`;
    const draft = { name: 'ship-service', description: 'Ship the service', reason: 'Worked', summary };
    await assert.rejects(service.suggest('s1', 'agent', { ...draft, body: '# Premature body' }), /before human confirmation/);
    const prior = ledger.hasMatch('skill:bot1', summary);
    assert.equal(canonicalizeIffCondition(condition), prior.signature.toLowerCase());
    if (condition === longCondition) {
      assert.equal(prior.signature.length, 300);
      await assert.rejects(service.suggest('s2', 'agent', draft), /Previously rejected suggestion/);
    }
  }
  const refined = await service.suggest('s3', 'agent', {
    name: 'ship-service', description: 'Ship the service', reason: 'Worked',
    summary: 'Ship the service [iff we are on a staging host]',
  });
  assert.equal(refined.status, 'pending');
  assert.equal(canonicalizeIffCondition('  WHEN\t the  host is PROD  '), 'when the host is prod');
  assert.equal(canonicalizeIffCondition(' \t '), undefined);
  assert.equal(canonicalizeIffCondition(undefined), undefined);
});

test('rejection-ledger: scrubs every skill validator credential category before hashing and persistence', (t) => {
  const file = join(createTempDir(t, 'guard-secrets-'), 'rejections.jsonl');
  const ledger = new FileRejectionLedger(file);
  const fixtures = [
    ['GitHub token', `github_pat_${'A9_'.repeat(12)}`],
    ['JWT', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signaturevalue'],
    ['credentials in connection string', 'postgres://appuser:s3cr3t-pass@db.internal:5432'],
    ['credentials in connection string', 'postgres://:s3cr3t-pass@db.internal'],
    ['Google API key', `AIza${'A0-_'.repeat(8)}`],
    ['npm token', `npm_${'B1'.repeat(12)}`],
    ['Hugging Face token', `hf_${'C2'.repeat(12)}`],
    ['private key block', '-----BEGIN PRIVATE KEY-----\nsynthetic-key-bytes\n-----END PRIVATE KEY-----'],
    ['private key block', '-----BEGIN OPENSSH PRIVATE KEY-----\nsynthetic-key-bytes'],
    ['OpenAI/Anthropic-style key', `sk-proj-${'D3'.repeat(12)}`],
    ['AWS access key id', `ASIA${'E4'.repeat(8)}`],
    ['Slack token', 'xoxs-F012345678'],
    ['bearer token', `Bearer ${'F5'.repeat(11)}~=`],
    ['Stripe key', `sk_live_${'G6'.repeat(8)}`],
    ['secret env assignment', 'APP_TOKEN=Z9#%^&!~'],
    ['token assignment', 'token":"Z9#%^&!~Z9#%^&!~"'],
    ['credential assignment', 'client-secret":"h234567890ABCDEF"'],
  ];
  for (const [category, secret] of fixtures) {
    assert.equal(findSecretLikeContent(secret), category);
    assert.equal(scrubRejectionText(secret), '[REDACTED]', category);
    const scope = 'skill:bot1';
    const text = `Rejected ${category} value ${secret}`;
    const input = { scope, text, reason: secret, details: secret, signature: secret };
    const entry = ledger.record(input);
    assert.equal(entry.ruleHash, computeRuleHash(scope, `Rejected ${category} value [REDACTED]`));
    assert.equal(entry.reason, '[REDACTED]');
    assert.equal(entry.details, '[REDACTED]');
    assert.equal(entry.signature, '[REDACTED]');
    assert.doesNotMatch(entry.excerpt, /synthetic-key-bytes|s3cr3t-pass/);
    assert.ok(!readFileSync(file, 'utf8').includes(secret));
  }
  assert.equal(scrubRejectionText('token=abcdEFG123'), '[REDACTED]');
  assert.equal(scrubRejectionText('webhook=abcdEFG123'), '[REDACTED]');
  assert.equal(scrubRejectionText('postgres://appuser:s3cr3t-pass@db.internal:5432/app'), '[REDACTED]/app');
  assert.equal(scrubRejectionText('eyJhbGciOiJIUzI1NiJ9.payloadsegment.signaturevalue'), '[REDACTED]');
});

test('rejection-ledger: scrubs legacy rows on read and during compaction', (t) => {
  const file = join(createTempDir(t, 'guard-old-secrets-'), 'rejections.jsonl');
  const secret = `github_pat_${'A9_'.repeat(12)}`;
  const legacy = {
    at: '2026-12-08T00:00:00.000Z', scope: 'skill:bot1', ruleHash: 'legacy',
    excerpt: secret, reason: 'secret', details: secret, signature: secret,
  };
  const rows = [legacy];
  const kv = new DaemonControlRejectionLedger({ getDaemonControl: () => rows, setDaemonControl() {} });
  const ledger = new FileRejectionLedger(file, 1);
  writeFileSync(file, `${JSON.stringify(legacy)}\n`.repeat(3));
  for (const entry of [kv.list('bot1')[0], ledger.list()[0]]) {
    assert.equal(entry.excerpt, '[REDACTED]');
    assert.equal(entry.details, '[REDACTED]');
    assert.equal(entry.signature, '[REDACTED]');
  }
  ledger.record({ scope: legacy.scope, text: 'Another rule', reason: 'rejected' });
  const persisted = readFileSync(file, 'utf8');
  assert.ok(!persisted.includes(secret));
  assert.equal(JSON.parse(persisted.split('\n')[0]).excerpt, '[REDACTED]');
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
  const file = join(dir, 'rejections.jsonl');
  const fileLedger = new FileRejectionLedger(file, 12);
  const input = { scope: 'skill:bot1', text: 'Bad generic skill', reason: 'routing_regression', details: 'hurt anchor A' };
  for (let i = 0; i < 200; i++) fileLedger.record(input);
  assert.equal(readFileSync(file, 'utf8').trimEnd().split('\n').length, 1);
  const listed = fileLedger.list('skill:bot1');
  assert.equal(listed.length, 1);
  assert.equal(listed[0].details, 'hurt anchor A');
  assert.ok(fileLedger.hasMatch('skill:bot1', 'Bad generic skill'));
  fileLedger.record({ ...input, details: 'hurt anchor B' });
  assert.equal(readFileSync(file, 'utf8').trimEnd().split('\n').length, 1);
  assert.equal(fileLedger.list()[0].details, 'hurt anchor B');
});

test('rejection-ledger: reads the bounded tail, compacts physical duplicates and discards corruption', (t) => {
  const file = join(createTempDir(t, 'guard-tail-'), 'rejections.jsonl');
  const ledger = new FileRejectionLedger(file, 2);
  const prefix = { scope: 'skill:old', text: 'old row', reason: 'rejected' };
  const latest = { scope: 'skill:new', text: 'recent row', reason: 'rejected' };
  const firstLine = `${JSON.stringify(ledger.record(prefix))}\n`;
  const lastLine = `${JSON.stringify(ledger.record(latest))}\n`;
  writeFileSync(file, `${firstLine}${'x'.repeat(512 * 1024)}\n${lastLine.repeat(8)}{torn`);
  assert.equal(ledger.hasMatch(prefix.scope, prefix.text), undefined);
  assert.ok(ledger.hasMatch(latest.scope, latest.text));
  ledger.record(latest);
  assert.equal(readFileSync(file, 'utf8'), lastLine);
  writeFileSync(file, lastLine.repeat(5));
  ledger.record(latest);
  assert.equal(readFileSync(file, 'utf8'), lastLine);
  for (let i = 0; i < 8; i++) ledger.record({ ...latest, text: `row ${i}` });
  assert.ok(readFileSync(file, 'utf8').trimEnd().split('\n').length <= 4);
  assert.deepEqual(ledger.list().map(({ excerpt }) => excerpt), ['row 6', 'row 7']);
});

test('rejection-ledger: stale lock is evicted and a fresh lock still excludes writers', (t) => {
  assert.equal(DEFAULT_REJECTION_LOCK_WAIT_MS, 5_000);
  assert.equal(DEFAULT_REJECTION_LOCK_STALE_MS, 15_000);
  const file = join(createTempDir(t, 'guard-lock-'), 'rejections.jsonl');
  const lock = `${file}.lock`;
  const ledger = new FileRejectionLedger(file, 12, { lockWaitMs: 100 });
  const input = { scope: 'skill:bot1', text: 'rejected edit', reason: 'validation_failed' };
  writeFileSync(lock, '');
  const started = performance.now();
  assert.throws(() => ledger.record(input), /lock/);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1_000, `fresh lock wait took ${elapsed}ms`);
  assert.equal(statSync(file, { throwIfNoEntry: false }), undefined);
  assert.ok(statSync(lock));
  const stale = new Date(Date.now() - 20_000);
  utimesSync(lock, stale, stale);
  assert.ok(ledger.record(input).ruleHash);
  assert.equal(statSync(lock, { throwIfNoEntry: false }), undefined);

  const zeroFile = join(createTempDir(t, 'guard-lock-zero-'), 'rejections.jsonl');
  const zeroLock = `${zeroFile}.lock`;
  writeFileSync(zeroLock, '');
  utimesSync(zeroLock, stale, stale);
  const zeroLedger = new FileRejectionLedger(zeroFile, 12, { lockWaitMs: 0 });
  const zeroStarted = performance.now();
  assert.ok(zeroLedger.record(input).ruleHash);
  assert.ok(performance.now() - zeroStarted < 500, 'stale eviction must not wait out lockWaitMs 0');
  assert.equal(statSync(zeroLock, { throwIfNoEntry: false }), undefined);
});

test('rejection-ledger: concurrent processes retain their entries through compaction', async (t) => {
  const file = join(createTempDir(t, 'guard-writers-'), 'rejections.jsonl');
  const moduleUrl = new URL('../dist/guard/rejection-ledger.js', import.meta.url).href;
  const script = `
    import { FileRejectionLedger } from ${JSON.stringify(moduleUrl)};
    const [file, writer] = process.argv.slice(1);
    const ledger = new FileRejectionLedger(file, 12);
    for (let i = 0; i < 30; i++) {
      ledger.record({ scope: 'skill:writer', text: \`edit \${writer} \${i % 3}\`, reason: \`attempt \${i}\` });
    }
  `;
  const run = promisify(execFile);
  await Promise.all(Array.from({ length: 4 }, (_, writer) => run(process.execPath, [
    '--input-type=module', '-e', script, file, String(writer),
  ])));
  const rows = readFileSync(file, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
  assert.equal(rows.length, 12);
  assert.equal(new Set(rows.map(({ ruleHash }) => ruleHash)).size, 12);
  assert.deepEqual(new Set(rows.map(({ reason }) => reason)), new Set(['attempt 27', 'attempt 28', 'attempt 29']));
  assert.equal(statSync(`${file}.lock`, { throwIfNoEntry: false }), undefined);
  assert.equal(statSync(`${file}.lock.evict`, { throwIfNoEntry: false }), undefined);
});

test('rejection-ledger: concurrent stale-lock evictors retain all entries without leaving lock artifacts', async (t) => {
  const file = join(createTempDir(t, 'guard-stale-evict-race-'), 'rejections.jsonl');
  const lock = `${file}.lock`;
  writeFileSync(lock, '');
  const stale = new Date(Date.now() - 20_000);
  utimesSync(lock, stale, stale);
  const moduleUrl = new URL('../dist/guard/rejection-ledger.js', import.meta.url).href;
  const script = `
    import { FileRejectionLedger } from ${JSON.stringify(moduleUrl)};
    const [file, writer] = process.argv.slice(1);
    const ledger = new FileRejectionLedger(file, 12);
    ledger.record({ scope: 'skill:evict', text: \`evictor-\${writer}\`, reason: 'stale-race' });
  `;
  const run = promisify(execFile);
  await Promise.all(Array.from({ length: 4 }, (_, writer) => run(process.execPath, [
    '--input-type=module', '-e', script, file, String(writer),
  ])));
  const rows = readFileSync(file, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
  assert.equal(rows.length, 4);
  assert.equal(new Set(rows.map(({ excerpt }) => excerpt)).size, 4);
  assert.equal(statSync(lock, { throwIfNoEntry: false }), undefined);
  assert.equal(statSync(`${lock}.evict`, { throwIfNoEntry: false }), undefined);
});
