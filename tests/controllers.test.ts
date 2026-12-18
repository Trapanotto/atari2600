import { describe, expect, it } from 'vitest';
import { Controllers, DRIVING_HOLD_LINES, KEYPAD_SETTLE_CYCLES, LINE_CYCLES, MOUSE_BACKLOG, MOUSE_HOLD_LINES } from '../src/core/controllers';
import { Riot } from '../src/core/riot';
import { Tia } from '../src/core/tia';
import { StateReader, StateWriter, createInputState, type ControllerType, type InputState } from '../src/core/types';

const SWCHA = 0x280, SWACNT = 0x281, TIMINT = 0x285;
const VBLANK = 0x01, COLUBK = 0x09;
const INPT0 = 0x08, INPT1 = 0x09, INPT2 = 0x0a, INPT4 = 0x0c, INPT5 = 0x0d;

/** RIOT and TIA wired to one Controllers, clocked like the console (3 colour clocks per CPU cycle). */
function rig(left: ControllerType, right: ControllerType = 'none') {
  const input = createInputState();
  input.controller = [left, right];
  const ctl = new Controllers(input);
  const riot = new Riot(input, ctl);
  const tia = new Tia(input, ctl);
  riot.reset();
  tia.reset();
  const cycles = (n: number) => { for (let i = 0; i < n; i++) { tia.clock(); tia.clock(); tia.clock(); riot.tick(); } };
  const high = (addr: number) => (tia.read(addr, 0) & 0x80) !== 0;
  return { input, ctl, riot, tia, cycles, high };
}

describe('joystick and paddles are unchanged', () => {
  it('reads directions and fire as before', () => {
    const { input, riot, high } = rig('joystick', 'paddles');
    input.joystick[0].up = true;
    input.joystick[0].right = true;
    input.paddle[2].fire = true;
    expect(riot.read(SWCHA)).toBe(0x67);
    input.joystick[0].fire = true;
    expect(high(INPT4)).toBe(false);
    expect(high(INPT5)).toBe(true);
  });
});

describe('driving controller', () => {
  it('walks the 2 bit Gray code on the up/down pins, one step per detent', () => {
    const { input, riot, cycles } = rig('driving', 'driving');
    expect(riot.read(SWCHA)).toBe(0xff); // position 0: both pins high
    const codes: number[] = [];
    for (let p = 1; p <= 4; p++) {
      input.driving[0].position = p;
      cycles((DRIVING_HOLD_LINES + 1) * LINE_CYCLES);
      codes.push((riot.read(SWCHA) >> 4) & 3);
      expect(riot.read(SWCHA) & 0xcf).toBe(0xcf); // left/right pins and the other port untouched
    }
    expect(codes).toEqual([0b01, 0b00, 0b10, 0b11]);
  });

  it('never moves more than one code step per frame, even if the UI jumps', () => {
    const { input, riot, cycles } = rig('driving');
    input.driving[0].position = -3;
    const seen: number[] = [(riot.read(SWCHA) >> 4) & 3];
    for (let f = 0; f < 6; f++) {
      cycles(262 * LINE_CYCLES);
      seen.push((riot.read(SWCHA) >> 4) & 3);
    }
    const gray = [0b11, 0b01, 0b00, 0b10];
    const pos = seen.map((c) => gray.indexOf(c));
    for (let i = 1; i < pos.length; i++) expect([0, 3]).toContain((pos[i] - pos[i - 1] + 4) % 4);
    expect(pos[pos.length - 1]).toBe(1); // -3 & 3
  });

  it('fire is on INPT4/5', () => {
    const { input, high } = rig('driving', 'driving');
    input.driving[1].fire = true;
    expect(high(INPT4)).toBe(true);
    expect(high(INPT5)).toBe(false);
  });
});

