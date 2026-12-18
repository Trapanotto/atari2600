import type { MapperType, StateReader, StateWriter } from '../types';
import { BaseCart } from './mappers';

/*
 * Starpath Supercharger (AR): 6K of RAM in three 2K banks plus a 2K BIOS ROM, loaded from cassette.
 *
 * The cartridge edge carries no R/W line, so EVERYTHING the board does is driven by bus accesses (decoded the same for
 * loads and stores):
 *  - an access to $F000-$F0FF latches the low address byte into the data-hold latch. With RAM write enabled it also
 *    arms a write of that byte, which lands in RAM (and is forced onto the data bus) at the cartridge access exactly
 *    five address bus TRANSITIONS later. A transition is a cycle whose address differs from the previous cycle's,
 *    on the whole 13 bit bus, not only inside the cartridge window; a repeated address counts once. While a write
 *    is in flight the latch is frozen; a landing write that misses RAM (BIOS, or the fifth transition was not a
 *    cartridge access) is dropped.
 *  - a read of $FFF8 copies the latch into the control register: D7-D5 write delay (unused), D4-D2 bank layout,
 *    D1 RAM write enable, D0 ROM power off. Committing abandons a write still in flight.
 *
 * Tape: the tape deck and the original BIOS (copyrighted) are not emulated. A "fast load" image (one 8448 byte unit
 * per tape load: 8192 bytes of pages followed by a 256 byte header; or a headerless 6144 byte RAM dump) is stuffed
 * into RAM when a small replacement BIOS, written for this emulator, asks the board for it. The design of the stand-in
 * (documented entry points $F800 and $F80A, a load request answered by the board, the zero page stub at $FA that
 * commits the control byte and jumps into the game) follows the MIT licensed missingno-vcs emulator
 * (crates/systems/vcs/src/cartridge/supercharger/, see public/THIRD_PARTY_NOTICES.txt); the code is our own.
 */

const BANK = 0x800;
const RAM_SIZE = BANK * 3;
const PAGE = 0x100;
const MAX_PAGES = RAM_SIZE / PAGE;
const UNIT = 0x2100;
const DATA = 0x2000;

/** Bank in the low window ($F000-$F7FF) and in the high window ($F800-$FFFF; -1 = BIOS), per control bits 4-2. */
const LOW_BANK = new Int8Array([2, 0, 2, 0, 2, 1, 2, 1]);
const HIGH_BANK = new Int8Array([-1, -1, 0, 2, -1, -1, 1, 2]);

/** Stand-in BIOS layout (offsets in the 2K ROM at $F800). */
const BIOS_LOAD = 0x000;
const BIOS_REWIND = 0x00a;
const BIOS_LOADER = 0x020;
const BIOS_STUB = 0x060;
/** The board patches the start address and control byte into the stub template. */
const BIOS_START_LO = BIOS_STUB + 4;
const BIOS_START_HI = BIOS_STUB + 5;
const BIOS_CONTROL = BIOS_STUB + 6;
const LOAD_REQUEST_PAGE = 0x1900;
/** A load request answers 0xFF when a load was delivered, 0 when none can be. */
const LOADED = 0xff;

function buildBios(): Uint8Array {
  const bios = new Uint8Array(0x800).fill(0x02); // KIL: nothing but the entries is callable
  const put = (at: number, bytes: number[]): number => {
    bios.set(bytes, at);
    return at + bytes.length;
  };
  const abs = (offset: number): number[] => [(0xf800 + offset) & 0xff, (0xf800 + offset) >> 8];
  put(BIOS_LOAD, [0x4c, ...abs(BIOS_LOADER)]);
  put(BIOS_REWIND, [0x4c, ...abs(BIOS_LOADER)]);
  const hang = BIOS_LOADER + 0x38;
  let p = BIOS_LOADER;
  p = put(p, [0xa6, 0xfa]); // LDX $FA        load number the game asked for
  p = put(p, [0xbd, 0x00, 0xf9]); // LDA $F900,X   the board delivers it and answers
  p = put(p, [0xd0, 0x03]); // BNE ok
  p = put(p, [0x4c, ...abs(hang)]); // no tape: wait forever
  p = put(p, [0xa2, 0x05]); // LDX #5          copy the stub to $FA-$FF
  const copy = p;
  p = put(p, [0xbd, BIOS_STUB & 0xff, 0xf8 + (BIOS_STUB >> 8)]); // LDA stub,X
  p = put(p, [0x95, 0xfa]); // STA $FA,X
  p = put(p, [0xca]); // DEX
  p = put(p, [0x10, (copy - (p + 2)) & 0xff]); // BPL copy
  p = put(p, [0xa9, 0x00, 0xa2, 0x9d]); // LDA #0 / LDX #$9D     clear $81-$9D like the real BIOS
  const clear = p;
  p = put(p, [0x95, 0x00, 0xca, 0xe0, 0x80]); // STA $00,X / DEX / CPX #$80
  p = put(p, [0xd0, (clear - (p + 2)) & 0xff]); // BNE clear
  p = put(p, [0xad, ...abs(BIOS_CONTROL)]); // LDA control byte
  p = put(p, [0x85, 0x80, 0xaa]); // STA $80 / TAX
  p = put(p, [0xbd, 0x00, 0xf0]); // LDA $F000,X    latch it; the stub commits it
  p = put(p, [0xa9, 0x00, 0xa2, 0xff, 0xa0, 0x00, 0x9a]); // A=0 X=$FF Y=0, TXS
  put(p, [0x4c, 0xfa, 0x00]); // JMP $00FA
  put(hang, [0x4c, ...abs(hang)]);
  put(BIOS_STUB, [0xcd, 0xf8, 0xff, 0x4c, 0x00, 0x00, 0x00]); // CMP $FFF8 / JMP start / control byte
  put(0x7fc, abs(BIOS_LOAD)); // reset vector
  return bios;
}
const BIOS_TEMPLATE = buildBios();

