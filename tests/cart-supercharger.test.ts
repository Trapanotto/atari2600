import { describe, expect, it } from 'vitest';
import { Console } from '../src/core/console';
import { createCartridge, detectMapper } from '../src/core/cart';
import { StateReader, StateWriter, type Cartridge } from '../src/core/types';

const PAGE = 256;
const DATA = 0x2000;
const UNIT = 0x2100;

interface PageSpec { bank: number; page: number; bytes: number[] | number }

/** One 8448 byte tape load: pages in order, then the header. Checksums are left wrong on purpose (lenient loader). */
function unit(id: number, control: number, start: number, pages: PageSpec[]): Uint8Array {
  const u = new Uint8Array(UNIT);
  const h = DATA;
  u[h] = start & 0xff;
  u[h + 1] = start >> 8;
  u[h + 2] = control;
  u[h + 3] = pages.length;
  u[h + 5] = id;
  pages.forEach((p, i) => {
    if (typeof p.bytes === 'number') u.fill(p.bytes, i * PAGE, (i + 1) * PAGE);
    else u.set(p.bytes, i * PAGE);
    u[h + 0x10 + i] = (p.page << 2) | p.bank;
  });
  return u;
}
const cat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

/** Every page p (0..23) lands in bank p >> 3, page p & 7, filled with $10 * (bank + 1) + page. */
function fullUnit(id = 0, control = 0x04, start = 0xf100): Uint8Array {
  const pages: PageSpec[] = [];
  for (let p = 0; p < 24; p++) pages.push({ bank: p >> 3, page: p & 7, bytes: 0x10 * ((p >> 3) + 1) + (p & 7) });
  return unit(id, control, start, pages);
}

const BIOS_PAGE_LOAD = 0x1900;
function configure(c: Cartridge, control: number): void {
  c.read(0x1000 | control, 0);
  c.read(0x1ff8, 0);
}
/** Mimics the BIOS: ask for a load (BIOS must be mapped, power-on state is). */
function load(c: Cartridge, id = 0): void { expect(c.read(BIOS_PAGE_LOAD + id, 0)).toBe(0xff); }

describe('Supercharger: control register and banks', () => {
  it('a read of $F0xx latches, a later read of $FFF8 commits (any distance apart)', () => {
    const c = createCartridge(fullUnit(), 'AR');
    expect(c.type).toBe('AR');
    expect(c.bankCount).toBe(3);
    load(c);
    configure(c, 0x04);
    expect(c.currentBank).toBe(0);
    c.read(0x1014, 0);
    for (let a = 0x1200; a < 0x1280; a++) c.read(a, 0);
    expect(c.peek(0x1100)).toBe(0x11); // bank 0 page 1
    c.read(0x1ff8, 0);
    expect(c.currentBank).toBe(1); // 0x14: layout 101, low bank 1
    expect(c.peek(0x1100)).toBe(0x21);
  });
  it('bank layouts: low window always RAM, high window RAM or BIOS', () => {
    const c = createCartridge(fullUnit(), 'AR');
    load(c);
    // [low bank, high bank or -1 for BIOS] per control bits 4-2
    const table: [number, number][] = [[2, -1], [0, -1], [2, 0], [0, 2], [2, -1], [1, -1], [2, 1], [1, 2]];
    table.forEach(([low, high], mode) => {
      configure(c, mode << 2);
      expect(c.currentBank).toBe(low);
      for (let page = 0; page < 8; page++) {
        expect(c.peek(0x1000 + page * PAGE)).toBe(0x10 * (low + 1) + page);
        if (high >= 0) expect(c.peek(0x1800 + page * PAGE)).toBe(0x10 * (high + 1) + page);
      }
      if (high < 0) {
        for (let page = 0; page < 8; page++) {
          const v = c.peek(0x1800 + page * PAGE);
          expect(v >= 0x10 && v < 0x40).toBe(false); // the BIOS, not one of the RAM banks
        }
      }
    });
  });
  it('ROM power off hides the BIOS and answers nothing there; load requests need the BIOS', () => {
    const c = createCartridge(fullUnit(), 'AR');
    load(c);
    configure(c, 0x04);
    expect(c.read(0x1900, 0x5c)).not.toBe(0x5c); // BIOS on: the load page answers
    configure(c, 0x05); // layout 1, ROM off
    expect(c.read(0x1880, 0x5c)).toBe(0x5c); // floating: the bus value
    expect(c.read(0x1900, 0x77)).toBe(0x77);
    expect(c.peek(0x1880)).toBe(0);
    configure(c, 0x09); // layout 2 puts RAM bank 0 high; bit 0 does not matter there
    expect(c.read(0x1900, 0x77)).toBe(0x10 + 1);
  });
  it('the tape input reads zero and leaves the latch alone', () => {
    const c = createCartridge(fullUnit(), 'AR');
    c.read(0x103c, 0);
    expect(c.read(0x1ff9, 0x80)).toBe(0);
    c.read(0x1ff8, 0);
    expect(c.currentBank).toBe(1); // $3C: layout 7, low bank 1
  });
});

