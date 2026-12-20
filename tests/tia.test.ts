import { describe, expect, it } from 'vitest';
import { Tia } from '../src/core/tia';
import { createInputState, MAX_LINES, StateReader, StateWriter, type InputState } from '../src/core/types';

// Register addresses
const VSYNC = 0x00, VBLANK = 0x01, WSYNC = 0x02, RSYNC = 0x03, NUSIZ0 = 0x04, NUSIZ1 = 0x05;
const COLUP0 = 0x06, COLUP1 = 0x07, COLUPF = 0x08, COLUBK = 0x09, CTRLPF = 0x0a;
const REFP0 = 0x0b, PF0 = 0x0d, PF1 = 0x0e, PF2 = 0x0f;
const RESP0 = 0x10, RESP1 = 0x11, RESM0 = 0x12, RESM1 = 0x13, RESBL = 0x14;
const GRP0 = 0x1b, GRP1 = 0x1c, ENAM0 = 0x1d, ENAM1 = 0x1e, ENABL = 0x1f;
const HMP0 = 0x20, HMP1 = 0x21, HMM0 = 0x22, HMM1 = 0x23, HMBL = 0x24;
const VDELP0 = 0x25, VDELBL = 0x27, RESMP0 = 0x28, HMOVE = 0x2a, HMCLR = 0x2b, CXCLR = 0x2c;

const AUDC_0 = 0x15, AUDV_0 = 0x19;
const C0 = 0x1e, C1 = 0x3e, CPF = 0x5e, CBK = 0x7e;

function make(input: InputState = createInputState()): Tia {
  return new Tia(input);
}

function runTo(t: Tia, h: number): void {
  let n = 0;
  while (t.hpos !== h) {
    t.clock();
    if (++n > 1000) throw new Error('runTo');
  }
}

/** Runs to the start of the next line (always crosses a line boundary). */
function nextLine(t: Tia): void {
  do t.clock(); while (t.hpos !== 0);
}

/** Write completing at CPU cycle `cycle` of the current line (0..76). */
function wr(t: Tia, cycle: number, addr: number, value: number): void {
  const h = cycle * 3;
  if (h >= 228) nextLine(t);
  else {
    if (t.hpos > h) throw new Error(`cycle ${cycle} already passed (hpos ${t.hpos})`);
    runTo(t, h);
  }
  t.write(addr, value);
}

/** Finishes the current line and returns its 160 pixels. */
function finishLine(t: Tia): Uint8Array {
  const row = t.scanline;
  const cur = t.current;
  nextLine(t);
  return cur.pixels.slice(row * 160, row * 160 + 160);
}

function runLines(t: Tia, n: number): void {
  for (let i = 0; i < n; i++) nextLine(t);
}

function firstOf(line: Uint8Array, color: number): number {
  return line.indexOf(color);
}

/** Start pixels of runs of `color`. */
function runsOf(line: Uint8Array, color: number): number[] {
  const r: number[] = [];
  for (let x = 0; x < 160; x++) if (line[x] === color && (x === 0 || line[x - 1] !== color)) r.push(x);
  return r;
}

function countOf(line: Uint8Array, color: number): number {
  let n = 0;
  for (const p of line) if (p === color) n++;
  return n;
}

const mod160 = (x: number) => ((x % 160) + 160) % 160;
const signedHm = (v: number) => (v < 8 ? v : v - 16);

describe('TIA object positions', () => {
  const visibleCycles = [23, 24, 25, 30, 40, 50, 60, 70, 73, 74, 75];
  const hblankCycles = [0, 3, 10, 20, 22];

  it.each(visibleCycles)('RESP0 at cycle %i in the visible area', (c) => {
    const t = make();
    t.write(COLUP0, C0); t.write(GRP0, 0x80);
    wr(t, c, RESP0, 0);
    finishLine(t);
    finishLine(t);
    expect(firstOf(finishLine(t), C0)).toBe(mod160(3 * c - 68 + 5));
  });

  it.each(hblankCycles)('RESP0 at cycle %i in HBLANK -> pixel 3', (c) => {
    const t = make();
    t.write(COLUP0, C0); t.write(GRP0, 0x80);
    wr(t, c, RESP0, 0);
    finishLine(t);
    expect(firstOf(finishLine(t), C0)).toBe(3);
  });

  it('double and quad size players start one pixel later', () => {
    for (const [nusiz, width] of [[5, 2], [7, 4]]) {
      for (const c of [10, 40]) {
        const t = make();
        t.write(COLUP1, C1); t.write(GRP1, 0x80); t.write(NUSIZ1, nusiz);
        wr(t, c, RESP1, 0);
        finishLine(t);
        const l = finishLine(t);
        const expected = c <= 22 ? 4 : 3 * c - 68 + 6;
        expect(firstOf(l, C1)).toBe(expected);
        expect(countOf(l, C1)).toBe(width);
      }
    }
  });

  it.each([...hblankCycles, ...visibleCycles])('missiles and ball, strobe at cycle %i', (c) => {
    const t = make();
    t.write(COLUP0, C0); t.write(COLUP1, C1); t.write(COLUPF, CPF);
    t.write(ENAM0, 2); t.write(ENABL, 2);
    t.write(ENAM1, 2);
    wr(t, c, RESM0, 0);
    finishLine(t);
    finishLine(t);
    const expected = c <= 22 ? 2 : mod160(3 * c - 68 + 4);
    let l = finishLine(t);
    expect(firstOf(l, C0)).toBe(expected);
    const t2 = make();
    t2.write(COLUPF, CPF); t2.write(ENABL, 2);
    wr(t2, c, RESBL, 0);
    finishLine(t2);
    finishLine(t2);
    l = finishLine(t2);
    expect(firstOf(l, CPF)).toBe(expected);
    const t3 = make();
    t3.write(COLUP1, C1); t3.write(ENAM1, 2);
    wr(t3, c, RESM1, 0);
    finishLine(t3);
    finishLine(t3);
    expect(firstOf(finishLine(t3), C1)).toBe(expected);
  });

  it('player strobe: main copy from the next line on, NUSIZ copies already in the same line', () => {
    const t = make();
    t.write(COLUP0, C0); t.write(GRP0, 0x80); t.write(NUSIZ0, 3); // three close copies
    wr(t, 70, RESP0, 0); // far right: old copies are all drawn already
    finishLine(t);
    wr(t, 30, RESP0, 0); // x0 = 22 -> main at 27, copies at 43, 59
    const same = finishLine(t);
    expect(runsOf(same, C0).filter((x) => x >= 22)).toEqual([43, 59]);
    expect(runsOf(finishLine(t), C0)).toEqual([27, 43, 59]);
  });

  it('missile and ball width', () => {
    for (let s = 0; s < 4; s++) {
      const t = make();
      t.write(COLUP0, C0); t.write(COLUPF, CPF);
      t.write(NUSIZ0, s << 4); t.write(CTRLPF, s << 4);
      t.write(ENAM0, 2); t.write(ENABL, 2);
      wr(t, 30, RESM0, 0);
      wr(t, 50, RESBL, 0);
      finishLine(t);
      const l = finishLine(t);
      expect(countOf(l, C0)).toBe(1 << s);
      expect(countOf(l, CPF)).toBe(1 << s);
      expect(firstOf(l, C0)).toBe(26);
      expect(firstOf(l, CPF)).toBe(86);
    }
  });

  it('RESMP centres the missile on the player', () => {
    // First pixel 4 / 6 / 10 clocks right of the player's own first pixel (tia-render/missile-reset-lock).
    for (const [nusiz, offset] of [[0, 4], [5, 6], [7, 10]]) {
      const t = make();
      t.write(COLUP0, C0); t.write(GRP0, 0); t.write(NUSIZ0, nusiz);
      wr(t, 40, RESP0, 0); // player at 57
      t.write(RESMP0, 2); t.write(ENAM0, 2);
      runLines(t, 3);
      expect(countOf(finishLine(t), C0)).toBe(0); // missile hidden while RESMP set
      t.write(RESMP0, 0);
      finishLine(t);
      expect(firstOf(finishLine(t), C0)).toBe(57 + (nusiz ? 1 : 0) + offset);
    }
  });
});

