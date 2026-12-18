/** DOM-free motion model of the driving controller (16 detents per turn). */

export const CLICKS_PER_TURN = 16;
/** Upper limit of the speed from keys and sticks, in turns per second. */
export const MAX_TURNS_PER_SEC = 3;
/** Time to reach full speed from standstill (and back). */
export const RAMP_SECONDS = 0.15;
/** Mouse pixels for one detent at sensitivity 1. */
export const MOUSE_PX_PER_CLICK = 10;

export interface DrivingMotion {
  /** Exact position in detents (fractional). */
  accum: number;
  /** Current speed in detents per second. */
  vel: number;
}

export const newDriving = (): DrivingMotion => ({ accum: 0, vel: 0 });

/**
 * Advances the motion by `dtSec` towards `dir` (-1..1, +1 = clockwise, proportional to the deflection for sticks).
 * The speed changes linearly (full speed in RAMP_SECONDS). Returns the integer detent counter.
 */
export function stepDriving(m: DrivingMotion, dir: number, dtSec: number, turnsPerSec: number, ramp = RAMP_SECONDS): number {
  const d = Number.isFinite(dir) ? Math.max(-1, Math.min(1, dir)) : 0;
  const max = Math.min(MAX_TURNS_PER_SEC, Math.max(0, turnsPerSec)) * CLICKS_PER_TURN;
  const target = d * max;
  const dt = Math.max(0, dtSec);
  const step = (max / Math.max(ramp, 1e-3)) * dt;
  if (m.vel < target) m.vel = Math.min(target, m.vel + step);
  else if (m.vel > target) m.vel = Math.max(target, m.vel - step);
  m.accum += m.vel * dt;
  return Math.floor(m.accum);
}

/** Mouse motion in CSS pixels to detents. */
export function mouseClicks(px: number, sensitivity: number): number {
  return (px * sensitivity) / MOUSE_PX_PER_CLICK;
}
