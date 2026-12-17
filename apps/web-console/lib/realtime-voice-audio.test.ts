import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  REALTIME_FRAME_SAMPLES,
  REALTIME_PCM_SAMPLE_RATE,
  REALTIME_ULAW_SAMPLE_RATE,
  RealtimePlaybackQueue,
  computeRmsLevel,
  createSilentFrame,
  decodeAudioDeltaToFloat32,
  encodePcm16ToUlawBase64,
  int16ToBase64,
  pcm16Base64ToFloat32,
  startRealtimeMicCapture,
  ulawBase64ToFloat32,
  type CaptureAudioContextLike,
  type CaptureAudioNodeLike,
  type CaptureGainNodeLike,
  type CaptureWorkletNodeLike,
  type MicMediaDevicesLike,
  type PlaybackAudioBufferLike,
  type PlaybackAudioContextLike,
  type PlaybackBufferSourceLike,
} from './realtime-voice-audio.ts';

const WORKLET_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../public/realtime-capture-worklet.js',
);

interface WorkletPostedMessage {
  data: { pcm16: Int16Array; rms: number };
  transfer?: unknown[];
}

interface LoadedWorkletHarness {
  processorName: string;
  processor: {
    port: {
      onmessage: ((event: { data: unknown }) => void) | null;
      postMessage: (data: unknown, transfer?: unknown[]) => void;
    };
    process(inputs: Float32Array[][]): boolean;
  };
  messages: WorkletPostedMessage[];
  sendControl(data: unknown): void;
}

function loadWorkletInVm(sampleRate?: number): LoadedWorkletHarness {
  const source = fs.readFileSync(WORKLET_PATH, 'utf8');
  const messages: WorkletPostedMessage[] = [];
  let registeredName = '';
  let RegisteredCtor: (new () => LoadedWorkletHarness['processor']) | null = null;

  class MockAudioWorkletProcessor {
    port = {
      onmessage: null as ((event: { data: unknown }) => void) | null,
      postMessage: (data: unknown, transfer?: unknown[]) => {
        messages.push({ data: data as { pcm16: Int16Array; rms: number }, transfer });
      },
    };
  }

  const sandbox: Record<string, unknown> = {
    AudioWorkletProcessor: MockAudioWorkletProcessor,
    registerProcessor: (name: string, ctor: new () => LoadedWorkletHarness['processor']) => {
      registeredName = name;
      RegisteredCtor = ctor;
    },
    Int16Array,
    Float32Array,
    Math,
    Number,
    Boolean,
  };
  if (sampleRate !== undefined) {
    sandbox.sampleRate = sampleRate;
  }

  vm.runInNewContext(source, sandbox, { filename: 'realtime-capture-worklet.js' });
  assert.ok(RegisteredCtor, 'worklet must call registerProcessor');
  const processor = new (RegisteredCtor as new () => LoadedWorkletHarness['processor'])();
  return {
    processorName: registeredName,
    processor,
    messages,
    sendControl(data: unknown) {
      assert.ok(processor.port.onmessage, 'worklet must attach port.onmessage');
      processor.port.onmessage({ data });
    },
  };
}

interface MockSourceRecord {
  source: PlaybackBufferSourceLike;
  startedAt: number | null;
  stoppedCount: number;
  disconnectedCount: number;
  samples: Float32Array;
  sampleRate: number;
  throwOnStop: boolean;
}

