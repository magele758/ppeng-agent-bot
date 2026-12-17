import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { SqliteStateStore } from '../dist/storage.js';
import {
  DEFAULT_REALTIME_VOICE_SETTINGS,
  REALTIME_VOICE_SETTINGS_KEY,
  deriveRealtimeHealthUrl,
  readRealtimeVoiceSettings,
  toWireAudioFormat,
  validateRealtimeEndpointUrl,
  writeRealtimeVoiceSettings,
  type RealtimeVoiceSettings,
} from '../dist/realtime-voice/index.js';

const WS = 'ws://relay.example.test:8795/v1/realtime';
const WSS = 'wss://voice.example.com/v1/realtime?model=fish';

interface MemoryStore {
  writes: number;
  getDaemonControl<T>(key: string): T | undefined;
  setDaemonControl(key: string, value: unknown): void;
}

function memoryStore(initial?: unknown): MemoryStore {
  const bag = new Map<string, unknown>();
  if (initial !== undefined) bag.set(REALTIME_VOICE_SETTINGS_KEY, initial);
  const store: MemoryStore = {
    writes: 0,
    getDaemonControl<T>(key: string): T | undefined {
      return bag.get(key) as T | undefined;
    },
    setDaemonControl(key: string, value: unknown) {
      store.writes += 1;
      bag.set(key, structuredClone(value));
    },
  };
  return store;
}

function saved(store: MemoryStore): RealtimeVoiceSettings {
  return readRealtimeVoiceSettings(store);
}

test('[AC:realtime-voice#AC-1] defaults stay off and introduce no RAW_AGENT_ switch', () => {
  const store = memoryStore();
  const settings = readRealtimeVoiceSettings(store);
  assert.deepEqual(settings, DEFAULT_REALTIME_VOICE_SETTINGS);
  assert.equal(settings.enabled, false);
  assert.equal(settings.endpointUrl, '');
  assert.equal(settings.audioFormat, 'pcm_24khz');
  assert.equal(settings.enableTools, true);
  assert.equal(settings.persistTranscript, true);
  assert.equal(settings.voiceLabel, 'Lydia (audio-book / Koto)');
  assert.equal(REALTIME_VOICE_SETTINGS_KEY, 'realtime_voice_settings');
  assert.equal(store.writes, 0);

  const srcDir = fileURLToPath(new URL('../src/realtime-voice/', import.meta.url));
  const settingsSrc = readFileSync(join(srcDir, 'settings.ts'), 'utf8');
  const indexSrc = readFileSync(join(srcDir, 'index.ts'), 'utf8');
  assert.equal(settingsSrc.includes('RAW_AGENT_'), false);
  assert.equal(indexSrc.includes('RAW_AGENT_'), false);
  assert.equal(settingsSrc.includes('process.env'), false);
});

test('[AC:realtime-voice#AC-1] a settings patch persists immediately and keeps unrelated fields', () => {
  const store = memoryStore();
  const written = writeRealtimeVoiceSettings(store, {
    enabled: true,
    endpointUrl: `  ${WS}  `,
    instructions: '  speak briefly  ',
    audioFormat: 'g711_ulaw_8khz',
    enableTools: false,
    persistTranscript: false,
    voiceLabel: '  Lydia  ',
  });
  assert.deepEqual(written, {
    enabled: true,
    endpointUrl: WS,
    instructions: 'speak briefly',
    audioFormat: 'g711_ulaw_8khz',
    enableTools: false,
    persistTranscript: false,
    voiceLabel: 'Lydia',
  });
  assert.deepEqual(saved(store), written);
  assert.equal(store.writes, 1);

  const patched = writeRealtimeVoiceSettings(store, { instructions: 'keep the call short' });
  assert.equal(patched.endpointUrl, WS);
  assert.equal(patched.enabled, true);
  assert.equal(patched.audioFormat, 'g711_ulaw_8khz');
  assert.equal(patched.enableTools, false);
  assert.equal(patched.instructions, 'keep the call short');
  assert.equal(store.writes, 2);
  assert.deepEqual(DEFAULT_REALTIME_VOICE_SETTINGS, {
    enabled: false,
    endpointUrl: '',
    instructions: '',
    audioFormat: 'pcm_24khz',
    enableTools: true,
    persistTranscript: true,
    voiceLabel: 'Lydia (audio-book / Koto)',
  });
});

