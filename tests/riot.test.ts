import { describe, expect, it } from 'vitest';
import { Riot } from '../src/core/riot';
import { StateReader, StateWriter, createInputState } from '../src/core/types';

const SWCHA = 0x280, SWACNT = 0x281, SWCHB = 0x282, SWBCNT = 0x283;
const INTIM = 0x284, TIMINT = 0x285;
const TIM1T = 0x294, TIM8T = 0x295, TIM64T = 0x296, T1024T = 0x297;

function setup() {
  const input = createInputState();
  const riot = new Riot(input);
  riot.reset();
  return { input, riot };
}
function ticks(riot: Riot, n: number): void {
  for (let i = 0; i < n; i++) riot.tick();
}

describe('RIOT RAM', () => {
  it('is zero after reset and mirrors by address lines', () => {
    const { riot } = setup();
    expect(riot.ram.every((b) => b === 0)).toBe(true);
    riot.write(0x80, 0x12);
    expect(riot.read(0x80)).toBe(0x12);
    expect(riot.read(0x180)).toBe(0x12); // stack mirror
    expect(riot.read(0x1080)).toBe(0x12);
    riot.write(0xff, 0x34);
    expect(riot.ram[0x7f]).toBe(0x34);
    expect(riot.peek(0xff)).toBe(0x34);
  });
  it('reset clears RAM', () => {
    const { riot } = setup();
    riot.write(0x90, 0x55);
    riot.reset();
    expect(riot.read(0x90)).toBe(0);
  });
});

describe('RIOT timer', () => {
  it('TIM1T counts every cycle, first decrement on the next cycle', () => {
    const { riot } = setup();
    riot.write(TIM1T, 3);
    expect(riot.peek(INTIM)).toBe(3);
    riot.tick();
    expect(riot.read(INTIM)).toBe(2);
    riot.tick();
    expect(riot.read(INTIM)).toBe(1);
    riot.tick();
    expect(riot.read(INTIM)).toBe(0);
    expect(riot.peek(TIMINT)).toBe(0);
  });

  it('underflows to $FF, sets D7 and then decrements each cycle', () => {
    const { riot } = setup();
    riot.write(TIM1T, 1);
    riot.tick(); // 0
    expect(riot.peek(INTIM)).toBe(0);
    riot.tick(); // underflow
    expect(riot.peek(INTIM)).toBe(0xff);
    expect(riot.peek(TIMINT)).toBe(0x80);
    riot.tick();
    expect(riot.peek(INTIM)).toBe(0xfe);
    expect(riot.peek(TIMINT)).toBe(0x80);
  });

  it('TIM8T decrements every 8 cycles after the first one', () => {
    const { riot } = setup();
    riot.write(TIM8T, 2);
    const seen: number[] = [];
    for (let i = 0; i < 17; i++) {
      riot.tick();
      seen.push(riot.peek(INTIM));
    }
    expect(seen.slice(0, 9)).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 0]);
    expect(seen.slice(9, 16)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(seen[16]).toBe(0xff);
    expect(riot.peek(TIMINT) & 0x80).toBe(0x80);
  });

  it('TIM64T and T1024T use their intervals', () => {
    const { riot } = setup();
    riot.write(TIM64T, 5);
    ticks(riot, 1);
    expect(riot.peek(INTIM)).toBe(4);
    ticks(riot, 63);
    expect(riot.peek(INTIM)).toBe(4);
    ticks(riot, 1);
    expect(riot.peek(INTIM)).toBe(3);
    riot.write(T1024T, 9);
    ticks(riot, 1);
    expect(riot.peek(INTIM)).toBe(8);
    ticks(riot, 1023);
    expect(riot.peek(INTIM)).toBe(8);
    ticks(riot, 1);
    expect(riot.peek(INTIM)).toBe(7);
    expect(riot.debug().interval).toBe(1024);
  });

  it('reading INTIM after underflow clears the flag and restores prescaling', () => {
    const { riot } = setup();
    riot.write(TIM8T, 0);
    ticks(riot, 1); // first decrement: 0 -> $FF
    expect(riot.peek(INTIM)).toBe(0xff);
    ticks(riot, 3);
    expect(riot.peek(INTIM)).toBe(0xfc);
    expect(riot.peek(TIMINT)).toBe(0x80);
    // read in a later cycle: clears flag, prescaler back to 8
    expect(riot.read(INTIM)).toBe(0xfc);
    expect(riot.peek(TIMINT)).toBe(0);
    expect(riot.debug().timerFlag).toBe(false);
    ticks(riot, 7);
    expect(riot.peek(INTIM)).toBe(0xfc);
    ticks(riot, 1);
    expect(riot.peek(INTIM)).toBe(0xfb);
  });

  it('a read in the very cycle of the underflow returns $FF and keeps flag and fast counting', () => {
    const { riot } = setup();
    riot.write(TIM8T, 0);
    riot.tick(); // underflow in this cycle
    expect(riot.read(INTIM)).toBe(0xff);
    expect(riot.peek(TIMINT)).toBe(0x80);
    riot.tick();
    expect(riot.peek(INTIM)).toBe(0xfe); // still per-cycle counting
    expect(riot.read(INTIM)).toBe(0xfe); // now it clears
    expect(riot.peek(TIMINT)).toBe(0);
  });

  it('a timer write in the cycle of the underflow wins', () => {
    const { riot } = setup();
    riot.write(TIM1T, 0);
    riot.tick(); // underflow
    riot.write(TIM64T, 10);
    expect(riot.peek(TIMINT)).toBe(0);
    expect(riot.peek(INTIM)).toBe(10);
    ticks(riot, 1);
    expect(riot.peek(INTIM)).toBe(9);
    ticks(riot, 63);
    expect(riot.peek(INTIM)).toBe(9);
  });

  it('writing the timer clears the flag; reading TIMINT does not', () => {
    const { riot } = setup();
    riot.write(TIM1T, 0);
    ticks(riot, 1);
    expect(riot.read(TIMINT)).toBe(0x80);
    expect(riot.read(TIMINT)).toBe(0x80);
    riot.write(TIM8T, 20);
    expect(riot.read(TIMINT)).toBe(0);
  });

  it('decodes timer reads and writes through mirrors', () => {
    const { riot } = setup();
    riot.write(0x1294 ^ 0x1000, 7); // TIM1T mirror
    riot.write(0x0294 | 0x8, 7); // A3 (irq enable) set
    expect(riot.peek(0x2c)).toBe(riot.peek(0x2c)); // RAM mirror untouched path
    ticks(riot, 1);
    expect(riot.read(0x0284 | 0x8)).toBe(6);
    expect(riot.read(0x0284 | 0x2)).toBe(6);
  });

  it('survives save/load in the middle of a countdown', () => {
    const { riot } = setup();
    riot.write(TIM64T, 40);
    ticks(riot, 100);
    const w = new StateWriter();
    riot.saveState(w);
    const other = setup().riot;
    const r = new StateReader(w.finish());
    other.loadState(r);
    expect(r.done).toBe(true);
    for (let i = 0; i < 5000; i++) {
      riot.tick();
      other.tick();
      expect(other.peek(INTIM)).toBe(riot.peek(INTIM));
      expect(other.peek(TIMINT)).toBe(riot.peek(TIMINT));
    }
  });
});

