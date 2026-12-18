import { describe, expect, it } from 'vitest';
import { Console, detectRegion } from '../src/core/console';
import { LINE_PIXELS } from '../src/core/types';
import { assemble } from '../src/tools/asm';
import demoSource from '../demo/demo.asm?raw';

/** Wraps a per-line body in a full frame. The body runs 192 times, each starting right after WSYNC. */
function kernelRom(setup: string, body: string, opts: { vblank?: number; visible?: number; overscan?: number; after?: string } = {}): Uint8Array {
  const { vblank = 37, visible = 192, overscan = 30, after = '' } = opts;
  return assemble(`
        org $F000
start:  sei
        cld
        ldx #$FF
        txs
frame:  lda #2
        sta VBLANK
        sta VSYNC
        sta WSYNC
        sta WSYNC
        sta WSYNC
        lda #0
        sta VSYNC
        ldx #${vblank - 2}
.vb:    sta WSYNC
        dex
        bne .vb
        ${setup}
        sta WSYNC
        sta HMOVE
        sta WSYNC
        lda #0
        sta VBLANK
        ldx #${visible}
.vis:   sta WSYNC
        ${body}
        dex
        beq .end
        jmp .vis
.end:   sta WSYNC
        lda #2
        sta VBLANK
        ldx #${overscan - 1}
.os:    sta WSYNC
        dex
        bne .os
        jmp frame
        ${after}
        org $FFFC
        .word start
        .word start`);
}

const POS = `
PosObject: sec
        sta WSYNC
.div:   sbc #15
        bcs .div
        eor #7
        asl
        asl
        asl
        asl
        sta.w HMP0,x
        sta RESP0,x
        rts`;

const run = (c: Console, frames: number) => { for (let i = 0; i < frames; i++) c.runFrame(); };
const row = (c: Console, y: number) => Array.from(c.frame.pixels.subarray(y * LINE_PIXELS, (y + 1) * LINE_PIXELS));
const changes = (r: number[]) => r.flatMap((v, i) => (i > 0 && v !== r[i - 1] ? [i] : []));