describe('TIA HMOVE', () => {
  const objects = [
    { name: 'P0', res: RESP0, hm: HMP0, setup: (t: Tia) => { t.write(COLUP0, C0); t.write(GRP0, 0x80); }, color: C0, base: 57 },
    { name: 'P1', res: RESP1, hm: HMP1, setup: (t: Tia) => { t.write(COLUP1, C1); t.write(GRP1, 0x80); }, color: C1, base: 57 },
    { name: 'M0', res: RESM0, hm: HMM0, setup: (t: Tia) => { t.write(COLUP0, C0); t.write(ENAM0, 2); }, color: C0, base: 56 },
    { name: 'M1', res: RESM1, hm: HMM1, setup: (t: Tia) => { t.write(COLUP1, C1); t.write(ENAM1, 2); }, color: C1, base: 56 },
    { name: 'BL', res: RESBL, hm: HMBL, setup: (t: Tia) => { t.write(COLUPF, CPF); t.write(ENABL, 2); }, color: CPF, base: 56 },
  ];

  for (const o of objects) {
    it(`${o.name}: all 16 HM values with HMOVE at cycle 3, plus comb`, () => {
      for (let v = 0; v < 16; v++) {
        const t = make();
        o.setup(t);
        t.write(COLUBK, CBK);
        wr(t, 40, o.res, 0);
        t.write(o.hm, v << 4);
        finishLine(t);
        wr(t, 3, HMOVE, 0);
        const hm = finishLine(t);
        // comb: 8 black pixels, then background
        expect(Array.from(hm.slice(0, 8))).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
        expect(hm[8]).not.toBe(0);
        const exp = o.base - signedHm(v);
        expect(firstOf(hm, o.color)).toBe(exp);
        const next = finishLine(t);
        expect(next[0]).toBe(CBK); // no comb without HMOVE
        expect(firstOf(next, o.color)).toBe(exp);
      }
    });
  }

  it('late HMOVE at cycle 74: no comb, motion in the next HBLANK shifted by 8', () => {
    for (let v = 0; v < 16; v++) {
      const t = make();
      t.write(COLUP0, C0); t.write(GRP0, 0x80); t.write(COLUBK, CBK);
      wr(t, 40, RESP0, 0);
      t.write(HMP0, v << 4);
      finishLine(t);
      wr(t, 74, HMOVE, 0);
      finishLine(t);
      const l = finishLine(t);
      expect(l[0]).toBe(CBK);
      expect(firstOf(l, C0)).toBe(57 - (v ^ 8));
    }
  });

  it('HMOVE at cycle 0 (written at the line boundary) still produces the comb', () => {
    const t = make();
    t.write(COLUBK, CBK);
    nextLine(t);
    t.write(HMOVE, 0);
    const l = finishLine(t);
    expect(l[7]).toBe(0);
    expect(l[8]).toBe(CBK);
  });

  it('HMOVE in the visible area: no comb, no motion', () => {
    const t = make();
    t.write(COLUP0, C0); t.write(GRP0, 0x80); t.write(COLUBK, CBK);
    wr(t, 40, RESP0, 0);
    t.write(HMP0, 0x70);
    finishLine(t);
    wr(t, 30, HMOVE, 0);
    finishLine(t);
    const l = finishLine(t);
    expect(l[0]).toBe(CBK);
    expect(firstOf(l, C0)).toBe(57);
  });

  it('HMCLR timing during HMOVE: comparator sees the new value 2 clocks after the write', () => {
    // HMP0 = +7 -> 15 pulses at hpos 16, 20, ..., 72 (counter 0..14). HMCLR makes the comparator
    // stop at counter 8 (hpos 48) if it arrives in time. Otherwise it never matches: the object gets
    // all 15 pulses and 17 more in the next HBLANK.
    for (let c = 4; c <= 22; c++) {
      const t = make();
      t.write(COLUP0, C0); t.write(GRP0, 0x80);
      wr(t, 40, RESP0, 0);
      t.write(HMP0, 0x70);
      finishLine(t);
      wr(t, 3, HMOVE, 0);
      wr(t, c, HMCLR, 0);
      finishLine(t);
      const expected = 3 * c + 2 <= 48 ? 57 : 57 - 7 - 17;
      expect(firstOf(finishLine(t), C0)).toBe(expected);
    }
  });

  it('HMxx raised mid-HMOVE extends the motion', () => {
    const t = make();
    t.write(COLUP0, C0); t.write(GRP0, 0x80);
    wr(t, 40, RESP0, 0);
    t.write(HMP0, 0x00); // 8 pulses: counter 0..7, stops at hpos 16+32 = 48
    finishLine(t);
    wr(t, 3, HMOVE, 0);
    wr(t, 10, HMP0, 0x70); // applied at hpos 32 (counter 4): now stops at 15 -> 15 pulses
    finishLine(t);
    expect(firstOf(finishLine(t), C0)).toBe(50);
  });

  it('strobes in the last 3 clocks of the extended HBLANK land one pixel later', () => {
    for (const [c, player, missile] of [[22, 11, 10], [23, 11, 10], [24, 11, 10], [25, 12, 11]]) {
      const t = make();
      t.write(COLUP0, C0); t.write(GRP0, 0x80); t.write(COLUP1, C1); t.write(ENAM1, 2);
      finishLine(t);
      wr(t, 3, HMOVE, 0);
      wr(t, c, RESP0, 0);
      t.write(RESM1, 0);
      finishLine(t);
      const l = finishLine(t);
      expect(firstOf(l, C0), `player, cycle ${c}`).toBe(player);
      expect(firstOf(l, C1), `missile, cycle ${c}`).toBe(missile);
    }
  });

  describe('star field (HMxx changed after the counter has passed the new value)', () => {
    /** Missile 0 at pixel 56 with 15 regular pulses, then endless pulses. Returns the TIA at a line start. */
    function stars(nusiz: number): Tia {
      const t = make();
      t.write(COLUP0, C0); t.write(ENAM0, 2); t.write(NUSIZ0, nusiz);
      wr(t, 40, RESM0, 0);
      t.write(HMM0, 0x70);
      finishLine(t);
      wr(t, 3, HMOVE, 0);
      wr(t, 20, HMM0, 0x90);
      finishLine(t);
      return t;
    }
    /**
     * Lit pixels by residue (start pixel & 3) and width, relative to the regular start
     * (missingno-vcs-tests tia-timing/hmove-stuck-widths): a stuff merged into the edge before the
     * first pixel swallows a 1 clock dot (residue 2); at residue 3 the bar gains a leading clock,
     * and from width 4 on loses its last one.
     */
    const pattern = (residue: number, width: number): number[] => {
      const all = Array.from({ length: width }, (_, i) => i);
      if (residue === 2 && width === 1) return [];
      if (residue === 3) return width <= 2 ? [-1, ...all] : [-1, ...all.slice(0, -1)];
      return all;
    };

    it.each([[0x00, 1], [0x10, 2], [0x20, 4], [0x30, 8]])('NUSIZ $%i: moves 17 pixels per line with a four line pattern', (nusiz, width) => {
      const t = stars(nusiz);
      for (let n = 1; n <= 60; n++) {
        const start = mod160(56 - 7 - 17 * n);
        const l = finishLine(t);
        if (start < 8 || start > 150) continue; // line edges cut the bar
        const lit = Array.from(l).flatMap((v, x) => (v === C0 ? [x] : []));
        expect(lit, `line ${n}, start ${start}`).toEqual(pattern(start & 3, width).map((d) => start + d));
      }
    });

    it('keeps running across HMCLR and stops when HMxx is $80 or HMOVE is strobed again', () => {
      for (const stop of ['hm80', 'hmove']) {
        const t = stars(0);
        t.write(HMCLR, 0);
        const before = t.debug().missiles[0].pos;
        finishLine(t);
        expect(mod160(before - t.debug().missiles[0].pos)).toBe(17);
        if (stop === 'hm80') { wr(t, 30, HMM0, 0x80); finishLine(t); }
        else { wr(t, 3, HMOVE, 0); finishLine(t); }
        const rest = firstOf(finishLine(t), C0);
        expect(firstOf(finishLine(t), C0), stop).toBe(rest);
        expect(t.debug().hmoveActive, stop).toBe(false);
      }
    });

    it('also disturbs the ball, but leaves other objects alone', () => {
      const t = make();
      t.write(COLUPF, CPF); t.write(ENABL, 2); t.write(COLUP0, C0); t.write(GRP0, 0x80);
      wr(t, 30, RESBL, 0);
      wr(t, 45, RESP0, 0);
      t.write(HMBL, 0x70);
      finishLine(t);
      wr(t, 3, HMOVE, 0);
      wr(t, 20, HMBL, 0x90);
      finishLine(t);
      const ball = Array.from({ length: 8 }, () => countOf(finishLine(t), CPF));
      expect([...ball].sort()).toEqual([0, 0, 1, 1, 1, 1, 2, 2]);
      expect(firstOf(finishLine(t), C0)).toBe(3 * 45 - 68 + 5);
    });

    it('survives a savestate', () => {
      const a = stars(0);
      const w = new StateWriter();
      a.saveState(w);
      const b = make();
      b.loadState(new StateReader(w.finish()));
      for (let n = 0; n < 20; n++) expect(finishLine(b)).toEqual(finishLine(a));
    });
  });

  it('RESP0 in HBLANK on a HMOVE line: counting starts after the comb', () => {
    const t = make();
    t.write(COLUP0, C0); t.write(GRP0, 0x80);
    finishLine(t);
    wr(t, 3, HMOVE, 0); // HMP0 = 0: 8 pulses before the reset? reset comes later
    wr(t, 20, RESP0, 0); // hpos 60: after pulses at 16..44 stopped (counter 7 at 44)
    finishLine(t);
    expect(firstOf(finishLine(t), C0)).toBe(11);
  });
});

