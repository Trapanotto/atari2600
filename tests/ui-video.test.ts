import { describe, expect, it } from 'vitest';
import { LINE_PIXELS, MAX_LINES, VIEWPORT, type VideoFrame } from '../src/core/types';
import { blendPhosphor, composeBeamView, fitPicture, frameToTexels, toTexelPalette } from '../src/ui/video-convert';

const frame = (fill: (row: number, x: number) => number): VideoFrame => {
  const pixels = new Uint8Array(LINE_PIXELS * MAX_LINES);
  for (let r = 0; r < MAX_LINES; r++) for (let x = 0; x < LINE_PIXELS; x++) pixels[r * LINE_PIXELS + x] = fill(r, x);
  return { pixels, lines: 262, number: 1 };
};
const pal = toTexelPalette(Uint32Array.from({ length: 128 }, (_, i) => (i << 16) | (i << 8) | i));
const R = (t: number): number => t & 255;

describe('video', () => {
  it('crops by viewport and maps colour index = pixel >> 1', () => {
    const f = frame((r, x) => ((r === VIEWPORT.NTSC.start && x === 3) ? 0x40 : 0x02));
    const out = new Uint32Array(LINE_PIXELS * VIEWPORT.NTSC.height);
    frameToTexels(f, 'NTSC', pal, out);
    expect(R(out[3])).toBe(0x20);
    expect(R(out[4])).toBe(1);
    expect(out[0] >>> 24).toBe(255);
  });
  it('shows drawn part, dims the rest and marks the beam', () => {
    const prev = frame(() => 0xfe);
    const cur = frame(() => 0x20);
    const out = new Uint32Array(LINE_PIXELS * VIEWPORT.NTSC.height);
    const sl = VIEWPORT.NTSC.start + 10;
    composeBeamView(prev, cur, sl, 68 + 80, 'NTSC', pal, out);
    expect(R(out[5 * LINE_PIXELS + 10])).toBe(0x10);
    expect(R(out[30 * LINE_PIXELS + 10])).toBeLessThan(0x7f);
    expect(R(out[30 * LINE_PIXELS + 10])).toBeGreaterThan(0x30);
    expect(R(out[10 * LINE_PIXELS + 20])).toBe(0x10);
    expect(R(out[10 * LINE_PIXELS + 80])).toBe(255);
  });
  it('blends phosphor towards the previous picture', () => {
    const cur = Uint32Array.from([0xff000000]);
    const acc = Uint32Array.from([0xff0000ff]);
    blendPhosphor(cur, acc, 0.5);
    expect(R(acc[0])).toBeGreaterThan(100);
    expect(R(acc[0])).toBeLessThan(140);
    const same = Uint32Array.from([0xff102030]);
    blendPhosphor(same, same, 0.9);
    expect(same[0]).toBe(0xff102030);
  });
  it('fits 4:3 and snaps to integers in sharp mode', () => {
    const f = fitPicture(1000, 500, 216, false, 1);
    expect(f.cssW / f.cssH).toBeCloseTo(4 / 3, 1);
    expect(f.cssH).toBeLessThanOrEqual(500);
    const s = fitPicture(1000, 700, 216, true, 1);
    expect(s.pxH % 216).toBe(0);
    expect(s.pxW % 160).toBe(0);
    expect(s.pxW / s.pxH).toBeGreaterThan(1.2);
    const tiny = fitPicture(100, 80, 216, true, 1);
    expect(tiny.pxW).toBeGreaterThan(0);
  });
});
