import { describe, expect, it } from 'vitest';
import { createCartridge, detectMapper } from '../src/core/cart';
import { StateReader, StateWriter, type Cartridge, type MapperType } from '../src/core/types';

/** Every bank of `bankSize` bytes holds (bank << 4) | (offset & 15), so reads identify bank and offset. */
function bankRom(banks: number, bankSize: number): Uint8Array {
  const rom = new Uint8Array(banks * bankSize);
  for (let i = 0; i < rom.length; i++) rom[i] = (Math.floor(i / bankSize) << 4) | (i & 15);
  return rom;
}
const marker = (bank: number, offset = 0): number => (bank << 4) | (offset & 15);

/** Sequential filler: not constant, no accidental signatures. */
function seqRom(size: number): Uint8Array {
  const rom = new Uint8Array(size);
  for (let i = 0; i < size; i++) rom[i] = (i + (i >> 8)) & 0xff;
  return rom;
}
function patch(rom: Uint8Array, off: number, bytes: number[]): Uint8Array {
  rom.set(bytes, off);
  return rom;
}

function roundtrip(cart: Cartridge, fresh: Cartridge): void {
  const w = new StateWriter();
  cart.saveState(w);
  const r = new StateReader(w.finish());
  fresh.loadState(r);
  expect(r.done).toBe(true);
  expect(fresh.currentBank).toBe(cart.currentBank);
  for (let a = 0x1000; a < 0x2000; a++) expect(fresh.peek(a)).toBe(cart.peek(a));
}

describe('plain cartridges', () => {
  it('2K mirrors into the 4K window', () => {
    const rom = seqRom(2048);
    const c = createCartridge(rom, '2K');
    expect(c.type).toBe('2K');
    expect(c.read(0x1000, 0)).toBe(rom[0]);
    expect(c.read(0x1800, 0)).toBe(rom[0]);
    expect(c.read(0x1fff, 0)).toBe(rom[2047]);
    expect(c.bankCount).toBe(1);
  });
  it('mirrors ROMs smaller than 2K', () => {
    const rom = seqRom(1024);
    const c = createCartridge(rom);
    expect(c.type).toBe('2K');
    expect(c.read(0x1400, 0)).toBe(rom[0]);
    expect(c.read(0x1c05, 0)).toBe(rom[5]);
  });
  it('4K reads the whole window and ignores writes', () => {
    const rom = seqRom(4096);
    const c = createCartridge(rom);
    expect(c.type).toBe('4K');
    c.write(0x1000, 0x99);
    for (const a of [0x1000, 0x1234, 0x1fff]) expect(c.read(a, 0)).toBe(rom[a & 0xfff]);
    expect(c.peek(0x1abc)).toBe(rom[0xabc]);
  });
  it('forced 4K mirrors a 2K ROM', () => {
    const rom = seqRom(2048);
    const c = createCartridge(rom, '4K');
    expect(c.read(0x1800, 0)).toBe(rom[0]);
  });
});

describe('CV', () => {
  it('has 1K RAM with separate read and write ports and ROM at $1800', () => {
    const rom = seqRom(2048);
    const c = createCartridge(rom, 'CV');
    c.write(0x1400, 0xaa);
    c.write(0x17ff, 0xbb);
    expect(c.read(0x1000, 0x77)).toBe(0xaa);
    expect(c.read(0x13ff, 0)).toBe(0xbb);
    expect(c.read(0x1400, 0x77)).toBe(0x77); // write port reads open bus
    expect(c.read(0x1800, 0)).toBe(rom[0]);
    expect(c.read(0x1fff, 0)).toBe(rom[2047]);
    c.write(0x1800, 1);
    expect(c.read(0x1800, 0)).toBe(rom[0]);
    roundtrip(c, createCartridge(rom, 'CV'));
  });
});

