/**
 * DPC+ (Harmony/Melody, Chris Walton, Fred Quimby, Darrell Spice Jr., 2010).
 *
 * Sources: register map and usage from DPCplus.h (batari Basic, CC0); behaviour details read off the
 * DPC+ ARM driver binary (DPCplus.arm shipped with batari Basic): RAM layout, window comparison,
 * fractional fetchers, random generator, CALLFUNCTION 0-2/254/255, music. Facts only; no emulator
 * source was consulted.
 *
 * Image (32K): $0000-$0BFF driver (ARM), $0C00-$6BFF six 4K banks (bank 0 starts with the C code),
 * $6C00-$7BFF display data (copied to RAM), $7C00-$7FFF frequency table (copied to RAM).
 * A 29K image without the driver is accepted (3K of zeros are prepended).
 * Banks: hotspots $1FF6-$1FFB on any access, start bank 5.
 *
 * ARM RAM (8K at 0x40000000) as the driver keeps it, so C code sees the same values:
 *   0x000-0xBFF copy of the driver; fetcher state inside it:
 *     0x29C+4i pointer i (12.20 fixed point: display data offset in bits 31..20)
 *     0x2BC+4i window: TOP in byte 3, BOTTOM in byte 2
 *     0x2DC+4i fractional pointer i (12.20), 0x2FC+4i fractional increment (low byte)
 *     0x31C random (seed "DPC+" = 0x2B435044), 0x320 parameter index (reset value 3),
 *     0x321 last CALLFUNCTION value, 0x324.. parameters, 0x32C+4v waveform pointer of voice v
 *   0xC00-0x1BFF display data (4K), 0x1C00-0x1FFF frequency table / C RAM / stack (sp 0x40001FDC)
 *
 * Registers $1000-$107F (A11 decoded, every bank). Reads 0-$27, writes $28-$7F; the board has no R/W
 * line, so a store to a read register fires its read side effects (value lost); a load from a write
 * register is ignored here (the board would latch the undriven bus).
 * Fast fetch: after the driver delivered ROM byte $A9 (LDA #) with FASTFETCH = 0, a fetch of the
 * next address whose ROM byte is < $28 returns that register instead.
 * Music: three voices, phase += frequency at 20 kHz (timer 0: 70 MHz / 3501), amplitude = sum of
 * waveform bytes at phase >> 27 (32 byte waveforms), not masked.
 */
import type { StateReader, StateWriter } from '../types';
import { ArmCartBase } from './arm-base';

const DRIVER = 0x0c00;
const DD_ROM = 0x6c00;
const DD = 0x0c00; // display data offset in RAM
const P = 0x29c;
const W = 0x2bc;
const FP = 0x2dc;
const FINC = 0x2fc;
const RAND = 0x31c;
const PIDX = 0x320;
const CALLVAL = 0x321;
const PARAMS = 0x324;
const WAVES = 0x32c;
const SEED = 0x2b435044;
const ONE = 1 << 20;
/** ARM cycles of the CALLFUNCTION handler around the actual function (estimate). */
const CALL_OVERHEAD = 60;

export class DpcPlusCart extends ArmCartBase {
  readonly type = 'DPC+';
  readonly bankCount = 6;
  protected readonly irqOpcodes = [0xa9, 0x85] as const;
  private readonly ram32: Int32Array;
  /** FASTFETCH register (fast fetch active while 0). */
  private fastFetch = 0xff;
  /** Fast fetch window: 1 during the cycle after an $A9 was delivered. */
  private ffArm = 0;
  private ffAddr = 0;

  constructor(image: Uint8Array) {
    let rom = image;
    if (image.length === 29 * 1024) {
      rom = new Uint8Array(32 * 1024);
      rom.set(image, 3 * 1024);
    } else if (image.length !== 32 * 1024) {
      throw new Error(`DPC+-Abbilder müssen 32 KB (oder 29 KB ohne Treiber) groß sein, nicht ${image.length} Bytes.`);
    }
    super(rom, 8192, { armHz: 70_000_000, musicHz: 70_000_000 / 3501, mamcr: 2, mamtim: 4, apbdiv: 1 });
    this.ram32 = new Int32Array(this.ram.buffer);
    this.cpu.hookLimit = DRIVER; // C code must not jump into the driver
    this.reset();
  }

  protected resetDriver(): void {
    this.ram.set(this.rom.subarray(0, 0x2000));
    this.ram.set(this.rom.subarray(DD_ROM, DD_ROM + 0x1400), DD);
    if (this.ram32[RAND >> 2] === 0) {
      // 29K image without driver: the values the driver image would provide.
      this.ram32[RAND >> 2] = SEED;
      this.ram[PIDX] = 3;
      for (let v = 0; v < 3; v++) this.ram32[(WAVES >> 2) + v] = 0x40000000 + DD;
    }
    this.bank = 5;
    this.fastFetch = 0xff;
    this.ffArm = 0;
  }

