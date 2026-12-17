import type { Region } from './types';

/**
 * TIA colour palettes. Index = (hue << 3) | luma, where hue is 0..15 and luma 0..7
 * (the colour register value is hue << 4 | luma << 1, so index = colour register >> 1).
 *
 * NTSC is a table. PAL is generated: luma level Y = (luma / 7) ^ 0.7 (0 for luma 0), and the chroma
 * of each hue is a YIQ vector at a fixed angle. Channels are clamped to [0, 1]. Angles are
 * approximations of the commonly seen TIA hue wheel, not measured values.
 * SECAM has 8 colours that depend only on the luma bits.
 */

/** Commonly used NTSC TIA palette, one row per hue, luma ascending. */
const NTSC_COLOURS: readonly number[] = [
  0x000000, 0x4a4a4a, 0x6f6f6f, 0x8e8e8e, 0xaaaaaa, 0xc0c0c0, 0xd6d6d6, 0xececec,
  0x484800, 0x69690f, 0x86861d, 0xa2a22a, 0xbbbb35, 0xd2d240, 0xe8e84a, 0xfcfc54,
  0x7c2c00, 0x904811, 0xa26221, 0xb47a30, 0xc3903d, 0xd2a44a, 0xdfb755, 0xecc860,
  0x901c00, 0xa33915, 0xb55328, 0xc66c3a, 0xd5824a, 0xe39759, 0xf0aa67, 0xfcbc74,
  0x940000, 0xa71a1a, 0xb83232, 0xc84848, 0xd65c5c, 0xe46f6f, 0xf08080, 0xfc9090,
  0x840064, 0x97197a, 0xa8308f, 0xb846a2, 0xc659b3, 0xd46cc3, 0xe07cd2, 0xec8ce0,
  0x500084, 0x68199a, 0x7d30ad, 0x9246c0, 0xa459d0, 0xb56ce0, 0xc57cee, 0xd48cfc,
  0x140090, 0x331aa3, 0x4e32b5, 0x6848c6, 0x7f5cd5, 0x956fe3, 0xa980f0, 0xbc90fc,
  0x000094, 0x181aa7, 0x2d32b8, 0x4248c8, 0x545cd6, 0x656fe4, 0x7580f0, 0x8490fc,
  0x001c88, 0x183b9d, 0x2d57b0, 0x4272c2, 0x548ad2, 0x65a0e1, 0x75b5ef, 0x84c8fc,
  0x003064, 0x185080, 0x2d6d98, 0x4288b0, 0x54a0c5, 0x65b7d9, 0x75cceb, 0x84e0fc,
  0x004030, 0x18624e, 0x2d8169, 0x429e82, 0x54b899, 0x65d1ae, 0x75e7c2, 0x84fcd4,
  0x004400, 0x1a661a, 0x328432, 0x48a048, 0x5cba5c, 0x6fd26f, 0x80e880, 0x90fc90,
  0x143c00, 0x355f18, 0x527e2d, 0x6e9c42, 0x87b754, 0x9ed065, 0xb4e775, 0xc8fc84,
  0x303800, 0x505916, 0x6d762b, 0x88923e, 0xa0ab4f, 0xb7c25f, 0xccd86e, 0xe0ec7c,
  0x482c00, 0x694d14, 0x866a26, 0xa28638, 0xbb9f47, 0xd2b656, 0xe8cc63, 0xfce070,
];

/** YIQ angle in degrees per PAL hue; hues 0, 1, E, F are grey. */
const PAL_ANGLE: readonly (number | null)[] = [
  null, null, 330, 285, 15, 230, 40, 175, 75, 145, 105, 125, 88, 135, null, null,
];

/** Chroma amplitude in YIQ units. */
const CHROMA = 0.35;

/** SECAM colours by luma (index = luma). */
const SECAM_COLOURS: readonly number[] = [
  0x000000, 0x2121ff, 0xf03c79, 0xff50ff, 0x7fff00, 0x7fffff, 0xffff3f, 0xffffff,
];

const cache = new Map<Region, Uint32Array>();

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

function yiqColour(angle: number | null, y: number): number {
  let r = y;
  let g = y;
  let b = y;
  if (angle !== null && y > 0) {
    const th = (angle * Math.PI) / 180;
    const i = CHROMA * Math.cos(th);
    const q = CHROMA * Math.sin(th);
    r = y + 0.956 * i + 0.621 * q;
    g = y - 0.272 * i - 0.647 * q;
    b = y - 1.106 * i + 1.703 * q;
  }
  const to8 = (v: number): number => Math.round(clamp01(v) * 255);
  return (to8(r) << 16) | (to8(g) << 8) | to8(b);
}

function build(region: Region): Uint32Array {
  const out = new Uint32Array(128);
  for (let hue = 0; hue < 16; hue++) {
    for (let luma = 0; luma < 8; luma++) {
      const index = (hue << 3) | luma;
      if (region === 'SECAM') {
        out[index] = SECAM_COLOURS[luma];
        continue;
      }
      if (region === 'NTSC') {
        out[index] = NTSC_COLOURS[index];
        continue;
      }
      const y = luma === 0 ? 0 : Math.pow(luma / 7, 0.7);
      const angle = PAL_ANGLE[hue];
      out[index] = yiqColour(angle, y) >>> 0;
    }
  }
  return out;
}

/** 128 entries, 0xRRGGBB, index = (hue << 3) | luma. Arrays are cached; do not modify them. */
export function getPalette(region: Region): Uint32Array {
  let p = cache.get(region);
  if (!p) {
    p = build(region);
    cache.set(region, p);
  }
  return p;
}
