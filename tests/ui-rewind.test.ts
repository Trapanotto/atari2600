import { describe, expect, it } from 'vitest';
import { RewindBuffer, applyXorRle, encodeXorRle } from '../src/ui/rewind';

function rnd(seed: number): () => number {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) >>> 8) & 255;
}

function makeStates(n: number, size: number): Uint8Array[] {
  const r = rnd(7);
  const out: Uint8Array[] = [];
  let cur = new Uint8Array(size);
  for (let i = 0; i < n; i++) {
    cur = cur.slice();
    for (let k = 0; k < 20; k++) cur[r() * size / 256 | 0] = r();
    cur[0] = i & 255;
    out.push(cur);
  }
  return out;
}

describe('xor rle', () => {
  it('round-trips including length changes', () => {
    const a = Uint8Array.from([1, 2, 3, 0, 0, 0, 0, 0, 0, 9, 9, 0, 5]);
    const b = Uint8Array.from([1, 2, 4, 0, 0, 0, 0, 0, 0, 9, 7, 0, 5, 8, 8]);
    const enc = encodeXorRle(a, b);
    const back = new Uint8Array(b.length);
    back.set(a);
    applyXorRle(back, enc);
    expect(Array.from(back)).toEqual(Array.from(b));
  });
  it('is tiny for identical data', () => {
    const a = new Uint8Array(100000);
    expect(encodeXorRle(a, a.slice()).length).toBe(0);
  });
});

describe('RewindBuffer', () => {
  it('pops snapshots newest first, exactly', () => {
    const states = makeStates(50, 5000);
    const rb = new RewindBuffer(100);
    for (const s of states) rb.push(s);
    expect(rb.length).toBe(50);
    for (let i = 49; i >= 0; i--) expect(Array.from(rb.pop() as Uint8Array)).toEqual(Array.from(states[i]));
    expect(rb.pop()).toBeNull();
  });
  it('drops the oldest entries beyond the limit', () => {
    const states = makeStates(40, 2000);
    const rb = new RewindBuffer(10);
    for (const s of states) rb.push(s);
    expect(rb.length).toBe(10);
    for (let i = 39; i >= 30; i--) expect(Array.from(rb.pop() as Uint8Array)).toEqual(Array.from(states[i]));
    expect(rb.pop()).toBeNull();
  });
  it('bounds memory and stays consistent', () => {
    const states = makeStates(300, 20000);
    const rb = new RewindBuffer(1000, 200000);
    for (const s of states) rb.push(s);
    expect(rb.bytes).toBeLessThanOrEqual(200000 + 20000);
    const n = rb.length;
    expect(n).toBeGreaterThan(5);
    for (let i = 0; i < n; i++) expect(Array.from(rb.pop() as Uint8Array)).toEqual(Array.from(states[299 - i]));
  });
  it('supports varying state sizes and push after pop', () => {
    const rb = new RewindBuffer(10);
    const a = Uint8Array.from([1, 2, 3]);
    const b = Uint8Array.from([1, 2, 3, 4, 5]);
    const c = Uint8Array.from([9]);
    rb.push(a); rb.push(b); rb.push(c);
    expect(Array.from(rb.pop() as Uint8Array)).toEqual([9]);
    rb.push(a);
    expect(Array.from(rb.pop() as Uint8Array)).toEqual([1, 2, 3]);
    expect(Array.from(rb.pop() as Uint8Array)).toEqual([1, 2, 3, 4, 5]);
    expect(Array.from(rb.pop() as Uint8Array)).toEqual([1, 2, 3]);
    expect(rb.pop()).toBeNull();
  });
});