  // --- 6507 side -------------------------------------------------------------
  protected tickExtra(): void {
    if (this.ffArm) this.ffArm--;
  }

  read(addr: number, openBus: number): number {
    if (this.feeding) {
      const v = this.feedRead(addr);
      if (v >= 0) return v;
    }
    const a = addr & 0xfff;
    if (this.ffArm === 1 && (addr & 0x7ff) === this.ffAddr) {
      this.ffArm = 0;
      const operand = this.rom[DRIVER + this.bank * 4096 + a];
      if (operand < 0x28) return this.readRegister(operand, true);
      return operand;
    }
    this.ffArm = 0;
    if (a < 0x80) return a < 0x28 ? this.readRegister(a, true) : openBus;
    if (a >= 0xff6 && a <= 0xffb) this.bank = a - 0xff6;
    const v = this.rom[DRIVER + this.bank * 4096 + a];
    if (v === 0xa9 && this.fastFetch === 0) {
      this.ffArm = 2;
      this.ffAddr = (addr + 1) & 0x7ff;
    }
    return v;
  }

  peek(addr: number): number {
    if (this.feeding) return this.peekFeed();
    const a = addr & 0xfff;
    if (a < 0x28) return this.readRegister(a, false);
    return this.rom[DRIVER + this.bank * 4096 + a];
  }

  write(addr: number, value: number): void {
    this.ffArm = 0;
    if (this.feeding) return;
    const a = addr & 0xfff;
    if (a < 0x80) {
      if (a < 0x28) this.readRegister(a, true);
      else this.writeRegister(a, value);
      return;
    }
    if (a >= 0xff6 && a <= 0xffb) this.bank = a - 0xff6;
  }

  // --- Registers ---------------------------------------------------------------
  private ptr(i: number): number { return this.ram32[(P >> 2) + i]; }
  private ddByte(pointer: number): number { return this.ram[DD + (pointer >>> 20)]; }

  /** Window test exactly as the driver computes it on the 32 bit words. */
  private inWindow(i: number): boolean {
    const p = this.ram32[(P >> 2) + i];
    const w = this.ram32[(W >> 2) + i];
    const r6 = (w - (p << 4)) >>> 0;
    const r4 = (w - (w << 8)) >>> 0;
    return r4 < r6;
  }

  private readRegister(reg: number, commit: boolean): number {
    const i = reg & 7;
    const ram32 = this.ram32;
    switch (reg >> 3) {
      case 0:
        if (reg === 0) { // RANDOM0NEXT: ror 11, xor taps if the result is negative
          const x = ram32[RAND >> 2];
          let y = (x >>> 11) | (x << 21);
          if (y < 0) y ^= 0x10adab1e;
          if (commit) ram32[RAND >> 2] = y;
          return y & 0xff;
        }
        if (reg === 1) { // RANDOM0PRIOR: inverse step
          let x = ram32[RAND >> 2];
          if (x < 0) x ^= 0x10adab1e;
          const y = (x >>> 21) | (x << 11);
          if (commit) ram32[RAND >> 2] = y;
          return y & 0xff;
        }
        if (reg <= 4) return this.ram[RAND + reg - 1]; // RANDOM1-3
        return this.musicAmplitude() & 0xff; // AMPLITUDE ($05-$07)
      case 1: { // DFxDATA
        const p = this.ptr(i);
        if (commit) ram32[(P >> 2) + i] = p + ONE;
        return this.ddByte(p);
      }
      case 2: { // DFxDATAW
        const p = this.ptr(i);
        const v = this.inWindow(i) ? this.ddByte(p) : ram32[(W >> 2) + i] & 0xff; // tested on the old pointer
        if (commit) ram32[(P >> 2) + i] = p + ONE;
        return v;
      }
      case 3: { // DFxFRACDATA
        const fp = ram32[(FP >> 2) + i];
        if (commit) ram32[(FP >> 2) + i] = fp + (ram32[(FINC >> 2) + i] << 12);
        return this.ddByte(fp);
      }
      default: // DFxFLAG ($20-$27)
        return this.inWindow(i) ? 0xff : ram32[(W >> 2) + i] & 0xff;
    }
  }