interface Load {
  /** 8192 bytes of pages. */
  data: Uint8Array;
  /** Per page: bank (bits 0-1) and page in bank (bits 2-4). */
  table: Uint8Array;
  pages: number;
  start: number;
  control: number;
  id: number;
}

/** True for sizes that are tape images: one headerless RAM dump or whole 8448 byte loads. */
export function isSuperchargerSize(n: number, maxLoads = 8): boolean {
  return n === 6144 || (n >= UNIT && n % UNIT === 0 && n / UNIT <= maxLoads);
}

/** Header checksums are not enforced: dumps with broken ones exist and the tape errors they model do not. */
function parseLoads(rom: Uint8Array): Load[] {
  const loads: Load[] = [];
  if (rom.length === 6144) {
    // Raw RAM dump without header: banks in order, entry through the reset vector at the end of the last bank,
    // layout 3 (bank 0 low, bank 2 high) with writes off. A guess, there is no standard for these.
    const table = new Uint8Array(MAX_PAGES);
    for (let i = 0; i < MAX_PAGES; i++) table[i] = (i >> 3) | ((i & 7) << 2);
    const data = new Uint8Array(DATA);
    data.set(rom);
    const start = rom[6142] | (rom[6143] << 8);
    loads.push({ data, table, pages: MAX_PAGES, start, control: 0x0c, id: 0 });
    return loads;
  }
  for (let off = 0; off + UNIT <= rom.length; off += UNIT) {
    const h = off + DATA;
    const table = new Uint8Array(MAX_PAGES);
    for (let i = 0; i < MAX_PAGES; i++) table[i] = rom[h + 0x10 + i];
    loads.push({
      data: rom.subarray(off, off + DATA),
      table,
      pages: Math.min(rom[h + 3], MAX_PAGES),
      start: rom[h] | (rom[h + 1] << 8),
      control: rom[h + 2],
      id: rom[h + 5],
    });
  }
  return loads;
}

export class SuperchargerCart extends BaseCart {
  readonly type: MapperType = 'AR';
  readonly bankCount = 3;
  private readonly loads: Load[];
  private readonly ram = new Uint8Array(RAM_SIZE);
  private readonly bios = new Uint8Array(BIOS_TEMPLATE);
  private control = 0;
  private dataHold = 0;
  private pending = false;
  private pendingValue = 0;
  /** Address bus transitions left until the armed write lands (0 = this one); below 0 it has been missed. */
  private delay = 0;
  private lastAddr = 0;
  /** Index of the load the tape stands at, -1 before the first one. */
  private current = -1;

  constructor(rom: Uint8Array) {
    super();
    this.loads = parseLoads(rom);
    this.reset();
  }

  get currentBank(): number { return LOW_BANK[(this.control >> 2) & 7]; }

  reset(): void {
    this.ram.fill(0);
    this.bios.set(BIOS_TEMPLATE);
    this.control = 0;
    this.dataHold = 0;
    this.pending = false;
    this.pendingValue = 0;
    this.delay = 0;
    this.lastAddr = 0;
    this.current = -1;
  }

  private cycle(a: number): void {
    if (a === this.lastAddr) return;
    this.lastAddr = a;
    if (this.pending && this.delay >= 0) this.delay--;
  }

