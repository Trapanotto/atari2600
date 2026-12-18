/**
 * Controller port logic shared by RIOT (port A pins, PA7 edge detection) and TIA (INPT0-5).
 *
 * The UI only writes InputState; everything time dependent lives here and in the savestate:
 *
 * - joystick / paddles: unchanged, read straight from InputState (the hot path: RIOT samples PA7
 *   every CPU cycle, so the joystick case is the first branch of `pa7()`).
 * - driving (CX20): a 2 bit Gray code on the up/down pins (D0/D1 of the port nibble), one code
 *   step per detent, 16 detents per turn (the code repeats four times per turn), fire on INPT4/5.
 *   Code sequence for increasing `position` (clockwise, assumed): 11 -> 01 -> 00 -> 10 (up = bit 0).
 * - keypad (CX50 / Kid's / Star Raiders controller): four rows on the port nibble (row 0 = keys
 *   1 2 3 on bit 0 .. row 3 = * 0 # on bit 3), three columns: left column on INPT0 (left port) /
 *   INPT2 (right port), middle on INPT1 / INPT3, right on INPT4 / INPT5. A row is pulled low only
 *   where port A drives it as an output (SWACNT bit set, SWCHA bit 0); an input row floats high
 *   through the RIOT pull-up. A column reads low while a held key bridges it to a low row. The two
 *   pot pin columns are held up by the controller's pull-up against the console's pot capacitor,
 *   so after the last low (a row change, a key release or the VBLANK D7 dump) they only read high
 *   after KEYPAD_SETTLE_CYCLES; going low is immediate. The trigger column has no capacitor.
 *   Unmodelled: two held keys in one column also bridge their rows (ghosting into SWCHA).
 * - trackball (CX22/CX80 in trackball mode) and the ST and Amiga mice: quadrature signals on
 *   the four direction pins, fire on INPT4/5. The UI supplies absolute counters that jump once
 *   per frame; the core walks an internal counter towards them one count at a time, at most one
 *   count per axis every MOUSE_HOLD_LINES scanlines and otherwise spread evenly over about one
 *   frame, so a game polling every few lines sees every state (a quadrature decoder that misses
 *   a state loses the direction). The backlog is bounded (MOUSE_BACKLOG counts per axis; older
 *   motion is dropped). Steps happen on a fixed grid of one scanline (76 CPU cycles), so the
 *   result does not depend on when the program reads the port.
 *     Amiga: up = V, down = H, left = VQ, right = HQ.  ST: up = XB, down = XA, left = YA, right = YB.
 *     CX22: up = horizontal direction, down = horizontal motion (toggles per count),
 *           left = vertical direction, right = vertical motion.
 *   Quadrature phase for increasing counts: (A, B) = 00, 10, 11, 01 (A = H / XA / V / YA leads).
 *   The sense of both axes and of the CX22 direction bits (1 = right / down) is a convention that
 *   is not verified against hardware.
 * - lightgun (XG-1): trigger on the up pin (active low), light sensor on INPT4/5 (low = light). The
 *   sensor sees a small area around the aimed spot (GUN_HALF_WIDTH pixels left/right,
 *   GUN_HALF_HEIGHT rows up/down, rows as in VideoFrame) and is active while the beam has drawn a
 *   bright (luma >= GUN_MIN_LUMA) pixel of that area within the last GUN_PERSIST colour clocks
 *   (phosphor glow and detector response). Blanked pixels are dark. With the INPT4/5 latch enabled
 *   the pulse of a whole line is caught at its end. Area, persistence and threshold are estimates.
 */
import type { ControllerType, InputState, StateReader, StateWriter, Stateful } from './types';