test('[AC:realtime-voice#AC-1] disabled settings may keep an empty endpoint and do not require a restart', () => {
  const store = memoryStore();
  const off = writeRealtimeVoiceSettings(store, {
    enabled: false,
    endpointUrl: '   ',
    voiceLabel: 'Lydia (audio-book / Koto)',
  });
  assert.equal(off.enabled, false);
  assert.equal(off.endpointUrl, '');
  assert.equal(deriveRealtimeHealthUrl(off.endpointUrl), '');

  const withUrl = writeRealtimeVoiceSettings(store, { endpointUrl: WS });
  assert.equal(withUrl.enabled, false);
  assert.equal(withUrl.endpointUrl, WS);
  const disabledAgain = writeRealtimeVoiceSettings(store, { enabled: false, endpointUrl: '' });
  assert.equal(disabledAgain.enabled, false);
  assert.equal(disabledAgain.endpointUrl, '');
});

test('[AC:realtime-voice#AC-1] illegal endpoints, formats, lengths, booleans, and unknown keys are rejected', () => {
  const store = memoryStore();
  writeRealtimeVoiceSettings(store, { voiceLabel: 'kept' });
  const before = saved(store);
  const writes = store.writes;

  const rejected: Array<[Partial<RealtimeVoiceSettings>, RegExp]> = [
    [{ endpointUrl: 'http://127.0.0.1:8795/v1/realtime' }, /ws:\/\/ or wss:\/\//],
    [{ endpointUrl: 'https://voice.example.com/v1/realtime' }, /ws:\/\/ or wss:\/\//],
    [{ endpointUrl: 'ftp://voice.example.com/v1/realtime' }, /ws:\/\/ or wss:\/\//],
    [{ endpointUrl: 'not a url' }, /ws:\/\/ or wss:\/\//],
    [{ enabled: true, endpointUrl: '' }, /required when realtime voice is enabled/],
    [{ enabled: true, endpointUrl: '   ' }, /required when realtime voice is enabled/],
    [{ endpointUrl: 'ws://' }, /ws:\/\/ or wss:\/\//],
    [{ endpointUrl: 'ws://:8795/v1' }, /ws:\/\/ or wss:\/\//],
    [{ audioFormat: 'mp3' as RealtimeVoiceSettings['audioFormat'] }, /pcm_24khz or g711_ulaw_8khz/],
    [{ instructions: 'a'.repeat(8001) }, /at most 8000/],
    [{ voiceLabel: 'v'.repeat(121) }, /at most 120/],
    [{ enabled: 'true' as unknown as boolean }, /Invalid enabled/],
    [{ enableTools: 1 as unknown as boolean }, /Invalid enableTools/],
    [{ persistTranscript: null as unknown as boolean }, /Invalid persistTranscript/],
    [{ endpointUrl: 8795 as unknown as string }, /Invalid endpointUrl/],
  ];

  for (const [patch, pattern] of rejected) {
    assert.throws(() => writeRealtimeVoiceSettings(store, patch), pattern);
  }
  assert.throws(() => writeRealtimeVoiceSettings(store, { leaked: true } as Partial<RealtimeVoiceSettings>), /Unknown setting leaked/);
  assert.throws(() => writeRealtimeVoiceSettings(store, null as unknown as Partial<RealtimeVoiceSettings>), /Invalid settings patch/);
  assert.throws(() => writeRealtimeVoiceSettings(store, [] as unknown as Partial<RealtimeVoiceSettings>), /Invalid settings patch/);
  assert.equal(store.writes, writes);
  assert.deepEqual(saved(store), before);
});

test('[AC:realtime-voice#AC-1] boundary lengths and both audio formats are accepted', () => {
  const store = memoryStore();
  const instructions = `  ${'a'.repeat(8000)}  `;
  const voiceLabel = ` ${'v'.repeat(120)} `;
  const savedSettings = writeRealtimeVoiceSettings(store, {
    enabled: true,
    endpointUrl: 'WS://Voice.Example.com:8795/v1/realtime',
    instructions,
    voiceLabel,
    audioFormat: 'pcm_24khz',
  });
  assert.equal(savedSettings.instructions.length, 8000);
  assert.equal(savedSettings.voiceLabel.length, 120);
  assert.equal(savedSettings.endpointUrl, 'WS://Voice.Example.com:8795/v1/realtime');
  assert.deepEqual(toWireAudioFormat('pcm_24khz'), { type: 'audio/pcm', rate: 24000 });
  assert.deepEqual(toWireAudioFormat(savedSettings.audioFormat), { type: 'audio/pcm', rate: 24000 });

  const ulaw = writeRealtimeVoiceSettings(store, { audioFormat: 'g711_ulaw_8khz' });
  assert.equal(ulaw.audioFormat, 'g711_ulaw_8khz');
  assert.deepEqual(toWireAudioFormat('g711_ulaw_8khz'), { type: 'audio/pcmu' });
  assert.throws(() => toWireAudioFormat('wav' as RealtimeVoiceSettings['audioFormat']), /pcm_24khz or g711_ulaw_8khz/);
});

test('[AC:realtime-voice#AC-1] read ignores missing, non-object, and unknown stored keys', () => {
  assert.deepEqual(readRealtimeVoiceSettings(memoryStore(undefined)), DEFAULT_REALTIME_VOICE_SETTINGS);
  assert.deepEqual(readRealtimeVoiceSettings(memoryStore(null)), DEFAULT_REALTIME_VOICE_SETTINGS);
  assert.deepEqual(readRealtimeVoiceSettings(memoryStore('realtime_voice_settings')), DEFAULT_REALTIME_VOICE_SETTINGS);
  assert.deepEqual(readRealtimeVoiceSettings(memoryStore([])), DEFAULT_REALTIME_VOICE_SETTINGS);

  const partial = readRealtimeVoiceSettings(memoryStore({
    voiceLabel: 'Custom',
    leaked: true,
    enabled: undefined,
  }));
  assert.equal(partial.voiceLabel, 'Custom');
  assert.equal(partial.enabled, false);
  assert.equal('leaked' in partial, false);

  const view = readRealtimeVoiceSettings(memoryStore());
  view.enabled = true;
  view.endpointUrl = WS;
  assert.equal(readRealtimeVoiceSettings(memoryStore()).enabled, false);
  assert.equal(DEFAULT_REALTIME_VOICE_SETTINGS.enabled, false);
});

test('[AC:realtime-voice#AC-1] sqlite daemon_control keeps the saved settings across a new store handle', (t) => {
  const dir = createTempDir(t, 'rt-voice-settings-');
  const dbPath = join(dir, 'state.db');
  const first = new SqliteStateStore(dbPath);
  const written = writeRealtimeVoiceSettings(first, {
    enabled: true,
    endpointUrl: WS,
    instructions: '  hello  ',
    audioFormat: 'g711_ulaw_8khz',
    enableTools: false,
    persistTranscript: true,
    voiceLabel: ' Lydia ',
  });
  first.db.close();

  const second = new SqliteStateStore(dbPath);
  t.after(() => second.db.close());
  assert.deepEqual(readRealtimeVoiceSettings(second), written);
  assert.equal(second.getDaemonControl(REALTIME_VOICE_SETTINGS_KEY) && REALTIME_VOICE_SETTINGS_KEY, REALTIME_VOICE_SETTINGS_KEY);
});

test('[AC:realtime-voice#AC-1] @ppeng/agent-core re-exports every realtime-voice symbol', async () => {
  const voice = await import('../dist/realtime-voice/index.js');
  const pub = await import('../dist/exports/public.js');
  const entry = await import('../dist/index.js');
  const names = [
    'REALTIME_VOICE_SETTINGS_KEY',
    'DEFAULT_REALTIME_VOICE_SETTINGS',
    'readRealtimeVoiceSettings',
    'writeRealtimeVoiceSettings',
    'validateRealtimeEndpointUrl',
    'deriveRealtimeHealthUrl',
    'toWireAudioFormat',
  ] as const;
  for (const name of names) {
    assert.equal(pub[name], voice[name], name);
    assert.equal(entry[name], voice[name], name);
  }
  assert.equal(typeof voice.REALTIME_VOICE_SETTINGS_KEY, 'string');
  assert.equal(typeof voice.readRealtimeVoiceSettings, 'function');
  assert.equal(typeof voice.writeRealtimeVoiceSettings, 'function');
  assert.equal(typeof voice.validateRealtimeEndpointUrl, 'function');
  assert.equal(typeof voice.deriveRealtimeHealthUrl, 'function');
  assert.equal(typeof voice.toWireAudioFormat, 'function');
});

test('[AC:realtime-voice#AC-2] health URLs are derived locally for ws and wss endpoints', () => {
  assert.equal(deriveRealtimeHealthUrl(''), '');
  assert.equal(deriveRealtimeHealthUrl('   '), '');
  assert.equal(deriveRealtimeHealthUrl(WS), 'http://relay.example.test:8795/health');
  assert.equal(deriveRealtimeHealthUrl(`  ${WS}  `), 'http://relay.example.test:8795/health');
  assert.equal(deriveRealtimeHealthUrl(WSS), 'https://voice.example.com/health');
  assert.equal(
    deriveRealtimeHealthUrl('wss://voice.example.com:443/v1/realtime'),
    'https://voice.example.com/health'
  );
  assert.equal(
    deriveRealtimeHealthUrl('ws://voice.example.com:80/custom/path?x=1#frag'),
    'http://voice.example.com/health'
  );
  assert.equal(
    deriveRealtimeHealthUrl('ws://[::1]:8795/v1/realtime'),
    'http://[::1]:8795/health'
  );
  assert.throws(
    () => deriveRealtimeHealthUrl('ws://user:secret@127.0.0.1:8795/v1/realtime'),
    /Invalid endpointUrl/
  );
  assert.throws(
    () => validateRealtimeEndpointUrl('ws://user:secret@127.0.0.1:8795/v1/realtime'),
    /Invalid endpointUrl/
  );
  assert.equal(validateRealtimeEndpointUrl(` ${WS} `), WS);
  assert.equal(deriveRealtimeHealthUrl(validateRealtimeEndpointUrl(WSS)), 'https://voice.example.com/health');
});

test('[AC:realtime-voice#AC-2] invalid endpoints fail health derivation without throwing away saved settings', () => {
  const store = memoryStore();
  writeRealtimeVoiceSettings(store, { enabled: false, endpointUrl: WS });
  const bad = [
    'http://127.0.0.1:8795/health',
    'https://voice.example.com/health',
    'not a url',
    'ws://',
    'ws://:8795/v1',
  ];
  for (const raw of bad) {
    assert.throws(() => deriveRealtimeHealthUrl(raw), /Invalid endpointUrl/);
    assert.throws(() => validateRealtimeEndpointUrl(raw), /Invalid endpointUrl/);
  }
  assert.throws(() => deriveRealtimeHealthUrl(undefined as unknown as string), /Invalid endpointUrl/);
  assert.equal(saved(store).endpointUrl, WS);
  assert.equal(deriveRealtimeHealthUrl(saved(store).endpointUrl), 'http://relay.example.test:8795/health');
  assert.throws(
    () => writeRealtimeVoiceSettings(store, JSON.parse('{"__proto__":{"polluted":true}}') as Partial<RealtimeVoiceSettings>),
    /Unknown setting __proto__/
  );
  assert.throws(
    () => writeRealtimeVoiceSettings(store, { constructor: 'x' } as unknown as Partial<RealtimeVoiceSettings>),
    /Unknown setting constructor/
  );
});

test('[AC:realtime-voice#AC-2] a not-yet-saved endpoint still derives a health URL', () => {
  const pending = 'wss://pending.example.com:9443/v1/realtime';
  assert.equal(validateRealtimeEndpointUrl(pending), pending);
  assert.equal(deriveRealtimeHealthUrl(pending), 'https://pending.example.com:9443/health');
  const store = memoryStore();
  assert.equal(deriveRealtimeHealthUrl(readRealtimeVoiceSettings(store).endpointUrl), '');
  const draft = 'ws://10.0.0.8:8795/v1/realtime';
  assert.equal(deriveRealtimeHealthUrl(draft), 'http://10.0.0.8:8795/health');
  assert.equal(saved(store).endpointUrl, '');
});
