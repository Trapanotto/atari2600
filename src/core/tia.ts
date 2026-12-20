/**
 * TIA (Television Interface Adaptor), modelled per colour clock.
 *
 * Horizontal timing: 228 colour clocks per line, hpos 0..67 HBLANK, 68..227 visible
 * (pixel = hpos - 68). HMOVE extends HBLANK to hpos 75 (the 8 pixel "comb").
 *
 * A CPU write that completes at CPU cycle C of a line arrives before colour clock 3C runs.
 * Register effects are delayed by their hardware delay through a small time wheel
 * (no allocation per clock). See docs/ARCHITECTURE.md for the integration contract.
 *
 * Objects (tia/objects.ts) advance on motion clock edges: one per colour clock from hpos
 * `release - 1` to 226 (release = 68, or 76 on an HMOVE comb line), sampled before the edge.
 * An object without a scan and without a pending START is dark until its next START decode; it
 * sleeps (its counter is caught up from the edge count `ec`) until then, or until anything else
 * touches it (writes, HMOVE stuffing, debugger, savestate).
 *
 * HMOVE: the strobe latches SEC, which shifts through the line's two-phase clock (H@2 at
 * hpos = 3 mod 4, H@1 at 1 mod 4) and after S -> H@2 -> H@1 -> H@2 arms the five "more movement"
 * latches and loads the ripple counter with 15. Every H@2 decrements the ripple counter (it rests
 * at %1111 when exhausted) and captures the HMxx registers; every H@1 compares the capture
 * (nibble with the low three bits inverted) against the ripple counter, clears matching latches
 * and stuffs one extra edge into every object whose latch is still set. A rewrite to a value the
 * counter has already passed never matches, so the stuffing goes on in every line (Cosmic Ark)
 * until HMxx is set to $8x (which matches the resting counter) or HMOVE runs again.
 * The same strobe arms the comb 3 clocks later; the RHB decode at hpos 64 samples it, the line
 * end clears it, so a strobe in the last clocks of a line combs the next line.
 *
 * Collisions latch on every clock, HBLANK and comb included (the playfield is dark there); only
 * VBLANK gates the latch matrix. The model follows the hardware-verified missingno-vcs-tests and
 * the MIT-licensed missingno core that was aligned with them; cells those tests leave open
 * (NUSIZ during a scan, RESMx during a wide missile) follow the 6502.ts TIA test ROMs (objects.ts).
 *
 * `revision` selects a chip variant (tia/revisions.ts): late registers use their own delay table,
 * late VDEL swaps are queued as internal entries, and the phase variants turn merged stuffs of an
 * object class into plain edges. None of this touches the per-clock path of 'standard'.
 * INPT0-5 for the controllers other than joystick and paddles come from controllers.ts.
 */
import {
  LINE_PIXELS, MAX_LINES,
  type InputState, type StateReader, type StateWriter, type Stateful, type TiaRevision, type VideoFrame,
} from './types';
import { Controllers, lightSensed } from './controllers';
import { TIA_QUIRKS } from './tia/revisions';
import { AudioChannel, AudioOutput, MIX_TABLE } from './tia/audio';
import { Bar, edgesToDecode, Player } from './tia/objects';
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
/** Internal queue entries of the late VDEL swap revisions (not bus addresses). */
const SWAP_P1 = 0x3d, SWAP_P0 = 0x3e, SWAP_BL = 0x3f;

/** Colour clocks between a write and its effect (0 = immediate). */
const DELAY = new Uint8Array(64);
DELAY[VBLANK] = 1;
DELAY[NUSIZ0] = DELAY[NUSIZ1] = 1;
DELAY[CTRLPF] = 1;
DELAY[REFP0] = DELAY[REFP1] = 1;
DELAY[PF0] = DELAY[PF1] = DELAY[PF2] = 2;
DELAY[RESP0] = DELAY[RESP1] = DELAY[RESM0] = DELAY[RESM1] = DELAY[RESBL] = 1;
DELAY[GRP0] = DELAY[GRP1] = 1;
DELAY[ENAM0] = DELAY[ENAM1] = DELAY[ENABL] = 1;
DELAY[HMP0] = DELAY[HMP1] = DELAY[HMM0] = DELAY[HMM1] = DELAY[HMBL] = 1;
DELAY[VDELP0] = DELAY[VDELP1] = DELAY[VDELBL] = 1;
DELAY[RESMP0] = DELAY[RESMP1] = 1;
DELAY[HMCLR] = 1;
DELAY[CXCLR] = 1;
DELAY[AUDC0] = DELAY[AUDC1] = DELAY[AUDF0] = DELAY[AUDF1] = DELAY[AUDV0] = DELAY[AUDV1] = 1;

