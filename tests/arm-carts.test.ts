import { describe, expect, it } from 'vitest';
import { Console } from '../src/core/console';
import { CPU_HZ, StateReader, StateWriter, type Cartridge } from '../src/core/types';
import { createArmCart, detectArmCart } from '../src/core/cart/arm-carts';
import { CdfCart, cdfVersionOf } from '../src/core/cart/cdf';
import { DpcPlusCart } from '../src/core/cart/dpcplus';
import { assembleBlock } from '../src/tools/asm';
import { ALU, T, put16, put32 } from './arm-asm';

/** Optional external images (git-ignored, see tests/external): path -> data URL. */
const ARM_ROMS = import.meta.glob('./external/arm/*.bin', { query: '?inline', import: 'default', eager: true }) as Record<string, string>;
const OTHER_ROMS = import.meta.glob('./external/{homebrew,missingno-roms,suite}/**/*.bin', { query: '?inline', import: 'default', eager: true }) as Record<string, string>;
const bytesOf = (url: string): Uint8Array => Uint8Array.from(atob(url.slice(url.indexOf(',') + 1)), (c) => c.charCodeAt(0));

const HZ = CPU_HZ.NTSC;

/** Drives a cartridge like the console does: tick, then one bus access per cycle. */
function bus(cart: Cartridge) {
  return {
    read(addr: number): number { cart.tick(HZ); return cart.read(addr, 0x5a); },
    write(addr: number, v: number): void { cart.tick(HZ); cart.write(addr, v); },
    idle(n = 1): void { for (let i = 0; i < n; i++) cart.tick(HZ); },
  };
}

/** Console running `cart` (createArmCart is not wired into createCartridge in this test). */
function consoleWith(cart: Cartridge): Console {
  const dummy = new Uint8Array(4096);
  dummy[0xffd] = 0xf0;
  const c = new Console(dummy);
  (c as unknown as { cart: Cartridge }).cart = cart;
  c.reset();
  return c;
}

function placeAsm(rom: Uint8Array, bankOffset: number, src: string): Map<string, number> {
  const { origin, bytes } = assembleBlock(src);
  rom.set(bytes, bankOffset + (origin & 0xfff));
  // crude label extraction: "name:" lines resolved by assembling again with .word name probes is overkill;
  // callers use fixed org addresses instead.
  return new Map();
}

function ascii(rom: Uint8Array, at: number, s: string): void {
  for (let i = 0; i < s.length; i++) rom[at + i] = s.charCodeAt(i);
}

function word(rom: Uint8Array, at: number): number {
  return (rom[at] | rom[at + 1] << 8 | rom[at + 2] << 16 | rom[at + 3] << 24) >>> 0;
}

function roundTrip(cart: Cartridge): void {
  const w = new StateWriter();
  cart.saveState(w);
  const data = w.finish();
  const r = new StateReader(data);
  cart.loadState(r);
  expect(r.done).toBe(true);
}

// =====================================================================================
// CDF family
// =====================================================================================

/** Synthetic CDFJ image: signature, ARM booter + `thumb` at 0x800, bank 6 code at $F000 (6507 `src`). */
function cdfjImage(src: string, thumb: (number | [number, number])[] = [T.bxlr], version: 'CDFJ' | 'CDF1' | 'CDF0' = 'CDFJ'): Uint8Array {
  const rom = new Uint8Array(0x8000);
  const v = version === 'CDFJ' ? 'J' : version === 'CDF1' ? '\x01' : '\x00';
  ascii(rom, 0x174, `CDF${v}CDF${v}CDF${v}`);
  put32(rom, 0x800, 0xe28f0001);
  put32(rom, 0x804, 0xe12fff10);
  put16(rom, 0x808, thumb);
  placeAsm(rom, 0x7000, src);
  return rom;
}

/** Synthetic CDFJ+ image (driver v48 layout): patch words, C entry vector, bank 0 at 0x800. */
function cdfjPlusImage(src: string, thumb: (number | [number, number])[] = [T.bxlr], ldx = 0xa2, ldy = 0xa0, offset = 0, size = 0x8000): Uint8Array {
  const rom = new Uint8Array(size);
  ascii(rom, 0x184, 'PLUSCDFJ');
  put32(rom, 0x348, 0xe35200a9);
  put32(rom, 0x34c, 0x13520000 | ldx);
  put32(rom, 0x350, 0x13520000 | ldy);
  put32(rom, 0x3e0, 0xe24220 << 8 | offset);
  put32(rom, 0x3e4, 0xe3520024);
  put16(rom, 0x6000, thumb);
  placeAsm(rom, 0x800, src);
  put32(rom, 0x17f4, 0x40001fdc);
  put32(rom, 0x17f8, 0x6001);
  return rom;
}

const RESET_F000 = `
        org $FFFC
        .word $F000
        .word $F000`;

