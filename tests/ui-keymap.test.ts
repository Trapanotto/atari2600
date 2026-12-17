import { describe, expect, it } from 'vitest';
import {
  ACTIONS, DEFAULT_KEYMAP, KeyboardState, bindKey, isTypingTarget, normalizeKeyMap, shouldHandleKey,
} from '../src/ui/keymap';

describe('keymap', () => {
  it('has defaults for every action without duplicate codes', () => {
    const seen = new Set<string>();
    for (const a of ACTIONS) {
      expect(DEFAULT_KEYMAP[a.id].length).toBeGreaterThan(0);
      for (const c of DEFAULT_KEYMAP[a.id]) { expect(seen.has(c)).toBe(false); seen.add(c); }
    }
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
    expect(k.down('KeyZ').bound).toBe(false);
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
