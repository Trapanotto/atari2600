import { describe, expect, it } from 'vitest';
import { defaultSettings, loadSettings, normalizeSettings, saveSettings } from '../src/ui/settings';

describe('settings', () => {
  it('returns defaults for invalid input', () => {
    expect(normalizeSettings(undefined)).toEqual(defaultSettings());
    expect(normalizeSettings('x')).toEqual(defaultSettings());
  });
  it('validates and clamps field by field', () => {
    const s = normalizeSettings({ volume: 9, scanlines: 'a', controllers: ['paddles', 'x'], touch: 'on', difficultyA: [true], keymap: 3 });
    expect(s.volume).toBe(1);
    expect(s.scanlines).toBe(defaultSettings().scanlines);
    expect(s.controllers).toEqual(['paddles', 'joystick']);
    expect(s.touch).toBe('on');
    expect(s.difficultyA).toEqual([true, false]);
    expect(s.keymap['p0.up']).toEqual(['ArrowUp']);
  });
  it('survives a missing or throwing localStorage', () => {
    expect(loadSettings()).toEqual(defaultSettings());
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem() { throw new Error('blocked'); },
      setItem() { throw new Error('quota'); },
    };
    expect(loadSettings()).toEqual(defaultSettings());
    expect(() => saveSettings(defaultSettings())).not.toThrow();
    delete (globalThis as { localStorage?: unknown }).localStorage;
  });
  it('round-trips through storage', () => {
    const store = new Map<string, string>();
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
    };
    const s = defaultSettings();
    s.crt = false; s.volume = 0.25;
    saveSettings(s);
    expect(loadSettings()).toEqual(s);
    delete (globalThis as { localStorage?: unknown }).localStorage;
  });
});
