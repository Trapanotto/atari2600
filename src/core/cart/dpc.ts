import type { StateReader, StateWriter } from '../types';
import { BaseCart } from './mappers';

/** Mixing levels for the three music channels (bit 0 = fetcher 5, bit 1 = 6, bit 2 = 7). */
const MUSIC_LEVELS = [0x00, 0x04, 0x05, 0x09, 0x06, 0x0a, 0x0b, 0x0f];
const OSC_HZ = 20000;

/**
 * Pitfall II DPC coprocessor. Two 4K program banks (hotspots $1FF8/$1FF9), 2K display data
 * behind the 8K program, eight data fetchers and an 8 bit LFSR.
 *
 * Read registers ($1000-$103F, fetcher = A2..A0, function = A5..A3):
 *   0: fetchers 0-3 random number, fetchers 4-7 music mix
 *   1: display byte   2: byte AND flag   3: nibbles swapped AND flag   4: bits reversed AND flag
 *   5: rotated right AND flag   6: rotated left AND flag   7: flag
 *   Every read decrements the fetcher counter afterwards (except music mode fetchers).
 * Write registers ($1040-$107F): function 0 top, 1 bottom, 2 counter low, 3 counter high
 *   (bits 0-2; bit 4 = music mode for fetchers 5-7), 6 random reset.
 * The flag is set when the low counter byte equals top and cleared when it equals bottom
 * (the "window"). Music mode fetchers instead count down their low byte at 20 kHz,
 * reload from top and have the flag set while the counter is above bottom.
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
  private random = 1;
  private oscAcc = 0;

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
    this.random = 1;
    this.oscAcc = 0;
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
    if (a < 0x40) return this.readRegister(a, true);
    return this.program[this.bank * 4096 + a];
  }

  peek(addr: number): number {
    const a = addr & 0xfff;
    if (a < 0x40) return this.readRegister(a, false);
    return this.program[this.bank * 4096 + a];
  }

  write(addr: number, value: number): void {
    const a = addr & 0xfff;
    this.stepRandom();
    if (a >= 0xff8 && a <= 0xff9) this.bank = a - 0xff8;
    if (a < 0x40 || a >= 0x80) return;
    const f = a & 7;
    switch ((a >> 3) & 7) {
      case 0:
        this.tops[f] = value;
        this.flags[f] = 0;
        break;
      case 1:
        this.bottoms[f] = value;
        break;
      case 2: {
        const low = f >= 5 && this.music[f - 5] ? this.tops[f] : value;
        this.counters[f] = (this.counters[f] & 0x700) | low;
        break;
      }
      case 3:
        this.counters[f] = ((value & 7) << 8) | (this.counters[f] & 0xff);
        if (f >= 5) this.music[f - 5] = value & 0x10 ? 1 : 0;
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
    w.u8(this.random);
    w.i32(this.oscAcc);
  }

  loadState(r: StateReader): void {
    this.bank = r.u8() & 1;
    r.bytes(this.tops);
    r.bytes(this.bottoms);
    for (let i = 0; i < 8; i++) this.counters[i] = r.i32() & 0x7ff;
    r.bytes(this.flags);
    r.bytes(this.music);
    this.random = r.u8();
    this.oscAcc = r.i32();
  }

  private readRegister(a: number, clock: boolean): number {
    const f = a & 7;
    const fn = (a >> 3) & 7;
    const low = this.counters[f] & 0xff;
    const music = f >= 5 && this.music[f - 5] !== 0;
    let flag = this.flags[f];
    if (!music) {
      if (low === this.tops[f]) flag = 0xff;
      else if (low === this.bottoms[f]) flag = 0;
    }
    if (clock) this.flags[f] = flag;

    const data = this.display[2047 - this.counters[f]];
    let v: number;
    switch (fn) {
      case 0:
        if (f < 4) v = this.random;
        else {
          let i = 0;
          for (let k = 0; k < 3; k++) if (this.music[k] && this.flags[5 + k]) i |= 1 << k;
          v = MUSIC_LEVELS[i];
        }
        break;
      case 1: v = data; break;
      case 2: v = data & flag; break;
      case 3: v = ((data << 4) | (data >> 4)) & flag; break;
      case 4: v = reverseBits(data) & flag; break;
      case 5: v = ((data >> 1) | (data << 7)) & flag; break;
      case 6: v = ((data << 1) | (data >> 7)) & flag; break;
      default: v = flag; break;
    }
    if (clock && !music) this.counters[f] = (this.counters[f] - 1) & 0x7ff;
    return v;
  }

  /** 8 bit LFSR with XNOR feedback from bits 7, 5, 4, 3. Clocked by every cartridge access. */
  private stepRandom(): void {
    const r = this.random;
    const fb = ~((r >> 7) ^ (r >> 5) ^ (r >> 4) ^ (r >> 3)) & 1;
    this.random = ((r << 1) | fb) & 0xff;
  }

  private oscillate(): void {
    for (let k = 0; k < 3; k++) {
      if (!this.music[k]) continue;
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
