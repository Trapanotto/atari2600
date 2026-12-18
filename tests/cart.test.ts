import { describe, expect, it } from 'vitest';
import { createCartridge, detectMapper } from '../src/core/cart';
import { BankedCart, TigervisionCart } from '../src/core/cart/mappers';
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

/** Sets the reset vector (last 4 bytes of the image, 13 bit address in the 6507's view $1000+). */
function vec(rom: Uint8Array, addr: number): Uint8Array {
  rom[rom.length - 4] = addr & 0xff;
  rom[rom.length - 3] = (addr >> 8) & 0xff;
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
    expect(c.read(0x1400, 0x77)).toBe(0x77); // write port reads open bus ...
    expect(c.read(0x1000, 0)).toBe(0x77); // ... and the load latches it into the cell (no R/W line)
    expect(c.peek(0x1400)).toBe(0x77);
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

describe('FA D0 gate (optional)', () => {
  it('switches on any access by default, only with D0=1 when gated', () => {
    const rom = bankRom(3, 4096);
    rom[0xff9] = 0; // bank 0 drives $00 at $1FF9
    const open = createCartridge(rom, 'FA');
    open.write(0x1ff9, 0);
    expect(open.currentBank).toBe(1);
    BankedCart.gateFaOnD0 = true;
    try {
      const c = createCartridge(rom, 'FA');
      c.reset();
      c.write(0x1ff9, 0);
      expect(c.currentBank).toBe(2);
      c.write(0x1ff8, 1);
      expect(c.currentBank).toBe(0);
      c.read(0x1ff9, 0); // the outgoing bank drives $00: gated
      expect(c.currentBank).toBe(0);
      c.write(0x1ff9, 1);
      expect(c.currentBank).toBe(1);
    } finally {
      BankedCart.gateFaOnD0 = false;
    }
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
    // a load of the write port returns the bus and latches it into the cell
    expect(c.read(0x1000, 0x66)).toBe(0x66);
    expect(c.peek(0x1400)).toBe(0x66);
    expect(c.read(0x1400, 0)).toBe(0x66);
    c.read(0x1fe3, 0);
    expect(c.read(0x1000, 0)).toBe(marker(3));
    c.read(0x1fe7, 0);
    expect(c.read(0x1400, 0)).toBe(0x66);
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
  it('a load of the 256 byte write port destroys the cell', () => {
    const c = createCartridge(rom, 'E7');
    c.read(0x1fe9, 0);
    c.write(0x1800, 0x12);
    expect(c.read(0x1800, 0xf8)).toBe(0xf8);
    expect(c.read(0x1900, 0)).toBe(0xf8);
    c.read(0x1fe8, 0);
    expect(c.read(0x1900, 0)).toBe(0); // other pages untouched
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
  it('latches the stored value and pages on the next cartridge cycle', () => {
    const c = createCartridge(bankRom(4, 2048), '3F');
    c.snoop(0x3f, 2, true);
    c.snoop(0x01, 0, true); // armed again with another value: the last one counts
    c.snoop(0x3f, 1, true);
    expect(c.read(0x1000, 0)).toBe(marker(1));
    c.snoop(0x3f, 2, true);
    c.snoop(0x80, 0, false); // RIOT cycle in between: the latch disarms
    expect(c.read(0x1000, 0)).toBe(marker(1));
    c.snoop(0x3f, 3, true);
    c.write(0x1000, 0); // a write cycle with A12 high clocks it as well
    expect(c.read(0x1000, 0)).toBe(marker(3));
  });
  it('decodes the TIA mirrors with A6 and A7 low, ignores reads (contested)', () => {
    const c = createCartridge(bankRom(4, 2048), '3F');
    c.snoop(0x13f, 2, true); // mirror $013F: the phantom-write store of a page-crossing sta
    expect(c.read(0x1000, 0)).toBe(marker(2));
    c.snoop(0x3f, 3, false); // a load below $40 would clock the bus residue on hardware
    expect(c.read(0x1000, 0)).toBe(marker(2));
    c.snoop(0x7f, 0, true); // $40-$7F mirror: never arms
    expect(c.read(0x1000, 0)).toBe(marker(2));
  });
  it('optionally pages on a load below $40 like the real board (armOnRead)', () => {
    TigervisionCart.armOnRead = true;
    try {
      const c = createCartridge(bankRom(4, 2048), '3F');
      c.snoop(0x3f, 0x3f, false); // the residue on the bus is the operand $3F
      expect(c.read(0x1000, 0)).toBe(marker(3));
      c.snoop(0x7f, 1, false); // $40-$7F mirror never arms
      c.snoop(0x3f, 1, true);
      expect(c.read(0x1000, 0)).toBe(marker(1));
    } finally {
      TigervisionCart.armOnRead = false;
    }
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
    expect(c.read(0x1400, 0x55)).toBe(0x55); // load of the write port: bus residue is latched into cell 0
    expect(c.read(0x1000, 0)).toBe(0x55);
    c.write(0x1400, 0xa1);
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
      [0b10110010, 0b10110010, 0b00101011, 0b01001101, 0b01011001, 0b01100100, 0xff]);
  });
  it('music mode: 20 kHz oscillator toggles the flag; amplitude mix at $1004', () => {
    const c = createCartridge(dpcRom(), 'DPC');
    w(c, 0x45, 3); // top fetcher 5
    w(c, 0x4d, 1); // bottom
    w(c, 0x5d, 0x30); // music mode on, clocked by the oscillator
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
    w(c, 0x5e, 0x30);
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
    w(c, 0x5d, 0x30);
    w(c, 0x55, 0);
    for (let i = 0; i < 1193182; i++) c.tick(1193182); // one second
    // 20000 steps in a period of 201 -> low = (200 - 20000) mod 201
    const c2 = createCartridge(dpcRom(), 'DPC');
    w(c2, 0x45, 200);
    w(c2, 0x4d, 0);
    w(c2, 0x5d, 0x30);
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
    w(c, 0x5d, 0x30);
    w(c, 0x44, 0x80);
    w(c, 0x5c, 0x10);
    w(c, 0x60, 0xa0);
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

describe('DPC details', () => {
  function dpcRom(): Uint8Array {
    const r = new Uint8Array(10496);
    for (let b = 0; b < 2; b++) for (let i = 0; i < 4096; i++) r[b * 4096 + i] = (i * 7 + b * 13 + 5) & 0xff;
    for (let i = 0; i < 2048; i++) r[8192 + i] = i & 0xff;
    return r;
  }
  const w = (c: Cartridge, reg: number, v: number): void => c.write(0x1000 + reg, v);
  const f = (c: number): number => (2047 - c) & 0xff;

  it('accepts 10496 byte images', () => {
    expect(createCartridge(dpcRom()).type).toBe('DPC');
  });
  it('the register file answers again at $1800-$187F (A11 is not decoded)', () => {
    const c = createCartridge(dpcRom(), 'DPC');
    w(c, 0x50, 0x55);
    w(c, 0x58, 0x01);
    expect(c.read(0x1808, 0)).toBe(f(0x155));
    expect(c.read(0x1008, 0)).toBe(f(0x154));
    expect(c.peek(0x1808)).toBe(f(0x153));
    w(c, 0x1840 - 0x1000 + 0x10, 0x00); // $1850 = counter low via the mirror
    expect(c.peek(0x1008)).toBe(f(0x100));
    expect(c.read(0x1880, 0)).toBe(c.peek(0x1880)); // ordinary ROM again
  });
  it('a store into the read window fires the read decoders, a load of the write window moves nothing', () => {
    const c = createCartridge(dpcRom(), 'DPC');
    w(c, 0x50, 0x55);
    w(c, 0x58, 0x01);
    expect(c.read(0x1008, 0)).toBe(f(0x155));
    w(c, 0x08, 0x12); // counter 0x154 -> 0x153
    expect(c.read(0x1008, 0)).toBe(f(0x153));
    c.read(0x1048, 0);
    c.read(0x1040, 0);
    expect(c.read(0x1008, 0)).toBe(f(0x152));
  });
  it('the random number window and the music mix window move no fetcher', () => {
    const c = createCartridge(dpcRom(), 'DPC');
    w(c, 0x52, 0x55);
    w(c, 0x5a, 0x01);
    for (let r = 0; r < 8; r++) c.read(0x1000 + r, 0);
    expect(c.read(0x100a, 0)).toBe(f(0x155));
    expect(c.peek(0x100a)).toBe(f(0x154));
  });
  it('flag comparators: write time evaluation, Top write resets, set wins a tie', () => {
    const c = createCartridge(dpcRom(), 'DPC');
    w(c, 0x4d, 0x20); // bottom DF5
    w(c, 0x45, 0x60); // top (flag reset)
    w(c, 0x55, 0x60); // low == top, no read: the comparator latches the flag
    w(c, 0x55, 0x40); // between top and bottom: flag stays
    expect(c.peek(0x103d)).toBe(0xff);
    w(c, 0x45, 0x70); // write to top resets
    expect(c.peek(0x103d)).toBe(0);
    w(c, 0x45, 0x40); // top == low: the satisfied comparator wins again
    expect(c.peek(0x103d)).toBe(0xff);
    w(c, 0x4d, 0x40); // top == bottom == low: set wins
    expect(c.read(0x103d, 0)).toBe(0xff);
  });
  it('shift windows fill with zero instead of rotating', () => {
    const rom = dpcRom();
    rom[8192 + 2047 - 0x89] = 0x81;
    const c = createCartridge(rom, 'DPC');
    w(c, 0x40, 0x89);
    w(c, 0x50, 0x89);
    expect(c.peek(0x1028)).toBe(0x40);
    expect(c.peek(0x1030)).toBe(0x02);
  });
  it('music mode clocked by the read strobe (D5=0) counts down on reads and reloads Top', () => {
    const c = createCartridge(dpcRom(), 'DPC');
    w(c, 0x5d, 0x10);
    w(c, 0x45, 5);
    w(c, 0x4d, 2);
    w(c, 0x55, 0xc0); // loads Top, not the value
    const seq: number[] = [];
    for (let i = 0; i < 12; i++) seq.push(c.read(0x103d, 0));
    expect(seq).toEqual([255, 255, 255, 0, 0, 0, 255, 255, 255, 0, 0, 0]);
    // the oscillator does not move it
    c.tick(1193182);
    expect(c.read(0x103d, 0)).toBe(255);
    expect(c.peek(0x1004) & 15).toBe(4);
  });
  it('draw line: DF4 top is added into a latch, the carry gates MOVAMT into the high nibble', () => {
    const c = createCartridge(dpcRom(), 'DPC');
    w(c, 0x60, 0xf0);
    w(c, 0x5c, 0x10);
    w(c, 0x44, 0x80);
    w(c, 0x54, 0x80); // seed
    const seq = [0x1004, 0x1006, 0x1004, 0x1006, 0x1005].map((a) => c.read(a, 0));
    expect(seq).toEqual([0xf0, 0xf0, 0x00, 0x00, 0xf0]);
    w(c, 0x5c, 0x00); // disabled
    w(c, 0x54, 0xc0);
    expect(c.read(0x1004, 0)).toBe(0);
    roundtrip(c, createCartridge(dpcRom(), 'DPC'));
  });
});

describe('detectMapper', () => {
  it('detects plain sizes', () => {
    expect(detectMapper(seqRom(2048))).toBe('2K');
    expect(detectMapper(seqRom(1024))).toBe('2K');
    expect(detectMapper(seqRom(4096))).toBe('4K');
  });
  it('detects CV by its RAM clearing code, not by accesses that merely look like RAM ports', () => {
    const rom = seqRom(2048);
    patch(rom, 0x100, [0x99, 0x00, 0xf4]); // STA $F400,Y
    expect(detectMapper(rom)).toBe('CV');
    const game = seqRom(4096);
    patch(game, 0x100, [0x8d, 0x00, 0x14, 0xbd, 0x00, 0xf0]); // data that looks like port accesses
    expect(detectMapper(game)).toBe('4K');
  });
  it('detects F8, F6, F4 and the Superchip variants', () => {
    expect(detectMapper(patch(seqRom(8192), 0x300, [0xad, 0xf8, 0xff]))).toBe('F8');
    expect(detectMapper(patch(seqRom(16384), 0x300, [0xad, 0xf6, 0xff]))).toBe('F6');
    expect(detectMapper(patch(seqRom(32768), 0x300, [0xad, 0xf4, 0xff]))).toBe('F4');
    const sc = (size: number, hot: number, store = true): Uint8Array => {
      const r = seqRom(size);
      for (let b = 0; b < size / 4096; b++) r.fill(0, b * 4096, b * 4096 + 256);
      patch(r, 0x300, [0xad, hot, 0xff]);
      return store ? patch(r, 0x310, [0x9d, 0x00, 0xf0]) : r; // STA $F000,X into the write port
    };
    expect(detectMapper(sc(8192, 0xf8))).toBe('F8SC');
    expect(detectMapper(sc(16384, 0xf6))).toBe('F6SC');
    expect(detectMapper(sc(32768, 0xf4))).toBe('F4SC');
    // padding at the start of every bank alone is not enough: the code must store into the RAM
    expect(detectMapper(sc(8192, 0xf8, false))).toBe('F8');
    expect(detectMapper(sc(32768, 0xf4, false))).toBe('F4');
    // duplicated 128 byte halves count as well
    const dup = seqRom(8192);
    for (let b = 0; b < 2; b++) dup.copyWithin(b * 4096 + 128, b * 4096, b * 4096 + 128);
    patch(dup, 0x300, [0xad, 0xf9, 0xff, 0x8d, 0x10, 0xf0]);
    expect(detectMapper(dup)).toBe('F8SC');
  });
  it('detects FA, DPC', () => {
    expect(detectMapper(seqRom(12288))).toBe('FA');
    expect(detectMapper(seqRom(10240))).toBe('DPC');
    expect(detectMapper(seqRom(10495))).toBe('DPC');
    expect(detectMapper(seqRom(10496))).toBe('DPC');
    expect(() => detectMapper(seqRom(10497))).toThrow(/Größe/);
  });
  it('detects E0, E7, UA, FE by signature, without hotspots of the common mapper', () => {
    expect(detectMapper(vec(patch(seqRom(8192), 0x300, [0x8d, 0xe0, 0x1f]), 0x1c00))).toBe('E0');
    expect(detectMapper(vec(patch(seqRom(8192), 0x300, [0xad, 0xf3, 0xbf]), 0x1fe0))).toBe('E0');
    expect(detectMapper(vec(patch(seqRom(16384), 0x300, [0xad, 0xe5, 0xff]), 0x1a00))).toBe('E7');
    expect(detectMapper(patch(seqRom(8192), 0x300, [0x8d, 0x40, 0x02]))).toBe('UA');
    const fe = seqRom(8192);
    patch(fe, 0x300, [0x20, 0x00, 0xd0, 0xc6, 0xc5]);
    expect(detectMapper(fe)).toBe('FE');
  });
  it('loose evidence does not select a rare mapper', () => {
    // E0/E7 signature but the reset vector is not in the fixed part of the cartridge
    expect(detectMapper(vec(patch(seqRom(8192), 0x300, [0x8d, 0xe0, 0x1f]), 0x1000))).toBe('F8');
    expect(detectMapper(vec(patch(seqRom(16384), 0x300, [0xad, 0xe5, 0xff]), 0x1000))).toBe('F6');
    // accesses to $1FE0-$1FF7 / $0220 / many JSR $Dxxx are no longer enough
    expect(detectMapper(patch(seqRom(8192), 0x300, [0x8d, 0xe3, 0x1f]))).toBe('F8');
    expect(detectMapper(patch(seqRom(8192), 0x300, [0x8d, 0x20, 0x02]))).toBe('F8');
    const jsrs = seqRom(8192);
    for (let i = 0; i < 6; i++) patch(jsrs, 0x300 + i * 8, [0x20, 0x10, 0xd0 + i]);
    expect(detectMapper(jsrs)).toBe('F8');
    expect(detectMapper(patch(seqRom(16384), 0x300, [0x8d, 0xe3, 0xff]))).toBe('F6');
    // a hotspot access of the common mapper wins over any signature
    expect(detectMapper(vec(patch(seqRom(8192), 0x300, [0xad, 0xf8, 0xff, 0x8d, 0xe0, 0x1f]), 0x1c00))).toBe('F8');
    expect(detectMapper(vec(patch(seqRom(16384), 0x300, [0xad, 0xf7, 0xff, 0xad, 0xe5, 0xff]), 0x1a00))).toBe('F6');
    // ... except the 5 byte FE sequences, which a harmless BIT $1FF8 does not outvote
    const fe = patch(seqRom(8192), 0x300, [0x20, 0x00, 0xd0, 0xc6, 0xc5]);
    expect(detectMapper(patch(fe, 0x400, [0x2c, 0xf8, 0x1f]))).toBe('FE');
    // a smaller game in a bigger file
    const dup = seqRom(4096);
    const twice = new Uint8Array(8192);
    twice.set(dup);
    twice.set(dup, 4096);
    patch(twice, 0x300, [0x8d, 0xe0, 0x1f, 0x85, 0x3f, 0x85, 0x3f]);
    twice.set(twice.subarray(0, 4096), 4096);
    expect(detectMapper(twice)).toBe('F8');
  });
  it('detects 3F and 3E', () => {
    const t = (rom: Uint8Array, bytes: number[]): Uint8Array => vec(patch(rom, 0x300, bytes), 0x1800);
    expect(detectMapper(t(seqRom(8192), [0xa9, 0x01, 0x85, 0x3f, 0x85, 0x3f]))).toBe('3F');
    expect(detectMapper(t(seqRom(16384), [0x85, 0x3f, 0x86, 0x3f]))).toBe('3F');
    expect(detectMapper(t(seqRom(32768), [0x85, 0x3f, 0x84, 0x3f]))).toBe('3F');
    expect(detectMapper(t(seqRom(8192), [0x85, 0x3e, 0x85, 0x3f]))).toBe('3E');
    expect(detectMapper(t(seqRom(65536), [0x85, 0x3f, 0x85, 0x3f]))).toBe('3F');
    expect(detectMapper(t(seqRom(131072), [0x85, 0x3e, 0x85, 0x3f]))).toBe('3E');
    expect(detectMapper(t(seqRom(6 * 2048 + 4096), [0x85, 0x3f, 0x8d, 0x3f, 0x00]))).toBe('3F');
    // a single coincidental store, a missing fixed-bank reset vector or hotspot accesses are not enough
    expect(detectMapper(t(seqRom(8192), [0x85, 0x3f]))).toBe('F8');
    expect(detectMapper(vec(patch(seqRom(8192), 0x300, [0x85, 0x3f, 0x85, 0x3f]), 0x1000))).toBe('F8');
    expect(detectMapper(t(seqRom(8192), [0x85, 0x3f, 0x85, 0x3f, 0xad, 0xf8, 0xff]))).toBe('F8');
    expect(detectMapper(t(seqRom(32768), [0x85, 0x3f, 0x85, 0x3f, 0xad, 0xf5, 0xff]))).toBe('F4');
    expect(detectMapper(t(seqRom(16384), [0x85, 0x3f, 0x85, 0x3f, 0xad, 0xf6, 0xff]))).toBe('F6');
  });
  it('large images without Tigervision stores are refused instead of guessed', () => {
    expect(() => detectMapper(seqRom(65536))).toThrow(/kein unterstützter Mapper/);
    expect(() => detectMapper(seqRom(131072))).toThrow(/von Hand/);
    expect(createCartridge(seqRom(65536), '3F').type).toBe('3F');
  });
  it('recognises tagged formats that used to be refused', () => {
    const tag = (size: number, off: number, text: string): Uint8Array =>
      patch(seqRom(size), off, [...text].map((c) => c.charCodeAt(0)));
    expect(detectMapper(tag(8192, 0x500, 'TJ3E'))).toBe('3E+');
    expect(detectMapper(tag(65536, 65536 - 8, 'EFEF'))).toBe('EF');
    expect(detectMapper(tag(131072, 0xff8, 'DFSC'))).toBe('DFSC');
    expect(detectMapper(tag(131072, 131072 - 8, 'DFDF'))).toBe('DF');
    expect(detectMapper(tag(262144, 262144 - 8, 'BFBF'))).toBe('BF');
    expect(detectMapper(patch(seqRom(65536), 0x400, [0x8d, 0xf0, 0xff]))).toBe('F0');
    expect(detectMapper(patch(seqRom(16384), 0x400, [0xad, 0xf1, 0xff, 0x60]))).toBe('JANE');
    // the same bytes in an ordinary game size or a manual choice are not touched
    expect(detectMapper(tag(4096, 0x500, 'TJ3E'))).toBe('4K');
    expect(createCartridge(tag(8192, 0x500, 'TJ3E'), 'F8').type).toBe('F8');
    expect(detectMapper(patch(seqRom(8192), 0x400, [0x8d, 0xf0, 0xff]))).toBe('F8');
    expect(detectMapper(patch(seqRom(16384), 0x400, [0xad, 0xf1, 0xff]))).toBe('F6');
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
  it('accepts Supercharger images and rejects oversized files', () => {
    expect(createCartridge(new Uint8Array(8448)).type).toBe('AR');
    expect(createCartridge(new Uint8Array(6144)).type).toBe('AR');
    expect(createCartridge(new Uint8Array(2 * 8448)).type).toBe('AR');
    expect(() => createCartridge(new Uint8Array(8448 + 1))).toThrow(/Größe/);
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
      AR: 8448, '3E+': 8192, DF: 131072, DFSC: 131072, BF: 262144, BFSC: 262144, EF: 65536, EFSC: 65536,
      F0: 65536, FC: 32768, SB: 131072, WD: 8192, WF8: 8192, X07: 65536, MDM: 32768, JANE: 16384,
      '03E0': 8192, '0840': 8192, '0FA0': 8192,
      // ARM boards are built by arm-carts.ts and tested there
      'DPC+': 0, CDF: 0,
    };
    for (const [type, size] of Object.entries(sizes) as [MapperType, number][]) {
      if (size === 0) continue;
      const c = createCartridge(seqRom(size), type);
      expect(c.type).toBe(type);
      c.reset();
      expect(c.peek(0x1000)).toBeTypeOf('number');
    }
  });
});
