// Batches mono microphone samples and posts them through the given port.
const BATCH = 960; // ~20 ms at 48 kHz

class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.chunks = [];
    this.length = 0;
    this.out = this.port;
    this.port.onmessage = ({ data }) => {
      if (data && data.port) this.out = data.port;
    };
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return true;
    this.chunks.push(channel.slice());
    this.length += channel.length;
    while (this.length >= BATCH) {
      const batch = new Float32Array(BATCH);
      let filled = 0;
      while (filled < BATCH) {
        const head = this.chunks[0];
        const take = Math.min(head.length, BATCH - filled);
        batch.set(head.subarray(0, take), filled);
        filled += take;
        if (take === head.length) this.chunks.shift();
        else this.chunks[0] = head.subarray(take);
      }
      this.length -= BATCH;
      this.out.postMessage(batch, [batch.buffer]);
    }
    return true;
  }
}

registerProcessor('capture', CaptureProcessor);
