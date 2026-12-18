import { describe, expect, it } from 'vitest';
import { createCartridge, detectMapper } from '../src/core/cart';
import { StateReader, StateWriter, type Cartridge, type MapperType } from '../src/core/types';

/** Every `unit` byte block holds its block number (modulo 256). */
function blocks(count: number, unit: number): Uint8Array {
  const rom = new Uint8Array(count * unit);
  for (let i = 0; i < rom.length; i++) rom[i] = Math.floor(i / unit) & 0xff;
  return rom;
}
const seqRom = (size: number): Uint8Array => {
  const rom = new Uint8Array(size);
  for (let i = 0; i < size; i++) rom[i] = (i + (i >> 8)) & 0xff;
  return rom;
};
const ascii = (rom: Uint8Array, off: number, text: string): Uint8Array => {
  rom.set([...text].map((c) => c.charCodeAt(0)), off);
  return rom;
};

function roundtrip(cart: Cartridge, make: () => Cartridge): Cartridge {
  const w = new StateWriter();
  cart.saveState(w);
  const fresh = make();
  const r = new StateReader(w.finish());
  fresh.loadState(r);
  expect(r.done).toBe(true);
  expect(fresh.currentBank).toBe(cart.currentBank);
  for (let a = 0x1000; a < 0x2000; a++) expect(fresh.peek(a)).toBe(cart.peek(a));
  return fresh;
}

describe('EF / DF / BF family', () => {
  const cases: [MapperType, number, number, number, number][] = [
    // type, banks, first hotspot, start bank
    ['EF', 16, 0x1fe0, 15, 0],
    ['DF', 32, 0x1fc0, 15, 0],
    ['BF', 64, 0x1f80, 63, 0],
  ];
  for (const [type, banks, hot, start] of cases) {
    it(`${type}: ${banks} banks, hotspot per bank on read and write, mirrors, neighbours do nothing`, () => {
      const rom = blocks(banks, 4096);
      const make = (): Cartridge => createCartridge(rom, type);
      const c = make();
      expect(c.type).toBe(type);
      expect(c.bankCount).toBe(banks);
      expect(c.currentBank).toBe(start);
      expect(c.read(0x1800, 0)).toBe(start);
      c.read(hot, 0);
      expect(c.read(0x1800, 0)).toBe(0);
      c.write(hot + banks - 1, 0);
      expect(c.read(0x1800, 0)).toBe(banks - 1);
      c.read(hot + 5, 0);
      expect(c.currentBank).toBe(5);
      c.read(hot - 1, 0);
      c.read(hot + banks, 0);
      expect(c.currentBank).toBe(5);
      expect(c.peek(0x1800)).toBe(5);
      roundtrip(c, make);
      c.reset();
      expect(c.currentBank).toBe(start);
    });
  }
  it('EFSC / DFSC / BFSC: 128 byte RAM over $F000, write port first, read port behind', () => {
    for (const [type, size] of [['EFSC', 65536], ['DFSC', 131072], ['BFSC', 262144]] as const) {
      const c = createCartridge(blocks(size / 4096, 4096), type);
      c.write(0x1005, 0x5a);
      expect(c.read(0x1085, 0)).toBe(0x5a);
      expect(c.peek(0x1085)).toBe(0x5a);
      expect(c.read(0x1085, 0)).toBe(0x5a);
      // a load of the write port stores the open bus value (no R/W line)
      expect(c.read(0x1006, 0x33)).toBe(0x33);
      expect(c.read(0x1086, 0)).toBe(0x33);
    }
  });
  it('checks sizes', () => {
    expect(() => createCartridge(blocks(8, 4096), 'EF')).toThrow(/Mapper EF/);
    expect(() => createCartridge(blocks(16, 4096), 'DF')).toThrow(/Mapper DF/);
    expect(() => createCartridge(blocks(16, 4096), 'BF')).toThrow(/Mapper BF/);
  });
});

