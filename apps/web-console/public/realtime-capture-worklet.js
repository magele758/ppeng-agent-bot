(() => {
  'use strict';

  const TARGET_SAMPLE_RATE = 24000;
  const FRAME_SAMPLES = 1920;
  const DEFAULT_QUANTUM = 128;
  const EPSILON = 1e-9;
  const FIR_TAPS = 7;
  const FIR_HALF = 3;
  const FIR_CUTOFF_SCALE = 0.42;

  function resolveInputSampleRate() {
    if (typeof sampleRate === 'number' && Number.isFinite(sampleRate) && sampleRate > 0) {
      return sampleRate;
    }
    return TARGET_SAMPLE_RATE;
  }

  function hammingWeight(index, length) {
    return 0.54 - 0.46 * Math.cos((2 * Math.PI * index) / (length - 1));
  }

  function sincKernel(offset, cutoff) {
    if (offset === 0) return 2 * cutoff;
    return Math.sin(2 * Math.PI * cutoff * offset) / (Math.PI * offset);
  }

  function normalizeTaps(raw, sum) {
    const out = [];
    for (let i = 0; i < raw.length; i += 1) {
      out.push(raw[i] / sum);
    }
    return out;
  }

  function buildLowPassTaps(ratio) {
    const cutoff = FIR_CUTOFF_SCALE / ratio;
    const raw = [];
    let sum = 0;
    for (let i = 0; i < FIR_TAPS; i += 1) {
      const value = sincKernel(i - FIR_HALF, cutoff) * hammingWeight(i, FIR_TAPS);
      raw.push(value);
      sum += value;
    }
    return normalizeTaps(raw, sum);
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
      this.useFilter = this.ratio > 1 + EPSILON;
      this.filterTaps = this.useFilter ? buildLowPassTaps(this.ratio) : null;
      this.filterRing = new Float32Array(FIR_TAPS);
      this.filterIndex = 0;
      this.filterPrimed = false;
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
        this.filterRing.fill(0);
        this.filterPrimed = true;
        return;
      }
      this.filterPrimed = false;
    }

    primeFilter(sample) {
      this.filterRing.fill(sample);
      this.filterIndex = 0;
      this.filterPrimed = true;
    }

    convolveFilter() {
      let acc = 0;
      let idx = this.filterIndex;
      for (let i = 0; i < FIR_TAPS; i += 1) {
        acc += this.filterRing[idx] * this.filterTaps[i];
        idx = (idx + FIR_TAPS - 1) % FIR_TAPS;
      }
      return acc;
    }

    filterSample(sample) {
      if (!this.useFilter) return sample;
      if (!this.filterPrimed) {
        this.primeFilter(sample);
      }
      this.filterRing[this.filterIndex] = sample;
      const out = this.convolveFilter();
      this.filterIndex = (this.filterIndex + 1) % FIR_TAPS;
      return out;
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
      const filtered = this.filterSample(sample);
      let remaining = 1;
      while (remaining > EPSILON) {
        const need = this.ratio - this.accWeight;
        const take = Math.min(remaining, need);
        this.accSum += filtered * take;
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
