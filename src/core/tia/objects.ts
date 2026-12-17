/**
 * TIA movable objects. Each object owns a position counter that really counts motion clocks
 * (0..159). Motion clocks are the colour clocks outside HBLANK plus the extra HMOVE pulses
 * during HBLANK. Drawing is started by decodes of the counter:
 *  - the wrap 159 -> 0 starts the main copy,
 *  - counts 16 / 32 / 64 start the close / medium / wide copies (players and missiles, per NUSIZ).
 * A reset (RESxx) loads the counter without producing a start, so the main copy only appears
 * once the counter wraps (next line), while copies can still trigger in the same line.
 *
 * Timing convention: `motion()` runs after the pixel of the current colour clock was produced.
 * A start decode at the motion clock of pixel P makes a player's first pixel appear at P+6
 * (P+7 for double/quad size), a missile's or ball's at P+5. Together with the counter value
 * loaded by a reset this gives the documented RESxx offsets (see Tia.resetValue).
 */
import type { StateReader, StateWriter } from '../types';

/** Copy decode masks per NUSIZ (bit0: count 16, bit1: count 32, bit2: count 64). */
const COPY_MASK = new Uint8Array([0, 1, 2, 3, 4, 0, 6, 0]);

function copyStart(nusiz: number, c: number): boolean {
  if (c === 16) return (COPY_MASK[nusiz] & 1) !== 0;
  if (c === 32) return (COPY_MASK[nusiz] & 2) !== 0;
  if (c === 64) return (COPY_MASK[nusiz] & 4) !== 0;
  return false;
}

export class Player {
  /** Position counter 0..159. */
  c = 0;
  /** Pending start: counts down to 0, then the graphics scan begins. 0 = none. */
  delay = 0;
  /** Graphics scan bit 0..7; 8 = idle. */
  bit = 8;
  /** Sub-clock counter for double/quad size. */
  sub = 0;
  /** Current/pending draw is the main copy (for RESMP). */
  main = false;
  /** NUSIZ low 3 bits. */
  nusiz = 0;
  /** 1, 2 or 4. */
  scale = 1;
  grpNew = 0;
  grpOld = 0;
  vdel = false;
  refp = false;

  reset(): void {
    this.c = 0; this.delay = 0; this.bit = 8; this.sub = 0; this.main = false;
    this.nusiz = 0; this.scale = 1; this.grpNew = 0; this.grpOld = 0; this.vdel = false; this.refp = false;
  }

  setNusiz(v: number): void {
    this.nusiz = v & 7;
    this.scale = this.nusiz === 5 ? 2 : this.nusiz === 7 ? 4 : 1;
  }

  /** 1 if the current pixel is set. */
  pixel(): number {
    const b = this.bit;
    if (b > 7) return 0;
    const g = this.vdel ? this.grpOld : this.grpNew;
    return this.refp ? (g >> b) & 1 : (g >> (7 - b)) & 1;
  }

  /** One motion clock. Returns true when the main copy's scan reaches its middle (RESMP point). */
  motion(): boolean {
    let mid = false;
    if (this.delay !== 0) {
      if (--this.delay === 0) {
        this.bit = 0;
        this.sub = 0;
      }
    } else if (this.bit < 8) {
      if (++this.sub >= this.scale) {
        this.sub = 0;
        if (++this.bit === 4 && this.main) mid = true;
      }
    }
    let c = this.c + 1;
    if (c === 160) c = 0;
    this.c = c;
    if (c === 0) {
      this.delay = this.scale === 1 ? 5 : 6;
      this.main = true;
    } else if (copyStart(this.nusiz, c)) {
      this.delay = 5;
      this.main = false;
    }
    return mid;
  }

  saveState(w: StateWriter): void {
    w.u8(this.c); w.u8(this.delay); w.u8(this.bit); w.u8(this.sub); w.bool(this.main);
    w.u8(this.nusiz); w.u8(this.grpNew); w.u8(this.grpOld); w.bool(this.vdel); w.bool(this.refp);
  }

  loadState(r: StateReader): void {
    this.c = r.u8(); this.delay = r.u8(); this.bit = r.u8(); this.sub = r.u8(); this.main = r.bool();
    this.setNusiz(r.u8()); this.grpNew = r.u8(); this.grpOld = r.u8(); this.vdel = r.bool(); this.refp = r.bool();
  }
}

