/**
 * TIA audio: two identical channels. Each is the hardware datapath: a 5 bit AUDF divider that
 * enables the channel every AUDF+1 audio clocks, a 5 bit noise shift register (poly5,
 * n2 xor n0 feedback) and a 4 bit pulse shift register whose bit 0 switches the volume DAC.
 * AUDC bits 0-1 select when the pulse register advances (always / at the two divide-by-31 window
 * states of the noise register / when the noise tap is 1) and, with 00, swap the noise feedback
 * tap for the pulse register so both form the 9 bit poly. AUDC bits 2-3 select the pulse feedback
 * (poly4 / divide by 2 / follow the noise tap / divide by 3). AUDC 0 forces 1s into the noise
 * register and 0s into the pulse register (constant level). All waveforms, including the 13:18
 * divide-by-31 duty, follow from that structure, and switching AUDC keeps the shared register
 * contents as the chip does.
 *
 * The audio clock runs twice per scanline in two phases (see Tia): phase 0 compares the divider
 * and latches the shift decisions from the pre-clock state, phase 1 loads the divider and shifts.
 *
 * Structure and decodes follow the TIA schematics as modelled by the MIT-licensed missingno core
 * (tia/audio.rs, node numbers there), checked rule by rule against it:
 *  - power-on: the contents are indeterminate on the chip; noise 11111 / pulse 0000 / divider 0 is
 *    the AUDC=0 rest state that any state drains to, so it is the only choice that cannot be told
 *    apart from a console that idled with AUDC=0.
 *  - lock-state escapes: the all-zero noise register reloads a 1 (in the 9 bit chain only together
 *    with the all-ones pulse register), and the poly4 / divide-by-3 feedbacks leave their stuck
 *    states. These come from the decapped netlist and are not verified on hardware; they only
 *    matter for states that normal waveforms never reach (after an AUDC switch).
 *  - AUDC written between the phases: phase 0 latches enable, noise feedback, tap and pulse
 *    advance with the old AUDC; phase 1 picks the pulse feedback (and the AUDC=0 grounding) with
 *    the new one, as the commit stage reads the register live.
 *  - mixing: see MIX_TABLE (identical to missingno's summing node).
 *  - RSYNC: see Tia.write (a commit cut off by the restart lands at the restart).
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
 * Non-linear mix of the two 4 bit volumes. Both audio pins are tied to one pull-up resistor and
 * each volume bit sinks current through a binary weighted leg (LSB leg about 30 times the
 * pull-up), so only the sum s of both volumes counts and the level saturates:
 * f(s) = s / (s + 30), normalised so f(30) = 1: the LSB leg is 30 kOhm against a 1 kOhm board
 * pull-up (missingno's resistor values), so one channel at full volume reaches 2/3 of full scale.
 */
const MIX_K = 30;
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
  /** 4 bit pulse register; bit 3 takes the feedback, bit 0 drives the DAC (conducting when 0). */
  private pulse = 0;
  /** 5 bit noise register; bit 4 takes the feedback, bit 0 is the tap. */
  private noise = 0x1f;
  /** Latched at phase 0: divider match, noise feedback, noise tap, pulse advance. */
  private enable = false;
  private noiseFb = false;
  private tap = false;
  private advance = false;

  reset(): void {
    this.audc = this.audf = this.audv = 0;
    this.div = 0;
    this.pulse = 0;
    this.noise = 0x1f;
    this.enable = this.noiseFb = this.tap = this.advance = false;
  }

  /** Phase 0: divider compare; shift decisions from the current register contents. */
  phase0(): void {
    this.enable = this.div === this.audf;
    if (!this.enable) return;
    const audc = this.audc;
    const n = this.noise;
    const tap = (n & 1) !== 0;
    this.tap = tap;
    const sel = audc & 3;
    // Pulse advance: always / divide-by-31 window (n4..n1 = 0001, two states per period) / tap.
    this.advance = sel < 2 ? true : sel === 2 ? (n & 0x1e) === 0x02 : tap;
    // Noise feedback: n2 xor n0, or (AUDC bits 0-1 = 0) not(p0) xor n0: the 9 bit chain.
    const mid = sel === 0 ? (this.pulse & 1) === 0 : (n & 4) !== 0;
    const escape = n === 0 && (sel !== 0 || this.pulse === 15);
    this.noiseFb = escape || audc === 0 || mid !== tap;
  }

  /** Phase 1: divider load, noise shift, pulse shift with its AUDC selected feedback. */
  phase1(): void {
    const enable = this.enable;
    this.div = enable ? 0 : (this.div + 1) & 31;
    if (!enable) return;
    this.enable = false;
    this.noise = (this.noise >> 1) | (this.noiseFb ? 0x10 : 0);
    if (!this.advance) return;
    const p = this.pulse;
    const audc = this.audc;
    let fb: boolean;
    switch (audc >> 2) {
      case 0: fb = ((p ^ (p >> 1)) & 1) === 0 && p !== 15; break; // poly4
      case 1: fb = (p & 8) === 0; break; // divide by 2
      case 2: fb = !this.tap; break; // follow the noise tap
      default: fb = (p & 2) === 0 && ((p & 4) === 0 || (p & 8) !== 0); // divide by 3
    }
    this.pulse = (p >> 1) | (fb && audc !== 0 ? 8 : 0);
  }

  /** Conducting volume 0..15. */
  get level(): number { return (this.pulse & 1) === 0 ? this.audv : 0; }

  saveState(w: StateWriter): void {
    w.u8(this.audc); w.u8(this.audf); w.u8(this.audv);
    w.u8(this.div); w.u8(this.pulse); w.u8(this.noise);
    w.bool(this.enable); w.bool(this.noiseFb); w.bool(this.tap); w.bool(this.advance);
  }

  loadState(r: StateReader): void {
    this.audc = r.u8() & 15; this.audf = r.u8() & 31; this.audv = r.u8() & 15;
    this.div = r.u8() & 31; this.pulse = r.u8() & 15; this.noise = r.u8() & 31;
    this.enable = r.bool(); this.noiseFb = r.bool(); this.tap = r.bool(); this.advance = r.bool();
  }
}
