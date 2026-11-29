// Batches mono microphone samples and posts them through the given port.
const BATCH = 960; // ~20 ms at 48 kHz

class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.batch = new Float32Array(BATCH);
    this.filled = 0;
    this.out = this.port;
    this.port.onmessage = ({ data }) => {
      if (data && data.port) this.out = data.port;
    };
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return true;
    let pos = 0;
    while (pos < channel.length) {
      const take = Math.min(BATCH - this.filled, channel.length - pos);
      this.batch.set(channel.subarray(pos, pos + take), this.filled);
      this.filled += take;
      pos += take;
      if (this.filled === BATCH) {
        this.out.postMessage(this.batch, [this.batch.buffer]);
        this.batch = new Float32Array(BATCH);
        this.filled = 0;
      }
    }
    return true;
  }
}

registerProcessor('capture', CaptureProcessor);