describe('F0', () => {
  it('steps one bank per access to $1FF0 and wraps', () => {
    const c = createCartridge(blocks(16, 4096), 'F0');
    expect(c.currentBank).toBe(0);
    c.read(0x1ff0, 0);
    expect(c.currentBank).toBe(1);
    c.write(0x1ff0, 0);
    expect(c.currentBank).toBe(2);
    for (let i = 0; i < 14; i++) c.read(0x1ff0, 0);
    expect(c.currentBank).toBe(0);
    for (const a of [0x1ff1, 0x1ff4, 0x1ff8, 0x1ffb]) c.read(a, 0);
    expect(c.currentBank).toBe(0);
    c.read(0x1ff0, 0);
    expect(c.peek(0x1abc)).toBe(1);
    roundtrip(c, () => createCartridge(blocks(16, 4096), 'F0'));
  });
});

describe('FC', () => {
  it('latches the target in two halves and commits on a READ of $1FFC only', () => {
    const make = (): Cartridge => createCartridge(blocks(8, 4096), 'FC');
    const c = make();
    c.write(0x1ff8, 1);
    c.write(0x1ff9, 0);
    expect(c.currentBank).toBe(0);
    c.read(0x1ffc, 0);
    expect(c.currentBank).toBe(1);
    c.write(0x1ff8, 0);
    c.write(0x1ffc, 0);
    expect(c.currentBank).toBe(1); // a write does not commit
    c.read(0x1ffc, 0);
    expect(c.currentBank).toBe(0);
    c.write(0x1ff8, 1);
    c.write(0x1ff9, 1); // (1 << 2) | 1
    c.read(0x1ffc, 0);
    expect(c.currentBank).toBe(5);
    c.write(0x1ff8, 0xff); // only the low two bits count
    c.read(0x1ffc, 0);
    expect(c.currentBank).toBe(7);
    roundtrip(c, make);
  });
});

describe('JANE and WF8', () => {
  it('JANE: four scattered hotspots', () => {
    const c = createCartridge(blocks(4, 4096), 'JANE');
    c.read(0x1ff8, 0);
    expect(c.currentBank).toBe(2);
    c.write(0x1ff9, 0);
    expect(c.currentBank).toBe(3);
    c.read(0x1ff1, 0);
    expect(c.currentBank).toBe(1);
    c.write(0x1ff0, 0);
    expect(c.currentBank).toBe(0);
    for (const a of [0x1ff2, 0x1ff7, 0x1ffa, 0x1ffb]) c.read(a, 0);
    expect(c.currentBank).toBe(0);
  });
  it('WF8: a WRITE to $1FF8 selects the bank from data bit 2, reads and $1FF9 do nothing', () => {
    const c = createCartridge(blocks(2, 4096), 'WF8');
    c.write(0x1ff8, 0x04);
    expect(c.currentBank).toBe(1);
    c.write(0x1ff8, 0x08);
    expect(c.currentBank).toBe(0);
    c.write(0x1ff8, 0x0c);
    expect(c.currentBank).toBe(1);
    c.read(0x1ff8, 0);
    c.write(0x1ff9, 0);
    c.read(0x1ff9, 0);
    expect(c.currentBank).toBe(1);
    c.write(0x1ff8, 0);
    expect(c.read(0x1000, 0)).toBe(0);
  });
});

