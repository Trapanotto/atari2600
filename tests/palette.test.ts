import { describe, it, expect } from 'vitest';
import { getPalette } from '../src/core/palette';
import type { Region } from '../src/core/types';

const REGIONS: Region[] = ['NTSC', 'PAL', 'SECAM'];
const idx = (hue: number, luma: number): number => (hue << 3) | luma;
const rgb = (v: number) => ({ r: (v >> 16) & 0xff, g: (v >> 8) & 0xff, b: v & 0xff });
const brightness = (v: number): number => {
  const { r, g, b } = rgb(v);
  return 0.299 * r + 0.587 * g + 0.114 * b;
};

describe('palette', () => {
  it.each(REGIONS)('%s has 128 entries of 0xRRGGBB', (region) => {
    const p = getPalette(region);
    expect(p).toBeInstanceOf(Uint32Array);
    expect(p).toHaveLength(128);
    for (const v of p) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(0xffffff);
    }
  });

  it('caches the arrays per region', () => {
    expect(getPalette('NTSC')).toBe(getPalette('NTSC'));
    expect(getPalette('PAL')).not.toBe(getPalette('NTSC'));
  });

  it('PAL hues at mid luma match their names', () => {
    const p = getPalette('PAL');
    const order = (hue: number) => {
      const { r, g, b } = rgb(p[idx(hue, 3)]);
      return [['r', r], ['g', g], ['b', b]].sort((x, y) => Number(y[1]) - Number(x[1])).map((x) => x[0]).join('');
    };
    expect(order(2)).toBe('rgb'); // gold
    expect(order(4)).toBe('rgb'); // orange
    expect(order(5)[0]).toBe('g'); // green
    expect(order(6)[0]).toBe('r'); // red
    expect(order(9)).toBe('bgr'); // cyan-blue
    expect(order(0xb)).toBe('bgr'); // blue
    expect(order(0xd)[0]).toBe('b'); // blue
  });

  it('NTSC hue 0 is grey, brightest at luma 7', () => {
    const p = getPalette('NTSC');
    for (let luma = 0; luma < 8; luma++) {
      const { r, g, b } = rgb(p[idx(0, luma)]);
      expect(r).toBe(g);
      expect(g).toBe(b);
    }
    expect(p[idx(0, 7)]).toBe(0xececec);
    for (let luma = 1; luma < 8; luma++) {
      expect(brightness(p[idx(0, luma)])).toBeGreaterThan(brightness(p[idx(0, luma - 1)]));
    }
  });

  it.each(['NTSC', 'PAL'] as Region[])('%s: brightness never decreases with luma, for every hue', (region) => {
    const p = getPalette(region);
    for (let hue = 0; hue < 16; hue++) {
      for (let luma = 1; luma < 8; luma++) {
        expect(brightness(p[idx(hue, luma)])).toBeGreaterThanOrEqual(brightness(p[idx(hue, luma - 1)]));
      }
      expect(brightness(p[idx(hue, 7)])).toBeGreaterThan(brightness(p[idx(hue, 0)]));
    }
  });

  it('NTSC hue order is plausible at mid luma', () => {
    const p = getPalette('NTSC');
    const dominant = (hue: number, luma: number) => {
      const { r, g, b } = rgb(p[idx(hue, luma)]);
      if (r >= g && r >= b) return 'red';
      if (g >= r && g >= b) return 'green';
      return 'blue';
    };
    for (const luma of [3, 4]) {
      expect(dominant(4, luma)).toBe('red');
      expect(dominant(8, luma)).toBe('blue');
      expect(dominant(0xc, luma)).toBe('green');
    }
    // gold/yellow: red and green high, blue low
    const gold = rgb(p[idx(1, 4)]);
    expect(gold.b).toBeLessThan(gold.r);
    expect(gold.b).toBeLessThan(gold.g);
  });

  it('colour hues are not grey', () => {
    const p = getPalette('NTSC');
    for (let hue = 1; hue < 16; hue++) {
      const { r, g, b } = rgb(p[idx(hue, 4)]);
      expect(r === g && g === b, `hue ${hue}`).toBe(false);
    }
  });

  it('PAL hues 0, 1, E and F are grey', () => {
    const p = getPalette('PAL');
    for (const hue of [0, 1, 0xe, 0xf]) {
      for (let luma = 0; luma < 8; luma++) {
        const { r, g, b } = rgb(p[idx(hue, luma)]);
        expect(r === g && g === b, `hue ${hue} luma ${luma}`).toBe(true);
      }
    }
  });

  it('SECAM colours depend only on luma', () => {
    const p = getPalette('SECAM');
    for (let hue = 0; hue < 16; hue++) {
      for (let luma = 0; luma < 8; luma++) {
        expect(p[idx(hue, luma)]).toBe(p[luma]);
      }
    }
    expect(Array.from(p.slice(0, 8))).toEqual([
      0x000000, 0x2121ff, 0xf03c79, 0xff50ff, 0x7fff00, 0x7fffff, 0xffff3f, 0xffffff,
    ]);
  });
});