describe('ARM cartridge detection', () => {
  it('recognises the driver signatures', () => {
    expect(detectArmCart(cdfjImage(RESET_F000))).toBe('CDF');
    expect(cdfVersionOf(cdfjImage(RESET_F000))).toBe('CDFJ');
    expect(cdfVersionOf(cdfjImage(RESET_F000, [], 'CDF1'))).toBe('CDF1');
    expect(cdfVersionOf(cdfjImage(RESET_F000, [], 'CDF0'))).toBe('CDF0');
    expect(cdfVersionOf(cdfjPlusImage(RESET_F000))).toBe('CDFJ+');
    const dpc = new Uint8Array(0x8000);
    ascii(dpc, 0x31c, 'DPC+');
    expect(detectArmCart(dpc)).toBe('DPC+');
  });

  it('does not fire on ordinary images or loose strings', () => {
    const loose = new Uint8Array(0x8000);
    ascii(loose, 0x100, 'CDFJCDFKCDFJ'); // versions differ
    ascii(loose, 0x200, 'CDF'); // single tag
    ascii(loose, 0x3000, 'DPC+'); // outside the driver area
    ascii(loose, 0x4000, 'CDFJCDFJCDFJ'); // outside the driver area
    expect(detectArmCart(loose)).toBeNull();
    const small = new Uint8Array(0x2000);
    ascii(small, 0x10, 'CDFJCDFJCDFJ');
    expect(detectArmCart(small)).toBeNull();
    let s = 1;
    for (let n = 0; n < 50; n++) {
      const r = new Uint8Array(0x8000);
      for (let i = 0; i < r.length; i++) { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; r[i] = s >>> 24; }
      expect(detectArmCart(r)).toBeNull();
    }
  });

  it('finds nothing in the non-ARM ROM collections', () => {
    let checked = 0;
    for (const [p, url] of Object.entries(OTHER_ROMS)) {
      expect([p, detectArmCart(bytesOf(url))]).toEqual([p, null]);
      checked++;
    }
    console.log(`detectArmCart: ${checked} ordinary ROMs checked`);
  });

  it('rejects unusable images with German messages', () => {
    expect(() => createArmCart('CDF', new Uint8Array(0x8000))).toThrow(/Kein CDF-Treiber/);
    expect(() => createArmCart('DPC+', new Uint8Array(0x4000))).toThrow(/DPC\+-Abbilder/);
  });
});