describe('TIA object pipeline (missingno-vcs-tests mechanisms)', () => {
  const litOf = (l: Uint8Array, color: number): number[] => Array.from(l).flatMap((v, x) => (v === color ? [x] : []));

  it('RESBL draws on the strobe line, RESMx only from the next line on', () => {
    for (const c of [35, 41, 52]) {
      const t = make();
      t.write(COLUPF, CPF); t.write(ENABL, 2); t.write(COLUP0, C0); t.write(ENAM0, 2);
      wr(t, 70, RESBL, 0); t.write(RESM0, 0); // park both far right
      finishLine(t);
      wr(t, c, RESBL, 0); t.write(RESM0, 0);
      const strobe = finishLine(t);
      const x = 3 * c - 68 + 4;
      expect(litOf(strobe, CPF), `ball, cycle ${c}`).toEqual([x]);
      expect(litOf(strobe, C0), `missile, cycle ${c}`).toEqual([]);
      expect(litOf(finishLine(t), C0)).toEqual([x]);
    }
  });

  it('a NUSIZ write in HBLANK resizes the player on the same line', () => {
    const t = make();
    t.write(COLUP0, C0); t.write(GRP0, 0xff);
    wr(t, 10, RESP0, 0); // x = 3
    finishLine(t);
    expect(litOf(finishLine(t), C0)).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);
    wr(t, 10, NUSIZ0, 5); // lands in HBLANK: double width, one clock later
    const l = finishLine(t);
    expect(firstOf(l, C0)).toBe(4);
    expect(countOf(l, C0)).toBe(16);
  });

  it('a pending START rides through RESP0 and draws 5 clocks after the strobe', () => {
    const t = make();
    t.write(COLUP0, C0); t.write(GRP0, 0x80);
    wr(t, 49, RESP0, 0); // x = 84: START delivered at hpos 149
    finishLine(t);
    expect(litOf(finishLine(t), C0)).toEqual([84]);
    wr(t, 50, RESP0, 0); // strobe level holds the delivery wrap at 149
    expect(litOf(finishLine(t), C0)).toEqual([87]);
    expect(litOf(finishLine(t), C0)).toEqual([87]);
  });

  it('HMOVE in the last cycles of a line combs and moves the next line', () => {
    for (const [cycle, comb] of [[74, false], [75, true]] as const) {
      const t = make();
      t.write(COLUBK, CBK); t.write(COLUP1, C1); t.write(ENAM1, 2);
      wr(t, 43, RESM1, 0); // x = 65
      t.write(HMM1, 0x80); // no stuffing: only the comb's 8 withheld clocks move it
      finishLine(t);
      wr(t, cycle, HMOVE, 0);
      expect(firstOf(finishLine(t), C1)).toBe(65);
      const next = finishLine(t);
      expect(next[0] === 0, `cycle ${cycle}`).toBe(comb);
      expect(firstOf(next, C1)).toBe(comb ? 73 : 65);
    }
  });

  it('collisions latch in HBLANK (only VBLANK gates them)', () => {
    // Line start HMOVE with HMxx = 0 feeds 8 stuffed clocks: missiles reset in HBLANK draw deep in HBLANK.
    for (const vblank of [0, 2]) {
      const t = make();
      t.write(NUSIZ0, 0x20); t.write(ENAM0, 2); t.write(ENAM1, 2); t.write(VBLANK, vblank);
      wr(t, 5, RESM0, 0); t.write(RESM1, 0);
      finishLine(t);
      wr(t, 3, HMOVE, 0);
      wr(t, 5, CXCLR, 0);
      const l = finishLine(t);
      expect(countOf(l, 0)).toBe(160);
      expect(t.read(7, 0) & 0x40, `VBLANK ${vblank}`).toBe(vblank ? 0 : 0x40);
    }
  });

  it('a merged stuff during the START decode shows bit 0 one clock early and twice', () => {
    const t = make();
    t.write(COLUP0, C0); t.write(GRP0, 0x80);
    wr(t, 47, RESP0, 0); // x = 78
    t.write(HMP0, 0xf0);
    finishLine(t);
    wr(t, 3, HMOVE, 0); // 7 stuffs against the comb's 8 withheld clocks: x = 79
    wr(t, 30, HMP0, 0x90); // one stuff
    expect(litOf(finishLine(t), C0)).toEqual([79]);
    wr(t, 46, HMOVE, 0); // the stuff merges into the edge at hpos 145 (2 clocks before bit 0)
    expect(litOf(finishLine(t), C0)).toEqual([78, 79]);
    expect(litOf(finishLine(t), C0)).toEqual([79]); // visible stuffs never move an object
  });

  it('a mid-line HMOVE swallows or widens a missile dot by its column mod 4', () => {
    for (const x of [101, 98, 95, 92]) {
      const t = make();
      t.write(COLUP0, C0); t.write(ENAM0, 2); t.write(HMM0, 0x70);
      wr(t, 0, RESM0, 0);
      runTo(t, x + 64); t.write(RESM0, 0); // dot at x
      finishLine(t);
      wr(t, 33, HMOVE, 0);
      const exp = (x & 3) === 2 ? [] : (x & 3) === 3 ? [x - 1, x] : [x];
      expect(litOf(finishLine(t), C0), `x ${x}`).toEqual(exp);
      expect(litOf(finishLine(t), C0)).toEqual([x]);
    }
  });

  it('NUSIZ during a scan: the serial clock switches two edges after the write, on the counter phase', () => {
    // 6502.ts nusiz_during_draw: GRP0 %01010101, 1x -> 2x. 2x serial edges are the edges to an odd count.
    const run = (hmp: number, cycle: number): number[] => {
      const t = make();
      t.write(COLUP0, C0); t.write(GRP0, 0x55); t.write(HMP0, hmp);
      wr(t, 40, RESP0, 0); // x = 57
      finishLine(t);
      wr(t, 3, HMOVE, 0); // HMP0 $F0 / $00: 58 / 57
      finishLine(t);
      wr(t, cycle, NUSIZ0, 5);
      return litOf(finishLine(t), C0);
    };
    // Write while the START is still in its lead: the whole scan runs on the 2x clock.
    expect(run(0xf0, 41)).toEqual([61, 62, 65, 66, 69, 70, 73, 74]);
    // Bits 0..5 on the 1x clock (the last one, bit 5 at 62, through the two old edges), then 2x.
    expect(run(0x00, 43)).toEqual([58, 60, 62, 64, 65]);
    // Frozen in HBLANK, the two old edges come only after the release.
    const t = make();
    t.write(COLUP0, C0); t.write(GRP0, 0x55);
    wr(t, 73, RESP0, 0); // x = 156: bits 4..7 continue on the next line
    runLines(t, 2);
    expect(litOf(finishLine(t), C0)).toEqual([1, 3, 157, 159]);
    wr(t, 10, NUSIZ0, 5);
    expect(litOf(finishLine(t), C0).filter((x) => x < 16)).toEqual([1, 2, 5, 6]);
  });

  it('RESMx during a wide missile re-times its gate to the wraps of the new counter', () => {
    // 6502.ts resx_during_draw: the gate closes on the edge after its 1st (4 px) / 2nd (8 px) wrap.
    const run = (nusiz: number, gap: number): number[] => {
      const t = make();
      t.write(COLUP0, C0); t.write(ENAM0, 2); t.write(NUSIZ0, nusiz);
      wr(t, 45, RESM0, 0); // x = 71
      finishLine(t);
      wr(t, 45 + gap, RESM0, 0); // plant at x = 68 + 3 * gap
      return litOf(finishLine(t), C0);
    };
    const span = (a: number, b: number): number[] => Array.from({ length: b - a + 1 }, (_, i) => a + i);
    // 8 px, the wrap at 8 px into the scan held by the strobe level: two wraps to go after the plant.
    expect(run(0x30, 2)).toEqual(span(71, 80));
    // 8 px, that wrap already counted: one to go.
    expect(run(0x30, 3)).toEqual(span(71, 79));
    // 4 px: its closing wrap held by the strobe level keeps it open for one more wrap.
    expect(run(0x20, 2)).toEqual(span(71, 76));
    expect(run(0x20, 3)).toEqual(span(71, 74)); // closed before the strobe
    // HBLANK: a gate opened by the HMOVE stuffing and not lit yet is not killed by RESMx.
    const t = make();
    t.write(COLUP0, C0); t.write(ENAM0, 2); t.write(NUSIZ0, 0x30); t.write(HMM0, 0xa0); // 2 stuffs
    wr(t, 5, RESM0, 0); // left edge, START pending
    finishLine(t);
    wr(t, 3, HMOVE, 0); // the second stuff delivers the START
    wr(t, 15, RESM0, 0);
    expect(litOf(finishLine(t), C0)).toEqual(span(8, 13));
  });

  it('savestates taken at any colour clock of a stuck HMOVE train continue identically', () => {
    const setup = (): Tia => {
      const t = make();
      t.write(COLUP0, C0); t.write(GRP0, 0xb4); t.write(NUSIZ0, 0x15); t.write(ENAM0, 2);
      t.write(COLUPF, CPF); t.write(ENABL, 2); t.write(CTRLPF, 0x10);
      wr(t, 40, RESP0, 0); t.write(RESM0, 0); t.write(RESBL, 0);
      t.write(HMP0, 0x70); t.write(HMM0, 0x70); t.write(HMBL, 0x70);
      finishLine(t);
      wr(t, 3, HMOVE, 0);
      wr(t, 19, HMP0, 0); t.write(HMM0, 0); t.write(HMBL, 0); // jam all three latches
      finishLine(t);
      return t;
    };
    for (let k = 0; k < 228; k += 1) {
      const a = setup();
      for (let i = 0; i < k; i++) a.clock();
      const w = new StateWriter();
      a.saveState(w);
      const b = make();
      b.loadState(new StateReader(w.finish()));
      for (let n = 0; n < 3; n++) expect(finishLine(b)).toEqual(finishLine(a));
    }
  });
});

