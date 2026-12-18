import { describe, expect, it } from 'vitest';
import { LINE_PIXELS, VIEWPORT } from '../src/core/types';
import { TIA_REVISIONS } from '../src/core/tia/revisions';
import { CONTROLLER_OPTIONS, CONTROLLER_TYPES, effectiveControllers, isNeeded, neededTokens } from '../src/ui/controllers';
import { crtWarp } from '../src/ui/crt-math';
import { CLICKS_PER_TURN, MAX_TURNS_PER_SEC, mouseClicks, newDriving, stepDriving } from '../src/ui/driving';
import { MAPPER_GROUPS, MAPPER_INFO, mapperOptionText } from '../src/ui/mappers';
import { aimFromFraction, fractionInRect, pointerRole } from '../src/ui/pointer-map';
import { MAX_PREFS, emptyPrefs, putPrefs, sanitizePrefs, sanitizeTable } from '../src/ui/rom-prefs';
import { defaultSettings, normalizeSettings } from '../src/ui/settings';
import { MAX_ROM_BYTES, SUPERCHARGER_LOAD, describeCoreError, sniffRomProblem } from '../src/ui/state-utils';

const ro = { mouse: 'paddle' as const, mousePaddle: 0, drivingMouse: false };

describe('controller list', () => {
  it('offers every type once with a description', () => {
    expect(new Set(CONTROLLER_TYPES).size).toBe(CONTROLLER_TYPES.length);
    expect(CONTROLLER_TYPES).toEqual(expect.arrayContaining(['joystick', 'paddles', 'driving', 'keypad', 'trackball', 'mouseST', 'mouseAmiga', 'lightgun', 'none']));
    for (const o of CONTROLLER_OPTIONS) { expect(o.label).not.toBe(''); expect(o.desc).not.toBe(''); }
  });
  it('shows only the settings of attached controllers', () => {
    const t = neededTokens(['trackball', 'joystick']);
    expect(isNeeded('relative driving', t)).toBe(true);
    expect(isNeeded('paddles', t)).toBe(false);
    expect(isNeeded('keypad lightgun', neededTokens(['none', 'lightgun']))).toBe(true);
  });
  it('prefers the module choice over the default', () => {
    expect(effectiveControllers(['joystick', 'paddles'], [null, 'keypad'])).toEqual(['joystick', 'keypad']);
    expect(effectiveControllers(['joystick', 'paddles'], null)).toEqual(['joystick', 'paddles']);
  });
});

describe('driving controller', () => {
  const run = (dir: number, seconds: number, turns = 2.5): { pos: number; m: ReturnType<typeof newDriving> } => {
    const m = newDriving();
    let pos = 0;
    for (let i = 0; i < Math.round(seconds * 60); i++) pos = stepDriving(m, dir, 1 / 60, turns);
    return { pos, m };
  };
  it('never exceeds the top speed and ramps up', () => {
    const { pos } = run(1, 1);
    expect(pos).toBeLessThanOrEqual(2.5 * CLICKS_PER_TURN);
    expect(pos).toBeGreaterThan(2.5 * CLICKS_PER_TURN - 4);
    const first = run(1, 0.05).pos;
    expect(first).toBeLessThan(2);
  });
  it('is capped at 3 turns per second whatever the setting', () => {
    expect(run(1, 1, 10).pos).toBeLessThanOrEqual(MAX_TURNS_PER_SEC * CLICKS_PER_TURN);
  });
  it('turns counter-clockwise and proportionally to the deflection', () => {
    expect(run(-1, 1).pos).toBeLessThan(-30);
    const half = run(0.5, 2).pos, full = run(1, 2).pos;
    expect(half / full).toBeCloseTo(0.5, 1);
  });
  it('coasts to a stop and ignores garbage', () => {
    const { m } = run(1, 1);
    for (let i = 0; i < 30; i++) stepDriving(m, 0, 1 / 60, 2.5);
    expect(m.vel).toBe(0);
    expect(stepDriving(m, NaN, 0.016, 2.5)).toBe(Math.floor(m.accum));
  });
  it('converts mouse pixels', () => {
    expect(mouseClicks(20, 1)).toBe(2);
    expect(mouseClicks(20, 2)).toBe(4);
  });
});

