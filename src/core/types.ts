/** Shared contracts between emulator components. See docs/ARCHITECTURE.md. */

export type Region = 'NTSC' | 'PAL' | 'SECAM';

/** The 6507 performs exactly one bus access per cycle. Addresses are 13 bit (0..0x1fff). */
export interface Bus {
  read(addr: number): number;
  write(addr: number, value: number): void;
}

/** Every stateful component serialises to a compact binary stream (savestates and rewind). */
export interface Stateful {
  saveState(w: StateWriter): void;
  /** Must read exactly what saveState wrote, in the same order. */
  loadState(r: StateReader): void;
}

export type MapperType =
  | '2K' | '4K' | 'CV' | 'F8' | 'F8SC' | 'F6' | 'F6SC' | 'F4' | 'F4SC'
  | 'FA' | 'FE' | 'E0' | 'E7' | '3F' | '3E' | 'UA' | 'DPC'
  // Supercharger tape images, rarer boards and homebrew formats
  | 'AR' | '3E+' | 'DF' | 'DFSC' | 'BF' | 'BFSC' | 'EF' | 'EFSC' | 'F0' | 'FC' | 'SB' | 'WD' | 'WF8'
  | 'X07' | 'MDM' | 'JANE' | '03E0' | '0840' | '0FA0'
  // ARM boards (Harmony/Melody)
  | 'DPC+' | 'CDF';

export interface Cartridge extends Stateful {
  readonly type: MapperType;
  readonly bankCount: number;
  /** Bank mapped at the reset vector region (or the first switchable slice); for display only. */
  readonly currentBank: number;
  reset(): void;
  /** Bus read with A12=1. addr is 0x1000..0x1fff. openBus = last value on the data bus. */
  read(addr: number, openBus: number): number;
  /** Bus write with A12=1. */
  write(addr: number, value: number): void;
  /** Called after EVERY bus access with A12=0 (TIA/RIOT), with the value on the bus. For 3F, 3E, FE, UA. */
  snoop(addr: number, value: number, isWrite: boolean): void;
  /** Called once per CPU cycle, before the bus access (DPC music clock). cpuHz is the CPU clock. */
  tick(cpuHz: number): void;
  /** Side-effect free read for the debugger. addr is 0x1000..0x1fff. */
  peek(addr: number): number;
}

/** Pixels per scanline and the fixed capacity (in scanlines) of a frame buffer. */
export const LINE_PIXELS = 160;
export const MAX_LINES = 342;

export interface VideoFrame {
  /** LINE_PIXELS*MAX_LINES colour register values (bit 0 always 0). Row 0 = first line after VSYNC ended. */
  pixels: Uint8Array;
  /** Total scanlines of this frame, including VSYNC lines. Rows >= lines are 0. */
  lines: number;
  /** Increments with each completed frame. */
  number: number;
}

/** Crop window to display, in rows of VideoFrame. */
export const VIEWPORT: Record<Region, { start: number; height: number }> = {
  NTSC: { start: 25, height: 216 },
  PAL: { start: 32, height: 256 },
  SECAM: { start: 32, height: 256 },
};

export const CPU_HZ: Record<Region, number> = { NTSC: 1193182, PAL: 1182298, SECAM: 1187500 };

export type ControllerType =
  | 'joystick' | 'paddles' | 'driving' | 'keypad'
  | 'trackball' /* CX22/CX80 */ | 'mouseST' | 'mouseAmiga' | 'lightgun' /* XG-1 */ | 'none';

/** Keypad key order in InputState.keypad. */
export const KEYPAD_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'] as const;

/** Behaviour of the TIA chip revision; 'standard' matches the externally verified model. See TIA_REVISIONS in tia/revisions.ts. */
export type TiaRevision =
  | 'standard' | 'koolaidman' | 'cosmicark' | 'pesco' | 'quickstep' | 'matchie' | 'indy500' | 'heman';

