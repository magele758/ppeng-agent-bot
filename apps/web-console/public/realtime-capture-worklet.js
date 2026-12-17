(() => {
  'use strict';

  const TARGET_SAMPLE_RATE = 24000;
  const FRAME_SAMPLES = 1920;
  const DEFAULT_QUANTUM = 128;
  const EPSILON = 1e-9;

  function resolveInputSampleRate() {
    if (typeof sampleRate === 'number' && Number.isFinite(sampleRate) && sampleRate > 0) {
      return sampleRate;
    }
    return TARGET_SAMPLE_RATE;
  }

  function clampToInt16(value) {
    if (!Number.isFinite(value)) return 0;
    const clamped = Math.max(-1, Math.min(1, value));
    return clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
  }

  function getFirstChannel(inputs) {
    const firstInput = inputs?.[0];
    const channel = firstInput?.[0];
    return channel && channel.length > 0 ? channel : null;
  }

  function resolveQuantumSize(channel) {
    return channel ? channel.length : DEFAULT_QUANTUM;
  }

  function isControlObject(data) {
    return Boolean(data) && typeof data === 'object';
  }

  function isMuteControl(data) {
    return data.type === 'mute' || typeof data.muted === 'boolean';
  }

  class RealtimeCaptureProcessor extends AudioWorkletProcessor {
    constructor() {
      super();
      this.ratio = resolveInputSampleRate() / TARGET_SAMPLE_RATE;
      this.buffer = new Int16Array(FRAME_SAMPLES);
      this.bufferIndex = 0;
      this.accSum = 0;
      this.accWeight = 0;
      this.sumSq = 0;
      this.muted = false;
      this.stopped = false;
      this.port.onmessage = (event) => {
        this.handleControlMessage(event?.data);
      };
    }

    handleControlMessage(data) {
      if (!isControlObject(data)) return;
      if (data.type === 'stop') {
        this.stopped = true;
        return;
      }
      if (isMuteControl(data)) {
        this.applyMuteState(Boolean(data.muted));
      }
    }

    applyMuteState(muted) {
      this.muted = muted;
      if (muted) {
        this.buffer.fill(0, 0, this.bufferIndex);
        this.accSum = 0;
        this.sumSq = 0;
      }
    }

    pushOutputSample(floatSample) {
      const pcmSample = clampToInt16(floatSample);
      this.buffer[this.bufferIndex] = pcmSample;
      this.bufferIndex += 1;
      const norm = pcmSample / 32768;
      this.sumSq += norm * norm;
      if (this.bufferIndex >= FRAME_SAMPLES) {
        this.flushFrame();
      }
    }

    flushFrame() {
      const frame = this.buffer;
      const rms = Math.min(1, Math.sqrt(this.sumSq / FRAME_SAMPLES));
      this.buffer = new Int16Array(FRAME_SAMPLES);
      this.bufferIndex = 0;
      this.sumSq = 0;
      this.port.postMessage({ pcm16: frame, rms }, [frame.buffer]);
    }

    consumeInputSample(sample) {
      let remaining = 1;
      while (remaining > EPSILON) {
        const need = this.ratio - this.accWeight;
        const take = remaining < need ? remaining : need;
        this.accSum += sample * take;
        this.accWeight += take;
        remaining -= take;
        if (this.accWeight + EPSILON >= this.ratio) {
          const avg = this.accSum / this.ratio;
          this.accSum = 0;
          this.accWeight = 0;
          this.pushOutputSample(avg);
        }
      }
    }

    feedSilence(count) {
      for (let i = 0; i < count; i += 1) {
        this.consumeInputSample(0);
      }
    }

    feedChannel(channel) {
      for (let i = 0; i < channel.length; i += 1) {
        this.consumeInputSample(channel[i]);
      }
    }

    process(inputs) {
      if (this.stopped) return false;
      const channel = getFirstChannel(inputs);
      if (this.muted || !channel) {
        this.feedSilence(resolveQuantumSize(channel));
        return true;
      }
      this.feedChannel(channel);
      return true;
    }
  }

  registerProcessor('realtime-capture', RealtimeCaptureProcessor);
})();
