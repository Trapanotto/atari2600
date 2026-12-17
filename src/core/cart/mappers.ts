import type { Cartridge, MapperType, StateReader, StateWriter } from '../types';

/** Common defaults: no snooping, no clock, no writes. */
export abstract class BaseCart implements Cartridge {
  abstract readonly type: MapperType;
  abstract readonly bankCount: number;
  abstract get currentBank(): number;
  abstract reset(): void;
  abstract read(addr: number, openBus: number): number;
  abstract peek(addr: number): number;
  write(_addr: number, _value: number): void {}
  snoop(_addr: number, _value: number, _isWrite: boolean): void {}
  tick(_cpuHz: number): void {}
  saveState(_w: StateWriter): void {}
  loadState(_r: StateReader): void {}
}

/** Repeats rom until it is `size` bytes long (used for ROMs smaller than the window). */
export function mirrorTo(rom: Uint8Array, size: number): Uint8Array {
  if (rom.length === size) return rom;
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = rom[i % rom.length];
  return out;
}

/** 2K and 4K cartridges without banking. */
export class PlainCart extends BaseCart {
  readonly bankCount = 1;
  private readonly mask: number;
  constructor(readonly type: MapperType, private readonly rom: Uint8Array) {
    super();
    this.mask = rom.length - 1;
  }
  get currentBank(): number { return 0; }
  reset(): void {}
  read(addr: number): number { return this.rom[addr & this.mask]; }
  peek(addr: number): number { return this.rom[addr & this.mask]; }
}

/** Commavid: 1K RAM (read $1000-$13FF, write $1400-$17FF), 2K ROM at $1800-$1FFF. */
export class CommavidCart extends BaseCart {
  readonly type = 'CV';
  readonly bankCount = 1;
  private readonly ram = new Uint8Array(1024);
  private readonly rom: Uint8Array;
  constructor(rom: Uint8Array) {
    super();
    this.rom = rom.subarray(rom.length - 2048);
  }
  get currentBank(): number { return 0; }
  reset(): void { this.ram.fill(0); }
  read(addr: number, openBus: number): number {
    const a = addr & 0xfff;
    if (a < 0x400) return this.ram[a];
    if (a < 0x800) return openBus;
    return this.rom[a - 0x800];
  }
  peek(addr: number): number {
    const a = addr & 0xfff;
    if (a < 0x400) return this.ram[a];
    if (a < 0x800) return this.ram[a - 0x400];
    return this.rom[a - 0x800];
  }
  write(addr: number, value: number): void {
    const a = addr & 0xfff;
    if (a >= 0x400 && a < 0x800) this.ram[a - 0x400] = value;
  }
  saveState(w: StateWriter): void { w.bytes(this.ram); }
  loadState(r: StateReader): void { r.bytes(this.ram); }
}

/**
 * 4K banks selected by hotspots at the end of the address space (F8, F6, F4, FA), optionally
 * with extra RAM. RAM layout (Superchip style): write port at offset 0, read port directly
 * behind it. Reading the write port puts the open bus value into the RAM, as on hardware.
 */
export class BankedCart extends BaseCart {
  readonly bankCount: number;
  private bank = 0;
  private readonly ram: Uint8Array;
  constructor(
    readonly type: MapperType,
    private readonly rom: Uint8Array,
    private readonly hotspot: number,
    private readonly ramSize: number,
  ) {
    super();
    this.bankCount = rom.length / 4096;
    this.ram = new Uint8Array(ramSize);
    this.bank = this.bankCount - 1;
  }
  get currentBank(): number { return this.bank; }
  reset(): void {
    this.bank = this.bankCount - 1;
    this.ram.fill(0);
  }
  private hot(a: number): void {
    if (a >= this.hotspot && a < this.hotspot + this.bankCount) this.bank = a - this.hotspot;
  }
  read(addr: number, openBus: number): number {
    const a = addr & 0xfff;
    this.hot(a);
    if (a < this.ramSize) {
      this.ram[a] = openBus;
      return openBus;
    }
    if (a < this.ramSize * 2) return this.ram[a - this.ramSize];
    return this.rom[this.bank * 4096 + a];
  }
  peek(addr: number): number {
    const a = addr & 0xfff;
    if (a < this.ramSize) return this.ram[a];
    if (a < this.ramSize * 2) return this.ram[a - this.ramSize];
    return this.rom[this.bank * 4096 + a];
  }
  write(addr: number, value: number): void {
    const a = addr & 0xfff;
    this.hot(a);
    if (a < this.ramSize) this.ram[a] = value;
  }
  saveState(w: StateWriter): void {
    w.u8(this.bank);
    w.bytes(this.ram);
  }
  loadState(r: StateReader): void {
    this.bank = r.u8() % this.bankCount;
    r.bytes(this.ram);
  }
}

