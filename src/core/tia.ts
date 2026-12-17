/**
 * TIA (Television Interface Adaptor), modelled per colour clock.
 *
 * Horizontal timing: 228 colour clocks per line, hpos 0..67 HBLANK, 68..227 visible
 * (pixel = hpos - 68). HMOVE extends HBLANK to hpos 75 (the 8 pixel "comb").
 *
 * A CPU write that completes at CPU cycle C of a line arrives before colour clock 3C runs.
 * Register effects are delayed by their hardware delay through a small time wheel
 * (no allocation per clock). See docs/ARCHITECTURE.md for the integration contract.
 */
import {
  LINE_PIXELS, MAX_LINES,
  type InputState, type StateReader, type StateWriter, type Stateful, type VideoFrame,
} from './types';
import { AudioChannel, AudioOutput, MIX_TABLE } from './tia/audio';
import { Ball, Missile, Player } from './tia/objects';
import { objectPosition, READ_REG_NAMES, WRITE_REG_NAMES, type TiaDebug } from './tia/debug';

export type { TiaDebug } from './tia/debug';
export { AudioOutput } from './tia/audio';

// Write registers
const VSYNC = 0x00, VBLANK = 0x01, WSYNC = 0x02, RSYNC = 0x03, NUSIZ0 = 0x04, NUSIZ1 = 0x05;
const COLUP0 = 0x06, COLUP1 = 0x07, COLUPF = 0x08, COLUBK = 0x09, CTRLPF = 0x0a;
const REFP0 = 0x0b, REFP1 = 0x0c, PF0 = 0x0d, PF1 = 0x0e, PF2 = 0x0f;
const RESP0 = 0x10, RESP1 = 0x11, RESM0 = 0x12, RESM1 = 0x13, RESBL = 0x14;
const AUDC0 = 0x15, AUDC1 = 0x16, AUDF0 = 0x17, AUDF1 = 0x18, AUDV0 = 0x19, AUDV1 = 0x1a;
const GRP0 = 0x1b, GRP1 = 0x1c, ENAM0 = 0x1d, ENAM1 = 0x1e, ENABL = 0x1f;
const HMP0 = 0x20, HMP1 = 0x21, HMM0 = 0x22, HMM1 = 0x23, HMBL = 0x24;
const VDELP0 = 0x25, VDELP1 = 0x26, VDELBL = 0x27, RESMP0 = 0x28, RESMP1 = 0x29;
const HMOVE = 0x2a, HMCLR = 0x2b, CXCLR = 0x2c;

/** Colour clocks between a write and its effect (0 = immediate). */
const DELAY = new Uint8Array(64);
DELAY[VBLANK] = 1;
DELAY[REFP0] = DELAY[REFP1] = 1;
DELAY[PF0] = DELAY[PF1] = DELAY[PF2] = 2;
DELAY[GRP0] = DELAY[GRP1] = 1;
DELAY[ENAM0] = DELAY[ENAM1] = DELAY[ENABL] = 1;
DELAY[HMP0] = DELAY[HMP1] = DELAY[HMM0] = DELAY[HMM1] = DELAY[HMBL] = 2;
DELAY[HMCLR] = 2;
DELAY[HMOVE] = 6;

// Object bits in the per-pixel mask
const B_P0 = 1, B_M0 = 2, B_P1 = 4, B_M1 = 8, B_BL = 16, B_PF = 32;

/** Collision latch bits for every object mask. Bit 2*reg+1 = D7, 2*reg = D6 of read register reg. */
const COLLISION: Uint16Array = (() => {
  const pairs: [number, number, number][] = [
    [B_M0, B_P1, 1], [B_M0, B_P0, 0],
    [B_M1, B_P0, 3], [B_M1, B_P1, 2],
    [B_P0, B_PF, 5], [B_P0, B_BL, 4],
    [B_P1, B_PF, 7], [B_P1, B_BL, 6],
    [B_M0, B_PF, 9], [B_M0, B_BL, 8],
    [B_M1, B_PF, 11], [B_M1, B_BL, 10],
    [B_BL, B_PF, 13],
    [B_P0, B_P1, 15], [B_M0, B_M1, 14],
  ];
  const t = new Uint16Array(64);
  for (let m = 0; m < 64; m++) {
    let v = 0;
    for (const [a, b, bit] of pairs) if ((m & a) && (m & b)) v |= 1 << bit;
    t[m] = v;
  }
  return t;
})();