describe('low memory bank selectors', () => {
  it('SB: A12=0 and A11=1 select, the low bits are the bank, wakes in the last bank', () => {
    const c = createCartridge(blocks(32, 4096), 'SB');
    expect(c.currentBank).toBe(31);
    c.snoop(0x805, 0, false);
    expect(c.currentBank).toBe(5);
    c.snoop(0x1905 & 0x1fff, 0, true); // A12 high is not a select... (this is $1905: A12=1)
    expect(c.currentBank).toBe(5);
    c.snoop(0x905, 0, true);
    expect(c.currentBank).toBe(5);
    c.snoop(0x0fff, 0, false);
    expect(c.currentBank).toBe(31);
    c.snoop(0x07ff, 0, false); // A11=0
    expect(c.currentBank).toBe(31);
    c.read(0x1805, 0); // inside the window: nothing
    expect(c.currentBank).toBe(31);
    roundtrip(c, () => createCartridge(blocks(32, 4096), 'SB'));
  });
  it('MDM: the low byte selects modulo the bank count, bit 7 locks until reset', () => {
    const make = (): Cartridge => createCartridge(blocks(8, 4096), 'MDM');
    const c = make();
    c.snoop(0x801, 0, true);
    expect(c.currentBank).toBe(1);
    c.snoop(0xb07, 0, false);
    expect(c.currentBank).toBe(7);
    c.snoop(0xc00, 0, false); // A10 high: outside the band
    expect(c.currentBank).toBe(7);
    c.snoop(0x982, 0, false); // 0x82 & 7 = 2, locks
    expect(c.currentBank).toBe(2);
    roundtrip(c, make); // the lock survives a savestate
    c.snoop(0x801, 0, true);
    c.snoop(0x807, 0, false);
    expect(c.currentBank).toBe(2);
    c.reset();
    expect(c.currentBank).toBe(0);
    c.snoop(0x803, 0, true);
    expect(c.currentBank).toBe(3);
  });
  it('X07: direct select by $xx0D and the TIA shadow select in banks 14/15', () => {
    const make = (): Cartridge => createCartridge(blocks(16, 4096), 'X07');
    const c = make();
    c.snoop(0x81d, 0, true);
    expect(c.currentBank).toBe(1);
    c.snoop(0xc5d, 0, false); // A10 is a don't care
    expect(c.currentBank).toBe(5);
    c.snoop(0x80c, 0, false); // low nibble C: near miss
    expect(c.currentBank).toBe(5);
    c.snoop(0x49, 0, true); // shadow select needs bank 14/15
    expect(c.currentBank).toBe(5);
    c.snoop(0x8ed, 0, false);
    expect(c.currentBank).toBe(14);
    c.snoop(0x49, 0, true);
    expect(c.currentBank).toBe(15);
    c.snoop(0x09, 0, true);
    expect(c.currentBank).toBe(14);
    c.snoop(0x49, 0, false); // reads too
    expect(c.currentBank).toBe(15);
    roundtrip(c, make);
  });
  it('0840 (A12, A11, A6) and 0FA0 (A12, A10, A9, A7, A6, A5)', () => {
    const e = createCartridge(blocks(2, 4096), '0840');
    e.snoop(0x840, 0, false);
    expect(e.currentBank).toBe(1);
    e.snoop(0xc00, 0, true);
    expect(e.currentBank).toBe(0);
    e.snoop(0x940, 0, true);
    expect(e.currentBank).toBe(1);
    e.read(0x1800, 0); // A12 twin: nothing
    expect(e.currentBank).toBe(1);
    e.snoop(0x00, 0, true);
    expect(e.currentBank).toBe(1);
    const f = createCartridge(blocks(2, 4096), '0FA0');
    f.snoop(0x6c0, 0, false);
    expect(f.currentBank).toBe(1);
    f.snoop(0xfa0 | 0x1f, 0, true);
    expect(f.currentBank).toBe(0);
    f.snoop(0x7c0, 0, true);
    expect(f.currentBank).toBe(1);
    f.snoop(0x6e0, 0, true); // A6 and A5 both set: matches neither
    expect(f.currentBank).toBe(1);
    f.snoop(0xea0, 0, true);
    expect(f.currentBank).toBe(0);
    roundtrip(f, () => createCartridge(blocks(2, 4096), '0FA0'));
  });
  it('03E0: three pageable 1K segments selected with active-low enables, segment 3 is slice 7', () => {
    const make = (): Cartridge => createCartridge(blocks(8, 1024), '03E0');
    const c = make();
    expect(c.read(0x1c00, 0)).toBe(7);
    c.snoop(0x3e1, 0, false); // A4 low: segment 0
    expect([c.peek(0x1000), c.peek(0x1400), c.peek(0x1800), c.peek(0x1c00)]).toEqual([1, 0, 0, 7]);
    c.snoop(0x3d3, 0, true); // A5 low: segment 1
    c.snoop(0x3b6, 0, true); // A6 low: segment 2
    expect([c.peek(0x1000), c.peek(0x1400), c.peek(0x1800), c.peek(0x1c00)]).toEqual([1, 3, 6, 7]);
    c.snoop(0x383, 0, false); // all enables low
    expect([c.peek(0x1000), c.peek(0x1400), c.peek(0x1800)]).toEqual([3, 3, 3]);
    c.snoop(0x3f5, 0, false); // all high: nothing
    expect([c.peek(0x1000), c.peek(0x1400), c.peek(0x1800)]).toEqual([3, 3, 3]);
    c.snoop(0x2e5, 0, false); // not in $0380-$03FF
    expect(c.peek(0x1000)).toBe(3);
    roundtrip(c, make);
  });
});