describe('light gun mapping', () => {
  it('matches the shader warp', () => {
    expect(crtWarp(0.5, 0.5, 0.3)).toEqual([0.5, 0.5]);
    expect(crtWarp(0.2, 0.9, 0)).toEqual([0.2, 0.9].map((v) => v));
    // corner: c = (1,1) scaled by 1 + k, i.e. uv 1.05
    const [x, y] = crtWarp(1, 1, 0.1);
    expect(x).toBeCloseTo(1.05, 10);
    expect(y).toBeCloseTo(1.05, 10);
  });
  it('maps the picture to pixels and VideoFrame rows', () => {
    expect(aimFromFraction(0, 0, 'NTSC', 0)).toEqual({ x: 0, y: VIEWPORT.NTSC.start });
    expect(aimFromFraction(0.9999, 0.9999, 'NTSC', 0)).toEqual({ x: LINE_PIXELS - 1, y: VIEWPORT.NTSC.start + VIEWPORT.NTSC.height - 1 });
    expect(aimFromFraction(0.5, 0.5, 'PAL', 0)).toEqual({ x: 80, y: VIEWPORT.PAL.start + VIEWPORT.PAL.height / 2 });
  });
  it('is off screen outside the picture', () => {
    expect(aimFromFraction(-0.01, 0.5, 'NTSC', 0)).toBeNull();
    expect(aimFromFraction(0.5, 1, 'NTSC', 0)).toBeNull();
    expect(aimFromFraction(NaN, 0.5, 'NTSC', 0)).toBeNull();
  });
  it('follows the barrel warp: the corners of the screen show texture beyond the edge', () => {
    expect(aimFromFraction(0.999, 0.999, 'NTSC', 0.2)).toBeNull();
    // Half way to the top edge on the centre line the warp is the identity along x.
    const a = aimFromFraction(0.25, 0.5, 'NTSC', 0.2);
    expect(a?.x).toBe(Math.floor(crtWarp(0.25, 0.5, 0.2)[0] * LINE_PIXELS));
    // Off-centre points move away from the centre (x at the top third reaches further out).
    const lo = aimFromFraction(0.1, 0.1, 'NTSC', 0.2);
    const flat = aimFromFraction(0.1, 0.1, 'NTSC', 0);
    expect((lo?.x ?? 0)).toBeLessThan(flat?.x ?? 0);
  });
  it('turns client coordinates into fractions of the canvas box', () => {
    expect(fractionInRect(150, 70, { left: 100, top: 50, width: 200, height: 100 })).toEqual({ u: 0.25, v: 0.2 });
    expect(fractionInRect(1, 1, { left: 0, top: 0, width: 0, height: 10 })).toBeNull();
  });
});

describe('pointer role', () => {
  it('serves the first port that can use it', () => {
    expect(pointerRole(['joystick', 'joystick'], ro)).toBeNull();
    expect(pointerRole(['joystick', 'paddles'], ro)).toEqual({ kind: 'paddle', paddle: 2 });
    expect(pointerRole(['trackball', 'paddles'], ro)).toEqual({ kind: 'relative', port: 0 });
    expect(pointerRole(['joystick', 'lightgun'], ro)).toEqual({ kind: 'gun', port: 1 });
    expect(pointerRole(['mouseAmiga', 'mouseST'], ro)).toEqual({ kind: 'relative', port: 0 });
    expect(pointerRole(['paddles', 'lightgun'], ro)).toEqual({ kind: 'paddle', paddle: 0 });
  });
  it('driving needs the mouse option; paddles need the mouse setting', () => {
    expect(pointerRole(['driving', 'none'], ro)).toBeNull();
    expect(pointerRole(['driving', 'none'], { ...ro, drivingMouse: true })).toEqual({ kind: 'driving', port: 0 });
    expect(pointerRole(['paddles', 'none'], { ...ro, mouse: 'off' })).toBeNull();
  });
});

describe('mapper list', () => {
  it('groups every mapper exactly once with a description', () => {
    const grouped = MAPPER_GROUPS.flatMap((g) => g.items);
    expect(new Set(grouped).size).toBe(grouped.length);
    expect([...grouped].sort()).toEqual(Object.keys(MAPPER_INFO).sort());
    expect(MAPPER_GROUPS.map((g) => g.label)).toEqual(['Standard', 'Seltene Module', 'Homebrew', 'ARM (Harmony/Melody)']);
    expect(mapperOptionText('F8')).toContain('F8 – ');
  });
});

