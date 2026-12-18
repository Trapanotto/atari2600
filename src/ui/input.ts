import { KEYPAD_KEYS, type ControllerType, type InputState, type Region } from '../core/types';
import { isRelativeMouse } from './controllers';
import { MAX_TURNS_PER_SEC, mouseClicks, newDriving, stepDriving, type DrivingMotion } from './driving';
import { readPad, type PadState } from './gamepad-logic';
import { KeyboardState, actionEnabled, isTypingTarget, keypadAction, shouldHandleKey, type Action } from './keymap';
import { padBindings } from './paddle-map';
import { aimFromFraction, fractionInRect, pointerRole, type PointerRole } from './pointer-map';
import type { Settings } from './settings';

interface Dir { up: boolean; down: boolean; left: boolean; right: boolean; fire: boolean }
const emptyDir = (): Dir => ({ up: false, down: false, left: false, right: false, fire: false });

export interface InputCallbacks {
  /** Fired once per physical key press for non-joystick actions (quicksave, pause, ...). */
  onAction(action: Action): void;
  onNotice(message: string): void;
  /** A user gesture happened: audio may start now. */
  onGesture(): void;
}

const NON_STICK: Action[] = ['quicksave', 'quickload', 'pause', 'mute', 'debugger'];

/** Trackball counts per CSS pixel of mouse movement at sensitivity 1. */
const COUNTS_PER_PX = 0.5;
/** Keys, d-pad and sticks move the trackball at this many pixel equivalents per second at full deflection. */
const PAD_PX_PER_SEC = 500;
/** A trigger pull is held for at least this many frames so a short tap is not missed between two reads. */
const GUN_HOLD_FRAMES = 3;

/** Connected gamepads in stable slot order (by index), robust against array-likes and blocked access. */
function connectedPads(): Gamepad[] {
  const out: Gamepad[] = [];
  if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') return out;
  try {
    const list = navigator.getGamepads();
    for (let i = 0; i < list.length; i++) { const g = list[i]; if (g && g.connected) out.push(g); }
  } catch { /* blocked by a permissions policy */ }
  return out.sort((a, b) => a.index - b.index);
}

export class InputManager {
  readonly kb: KeyboardState;
  /** On-screen momentary switches and buttons. */
  readonly ui: { reset: boolean; select: boolean; rewind: boolean; keypad: [boolean[], boolean[]] } = {
    reset: false, select: false, rewind: false,
    keypad: [KEYPAD_KEYS.map(() => false), KEYPAD_KEYS.map(() => false)],
  };
  capture: ((code: string) => void) | null = null;
  rewinding = false;

  private readonly touch: Dir = emptyDir();
  private touchResets: (() => void)[] = [];
  private mouseFire = false;
  private mousePos = 0.5;
  private mouseMoved = false;
  /** Per gamepad slot: were the two paddle axes active in the last frame? (so releasing the stick re-centres once) */
  private axisActive: [boolean, boolean][] = [[false, false], [false, false]];
  private pads: Gamepad[] = [];
  private pointerLocked = false;
  private controllers: [ControllerType, ControllerType];
  private role: PointerRole | null = null;
  /** Mouse movement (CSS pixels) since the last frame, for trackball, mice and the driving controller. */
  private pending = { dx: 0, dy: 0 };
  private readonly motion: DrivingMotion[] = [newDriving(), newDriving()];
  private readonly ball: { x: number; y: number }[] = [{ x: 0, y: 0 }, { x: 0, y: 0 }];
  private gun = { u: 0, v: 0, valid: false };
  private gunFire = false;
  private gunHold = 0;
  /** A finger or pen was lifted: the aim becomes invalid once the trigger hold has run out. */
  private gunTouchEnded = false;
  private gunPointer: number | null = null;
  private aim: { region: Region; curvature: number } = { region: 'NTSC', curvature: 0 };

  constructor(private settings: Settings, private readonly cb: InputCallbacks, private readonly stage: HTMLElement) {
    this.controllers = [settings.controllers[0], settings.controllers[1]];
    this.kb = new KeyboardState(settings.keymap, (a) => actionEnabled(a, this.controllers));
    this.updateRole();
  }

  setSettings(s: Settings): void {
    const keymapChanged = s.keymap !== this.settings.keymap;
    this.settings = s;
    if (keymapChanged) this.kb.setMap(s.keymap, (a) => actionEnabled(a, this.controllers));
    this.updateRole();
    this.checkLock();
  }