/** CPU cycles per scanline: the grid on which quadrature and driving steps happen. */
export const LINE_CYCLES = 76;
/** Minimum scanlines between two counts of one mouse/trackball axis (about 65 counts per frame). */
export const MOUSE_HOLD_LINES = 4;
/** A pending backlog is spread over this many scanlines (about one frame). */
export const SPREAD_LINES = 262;
/** Counts per axis kept at most; older motion is dropped. */
export const MOUSE_BACKLOG = 128;
/** Driving controllers are polled once per frame by games: at most one code step per (PAL) frame. */
export const DRIVING_HOLD_LINES = 312;
export const DRIVING_BACKLOG = 16;
/** Rise time of a keypad pot column (pull-up against the pot capacitor), in CPU cycles (about 100 µs). */
export const KEYPAD_SETTLE_CYCLES = 120;

export const GUN_HALF_WIDTH = 3;
export const GUN_HALF_HEIGHT = 1;
export const GUN_PERSIST = 24;
export const GUN_MIN_LUMA = 4;

/** Quadrature (A | B << 1) for count & 3. */
const QUAD = [0b00, 0b01, 0b11, 0b10];
/** Driving controller pins (up | down << 1) for position & 3. */
const DRIVING_GRAY = [0b11, 0b01, 0b00, 0b10];

const FAR_PAST = -1e12;

/**
 * One counter that follows a UI target one count at a time. When the target changes, the pace is
 * set so that the backlog is delivered within SPREAD_LINES (but never faster than `hold`).
 */
class Axis {
  pos = 0;
  /** Grid line of the last count. */
  last = FAR_PAST;
  /** Direction of the last count: 1 = positive. */
  dir = 0;
  /** Target seen at the last update and the pace (lines per count) chosen for it. */
  tgt = 0;
  pace = 1;

  step(target: number, line: number, hold: number, max: number): void {
    if (!Number.isFinite(target)) return;
    target = Math.floor(target);
    let d = target - this.pos;
    if (d > max) { this.pos = target - max; d = max; }
    else if (d < -max) { this.pos = target + max; d = -max; }
    if (target !== this.tgt) {
      this.tgt = target;
      this.pace = Math.max(hold, Math.floor(SPREAD_LINES / Math.max(1, Math.abs(d))));
    }
    if (d === 0 || line - this.last < Math.max(hold, this.pace)) return;
    this.dir = d > 0 ? 1 : 0;
    this.pos += d > 0 ? 1 : -1;
    this.last = line;
  }

  sync(target: number): void {
    this.pos = this.tgt = Number.isFinite(target) ? Math.floor(target) : 0;
    this.last = FAR_PAST;
    this.pace = 1;
  }

  save(w: StateWriter): void { w.f64(this.pos); w.f64(this.last); w.u8(this.dir); w.f64(this.tgt); w.i32(this.pace); }
  load(r: StateReader): void {
    const pos = r.f64(), last = r.f64();
    this.pos = Number.isFinite(pos) ? Math.floor(pos) : 0;
    this.last = Number.isFinite(last) ? last : FAR_PAST;
    this.dir = r.u8() & 1;
    const tgt = r.f64();
    this.tgt = Number.isFinite(tgt) ? Math.floor(tgt) : 0;
    this.pace = Math.max(1, Math.min(SPREAD_LINES, r.i32()));
  }
}

function isPointer(t: ControllerType): boolean {
  return t === 'trackball' || t === 'mouseST' || t === 'mouseAmiga';
}

export class Controllers implements Stateful {
  /** CPU cycles since reset; advanced by Riot.tick. */
  cycle = 0;
  /** Cycle of the next grid update (Riot.tick calls update() when `cycle` reaches it). */
  nextUpdate = LINE_CYCLES;
  private line = 0;
  /** RIOT port A output latch and data direction register. */
  private outA = 0;
  private ddrA = 0;
  /** Per port: x, y (pointers) and the driving position. */
  private readonly axes: Axis[] = [new Axis(), new Axis(), new Axis(), new Axis(), new Axis(), new Axis()];
  /** Keypad pot columns (port * 2 + column): last cycle seen low. */
  private readonly lowAt = new Float64Array(4).fill(FAR_PAST);
  /** Controller type the axes were synchronised for (not saved: the UI owns the types). */
  private readonly seen: (ControllerType | '')[] = ['', ''];

  constructor(private readonly input: InputState) {
    this.reset();
  }