describe('Supercharger: delayed writes', () => {
  /** Arms $value, runs `fillers` further distinct addresses, then returns the cart access at `target`. */
  function writeVia(c: Cartridge, value: number, fillers: number[], target: number): number {
    c.read(0x1000 | value, 0);
    for (const a of fillers) c.read(a, 0);
    return c.read(target, 0);
  }
  const boot = (): Cartridge => {
    const c = createCartridge(fullUnit(), 'AR');
    load(c);
    configure(c, 0x06); // layout 1: bank 0 low, writes on
    return c;
  };

  it('lands on the fifth address transition and is forced onto the data bus', () => {
    const c = boot();
    expect(writeVia(c, 0x47, [0x1150, 0x1151, 0x1152, 0x1153], 0x1520)).toBe(0x47);
    expect(c.peek(0x1520)).toBe(0x47);
  });
  it('+4 and +6 do not land (the cell stays what it was)', () => {
    const c = boot();
    const before = c.peek(0x1520);
    writeVia(c, 0x48, [0x1150, 0x1151, 0x1152], 0x1520); // +4
    expect(c.peek(0x1520)).toBe(before);
    const d = boot();
    writeVia(d, 0x49, [0x1150, 0x1151, 0x1152, 0x1153, 0x1154], 0x1520); // the write landed at +5 on the filler
    expect(d.peek(0x1154)).toBe(0x49);
    expect(d.peek(0x1520)).toBe(before);
  });
  it('a repeated address counts once', () => {
    const c = boot();
    expect(writeVia(c, 0x4a, [0x1150, 0x1150, 0x1151, 0x1151, 0x1151, 0x1152, 0x1153], 0x1520)).toBe(0x4a);
  });
  it('counts transitions on the whole bus: accesses outside the cartridge (TIA, RIOT, zero page) count', () => {
    const c = boot();
    c.read(0x104b, 0);
    c.read(0x1150, 0);
    c.snoop(0x0080, 0, false);
    c.snoop(0x0081, 0, true);
    c.snoop(0x0081, 0, true); // repeat
    c.snoop(0x0082, 0, false);
    expect(c.read(0x1520, 0)).toBe(0x4b); // 1150, 80, 81, 82, 1520
    // the fifth transition falls outside the cartridge: the write is lost
    const d = boot();
    d.read(0x104c, 0);
    for (const a of [0x1150, 0x1151, 0x1152, 0x1153]) d.read(a, 0);
    d.snoop(0x0090, 0, false); // the fifth transition is not a cartridge access
    d.read(0x1520, 0);
    expect(d.peek(0x1520)).toBe(0x10 + 5);
  });
  it('a store (write cycle) is a bus access like a read', () => {
    const c = boot();
    c.read(0x104d, 0);
    c.read(0x1150, 0);
    c.write(0x1151, 0x00);
    c.read(0x1152, 0);
    c.snoop(0x0033, 0, true);
    c.write(0x1520, 0x99);
    expect(c.peek(0x1520)).toBe(0x4d);
  });
  it('with write enable off nothing is written, and committing a config abandons the write in flight', () => {
    const c = createCartridge(fullUnit(), 'AR');
    load(c);
    configure(c, 0x04); // writes off
    expect(writeVia(c, 0x4e, [0x1150, 0x1151, 0x1152, 0x1153], 0x1520)).toBe(0x15);
    configure(c, 0x06);
    c.read(0x104f, 0); // arms... then the commit of the next config drops it
    c.read(0x1054, 0); // frozen latch: ignored while in flight
    c.read(0x1ff8, 0); // commits $4F (the first value), abandoning the pending write
    expect(c.currentBank).toBe(0); // $4F: layout 3
    for (const a of [0x1150, 0x1151, 0x1152, 0x1153, 0x1520]) c.read(a, 0);
    expect(c.peek(0x1520)).toBe(0x15);
  });
  it('while a write is in flight the latch is frozen: the first value wins', () => {
    const c = boot();
    expect(writeVia(c, 0x11, [0x1022, 0x1150, 0x1151, 0x1152], 0x1520)).toBe(0x11);
  });
  it('two reads of $F0xx before a commit leave the LAST value in the latch when writes are off', () => {
    const c = createCartridge(fullUnit(), 'AR');
    load(c);
    configure(c, 0x00);
    c.read(0x1014, 0);
    c.read(0x1004, 0);
    c.read(0x1ff8, 0);
    expect(c.currentBank).toBe(0); // $04: layout 1, low bank 0 (the later value won)
  });
  it('the BIOS cannot be overwritten and a miss leaves RAM untouched', () => {
    const c = boot();
    const bios = c.peek(0x1f00);
    c.read(0x10ab, 0);
    for (const a of [0x1150, 0x1151, 0x1152, 0x1153]) c.read(a, 0);
    expect(c.read(0x1f00, 0)).toBe(bios);
    expect(c.peek(0x1f00)).toBe(bios);
  });
  it('save/load keeps a write in flight and the tape position', () => {
    const rom = cat(fullUnit(0), unit(5, 0x04, 0xf100, [{ bank: 0, page: 1, bytes: 0xee }]));
    const make = (): Cartridge => createCartridge(rom, 'AR');
    const c = make();
    load(c, 0);
    configure(c, 0x06);
    c.read(0x1050, 0);
    c.read(0x1150, 0);
    c.read(0x1151, 0);
    const w = new StateWriter();
    c.saveState(w);
    const f = make();
    const r = new StateReader(w.finish());
    f.loadState(r);
    expect(r.done).toBe(true);
    for (const x of [c, f]) {
      x.read(0x1152, 0);
      x.read(0x1153, 0);
      expect(x.read(0x1520, 0)).toBe(0x50);
    }
    for (let a = 0x1000; a < 0x2000; a++) expect(f.peek(a)).toBe(c.peek(a));
    expect(f.currentBank).toBe(c.currentBank);
  });
  it('reset clears RAM and returns to the BIOS', () => {
    const c = boot();
    writeVia(c, 0x47, [0x1150, 0x1151, 0x1152, 0x1153], 0x1520);
    c.reset();
    expect(c.peek(0x1520)).toBe(0);
    expect(c.read(0x1ffc, 0) | (c.read(0x1ffd, 0) << 8)).toBe(0xf800);
  });
});

