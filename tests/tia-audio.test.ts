import { describe, expect, it } from 'vitest';
import { Tia } from '../src/core/tia';
import { AudioOutput, MIX_TABLE } from '../src/core/tia/audio';
import { createInputState } from '../src/core/types';

const AUDC0 = 0x15, AUDF0 = 0x17, AUDV0 = 0x19, AUDC1 = 0x16, AUDV1 = 0x1a;

function samples(audc: number, audf: number, lines: number): Float32Array {
  const t = new Tia(createInputState());
  t.write(AUDC0, audc);
  t.write(AUDF0, audf);
  t.write(AUDV0, 15);
  for (let i = 0; i < lines * 228; i++) t.clock();
  const out = new Float32Array(t.audio.available);
  t.audio.drain(out);
  return out;
}

/** Smallest period of the sequence after skipping a warm-up. */
function period(seq: Float32Array, skip: number): number {
  const s = Array.from(seq.subarray(skip), (v): number => (v > 0 ? 1 : 0));
  for (let p = 1; p <= s.length / 2; p++) {
    let ok = true;
    for (let i = 0; i + p < s.length; i++) if (s[i] !== s[i + p]) { ok = false; break; }
    if (ok) return p;
  }
  return -1;
}

describe('TIA audio', () => {
  it('produces two samples per scanline', () => {
    expect(samples(4, 0, 100).length).toBe(200);
  });

  // Periods with AUDF = 0, in audio clocks (= samples), per AUDC.
  const known: [number, number][] = [
    [0x1, 15], [0x2, 465], [0x3, 465], [0x4, 2], [0x5, 2], [0x6, 31], [0x7, 31],
    [0x8, 511], [0x9, 31], [0xa, 31], [0xc, 6], [0xd, 6], [0xe, 93], [0xf, 93],
  ];

  it.each(known)('AUDC %i has period %i', (audc, p) => {
    const s = samples(audc, 0, 3000);
    expect(period(s, 1100)).toBe(p);
  });

  it('AUDC 0 and 11 output the volume level constantly', () => {
    for (const c of [0, 11]) {
      const s = samples(c, 5, 50);
      expect(s.subarray(20).every((v) => v === MIX_TABLE[15])).toBe(true);
    }
  });

  it('AUDF divides the frequency by AUDF+1', () => {
    for (const f of [1, 3, 7, 31]) {
      expect(period(samples(4, f, 400), 100)).toBe(2 * (f + 1));
    }
    expect(period(samples(1, 2, 1000), 100)).toBe(45);
  });

  it('div31 duty cycle is 13:18 and the pure tones are square', () => {
    const s = Array.from(samples(6, 0, 200).subarray(100, 100 + 62), (v): number => (v > 0 ? 1 : 0));
    expect(s.reduce((a, b) => a + b, 0)).toBe(26);
    const c = Array.from(samples(12, 0, 200).subarray(100, 100 + 60), (v): number => (v > 0 ? 1 : 0));
    expect(c.reduce((a, b) => a + b, 0)).toBe(30);
  });

  it('mixes both channels non-linearly', () => {
    expect(MIX_TABLE[0]).toBe(0);
    expect(MIX_TABLE[30]).toBeCloseTo(1, 6);
    expect(MIX_TABLE[15]).toBeCloseTo(2 / 3, 6); // one channel wide open: s / (s + 30), normalised
    for (let i = 1; i <= 30; i++) expect(MIX_TABLE[i]).toBeGreaterThan(MIX_TABLE[i - 1]);
    const t = new Tia(createInputState());
    t.write(AUDC0, 0); t.write(AUDC1, 0); t.write(AUDV0, 15); t.write(AUDV1, 15);
    for (let i = 0; i < 228 * 4; i++) t.clock();
    const out = new Float32Array(8);
    const n = t.audio.drain(out);
    expect(n).toBe(8);
    expect(out[7]).toBeCloseTo(1, 6);
  });

  /** Conducting (1) / off (0) per audio clock with AUDF = 0. */
  const bits = (audc: number, lines: number): number[] => Array.from(samples(audc, 0, lines), (v): number => (v > 0 ? 1 : 0));

  it.each([[0x1, 3, 4], [0x8, 5, 9], [0x9, 3, 5]])('AUDC %i follows the LFSR recurrence s[n] = s[n-%i] ^ s[n-%i]', (audc, a, b) => {
    const s = bits(audc, 800);
    for (let i = 600; i < s.length; i++) expect(s[i]).toBe(s[i - a] ^ s[i - b]);
  });

  it('div31 modes: AUDC 6 and 14 toggle, AUDC 10 follows the noise tap (18 of 31 conducting)', () => {
    const count = (audc: number, n: number) => bits(audc, 400).slice(300, 300 + n).reduce((a, b) => a + b, 0);
    expect(count(0x6, 31)).toBe(13);
    expect(count(0xa, 31)).toBe(18);
    expect(count(0xe, 93)).toBe(44);
  });

  it('AUDC 0 parks the shared pulse register at the conducting level after any mode', () => {
    for (const from of [0x1, 0x4, 0x8, 0xc, 0xf]) {
      const t = new Tia(createInputState());
      t.write(AUDC0, from); t.write(AUDV0, 15);
      for (let i = 0; i < 37 * 228; i++) t.clock();
      t.write(AUDC0, 0);
      for (let i = 0; i < 3 * 228; i++) t.clock(); // 6 audio clocks
      t.audio.drain(new Float32Array(1000));
      for (let i = 0; i < 20 * 228; i++) t.clock();
      const out = new Float32Array(40);
      expect(t.audio.drain(out)).toBe(40);
      expect(out.every((v) => v === MIX_TABLE[15]), `from AUDC ${from}`).toBe(true);
    }
  });

  it('AudioOutput ring buffer drops the oldest samples and drains in order', () => {
    const a = new AudioOutput();
    const N = 16384;
    for (let i = 0; i < N + 10; i++) a.push(i);
    expect(a.available).toBe(N);
    const t = new Float32Array(5);
    expect(a.drain(t)).toBe(5);
    expect(Array.from(t)).toEqual([10, 11, 12, 13, 14]);
    const rest = new Float32Array(N);
    expect(a.drain(rest)).toBe(N - 5);
    expect(rest[N - 6]).toBe(N + 9);
    expect(a.available).toBe(0);
    // wrap-around drain
    for (let i = 0; i < 100; i++) a.push(i);
    const u = new Float32Array(100);
    expect(a.drain(u)).toBe(100);
    expect(u[99]).toBe(99);
  });
});