// Colour sources (index into Tia.colors)
const C_BK = 0, C_PF = 1, C_P0 = 2, C_P1 = 3;
const PRIO_PFP = 64, PRIO_SCORE = 128, PRIO_RIGHT = 256;

/**
 * Colour source per mask | PFP | score | right half.
 * Normal: P0/M0 > P1/M1 > PF/BL > BK. PFP: PF/BL > P0/M0 > P1/M1 > BK.
 * Score mode (only effective without PFP) draws the playfield in COLUP0 on the left half and
 * COLUP1 on the right half; the ball keeps COLUPF.
 */
const PRIORITY: Uint8Array = (() => {
  const t = new Uint8Array(512);
  for (let i = 0; i < 512; i++) {
    const m = i & 63;
    const pfp = (i & PRIO_PFP) !== 0, score = (i & PRIO_SCORE) !== 0, right = (i & PRIO_RIGHT) !== 0;
    const p0 = (m & (B_P0 | B_M0)) !== 0, p1 = (m & (B_P1 | B_M1)) !== 0;
    const pf = (m & B_PF) !== 0, bl = (m & B_BL) !== 0;
    const pfColor = pf && score ? (right ? C_P1 : C_P0) : C_PF;
    let c = C_BK;
    if (pfp) {
      if (pf || bl) c = C_PF;
      else if (p0) c = C_P0;
      else if (p1) c = C_P1;
    } else if (p0) c = C_P0;
    else if (p1) c = C_P1;
    else if (pf) c = pfColor;
    else if (bl) c = C_PF;
    t[i] = c;
  }
  return t;
})();

/** Reverses the bit order of a byte. */
function rev8(v: number): number {
  v = ((v & 0xf0) >> 4) | ((v & 0x0f) << 4);
  v = ((v & 0xcc) >> 2) | ((v & 0x33) << 2);
  return ((v & 0xaa) >> 1) | ((v & 0x55) << 1);
}

/** Paddle charge time at position 1, in colour clocks (1 MOhm pot, about 380 scanlines). */
const PADDLE_MAX_CLOCKS = 380 * 228;

const FRAME_BYTES = LINE_PIXELS * MAX_LINES;
const QUEUE_SLOTS = 8;
const QUEUE_DEPTH = 4;

export class Tia implements Stateful {
  readonly audio = new AudioOutput();

  private readonly input: InputState;
  private readonly bufA: VideoFrame = { pixels: new Uint8Array(FRAME_BYTES), lines: 0, number: 0 };
  private readonly bufB: VideoFrame = { pixels: new Uint8Array(FRAME_BYTES), lines: 0, number: 0 };
  private done: VideoFrame = this.bufA;
  private cur: VideoFrame = this.bufB;
  private pixels: Uint8Array = this.bufB.pixels;
  private frameCount = 0;

  /** Next colour clock to run, 0..227. */
  private hp = 0;
  private row = 0;
  private rowBase = 0;
  private rdyFlag = true;
  /** Release RDY at the start of the next clock 0 (set at line end, cleared by WSYNC). */
  private rdyPending = false;
  /** Colour clocks since reset. */
  private clk = 0;

  private vsync = false;
  private vsyncEnded = false;
  private vblank = false;
  private blankOut = false;

  /** [BK, PF, P0, P1] colour registers, bit 0 cleared. */
  private readonly colors = new Uint8Array(4);
  private ctrlpf = 0;
  private prioMode = 0;
  /** Playfield as 20 bits, bit i = block i of the left half. */
  private pf = 0;
  private readonly pfRegs = new Uint8Array(3);
  private pfBit = 0;
  private pfRefl = false;