/** Render counter value meaning "not drawing". */
const IDLE = 100;

/**
 * Common drawing logic of missiles and ball: a solid bar of 1, 2, 4 or 8 clocks.
 *
 * While HMOVE pulses are still pending in the visible area (the comparator never matched, see
 * Tia.hmoveTick), the pulse train on every 4th colour clock is ORed with the regular motion clock.
 * It cannot add a count there, but it disturbs the width logic depending on the phase (colour
 * clock & 3) at which the bar would start:
 *   phase 0, 1: normal start, the bar is cut off after phase 1
 *   phase 2:    no pixel at all
 *   phase 3:    narrow bars start one clock early and are 2 clocks wide
 * With 17 pulses per HBLANK the phase moves by one each line, which gives the four line pattern
 * of the Cosmic Ark star field.
 */
abstract class Bar {
  /** Position counter 0..159. */
  c = 0;
  /** Clocks since the draw start minus 4; drawn while 0 <= r < width. */
  r = IDLE;
  width = 1;

  protected abstract get visible(): boolean;
  protected abstract startsAt(c: number): boolean;

  pixel(): number {
    const r = this.r;
    return r >= 0 && r < this.width && this.visible ? 1 : 0;
  }

  /** pixel() while HMOVE pulses interfere; phase = colour clock & 3. */
  pixelPulsed(phase: number): number {
    const r = this.r;
    const on = r >= 0 ? r < (this.width === 1 ? 2 : this.width) : r === -1 && phase === 2 && this.width < 4;
    return on && this.visible ? 1 : 0;
  }

  motion(): void {
    if (this.r < IDLE && ++this.r >= this.width) this.r = IDLE;
    this.count();
  }

  /** Regular motion clock in the visible area while HMOVE pulses interfere. */
  motionPulsed(phase: number): void {
    if (this.r < IDLE) {
      let width = this.width;
      if (phase === 1) width = 0;
      else if (phase === 2) {
        if (width === 1) width = 2;
        if (this.r === -1 && this.width < 4) this.r++;
      }
      if (++this.r >= width && this.r >= 0) this.r = IDLE;
    }
    this.count();
  }

  private count(): void {
    const c = this.c === 159 ? 0 : this.c + 1;
    this.c = c;
    if (this.startsAt(c)) this.r = -4;
  }
}

export class Missile extends Bar {
  /** Full NUSIZ register (copies in bits 0-2, width in bits 4-5). */
  nusiz = 0;
  enabled = false;
  resmp = false;

  reset(): void {
    this.c = 0; this.r = IDLE; this.nusiz = 0; this.width = 1; this.enabled = false; this.resmp = false;
  }

  setNusiz(v: number): void {
    this.nusiz = v & 7;
    this.width = 1 << ((v >> 4) & 3);
  }

  protected get visible(): boolean { return this.enabled && !this.resmp; }
  protected startsAt(c: number): boolean { return c === 0 || copyStart(this.nusiz, c); }

  saveState(w: StateWriter): void {
    w.u8(this.c); w.i32(this.r); w.u8(this.nusiz); w.u8(this.width); w.bool(this.enabled); w.bool(this.resmp);
  }

  loadState(r: StateReader): void {
    this.c = r.u8(); this.r = r.i32(); this.nusiz = r.u8(); this.width = r.u8(); this.enabled = r.bool(); this.resmp = r.bool();
  }
}

export class Ball extends Bar {
  enNew = false;
  enOld = false;
  vdel = false;

  reset(): void {
    this.c = 0; this.r = IDLE; this.width = 1; this.enNew = false; this.enOld = false; this.vdel = false;
  }

  protected get visible(): boolean { return this.vdel ? this.enOld : this.enNew; }
  protected startsAt(c: number): boolean { return c === 0; }

  saveState(w: StateWriter): void {
    w.u8(this.c); w.i32(this.r); w.u8(this.width); w.bool(this.enNew); w.bool(this.enOld); w.bool(this.vdel);
  }

  loadState(r: StateReader): void {
    this.c = r.u8(); this.r = r.i32(); this.width = r.u8(); this.enNew = r.bool(); this.enOld = r.bool(); this.vdel = r.bool();
  }
}