describe('CDFJ cartridge logic', () => {
  const QPTR = 0x098, QINC = 0x124;

  it('starts in bank 6, switches on any access to $1FF4-$1FFB, returns the new bank', () => {
    const rom = cdfjImage(RESET_F000);
    for (let b = 0; b < 7; b++) rom[0x1000 + b * 0x1000 + 0x123] = 0x10 + b;
    for (let b = 0; b < 7; b++) rom[0x1000 + b * 0x1000 + 0xff6] = 0xe0 + b;
    const cart = new CdfCart(rom);
    const io = bus(cart);
    expect(cart.currentBank).toBe(6);
    expect(io.read(0x1123)).toBe(0x16);
    expect(io.read(0x1ff6)).toBe(0xe1); // bank 1, byte from the new bank
    expect(cart.currentBank).toBe(1);
    io.write(0x1ff5, 0);
    expect(cart.currentBank).toBe(0);
    io.read(0x1ff4);
    expect(cart.currentBank).toBe(6);
    expect(cart.peek(0x1ff6)).toBe(0xe6);
    expect(cart.currentBank).toBe(6);
  });

  it('DSPTR (high byte first), DSWRITE, fast fetch with increments, fast jump', () => {
    const rom = cdfjImage(RESET_F000);
    // bank 6 code bytes the bus will read: $F100: LDA #$00 / LDA #$01 / LDA #$01 / LDA #$24 / LDX #$00 / JMP $0001 / JMP $0002
    rom.set([0xa9, 0x00, 0xa9, 0x01, 0xa9, 0x01, 0xa9, 0x24, 0xa2, 0x00, 0x4c, 0x01, 0x00, 0x4c, 0x02, 0x00], 0x7100);
    const cart = new CdfCart(rom);
    const io = bus(cart);
    const ram32 = new Int32Array(cart.ram.buffer);
    io.write(0x1ff1, 0x01); // DSPTR high
    io.write(0x1ff1, 0x23); // DSPTR low -> 0x123
    io.write(0x1ff0, 0x77);
    io.write(0x1ff0, 0x78);
    expect([cart.ram[0x800 + 0x123], cart.ram[0x800 + 0x124]]).toEqual([0x77, 0x78]);
    expect(ram32[(QPTR >> 2) + 0x20] >>> 20).toBe(0x125);
    // stream 0 at 0x123 increment 1.0, stream 1 at 0x123 increment 0.5, JMP2 stream (0x22) at 0x124
    ram32[QPTR >> 2] = 0x123 << 20;
    ram32[(QPTR >> 2) + 1] = 0x123 << 20;
    ram32[(QPTR >> 2) + 0x22] = 0x123 << 20;
    ram32[QINC >> 2] = 0x100;
    ram32[(QINC >> 2) + 1] = 0x080;
    // fast fetch off: plain ROM
    expect([io.read(0x1100), io.read(0x1101)]).toEqual([0xa9, 0x00]);
    io.write(0x1ff2, 0x00); // SETMODE: fast fetch on, sample mode
    expect([io.read(0x1100), io.read(0x1101)]).toEqual([0xa9, 0x77]);
    expect([io.read(0x1100), io.read(0x1101)]).toEqual([0xa9, 0x78]);
    expect([io.read(0x1102), io.read(0x1103), io.read(0x1104), io.read(0x1105)]).toEqual([0xa9, 0x77, 0xa9, 0x77]);
    expect([io.read(0x1102), io.read(0x1103)]).toEqual([0xa9, 0x78]);
    expect([io.read(0x1106), io.read(0x1107)]).toEqual([0xa9, 0x24]); // operand >= $24: no fetch
    expect([io.read(0x1108), io.read(0x1109)]).toEqual([0xa2, 0x00]); // LDX # is not fast fetched by CDFJ
    // operand fetch must be the very next bus cycle
    io.read(0x1100); io.idle(); expect(io.read(0x1101)).toBe(0x00);
    // JMP $0001 -> stream JMP2: two bytes from 0x123/0x124
    expect([io.read(0x110a), io.read(0x110b), io.read(0x110c)]).toEqual([0x4c, 0x77, 0x78]);
    expect(ram32[(QPTR >> 2) + 0x22] >>> 20).toBe(0x125);
    expect([io.read(0x110d), io.read(0x110e), io.read(0x110f)]).toEqual([0x4c, 0x02, 0x00]); // $0002: no fast jump
    roundTrip(cart);
  });

  it('peek has no side effects; savestates restore RAM and registers', () => {
    const rom = cdfjImage(RESET_F000);
    rom.set([0xa9, 0x00], 0x7100);
    const cart = new CdfCart(rom);
    const io = bus(cart);
    io.write(0x1ff2, 0);
    const ram32 = new Int32Array(cart.ram.buffer);
    ram32[QPTR >> 2] = 5 << 20;
    ram32[QINC >> 2] = 0x100;
    cart.ram[0x805] = 0xab;
    cart.ram[0x806] = 0xcd;
    for (let i = 0; i < 5; i++) cart.peek(0x1101);
    const w = new StateWriter();
    cart.saveState(w);
    expect([io.read(0x1100), io.read(0x1101)]).toEqual([0xa9, 0xab]);
    expect([io.read(0x1100), io.read(0x1101)]).toEqual([0xa9, 0xcd]);
    cart.loadState(new StateReader(w.finish()));
    expect([io.read(0x1100), io.read(0x1101)]).toEqual([0xa9, 0xab]);
  });

  it('AMPLITUDE: digital samples (high nibble first) and 3 voice music', () => {
    const rom = cdfjImage(RESET_F000);
    rom.set([0xa9, 0x23], 0x7100);
    rom.set([0x5a, 0xc3], 0x7200); // sample bytes in flash at 0x7200
    const cart = new CdfCart(rom);
    const io = bus(cart);
    const ram32 = new Int32Array(cart.ram.buffer);
    ram32[0x1b0 >> 2] = 0x7200;
    io.write(0x1ff2, 0x00); // fast fetch, samples
    const amp = (): number => { io.read(0x1100); return io.read(0x1101); };
    expect(amp()).toBe(0x5);
    (cart as unknown as { counters: Uint32Array }).counters[0] = 1 << 20;
    expect(amp()).toBe(0xa);
    (cart as unknown as { counters: Uint32Array }).counters[0] = 1 << 21;
    expect(amp()).toBe(0xc);
    // music: three waveforms in display data, voice phases select samples via >> 27
    for (let i = 0; i < 32; i++) { cart.ram[0x800 + i] = i & 3; cart.ram[0x820 + i] = 4; cart.ram[0x840 + i] = i >> 3; }
    ram32[0x1b0 >> 2] = 0x40000800;
    ram32[(0x1b0 >> 2) + 1] = 0x40000820;
    ram32[(0x1b0 >> 2) + 2] = 0x40000840;
    io.write(0x1ff2, 0xf0);
    const c = (cart as unknown as { counters: Uint32Array }).counters;
    c[0] = 3 << 27; c[1] = 0; c[2] = 17 << 27;
    expect(amp()).toBe(3 + 4 + 2);
  });

  it('music phases advance at 20 kHz with SetNote frequencies', () => {
    const cart = new CdfCart(cdfjImage(RESET_F000));
    const s = cart as unknown as { counters: Uint32Array; freqs: Uint32Array };
    s.freqs[0] = 1000;
    bus(cart).idle(Math.round(HZ)); // one second
    expect(Math.abs(s.counters[0] / 1000 - 70e6 / 3501)).toBeLessThan(2);
  });

  it('CALLFN runs C code: driver calls, datastream setup, NOP sled and JMP back', () => {
    // ARM: push {lr}; r0 = DD base; r1 = DD[0] + DD[1]; DD[0x10] = r1; pointer of stream 0 = 0x10, inc 1.0;
    //      setNote(1, 0x1234) and getWavePtr(1) -> DD[0x11]; pop {r0}; bx r0
    const thumb: (number | [number, number])[] = [
      T.push(0, true),
      T.ldrpc(0, 9), // 0x40000800
      T.ldrb(1, 0, 0), T.ldrb(2, 0, 1), T.addr(1, 1, 2), T.strb(1, 0, 16),
      T.ldrpc(3, 8), // 0x40000098
      T.mov(4, 0x10), T.lsl(4, 4, 20), T.str(4, 3, 0),
      T.ldrpc(3, 7), // 0x40000124
      T.mov(4, 1), T.lsl(4, 4, 8), T.str(4, 3, 0),
      T.mov(2, 1), T.ldrpc(3, 6), T.ldrpc(4, 7), T.hi(2, 14, 15), T.bx(4), // setNote(1, 0x1234)
      T.mov(2, 1), T.mov(4, 0x75), T.lsl(4, 4, 4), T.addi(4, 9), T.hi(2, 14, 15), T.bx(4), // getWavePtr(1)
      T.strb(2, 0, 17),
      T.pop(1), T.bx(0),
    ];
    // literal pool after 27 halfwords at 0x808 -> code ends at 0x83e; pool at 0x840
    const rom = cdfjImage(`
        org $F000
start:  ldx #$FF
        txs
        ldx #$00
        stx $1FF2      ; SETMODE: fast fetch on
        stx $1FF1
        stx $1FF1      ; DSPTR = 0
        ldx #$40
        stx $1FF0
        ldx #$05
        stx $1FF0      ; DD[0] = $40, DD[1] = $05
        lda #$A0      ; >= $24: not fast fetched
        ldy #$22
        ldx #$FF
        stx $1FF3      ; CALLFN
        sta $80
        sty $81
        stx $82
        lda #$00       ; DS0DATA
        sta $83
        lda #$00
        sta $84
.hang:  jmp .hang
${RESET_F000}`, thumb);
    const pool = 0x808 + thumb.flat().length * 2;
    expect(pool).toBe(0x840);
    put32(rom, 0x840, 0x40000800);
    put32(rom, 0x844, 0x40000098);
    put32(rom, 0x848, 0x40000124);
    put32(rom, 0x84c, 0x1234);
    put32(rom, 0x850, 0x751);
    // fix the ldr offsets: (pc & ~3) + imm*4 must hit the pool
    const fixLdr = (index: number, target: number): void => {
      const at = 0x808 + index * 2;
      const imm = (target - ((at + 4) & ~3)) >> 2;
      rom[at] = imm;
    };
    fixLdr(1, 0x840); fixLdr(6, 0x844); fixLdr(10, 0x848); fixLdr(15, 0x84c); fixLdr(16, 0x850);
    const cart = new CdfCart(rom);
    const c = consoleWith(cart);
    const s = cart as unknown as { freqs: Uint32Array };
    let callCycle = -1;
    let resumeCycle = -1;
    const write = c.write.bind(c);
    c.write = (addr: number, v: number) => {
      if ((addr & 0x1fff) === 0x1ff3) callCycle = c.cycles;
      if ((addr & 0x1fff) === 0x80 && resumeCycle < 0) resumeCycle = c.cycles;
      write(addr, v);
    };
    for (let i = 0; i < 3000; i++) c.stepCycle();
    expect(s.freqs[1]).toBe(0x1234);
    expect(cart.ram[0x810]).toBe(0x45);
    expect(cart.ram[0x811]).toBe(0); // GetWavePtr of a silent voice (counter 0)
    expect([...c.riot.ram.subarray(0, 5)]).toEqual([0xa0, 0x22, 0xff, 0x45, 0x00]);
    // NOP sled lasted about the ARM time
    const expected = cart.lastArmCycles * HZ / 70e6;
    const sled = resumeCycle - callCycle;
    expect(sled).toBeGreaterThanOrEqual(Math.floor(expected));
    expect(sled).toBeLessThan(expected + 20);
    expect(c.cpu.pc & 0x1fff).toBeGreaterThan(0x1000);
  });

  it('CALLFN $FE injects LDX #amp / STX AUDV0 while the ARM runs (X is clobbered)', () => {
    // ARM: busy loop of 20000 iterations (~1 ms)
    const thumb = [T.ldrpc(0, 1), T.subi(0, 1), T.bcc(1, -3), T.bxlr, 20000 & 0xffff, 20000 >> 16];
    const rom = cdfjImage(`
        org $F000
start:  ldx #$FF
        txs
        ldx #$0F
        stx $1FF2      ; fast fetch off, music
        ldx #$FE
        stx $1FF3
        stx $80
.hang:  jmp .hang
${RESET_F000}`, thumb);
    const cart = new CdfCart(rom);
    const c = consoleWith(cart);
    let audv0Writes = 0;
    const write = c.write.bind(c);
    c.write = (addr: number, v: number) => { if ((addr & 0x1fff) === 0x19) audv0Writes++; write(addr, v); };
    for (let i = 0; i < 4000; i++) c.stepCycle();
    expect(cart.lastArmInstructions).toBeGreaterThan(40000);
    expect(audv0Writes).toBeGreaterThan(10); // ~20 kHz for ~1 ms
    expect(c.riot.ram[0]).not.toBe(0xfe);
  });

  it('CDF1 uses its own register offsets and a single jump stream', () => {
    const rom = cdfjImage(RESET_F000, [T.bxlr], 'CDF1');
    rom.set([0xa9, 0x00, 0xa9, 0x22, 0x4c, 0x00, 0x00, 0x4c, 0x01, 0x00], 0x7100);
    const cart = new CdfCart(rom);
    expect(cart.version).toBe('CDF1');
    const io = bus(cart);
    const ram32 = new Int32Array(cart.ram.buffer);
    ram32[0xa0 >> 2] = 7 << 20;
    ram32[0x128 >> 2] = 0x100;
    ram32[(0xa0 >> 2) + 0x21] = 7 << 20;
    cart.ram[0x807] = 0x99;
    cart.ram[0x808] = 0x98;
    io.write(0x1ff2, 0x0f0 & 0xf0);
    expect([io.read(0x1100), io.read(0x1101)]).toEqual([0xa9, 0x99]);
    expect([io.read(0x1104), io.read(0x1105), io.read(0x1106)]).toEqual([0x4c, 0x99, 0x98]);
    expect([io.read(0x1107), io.read(0x1108), io.read(0x1109)]).toEqual([0x4c, 0x01, 0x00]);
  });
});