  private readonly p0 = new Player();
  private readonly p1 = new Player();
  private readonly m0 = new Missile();
  private readonly m1 = new Missile();
  private readonly bl = new Ball();

  /** HMOVE comparator values per object [P0, P1, M0, M1, BL]: (HMxx >> 4) ^ 8. */
  private readonly hm = new Uint8Array(5);
  /** Objects still receiving HMOVE pulses (bit i = object i of `hm`). */
  private moving = 0;
  /** HMOVE pulse counter 0..15; 16 = finished, the comparators then see 0 until the next HMOVE. */
  private hmCounter = 0;
  /** Set by the HMOVE strobe, cleared at the end of the line; extends HBLANK when set at hpos 68. */
  private hmoveLatch = false;
  /** HBLANK of the current line is extended to hpos 75. */
  private extBlank = false;

  private cx = 0;

  // Inputs
  private latchMode = false;
  private fireLatch0 = true;
  private fireLatch1 = true;
  private dump = false;
  private dumpRelease = 0;

  // Delayed write time wheel
  private readonly qAddr = new Uint8Array(QUEUE_SLOTS * QUEUE_DEPTH);
  private readonly qVal = new Uint8Array(QUEUE_SLOTS * QUEUE_DEPTH);
  private readonly qCount = new Uint8Array(QUEUE_SLOTS);
  private qSlot = 0;

  private readonly a0 = new AudioChannel();
  private readonly a1 = new AudioChannel();

  /** Last written value of every write register (debugger). */
  private readonly regs = new Uint8Array(0x2d);

  constructor(input: InputState) {
    this.input = input;
    this.reset();
  }

  get rdy(): boolean { return this.rdyFlag; }
  get frame(): VideoFrame { return this.done; }
  get current(): VideoFrame { return this.cur; }
  get scanline(): number { return this.row; }
  get hpos(): number { return this.hp; }

  reset(): void {
    this.bufA.pixels.fill(0); this.bufA.lines = 0; this.bufA.number = 0;
    this.bufB.pixels.fill(0); this.bufB.lines = 0; this.bufB.number = 0;
    this.done = this.bufA; this.cur = this.bufB; this.pixels = this.bufB.pixels;
    this.frameCount = 0;
    this.hp = 0; this.row = 0; this.rowBase = 0;
    this.rdyFlag = true; this.rdyPending = false; this.clk = 0;
    this.vsync = this.vsyncEnded = this.vblank = this.blankOut = false;
    this.colors.fill(0); this.ctrlpf = 0; this.prioMode = 0;
    this.pf = 0; this.pfRegs.fill(0); this.pfBit = 0; this.pfRefl = false;
    this.p0.reset(); this.p1.reset(); this.m0.reset(); this.m1.reset(); this.bl.reset();
    this.hm.fill(8); this.moving = 0; this.hmCounter = 0; this.hmoveLatch = false; this.extBlank = false;
    this.cx = 0;
    this.latchMode = false; this.fireLatch0 = this.fireLatch1 = true; this.dump = false; this.dumpRelease = 0;
    this.qCount.fill(0); this.qSlot = 0;
    this.a0.reset(); this.a1.reset(); this.audio.clear();
    this.regs.fill(0);
  }

  // --- Clocking ----------------------------------------------------------------------------

  /** One colour clock. */
  clock(): void {
    const slot = this.qSlot;
    if (this.qCount[slot] !== 0) this.runQueue(slot);
    this.qSlot = (slot + 1) & (QUEUE_SLOTS - 1);
    this.clk++;
    const h = this.hp;
    if (h >= 68) {
      if (h === 68) this.extBlank = this.hmoveLatch;
      const blank = h < 76 && this.extBlank;
      if (this.moving !== 0 && (h & 3) === 0) this.hmoveTick(blank);
      if (blank) this.blankPixel(h - 68);
      else this.visiblePixel(h - 68);
      if (h === 81) { this.a0.phase0(); this.a1.phase0(); }
      else if (h === 149) this.audioPhase1();
      if (h === 227) { this.endLine(); return; }
    } else {
      if (h === 0 && this.rdyPending) { this.rdyFlag = true; this.rdyPending = false; }
      if (this.moving !== 0 && (h & 3) === 0) this.hmoveTick(true);
      if (h === 9) { this.a0.phase0(); this.a1.phase0(); }
      else if (h === 37) this.audioPhase1();
    }
    this.hp = h + 1;
  }