describe('WD', () => {
  const rom = (): Uint8Array => {
    const r = blocks(8, 1024);
    for (let b = 0; b < 8; b++) r[b * 1024 + 0x100] = 0xa0 + b;
    return r;
  };
  const sig = (c: Cartridge, seg: number): number => c.peek(0x1000 + seg * 1024 + 0x100);
  it('arrangements, delayed by three bus accesses, only reads of $30-$3F', () => {
    const c = createCartridge(rom(), 'WD');
    expect([0, 1, 2, 3].map((s) => sig(c, s))).toEqual([0xa0, 0xa0, 0xa1, 0xa3]);
    c.snoop(0x32, 0, false); // arrangement 2 -> 4,5,6,7
    expect(sig(c, 0)).toBe(0xa0); // still the old one
    c.snoop(0x00, 0, false);
    expect(c.read(0x1100, 0)).toBe(0xa0); // second access after the hotspot: old
    c.snoop(0x00, 0, false); // third access: the new arrangement is in
    expect([0, 1, 2, 3].map((s) => sig(c, s))).toEqual([0xa4, 0xa5, 0xa6, 0xa7]);
    c.snoop(0x3b, 0, false); // mirror $38-$3F: arrangement 3
    c.snoop(0x00, 0, false);
    c.snoop(0x00, 0, false);
    c.read(0x1fff, 0);
    expect([0, 1, 2, 3].map((s) => sig(c, s))).toEqual([0xa7, 0xa4, 0xa2, 0xa3]);
    c.snoop(0x31, 0, true); // a write is no hotspot
    c.snoop(0x2f, 0, false); // below $30
    c.snoop(0xb1, 0, false); // A7 set (RIOT)
    for (let i = 0; i < 5; i++) c.read(0x1fff, 0);
    expect(sig(c, 0)).toBe(0xa7);
  });
  it('64 bytes of RAM: read port $F000-$F03F, write port $F040-$F07F, a load of the write port stores the bus', () => {
    const c = createCartridge(rom(), 'WD');
    c.write(0x1040, 0x12);
    c.write(0x107f, 0x34);
    expect(c.read(0x1000, 0)).toBe(0x12);
    expect(c.read(0x103f, 0)).toBe(0x34);
    expect(c.read(0x1040, 0xf0)).toBe(0xf0);
    expect(c.peek(0x1000)).toBe(0xf0);
  });
  it('save/load keeps a switch in flight; accepts 8195 byte dumps (extra bytes at the end or the start)', () => {
    const make = (): Cartridge => createCartridge(rom(), 'WD');
    const c = make();
    c.snoop(0x35, 0, false);
    const f = roundtrip(c, make);
    f.snoop(0, 0, false);
    f.snoop(0, 0, false);
    f.snoop(0, 0, false);
    expect([0, 1, 2, 3].map((s) => sig(f, s))).toEqual([0xa0, 0xa1, 0xa7, 0xa6]);
    const good = rom();
    good[0xffc] = 0x00;
    good[0xffd] = 0xf0;
    const tail = new Uint8Array(8195);
    tail.set(good);
    const head = new Uint8Array(8195);
    head.set(good, 3);
    expect(createCartridge(tail).peek(0x1000 + 0xffc)).toBe(0x00);
    expect(createCartridge(head).peek(0x1000 + 0xffd)).toBe(0xf0);
    expect(createCartridge(tail).type).toBe('WD');
  });
});