describe('Supercharger: loading', () => {
  it('stuffs pages by page table, patches start address and control byte into the stub', () => {
    const rom = unit(0, 0x1c, 0xf234, [
      { bank: 1, page: 3, bytes: 0xaa },
      { bank: 2, page: 0, bytes: 0xbb },
      { bank: 3, page: 0, bytes: 0xcc }, // bank 3 does not exist: skipped
    ]);
    const c = createCartridge(rom, 'AR');
    load(c);
    configure(c, 0x14); // layout 5: low bank 1, BIOS high
    expect(c.peek(0x1300)).toBe(0xaa);
    expect(c.peek(0x13ff)).toBe(0xaa);
    configure(c, 0x00); // layout 0: low bank 2
    expect(c.peek(0x1000)).toBe(0xbb);
    // the stub template at $F860: CMP $FFF8 / JMP start, control byte behind
    expect([0x1860, 0x1861, 0x1862, 0x1863, 0x1864, 0x1865, 0x1866].map((a) => c.peek(a)))
      .toEqual([0xcd, 0xf8, 0xff, 0x4c, 0x34, 0xf2, 0x1c]);
  });
  it('multi-load images are addressed by load id; unknown ids continue in tape order', () => {
    const rom = cat(
      unit(0, 0x04, 0xf100, [{ bank: 0, page: 1, bytes: 0x11 }]),
      unit(5, 0x08, 0xf200, [{ bank: 0, page: 1, bytes: 0x55 }]),
      unit(9, 0x0c, 0xf300, [{ bank: 0, page: 1, bytes: 0x99 }]),
    );
    expect(detectMapper(rom)).toBe('AR');
    const c = createCartridge(rom);
    const probe = (): number[] => {
      configure(c, 0x04);
      return [0x1100, 0x1864, 0x1865, 0x1866].map((a) => c.peek(a));
    };
    load(c, 5);
    expect(probe()).toEqual([0x55, 0x00, 0xf2, 0x08]);
    load(c, 9);
    expect(probe()).toEqual([0x99, 0x00, 0xf3, 0x0c]);
    load(c, 0);
    expect(probe()).toEqual([0x11, 0x00, 0xf1, 0x04]);
    load(c, 77); // not on the tape: next unit after the current one
    expect(probe()[0]).toBe(0x55);
  });
  it('accepts headerless 6144 byte dumps, and loads with bad checksums', () => {
    const raw = new Uint8Array(6144);
    for (let i = 0; i < raw.length; i++) raw[i] = (i >> 11) + 1;
    raw[6142] = 0x00;
    raw[6143] = 0xf8;
    expect(detectMapper(raw)).toBe('AR');
    const c = createCartridge(raw);
    load(c);
    expect([0x1864, 0x1865].map((a) => c.peek(a))).toEqual([0x00, 0xf8]);
    configure(c, 0x04);
    expect(c.peek(0x1000)).toBe(1); // bank 0 low
    configure(c, 0x0c); // layout 3: bank 0 low, bank 2 high
    expect(c.peek(0x1800)).toBe(3);
  });
  it('checks sizes', () => {
    expect(() => createCartridge(new Uint8Array(8000), 'AR')).toThrow(/Mapper AR/);
    expect(createCartridge(cat(fullUnit(), fullUnit(1)), 'AR').type).toBe('AR');
  });
});