  private audioPhase1(): void {
    this.a0.phase1();
    this.a1.phase1();
    this.audio.push(MIX_TABLE[this.a0.level + this.a1.level]);
  }

  private latchPf(x: number): void {
    const b = x >> 2;
    if (b < 20) {
      this.pfBit = (this.pf >> b) & 1;
    } else {
      if (b === 20) this.pfRefl = (this.ctrlpf & 1) !== 0;
      this.pfBit = (this.pf >> (this.pfRefl ? 39 - b : b - 20)) & 1;
    }
  }

  private blankPixel(x: number): void {
    if ((x & 3) === 0) this.latchPf(x);
    this.pixels[this.rowBase + x] = 0;
  }

  private visiblePixel(x: number): void {
    if ((x & 3) === 0) this.latchPf(x);
    const mv = this.moving;
    const phase = x & 3; // equals hpos & 3
    const m = this.p0.pixel() | (this.p1.pixel() << 2) | (this.pfBit << 5)
      | ((mv & 4 ? this.m0.pixelPulsed(phase) : this.m0.pixel()) << 1)
      | ((mv & 8 ? this.m1.pixelPulsed(phase) : this.m1.pixel()) << 3)
      | ((mv & 16 ? this.bl.pixelPulsed(phase) : this.bl.pixel()) << 4);
    this.cx |= COLLISION[m];
    this.pixels[this.rowBase + x] = this.blankOut
      ? 0
      : this.colors[PRIORITY[m | this.prioMode | (x >= 80 ? PRIO_RIGHT : 0)]];
    if (mv & 4) this.m0.motionPulsed(phase); else this.m0.motion();
    if (mv & 8) this.m1.motionPulsed(phase); else this.m1.motion();
    if (mv & 16) this.bl.motionPulsed(phase); else this.bl.motion();
    if (this.p0.motion() && this.m0.resmp) this.m0.c = 4;
    if (this.p1.motion() && this.m1.resmp) this.m1.c = 4;
  }

  /**
   * One HMOVE pulse slot (every 4 colour clocks while pulses are pending). An object stops when its
   * HMxx comparator matches the counter. The counter runs through once and then rests, so a value
   * changed to one that has already passed never matches: the object keeps getting 17 extra clocks
   * in every HBLANK until HMxx is set to the resting value ($8x) or HMOVE is strobed again.
   */
  private hmoveTick(blank: boolean): void {
    const ctr = this.hmCounter & 15;
    const hm = this.hm;
    let mv = this.moving;
    // Missiles before players so a RESMP reset triggered by a player pulse wins.
    if (mv & 4) { if (hm[2] === ctr) mv &= ~4; else if (blank) this.m0.motion(); }
    if (mv & 8) { if (hm[3] === ctr) mv &= ~8; else if (blank) this.m1.motion(); }
    if (mv & 16) { if (hm[4] === ctr) mv &= ~16; else if (blank) this.bl.motion(); }
    if (mv & 1) {
      if (hm[0] === ctr) mv &= ~1;
      else if (blank && this.p0.motion() && this.m0.resmp) this.m0.c = 4;
    }
    if (mv & 2) {
      if (hm[1] === ctr) mv &= ~2;
      else if (blank && this.p1.motion() && this.m1.resmp) this.m1.c = 4;
    }
    this.moving = mv;
    if (this.hmCounter < 16) this.hmCounter++;
  }

