import { describe, expect, it } from 'vitest';
import { applyDeadZone, hatToDir, readPad, type PadLike } from '../src/ui/gamepad-logic';
import { padBindings, resolveMousePaddle } from '../src/ui/paddle-map';
import { defaultSettings, normalizeSettings } from '../src/ui/settings';

const pad = (pressed: number[] = [], axes: number[] = [0, 0, 0, 0], mapping = 'standard'): PadLike => ({
  mapping,
  axes,
  buttons: Array.from({ length: 17 }, (_, i) => ({ pressed: pressed.includes(i) })),
});

describe('dead zone', () => {
  it('is 0 inside, reaches +-1 outside and is symmetric', () => {
    expect(applyDeadZone(0.1)).toBe(0);
    expect(applyDeadZone(-0.12)).toBe(0);
    expect(applyDeadZone(1)).toBe(1);
    expect(applyDeadZone(-1)).toBe(-1);
    expect(applyDeadZone(0.56)).toBeCloseTo(0.5, 12);
    expect(applyDeadZone(NaN)).toBe(0);
    expect(applyDeadZone(5)).toBe(1);
  });
});

describe('readPad (standard mapping)', () => {
  it('reads the d-pad buttons and the stick with a dead zone', () => {
    expect(readPad(pad([12])).up).toBe(true);
    expect(readPad(pad([15])).right).toBe(true);
    expect(readPad(pad([], [0.1, -0.2, 0, 0]))).toMatchObject({ up: false, left: false, right: false });
    expect(readPad(pad([], [-0.9, 0.9, 0, 0]))).toMatchObject({ left: true, down: true, up: false });
  });
  it('maps buttons: A/X/RT fire, B/Y second fire, back select, start reset, LB rewind', () => {
    expect(readPad(pad([0])).fire).toBe(true);
    expect(readPad(pad([2])).fire).toBe(true);
    expect(readPad(pad([7])).fire).toBe(true);
    expect(readPad(pad([1])).fire2).toBe(true);
    expect(readPad(pad([8])).select).toBe(true);
    expect(readPad(pad([9])).reset).toBe(true);
    expect(readPad(pad([4])).rewind).toBe(true);
  });
  it('gives the paddle axes (left and right stick X), dead-zone corrected', () => {
    const s = readPad(pad([], [0.5, 0, -1, 0]));
    expect(s.axisA).toBeGreaterThan(0.4);
    expect(s.axisB).toBe(-1);
    expect(readPad(pad([], [0.05, 0, 0.02, 0]))).toMatchObject({ axisA: 0, axisB: 0 });
  });
  it('survives short button and axis lists', () => {
    expect(() => readPad({ buttons: [], axes: [], mapping: '' })).not.toThrow();
  });
});

describe('readPad (non-standard)', () => {
  it('decodes a hat axis and ignores the neutral value', () => {
    const axes = (hat: number): number[] => [0, 0, 0, 0, 0, 0, 0, 0, 0, hat];
    expect(readPad(pad([], axes(-1), '')).up).toBe(true);
    expect(readPad(pad([], axes(-0.4286), '')).right).toBe(true);
    expect(readPad(pad([], axes(0.1429), '')).down).toBe(true);
    expect(readPad(pad([], axes(0.7143), '')).left).toBe(true);
    const diag = readPad(pad([], axes(1), ''));
    expect(diag.up && diag.left).toBe(true);
    const neutral = readPad(pad([], axes(1.2857), ''));
    expect(neutral).toMatchObject({ up: false, down: false, left: false, right: false });
  });
  it('does not treat standard-only d-pad buttons as d-pad when the layout is unknown', () => {
    expect(hatToDir(0.3)).toBeNull();
  });
});

describe('paddle mapping', () => {
  it('maps pad targets to paddle axes', () => {
    expect(padBindings('12')).toEqual([{ axis: 0, paddle: 0 }, { axis: 1, paddle: 1 }]);
    expect(padBindings('34')).toEqual([{ axis: 0, paddle: 2 }, { axis: 1, paddle: 3 }]);
    expect(padBindings('4')).toEqual([{ axis: 0, paddle: 3 }]);
    expect(padBindings('off')).toEqual([]);
  });
  it('picks the mouse paddle: automatic = first paddle port, explicit needs its port to hold paddles', () => {
    expect(resolveMousePaddle(0, ['paddles', 'paddles'])).toBe(0);
    expect(resolveMousePaddle(0, ['joystick', 'paddles'])).toBe(2);
    expect(resolveMousePaddle(0, ['joystick', 'none'])).toBe(-1);
    expect(resolveMousePaddle(4, ['paddles', 'paddles'])).toBe(3);
    expect(resolveMousePaddle(2, ['paddles', 'joystick'])).toBe(1);
    expect(resolveMousePaddle(3, ['paddles', 'joystick'])).toBe(-1);
  });
  it('keeps the old defaults and validates the new settings', () => {
    const d = defaultSettings();
    expect(d.mousePaddle).toBe(0);
    expect(d.padPaddles).toEqual(['12', '34']);
    const s = normalizeSettings({ mousePaddle: 9, padPaddles: ['3', 'x'] });
    expect(s.mousePaddle).toBe(4);
    expect(s.padPaddles).toEqual(['3', '34']);
    expect(normalizeSettings({ mousePaddle: 'a' }).mousePaddle).toBe(0);
  });
});