/**
 * Activision FE: two 4K banks. A stack access at $01FE arms the switch; the data bus value of
 * the NEXT bus access (any address) selects the bank with D5 (1 = $F000 bank, 0 = $D000 bank).
 */
export class FECart extends BaseCart {
  readonly type = 'FE';
  readonly bankCount = 2;
  /** File offset 0 is the $F000 bank (A13=1), offset 4096 the $D000 bank. */
  private bank = 0;
  private armed = false;
  constructor(private readonly rom: Uint8Array) { super(); }
  get currentBank(): number { return this.bank; }
  reset(): void {
    this.bank = 0;
    this.armed = false;
  }
  private seen(value: number): void {
    if (!this.armed) return;
    this.armed = false;
    this.bank = value & 0x20 ? 0 : 1;
  }
  read(addr: number): number {
    const v = this.rom[this.bank * 4096 + (addr & 0xfff)];
    this.seen(v);
    return v;
  }
  peek(addr: number): number { return this.rom[this.bank * 4096 + (addr & 0xfff)]; }
  write(_addr: number, value: number): void { this.seen(value); }
  snoop(addr: number, value: number): void {
    this.seen(value);
    this.armed = (addr & 0x1fff) === 0x1fe;
  }
  saveState(w: StateWriter): void {
    w.u8(this.bank);
    w.bool(this.armed);
  }
  loadState(r: StateReader): void {
    this.bank = r.u8() & 1;
    this.armed = r.bool();
  }
}

/** Parker Brothers E0: four 1K slices; slices 0-2 switch with $1FE0-$1FF7, slice 3 is bank 7. */
export class E0Cart extends BaseCart {
  readonly type = 'E0';
  readonly bankCount = 8;
  private readonly slice = [4, 5, 6, 7];
  constructor(private readonly rom: Uint8Array) { super(); }
  get currentBank(): number { return this.slice[0]; }
  reset(): void {
    this.slice[0] = 4;
    this.slice[1] = 5;
    this.slice[2] = 6;
    this.slice[3] = 7;
  }
  private hot(a: number): void {
    if (a >= 0xfe0 && a <= 0xff7) {
      const n = a - 0xfe0;
      this.slice[n >> 3] = n & 7;
    }
  }
  read(addr: number): number {
    const a = addr & 0xfff;
    this.hot(a);
    return this.rom[this.slice[a >> 10] * 1024 + (a & 0x3ff)];
  }
  peek(addr: number): number {
    const a = addr & 0xfff;
    return this.rom[this.slice[a >> 10] * 1024 + (a & 0x3ff)];
  }
  write(addr: number): void { this.hot(addr & 0xfff); }
  saveState(w: StateWriter): void { for (let i = 0; i < 4; i++) w.u8(this.slice[i]); }
  loadState(r: StateReader): void { for (let i = 0; i < 4; i++) this.slice[i] = r.u8() & 7; }
}

/**
 * M-Network E7: 8 banks of 2K. $1000-$17FF holds ROM bank 0-6 ($1FE0-$1FE6) or 1K RAM
 * ($1FE7; write port $1000-$13FF, read port $1400-$17FF). $1800-$19FF is a 256 byte RAM bank
 * ($1FE8-$1FEB; write $1800-$18FF, read $1900-$19FF). $1A00-$1FFF is the last ROM bank.
 */
export class E7Cart extends BaseCart {
  readonly type = 'E7';
  readonly bankCount = 8;
  private bank = 0;
  private ramBank = 0;
  private readonly ram = new Uint8Array(2048);
  constructor(private readonly rom: Uint8Array) { super(); }
  get currentBank(): number { return this.bank; }
  reset(): void {
    this.bank = 0;
    this.ramBank = 0;
    this.ram.fill(0);
  }
  private hot(a: number): void {
    if (a >= 0xfe0 && a <= 0xfe7) this.bank = a - 0xfe0;
    else if (a >= 0xfe8 && a <= 0xfeb) this.ramBank = a - 0xfe8;
  }
  read(addr: number, openBus: number): number {
    const a = addr & 0xfff;
    this.hot(a);
    return this.lookup(a, openBus);
  }
  peek(addr: number): number {
    const a = addr & 0xfff;
    if (a < 0x800 && this.bank === 7 && a < 0x400) return this.ram[a];
    if (a >= 0x800 && a < 0x900) return this.ram[0x400 + this.ramBank * 256 + (a - 0x800)];
    return this.lookup(a, 0);
  }
  private lookup(a: number, openBus: number): number {
    if (a < 0x800) {
      if (this.bank === 7) return a < 0x400 ? openBus : this.ram[a - 0x400];
      return this.rom[this.bank * 2048 + a];
    }
    if (a < 0x900) return openBus;
    if (a < 0xa00) return this.ram[0x400 + this.ramBank * 256 + (a - 0x900)];
    return this.rom[7 * 2048 + (a - 0x800)];
  }
  write(addr: number, value: number): void {
    const a = addr & 0xfff;
    this.hot(a);
    if (a < 0x400) {
      if (this.bank === 7) this.ram[a] = value;
    } else if (a >= 0x800 && a < 0x900) {
      this.ram[0x400 + this.ramBank * 256 + (a - 0x800)] = value;
    }
  }
  saveState(w: StateWriter): void {
    w.u8(this.bank);
    w.u8(this.ramBank);
    w.bytes(this.ram);
  }
  loadState(r: StateReader): void {
    this.bank = r.u8() & 7;
    this.ramBank = r.u8() & 3;
    r.bytes(this.ram);
  }
}