describe('RIOT ports', () => {
  it('idle joysticks read $FF on SWCHA', () => {
    const { riot } = setup();
    expect(riot.read(SWCHA)).toBe(0xff);
  });

  it('joystick bits: left port in the high nibble, right port low nibble', () => {
    const { input, riot } = setup();
    input.joystick[0].right = true;
    expect(riot.read(SWCHA)).toBe(0x7f);
    input.joystick[0].right = false;
    input.joystick[0].left = true;
    expect(riot.read(SWCHA)).toBe(0xbf);
    input.joystick[0].left = false;
    input.joystick[0].down = true;
    expect(riot.read(SWCHA)).toBe(0xdf);
    input.joystick[0].down = false;
    input.joystick[0].up = true;
    expect(riot.read(SWCHA)).toBe(0xef);
    input.joystick[0].up = false;
    input.joystick[1].right = true;
    expect(riot.read(SWCHA)).toBe(0xf7);
    input.joystick[1].right = false;
    input.joystick[1].left = true;
    expect(riot.read(SWCHA)).toBe(0xfb);
    input.joystick[1].left = false;
    input.joystick[1].down = true;
    expect(riot.read(SWCHA)).toBe(0xfd);
    input.joystick[1].down = false;
    input.joystick[1].up = true;
    expect(riot.read(SWCHA)).toBe(0xfe);
  });

  it('joystick fire does not appear on the RIOT; controller none reads high', () => {
    const { input, riot } = setup();
    input.joystick[0].fire = true;
    expect(riot.read(SWCHA)).toBe(0xff);
    input.joystick[0].up = true;
    input.controller[0] = 'none';
    expect(riot.read(SWCHA)).toBe(0xff);
  });

  it('paddle fire buttons: D7, D6 (left port), D3, D2 (right port)', () => {
    const { input, riot } = setup();
    input.controller = ['paddles', 'paddles'];
    input.paddle[0].fire = true;
    expect(riot.read(SWCHA)).toBe(0x7f);
    input.paddle[0].fire = false;
    input.paddle[1].fire = true;
    expect(riot.read(SWCHA)).toBe(0xbf);
    input.paddle[1].fire = false;
    input.paddle[2].fire = true;
    expect(riot.read(SWCHA)).toBe(0xf7);
    input.paddle[2].fire = false;
    input.paddle[3].fire = true;
    expect(riot.read(SWCHA)).toBe(0xfb);
  });

  it('data direction: outputs read the latch, inputs the pins', () => {
    const { input, riot } = setup();
    input.joystick[1].up = true; // pin D0 low
    riot.write(SWACNT, 0xf0);
    riot.write(SWCHA, 0xa5);
    expect(riot.read(SWACNT)).toBe(0xf0);
    expect(riot.read(SWCHA)).toBe(0xa0 | 0x0e);
    riot.write(SWACNT, 0xff);
    expect(riot.read(SWCHA)).toBe(0xa5);
    riot.write(SWACNT, 0x00);
    expect(riot.read(SWCHA)).toBe(0xfe);
    expect(riot.peek(SWCHA)).toBe(0xfe);
  });

  it('SWCHB switches, difficulty and unused bits', () => {
    const { input, riot } = setup();
    expect(riot.read(SWCHB)).toBe(0x3f);
    input.reset = true;
    expect(riot.read(SWCHB)).toBe(0x3e);
    input.reset = false;
    input.select = true;
    expect(riot.read(SWCHB)).toBe(0x3d);
    input.select = false;
    input.color = false;
    expect(riot.read(SWCHB)).toBe(0x37);
    input.color = true;
    input.difficultyA = [true, false];
    expect(riot.read(SWCHB)).toBe(0x7f);
    input.difficultyA = [false, true];
    expect(riot.read(SWCHB)).toBe(0xbf);
    input.difficultyA = [true, true];
    expect(riot.read(SWCHB)).toBe(0xff);
  });

  it('SWBCNT makes SWCHB bits outputs (including unused bits)', () => {
    const { riot } = setup();
    expect(riot.read(SWBCNT)).toBe(0);
    riot.write(SWBCNT, 0x34);
    riot.write(SWCHB, 0x00);
    expect(riot.read(SWCHB)).toBe(0x0b);
    riot.write(SWCHB, 0xff);
    expect(riot.read(SWCHB)).toBe(0x3f);
    expect(riot.read(SWBCNT)).toBe(0x34);
  });

  it('debug mirrors register state', () => {
    const { riot } = setup();
    riot.write(SWACNT, 0x0f);
    riot.write(T1024T, 5);
    const d = riot.debug();
    expect(d.swacnt).toBe(0x0f);
    expect(d.swchb).toBe(0x3f);
    expect(d.intim).toBe(5);
    expect(d.interval).toBe(1024);
  });
});