function createMockPlaybackContext(initialState: 'running' | 'suspended' = 'running') {
  let currentTime = 10;
  let state: string = initialState;
  let resumeCalls = 0;
  let closeCalls = 0;
  const destination = { kind: 'destination' };
  const sources: MockSourceRecord[] = [];

  const ctx: PlaybackAudioContextLike = {
    get currentTime() {
      return currentTime;
    },
    get state() {
      return state;
    },
    destination,
    resume() {
      resumeCalls += 1;
      state = 'running';
      return Promise.resolve();
    },
    close() {
      closeCalls += 1;
      state = 'closed';
      return Promise.resolve();
    },
    createBuffer(_channels: number, length: number, sampleRate: number): PlaybackAudioBufferLike {
      const data = new Float32Array(new ArrayBuffer(length * 4));
      return {
        getChannelData(channel: number) {
          assert.equal(channel, 0);
          return data;
        },
        // Stash sampleRate for test inspection via cast
        ...({ _sampleRate: sampleRate } as object),
      };
    },
    createBufferSource(): PlaybackBufferSourceLike {
      const record: MockSourceRecord = {
        source: null as unknown as PlaybackBufferSourceLike,
        startedAt: null,
        stoppedCount: 0,
        disconnectedCount: 0,
        samples: new Float32Array(0),
        sampleRate: 0,
        throwOnStop: false,
      };
      const source: PlaybackBufferSourceLike = {
        buffer: null,
        onended: null,
        connect(dest: unknown) {
          assert.equal(dest, destination);
          return dest;
        },
        start(when = 0) {
          record.startedAt = when;
          if (source.buffer) {
            record.samples = new Float32Array(source.buffer.getChannelData(0));
            record.sampleRate = (source.buffer as unknown as { _sampleRate: number })._sampleRate;
          }
        },
        stop() {
          record.stoppedCount += 1;
          if (record.throwOnStop) throw new Error('InvalidStateError');
        },
        disconnect() {
          record.disconnectedCount += 1;
        },
      };
      record.source = source;
      sources.push(record);
      return source;
    },
  };

  return {
    ctx,
    sources,
    setCurrentTime(t: number) {
      currentTime = t;
    },
    getResumeCalls: () => resumeCalls,
    getCloseCalls: () => closeCalls,
  };
}

test('PCM16 base64 round-trip preserves values, subarray offsets, empty input, and ArrayBuffer backing [AC:realtime-voice#AC-3]', () => {
  const backing = new Int16Array([999, -32768, -16384, -1, 0, 1, 16384, 32767, -777]);
  const slice = backing.subarray(1, 8);
  assert.equal(slice.byteOffset, 2);

  const b64 = int16ToBase64(slice);
  assert.ok(b64.length > 0);

  const decoded = pcm16Base64ToFloat32(b64);
  assert.ok(decoded instanceof Float32Array);
  assert.ok(decoded.buffer instanceof ArrayBuffer);
  assert.equal(decoded.length, slice.length);

  for (let i = 0; i < slice.length; i += 1) {
    assert.ok(
      Math.abs(decoded[i] - slice[i] / 32768) < 1e-6,
      `sample ${i} mismatch: got ${decoded[i]}, expected ${slice[i] / 32768}`,
    );
  }
  assert.equal(decoded[0], -1);
  assert.equal(decoded[3], 0);

  assert.equal(int16ToBase64(new Int16Array(0)), '');
  const emptyDecoded = pcm16Base64ToFloat32('');
  assert.equal(emptyDecoded.length, 0);
  assert.ok(emptyDecoded.buffer instanceof ArrayBuffer);
});