describe('whole machine', () => {
  it('COLUBK writes become visible at pixel 3C-68', () => {
    for (let nops = 8; nops <= 24; nops++) {
      const c = new Console(kernelRom('', `lda #$0E\n sta COLUBK\n ${'nop\n'.repeat(nops)} lda #$44\n sta COLUBK`));
      run(c, 4);
      const cycle = 5 + nops * 2 + 5;
      const r = row(c, 100);
      const x = 3 * cycle - 68;
      expect(changes(r), `cycle ${cycle}`).toEqual(x > 0 && x < 160 ? [x] : []);
    }
  });

  it('the classic divide-by-15 routine positions every object at every pixel', () => {
    for (let a = 0; a < 160; a++) {
      const c = new Console(kernelRom(
        `lda #$0E\n sta COLUP0\n sta COLUPF\n lda #0\n sta COLUBK\n lda #${a}\n ldx #0\n jsr PosObject\n lda #${a}\n ldx #4\n jsr PosObject`,
        'lda #$80\n sta GRP0\n lda #0\n sta ENABL', { vblank: 37, after: POS }));
      run(c, 4);
      const lit = row(c, 120).flatMap((v, i) => (v ? [i] : []));
      expect(lit, `player ${a}`).toEqual([a]);
    }
    for (const a of [0, 1, 14, 15, 80, 81, 159]) {
      const c = new Console(kernelRom(
        `lda #$0E\n sta COLUPF\n lda #0\n sta COLUBK\n lda #${a}\n ldx #4\n jsr PosObject`,
        'lda #2\n sta ENABL', { after: POS }));
      run(c, 4);
      const lit = row(c, 120).flatMap((v, i) => (v ? [i] : []));
      expect(lit, `ball ${a}`).toEqual([(a + 159) % 160]);
    }
  });

  it('HMOVE after WSYNC blanks exactly the first 8 pixels', () => {
    const c = new Console(kernelRom('', 'sta HMOVE\n lda #$0E\n sta COLUBK'));
    run(c, 4);
    const r = row(c, 100);
    expect(r.slice(0, 8)).toEqual(Array(8).fill(0));
    expect(r.slice(8)).toEqual(Array(152).fill(0x0e));
  });

  it('INC WSYNC and STA WSYNC both release the CPU at the line start', () => {
    for (const op of ['sta WSYNC', 'inc WSYNC']) {
      const c = new Console(kernelRom('', `lda #0\n sta COLUBK\n ${op}\n ${'nop\n'.repeat(15)} lda #$44\n sta COLUBK`));
      run(c, 4);
      const starts = [100, 101, 102].map((y) => changes(row(c, y)));
      expect(starts.some((s) => s.length === 1 && s[0] === 3 * 35 - 68), op).toBe(true);
    }
  });

  it('a line of 73 cycles plus STA WSYNC loses no line, one more cycle does', () => {
    // .vis loop: STA WSYNC 3, DEX 2, BEQ 2, JMP 3 -> 66 free cycles.
    const lines = (body: string) => {
      const c = new Console(kernelRom('', body));
      run(c, 5);
      return c.frame.lines;
    };
    expect(lines('nop\n'.repeat(33))).toBe(262);
    expect(lines('nop\n'.repeat(32) + 'lda $80')).not.toBe(262);
  });

  it('the RIOT timer measures CPU cycles', () => {
    // STA TIM1T (n), then LDA INTIM whose read happens 4 cycles after the write.
    const c = new Console(assemble(`
        org $F000
start:  ldx #$FF
        txs
        lda #100
        sta TIM1T
        lda INTIM
        sta $80
.loop:  jmp .loop
        org $FFFC
        .word start
        .word start`));
    for (let i = 0; i < 200; i++) c.stepCycle();
    expect(c.riot.ram[0]).toBe(100 - 4);
  });

  it('detects NTSC and PAL by line count', () => {
    const body = 'lda #$0E\n sta COLUBK';
    const ntsc = kernelRom('', body);
    const pal = kernelRom('', body, { vblank: 45, visible: 228, overscan: 36 });
    const c = new Console(ntsc);
    run(c, 5);
    expect(c.frame.lines).toBe(262);
    const p = new Console(pal);
    run(p, 5);
    expect(p.frame.lines).toBe(312);
    expect(detectRegion(ntsc)).toBe('NTSC');
    expect(detectRegion(pal)).toBe('PAL');
  });

  it('reports the address of the instruction in progress at any cycle', () => {
    const c = new Console(assemble(demoSource));
    run(c, 2);
    while (!c.cpu.atInstructionStart) c.stepCycle();
    for (let i = 0; i < 500; i++) {
      const start = c.cpu.pc;
      do {
        expect(c.cpu.instructionAddress).toBe(start);
        c.stepCycle();
      } while (!c.cpu.atInstructionStart);
    }
  });

  it('stops at breakpoints and continues from them', () => {
    const c = new Console(assemble(demoSource));
    run(c, 3);
    c.breakpoints.add(0x1000 | (assembleLabel('collide') & 0xfff));
    expect(c.runFrame()).toBe('breakpoint');
    const first = c.cycles;
    let result = c.runFrame();
    while (result === 'frame') result = c.runFrame();
    expect(c.cycles - first).toBe(262 * 76);
  });
});

/** Finds a label address by assembling the demo with the label stored in an unused vector. */
function assembleLabel(name: string): number {
  const rom = assemble(demoSource.replace(/org \$FFFC/, `org $FFFA\n .word ${name}`));
  return rom[0xffa] | (rom[0xffb] << 8);
}