describe('TIA playfield', () => {
  function pfLine(pf0: number, pf1: number, pf2: number, ctrlpf: number): Uint8Array {
    const t = make();
    t.write(COLUPF, CPF); t.write(CTRLPF, ctrlpf);
    t.write(PF0, pf0); t.write(PF1, pf1); t.write(PF2, pf2);
    finishLine(t);
    return finishLine(t);
  }
  const blocks = (l: Uint8Array) => {
    const b: number[] = [];
    for (let i = 0; i < 40; i++) {
      const on = l[i * 4] === CPF;
      for (let k = 1; k < 4; k++) expect(l[i * 4 + k] === CPF).toBe(on);
      if (on) b.push(i);
    }
    return b;
  };

  it('bit order, repeated', () => {
    expect(blocks(pfLine(0x10, 0, 0, 0))).toEqual([0, 20]);
    expect(blocks(pfLine(0x80, 0, 0, 0))).toEqual([3, 23]);
    expect(blocks(pfLine(0, 0x80, 0, 0))).toEqual([4, 24]);
    expect(blocks(pfLine(0, 0x01, 0, 0))).toEqual([11, 31]);
    expect(blocks(pfLine(0, 0, 0x01, 0))).toEqual([12, 32]);
    expect(blocks(pfLine(0, 0, 0x80, 0))).toEqual([19, 39]);
    expect(blocks(pfLine(0x0f, 0, 0, 0))).toEqual([]);
  });

  it('bit order, reflected', () => {
    expect(blocks(pfLine(0x10, 0, 0, 1))).toEqual([0, 39]);
    expect(blocks(pfLine(0, 0x80, 0, 1))).toEqual([4, 35]);
    expect(blocks(pfLine(0, 0, 0x80, 1))).toEqual([19, 20]);
  });

  it('mid-line writes take effect 2 clocks later at block granularity', () => {
    // Asymmetric playfield: PF0 rewritten for the right half.
    const t = make();
    t.write(COLUPF, CPF);
    t.write(PF0, 0xf0);
    finishLine(t);
    wr(t, 28, PF0, 0x00); // hpos 84 + 2: left PF0 (pixels 0..15) done, right PF0 (80..95) not yet
    const l = finishLine(t);
    expect(blocks(l)).toEqual([0, 1, 2, 3]);
    // write landing inside a block changes the next block only
    const t2 = make();
    t2.write(COLUPF, CPF);
    t2.write(PF1, 0xff);
    finishLine(t2);
    wr(t2, 30, PF1, 0x00); // hpos 90 + 2 = 92 -> pixel 24: blocks 4,5 drawn, block 6 starts at x=24
    expect(blocks(finishLine(t2))).toEqual([4, 5]);
    const t3 = make();
    t3.write(COLUPF, CPF);
    t3.write(PF1, 0xff);
    finishLine(t3);
    wr(t3, 31, PF1, 0x00); // 93 + 2 = 95 -> pixel 27: block 6 already latched
    expect(blocks(finishLine(t3))).toEqual([4, 5, 6]);
  });

  it('score mode, priority and precedence', () => {
    const setup = (ctrlpf: number) => {
      const t = make();
      t.write(COLUP0, C0); t.write(COLUP1, C1); t.write(COLUPF, CPF); t.write(COLUBK, CBK);
      t.write(CTRLPF, ctrlpf);
      t.write(PF2, 0xff); // blocks 12..19 and 32..39 (repeat)
      t.write(GRP0, 0xff); t.write(GRP1, 0xff);
      wr(t, 40, RESP0, 0); // P0 57..64 (over PF blocks 14..16)
      wr(t, 41, RESP1, 0); // P1 60..67
      finishLine(t);
      return finishLine(t);
    };
    let l = setup(0);
    expect(l[57]).toBe(C0); expect(l[60]).toBe(C0); expect(l[65]).toBe(C1); expect(l[70]).toBe(CPF); expect(l[10]).toBe(CBK);
    l = setup(4); // PFP
    expect(l[57]).toBe(CPF); expect(l[65]).toBe(CPF);
    l = setup(2); // score: left PF in COLUP0, right in COLUP1
    expect(l[70]).toBe(C0); expect(l[130]).toBe(C1); expect(l[65]).toBe(C1);
    l = setup(6); // score + PFP: PF in COLUPF over players
    expect(l[57]).toBe(CPF); expect(l[130]).toBe(CPF);
  });

  it('ball keeps COLUPF in score mode; missiles share player colours and priority', () => {
    const t = make();
    t.write(COLUP0, C0); t.write(COLUP1, C1); t.write(COLUPF, CPF);
    t.write(CTRLPF, 0x02); t.write(ENABL, 2); t.write(ENAM1, 2);
    wr(t, 30, RESBL, 0); // 26
    wr(t, 50, RESM1, 0); // 86
    finishLine(t);
    const l = finishLine(t);
    expect(l[26]).toBe(CPF);
    expect(l[86]).toBe(C1);
  });
});