describe('F8 / F6 / F4', () => {
  const cases: [MapperType, number, number][] = [
    ['F8', 2, 0xff8],
    ['F6', 4, 0xff6],
    ['F4', 8, 0xff4],
  ];
  for (const [type, banks, hot] of cases) {
    it(`${type}: starts in the last bank, hotspots switch on read and write`, () => {
      const c = createCartridge(bankRom(banks, 4096), type);
      expect(c.bankCount).toBe(banks);
      expect(c.currentBank).toBe(banks - 1);
      expect(c.read(0x1000, 0)).toBe(marker(banks - 1));
      for (let b = 0; b < banks; b++) {
        c.read(0x1000 + hot + b, 0);
        expect(c.currentBank).toBe(b);
        expect(c.read(0x1003, 0)).toBe(marker(b, 3));
      }
      for (let b = banks - 1; b >= 0; b--) {
        c.write(0x1000 + hot + b, 0);
        expect(c.currentBank).toBe(b);
        expect(c.read(0x1fff - 20, 0)).toBe(marker(b, 0x1fff - 20));
      }
    });
    it(`${type}: peek has no side effects, reset returns to the last bank`, () => {
      const c = createCartridge(bankRom(banks, 4096), type);
      c.peek(0x1000 + hot);
      expect(c.currentBank).toBe(banks - 1);
      c.read(0x1000 + hot, 0);
      expect(c.currentBank).toBe(0);
      c.reset();
      expect(c.currentBank).toBe(banks - 1);
    });
    it(`${type}: save/load roundtrip`, () => {
      const rom = bankRom(banks, 4096);
      const c = createCartridge(rom, type);
      c.read(0x1000 + hot + 1, 0);
      roundtrip(c, createCartridge(rom, type));
    });
  }
});

describe('Superchip variants', () => {
  const cases: [MapperType, number, number][] = [
    ['F8SC', 2, 0xff8],
    ['F6SC', 4, 0xff6],
    ['F4SC', 8, 0xff4],
  ];
  for (const [type, banks, hot] of cases) {
    it(`${type}: 128 byte RAM, write port $1000, read port $1080`, () => {
      const c = createCartridge(bankRom(banks, 4096), type);
      c.write(0x1000, 0x11);
      c.write(0x107f, 0x22);
      expect(c.read(0x1080, 0)).toBe(0x11);
      expect(c.read(0x10ff, 0)).toBe(0x22);
      c.write(0x1080, 0x99); // read port ignores writes
      expect(c.read(0x1080, 0)).toBe(0x11);
      expect(c.read(0x1100, 0)).toBe(marker(banks - 1, 0)); // ROM resumes at $1100
      // RAM is shared between banks
      c.read(0x1000 + hot, 0);
      expect(c.read(0x1080, 0)).toBe(0x11);
      expect(c.read(0x1100, 0)).toBe(marker(0, 0));
    });
    it(`${type}: reading the write port stores the open bus value`, () => {
      const c = createCartridge(bankRom(banks, 4096), type);
      expect(c.read(0x1005, 0xc3)).toBe(0xc3);
      expect(c.read(0x1085, 0)).toBe(0xc3);
      expect(c.peek(0x1085)).toBe(0xc3);
      c.peek(0x1006);
      expect(c.read(0x1086, 0)).toBe(0);
    });
    it(`${type}: hotspots work, save/load roundtrip`, () => {
      const rom = bankRom(banks, 4096);
      const c = createCartridge(rom, type);
      c.write(0x1000 + hot, 0);
      expect(c.currentBank).toBe(0);
      c.write(0x1010, 0x5a);
      roundtrip(c, createCartridge(rom, type));
    });
  }
});

describe('FA', () => {
  it('has 3 banks, 256 byte RAM and starts in the last bank', () => {
    const c = createCartridge(bankRom(3, 4096), 'FA');
    expect(c.bankCount).toBe(3);
    expect(c.currentBank).toBe(2);
    c.write(0x1000, 0x42);
    c.write(0x10ff, 0x43);
    expect(c.read(0x1100, 0)).toBe(0x42);
    expect(c.read(0x11ff, 0)).toBe(0x43);
    expect(c.read(0x1200, 0)).toBe(marker(2, 0));
    c.read(0x1ff8, 0);
    expect(c.currentBank).toBe(0);
    c.read(0x1ff9, 0);
    expect(c.currentBank).toBe(1);
    c.read(0x1ffa, 0);
    expect(c.currentBank).toBe(2);
    expect(c.read(0x1100, 0)).toBe(0x42);
    expect(c.read(0x1020, 0x77)).toBe(0x77);
    expect(c.read(0x1120, 0)).toBe(0x77);
    roundtrip(c, createCartridge(bankRom(3, 4096), 'FA'));
  });
});