/** Write delays of a TIA revision (tia/revisions.ts): the standard table, or a copy with the late registers. */
function delayTable(rev: TiaRevision): Uint8Array {
  const q = TIA_QUIRKS[rev];
  if (!q.pfBits && !q.pfColor && !q.bkColor) return DELAY;
  const t = DELAY.slice();
  if (q.pfBits) t[PF0] = t[PF1] = t[PF2] = DELAY[PF0] + 1;
  if (q.pfColor) t[COLUPF] = 1;
  if (q.bkColor) t[COLUBK] = 1;
  return t;
}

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
const QUEUE_DEPTH = 8;

/** HMOVE SEC decode stages (see the file comment). */
const ARM_IDLE = 0, ARM_SET = 1, ARM_SAMPLED = 2, ARM_CLOCKED = 3;
/** Clocks from the HMOVE strobe to the armed comb latch. */
const COMB_DECODE = 3;
/** HBLANK release: first visible pixel without / with the HMOVE comb. */
const RELEASE = 68, RELEASE_COMB = 76;

export class Tia implements Stateful {
  readonly audio = new AudioOutput();

  private readonly input: InputState;
  /** Controller port logic shared with the RIOT (keypad columns). */
  private readonly ctl: Controllers;
  private rev: TiaRevision = 'standard';
  /** Write delays of the selected revision. */
  private delay: Uint8Array = DELAY;
  /** Objects (bit i) whose HMOVE stuffs in the visible part are separate edges (inverted phase revisions). */
  private phaseInv = 0;
  /** Late VDEL swap: bit 0 players, bit 1 ball. */
  private lateSwap = 0;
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
  private readonly m0 = new Bar(false);
  private readonly m1 = new Bar(false);
  private readonly bl = new Bar(true);

  // HMOVE (object order P0, P1, M0, M1, BL)
  /** Comparator values (HMxx >> 4) ^ 7 as written / as captured at the last H@2. */
  private readonly hm = new Uint8Array(5);
  private readonly hmCap = new Uint8Array(5);
  /** `hm` differs from `hmCap`. */
  private hmDirty = false;
  /** SEC decode stage and whether the strobe was written before the current clock. */
  private armStage = ARM_IDLE;
  private justStrobed = false;
  /** Ripple counter 15..0; -1 = exhausted (compares as 15). */
  private ripple = -1;
  /** "More movement" latches (bit i = object i). */
  private moving = 0;
  /** Stuffs merged into this clock's edge / edges subsumed by a stretched pulse. */
  private mergeMask = 0;
  private subMask = 0;
  /** Comb decode countdown (-1 = idle) and the armed comb latch. */
  private combPending = -1;
  private combArmed = false;
  /** HBLANK release of the current line (RELEASE or RELEASE_COMB), chosen at hpos 64. */
  private release = RELEASE;
  /** Anything of the HMOVE machinery needs per clock work. */
  private motionBusy = false;

  /** Regular motion clock edges so far. */
  private ec = 0;
  /** Objects ticked on every edge (bit i = object i); the others sleep. */
  private awake = 31;
  /** Per object: edge count its counter is valid at / edge at which it must tick again. */
  private readonly syncEc = new Float64Array(5);
  private readonly wakeAt = new Float64Array(5);
  private wakeMin = Infinity;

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

  constructor(input: InputState, controllers?: Controllers) {
    this.input = input;
    this.ctl = controllers ?? new Controllers(input);
    this.reset();
  }

