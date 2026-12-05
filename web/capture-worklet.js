// Runs on the audio thread. Captures the microphone continuously and stamps every
// chunk with the audio clock's frame number (`currentFrame`), so the main thread
// knows exactly when each sample arrived on the same clock that drives playback.
class FreestyleCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = 1024;
    this.buf = new Float32Array(this.size);
    this.fill = 0;
    this.startFrame = 0;
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    const frames = channel ? channel.length : 128;
    if (this.fill === 0) this.startFrame = currentFrame;
    if (this.fill + frames > this.size) this.flush();
    if (this.fill === 0) this.startFrame = currentFrame;
    if (channel) this.buf.set(channel, this.fill);
    else this.buf.fill(0, this.fill, this.fill + frames);
    this.fill += frames;
    if (this.fill >= this.size) this.flush();
    return true;
  }

  flush() {
    if (this.fill === 0) return;
    const data = this.fill === this.size ? this.buf : this.buf.slice(0, this.fill);
    this.port.postMessage({ frame: this.startFrame, data }, [data.buffer]);
    this.buf = new Float32Array(this.size);
    this.fill = 0;
  }
}

registerProcessor('freestyle-capture', FreestyleCapture);
