/**
 * CDF family (Harmony/Melody, Chris Walton, Fred Quimby, Darrell Spice Jr.; CDFJ+ with John Champeau):
 * CDF0, CDF1, CDFJ, CDFJ+.
 *
 * Sources: cdfj.h / cdfjplus.h / defines_cdfj*.h of the public example projects (Collect3, the
 * CDFJ+ template), and the behaviour of the CDFJ driver (2019-03-17, from the Collect3 sources) and
 * the CDFJ+ driver (version 48, from the CDFJ+ template) read off the driver binaries. Facts only;
 * no emulator source was consulted. CDF0/CDF1 offsets are from memory of SpiceWare's format
 * descriptions and were checked only for consistency (34 pointers each) - see the report.
 *
 * Image: driver at $0000-$07FF (copied into ARM RAM at power-on; its bytes are the initial register
 * values). CDF0/1/J: C code at $0800 (ARM state booter), 6507 banks 0-6 at $1000+n*$1000, start in
 * bank 6, hotspots $1FF5-$1FFB (and $1FF4 = bank 6). CDFJ+: banks 0-6 at $0800+n*$1000, start in
 * bank 0, hotspots $1FF4-$1FFA ($1FFB = bank 0), C entry and stack read from $17F8/$17F4 (bank 0's
 * $FFF8/$FFF4 words), ROM 32K-512K, RAM 8K (32K ROM), 16K (64K/128K), 32K (256K/512K).
 *
 * ARM RAM: datastream pointers at ptr+4i, increments at inc+4i, three waveform pointers at wave
 * (absolute ARM addresses; voice 0 doubles as sample pointer), display data at 0x800.
 *   CDF0  ptr 0x6E0 inc 0x768 wave 0x7F0   32 streams + COMM + JMP           AMPLITUDE $22
 *   CDF1  ptr 0x0A0 inc 0x128 wave 0x1B0   32 streams + COMM + JMP           AMPLITUDE $22
 *   CDFJ  ptr 0x098 inc 0x124 wave 0x1B0   32 streams + COMM + JMP1 + JMP2   AMPLITUDE $23
 *   CDFJ+ like CDFJ
 * Pointers are 12.20 fixed point (CDFJ+: 16.16); a fetch adds increment << 12 (CDFJ+: << 8).
 *
 * Write registers: $1FF0 DSWRITE (byte to display data at the COMM pointer, pointer + 1),
 * $1FF1 DSPTR (pointer = (pointer << 8) | value, write high byte first; fraction cleared),
 * $1FF2 SETMODE (low nibble 0 = fast fetch on; high nibble 0 = digital samples, else 3 voice music),
 * $1FF3 CALLFN (runs the C code; $FE with the audio interrupt).
 * Fast fetch: after the driver delivered ROM byte $A9 (CDFJ+: also the LDX/LDY opcodes enabled in
 * the driver), a fetch of the next address returns datastream (operand - offset) if that is below
 * the AMPLITUDE index + 1 (CDFJ+ offset 0..200 is patched into the driver). Fast jump: ROM bytes
 * $4C $00/$01 $00 jump through stream JMP1/JMP2 (two bytes, pointer += 2).
 * C code calls the driver's SetNote/ResetWave/GetWavePtr/SetWaveSize at 0x751/0x755/0x759/0x75D;
 * these are intercepted (r2 = voice, r3 = value; r4 is clobbered as by the driver).
 */
import type { StateReader, StateWriter } from '../types';
import { ArmCartBase } from './arm-base';
import type { ThumbCpu } from '../arm/thumb';

export type CdfVersion = 'CDF0' | 'CDF1' | 'CDFJ' | 'CDFJ+';

interface Layout {
  ptr: number;
  inc: number;
  wave: number;
  jmpStreams: number;
  amplitude: number;
  plus: boolean;
}

const LAYOUTS: Record<CdfVersion, Layout> = {
  CDF0: { ptr: 0x6e0, inc: 0x768, wave: 0x7f0, jmpStreams: 1, amplitude: 0x22, plus: false },
  CDF1: { ptr: 0x0a0, inc: 0x128, wave: 0x1b0, jmpStreams: 1, amplitude: 0x22, plus: false },
  CDFJ: { ptr: 0x098, inc: 0x124, wave: 0x1b0, jmpStreams: 2, amplitude: 0x23, plus: false },
  'CDFJ+': { ptr: 0x098, inc: 0x124, wave: 0x1b0, jmpStreams: 2, amplitude: 0x23, plus: true },
};