test('G.711 u-law 24kHz->8kHz encode and decode preserve silence (0xFF), length (1920->640), and sine waveform [AC:realtime-voice#AC-3]', () => {
  const silent = createSilentFrame(REALTIME_FRAME_SAMPLES);
  const silentB64 = encodePcm16ToUlawBase64(silent);
  const silentRaw = Buffer.from(silentB64, 'base64');
  assert.equal(silentRaw.length, REALTIME_FRAME_SAMPLES / 3);
  assert.equal(silentRaw.length, 640);
  for (let i = 0; i < silentRaw.length; i += 1) {
    assert.equal(silentRaw[i], 0xff, `expected 0xFF silence byte at index ${i}`);
  }
  const decodedSilent = ulawBase64ToFloat32(silentB64);
  assert.equal(decodedSilent.length, 640);
  assert.ok(decodedSilent.buffer instanceof ArrayBuffer);
  assert.ok(decodedSilent.every((v) => v === 0));

  // Generate 400 Hz sine wave at 24 kHz (amplitude 0.6)
  const pcm24k = new Int16Array(REALTIME_FRAME_SAMPLES);
  const freq = 400;
  for (let i = 0; i < pcm24k.length; i += 1) {
    pcm24k[i] = Math.round(0.6 * 32767 * Math.sin((2 * Math.PI * freq * i) / REALTIME_PCM_SAMPLE_RATE));
  }
  const ulawB64 = encodePcm16ToUlawBase64(pcm24k);
  const decodedSine = ulawBase64ToFloat32(ulawB64);
  assert.equal(decodedSine.length, 640);

  let maxError = 0;
  for (let i = 0; i < decodedSine.length; i += 1) {
    const expected = (pcm24k[i * 3] + pcm24k[i * 3 + 1] + pcm24k[i * 3 + 2]) / (3 * 32768);
    maxError = Math.max(maxError, Math.abs(decodedSine[i] - expected));
  }
  // ITU-T G.711 u-law has ~3.1% max step quantization (~0.02 at 0.6 amplitude)
  assert.ok(maxError < 0.03, `u-law reconstruction error too large: ${maxError}`);

  assert.equal(encodePcm16ToUlawBase64(new Int16Array(2)), '');
});

test('decodeAudioDeltaToFloat32 dispatches pcm_24khz and g711_ulaw_8khz with correct sample rates [AC:realtime-voice#AC-3]', () => {
  const pcmSamples = new Int16Array([0, 16384, -16384, 8192, -8192, 0]);
  const pcmB64 = int16ToBase64(pcmSamples);
  const pcmDecoded = decodeAudioDeltaToFloat32(pcmB64, 'pcm_24khz');
  assert.equal(pcmDecoded.sampleRate, REALTIME_PCM_SAMPLE_RATE);
  assert.equal(pcmDecoded.samples.length, 6);
  assert.ok(Math.abs(pcmDecoded.samples[1] - 0.5) < 1e-6);

  const ulawB64 = encodePcm16ToUlawBase64(pcmSamples);
  const ulawDecoded = decodeAudioDeltaToFloat32(ulawB64, 'g711_ulaw_8khz');
  assert.equal(ulawDecoded.sampleRate, REALTIME_ULAW_SAMPLE_RATE);
  assert.equal(ulawDecoded.samples.length, 2);
});

test('createSilentFrame and computeRmsLevel handle default, custom, empty, and full-scale buffers [AC:realtime-voice#AC-3]', () => {
  const def = createSilentFrame();
  assert.equal(def.length, REALTIME_FRAME_SAMPLES);
  assert.equal(computeRmsLevel(def), 0);

  const custom = createSilentFrame(320);
  assert.equal(custom.length, 320);
  assert.ok(custom.every((v) => v === 0));
  assert.equal(createSilentFrame(-5).length, 0);

  assert.equal(computeRmsLevel(new Int16Array(0)), 0);

  const halfScale = new Int16Array(100).fill(16384);
  assert.ok(Math.abs(computeRmsLevel(halfScale) - 0.5) < 1e-5);

  const fullScale = new Int16Array(100).fill(-32768);
  assert.equal(computeRmsLevel(fullScale), 1);
});