describe('demo game', () => {
  const rom = assemble(demoSource);

  it('has a stable 262 line frame, also while moving', () => {
    const c = new Console(rom);
    run(c, 3);
    for (let i = 0; i < 600; i++) {
      const j = c.input.joystick[0];
      j.right = i % 200 < 90; j.left = i % 200 > 110; j.up = i % 130 < 60; j.down = i % 130 > 70; j.fire = i % 50 < 25;
      c.runFrame();
      expect(c.frame.lines).toBe(262);
    }
    expect(c.cpu.jammed).toBe(false);
  });

  it('draws the ship and moves it with the joystick', () => {
    const c = new Console(rom);
    run(c, 5);
    const left = () => {
      for (let y = 0; y < c.frame.lines; y++) {
        const x = row(c, y).indexOf(0x48);
        if (x >= 0) return { x, y };
      }
      throw new Error('ship not found');
    };
    const a = left();
    expect(a.x).toBe(75);
    c.input.joystick[0].right = true;
    run(c, 2); // the game samples the stick in the line where the previous frame ends
    const b = left();
    expect(b.x).toBeGreaterThan(a.x);
    run(c, 10);
    expect(left().x - b.x).toBe(10);
  });

  it('continues bit-identically from a savestate taken at any colour clock', () => {
    const a = new Console(rom);
    run(a, 20);
    for (let i = 0; i < 12345; i++) a.stepColorClock();
    const state = a.saveState();
    const b = new Console(rom);
    b.loadState(state);
    expect(b.saveState()).toEqual(state);
    for (let f = 0; f < 30; f++) {
      a.runFrame();
      b.runFrame();
      expect(b.frame.lines).toBe(a.frame.lines);
      expect(a.frame.pixels.every((v, k) => v === b.frame.pixels[k])).toBe(true);
    }
  });

  it('rejects foreign states and stays usable', () => {
    const c = new Console(rom);
    run(c, 3);
    const before = c.saveState();
    const other = rom.slice();
    other[0x800] ^= 1;
    expect(() => c.loadState(new Console(other).saveState())).toThrow();
    expect(() => c.loadState(before.slice(0, before.length - 5))).toThrow();
    expect(c.saveState()).toEqual(before);
  });

  it('runs well above real time', () => {
    const c = new Console(rom);
    run(c, 60);
    const t = performance.now();
    run(c, 600);
    const fps = 600 / ((performance.now() - t) / 1000);
    console.log(`demo: ${fps.toFixed(0)} fps`);
    expect(fps).toBeGreaterThan(60);
  });
});

describe('controllers and TIA revision through Console', () => {
  it('passes tiaRevision to the TIA, switchable live', () => {
    const c = new Console(assemble(demoSource), { tiaRevision: 'indy500' });
    expect(c.tia.revision).toBe('indy500');
    c.runFrame();
    c.tia.revision = 'standard';
    c.runFrame();
    expect(c.tia.revision).toBe('standard');
  });

  it('a program scanning the keypad sees the pressed key; state survives a savestate', () => {
    // Row 1 (keys 4 5 6) of the left port driven low; the result of INPT1 (middle column) to RAM.
    const rom = assemble(`
        org $F000
start:  lda #$F0
        sta SWACNT
        lda #$DF
        sta SWCHA
        ldx #0
.wait:  dex
        bne .wait
        lda INPT1
        sta $80
        lda INPT4
        sta $81
        jmp start
        org $FFFC
        .word start
        .word start
`);
    const c = new Console(rom);
    c.input.controller[0] = 'keypad';
    c.input.keypad[0][4] = true; // '5': row 1, middle column
    for (let i = 0; i < 2; i++) c.runFrame();
    expect(c.riot.ram[0] & 0x80).toBe(0);
    expect(c.riot.ram[1] & 0x80).toBe(0x80);
    const s = c.saveState();
    const d = new Console(rom);
    d.input.controller[0] = 'keypad';
    d.input.keypad[0][4] = true;
    d.loadState(s);
    expect(d.saveState()).toEqual(s);
    c.input.keypad[0][4] = false;
    c.runFrame();
    expect(c.riot.ram[0] & 0x80).toBe(0x80);
  });
});
