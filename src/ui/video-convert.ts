import { LINE_PIXELS, VIEWPORT, type Region, type VideoFrame } from '../core/types';

const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

/** Converts a 0xRRGGBB palette into packed RGBA texels (alpha 255) in memory order R,G,B,A. */
export function toTexelPalette(palette: ArrayLike<number>): Uint32Array {
  const out = new Uint32Array(128);
  for (let i = 0; i < 128; i++) {
    const c = (palette[i] ?? 0) >>> 0;
    const r = (c >> 16) & 255, g = (c >> 8) & 255, b = c & 255;
    out[i] = LITTLE_ENDIAN ? ((255 << 24) | (b << 16) | (g << 8) | r) >>> 0 : ((r << 24) | (g << 16) | (b << 8) | 255) >>> 0;
  }
  return out;
}

function texel(r: number, g: number, b: number): number {
  return LITTLE_ENDIAN ? ((255 << 24) | (b << 16) | (g << 8) | r) >>> 0 : ((r << 24) | (g << 16) | (b << 8) | 255) >>> 0;
}

/** Cropped frame to texels. `out` has LINE_PIXELS * VIEWPORT[region].height entries. */
export function frameToTexels(frame: VideoFrame, region: Region, pal: Uint32Array, out: Uint32Array): void {
  const { start, height } = VIEWPORT[region];
  const px = frame.pixels;
  let o = 0;
  let i = start * LINE_PIXELS;
  const end = (start + height) * LINE_PIXELS;
  for (; i < end; i++) out[o++] = pal[px[i] >> 1];
}

function dim(c: number): number {
  const a = c & 0xff000000;
  return (a | ((c >> 1) & 0x7f7f7f)) + ((c >> 2) & 0x3f3f3f) >>> 0;
}

/**
 * Debugger view while paused: rows already drawn in `cur` shown at full brightness, the part of the
 * previous frame not yet overwritten dimmed, plus a beam marker. `hpos` 68 is the first visible pixel.
 */
export function composeBeamView(
  prev: VideoFrame, cur: VideoFrame, scanline: number, hpos: number,
  region: Region, pal: Uint32Array, out: Uint32Array,
): void {
  const { start, height } = VIEWPORT[region];
  const beamX = hpos - 68;
  for (let y = 0; y < height; y++) {
    const row = start + y;
    const o = y * LINE_PIXELS;
    const s = row * LINE_PIXELS;
    for (let x = 0; x < LINE_PIXELS; x++) {
      const drawn = row < scanline || (row === scanline && x < beamX);
      out[o + x] = drawn ? pal[cur.pixels[s + x] >> 1] : dim(pal[prev.pixels[s + x] >> 1]);
    }
  }
  const my = scanline - start;
  if (my < 0 || my >= height) return;
  const mark = texel(255, 140, 0);
  const put = (x: number, y: number): void => {
    if (x >= 0 && x < LINE_PIXELS && y >= 0 && y < height) out[y * LINE_PIXELS + x] = mark;
  };
  const mx = Math.min(LINE_PIXELS - 1, Math.max(0, beamX));
  put(mx, my);
  for (let d = 1; d <= 2; d++) { put(mx - d, my); put(mx + d, my); put(mx, my - d); put(mx, my + d); }
}

/** Phosphor persistence: acc = cur*(1-k) + acc*k per channel; k in 0..0.95. Writes result into acc. */
export function blendPhosphor(cur: Uint32Array, acc: Uint32Array, k: number): void {
  const k256 = Math.max(0, Math.min(243, Math.round(k * 256)));
  const inv = 256 - k256;
  for (let i = 0; i < cur.length; i++) {
    const c = cur[i], p = acc[i];
    if (c === p) continue;
    const a = (((c & 255) * inv + (p & 255) * k256) >> 8) & 255;
    const b = ((((c >> 8) & 255) * inv + ((p >> 8) & 255) * k256) >> 8) & 255;
    const d = ((((c >> 16) & 255) * inv + ((p >> 16) & 255) * k256) >> 8) & 255;
    acc[i] = (0xff000000 | (d << 16) | (b << 8) | a) >>> 0;
  }
}

export interface FitResult { cssW: number; cssH: number; pxW: number; pxH: number }

/**
 * Largest 4:3 picture fitting into availW x availH CSS pixels. In sharp mode the backing store is an
 * integer multiple of the source (vertical exact, horizontal rounded) so nearest sampling stays crisp.
 */
export function fitPicture(availW: number, availH: number, srcH: number, sharp: boolean, dpr: number): FitResult {
  const aw = Math.max(1, availW), ah = Math.max(1, availH);
  const w = Math.min(aw, (ah * 4) / 3);
  const h = (w * 3) / 4;
  let pxW = Math.max(1, Math.floor(w * dpr));
  let pxH = Math.max(1, Math.floor(h * dpr));
  if (sharp && pxH >= srcH) {
    const sy = Math.max(1, Math.floor(pxH / srcH));
    const sx = Math.max(1, Math.round((srcH * sy * 4) / 3 / LINE_PIXELS));
    pxH = srcH * sy;
    pxW = LINE_PIXELS * sx;
    if (pxW > aw * dpr + 1 && sx > 1) pxW = LINE_PIXELS * (sx - 1);
  }
  return { cssW: pxW / dpr, cssH: pxH / dpr, pxW, pxH };
}