test('AudioWorklet resamples 48kHz, 44.1kHz, and 24kHz to exact 24kHz 1920-sample frames [AC:realtime-voice#AC-3]', () => {
  // 1) 48 kHz: 30 render quanta of 128 samples = 3840 samples -> 1 frame of 1920 @ 24 kHz
  const h48 = loadWorkletInVm(48000);
  assert.equal(h48.processorName, 'realtime-capture');
  for (let q = 0; q < 30; q += 1) {
    const quantum = new Float32Array(128);
    for (let i = 0; i < 128; i += 1) {
      const sampleIdx = q * 128 + i;
      quantum[i] = 0.5 * Math.sin((2 * Math.PI * 500 * sampleIdx) / 48000);
    }
    assert.equal(h48.processor.process([[quantum]]), true);
  }
  assert.equal(h48.messages.length, 1);
  const frame48 = h48.messages[0].data.pcm16;
  assert.equal(frame48.length, REALTIME_FRAME_SAMPLES);
  assert.equal(h48.messages[0].transfer?.length, 1);
  assert.equal(h48.messages[0].transfer?.[0], frame48.buffer);
  const expectedRms48 = computeRmsLevel(frame48);
  assert.ok(Math.abs(h48.messages[0].data.rms - expectedRms48) < 1e-9);
  // RMS of 0.5 amplitude sine wave is 0.5 / sqrt(2) ~= 0.35355
  assert.ok(Math.abs(h48.messages[0].data.rms - 0.5 / Math.SQRT2) < 0.01);

  // 2) 24 kHz: 15 render quanta of 128 samples = 1920 samples -> 1 frame matching constant 0.25
  const h24 = loadWorkletInVm(24000);
  const constQuantum = new Float32Array(128).fill(0.25);
  for (let q = 0; q < 15; q += 1) {
    assert.equal(h24.processor.process([[constQuantum]]), true);
  }
  assert.equal(h24.messages.length, 1);
  const frame24 = h24.messages[0].data.pcm16;
  assert.equal(frame24.length, REALTIME_FRAME_SAMPLES);
  const expectedInt = Math.round(0.25 * 32767);
  assert.ok(frame24.every((v) => v === expectedInt));
  assert.ok(Math.abs(h24.messages[0].data.rms - expectedInt / 32768) < 1e-6);

  // 3) 44.1 kHz fractional ratio (1.8375:1): 147 * 24 = 3528 input samples = 1920 output samples exactly
  // Feed 147 quanta of 128 = 18816 samples = 10240 output samples = 5 full frames (9600 samples) + 640 remainder
  const h441 = loadWorkletInVm(44100);
  const halfQuantum = new Float32Array(128).fill(-0.5);
  for (let q = 0; q < 147; q += 1) {
    assert.equal(h441.processor.process([[halfQuantum]]), true);
  }
  assert.equal(h441.messages.length, 5);
  for (const msg of h441.messages) {
    assert.equal(msg.data.pcm16.length, REALTIME_FRAME_SAMPLES);
    assert.ok(msg.data.pcm16.every((v) => v === -16384));
    assert.ok(Math.abs(msg.data.rms - 0.5) < 1e-6);
  }

  // 4) Fallback when sampleRate is undefined -> defaults to 24 kHz
  const hDefault = loadWorkletInVm(undefined);
  for (let q = 0; q < 15; q += 1) {
    assert.equal(hDefault.processor.process([[constQuantum]]), true);
  }
  assert.equal(hDefault.messages.length, 1);
});

test('AudioWorklet mute keeps 80ms silence clock advancing with all-zero frames and zero speech leakage [AC:realtime-voice#AC-4]', () => {
  const h = loadWorkletInVm(48000);
  const loud = new Float32Array(128).fill(0.8);

  // Feed 10 quanta (1/3 of a frame) of loud speech, then mute mid-frame
  for (let q = 0; q < 10; q += 1) {
    assert.equal(h.processor.process([[loud]]), true);
  }
  assert.equal(h.messages.length, 0);

  h.sendControl({ type: 'mute', muted: true });

  // Finish the remaining 20 quanta of frame 1 while feeding loud audio: must flush on exact 30th quantum with ALL ZEROS
  for (let q = 0; q < 20; q += 1) {
    assert.equal(h.processor.process([[loud]]), true);
  }
  assert.equal(h.messages.length, 1);
  assert.equal(h.messages[0].data.rms, 0);
  assert.equal(h.messages[0].data.pcm16.length, REALTIME_FRAME_SAMPLES);
  assert.ok(h.messages[0].data.pcm16.every((v) => v === 0), 'partial speech must not leak after mute');

  // Frame 2 while muted AND with missing/empty inputs: must still advance 128-sample silence quantum and emit at 30 quanta
  for (let q = 0; q < 30; q += 1) {
    assert.equal(h.processor.process([[]]), true);
  }
  assert.equal(h.messages.length, 2);
  assert.equal(h.messages[1].data.rms, 0);
  assert.ok(h.messages[1].data.pcm16.every((v) => v === 0));

  // Unmute via shorthand control message and confirm live audio resumes cleanly
  h.sendControl({ muted: false });
  for (let q = 0; q < 30; q += 1) {
    assert.equal(h.processor.process([[loud]]), true);
  }
  assert.equal(h.messages.length, 3);
  assert.ok(h.messages[2].data.rms > 0.75);
  assert.ok(h.messages[2].data.pcm16.every((v) => v > 20000));

  // Stop message halts process()
  h.sendControl({ type: 'stop' });
  assert.equal(h.processor.process([[loud]]), false);
  assert.equal(h.messages.length, 3);
});