describe('FE', () => {
  // File offset 0 is the bank seen at $F000 (D5 of the address high byte set), offset 4096 at $D000.
  function rom(): Uint8Array {
    const r = new Uint8Array(8192);
    for (let b = 0; b < 2; b++) for (let i = 0; i < 4096; i++) r[b * 4096 + i] = marker(b, i);
    r[0x10] = 0xd0;
    r[4096 + 0x10] = 0xf0;
    return r;
  }
  it('starts in bank 0 and switches on the data bus value after a $01FE access', () => {
    const c = createCartridge(rom(), 'FE');
    expect(c.currentBank).toBe(0);
    c.snoop(0x1ff, 0xd0, false); // not armed: ignored
    expect(c.currentBank).toBe(0);
    c.snoop(0x1fe, 0x00, true);
    c.snoop(0x1ff, 0xd0, false);
    expect(c.currentBank).toBe(1);
    c.snoop(0x1ff, 0xf0, false); // armed only once
    expect(c.currentBank).toBe(1);
    c.snoop(0x1fe, 0x00, false);
    c.snoop(0x1fd, 0xf0, true);
    expect(c.currentBank).toBe(0);
  });
  it('uses the value of a following ROM read (JSR target high byte)', () => {
    const c = createCartridge(rom(), 'FE');
    c.snoop(0x1fe, 0, true);
    expect(c.read(0x1010, 0)).toBe(0xd0);
    expect(c.currentBank).toBe(1);
    c.snoop(0x1fe, 0, false);
    expect(c.read(0x1010, 0)).toBe(0xf0);
    expect(c.currentBank).toBe(0);
  });
  it('ignores zero page accesses, peek does not consume the armed state, save/load keeps it', () => {
    const c = createCartridge(rom(), 'FE');
    c.snoop(0x0fe, 0xd0, true);
    c.snoop(0x1ff, 0xd0, false);
    expect(c.currentBank).toBe(0);
    c.snoop(0x1fe, 0, true);
    c.peek(0x1010);
    const other = createCartridge(rom(), 'FE');
    const w = new StateWriter();
    c.saveState(w);
    other.loadState(new StateReader(w.finish()));
    other.snoop(0x1ff, 0xd0, false);
    expect(other.currentBank).toBe(1);
  });
});

describe('E0', () => {
  it('has four 1K slices, slice 3 fixed to bank 7', () => {
    const c = createCartridge(bankRom(8, 1024), 'E0');
    expect(c.bankCount).toBe(8);
    expect(c.read(0x1000, 0)).toBe(marker(4));
    expect(c.read(0x1400, 0)).toBe(marker(5));
    expect(c.read(0x1800, 0)).toBe(marker(6));
    expect(c.read(0x1c00, 0)).toBe(marker(7));
    for (let b = 0; b < 8; b++) {
      c.read(0x1fe0 + b, 0);
      expect(c.read(0x1000, 0)).toBe(marker(b));
      c.read(0x1fe8 + b, 0);
      expect(c.read(0x1400, 0)).toBe(marker(b));
      c.write(0x1ff0 + b, 0);
      expect(c.read(0x1800, 0)).toBe(marker(b));
      expect(c.read(0x1c00, 0)).toBe(marker(7));
    }
    expect(c.read(0x1fff, 0)).toBe(marker(7, 0x3ff));
  });
  it('peek is free of side effects, save/load', () => {
    const rom = bankRom(8, 1024);
    const c = createCartridge(rom, 'E0');
    c.peek(0x1fe3);
    expect(c.read(0x1000, 0)).toBe(marker(4));
    c.read(0x1fe2, 0);
    c.read(0x1fe9, 0);
    roundtrip(c, createCartridge(rom, 'E0'));
    expect(c.currentBank).toBe(2);
  });
});

