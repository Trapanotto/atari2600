import { CPU_HZ, type Region } from '../core/types';

/** Real duration of a frame with `lines` scanlines: lines * 228 colour clocks at cpuHz * 3. */
export function frameDurationMs(region: Region, lines: number): number {
  const l = Number.isFinite(lines) && lines >= 200 && lines <= 342 ? lines : region === 'NTSC' ? 262 : 312;
  return (l * 228 * 1000) / (CPU_HZ[region] * 3);
}

/** Time accumulator: turns requestAnimationFrame timestamps into a number of emulated frames. */
export class Pacer {
  private acc = 0;
  private last: number | null = null;
  constructor(private readonly maxDeltaMs = 100, private readonly maxFrames = 4) {}

  reset(): void {
    this.acc = 0;
    this.last = null;
  }

  /** Returns how many frames to emulate now. Large gaps (suspended tab) are clamped, not caught up. */
  advance(now: number, frameMs: number): number {
    if (this.last === null) {
      this.last = now;
      return 0;
    }
    let dt = now - this.last;
    this.last = now;
    if (!(dt > 0)) dt = 0;
    if (dt > this.maxDeltaMs) dt = this.maxDeltaMs;
    this.acc += dt;
    let n = 0;
    while (this.acc >= frameMs && n < this.maxFrames) {
      this.acc -= frameMs;
      n++;
    }
    if (this.acc >= frameMs) this.acc = 0;
    return n;
  }
}
