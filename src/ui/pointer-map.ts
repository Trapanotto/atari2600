/** DOM-free mapping of the pointer to what a controller needs. */
import { LINE_PIXELS, VIEWPORT, type ControllerType, type Region } from '../core/types';
import { isRelativeMouse } from './controllers';
import { crtWarp } from './crt-math';
import { resolveMousePaddle } from './paddle-map';

export type PointerRole =
  | { kind: 'paddle'; paddle: number }
  | { kind: 'relative'; port: number }
  | { kind: 'driving'; port: number }
  | { kind: 'gun'; port: number };

export interface RoleOptions {
  mouse: 'off' | 'paddle';
  mousePaddle: number;
  drivingMouse: boolean;
}

/** Which port the (single) mouse or touch pointer serves: the first port, left to right, that has a use for it. */
export function pointerRole(controllers: readonly ControllerType[], o: RoleOptions): PointerRole | null {
  let best: { role: PointerRole; port: number } | null = null;
  const offer = (role: PointerRole, port: number): void => { if (!best || port < best.port) best = { role, port }; };
  for (let p = 0; p < 2; p++) {
    const c = controllers[p];
    if (isRelativeMouse(c)) offer({ kind: 'relative', port: p }, p);
    else if (c === 'lightgun') offer({ kind: 'gun', port: p }, p);
    else if (c === 'driving' && o.drivingMouse) offer({ kind: 'driving', port: p }, p);
  }
  if (o.mouse === 'paddle') {
    const idx = resolveMousePaddle(o.mousePaddle, controllers);
    if (idx >= 0) offer({ kind: 'paddle', paddle: idx }, idx >> 1);
  }
  return best ? (best as { role: PointerRole }).role : null;
}

/** Pixel hit by a light gun, or null when the aim is off the picture. */
export interface GunAim { x: number; y: number }

/**
 * Maps a position on the canvas (fractions 0..1 of its box, y down) to the colour pixel and VideoFrame row
 * under it. The canvas box already is the picture (aspect ratio and integer scaling are handled by the layout),
 * the CRT shader warps it with crtWarp (curvature 0 when the CRT view or WebGL is off) and shows the VIEWPORT rows.
 */
export function aimFromFraction(u: number, v: number, region: Region, curvature: number): GunAim | null {
  if (!Number.isFinite(u) || !Number.isFinite(v)) return null;
  const [tu, tv] = crtWarp(u, v, curvature);
  if (!(tu >= 0 && tu < 1 && tv >= 0 && tv < 1)) return null;
  const vp = VIEWPORT[region];
  return { x: Math.min(LINE_PIXELS - 1, Math.floor(tu * LINE_PIXELS)), y: vp.start + Math.min(vp.height - 1, Math.floor(tv * vp.height)) };
}

/** Fractions of a client position inside the canvas rectangle. */
export function fractionInRect(cx: number, cy: number, r: { left: number; top: number; width: number; height: number }): { u: number; v: number } | null {
  if (!(r.width > 0 && r.height > 0)) return null;
  return { u: (cx - r.left) / r.width, v: (cy - r.top) / r.height };
}