describe('3E+', () => {
  const make = (): Cartridge => createCartridge(blocks(8, 1024), '3E+');
  it('powers on with ROM bank 0 everywhere and switches ROM per segment with value (segment << 6) | bank at $3F', () => {
    const c = make();
    expect([0x1000, 0x1400, 0x1800, 0x1c00].map((a) => c.read(a, 0))).toEqual([0, 0, 0, 0]);
    c.snoop(0x3f, (1 << 6) | 3, true);
    c.snoop(0x3f, (3 << 6) | 5, true);
    expect([0x1000, 0x1400, 0x1800, 0x1c00].map((a) => c.read(a, 0))).toEqual([0, 3, 0, 5]);
    c.snoop(0x3f, (0 << 6) | 11, true); // 11 % 8 banks
    expect(c.peek(0x1000)).toBe(3);
    c.snoop(0x3f, 2, false); // a load does not select
    expect(c.peek(0x1000)).toBe(3);
    c.snoop(0x13f, (2 << 6) | 1, true); // A8 is not decoded
    expect(c.peek(0x1800)).toBe(1);
    c.snoop(0x7f, (2 << 6) | 2, true); // A6 set: not a select
    c.snoop(0x1f, (2 << 6) | 2, true); // not $3E/$3F
    expect(c.peek(0x1800)).toBe(1);
  });
  it('RAM banks of 512 bytes: read port at the segment base, write port 512 above, loads of the write port clobber', () => {
    const c = make();
    c.snoop(0x3e, (0 << 6) | 0, true);
    c.snoop(0x3e, (1 << 6) | 1, true);
    c.write(0x1200, 0xaa);
    c.write(0x13ff, 0xbb);
    c.write(0x1600, 0xcc);
    expect(c.read(0x1000, 0)).toBe(0xaa);
    expect(c.read(0x11ff, 0)).toBe(0xbb);
    expect(c.read(0x1400, 0)).toBe(0xcc);
    c.write(0x1000, 0x11); // read port: ignored
    expect(c.read(0x1000, 0)).toBe(0xaa);
    expect(c.read(0x1201, 0x66)).toBe(0x66);
    expect(c.peek(0x1001)).toBe(0x66);
    c.snoop(0x3e, (1 << 6) | 63, true);
    c.write(0x1600, 0x99);
    c.snoop(0x3e, (1 << 6) | 1, true);
    expect(c.read(0x1400, 0)).toBe(0xcc);
    c.snoop(0x3f, (0 << 6) | 4, true); // ROM again; RAM persists
    expect(c.read(0x1000, 0)).toBe(4);
    c.snoop(0x3e, 0, true);
    expect(c.read(0x1000, 0)).toBe(0xaa);
    const f = roundtrip(c, make);
    expect(f.read(0x11ff, 0)).toBe(0xbb);
  });
  it('accepts any multiple of 1K up to 64K', () => {
    expect(createCartridge(blocks(3, 1024), '3E+').bankCount).toBe(3);
    expect(createCartridge(blocks(64, 1024), '3E+').bankCount).toBe(64);
    expect(() => createCartridge(new Uint8Array(66560), '3E+')).toThrow(/Mapper 3E\+/);
    expect(() => createCartridge(new Uint8Array(1500), '3E+')).toThrow(/Mapper 3E\+/);
  });
});