const COMM = 0x20;
const JMP = 0x21;
const DD = 0x800;
/** ARM cycles of the CALLFN handler around the C code (estimate). */
const CALL_OVERHEAD = 80;
const FF_NONE = 0;
const FF_FETCH = 1;
const FF_JMP1 = 2;
const FF_JMP2 = 3;

function indexOf(rom: Uint8Array, text: string, from: number, to: number): number {
  const end = Math.min(rom.length, to) - text.length;
  outer: for (let i = from; i <= end; i++) {
    for (let j = 0; j < text.length; j++) if (rom[i + j] !== text.charCodeAt(j)) continue outer;
    return i;
  }
  return -1;
}

/** Version from the driver signature: "PLUSCDFJ", or "CDF" + version byte three times in a row. */
export function cdfVersionOf(rom: Uint8Array): CdfVersion | null {
  if (rom.length < 0x8000) return null;
  if (indexOf(rom, 'PLUSCDFJ', 0, 0x800) >= 0) return 'CDFJ+';
  for (let i = indexOf(rom, 'CDF', 0, 0x800); i >= 0; i = indexOf(rom, 'CDF', i + 1, 0x800)) {
    const v = rom[i + 3];
    if (i + 12 > rom.length) break;
    if (indexOf(rom, 'CDF', i + 4, i + 7) !== i + 4 || indexOf(rom, 'CDF', i + 8, i + 11) !== i + 8) continue;
    if (rom[i + 7] !== v || rom[i + 11] !== v) continue;
    if (v === 0) return 'CDF0';
    if (v === 1) return 'CDF1';
    if (v === 0x4a) return 'CDFJ';
  }
  return null;
}

export class CdfCart extends ArmCartBase {
  readonly type = 'CDF';
  readonly bankCount = 7;
  readonly version: CdfVersion;
  protected readonly irqOpcodes = [0xa2, 0x86] as const;
  private readonly layout: Layout;
  private readonly ram32: Int32Array;
  private readonly ramMask: number;
  private readonly bankBase: number;
  private readonly hotBank: readonly number[];
  private readonly startBank: number;
  /** Fast fetch opcodes (index = opcode) and operand offset. */
  private readonly ffOpcode = new Uint8Array(256);
  private readonly ffOffset: number;
  private readonly ptrShift: number;
  private readonly incShift: number;
  private readonly one: number;
  private mode = 0xff;
  private ffArm = 0;
  private ffKind = FF_NONE;
  private ffAddr = 0;
  private ffStream = 0;
  /** Waveform index shift per voice (SetWaveSize patches the driver's "lsr #27"). */
  private readonly waveShift = new Uint8Array([27, 27, 27]);

  constructor(rom: Uint8Array, version?: CdfVersion) {
    const v = version ?? cdfVersionOf(rom);
    if (!v) throw new Error('Kein CDF-Treiber im ROM gefunden (Signatur "CDF" fehlt).');
    const plus = v === 'CDFJ+';
    if (plus ? rom.length < 0x8000 || rom.length > 0x80000 : rom.length !== 0x8000) {
      throw new Error(`${v}-Abbilder müssen ${plus ? '32 bis 512 KB' : '32 KB'} groß sein, nicht ${rom.length} Bytes.`);
    }
    const ramSize = !plus || rom.length <= 0x8000 ? 8192 : rom.length <= 0x20000 ? 16384 : 32768;
    super(rom, ramSize, plus
      ? { armHz: 60_000_000, musicHz: 15_000_000 / 751, mamcr: 2, mamtim: 3, apbdiv: 0 }
      : { armHz: 70_000_000, musicHz: 70_000_000 / 3501, mamcr: 2, mamtim: 4, apbdiv: 1 });
    this.version = v;
    this.layout = LAYOUTS[v];
    this.ram32 = new Int32Array(this.ram.buffer);
    this.ramMask = ramSize - 1;
    this.bankBase = plus ? 0x800 - 0x1000 : 0;
    this.hotBank = plus ? [0, 1, 2, 3, 4, 5, 6, 0] : [6, 0, 1, 2, 3, 4, 5, 6];
    this.startBank = plus ? 0 : 6;
    this.ptrShift = plus ? 16 : 20;
    this.incShift = plus ? 8 : 12;
    this.one = 1 << this.ptrShift;
    this.ffOpcode[0xa9] = 1;
    let offset = 0;
    if (plus) {
      // Driver v48 compares the fetched byte with $A9 and two patchable opcodes (LDX #, LDY # or
      // $A9 = off) and subtracts a patchable operand offset.
      const word = (i: number): number => (rom[i] | rom[i + 1] << 8 | rom[i + 2] << 16 | rom[i + 3] << 24) >>> 0;
      for (let i = 0; i + 12 <= 0x800; i += 4) {
        if (word(i) === 0xe35200a9 && (word(i + 4) & 0xffffff00) === 0x13520000 && (word(i + 8) & 0xffffff00) === 0x13520000) {
          this.ffOpcode[rom[i + 4]] = 1;
          this.ffOpcode[rom[i + 8]] = 1;
        }
        if (((word(i) & 0xffffff00) >>> 0) === 0xe2422000 && ((word(i + 4) & 0xffffff00) >>> 0) === 0xe3520000) offset = rom[i];
      }
    }
    this.ffOffset = offset;
    this.cpu.hookLimit = 0x800;
    this.cpu.hook = (cpu, pc) => this.driverCall(cpu, pc);
    this.reset();
  }