  /** Chip revision; switchable at any time (not part of savestates, like the console's wiring). */
  get revision(): TiaRevision { return this.rev; }
  set revision(rev: TiaRevision) {
    const q = TIA_QUIRKS[rev];
    if (!q) throw new Error(`Unknown TIA revision: ${String(rev)}`);
    this.rev = rev;
    this.delay = delayTable(rev);
    this.phaseInv = (q.playerPhase ? 3 : 0) | (q.missilePhase ? 12 : 0) | (q.ballPhase ? 16 : 0);
    this.lateSwap = (q.playerSwap ? 1 : 0) | (q.ballSwap ? 2 : 0);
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
    this.hm.fill(7); this.hmCap.fill(7); this.hmDirty = false;
    this.armStage = ARM_IDLE; this.justStrobed = false; this.ripple = -1; this.moving = 0;
    this.mergeMask = 0; this.subMask = 0;
    this.combPending = -1; this.combArmed = false; this.release = RELEASE; this.motionBusy = false;
    this.resetSleep();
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
    const clk = ++this.clk;
    const h = this.hp;
    if (this.motionBusy) this.motionStep(h, clk);
    if (h >= 68) {
      const release = this.release;
      if (h >= release) this.visiblePixel(h - 68);
      else this.combPixel(h - 68);
      if (h >= release - 1 && h !== 227) this.edge(clk);
      if (h === 81) { this.a0.phase0(); this.a1.phase0(); }
      else if (h === 149) this.audioPhase1();
      else if (h === 227) { this.endLine(); return; }
    } else {
      if (h === 0 && this.rdyPending) { this.rdyFlag = true; this.rdyPending = false; }
      // Collisions are latched in HBLANK too: objects keep their (frozen or stuffed) state.
      if (!this.vblank && this.objectsActive()) this.cx |= COLLISION[this.objectMask()];
      if (h === 67) { if (this.release === RELEASE) this.edge(clk); }
      else if (h === 9) { this.a0.phase0(); this.a1.phase0(); }
      else if (h === 37) this.audioPhase1();
      else if (h === 64) this.release = this.combArmed ? RELEASE_COMB : RELEASE;
    }
    this.hp = h + 1;
  }

  private audioPhase1(): void {
    this.a0.phase1();
    this.a1.phase1();
    this.audio.push(MIX_TABLE[this.a0.level + this.a1.level]);
  }

  /** One regular motion clock edge for all objects. */
  private edge(clk: number): void {
    const ec = ++this.ec;
    if (ec >= this.wakeMin) this.wake(ec);
    const a = this.awake;
    if ((this.mergeMask | this.subMask) !== 0) { this.edgeMerged(clk, a); return; }
    if (a === 0) return;
    if ((a & 1) !== 0 && this.p0.tick(clk)) this.sleep(0, this.p0.c, this.p0.copies);
    if ((a & 2) !== 0 && this.p1.tick(clk)) this.sleep(1, this.p1.c, this.p1.copies);
    if ((a & 4) !== 0 && this.m0.tick(clk)) this.sleep(2, this.m0.c, this.m0.copies);
    if ((a & 8) !== 0 && this.m1.tick(clk)) this.sleep(3, this.m1.c, this.m1.copies);
    if ((a & 16) !== 0 && this.bl.tick(clk)) this.sleep(4, this.bl.c, 0);
  }

  // --- Sleeping objects --------------------------------------------------------------------

  private sleep(i: number, c: number, copies: number): void {
    this.awake &= ~(1 << i);
    this.syncEc[i] = this.ec;
    const w = this.ec + edgesToDecode(c, copies);
    this.wakeAt[i] = w;
    if (w < this.wakeMin) this.wakeMin = w;
  }

  /** Wakes the objects due at edge `ec` (they tick on it). */
  private wake(ec: number): void {
    let min = Infinity;
    for (let i = 0; i < 5; i++) {
      if ((this.awake & (1 << i)) !== 0) continue;
      if (this.wakeAt[i] <= ec) this.wakeOne(i, ec - 1);
      else if (this.wakeAt[i] < min) min = this.wakeAt[i];
    }
    this.wakeMin = min;
  }

