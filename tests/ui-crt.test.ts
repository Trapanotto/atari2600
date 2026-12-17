import { describe, expect, it } from 'vitest';
import {
  CRT_EXPOSURE, SCAN_FADE_HI, SCAN_FADE_LO, bandFade, maskAmount, maskGain, maskPitch,
  scanlineAmount, scanlineBeam, scanlineGain, sharpBilinear,
} from '../src/ui/crt-math';

/** Mean of scanlineGain over exactly one row, sampled at `n` device pixels with footprint w. */
const rowMean = (w: number, s: number, n = 4096): number => {
  let sum = 0;
  for (let i = 0; i < n; i++) sum += scanlineGain(3 + (i + 0.5) / n, w, s);
  return sum / n;
};
const rowSpread = (w: number, s: number): number => {
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < 200; i++) {
    const g = scanlineGain(7 + i / 200, w, s);
    lo = Math.min(lo, g); hi = Math.max(hi, g);
  }
  return hi - lo;
};

describe('bandFade', () => {
  it('is 0 below the lower and 1 above the upper limit, monotonic in between', () => {
    expect(bandFade(1, SCAN_FADE_LO, SCAN_FADE_HI)).toBe(0);
    expect(bandFade(SCAN_FADE_LO, SCAN_FADE_LO, SCAN_FADE_HI)).toBe(0);
    expect(bandFade(SCAN_FADE_HI, SCAN_FADE_LO, SCAN_FADE_HI)).toBe(1);
    expect(bandFade(8, SCAN_FADE_LO, SCAN_FADE_HI)).toBe(1);
    let prev = 0;
    for (let x = 2; x <= 3; x += 0.05) {
      const v = bandFade(x, SCAN_FADE_LO, SCAN_FADE_HI);
      expect(v).toBeGreaterThanOrEqual(prev);
      prev = v;
    }
  });
});

describe('scanlines', () => {
  it('have no modulation at or below 2 device pixels per row (216 rows in <= 432 px)', () => {
    for (const px of [216, 330, 432]) expect(rowSpread(216 / px, 0.8)).toBeLessThan(1e-9);
  });
  it('have full strength from 3 device pixels per row on', () => {
    expect(scanlineAmount(0.5, 1 / 3)).toBeCloseTo(0.5, 12);
    expect(scanlineAmount(0.5, 1 / 6)).toBeCloseTo(0.5, 12);
    expect(rowSpread(1 / 6, 0.5)).toBeGreaterThan(0.5);
  });
  it('keep the average brightness equal for every size and strength', () => {
    for (const s of [0, 0.35, 1]) {
      for (const w of [0.05, 0.2, 1 / 3, 0.4, 0.45, 0.5, 0.7, 1]) {
        expect(rowMean(w, s)).toBeCloseTo(CRT_EXPOSURE, 3);
      }
    }
  });
  it('integrates the profile over the footprint (wider footprint, smaller peak)', () => {
    const peak = (w: number): number => scanlineBeam(10.5, w);
    expect(peak(0.001)).toBeCloseTo(1, 3);
    expect(peak(0.3)).toBeLessThan(peak(0.1));
    // Mean of the profile over a whole row stays 0.375 whatever the footprint.
    let sum = 0;
    for (let i = 0; i < 1000; i++) sum += scanlineBeam(5 + (i + 0.5) / 1000, 0.3);
    expect(sum / 1000).toBeCloseTo(0.375, 3);
  });
});

describe('shadow mask', () => {
  it('uses whole device pixel pitches in multiples of 3', () => {
    for (const ppt of [1, 2, 3.1, 5, 6, 11.9, 12, 18, 30]) {
      const p = maskPitch(ppt);
      expect(Number.isInteger(p)).toBe(true);
      expect(p % 3).toBe(0);
    }
    expect(maskPitch(4)).toBe(3);
    expect(maskPitch(12)).toBe(6);
  });
  it('fades out at small sizes (330-500 px wide = 2-3.1 px per column)', () => {
    expect(maskAmount(0.5, 330 / 160)).toBe(0);
    expect(maskAmount(0.5, 480 / 160)).toBe(0);
    expect(maskAmount(0.5, 1000 / 160)).toBe(0.5);
    expect(maskAmount(0.5, 640 / 160)).toBeGreaterThan(0);
  });
  it('keeps the mean brightness of every channel at 1', () => {
    for (const pitch of [3, 6, 9]) {
      for (const amt of [0, 0.15, 1]) {
        for (let ch = 0; ch < 3; ch++) {
          let sum = 0;
          for (let x = 0; x < pitch; x++) sum += maskGain(x, pitch, amt, ch);
          expect(sum / pitch).toBeCloseTo(1, 12);
        }
      }
    }
  });
});

describe('sharpBilinear', () => {
  it('returns the texel centre away from borders', () => {
    expect(sharpBilinear(10.5, 0.2)).toBeCloseTo(10.5, 12);
    expect(sharpBilinear(10.8, 0.2)).toBeCloseTo(10.5, 12);
    expect(sharpBilinear(10.2, 0.2)).toBeCloseTo(10.5, 12);
  });
  it('blends 50:50 exactly on a border and transitions linearly across the footprint', () => {
    expect(sharpBilinear(11, 0.4)).toBeCloseTo(11, 12);
    expect(sharpBilinear(11 - 0.1, 0.4)).toBeCloseTo(10.75, 12);
    expect(sharpBilinear(11 + 0.1, 0.4)).toBeCloseTo(11.25, 12);
  });
  it('is continuous and monotonic', () => {
    let prev = -Infinity;
    for (let p = 5; p < 8; p += 0.01) {
      const v = sharpBilinear(p, 0.45);
      expect(v).toBeGreaterThanOrEqual(prev - 1e-12);
      prev = v;
    }
  });
  it('gives equal total weight to unevenly wide device pixel columns', () => {
    // 160 texels onto 331 pixels: every texel is covered by 2 or 3 pixels; the mean over all pixels
    // of the sampled position equals the plain linear mapping within a small fraction of a texel.
    const n = 331, w = 160 / n;
    let err = 0;
    for (let i = 0; i < n; i++) err += sharpBilinear((i + 0.5) * w, w) - (i + 0.5) * w;
    expect(Math.abs(err / n)).toBeLessThan(0.02);
  });
});