describe('E7', () => {
  const rom = bankRom(8, 2048);
  it('switches ROM banks in slice 0 and keeps the last bank at $1A00', () => {
    const c = createCartridge(rom, 'E7');
    expect(c.bankCount).toBe(8);
    for (let b = 0; b < 7; b++) {
      c.read(0x1fe0 + b, 0);
      expect(c.currentBank).toBe(b);
      expect(c.read(0x1000, 0)).toBe(marker(b));
      expect(c.read(0x17ff, 0)).toBe(marker(b, 0x7ff));
    }
    expect(c.read(0x1a00, 0)).toBe(marker(7, 0x200));
    expect(c.read(0x1fff, 0)).toBe(marker(7, 0x7ff));
  });
  it('1K RAM in slice 0: write $1000-$13FF, read $1400-$17FF', () => {
    const c = createCartridge(rom, 'E7');
    c.read(0x1fe7, 0);
    c.write(0x1000, 0x31);
    c.write(0x13ff, 0x32);
    expect(c.read(0x1400, 0)).toBe(0x31);
    expect(c.read(0x17ff, 0)).toBe(0x32);
    expect(c.read(0x1000, 0x66)).toBe(0x66);
    c.read(0x1fe3, 0);
    expect(c.read(0x1000, 0)).toBe(marker(3));
    c.read(0x1fe7, 0);
    expect(c.read(0x1400, 0)).toBe(0x31);
  });
  it('256 byte RAM banks at $1800: write $1800-$18FF, read $1900-$19FF', () => {
    const c = createCartridge(rom, 'E7');
    for (let b = 0; b < 4; b++) {
      c.read(0x1fe8 + b, 0);
      c.write(0x1800, 0x40 + b);
      c.write(0x18ff, 0x50 + b);
    }
    for (let b = 0; b < 4; b++) {
      c.read(0x1fe8 + b, 0);
      expect(c.read(0x1900, 0)).toBe(0x40 + b);
      expect(c.read(0x19ff, 0)).toBe(0x50 + b);
    }
    roundtrip(c, createCartridge(rom, 'E7'));
  });
  it('peek has no side effects', () => {
    const c = createCartridge(rom, 'E7');
    c.peek(0x1fe5);
    c.peek(0x1feb);
    expect(c.currentBank).toBe(0);
  });
});

describe('3F', () => {
  it('writes to $3F select the 2K bank at $1000, last bank fixed', () => {
    const c = createCartridge(bankRom(4, 2048), '3F');
    expect(c.bankCount).toBe(4);
    expect(c.read(0x1000, 0)).toBe(marker(0));
    expect(c.read(0x1800, 0)).toBe(marker(3));
    for (let b = 0; b < 4; b++) {
      c.snoop(0x3f, b, true);
      expect(c.currentBank).toBe(b);
      expect(c.read(0x1000, 0)).toBe(marker(b));
      expect(c.read(0x17ff, 0)).toBe(marker(b, 0x7ff));
      expect(c.read(0x1fff, 0)).toBe(marker(3, 0x7ff));
    }
    c.snoop(0x3f, 6, true); // wraps into range
    expect(c.currentBank).toBe(2);
  });
  it('ignores reads and other addresses', () => {
    const c = createCartridge(bankRom(4, 2048), '3F');
    c.snoop(0x3f, 2, false);
    c.snoop(0x40, 2, true);
    expect(c.currentBank).toBe(0);
    c.snoop(0x09, 2, true); // the hardware only decodes $00-$3F
    expect(c.currentBank).toBe(2);
    c.snoop(0x3f, 1, true);
    c.reset();
    expect(c.currentBank).toBe(0);
  });
  it('supports large ROMs and save/load', () => {
    const rom = bankRom(16, 2048);
    const c = createCartridge(rom, '3F');
    c.snoop(0x3f, 9, true);
    expect(c.read(0x1000, 0)).toBe(marker(9 & 15));
    expect(c.read(0x1800, 0)).toBe(marker(15));
    roundtrip(c, createCartridge(rom, '3F'));
  });
});

