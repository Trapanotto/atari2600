import type { InputState } from '../core/types';
import { readPad, type PadState } from './gamepad-logic';
import { KeyboardState, isTypingTarget, shouldHandleKey, type Action } from './keymap';
import { padBindings, resolveMousePaddle } from './paddle-map';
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
  readonly ui = { reset: false, select: false, rewind: false };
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

  constructor(private settings: Settings, private readonly cb: InputCallbacks, private readonly stage: HTMLElement) {
    this.kb = new KeyboardState(settings.keymap);
  }

  setSettings(s: Settings): void {
    const keymapChanged = s.keymap !== this.settings.keymap;
    this.settings = s;
    if (keymapChanged) this.kb.setMap(s.keymap);
    if (this.pointerLocked && !(s.pointerLock && this.mouseTarget() >= 0)) document.exitPointerLock?.();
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
    this.stage.addEventListener('contextmenu', (e) => { if (this.mouseTarget() >= 0) e.preventDefault(); });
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
    this.mouseFire = false;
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
    return this.settings.mouse === 'paddle' ? resolveMousePaddle(this.settings.mousePaddle, this.settings.controllers) : -1;
  }

  private readonly onPointerMove = (e: PointerEvent): void => {
    if (e.pointerType !== 'mouse' || this.mouseTarget() < 0) return;
    const r = this.stage.getBoundingClientRect();
    if (this.pointerLocked) this.mousePos = Math.min(1, Math.max(0, this.mousePos + e.movementX / (r.width * 0.75)));
    else this.mousePos = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    this.mouseMoved = true;
  };

  private readonly onPointerDown = (e: PointerEvent): void => {
    if (e.pointerType !== 'mouse' || this.mouseTarget() < 0) return;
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
    for (let p = 0; p < 2; p++) {
      const type = s.controllers[p];
      inp.controller[p] = type;
      const j = inp.joystick[p];
      const st = states[p];
      const pd = st ?? { up: false, down: false, left: false, right: false, fire: false, fire2: false };
      const k = (n: string): boolean => kb.isActive(`p${p}.${n}` as Action);
      const t = s.touchPort === p ? this.touch : null;
      if (type === 'joystick') {
        let left = k('left') || pd.left || !!t?.left;
        let right = k('right') || pd.right || !!t?.right;
        let up = k('up') || pd.up || !!t?.up;
        let down = k('down') || pd.down || !!t?.down;
        if (left && right) left = right = false;
        if (up && down) up = down = false;
        j.left = left; j.right = right; j.up = up; j.down = down;
        j.fire = k('fire') || pd.fire || !!t?.fire;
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
        a.fire = k('fire') || pd.fire || !!t?.fire;
        b.fire = pd.fire2;
      } else {
        a.fire = false;
        b.fire = false;
      }
    }
    // Gamepad sticks drive paddles individually: each pad has its own target, independent of the port it sits at.
    for (let i = 0; i < states.length && i < 2; i++) {
      const st = states[i];
      const axes = [st.axisA, st.axisB];
      for (const bind of padBindings(s.padPaddles[i])) {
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
