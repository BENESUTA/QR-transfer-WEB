// Mono signed PCM, little-endian, sent to the page in batches.
class LumenPCM extends AudioWorkletProcessor {
  constructor() {
    super();
    this.count = 0;
    this.chunk = new DataView(new ArrayBuffer(8192));
    this.port.onmessage = () => {
      this.flush();
      this.finished = true;
      this.port.postMessage(null);
    };
  }
  flush() {
    if (!this.count) return;
    const bytes = this.chunk.buffer.slice(0, this.count);
    this.port.postMessage(bytes, [bytes]);
    this.count = 0;
  }
  process(inputs) {
    if (this.finished) return false;
    const mono = inputs[0][0];
    if (mono) for (const value of mono) {
      this.chunk.setInt16(this.count, Math.max(-32768, Math.min(32767, value * 32768)), true);
      this.count += 2;
      if (this.count === this.chunk.byteLength) this.flush();
    }
    return true;
  }
}
registerProcessor('lumen-pcm', LumenPCM);