describe('keypad', () => {
  /** Drives row `row` of the port low (others high) with port A as outputs. */
  function selectRow(riot: Riot, port: number, row: number): void {
    riot.write(SWACNT, 0xff);
    const nib = 15 & ~(1 << row);
    riot.write(SWCHA, port === 0 ? (nib << 4) | 15 : 0xf0 | nib);
  }

  it('a key answers on its own column only while its row is driven low', () => {
    for (const port of [0, 1]) {
      for (let key = 0; key < 12; key++) {
        for (let row = 0; row < 4; row++) {
          const { input, riot, cycles, high } = rig(port === 0 ? 'keypad' : 'none', port === 1 ? 'keypad' : 'none');
          input.keypad[port][key] = true;
          selectRow(riot, port, row);
          cycles(KEYPAD_SETTLE_CYCLES + 1);
          const cols = port === 0 ? [INPT0, INPT1, INPT4] : [INPT2, INPT2 + 1, INPT5];
          cols.forEach((reg, c) => expect(high(reg), `port ${port} key ${key} row ${row} col ${c}`).toBe(!(c === key % 3 && row === Math.floor(key / 3))));
        }
      }
    }
  });

  it('rows left as inputs (SWACNT) float high: no key answers', () => {
    const { input, riot, cycles, high } = rig('keypad');
    input.keypad[0].fill(true);
    riot.write(SWCHA, 0x00);
    riot.write(SWACNT, 0x0f); // only the right port's nibble is output
    cycles(KEYPAD_SETTLE_CYCLES + 1);
    expect([high(INPT0), high(INPT1), high(INPT4)]).toEqual([true, true, true]);
    expect(riot.read(SWCHA) & 0xf0).toBe(0xf0);
  });

  it('pot columns go low at once but need time to rise again; the trigger column does not', () => {
    const { input, riot, cycles, high } = rig('keypad');
    input.keypad[0][0] = true; // key 1: row 0, left column
    input.keypad[0][2] = true; // key 3: row 0, right column
    cycles(KEYPAD_SETTLE_CYCLES + 1);
    selectRow(riot, 0, 0);
    expect(high(INPT0)).toBe(false);
    expect(high(INPT4)).toBe(false);
    selectRow(riot, 0, 1);
    expect(high(INPT4)).toBe(true);
    expect(high(INPT0)).toBe(false); // still discharged
    cycles(KEYPAD_SETTLE_CYCLES - 2);
    expect(high(INPT0)).toBe(false);
    cycles(3);
    expect(high(INPT0)).toBe(true);
  });

  it('the pot dump grounds the pot columns, not the trigger column', () => {
    const { riot, tia, cycles, high } = rig('keypad');
    selectRow(riot, 0, 0);
    cycles(KEYPAD_SETTLE_CYCLES + 1);
    expect(high(INPT1)).toBe(true);
    tia.write(VBLANK, 0x80);
    cycles(2);
    expect(high(INPT1)).toBe(false);
    expect(high(INPT4)).toBe(true);
    tia.write(VBLANK, 0x00);
    cycles(2);
    expect(high(INPT1)).toBe(false);
    cycles(KEYPAD_SETTLE_CYCLES);
    expect(high(INPT1)).toBe(true);
  });
});

describe('trackball and mice', () => {
  const QUAD = [0b00, 0b01, 0b11, 0b10]; // (A | B << 1) per count
  const decoders: Record<string, (nib: number) => [number, number]> = {
    // returns [x phase, y phase] as an index into QUAD
    mouseAmiga: (n) => [QUAD.indexOf(((n >> 1) & 1) | (((n >> 3) & 1) << 1)), QUAD.indexOf((n & 1) | (((n >> 2) & 1) << 1))],
    mouseST: (n) => [QUAD.indexOf(((n >> 1) & 1) | ((n & 1) << 1)), QUAD.indexOf(((n >> 2) & 1) | (((n >> 3) & 1) << 1))],
  };

  for (const type of ['mouseAmiga', 'mouseST'] as const) {
    it(`${type}: a jump is delivered count by count, readable when polled every ${MOUSE_HOLD_LINES} lines`, () => {
      const { input, riot, cycles } = rig('joystick', type);
      input.trackball[1].x = 37;
      input.trackball[1].y = -21;
      let [px, py] = decoders[type](riot.read(SWCHA) & 15);
      let x = 0, y = 0;
      for (let i = 0; i < 300; i++) {
        cycles(MOUSE_HOLD_LINES * LINE_CYCLES);
        const [qx, qy] = decoders[type](riot.read(SWCHA) & 15);
        const dx = (qx - px + 4) % 4, dy = (qy - py + 4) % 4;
        expect(dx).not.toBe(2); // never two counts between polls
        expect(dy).not.toBe(2);
        x += dx === 1 ? 1 : dx === 3 ? -1 : 0;
        y += dy === 1 ? 1 : dy === 3 ? -1 : 0;
        px = qx; py = qy;
      }
      expect([x, y]).toEqual([37, -21]);
    });
  }

  it('a small backlog is spread over about a frame, not sent in a burst', () => {
    const { input, riot, cycles } = rig('mouseAmiga');
    input.trackball[0].x = 4;
    const changes: number[] = [];
    let last = riot.read(SWCHA);
    for (let line = 0; line < 300; line++) {
      cycles(LINE_CYCLES);
      const v = riot.read(SWCHA);
      if (v !== last) changes.push(line);
      last = v;
    }
    expect(changes.length).toBe(4);
    expect(changes[3] - changes[0]).toBeGreaterThan(150);
  });

  it('CX22: direction bit and a motion bit that toggles per count; fire on INPT4', () => {
    const { input, riot, cycles, high } = rig('trackball');
    input.trackball[0].x = 3;
    input.trackball[0].y = -2;
    input.trackball[0].fire = true;
    let toggles = 0, ytoggles = 0;
    let last = riot.read(SWCHA) >> 4;
    for (let i = 0; i < 200; i++) {
      cycles(MOUSE_HOLD_LINES * LINE_CYCLES);
      const n = riot.read(SWCHA) >> 4;
      if (((n ^ last) & 2) !== 0) toggles++;
      if (((n ^ last) & 8) !== 0) ytoggles++;
      last = n;
    }
    expect(toggles).toBe(3);
    expect(ytoggles).toBe(2);
    expect(last & 1).toBe(1); // last x motion positive
    expect(last & 4).toBe(0); // last y motion negative
    expect(high(INPT4)).toBe(false);
  });

  it('the backlog is bounded', () => {
    const { input, ctl, cycles } = rig('mouseAmiga');
    input.trackball[0].x = 100000;
    cycles(LINE_CYCLES * 2);
    expect(ctl.debug().x[0]).toBe(100000 - MOUSE_BACKLOG + 1);
    cycles(LINE_CYCLES * MOUSE_HOLD_LINES * 10);
    expect(ctl.debug().x[0]).toBe(100000 - MOUSE_BACKLOG + 11);
  });

  it('switching to a pointer type starts at the current UI counters (no burst)', () => {
    const { input, ctl, cycles } = rig('joystick');
    input.trackball[0].x = 500;
    cycles(LINE_CYCLES * 3);
    input.controller[0] = 'mouseST';
    cycles(LINE_CYCLES * 3);
    expect(ctl.debug().x[0]).toBe(500);
  });

  it('a left port mouse toggles PA7 and sets the RIOT edge flag', () => {
    const { input, riot, cycles } = rig('mouseAmiga');
    riot.read(TIMINT); // clear
    input.trackball[0].x = 2; // HQ (right pin = PA7) rises at the second count
    cycles(400 * LINE_CYCLES);
    expect(riot.read(TIMINT) & 0x40).toBe(0x40);
  });
});