/**
 * Tigervision 3F / 3E. 2K ROM bank at $1000-$17FF, last ROM bank fixed at $1800-$1FFF.
 * A write to $3F (3F hardware: anywhere in $00-$3F) selects the ROM bank. 3E additionally has up to 32K RAM
 * in 1K banks: a write to $3E selects a RAM bank (read port $1000-$13FF, write port $1400-$17FF).
 */
export class TigervisionCart extends BaseCart {
  readonly bankCount: number;
  private bank = 0;
  private ramBank = 0;
  private ramSelected = false;
  private readonly ram: Uint8Array;
  constructor(readonly type: '3F' | '3E', private readonly rom: Uint8Array) {
    super();
    this.bankCount = rom.length / 2048;
    this.ram = new Uint8Array(type === '3E' ? 32768 : 0);
  }
  get currentBank(): number { return this.bank; }
  reset(): void {
    this.bank = 0;
    this.ramBank = 0;
    this.ramSelected = false;
    this.ram.fill(0);
  }
  read(addr: number, openBus: number): number {
    const a = addr & 0xfff;
    if (a < 0x800) {
      if (this.ramSelected) return a < 0x400 ? this.ram[this.ramBank * 1024 + a] : openBus;
      return this.rom[this.bank * 2048 + a];
    }
    return this.rom[(this.bankCount - 1) * 2048 + (a - 0x800)];
  }
  peek(addr: number): number {
    const a = addr & 0xfff;
    if (a < 0x800 && this.ramSelected) return this.ram[this.ramBank * 1024 + (a & 0x3ff)];
    return this.read(addr, 0);
  }
  write(addr: number, value: number): void {
    const a = addr & 0xfff;
    if (this.ramSelected && a >= 0x400 && a < 0x800) this.ram[this.ramBank * 1024 + a - 0x400] = value;
  }
  snoop(addr: number, value: number, isWrite: boolean): void {
    if (!isWrite) return;
    const a = addr & 0x1fff;
    if (this.type === '3E' && a === 0x3e) {
      this.ramBank = value & 0x1f;
      this.ramSelected = true;
    } else if (a === 0x3f || (this.type === '3F' && a < 0x3f)) {
      this.bank = value % this.bankCount;
      this.ramSelected = false;
    }
  }
  saveState(w: StateWriter): void {
    w.i32(this.bank);
    w.u8(this.ramBank);
    w.bool(this.ramSelected);
    w.bytes(this.ram);
  }
  loadState(r: StateReader): void {
    this.bank = r.i32() % this.bankCount;
    this.ramBank = r.u8() & 0x1f;
    this.ramSelected = r.bool();
    r.bytes(this.ram);
  }
}

/** UA Limited: two 4K banks, selected by accesses to $0220 (bank 0) and $0240 (bank 1). */
export class UACart extends BaseCart {
  readonly type = 'UA';
  readonly bankCount = 2;
  private bank = 0;
  constructor(private readonly rom: Uint8Array) { super(); }
  get currentBank(): number { return this.bank; }
  reset(): void { this.bank = 0; }
  read(addr: number): number { return this.rom[this.bank * 4096 + (addr & 0xfff)]; }
  peek(addr: number): number { return this.rom[this.bank * 4096 + (addr & 0xfff)]; }
  snoop(addr: number): void {
    const m = addr & 0x1260;
    if (m === 0x220) this.bank = 0;
    else if (m === 0x240) this.bank = 1;
  }
  saveState(w: StateWriter): void { w.u8(this.bank); }
  loadState(r: StateReader): void { this.bank = r.u8() & 1; }
}