  private endLine(): void {
    this.hp = 0;
    this.hmoveLatch = false;
    this.rdyPending = true;
    if (this.latchMode) this.sampleFireLatches();
    if (this.vsyncEnded || this.row + 1 >= MAX_LINES) this.finishFrame();
    else {
      this.row++;
      this.rowBase += LINE_PIXELS;
    }
  }

  private finishFrame(): void {
    const done = this.cur;
    done.lines = this.row + 1;
    done.number = ++this.frameCount;
    // Rows >= lines are still 0: the buffer was cleared when this frame started.
    this.cur = this.done;
    this.done = done;
    this.cur.pixels.fill(0);
    this.cur.lines = 0;
    this.cur.number = this.frameCount + 1;
    this.pixels = this.cur.pixels;
    this.row = 0;
    this.rowBase = 0;
    this.vsyncEnded = false;
  }

  // --- Delayed writes ----------------------------------------------------------------------

  private enqueue(addr: number, value: number, delay: number): void {
    const s = (this.qSlot + delay) & (QUEUE_SLOTS - 1);
    const n = this.qCount[s];
    if (n === QUEUE_DEPTH) { this.apply(addr, value); return; } // cannot happen with CPU timing
    this.qAddr[s * QUEUE_DEPTH + n] = addr;
    this.qVal[s * QUEUE_DEPTH + n] = value;
    this.qCount[s] = n + 1;
  }

  private runQueue(s: number): void {
    const n = this.qCount[s];
    this.qCount[s] = 0;
    for (let i = 0; i < n; i++) this.apply(this.qAddr[s * QUEUE_DEPTH + i], this.qVal[s * QUEUE_DEPTH + i]);
  }

  private apply(addr: number, v: number): void {
    switch (addr) {
      case VBLANK: {
        this.vblank = (v & 0x02) !== 0;
        this.blankOut = this.vblank || this.vsync;
        const latch = (v & 0x40) !== 0;
        if (!latch) this.fireLatch0 = this.fireLatch1 = true;
        this.latchMode = latch;
        if (latch) this.sampleFireLatches();
        const dump = (v & 0x80) !== 0;
        if (this.dump && !dump) this.dumpRelease = this.clk;
        this.dump = dump;
        break;
      }
      case REFP0: this.p0.refp = (v & 8) !== 0; break;
      case REFP1: this.p1.refp = (v & 8) !== 0; break;
      case PF0: case PF1: case PF2: {
        this.pfRegs[addr - PF0] = v;
        this.pf = ((this.pfRegs[0] >> 4) & 0x0f) | (rev8(this.pfRegs[1]) << 4) | (this.pfRegs[2] << 12);
        break;
      }
      case GRP0: this.p0.grpNew = v; this.p1.grpOld = this.p1.grpNew; break;
      case GRP1: this.p1.grpNew = v; this.p0.grpOld = this.p0.grpNew; this.bl.enOld = this.bl.enNew; break;
      case ENAM0: this.m0.enabled = (v & 2) !== 0; break;
      case ENAM1: this.m1.enabled = (v & 2) !== 0; break;
      case ENABL: this.bl.enNew = (v & 2) !== 0; break;
      case HMP0: case HMP1: case HMM0: case HMM1: case HMBL:
        this.hm[addr - HMP0] = ((v >> 4) ^ 8) & 15;
        break;
      case HMCLR: this.hm.fill(8); break;
      case HMOVE:
        this.hmCounter = 0;
        this.moving = 31;
        break;
    }
  }

  // --- Bus ---------------------------------------------------------------------------------