test('RealtimePlaybackQueue schedules gaplessly, interrupts immediately, and disposes cleanly [AC:realtime-voice#AC-3] [AC:realtime-voice#AC-4]', () => {
  const mock = createMockPlaybackContext('suspended');
  let createCalls = 0;
  const queue = new RealtimePlaybackQueue({
    createAudioContext: () => {
      createCalls += 1;
      return mock.ctx;
    },
  });

  // Lazily created: 0 buffered before first enqueue
  assert.equal(createCalls, 0);
  assert.equal(queue.bufferedSeconds, 0);

  // Empty chunk is a no-op
  queue.enqueue(new Float32Array(0));
  assert.equal(createCalls, 0);

  // Enqueue two 0.1s chunks at 24 kHz (2400 samples each)
  const chunkA = new Float32Array(2400).fill(0.25);
  const chunkB = new Float32Array(2400).fill(-0.25);
  queue.enqueue(chunkA, REALTIME_PCM_SAMPLE_RATE);
  assert.equal(createCalls, 1);
  assert.equal(mock.getResumeCalls(), 1);
  assert.equal(mock.sources.length, 1);
  assert.equal(mock.sources[0].startedAt, 10);
  assert.ok(Math.abs(queue.bufferedSeconds - 0.1) < 1e-9);

  queue.enqueue(chunkB, REALTIME_PCM_SAMPLE_RATE);
  assert.equal(mock.sources.length, 2);
  assert.ok(Math.abs((mock.sources[1].startedAt ?? 0) - 10.1) < 1e-9);
  assert.ok(Math.abs(queue.bufferedSeconds - 0.2) < 1e-9);

  // Simulate first source finishing naturally via onended
  mock.setCurrentTime(10.12);
  mock.sources[0].source.onended?.();
  assert.ok(Math.abs(queue.bufferedSeconds - 0.08) < 1e-9);

  // Enqueue an 8 kHz chunk (800 samples = 0.1s) seamlessly after chunkB
  queue.enqueue(new Float32Array(800).fill(0.1), REALTIME_ULAW_SAMPLE_RATE);
  assert.equal(mock.sources.length, 3);
  assert.equal(mock.sources[2].sampleRate, REALTIME_ULAW_SAMPLE_RATE);
  assert.ok(Math.abs((mock.sources[2].startedAt ?? 0) - 10.2) < 1e-9);
  assert.ok(Math.abs(queue.bufferedSeconds - 0.18) < 1e-9);

  // Make one active source throw on stop() to verify interrupt swallows InvalidStateError
  mock.sources[1].throwOnStop = true;
  queue.interrupt();
  // Source 0 had already ended, so only sources 1 and 2 are stopped + disconnected
  assert.equal(mock.sources[0].stoppedCount, 0);
  assert.equal(mock.sources[1].stoppedCount, 1);
  assert.equal(mock.sources[1].disconnectedCount, 1);
  assert.equal(mock.sources[2].stoppedCount, 1);
  assert.equal(mock.sources[2].disconnectedCount, 1);
  assert.equal(queue.bufferedSeconds, 0);

  // After interrupt, next enqueue starts immediately at currentTime
  mock.setCurrentTime(10.5);
  queue.enqueue(new Float32Array(1200).fill(0.5), REALTIME_PCM_SAMPLE_RATE);
  assert.equal(mock.sources.length, 4);
  assert.equal(mock.sources[3].startedAt, 10.5);
  assert.ok(Math.abs(queue.bufferedSeconds - 0.05) < 1e-9);

  // Dispose stops remaining active sources, closes AudioContext, and ignores later enqueues
  queue.dispose();
  assert.equal(mock.sources[3].stoppedCount, 1);
  assert.equal(mock.sources[3].disconnectedCount, 1);
  assert.equal(mock.getCloseCalls(), 1);
  assert.equal(queue.bufferedSeconds, 0);

  queue.enqueue(new Float32Array(1200).fill(0.5), REALTIME_PCM_SAMPLE_RATE);
  assert.equal(mock.sources.length, 4);
  // Idempotent dispose
  queue.dispose();
  assert.equal(mock.getCloseCalls(), 1);
});