  reset(): void {
    this.cycle = 0;
    this.nextUpdate = LINE_CYCLES;
    this.line = 0;
    this.outA = 0;
    this.ddrA = 0;
    this.lowAt.fill(FAR_PAST);
    for (let p = 0; p < 2; p++) this.sync(p);
  }

  private sync(p: number): void {
    const t = this.input.controller[p];
    this.seen[p] = t;
    const tb = this.input.trackball[p];
    this.axes[p * 3].sync(tb.x);
    this.axes[p * 3 + 1].sync(tb.y);
    this.axes[p * 3 + 2].sync(this.input.driving[p].position);
  }

  /** One scanline grid step: moves pointer and driving counters towards the UI targets. */
  update(): void {
    this.nextUpdate += LINE_CYCLES;
    const line = ++this.line;
    for (let p = 0; p < 2; p++) {
      const t = this.input.controller[p];
      if (t !== this.seen[p]) this.sync(p);
      if (t === 'driving') {
        this.axes[p * 3 + 2].step(this.input.driving[p].position, line, DRIVING_HOLD_LINES, DRIVING_BACKLOG);
      } else if (isPointer(t)) {
        const tb = this.input.trackball[p];
        this.axes[p * 3].step(tb.x, line, MOUSE_HOLD_LINES, MOUSE_BACKLOG);
        this.axes[p * 3 + 1].step(tb.y, line, MOUSE_HOLD_LINES, MOUSE_BACKLOG);
      }
    }
  }

  // --- RIOT side -------------------------------------------------------------------------------

  /** External level of PA7 (left port, right pin) when PA7 is an input. Called every CPU cycle. */
  pa7(): boolean {
    const t = this.input.controller[0];
    if (t === 'joystick') return !this.input.joystick[0].right;
    if (t === 'paddles') return !this.input.paddle[0].fire;
    return (this.nibble(0) & 8) !== 0;
  }

  /** External levels of port A: left port in the high nibble, 1 = released / not driven. */
  pinsA(): number {
    return (this.nibble(0) << 4) | this.nibble(1);
  }

  /** The RIOT latched a new port A output value or direction. */
  setPortA(out: number, ddr: number): void {
    if (this.input.controller[0] === 'keypad' || this.input.controller[1] === 'keypad') {
      for (let i = 0; i < 4; i++) if (this.columnLow(i >> 1, i & 1)) this.lowAt[i] = this.cycle;
    }
    this.outA = out & 0xff;
    this.ddrA = ddr & 0xff;
  }

  /** Port nibble: bit 0 up, 1 down, 2 left, 3 right (active low). */
  private nibble(p: number): number {
    const i = this.input;
    switch (i.controller[p]) {
      case 'joystick': {
        const j = i.joystick[p];
        return (j.up ? 0 : 1) | (j.down ? 0 : 2) | (j.left ? 0 : 4) | (j.right ? 0 : 8);
      }
      case 'paddles':
        // Left port: paddle 0 on D7, paddle 1 on D6. Right port: paddle 2 on D3, paddle 3 on D2.
        return 3 | (i.paddle[p * 2 + 1]?.fire ? 0 : 4) | (i.paddle[p * 2]?.fire ? 0 : 8);
      case 'driving':
        return 0b1100 | DRIVING_GRAY[this.axes[p * 3 + 2].pos & 3];
      case 'trackball': {
        const x = this.axes[p * 3], y = this.axes[p * 3 + 1];
        return x.dir | ((x.pos & 1) << 1) | (y.dir << 2) | ((y.pos & 1) << 3);
      }
      case 'mouseAmiga': {
        const qx = QUAD[this.axes[p * 3].pos & 3], qy = QUAD[this.axes[p * 3 + 1].pos & 3];
        return (qy & 1) | ((qx & 1) << 1) | ((qy >> 1) << 2) | ((qx >> 1) << 3);
      }
      case 'mouseST': {
        const qx = QUAD[this.axes[p * 3].pos & 3], qy = QUAD[this.axes[p * 3 + 1].pos & 3];
        return (qx >> 1) | ((qx & 1) << 1) | ((qy & 1) << 2) | ((qy >> 1) << 3);
      }
      case 'lightgun':
        return i.lightgun[p].fire ? 0b1110 : 0b1111;
      default:
        return 15; // keypad (rows are inputs of the keypad) and none
    }
  }

