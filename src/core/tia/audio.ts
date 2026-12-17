/**
 * TIA audio: two identical channels, each a 5 bit frequency divider feeding a waveform
 * generator built from a 4 bit poly, a 5 bit poly, a 9 bit poly, a divide-by-31 pattern
 * and divide-by-2 / divide-by-3 stages, selected by AUDC.
 *
 * The audio clock runs twice per scanline. Each audio clock has two phases (see Tia):
 * phase 0 steps the frequency divider, phase 1 clocks the waveform logic when the divider
 * produced a pulse and latches the channel output.
 */
import type { StateReader, StateWriter } from '../types';

/** Ring buffer capacity in samples (power of two). About half a second. */
export const AUDIO_BUFFER_SIZE = 16384;
const MASK = AUDIO_BUFFER_SIZE - 1;

/** Mono 0..1 samples, two per scanline. Not part of savestates. */
export class AudioOutput {
  private readonly buf = new Float32Array(AUDIO_BUFFER_SIZE);
  private r = 0;
  private w = 0;
  private n = 0;

  get available(): number { return this.n; }

  push(v: number): void {
    this.buf[this.w] = v;
    this.w = (this.w + 1) & MASK;
    if (this.n === AUDIO_BUFFER_SIZE) this.r = (this.r + 1) & MASK; // drop oldest
    else this.n++;
  }

  /** Moves up to target.length samples into target; returns the count. */
  drain(target: Float32Array): number {
    const k = Math.min(this.n, target.length);
    const first = Math.min(k, AUDIO_BUFFER_SIZE - this.r);
    target.set(this.buf.subarray(this.r, this.r + first), 0);
    if (k > first) target.set(this.buf.subarray(0, k - first), first);
    this.r = (this.r + k) & MASK;
    this.n -= k;
    return k;
  }

  clear(): void { this.r = this.w = this.n = 0; }
}

/**
 * Non-linear mix of the two 4 bit volumes. The TIA audio outputs are open-drain current
 * sinks summed into one pull-up resistor, so the output saturates as the sum grows.
 * f(s) = s / (s + K), normalised so f(30) = 1.
 */
const MIX_K = 20;
export const MIX_TABLE: Float32Array = (() => {
  const t = new Float32Array(31);
  const norm = (30 + MIX_K) / 30;
  for (let s = 0; s <= 30; s++) t[s] = (s / (s + MIX_K)) * norm;
  return t;
})();

/** One audio channel. */
export class AudioChannel {
  audc = 0;
  audf = 0;
  audv = 0;
  /** 5 bit frequency divider counter. */
  private div = 0;
  /** Divider produced a pulse at phase 0; consumed at phase 1. */
  private pulse = false;
  /** 4 bit poly, x^4 + x^3 + 1 (period 15). */
  private p4 = 0x0f;
  /** 5 bit poly, x^5 + x^3 + 1 (period 31). */
  private p5 = 0x1f;
  /** 9 bit poly, x^9 + x^5 + 1 (period 511). */
  private p9 = 0x1ff;
  /** Divide-by-31 pattern position 0..30: high for 13 steps, low for 18. */
  private d31 = 0;
  /** Divide-by-3 counter for AUDC 12..15. */
  private d3 = 0;
  /** Current waveform bit. */
  out = 0;

  reset(): void {
    this.audc = this.audf = this.audv = 0;
    this.div = 0;
    this.pulse = false;
    this.p4 = 0x0f;
    this.p5 = 0x1f;
    this.p9 = 0x1ff;
    this.d31 = 0;
    this.d3 = 0;
    this.out = 0;
  }

  phase0(): void {
    if (this.div === this.audf) {
      this.div = 0;
      this.pulse = true;
    } else {
      this.div = (this.div + 1) & 31;
    }
  }

  phase1(): void {
    if (!this.pulse) return;
    this.pulse = false;
    this.step();
  }

  /** One waveform clock (exported for tests through phase0/phase1). */
  private step(): void {
    const p5out = this.p5 & 1;
    const d31 = this.d31;
    // Divide-by-31 produces two edges per period: at the start of the high and of the low part.
    const edge31 = d31 === 0 || d31 === 13;
    switch (this.audc & 15) {
      case 0:
      case 11:
        this.out = 1;
        break;
      case 1:
        this.shiftP4();
        this.out = this.p4 & 1;
        break;
      case 2:
        if (edge31) this.shiftP4();
        this.out = this.p4 & 1;
        break;
      case 3:
        if (p5out) this.shiftP4();
        this.out = this.p4 & 1;
        break;
      case 4:
      case 5:
        this.out ^= 1;
        break;
      case 6:
        if (edge31) this.out ^= 1;
        break;
      case 7:
        if (p5out) this.out ^= 1;
        break;
      case 8: {
        const p = this.p9;
        this.p9 = (p >> 1) | ((((p >> 0) ^ (p >> 4)) & 1) << 8);
        this.out = this.p9 & 1;
        break;
      }
      case 9:
        this.out = p5out;
        break;
      case 10:
        this.out = d31 < 13 ? 1 : 0;
        break;
      case 12:
      case 13:
        this.div3();
        break;
      case 14:
        if (edge31) this.div3();
        break;
      case 15:
        if (p5out) this.div3();
        break;
    }
    // The 5 bit poly and the divide-by-31 run on every waveform clock.
    const q = this.p5;
    this.p5 = (q >> 1) | ((((q >> 0) ^ (q >> 2)) & 1) << 4);
    this.d31 = d31 === 30 ? 0 : d31 + 1;
  }

  private shiftP4(): void {
    const p = this.p4;
    this.p4 = (p >> 1) | ((((p >> 0) ^ (p >> 1)) & 1) << 3);
  }

  private div3(): void {
    if (++this.d3 === 3) {
      this.d3 = 0;
      this.out ^= 1;
    }
  }

  /** 0..15 */
  get level(): number { return this.out ? this.audv : 0; }

  saveState(w: StateWriter): void {
    w.u8(this.audc); w.u8(this.audf); w.u8(this.audv);
    w.u8(this.div); w.bool(this.pulse);
    w.u8(this.p4); w.u8(this.p5); w.i32(this.p9);
    w.u8(this.d31); w.u8(this.d3); w.u8(this.out);
  }

  loadState(r: StateReader): void {
    this.audc = r.u8(); this.audf = r.u8(); this.audv = r.u8();
    this.div = r.u8(); this.pulse = r.bool();
    this.p4 = r.u8(); this.p5 = r.u8(); this.p9 = r.i32();
    this.d31 = r.u8(); this.d3 = r.u8(); this.out = r.u8();
  }
}
