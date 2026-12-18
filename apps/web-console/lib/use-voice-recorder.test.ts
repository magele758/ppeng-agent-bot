import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RECORDER_MIME_CANDIDATES,
  createVoiceRecorder,
  pickRecorderMimeType,
  useVoiceRecorder,
  voiceFileExt,
  voiceNoteFile,
  type RecorderLike,
  type RecorderStream,
  type VoiceRecorderHost,
} from './use-voice-recorder.ts';


test(`recorder mime preference and voice file extension [AC:multimodal-chat-flow#AC-1] [AC:multimodal-chat-flow#AC-3] [AC:multimodal-chat-flow#AC-8]`, () => {
  const seen: string[] = [];
  const mime = pickRecorderMimeType((candidate) => {
    seen.push(candidate);
    return candidate === 'audio/mp4';
  });
  assert.deepEqual(seen, ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4']);
  assert.equal(mime, 'audio/mp4');
  assert.equal(pickRecorderMimeType(() => false), '');
  assert.deepEqual([...RECORDER_MIME_CANDIDATES], ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg']);
  assert.equal(voiceFileExt('audio/webm;codecs=opus'), 'webm');
  assert.equal(voiceFileExt('audio/mp4'), 'mp4');
  assert.equal(voiceFileExt('audio/ogg'), 'ogg');
  const file = voiceNoteFile([new Blob(['hi'])], 'audio/webm;codecs=opus', 42);
  assert.equal(file.name, 'voice-note-42.webm');
  assert.equal(file.type, 'audio/webm;codecs=opus');
  assert.equal(typeof useVoiceRecorder, 'function');
});

function fakeHost(mime: string, failMic = false): { host: VoiceRecorderHost; ticks: Array<() => void>; stops: string[] } {
  const ticks: Array<() => void> = [];
  const stops: string[] = [];
  const stream: RecorderStream = { getTracks: () => [{ stop: () => stops.push('track') }] };
  const recorder: RecorderLike = {
    state: 'inactive',
    ondataavailable: null,
    onstop: null,
    start() {
      this.state = 'recording';
      this.ondataavailable?.({ data: new Blob(['hi'], { type: mime }) });
    },
    stop() {
      this.state = 'inactive';
      const done = this.onstop;
      queueMicrotask(() => done?.());
    },
  };
  const host: VoiceRecorderHost = {
    supported: true,
    isTypeSupported: (candidate) => candidate === mime,
    getUserMedia: async () => {
      if (failMic) throw new Error('denied');
      return stream;
    },
    createRecorder: () => recorder,
    now: () => now,
    schedule: (tick) => {
      ticks.push(tick);
      return () => { ticks.splice(ticks.indexOf(tick), 1); };
    },
  };
  let now = 1_000;
  host.now = () => now;
  return { host, ticks, stops, get now() { return now; }, set now(value: number) { now = value; } } as ReturnType<typeof fakeHost> & { now: number };
}

test(`stop yields a voice-note file and cancel drops it [AC:multimodal-chat-flow#AC-1] [AC:multimodal-chat-flow#AC-3] [AC:multimodal-chat-flow#AC-8]`, async () => {
  const rig = fakeHost('audio/webm;codecs=opus');
  const rec = createVoiceRecorder(rig.host);
  assert.equal(rec.supported, true);
  await rec.start();
  assert.equal(rec.getState().recording, true);
  rig.now = 2_500;
  for (const tick of [...rig.ticks]) tick();
  assert.equal(rec.getState().elapsedMs, 1_500);
  const file = await rec.stop();
  assert.equal(file?.name, 'voice-note-2500.webm');
  assert.equal(await file?.text(), 'hi');
  assert.equal(rec.getState().recording, false);
  assert.equal(rig.stops.includes('track'), true);

  await rec.start();
  const pending = rec.stop();
  rec.cancel();
  assert.equal(await pending, null);
  assert.equal(rec.getState().recording, false);
});

test(`cancel during getUserMedia releases both tracks and does not start [AC:multimodal-chat-flow#AC-3]`, async () => {
  let resolveMic: (stream: RecorderStream) => void = () => {};
  const mic = new Promise<RecorderStream>((resolve) => {
    resolveMic = resolve;
  });
  const stopped: string[] = [];
  const tracks = [
    { stop: () => stopped.push('a') },
    { stop: () => stopped.push('b') },
  ];
  const stream: RecorderStream = { getTracks: () => tracks };
  let created = 0;
  let started = 0;
  let armed = 0;
  const host: VoiceRecorderHost = {
    supported: true,
    isTypeSupported: () => true,
    getUserMedia: () => mic,
    createRecorder: () => {
      created += 1;
      const recorder: RecorderLike = {
        state: 'inactive',
        ondataavailable: null,
        onstop: null,
        start() { started += 1; },
        stop() {},
      };
      return recorder;
    },
    now: () => 0,
    schedule: () => {
      armed += 1;
      return () => {};
    },
  };
  const rec = createVoiceRecorder(host);
  const pending = rec.start();
  rec.cancel();
  resolveMic(stream);
  await pending;
  assert.deepEqual(stopped, ['a', 'b']);
  assert.equal(created, 0);
  assert.equal(started, 0);
  assert.equal(armed, 0);
  assert.equal(rec.getState().recording, false);
  assert.equal(rec.getState().error, null);
});

test(`missing mime or microphone surfaces mic_unavailable [AC:multimodal-chat-flow#AC-1] [AC:multimodal-chat-flow#AC-3] [AC:multimodal-chat-flow#AC-8]`, async () => {
  const denied = createVoiceRecorder(fakeHost('audio/ogg', true).host);
  await denied.start();
  assert.equal(denied.getState().error, 'mic_unavailable');
  assert.equal(denied.getState().recording, false);

  const unsupported = createVoiceRecorder({
    ...fakeHost('audio/ogg').host,
    isTypeSupported: () => false,
  });
  await unsupported.start();
  assert.equal(unsupported.getState().error, 'mic_unavailable');
  assert.equal(await unsupported.stop(), null);
});