  write(addr: number, value: number): void {
    addr &= 0x3f;
    value &= 0xff;
    if (addr < 0x2d) this.regs[addr] = value;
    const d = DELAY[addr];
    if (d !== 0) {
      if (addr === HMOVE) this.hmoveLatch = true;
      this.enqueue(addr, value, d);
      return;
    }
    switch (addr) {
      case VSYNC: {
        const on = (value & 2) !== 0;
        if (this.vsync && !on) this.vsyncEnded = true;
        this.vsync = on;
        this.blankOut = this.vblank || on;
        break;
      }
      case WSYNC:
        // A write completing exactly on the line boundary (cycle 76) is released at once, so
        // 73 cycles + STA WSYNC fit into one line.
        if (this.hp !== 0) { this.rdyFlag = false; this.rdyPending = false; }
        break;
      case RSYNC: this.hp = 225; break;
      case NUSIZ0: this.p0.setNusiz(value); this.m0.setNusiz(value); break;
      case NUSIZ1: this.p1.setNusiz(value); this.m1.setNusiz(value); break;
      case COLUP0: this.colors[C_P0] = value & 0xfe; break;
      case COLUP1: this.colors[C_P1] = value & 0xfe; break;
      case COLUPF: this.colors[C_PF] = value & 0xfe; break;
      case COLUBK: this.colors[C_BK] = value & 0xfe; break;
      case CTRLPF:
        this.ctrlpf = value;
        this.bl.width = 1 << ((value >> 4) & 3);
        this.prioMode = (value & 4 ? PRIO_PFP : 0) | ((value & 6) === 2 ? PRIO_SCORE : 0);
        break;
      case RESP0: this.p0.c = this.resetValue(); break;
      case RESP1: this.p1.c = this.resetValue(); break;
      case RESM0: this.m0.c = this.resetValue(); break;
      case RESM1: this.m1.c = this.resetValue(); break;
      case RESBL: this.bl.c = this.resetValue(); break;
      case AUDC0: this.a0.audc = value & 15; break;
      case AUDC1: this.a1.audc = value & 15; break;
      case AUDF0: this.a0.audf = value & 31; break;
      case AUDF1: this.a1.audf = value & 31; break;
      case AUDV0: this.a0.audv = value & 15; break;
      case AUDV1: this.a1.audv = value & 15; break;
      case VDELP0: this.p0.vdel = (value & 1) !== 0; break;
      case VDELP1: this.p1.vdel = (value & 1) !== 0; break;
      case VDELBL: this.bl.vdel = (value & 1) !== 0; break;
      case RESMP0: this.m0.resmp = (value & 2) !== 0; break;
      case RESMP1: this.m1.resmp = (value & 2) !== 0; break;
      case CXCLR: this.cx = 0; break;
    }
  }

  /**
   * Counter value loaded by RESxx. In the visible area the object then draws 5 (player) / 4
   * (missile, ball) pixels after the strobe. During HBLANK the counter is held two counts
   * further (player at pixel 3, missile/ball at 2). A strobe in the last 3 clocks of an HBLANK
   * extended by HMOVE is released too late for the first motion clock and loses one count.
   */
  private resetValue(): number {
    const h = this.hp;
    if (h < 68) return 2;
    if (h < 76 && (h === 68 ? this.hmoveLatch : this.extBlank)) return h < 73 ? 2 : 1;
    return 0;
  }

  read(addr: number, openBus: number): number {
    return this.readReg(addr, openBus, true);
  }

  peek(addr: number): number {
    return this.readReg(addr, 0, false);
  }

  private readReg(addr: number, openBus: number, live: boolean): number {
    addr &= 0x0f;
    if (addr < 8) {
      const bits = (this.cx >> (addr * 2)) & 3;
      return addr === 6 ? (openBus & 0x7f) | ((bits & 2) << 6) : (openBus & 0x3f) | (bits << 6);
    }
    if (addr < 12) return (openBus & 0x7f) | (this.paddleHigh(addr - 8) ? 0x80 : 0);
    if (addr < 14) {
      const port = addr - 12;
      const pressed = this.firePressed(port);
      let high: boolean;
      if (this.latchMode) {
        if (port === 0) { if (pressed && live) this.fireLatch0 = false; high = this.fireLatch0 && !pressed; }
        else { if (pressed && live) this.fireLatch1 = false; high = this.fireLatch1 && !pressed; }
      } else high = !pressed;
      return (openBus & 0x7f) | (high ? 0x80 : 0);
    }
    return openBus;
  }

  private firePressed(port: number): boolean {
    return this.input.controller[port] === 'joystick' && this.input.joystick[port].fire;
  }