  // --- TIA side --------------------------------------------------------------------------------

  /** Keypad column `c` (0..2) of port `p` pulled low by a held key on a low row. */
  private columnLow(p: number, c: number): boolean {
    const keys = this.input.keypad[p];
    if (!keys) return false;
    const levels = (this.outA & this.ddrA) | (~this.ddrA & 0xff);
    const rows = p === 0 ? levels >> 4 : levels & 15;
    for (let r = 0; r < 4; r++) if ((rows & (1 << r)) === 0 && keys[r * 3 + c]) return true;
    return false;
  }

  /**
   * INPT0-3 of a keypad port: pot pin column `c` (0, 1). `dumped`: VBLANK D7 grounds the pins;
   * `sinceDump`: CPU cycles since the dump was released.
   */
  keypadPotHigh(p: number, c: number, dumped: boolean, sinceDump: number): boolean {
    const i = p * 2 + c;
    if (this.columnLow(p, c)) { this.lowAt[i] = this.cycle; return false; }
    if (dumped) return false;
    return this.cycle - this.lowAt[i] >= KEYPAD_SETTLE_CYCLES && sinceDump >= KEYPAD_SETTLE_CYCLES;
  }

  /** INPT4/5 of a keypad port: the right column (no capacitor, no settling). */
  keypadTriggerLow(p: number): boolean {
    return this.columnLow(p, 2);
  }

  /** Internal counters per port (debugger, tests): pointer x/y and driving position as delivered so far. */
  debug(): { x: number[]; y: number[]; driving: number[] } {
    const a = this.axes;
    return { x: [a[0].pos, a[3].pos], y: [a[1].pos, a[4].pos], driving: [a[2].pos, a[5].pos] };
  }

  // --- Savestate -------------------------------------------------------------------------------

  saveState(w: StateWriter): void {
    w.f64(this.cycle); w.f64(this.nextUpdate); w.f64(this.line);
    w.u8(this.outA); w.u8(this.ddrA);
    for (let i = 0; i < 4; i++) w.f64(this.lowAt[i]);
    for (const a of this.axes) a.save(w);
  }

  loadState(r: StateReader): void {
    this.cycle = r.f64(); this.nextUpdate = r.f64(); this.line = r.f64();
    if (!Number.isFinite(this.cycle) || !Number.isFinite(this.nextUpdate) || !Number.isFinite(this.line)
      || this.nextUpdate - this.cycle > LINE_CYCLES) throw new Error('Corrupt controller state');
    this.outA = r.u8(); this.ddrA = r.u8();
    for (let i = 0; i < 4; i++) this.lowAt[i] = r.f64();
    for (const a of this.axes) a.load(r);
    this.seen[0] = this.input.controller[0];
    this.seen[1] = this.input.controller[1];
  }
}

/**
 * XG-1 light sensor for an aim of (gx, gy) while the beam stands before visible column `x` of
 * VideoFrame row `row` (`pixels` / `rowBase` = that row). `whole`: the entire row has been drawn.
 */
export function lightSensed(
  gx: number, gy: number, row: number, x: number, pixels: Uint8Array, rowBase: number, whole: boolean,
): boolean {
  if (!(gx >= 0 && gx < 160 && gy >= 0) || Math.abs(row - Math.floor(gy)) > GUN_HALF_HEIGHT) return false;
  const cx = Math.floor(gx);
  const last = whole ? 159 : x - 1;
  const from = Math.max(0, cx - GUN_HALF_WIDTH, whole ? 0 : x - GUN_PERSIST);
  const to = Math.min(159, cx + GUN_HALF_WIDTH, last);
  for (let c = from; c <= to; c++) if (((pixels[rowBase + c] >> 1) & 7) >= GUN_MIN_LUMA) return true;
  return false;
}
