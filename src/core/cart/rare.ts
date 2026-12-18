import type { MapperType, StateReader, StateWriter } from '../types';
import { BaseCart } from './mappers';

/*
 * Rarer boards and homebrew formats. The decode rules of several of them follow the MIT licensed
 * missingno-vcs emulator (crates/systems/vcs/src/cartridge/*.rs, see public/THIRD_PARTY_NOTICES.txt) and the
 * header comments of its test ROMs; the code is written from scratch for this structure.
 *
 * Every board here only sees the bus: `read`/`write` are accesses with A12=1 (the cartridge window), `snoop` is
 * every access with A12=0 (TIA, RIOT and their mirrors), also reads and writes alike. The cartridge edge has no
 * R/W line, so a board that decodes a "write port" takes a load of it for a store (bus residue goes into the cell).
 */

/** A 4K window onto one of several 4K banks. */
abstract class WindowCart extends BaseCart {
  readonly bankCount: number;
  protected bank: number;
  constructor(readonly type: MapperType, protected readonly rom: Uint8Array, private readonly start = 0) {
    super();
    this.bankCount = rom.length >> 12;
    this.bank = start;
  }
  get currentBank(): number { return this.bank; }
  reset(): void { this.bank = this.start; }
  read(addr: number, _openBus: number): number { return this.rom[(this.bank << 12) + (addr & 0xfff)]; }
  peek(addr: number): number { return this.rom[(this.bank << 12) + (addr & 0xfff)]; }
  saveState(w: StateWriter): void { w.i32(this.bank); }
  loadState(r: StateReader): void { this.bank = r.i32() % this.bankCount; }
}

/** F0 (Dynacom Megaboy): every access to $1FF0 steps to the next of 16 banks. */
export class F0Cart extends WindowCart {
  constructor(rom: Uint8Array) { super('F0', rom, 0); }
  private hot(a: number): void { if (a === 0xff0) this.bank = (this.bank + 1) % this.bankCount; }
  read(addr: number, openBus: number): number { this.hot(addr & 0xfff); return super.read(addr, openBus); }
  write(addr: number): void { this.hot(addr & 0xfff); }
}

/** JANE (Tarzan prototype): $1FF0, $1FF1, $1FF8, $1FF9 select banks 0 to 3. */
export class JaneCart extends WindowCart {
  constructor(rom: Uint8Array) { super('JANE', rom, 0); }
  private hot(a: number): void {
    if (a === 0xff0) this.bank = 0;
    else if (a === 0xff1) this.bank = 1;
    else if (a === 0xff8) this.bank = 2;
    else if (a === 0xff9) this.bank = 3;
  }
  read(addr: number, openBus: number): number { this.hot(addr & 0xfff); return super.read(addr, openBus); }
  write(addr: number): void { this.hot(addr & 0xfff); }
}

/** WF8 (Coleco white label): a write to $1FF8 selects bank (value & 4) ? 1 : 0. Contested: documents say D3. */
export class Wf8Cart extends WindowCart {
  constructor(rom: Uint8Array) { super('WF8', rom, 0); }
  write(addr: number, value: number): void { if ((addr & 0xfff) === 0xff8) this.bank = (value >> 2) & 1; }
}

/**
 * FC (Amiga Power Play Arcade): writes to $1FF8 / $1FF9 latch the low 2 bits / the rest of the target bank,
 * a read of $1FFC commits it (contested: whether a write commits too; read only here). The latch persists.
 */
export class FcCart extends WindowCart {
  private target = 0;
  constructor(rom: Uint8Array) { super('FC', rom, 0); }
  reset(): void { super.reset(); this.target = 0; }
  read(addr: number, openBus: number): number {
    if ((addr & 0xfff) === 0xffc) this.bank = this.target % this.bankCount;
    return super.read(addr, openBus);
  }
  write(addr: number, value: number): void {
    const a = addr & 0xfff;
    if (a === 0xff8) this.target = (this.target & ~3) | (value & 3);
    else if (a === 0xff9) this.target = (value << 2) | (this.target & 3);
  }
  saveState(w: StateWriter): void { super.saveState(w); w.i32(this.target); }
  loadState(r: StateReader): void { super.loadState(r); this.target = r.i32(); }
}

/** SB (SuperBanking): any access with A12=0 and A11=1 selects bank (address & (banks-1)); wakes in the last bank. */
export class SbCart extends WindowCart {
  private readonly mask: number;
  constructor(rom: Uint8Array) {
    super('SB', rom, (rom.length >> 12) - 1);
    this.mask = this.bankCount - 1;
  }
  snoop(addr: number): void { if ((addr & 0x1800) === 0x800) this.bank = addr & this.mask; }
}