describe('3E', () => {
  const rom = bankRom(4, 2048);
  it('ROM banking like 3F', () => {
    const c = createCartridge(rom, '3E');
    c.snoop(0x3f, 2, true);
    expect(c.read(0x1000, 0)).toBe(marker(2));
    expect(c.read(0x1800, 0)).toBe(marker(3));
  });
  it('RAM banks of 1K: read $1000-$13FF, write $1400-$17FF', () => {
    const c = createCartridge(rom, '3E');
    c.snoop(0x3e, 0, true);
    c.write(0x1400, 0xa1);
    c.write(0x17ff, 0xa2);
    expect(c.read(0x1000, 0)).toBe(0xa1);
    expect(c.read(0x13ff, 0)).toBe(0xa2);
    expect(c.read(0x1400, 0x55)).toBe(0x55);
    expect(c.read(0x1800, 0)).toBe(marker(3)); // fixed bank still there
    c.snoop(0x3e, 5, true);
    expect(c.read(0x1000, 0)).toBe(0);
    c.write(0x1400, 0xb1);
    c.snoop(0x3e, 0, true);
    expect(c.read(0x1000, 0)).toBe(0xa1);
    c.snoop(0x3f, 1, true); // back to ROM
    expect(c.read(0x1000, 0)).toBe(marker(1));
    c.write(0x1400, 0xee); // no RAM mapped: ignored
    c.snoop(0x3e, 0, true);
    expect(c.read(0x1000, 0)).toBe(0xa1);
    roundtrip(c, createCartridge(rom, '3E'));
  });
});

describe('UA', () => {
  const rom = bankRom(2, 4096);
  it('is switched by accesses to $0220 and $0240', () => {
    const c = createCartridge(rom, 'UA');
    expect(c.currentBank).toBe(0);
    c.snoop(0x220, 0, false);
    expect(c.currentBank).toBe(0);
    expect(c.read(0x1000, 0)).toBe(marker(0));
    c.snoop(0x240, 0, true);
    expect(c.currentBank).toBe(1);
    expect(c.read(0x1000, 0)).toBe(marker(1));
    c.snoop(0x260, 0, true);
    c.snoop(0x200, 0, true);
    expect(c.currentBank).toBe(1);
    c.snoop(0x220, 0, true);
    roundtrip(c, createCartridge(rom, 'UA'));
  });
});

