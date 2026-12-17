import type { StateReader, StateWriter } from '../types';
import { BaseCart } from './mappers';

/** Mixing levels for the three music channels (bit 0 = fetcher 5, bit 1 = 6, bit 2 = 7). */
const MUSIC_LEVELS = [0x00, 0x04, 0x05, 0x09, 0x06, 0x0a, 0x0b, 0x0f];
const OSC_HZ = 20000;

/**
 * Pitfall II DPC coprocessor. Two 4K program banks (hotspots $1FF8/$1FF9), 2K display data
 * behind the 8K program, eight data fetchers and an 8 bit LFSR.
 *
 * The chip does not decode A11 and has no R/W line: the register file ($1000-$107F) answers again
 * at $1800-$187F, and the direction comes from A6 alone. Addresses $00-$3F of the file are read
 * decoders (a store there fires them too, the value is ignored); $40-$7F are write decoders.
 *
 * Read registers (fetcher = A2..A0, function = A5..A3):
 *   0: fetchers 0-3 random number, fetchers 4-7 music mix (low nibble) and draw-line carry (high
 *      nibble). Moves no fetcher.
 *   1: display byte   2: byte AND flag   3: nibbles swapped AND flag   4: bits reversed AND flag
 *   5: shifted right AND flag   6: shifted left AND flag (zero fill)   7: flag
 *   Reads of functions 1-7 decrement the fetcher counter afterwards (music mode fetchers instead
 *   count down their low byte, see below).
 * Write registers: function 0 top (also resets the flag), 1 bottom, 2 counter low, 3 counter high
 *   (bits 0-2; bit 4 = music mode / draw-line enable for fetcher 4, bit 5 = music clock select),
 *   4 MOVAMT (D7-D4), 6 random reset.
 * The flag comparators run continuously: the flag sets when the low counter byte equals top and
 * resets when it equals bottom (set wins a tie). The state is re-evaluated after every change of
 * counter, top or bottom.
 * Music mode fetchers 5-7: a counter low write loads top. The low byte counts down and reloads
 * from top after 0, clocked by a read of the fetcher's window (bit 5 = 0) or by the 20 kHz
 * oscillator (bit 5 = 1). The oscillator driven flag is "counter above bottom".
 * Draw line (fetcher 4, enabled by bit 4 of its counter high): a read of $1004/$1005 adds top of
 * fetcher 4 into an 8 bit latch; the carry gates MOVAMT into the high nibble of reads $1004-$1007.
 */
export class DpcCart extends BaseCart {
  readonly type = 'DPC';
  readonly bankCount = 2;
  private bank = 1;
  private readonly program: Uint8Array;
  private readonly display: Uint8Array;
  private readonly tops = new Uint8Array(8);
  private readonly bottoms = new Uint8Array(8);
  private readonly counters = new Uint16Array(8);
  private readonly flags = new Uint8Array(8);
  private readonly music = new Uint8Array(3);
  /** Music clock select per fetcher 5-7: 1 = internal oscillator, 0 = read strobe. */
  private readonly osc = new Uint8Array(3);
  private random = 1;
  private oscAcc = 0;
  private drawEnable = false;
  private latch = 0;
  private carry = false;
  private movamt = 0;

  constructor(rom: Uint8Array) {
    super();
    this.program = rom.subarray(0, 8192);
    this.display = rom.subarray(8192, 10240);
  }

  get currentBank(): number { return this.bank; }

  reset(): void {
    this.bank = 1;
    this.tops.fill(0);
    this.bottoms.fill(0);
    this.counters.fill(0);
    this.flags.fill(0);
    this.music.fill(0);
    this.osc.fill(0);
    this.random = 1;
    this.oscAcc = 0;
    this.drawEnable = false;
    this.latch = 0;
    this.carry = false;
    this.movamt = 0;
  }

  tick(cpuHz: number): void {
    this.oscAcc += OSC_HZ;
    while (this.oscAcc >= cpuHz) {
      this.oscAcc -= cpuHz;
      this.oscillate();
    }
  }

  read(addr: number): number {
    const a = addr & 0xfff;
    this.stepRandom();
    if (a >= 0xff8 && a <= 0xff9) this.bank = a - 0xff8;
    if ((a & 0x7ff) < 0x40) return this.readRegister(a & 0x3f, true);
    // The write decoders fire on a load too and would latch the undriven bus; not modelled.
    return this.program[this.bank * 4096 + a];
  }

  peek(addr: number): number {
    const a = addr & 0xfff;
    if ((a & 0x7ff) < 0x40) return this.readRegister(a & 0x3f, false);
    return this.program[this.bank * 4096 + a];
  }