/** X07 ("Stella's Stocking"): $xx0D-style direct select, plus a TIA shadow select that flips banks 14/15 by A6. */
export class X07Cart extends WindowCart {
  constructor(rom: Uint8Array) { super('X07', rom, 0); }
  snoop(addr: number): void {
    if ((addr & 0x180f) === 0x080d) this.bank = (addr >> 4) & 0xf;
    else if ((addr & 0x1880) === 0 && (this.bank & 0xe) === 0xe) this.bank = 0xe | ((addr >> 6) & 1);
  }
}

/** MDM (Menu Driven Megacart): any access to $0800-$0BFF selects bank (low byte % banks); bit 7 locks until reset. */
export class MdmCart extends WindowCart {
  private locked = false;
  constructor(rom: Uint8Array) { super('MDM', rom, 0); }
  reset(): void { super.reset(); this.locked = false; }
  snoop(addr: number): void {
    if (this.locked || (addr & 0x1c00) !== 0x800) return;
    const v = addr & 0xff;
    this.bank = v % this.bankCount;
    this.locked = (v & 0x80) !== 0;
  }
  saveState(w: StateWriter): void { super.saveState(w); w.bool(this.locked); }
  loadState(r: StateReader): void { super.loadState(r); this.locked = r.bool(); }
}

/** Two 4K banks selected by a pattern of a few address lines in low memory (0840 EconoBanking, 0FA0 Fotomania). */
export class LowSelectCart extends WindowCart {
  constructor(type: '0840' | '0FA0', rom: Uint8Array, private readonly lines: number, private readonly pat0: number, private readonly pat1: number) {
    super(type, rom, 0);
  }
  snoop(addr: number): void {
    const d = addr & this.lines;
    if (d === this.pat0) this.bank = 0;
    else if (d === this.pat1) this.bank = 1;
  }
}
export const createEconoBanking = (rom: Uint8Array): LowSelectCart => new LowSelectCart('0840', rom, 0x1840, 0x0800, 0x0840);
export const createFotomania = (rom: Uint8Array): LowSelectCart => new LowSelectCart('0FA0', rom, 0x16e0, 0x06a0, 0x06c0);

/**
 * 03E0 (Brazilian Parker Bros): like E0, but the three pageable 1K segments are selected by accesses to $0380-$03FF
 * with the segment's enable line (A4, A5, A6) LOW; the slice is A0-A2. The fourth segment is slice 7.
 */
export class Brazil03E0Cart extends BaseCart {
  readonly type = '03E0';
  readonly bankCount = 8;
  private readonly slice = new Uint8Array(3);
  constructor(private readonly rom: Uint8Array) { super(); }
  get currentBank(): number { return this.slice[0]; }
  reset(): void { this.slice.fill(0); }
  private lookup(addr: number): number {
    const a = addr & 0xfff;
    const seg = a >> 10;
    const s = seg === 3 ? 7 : this.slice[seg];
    return this.rom[(s << 10) + (a & 0x3ff)];
  }
  read(addr: number): number { return this.lookup(addr); }
  peek(addr: number): number { return this.lookup(addr); }
  snoop(addr: number): void {
    if ((addr & 0x1f80) !== 0x380) return;
    const s = addr & 7;
    if (!(addr & 0x10)) this.slice[0] = s;
    if (!(addr & 0x20)) this.slice[1] = s;
    if (!(addr & 0x40)) this.slice[2] = s;
  }
  saveState(w: StateWriter): void { for (let i = 0; i < 3; i++) w.u8(this.slice[i]); }
  loadState(r: StateReader): void { for (let i = 0; i < 3; i++) this.slice[i] = r.u8() & 7; }
}

const WD_ARRANGEMENTS = new Uint8Array([
  0, 0, 1, 3, /**/ 0, 1, 2, 3, /**/ 4, 5, 6, 7, /**/ 7, 4, 2, 3, /**/ 0, 0, 6, 7, /**/ 0, 1, 7, 6, /**/ 2, 3, 4, 5, /**/ 6, 0, 5, 1,
]);

/** Some WD dumps carry three extra bytes. Keeps the 8192 byte window whose reset vector looks sane (end trimmed by default). */
export function wdImage(rom: Uint8Array): Uint8Array {
  if (rom.length !== 8195) return rom;
  const sane = (r: Uint8Array): boolean => (r[0xffc] | (r[0xffd] << 8)) & 0x1000 ? true : false;
  const head = rom.subarray(0, 8192);
  const tail = rom.subarray(3);
  return !sane(head) && sane(tail) ? tail : head;
}

/**
 * WD (Wickstead Design): eight 1K banks; a READ of $30-$3F in TIA space loads one of eight arrangements (low 3 bits
 * of the address), applied three bus accesses later. 64 bytes of RAM, read port $F000-$F03F, write port $F040-$F07F.
 */
