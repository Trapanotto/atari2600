import type { ControllerType, TiaRevision } from '../core/types';
import { TIA_REVISIONS } from '../core/tia/revisions';
import { CONTROLLER_TYPES } from './controllers';
import { DEFAULT_PAD_TARGETS, PAD_TARGETS, type PadTarget } from './paddle-map';
import { DEFAULT_KEYMAP, cloneKeyMap, normalizeKeyMap, type KeyMap } from './keymap';

export interface Settings {
  volume: number;
  muted: boolean;
  sharp: boolean;
  crt: boolean;
  scanlines: number;
  mask: number;
  curvature: number;
  phosphor: number;
  controllers: [ControllerType, ControllerType];
  keymap: KeyMap;
  touch: 'auto' | 'on' | 'off';
  touchPort: 0 | 1;
  mouse: 'off' | 'paddle';
  pointerLock: boolean;
  paddleInvert: boolean;
  paddleKeySpeed: number;
  /** Paddle the mouse drives: 0 = automatic, 1..4 = that paddle. */
  mousePaddle: number;
  /** What gamepad 1 and gamepad 2 drive with their sticks. */
  padPaddles: [PadTarget, PadTarget];
  gamepad: boolean;
  debugger: boolean;
  color: boolean;
  difficultyA: [boolean, boolean];
  rewind: boolean;
  /** Trackball and mice: sensitivity factor (1 = normal). */
  mouseSensitivity: number;
  /** Driving controller: top speed of keys and sticks in turns per second. */
  drivingSpeed: number;
  /** The mouse turns the driving controller. */
  drivingMouse: boolean;
  /** Default TIA behaviour; a module can override it. */
  tiaRevision: TiaRevision;
}

/** The presets are whatever TIA_REVISIONS offers right now (the set may change). */
export function isTiaRevision(v: unknown): v is TiaRevision {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(TIA_REVISIONS, v);
}

export function defaultSettings(): Settings {
  return {
    volume: 0.7, muted: false, sharp: false, crt: true,
    scanlines: 0.35, mask: 0.15, curvature: 0.04, phosphor: 0.3,
    controllers: ['joystick', 'joystick'], keymap: cloneKeyMap(DEFAULT_KEYMAP),
    touch: 'auto', touchPort: 0, mouse: 'paddle', pointerLock: false, paddleInvert: false,
    paddleKeySpeed: 1.2, mousePaddle: 0, padPaddles: [...DEFAULT_PAD_TARGETS], gamepad: true, debugger: false, color: true, difficultyA: [false, false], rewind: true,
    mouseSensitivity: 1, drivingSpeed: 2.5, drivingMouse: false, tiaRevision: 'standard',
  };
}

const num = (v: unknown, d: number, lo: number, hi: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d;
const bool = (v: unknown, d: boolean): boolean => (typeof v === 'boolean' ? v : d);
const oneOf = <T extends string>(v: unknown, list: readonly T[], d: T): T =>
  typeof v === 'string' && (list as readonly string[]).includes(v) ? (v as T) : d;

/** Validates untrusted stored data field by field; anything invalid falls back to the default. */
export function normalizeSettings(raw: unknown): Settings {
  const d = defaultSettings();
  if (!raw || typeof raw !== 'object') return d;
  const r = raw as Record<string, unknown>;
  const ctl = CONTROLLER_TYPES;
  const c = Array.isArray(r.controllers) ? r.controllers : [];
  const da = Array.isArray(r.difficultyA) ? r.difficultyA : [];
  const pp = Array.isArray(r.padPaddles) ? r.padPaddles : [];
  return {
    volume: num(r.volume, d.volume, 0, 1),
    muted: bool(r.muted, d.muted),
    sharp: bool(r.sharp, d.sharp),
    crt: bool(r.crt, d.crt),
    scanlines: num(r.scanlines, d.scanlines, 0, 1),
    mask: num(r.mask, d.mask, 0, 1),
    curvature: num(r.curvature, d.curvature, 0, 0.4),
    phosphor: num(r.phosphor, d.phosphor, 0, 0.9),
    controllers: [oneOf(c[0], ctl, 'joystick'), oneOf(c[1], ctl, 'joystick')],
    keymap: normalizeKeyMap(r.keymap),
    touch: oneOf(r.touch, ['auto', 'on', 'off'] as const, d.touch),
    touchPort: r.touchPort === 1 ? 1 : 0,
    mouse: oneOf(r.mouse, ['off', 'paddle'] as const, d.mouse),
    pointerLock: bool(r.pointerLock, d.pointerLock),
    paddleInvert: bool(r.paddleInvert, d.paddleInvert),
    paddleKeySpeed: num(r.paddleKeySpeed, d.paddleKeySpeed, 0.2, 4),
    mousePaddle: Math.round(num(r.mousePaddle, 0, 0, 4)),
    padPaddles: [oneOf(pp[0], PAD_TARGETS, d.padPaddles[0]), oneOf(pp[1], PAD_TARGETS, d.padPaddles[1])],
    gamepad: bool(r.gamepad, d.gamepad),
    debugger: bool(r.debugger, d.debugger),
    color: bool(r.color, d.color),
    difficultyA: [bool(da[0], false), bool(da[1], false)],
    rewind: bool(r.rewind, d.rewind),
    mouseSensitivity: num(r.mouseSensitivity, d.mouseSensitivity, 0.2, 4),
    drivingSpeed: num(r.drivingSpeed, d.drivingSpeed, 0.5, 3),
    drivingMouse: bool(r.drivingMouse, d.drivingMouse),
    tiaRevision: isTiaRevision(r.tiaRevision) ? r.tiaRevision : d.tiaRevision,
  };
}

const KEY = 'atari2600.settings.v1';

export function loadSettings(): Settings {
  try {
    const s = globalThis.localStorage?.getItem(KEY);
    return normalizeSettings(s ? JSON.parse(s) : null);
  } catch {
    return defaultSettings();
  }
}

export function saveSettings(s: Settings): void {
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(s));
  } catch {
    /* storage blocked or full: settings simply stay session-only */
  }
}