describe('TIA player graphics', () => {
  it('NUSIZ copies', () => {
    const expected: Record<number, number[]> = {
      0: [0], 1: [0, 16], 2: [0, 32], 3: [0, 16, 32], 4: [0, 64], 6: [0, 32, 64],
    };
    for (const [n, offs] of Object.entries(expected)) {
      const t = make();
      t.write(COLUP0, C0); t.write(GRP0, 0x80); t.write(NUSIZ0, Number(n));
      wr(t, 30, RESP0, 0);
      finishLine(t);
      expect(runsOf(finishLine(t), C0)).toEqual(offs.map((o) => 27 + o));
    }
  });

  it('missile copies follow NUSIZ', () => {
    const t = make();
    t.write(COLUP0, C0); t.write(ENAM0, 2); t.write(NUSIZ0, 6);
    wr(t, 30, RESM0, 0);
    finishLine(t);
    expect(runsOf(finishLine(t), C0)).toEqual([26, 58, 90]);
  });

  it('graphics bit order, REFP, scaling', () => {
    const t = make();
    t.write(COLUP0, C0); t.write(GRP0, 0b10100110);
    wr(t, 30, RESP0, 0);
    finishLine(t);
    let l = finishLine(t);
    const bits = (l: Uint8Array, at: number, w: number) => Array.from(l.slice(at, at + w)).map((p) => (p === C0 ? 1 : 0)).join('');
    expect(bits(l, 27, 8)).toBe('10100110');
    t.write(REFP0, 8);
    l = finishLine(t);
    expect(bits(l, 27, 8)).toBe('01100101');
    t.write(REFP0, 0);
    t.write(NUSIZ0, 5);
    finishLine(t);
    l = finishLine(t);
    expect(bits(l, 28, 16)).toBe('1100110000111100');
  });

  it('VDELP0 and VDELBL use the shadow copies updated by GRP1 writes', () => {
    const t = make();
    t.write(COLUP0, C0); t.write(COLUPF, CPF);
    t.write(VDELP0, 1); t.write(VDELBL, 1);
    wr(t, 30, RESP0, 0);
    wr(t, 50, RESBL, 0);
    t.write(GRP0, 0xff); t.write(ENABL, 2);
    finishLine(t);
    let l = finishLine(t);
    expect(countOf(l, C0)).toBe(0);
    expect(countOf(l, CPF)).toBe(0);
    t.write(GRP1, 0);
    finishLine(t);
    l = finishLine(t);
    expect(countOf(l, C0)).toBe(8);
    expect(countOf(l, CPF)).toBe(1);
    t.write(VDELP0, 0); t.write(GRP0, 0);
    l = finishLine(t);
    expect(countOf(l, C0)).toBe(0);
  });

  it('GRP0 write takes effect 1 clock later (mid-player change)', () => {
    const t = make();
    t.write(COLUP0, C0); t.write(GRP0, 0xff);
    wr(t, 30, RESP0, 0); // player at 27..34 => hpos 95..102
    finishLine(t);
    wr(t, 32, GRP0, 0); // hpos 96 + 1 = 97 -> pixel 29: pixels 27, 28 drawn
    expect(countOf(finishLine(t), C0)).toBe(2);
  });
});

