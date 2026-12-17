import { describe, expect, it } from 'vitest';
import { MAX_PER_ROM, MAX_ROMS, loadBreakpoints, parseBreakpoints, saveBreakpoints, type KeyValueStorage } from '../src/ui/breakpoint-store';

const fake = (): KeyValueStorage & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => { data.set(k, v); } };
};

describe('breakpoint store', () => {
  it('round-trips per ROM and keeps ROMs apart', () => {
    const st = fake();
    expect(saveBreakpoints('aaaa-1000', [0x1234, 0x1000, 0x1234], st)).toBe(true);
    expect(saveBreakpoints('bbbb-1000', [0x1ff0], st)).toBe(true);
    expect(loadBreakpoints('aaaa-1000', st)).toEqual([0x1000, 0x1234]);
    expect(loadBreakpoints('bbbb-1000', st)).toEqual([0x1ff0]);
    expect(loadBreakpoints('cccc-1000', st)).toEqual([]);
  });
  it('masks addresses to 13 bits and removes the entry for an empty list', () => {
    const st = fake();
    saveBreakpoints('r', [0xf123], st);
    expect(loadBreakpoints('r', st)).toEqual([0x1123]);
    saveBreakpoints('r', [], st);
    expect(loadBreakpoints('r', st)).toEqual([]);
    expect(parseBreakpoints(st.data.get('atari2600.breakpoints.v1') ?? null)).toEqual({});
  });
  it('survives garbage, missing and throwing storage', () => {
    expect(parseBreakpoints('{not json')).toEqual({});
    expect(parseBreakpoints('[1,2]')).toEqual({});
    expect(parseBreakpoints('{"a":"x","b":[1,"y",-3,2.5,4097]}')).toEqual({ b: [1, 4097] });
    expect(loadBreakpoints('r', null)).toEqual([]);
    const bad: KeyValueStorage = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('quota'); } };
    expect(loadBreakpoints('r', bad)).toEqual([]);
    expect(saveBreakpoints('r', [1], bad)).toBe(false);
    expect(saveBreakpoints('', [1], fake())).toBe(false);
  });
  it('limits the number of ROMs (oldest dropped) and breakpoints per ROM', () => {
    const st = fake();
    for (let i = 0; i < MAX_ROMS + 5; i++) saveBreakpoints(`rom${i}`, [i], st);
    expect(loadBreakpoints('rom0', st)).toEqual([]);
    expect(loadBreakpoints(`rom${MAX_ROMS + 4}`, st)).toEqual([MAX_ROMS + 4]);
    saveBreakpoints('big', Array.from({ length: 200 }, (_, i) => i), st);
    expect(loadBreakpoints('big', st)).toHaveLength(MAX_PER_ROM);
  });
});
