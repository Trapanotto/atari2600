/** DOM-free gamepad interpretation (Standard Gamepad layout plus the common non-standard hat). */

export interface PadLike {
  buttons: ArrayLike<{ pressed: boolean; value?: number }>;
  axes: ArrayLike<number>;
  mapping?: string;
}

export interface PadState {
  up: boolean; down: boolean; left: boolean; right: boolean;
  fire: boolean; fire2: boolean;
  select: boolean; reset: boolean; rewind: boolean;
  /** Dead-zone corrected axes for paddles: left stick X and right stick X, -1..1. */
  axisA: number; axisB: number;
  /** Dead-zone corrected left stick Y (+1 = down), for trackball and mice. */
  axisY: number;
}

/** Radial/linear dead zone for a single axis: 0 inside, rescaled so the output still reaches +-1. */
export function applyDeadZone(v: number, dz = 0.12): number {
  if (!Number.isFinite(v)) return 0;
  const a = Math.abs(v);
  if (a <= dz) return 0;
  return Math.sign(v) * Math.min(1, (a - dz) / (1 - dz));
}

/** Chrome/Firefox report a hat switch as one axis with eight values from -1 (up) clockwise to +1 (up-left), neutral about 1.29. */
export function hatToDir(v: number): { up: boolean; right: boolean; down: boolean; left: boolean } | null {
  if (!Number.isFinite(v) || v < -1.05 || v > 1.05) return null;
  const idx = Math.round((v + 1) * 3.5);
  if (Math.abs(v - (idx / 3.5 - 1)) > 0.06) return null;
  return {
    up: idx === 0 || idx === 1 || idx === 7,
    right: idx >= 1 && idx <= 3,
    down: idx >= 3 && idx <= 5,
    left: idx >= 5 && idx <= 7,
  };
}

const DIGITAL = 0.5;

export function readPad(pad: PadLike): PadState {
  const btn = (i: number): boolean => !!pad.buttons[i]?.pressed;
  const ax = (i: number): number => { const v = pad.axes[i]; return typeof v === 'number' && Number.isFinite(v) ? v : 0; };
  const standard = pad.mapping === 'standard';
  const sx = applyDeadZone(ax(0), 0.25), sy = applyDeadZone(ax(1), 0.25);
  let up = sy < -DIGITAL * 0.5 || (standard && btn(12));
  let down = sy > DIGITAL * 0.5 || (standard && btn(13));
  let left = sx < -DIGITAL * 0.5 || (standard && btn(14));
  let right = sx > DIGITAL * 0.5 || (standard && btn(15));
  if (!standard) {
    // Non-standard pads: D-pad buttons 12..15 exist on some, a hat axis (index 9) or axes 6/7 on others.
    up ||= btn(12); down ||= btn(13); left ||= btn(14); right ||= btn(15);
    const n = pad.axes.length;
    if (n > 9) {
      const h = hatToDir(ax(9));
      if (h) { up ||= h.up; down ||= h.down; left ||= h.left; right ||= h.right; }
    } else if (n === 8) {
      left ||= ax(6) < -DIGITAL; right ||= ax(6) > DIGITAL;
      up ||= ax(7) < -DIGITAL; down ||= ax(7) > DIGITAL;
    }
  }
  return {
    up, down, left, right,
    fire: btn(0) || btn(2) || btn(7),
    fire2: btn(1) || btn(3),
    select: btn(8), reset: btn(9), rewind: btn(4),
    axisA: applyDeadZone(ax(0)), axisB: applyDeadZone(ax(2)), axisY: applyDeadZone(ax(1)),
  };
}
