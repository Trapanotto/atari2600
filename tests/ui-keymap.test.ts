import { describe, expect, it } from 'vitest';
import {
  ACTIONS, DEFAULT_KEYMAP, KeyboardState, actionEnabled, bindKey, findConflicts, isTypingTarget, keyLabel, keypadAction, normalizeKeyMap, shouldHandleKey,
} from '../src/ui/keymap';
import { CONTROLLER_TYPES } from '../src/ui/controllers';
import type { ControllerType } from '../src/core/types';

describe('keymap', () => {
  it('has defaults for every action', () => {
    for (const a of ACTIONS) expect(DEFAULT_KEYMAP[a.id].length).toBeGreaterThan(0);
    expect(ACTIONS.length).toBe(18 + 24);
  });
  it('has no duplicate codes among keys that are active at the same time, except keypad left with joystick right', () => {
    // Every pair of attached types except the documented overlap (left keypad uses W A S D of the right joystick).
    for (const l of CONTROLLER_TYPES) for (const r of CONTROLLER_TYPES) {
      const c = findConflicts(DEFAULT_KEYMAP, [l, r]);
      const expected = l === 'keypad' && r !== 'keypad' && r !== 'none';
      if (!expected) expect(c, `${l}/${r}`).toEqual([]);
      else expect(c.map((x) => x.code).sort()).toEqual(['KeyA', 'KeyD', 'KeyS', 'KeyW']);
    }
  });
  it('evaluates only the bindings of attached controllers', () => {
    const types: [ControllerType, ControllerType] = ['keypad', 'none'];
    const k = new KeyboardState(DEFAULT_KEYMAP, (a) => actionEnabled(a, types));
    expect(k.down('KeyW').bound).toBe(true);
    expect(k.isActive(keypadAction(0, 4))).toBe(true);
    expect(k.isActive('p1.up')).toBe(false);
    expect(k.down('Numpad7').bound).toBe(false);
    expect(k.down('ArrowUp').bound).toBe(false);
    const j = new KeyboardState(DEFAULT_KEYMAP, (a) => actionEnabled(a, ['joystick', 'joystick']));
    j.down('KeyW');
    expect(j.isActive('p1.up')).toBe(true);
    expect(j.isActive(keypadAction(0, 4))).toBe(false);
    expect(j.down('Digit1').bound).toBe(false);
  });
  it('binding respects which controllers are attached', () => {
    const joy = bindKey(DEFAULT_KEYMAP, 'kp0.1', 'KeyW');
    expect(joy['kp0.1']).toEqual(['KeyW']);
    expect(joy['p1.up']).toEqual(['KeyW']);
    const pad = bindKey(DEFAULT_KEYMAP, 'kp0.1', 'KeyW', ['keypad', 'keypad']);
    expect(pad['kp0.5']).toEqual([]);
    expect(pad['p1.up']).toEqual(['KeyW']);
  });
  it('names keys', () => {
    expect(keyLabel('Numpad7')).toBe('Num 7');
    expect(keyLabel('NumpadEnter')).toBe('Num Eingabe');
    expect(keyLabel('Digit1')).toBe('1');
  });
  it('normalizes garbage', () => {
    expect(normalizeKeyMap(null)['p0.up']).toEqual(['ArrowUp']);
    const m = normalizeKeyMap({ 'p0.up': ['KeyI'], 'p0.down': 5, bogus: ['x'] });
    expect(m['p0.up']).toEqual(['KeyI']);
    expect(m['p0.down']).toEqual(['ArrowDown']);
  });
  it('binding a key removes it from other actions', () => {
    const m = bindKey(DEFAULT_KEYMAP, 'p1.fire', 'Space');
    expect(m['p1.fire']).toEqual(['Space']);
    expect(m['p0.fire']).not.toContain('Space');
  });
  it('tracks held keys and releases all', () => {
    const k = new KeyboardState(DEFAULT_KEYMAP);
    expect(k.down('ArrowUp')).toEqual({ bound: true, fresh: true });
    expect(k.down('ArrowUp').fresh).toBe(false);
    expect(k.isActive('p0.up')).toBe(true);
    k.down('ControlLeft');
    expect(k.isActive('p0.fire')).toBe(true);
    k.releaseAll();
    expect(k.isActive('p0.up')).toBe(false);
    expect(k.down('KeyU').bound).toBe(false);
  });
  it('does not steer from form fields', () => {
    expect(isTypingTarget('INPUT', 'text', false)).toBe(true);
    expect(isTypingTarget('TEXTAREA', '', false)).toBe(true);
    expect(isTypingTarget('SELECT', '', false)).toBe(true);
    expect(isTypingTarget('DIV', '', true)).toBe(true);
    expect(isTypingTarget('INPUT', 'checkbox', false)).toBe(false);
    expect(isTypingTarget('BUTTON', '', false)).toBe(false);
  });
  it('leaves browser shortcuts alone', () => {
    expect(shouldHandleKey('KeyR', true, false, false)).toBe(false);
    expect(shouldHandleKey('ArrowUp', true, false, false)).toBe(true);
    expect(shouldHandleKey('ControlLeft', true, false, false)).toBe(true);
    expect(shouldHandleKey('KeyD', false, true, false)).toBe(false);
  });
});
