/* AudioWorklet processor: ring buffer of source-rate samples, linear resampling to the context rate,
 * slow dynamic rate correction towards a target fill level and a DC blocking filter. */
class A26Processor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = 1 << 15;
    this.mask = this.size - 1;
    this.buf = new Float32Array(this.size);
    this.w = 0; // absolute write position (samples)
    this.r = 0; // absolute fractional read position
    this.srcRate = 31399.5;
    this.targetMs = 50;
    this.started = false;
    this.corr = 0;
    this.x1 = 0;
    this.y1 = 0;
    this.hp = 1 - (2 * Math.PI * 10) / sampleRate; // ~10 Hz high-pass
    this.blocks = 0;
    this.port.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'samples') {
        const d = m.data;
        for (let i = 0; i < d.length; i++) this.buf[(this.w + i) & this.mask] = d[i];
        this.w += d.length;
        // Overrun (e.g. catch-up after a stall): the slow rate correction would take up to a minute
        // to work off the backlog, so drop it and resume at the target level.
        if (this.w - this.r > this.target() + 0.12 * this.srcRate) this.r = this.w - this.target();
      } else if (m.type === 'config') {
        this.srcRate = m.srcRate;
        if (m.targetMs) this.targetMs = m.targetMs;
      } else if (m.type === 'clear') {
        this.r = this.w;
        this.started = false;
        this.corr = 0;
      }
    };
  }
  target() { return (this.targetMs / 1000) * this.srcRate; }
  process(inputs, outputs) {
    const out = outputs[0];
    const ch0 = out[0];
    const n = ch0.length;
    const target = this.target();
    let fill = this.w - this.r;
    if (!this.started) {
      if (fill >= target) { this.started = true; this.x1 = this.buf[Math.floor(this.r) & this.mask]; this.y1 = 0; }
    }
    if (this.started) {
      // Proportional control, +-1.5 % at +-60 % deviation, smoothed so pitch changes are inaudible.
      const err = Math.max(-0.6, Math.min(0.6, (fill - target) / target));
      this.corr += (err * 0.025 - this.corr) * 0.02;
      const step = (this.srcRate / sampleRate) * (1 + this.corr);
      let r = this.r;
      const w = this.w;
      let x1 = this.x1, y1 = this.y1;
      const hp = this.hp;
      let i = 0;
      for (; i < n; i++) {
        if (w - r < 2) break;
        const i0 = Math.floor(r);
        const f = r - i0;
        const s = this.buf[i0 & this.mask] * (1 - f) + this.buf[(i0 + 1) & this.mask] * f;
        const y = s - x1 + hp * y1;
        x1 = s; y1 = y;
        ch0[i] = y;
        r += step;
      }
      this.r = r; this.x1 = x1; this.y1 = y1;
      if (i < n) {
        // Underrun: fade out the rest and rebuffer.
        for (; i < n; i++) ch0[i] = 0;
        this.started = false;
      }
    } else {
      ch0.fill(0);
    }
    for (let c = 1; c < out.length; c++) out[c].set(ch0);
    if (++this.blocks % 64 === 0) this.port.postMessage({ fill: (this.w - this.r) / this.srcRate * 1000 });
    return true;
  }
}
registerProcessor('a26-audio', A26Processor);