describe('DPC', () => {
  function dpcRom(size = 10240): Uint8Array {
    const r = new Uint8Array(size);
    for (let b = 0; b < 2; b++) for (let i = 0; i < 4096; i++) r[b * 4096 + i] = marker(b, i);
    for (let i = 0; i < 2048; i++) r[8192 + i] = i & 0xff;
    return r;
  }
  const w = (c: Cartridge, reg: number, v: number): void => c.write(0x1000 + reg, v);

  it('program banks via $1FF8/$1FF9, starts in bank 1', () => {
    const c = createCartridge(dpcRom(), 'DPC');
    expect(c.bankCount).toBe(2);
    expect(c.currentBank).toBe(1);
    expect(c.read(0x1100, 0)).toBe(marker(1, 0));
    c.read(0x1ff8, 0);
    expect(c.read(0x1100, 0)).toBe(marker(0, 0));
    c.write(0x1ff9, 0);
    expect(c.currentBank).toBe(1);
    c.peek(0x1ff8);
    expect(c.currentBank).toBe(1);
  });
  it('accepts up to 10495 bytes', () => {
    expect(createCartridge(dpcRom(10495)).type).toBe('DPC');
  });
  it('display data is read through the fetcher counter, which counts down', () => {
    const c = createCartridge(dpcRom(), 'DPC');
    w(c, 0x50, 5); // counter low, fetcher 0
    w(c, 0x58, 0); // counter high
    expect(c.peek(0x1008)).toBe((2047 - 5) & 0xff);
    expect(c.read(0x1008, 0)).toBe((2047 - 5) & 0xff);
    expect(c.read(0x1008, 0)).toBe((2047 - 4) & 0xff);
    expect(c.read(0x1008, 0)).toBe((2047 - 3) & 0xff);
    // fetcher 3 with high bits
    w(c, 0x53, 0x10);
    w(c, 0x5b, 0x03);
    expect(c.read(0x100b, 0)).toBe((2047 - 0x310) & 0xff);
    expect(c.read(0x100b, 0)).toBe((2047 - 0x30f) & 0xff);
  });
  it('flag window: set when low counter equals top, cleared when equal to bottom', () => {
    const c = createCartridge(dpcRom(), 'DPC');
    w(c, 0x40, 3); // top
    w(c, 0x48, 1); // bottom
    w(c, 0x50, 6);
    w(c, 0x58, 0);
    expect(c.peek(0x1038)).toBe(0);
    c.read(0x1008, 0); // counter 5
    c.read(0x1008, 0); // 4
    expect(c.peek(0x1038)).toBe(0);
    c.read(0x1008, 0); // 3 -> top
    expect(c.peek(0x1038)).toBe(0xff);
    c.read(0x1008, 0); // 2
    expect(c.peek(0x1038)).toBe(0xff);
    // AND with flag
    expect(c.peek(0x1010)).toBe(((2047 - 2) & 0xff) & 0xff);
    c.read(0x1008, 0); // 1 -> bottom
    expect(c.read(0x1038, 0)).toBe(0);
    expect(c.peek(0x1010)).toBe(0);
  });
  it('flag reads also advance the counter', () => {
    const c = createCartridge(dpcRom(), 'DPC');
    w(c, 0x50, 9);
    c.read(0x1038, 0);
    expect(c.peek(0x1008)).toBe((2047 - 8) & 0xff);
  });
  it('random number generator: period 255, never $FF, clocked by every access, reset by $1070', () => {
    const c = createCartridge(dpcRom(), 'DPC');
    w(c, 0x70, 0);
    expect(c.peek(0x1000)).toBe(1);
    const seen = new Set<number>();
    for (let i = 0; i < 255; i++) seen.add(c.read(0x1001, 0));
    expect(seen.size).toBe(255);
    expect(seen.has(0xff)).toBe(false);
    expect(c.peek(0x1000)).toBe(1); // wrapped
    c.read(0x1100, 0);
    expect(c.peek(0x1000)).not.toBe(1);
    w(c, 0x77, 0);
    expect(c.peek(0x1000)).toBe(1);
  });
  it('functions 3-6 rearrange the display byte', () => {
    const rom = dpcRom();
    rom[8192 + 2047 - 5] = 0b10110010;
    const c = createCartridge(rom, 'DPC');
    w(c, 0x40, 5); // top = counter: flag set
    w(c, 0x50, 5);
    expect([1, 2, 3, 4, 5, 6, 7].map((fn) => c.peek(0x1000 + fn * 8))).toEqual(
      [0b10110010, 0b10110010, 0b00101011, 0b01001101, 0b01011001, 0b01100101, 0xff]);
  });
  it('music mode: 20 kHz oscillator toggles the flag; amplitude mix at $1004', () => {
    const c = createCartridge(dpcRom(), 'DPC');
    w(c, 0x45, 3); // top fetcher 5
    w(c, 0x4d, 1); // bottom
    w(c, 0x5d, 0x10); // music mode on
    w(c, 0x55, 0x99); // frequency reload: low counter = top
    expect(c.peek(0x1004)).toBe(0);
    c.tick(20000); // one oscillator step per call: low 3 -> 2, flag (2 > 1)
    expect(c.peek(0x1004)).toBe(0x04);
    c.tick(20000); // 1
    expect(c.peek(0x1004)).toBe(0x00);
    c.tick(20000); // 0
    expect(c.peek(0x1004)).toBe(0x00);
    c.tick(20000); // reload 3
    expect(c.read(0x1004, 0)).toBe(0x04);
    // second channel on as well: both set -> level 9
    w(c, 0x46, 3);
    w(c, 0x4e, 1);
    w(c, 0x5e, 0x10);
    w(c, 0x56, 0);
    c.tick(20000); // ch5: 2 (flag), ch6: 2 (flag)
    expect(c.peek(0x1004)).toBe(0x09);
    // music fetchers do not count on reads
    const before = c.peek(0x1000 + 0x0d);
    c.read(0x100d, 0);
    expect(c.peek(0x100d)).toBe(before);
  });
  it('oscillator runs at 20 kHz relative to the CPU clock', () => {
    const c = createCartridge(dpcRom(), 'DPC');
    w(c, 0x45, 200);
    w(c, 0x4d, 0);
    w(c, 0x5d, 0x10);
    w(c, 0x55, 0);
    for (let i = 0; i < 1193182; i++) c.tick(1193182); // one second
    // 20000 steps in a period of 201 -> low = (200 - 20000) mod 201
    const c2 = createCartridge(dpcRom(), 'DPC');
    w(c2, 0x45, 200);
    w(c2, 0x4d, 0);
    w(c2, 0x5d, 0x10);
    w(c2, 0x55, 0);
    for (let i = 0; i < 20000; i++) c2.tick(20000);
    for (let a = 0x1000; a < 0x1040; a++) expect(c.peek(a)).toBe(c2.peek(a));
    expect(c.peek(0x1004)).toBe(c2.peek(0x1004));
  });
  it('save/load roundtrip includes fetchers, random and oscillator', () => {
    const rom = dpcRom();
    const c = createCartridge(rom, 'DPC');
    w(c, 0x40, 4);
    w(c, 0x50, 100);
    w(c, 0x45, 7);
    w(c, 0x5d, 0x10);
    c.read(0x1008, 0);
    c.read(0x1000, 0);
    c.tick(1193182);
    const fresh = createCartridge(rom, 'DPC');
    roundtrip(c, fresh);
    for (let i = 0; i < 50; i++) {
      expect(fresh.read(0x1000, 0)).toBe(c.read(0x1000, 0));
      expect(fresh.read(0x1008, 0)).toBe(c.read(0x1008, 0));
      c.tick(1193182);
      fresh.tick(1193182);
      expect(fresh.peek(0x1004)).toBe(c.peek(0x1004));
    }
  });
});