describe('settings migration', () => {
  it('keeps old stored settings valid and fills the new fields', () => {
    const old = { volume: 0.5, controllers: ['paddles', 'joystick'], keymap: { 'p0.up': ['KeyI'] } };
    const s = normalizeSettings(old);
    expect(s.controllers).toEqual(['paddles', 'joystick']);
    expect(s.keymap['p0.up']).toEqual(['KeyI']);
    expect(s.keymap['kp0.1']).toEqual(['Digit1']);
    expect(s.tiaRevision).toBe('standard');
    expect(s.mouseSensitivity).toBe(1);
  });
  it('accepts the new controllers and clamps the new numbers', () => {
    const s = normalizeSettings({ controllers: ['lightgun', 'mouseAmiga'], mouseSensitivity: 99, drivingSpeed: 0, drivingMouse: true });
    expect(s.controllers).toEqual(['lightgun', 'mouseAmiga']);
    expect(s.mouseSensitivity).toBe(4);
    expect(s.drivingSpeed).toBe(0.5);
    expect(s.drivingMouse).toBe(true);
  });
  it('validates the TIA revision against the current presets', () => {
    for (const id of Object.keys(TIA_REVISIONS)) expect(normalizeSettings({ tiaRevision: id }).tiaRevision).toBe(id);
    expect(normalizeSettings({ tiaRevision: 'removed-preset' }).tiaRevision).toBe(defaultSettings().tiaRevision);
    expect(normalizeSettings({ tiaRevision: 5 }).tiaRevision).toBe('standard');
  });
});

describe('per module choices', () => {
  it('repairs entries with unknown values', () => {
    const p = sanitizePrefs({ controllers: ['keypad', 'bogus'], tia: 'removed', used: 'x' });
    expect(p).toEqual({ controllers: ['keypad', null], tia: null, used: 0 });
    expect(sanitizePrefs(null)).toEqual(emptyPrefs());
  });
  it('drops empty entries and garbage keys when loading', () => {
    const t = sanitizeTable({ a: { controllers: [null, null], tia: null }, b: { controllers: ['lightgun', null] }, '': { controllers: ['keypad', null] }, c: 5 });
    expect(Object.keys(t)).toEqual(['b']);
    expect(sanitizeTable([1, 2])).toEqual({});
  });
  it('stores, clears and trims by last use', () => {
    let t = putPrefs({}, 'x', { controllers: ['driving', null], tia: null, used: 5 });
    expect(t.x.controllers[0]).toBe('driving');
    t = putPrefs(t, 'x', emptyPrefs());
    expect(t).toEqual({});
    let big = {};
    for (let i = 0; i < MAX_PREFS + 5; i++) big = putPrefs(big, `k${i}`, { controllers: ['keypad', null], tia: null, used: i }, MAX_PREFS);
    expect(Object.keys(big)).toHaveLength(MAX_PREFS);
    expect(big).not.toHaveProperty('k0');
    expect(big).toHaveProperty(`k${MAX_PREFS + 4}`);
  });
});

describe('ROM size and core errors', () => {
  it('accepts 512 KB with header and Supercharger multiples', () => {
    expect(sniffRomProblem(new Uint8Array(512 * 1024 + 1024), 'a.bin')).toBeNull();
    expect(MAX_ROM_BYTES).toBeGreaterThanOrEqual(512 * 1024 + 1024);
    for (const n of [1, 2, 4, 8]) expect(sniffRomProblem(new Uint8Array(n * SUPERCHARGER_LOAD), 'sc.bin')).toBeNull();
    expect(sniffRomProblem(new Uint8Array(MAX_ROM_BYTES + 1), 'big.bin')).toMatch(/zu groß/);
  });
  it('explains an exceeded ARM budget in German', () => {
    const m = describeCoreError(new Error('ARM instruction budget exceeded'));
    expect(m).toMatch(/ARM-Programm/);
    expect(m).toMatch(/angehalten/);
    expect(describeCoreError('boom')).toMatch(/angehalten/);
  });
});
