// Downsamples mic audio to 16 kHz mono Int16 in 100 ms blocks and reports the block's RMS level.
class Capture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.pos = 0; this.sum = 0; this.cnt = 0;
    this.out = new Int16Array(1600); this.n = 0; this.sumsq = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.sum += ch[i]; this.cnt++; this.pos += 1;
      if (this.pos >= this.ratio) {
        this.pos -= this.ratio;
        const v = this.sum / this.cnt; this.sum = 0; this.cnt = 0;
        const c = Math.max(-1, Math.min(1, v));
        this.out[this.n++] = c * 32767;
        this.sumsq += c * c;
        if (this.n === 1600) {
          this.port.postMessage({ pcm: this.out.buffer, rms: Math.sqrt(this.sumsq / 1600) }, [this.out.buffer]);
          this.out = new Int16Array(1600); this.n = 0; this.sumsq = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor('pcm-capture', Capture);