  /** Catches object i up to edge count `to` and keeps it awake. */
  private wakeOne(i: number, to: number = this.ec): void {
    const bit = 1 << i;
    if ((this.awake & bit) !== 0) return;
    const o = i === 0 ? this.p0 : i === 1 ? this.p1 : i === 2 ? this.m0 : i === 3 ? this.m1 : this.bl;
    o.c = (o.c + (to - this.syncEc[i])) % 160;
    this.awake |= bit;
  }

  private wakeAll(): void {
    for (let i = 0; i < 5; i++) this.wakeOne(i);
    this.wakeMin = Infinity;
  }

  private resetSleep(): void {
    this.ec = 0; this.awake = 31; this.wakeMin = Infinity;
    this.syncEc.fill(0); this.wakeAt.fill(0);
  }

  /**
   * Edge with merged stuffs (second advance after the regular one) or subsumed edges. Objects
   * with a merge or subsume bit are awake (stuff() wakes every moving object).
   */
  private edgeMerged(clk: number, a: number): void {
    const merge = this.mergeMask;
    let sub = this.subMask;
    const sp = merge | sub;
    if ((sp & 1) !== 0) {
      if ((sub & 1) !== 0) sub &= ~1; else this.p0.tick(clk);
      if ((merge & 1) !== 0) { this.p0.tick(clk); sub |= 1; }
    } else if ((a & 1) !== 0 && this.p0.tick(clk)) this.sleep(0, this.p0.c, this.p0.copies);
    if ((sp & 2) !== 0) {
      if ((sub & 2) !== 0) sub &= ~2; else this.p1.tick(clk);
      if ((merge & 2) !== 0) { this.p1.tick(clk); sub |= 2; }
    } else if ((a & 2) !== 0 && this.p1.tick(clk)) this.sleep(1, this.p1.c, this.p1.copies);
    if ((sp & 4) !== 0) {
      if ((sub & 4) !== 0) sub &= ~4; else this.m0.tick(clk);
      if ((merge & 4) !== 0) { this.m0.tick(clk); sub |= 4; }
    } else if ((a & 4) !== 0 && this.m0.tick(clk)) this.sleep(2, this.m0.c, this.m0.copies);
    if ((sp & 8) !== 0) {
      if ((sub & 8) !== 0) sub &= ~8; else this.m1.tick(clk);
      if ((merge & 8) !== 0) { this.m1.tick(clk); sub |= 8; }
    } else if ((a & 8) !== 0 && this.m1.tick(clk)) this.sleep(3, this.m1.c, this.m1.copies);
    if ((sp & 16) !== 0) {
      if ((sub & 16) !== 0) sub &= ~16; else this.bl.tick(clk);
      if ((merge & 16) !== 0) { this.bl.tick(clk); sub |= 16; }
    } else if ((a & 16) !== 0 && this.bl.tick(clk)) this.sleep(4, this.bl.c, 0);
    this.subMask = sub;
    this.mergeMask = 0;
  }

  /** HMOVE machinery for one clock (only while `motionBusy`). */
  private motionStep(h: number, clk: number): void {
    if (this.combPending >= 0) {
      if (this.combPending === 0) { this.combPending = -1; this.combArmed = true; }
      else this.combPending--;
    }
    const phase = h & 3;
    if (phase === 3 && this.hmDirty) { this.hmCap.set(this.hm); this.hmDirty = false; }
    const strobed = this.justStrobed;
    this.justStrobed = false;
    const stage = this.armStage;
    if (stage === ARM_SET && phase === 3 && !strobed) { this.armStage = ARM_SAMPLED; return; }
    if (stage === ARM_SAMPLED && phase === 1) { this.armStage = ARM_CLOCKED; return; }
    if (stage === ARM_CLOCKED && phase === 3) {
      this.armStage = ARM_IDLE;
      this.moving = 31;
      this.ripple = 15;
      return;
    }
    if (phase === 3) {
      if (this.ripple >= 0) this.ripple--;
      this.updateMotionBusy();
      return;
    }
    if (phase === 1 && this.moving !== 0) this.stuff(h, clk);
  }

