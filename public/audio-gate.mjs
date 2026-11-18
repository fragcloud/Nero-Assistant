/**
 * Pure audio helpers shared by the mic worklet and node:test.
 *
 * The capture worklet runs on the audio thread; keeping the noise-gate state
 * machine here (instead of inline in the worklet) lets us test hysteresis,
 * hangover and pre-roll with synthetic PCM in plain Node.
 */

export const TARGET_SAMPLE_RATE = 16000;
export const OUTPUT_SAMPLE_RATE = 24000;
export const FRAME_MS = 20;

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/** Convert Float32 [-1, 1] to signed 16-bit PCM. */
export function toPcm16(floatSamples) {
  const out = new Int16Array(floatSamples.length);
  for (let i = 0; i < floatSamples.length; i += 1) {
    const sample = clamp(Number(floatSamples[i]) || 0, -1, 1);
    out[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  return out;
}

/** Convert signed 16-bit PCM to Float32 [-1, 1]. */
export function fromPcm16(pcmSamples) {
  const view = pcmSamples instanceof Int16Array ? pcmSamples : new Int16Array(pcmSamples.buffer || pcmSamples);
  const out = new Float32Array(view.length);
  for (let i = 0; i < view.length; i += 1) out[i] = view[i] / 32768;
  return out;
}

/** Root-mean-square of a signed 16-bit PCM frame, normalised to 0..1. */
export function rmsFromPcm16(pcmSamples) {
  if (!pcmSamples || pcmSamples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < pcmSamples.length; i += 1) {
    const sample = pcmSamples[i] / 32768;
    sum += sample * sample;
  }
  return Math.sqrt(sum / pcmSamples.length);
}

/**
 * Streaming linear resampler. Feed one AudioWorklet 128-sample block at a
 * time; output length tracks the ratio across blocks without clicks.
 */
export class StreamingResampler {
  constructor(inputRate, outputRate = TARGET_SAMPLE_RATE) {
    this.inputRate = Math.max(1, Number(inputRate) || outputRate);
    this.outputRate = Math.max(1, Number(outputRate) || this.inputRate);
    this.ratio = this.inputRate / this.outputRate;
    this.pos = 0;
    this.prev = 0;
    this.started = false;
    this.out = [];
  }

  process(block) {
    this.out.length = 0;
    if (!block || block.length === 0) return new Float32Array(0);

    for (let i = 0; i < block.length; i += 1) {
      const sample = block[i];
      if (!this.started) {
        this.started = true;
        this.prev = sample;
        this.pos = 0;
      }
      while (this.pos < 1) {
        const interpolated = this.prev + (sample - this.prev) * this.pos;
        this.out.push(interpolated);
        this.pos += this.ratio;
      }
      this.pos -= 1;
      this.prev = sample;
    }
    return Float32Array.from(this.out);
  }

  reset() {
    this.pos = 0;
    this.prev = 0;
    this.started = false;
    this.out.length = 0;
  }
}

/**
 * Noise gate with hysteresis, hangover and pre-roll.
 *
 * `pushFrame({ rms, pcm })` returns the frames the caller should forward:
 * - closed + loud  -> pre-roll frames (never the current one twice) + current
 * - open + loud    -> current
 * - open + quiet   -> current until `hangoverMs` elapses, then close silently
 * - closed + quiet -> no frames, frame is kept in the pre-roll ring
 */
export class AudioGate {
  constructor(options = {}) {
    this.frameMs = 20;
    this.preroll = [];
    this.open = false;
    this.belowMs = 0;
    this.configure(options);
  }

  configure({
    sensitivity = 0.02,
    openRatio = 1.25,
    closeRatio = 0.75,
    hangoverMs = 250,
    prerollMs = 300,
    frameMs = 20,
  } = {}) {
    const previousFrameMs = this.frameMs;
    this.sensitivity = clamp(Number(sensitivity) || 0.02, 0.001, 0.15);
    this.openRatio = clamp(Number(openRatio) || 1.25, 1, 4);
    this.closeRatio = clamp(Number(closeRatio) || 0.75, 0.1, 1);
    this.hangoverMs = clamp(Number(hangoverMs) || 0, 0, 5000);
    this.prerollMs = clamp(Number(prerollMs) || 0, 0, 5000);
    this.frameMs = clamp(Number(frameMs) || 20, 5, 100);
    this.openThreshold = this.sensitivity * this.openRatio;
    this.closeThreshold = this.sensitivity * this.closeRatio;
    this.maxPreroll = Math.max(0, Math.ceil(this.prerollMs / this.frameMs));
    if (this.preroll.length > this.maxPreroll) this.preroll.splice(0, this.preroll.length - this.maxPreroll);
    if (previousFrameMs !== this.frameMs) this.belowMs = 0;
  }

  get isOpen() {
    return this.open;
  }

  setSensitivity(sensitivity) {
    this.configure({ ...this.options(), sensitivity });
  }

  options() {
    return {
      sensitivity: this.sensitivity,
      openRatio: this.openRatio,
      closeRatio: this.closeRatio,
      hangoverMs: this.hangoverMs,
      prerollMs: this.prerollMs,
      frameMs: this.frameMs,
    };
  }

  pushFrame(frame) {
    const rms = Math.max(0, Number(frame && frame.rms) || 0);
    const current = { ...frame, rms };

    if (!this.open) {
      if (rms >= this.openThreshold) {
        this.open = true;
        this.belowMs = 0;
        const frames = this.preroll.length > 0 ? [...this.preroll, current] : [current];
        this.preroll.length = 0;
        return { open: true, justOpened: true, justClosed: false, frames };
      }
      if (this.maxPreroll > 0) {
        this.preroll.push(current);
        if (this.preroll.length > this.maxPreroll) this.preroll.shift();
      }
      return { open: false, justOpened: false, justClosed: false, frames: [] };
    }

    if (rms >= this.closeThreshold) {
      this.belowMs = 0;
      return { open: true, justOpened: false, justClosed: false, frames: [current] };
    }

    this.belowMs += this.frameMs;
    if (this.belowMs > this.hangoverMs) {
      this.open = false;
      this.belowMs = 0;
      this.preroll.length = 0;
      return { open: false, justOpened: false, justClosed: true, frames: [] };
    }
    return { open: true, justOpened: false, justClosed: false, frames: [current] };
  }

  /** Hard reset (mute, device change, silent mode). */
  flush() {
    this.open = false;
    this.belowMs = 0;
    this.preroll.length = 0;
  }
}

/** Frame duration in samples at 16 kHz for 20 ms frames. */
export const FRAME_SAMPLES = (TARGET_SAMPLE_RATE * FRAME_MS) / 1000;