describe('CDFJ+ cartridge logic', () => {
  it('16.16 pointers, fast fetch offset and LDX/LDY, latched amplitude, banks from $0800', () => {
    const rom = cdfjPlusImage(RESET_F000, [T.bxlr], 0xa2, 0xa0, 200);
    rom.set([0xa9, 200, 0xa2, 201, 0xa0, 200 + 0x23, 0xa9, 5, 0xa9, 199], 0x800 + 0x100);
    for (let b = 0; b < 7; b++) rom[0x800 + b * 0x1000 + 0x123] = 0x30 + b;
    const cart = new CdfCart(rom);
    expect(cart.version).toBe('CDFJ+');
    const io = bus(cart);
    expect(cart.currentBank).toBe(0);
    const ram32 = new Int32Array(cart.ram.buffer);
    io.write(0x1ff1, 0x12);
    io.write(0x1ff1, 0x34); // 16 bit DSPTR -> 0x1234
    io.write(0x1ff0, 0x66);
    expect(cart.ram[(0x800 + 0x1234) & 0x1fff]).toBe(0x66);
    ram32[0x098 >> 2] = 0x10 << 16;
    ram32[(0x098 >> 2) + 1] = 0x11 << 16;
    ram32[0x124 >> 2] = 0x100;
    ram32[(0x124 >> 2) + 1] = 0x200;
    cart.ram.set([1, 2, 3, 4], 0x810);
    io.write(0x1ff2, 0x00);
    expect([io.read(0x1100), io.read(0x1101)]).toEqual([0xa9, 1]);
    expect([io.read(0x1102), io.read(0x1103)]).toEqual([0xa2, 2]);
    expect([io.read(0x1102), io.read(0x1103)]).toEqual([0xa2, 4]); // increment 2.0
    expect([io.read(0x1108), io.read(0x1109)]).toEqual([0xa9, 199]); // below the offset
    expect([io.read(0x1106), io.read(0x1107)]).toEqual([0xa9, 5]);
    // AMPLITUDE delivers the value computed at the previous read
    ram32[0x1b0 >> 2] = 0x40000900;
    cart.ram[0x900] = 0x9c;
    cart.ram[0x1bc] = 0x07;
    expect([io.read(0x1104), io.read(0x1105)]).toEqual([0xa0, 0x07]);
    expect(cart.ram[0x1bc]).toBe(0x9); // high nibble of 0x9c, unmasked path
    // banks: $1FF4-$1FFA = 0-6, $1FFB = 0
    expect(io.read(0x1ff9) & 0).toBe(0);
    expect(cart.currentBank).toBe(5);
    expect(io.read(0x1123)).toBe(0x35);
    io.read(0x1ffb);
    expect(cart.currentBank).toBe(0);
  });

  it('LDX/LDY fast fetch is off when the driver bytes say $A9', () => {
    const rom = cdfjPlusImage(RESET_F000, [T.bxlr], 0xa9, 0xa9, 0);
    rom.set([0xa2, 0x00], 0x900);
    const cart = new CdfCart(rom);
    const io = bus(cart);
    new Int32Array(cart.ram.buffer)[0x098 >> 2] = 0;
    cart.ram[0x800] = 0x42;
    io.write(0x1ff2, 0);
    expect([io.read(0x1100), io.read(0x1101)]).toEqual([0xa2, 0x00]);
  });

  it('calls Thumb C code through the vector at $17F8 and sizes RAM by ROM size', () => {
    // C: DD[0] = 0x5A; ldr r0, [pc, #4] at 0x6000 -> 0x6008
    const rom = cdfjPlusImage(`
        org $F000
start:  ldx #$FF
        stx $1FF3
        lda #$00
.hang:  jmp .hang
${RESET_F000}`, [T.ldrpc(0, 1), T.mov(1, 0x5a), T.strb(1, 0, 0), T.bxlr, 0x0800, 0x4000], 0xa2, 0xa0, 0, 0x20000);
    const cart = new CdfCart(rom);
    expect(cart.ram.length).toBe(16384);
    const c = consoleWith(cart);
    for (let i = 0; i < 500; i++) c.stepCycle();
    expect(cart.ram[0x800]).toBe(0x5a);
  });
});