  private updateMotionBusy(): void {
    this.motionBusy = this.armStage !== ARM_IDLE || this.moving !== 0 || this.ripple >= 0
      || this.combPending >= 0 || this.hmDirty;
  }

  /** H@1: clear latches whose comparator matches, stuff an edge into the others. */
  private stuff(h: number, clk: number): void {
    let mv = this.moving;
    if ((this.awake & mv) !== mv) for (let i = 0; i < 5; i++) if ((mv & (1 << i)) !== 0) this.wakeOne(i);
    const r = this.ripple < 0 ? 15 : this.ripple;
    const merged = h >= this.release - 1 && h !== 227;
    const cap = this.hmCap;
    let merge = this.mergeMask;
    if (mv & 1) {
      if (cap[0] === r) mv &= ~1;
      else if (!merged || (this.phaseInv & 1) !== 0) this.p0.tick(clk);
      else if (this.p0.mergeFires() && !this.p0.mergeBlocked()) merge |= 1;
    }
    if (mv & 2) {
      if (cap[1] === r) mv &= ~2;
      else if (!merged || (this.phaseInv & 2) !== 0) this.p1.tick(clk);
      else if (this.p1.mergeFires() && !this.p1.mergeBlocked()) merge |= 2;
    }
    if (mv & 4) {
      if (cap[2] === r) mv &= ~4;
      else if (!merged || (this.phaseInv & 4) !== 0) this.m0.tick(clk);
      else if (this.m0.mergeFires()) merge |= 4;
    }
    if (mv & 8) {
      if (cap[3] === r) mv &= ~8;
      else if (!merged || (this.phaseInv & 8) !== 0) this.m1.tick(clk);
      else if (this.m1.mergeFires()) merge |= 8;
    }
    if (mv & 16) {
      if (cap[4] === r) mv &= ~16;
      else if (!merged || (this.phaseInv & 16) !== 0) this.bl.tick(clk);
      else if (this.bl.mergeFires()) merge |= 16;
    }
    this.moving = mv;
    this.mergeMask = merge;
    if (mv === 0) this.updateMotionBusy();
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

  private objectsActive(): boolean {
    return this.p0.lead >= 0 || this.p1.lead >= 0 || this.m0.left !== 0 || this.m1.left !== 0 || this.bl.left !== 0;
  }

  private objectMask(): number {
    return this.p0.pixel() | (this.p1.pixel() << 2)
      | (this.m0.pixel() << 1) | (this.m1.pixel() << 3) | (this.bl.pixel() << 4);
  }

  /** A visible column hidden by the HMOVE comb: blank output, objects still collide. */
  private combPixel(x: number): void {
    if ((x & 3) === 0) this.latchPf(x);
    this.pixels[this.rowBase + x] = 0;
    if (!this.vblank && this.objectsActive()) this.cx |= COLLISION[this.objectMask()];
  }

  private visiblePixel(x: number): void {
    if ((x & 3) === 0) this.latchPf(x);
    const m = this.awake === 0 ? this.pfBit << 5 : (this.pfBit << 5) | this.p0.pixel() | (this.p1.pixel() << 2)
      | (this.m0.pixel() << 1) | (this.m1.pixel() << 3) | (this.bl.pixel() << 4);
    if (!this.vblank) this.cx |= COLLISION[m];
    this.pixels[this.rowBase + x] = this.blankOut
      ? 0
      : this.colors[PRIORITY[m | this.prioMode | (x >= 80 ? PRIO_RIGHT : 0)]];
  }

  private endLine(): void {
    this.hp = 0;
    this.combArmed = false;
    this.release = RELEASE;
    this.rdyPending = true;
    if (this.latchMode) this.sampleFireLatches(true);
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
      case NUSIZ0: this.wakeOne(0); this.wakeOne(2); this.p0.setCopies(v); this.m0.setNusiz(v); break;
      case NUSIZ1: this.wakeOne(1); this.wakeOne(3); this.p1.setCopies(v); this.m1.setNusiz(v); break;
      case CTRLPF:
        this.ctrlpf = v;
        this.bl.width = 1 << ((v >> 4) & 3);
        this.prioMode = (v & 4 ? PRIO_PFP : 0) | ((v & 6) === 2 ? PRIO_SCORE : 0);
        break;
      case REFP0: this.p0.refp = (v & 8) !== 0; break;
      case REFP1: this.p1.refp = (v & 8) !== 0; break;
      case PF0: case PF1: case PF2: {
        this.pfRegs[addr - PF0] = v;
        this.pf = ((this.pfRegs[0] >> 4) & 0x0f) | (rev8(this.pfRegs[1]) << 4) | (this.pfRegs[2] << 12);
        break;
      }
      // Reset strobes: the counter plant (the strobe level was raised by write()).
      case RESP0: this.wakeOne(0); this.p0.plant(); break;
      case RESP1: this.wakeOne(1); this.p1.plant(); break;
      case RESM0: this.wakeOne(2); this.m0.kill(); this.m0.plant(); break;
      case RESM1: this.wakeOne(3); this.m1.kill(); this.m1.plant(); break;
      case RESBL: this.wakeOne(4); this.bl.kill(); this.bl.plant(); break;
      case GRP0:
        this.p0.grpNew = v;
        if ((this.lateSwap & 1) !== 0) this.enqueue(SWAP_P1, 0, 1); else this.p1.grpOld = this.p1.grpNew;
        break;
      case GRP1:
        this.p1.grpNew = v;
        if ((this.lateSwap & 1) !== 0) this.enqueue(SWAP_P0, 0, 1); else this.p0.grpOld = this.p0.grpNew;
        if ((this.lateSwap & 2) !== 0) this.enqueue(SWAP_BL, 0, 1);
        else { this.bl.enOld = this.bl.enNew; this.bl.updateEnable(); }
        break;
      case SWAP_P1: this.p1.grpOld = this.p1.grpNew; break;
      case SWAP_P0: this.p0.grpOld = this.p0.grpNew; break;
      case SWAP_BL: this.bl.enOld = this.bl.enNew; this.bl.updateEnable(); break;
      // Only delayed by the late colour revisions.
      case COLUPF: this.colors[C_PF] = v & 0xfe; break;
      case COLUBK: this.colors[C_BK] = v & 0xfe; break;
      case ENAM0: this.m0.enabled = (v & 2) !== 0; this.m0.updateEnable(); break;
      case ENAM1: this.m1.enabled = (v & 2) !== 0; this.m1.updateEnable(); break;
      case ENABL: this.bl.enNew = (v & 2) !== 0; this.bl.updateEnable(); break;
      case HMP0: case HMP1: case HMM0: case HMM1: case HMBL:
        this.hm[addr - HMP0] = ((v >> 4) ^ 7) & 15;
        this.hmDirty = this.motionBusy = true;
        break;
      case HMCLR: this.hm.fill(7); this.hmDirty = this.motionBusy = true; break;
      case VDELP0: this.p0.vdel = (v & 1) !== 0; break;
      case VDELP1: this.p1.vdel = (v & 1) !== 0; break;
      case VDELBL: this.bl.vdel = (v & 1) !== 0; this.bl.updateEnable(); break;
      case RESMP0: this.wakeOne(0); this.wakeOne(2); this.setResmp(this.m0, this.p0, v); break;
      case RESMP1: this.wakeOne(1); this.wakeOne(3); this.setResmp(this.m1, this.p1, v); break;
      case CXCLR: this.cx = 0; break;
      case AUDC0: this.a0.audc = v & 15; break;
      case AUDC1: this.a1.audc = v & 15; break;
      case AUDF0: this.a0.audf = v & 31; break;
      case AUDF1: this.a1.audf = v & 31; break;
      case AUDV0: this.a0.audv = v & 15; break;
      case AUDV1: this.a1.audv = v & 15; break;
    }
  }