  /** Controllers actually attached (the module's own choice or else the global default). */
  setControllers(c: readonly [ControllerType, ControllerType]): void {
    if (c[0] === this.controllers[0] && c[1] === this.controllers[1]) return;
    this.controllers = [c[0], c[1]];
    this.kb.setMap(this.settings.keymap, (a) => actionEnabled(a, this.controllers));
    this.releaseAll();
    this.updateRole();
    this.checkLock();
  }

  /** Region (VIEWPORT) and the curvature the picture is really drawn with (0 without the WebGL CRT view). */
  setAim(region: Region, curvature: number): void { this.aim = { region, curvature }; }

  /** What the mouse or finger on the picture does right now. */
  get pointerKind(): PointerRole['kind'] | null { return this.role?.kind ?? null; }

  private updateRole(): void {
    this.role = pointerRole(this.controllers, { mouse: this.settings.mouse, mousePaddle: this.settings.mousePaddle, drivingMouse: this.settings.drivingMouse });
    if (this.role?.kind !== 'gun') { this.gun.valid = false; this.gunFire = false; this.gunHold = 0; }
    this.pending.dx = this.pending.dy = 0;
  }

  private checkLock(): void {
    if (this.pointerLocked && !(this.settings.pointerLock && this.role !== null && this.role.kind !== 'gun')) document.exitPointerLock?.();
  }

