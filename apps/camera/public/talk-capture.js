class TalkCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.block = new Float32Array(960);
    this.offset = 0;
  }

  process(inputs) {
    const mono = inputs[0]?.[0];
    if (!mono) return true;
    for (const sample of mono) {
      this.block[this.offset++] = sample;
      if (this.offset !== this.block.length) continue;
      this.port.postMessage(this.block, [this.block.buffer]);
      this.block = new Float32Array(960);
      this.offset = 0;
    }
    return true;
  }
}

registerProcessor('homehub-talk-capture', TalkCapture);