  /**
   * RESMPx: while set the missile is hidden. Clearing it parks the missile so that its first
   * pixel lands 4 / 6 / 10 clocks right of the player's first pixel (1x / 2x / 4x).
   */
  private setResmp(m: Bar, p: Player, v: number): void {
    const lock = (v & 2) !== 0;
    if (m.resmp && !lock) {
      const centre = p.nusiz === 5 ? 8 : p.nusiz === 7 ? 12 : 5;
      m.c = (p.c + 160 - centre) % 160;
    }
    m.resmp = lock;
    m.updateEnable();
  }

  // --- Bus ---------------------------------------------------------------------------------

  write(addr: number, value: number): void {
    addr &= 0x3f;
    value &= 0xff;
    if (addr < 0x2d) this.regs[addr] = value;
    const d = this.delay[addr];
    if (d !== 0) {
      // The decoded RESPx / RESMx strobe level rises a clock before this write lands and holds
      // the START decode until the plant: a wrap in the clock just run is retracted.
      if (addr >= RESP0 && addr <= RESM1) this.resetRise(addr);
      // The player serial clock select follows NUSIZx two motion edges after the write.
      else if (addr === NUSIZ0 || addr === NUSIZ1) { this.wakeOne(addr - NUSIZ0); (addr === NUSIZ0 ? this.p0 : this.p1).switchScale(value); }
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
      case RSYNC: {
        // The line wraps 3 clocks after the write (clocks 225..227 follow). RSYNC's decoded level
        // withholds the audio commit clock and the restart supplies it, so a commit slot (37 / 149)
        // that falls in the cut-off tail or within 3 clocks after the wrap still lands, at the
        // restart (missingno's N2057 analysis; the exact window boundary is not hardware-verified).
        const h = this.hp;
        if ((h >= 32 && h <= 37) || (h >= 144 && h <= 149)) this.audioPhase1();
        this.hp = 225;
        break;
      }
      case COLUP0: this.colors[C_P0] = value & 0xfe; break;
      case COLUP1: this.colors[C_P1] = value & 0xfe; break;
      case COLUPF: this.colors[C_PF] = value & 0xfe; break;
      case COLUBK: this.colors[C_BK] = value & 0xfe; break;
      case HMOVE:
        this.armStage = ARM_SET;
        this.justStrobed = true;
        this.combPending = COMB_DECODE;
        this.motionBusy = true;
        break;
    }
  }