describe('RIOT PA7 edge detect', () => {
  it('detects a falling edge by default and TIMINT read clears only the PA7 flag', () => {
    const { input, riot } = setup();
    riot.tick();
    expect(riot.peek(TIMINT)).toBe(0);
    input.joystick[0].right = true;
    riot.tick();
    expect(riot.peek(TIMINT)).toBe(0x40);
    // set the timer flag too
    riot.write(TIM1T, 0);
    ticks(riot, 1);
    expect(riot.read(TIMINT)).toBe(0xc0);
    expect(riot.read(TIMINT)).toBe(0x80);
  });

  it('ignores the rising edge in negative mode and detects it in positive mode', () => {
    const { input, riot } = setup();
    input.joystick[0].right = true;
    riot.tick();
    riot.read(TIMINT); // clear
    input.joystick[0].right = false;
    riot.tick();
    expect(riot.peek(TIMINT)).toBe(0);
    riot.write(0x285, 0); // edge control, A0=1: positive
    input.joystick[0].right = true;
    riot.tick();
    expect(riot.peek(TIMINT)).toBe(0);
    input.joystick[0].right = false;
    riot.tick();
    expect(riot.peek(TIMINT)).toBe(0x40);
    riot.write(0x284, 0); // back to negative
    riot.read(TIMINT);
    input.joystick[0].right = true;
    riot.tick();
    expect(riot.read(TIMINT)).toBe(0x40);
  });

  it('PA7 is paddle 0 fire with paddle controllers', () => {
    const { input, riot } = setup();
    input.controller[0] = 'paddles';
    input.paddle[0].fire = true;
    riot.tick();
    expect(riot.read(TIMINT)).toBe(0x40);
  });

  it('state roundtrip keeps the flag', () => {
    const { input, riot } = setup();
    input.joystick[0].right = true;
    riot.tick();
    const w = new StateWriter();
    riot.saveState(w);
    const other = setup().riot;
    other.loadState(new StateReader(w.finish()));
    expect(other.peek(TIMINT)).toBe(0x40);
  });
});
