import { Cpu6507 } from './cpu';
import { Riot } from './riot';
import { Tia } from './tia';
import { createCartridge } from './cart';
import { Controllers } from './controllers';
import {
  CPU_HZ, StateReader, StateWriter, createInputState,
  type Bus, type Cartridge, type InputState, type MapperType, type Region, type TiaRevision, type VideoFrame,
} from './types';

const STATE_MAGIC = 0x41323653; // "A26S"
const STATE_VERSION = 3;

export interface ConsoleOptions {
  /** Omit for auto-detection. */
  mapper?: MapperType;
  region?: Region;
  input?: InputState;
  /** TIA chip revision (default 'standard'); can be changed later through `tia.revision`. */
  tiaRevision?: TiaRevision;
}

/** Wires CPU, TIA, RIOT and cartridge together at colour clock granularity. */
export class Console implements Bus {
  readonly cpu: Cpu6507;
  readonly tia: Tia;
  readonly riot: Riot;
  readonly cart: Cartridge;
  readonly input: InputState;
  /** Controller port logic shared by TIA and RIOT (state saved with the RIOT). */
  readonly controllers: Controllers;
  region: Region;
  /** PCs (13 bit) at which runFrame stops before the instruction executes. */
  readonly breakpoints = new Set<number>();
  /** CPU cycles since power on. */
  cycles = 0;
  private dataBus = 0;
  /** Colour clock within the current CPU cycle, 0..2. */
  private phase = 0;
  private readonly romHash: number;

  constructor(rom: Uint8Array, options: ConsoleOptions = {}) {
    this.region = options.region ?? 'NTSC';
    this.input = options.input ?? createInputState();
    this.cart = createCartridge(rom, options.mapper);
    this.controllers = new Controllers(this.input);
    this.tia = new Tia(this.input, this.controllers);
    this.tia.revision = options.tiaRevision ?? 'standard';
    this.riot = new Riot(this.input, this.controllers);
    this.cpu = new Cpu6507(this);
    this.romHash = fnv1a(rom);
    this.reset();
  }

  /** Power cycle. */
  reset(): void {
    this.cart.reset();
    this.tia.reset();
    this.riot.reset();
    this.cpu.reset();
    this.cycles = 0;
    this.phase = 0;
    this.dataBus = 0;
  }

  // --- Bus -----------------------------------------------------------------
  read(addr: number): number {
    addr &= 0x1fff;
    let value: number;
    if (addr & 0x1000) {
      value = this.cart.read(addr, this.dataBus);
      this.dataBus = value;
      return value;
    }
    if (addr & 0x80) value = this.riot.read(addr);
    else value = this.tia.read(addr, this.dataBus);
    this.dataBus = value;
    this.cart.snoop(addr, value, false);
    return value;
  }

  write(addr: number, value: number): void {
    addr &= 0x1fff;
    this.dataBus = value;
    if (addr & 0x1000) {
      this.cart.write(addr, value);
      return;
    }
    if (addr & 0x80) this.riot.write(addr, value);
    else this.tia.write(addr, value);
    this.cart.snoop(addr, value, true);
  }

  /** Side-effect free read. */
  peek(addr: number): number {
    addr &= 0x1fff;
    if (addr & 0x1000) return this.cart.peek(addr);
    if (addr & 0x80) return this.riot.peek(addr);
    return this.tia.peek(addr);
  }

  // --- Timing --------------------------------------------------------------
  /** One TIA colour clock. Every third one completes a CPU cycle. */
  stepColorClock(): void {
    this.tia.clock();
    if (++this.phase < 3) return;
    this.phase = 0;
    this.cycles++;
    this.riot.tick();
    this.cart.tick(CPU_HZ[this.region]);
    this.cpu.tick(this.tia.rdy);
  }

  stepCycle(): void {
    do this.stepColorClock(); while (this.phase !== 0);
  }

  /** Runs to the next instruction boundary (WSYNC stalls belong to the following instruction). */
  stepInstruction(): void {
    do this.stepCycle(); while (!this.cpu.atInstructionStart && !this.cpu.jammed);
  }

  stepScanline(): void {
    const line = this.tia.scanline;
    const frame = this.tia.frame.number;
    for (let i = 0; i < 228 && this.tia.scanline === line && this.tia.frame.number === frame; i++) this.stepColorClock();
  }

  /**
   * Runs until the TIA completes a frame. Returns 'breakpoint' if stopped early.
   * The instruction at the current PC is never matched, so continuing from a breakpoint works.
   */
  runFrame(): 'frame' | 'breakpoint' {
    const start = this.tia.frame.number;
    if (this.breakpoints.size === 0) {
      while (this.tia.frame.number === start) this.stepColorClock();
      return 'frame';
    }
    while (this.tia.frame.number === start) {
      this.stepColorClock();
      if (this.phase === 0 && this.cpu.justFinishedInstruction && this.breakpoints.has(this.cpu.pc & 0x1fff)) return 'breakpoint';
    }
    return 'frame';
  }

  /** Last completed frame. */
  get frame(): VideoFrame { return this.tia.frame; }

  // --- State ---------------------------------------------------------------
  saveState(): Uint8Array {
    const w = new StateWriter();
    w.i32(STATE_MAGIC);
    w.u8(STATE_VERSION);
    w.i32(this.romHash);
    w.f64(this.cycles);
    w.u8(this.dataBus);
    w.u8(this.phase);
    this.cpu.saveState(w);
    this.tia.saveState(w);
    this.riot.saveState(w);
    this.cart.saveState(w);
    return w.finish();
  }

  /** Throws if the state is corrupt or belongs to another ROM; the console is left unchanged then. */
  loadState(data: Uint8Array): void {
    const backup = this.saveState();
    try {
      this.readState(data);
    } catch (e) {
      this.readState(backup);
      throw e;
    }
  }

  private readState(data: Uint8Array): void {
    const r = new StateReader(data);
    if (r.i32() !== STATE_MAGIC) throw new Error('Not a savestate');
    if (r.u8() !== STATE_VERSION) throw new Error('Incompatible savestate version');
    if (r.i32() !== this.romHash) throw new Error('Savestate belongs to a different ROM');
    this.cycles = r.f64();
    this.dataBus = r.u8();
    this.phase = r.u8();
    this.cpu.loadState(r);
    this.tia.loadState(r);
    this.riot.loadState(r);
    this.cart.loadState(r);
    if (!r.done) throw new Error('Savestate has trailing data');
  }
}

function fnv1a(data: Uint8Array): number {
  let h = 0x811c9dc5;
  for (const b of data) h = Math.imul(h ^ b, 0x01000193);
  return h | 0;
}

/** Runs a throw-away console and classifies by scanlines per frame. SECAM is not distinguishable from PAL. */
export function detectRegion(rom: Uint8Array, mapper?: MapperType): Region {
  const c = new Console(rom, { mapper });
  let pal = 0;
  let ntsc = 0;
  for (let i = 0; i < 60; i++) {
    c.runFrame();
    if (i < 20) continue;
    if (c.frame.lines >= 287) pal++;
    else ntsc++;
  }
  return pal > ntsc ? 'PAL' : 'NTSC';
}