test('startRealtimeMicCapture wires constraints, silent sink, frame forwarding, mute, and idempotent stop [AC:realtime-voice#AC-3] [AC:realtime-voice#AC-4]', async () => {
  const capturedConstraints: unknown[] = [];
  const addedModules: string[] = [];
  const connections: Array<[string, unknown]> = [];
  const disconnected: string[] = [];
  const postedMessages: unknown[] = [];
  let trackStops = 0;
  let closeCalls = 0;
  let resumeCalls = 0;
  let workletNodeName = '';

  const mediaDevices: MicMediaDevicesLike = {
    async getUserMedia(constraints) {
      capturedConstraints.push(constraints);
      return {
        getTracks: () => [
          {
            stop() {
              trackStops += 1;
            },
          },
        ],
      };
    },
  };

  const destination = { kind: 'audio-destination' };
  const sourceNode: CaptureAudioNodeLike = {
    connect(target) {
      connections.push(['source', target]);
      return target;
    },
    disconnect() {
      disconnected.push('source');
    },
  };
  const silentGain: CaptureGainNodeLike = {
    gain: { value: 1 },
    connect(target) {
      connections.push(['silentGain', target]);
      return target;
    },
    disconnect() {
      disconnected.push('silentGain');
    },
  };
  const workletNode: CaptureWorkletNodeLike = {
    port: {
      onmessage: null,
      postMessage(msg) {
        postedMessages.push(msg);
      },
    },
    connect(target) {
      connections.push(['worklet', target]);
      return target;
    },
    disconnect() {
      disconnected.push('worklet');
    },
  };

  const captureCtx: CaptureAudioContextLike = {
    state: 'suspended',
    destination,
    audioWorklet: {
      async addModule(url) {
        addedModules.push(url);
      },
    },
    resume() {
      resumeCalls += 1;
      return Promise.resolve();
    },
    close() {
      closeCalls += 1;
      return Promise.resolve();
    },
    createMediaStreamSource() {
      return sourceNode;
    },
    createGain() {
      return silentGain;
    },
  };

  const receivedFrames: Array<{ pcm16: Int16Array; rms: number }> = [];
  const handle = await startRealtimeMicCapture({
    onFrame: (pcm16, rms) => receivedFrames.push({ pcm16, rms }),
    mediaDevices,
    createAudioContext: () => captureCtx,
    createWorkletNode: (_ctx, name) => {
      workletNodeName = name;
      return workletNode;
    },
  });

  // Verify AEC/NS/AGC constraints
  assert.deepEqual(capturedConstraints, [
    {
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    },
  ]);
  assert.equal(resumeCalls, 1);
  assert.deepEqual(addedModules, ['/realtime-capture-worklet.js']);
  assert.equal(workletNodeName, 'realtime-capture');

  // Verify audio graph: source -> worklet -> silentGain (gain=0) -> destination
  assert.equal(silentGain.gain.value, 0);
  assert.equal(connections.length, 3);
  assert.equal(connections[0][0], 'source');
  assert.equal(connections[0][1], workletNode);
  assert.equal(connections[1][0], 'worklet');
  assert.equal(connections[1][1], silentGain);
  assert.equal(connections[2][0], 'silentGain');
  assert.equal(connections[2][1], destination);

  // Verify frame delivery (including cross-realm Int16Array from node:vm)
  const vmFrame = vm.runInNewContext('new Int16Array([1000, -1000, 1000, -1000])') as Int16Array;
  workletNode.port.onmessage?.({ data: { pcm16: vmFrame, rms: 0.03 } });
  assert.equal(receivedFrames.length, 1);
  assert.equal(receivedFrames[0].pcm16, vmFrame);
  assert.equal(receivedFrames[0].rms, 0.03);

  // Verify mute/unmute posts control messages without stopping tracks
  handle.setMuted(true);
  handle.setMuted(false);
  assert.deepEqual(postedMessages, [
    { type: 'mute', muted: true },
    { type: 'mute', muted: false },
  ]);
  assert.equal(trackStops, 0);

  // Verify stop() tears down cleanly and is idempotent
  handle.stop();
  assert.deepEqual(postedMessages, [
    { type: 'mute', muted: true },
    { type: 'mute', muted: false },
    { type: 'stop' },
  ]);
  assert.equal(workletNode.port.onmessage, null);
  assert.deepEqual(disconnected, ['source', 'worklet', 'silentGain']);
  assert.equal(trackStops, 1);
  assert.equal(closeCalls, 1);

  handle.setMuted(true);
  handle.stop();
  assert.equal(postedMessages.length, 3);
  assert.equal(trackStops, 1);
  assert.equal(closeCalls, 1);
});

