import type { InputState } from '../core/types';
import { KeyboardState, isTypingTarget, shouldHandleKey, type Action } from './keymap';
import type { Settings } from './settings';

interface Dir { up: boolean; down: boolean; left: boolean; right: boolean; fire: boolean }
const emptyDir = (): Dir => ({ up: false, down: false, left: false, right: false, fire: false });

export interface InputCallbacks {
  /** Fired once per physical key press for non-joystick actions (quicksave, pause, ...). */
  onAction(action: Action): void;
  onNotice(message: string): void;
  /** First user gesture: audio may start now. */
  onGesture(): void;
}

const NON_STICK: Action[] = ['quicksave', 'quickload', 'pause', 'mute', 'debugger'];

export class InputManager {
  readonly kb: KeyboardState;
  /** On-screen momentary switches and buttons. */
  readonly ui = { reset: false, select: false, rewind: false };
  capture: ((code: string) => void) | null = null;
  rewinding = false;

  private readonly touch: Dir = emptyDir();
  private mouseFire = false;
  private mousePos = 0.5;
  private mouseMoved = false;
  private lastAxis = [0, 0];
  private pads: Gamepad[] = [];
  private pointerLocked = false;

  constructor(private settings: Settings, private readonly cb: InputCallbacks, private readonly stage: HTMLElement) {
    this.kb = new KeyboardState(settings.keymap);
  }

  setSettings(s: Settings): void {
    const keymapChanged = s.keymap !== this.settings.keymap;
    this.settings = s;
    if (keymapChanged) this.kb.setMap(s.keymap);
  }