describe('detectMapper', () => {
  it('detects plain sizes', () => {
    expect(detectMapper(seqRom(2048))).toBe('2K');
    expect(detectMapper(seqRom(1024))).toBe('2K');
    expect(detectMapper(seqRom(4096))).toBe('4K');
  });
  it('detects CV by RAM port accesses', () => {
    const rom = seqRom(2048);
    patch(rom, 0x100, [0x8d, 0x00, 0x14, 0xad, 0x00, 0x10]); // STA $1400, LDA $1000
    expect(detectMapper(rom)).toBe('CV');
  });
  it('detects F8, F6, F4 and the Superchip variants', () => {
    expect(detectMapper(patch(seqRom(8192), 0x300, [0xad, 0xf8, 0xff]))).toBe('F8');
    expect(detectMapper(patch(seqRom(16384), 0x300, [0xad, 0xf6, 0xff]))).toBe('F6');
    expect(detectMapper(patch(seqRom(32768), 0x300, [0xad, 0xf4, 0xff]))).toBe('F4');
    const sc = (size: number, hot: number): Uint8Array => {
      const r = seqRom(size);
      for (let b = 0; b < size / 4096; b++) r.fill(0, b * 4096, b * 4096 + 256);
      return patch(r, 0x300, [0xad, hot, 0xff]);
    };
    expect(detectMapper(sc(8192, 0xf8))).toBe('F8SC');
    expect(detectMapper(sc(16384, 0xf6))).toBe('F6SC');
    expect(detectMapper(sc(32768, 0xf4))).toBe('F4SC');
    // duplicated 128 byte halves count as well
    const dup = seqRom(8192);
    for (let b = 0; b < 2; b++) dup.copyWithin(b * 4096 + 128, b * 4096, b * 4096 + 128);
    patch(dup, 0x300, [0xad, 0xf9, 0xff]);
    expect(detectMapper(dup)).toBe('F8SC');
  });
  it('detects FA, DPC', () => {
    expect(detectMapper(seqRom(12288))).toBe('FA');
    expect(detectMapper(seqRom(10240))).toBe('DPC');
    expect(detectMapper(seqRom(10495))).toBe('DPC');
  });
  it('detects E0, E7, UA, FE', () => {
    expect(detectMapper(patch(seqRom(8192), 0x300, [0x8d, 0xe0, 0x1f]))).toBe('E0');
    expect(detectMapper(patch(seqRom(8192), 0x300, [0xad, 0xf3, 0xbf]))).toBe('E0');
    expect(detectMapper(patch(seqRom(16384), 0x300, [0xad, 0xe5, 0xff]))).toBe('E7');
    expect(detectMapper(patch(seqRom(8192), 0x300, [0x8d, 0x40, 0x02]))).toBe('UA');
    const fe = seqRom(8192);
    patch(fe, 0x300, [0x20, 0x00, 0xd0, 0xea, 0x20, 0x34, 0xd2]);
    expect(detectMapper(fe)).toBe('FE');
  });
  it('detects 3F and 3E', () => {
    expect(detectMapper(patch(seqRom(8192), 0x300, [0xa9, 0x01, 0x85, 0x3f]))).toBe('3F');
    expect(detectMapper(patch(seqRom(16384), 0x300, [0x85, 0x3f]))).toBe('3F');
    expect(detectMapper(patch(seqRom(32768), 0x300, [0x85, 0x3f]))).toBe('3F');
    expect(detectMapper(patch(seqRom(8192), 0x300, [0x85, 0x3e, 0x85, 0x3f]))).toBe('3E');
    expect(detectMapper(seqRom(65536))).toBe('3F');
    expect(detectMapper(patch(seqRom(131072), 0x300, [0x85, 0x3e]))).toBe('3E');
    expect(detectMapper(patch(seqRom(6 * 2048 + 4096), 0x300, [0x85, 0x3f]))).toBe('3F');
  });
  it('F8 with hotspots wins over coincidental signatures', () => {
    const rom = patch(seqRom(8192), 0x300, [0xad, 0xf8, 0xff, 0x85, 0x3f]);
    expect(detectMapper(rom)).toBe('F8');
  });
  it('detected mappers create working cartridges', () => {
    for (const size of [2048, 4096, 8192, 12288, 16384, 32768, 10240]) {
      const c = createCartridge(seqRom(size));
      expect(c.read(0x1000, 0)).toBeTypeOf('number');
    }
  });
});