describe('TIA collisions', () => {
  const objs = {
    P0: (t: Tia) => t.write(GRP0, 0xff),
    P1: (t: Tia) => t.write(GRP1, 0xff),
    M0: (t: Tia) => t.write(ENAM0, 2),
    M1: (t: Tia) => t.write(ENAM1, 2),
    BL: (t: Tia) => t.write(ENABL, 2),
    PF: (t: Tia) => { t.write(PF0, 0xff); t.write(PF1, 0xff); t.write(PF2, 0xff); },
  };
  type O = keyof typeof objs;
  const pairs: [O, O, number, number][] = [
    ['M0', 'P1', 0, 0x80], ['M0', 'P0', 0, 0x40],
    ['M1', 'P0', 1, 0x80], ['M1', 'P1', 1, 0x40],
    ['P0', 'PF', 2, 0x80], ['P0', 'BL', 2, 0x40],
    ['P1', 'PF', 3, 0x80], ['P1', 'BL', 3, 0x40],
    ['M0', 'PF', 4, 0x80], ['M0', 'BL', 4, 0x40],
    ['M1', 'PF', 5, 0x80], ['M1', 'BL', 5, 0x40],
    ['BL', 'PF', 6, 0x80],
    ['P0', 'P1', 7, 0x80], ['M0', 'M1', 7, 0x40],
  ];

  function setup(): Tia {
    const t = make();
    t.write(NUSIZ0, 0x30); t.write(NUSIZ1, 0x30); t.write(CTRLPF, 0x30);
    wr(t, 40, RESP0, 0); t.write(RESP1, 0); t.write(RESM0, 0); t.write(RESM1, 0); t.write(RESBL, 0);
    finishLine(t);
    return t;
  }

  it.each(pairs)('%s-%s', (a, b, reg, bit) => {
    const t = setup();
    objs[a](t); objs[b](t);
    finishLine(t);
    for (let r = 0; r < 8; r++) {
      const v = t.read(r, 0);
      expect(v & 0xc0).toBe(r === reg ? bit : 0);
    }
    t.write(CXCLR, 0);
    for (let i = 0; i < 3; i++) t.clock(); // CXCLR lands one clock after the write
    expect(t.read(reg, 0) & 0xc0).toBe(0);
  });

  // VBLANK is the only gate of the latch matrix; HBLANK and the comb are not (collision/blank-gating).
  it('not latched during VBLANK, but latched during the HMOVE comb', () => {
    let t = setup();
    t.write(VBLANK, 2);
    objs.P0(t); objs.P1(t);
    const l = finishLine(t);
    expect(countOf(l, 0)).toBe(160);
    expect(t.read(7, 0) & 0x80).toBe(0);

    t = make();
    t.write(GRP0, 0xf0); t.write(GRP1, 0xf0);
    wr(t, 10, RESP0, 0); t.write(RESP1, 0); // both at 3..6
    finishLine(t);
    finishLine(t);
    expect(t.read(7, 0) & 0x80).toBe(0x80);
    t.write(CXCLR, 0);
    t.write(HMCLR, 0);
    runTo(t, 9);
    t.write(HMOVE, 0); // HM = 0: no net motion, comb hides pixels 0..7
    const hidden = finishLine(t);
    expect(countOf(hidden.subarray(0, 8), 0)).toBe(8);
    expect(t.read(7, 0) & 0x80).toBe(0x80);
  });

  it('undriven bits come from the open bus, addresses mirror', () => {
    const t = make();
    expect(t.read(0x00, 0x3f)).toBe(0x3f);
    expect(t.read(0x06, 0x7f)).toBe(0x7f);
    expect(t.read(0x30, 0x15)).toBe(0x15);
    expect(t.read(0x1c, 0x00)).toBe(0x80); // INPT4 mirror, not pressed
    expect(t.read(0x0e, 0xa5)).toBe(0xa5);
  });
});