/** Live input state. The UI mutates it; RIOT and TIA read it at the moment of a register access. */
export interface InputState {
  /** Index 0 = left port, 1 = right port. */
  controller: [ControllerType, ControllerType];
  joystick: [JoystickState, JoystickState];
  /** Four paddles. position 0 (fully clockwise, fast charge) .. 1 (fully counter-clockwise). */
  paddle: { position: number; fire: boolean }[];
  /** Driving controller per port: detent counter (any integer, +1 = one of 16 clicks per turn clockwise). */
  driving: [{ position: number; fire: boolean }, { position: number; fire: boolean }];
  /** Pressed keys per port, indexed like KEYPAD_KEYS. */
  keypad: [boolean[], boolean[]];
  /** Trackball or mouse per port: absolute motion counters in quadrature counts (+x = right, +y = down). */
  trackball: [TrackballState, TrackballState];
  /** Light gun aim per port: x = visible pixel 0..159, y = row of VideoFrame; off screen = outside that range. */
  lightgun: [{ x: number; y: number; fire: boolean }, { x: number; y: number; fire: boolean }];
  reset: boolean;
  select: boolean;
  /** true = colour, false = black & white */
  color: boolean;
  /** true = A (pro / hard), bit reads 1 */
  difficultyA: [boolean, boolean];
}
export interface JoystickState { up: boolean; down: boolean; left: boolean; right: boolean; fire: boolean }

export interface TrackballState { x: number; y: number; fire: boolean }

export function createInputState(): InputState {
  const j = (): JoystickState => ({ up: false, down: false, left: false, right: false, fire: false });
  return {
    controller: ['joystick', 'joystick'],
    joystick: [j(), j()],
    paddle: [0, 1, 2, 3].map(() => ({ position: 0.5, fire: false })),
    driving: [{ position: 0, fire: false }, { position: 0, fire: false }],
    keypad: [KEYPAD_KEYS.map(() => false), KEYPAD_KEYS.map(() => false)],
    trackball: [{ x: 0, y: 0, fire: false }, { x: 0, y: 0, fire: false }],
    lightgun: [{ x: -1, y: -1, fire: false }, { x: -1, y: -1, fire: false }],
    reset: false,
    select: false,
    color: true,
    difficultyA: [false, false],
  };
}

export class StateWriter {
  private buf: Uint8Array;
  private view: DataView;
  private pos = 0;
  constructor(capacity = 4096) {
    this.buf = new Uint8Array(capacity);
    this.view = new DataView(this.buf.buffer);
  }
  private need(n: number): void {
    if (this.pos + n <= this.buf.length) return;
    const next = new Uint8Array(Math.max(this.buf.length * 2, this.pos + n));
    next.set(this.buf);
    this.buf = next;
    this.view = new DataView(next.buffer);
  }
  u8(v: number): void { this.need(1); this.buf[this.pos++] = v; }
  bool(v: boolean): void { this.u8(v ? 1 : 0); }
  i32(v: number): void { this.need(4); this.view.setInt32(this.pos, v); this.pos += 4; }
  f64(v: number): void { this.need(8); this.view.setFloat64(this.pos, v); this.pos += 8; }
  bytes(v: Uint8Array): void { this.need(v.length); this.buf.set(v, this.pos); this.pos += v.length; }
  finish(): Uint8Array { return this.buf.slice(0, this.pos); }
}

export class StateReader {
  private view: DataView;
  private pos = 0;
  constructor(private buf: Uint8Array) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  u8(): number {
    if (this.pos >= this.buf.length) throw new RangeError('Savestate truncated');
    return this.buf[this.pos++];
  }
  bool(): boolean { return this.u8() !== 0; }
  i32(): number { const v = this.view.getInt32(this.pos); this.pos += 4; return v; }
  f64(): number { const v = this.view.getFloat64(this.pos); this.pos += 8; return v; }
  /** Fills target in place. */
  bytes(target: Uint8Array): void {
    if (this.pos + target.length > this.buf.length) throw new RangeError('Savestate truncated');
    target.set(this.buf.subarray(this.pos, this.pos + target.length));
    this.pos += target.length;
  }
  get done(): boolean { return this.pos === this.buf.length; }
}