// =====================================================================================
// DPC+
// =====================================================================================

function dpcImage(src: string, thumb: (number | [number, number])[] = [T.bxlr]): Uint8Array {
  const rom = new Uint8Array(0x8000);
  put32(rom, 0x31c, 0x2b435044);
  rom[0x320] = 3;
  put32(rom, 0x32c, 0x40000c00);
  put32(rom, 0x330, 0x40000c00);
  put32(rom, 0x334, 0x40000c00);
  ascii(rom, 0xbf0, 'DPC+');
  put32(rom, 0xc00, 0xe28f0001);
  put32(rom, 0xc04, 0xe12fff10);
  put16(rom, 0xc08, thumb);
  placeAsm(rom, 0x5c00, src); // bank 5
  return rom;
}

describe('DPC+ cartridge logic', () => {
  const DD = 0xc00;

  it('data fetchers, PUSH/WRITE, windowed reads and flags', () => {
    const rom = dpcImage(RESET_F000);
    for (let i = 0; i < 16; i++) rom[0x6c00 + 0x100 + i] = 0x40 + i;
    const cart = new DpcPlusCart(rom);
    const io = bus(cart);
    expect(cart.currentBank).toBe(5);
    io.write(0x1050, 0x00); io.write(0x1068, 0x01); // DF0 -> 0x100
    expect([io.read(0x1008), io.read(0x1008), io.read(0x1008)]).toEqual([0x40, 0x41, 0x42]);
    io.write(0x1078, 0x99); // WRITE at 0x103, then 0x104
    expect(cart.ram[DD + 0x103]).toBe(0x99);
    io.write(0x1060, 0x77); // PUSH: back to 0x103
    expect(cart.ram[DD + 0x103]).toBe(0x77);
    expect(io.read(0x1008)).toBe(0x77);
    // window: TOP = 0x04 (start-1), BOTTOM = 0x08 (start+height) for data at 0x105..0x107
    io.write(0x1051, 0x04); io.write(0x1069, 0x01);
    io.write(0x1041, 0x04); io.write(0x1049, 0x08);
    const got: number[] = [];
    const flags: number[] = [];
    for (let i = 0; i < 6; i++) { flags.push(io.read(0x1021)); got.push(io.read(0x1011)); }
    expect(flags).toEqual([0, 0xff, 0xff, 0xff, 0, 0]);
    expect(got).toEqual([0, 0x45, 0x46, 0x47, 0, 0]);
    // a store to a read register fires the read side effect
    io.write(0x1050, 0x00); io.write(0x1068, 0x01);
    io.write(0x1008, 0);
    expect(io.read(0x1008)).toBe(0x41);
    // peek is side-effect free
    expect([cart.peek(0x1008), cart.peek(0x1008)]).toEqual([0x42, 0x42]);
    expect(io.read(0x1008)).toBe(0x42);
  });

  it('fractional fetchers: FRACINC clears the fraction, 255 primes as documented', () => {
    const rom = dpcImage(RESET_F000);
    for (let i = 0; i < 8; i++) rom[0x6c00 + 0x200 + i] = i;
    const cart = new DpcPlusCart(rom);
    const io = bus(cart);
    io.write(0x1028, 0x00); io.write(0x1030, 0x02); io.write(0x1038, 64); // every 4th read
    const a: number[] = [];
    for (let i = 0; i < 9; i++) a.push(io.read(0x1018));
    expect(a).toEqual([0, 0, 0, 0, 1, 1, 1, 1, 2]);
    io.write(0x1028, 0x00); io.write(0x1030, 0x02); io.write(0x1038, 255);
    const b: number[] = [];
    for (let i = 0; i < 5; i++) b.push(io.read(0x1018));
    expect(b).toEqual([0, 0, 1, 2, 3]); // first value read twice
  });

  it('random generator: NEXT/PRIOR are inverse; RRESET and RWRITE', () => {
    const cart = new DpcPlusCart(dpcImage(RESET_F000));
    const io = bus(cart);
    // independent model: 32 bit rotate right by 11, xor 0x10adab1e if bit 31 of the result is set
    let x = 0x2b435044;
    const seq: number[] = [];
    for (let i = 0; i < 20; i++) {
      x = ((x >>> 11) | (x << 21)) >>> 0;
      if (x & 0x80000000) x = (x ^ 0x10adab1e) >>> 0;
      seq.push(x & 0xff);
      expect(io.read(0x1000)).toBe(x & 0xff);
    }
    expect([io.read(0x1002), io.read(0x1003), io.read(0x1004)]).toEqual([(x >>> 8) & 0xff, (x >>> 16) & 0xff, x >>> 24]);
    for (let i = 18; i >= 0; i--) expect(io.read(0x1001)).toBe(seq[i]);
    io.write(0x1070, 0);
    io.write(0x1071, 0x32); io.write(0x1072, 0x36); io.write(0x1073, 0x30); io.write(0x1074, 0x30);
    expect(new Int32Array(cart.ram.buffer)[0x31c >> 2] >>> 0).toBe(0x30303632);
  });

  it('fast fetch: LDA # with operand < $28 reads the register; FASTFETCH gates it', () => {
    const rom = dpcImage(RESET_F000);
    rom.set([0xa9, 0x08, 0xa9, 0x28, 0xa2, 0x08], 0x5c00 + 0x300);
    rom[0x6c00] = 0xde; rom[0x6c01] = 0xad;
    const cart = new DpcPlusCart(rom);
    const io = bus(cart);
    expect([io.read(0x1300), io.read(0x1301)]).toEqual([0xa9, 0x08]);
    io.write(0x1058, 0);
    expect([io.read(0x1300), io.read(0x1301)]).toEqual([0xa9, 0xde]);
    expect([io.read(0x1300), io.read(0x1301)]).toEqual([0xa9, 0xad]);
    expect([io.read(0x1302), io.read(0x1303)]).toEqual([0xa9, 0x28]);
    expect([io.read(0x1304), io.read(0x1305)]).toEqual([0xa2, 0x08]);
  });

  it('CALLFUNCTION 0-2 with the parameter queue; banks $1FF6-$1FFB', () => {
    const rom = dpcImage(RESET_F000);
    // ROM data at bank 2 offset 0x400: 6507 address hi:lo such that (addr + 0xC00) & 0x7FFF = 0x2C00+0x400
    rom.set([1, 2, 3, 4, 5], 0x3000);
    const cart = new DpcPlusCart(rom);
    const io = bus(cart);
    const params = (...p: number[]): void => p.forEach((v) => io.write(0x1059, v));
    const feeding = (): boolean => (cart as unknown as { feeding: boolean }).feeding;
    let pc = 0x1400;
    const drain = (): void => { for (let n = 0; n < 200 && feeding(); n++) io.read(pc++); };
    io.write(0x1052, 0x10); io.write(0x106a, 0x00); // DF2 -> 0x010
    params(0x00, 0x24, 2, 5); // src 0x2400 + 0xC00 = 0x3000
    io.write(0x105a, 1);
    drain();
    expect([...cart.ram.subarray(DD + 0x10, DD + 0x16)]).toEqual([1, 2, 3, 4, 5, 0]);
    params(0xee, 0, 2, 3);
    io.write(0x105a, 2);
    drain();
    expect([...cart.ram.subarray(DD + 0x10, DD + 0x14)]).toEqual([0xee, 0xee, 0xee, 4]);
    expect(cart.ram[0x320]).toBe(3);
    params(9);
    io.write(0x105a, 0);
    drain();
    expect(cart.ram[0x320]).toBe(3);
    // count 0 still writes one byte
    params(0x77, 0, 2, 0);
    io.write(0x105a, 2);
    expect([cart.ram[DD + 0x10], cart.ram[DD + 0x11]]).toEqual([0x77, 0xee]);
    // NOP sled then JMP back: feed bytes until the cart stops feeding
    expect(io.read(0x1234)).toBe(0xea);
    let n = 0;
    while (n < 100 && feeding()) { io.read(0x1235 + n); n++; }
    expect(n).toBeLessThan(100);
    // banks
    io.read(0x1ff6);
    expect(cart.currentBank).toBe(0);
    io.write(0x1ffb, 0);
    expect(cart.currentBank).toBe(5);
    roundTrip(cart);
  });

  it('NOTE, WAVEFORM and AMPLITUDE', () => {
    const rom = dpcImage(RESET_F000);
    put32(rom, 0x7c00 + 4 * 10, 0x01000000);
    for (let i = 0; i < 32; i++) rom[0x6c00 + 0x40 + i] = i < 16 ? 1 : 3;
    const cart = new DpcPlusCart(rom);
    const io = bus(cart);
    io.write(0x105d, 2); io.write(0x105e, 2); io.write(0x105f, 2); // waveform at DD 0x40
    io.write(0x1075, 10);
    expect((cart as unknown as { freqs: Uint32Array }).freqs[0]).toBe(0x01000000);
    expect(io.read(0x1005)).toBe(3);
    const c = (cart as unknown as { counters: Uint32Array }).counters;
    c[0] = 18 << 27; // waveform index 18 -> 3
    expect(io.read(0x1005)).toBe(5);
    c[0] = 0;
    io.idle(Math.round(HZ / 100));
    expect(c[0] % 0x01000000).toBe(0);
    expect(Math.abs(c[0] / 0x01000000 - 70e6 / 3501 / 100)).toBeLessThan(2);
  });

  it('CALLFUNCTION 255 runs the C code via the ARM booter at $0C00', () => {
    // C: queue[0x80] = queue[0x81] * 3 ; return
    const thumb = [T.ldrpc(0, 2), T.ldrb(1, 0, 1), T.mov(2, 3), T.alu(ALU.MUL, 1, 2), T.strb(1, 0, 0), T.bxlr, 0x0c80, 0x4000];
    const rom = dpcImage(`
        org $F100     ; $F000-$F07F are the DPC+ registers
start:  ldx #$FF
        txs
        lda #$80
        sta $1050
        lda #$00
        sta $1068
        lda #$00
        sta $1078   ; DF0WRITE -> queue[0x80] = 0
        lda #14
        sta $1078   ; queue[0x81] = 14
        lda #$FF
        sta $105A
        lda #$80
        sta $1050
        lda #$00
        sta $1068
        lda $1008
        sta $80
.hang:  jmp .hang
        org $FFFC
        .word $F100
        .word $F100`, thumb);
    // ldr r0, [pc, #8] at 0xC08 -> (0xC0C & ~3) + 8 = 0xC14
    expect(0xc08 + 6 * 2).toBe(0xc14);
    const cart = new DpcPlusCart(rom);
    const c = consoleWith(cart);
    for (let i = 0; i < 600; i++) c.stepCycle();
    expect(cart.ram[DD + 0x80]).toBe(42);
    expect(c.riot.ram[0]).toBe(42);
  });
});

