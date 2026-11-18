/**
 * NERO mic capture worklet (Session 4).
 *
 * Audio thread responsibilities:
 * - resample the AudioContext stream to 16 kHz mono (linear, streaming);
 * - cut 20 ms PCM16 frames;
 * - compute RMS and run the noise gate in `audio-gate.mjs`;
 * - post frames only when the gate emits them, plus a level update otherwise.
 *
 * The main thread decides `ptt` / `open_mic` / `dictate` routing and whether
 * Silent Companion Mode / mute suppress transmission.
 */

import { AudioGate, FRAME_SAMPLES, TARGET_SAMPLE_RATE, StreamingResampler, rmsFromPcm16, toPcm16 } from '../audio-gate.mjs';

class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.targetRate = opts.targetRate || TARGET_SAMPLE_RATE;
    this.frameSamples = opts.frameSamples || FRAME_SAMPLES;
    this.gate = new AudioGate({ ...(opts.gate || {}), frameMs: (this.frameSamples / this.targetRate) * 1000 });
    this.resampler = new StreamingResampler(sampleRate, this.targetRate);
    this.pending = new Float32Array(this.frameSamples);
    this.pendingOffset = 0;

    this.port.onmessage = (event) => {
      const message = event.data || {};
      if (message.type === 'configure') {
        this.gate.configure({ ...(message.gate || {}), frameMs: (this.frameSamples / this.targetRate) * 1000 });
      } else if (message.type === 'flush') {
        this.gate.flush();
        this.pendingOffset = 0;
      }
    };
  }

  emitFrame() {
    const pcm = toPcm16(this.pending.subarray(0, this.frameSamples));
    this.pendingOffset = 0;
    const rms = rmsFromPcm16(pcm);
    const result = this.gate.pushFrame({ rms, pcm });

    if (result.frames.length > 0) {
      const frames = result.frames.map((frame) => ({ pcm: frame.pcm.buffer, rms: frame.rms }));
      this.port.postMessage(
        {
          type: 'frames',
          open: result.open,
          justOpened: result.justOpened,
          justClosed: result.justClosed,
          frames,
        },
        frames.map((frame) => frame.pcm),
      );
      return;
    }

    this.port.postMessage({ type: 'level', rms, open: result.open, justClosed: result.justClosed });
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) return true;
    const channel = input[0];
    const resampled = this.resampler.process(channel);

    for (let i = 0; i < resampled.length; i += 1) {
      this.pending[this.pendingOffset] = resampled[i];
      this.pendingOffset += 1;
      if (this.pendingOffset >= this.frameSamples) this.emitFrame();
    }
    return true;
  }
}

registerProcessor('pcm-capture', PcmCaptureProcessor);