describe('TIA sync and frames', () => {
  it('WSYNC halts until the start of the next line', () => {
    const t = make();
    wr(t, 20, WSYNC, 0);
    expect(t.rdy).toBe(false);
    runTo(t, 227);
    t.clock();
    expect(t.hpos).toBe(0);
    expect(t.rdy).toBe(false); // the CPU cycle ending at the line boundary is still halted
    t.clock();
    expect(t.rdy).toBe(true);
    // WSYNC written exactly at the boundary costs nothing
    runTo(t, 0);
    t.write(WSYNC, 0);
    t.clock();
    expect(t.rdy).toBe(true);
  });

  it('RSYNC shortens the line', () => {
    const t = make();
    wr(t, 30, RSYNC, 0);
    let n = 0;
    while (t.hpos !== 0) { t.clock(); n++; }
    expect(n).toBe(3);
    expect(t.scanline).toBe(1);
  });

  function frameLoop(t: Tia, lines: number): void {
    // VSYNC for 3 lines, the rest drawn. VSYNC off is written at the start of the 4th line.
    wr(t, 0, VSYNC, 2);
    runLines(t, 3);
    t.write(VSYNC, 0);
    runLines(t, lines - 3);
  }

  it('frame line count and buffer swap', () => {
    const t = make();
    t.write(COLUBK, CBK);
    frameLoop(t, 262);
    const n0 = t.frame.number;
    for (let i = 0; i < 3; i++) {
      frameLoop(t, 262);
      expect(t.frame.lines).toBe(262);
      expect(t.frame.number).toBe(n0 + i + 1);
    }
    frameLoop(t, 312);
    expect(t.frame.lines).toBe(262); // the frame that ended in this loop started in the previous one
    frameLoop(t, 312);
    expect(t.frame.lines).toBe(312);
    // the row after VSYNC ended is row 0
    const f = t.frame;
    expect(f.pixels[0]).toBe(CBK);
    expect(f.pixels[311 * 160 + 159]).toBe(CBK);
  });

  it('missing VSYNC forces a frame at MAX_LINES, rows >= lines are zero', () => {
    const t = make();
    t.write(COLUBK, CBK);
    runLines(t, MAX_LINES);
    expect(t.frame.number).toBe(1);
    expect(t.frame.lines).toBe(MAX_LINES);
    runLines(t, MAX_LINES);
    expect(t.frame.number).toBe(2);
    // now short frames reuse the buffers: rows beyond `lines` must be zero
    frameLoop(t, 200); // ends the frame started at the previous boundary early (lines = 200 - 3 + ... )
    frameLoop(t, 200);
    frameLoop(t, 200);
    const f = t.frame;
    expect(f.lines).toBe(200);
    expect(f.pixels.subarray(200 * 160).every((p) => p === 0)).toBe(true);
    expect(f.pixels[199 * 160 + 10]).toBe(CBK);
  });

  it('VSYNC stuck on never hangs', () => {
    const t = make();
    t.write(VSYNC, 2);
    runLines(t, MAX_LINES * 3);
    expect(t.frame.number).toBe(3);
    expect(t.frame.lines).toBe(MAX_LINES);
  });

  it('VBLANK and VSYNC blank to colour 0', () => {
    const t = make();
    t.write(COLUBK, CBK);
    t.write(VBLANK, 2);
    finishLine(t);
    expect(countOf(finishLine(t), 0)).toBe(160);
    t.write(VBLANK, 0);
    expect(countOf(finishLine(t), CBK)).toBe(160);
  });
});

describe('TIA inputs', () => {
  it('INPT4/5 from joystick fire, latched mode', () => {
    const input = createInputState();
    const t = make(input);
    expect(t.read(0x0c, 0) & 0x80).toBe(0x80);
    input.joystick[0].fire = true;
    expect(t.read(0x0c, 0) & 0x80).toBe(0);
    expect(t.read(0x0d, 0) & 0x80).toBe(0x80);
    input.joystick[0].fire = false;
    t.write(VBLANK, 0x40);
    t.clock(); t.clock();
    expect(t.read(0x0c, 0) & 0x80).toBe(0x80);
    input.joystick[1].fire = true;
    nextLine(t); // sampled at the line end, without a read
    input.joystick[1].fire = false;
    expect(t.read(0x0d, 0) & 0x80).toBe(0);
    runLines(t, 5);
    expect(t.read(0x0d, 0) & 0x80).toBe(0);
    expect(t.read(0x0c, 0) & 0x80).toBe(0x80);
    t.write(VBLANK, 0);
    t.clock(); t.clock();
    expect(t.read(0x0d, 0) & 0x80).toBe(0x80);
  });

  it('paddles: dump to ground and RC charge time', () => {
    const input = createInputState();
    input.controller = ['paddles', 'joystick'];
    const t = make(input);
    expect(t.read(0x0a, 0) & 0x80).toBe(0x80); // not a paddle port
    const measure = (pos: number): number => {
      input.paddle[1].position = pos;
      t.write(VBLANK, 0x80);
      runLines(t, 2);
      expect(t.read(0x09, 0) & 0x80).toBe(0);
      t.write(VBLANK, 0);
      t.clock(); t.clock();
      let lines = 0;
      while (!(t.read(0x09, 0) & 0x80) && lines < 1000) { nextLine(t); lines++; }
      return lines;
    };
    expect(measure(0)).toBe(0);
    expect(Math.abs(measure(0.5) - 190)).toBeLessThanOrEqual(1);
    expect(Math.abs(measure(1) - 380)).toBeLessThanOrEqual(1);
    expect(t.read(0x0c, 0) & 0x80).toBe(0x80); // paddle fire is on SWCHA, not INPT4
  });
});

describe('TIA savestate', () => {
  /** Deterministic stimulus depending only on the colour clock index. */
  function stimulus(t: Tia, k: number): void {
    if (k % 3 !== 0) return;
    let h = Math.imul(k, 0x9e3779b1) >>> 0;
    h ^= h >>> 15;
    h = Math.imul(h, 0x85ebca77) >>> 0;
    h ^= h >>> 13;
    if (k % (228 * 262) === 0) { t.write(VSYNC, 2); return; }
    if (k % (228 * 262) === 228 * 3) { t.write(VSYNC, 0); return; }
    if ((h & 7) !== 0) return;
    const addr = (h >>> 8) % 0x2d;
    if (addr === VSYNC || addr === WSYNC || addr === RSYNC) return;
    t.write(addr, h >>> 20);
  }

  function hashFrame(t: Tia): number {
    let x = 0x811c9dc5;
    const p = t.frame.pixels;
    for (let i = 0; i < p.length; i++) x = Math.imul(x ^ p[i], 0x01000193);
    return x ^ t.frame.lines;
  }

  it('continuing after load gives bit-identical frames and audio', () => {
    const input = createInputState();
    const a = make(input);
    let k = 0;
    const run = (t: Tia, from: number, clocks: number, hashes: number[], audio: number[]): void => {
      let last = t.frame.number;
      const buf = new Float32Array(4096);
      for (let i = 0; i < clocks; i++) {
        stimulus(t, from + i);
        t.clock();
        if (t.frame.number !== last) { last = t.frame.number; hashes.push(hashFrame(t)); }
        if (t.audio.available >= 2048) { const n = t.audio.drain(buf); for (let j = 0; j < n; j++) audio.push(buf[j]); }
      }
      const n = t.audio.drain(buf);
      for (let j = 0; j < n; j++) audio.push(buf[j]);
    };
    run(a, 0, 228 * 262 * 3 + 228 * 100 + 77, [], []);
    k = 228 * 262 * 3 + 228 * 100 + 77;
    const w = new StateWriter();
    a.saveState(w);
    const state = w.finish();
    a.audio.drain(new Float32Array(100000));

    const b = make(input);
    // run b differently first, so stale data would show
    for (let i = 0; i < 100000; i++) { stimulus(b, i * 7); b.clock(); }
    const r = new StateReader(state);
    b.loadState(r);
    expect(r.done).toBe(true);
    b.audio.drain(new Float32Array(100000));

    const ha: number[] = [], hb: number[] = [], aa: number[] = [], ab: number[] = [];
    run(a, k, 228 * 262 * 4, ha, aa);
    run(b, k, 228 * 262 * 4, hb, ab);
    expect(ha.length).toBeGreaterThanOrEqual(3);
    expect(hb).toEqual(ha);
    expect(ab.length).toBe(aa.length);
    expect(ab).toEqual(aa);

    // state at the frame boundary is small
    const c = make(input);
    const w2 = new StateWriter();
    c.saveState(w2);
    expect(w2.finish().length).toBeLessThan(500);
  });
});