describe('light gun', () => {
  /** Runs to row `row`, colour clock `h` with a bright background on every line. */
  function aimRig() {
    const r = rig('lightgun');
    r.tia.write(COLUBK, 0x0e);
    return r;
  }
  function runTo(tia: Tia, row: number, h: number): void {
    let n = 0;
    while (!(tia.scanline === row && tia.hpos === h)) { tia.clock(); if (++n > 400000) throw new Error('runTo'); }
  }

  it('the sensor answers right after the beam passed the aimed spot', () => {
    const { input, tia, high } = aimRig();
    input.lightgun[0].x = 80;
    input.lightgun[0].y = 50;
    runTo(tia, 50, 68 + 70);
    expect(high(INPT4)).toBe(true); // not reached yet
    runTo(tia, 50, 68 + 82);
    expect(high(INPT4)).toBe(false); // just passed
    runTo(tia, 50, 68 + 140);
    expect(high(INPT4)).toBe(true); // glow gone
    runTo(tia, 60, 68 + 82);
    expect(high(INPT4)).toBe(true); // other line
    expect(high(INPT5)).toBe(true);
  });

  it('dark or blanked pixels do not trigger it', () => {
    const { input, tia, high } = aimRig();
    tia.write(COLUBK, 0x02);
    input.lightgun[0].x = 80;
    input.lightgun[0].y = 50;
    runTo(tia, 50, 68 + 82);
    expect(high(INPT4)).toBe(true);
  });

  it('the latch (VBLANK D6) catches the pulse of a line', () => {
    const { input, tia, high } = aimRig();
    input.lightgun[0].x = 20;
    input.lightgun[0].y = 30;
    runTo(tia, 25, 0);
    tia.write(VBLANK, 0x40);
    runTo(tia, 40, 0);
    expect(high(INPT4)).toBe(false);
  });

  it('the trigger is on the up pin', () => {
    const { input, riot } = aimRig();
    input.lightgun[0].fire = true;
    expect(riot.read(SWCHA)).toBe(0xef);
  });
});

describe('controller state in savestates', () => {
  it('restores the mouse counters and keeps the walk deterministic', () => {
    const a = rig('mouseST', 'driving');
    a.input.trackball[0].x = 50;
    a.input.driving[1].position = 7;
    a.cycles(30 * LINE_CYCLES);
    const w = new StateWriter();
    a.riot.saveState(w);
    const data = w.finish();
    const b = rig('mouseST', 'driving');
    b.input.trackball[0].x = 50;
    b.input.driving[1].position = 7;
    b.riot.loadState(new StateReader(data));
    for (let i = 0; i < 100; i++) {
      a.cycles(LINE_CYCLES);
      b.cycles(LINE_CYCLES);
      expect(b.riot.read(SWCHA)).toBe(a.riot.read(SWCHA));
    }
  });

  it('rejects a corrupt clock', () => {
    const input: InputState = createInputState();
    const c = new Controllers(input);
    const w = new StateWriter();
    w.f64(0); w.f64(1e9); w.f64(0);
    expect(() => c.loadState(new StateReader(w.finish()))).toThrow();
  });
});