export class WdCart extends BaseCart {
  readonly type = 'WD';
  readonly bankCount = 8;
  private readonly rom: Uint8Array;
  private arrangement = 0;
  private pendingArr = 0;
  private pendingLeft = 0;
  private readonly ram = new Uint8Array(64);
  constructor(rom: Uint8Array) {
    super();
    this.rom = wdImage(rom);
  }
  get currentBank(): number { return WD_ARRANGEMENTS[this.arrangement * 4 + 3]; }
  reset(): void {
    this.arrangement = 0;
    this.pendingLeft = 0;
    this.ram.fill(0);
  }
  private settle(): void {
    if (this.pendingLeft > 0 && --this.pendingLeft === 0) this.arrangement = this.pendingArr;
  }
  private romByte(a: number): number {
    return this.rom[(WD_ARRANGEMENTS[this.arrangement * 4 + (a >> 10)] << 10) + (a & 0x3ff)];
  }
  read(addr: number, openBus: number): number {
    this.settle();
    const a = addr & 0xfff;
    if (a >= 0x40 && a < 0x80) {
      this.ram[a - 0x40] = openBus;
      return openBus;
    }
    return a < 0x40 ? this.ram[a] : this.romByte(a);
  }
  write(addr: number, value: number): void {
    this.settle();
    const a = addr & 0xfff;
    if (a >= 0x40 && a < 0x80) this.ram[a - 0x40] = value;
  }
  snoop(addr: number, _value: number, isWrite: boolean): void {
    this.settle();
    if (!isWrite && (addr & 0x1080) === 0 && (addr & 0x3f) >= 0x30) {
      this.pendingArr = addr & 7;
      this.pendingLeft = 3;
    }
  }
  peek(addr: number): number {
    const a = addr & 0xfff;
    return a < 0x40 ? this.ram[a] : this.romByte(a);
  }
  saveState(w: StateWriter): void {
    w.u8(this.arrangement);
    w.u8(this.pendingArr);
    w.u8(this.pendingLeft);
    w.bytes(this.ram);
  }
  loadState(r: StateReader): void {
    this.arrangement = r.u8() & 7;
    this.pendingArr = r.u8() & 7;
    this.pendingLeft = r.u8() & 3;
    r.bytes(this.ram);
  }
}

/**
 * 3E+ (homebrew): four independent 1K segments, each a ROM bank (1K) or a RAM bank (512 bytes, read port at the
 * segment base, write port 512 bytes above). A write of (segment << 6) | bank to $3F selects ROM, to $3E selects RAM
 * (TIA mirrors with A12, A7 and A6 low decode the same). All segments power on with ROM bank 0.
 */
export class Tigervision3EPlusCart extends BaseCart {
  readonly type = '3E+';
  readonly bankCount: number;
  /** 0 = ROM, 1 = RAM */
  private readonly kind = new Uint8Array(4);
  private readonly bank = new Uint8Array(4);
  private readonly ram = new Uint8Array(64 * 512);
  constructor(private readonly rom: Uint8Array) {
    super();
    this.bankCount = rom.length >> 10;
  }
  get currentBank(): number { return this.bank[3]; }
  reset(): void {
    this.kind.fill(0);
    this.bank.fill(0);
    this.ram.fill(0);
  }
  read(addr: number, openBus: number): number {
    const a = addr & 0xfff;
    const seg = a >> 10;
    const w = a & 0x3ff;
    if (this.kind[seg] === 0) return this.rom[(this.bank[seg] << 10) + w];
    if (w >= 0x200) {
      this.ram[(this.bank[seg] << 9) + w - 0x200] = openBus;
      return openBus;
    }
    return this.ram[(this.bank[seg] << 9) + w];
  }
  peek(addr: number): number {
    const a = addr & 0xfff;
    const seg = a >> 10;
    const w = a & 0x3ff;
    if (this.kind[seg] === 0) return this.rom[(this.bank[seg] << 10) + w];
    return this.ram[(this.bank[seg] << 9) + (w & 0x1ff)];
  }
  write(addr: number, value: number): void {
    const a = addr & 0xfff;
    const seg = a >> 10;
    const w = a & 0x3ff;
    if (this.kind[seg] === 1 && w >= 0x200) this.ram[(this.bank[seg] << 9) + w - 0x200] = value;
  }
  snoop(addr: number, value: number, isWrite: boolean): void {
    if (!isWrite || (addr & 0x10c0) !== 0) return;
    const lo = addr & 0x3f;
    if (lo === 0x3f) {
      const seg = value >> 6;
      this.kind[seg] = 0;
      this.bank[seg] = (value & 0x3f) % this.bankCount;
    } else if (lo === 0x3e) {
      const seg = value >> 6;
      this.kind[seg] = 1;
      this.bank[seg] = value & 0x3f;
    }
  }
  saveState(w: StateWriter): void {
    w.bytes(this.kind);
    w.bytes(this.bank);
    w.bytes(this.ram);
  }
  loadState(r: StateReader): void {
    r.bytes(this.kind);
    r.bytes(this.bank);
    for (let i = 0; i < 4; i++) {
      this.kind[i] &= 1;
      this.bank[i] = this.kind[i] ? this.bank[i] & 0x3f : this.bank[i] % this.bankCount;
    }
    r.bytes(this.ram);
  }
}