  private resetRise(addr: number): void {
    this.wakeOne(addr - RESP0);
    const o = addr === RESP0 ? this.p0 : addr === RESP1 ? this.p1 : addr === RESM0 ? this.m0 : this.m1;
    o.retract(this.clk);
    o.hold = true;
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
    if (addr < 12) return (openBus & 0x7f) | (this.potHigh(addr - 8) ? 0x80 : 0);
    if (addr < 14) {
      const port = addr - 12;
      const pressed = this.triggerLow(port, false);
      let high: boolean;
      if (this.latchMode) {
        if (port === 0) { if (pressed && live) this.fireLatch0 = false; high = this.fireLatch0 && !pressed; }
        else { if (pressed && live) this.fireLatch1 = false; high = this.fireLatch1 && !pressed; }
      } else high = !pressed;
      return (openBus & 0x7f) | (high ? 0x80 : 0);
    }
    return openBus;
  }

  /**
   * INPT4/5 pin pulled low by the controller (controllers.ts). `whole`: at the end of a line, the
   * light gun reports whether the beam lit its spot anywhere on that line (for the latch).
   */
  private triggerLow(port: number, whole: boolean): boolean {
    const i = this.input;
    switch (i.controller[port]) {
      case 'joystick': return i.joystick[port].fire;
      case 'driving': return i.driving[port].fire;
      case 'trackball': case 'mouseST': case 'mouseAmiga': return i.trackball[port].fire;
      case 'keypad': return this.ctl.keypadTriggerLow(port);
      case 'lightgun': {
        const g = i.lightgun[port];
        return lightSensed(g.x, g.y, this.row, this.hp - 68, this.pixels, this.rowBase, whole);
      }
      default: return false;
    }
  }

  private sampleFireLatches(whole = false): void {
    if (this.triggerLow(0, whole)) this.fireLatch0 = false;
    if (this.triggerLow(1, whole)) this.fireLatch1 = false;
  }