describe('errors', () => {
  it('empty ROM gives a German message', () => {
    expect(() => detectMapper(new Uint8Array(0))).toThrow(/leer/);
    expect(() => createCartridge(new Uint8Array(0))).toThrow(/leer/);
    expect(() => createCartridge(new Uint8Array(0), 'F8')).toThrow(/leer/);
  });
  it('odd sizes are explained', () => {
    expect(() => createCartridge(new Uint8Array(3000))).toThrow(/Größe von 3000 Bytes/);
    expect(() => createCartridge(new Uint8Array(8193))).toThrow(/Größe/);
    expect(() => createCartridge(new Uint8Array(20))).toThrow(/Größe/);
    expect(() => createCartridge(new Uint8Array(5000))).toThrow(/Größe/);
  });
  it('rejects Supercharger images and oversized files', () => {
    expect(() => createCartridge(new Uint8Array(8448))).toThrow(/Supercharger/);
    expect(() => createCartridge(new Uint8Array(6144))).toThrow(/Supercharger/);
    expect(() => createCartridge(new Uint8Array(600 * 1024))).toThrow(/zu groß/);
  });
  it('an explicit mapper must match the size', () => {
    expect(() => createCartridge(seqRom(4096), 'F8')).toThrow(/passt nicht zum Mapper F8/);
    expect(() => createCartridge(seqRom(8192), 'F6')).toThrow(/Mapper F6/);
    expect(() => createCartridge(seqRom(8192), 'DPC')).toThrow(/Mapper DPC/);
    expect(() => createCartridge(seqRom(4096), '2K')).toThrow(/Mapper 2K/);
  });
  it('every mapper type can be created with a matching ROM', () => {
    const sizes: Record<MapperType, number> = {
      '2K': 2048, '4K': 4096, CV: 2048, F8: 8192, F8SC: 8192, F6: 16384, F6SC: 16384, F4: 32768,
      F4SC: 32768, FA: 12288, FE: 8192, E0: 8192, E7: 16384, '3F': 8192, '3E': 8192, UA: 8192, DPC: 10240,
    };
    for (const [type, size] of Object.entries(sizes) as [MapperType, number][]) {
      const c = createCartridge(seqRom(size), type);
      expect(c.type).toBe(type);
      c.reset();
      expect(c.peek(0x1000)).toBeTypeOf('number');
    }
  });
});