  write(addr: number, value: number): void {
    const a = addr & 0xfff;
    this.stepRandom();
    if (a >= 0xff8 && a <= 0xff9) this.bank = a - 0xff8;
    const r = a & 0x7ff;
    if (r >= 0x80) return;
    if (r < 0x40) {
      // No R/W line: a store into the read window fires the read decoders (value discarded).
      this.readRegister(r, true);
      return;
    }
    const f = r & 7;
    switch ((r >> 3) & 7) {
      case 0:
        this.tops[f] = value;
        this.flags[f] = 0;
        this.evaluate(f);
        break;
      case 1:
        this.bottoms[f] = value;
        this.evaluate(f);
        break;
      case 2: {
        const low = f >= 5 && this.music[f - 5] ? this.tops[f] : value;
        this.counters[f] = (this.counters[f] & 0x700) | low;
        if (f === 4) this.latch = value;
        this.evaluate(f);
        break;
      }
      case 3:
        this.counters[f] = ((value & 7) << 8) | (this.counters[f] & 0xff);
        if (f === 4) this.drawEnable = (value & 0x10) !== 0;
        else if (f >= 5) {
          this.music[f - 5] = value & 0x10 ? 1 : 0;
          this.osc[f - 5] = value & 0x20 ? 1 : 0;
        }
        break;
      case 4:
        this.movamt = value >> 4;
        break;
      case 6:
        this.random = 1;
        break;
      default:
        break;
    }
  }

  saveState(w: StateWriter): void {
    w.u8(this.bank);
    w.bytes(this.tops);
    w.bytes(this.bottoms);
    for (let i = 0; i < 8; i++) w.i32(this.counters[i]);
    w.bytes(this.flags);
    w.bytes(this.music);
    w.bytes(this.osc);
    w.u8(this.random);
    w.i32(this.oscAcc);
    w.bool(this.drawEnable);
    w.u8(this.latch);
    w.bool(this.carry);
    w.u8(this.movamt);
  }

  loadState(r: StateReader): void {
    this.bank = r.u8() & 1;
    r.bytes(this.tops);
    r.bytes(this.bottoms);
    for (let i = 0; i < 8; i++) this.counters[i] = r.i32() & 0x7ff;
    r.bytes(this.flags);
    r.bytes(this.music);
    r.bytes(this.osc);
    this.random = r.u8();
    this.oscAcc = r.i32();
    this.drawEnable = r.bool();
    this.latch = r.u8();
    this.carry = r.bool();
    this.movamt = r.u8() & 15;
  }

  /** a is the register offset 0..0x3F. */
  private readRegister(a: number, clock: boolean): number {
    const f = a & 7;
    const fn = (a >> 3) & 7;
    if (fn === 0) return this.readLow(f, clock);

    const flag = this.flags[f];
    const data = this.display[2047 - this.counters[f]];
    let v: number;
    switch (fn) {
      case 1: v = data; break;
      case 2: v = data & flag; break;
      case 3: v = ((data << 4) | (data >> 4)) & flag; break;
      case 4: v = reverseBits(data) & flag; break;
      case 5: v = (data >> 1) & flag; break;
      case 6: v = (data << 1) & 0xff & flag; break;
      default: v = flag; break;
    }
    if (clock) this.step(f);
    return v;
  }

  /** $1000-$1007: random number (fetchers 0-3), music mix and draw-line carry (4-7). Moves no fetcher. */
  private readLow(f: number, clock: boolean): number {
    if (f < 4) return this.random;
    if (clock && f < 6 && this.drawEnable) {
      // $1004/$1005 pulse the draw-line adder: latch += top of fetcher 4, carry out gates MOVAMT.
      const sum = this.latch + this.tops[4];
      this.latch = sum & 0xff;
      this.carry = sum > 0xff;
    }
    let i = 0;
    for (let k = 0; k < 3; k++) if (this.music[k] && this.flags[5 + k]) i |= 1 << k;
    const high = this.drawEnable && this.carry ? this.movamt << 4 : 0;
    return high | MUSIC_LEVELS[i];
  }

  /** Flag comparators of a fetcher that is not driven by the oscillator. */
  private evaluate(f: number): void {
    if (f >= 5 && this.music[f - 5] && this.osc[f - 5]) return;
    const low = this.counters[f] & 0xff;
    if (low === this.tops[f]) this.flags[f] = 0xff;
    else if (low === this.bottoms[f]) this.flags[f] = 0;
  }

  /** One decrement of a fetcher (after a read of functions 1-7). */
  private step(f: number): void {
    if (f >= 5 && this.music[f - 5]) {
      if (this.osc[f - 5]) return;
      const low = this.counters[f] & 0xff;
      this.counters[f] = (this.counters[f] & 0x700) | (low === 0 ? this.tops[f] : low - 1);
    } else {
      this.counters[f] = (this.counters[f] - 1) & 0x7ff;
    }
    this.evaluate(f);
  }

  /** 8 bit LFSR with XNOR feedback from bits 7, 5, 4, 3. Clocked by every cartridge access. */
  private stepRandom(): void {
    const r = this.random;
    const fb = ~((r >> 7) ^ (r >> 5) ^ (r >> 4) ^ (r >> 3)) & 1;
    this.random = ((r << 1) | fb) & 0xff;
  }

  private oscillate(): void {
    for (let k = 0; k < 3; k++) {
      if (!this.music[k] || !this.osc[k]) continue;
      const f = 5 + k;
      const low = this.counters[f] & 0xff;
      const next = low === 0 ? this.tops[f] : low - 1;
      this.counters[f] = (this.counters[f] & 0x700) | next;
      this.flags[f] = next > this.bottoms[f] ? 0xff : 0;
    }
  }
}

function reverseBits(v: number): number {
  let r = 0;
  for (let i = 0; i < 8; i++) if (v & (1 << i)) r |= 0x80 >> i;
  return r;
}