test('startRealtimeMicCapture stops stream tracks and closes AudioContext when addModule fails [AC:realtime-voice#AC-4]', async () => {
  let trackStops = 0;
  let closeCalls = 0;

  const mediaDevices: MicMediaDevicesLike = {
    async getUserMedia() {
      return {
        getTracks: () => [
          {
            stop() {
              trackStops += 1;
            },
          },
        ],
      };
    },
  };

  const captureCtx: CaptureAudioContextLike = {
    destination: {},
    audioWorklet: {
      async addModule() {
        throw new Error('worklet load failed');
      },
    },
    close() {
      closeCalls += 1;
      return Promise.resolve();
    },
    createMediaStreamSource() {
      throw new Error('should not be called');
    },
    createGain() {
      throw new Error('should not be called');
    },
  };

  await assert.rejects(
    () =>
      startRealtimeMicCapture({
        onFrame: () => undefined,
        workletUrl: '/custom-worklet.js',
        mediaDevices,
        createAudioContext: () => captureCtx,
      }),
    /worklet load failed/,
  );

  assert.equal(trackStops, 1);
  assert.equal(closeCalls, 1);
});

test('startRealtimeMicCapture rejects clearly and cleans up when audioWorklet is unavailable [AC:realtime-voice#AC-4]', async () => {
  let trackStops = 0;
  let closeCalls = 0;

  const mediaDevices: MicMediaDevicesLike = {
    async getUserMedia() {
      return {
        getTracks: () => [
          {
            stop() {
              trackStops += 1;
            },
          },
        ],
      };
    },
  };

  const captureCtx: CaptureAudioContextLike = {
    destination: {},
    close() {
      closeCalls += 1;
      return Promise.resolve();
    },
    createMediaStreamSource() {
      throw new Error('should not be called');
    },
    createGain() {
      throw new Error('should not be called');
    },
  };

  await assert.rejects(
    () =>
      startRealtimeMicCapture({
        onFrame: () => undefined,
        mediaDevices,
        createAudioContext: () => captureCtx,
      }),
    /AudioWorklet is unavailable/,
  );

  assert.equal(trackStops, 1);
  assert.equal(closeCalls, 1);
});