  private sampleFireLatches(): void {
    if (this.firePressed(0)) this.fireLatch0 = false;
    if (this.firePressed(1)) this.fireLatch1 = false;
  }

  /** INPT0-3: capacitor charged past the threshold. */
  private paddleHigh(i: number): boolean {
    if (this.dump) return false;
    if (this.input.controller[i >> 1] !== 'paddles') return true;
    const p = this.input.paddle[i];
    const pos = p ? Math.min(1, Math.max(0, p.position)) : 0;
    return this.clk - this.dumpRelease >= pos * PADDLE_MAX_CLOCKS;
  }

  // --- Debugger ----------------------------------------------------------------------------

  debug(): TiaDebug {
    const h = this.hp;
    const next = h >= 68 && !(h < 76 && this.extBlank) ? h - 68 : (this.hmoveLatch ? 8 : 0);
    const hmRaw = (i: number): number => this.regs[HMP0 + i] >> 4;
    const cxReg = (i: number): number => ((this.cx >> (i * 2)) & 3) << 6;
    const inpt: number[] = [];
    for (let i = 8; i < 14; i++) inpt.push(this.peek(i) & 0x80);
    const pl = (p: Player, i: number) => ({
      pos: objectPosition(p.c, next, p.scale === 1 ? 5 : 6),
      nusiz: this.regs[NUSIZ0 + i], grpNew: p.grpNew, grpOld: p.grpOld, vdel: p.vdel, refp: p.refp, hm: hmRaw(i),
    });
    const ms = (m: Missile, i: number) => ({
      pos: objectPosition(m.c, next, 4), size: m.width, enabled: m.enabled, resmp: m.resmp, hm: hmRaw(2 + i),
    });
    return {
      scanline: this.row,
      hpos: h,
      frameNumber: this.frameCount,
      vsync: this.vsync,
      vblank: this.vblank,
      wsync: !this.rdyFlag,
      hmoveLatch: this.hmoveLatch,
      hmoveActive: this.moving !== 0,
      regs: Object.fromEntries(WRITE_REG_NAMES.map((n, i) => [n, this.regs[i]])),
      colors: { p0: this.colors[C_P0], p1: this.colors[C_P1], pf: this.colors[C_PF], bk: this.colors[C_BK] },
      ctrlpf: this.ctrlpf,
      playfield: { pf0: this.pfRegs[0], pf1: this.pfRegs[1], pf2: this.pfRegs[2] },
      players: [pl(this.p0, 0), pl(this.p1, 1)],
      missiles: [ms(this.m0, 0), ms(this.m1, 1)],
      ball: {
        pos: objectPosition(this.bl.c, next, 4), size: this.bl.width,
        enNew: this.bl.enNew, enOld: this.bl.enOld, vdel: this.bl.vdel, hm: hmRaw(4),
      },
      collisions: {
        CXM0P: cxReg(0), CXM1P: cxReg(1), CXP0FB: cxReg(2), CXP1FB: cxReg(3),
        CXM0FB: cxReg(4), CXM1FB: cxReg(5), CXBLPF: cxReg(6) & 0x80, CXPPMM: cxReg(7),
      },
      audio: [this.a0, this.a1].map((a) => ({ audc: a.audc, audf: a.audf, audv: a.audv })),
      inputs: { inpt: inpt, latchMode: this.latchMode, dump: this.dump },
    };
  }

  /** Names of the read registers 0..13 (debugger). */
  static readonly readRegisterNames = READ_REG_NAMES;

  // --- Savestate ---------------------------------------------------------------------------

