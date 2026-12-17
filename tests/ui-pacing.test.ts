import { describe, expect, it } from 'vitest';
import { Pacer, frameDurationMs } from '../src/ui/pacing';

describe('frameDurationMs', () => {
  it('matches the real frame rates', () => {
    expect(1000 / frameDurationMs('NTSC', 262)).toBeCloseTo(59.92, 1);
    expect(1000 / frameDurationMs('PAL', 312)).toBeCloseTo(49.84, 1);
  });
  it('falls back to defaults for nonsense line counts', () => {
    expect(frameDurationMs('NTSC', 0)).toBe(frameDurationMs('NTSC', 262));
  });
});

describe('Pacer', () => {
  const frame = frameDurationMs('NTSC', 262);
  const run = (hz: number, seconds: number): number => {
    const p = new Pacer();
    let frames = 0;
    for (let t = 0; t <= seconds * 1000; t += 1000 / hz) frames += p.advance(t, frame);
    return frames;
  };
  it('runs the real rate independent of monitor refresh', () => {
    for (const hz of [30, 60, 75, 120, 144, 240]) {
      const expected = (10 * 1000) / frame;
      const got = run(hz, 10);
      expect(Math.abs(got - expected)).toBeLessThanOrEqual(hz === 30 ? 90 : 3);
    }
  });
  it('clamps after a long pause instead of catching up', () => {
    const p = new Pacer();
    p.advance(0, frame);
    expect(p.advance(60000, frame)).toBeLessThanOrEqual(4);
    expect(p.advance(60016, frame)).toBeLessThanOrEqual(1);
  });
  it('ignores backwards time', () => {
    const p = new Pacer();
    p.advance(100, frame);
    expect(p.advance(50, frame)).toBe(0);
  });
});