  attach(): void {
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.releaseAll);
    document.addEventListener('visibilitychange', () => { if (document.hidden) this.releaseAll(); });
    // iOS Safari only unlocks audio on touchend/click, other browsers on pointerdown/keydown: listen to all.
    const gesture = (): void => this.cb.onGesture();
    for (const t of ['pointerdown', 'pointerup', 'touchend', 'click']) window.addEventListener(t, gesture, { capture: true, passive: true });
    window.addEventListener('gamepadconnected', (e) => {
      if (this.settings.gamepad) this.cb.onNotice(`Gamepad verbunden: ${shortId((e as GamepadEvent).gamepad.id)}`);
    });
    window.addEventListener('gamepaddisconnected', (e) => {
      if (this.settings.gamepad) this.cb.onNotice(`Gamepad getrennt: ${shortId((e as GamepadEvent).gamepad.id)}`);
    });
    document.addEventListener('pointerlockchange', () => {
      const was = this.pointerLocked;
      this.pointerLocked = document.pointerLockElement === this.stage;
      if (this.pointerLocked && !was) this.cb.onNotice('Maus eingefangen. Mit Esc wieder freigeben.');
      if (!this.pointerLocked) this.mouseFire = false;
    });
    document.addEventListener('pointerlockerror', () => this.cb.onNotice('Der Browser hat das Einfangen der Maus abgelehnt.'));
    this.stage.addEventListener('pointermove', this.onPointerMove);
    this.stage.addEventListener('pointerdown', this.onPointerDown);
    // The button may be released outside the stage (or the window): listen globally, not on the stage.
    window.addEventListener('pointerup', this.onPointerUp);
    window.addEventListener('pointercancel', this.onPointerUp);
    this.stage.addEventListener('lostpointercapture', this.onPointerUp);
    this.stage.addEventListener('pointerleave', (e) => { if (this.role?.kind === 'gun' && e.pointerType === 'mouse' && !this.gunFire) this.gun.valid = false; });
    this.stage.addEventListener('contextmenu', (e) => { if (this.role !== null) e.preventDefault(); });
  }

  /**
   * Wires the touch overlay: [data-touch="dpad"] and [data-touch="fire"] inside `root`.
   * Every control follows exactly one pointer (its own capture), so steering and fire work with two
   * fingers at once, and a cancelled or lost touch always releases the control.
   */
  bindTouch(root: HTMLElement): void {
    const dpad = root.querySelector<HTMLElement>('[data-touch="dpad"]');
    const fire = root.querySelector<HTMLElement>('[data-touch="fire"]');
    // No page zoom, scrolling, long-press menu or text selection from touches on the controls.
    root.addEventListener('touchstart', (e) => { if (e.cancelable) e.preventDefault(); }, { passive: false });
    root.addEventListener('contextmenu', (e) => e.preventDefault());
    root.addEventListener('gesturestart', (e) => e.preventDefault());
    const capture = (el: HTMLElement, id: number): void => { try { el.setPointerCapture(id); } catch { /* pointer already gone */ } };
    if (dpad) {
      let active: number | null = null;
      const set = (e: PointerEvent): void => {
        const r = dpad.getBoundingClientRect();
        const dx = (e.clientX - (r.left + r.width / 2)) / (r.width / 2);
        const dy = (e.clientY - (r.top + r.height / 2)) / (r.height / 2);
        const t = 0.33;
        this.touch.left = dx < -t; this.touch.right = dx > t;
        this.touch.up = dy < -t; this.touch.down = dy > t;
        dpad.dataset.dir = `${this.touch.up ? 'u' : ''}${this.touch.down ? 'd' : ''}${this.touch.left ? 'l' : ''}${this.touch.right ? 'r' : ''}`;
      };
      const clear = (): void => {
        active = null;
        this.touch.left = this.touch.right = this.touch.up = this.touch.down = false;
        dpad.dataset.dir = '';
      };
      this.touchResets.push(clear);
      dpad.addEventListener('pointerdown', (e) => {
        if (active !== null || (e.pointerType === 'mouse' && e.button !== 0)) return;
        active = e.pointerId; capture(dpad, e.pointerId); set(e); e.preventDefault();
      });
      dpad.addEventListener('pointermove', (e) => { if (e.pointerId === active) set(e); });
      const end = (e: PointerEvent): void => { if (e.pointerId === active) clear(); };
      dpad.addEventListener('pointerup', end);
      dpad.addEventListener('pointercancel', end);
      dpad.addEventListener('lostpointercapture', end);
    }
    if (fire) {
      let active: number | null = null;
      const up = (): void => { active = null; this.touch.fire = false; fire.classList.remove('is-down'); };
      this.touchResets.push(up);
      fire.addEventListener('pointerdown', (e) => {
        if (active !== null || (e.pointerType === 'mouse' && e.button !== 0)) return;
        active = e.pointerId; capture(fire, e.pointerId); this.touch.fire = true; fire.classList.add('is-down'); e.preventDefault();
      });
      const end = (e: PointerEvent): void => { if (e.pointerId === active) up(); };
      fire.addEventListener('pointerup', end);
      fire.addEventListener('pointercancel', end);
      fire.addEventListener('lostpointercapture', end);
    }
  }

  private readonly releaseAll = (): void => {
    this.kb.releaseAll();
    for (const r of this.touchResets) r();
    this.ui.reset = this.ui.select = this.ui.rewind = false;
    for (const k of this.ui.keypad) k.fill(false);
    this.mouseFire = false;
    this.gunFire = false;
    this.gunPointer = null;
  };

  private readonly onKeyDown = (e: KeyboardEvent): void => {
    const t = e.target as HTMLElement | null;
    if (this.capture) {
      e.preventDefault();
      const fn = this.capture;
      this.capture = null;
      fn(e.code);
      return;
    }
    if (t && isTypingTarget(t.tagName, (t as HTMLInputElement).type ?? '', t.isContentEditable)) return;
    // Inside the settings dialog Space/Enter/arrows belong to its controls (checkboxes, sliders, buttons).
    if (t?.closest?.('dialog[open]')) return;
    if (!shouldHandleKey(e.code, e.ctrlKey, e.altKey, e.metaKey)) return;
    const r = this.kb.down(e.code);
    if (!r.bound) return;
    e.preventDefault();
    if (r.fresh) {
      this.cb.onGesture();
      for (const a of this.kb.actionsFor(e.code) ?? []) if (NON_STICK.includes(a)) this.cb.onAction(a);
    }
  };

  private readonly onKeyUp = (e: KeyboardEvent): void => {
    if (this.kb.up(e.code)) {
      const t = e.target as HTMLElement | null;
      if (!(t && isTypingTarget(t.tagName, (t as HTMLInputElement).type ?? '', t.isContentEditable)) && !t?.closest?.('dialog[open]')) e.preventDefault();
    }
  };

  /** Paddle (0..3) the mouse drives right now, or -1. */
  private mouseTarget(): number {
    return this.role?.kind === 'paddle' ? this.role.paddle : -1;
  }

  private aimAt(e: PointerEvent): void {
    const canvas = this.stage.querySelector('canvas');
    const f = canvas ? fractionInRect(e.clientX, e.clientY, canvas.getBoundingClientRect()) : null;
    if (f) { this.gun.u = f.u; this.gun.v = f.v; this.gun.valid = true; } else this.gun.valid = false;
  }

  private readonly onPointerMove = (e: PointerEvent): void => {
    const role = this.role;
    if (!role) return;
    if (role.kind === 'gun') { this.aimAt(e); return; }
    if (e.pointerType !== 'mouse') return;
    if (role.kind === 'paddle') {
      const r = this.stage.getBoundingClientRect();
      if (this.pointerLocked) this.mousePos = Math.min(1, Math.max(0, this.mousePos + e.movementX / (r.width * 0.75)));
      else this.mousePos = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
      this.mouseMoved = true;
    } else {
      this.pending.dx += e.movementX || 0;
      this.pending.dy += e.movementY || 0;
    }
  };

  private readonly onPointerDown = (e: PointerEvent): void => {
    const role = this.role;
    if (!role) return;
    if (role.kind === 'gun') {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      this.aimAt(e);
      this.gunFire = true;
      this.gunHold = GUN_HOLD_FRAMES;
      this.gunPointer = e.pointerId;
      if (e.cancelable) e.preventDefault();
      try { this.stage.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      return;
    }
    if (e.pointerType !== 'mouse') return;
    this.mouseFire = true;
    // Keep receiving pointermove/up while the button is held and the pointer leaves the stage.
    try { this.stage.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    if (this.settings.pointerLock && !this.pointerLocked) {
      try {
        // Chrome returns a promise (rejected when the browser refuses), Safari/Firefox return nothing.
        const r = (this.stage.requestPointerLock as (() => unknown) | undefined)?.call(this.stage);
        if (r && typeof (r as Promise<void>).catch === 'function') (r as Promise<void>).catch(() => undefined);
      } catch { /* not supported */ }
    }
  };

  private readonly onPointerUp = (e: Event): void => {
    const pe = e as PointerEvent;
    if (pe.pointerType === undefined || pe.pointerType === 'mouse') this.mouseFire = false;
    if (this.gunPointer === null || pe.pointerId === undefined || pe.pointerId === this.gunPointer) {
      this.gunFire = false;
      this.gunPointer = null;
      if (pe.pointerType === 'touch' || pe.pointerType === 'pen') this.gunTouchEnded = true;
    }
  };

  /** Reads all sources and writes the console input state. Call once per animation frame. */
  apply(inp: InputState, dtMs: number): void {
    const s = this.settings;
    this.pads = s.gamepad ? connectedPads() : [];
    const states: PadState[] = this.pads.slice(0, 2).map((g) => readPad(g));
    let padReset = false, padSelect = false, padRewind = false;
    for (const st of states) { padSelect ||= st.select; padReset ||= st.reset; padRewind ||= st.rewind; }
    const dt = Math.min(dtMs, 100) / 1000;
    const inv = s.paddleInvert ? -1 : 1;
    const kb = this.kb;
    const role = this.role;
    const mdx = this.pending.dx, mdy = this.pending.dy;
    this.pending.dx = this.pending.dy = 0;
    if (this.gunHold > 0) this.gunHold--;
    if (this.gunTouchEnded && !this.gunFire && this.gunHold === 0) { this.gun.valid = false; this.gunTouchEnded = false; }
    for (let p = 0; p < 2; p++) {
      const type = this.controllers[p];
      inp.controller[p] = type;
      const j = inp.joystick[p];
      const st = states[p];
      const pd = st ?? { up: false, down: false, left: false, right: false, fire: false, fire2: false, axisA: 0, axisY: 0 };
      const k = (n: string): boolean => kb.isActive(`p${p}.${n}` as Action);
      const t = s.touchPort === p ? this.touch : null;
      const mouseHere = role !== null && role.kind !== 'paddle' && role.kind !== 'gun' && role.port === p;
      const keyFire = k('fire') || pd.fire || !!t?.fire;
      if (type === 'joystick') {
        let left = k('left') || pd.left || !!t?.left;
        let right = k('right') || pd.right || !!t?.right;
        let up = k('up') || pd.up || !!t?.up;
        let down = k('down') || pd.down || !!t?.down;
        if (left && right) left = right = false;
        if (up && down) up = down = false;
        j.left = left; j.right = right; j.up = up; j.down = down;
        j.fire = keyFire;
      } else {
        j.left = j.right = j.up = j.down = j.fire = false;
      }
      const a = inp.paddle[p * 2], b = inp.paddle[p * 2 + 1];
      if (type === 'paddles') {
        // Keys (and touch) of this port: left/right turn the first paddle, up/down the second.
        const move = (k('right') || !!t?.right ? -1 : 0) + (k('left') || !!t?.left ? 1 : 0);
        if (move) a.position = clamp01(a.position + move * inv * s.paddleKeySpeed * dt);
        const mv = (k('down') || !!t?.down ? -1 : 0) + (k('up') || !!t?.up ? 1 : 0);
        if (mv) b.position = clamp01(b.position + mv * inv * s.paddleKeySpeed * dt);
        a.fire = keyFire;
        b.fire = pd.fire2;
      } else {
        a.fire = false;
        b.fire = false;
      }
      // Driving controller: keys and stick turn with a short ramp, the stick proportionally; the mouse adds clicks.
      const drv = inp.driving[p];
      if (type === 'driving') {
        const keys = (k('right') || !!t?.right || pd.right ? 1 : 0) - (k('left') || !!t?.left || pd.left ? 1 : 0);
        const dir = pd.axisA !== 0 ? pd.axisA : keys;
        const m = this.motion[p];
        if (mouseHere && mdx) m.accum += mouseClicks(mdx, s.mouseSensitivity);
        drv.position = stepDriving(m, dir, dt, Math.min(s.drivingSpeed, MAX_TURNS_PER_SEC));
        drv.fire = keyFire || (mouseHere && this.mouseFire);
      } else {
        this.motion[p].vel = 0;
        drv.fire = false;
      }
      // Keypad: keys of this port plus the on-screen pad.
      const pad = inp.keypad[p];
      for (let i = 0; i < pad.length; i++) pad[i] = type === 'keypad' && (kb.isActive(keypadAction(p, i)) || this.ui.keypad[p][i]);
      // Trackball and mice: absolute counters in quadrature counts.
      const tb = inp.trackball[p];
      if (isRelativeMouse(type)) {
        const bl = this.ball[p];
        const dx = pd.axisA !== 0 ? pd.axisA : (k('right') || !!t?.right || pd.right ? 1 : 0) - (k('left') || !!t?.left || pd.left ? 1 : 0);
        const dy = pd.axisY !== 0 ? pd.axisY : (k('down') || !!t?.down || pd.down ? 1 : 0) - (k('up') || !!t?.up || pd.up ? 1 : 0);
        const gain = COUNTS_PER_PX * s.mouseSensitivity;
        bl.x += (dx * PAD_PX_PER_SEC * dt + (mouseHere ? mdx : 0)) * gain;
        bl.y += (dy * PAD_PX_PER_SEC * dt + (mouseHere ? mdy : 0)) * gain;
        tb.x = Math.floor(bl.x);
        tb.y = Math.floor(bl.y);
        tb.fire = keyFire || (mouseHere && this.mouseFire);
      } else {
        tb.fire = false;
      }
      // Light gun: pointer position through the inverse of the picture layout.
      const gun = inp.lightgun[p];
      if (type === 'lightgun') {
        let hit: { x: number; y: number } | null = null;
        if (role?.kind === 'gun' && role.port === p && this.gun.valid) hit = aimFromFraction(this.gun.u, this.gun.v, this.aim.region, this.aim.curvature);
        gun.x = hit ? hit.x : -1;
        gun.y = hit ? hit.y : -1;
        gun.fire = keyFire || (role?.kind === 'gun' && role.port === p && (this.gunFire || this.gunHold > 0));
      } else {
        gun.x = gun.y = -1;
        gun.fire = false;
      }
    }
    // Gamepad sticks drive paddles individually: each pad has its own target, independent of the port it sits at.
    for (let i = 0; i < states.length && i < 2; i++) {
      const st = states[i];
      const axes = [st.axisA, st.axisB];
      for (const bind of padBindings(s.padPaddles[i])) {
        // Only while the paddle's port really holds paddles (the sticks drive other controllers otherwise).
        if (this.controllers[bind.paddle >> 1] !== 'paddles') continue;
        const v = axes[bind.axis];
        const was = this.axisActive[i][bind.axis];
        const now = v !== 0;
        if (now || was) inp.paddle[bind.paddle].position = clamp01(0.5 - 0.5 * v * inv);
        this.axisActive[i][bind.axis] = now;
      }
    }
    // The mouse drives the selected paddle; keys and a gamepad of the other player keep working at the same time.
    const mt = this.mouseTarget();
    if (mt >= 0) {
      if (this.mouseMoved) inp.paddle[mt].position = clamp01(s.paddleInvert ? this.mousePos : 1 - this.mousePos);
      if (this.mouseFire) inp.paddle[mt].fire = true;
    }
    inp.reset = kb.isActive('reset') || this.ui.reset || padReset;
    inp.select = kb.isActive('select') || this.ui.select || padSelect;
    this.rewinding = kb.isActive('rewind') || this.ui.rewind || padRewind;
    this.mouseMoved = false;
  }

  get gamepadCount(): number { return this.pads.length; }
}

function shortId(id: string): string {
  const s = id.replace(/\s*\((?:STANDARD GAMEPAD )?Vendor:.*\)\s*$/i, '').trim();
  return s.length > 48 ? s.slice(0, 45) + '…' : s;
}

function clamp01(v: number): number { return v < 0 ? 0 : v > 1 ? 1 : v; }