  saveState(w: StateWriter): void {
    w.i32(this.frameCount);
    w.u8(this.hp); w.i32(this.row);
    w.bool(this.rdyFlag); w.bool(this.rdyPending);
    w.f64(this.clk);
    w.bool(this.vsync); w.bool(this.vsyncEnded); w.bool(this.vblank);
    w.bytes(this.colors);
    w.u8(this.ctrlpf);
    w.bytes(this.pfRegs); w.u8(this.pfBit); w.bool(this.pfRefl);
    this.p0.saveState(w); this.p1.saveState(w);
    this.m0.saveState(w); this.m1.saveState(w);
    this.bl.saveState(w);
    w.bytes(this.hm); w.u8(this.moving); w.u8(this.hmCounter); w.bool(this.hmoveLatch); w.bool(this.extBlank);
    w.i32(this.cx);
    w.bool(this.latchMode); w.bool(this.fireLatch0); w.bool(this.fireLatch1); w.bool(this.dump); w.f64(this.dumpRelease);
    // Delay wheel, normalised so slot 0 is the next clock.
    for (let i = 0; i < QUEUE_SLOTS; i++) {
      const s = (this.qSlot + i) & (QUEUE_SLOTS - 1);
      const n = this.qCount[s];
      w.u8(n);
      for (let k = 0; k < n; k++) { w.u8(this.qAddr[s * QUEUE_DEPTH + k]); w.u8(this.qVal[s * QUEUE_DEPTH + k]); }
    }
    this.a0.saveState(w); this.a1.saveState(w);
    w.bytes(this.regs);
    // Partially drawn frame: rows 0..row (later rows are known to be 0).
    w.bytes(this.cur.pixels.subarray(0, (this.row + 1) * LINE_PIXELS));
  }

  loadState(r: StateReader): void {
    this.frameCount = r.i32();
    this.hp = r.u8();
    const row = r.i32();
    if (this.hp >= 228 || row < 0 || row >= MAX_LINES) throw new Error('Corrupt TIA state');
    this.row = row; this.rowBase = row * LINE_PIXELS;
    this.rdyFlag = r.bool(); this.rdyPending = r.bool();
    this.clk = r.f64();
    this.vsync = r.bool(); this.vsyncEnded = r.bool(); this.vblank = r.bool();
    this.blankOut = this.vsync || this.vblank;
    r.bytes(this.colors);
    this.ctrlpf = r.u8();
    this.bl.width = 1 << ((this.ctrlpf >> 4) & 3);
    this.prioMode = (this.ctrlpf & 4 ? PRIO_PFP : 0) | ((this.ctrlpf & 6) === 2 ? PRIO_SCORE : 0);
    r.bytes(this.pfRegs);
    this.pf = ((this.pfRegs[0] >> 4) & 0x0f) | (rev8(this.pfRegs[1]) << 4) | (this.pfRegs[2] << 12);
    this.pfBit = r.u8(); this.pfRefl = r.bool();
    this.p0.loadState(r); this.p1.loadState(r);
    this.m0.loadState(r); this.m1.loadState(r);
    this.bl.loadState(r);
    this.bl.width = 1 << ((this.ctrlpf >> 4) & 3);
    r.bytes(this.hm); this.moving = r.u8(); this.hmCounter = r.u8(); this.hmoveLatch = r.bool(); this.extBlank = r.bool();
    this.cx = r.i32();
    this.latchMode = r.bool(); this.fireLatch0 = r.bool(); this.fireLatch1 = r.bool(); this.dump = r.bool(); this.dumpRelease = r.f64();
    this.qSlot = 0;
    for (let s = 0; s < QUEUE_SLOTS; s++) {
      const n = r.u8();
      if (n > QUEUE_DEPTH) throw new Error('Corrupt TIA state');
      this.qCount[s] = n;
      for (let k = 0; k < n; k++) { this.qAddr[s * QUEUE_DEPTH + k] = r.u8(); this.qVal[s * QUEUE_DEPTH + k] = r.u8(); }
    }
    this.a0.loadState(r); this.a1.loadState(r);
    r.bytes(this.regs);
    const px = this.cur.pixels;
    const n = (row + 1) * LINE_PIXELS;
    r.bytes(px.subarray(0, n));
    px.fill(0, n);
    this.cur.lines = 0;
    this.cur.number = this.frameCount + 1;
    this.done.number = this.frameCount;
  }
}
