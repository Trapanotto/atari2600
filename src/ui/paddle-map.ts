/** Which input drives which of the four paddles (1..4 in the UI, 0..3 inside). */
import type { ControllerType } from '../core/types';

/** What a gamepad's two sticks (left X, right X) drive. */
export type PadTarget = 'off' | '12' | '34' | '1' | '2' | '3' | '4';
export const PAD_TARGETS: readonly PadTarget[] = ['off', '12', '34', '1', '2', '3', '4'];

export interface AxisBinding { axis: 0 | 1; paddle: number }

/** axis 0 = left stick X, axis 1 = right stick X. */
export function padBindings(t: PadTarget): AxisBinding[] {
  switch (t) {
    case '12': return [{ axis: 0, paddle: 0 }, { axis: 1, paddle: 1 }];
    case '34': return [{ axis: 0, paddle: 2 }, { axis: 1, paddle: 3 }];
    case '1': return [{ axis: 0, paddle: 0 }];
    case '2': return [{ axis: 0, paddle: 1 }];
    case '3': return [{ axis: 0, paddle: 2 }];
    case '4': return [{ axis: 0, paddle: 3 }];
    default: return [];
  }
}

export const DEFAULT_PAD_TARGETS: [PadTarget, PadTarget] = ['12', '34'];

/**
 * Paddle the mouse drives. `setting` 0 = automatic (first paddle of the first port that has paddles),
 * 1..4 = that paddle. Returns -1 if the mouse has no job (the paddle's port holds no paddles).
 */
export function resolveMousePaddle(setting: number, controllers: readonly ControllerType[]): number {
  if (setting >= 1 && setting <= 4) {
    const idx = setting - 1;
    return controllers[idx >> 1] === 'paddles' ? idx : -1;
  }
  for (let p = 0; p < 2; p++) if (controllers[p] === 'paddles') return p * 2;
  return -1;
}
