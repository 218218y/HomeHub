// Limit the number of unacknowledged blocks crossing the audio/main-thread
// boundary. A stalled UI must not accumulate seconds of old microphone audio.
const maxOutstanding = 12;
class TalkCapture extends AudioWorkletProcessor {
  /** @param {{processorOptions?: {samplesPerFrame?: number}}} [options] */
  constructor({ processorOptions } = {}) {
    super();
    this.samplesPerFrame = processorOptions?.samplesPerFrame ?? 960;
    this.block = new Float32Array(this.samplesPerFrame);
    this.offset = 0;
    this.sequence = 0;
    this.startFrame = 0;
    /** @type {Set<number>} */
    this.pending = new Set();
    this.port.onmessage = ({ data }) => this.pending.delete(data?.ack);
  }

  /** @param {Float32Array[][]} inputs */
  process(inputs) {
    const mono = inputs[0]?.[0];
    if (!mono) {
      this.offset = 0;
      return true;
    }
    for (let i = 0; i < mono.length; i++) {
      if (!this.offset) this.startFrame = currentFrame + i;
      this.block[this.offset++] = mono[i] ?? 0;
      if (this.offset !== this.block.length) continue;
      const sequence = this.sequence++;
      if (this.pending.size < maxOutstanding) {
        this.pending.add(sequence);
        this.port.postMessage({ samples: this.block, sequence, startFrame: this.startFrame }, [this.block.buffer]);
        this.block = new Float32Array(this.samplesPerFrame);
      }
      this.offset = 0;
    }
    return true;
  }
}

registerProcessor('homehub-talk-capture', TalkCapture);