describe('detection of the new formats', () => {
  it('tags select the EF/DF/BF family by size, the Superchip tag only without the plain tag', () => {
    expect(detectMapper(ascii(seqRom(65536), 0xfff8, 'EFEF'))).toBe('EF');
    expect(detectMapper(ascii(seqRom(65536), 0xfff8, 'EFSC'))).toBe('EFSC');
    expect(detectMapper(ascii(ascii(seqRom(131072), 0xff8, 'DFSC'), 131064, 'DFDF'))).toBe('DF');
    expect(detectMapper(ascii(seqRom(131072), 0xff8, 'DFSC'))).toBe('DFSC');
    expect(detectMapper(ascii(seqRom(262144), 262136, 'BFBF'))).toBe('BF');
    expect(detectMapper(ascii(seqRom(262144), 262136, 'BFSC'))).toBe('BFSC');
    // the tag at the wrong size is just data
    expect(detectMapper(ascii(seqRom(8192), 0x500, 'EFEF'))).toBe('F8');
    expect(() => detectMapper(ascii(seqRom(131072), 0x500, 'EFEF'))).toThrow(/von Hand/);
  });
  it('TJ3E selects 3E+ from 8K up, not in plain 4K games', () => {
    expect(detectMapper(ascii(seqRom(8192), 0x500, 'TJ3E'))).toBe('3E+');
    expect(detectMapper(ascii(seqRom(65536), 0x500, 'TJ3E'))).toBe('3E+');
    expect(detectMapper(ascii(seqRom(4096), 0x500, 'TJ3E'))).toBe('4K');
    expect(createCartridge(ascii(seqRom(8192), 0x500, 'TJ3E'), 'F8').type).toBe('F8');
  });
  it('F0 and JANE need their specific byte sequence at their size', () => {
    const f0 = seqRom(65536);
    f0.set([0x8d, 0xf0, 0xff], 0x400);
    expect(detectMapper(f0)).toBe('F0');
    const jane = seqRom(16384);
    jane.set([0xad, 0xf1, 0xff, 0x60], 0x400);
    expect(detectMapper(jane)).toBe('JANE');
    // an F6 game that touches its hotspots is never JANE
    jane.set([0xad, 0xf6, 0xff], 0x500);
    expect(detectMapper(jane)).toBe('F6');
    // a 3F game with a stray STA $FFF0 stays 3F
    const t = seqRom(65536);
    t.set([0x8d, 0xf0, 0xff, 0x85, 0x3f, 0x85, 0x3f], 0x400);
    t[t.length - 4] = 0x00;
    t[t.length - 3] = 0xf8;
    expect(detectMapper(t)).toBe('3F');
  });
  it('the odd 8195 byte size is WD, Supercharger sizes are AR', () => {
    expect(detectMapper(seqRom(8195))).toBe('WD');
    expect(detectMapper(seqRom(8448))).toBe('AR');
    expect(detectMapper(seqRom(6144))).toBe('AR');
    expect(detectMapper(seqRom(8448 * 4))).toBe('AR');
    expect(() => detectMapper(seqRom(8449))).toThrow(/Größe/);
  });
  it('formats without a safe signature are never guessed for ordinary game sizes', () => {
    for (const size of [8192, 16384, 32768]) {
      const rom = seqRom(size);
      // code that looks like it could belong to a rare board
      rom.set([0x8d, 0x0d, 0x08, 0x8d, 0x1d, 0x08, 0x8d, 0x2d, 0x08, 0xad, 0xfc, 0xff, 0x2c, 0x40, 0x08, 0x8d, 0xe0, 0x03, 0xad, 0xa0, 0x06], 0x300);
      expect(['F8', 'F6', 'F4']).toContain(detectMapper(rom));
    }
    expect(() => detectMapper(seqRom(65536))).toThrow(/von Hand/);
    expect(() => detectMapper(seqRom(131072))).toThrow(/von Hand/);
  });
  it('the ARM boards are wired with their size checks', () => {
    expect(() => createCartridge(seqRom(4096), 'CDF')).toThrow(/passt nicht zum Mapper CDF/);
    expect(() => createCartridge(seqRom(8192), 'DPC+')).toThrow(/passt nicht zum Mapper DPC\+/);
  });
  it('every new type validates its size and German message', () => {
    expect(() => createCartridge(seqRom(4096), 'WD')).toThrow(/passt nicht zum Mapper WD/);
    expect(() => createCartridge(seqRom(4096), 'SB')).toThrow(/Mapper SB/);
    expect(() => createCartridge(seqRom(8192), 'AR')).toThrow(/Mapper AR/);
    expect(() => createCartridge(seqRom(4096), 'JANE')).toThrow(/Mapper JANE/);
    expect(() => createCartridge(seqRom(8192), 'MDM').type).not.toThrow();
  });
});