  /**
   * Delivers the load the BIOS asked for. A load is found by its id (multi-load images), starting where the tape
   * stands. If the id is unknown the next load in tape order is taken instead (lenient; the real deck would wait).
   */
  private load(id: number): number {
    const n = this.loads.length;
    let index = -1;
    for (let k = 0; k < n && index < 0; k++) {
      const i = (Math.max(this.current, 0) + k) % n;
      if (this.loads[i].id === id) index = i;
    }
    if (index < 0) index = (this.current + 1) % n;
    this.current = index;
    const load = this.loads[index];
    for (let p = 0; p < load.pages; p++) {
      const e = load.table[p];
      const bank = e & 3;
      if (bank >= 3) continue;
      const to = bank * BANK + ((e >> 2) & 7) * PAGE;
      this.ram.set(load.data.subarray(p * PAGE, p * PAGE + PAGE), to);
    }
    this.bios[BIOS_START_LO] = load.start & 0xff;
    this.bios[BIOS_START_HI] = (load.start >> 8) & 0xff;
    this.bios[BIOS_CONTROL] = load.control;
    return LOADED;
  }

  /** RAM offset of a cartridge address, or -1 where the BIOS (or nothing) answers. */
  private cell(a: number): number {
    const cfg = (this.control >> 2) & 7;
    const bank = a & 0x800 ? HIGH_BANK[cfg] : LOW_BANK[cfg];
    return bank < 0 ? -1 : bank * BANK + (a & 0x7ff);
  }

  /**
   * The board's reaction to a cartridge access: lands a due write (returns its value, which the board drives onto
   * the bus), latches $F0xx and commits the control byte on $FFF8. -1 = the board drives nothing.
   */
  private window(a: number): number {
    const inFlight = this.pending;
    let driven = -1;
    if (this.pending && this.delay <= 0) {
      const value = this.pendingValue;
      const due = this.delay === 0;
      this.pending = false;
      if (due && (this.control & 2)) {
        const c = this.cell(a);
        if (c >= 0) {
          this.ram[c] = value;
          driven = value;
        }
      }
    }
    if ((a & 0x1f00) === 0x1000) {
      const writesOn = (this.control & 2) !== 0;
      // With writes enabled the latch freezes while a write is in flight, so the first armed value wins.
      if (!(writesOn && inFlight)) {
        this.dataHold = a & 0xff;
        if (writesOn) {
          this.pending = true;
          this.pendingValue = this.dataHold;
          this.delay = 5;
        }
      }
    }
    if (a === 0x1ff8) {
      this.control = this.dataHold;
      this.pending = false;
    }
    return driven;
  }

  private biosMapped(): boolean {
    return HIGH_BANK[(this.control >> 2) & 7] < 0 && (this.control & 1) === 0;
  }

  read(addr: number, openBus: number): number {
    const a = addr & 0x1fff;
    this.cycle(a);
    const driven = this.window(a);
    if (a === 0x1ff9) return 0; // tape input: no deck
    if ((a & 0x1f00) === LOAD_REQUEST_PAGE && this.biosMapped()) return this.load(a & 0xff);
    if (driven >= 0) return driven;
    const c = this.cell(a);
    if (c >= 0) return this.ram[c];
    return this.control & 1 ? openBus : this.bios[a & 0x7ff];
  }

  write(addr: number, _value: number): void {
    const a = addr & 0x1fff;
    this.cycle(a);
    this.window(a);
  }

  snoop(addr: number): void { this.cycle(addr & 0x1fff); }

  peek(addr: number): number {
    const a = addr & 0x1fff;
    const c = this.cell(a);
    if (c >= 0) return this.ram[c];
    return this.control & 1 ? 0 : this.bios[a & 0x7ff];
  }

  saveState(w: StateWriter): void {
    w.bytes(this.ram);
    w.u8(this.bios[BIOS_START_LO]);
    w.u8(this.bios[BIOS_START_HI]);
    w.u8(this.bios[BIOS_CONTROL]);
    w.u8(this.control);
    w.u8(this.dataHold);
    w.bool(this.pending);
    w.u8(this.pendingValue);
    w.i32(this.delay);
    w.i32(this.lastAddr);
    w.i32(this.current);
  }

  loadState(r: StateReader): void {
    r.bytes(this.ram);
    this.bios[BIOS_START_LO] = r.u8();
    this.bios[BIOS_START_HI] = r.u8();
    this.bios[BIOS_CONTROL] = r.u8();
    this.control = r.u8();
    this.dataHold = r.u8();
    this.pending = r.bool();
    this.pendingValue = r.u8();
    this.delay = Math.max(-1, Math.min(5, r.i32()));
    this.lastAddr = r.i32() & 0x1fff;
    this.current = Math.max(-1, Math.min(this.loads.length - 1, r.i32()));
  }
}