  private writeRegister(reg: number, v: number): void {
    const i = reg & 7;
    const ram32 = this.ram32;
    switch (reg >> 3) {
      case 5: ram32[(FP >> 2) + i] = (ram32[(FP >> 2) + i] & ~0x0ffff000) | (v << 20); return; // FRACLOW
      case 6: ram32[(FP >> 2) + i] = (ram32[(FP >> 2) + i] & 0x0fffffff) | (v << 28); return; // FRACHI
      case 7: // FRACINC: also clears the fraction
        ram32[(FP >> 2) + i] &= ~0xff000;
        this.ram[FINC + i * 4] = v;
        return;
      case 8: this.ram[W + i * 4 + 3] = v; return; // TOP
      case 9: this.ram[W + i * 4 + 2] = v; return; // BOTTOM
      case 10: ram32[(P >> 2) + i] = (ram32[(P >> 2) + i] & ~0x0ff00000) | (v << 20); return; // LOW
      case 11:
        switch (reg) {
          case 0x58: this.fastFetch = v; return;
          case 0x59: { // PARAMETER
            const idx = (this.ram[PIDX] + 1) & 0xff;
            this.ram[PIDX] = idx;
            if (idx < 11) this.ram[PIDX + idx] = v;
            return;
          }
          case 0x5a: this.callFunction(v); return;
          case 0x5b: ram32[(P >> 2) + 3] = (ram32[(P >> 2) + 3] & 0x0fffffff) | (v << 28); return; // aliases DF3HI
          case 0x5c: this.counters[2] = 0; return;
          default: ram32[(WAVES >> 2) + i - 5] = 0x40000000 + DD + (v << 5); return; // WAVEFORM0-2
        }
      case 12: { // PUSH: decrement, then write
        const p = ram32[(P >> 2) + i] - ONE;
        ram32[(P >> 2) + i] = p;
        this.ram[DD + (p >>> 20)] = v;
        return;
      }
      case 13: ram32[(P >> 2) + i] = (ram32[(P >> 2) + i] & 0x0fffffff) | (v << 28); return; // HI
      case 14:
        if (reg === 0x70) ram32[RAND >> 2] = SEED;
        else if (reg <= 0x74) this.ram[RAND + i - 1] = v;
        else this.freqs[reg - 0x75] = ram32[((DD + 0x1000) >> 2) + v]; // NOTE0-2
        return;
      case 15: { // WRITE: write, then increment
        const p = ram32[(P >> 2) + i];
        this.ram[DD + (p >>> 20)] = v;
        ram32[(P >> 2) + i] = p + ONE;
        return;
      }
    }
  }

  private musicAmplitude(): number {
    const c = this.counters;
    const w = WAVES >> 2;
    return this.armByte(this.ram32[w] + (c[0] >>> 27)) +
      this.armByte(this.ram32[w + 1] + (c[1] >>> 27)) +
      this.armByte(this.ram32[w + 2] + (c[2] >>> 27));
  }

  protected irqAmplitude(): number { return this.musicAmplitude(); }

  // --- CALLFUNCTION ------------------------------------------------------------
  private callFunction(v: number): void {
    this.ram[CALLVAL] = v;
    // The driver parks its fast fetch register in RAM word 0x28 (bits 8-15) during the call.
    this.ram[0x28] = 0xff;
    this.ram[0x29] = this.fastFetch;
    let cycles = CALL_OVERHEAD;
    if (v >= 0xfe) {
      // C code at 0xC00 (ARM state booter), SVC stack 0x40001FDC.
      cycles += this.runArm(DRIVER, 0x40001fdc);
    } else {
      this.ram[PIDX] = 3;
      if (v === 1 || v === 2) {
        const prm = PARAMS;
        let src = ((this.ram[prm] | (this.ram[prm + 1] << 8)) + 0xc00) & ~0x8000;
        const f = this.ram[prm + 2] & 7;
        let dst = DD + (this.ptr(f) >>> 20);
        let count = this.ram[prm + 3];
        const mask = this.ram.length - 1;
        do {
          this.ram[dst & mask] = v === 1 ? this.armByte(src++) : this.ram[prm];
          dst++;
          count = (count - 1) & 0xff;
          cycles += v === 1 ? 6 : 4;
        } while (count !== 0 && count !== 0xff);
      }
    }
    this.fastFetch = this.ram[0x29];
    this.startFeed(cycles, v === 0xfe);
  }

  // --- State -------------------------------------------------------------------
  saveState(w: StateWriter): void {
    this.saveBase(w);
    w.u8(this.fastFetch);
    w.u8(this.ffArm);
    w.i32(this.ffAddr);
  }

  loadState(r: StateReader): void {
    this.loadBase(r);
    this.fastFetch = r.u8();
    this.ffArm = r.u8();
    this.ffAddr = r.i32();
  }
}