  protected resetDriver(): void {
    this.ram.set(this.rom.subarray(0, 0x800));
    this.bank = this.startBank;
    this.mode = 0xff;
    this.ffArm = 0;
    this.ffKind = FF_NONE;
    this.waveShift.fill(27);
  }

  private romIndex(a: number): number { return this.bankBase + (this.bank + 1) * 0x1000 + a; }

  // --- 6507 side -------------------------------------------------------------
  protected tickExtra(): void {
    if (this.ffArm) this.ffArm--;
  }

  read(addr: number, openBus: number): number {
    if (this.feeding) {
      const v = this.feedRead(addr);
      if (v >= 0) return v;
    }
    const a13 = addr & 0x1fff;
    if (this.ffArm === 1 && a13 === this.ffAddr) {
      this.ffArm = 0;
      switch (this.ffKind) {
        case FF_FETCH: return this.fetch(this.ffStream);
        case FF_JMP1: {
          const p = this.ram32[(this.layout.ptr >> 2) + this.ffStream];
          this.ffKind = FF_JMP2;
          this.ffArm = 2;
          this.ffAddr = a13 + 1;
          return this.dd(p);
        }
        case FF_JMP2: {
          const idx = (this.layout.ptr >> 2) + this.ffStream;
          const p = this.ram32[idx];
          this.ram32[idx] = p + 2 * this.one;
          return this.dd(p + this.one);
        }
      }
    }
    this.ffArm = 0;
    const a = addr & 0xfff;
    if (a >= 0xff0 && a <= 0xff3) return openBus; // write registers (no R/W line; not modelled)
    if (a >= 0xff4 && a <= 0xffb) this.bank = this.hotBank[a - 0xff4];
    const i = this.romIndex(a);
    const v = this.rom[i];
    if ((this.mode & 0x0f) === 0) this.armFastFetch(v, i, a13);
    return v;
  }

  private armFastFetch(v: number, i: number, a13: number): void {
    const rom = this.rom;
    if (this.ffOpcode[v]) {
      const s = rom[i + 1] - this.ffOffset;
      if (s >= 0 && s <= this.layout.amplitude && i + 1 < rom.length) {
        this.ffArm = 2;
        this.ffKind = FF_FETCH;
        this.ffAddr = a13 + 1;
        this.ffStream = s;
      }
    } else if (v === 0x4c && i + 2 < rom.length && rom[i + 2] === 0) {
      const lo = rom[i + 1];
      if (lo < this.layout.jmpStreams) {
        this.ffArm = 2;
        this.ffKind = FF_JMP1;
        this.ffAddr = a13 + 1;
        this.ffStream = JMP + lo;
      }
    }
  }

  peek(addr: number): number {
    if (this.feeding) return this.peekFeed();
    return this.rom[this.romIndex(addr & 0xfff)];
  }

  write(addr: number, value: number): void {
    this.ffArm = 0;
    if (this.feeding) return;
    const a = addr & 0xfff;
    const ptrIdx = this.layout.ptr >> 2;
    switch (a) {
      case 0xff0: { // DSWRITE
        const p = this.ram32[ptrIdx + COMM];
        this.ram[this.ddIndex(p)] = value;
        this.ram32[ptrIdx + COMM] = p + this.one;
        return;
      }
      case 0xff1: { // DSPTR
        const p = this.ram32[ptrIdx + COMM];
        this.ram32[ptrIdx + COMM] = this.layout.plus
          ? ((p << 8) & 0xff000000) | (value << 16)
          : ((p << 8) & 0xf0000000) | (value << 20);
        return;
      }
      case 0xff2: this.mode = value; return;
      case 0xff3: this.callFunction(value); return;
    }
    if (a >= 0xff4 && a <= 0xffb) this.bank = this.hotBank[a - 0xff4];
  }