describe('Supercharger: boot through the replacement BIOS', () => {
  const p1 = [0xa9, 0x42, 0x85, 0x90, 0xa9, 0x05, 0x85, 0xfa, 0x4c, 0x0a, 0xf8]; // $90 = $42; ask for load 5; JMP $F80A
  const p2 = [0xa9, 0x99, 0x85, 0x91, 0x4c, 0x04, 0xf1];
  const rom = cat(
    unit(0, 0x04, 0xf100, [{ bank: 0, page: 1, bytes: p1 }]),
    unit(5, 0x0c, 0xf100, [{ bank: 0, page: 1, bytes: p2 }]),
  );
  it('runs the first load, then the load the game asks for (multi-load)', () => {
    const c = new Console(rom);
    expect(c.cart.type).toBe('AR');
    for (let i = 0; i < 1500 && c.riot.ram[0x10] !== 0x42; i++) c.stepCycle();
    expect(c.riot.ram[0x10]).toBe(0x42);
    expect(c.riot.ram[0x00]).toBe(0x04); // $80: the control byte the BIOS leaves behind
    for (let i = 0; i < 3000 && c.riot.ram[0x11] !== 0x99; i++) c.stepCycle();
    expect(c.riot.ram[0x11]).toBe(0x99);
    expect(c.riot.ram[0x10]).toBe(0); // $81-$9D are cleared by the BIOS
    expect(c.riot.ram[0x00]).toBe(0x0c);
    // savestate in the middle of the running game
    const state = c.saveState();
    const d = new Console(rom);
    d.loadState(state);
    for (let i = 0; i < 100; i++) { c.stepCycle(); d.stepCycle(); }
    expect(d.cpu.pc).toBe(c.cpu.pc);
    expect(d.cart.currentBank).toBe(c.cart.currentBank);
  });
});
