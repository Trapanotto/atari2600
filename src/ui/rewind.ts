/**
 * Rewind buffer for savestate snapshots. The newest snapshot is kept in full, every older one as an
 * XOR delta against its successor (zero-run-length coded), so rewinding is a plain stack pop and the
 * oldest entry can be dropped without touching the others.
 */

function pushVarint(out: number[], v: number): void {
  while (v >= 0x80) { out.push((v & 0x7f) | 0x80); v >>>= 7; }
  out.push(v);
}

/** Encodes a XOR image as tokens [zeroRun varint][literalLen varint][literal bytes]. */
export function encodeXorRle(a: Uint8Array, b: Uint8Array): Uint8Array {
  const n = Math.max(a.length, b.length);
  const out: number[] = [];
  let i = 0;
  const x = (k: number): number => (k < a.length ? a[k] : 0) ^ (k < b.length ? b[k] : 0);
  while (i < n) {
    let z = 0;
    while (i < n && x(i) === 0) { i++; z++; }
    if (i >= n) break;
    const lit: number[] = [];
    let zeros = 0;
    while (i < n) {
      const v = x(i);
      if (v === 0) {
        // Absorb short zero gaps into the literal to avoid token overhead.
        zeros++;
        if (zeros > 4) break;
        lit.push(0);
      } else {
        zeros = 0;
        lit.push(v);
      }
      i++;
    }
    // Trim trailing zeros that were speculatively absorbed.
    while (lit.length && lit[lit.length - 1] === 0 && zeros > 0) { lit.pop(); zeros--; i--; }
    pushVarint(out, z);
    pushVarint(out, lit.length);
    for (const v of lit) out.push(v);
  }
  return Uint8Array.from(out);
}

/** Applies an encoded XOR image onto `dest` in place (bytes beyond dest.length are ignored). */
export function applyXorRle(dest: Uint8Array, enc: Uint8Array): void {
  let p = 0, pos = 0;
  const varint = (): number => {
    let v = 0, s = 0;
    for (;;) {
      const b = enc[p++];
      v |= (b & 0x7f) << s;
      if (b < 0x80) return v >>> 0;
      s += 7;
    }
  };
  while (p < enc.length) {
    pos += varint();
    const len = varint();
    for (let k = 0; k < len; k++, pos++) if (pos < dest.length) dest[pos] ^= enc[p + k];
    p += len;
  }
}

interface Delta { enc: Uint8Array; len: number }

export class RewindBuffer {
  private head: Uint8Array | null = null;
  private deltas: Delta[] = [];
  private first = 0;
  private deltaBytes = 0;

  constructor(readonly maxSnapshots = 900, readonly maxBytes = 48 * 1024 * 1024) {}

  get length(): number { return this.deltas.length - this.first + (this.head ? 1 : 0); }
  get bytes(): number { return this.deltaBytes + (this.head?.length ?? 0); }

  clear(): void {
    this.head = null;
    this.deltas = [];
    this.first = 0;
    this.deltaBytes = 0;
  }

  push(state: Uint8Array): void {
    if (this.head) {
      const enc = encodeXorRle(this.head, state);
      this.deltas.push({ enc, len: this.head.length });
      this.deltaBytes += enc.length;
    }
    this.head = state.slice();
    this.trim();
  }

  /** Removes and returns the newest snapshot; the previous one becomes the newest. */
  pop(): Uint8Array | null {
    const cur = this.head;
    if (!cur) return null;
    if (this.deltas.length > this.first) {
      const d = this.deltas.pop() as Delta;
      this.deltaBytes -= d.enc.length;
      const prev = new Uint8Array(d.len);
      prev.set(cur.subarray(0, Math.min(cur.length, d.len)));
      applyXorRle(prev, d.enc);
      this.head = prev;
    } else {
      this.head = null;
      this.deltas = [];
      this.first = 0;
    }
    return cur;
  }

  private trim(): void {
    while (this.length > this.maxSnapshots || (this.bytes > this.maxBytes && this.deltas.length > this.first)) {
      const d = this.deltas[this.first];
      this.deltaBytes -= d.enc.length;
      (this.deltas as (Delta | undefined)[])[this.first] = undefined;
      this.first++;
    }
    if (this.first > 256 && this.first * 2 > this.deltas.length) {
      this.deltas = this.deltas.slice(this.first);
      this.first = 0;
    }
  }
}