  // --- Datastreams -------------------------------------------------------------
  private ddIndex(pointer: number): number {
    return (DD + (pointer >>> this.ptrShift)) & this.ramMask;
  }

  private dd(pointer: number): number { return this.ram[this.ddIndex(pointer)]; }

  private fetch(s: number): number {
    if (s === this.layout.amplitude) return this.amplitude();
    const idx = (this.layout.ptr >> 2) + s;
    const p = this.ram32[idx];
    this.ram32[idx] = p + (this.ram32[(this.layout.inc >> 2) + s] << this.incShift);
    return this.dd(p);
  }

  /** Datastream value without side effects (debugger, tests). */
  peekStream(s: number): number { return this.dd(this.ram32[(this.layout.ptr >> 2) + s]); }

  // --- Audio ---------------------------------------------------------------------
  private wavePtr(v: number): number { return this.ram32[(this.layout.wave >> 2) + v]; }

  private musicSum(): number {
    const c = this.counters;
    const s = this.waveShift;
    return this.armByte(this.wavePtr(0) + (c[0] >>> s[0])) +
      this.armByte(this.wavePtr(1) + (c[1] >>> s[1])) +
      this.armByte(this.wavePtr(2) + (c[2] >>> s[2]));
  }

  /** Sample nibble: byte at counter >> (shift + 1), high nibble first. `mask` as the driver path does. */
  private sample(shift: number, mask: boolean): number {
    const c = this.counters[0];
    const b = this.armByte(this.wavePtr(0) + (c >>> (shift + 1)));
    const v = (c >>> shift) & 1 ? b : b >> 4;
    return mask ? v & 0x0f : v;
  }

  private amplitude(): number {
    const music = (this.mode & 0xf0) !== 0;
    if (!this.layout.plus) return (music ? this.musicSum() : this.sample(20, true)) & 0xff;
    // CDFJ+: the byte computed at the previous read is delivered, then the next one is computed.
    const slot = this.layout.wave + 12;
    const out = this.ram[slot];
    this.ram[slot] = (music ? this.musicSum() : this.sample(12, false)) & 0xff;
    return out;
  }

  protected irqAmplitude(): number {
    return ((this.mode & 0xf0) !== 0 ? this.musicSum() : this.sample(20, true)) & 0x0f;
  }

  // --- ARM calls -----------------------------------------------------------------
  private callFunction(value: number): void {
    // The driver keeps the mode register in RAM word 0x28 while the C code runs (bits 8-15).
    this.ram[0x28] = 0xff;
    this.ram[0x29] = this.mode;
    let cycles = CALL_OVERHEAD;
    if (this.layout.plus) {
      const w = (i: number): number => this.rom[i] | this.rom[i + 1] << 8 | this.rom[i + 2] << 16 | this.rom[i + 3] << 24;
      cycles += this.runArm(w(0x17f8), w(0x17f4));
    } else {
      this.periph.mamcr = 1; // the CDFJ driver runs the C code with the MAM partially enabled
      try {
        cycles += this.runArm(0x800, 0x40001fdc);
      } finally {
        this.periph.mamcr = 2;
      }
    }
    this.mode = this.ram[0x29];
    this.startFeed(cycles, value === 0xfe);
  }

  /** Intercepts the driver's C-callable functions (Thumb stubs at 0x750-0x75C). */
  private driverCall(cpu: ThumbCpu, pc: number): boolean {
    const r = cpu.r;
    const voice = r[2];
    const v = voice < 1 ? 0 : voice === 1 ? 1 : 2;
    switch (pc) {
      case 0x750: this.freqs[v] = r[3]; break; // SetNote
      case 0x754: this.counters[v] = 0; break; // ResetWave
      case 0x758: r[2] = this.counters[v]; break; // GetWavePtr
      case 0x75c: if (voice >= 0 && voice <= 2) this.waveShift[voice] = r[3] & 31; break; // SetWaveSize
      default: return false;
    }
    const ret = r[14] | 1;
    r[4] = ret;
    cpu.cycles += 12;
    cpu.branch(ret);
    return true;
  }

  // --- State ---------------------------------------------------------------------
  saveState(w: StateWriter): void {
    this.saveBase(w);
    w.u8(this.mode);
    w.u8(this.ffArm);
    w.u8(this.ffKind);
    w.i32(this.ffAddr);
    w.u8(this.ffStream);
    w.bytes(this.waveShift);
  }

  loadState(r: StateReader): void {
    this.loadBase(r);
    this.mode = r.u8();
    this.ffArm = r.u8();
    this.ffKind = r.u8();
    this.ffAddr = r.i32();
    this.ffStream = r.u8();
    r.bytes(this.waveShift);
  }
}
