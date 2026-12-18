/**
 * Band-limited CRT maths. The fragment shader in renderer.ts evaluates exactly these functions
 * (the constants are interpolated into the GLSL source), so they can be tested without a GPU.
 *
 * Idea: a periodic pattern (scanlines, shadow mask) sampled once per device pixel aliases into
 * wavy bands as soon as its period approaches two device pixels. Instead of point-sampling, the
 * scanline profile is integrated analytically over the footprint of the output pixel (a box of
 * `w` source rows) and, in addition, faded to its constant average once the rows get too small
 * to be resolved.
 */

/** Below this many device pixels per source row the scanline modulation is gone completely. */
export const SCAN_FADE_LO = 2;
/** From this many device pixels per source row the scanline modulation has full strength. */
export const SCAN_FADE_HI = 3;
/** Device pixels per source column below which the shadow mask is off / above which it is fully on. */
export const MASK_FADE_LO = 3;
export const MASK_FADE_HI = 5;
/** Constant exposure applied in CRT mode (headroom for the bright beam centre). */
export const CRT_EXPOSURE = 0.96;

/** Mean of the beam profile over one row: 0.375 (see scanlineBeam). */
export const BEAM_MEAN = 0.375;

export function smoothstep(lo: number, hi: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - lo) / (hi - lo)));
  return t * t * (3 - 2 * t);
}

/** Fade factor 0..1 for a pattern whose period is `pxPerPeriod` device pixels. */
export function bandFade(pxPerPeriod: number, lo: number, hi: number): number {
  return smoothstep(lo, hi, pxPerPeriod);
}

function sinc(x: number): number {
  const a = Math.PI * x;
  return a < 1e-4 ? 1 : Math.sin(a) / a;
}

/**
 * Beam brightness profile of one source row, integrated over a footprint of `w` rows centred at the
 * continuous row coordinate `y` (row k has its centre at y = k + 0.5). The profile is
 * cos^4 of half the phase, i.e. 0.375 + 0.5 cos(t) + 0.125 cos(2t) with t = 2 pi (y - 0.5),
 * whose box average is cos(kt) * sinc(k w) per harmonic k. Mean over a row: 0.375, peak 1.
 */
export function scanlineBeam(y: number, w: number): number {
  const f = y - Math.floor(y);
  const t = 2 * Math.PI * (f - 0.5);
  return BEAM_MEAN + 0.5 * Math.cos(t) * sinc(w) + 0.125 * Math.cos(2 * t) * sinc(2 * w);
}

/** Scanline modulation strength actually used: slider value times the Nyquist fade. */
export function scanlineAmount(strength: number, w: number): number {
  const pxPerRow = 1 / Math.max(w, 1e-4);
  return strength * bandFade(pxPerRow, SCAN_FADE_LO, SCAN_FADE_HI);
}

/**
 * Brightness factor for the scanlines at row coordinate `y` with footprint `w` rows per device pixel.
 * Normalised so that the mean over a row is CRT_EXPOSURE for every strength and every footprint.
 */
export function scanlineGain(y: number, w: number, strength: number): number {
  const amp = scanlineAmount(strength, w);
  const beam = scanlineBeam(y, w);
  return ((1 - amp + amp * beam) / (1 - amp * (1 - BEAM_MEAN))) * CRT_EXPOSURE;
}

/** Mask strength used at the given output size (device pixels per source column). */
export function maskAmount(strength: number, pxPerTexel: number): number {
  return strength * bandFade(pxPerTexel, MASK_FADE_LO, MASK_FADE_HI);
}

/** Triad pitch in whole device pixels, always a multiple of 3 (one stripe each for R, G and B). */
export function maskPitch(pxPerTexel: number): number {
  return 3 * Math.max(1, Math.floor(pxPerTexel / 6));
}

/** Brightness factor of channel `ch` (0 R, 1 G, 2 B) at integer device pixel column `x`. Mean over a pitch is 1. */
export function maskGain(x: number, pitch: number, amount: number, ch: number): number {
  const stripe = Math.floor(((x % pitch) + pitch) % pitch * 3 / pitch);
  return 1 - amount + amount * 3 * (stripe === ch ? 1 : 0);
}

/**
 * Sharp-bilinear sample position in texel units. `p` is the continuous texel coordinate, `w` the
 * footprint of one device pixel in texels. Returns the coordinate to hand to a LINEAR sampler: the
 * texel centre away from texel borders, a blend of the two neighbours only inside the footprint of a
 * border. This equals a box filter of the nearest-neighbour picture (exact for w <= 1), so uneven
 * column and row widths no longer beat against the pixel grid.
 */
export function sharpBilinear(p: number, w: number): number {
  const ww = Math.min(1, Math.max(w, 1e-4));
  const b = Math.floor(p + 0.5);
  const wr = Math.min(1, Math.max(0, (p - b) / ww + 0.5));
  return b - 0.5 + wr;
}

/**
 * Barrel warp of the CRT shader (`c *= 1.0 + uCurve * vec2(c.y * c.y, c.x * c.x)` on c = uv * 2 - 1).
 * Maps a position on the screen (fractions 0..1, y down) to the texture coordinate shown there, which is
 * what a light gun aimed at that position sees. Outside 0..1 the shader draws black.
 */
export function crtWarp(u: number, v: number, curvature: number): [number, number] {
  const cx = u * 2 - 1, cy = v * 2 - 1;
  return [(cx * (1 + curvature * cy * cy)) * 0.5 + 0.5, (cy * (1 + curvature * cx * cx)) * 0.5 + 0.5];
}