describe('TIA speed', () => {
  it('rough speed check (prints)', () => {
    const t = make();
    t.write(COLUBK, CBK); t.write(COLUP0, C0); t.write(GRP0, 0x5a); t.write(NUSIZ0, 3);
    t.write(PF1, 0x55); t.write(ENAM0, 2); t.write(ENABL, 2); t.write(AUDC_0, 4); t.write(AUDV_0, 8);
    const clocks = 3579545;
    const start = performance.now();
    for (let i = 0; i < clocks; i++) {
      const h = t.hpos;
      if (h === 9) t.write(HMOVE, 0);
      else if (h === 30) t.write(GRP0, i & 0xff);
      else if (h === 120) t.write(PF2, i & 0xff);
      t.clock();
    }
    const ms = performance.now() - start;
    console.log(`TIA: ${clocks} colour clocks (1 s NTSC) in ${ms.toFixed(1)} ms`);
    expect(ms).toBeLessThan(5000);
  });
});


describe('TIA revisions', () => {
  /** Same program on two TIAs; `late` gets each listed write one colour clock later. */
  function pair(rev: 'quickstep' | 'matchie' | 'indy500', setup: (t: Tia) => void, writes: [number, number, number][]) {
    const a = make(); a.revision = rev;
    const b = make();
    for (const t of [a, b]) { setup(t); nextLine(t); }
    for (const [h, addr, v] of writes) {
      runTo(a, h); a.write(addr, v);
      runTo(b, h + 1); b.write(addr, v);
    }
    return [finishLine(a), finishLine(b)];
  }

  it('standard by default; unknown names are rejected', () => {
    const t = make();
    expect(t.revision).toBe('standard');
    expect(() => { t.revision = 'nope' as never; }).toThrow();
  });

  it('indy500: COLUBK lands one colour clock later', () => {
    for (let h = 90; h < 102; h++) {
      const [a, b] = pair('indy500', (t) => t.write(COLUBK, CBK), [[h, COLUBK, 0x44]]);
      expect(Array.from(a)).toEqual(Array.from(b));
      expect(firstOf(a, 0x44)).toBe(h + 1 - 68);
    }
  });

  it('matchie: COLUPF lands one colour clock later', () => {
    for (let h = 90; h < 102; h++) {
      const [a, b] = pair('matchie', (t) => { t.write(PF0, 0xf0); t.write(PF1, 0xff); t.write(PF2, 0xff); t.write(COLUPF, CPF); }, [[h, COLUPF, 0x44]]);
      expect(Array.from(a)).toEqual(Array.from(b));
    }
  });

  it('quickstep: playfield bits land one colour clock later', () => {
    let differs = 0;
    for (let h = 80; h < 110; h++) {
      const [a, b] = pair('quickstep', (t) => { t.write(COLUPF, CPF); t.write(COLUBK, CBK); }, [[h, PF2, 0xff], [h + 21, PF2, 0]]);
      expect(Array.from(a)).toEqual(Array.from(b));
      const s = make();
      s.write(COLUPF, CPF); s.write(COLUBK, CBK); nextLine(s);
      runTo(s, h); s.write(PF2, 0xff); runTo(s, h + 21); s.write(PF2, 0);
      if (finishLine(s).join() !== a.join()) differs++;
    }
    expect(differs).toBeGreaterThan(0);
  });

  it('heman: the GRP0 write copies GRP1 into its delayed register one clock later', () => {
    for (const rev of ['standard', 'heman'] as const) {
      const t = make();
      t.revision = rev;
      t.write(GRP1, 0xaa);
      t.clock(); t.clock();
      t.write(GRP0, 0x11);
      t.clock(); t.clock();
      expect(t.debug().players[0].grpNew).toBe(0x11);
      expect(t.debug().players[1].grpOld).toBe(rev === 'standard' ? 0xaa : 0);
      t.clock();
      expect(t.debug().players[1].grpOld).toBe(0xaa);
    }
  });

  it('phase revisions: HMOVE pulses in the visible area move only their object class', () => {
    const run = (rev: 'standard' | 'koolaidman' | 'cosmicark' | 'pesco') => {
      const t = make();
      t.revision = rev;
      t.write(COLUP0, C0); t.write(GRP0, 0x80); t.write(COLUP1, C1); t.write(ENAM1, 2); t.write(COLUPF, CPF); t.write(ENABL, 2);
      t.write(COLUBK, CBK);
      t.write(CTRLPF, 0x04); // playfield/ball above the players
      wr(t, 30, RESP0, 0); wr(t, 45, RESM1, 0); wr(t, 60, RESBL, 0);
      t.write(HMP0, 0x70); t.write(HMM1, 0x70); t.write(HMBL, 0x70);
      finishLine(t);
      wr(t, 30, HMOVE, 0);
      finishLine(t);
      const l = finishLine(t);
      return [firstOf(l, C0), firstOf(l, C1), firstOf(l, CPF)];
    };
    const std = run('standard');
    const kool = run('koolaidman'), cos = run('cosmicark'), pes = run('pesco');
    expect(kool[0]).not.toBe(std[0]);
    expect(kool.slice(1)).toEqual(std.slice(1));
    expect(cos[1]).not.toBe(std[1]);
    expect([cos[0], cos[2]]).toEqual([std[0], std[2]]);
    expect(pes[2]).not.toBe(std[2]);
    expect(pes.slice(0, 2)).toEqual(std.slice(0, 2));
  });
});