  /** INPT0-3: paddles charge the pot capacitor; a keypad drives its columns (controllers.ts). */
  private potHigh(i: number): boolean {
    const port = i >> 1;
    if (this.input.controller[port] === 'keypad') {
      return this.ctl.keypadPotHigh(port, i & 1, this.dump, (this.clk - this.dumpRelease) / 3);
    }
    return this.paddleHigh(i);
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
    this.wakeAll();
    const h = this.hp;
    // Pixel whose sample sees the current counters (the first edge of a line comes one clock
    // before its first visible pixel).
    const comb = h >= 64 ? this.release === RELEASE_COMB : this.combArmed || this.combPending >= 0;
    const next = h >= 68 && h >= this.release ? h - 68 : comb ? 7 : -1;
    const hmRaw = (i: number): number => this.regs[HMP0 + i] >> 4;
    const cxReg = (i: number): number => ((this.cx >> (i * 2)) & 3) << 6;
    const inpt: number[] = [];
    for (let i = 8; i < 14; i++) inpt.push(this.peek(i) & 0x80);
    const pl = (p: Player, i: number) => ({
      pos: objectPosition(p.c, next, p.scale === 1 ? 6 : 7),
      nusiz: this.regs[NUSIZ0 + i], grpNew: p.grpNew, grpOld: p.grpOld, vdel: p.vdel, refp: p.refp, hm: hmRaw(i),
    });
    const ms = (m: Bar, i: number) => ({
      pos: objectPosition(m.c, next, 5), size: m.width, enabled: m.enabled, resmp: m.resmp, hm: hmRaw(2 + i),
    });
    return {
      scanline: this.row,
      hpos: h,
      frameNumber: this.frameCount,
      vsync: this.vsync,
      vblank: this.vblank,
      wsync: !this.rdyFlag,
      hmoveLatch: this.combArmed || this.combPending >= 0,
      hmoveActive: this.moving !== 0,
      regs: Object.fromEntries(WRITE_REG_NAMES.map((n, i) => [n, this.regs[i]])),
      colors: { p0: this.colors[C_P0], p1: this.colors[C_P1], pf: this.colors[C_PF], bk: this.colors[C_BK] },
      ctrlpf: this.ctrlpf,
      playfield: { pf0: this.pfRegs[0], pf1: this.pfRegs[1], pf2: this.pfRegs[2] },
      players: [pl(this.p0, 0), pl(this.p1, 1)],
      missiles: [ms(this.m0, 0), ms(this.m1, 1)],
      ball: {
        pos: objectPosition(this.bl.c, next, 5), size: this.bl.width,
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
    this.wakeAll(); // counters of sleeping objects caught up; no behavioural change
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
    w.bytes(this.hm); w.bytes(this.hmCap); w.bool(this.hmDirty);
    w.u8(this.armStage); w.bool(this.justStrobed); w.i32(this.ripple); w.u8(this.moving);
    w.u8(this.mergeMask); w.u8(this.subMask);
    w.i32(this.combPending); w.bool(this.combArmed); w.u8(this.release);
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
    this.prioMode = (this.ctrlpf & 4 ? PRIO_PFP : 0) | ((this.ctrlpf & 6) === 2 ? PRIO_SCORE : 0);
    r.bytes(this.pfRegs);
    this.pf = ((this.pfRegs[0] >> 4) & 0x0f) | (rev8(this.pfRegs[1]) << 4) | (this.pfRegs[2] << 12);
    this.pfBit = r.u8(); this.pfRefl = r.bool();
    this.p0.loadState(r); this.p1.loadState(r);
    this.m0.loadState(r); this.m1.loadState(r);
    this.bl.loadState(r);
    r.bytes(this.hm); r.bytes(this.hmCap); this.hmDirty = r.bool();
    this.armStage = r.u8() & 3; this.justStrobed = r.bool(); this.ripple = Math.max(-1, Math.min(15, r.i32()));
    this.moving = r.u8() & 31;
    this.mergeMask = r.u8() & 31; this.subMask = r.u8() & 31;
    this.combPending = Math.max(-1, Math.min(COMB_DECODE, r.i32())); this.combArmed = r.bool();
    this.release = r.u8() === RELEASE_COMB ? RELEASE_COMB : RELEASE;
    this.updateMotionBusy();
    this.resetSleep();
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
