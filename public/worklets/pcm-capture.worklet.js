/**
 * Mic capture worklet (Session 2a wires it to the Live gateway).
 *
 * Runs on the audio thread: converts Float32 input to PCM16 mono frames at the
 * AudioContext sample rate. The main thread resamples to 16 kHz before sending
 * `audio_in` frames over the binary WS channel.
 */
class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.frameSize = opts.frameSize || 512;
    this.buffer = new Float32Array(this.frameSize);
    this.offset = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const channel = input[0];

    for (let i = 0; i < channel.length; i += 1) {
      this.buffer[this.offset] = channel[i];
      this.offset += 1;
      if (this.offset === this.frameSize) {
        const pcm = new Int16Array(this.frameSize);
        for (let j = 0; j < this.frameSize; j += 1) {
          const clamped = Math.max(-1, Math.min(1, this.buffer[j]));
          pcm[j] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
        }
        this.port.postMessage({ pcm: pcm.buffer }, [pcm.buffer]);
        this.offset = 0;
      }
    }
    return true;
  }
}

registerProcessor('pcm-capture', PcmCaptureProcessor);