  attach(): void {
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.releaseAll);
    document.addEventListener('visibilitychange', () => { if (document.hidden) this.releaseAll(); });
    window.addEventListener('pointerdown', () => this.cb.onGesture(), { capture: true });
    window.addEventListener('gamepadconnected', (e) => this.cb.onNotice(`Gamepad verbunden: ${(e as GamepadEvent).gamepad.id}`));
    window.addEventListener('gamepaddisconnected', () => this.cb.onNotice('Gamepad getrennt.'));
    document.addEventListener('pointerlockchange', () => {
      this.pointerLocked = document.pointerLockElement === this.stage;
    });
    this.stage.addEventListener('pointermove', this.onPointerMove);
    this.stage.addEventListener('pointerdown', this.onPointerDown);
    this.stage.addEventListener('pointerup', this.onPointerUp);
    this.stage.addEventListener('pointercancel', this.onPointerUp);
    this.stage.addEventListener('contextmenu', (e) => { if (this.mouseActive()) e.preventDefault(); });
  }

  /** Wires the touch overlay: [data-touch="dpad"] and [data-touch="fire"] inside `root`. */
  bindTouch(root: HTMLElement): void {
    const dpad = root.querySelector<HTMLElement>('[data-touch="dpad"]');
    const fire = root.querySelector<HTMLElement>('[data-touch="fire"]');
    if (dpad) {
      const set = (e: PointerEvent): void => {
        const r = dpad.getBoundingClientRect();
        const dx = (e.clientX - (r.left + r.width / 2)) / (r.width / 2);
        const dy = (e.clientY - (r.top + r.height / 2)) / (r.height / 2);
        const t = 0.33;
        this.touch.left = dx < -t; this.touch.right = dx > t;
        this.touch.up = dy < -t; this.touch.down = dy > t;
        dpad.dataset.dir = `${this.touch.up ? 'u' : ''}${this.touch.down ? 'd' : ''}${this.touch.left ? 'l' : ''}${this.touch.right ? 'r' : ''}`;
      };
      const clear = (): void => { this.touch.left = this.touch.right = this.touch.up = this.touch.down = false; dpad.dataset.dir = ''; };
      dpad.addEventListener('pointerdown', (e) => { dpad.setPointerCapture(e.pointerId); set(e); e.preventDefault(); });
      dpad.addEventListener('pointermove', (e) => { if (dpad.hasPointerCapture(e.pointerId)) set(e); });
      dpad.addEventListener('pointerup', clear);
      dpad.addEventListener('pointercancel', clear);
      dpad.addEventListener('lostpointercapture', clear);
    }
    if (fire) {
      fire.addEventListener('pointerdown', (e) => { fire.setPointerCapture(e.pointerId); this.touch.fire = true; fire.classList.add('is-down'); e.preventDefault(); });
      const up = (): void => { this.touch.fire = false; fire.classList.remove('is-down'); };
      fire.addEventListener('pointerup', up);
      fire.addEventListener('pointercancel', up);
      fire.addEventListener('lostpointercapture', up);
    }
  }

  private readonly releaseAll = (): void => {
    this.kb.releaseAll();
    this.touch.left = this.touch.right = this.touch.up = this.touch.down = this.touch.fire = false;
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
      if (!(t && isTypingTarget(t.tagName, (t as HTMLInputElement).type ?? '', t.isContentEditable))) e.preventDefault();
    }
  };

  private mouseActive(): boolean {
    return this.settings.mouse === 'paddle' && this.settings.controllers.includes('paddles');
  }

  private readonly onPointerMove = (e: PointerEvent): void => {
    if (e.pointerType !== 'mouse' || !this.mouseActive()) return;
    const r = this.stage.getBoundingClientRect();
    if (this.pointerLocked) this.mousePos = Math.min(1, Math.max(0, this.mousePos + e.movementX / (r.width * 0.75)));
    else this.mousePos = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    this.mouseMoved = true;
  };

  private readonly onPointerDown = (e: PointerEvent): void => {
    if (e.pointerType !== 'mouse' || !this.mouseActive()) return;
    this.mouseFire = true;
    if (this.settings.pointerLock && !this.pointerLocked) this.stage.requestPointerLock?.();
  };

  private readonly onPointerUp = (): void => { this.mouseFire = false; };

  /** Reads all sources and writes the console input state. Call once per animation frame. */
  apply(inp: InputState, dtMs: number): void {
    const s = this.settings;
    this.pads = [];
    let padReset = false, padSelect = false, padRewind = false;
    if (s.gamepad && typeof navigator.getGamepads === 'function') {
      try { for (const g of navigator.getGamepads()) if (g && g.connected) this.pads.push(g); } catch { /* blocked by policy */ }
    }
    const dt = Math.min(dtMs, 100) / 1000;
    let mouseUsed = false;
    for (let p = 0; p < 2; p++) {
      const type = s.controllers[p];
      inp.controller[p] = type;
      const j = inp.joystick[p];
      const pad = this.pads[p];
      const pd = emptyDir();
      let ax0 = 0, ax1 = 0, f2 = false;
      if (pad) {
        const b = pad.buttons;
        const bp = (i: number): boolean => !!b[i]?.pressed;
        pd.up = bp(12) || (pad.axes[1] ?? 0) < -0.5;
        pd.down = bp(13) || (pad.axes[1] ?? 0) > 0.5;
        pd.left = bp(14) || (pad.axes[0] ?? 0) < -0.5;
        pd.right = bp(15) || (pad.axes[0] ?? 0) > 0.5;
        pd.fire = bp(0) || bp(2) || bp(7);
        f2 = bp(1) || bp(3);
        ax0 = pad.axes[0] ?? 0;
        ax1 = pad.axes[2] ?? 0;
        if (p === 0 || this.pads.length === 1) { padSelect ||= bp(8); padReset ||= bp(9); padRewind ||= bp(4); }
        else { padSelect ||= bp(8); padReset ||= bp(9); }
      }
      const kb = this.kb;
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
      if (type === 'paddles') {
        const inv = s.paddleInvert ? -1 : 1;
        const a = inp.paddle[p * 2], bpad = inp.paddle[p * 2 + 1];
        const move = (k('right') || !!t?.right ? -1 : 0) + (k('left') || !!t?.left ? 1 : 0);
        if (move) a.position = clamp01(a.position + move * inv * s.paddleKeySpeed * dt);
        const mv = (k('down') || !!t?.down ? -1 : 0) + (k('up') || !!t?.up ? 1 : 0);
        if (mv) bpad.position = clamp01(bpad.position + mv * inv * s.paddleKeySpeed * dt);
        if (pad) {
          if (Math.abs(ax0) > 0.03 || Math.abs(this.lastAxis[0]) > 0.03) a.position = clamp01(0.5 - 0.5 * ax0 * inv);
          if (Math.abs(ax1) > 0.03 || Math.abs(this.lastAxis[1]) > 0.03) bpad.position = clamp01(0.5 - 0.5 * ax1 * inv);
          this.lastAxis = [ax0, ax1];
        }
        if (!mouseUsed && this.mouseActive()) {
          mouseUsed = true;
          if (this.mouseMoved) a.position = clamp01(s.paddleInvert ? this.mousePos : 1 - this.mousePos);
        }
        a.fire = k('fire') || pd.fire || !!t?.fire || (mouseUsed && this.mouseFire && this.firstPaddlePort(s) === p);
        bpad.fire = f2;
      } else {
        inp.paddle[p * 2].fire = false;
        inp.paddle[p * 2 + 1].fire = false;
      }
    }
    inp.reset = this.kb.isActive('reset') || this.ui.reset || padReset;
    inp.select = this.kb.isActive('select') || this.ui.select || padSelect;
    this.rewinding = this.kb.isActive('rewind') || this.ui.rewind || padRewind;
    this.mouseMoved = false;
  }

  private firstPaddlePort(s: Settings): number { return s.controllers[0] === 'paddles' ? 0 : 1; }

  get gamepadCount(): number { return this.pads.length; }
}

function clamp01(v: number): number { return v < 0 ? 0 : v > 1 ? 1 : v; }