// =====================================================================================
// Real ROMs (freely offered homebrew, tests/external/arm, not in the repository)
// =====================================================================================

describe('real ARM ROMs', () => {
  const files = Object.keys(ARM_ROMS);
  it.skipIf(files.length === 0)('run with a stable line count, draw a picture and keep savestates deterministic', () => {
    for (const f of files) {
      const rom = bytesOf(ARM_ROMS[f]);
      const type = detectArmCart(rom);
      expect([f, type]).not.toEqual([f, null]);
      const cart = createArmCart(type!, rom);
      const c = consoleWith(cart);
      for (let i = 0; i < 90; i++) c.runFrame();
      c.input.reset = true;
      for (let i = 0; i < 10; i++) c.runFrame();
      c.input.reset = false;
      c.input.joystick[0].right = true;
      const lines = new Set<number>();
      const t0 = performance.now();
      for (let i = 0; i < 120; i++) { c.runFrame(); lines.add(c.frame.lines); }
      const ms = (performance.now() - t0) / 120;
      console.log(`${f}: ${type}, lines ${[...lines].join('/')}, ${ms.toFixed(2)} ms/frame, last ARM call ${(cart as unknown as { lastArmInstructions: number }).lastArmInstructions} instructions`);
      expect(lines.size).toBe(1);
      const colours = new Set(c.frame.pixels.subarray(0, 160 * c.frame.lines));
      expect(colours.size).toBeGreaterThan(2);
      const state = c.saveState();
      for (let i = 0; i < 5; i++) c.runFrame();
      const a = c.frame.pixels.slice();
      c.loadState(state);
      for (let i = 0; i < 5; i++) c.runFrame();
      expect(c.frame.pixels).toEqual(a);
    }
  });
});

void word;
